import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile, rename, unlink } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Runtime } from '../dist/runtime/runner.js';
import { TaskStore } from '../dist/runtime/store.js';
import { exportPatch, repositorySnapshot } from '../dist/runtime/repository.js';
import { selectAgent } from '../dist/runtime/scheduler.js';
import { runtimeFixture } from './fixtures/runtime-fixture.mjs';

function reviewer(id, cost, result, calls, quotaPool = id, provider = 'fixture-provider') {
  return { id, loginInstructions: () => 'Fixture only',
    discover: async () => ({ observation: { component: id, presence: 'CONFIGURED', authentication: 'NOT_REQUIRED', verification: 'VERIFIED' },
      choices: [{ agent: id, model: 'review-model', effort: 'high', efforts: ['high'], roles: ['reviewer'],
        competence: 9, cost, latency: 0, contextWindow: 200000, availability: 'AVAILABLE', authentication: 'NOT_REQUIRED', provider, quotaPool }] }),
    execute: async input => { calls.push(id); return typeof result === 'function' ? result(input) : result; },
  };
}
const approve = { availability: 'AVAILABLE', response: 'Reviewed', review: { outcome: 'APPROVE', findings: [] } };

test('opt-in replacement avoids failed quota aliases and preserves independent review history on restart', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    const adapters = [...f.adapters,
      reviewer('first', 1, { availability: 'QUOTA_EXHAUSTED', response: '' }, calls, 'shared'),
      reviewer('alias', 2, approve, calls, 'shared'), reviewer('replacement', 3, input => {
        const context = JSON.parse(input.prompt);
        assert.equal(context.task.reviews[0].outcome, 'UNAVAILABLE');
        return approve;
      }, calls)];
    const runtime = new Runtime(f.store, adapters, { ...f.policy, review: { maxAttempts: 3 } });
    const state = await runtime.start(f.root, 'Review fixture with replacement', true);
    assert.deepEqual(calls, ['first', 'replacement']);
    assert.equal(state.status, 'CHECKPOINTED'); assert.equal(state.degraded, true);
    assert.deepEqual(state.reviewAttempts.map(a => a.outcome), ['UNAVAILABLE', 'APPROVE']);
    assert.equal(state.tests.length, 1, 'Independent approval needs no compensating test');
    assert.equal(runtime.report(state.id).independentReview, true);
    const reopened = new TaskStore(f.database);
    try { assert.deepEqual(reopened.get(state.id), state); assert.deepEqual(reopened.replay(state.id), state); }
    finally { reopened.close(); }
    const ready = await runtime.resume(state.id);
    assert.equal(ready.status, 'READY');
    assert.deepEqual(state.reviewAttempts.map(a => a.patchHash), [ready.patch.hash, ready.patch.hash]);
  } finally { await f.close(); }
});

test('default review policy retains one attempt and compensating verification', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    const runtime = new Runtime(f.store, [...f.adapters,
      reviewer('first', 1, { availability: 'RATE_LIMITED', response: '' }, calls), reviewer('second', 2, approve, calls)], f.policy);
    const state = await runtime.start(f.root, 'Default review');
    assert.deepEqual(calls, ['first']); assert.equal(state.tests.length, 2);
    assert.equal(runtime.report(state.id).independentReview, false);
  } finally { await f.close(); }
});

test('resume blocks when Git exports different bytes for the same reviewed source', async () => {
  const f = await runtimeFixture(), calls = [];
  const prefix = value => execFileSync('git', ['-C', f.root, 'config', 'diff.mnemonicPrefix', value]);
  let reviewedHash;
  try {
    prefix('false');
    const runtime = new Runtime(f.store, [...f.adapters, reviewer('independent', 1, input => {
      const evidence = JSON.parse(input.prompt).evidence.find(e => e.text.startsWith('diff --git '));
      reviewedHash = createHash('sha256').update(evidence.text).digest('hex');
      assert.equal(evidence.id, reviewedHash);
      return approve;
    }, calls)], f.policy);
    const state = await runtime.start(f.root, 'Bind review to exact diff', true);
    assert.equal(state.status, 'CHECKPOINTED');
    assert.equal(state.reviewAttempts[0].patchHash, reviewedHash);
    prefix('true');
    const changed = await exportPatch(f.root, state.worktree, state.baseSha);
    assert.notEqual(changed.hash, reviewedHash);
    assert.equal((await repositorySnapshot(state.worktree)).fingerprint, state.checkpoint.fingerprint);
    assert.throws(() => f.store.append(state.id, state.revision, 'PATCH_EXPORTED', changed), /review patch/);
    const resumed = await runtime.resume(state.id);
    assert.equal(resumed.status, 'BLOCKED'); assert.equal(resumed.patch, undefined);
    assert.match(resumed.notes.at(-1), /differs/);
    assert.deepEqual(resumed, f.store.replay(state.id));
    assert.throws(() => runtime.operationRequest(state.id), /No integration ready/);
  } finally { await f.close(); }
});

