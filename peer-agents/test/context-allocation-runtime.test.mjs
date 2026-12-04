import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allocateContext, allocationLimits } from '../dist/runtime/context-allocation.js';
import { contextPackage } from '../dist/runtime/context.js';
import { ProviderAdapter } from '../dist/runtime/adapters.js';
import { digest } from '../dist/runtime/identity.js';
import { fingerprint, prepareWorktree } from '../dist/runtime/repository.js';
import { Runtime } from '../dist/runtime/runner.js';
import { TaskStore } from '../dist/runtime/store.js';
import { runtimeFixture } from './fixtures/runtime-fixture.mjs';

function captureAdapters(fixture, prompts, review = true) {
  const lead = fixture.adapters[0];
  const adapters = [{ ...lead, execute: async input => {
    prompts.push(input.prompt);
    return lead.execute(input);
  } }];
  if (review) adapters.push({
    id: 'fixture-reviewer', loginInstructions: lead.loginInstructions,
    discover: async () => {
      const found = await lead.discover();
      return { observation: { ...found.observation, component: 'fixture-reviewer' },
        choices: found.choices.map(c => ({ ...c, agent: 'fixture-reviewer', roles: ['reviewer'] })) };
    },
    execute: async input => {
      prompts.push(input.prompt);
      return { availability: 'AVAILABLE', response: 'Fixture review', review: { outcome: 'APPROVE', findings: [] } };
    },
  });
  return adapters;
}

function linkRequiredEvidence(store, task, text) {
  const evidence = store.evidence({ text, classification: 'PROJECT', source: 'observed-fixture', version: task.baseline });
  store.append(task.id, task.revision, 'EVIDENCE_LINKED', { evidence, mandatory: true });
  return evidence;
}

test('preset, role, complexity and provider/model determine optional retrieval; required material uses the hard limit', () => {
  const choice = { agent: 'codex', provider: 'provider', model: 'model', effort: 'high', contextWindow: 20000 };
  const allocate = (role, mode, complexity, policy) => allocateContext(choice, role, mode, complexity, policy, undefined, 0);
  const fast = allocate('lead', 'FAST', 'low'), standard = allocate('lead', 'STANDARD', 'low');
  const high = allocate('lead', 'STANDARD', 'high'), reviewer = allocate('reviewer', 'STANDARD', 'high');
  assert.ok(fast.target < standard.target && standard.target < high.target);
  assert.ok(reviewer.target < high.target && reviewer.output < high.output);
  assert.equal(allocate('lead', 'STANDARD', 'high', { version: 1, models: [
    { provider: 'other', model: choice.model, maxInput: 10 }, { provider: choice.provider, model: 'different', maxInput: 20 }] }).ceiling, choice.contextWindow);
  const required = { id: 'fact', text: 'x'.repeat(1600), mandatory: true };
  const optional = { id: 'background', text: 'y'.repeat(1000), mandatory: false };
  const projection = allocation => contextPackage({ task: { id: 'fixture', revision: 1 }, role: 'lead', question: 'Q', constraints: [],
    evidence: [required, optional], events: [], policyVersion: 'p', fingerprint: 'f', graphVersion: null, allocation });
  const narrow = projection(allocate('lead', 'FAST', 'low', { version: 1, presets: { FAST: { targetPercent: 1 } } }));
  assert.deepEqual(narrow.evidence, [required]); assert.deepEqual(narrow.omissions, [optional.id]);
  assert.ok(Buffer.byteLength(JSON.stringify(narrow)) > narrow.allocation.target);
  assert.deepEqual(projection(high).evidence, [required, optional]);
  const provider = new ProviderAdapter({ id: 'codex' });
  assert.equal(provider.promptOverhead('lead'), 0);
  const overhead = provider.promptOverhead('reviewer');
  assert.ok(overhead > 0);
  assert.equal(allocationLimits({ ...reviewer, adapterOverhead: overhead }).usable, allocationLimits(reviewer).usable - overhead);
});

function smallModel(adapter, id) {
  return { ...adapter, id, discover: async () => {
    const found = await adapter.discover();
    return { ...found, observation: { ...found.observation, component: id }, choices: found.choices.map(choice =>
      ({ ...choice, agent: id, cost: 0, model: 'small-model' })) };
  }, execute: () => assert.fail('An undersized model must never receive the invocation') };
}

