// Operator-only live probe. Run after npm run build. Never imported by production adapters.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravityCommand, parseAntigravityResult } from '../dist/antigravity.js';
import { runCapture } from '../dist/process.js';
import { childEnvironment } from '../dist/security.js';
import { normalizeFailure } from '../dist/runtime/adapters.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validSelection = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

function request(provider, model, effort, cwd, prompt, session) {
  if (provider === 'antigravity') {
    const req = antigravityCommand({ cwd, prompt, choice: { model, effort, fallback: false },
      mode: 'READ_ONLY', sandboxMode: 'required', timeoutSeconds: 90 });
    if (session) req.args.push('--conversation', session);
    return req;
  }
  // The ordinary adapter uses --ephemeral. Only this probe creates a retained synthetic session.
  const args = ['--ask-for-approval', 'never', '--sandbox', 'read-only', 'exec'];
  if (session) args.push('resume');
  args.push('--ignore-user-config', '--ignore-rules', '--json', '--model', model,
    '--config', 'model_reasoning_effort=' + JSON.stringify(effort));
  if (session) args.push(session);
  args.push('-');
  return { args, input: prompt + '\n' };
}

function readTurn(provider, result) {
  if (result.timedOut || result.cancelled) return { failure: 'TIMEOUT_OR_CANCELLED' };
  if (result.stdoutTruncated || result.stderrTruncated) return { failure: 'INCOMPLETE_STREAM' };
  if (result.code !== 0) return { failure: normalizeFailure(result.stderr + '\n' + result.stdout, false) };
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (provider === 'antigravity') {
    if (events.some(e => e.step_update?.tool_info || e.step_update?.tool_name)) return { failure: 'TOOL_ACTIVITY' };
    const parsed = parseAntigravityResult(result);
    return { session: parsed.conversationId, text: parsed.response };
  }
  const started = events.filter(e => e.type === 'thread.started');
  const messages = events.filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message');
  if (events.some(e => e.item && !['agent_message', 'reasoning'].includes(e.item.type))) return { failure: 'TOOL_ACTIVITY' };
  if (started.length !== 1 || messages.length !== 1 || events.filter(e => e.type === 'turn.completed').length !== 1 ||
      events.at(-1)?.type !== 'turn.completed' ||
      events.some(e => e.type === 'error' || e.type === 'turn.failed')) return { failure: 'UNCONFIRMED_TURN' };
  return { session: started[0].thread_id, text: messages[0].item.text };
}

export async function qualifySession({ provider, model, effort, executable, cwd }, capture = runCapture) {
  if (!['codex', 'antigravity'].includes(provider) || !validSelection.test(model) ||
      !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) throw Error('Invalid provider selection');
  const marker = randomUUID();
  const report = { provider, model, effort, namedRecall: 'UNVERIFIED', atomicContextDelivery: 'UNVERIFIED',
    phase: 'START', turnsAttempted: 0 };
  let session;
  for (const phase of ['START', 'RESUME']) {
    report.phase = phase;
    const prompt = phase === 'START'
      ? 'Synthetic session test. Use no tools. Remember the marker ' + marker + '. Reply only READY.'
      : 'Use no tools. Reply with only the marker from the previous turn.';
    const req = request(provider, model, effort, cwd, prompt, session);
    report.turnsAttempted++;
    try {
      const result = await capture(executable, req.args, { cwd, env: childEnvironment(process.env, provider), input: req.input, timeoutSeconds: 100 });
      const turn = readTurn(provider, result);
      if (turn.failure) return { ...report, reason: turn.failure };
      if (!uuid.test(turn.session ?? '') || (session && session !== turn.session)) return { ...report, reason: 'UNCONFIRMED_SESSION' };
      if (turn.text?.trim() !== (phase === 'START' ? 'READY' : marker)) return { ...report, reason: 'RESPONSE_MISMATCH' };
      session = turn.session;
    } catch (error) {
      const reason = normalizeFailure(error instanceof Error ? error.message : '', false);
      return { ...report, reason: reason === 'EXECUTION_ERROR' ? 'INVALID_STREAM_OR_LAUNCH_FAILURE' : reason };
    }
  }
  return { ...report, namedRecall: 'VERIFIED' };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [provider, model, effort, executable] = process.argv.slice(2);
  if (!provider || !model || !effort || !executable || !path.isAbsolute(executable) || /\.(cmd|bat|ps1)$/i.test(executable)) {
    throw Error('Usage: node scripts/qualify-session.mjs <codex|antigravity> <model> <effort> <absolute native executable>');
  }
  const cwd = await mkdtemp(path.join(tmpdir(), 'peer-session-probe-'));
  try {
    const init = await runCapture('git', ['init', '--quiet'], { cwd, timeoutSeconds: 15, env: childEnvironment() });
    if (init.code !== 0) throw Error('Unable to initialize isolated fixture');
    const version = await runCapture(executable, ['--version'], { cwd, env: childEnvironment(process.env, provider), timeoutSeconds: 15 });
    const match = /^(?:codex-cli )?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.exec(version.stdout.trim());
    if (version.code !== 0 || !match) throw Error('Unable to identify the provider CLI version');
    const report = { version: match[1], platform: process.platform, architecture: process.arch,
      ...await qualifySession({ provider, model, effort, executable, cwd }) };
    console.log(JSON.stringify(report));
    if (report.namedRecall !== 'VERIFIED') process.exitCode = 1;
  } finally { await rm(cwd, { force: true, recursive: true }); }
}
