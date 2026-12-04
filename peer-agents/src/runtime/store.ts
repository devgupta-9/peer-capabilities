import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import * as z from 'zod/v4';
import { assertNonSecret } from '../security.js';
import { database, transaction } from './database.js';
import { canonical, contentHash, digest } from './identity.js';
import { availability, type Choice, type TaskState } from './contracts.js';
import { reviewPolicySchema, retryableReviewFailure, quotaReviewFailure } from './review-policy.js';
import { recordedAllocationSchema } from './context-allocation.js';
import { approvalGrantSchema } from './approval.js';
import { taskToolPlanSchema } from '../tool-selection.js';
import { resourceAssignmentSchema } from './resource-routing.js';
import { acceptedDecisionSchema, decisionInvalidationSchema, decisionSourceCheckSchema, acceptDecision, invalidateDecisions, checkDecisionSources } from './decisions.js';
import type { RepositorySnapshot } from './repository.js';
import { evidenceReferences, evidenceRelevance, evidenceQuerySchema, evidenceReadSchema } from './evidence.js';
import { directoryIdentity } from '../filesystem-identity.js';
import { archivedEvidence, archiveEvidenceBody, restoreEvidenceBody, storageSelectionSchema, storagePlanSchema,
  storageReceiptSchema, readStorageReceipt, MAX_ARCHIVE_BATCH_BYTES, type StoragePlan } from './evidence-storage.js';