test('dispatch revalidation blocks a provider change or a smaller window before invoking the CLI', async () => {
  const choice = { agent: 'codex', provider: 'openai', quotaPool: 'fixture', model: 'model', effort: 'high', efforts: ['high'],
    roles: ['reviewer'], contextWindow: 20000, availability: 'AVAILABLE', authentication: 'NOT_REQUIRED', competence: 9, cost: 0, latency: 1 };
  let calls = 0;
  const adapter = new ProviderAdapter({ id: 'codex', experimental: true }, undefined, async () => { calls++; throw new Error('Unexpected call'); });
  for (const drift of [{ contextWindow: 10000 }, { provider: 'another' }]) {
    adapter.discover = async () => ({ observation: {}, choices: [{ ...choice, ...drift }] });
    assert.equal((await adapter.execute({ id: 'fixture', taskId: 'fixture', cwd: '.', role: 'reviewer', choice, prompt: 'context' })).availability, 'POLICY_BLOCKED');
  }
  assert.equal(calls, 0);
});

test('an interrupted start stays fenced before any lead assignment', async () => {
  const f = await runtimeFixture();
  try {
    const task = await f.runtime.create(f.root, 'Fence a worktree being prepared');
    f.store.append(task.id, task.revision, 'DISPATCH_STARTED', {});
    const reopened = new TaskStore(f.database);
    try {
      const recovered = new Runtime(reopened, f.adapters, f.policy);
      await assert.rejects(recovered.dispatch(task.id), /already dispatched/);
      await assert.rejects(recovered.resume(task.id), /reconciliation/);
      assert.equal(reopened.replay(task.id).status, 'RUNNING');
    } finally { reopened.close(); }
  } finally { await f.close(); }
});

test('an interrupted invocation retains its reservation and rejects a reset or different recipient', async () => {
  const f = await runtimeFixture();
  let charge;
  try {
    const lead = { ...f.adapters[0], execute: async input => {
      charge = Buffer.byteLength(input.prompt);
      assert.equal(f.store.get(input.taskId).estimatedContextInput, charge);
      throw new Error('fixture interruption');
    } };
    const runtime = new Runtime(f.store, [lead], { ...f.policy, context: { version: 1, taskInputBudget: 90000 } });
    const task = await runtime.create(f.root, 'Reserve input before invoking');
    await assert.rejects(runtime.dispatch(task.id, true), /fixture interruption/);
    const reopened = new TaskStore(f.database);
    try {
      const recovered = reopened.get(task.id);
      assert.equal(recovered.estimatedContextInput, charge);
      assert.equal(recovered.contextInputBudget, 90000);
      const original = reopened.events(task.id).at(-1).payload;
      const append = payload => reopened.append(task.id, recovered.revision, 'CONTEXT_PACKAGED', payload);
      assert.throws(() => append(original), /remaining task budget/);
      const remaining = 90000 - charge;
      assert.throws(() => append({ ...original, allocation: { ...original.allocation, remaining, agent: 'different' } }), /recipient/);
      assert.throws(() => append({ ...original, allocation: { ...original.allocation, taskInputBudget: undefined, remaining: original.allocation.window } }), /remaining task budget/);
      assert.deepEqual(reopened.replay(task.id), recovered);
    } finally { reopened.close(); }
  } finally { await f.close(); }
});

test('both roles skip a higher-ranked model that cannot fit; an exact lead selection stays binding', async () => {
  const f = await runtimeFixture(), prompts = [];
  try {
    const [lead, reviewer] = captureAdapters(f, prompts);
    const constrained = smallModel(lead, 'a-small-lead');
    const adapters = [constrained, smallModel(reviewer, 'a-small-reviewer'), lead, reviewer];
    const policy = { ...f.policy, context: { version: 1, models: [{ provider: 'fixture', model: 'small-model', maxInput: 500 }] } };
    const runtime = new Runtime(f.store, adapters, policy);
    const task = await runtime.start(f.root, 'Size every candidate including the patch', true);
    assert.equal(task.status, 'CHECKPOINTED');
    assert.deepEqual(prompts.map(p => JSON.parse(p).allocation.agent), ['fixture', 'fixture-reviewer']);
    const events = f.store.events(task.id);
    assert.deepEqual(events.filter(e => e.type === 'ASSIGNED').map(e => e.payload.agent), ['fixture']);
    assert.deepEqual(task.reviewAttempts.map(a => a.choice.agent), ['fixture-reviewer']);
    assert.equal(task.estimatedContextInput, prompts.reduce((n, p) => n + Buffer.byteLength(p), 0));

    const exact = new Runtime(f.store, adapters, { ...policy, exact: { agent: constrained.id, model: 'small-model', effort: 'high' } });
    const next = await exact.create(f.root, 'Respect the exact lead');
    await assert.rejects(exact.dispatch(next.id, true), /INSUFFICIENT_CONTEXT/);
    assert.equal(prompts.length, 2);
    assert.equal(f.store.get(next.id).assignment, undefined);
    assert.equal(f.store.get(next.id).status, 'BLOCKED');
  } finally { await f.close(); }
});

