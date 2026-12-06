// Source-checkout experiment. Ordinary tests and the default command never invoke a provider.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { antigravityCommand, parseAntigravityResult } from '../dist/antigravity.js';
import { runCapture } from '../dist/process.js';
import { childEnvironment } from '../dist/security.js';
import { normalizeFailure } from '../dist/runtime/adapters.js';
import { fixtures, grade, packages } from './hydration-fixtures.mjs';

const [mode, executable] = process.argv.slice(2);
const live = mode === '--live';
if ((mode && !live) || (live && (!executable || !path.isAbsolute(executable) || /\.(cmd|bat|ps1)$/i.test(executable))) ||
    process.argv.length > (live ? 4 : 2)) throw Error('Usage: node experiments/compare-hydration.mjs [--live ABSOLUTE_AGY_EXECUTABLE]');
const choice = { model: 'gemini-4-hydrogen-high', effort: 'high', fallback: false };
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const report = { corpusVersion: 1, live, model: live ? choice.model : null, effort: live ? choice.effort : null,
  platform: process.platform, architecture: process.arch, maxTurns: 8, turnsAttempted: 0, cases: [] };
const usedSessions = new Set();
if (live) {
  const version = await runCapture(executable, ['--version'], { env: childEnvironment(process.env, 'antigravity'), timeoutSeconds: 10 });
  const value = version.stdout.trim();
  if (version.code !== 0 || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value)) throw Error('Cannot identify Antigravity version');
  report.providerVersion = value;
}

async function turn(cwd, prompt, session) {
  if (report.turnsAttempted >= report.maxTurns || Buffer.byteLength(prompt) > 12000) throw Error('EXPERIMENT_BUDGET');
  const req = antigravityCommand({ cwd, prompt, choice, mode: 'READ_ONLY', sandboxMode: 'required', timeoutSeconds: 90 });
  if (session) req.args.push('--conversation', session);
  report.turnsAttempted++;
  const start = performance.now();
  const result = await runCapture(executable, req.args, { cwd, env: childEnvironment(process.env, 'antigravity'),
    input: req.input, timeoutSeconds: 100 });
  if (result.code !== 0 || result.timedOut || result.cancelled) throw Error(normalizeFailure(result.stderr, result.timedOut));
  if (result.stdoutTruncated || result.stderrTruncated) throw Error('INCOMPLETE_STREAM');
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (events.some(e => e.step_update?.tool_info || e.step_update?.tool_name)) throw Error('TOOL_ACTIVITY');
  const parsed = parseAntigravityResult(result);
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(parsed.conversationId ?? '') ||
      (session && parsed.conversationId !== session) || (!session && usedSessions.has(parsed.conversationId))) throw Error('SESSION_MISMATCH');
  usedSessions.add(parsed.conversationId);
  const usage = {};
  for (const key of ['input_tokens', 'cache_read_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens']) {
    const v = parsed.usage?.[key];
    usage[key] = Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  return { session: parsed.conversationId, response: parsed.response.trim(), metrics: {
    promptBytes: Buffer.byteLength(prompt), latencyMs: Math.round(performance.now() - start), usage } };
}

for (const [index, fixture] of fixtures.entries()) {
  const { seed, full, delta } = packages(fixture);
  const strSeed = JSON.stringify(seed);
  const item = { fixture: fixture.id, seedBytes: bytes(seed), fullBytes: bytes(full), deltaBytes: bytes(delta),
    retainedEvents: seed.events.length, newEvents: delta.events.length, arms: [] };
  report.cases.push(item);
  if (!live) continue;
  for (const packet of index % 2 ? [delta, full] : [full, delta]) {
    const arm = { kind: packet.kind };
    item.arms.push(arm);
    const cwd = await mkdtemp(path.join(tmpdir(), 'peer-hydration-rd-'));
    try {
      const init = await runCapture('git', ['init', '--quiet'], { cwd, env: childEnvironment(), timeoutSeconds: 10 });
      if (init.code !== 0) throw Error('FIXTURE_INIT');
      const first = await turn(cwd, 'Synthetic review experiment. Use no tools or files. Retain this baseline for the next turn. Reply only with its hash.\n' + strSeed);
      arm.seed = first.metrics;
      if (first.response !== seed.hash) throw Error('UNACKNOWLEDGED_PACKAGE');
      const result = await turn(cwd, 'Synthetic review experiment. Use no tools or files. Answer the package question using the current package and your retained baseline. Current decisions supersede historical ones. Return only one JSON object with the requested fields and exact value types.\n' + JSON.stringify(packet), first.session);
      arm.followup = result.metrics;
      const response = result.response.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
      let answer;
      try { answer = JSON.parse(response); } catch { throw Error('INVALID_ANSWER'); }
      if (!answer || Array.isArray(answer) || typeof answer !== 'object') throw Error('INVALID_ANSWER');
      arm.score = grade(fixture, answer);
      arm.status = 'SCORED';
    } catch (error) {
      arm.status = 'UNSCORED';
      arm.reason = /^[A-Z_]+$/.test(error.message) ? error.message : 'PROBE_FAILED';
      process.exitCode = 1;
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
console.log(JSON.stringify(report, null, 2));