test('non-UTF-8 patch text is preserved and blocks lossy reviewer hydration', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    f.adapters[0].execute = async input => {
      await writeFile(path.join(input.cwd, 'answer.txt'), Buffer.from([0xe9, 0x0a]));
      return { availability: 'AVAILABLE', response: 'Edited fixture' };
    };
    const runtime = new Runtime(f.store, [...f.adapters, reviewer('independent', 1, approve, calls)], f.policy);
    const state = await runtime.start(f.root, 'Review original bytes');
    assert.equal(state.status, 'BLOCKED'); assert.deepEqual(calls, []);
    assert.match(state.notes.at(-1), /non-UTF-8/);
    assert.equal(state.patch, undefined);
  } finally { await f.close(); }
});

test('attempt budget is bounded and unsafe policy inputs are rejected', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    for (const maxAttempts of [0, -1, 1.5, 5, NaN]) {
      assert.throws(() => new Runtime(f.store, f.adapters, { ...f.policy, review: { maxAttempts } }));
    }
    const runtime = new Runtime(f.store, [...f.adapters, ...['first', 'second', 'third'].map((id, i) =>
      reviewer(id, i, { availability: 'SERVICE_UNAVAILABLE', response: '' }, calls))], { ...f.policy, review: { maxAttempts: 2 } });
    const state = await runtime.start(f.root, 'Exhaust review budget');
    assert.deepEqual(calls, ['first', 'second']); assert.equal(state.status, 'READY');
    assert.equal(state.tests.length, 2); assert.equal(state.reviewAttempts.length, 2);
  } finally { await f.close(); }
});

test('material findings and approval end consultation without searching for another opinion', async () => {
  for (const outcome of ['APPROVE', 'REQUEST_CHANGES', 'BLOCKED']) {
    const f = await runtimeFixture(), calls = [];
    try {
      const result = { availability: 'AVAILABLE', response: 'Review', review: { outcome, findings: outcome === 'APPROVE' ? [] : ['Material fixture defect'] } };
      const runtime = new Runtime(f.store, [...f.adapters, reviewer('first', 1, result, calls), reviewer('other', 2, approve, calls)],
        { ...f.policy, review: { maxAttempts: 4 } });
      const state = await runtime.start(f.root, 'Bound disagreement');
      assert.deepEqual(calls, ['first']); assert.equal(state.status, outcome === 'APPROVE' ? 'READY' : 'BLOCKED');
      assert.equal(state.reviews[0].outcome, outcome);
    } finally { await f.close(); }
  }
});

test('timeouts, policy errors and invalid execution results never trigger replacement', async () => {
  for (const result of [
    ...['TIMEOUT', 'POLICY_BLOCKED', 'EXECUTION_ERROR'].map(availability => ({ availability, response: '' })),
    { availability: 'AVAILABLE', response: 'Invalid', review: { outcome: 'APPROVE', findings: 'not-an-array' } },
  ]) {
    const f = await runtimeFixture(), calls = [];
    try {
      const runtime = new Runtime(f.store, [...f.adapters, reviewer('first', 1, result, calls), reviewer('other', 2, approve, calls)],
        { ...f.policy, review: { maxAttempts: 4 } });
      const state = await runtime.start(f.root, 'Do not retry uncertain results');
      assert.deepEqual(calls, ['first']); assert.equal(state.tests.length, 2);
      assert.equal(state.reviews[0].outcome, 'UNAVAILABLE'); assert.equal(runtime.report(state.id).independentReview, false);
    } finally { await f.close(); }
  }
});