test('the reviewer cannot spend input already reserved for the lead', async () => {
  const f = await runtimeFixture(), prompts = [];
  try {
    const run = taskInputBudget => new Runtime(f.store, captureAdapters(f, prompts), {
      ...f.policy, context: { version: 1, taskInputBudget },
    });
    const objective = 'Verify the shared task budget';
    await run(90000).start(f.root, objective, true);
    const sizes = prompts.map(p => Buffer.byteLength(p));
    const budget = Math.max(...sizes) + Math.floor(Math.min(...sizes) / 2);
    const runtime = run(budget);
    const task = await runtime.create(f.root, objective);
    await assert.rejects(runtime.dispatch(task.id, true), /INSUFFICIENT_CONTEXT/);
    assert.equal(prompts.length, 3);
    const blocked = f.store.get(task.id);
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.estimatedContextInput, Buffer.byteLength(prompts[2]));
    assert.equal(blocked.reviewAttempts, undefined);
    assert.equal(runtime.report(task.id).independentReview, false);
  } finally { await f.close(); }
});

test('lead and reviewer receive the configured allocation and durable charge for each actual context', async () => {
  const f = await runtimeFixture(), prompts = [];
  try {
    const taskInputBudget = 46000;
    const policy = { ...f.policy, context: { version: 1, taskInputBudget,
      presets: { STANDARD: { targetPercent: 1, maxInput: 32000 } },
      models: [{ provider: 'fixture', model: 'fixture', hostReserve: 230, outputReserve: 1501, toolReserve: 500, safetyMargin: 190, maxInput: 30000 }] } };
    const runtime = new Runtime(f.store, captureAdapters(f, prompts), policy);
    const task = await runtime.create(f.root, 'Apply the verified fixture change');
    const requiredText = 'The observed material fact is 北京.\n'.repeat(85);
    const evidenceId = linkRequiredEvidence(f.store, task, requiredText);
    const completed = await runtime.dispatch(task.id, true);
    assert.equal(completed.status, 'CHECKPOINTED');
    const reopened = new TaskStore(f.database);
    try {
      const receipts = reopened.events(task.id).filter(e => e.type === 'CONTEXT_PACKAGED').map(e => e.payload);
      assert.deepEqual(receipts.map(r => r.role), ['lead', 'reviewer']);
      assert.equal(prompts.length, receipts.length);
      let remaining = taskInputBudget;
      for (const [index, prompt] of prompts.entries()) {
        const context = JSON.parse(prompt), receipt = receipts[index], allocation = context.allocation;
        assert.equal(receipt.hash, context.hash);
        assert.deepEqual(receipt.allocation, allocation);
        assert.equal(receipt.estimatedInput, Buffer.byteLength(prompt, 'utf8'));
        assert.equal(allocation.remaining, remaining);
        assert.equal(allocation.role, context.role);
        assert.equal(allocation.mode, 'STANDARD'); assert.equal(allocation.complexity, 'high');
        assert.equal(allocation.provider, 'fixture'); assert.equal(allocation.model, 'fixture');
        assert.equal(allocation.host, 230); assert.equal(allocation.output, 1501);
        assert.equal(allocation.tools, 500); assert.equal(allocation.margin, 190);
        assert.ok(receipt.estimatedInput <= allocation.limit && allocation.limit <= 30000);
        assert.ok(receipt.estimatedInput > allocation.target, 'Mandatory material may exceed the soft target');
        assert.equal(context.evidence.find(e => e.id === evidenceId && e.mandatory)?.text, requiredText);
        remaining -= receipt.estimatedInput;
      }
      assert.deepEqual(reopened.replay(task.id), completed);
    } finally { reopened.close(); }
  } finally { await f.close(); }
});

