import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures, grade, packages } from '../experiments/hydration-fixtures.mjs';

for (const fixture of fixtures) {
  test(fixture.id + ' comparison uses matched snapshots and requires retained history', () => {
    const { seed, full, delta } = packages(fixture);
    assert.deepEqual(packages(fixture), { seed, full, delta });
    assert.equal(full.kind, 'FULL');
    assert.equal(delta.base.packageHash, seed.hash);
    assert.deepEqual([...seed.events, ...delta.events], full.events);
    assert.deepEqual(delta.decisions, full.decisions);
    assert.deepEqual(delta.evidence, full.evidence);
    assert.ok(Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(full)));
    const historical = fixture.earlier[0];
    assert.ok(seed.events.some(e => e.fact === historical));
    assert.ok(!JSON.stringify(delta).includes(historical));
    assert.ok(delta.evidence.some(e => e.mandatory && e.text === fixture.evidence));
    assert.ok(!JSON.stringify(delta).includes(JSON.stringify(fixture.expected)));
  });
}

test('grading distinguishes missing, stale, and unsupported answers', () => {
  const f = fixtures[0];
  assert.equal(grade(f, f.expected).correct, 5);
  const score = grade(f, { queue: 'UNKNOWN', limit: 4, verdict: 'REQUEST_CHANGES', rolloutOwner: 'Team A' });
  assert.deepEqual(score, { correct: 1, missed: ['queue', 'observed'], incorrect: ['limit', 'rolloutOwner'],
    stale: ['limit'], unsupported: ['rolloutOwner'] });
});
