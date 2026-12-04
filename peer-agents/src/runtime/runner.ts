import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { runCapture } from '../process.js';
import { redact, assertNonSecret } from '../security.js';
import type { AgentAdapter, AgentResult, Choice, Mode, TaskState } from './contracts.js';
import { contextPackage, type Checkpoint, type ContextEvidence } from './context.js';
import { allocateContext, contextPolicySchema, InsufficientContext, type ContextPolicy } from './context-allocation.js';
import { contentHash, digest } from './identity.js';
import { exportPatch, fingerprint, repositorySnapshot, captureFileDependencies, integratePatch, prepareWorktree, repositoryRoot, repositoryIdentity } from './repository.js';
import { decisionRequestSchema } from './decisions.js';
import { rankAgents } from './scheduler.js';
import { TaskStore, type Event } from './store.js';
import { ApprovalVerifier } from './approval.js';
import { selectTaskTools } from '../tool-selection.js';
import { reviewPolicySchema, reviewOutcomeSchema, retryableReviewFailure, quotaReviewFailure, type ReviewPolicy } from './review-policy.js';

export type RuntimePolicy = {
  policyVersion: string; manifestDigest: string; mode: Mode; competence: number;
  complexity: 'low' | 'medium' | 'high'; testCommand: string[];
  exact?: { agent: string; model: string; effort: string };
  optionalIntegrations?: Record<string, boolean>;
  review?: ReviewPolicy;
  context?: ContextPolicy;
};
function failureReason(result: AgentResult): string {
  return result.availability + (result.resourceFeedback ? '; scoped feedback: ' + result.resourceFeedback : '');
}
export class Runtime {
  constructor(private store: TaskStore, private adapters: AgentAdapter[], private policy: RuntimePolicy,
    private approvalAuthority?: ApprovalVerifier) {
    if (new Set(adapters.map(a => a.id)).size !== adapters.length) throw new Error('Duplicate adapter identity');
    if (!policy.testCommand.length) throw new Error('Observed verification command is required');
    if (policy.review) reviewPolicySchema.parse(policy.review);
    if (policy.context !== undefined) contextPolicySchema.parse(policy.context);
  }
  private async environment() {
    const results = await Promise.all(this.adapters.map(async adapter => {
      try { return { id: adapter.id, ...await adapter.discover() }; }
      catch { return { id: adapter.id, choices: [] as Choice[], observation: { component: adapter.id, presence: 'DISCOVERED', authentication: 'UNKNOWN', verification: 'UNAVAILABLE' } }; }
    }));
    const choices = results.flatMap(r => r.choices);
    // Observation clocks change on every discovery; capabilities/auth/version do not.
    const snapshot = results.map(r => ({ id: r.id, choices: r.choices, observation: { ...r.observation, observedAt: undefined } }));
    return { choices, digest: digest(snapshot) };
  }
  private append(state: TaskState, type: string, payload: unknown): TaskState {
    return this.store.append(state.id, state.revision, type, payload);
  }
  private async leased<T>(state: TaskState, action: () => Promise<T>): Promise<T> {
    const owner = randomUUID();
    const repoLease = 'repo:' + (await repositoryIdentity(state.repository)).repositoryKey;
    this.store.acquire(repoLease, owner);
    try {
      this.store.acquire('task:' + state.id, owner);
      try { return await action(); } finally { this.store.release('task:' + state.id, owner); }
    } finally { this.store.release(repoLease, owner); }
  }
  private async observedTest(state: TaskState, phase: string): Promise<TaskState> {
    const [command, ...args] = this.policy.testCommand;
    const before = await fingerprint(state.worktree!);
    const result = await runCapture(command, args, { cwd: state.worktree, timeoutSeconds: 120 }).catch(() => ({
      code: null, stdout: '', stderr: 'Verification executable could not start; raw diagnostics withheld',
      timedOut: false, cancelled: false, stdoutTruncated: false, stderrTruncated: false,
    }));
    const after = await fingerprint(state.worktree!);
    const evidence = this.store.evidence({ text: redact(JSON.stringify(result)), classification: 'PROJECT',
      source: 'runtime-test:' + phase, version: after });
    const next = this.append(state, 'TEST_RECORDED', {
      phase, passed: before === after && result.code === 0 && !result.timedOut && !result.cancelled && !result.stdoutTruncated && !result.stderrTruncated,
      command: this.policy.testCommand, evidence,
    });
    if (!next.tests.at(-1)!.passed) {
      this.append(next, 'TASK_BLOCKED', { reason: before !== after
        ? 'Observed verification changed exportable repository content; reconcile preserved worktree'
        : 'Observed verification failed; reconcile preserved worktree before another task' });
      throw new Error('Observed verification failed; task cannot integrate');
    }
    return next;
  }
  private recipient(state: TaskState, choice: Choice) {
    return digest({ task: state.id, environment: state.environmentDigest, policy: this.policy, role: 'lead', choice });
  }
  private prepareContext(state: TaskState, role: 'lead' | 'reviewer', sourceFingerprint: string,
    additionalEvidence: ContextEvidence[], continuation?: { checkpoint?: Checkpoint;
      session: { id: string; valid: boolean; acknowledgedHash: string }; occupied: number }) {
    const events = this.store.events(state.id);
    const budget = this.policy.context?.taskInputBudget;
    if (budget !== undefined && events.some(e => e.type === 'CONTEXT_PACKAGED' && !('estimatedInput' in (e.payload as object)))) {
      throw new Error('Prior package size is unknown; cannot establish remaining task budget');
    }
    const remaining = budget === undefined ? undefined : Math.max(0, budget - (state.estimatedContextInput ?? 0));
    const selection = this.store.contextEvidence(state.id, sourceFingerprint, state.objective);
    const evidence: ContextEvidence[] = selection.evidence;
    for (const item of additionalEvidence) {
      const existing = evidence.find(e => e.id === item.id);
      if (existing) existing.mandatory ||= item.mandatory;
      else evidence.push(item);
    }
    const input = {
      decisions: state.decisions, role, question: state.objective,
      constraints: ['Do not publish, commit, access credentials or delegate to other agents.', 'Work only in the assigned repository.', 'Reviewers must not change files.',
        'Tool selection is optional advice, not permission or proof of use. Discover tools in this session, preserve disabled settings, and continue with direct inspection/tests if unavailable.'],
      toolSelection: selectTaskTools({ objective: state.objective,
        ...(role === 'reviewer' ? { needs: ['PATCH_REVIEW'] } : {}),
        evidenceAvailable: evidence.length > 0,
        outputBytes: evidence.reduce((sum, item) => sum + Buffer.byteLength(item.text, 'utf8'), 0),
        protectedMaterial: true,
      }, this.policy.optionalIntegrations),
      evidence, excludedEvidence: selection.omissions.filter(id => !evidence.some(item => item.id === id)),
      events: events.map(event => {
        if (event.type === 'CHECKPOINT_SAVED') {
          const { session: _session, ...reference } = event.payload as Record<string, unknown>;
          return { sequence: event.sequence, type: event.type, payload: reference, sourceEventHash: event.hash };
        }
        if (event.type !== 'DECISION_ACCEPTED') return { ...event };
        // The canonical decision projection owns current meaning. History retains
        // locators without replaying superseded statements as current instructions.
        const { statement: _statement, ...reference } = event.payload as Record<string, unknown>;
        const { hash, previousHash: _previousHash, ...metadata } = event;
        return { ...metadata, payload: reference, sourceEventHash: hash, projection: 'DECISION_REFERENCE' };
      }),
      policyVersion: this.policy.policyVersion, fingerprint: sourceFingerprint, graphVersion: null,
    };
    return (choice: Choice) => {
      const overhead = this.adapters.find(a => a.id === choice.agent)?.promptOverhead?.(role) ?? 0;
      const allocation = allocateContext(choice, role, this.policy.mode, this.policy.complexity, this.policy.context, remaining, overhead, continuation?.occupied);
      return (snapshot: TaskState, assignment?: Event) => contextPackage({ ...input, task: { ...snapshot, decisions: undefined,
        ...(snapshot.checkpoint ? { checkpoint: { ...snapshot.checkpoint, session: undefined } } : {}) }, allocation,
        recipient: this.recipient(state, choice), checkpoint: continuation?.checkpoint, session: continuation?.session,
        events: assignment ? [...input.events, assignment] : input.events });
    };
  }
  private selectContext(state: TaskState, choices: Choice[], role: 'lead' | 'reviewer', source: string, evidence: ContextEvidence[] = []) {
    try {
      const forChoice = this.prepareContext(state, role, source, evidence);
      for (const choice of choices) {
        const prepare = forChoice(choice);
        let selection;
        try {
          selection = role === 'lead' ? this.store.assignForContext(state.id, state.revision, choice, prepare)
            : { state, context: prepare(state) };
        } catch (error) {
          if (error instanceof InsufficientContext) continue;
          throw error;
        }
        state = selection.state;
        const context = selection.context;
        const prompt = JSON.stringify(context);
        state = this.append(state, 'CONTEXT_PACKAGED', { hash: context.hash, kind: context.kind, role,
          ...(role === 'lead' ? { basis: { cursor: state.revision, recipient: this.recipient(state, choice), fingerprint: source,
            contextVersion: context.schemaVersion, graphVersion: context.graphVersion } } : {}),
          evidence: context.evidence.map(e => e.id), toolSelection: context.toolSelection,
          allocation: context.allocation, estimatedInput: Buffer.byteLength(prompt, 'utf8') });
        return { state, choice, hash: context.hash, prompt };
      }
      throw new InsufficientContext();
    } catch (error) {
      this.append(state, 'TASK_BLOCKED', { reason: error instanceof InsufficientContext
        ? 'Context hydration failed: ' + error.message : 'Context hydration failed; reconcile evidence and policy before dispatch' });
      throw error;
    }
  }
  private async consultReviewers(state: TaskState, lead: Choice): Promise<TaskState> {
    const excluded = [lead.agent], excludedQuotaPools: { provider: string; quotaPool: string }[] = [];
    const maxAttempts = this.policy.review?.maxAttempts ?? 1;
    let patch: Awaited<ReturnType<typeof exportPatch>> | undefined;
    let reviewFingerprint: string | undefined;
    const block = (reason: string) => this.append(state, 'TASK_BLOCKED', { reason });
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const environment = await this.environment();
      const candidates = rankAgents(environment.choices, { role: 'reviewer', competence: this.policy.competence,
        complexity: this.policy.complexity, excluded, excludedQuotaPools });
      if (!candidates.length) {
        if (!attempt) state = this.append(state, 'REVIEW_RECORDED', { outcome: 'UNAVAILABLE', findings: [], reason: 'No independent eligible agent installed' });
        break;
      }
      const beforeExport = await repositorySnapshot(state.worktree!);
      if (!patch) {
        const test = this.store.readEvidence(state.tests.at(-1)!.evidence);
        if (beforeExport.fingerprint !== test.version) return block('Source changed after observed verification; reconcile preserved worktree');
        patch = await exportPatch(state.repository, state.worktree!, state.baseSha!);
      } else if (beforeExport.fingerprint !== reviewFingerprint) return block('Source changed between review attempts; new verification required');
      const snapshot = await repositorySnapshot(state.worktree!);
      if (snapshot.sourceFingerprint !== beforeExport.sourceFingerprint) return block('Source changed during review patch export; new verification required');
      reviewFingerprint ??= snapshot.fingerprint;
      if (snapshot.fingerprint !== reviewFingerprint) return block('Review source changed; reconcile preserved worktree');
      state = this.store.checkDecisionSources(state.id, state.revision, snapshot);
      const patchBytes = await readFile(patch.path);
      if (contentHash(patchBytes) !== patch.hash) return block('Review patch integrity changed; reconcile preserved artifacts');
      if (!isUtf8(patchBytes)) return block('Patch contains non-UTF-8 text; exact review requires a compatible evidence representation');
      const context = this.selectContext(state, candidates, 'reviewer', reviewFingerprint, [{
        id: patch.hash, text: patchBytes.toString('utf8'), mandatory: true,
      }]);
      state = context.state;
      const reviewer = context.choice;
      if (await fingerprint(state.worktree!) !== reviewFingerprint) return block('Source changed before reviewer dispatch; new verification required');
      const id = randomUUID();
      state = this.append(state, 'REVIEW_ATTEMPT_STARTED', { id, choice: reviewer, contextHash: context.hash,
        fingerprint: reviewFingerprint, patchHash: patch.hash, maxAttempts });
      excluded.push(reviewer.agent);
      let result: AgentResult;
      try { result = await this.adapters.find(a => a.id === reviewer.agent)!.execute({
        id, taskId: state.id, cwd: state.worktree!, role: 'reviewer', choice: reviewer, prompt: context.prompt,
      }); }
      catch { return block('Reviewer execution interrupted; reconcile processes and preserved worktree before further dispatch'); }
      if (await fingerprint(state.worktree!) !== reviewFingerprint) return block('Reviewer modified repository; reconcile preserved worktree');
      const outcome = reviewOutcomeSchema.safeParse(result.review);
      const usable = result.availability === 'AVAILABLE' && outcome.success && result.resourceFeedback !== 'FAILED';
      const availability = !usable && result.availability === 'AVAILABLE' ? 'EXECUTION_ERROR' : result.availability;
      state = this.append(state, 'REVIEW_RECORDED', { agent: reviewer.agent, attemptId: id, availability,
        ...(result.resourceFeedback === 'FAILED' ? { resourceFeedback: 'FAILED' } : {}),
        ...(usable ? outcome.data! : { outcome: 'UNAVAILABLE', findings: [], reason:
          result.availability === 'AVAILABLE' && result.resourceFeedback !== 'FAILED' ? 'Invalid reviewer result' : failureReason(result) }),
      });
      if (state.status === 'BLOCKED') return state;
      if (usable || !retryableReviewFailure(availability)) break;
      if (quotaReviewFailure(availability)) excludedQuotaPools.push({ provider: reviewer.provider, quotaPool: reviewer.quotaPool });
    }
    return state;
  }
  async start(directory: string, objective: string, checkpointOnly = false): Promise<TaskState> {
    const state = await this.create(directory, objective);
    return this.dispatch(state.id, checkpointOnly);
  }
  async create(directory: string, objective: string): Promise<TaskState> {
    const repository = await repositoryRoot(directory);
    const environment = await this.environment();
    return this.store.create({ objective, repository, baseline: await fingerprint(repository),
      manifestDigest: this.policy.manifestDigest, environmentDigest: environment.digest });
  }
  /** Trusted authoring captures the scope from source before accepting an engineering decision. */
  async acceptDecision(id: string, expected: number, input: unknown): Promise<TaskState> {
    const { sourceFiles, ...request } = decisionRequestSchema.parse(input);
    assertNonSecret(input);
    const state = this.store.get(id);
    if (state.revision !== expected) throw new Error('Task revision conflict');
    return this.leased(state, async () => {
      const directory = state.worktree ?? state.repository;
      const snapshot = await repositorySnapshot(directory);
      const sourceScope = sourceFiles ? captureFileDependencies(snapshot, sourceFiles) : undefined;
      if (await fingerprint(directory) !== snapshot.fingerprint) throw new Error('Source changed during decision capture');
      return this.store.acceptDecision(id, expected, { ...request, sourceFingerprint: snapshot.fingerprint,
        ...(sourceScope ? { sourceScope } : {}),
      });
    });
  }
  async dispatch(id: string, checkpointOnly = false): Promise<TaskState> {
    let state = this.store.get(id);
    if (state.status !== 'CREATED') throw new Error('Task already dispatched; use resume');
    const repository = state.repository;
    const environment = await this.environment();
    if (environment.digest !== state.environmentDigest || await fingerprint(repository) !== state.baseline) throw new Error('Environment or repository changed before dispatch');
    const candidates = rankAgents(environment.choices, { role: 'lead', competence: this.policy.competence,
      complexity: this.policy.complexity, exact: this.policy.exact });
    if (!candidates.length) throw new Error('No eligible agent/model/effort; no implicit fallback');
    await this.leased(state, async () => {
      // Fence retries before Git changes the filesystem. Assignment follows exact package sizing.
      state = this.append(state, 'DISPATCH_STARTED', {});
      const isolated = await prepareWorktree(repository);
      state = this.append(state, 'WORKTREE_CREATED', isolated);
      const leadSnapshot = await repositorySnapshot(isolated.path);
      const leadFingerprint = leadSnapshot.fingerprint;
      state = this.store.checkDecisionSources(state.id, state.revision, leadSnapshot);
      const context = this.selectContext(state, candidates, 'lead', leadFingerprint);
      const choice = context.choice;
      state = context.state;
      const result = await this.adapters.find(a => a.id === choice.agent)!.execute({
        id: randomUUID(), taskId: state.id, cwd: isolated.path, role: 'lead', choice, prompt: context.prompt,
      });
      if (result.availability !== 'AVAILABLE') {
        state = this.append(state, 'TASK_BLOCKED', { reason: 'Lead unavailable: ' + failureReason(result) + '; reconcile preserved worktree before reassignment' });
        return;
      }
      const evidence = this.store.evidence({ text: redact(result.response), classification: 'PROJECT', source: 'agent-report:' + choice.agent, version: await fingerprint(isolated.path) });
      state = this.append(state, 'LEAD_FINISHED', { evidence });
      state = await this.observedTest(state, 'lead-verification');
      state = this.store.checkDecisionSources(state.id, state.revision, await repositorySnapshot(isolated.path));
      state = await this.consultReviewers(state, choice);
      if (state.status === 'BLOCKED') return;
      if (state.reviews.some(r => r.outcome === 'BLOCKED' || r.outcome === 'REQUEST_CHANGES')) {
        state = this.append(state, 'TASK_BLOCKED', { reason: 'Unresolved material review findings' }); return;
      }
      if (!state.reviews.some(r => r.outcome === 'APPROVE')) state = await this.observedTest(state, 'compensating-verification');
      const verifiedFingerprint = state.reviewAttempts?.[0]?.fingerprint ?? this.store.readEvidence(state.tests.at(-1)!.evidence).version;
      const checkpointFingerprint = await fingerprint(isolated.path);
      if (checkpointFingerprint !== verifiedFingerprint) {
        state = this.append(state, 'TASK_BLOCKED', { reason: 'Verified source changed before checkpoint; new verification required' }); return;
      }
      state = this.append(state, 'CHECKPOINT_SAVED', {
        cursor: state.revision, fingerprint: checkpointFingerprint, policyVersion: digest(this.policy),
        packageHash: context.hash, contextVersion: 1,
        ...(result.session ? { session: result.session } : {}),
      });
    });
    const persisted = this.store.get(state.id);
    return checkpointOnly || persisted.status === 'BLOCKED' ? persisted : this.resume(state.id);
  }
  /** Rehydrate the checkpointed lead without executing a model or exporting the patch. */
  async hydrateLead(id: string) {
    return this.leased(this.store.get(id), async () => {
      const state = this.store.get(id), choice = state.assignment, cp = state.checkpoint;
      if (state.status !== 'CHECKPOINTED' || !cp || !choice || !state.worktree) throw new Error('A checkpointed lead is required');
      const directory = state.worktree;
      const source = await fingerprint(directory);
      if (source !== cp.fingerprint || state.baseline !== await fingerprint(state.repository)) {
        throw new Error('Repository changed since verification; reconcile before hydration');
      }
      const session = typeof cp.session === 'string' ? cp.session : undefined;
      const adapter = this.adapters.find(a => a.id === choice.agent);
      const recipient = this.recipient(state, choice);
      const compatible = cp.policyVersion === digest(this.policy) && state.manifestDigest === this.policy.manifestDigest;
      const connection = compatible && session && adapter?.openContextSession &&
        (await this.environment()).digest === state.environmentDigest
        ? await adapter.openContextSession({ taskId: id, session, choice, role: 'lead', cwd: directory }).catch(() => undefined)
        : undefined;
      const channel = connection && connection.id === session && Number.isSafeInteger(connection.occupied) && connection.occupied >= 0
        ? connection : undefined;
      const sessionDigest = channel ? digest(channel.id) : undefined;
      const basis = channel && sessionDigest
        ? this.store.leadHydrationBasis(id, channel.acknowledgedHash, cp.packageHash, recipient, sessionDigest)
        : undefined;
      const checkpoint: Checkpoint | undefined = channel && basis ? {
        taskId: id, recipient, role: 'lead', session: channel.id, packageHash: channel.acknowledgedHash, cursor: basis.cursor,
        policyVersion: this.policy.policyVersion, fingerprint: basis.fingerprint, graphVersion: basis.graphVersion,
        contextVersion: basis.contextVersion,
      } : undefined;
      const material = state.tests.map(test => ({ ...this.store.readEvidence(test.evidence), id: test.evidence, mandatory: true }));
      const prepare = this.prepareContext(state, 'lead', source, material, channel ? { checkpoint, occupied: channel.occupied,
        session: { id: channel.id, valid: true, acknowledgedHash: channel.acknowledgedHash } } : undefined);
      const context = prepare(choice)(state);
      const prompt = JSON.stringify(context);
      if (await fingerprint(directory) !== source) throw new Error('Source changed during hydration');
      this.append(state, 'CONTEXT_PACKAGED', { hash: context.hash, kind: context.kind, role: 'lead',
        ...(context.base ? { base: context.base } : {}),
        basis: { cursor: state.revision, recipient, fingerprint: source, contextVersion: context.schemaVersion,
          graphVersion: context.graphVersion, ...(sessionDigest ? { sessionDigest } : {}) },
        evidence: context.evidence.map(e => e.id), toolSelection: context.toolSelection,
        allocation: context.allocation, estimatedInput: Buffer.byteLength(prompt, 'utf8') });
      if (!channel) return { delivery: 'HOST' as const, context };
      await channel.deliver(prompt);
      return { delivery: 'SESSION' as const, kind: context.kind, hash: context.hash };
    });
  }
  async resume(id: string): Promise<TaskState> {
    let state = this.store.get(id);
    if (state.status === 'COMPLETE' || state.status === 'READY') return state;
    if (state.status !== 'CHECKPOINTED' || !state.checkpoint || !state.worktree || !state.baseSha) {
      throw new Error('Interrupted execution requires artifact/process reconciliation; refusing duplicate dispatch');
    }
    return this.leased(state, async () => {
      // Export does not dispatch an agent. Recheck source/policy, not a provider's changing quota/auth clocks.
      if (state.manifestDigest !== this.policy.manifestDigest) throw new Error('Manifest changed; revalidation required');
      if (state.checkpoint!.policyVersion !== digest(this.policy) || state.checkpoint!.fingerprint !== await fingerprint(state.worktree!)) throw new Error('Checkpoint invalid; source or policy changed');
      if (state.baseline !== await fingerprint(state.repository)) throw new Error('Repository baseline drift');
      const patch = await exportPatch(state.repository, state.worktree!, state.baseSha!);
      const review = state.reviewAttempts?.[0];
      if (review && patch.hash !== review.patchHash) {
        return this.append(state, 'TASK_BLOCKED', { reason: 'Exported patch differs from the patch sent for review; reconcile preserved artifacts' });
      }
      state = this.append(state, 'PATCH_EXPORTED', patch);
      return state;
    });
  }
  operationRequest(id: string) {
    const state = this.store.get(id);
    if (state.status !== 'READY' || !state.patch || state.integration) throw new Error('No integration ready; interrupted operations require reconciliation');
    return { schemaVersion: 1, operation: 'integrate', taskId: id, repository: state.repository,
      revision: state.revision, baseline: state.baseline, patchHash: state.patch.hash,
      policyDigest: digest(this.policy), manifestDigest: state.manifestDigest, environmentDigest: state.environmentDigest };
  }
  operationDigest(id: string): string {
    return digest(this.operationRequest(id));
  }
  /** Host-owned human gate; deliberately absent from the MCP surface. */
  async integrate(id: string, receipt: unknown): Promise<TaskState> {
    if (!this.approvalAuthority) throw new Error('No trusted host approval authority configured; integration disabled');
    let state = this.store.get(id);
    return this.leased(state, async () => {
      state = this.store.get(id);
      const operation = this.operationDigest(id);
      if (state.tests.some(t => !t.passed) || !state.tests.length || state.reviews.some(r => ['BLOCKED', 'REQUEST_CHANGES'].includes(r.outcome))) throw new Error('Unresolved engineering gates');
      if (state.checkpoint?.policyVersion !== digest(this.policy) || state.manifestDigest !== this.policy.manifestDigest) throw new Error('Execution policy changed; integration requires revalidation');
      const approval = this.approvalAuthority!.verify(receipt, operation);
      // This event consumes the unique receipt and fences the task atomically before
      // Git can mutate files. A crash cannot make the receipt eligible for replay.
      state = this.append(state, 'INTEGRATION_STARTED', approval);
      await integratePatch(state.repository, state.baseline, state.patch!);
      state = this.append(state, 'INTEGRATED', { operationDigest: operation });
      state = this.append(state, 'TASK_COMPLETED', {});
      return state;
    });
  }
  report(id: string) {
    const state = this.store.get(id);
    return {
      id, status: state.status, tests: state.tests,
      independentReview: state.reviews.some(r => r.agent !== state.assignment?.agent && r.outcome === 'APPROVE'),
      reviews: state.reviews, degraded: state.degraded,
      reviewAttempts: state.reviewAttempts ?? [],
      estimatedContextInput: state.estimatedContextInput,
      engineeringDecisions: state.decisions ?? [],
      humanDecisions: state.integration ? [state.integration] : [],
      toolSelections: this.store.events(id).filter(e => e.type === 'CONTEXT_PACKAGED').map(e => e.payload),
      toolsExecutedByRuntime: [],
      limitations: [
        'Local execution evidence is not adapter/platform release certification.',
        'Optional tools are selected automatically, not executed by this runtime. Host tool calls require separate evidence. Learned routing is not enabled.',
        ...(!state.reviews.some(r => r.outcome === 'APPROVE') ? ['No independent review; compensating tests are not consensus.'] : []),
        'Worktrees and patches are retained for reconciliation; no destructive cleanup.',
      ],
    };
  }
}
