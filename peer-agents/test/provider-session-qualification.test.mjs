import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualifySession } from '../scripts/qualify-session.mjs';

const id = '44444444-1234-4321-a789-111111111111';
const other = '44444444-1234-4321-a789-222222222222';
function probe(provider, change = () => {}) {
  const calls = [];
  let marker;
  const capture = async (_bin, args, options) => {
    const resumed = calls.length > 0;
    calls.push({ args, input: options.input });
    if (!resumed) marker = options.input.match(/[a-f0-9-]{36}/)[0];
    const text = resumed ? marker : 'READY';
    const events = provider === 'codex' ? [
      { type: 'thread.started', thread_id: id }, { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' },
    ] : [{ event: 'result', result: { status: 'SUCCESS', response: text, conversation_id: id } }];
    const result = { code: 0, timedOut: false, cancelled: false, stdoutTruncated: false, stderrTruncated: false, stderr: '' };
    change({ resumed, events, result });
    return { ...result, stdout: events.map(e => JSON.stringify(e)).join('\n') };
  };
  return { calls, run: () => qualifySession({ provider, model: 'fixture', effort: 'high', cwd: process.cwd(), executable: 'fixture' }, capture) };
}

for (const provider of ['codex', 'antigravity']) {
  test(provider + ' verifies named recall separately from delta delivery', async () => {
    const p = probe(provider);
    const report = await p.run();
    assert.equal(report.namedRecall, 'VERIFIED');
    assert.equal(report.atomicContextDelivery, 'UNVERIFIED');
    assert.equal(report.turnsAttempted, 2);
    const [start, resume] = p.calls;
    assert.ok(resume.args.includes(id));
    assert.ok(!resume.args.includes('--last') && !resume.args.includes('--continue'));
    const marker = start.input.match(/[a-f0-9-]{36}/)[0];
    assert.ok(!JSON.stringify(resume).includes(marker));
    assert.ok(!JSON.stringify(report).includes(marker) && !JSON.stringify(report).includes(id));
    for (const { args } of p.calls) assert.ok(provider === 'codex' ? args.includes('read-only') : args.includes('--sandbox'));
  });
  test(provider + ' rejects changed session identity and truncated success', async () => {
    const mismatch = probe(provider, ({ resumed, events }) => {
      if (resumed && provider === 'codex') events[0].thread_id = other;
      if (resumed && provider === 'antigravity') events[0].result.conversation_id = other;
    });
    assert.equal((await mismatch.run()).reason, 'UNCONFIRMED_SESSION');
    const truncated = probe(provider, ({ result }) => { result.stdoutTruncated = true; });
    assert.equal((await truncated.run()).reason, 'INCOMPLETE_STREAM');
    assert.equal(truncated.calls.length, 1);
  });
}
test('unexpected tool activity or missing recall cannot qualify', async () => {
  const tool = probe('codex', ({ events }) => events.splice(2, 0, { type: 'item.completed', item: { type: 'command_execution' } }));
  assert.equal((await tool.run()).reason, 'TOOL_ACTIVITY');
  const agy = probe('antigravity', ({ events }) => events.unshift({ step_update: { tool_info: {} } }));
  assert.equal((await agy.run()).reason, 'TOOL_ACTIVITY');
  const forgotten = probe('codex', ({ resumed, events }) => { if (resumed) events[2].item.text = 'unknown'; });
  assert.equal((await forgotten.run()).reason, 'RESPONSE_MISMATCH');
});