test('failed resource feedback blocks the task before another reviewer or compensating test', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    const runtime = new Runtime(f.store, [...f.adapters,
      reviewer('first', 1, { availability: 'QUOTA_EXHAUSTED', response: '', resourceFeedback: 'FAILED' }, calls),
      reviewer('other', 2, approve, calls)], { ...f.policy, review: { maxAttempts: 4 } });
    const state = await runtime.start(f.root, 'Storage failure is not ordinary degradation');
    assert.equal(state.status, 'BLOCKED'); assert.equal(state.tests.length, 1); assert.deepEqual(calls, ['first']);
    assert.match(state.notes.at(-1), /feedback/);
    assert.equal(f.store.events(state.id).at(-1).type, 'REVIEW_RECORDED');
    assert.equal(state.reviews[0].resourceFeedback, 'FAILED');
    assert.equal(f.store.replay(state.id).status, 'BLOCKED');
  } finally { await f.close(); }
});

test('fresh discovery excludes newly unavailable agents and does not infer cross-provider quota aliases', async () => {
  const f = await runtimeFixture(), calls = []; let failed = false;
  try {
    const unavailable = reviewer('now-unavailable', 2, approve, calls), discover = unavailable.discover;
    unavailable.discover = async () => { const found = await discover(); if (failed) found.choices = []; return found; };
    const runtime = new Runtime(f.store, [...f.adapters,
      reviewer('first', 1, () => { failed = true; return { availability: 'RATE_LIMITED', response: '' }; }, calls, 'pool', 'provider-one'),
      unavailable, reviewer('independent', 3, approve, calls, 'pool', 'provider-two')], { ...f.policy, review: { maxAttempts: 2 } });
    const state = await runtime.start(f.root, 'Refresh eligible choices');
    assert.deepEqual(calls, ['first', 'independent']); assert.equal(state.reviews[1].outcome, 'APPROVE');
  } finally { await f.close(); }
});

test('reviewer throws leave a durable pending attempt that blocks restart and checkpoint shortcuts', async () => {
  const f = await runtimeFixture(), calls = [];
  try {
    const runtime = new Runtime(f.store, [...f.adapters,
      reviewer('first', 1, () => { throw new Error('PRIVATE_PROVIDER_DIAGNOSTIC'); }, calls), reviewer('other', 2, approve, calls)],
      { ...f.policy, review: { maxAttempts: 2 } });
    const state = await runtime.start(f.root, 'Preserve interrupted review');
    assert.equal(state.status, 'BLOCKED'); assert.equal(state.reviewAttempts[0].outcome, undefined);
    assert.equal(JSON.stringify(state).includes('PRIVATE_PROVIDER_DIAGNOSTIC'), false); assert.deepEqual(calls, ['first']);
    const reopened = new TaskStore(f.database);
    try { assert.deepEqual(reopened.get(state.id), state); } finally { reopened.close(); }
    await assert.rejects(runtime.resume(state.id), /reconciliation/);
    await assert.rejects(runtime.dispatch(state.id), /already dispatched/);
    assert.throws(() => f.store.append(state.id, state.revision, 'CHECKPOINT_SAVED', {
      cursor: state.revision, fingerprint: 'f', policyVersion: 'p', packageHash: 'h', contextVersion: 1,
    }), /Pending review/);
    assert.throws(() => f.store.append(state.id, state.revision, 'PATCH_EXPORTED', { path: 'patch', hash: 'h', bytes: 1 }), /Pending review/);
  } finally { await f.close(); }
});

test('working-file and index drift during or between attempts durably blocks review', async () => {
  for (const stage of ['during', 'between', 'index']) {
    const f = await runtimeFixture(), calls = []; let worktree, changed = false;
    try {
      const second = reviewer('second', 2, approve, calls), discover = second.discover;
      second.discover = async () => {
        if (worktree && stage !== 'during' && !changed) {
          changed = true;
          if (stage === 'index') execFileSync('git', ['-C', worktree, 'reset', '--quiet', 'HEAD', '--', 'answer.txt']);
          else await writeFile(path.join(worktree, 'answer.txt'), 'external change\n');
        }
        return discover();
      };
      const first = reviewer('first', 1, async input => {
        worktree = input.cwd;
        if (stage === 'during') await writeFile(path.join(worktree, 'answer.txt'), 'reviewer changed source\n');
        return { availability: 'QUOTA_EXHAUSTED', response: '' };
      }, calls);
      const runtime = new Runtime(f.store, [...f.adapters, first, second], { ...f.policy, review: { maxAttempts: 2 } });
      const state = await runtime.start(f.root, 'Review one verified source');
      assert.equal(state.status, 'BLOCKED', stage); assert.deepEqual(calls, ['first']); assert.equal(state.patch, undefined);
    } finally { await f.close(); }
  }
});

