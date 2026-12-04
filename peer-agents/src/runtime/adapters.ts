import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { parseCodexCatalog, validateChoice, type Effort } from '../model-policy.js';
import { runCapture } from '../process.js';
import { antigravityCommand, discoverAntigravityModels, parseAntigravityResult } from '../antigravity.js';
import { childEnvironment, redact, assertNonSecret } from '../security.js';
import type { AgentAdapter, AgentResult, Authentication, Availability, Choice, Invocation, Observation, Role } from './contracts.js';
import { bindResourceChoices, inspectResourceChoices, resourceNextAction, resourceBindingSchema,
  type ResourceSource, type ResourceContext, type ResourceDiagnostic } from './resource-routing.js';
import { digest } from './identity.js';
import type { EnvironmentManager } from './environment.js';
import { recordInvocationFailure } from './resource-feedback.js';
import type { ResourceInvocation } from './resource-invocations.js';
import { reviewOutcomeSchema } from './review-policy.js';

export const adapterConfigSchema = z.object({
  id: z.enum(['codex', 'antigravity']), executable: z.string().min(1).optional(),
  experimental: z.boolean().default(false),
  sandboxMode: z.enum(['required', 'permissions-only']).default('required'),
  resources: resourceBindingSchema.optional(),
  profiles: z.array(z.object({
    model: z.string().min(1), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    competence: z.number().min(0).max(10), cost: z.number().nonnegative(),
    contextWindow: z.number().int().positive(), latency: z.number().nonnegative().default(1),
  }).strict()).default([]),
}).strict();
type Config = z.input<typeof adapterConfigSchema>;
type Provider = 'codex' | 'antigravity';
type AdapterResourceStore = ResourceSource & Partial<Pick<EnvironmentManager, 'recordResourceObservation' | 'canWriteResourceObservations'
  | 'beginResourceInvocation' | 'finishResourceInvocation'>>;
export type ResourceDoctorReport = {
  frontend: Provider; status: 'ELIGIBLE' | 'BLOCKED' | 'NOT_RESOURCE_BOUND';
  reason?: string; nextAction?: string; catalogRevision?: number;
  diagnostics: ResourceDiagnostic[];
};