const text = z.string().min(1);
const evidenceInputSchema = z.object({ text: z.string(), classification: z.enum(['PUBLIC', 'PROJECT']), source: text, version: text }).strict();
const evidenceSchema = evidenceInputSchema.extend({ id: z.string().regex(/^[a-f0-9]{64}$/),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), collectedAt: z.iso.datetime(),
  method: z.literal('runtime-observed'), retention: z.literal('HOT'),
});
const choice = z.object({
  agent: text, model: text, effort: text, efforts: z.array(text), roles: z.array(z.enum(['lead', 'reviewer', 'specialist', 'consultant'])),
  competence: z.number().finite(), cost: z.number().nonnegative(), latency: z.number().nonnegative(),
  contextWindow: z.number().positive(), availability: text, authentication: text, provider: text, quotaPool: text,
  resource: resourceAssignmentSchema.optional(),
}).strict();
const schemas = {
  TASK_CREATED: z.object({ objective: text, repository: text, baseline: text, manifestDigest: text, environmentDigest: text }).strict(),
  ASSIGNED: choice,
  NOTE_RECORDED: z.object({ note: text }).strict(),
  EVIDENCE_LINKED: z.object({ evidence: z.string().regex(/^[a-f0-9]{64}$/), mandatory: z.boolean().optional() }).strict(),
  DECISION_ACCEPTED: acceptedDecisionSchema,
  DECISIONS_INVALIDATED: decisionInvalidationSchema,
  DECISION_SOURCES_CHECKED: decisionSourceCheckSchema,
  DISPATCH_STARTED: z.object({}).strict(),
  WORKTREE_CREATED: z.object({ path: text, baseSha: text }).strict(),
  CONTEXT_PACKAGED: z.object({ hash: text, kind: z.enum(['FULL', 'DELTA']), evidence: z.array(text), role: text.optional(),
    base: z.object({ packageHash: z.hash('sha256'), cursor: z.int().positive() }).strict().optional(),
    basis: z.object({ recipient: z.hash('sha256'), fingerprint: text, cursor: z.int().positive(),
      graphVersion: text.nullable(), contextVersion: z.int().positive(),
      sessionDigest: z.hash('sha256').optional() }).strict().optional(),
    toolSelection: taskToolPlanSchema.optional(), allocation: recordedAllocationSchema.optional(), estimatedInput: z.int().positive().optional(),
  }).strict().refine(p => p.allocation ? p.role === p.allocation.role && p.estimatedInput !== undefined && p.estimatedInput <= p.allocation.limit
    : p.estimatedInput === undefined, 'Invalid context package charge'),
  LEAD_FINISHED: z.object({ evidence: text }).strict(),
  TEST_RECORDED: z.object({ phase: text, passed: z.boolean(), command: z.array(text).min(1), evidence: text }).strict(),
  REVIEW_ATTEMPT_STARTED: z.object({ id: z.uuid(), choice, contextHash: z.string().regex(/^[a-f0-9]{64}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/), patchHash: z.string().regex(/^[a-f0-9]{64}$/),
    maxAttempts: reviewPolicySchema.shape.maxAttempts }).strict(),
  REVIEW_RECORDED: z.object({ agent: text.optional(), outcome: z.enum(['APPROVE', 'REQUEST_CHANGES', 'BLOCKED', 'UNAVAILABLE']),
    findings: z.array(text), reason: text.optional(), attemptId: z.uuid().optional(), availability: availability.optional(),
    resourceFeedback: z.literal('FAILED').optional(),
  }).strict().refine(p => Boolean(p.attemptId) === Boolean(p.availability)
    && (!p.resourceFeedback || (p.attemptId && p.outcome === 'UNAVAILABLE'))),
  CHECKPOINT_SAVED: z.object({ cursor: z.number().int(), fingerprint: text, policyVersion: text, packageHash: text, contextVersion: z.number().int(), session: text.optional() }).strict(),
  PATCH_EXPORTED: z.object({ path: text, hash: text, bytes: z.number().int().positive() }).strict(),
  INTEGRATION_AUTHORIZED: z.object({ operationDigest: text, actor: text }).strict(),
  INTEGRATION_STARTED: approvalGrantSchema,
  INTEGRATED: z.object({ operationDigest: text }).strict(),
  TASK_COMPLETED: z.object({}).strict(),
  TASK_BLOCKED: z.object({ reason: text }).strict(),
};
export type Event = {
  schemaVersion: 1; id: string; taskId: string; sequence: number; actor: string; at: string;
  type: keyof typeof schemas; expectedRevision: number; causation: string | null;
  classification: 'PROJECT'; payload: unknown; previousHash: string; hash: string;
};
function matchesContextRecipient(allocation: z.infer<typeof recordedAllocationSchema>, selected: Choice) {
  return allocation.agent === selected.agent && allocation.provider === selected.provider && allocation.model === selected.model &&
    allocation.effort === selected.effort && allocation.window === selected.contextWindow;
}
function reduce(state: TaskState | undefined, event: Event, priorEvent?: Event): TaskState {
  const payload = schemas[event.type].parse(event.payload);
  if (event.type === 'TASK_CREATED') {
    if (state) throw new Error('Task already created');
    return { ...schemas.TASK_CREATED.parse(payload), id: event.taskId, revision: 1, contextVersion: 1,
      status: 'CREATED', leadFinished: false, tests: [], reviews: [], notes: [], degraded: false };
  }
  if (!state || state.status === 'COMPLETE') throw new Error('Invalid task transition');
  const next = structuredClone(state);
  next.revision = event.sequence; next.contextVersion++;
  const pendingReview = next.reviewAttempts?.find(attempt => !attempt.outcome);
  if (pendingReview && ['CHECKPOINT_SAVED', 'PATCH_EXPORTED', 'INTEGRATION_AUTHORIZED', 'INTEGRATION_STARTED', 'TASK_COMPLETED'].includes(event.type)) {
    throw new Error('Pending review requires reconciliation; task cannot advance');
  }
  switch (event.type) {
    case 'ASSIGNED': next.assignment = payload as Choice; next.status = 'RUNNING'; break;
    case 'NOTE_RECORDED': next.notes.push(schemas.NOTE_RECORDED.parse(payload).note); break;
    case 'EVIDENCE_LINKED': break; // The immutable event is the task's evidence association.
    case 'DECISION_ACCEPTED': next.decisions = acceptDecision(next.decisions ?? [], schemas.DECISION_ACCEPTED.parse(payload), event.at, event.sequence); break;
    case 'DECISIONS_INVALIDATED': next.decisions = invalidateDecisions(next.decisions ?? [], schemas.DECISIONS_INVALIDATED.parse(payload)); break;
    case 'DECISION_SOURCES_CHECKED': next.decisions = checkDecisionSources(next.decisions ?? [], schemas.DECISION_SOURCES_CHECKED.parse(payload)); break;
    case 'DISPATCH_STARTED':
      if (next.status !== 'CREATED') throw new Error('Task already started');
      next.status = 'RUNNING'; break;
    case 'WORKTREE_CREATED': {
      const p = schemas.WORKTREE_CREATED.parse(payload); next.worktree = p.path; next.baseSha = p.baseSha; break;
    }
    case 'CONTEXT_PACKAGED': {
      const p = schemas.CONTEXT_PACKAGED.parse(payload);
      if (!p.allocation || p.estimatedInput === undefined) {
        if (next.estimatedContextInput !== undefined || p.basis || p.base) throw new Error('Missing context package charge');
        break;
      }
      const spent = next.estimatedContextInput ?? 0;
      const budget = p.allocation.taskInputBudget;
      if ((next.status !== 'RUNNING' && !(next.status === 'CHECKPOINTED' && p.role === 'lead' && p.basis)) || (p.role === 'lead' && (!next.assignment || !matchesContextRecipient(p.allocation, next.assignment)))) {
        throw new Error('Invalid context package recipient or task state');
      }
      if ((next.estimatedContextInput !== undefined && next.contextInputBudget !== budget) ||
          (budget !== undefined && p.allocation.remaining !== budget - spent)) {
        throw new Error('Context package charge does not match remaining task budget');
      }
      if (p.basis && (p.role !== 'lead' || p.basis.cursor !== event.sequence - 1 ||
          (p.basis.sessionDigest !== undefined && next.status !== 'CHECKPOINTED'))) throw new Error('Invalid hydration basis');
      if (p.base && (!p.basis?.sessionDigest || p.kind !== 'DELTA' || p.base.cursor >= p.basis.cursor) ||
          p.basis && p.kind === 'DELTA' && !p.base) throw new Error('Invalid hydration delta reference');
      if (budget !== undefined) next.contextInputBudget = budget;
      next.estimatedContextInput = z.int().parse(spent + p.estimatedInput); break;
    }
    case 'LEAD_FINISHED': next.leadFinished = true; break;
    case 'TEST_RECORDED': next.tests.push(schemas.TEST_RECORDED.parse(payload)); break;
    case 'REVIEW_ATTEMPT_STARTED': {
      const attempt = schemas.REVIEW_ATTEMPT_STARTED.parse(payload), attempts = next.reviewAttempts ?? [];
      const previous = attempts.at(-1), c = attempt.choice;
      const context = priorEvent?.type === 'CONTEXT_PACKAGED' ? schemas.CONTEXT_PACKAGED.parse(priorEvent.payload) : undefined;
      if (context?.role !== 'reviewer' || context.hash !== attempt.contextHash || !context.evidence.includes(attempt.patchHash) ||
        (context.allocation && !matchesContextRecipient(context.allocation, c as Choice))) {
        throw new Error('Review attempt requires the recorded reviewer context and patch');
      }
      if (next.status !== 'RUNNING' || !next.leadFinished || !next.tests.length || next.tests.some(t => !t.passed) || pendingReview ||
        next.reviews.some(r => r.outcome !== 'UNAVAILABLE') || attempts.length >= attempt.maxAttempts ||
        c.agent === next.assignment?.agent || !c.roles.includes('reviewer') || !c.efforts.includes(c.effort) ||
        !['AUTHENTICATED', 'NOT_REQUIRED'].includes(c.authentication) || !['AVAILABLE', 'AVAILABLE_LIMITED', 'QUOTA_LOW'].includes(c.availability) ||
        (c.resource && (c.resource.scope.role !== 'reviewer' || c.resource.scope.effort !== c.effort)) ||
        attempts.some(a => a.id === attempt.id || a.choice.agent === c.agent) ||
        (previous && (previous.fingerprint !== attempt.fingerprint || previous.patchHash !== attempt.patchHash || previous.maxAttempts !== attempt.maxAttempts)) ||
        (previous && (previous.outcome !== 'UNAVAILABLE' || !previous.availability || !retryableReviewFailure(previous.availability))) ||
        attempts.some(a => a.availability && quotaReviewFailure(a.availability) && a.choice.provider === c.provider && a.choice.quotaPool === c.quotaPool)) {
        throw new Error('Invalid review attempt transition');
      }
      next.reviewAttempts = [...attempts, { ...attempt, choice: c as Choice }]; break;
    }
    case 'REVIEW_RECORDED': {
      const p = schemas.REVIEW_RECORDED.parse(payload);
      if (p.attemptId || next.reviewAttempts) {
        if (next.status !== 'RUNNING' || !pendingReview || p.attemptId !== pendingReview.id || p.agent !== pendingReview.choice.agent ||
          (p.outcome === 'UNAVAILABLE') === (p.availability === 'AVAILABLE')) throw new Error('Review completion does not match its pending attempt');
        pendingReview.availability = p.availability; pendingReview.outcome = p.outcome;
      }
      next.reviews.push(p);
      if (p.outcome === 'UNAVAILABLE') next.degraded = true;
      if (p.resourceFeedback === 'FAILED') {
        next.status = 'BLOCKED';
        next.notes.push('Scoped failure feedback was not persisted; repair environment storage and revalidate before further dispatch');
      }
      break;
    }
    case 'CHECKPOINT_SAVED': {
      const checkpoint = schemas.CHECKPOINT_SAVED.parse(payload), review = next.reviewAttempts?.[0];
      if (review && (next.status !== 'RUNNING' || checkpoint.fingerprint !== review.fingerprint ||
        next.reviews.some(r => r.outcome === 'BLOCKED' || r.outcome === 'REQUEST_CHANGES'))) throw new Error('Cannot checkpoint reviewed source');
      next.checkpoint = checkpoint; next.status = 'CHECKPOINTED'; break;
    }
    case 'PATCH_EXPORTED': {
      const patch = schemas.PATCH_EXPORTED.parse(payload), review = next.reviewAttempts?.[0];
      if (review && (next.status !== 'CHECKPOINTED' || patch.hash !== review.patchHash)) throw new Error('Export requires the checkpointed review patch');
      next.patch = patch; next.status = 'READY'; break;
    }
    case 'INTEGRATION_AUTHORIZED':
      if (next.status !== 'READY' || !next.patch) throw new Error('No verified patch ready');
      next.integration = { ...schemas.INTEGRATION_AUTHORIZED.parse(payload), integrated: false }; break;
    case 'INTEGRATION_STARTED': {
      if (next.status !== 'READY' || !next.patch || next.integration) throw new Error('Integration requires reconciliation or a ready patch');
      const { operationDigest, actor, approvalId, issuer, issuedAt, expiresAt } = schemas.INTEGRATION_STARTED.parse(payload);
      next.integration = { operationDigest, actor, approvalId, issuer, issuedAt, expiresAt, integrated: false };
      next.status = 'INTEGRATING'; break;
    }
    case 'INTEGRATED':
      if (!next.integration || next.integration.operationDigest !== schemas.INTEGRATED.parse(payload).operationDigest) throw new Error('Approval mismatch');
      next.integration.integrated = true; break;
    case 'TASK_COMPLETED':
      if (!next.integration?.integrated || !next.tests.length || next.tests.some(t => !t.passed)
        || next.reviews.some(r => ['BLOCKED', 'REQUEST_CHANGES'].includes(r.outcome))) throw new Error('Unresolved completion gates');
      next.status = 'COMPLETE'; break;
    case 'TASK_BLOCKED': next.status = 'BLOCKED'; next.notes.push(schemas.TASK_BLOCKED.parse(payload).reason); break;
  }
  return next;
}
export class TaskStore {
  private readonly db: DatabaseSync;
  private readonly storageScope: string;
  constructor(file: string) {
    this.db = database(file, 'task', [1, 2]);
    this.storageScope = file === ':memory:' ? digest(randomUUID())
      : digest({ directory: directoryIdentity(path.dirname(file)).key, name: path.basename(file) });
    if (this.storageVersion() === 2) {
      try { this.db.prepare('SELECT operation_id, body FROM evidence_storage_operations LIMIT 0').all(); }
      catch { this.db.close(); throw new Error('Missing evidence storage journal'); }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events(task_id TEXT NOT NULL, sequence INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id,sequence)) STRICT;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS leases(resource TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL) STRICT;
      CREATE TRIGGER IF NOT EXISTS immutable_events_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_events_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
      CREATE UNIQUE INDEX IF NOT EXISTS approval_consumed_once ON events(json_extract(body, '$.payload.approvalId')) WHERE json_extract(body, '$.type') = 'INTEGRATION_STARTED';
    `);
  }
  create(input: z.infer<typeof schemas.TASK_CREATED>): TaskState {
    return this.append(randomUUID(), 0, 'TASK_CREATED', input);
  }
  append(id: string, expected: number, type: string, payload: unknown, actor = 'runtime'): TaskState {
    return this.transition(id, expected, type, payload, actor, state => state);
  }
  /** Use the actual event and next projection to size the lead package. A sizing failure rolls back the assignment. */
  assignForContext<T>(id: string, expected: number, choice: Choice, hydrate: (state: TaskState, event: Event) => T) {
    return this.transition(id, expected, 'ASSIGNED', choice, 'runtime', (state, event) => ({ state, context: hydrate(state, event) }));
  }
  private transition<T>(id: string, expected: number, type: string, payload: unknown, actor: string,
    result: (state: TaskState, event: Event) => T): T {
    if (type === 'INTEGRATION_AUTHORIZED') throw new Error('Unsigned legacy approval is replay-only; trusted host approval required');
    if (!(type in schemas)) throw new Error('Unknown event type');
    assertNonSecret({ payload, actor });
    schemas[type as keyof typeof schemas].parse(payload);
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT state, revision FROM tasks WHERE id=?').get(id);
      if ((row?.revision ?? 0) !== expected) throw new Error('Task revision conflict');
      const previous = row ? this.get(id) : undefined;
      if (type === 'DECISION_ACCEPTED') this.validateDecisionEvidence(payload);
      if (type === 'EVIDENCE_LINKED') this.readEvidence(schemas.EVIDENCE_LINKED.parse(payload).evidence);
      const priorEvent = this.db.prepare('SELECT body FROM events WHERE task_id=? ORDER BY sequence DESC LIMIT 1').get(id);
      const prior = priorEvent ? JSON.parse(String(priorEvent.body)) as Event : undefined;
      const unsigned = { schemaVersion: 1 as const, id: randomUUID(), taskId: id, sequence: expected + 1, actor,
        at: new Date().toISOString(), type: type as keyof typeof schemas, expectedRevision: expected,
        causation: prior?.id ?? null, classification: 'PROJECT' as const, payload, previousHash: prior?.hash ?? '' };
      const event: Event = { ...unsigned, hash: digest(unsigned) };
      const state = reduce(previous, event, prior);
      this.db.prepare('INSERT INTO events VALUES (?,?,?)').run(id, event.sequence, canonical(event));
      this.db.prepare('INSERT INTO tasks VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,state=excluded.state')
        .run(id, state.revision, canonical(state));
      return result(state, event);
    });
  }
  get(id: string): TaskState {
    const row = this.db.prepare('SELECT state FROM tasks WHERE id=?').get(id);
    if (!row) throw new Error('Unknown task');
    const projected = JSON.parse(String(row.state)) as TaskState;
    if (canonical(projected) !== canonical(this.replay(id))) throw new Error('Corrupt task projection; mutation stopped');
    return projected;
  }
  events(id: string): Event[] {
    return this.db.prepare('SELECT body FROM events WHERE task_id=? ORDER BY sequence').all(id).map(row => JSON.parse(String(row.body)) as Event);
  }
  /** Match a trusted adapter acknowledgement to the original lead delivery or a refresh for that session. */
  leadHydrationBasis(id: string, acknowledgedHash: string, originalHash: unknown, recipient: string, sessionDigest: string) {
    for (const event of this.events(id)) {
      if (event.type !== 'CONTEXT_PACKAGED') continue;
      const p = schemas.CONTEXT_PACKAGED.parse(event.payload);
      if (p.hash === acknowledgedHash && p.role === 'lead' && p.basis?.recipient === recipient &&
          (p.basis.sessionDigest ? p.basis.sessionDigest === sessionDigest : p.hash === originalHash)) return p.basis;
    }
    return undefined;
  }
  replay(id: string): TaskState {
    let state: TaskState | undefined;
    let previous: Event | undefined;
    for (const event of this.events(id)) {
      const { hash, ...unsigned } = event;
      if (event.schemaVersion !== 1 || event.sequence !== (state?.revision ?? 0) + 1 || event.previousHash !== (previous?.hash ?? '') || digest(unsigned) !== hash) {
        throw new Error('Corrupt event history; mutation stopped');
      }
      state = reduce(state, event, previous); previous = event;
      if (event.type === 'DECISION_ACCEPTED') this.validateDecisionEvidence(event.payload);
      if (event.type === 'EVIDENCE_LINKED') this.readEvidence(schemas.EVIDENCE_LINKED.parse(event.payload).evidence);
    }
    if (!state) throw new Error('Unknown task');
    return state;
  }
  rebuild(id: string): void {
    transaction(this.db, () => { const state = this.replay(id);
      this.db.prepare('UPDATE tasks SET state=?,revision=? WHERE id=?').run(canonical(state), state.revision, id);
    });
  }
  private validateDecisionEvidence(value: unknown): void {
    const decision = acceptedDecisionSchema.parse(value);
    for (const id of decision.evidence) {
      if (this.readEvidence(id).version !== decision.sourceFingerprint) throw new Error('Decision evidence source snapshot mismatch');
    }
  }
  /** Trusted runtime interface only; never a human approval or agent-callable gate. */
  acceptDecision(id: string, expected: number, value: unknown): TaskState {
    return this.append(id, expected, 'DECISION_ACCEPTED', value);
  }
  invalidateDecisions(id: string, expected: number, fingerprint: string): TaskState {
    decisionInvalidationSchema.shape.fingerprint.parse(fingerprint);
    const state = this.get(id);
    if (state.revision !== expected) throw new Error('Task revision conflict');
    const ids = (state.decisions ?? []).filter(d => d.status === 'ACTIVE' && (d.validatedFingerprint ?? d.sourceFingerprint) !== fingerprint).map(d => d.id);
    if (!ids.length) return state;
    return this.append(id, expected, 'DECISIONS_INVALIDATED', { ids, fingerprint });
  }
  /** Trusted runtime observations only. This method never authorizes an operation. */
  checkDecisionSources(id: string, expected: number, snapshot: RepositorySnapshot): TaskState {
    decisionSourceCheckSchema.shape.fingerprint.parse(snapshot.fingerprint);
    const state = this.get(id);
    if (state.revision !== expected) throw new Error('Task revision conflict');
    const changed = (state.decisions ?? []).filter(d => d.status === 'ACTIVE' &&
      (d.validatedFingerprint ?? d.sourceFingerprint) !== snapshot.fingerprint);
    if (!changed.length) return state;
    if (!changed.some(d => d.sourceScope)) return this.invalidateDecisions(id, expected, snapshot.fingerprint);
    const checks = changed.map(decision => ({ id: decision.id,
      ...(decision.sourceScope ? { files: decision.sourceScope.files.map(file => {
        const actual = snapshot.files.get(file.path);
        return { path: file.path, fingerprint: actual?.regular ? actual.fingerprint : null };
      }) } : {}),
    }));
    return this.append(id, expected, 'DECISION_SOURCES_CHECKED', { fingerprint: snapshot.fingerprint, checks });
  }
  evidence(input: { text: string; classification: string; source: string; version: string }): string {
    if (!['PUBLIC', 'PROJECT'].includes(input.classification)) throw new Error('SECRET or SENSITIVE evidence requires an unavailable protected storage policy');
    assertNonSecret(input);
    evidenceInputSchema.parse(input);
    const id = digest(input);
    const value = { ...input, id, contentHash: contentHash(input.text), collectedAt: new Date().toISOString(), method: 'runtime-observed', retention: 'HOT' };
    this.db.prepare('INSERT OR IGNORE INTO evidence VALUES (?,?)').run(id, canonical(value));
    return id;
  }
  readEvidence(id: string): z.infer<typeof evidenceSchema> {
    const row = this.db.prepare('SELECT body FROM evidence WHERE id=?').get(id);
    if (!row) throw new Error('Missing evidence');
    try {
      let body = String(row.body);
      if (archivedEvidence(body)) {
        if (this.storageVersion() !== 2) throw new Error();
        body = restoreEvidenceBody(body);
      }
      const parsed: unknown = JSON.parse(body);
      assertNonSecret(parsed);
      const value = evidenceSchema.parse(parsed);
      assertNonSecret(value);
      const { text, source, version, classification } = value;
      if (value.id !== id || digest({ text, source, version, classification }) !== id || contentHash(text) !== value.contentHash) throw new Error();
      return value;
    } catch { throw new Error('Corrupt evidence'); }
  }
  private taskEvidence(id: string) {
    const state = this.get(id);
    const references = evidenceReferences(state, this.events(id));
    const records = references.filter(ref => ref.stored || this.db.prepare('SELECT 1 FROM evidence WHERE id=?').get(ref.id))
      .map(ref => ({ ...this.readEvidence(ref.id), mandatory: ref.mandatory, consultable: ref.consultable, sequence: ref.sequence }));
    return { state, records };
  }
  queryEvidence(id: string, input: unknown = {}) {
    const request = evidenceQuerySchema.parse(input);
    assertNonSecret(request);
    return transaction(this.db, () => {
      const { state, records } = this.taskEvidence(id);
      const queryHash = digest({ query: request.query, limit: request.limit, maxBytes: request.maxBytes });
      if (request.cursor && (request.cursor.revision !== state.revision || request.cursor.queryHash !== queryHash)) {
        throw new Error('Evidence cursor expired; restart the query');
      }
      const ranked = records.map(record => ({ record, score: evidenceRelevance(request.query, record.source, record.text) }))
        .filter(item => !request.query.trim() || item.score > 0)
        .sort((a, b) => b.score - a.score || b.record.sequence - a.record.sequence || a.record.id.localeCompare(b.record.id));
      const offset = request.cursor?.offset ?? 0;
      const candidates = ranked.slice(offset, offset + request.limit).map(({ record, score }) => {
        const { text, ...metadata } = record;
        return { ...metadata, bytes: Buffer.byteLength(text, 'utf8'), score };
      });
      const items: typeof candidates = [];
      for (const candidate of candidates) {
        // Reserve framing and cursor bytes before accepting complete metadata records.
        if (Buffer.byteLength(JSON.stringify([...items, candidate]), 'utf8') + 512 > request.maxBytes) {
          if (!items.length) throw new Error('INSUFFICIENT_CONTEXT: evidence metadata exceeds retrieval budget');
          break;
        }
        items.push(candidate);
      }
      const next = offset + items.length;
      return { taskId: id, revision: state.revision, policy: 'lexical-v1', total: ranked.length, items,
        nextCursor: next < ranked.length ? { revision: state.revision, queryHash, offset: next } : null };
    });
  }
  readTaskEvidence(id: string, input: unknown) {
    const request = evidenceReadSchema.parse(input);
    return transaction(this.db, () => {
      const state = this.get(id);
      if (!evidenceReferences(state, this.events(id)).some(ref => ref.id === request.evidenceId)) {
        throw new Error('Evidence is outside task scope');
      }
      const record = this.readEvidence(request.evidenceId);
      if (Buffer.byteLength(JSON.stringify(record), 'utf8') > request.maxBytes) {
        throw new Error('INSUFFICIENT_CONTEXT: exact evidence exceeds retrieval budget; increase maxBytes or split the consultation');
      }
      return record;
    });
  }
  contextEvidence(id: string, fingerprint: string, query: string) {
    return transaction(this.db, () => {
      const { records } = this.taskEvidence(id);
      const ranked = records.map(record => ({ record, score: evidenceRelevance(query, record.source, record.text) }))
        .sort((a, b) => b.score - a.score || b.record.sequence - a.record.sequence || a.record.id.localeCompare(b.record.id));
      const selected = ranked.filter(({ record, score }) => record.mandatory ||
        (record.consultable && record.version === fingerprint && (score > 0 || record.source.startsWith('agent-report:'))));
      const ids = new Set(selected.map(item => item.record.id));
      return { evidence: selected.map(({ record }) => {
        const { id, text, source, version, classification, contentHash, mandatory } = record;
        return { id, text, source, version, classification, contentHash, mandatory };
      }),
        omissions: records.filter(record => !ids.has(record.id)).map(record => record.id) };
    });
  }
  /** Read-only repository-wide plan. No evidence, events, patches or approvals are deleted. */
  retentionReport() {
    return transaction(this.db, () => this.retentionSnapshot());
  }
  private retentionSnapshot() {
    const protectedIds = new Set<string>(), hotIds = new Set<string>();
    const externalReferences = new Set<string>();
    for (const row of this.db.prepare('SELECT id FROM tasks ORDER BY id').all()) {
      const state = this.get(String(row.id));
      for (const ref of evidenceReferences(state, this.events(state.id))) {
        const exists = this.db.prepare('SELECT 1 FROM evidence WHERE id=?').get(ref.id);
        if (ref.stored || exists) {
          this.readEvidence(ref.id);
          protectedIds.add(ref.id);
          if (ref.mandatory) hotIds.add(ref.id);
        } else externalReferences.add(ref.id);
      }
    }
    const items = this.db.prepare('SELECT id, body FROM evidence ORDER BY id').all().map(row => {
      const record = this.readEvidence(String(row.id));
      const proposedTier = hotIds.has(record.id) ? 'HOT' : protectedIds.has(record.id) ? 'WARM' : 'COLD';
      return { id: record.id, proposedTier, protected: protectedIds.has(record.id),
        bytes: Buffer.byteLength(JSON.stringify(record), 'utf8'), storedBytes: Buffer.byteLength(String(row.body), 'utf8'),
        physicalStorage: archivedEvidence(String(row.body)) ? 'ARCHIVED' : 'HOT' };
    });
    return { schemaVersion: 1, mode: 'PLAN_ONLY', policy: 'references-v1', items,
      externalReferences: [...externalReferences].sort(), deletionAllowed: false };
  }
  private storageVersion(): number {
    return Number(this.db.prepare("SELECT version FROM schema_meta WHERE domain='task'").get()!.version);
  }
  private prepareEvidenceStorage(action: StoragePlan['action'], ids: string[], operationId: string) {
    storageSelectionSchema.parse({ ids });
    const report = this.retentionSnapshot();
    const changes: StoragePlan['changes'] = [];
    const bodies = new Map<string, string>();
    let totalBytes = 0;
    for (const id of [...ids].sort()) {
      const item = report.items.find(item => item.id === id);
      if (!item) throw new Error('Unknown evidence selection');
      const body = String(this.db.prepare('SELECT body FROM evidence WHERE id=?').get(id)!.body);
      const isArchived = archivedEvidence(body);
      if (action === 'archive' && (isArchived || item.proposedTier === 'HOT')) throw new Error('Only unarchived WARM or COLD evidence is eligible');
      if (action === 'restore' && !isArchived) throw new Error('Evidence is already in HOT storage');
      const original = action === 'archive' ? body : restoreEvidenceBody(body);
      totalBytes += Buffer.byteLength(original, 'utf8');
      if (totalBytes > MAX_ARCHIVE_BATCH_BYTES) throw new Error('Evidence exceeds the archive batch limit');
      const replacement = action === 'archive' ? archiveEvidenceBody(original) : original;
      bodies.set(id, replacement);
      changes.push({ id, beforeHash: contentHash(body), afterHash: contentHash(replacement),
        from: isArchived ? 'ARCHIVED' : 'HOT', to: action === 'archive' ? 'ARCHIVED' : 'HOT',
        beforeBytes: Buffer.byteLength(body, 'utf8'), afterBytes: Buffer.byteLength(replacement, 'utf8') });
    }
    const tasks = this.db.prepare('SELECT id, revision FROM tasks ORDER BY id').all();
    const operations = this.storageVersion() === 2 ? this.db.prepare('SELECT operation_id, body FROM evidence_storage_operations ORDER BY operation_id').all() : [];
    for (const operation of operations) readStorageReceipt(String(operation.body), String(operation.operation_id));
    const unsigned = { schemaVersion: 1 as const, operationId, action, ids: [...ids].sort(), scope: this.storageScope,
      stateHash: digest({ tasks, operations, report }), changes };
    return { plan: storagePlanSchema.parse({ ...unsigned, digest: digest(unsigned) }), bodies };
  }
  planEvidenceStorage(action: StoragePlan['action'], ids: string[]): StoragePlan {
    storagePlanSchema.shape.action.parse(action);
    return transaction(this.db, () => this.prepareEvidenceStorage(action, ids, randomUUID()).plan);
  }
  /** Operator surface. Encoding, schema migration and receipt commit together. */
  applyEvidenceStorage(input: unknown) {
    const plan = storagePlanSchema.parse(input);
    const { digest: expectedDigest, ...unsigned } = plan;
    if (plan.scope !== this.storageScope || digest(unsigned) !== expectedDigest) throw new Error('Evidence storage plan scope or integrity mismatch');
    return transaction(this.db, () => {
      if (this.storageVersion() === 2) {
        const previous = this.db.prepare('SELECT body FROM evidence_storage_operations WHERE operation_id=?').get(plan.operationId);
        if (previous) {
          const receipt = readStorageReceipt(String(previous.body), plan.operationId);
          if (receipt.planDigest !== plan.digest) throw new Error('Conflicting evidence storage operation');
          return receipt;
        }
      }
      const prepared = this.prepareEvidenceStorage(plan.action, plan.ids, plan.operationId);
      if (prepared.plan.digest !== plan.digest) throw new Error('Evidence storage plan expired; preview again');
      if (this.storageVersion() === 1) {
        this.db.exec(`
          CREATE TABLE evidence_storage_operations(operation_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
          CREATE TRIGGER immutable_evidence_storage_update BEFORE UPDATE ON evidence_storage_operations BEGIN SELECT RAISE(ABORT,'storage operations are append-only'); END;
          CREATE TRIGGER immutable_evidence_storage_delete BEFORE DELETE ON evidence_storage_operations BEGIN SELECT RAISE(ABORT,'storage operations are append-only'); END;
          UPDATE schema_meta SET version=2 WHERE domain='task';
        `);
      }
      for (const [id, body] of prepared.bodies) {
        const update = this.db.prepare('UPDATE evidence SET body=? WHERE id=?').run(body, id);
        if (update.changes !== 1 || this.db.prepare('SELECT body FROM evidence WHERE id=?').get(id)?.body !== body) {
          throw new Error('Evidence storage write verification failed');
        }
        this.readEvidence(id);
      }
      const value = { schemaVersion: 1 as const, operationId: plan.operationId, action: plan.action, planDigest: plan.digest,
        completedAt: new Date().toISOString(), changes: plan.changes };
      const receipt = storageReceiptSchema.parse({ ...value, hash: digest(value) });
      this.db.prepare('INSERT INTO evidence_storage_operations VALUES (?,?)').run(plan.operationId, canonical(receipt));
      return receipt;
    });
  }
  acquire(resource: string, owner: string): void {
    transaction(this.db, () => {
      const existing = this.db.prepare('SELECT owner,pid FROM leases WHERE resource=?').get(resource);
      if (existing) {
        let alive = true;
        try { process.kill(Number(existing.pid), 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
        if (alive) throw new Error('Resource leased by another execution');
        this.db.prepare('DELETE FROM leases WHERE resource=?').run(resource);
      }
      this.db.prepare('INSERT INTO leases VALUES (?,?,?)').run(resource, owner, process.pid);
    });
  }
  release(resource: string, owner: string): void {
    this.db.prepare('DELETE FROM leases WHERE resource=? AND owner=?').run(resource, owner);
  }
  close(): void { this.db.close(); }
}