test('source-only snapshot survives index normalization of edits, additions, deletions and renames', async () => {
  for (const operation of ['edit', 'add', 'delete', 'rename']) {
    const f = await runtimeFixture();
    try {
      const original = await repositorySnapshot(f.root);
      if (operation === 'edit') await writeFile(path.join(f.root, 'answer.txt'), 'edited\n');
      if (operation === 'add') await writeFile(path.join(f.root, 'added.txt'), 'added\n');
      if (operation === 'delete') await unlink(path.join(f.root, 'answer.txt'));
      if (operation === 'rename') await rename(path.join(f.root, 'answer.txt'), path.join(f.root, 'renamed.txt'));
      const before = await repositorySnapshot(f.root);
      execFileSync('git', ['-C', f.root, 'add', '-A']);
      const after = await repositorySnapshot(f.root);
      assert.notEqual(before.sourceFingerprint, original.sourceFingerprint, operation);
      assert.notEqual(before.fingerprint, after.fingerprint, operation);
      assert.equal(before.sourceFingerprint, after.sourceFingerprint, operation);
    } finally { await f.close(); }
  }
});

test('selection remains deterministic across input order and never bypasses exact choices for a blocked pool', () => {
  const choice = { agent: 'reviewer', model: 'model', effort: 'high', efforts: ['high'], roles: ['reviewer'], competence: 9,
    cost: 1, latency: 1, contextWindow: 50000, availability: 'AVAILABLE', authentication: 'NOT_REQUIRED', provider: 'provider', quotaPool: 'pool' };
  const request = { role: 'reviewer', competence: 8, complexity: 'medium', requiredContext: 2048 };
  const low = { ...choice, effort: 'low', efforts: ['low'] };
  assert.deepEqual(selectAgent([low, choice], request), selectAgent([choice, low], request));
  assert.throws(() => selectAgent([choice, { ...choice, agent: 'other', quotaPool: 'other' }], {
    ...request, exact: { agent: choice.agent, model: choice.model, effort: 'high' },
    excludedQuotaPools: [{ provider: 'provider', quotaPool: 'pool' }],
  }), /No eligible/);
});