const permissionFailure = /permission.*denied|policy.*block|auto-denied|soft-denied|denied actions|blocked by a required permission|required the ["']?command["']? permission|exebox:|sandbox configuration/i;

export function normalizeFailure(message: string, timedOut: boolean): Availability {
  if (timedOut) return 'TIMEOUT';
  if (permissionFailure.test(message)) return 'POLICY_BLOCKED';
  if (/quota.*(?:exhaust|exceed)|usage limit/i.test(message)) return 'QUOTA_EXHAUSTED';
  if (/rate.?limit|too many requests|(?:^|\bhttp(?:\/\d(?:\.\d)?)?\s+|\bstatus(?: code)?\s*[:=]?\s*)429\b/im.test(message)) return 'RATE_LIMITED';
  if (/unauthenticated|not authenticated|authentication (?:is )?(?:required|failed|expired)|(?:require[sd]?|failed) (?:to )?authenticat|please (?:log.?in|sign.?in)|not logged in/i.test(message)) return 'AUTH_REQUIRED';
  if (/model.*(?:unavailable|not found|unsupported)/i.test(message)) return 'MODEL_UNAVAILABLE';
  if (/service unavailable|connection refused|(?:^|\bhttp(?:\/\d(?:\.\d)?)?\s+|\bstatus(?: code)?\s*[:=]?\s*)503\b/im.test(message)) return 'SERVICE_UNAVAILABLE';
  return 'EXECUTION_ERROR';
}

// stdout is a JSON event stream. Only a provider error before any tool or agent
// output can establish an outage. Partial work and ambiguous exits require reconciliation.
function classifyFailedStream(provider: Provider, events: unknown[], stderr: string): Availability {
  if (!events.length) return normalizeFailure(stderr, false);
  if (provider === 'antigravity') {
    const terminal = z.object({ event: z.literal('result'), result: z.object({
      status: z.enum(['ERROR', 'FAILED', 'FAILURE']), error: z.union([z.string(), z.object({ message: z.string() })]),
      denied_actions: z.array(z.unknown()).optional(), response: z.string().nullable().optional(),
    }) }).safeParse(events.at(-1));
    const preceding = events.slice(0, -1);
    if (!terminal.success || preceding.length > 1 ||
      preceding.some(event => !z.object({ event: z.literal('init') }).safeParse(event).success)) return 'EXECUTION_ERROR';
    const { error, denied_actions, response } = terminal.data.result;
    if (denied_actions?.length) return 'POLICY_BLOCKED';
    if (response?.trim()) return 'EXECUTION_ERROR';
    return normalizeFailure(stderr + '\n' + (typeof error === 'string' ? error : error.message), false);
  }
  const diagnostics = [stderr];
  for (const item of events) {
    const parsed = z.object({ type: z.enum(['thread.started', 'turn.started', 'error', 'turn.failed']),
      message: z.string().optional(), error: z.object({ message: z.string() }).optional() }).safeParse(item);
    if (!parsed.success) return 'EXECUTION_ERROR';
    const event = parsed.data;
    if (event.type === 'error' || event.type === 'turn.failed') {
      const message = event.type === 'error' ? event.message : event.error?.message;
      if (!message) return 'EXECUTION_ERROR';
      diagnostics.push(message);
    }
  }
  return normalizeFailure(diagnostics.join('\n'), false);
}
export function providerCommand(provider: Provider, input: Pick<Invocation, 'cwd' | 'role' | 'choice' | 'prompt'>,
  sandboxMode: 'required' | 'permissions-only' = 'required') {
  if (provider === 'codex') return {
    args: ['--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ephemeral', '--json',
      '--cd', input.cwd, '--sandbox', input.role === 'lead' ? 'workspace-write' : 'read-only',
      '--config', 'model_reasoning_effort=' + JSON.stringify(input.choice.effort),
      '--config', 'mcp_servers.peer-agents.enabled=false', '--config', 'mcp_servers.peer-capabilities.enabled=false',
      '--model', input.choice.model, '-'],
    input: input.prompt,
  };
  return antigravityCommand({ cwd: input.cwd, prompt: input.prompt,
    choice: { model: input.choice.model, effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).parse(input.choice.effort), fallback: false },
    mode: input.role === 'lead' ? 'IMPLEMENT' : 'READ_ONLY', timeoutSeconds: 600, sandboxMode });
}
async function executable(config: Config): Promise<string> {
  if (config.executable) {
    if (/\.(cmd|bat|ps1)$/i.test(config.executable)) throw new Error('Native executable required; shell shims are not accepted');
    return config.executable;
  }
  if (config.id === 'antigravity') return process.env.PEER_AGY_BIN ?? 'agy';
  if (process.env.PEER_CODEX_BIN) return process.env.PEER_CODEX_BIN;
  if (process.platform !== 'win32') return 'codex';
  const root = path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai');
  async function find(dir: string, depth: number): Promise<string | undefined> {
    if (depth > 6 || !existsSync(dir)) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'codex.exe') return full;
      if (entry.isDirectory()) { const result = await find(full, depth + 1); if (result) return result; }
    }
  }
  return await find(root, 0) ?? 'codex.exe';
}
const reviewerInstructions = '\nReturn ONLY JSON: {"outcome":"APPROVE|REQUEST_CHANGES|BLOCKED","findings":["material findings with source evidence"]}.';
export class ProviderAdapter implements AgentAdapter {
  readonly id: Provider;
  promptOverhead(role: Role): number {
    return role === 'reviewer' ? Buffer.byteLength(reviewerInstructions, 'utf8') : 0;
  }
  private config: z.output<typeof adapterConfigSchema>;
  private resourceFeedbackFailed = false;
  constructor(config: Config, private verification?: Observation, private capture: typeof runCapture = runCapture,
    private resourceSource?: AdapterResourceStore) {
    assertNonSecret(config);
    this.config = adapterConfigSchema.parse(config); this.id = config.id;
    if (this.config.resources && !resourceSource) throw new Error('Bound adapter requires resource state');
  }
  loginInstructions(): string {
    return this.id === 'codex' ? 'Run the official codex login command, then verify the selected model.'
      : 'Run an interactive agy session and complete official sign-in, then verify the selected model.';
  }
  private async discoverProfiles(): Promise<{ observation: Observation; choices: Choice[]; resourceContext?: ResourceContext }> {
    const observation: Observation = { component: this.id, presence: 'DISCOVERED', authentication: 'UNKNOWN',
      verification: 'UNVERIFIED', observedAt: new Date().toISOString(), scope: 'CLI discovery only' };
    let command: string;
    try {
      command = await executable(this.config);
      const version = await this.capture(command, ['--version'], { timeoutSeconds: 10, env: childEnvironment(process.env, this.id) });
      if (version.code !== 0) return { observation: { ...observation, verification: 'UNAVAILABLE' }, choices: [] };
      observation.presence = 'INSTALLED'; observation.version = redact(version.stdout || version.stderr).trim().slice(0, 128);
    } catch { return { observation: { ...observation, verification: 'UNAVAILABLE' }, choices: [] }; }
    let codexModels: ReturnType<typeof parseCodexCatalog> = [];
    let agyModels: string[] = [];
    if (this.id === 'codex') {
      try {
        codexModels = parseCodexCatalog(JSON.parse(await readFile(path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'models_cache.json'), 'utf8')));
      } catch { /* absent catalog never implies model access */ }
      const auth = await this.capture(command, ['login', 'status'], { timeoutSeconds: 10, env: childEnvironment(process.env, 'codex') });
      const status = auth.stdout + auth.stderr;
      observation.authentication = auth.code === 0 && /logged in/i.test(status) ? 'AUTHENTICATED'
        : /not logged in|authentication required/i.test(status) ? 'AUTH_REQUIRED' : 'UNKNOWN';
    } else {
      agyModels = (await discoverAntigravityModels({ command, capture: this.capture })()).models;
    }
    if (!this.config.resources && this.verification?.verification === 'VERIFIED' && this.verification.version === observation.version &&
      this.verification.expiresAt && Date.parse(this.verification.expiresAt) > Date.now()) {
      observation.authentication = 'AUTHENTICATED';
      observation.verification = 'VERIFIED'; observation.scope = this.verification.scope;
      observation.expiresAt = this.verification.expiresAt;
    }
    const choices: Choice[] = [];
    for (const profile of this.config.profiles) {
      try { validateChoice(this.id, profile.model, profile.effort, codexModels, agyModels); } catch { continue; }
      choices.push({
        agent: this.id, model: profile.model, effort: profile.effort, efforts: this.id === 'codex'
          ? codexModels.find(c => c.model === profile.model)!.efforts : [profile.effort],
        roles: ['lead', 'reviewer', 'consultant'], competence: profile.competence, cost: profile.cost,
        latency: profile.latency, contextWindow: profile.contextWindow,
        authentication: observation.authentication,
        availability: this.config.experimental ? 'AVAILABLE_LIMITED' : 'POLICY_BLOCKED',
        provider: this.id, quotaPool: this.id + ':provider-owned-account',
      });
    }
    if (this.config.resources) {
      const resourceContext = { frontendVersion: digest({ version: observation.version }),
        configurationDigest: digest({ config: this.config, command }) };
      return { observation, resourceContext, choices };
    }
    return { observation, choices };
  }
  async discover() {
    if (this.resourceFeedbackFailed) throw new Error('RESOURCE_FEEDBACK_FAILED');
    const result = await this.discoverProfiles();
    if (this.config.resources && result.resourceContext) {
      result.choices = bindResourceChoices(this.resourceSource!, this.id, this.config.resources, result.resourceContext, result.choices);
    }
    return result;
  }
  /** Discovery commands only. Never invokes a model or persists/renews evidence. */
  async resourceDoctor(): Promise<ResourceDoctorReport> {
    if (!this.config.resources) return { frontend: this.id, status: 'NOT_RESOURCE_BOUND', diagnostics: [],
      nextAction: 'Legacy adapter configuration has no resource binding. No scoped readiness claim is made.' };
    try {
      if (this.resourceFeedbackFailed) throw new Error('RESOURCE_FEEDBACK_FAILED');
      const result = await this.discoverProfiles();
      if (!result.resourceContext) return { frontend: this.id, status: 'BLOCKED', reason: 'CLI_UNAVAILABLE', diagnostics: [],
        nextAction: 'Check the official CLI installation and configured executable; no model was invoked.' };
      const report = inspectResourceChoices(this.resourceSource!, this.id, this.config.resources, result.resourceContext, result.choices);
      return { frontend: this.id, status: report.choices.length ? 'ELIGIBLE' : 'BLOCKED',
        catalogRevision: report.catalogRevision, diagnostics: report.diagnostics };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const reason = Object.hasOwn(resourceNextAction, message) ? message as keyof typeof resourceNextAction : 'INSPECTION_FAILED';
      return { frontend: this.id, status: 'BLOCKED', reason, nextAction: resourceNextAction[reason], diagnostics: [] };
    }
  }
  async verify(cwd: string): Promise<Observation> {
    if (this.config.resources) throw new Error('Resource-bound adapters require a trusted scoped verification collector; legacy verify is not scoped');
    const discovery = await this.discover();
    const choice = discovery.choices[0];
    if (!choice) throw new Error('No valid exact model profile to verify');
    if (!this.config.experimental) throw new Error('Live adapters are not certified; explicit experimental opt-in is required');
    const result = await this.invoke({ id: 'verification', taskId: 'verification', cwd, role: 'consultant', choice,
      prompt: 'Do not use tools, read files, change anything, or delegate. Reply with only PEER_OK.' });
    const verified = result.availability === 'AVAILABLE' && result.response.trim() === 'PEER_OK';
    this.verification = { ...discovery.observation,
      authentication: verified ? 'AUTHENTICATED' : result.availability === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'UNKNOWN',
      verification: verified ? 'VERIFIED' : 'UNAVAILABLE', scope: 'model response only (tools unverified): ' + choice.model,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), reason: result.availability,
    };
    return this.verification;
  }
  async execute(input: Invocation): Promise<AgentResult> {
    const depth = Number(process.env.PEER_AGENTS_DEPTH ?? 0);
    if (!Number.isSafeInteger(depth) || depth !== 0) return { availability: 'POLICY_BLOCKED', response: 'Recursive dispatch prohibited' };
    if (this.resourceFeedbackFailed) return { availability: 'POLICY_BLOCKED', response: 'Resource feedback failed; environment repair and revalidation required' };
    const { choices } = await this.discover();
    const selected = choices.find(c => c.agent === this.id && c.agent === input.choice.agent &&
      c.model === input.choice.model && c.efforts.includes(input.choice.effort)
      && c.provider === input.choice.provider && c.contextWindow >= input.choice.contextWindow
      && (!this.config.resources || c.roles.includes(input.role) && c.resource?.scope.effort === input.choice.effort)
      && digest(c.resource ?? null) === digest(input.choice.resource ?? null)
      && ['AUTHENTICATED', 'NOT_REQUIRED'].includes(c.authentication)
      && ['AVAILABLE', 'AVAILABLE_LIMITED', 'QUOTA_LOW'].includes(c.availability));
    if (!selected) {
      return { availability: 'POLICY_BLOCKED', response: 'Exact choice/authentication/experimental policy not satisfied' };
    }
    if (this.config.resources && (!this.resourceSource?.recordResourceObservation ||
      !this.resourceSource.beginResourceInvocation || !this.resourceSource.finishResourceInvocation ||
      this.resourceSource.canWriteResourceObservations?.() !== true)) {
      return { availability: 'POLICY_BLOCKED', response: 'Bound execution requires writable resource feedback state' };
    }
    let intent: ResourceInvocation | undefined;
    if (selected.resource) {
      try { intent = this.resourceSource!.beginResourceInvocation!(selected.resource, input.id, input.taskId); }
      catch { return { availability: 'POLICY_BLOCKED', response: 'Durable invocation reservation failed; inspect resource state before retrying' }; }
    }
    let result: AgentResult;
    try { result = await this.invoke({ ...input, choice: { ...selected, effort: input.choice.effort } }); }
    catch { result = { availability: 'EXECUTION_ERROR', response: 'Provider invocation failed; raw diagnostics withheld' }; }
    if (!intent || !selected.resource) return result;
    try {
      const source = this.resourceSource!;
      if (!['AVAILABLE', 'AVAILABLE_LIMITED', 'QUOTA_LOW'].includes(result.availability)) {
        const resourceFeedback = await recordInvocationFailure({
          readResources: revision => source.readResources(revision),
          getResourceObservation: scope => source.getResourceObservation(scope),
          recordResourceObservation: (value, expected) => source.recordResourceObservation!(value, expected),
        }, selected.resource, result.availability);
        result = { ...result, resourceFeedback };
      }
      // Persist negative feedback before lifting the fence. Any storage failure
      // leaves the original intent pending across process restart.
      source.finishResourceInvocation!(intent, result.availability);
      return result;
    } catch {
      this.resourceFeedbackFailed = true;
      return { availability: 'EXECUTION_ERROR', resourceFeedback: 'FAILED',
        response: 'Invocation completion could not be persisted; reconcile preserved task artifacts and environment state before further dispatch' };
    }
  }
  private async invoke(input: Invocation): Promise<AgentResult> {
    const prompt = input.role === 'reviewer' ? input.prompt + reviewerInstructions : input.prompt;
    const request = providerCommand(this.id, { ...input, prompt }, this.config.sandboxMode);
    try {
      const result = await this.capture(await executable(this.config), request.args, {
        cwd: input.cwd, timeoutSeconds: 615, input: request.input, signal: input.signal,
        maxOutputBytes: this.id === 'antigravity' ? 8 * 1024 * 1024 : undefined,
        env: { ...childEnvironment(process.env, this.id), PEER_AGENTS_DEPTH: '1', PEER_AGENTS_ALLOWED_ROOTS: input.cwd },
      });
      if (result.timedOut || result.cancelled) return { availability: 'TIMEOUT', response: 'Provider invocation interrupted' };
      if (result.stdoutTruncated || result.stderrTruncated || result.code === null) {
        return { availability: 'EXECUTION_ERROR', response: 'Incomplete provider result' };
      }
      if (permissionFailure.test(result.stderr)) return { availability: 'POLICY_BLOCKED', response: 'Provider permission denied' };
      const events = result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      if (result.code !== 0 || (this.id === 'antigravity' && events.at(-1)?.event === 'result' && events.at(-1)?.result?.status !== 'SUCCESS')) {
        return { availability: classifyFailedStream(this.id, events, result.stderr), response: 'Provider invocation failed; raw diagnostics withheld' };
      }
      let response: string;
      let session: string | undefined;
      if (this.id === 'antigravity') {
        let parsed: ReturnType<typeof parseAntigravityResult>;
        try { parsed = parseAntigravityResult(result); }
        catch (error) {
          if (error instanceof Error && permissionFailure.test(error.message)) return { availability: 'POLICY_BLOCKED', response: 'Provider permission denied' };
          throw error;
        }
        if (parsed.toolFailures.length) return { availability: 'EXECUTION_ERROR', response: 'Provider reported tool failures; review is not verified' };
        response = parsed.response; session = parsed.conversationId;
      } else {
        if (events.at(-1)?.type !== 'turn.completed' || events.some(event => event.type === 'turn.failed' || event.type === 'error')) {
          return { availability: 'EXECUTION_ERROR', response: 'Provider turn failed or did not complete' };
        }
        response = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text ?? '';
      }
      if (!response.trim()) return { availability: 'EXECUTION_ERROR', response: 'Empty provider response' };
      const review = input.role === 'reviewer' ? reviewOutcomeSchema.parse(JSON.parse(response)) : undefined;
      return { availability: 'AVAILABLE', response: redact(response), ...(session ? { session } : {}), ...(review ? { review } : {}) };
    } catch { return { availability: 'EXECUTION_ERROR', response: 'Provider execution or result validation failed; no raw diagnostic persisted' }; }
  }
}
