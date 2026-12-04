import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDirectory } from '../dist/runtime/repository.js';
import { callBridge } from '../scripts/mcp-call.mjs';
import path from 'node:path';
import { Runtime } from '../dist/runtime/runner.js';
import { TaskStore } from '../dist/runtime/store.js';
import { runtimeFixture } from './fixtures/runtime-fixture.mjs';

test('restarted runtime delivers only unseen events to the acknowledged session and charges the exact package', async () => {
  const f = await runtimeFixture();
  let reopened;
  try {
    const adapter = f.adapters[0];
    let retained, deliveries = 0, rejectDelivery = false;
    const session = 'fixture-retained-session';
    adapter.execute = async input => {
      retained = JSON.parse(input.prompt);
      return { availability: 'AVAILABLE', response: 'Read the fixture', session };
    };
    adapter.openContextSession = async target => {
      assert.equal(target.session, session);
      assert.equal(target.role, 'lead');
      const prior = retained.hash;
      return { id: session, acknowledgedHash: prior, occupied: 500, deliver: async prompt => {
        if (rejectDelivery || retained.hash !== prior) throw new Error('Session changed before delivery');
        retained = JSON.parse(prompt);
        deliveries++;
      } };
    };
    const state = await f.runtime.start(f.root, 'Inspect the fixture', true);
    const original = retained;
    f.store.close();
    reopened = new TaskStore(f.database);
    const runtime = new Runtime(reopened, f.adapters, f.policy);
    const result = await runtime.hydrateLead(state.id);
    assert.deepEqual(result, { delivery: 'SESSION', kind: 'DELTA', hash: retained.hash });
    assert.deepEqual(retained.base, { packageHash: original.hash, cursor: original.task.revision });
    assert.deepEqual(retained.events.map(e => e.sequence),
      reopened.events(state.id).filter(e => e.sequence > original.task.revision && e.sequence <= state.revision).map(e => e.sequence));
    assert.ok(retained.events.some(e => e.type === 'TEST_RECORDED'));
    assert.ok(state.tests.every(t => retained.evidence.some(e => e.mandatory && e.id === t.evidence)));
    assert.equal(JSON.stringify(retained).includes(session), false);
    assert.equal(reopened.get(state.id).estimatedContextInput - state.estimatedContextInput,
      Buffer.byteLength(JSON.stringify(retained)));
    const acknowledged = retained.hash;
    rejectDelivery = true;
    await assert.rejects(runtime.hydrateLead(state.id), /Session changed/);
    assert.equal(retained.hash, acknowledged);
    rejectDelivery = false;
    await runtime.hydrateLead(state.id);
    assert.equal(retained.base.packageHash, acknowledged);
    assert.equal(deliveries, 2);
    assert.deepEqual(reopened.replay(state.id), reopened.get(state.id));
    await assert.rejects(runtime.resume(state.id), /No implementation patch/);
  } finally { reopened?.close(); await f.close(Boolean(reopened)); }
});

test('changed package source, unknown receipt, lost session and unsupported adapters hydrate fully', async () => {
  const f = await runtimeFixture();
  try {
    const adapter = f.adapters[0], execute = adapter.execute;
    let receipt, received;
    adapter.execute = async input => {
      receipt = JSON.parse(input.prompt).hash;
      return { ...await execute(input), session: 'fixture-session' };
    };
    const state = await f.runtime.start(f.root, 'Fix the answer', true);
    adapter.openContextSession = async () => ({ id: 'fixture-session', occupied: 0, acknowledgedHash: receipt,
      deliver: async prompt => { received = JSON.parse(prompt); } });
    for (const acknowledged of [receipt, 'unknown-receipt']) {
      receipt = acknowledged;
      assert.equal((await f.runtime.hydrateLead(state.id)).kind, 'FULL');
      assert.equal(received.events[0].sequence, 1);
    }
    for (const open of [async () => ({ id: 'another-session', occupied: 0 }), async () => { throw Error('lost'); }, undefined]) {
      adapter.openContextSession = open;
      const result = await f.runtime.hydrateLead(state.id);
      assert.equal(result.delivery, 'HOST');
      assert.equal(result.context.kind, 'FULL');
      assert.ok(result.context.evidence.length);
    }
    adapter.openContextSession = async () => ({ id: 'fixture-session', occupied: 50000, acknowledgedHash: receipt,
      deliver: async () => assert.fail('oversized context was sent') });
    const before = f.store.get(state.id);
    await assert.rejects(f.runtime.hydrateLead(state.id), /INSUFFICIENT_CONTEXT/);
    assert.deepEqual(f.store.get(state.id), before);
    await writeFile(path.join(state.worktree, 'answer.txt'), 'unverified change');
    await assert.rejects(f.runtime.hydrateLead(state.id), /Repository changed/);
    await writeFile(path.join(state.worktree, 'answer.txt'), '42\n');
    assert.equal((await f.runtime.resume(state.id)).status, 'READY');
  } finally { await f.close(); }
});

test('historical package records fall back to full hydration through the runtime, CLI and MCP', async () => {
  const f = await runtimeFixture();
  try {
    const append = f.store.append.bind(f.store);
    f.store.append = (id, revision, type, payload, ...rest) => {
      if (type === 'CONTEXT_PACKAGED' && payload.basis) {
        const { basis, ...historical } = payload;
        return append(id, revision, type, historical, ...rest);
      }
      return append(id, revision, type, payload, ...rest);
    };
    let hash;
    const adapter = f.adapters[0];
    adapter.execute = async input => {
      hash = JSON.parse(input.prompt).hash;
      return { availability: 'AVAILABLE', response: 'Verified', session: 'previous-session' };
    };
    const state = await f.runtime.start(f.root, 'Read the task', true);
    f.store.append = append;
    adapter.openContextSession = async () => ({ id: 'previous-session', occupied: 100, acknowledgedHash: hash,
      deliver: async prompt => assert.equal(JSON.parse(prompt).kind, 'FULL') });
    assert.equal((await f.runtime.hydrateLead(state.id)).kind, 'FULL');

    const directory = await stateDirectory(f.root);
    await mkdir(directory, { recursive: true });
    f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await copyFile(f.database, path.join(directory, 'tasks.sqlite'));
    const config = path.join(f.root, '.git', 'host-config.json');
    await writeFile(config, JSON.stringify({ agents: [], policy: f.policy }));
    const args = ['--repo', f.root, '--config', config, '--state-dir', path.join(f.root, '.git', 'env')];
    const entry = fileURLToPath(new URL('../bin/peer-capabilities.mjs', import.meta.url));
    const cli = JSON.parse(execFileSync(process.execPath, [entry, 'hydrate', ...args, '--id', state.id], { encoding: 'utf8' }));
    assert.equal(cli.delivery, 'HOST');
    assert.equal(cli.context.kind, 'FULL');
    const mcp = await callBridge('v1_task_hydrate', { id: state.id }, { entry, args: ['mcp', ...args] });
    assert.equal(JSON.parse(mcp.content[0].text).context.kind, 'FULL');
    const spoofed = await callBridge('v1_task_hydrate', { id: state.id, session: 'previous-session', acknowledgedHash: hash },
      { entry, args: ['mcp', ...args] });
    assert.ok(spoofed.isError || spoofed.error);
  } finally { await f.close(); }
});
