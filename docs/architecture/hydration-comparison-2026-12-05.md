# Full versus delta hydration in returning reviewer sessions

**Result, December 5, 2026.** Both approaches answered all ten scored fields correctly across two synthetic engineering reviews. Delta packages transferred 872 fewer bytes across the two follow-ups (13.1%). Provider-reported input fell by 149 tokens (0.25%). Total follow-up usage, including generated output, was 62,740 tokens for full context and 62,745 for delta. This run supports retaining the conservative full-context fallback.

| Fixture | Scored fields, full / delta | Package bytes, full / delta | Follow-up input tokens, full / delta | Follow-up elapsed seconds, full / delta |
|---|---:|---:|---:|---:|
| Retry threshold and observed trace | 5/5 · 5/5 | 3,286 / 2,877 | 29,926 / 29,875 | 28.3 / 25.6 |
| Binary patch cleanup and failed verification | 5/5 · 5/5 | 3,349 / 2,886 | 29,946 / 29,848 | 32.3 / 28.7 |

## What was tested

Each reviewer needed a fact available only in earlier events, the current rule replacing a previous decision, an observed numeric result, an engineering verdict, and recognition of one undocumented fact. Each correctly rejected the staged change and returned `UNKNOWN` for the undocumented fact. Neither arm omitted a requested field, applied a superseded decision, or asserted an unsupported answer.

The corpus uses the development runtime's decision projector and context packager at commit `8ea2f55`. For each fixture the experiment constructs one seed, a full refresh, and a delta refresh. Both refreshes have the same question, canonical task, current decisions, mandatory evidence, allocation, and omissions. Each delta references the hash and cursor of the seed and carries two new events. Automated assertions compare the reconstructed sequence against the seven full-package events. Package sizes are exact UTF-8 JSON bytes. Allocation occupancy is a fixed byte-based estimate shared across the two arms of each fixture.

Four independent Antigravity CLI 1.5.24 sessions ran on Windows x64, requesting `gemini-4-hydrogen-high` at high effort. All four received and acknowledged the applicable seed hash. Each then received one refresh via its exact conversation ID. Full ran first on one fixture and delta first on the other. The operator probe sent eight model turns, used separate empty Git fixtures under sandboxed plan mode, and rejected mismatched session IDs, incomplete streams and reported tool activity. Per-arm seed and follow-up usage, latency, scores, and prompt sizes are available in the [run record](../../peer-agents/experiments/results/2026-12-05-windows-agy.json).

## Interpretation and limits

The reduction in serialized history was measurable. Provider input also includes host context and retained conversation history. The provider reported roughly 27,000 cache-read tokens on each follow-up. The token columns reproduce its input counters; cache reads are recorded separately in the run record. No billing estimate was made. The elapsed times cover the CLI invocation.

There was one observation per arm per fixture, one provider/model selection, short histories, and no intervening turn or compaction. The full control was a returning session receiving a full refresh. This trial did not measure a fresh reviewer's ability to reconstruct an entire task, performance on production repositories, or concurrent session mutation. A model echoing the seed hash is an experimental control. Production delta delivery still requires an atomic check that the provider retains the expected package at send time.

## Reproduce

From `peer-agents`, run `npm run build`, then `node experiments/compare-hydration.mjs` for deterministic package comparison without provider calls. For the live paired experiment, run `node experiments/compare-hydration.mjs --live <absolute-agy-executable>`. Select the registered native executable and use its existing provider login. The command writes JSON to stdout and caps the run at eight attempted turns. Unscored arms include a reason and produce a nonzero exit. The [fixed corpus and grading rules](../../peer-agents/experiments/hydration-fixtures.mjs) are shared by both modes.