test('a hard input limit blocks required evidence before the adapter is called', async () => {
  const f = await runtimeFixture(), prompts = [];
  try {
    const runtime = new Runtime(f.store, captureAdapters(f, prompts, false), { ...f.policy,
      context: { version: 1, presets: { STANDARD: { maxInput: 6600 } } } });
    const task = await runtime.create(f.root, 'Retain mandatory fixture evidence');
    const text = 'Known fixture observation. '.repeat(320);
    const id = linkRequiredEvidence(f.store, task, text);
    await assert.rejects(runtime.dispatch(task.id, true), /INSUFFICIENT_CONTEXT/);
    assert.equal(prompts.length, 0);
    assert.equal(f.store.replay(task.id).status, 'BLOCKED');
    assert.equal(f.store.events(task.id).some(e => e.type === 'CONTEXT_PACKAGED'), false);
    assert.equal(f.store.readEvidence(id).text, text);
  } finally { await f.close(); }
});

test('a historical context event and checkpoint resume with the original policy digest', async () => {
  const f = await runtimeFixture();
  try {
    let task = await f.runtime.create(f.root, 'Resume pre-allocation checkpoint');
    const append = (type, payload) => { task = f.store.append(task.id, task.revision, type, payload); };
    const choice = (await f.adapters[0].discover()).choices[0];
    append('ASSIGNED', choice);
    const isolated = await prepareWorktree(f.root);
    append('WORKTREE_CREATED', isolated);
    const context = { hash: 'legacy-context', kind: 'FULL', evidence: [], role: 'lead' };
    append('CONTEXT_PACKAGED', context);
    await writeFile(path.join(isolated.path, 'answer.txt'), 'legacy edit\n');
    const source = await fingerprint(isolated.path);
    const proof = f.store.evidence({ text: 'Fixture verification', classification: 'PROJECT', source: 'runtime-test:legacy', version: source });
    append('LEAD_FINISHED', { evidence: proof });
    append('TEST_RECORDED', { phase: 'verification', passed: true, command: ['fixture'], evidence: proof });
    append('REVIEW_RECORDED', { outcome: 'UNAVAILABLE', findings: [], reason: 'Single fixture agent' });
    append('TEST_RECORDED', { phase: 'compensating-verification', passed: true, command: ['fixture'], evidence: proof });
    append('CHECKPOINT_SAVED', { cursor: task.revision, fingerprint: source, policyVersion: digest(f.policy), packageHash: context.hash, contextVersion: 1 });
    const reopened = new TaskStore(f.database);
    try {
      const restored = new Runtime(reopened, [], f.policy);
      assert.equal((await restored.resume(task.id)).status, 'READY');
      assert.deepEqual(reopened.events(task.id).filter(e => e.type === 'CONTEXT_PACKAGED').map(e => e.payload), [context]);
      assert.deepEqual(reopened.replay(task.id), reopened.get(task.id));
    } finally { reopened.close(); }
  } finally { await f.close(); }
});

test('CLI accepts a versioned context policy and rejects invalid profiles', async () => {
  const f = await runtimeFixture();
  try {
    const entry = fileURLToPath(new URL('../bin/peer-capabilities.mjs', import.meta.url));
    const config = path.join(f.root, '.git', 'context-config.json');
    for (const [context, ok] of [
      [{ version: 1, taskInputBudget: 11000, presets: { FAST: { targetPercent: 15 } }, models: [{ provider: 'fixture', model: 'm', outputReserve: 0 }] }, true],
      [{ version: 2 }, false], [{ version: 1, presets: { STANDARD: { targetPercent: 101 } } }, false],
      [{ version: 1, models: [{ provider: 'fixture', model: 'm', safetyMargin: -1 }] }, false],
      [{ version: 1, models: [{ provider: 'fixture', model: 'm' }, { provider: 'fixture', model: 'm' }] }, false],
    ]) {
      await writeFile(config, JSON.stringify({ agents: [], policy: { ...f.policy, context } }));
      const child = spawnSync(process.execPath, [entry, 'discover', '--repo', f.root, '--config', config,
        '--state-dir', path.join(f.root, '.git', 'environment')], { encoding: 'utf8' });
      assert.ifError(child.error);
      assert.equal(child.status === 0, ok, JSON.stringify(context));
    }
  } finally { await f.close(); }
});
