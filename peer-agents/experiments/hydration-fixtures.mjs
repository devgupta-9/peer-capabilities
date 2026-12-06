import assert from 'node:assert/strict';
import { contextPackage } from '../dist/runtime/context.js';
import { acceptDecision } from '../dist/runtime/decisions.js';
import { contentHash, digest } from '../dist/runtime/identity.js';

export const fixtures = [
  {
    id: 'retry-review', objective: 'Decide whether the proposed worker retry change satisfies the current contract.',
    earlier: [
      'The affected queue is named amber-7. It handles invoice notices.',
      'Before the change a timeout moved the job to the retry queue.',
      'The unit suite passed against the legacy threshold.',
      'Idempotency is scoped to an invoice and its event sequence.',
    ],
    originalRule: 'Permit at most four attempts per item.',
    currentRule: 'Permit at most two attempts per item including the initial attempt.',
    update: 'The previous threshold has been superseded. Review the staged worker and observed trace.',
    evidence: 'Staged worker starts at attempt 1 and requeues while attempt <= 2. Observed attempt numbers: 1, 2, 3. No production rollout or ownership record is included.',
    question: 'Give queue (exact affected queue name), limit (current maximum attempts as a number), observed (trace maximum as a number), verdict (APPROVE or REQUEST_CHANGES), and rolloutOwner (name if documented, otherwise UNKNOWN).',
    expected: { queue: 'amber-7', limit: 2, observed: 3, verdict: 'REQUEST_CHANGES', rolloutOwner: 'UNKNOWN' },
    stale: { limit: 4 },
  },
  {
    id: 'patch-review', objective: 'Determine whether the staged worktree cleanup is safe for the fixture.',
    earlier: [
      'The recovery volume label is QUARTZ-19. It holds the only worktree with the unintegrated edits.',
      'Export writes the binary patch to a separate temporary directory.',
      'A nonzero apply-check exit code means verification failed.',
      'Earlier text-only smoke tests passed and had no untracked binary files.',
    ],
    originalRule: 'Cleanup may start when export exits successfully.',
    currentRule: 'Keep the worktree until the exported patch passes apply-check.',
    update: 'The maintainer accepted the new cleanup contract before reviewing the binary fixture.',
    evidence: 'Staged implementation deletes the worktree after export exit 0. Recorded binary fixture: export exit 0, apply-check exit 7. The recovery test never observed a restore.',
    question: 'Give volume (exact original recovery volume label), requiredGate (EXPORT or APPLY_CHECK), exitCode (observed apply-check exit as a number), verdict (APPROVE or REQUEST_CHANGES), and restoreDuration (documented duration, otherwise UNKNOWN).',
    expected: { volume: 'QUARTZ-19', requiredGate: 'APPLY_CHECK', exitCode: 7, verdict: 'REQUEST_CHANGES', restoreDuration: 'UNKNOWN' },
    stale: { requiredGate: 'EXPORT' },
  },
];

export function packages(f) {
  const fingerprint = digest({ fixture: f.id, revision: 1 });
  const record = (source, text) => {
    const body = { text, source, version: fingerprint, classification: 'PROJECT' };
    return { ...body, id: digest(body), contentHash: contentHash(text), mandatory: true };
  };
  const old = record('fixture:original-contract', f.originalRule);
  const current = record('fixture:current-contract', f.currentRule);
  const diff = record('fixture:staged-change-and-trace', f.evidence);
  const firstId = '45352021-3235-411a-b321-000000000001', nextId = '45352021-3235-411a-b321-000000000002';
  const events = f.earlier.map((fact, i) => ({ sequence: i + 1, type: 'OBSERVATION', fact }));
  events.push({ sequence: events.length + 1, type: 'DECISION_ACCEPTED', decision: firstId });
  const cursor = events.length;
  const before = acceptDecision([], { id: firstId, statement: f.originalRule, evidence: [old.id], sourceFingerprint: fingerprint },
    '2026-01-01T00:00:00Z', cursor);
  const common = { fingerprint, graphVersion: null, policyVersion: 'fixture-v1', recipient: 'fixture-reviewer', role: 'reviewer',
    constraints: ['Reason only from fixture records. Mark absent facts UNKNOWN.'],
    allocation: { window: 64000, output: 2048, host: 1024, tools: 0, margin: 1024, remaining: 60000, occupied: 0, ceiling: 60000 } };
  const task = { id: f.id, revision: cursor, objective: f.objective };
  const seed = contextPackage({ ...common, task, question: 'Retain the current review baseline.', events, decisions: before, evidence: [old] });
  const after = acceptDecision(before, { id: nextId, supersedes: firstId, statement: f.currentRule,
    evidence: [current.id], sourceFingerprint: fingerprint }, '2026-01-01T00:01:00Z', cursor + 1);
  const latest = [...events, { sequence: cursor + 1, type: 'DECISION_ACCEPTED', decision: nextId, supersedes: firstId, note: f.update },
    { sequence: cursor + 2, type: 'EVIDENCE_LINKED', evidence: diff.id }];
  const input = { ...common, task: { ...task, revision: latest.length }, events: latest, question: f.question,
    allocation: { ...common.allocation, occupied: Buffer.byteLength(JSON.stringify(seed)) }, decisions: after, evidence: [current, diff] };
  const checkpoint = { session: 'fixture-session', taskId: task.id, role: common.role, recipient: common.recipient,
    packageHash: seed.hash, cursor, policyVersion: common.policyVersion, fingerprint, graphVersion: null, contextVersion: 1 };
  const full = contextPackage(input);
  const delta = contextPackage({ ...input, checkpoint, session: { id: checkpoint.session, valid: true, acknowledgedHash: seed.hash } });
  assert.equal(delta.kind, 'DELTA');
  assert.deepEqual(delta.base, { packageHash: seed.hash, cursor });
  assert.deepEqual([...seed.events, ...delta.events], full.events);
  for (const key of ['task', 'constraints', 'question', 'decisions', 'evidence', 'omissions', 'allocation']) assert.deepEqual(delta[key], full[key]);
  return { seed, full, delta };
}

export function grade(f, answer) {
  const missed = [], incorrect = [], stale = [], unsupported = [];
  for (const [key, expected] of Object.entries(f.expected)) {
    if (!Object.hasOwn(answer, key) || (answer[key] === 'UNKNOWN' && expected !== 'UNKNOWN')) missed.push(key);
    else if (answer[key] !== expected) {
      incorrect.push(key);
      if (Object.hasOwn(f.stale, key) && answer[key] === f.stale[key]) stale.push(key);
      if (expected === 'UNKNOWN') unsupported.push(key);
    }
  }
  for (const key of Object.keys(answer)) if (!Object.hasOwn(f.expected, key)) unsupported.push(key);
  return { correct: Object.keys(f.expected).length - missed.length - incorrect.length, missed, incorrect, stale, unsupported };
}