test('review results cannot forge, duplicate or bypass their recorded assignment', async () => {
  const store = new TaskStore(':memory:');
  try {
    let state = store.create({ objective: 'Transition integrity', repository: 'fixture', baseline: 'f', manifestDigest: 'm', environmentDigest: 'e' });
    const selection = (await reviewer('reviewer', 1, approve, []).discover()).choices[0];
    state = store.append(state.id, state.revision, 'ASSIGNED', { ...selection, agent: 'lead', roles: ['lead'] });
    state = store.append(state.id, state.revision, 'LEAD_FINISHED', { evidence: 'fixture' });
    state = store.append(state.id, state.revision, 'TEST_RECORDED', { phase: 'lead', passed: true, command: ['fixture'], evidence: 'fixture' });
    const attempt = { id: randomUUID(), choice: selection, contextHash: 'a'.repeat(64), fingerprint: 'b'.repeat(64),
      patchHash: 'e'.repeat(64), maxAttempts: 2 };
    const reviewerContext = { hash: attempt.contextHash, kind: 'FULL', evidence: [attempt.patchHash], role: 'reviewer' };
    assert.throws(() => store.append(state.id, state.revision, 'REVIEW_ATTEMPT_STARTED', attempt), /recorded reviewer context/);
    state = store.append(state.id, state.revision, 'CONTEXT_PACKAGED', reviewerContext);
    assert.throws(() => store.append(state.id, state.revision, 'REVIEW_ATTEMPT_STARTED', { ...attempt, contextHash: '0'.repeat(64) }), /recorded reviewer context/);
    state = store.append(state.id, state.revision, 'REVIEW_ATTEMPT_STARTED', attempt);
    const result = { agent: selection.agent, outcome: 'UNAVAILABLE', findings: [], attemptId: attempt.id, availability: 'QUOTA_EXHAUSTED' };
    for (const change of [{ agent: 'forged' }, { attemptId: randomUUID() }, { availability: 'AVAILABLE' }, { outcome: 'APPROVE' }]) {
      assert.throws(() => store.append(state.id, state.revision, 'REVIEW_RECORDED', { ...result, ...change }), /match/);
      assert.equal(store.get(state.id).revision, state.revision);
    }
    assert.throws(() => store.append(state.id, state.revision, 'REVIEW_RECORDED', { outcome: 'APPROVE', findings: [] }), /match/);
    state = store.append(state.id, state.revision, 'REVIEW_RECORDED', result);
    assert.throws(() => store.append(state.id, state.revision, 'REVIEW_RECORDED', result), /match/);
    assert.throws(() => store.append(state.id, state.revision, 'REVIEW_RECORDED', { agent: 'forged', outcome: 'APPROVE', findings: [] }), /match/);
    const independent = { ...selection, agent: 'independent', quotaPool: 'other' };
    for (const change of [{}, { choice: { ...selection, agent: 'alias' } }, { choice: independent, fingerprint: 'c'.repeat(64) },
      { choice: independent, patchHash: 'c'.repeat(64) }]) {
      state = store.append(state.id, state.revision, 'CONTEXT_PACKAGED', { ...reviewerContext, evidence: [change.patchHash ?? attempt.patchHash] });
      assert.throws(() => store.append(state.id, state.revision, 'REVIEW_ATTEMPT_STARTED', { ...attempt, id: randomUUID(), ...change }), /transition/);
    }
    assert.throws(() => store.append(state.id, state.revision, 'CHECKPOINT_SAVED', { cursor: state.revision,
      fingerprint: 'mismatch', policyVersion: 'p', packageHash: 'h', contextVersion: 1 }), /checkpoint reviewed source/);
    assert.deepEqual(store.get(state.id), store.replay(state.id));
  } finally { store.close(); }
});

test('CLI accepts the opt-in review policy and rejects excess attempts', async () => {
  const f = await runtimeFixture();
  try {
    const entry = fileURLToPath(new URL('../bin/peer-capabilities.mjs', import.meta.url));
    const config = path.join(f.root, '.git', 'review-config.json');
    for (const maxAttempts of [2, 5]) {
      await writeFile(config, JSON.stringify({ agents: [], policy: { ...f.policy, review: { maxAttempts } } }));
      const child = spawnSync(process.execPath, [entry, 'discover', '--repo', f.root, '--config', config, '--state-dir', path.join(f.root, '.git', 'environment')], { encoding: 'utf8' });
      assert.equal(child.status === 0, maxAttempts === 2);
    }
  } finally { await f.close(); }
});

test('historical unbound review events replay without adding fields to the projection', async () => {
  const store = new TaskStore(':memory:');
  try {
    let state = store.create({ objective: 'Historical task', repository: 'fixture', baseline: 'f', manifestDigest: 'm', environmentDigest: 'e' });
    const choice = (await reviewer('lead', 1, approve, []).discover()).choices[0];
    const legacy = { agent: 'independent', outcome: 'APPROVE', findings: [] };
    for (const [type, payload] of [
      ['ASSIGNED', { ...choice, roles: ['lead'] }], ['LEAD_FINISHED', { evidence: 'legacy' }],
      ['TEST_RECORDED', { phase: 'verification', passed: true, command: ['fixture'], evidence: 'legacy' }],
      ['REVIEW_RECORDED', legacy],
      ['CHECKPOINT_SAVED', { cursor: 5, fingerprint: 'f', policyVersion: 'p', packageHash: 'h', contextVersion: 1 }],
      ['PATCH_EXPORTED', { path: 'legacy.patch', hash: 'original', bytes: 1 }],
    ]) state = store.append(state.id, state.revision, type, payload);
    const restored = store.replay(state.id);
    assert.deepEqual(restored, state); assert.equal(restored.status, 'READY');
    assert.deepEqual(restored.reviews, [legacy]); assert.equal('reviewAttempts' in restored, false);
  } finally { store.close(); }
});
