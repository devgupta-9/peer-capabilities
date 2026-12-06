# Implementation ledger

### 2026-12-05 — Paired full/delta reviewer experiment

Both arms answered 10/10 fields correctly on two fixed tasks. Deltas reduced serialized follow-up context by 13.1%. Provider-reported input fell by 0.25%, with essentially equal total follow-up tokens. Production adapters still use full hydration.
[Method, measurements, limitations and reproduction](hydration-comparison-2026-12-05.md)

### 2026-12-04 — Live provider session qualification

Named-session recall passed on Windows x64 with the registered Codex and Antigravity executables and the desktop Codex executable. The two Codex versions accepted different model selections. The adapters retain full hydration pending a verified conditional-delivery mechanism.
[Exact versions, probe results and qualification gate](unified-context-baseline.md#live-provider-session-qualification-on-windows-x64)

### 2026-12-04 — Phase 5 checkpoint validation and lead hydration

The development CLI and task MCP can refresh a checkpointed lead before patch export.
A session-aware adapter can deliver a delta after matching its retained package to a durable task event.
Current Codex and Antigravity adapters return full context to the host. Restart, changed source,
session loss, failed delivery and budget exhaustion are covered by fixture tests.
[Command, transport contract and fallback behavior](unified-context-baseline.md#checkpointed-lead-hydration)

### 2026-11-24 — Phase 5 adaptive context allocation

Lead and reviewer dispatch now size the full serialized package for each eligible
model in scheduler order. Preset, role, complexity, model window, reserves and
remaining task input determine the allocation. Required evidence can exceed the
soft retrieval target. When no eligible model fits the hard limits, the task
records a blocked result before provider execution. An explicit model selection
remains binding.

Each packaged context reserves its estimated input in the same SQLite transaction
as its event. Reopen and replay preserve the total. Candidates rejected during
sizing consume neither an assignment nor a review attempt. Current
adapters use fresh sessions; provider usage and cache telemetry remain unmeasured.
[Configuration and compatibility](../runtime-guide.md#adaptive-context-budgets)

On 2026-12-03 the Windows build on Node 24.18.0 passed all 311 tests, including
ten adaptive allocation regressions and the installed-package test. The suite ran
from `peer-agents` with `npm exec --call="node --test --test-concurrency=1 test/*.test.mjs"`.
This gives the package-install test its npm launcher and limits concurrency on
the development machine. The dependency audit reported zero production
vulnerabilities. The package dry run included the allocator in a 101-file
package and excluded the local Graphify index. Cross-platform CI and live
provider qualification for this increment remain pending.

2026-11-22 adds bounded reviewer replacement to the development runtime. Operators
can set a budget of 1–4 attempts. After a confirmed availability failure, the
scheduler discovers eligible reviewers again and excludes attempted agents and
affected quota pools. Each attempt binds the exact selection, context, worktree
fingerprint and patch hash to task history. A different export on resume blocks
integration. A failed resource-feedback write blocks progress in the same
transaction that records the review outcome. Older histories remain readable.

Replacement runs through the generic adapter registry. The stock two-adapter
CLI can perform one independent review or use compensating verification when
that reviewer is unavailable. Multi-reviewer replacement currently has fixture
coverage. [Configuration and limitations](../runtime-guide.md#bounded-reviewer-replacement)

Windows verification on Node 24.18.0 passed type-checking, compilation and all
301 tests. Regressions cover availability classification, quota-pool aliases,
interrupted attempts, failed feedback, legacy review replay and an export whose
bytes change while its worktree fingerprint stays the same. The publication
scan checked 184 files with zero findings. The production dependency audit
reported zero vulnerabilities. The package dry run included 99 files and
excluded the local Graphify index. This increment is local and uncommitted.
Remote CI, deployment and live-provider qualification remain pending.

2026-11-18 release update: the source-dependency, evidence-archival and durable
invocation slices were committed on `phase1-runtime`, passed all four exact-commit
CI jobs and were deployed to the three existing Codex/Antigravity bridge launchers.
The [deployment record](local-deployment-2026-11-18.md) records package identity,
verification, backups and independent task/environment schema compatibility.
This supersedes the earlier local/uncommitted/undeployed snapshots below.

2026-11-18 adds durable invocation fencing for opt-in resource-bound adapters.
An environment transaction reserves the exact verified scope before a provider
call. Pending calls survive process death, block later dispatch and appear in
resource doctor. Successful calls retain the original proof/expiry; failed calls
persist negative feedback before releasing their reservation. Completion storage
failure preserves the fence. A trusted library reconciliation path requires fresh
verification and process/artifact reconciliation; it cannot resume tasks or grant
approval. The first reservation upgrades environment schema 1 to 2 independently
of task evidence archival. [ADR-012](../decisions/012-durable-resource-invocations.md)
This increment remains local, uncommitted and undeployed. Verification is recorded
in the resource-contract continuation; no live-provider certification is implied.
Windows build and **284/284** full-suite tests passed, including seven new invocation
cases and all existing archival tests. Publication scan: 181 files, zero findings.
Production audit: zero vulnerabilities. Package dry-run: 97 files. Remote CI is pending.

2026-11-13 adds local reversible evidence archival and restoration. Explicit
operator plans bind scope and storage state. Apply atomically replaces selected
WARM/COLD bodies, migrates the task schema to version 2 and records an append-only
receipt. Exact reads, hydration and historical replay decode original records.
Restoration preserves their original bytes and metadata. Deployment and remote CI
remain pending. [Storage decision](../decisions/011-evidence-archival.md)
Windows build and the **276/276** full-suite run passed. A subsequently added
process-termination recovery regression also passed independently. Eleven new
archival cases now cover exact restoration, replay, eligibility, stale plans,
interrupted writes, schema compatibility, corruption, bounds and CLI/MCP reads.
The publication scan checked 179 files with zero findings. Production dependencies
had zero reported vulnerabilities, and the package dry-run included 95 files.

2026-11-13 adds explicit file dependencies to the local Unified Context runtime.
Trusted authoring captures file scopes from the existing canonical Git traversal.
Recorded source checks preserve active decisions across unrelated edits and stale
decisions whose declared content, mode or index dependencies changed. Legacy
repository-wide behavior, accepted evidence provenance and replay remain supported.
This increment extends the development runtime. [Contract](unified-context-baseline.md#explicit-source-dependencies--2026-11-13)
Windows build and **266/266** tests passed, including 12 new regressions. The
current-content scan checked 176 files with zero findings, the production audit
reported zero vulnerabilities, and the package dry-run contained 93 files.
GitHub Actions records cross-platform checks for each pushed commit, including
POSIX mode-change coverage. Deployment and live provider qualification remain pending.

2026-11-10 adds task-scoped evidence query/read surfaces for CLI and MCP, lexical
selection for runtime hydration, and repository-wide retention planning. Required
decision/test/link evidence is protected. Historical bodies remain retrievable,
query cursors bind task revisions, and complete records obey explicit byte budgets.
HOT/WARM/COLD recommendations preserve all records in physical HOT storage.
Physical archival and deletion require later recovery qualification. See the
[current baseline](unified-context-baseline.md#selective-retrieval-and-retention-planning--2026-11-10).
Windows build and **254/254** tests passed, including eight new retrieval/retention
regressions and expanded MCP checks. The publication scan checked 174 files with
zero findings, production dependencies had zero reported vulnerabilities, and the
package dry-run contained 93 files including both new context modules. The
implementation was committed and pushed as `d383513`, passed all four remote CI
jobs, and was deployed to the three existing Codex/Antigravity bridge registrations.
See the [deployment and recovery record](local-deployment-2026-11-10.md). Jev's
advisory review was inconclusive, Graphify had no project index, and AGY's review
was rejected by a model/effort mismatch. Local verification establishes this slice.

2026-11-08: the first [Unified Context lifecycle slice](unified-context-baseline.md)
adds evidence-backed task decisions, transactional supersession and explicit stale
source handling. Runtime lead/reviewer hydration carries protected linked evidence
and distinguishes obsolete historical statements from current meaning. Single-agent
tasks invalidate stale decisions after edits too. Full-record evidence integrity
and decision-linked replay fail closed on corruption. Trusted library authoring
only; live provider gates and human approval boundaries remain in force.
Windows build and **246/246** tests passed, including 11 decision/context regressions.
The current-content secret scan checked 172 files without findings; production
dependency audit reported zero vulnerabilities. Package dry-run includes the new
decision module/source map (91 files), and whitespace checks passed. A bounded AGY
review timed out; local review completed without an independent-approval claim.
Changes remain local and uncommitted; this increment was not deployed or run in
remote three-platform CI.

2026-10-30: the scoped doctor, trusted collection coordinator and invocation-failure
feedback increments were deployed locally under explicit user authorization.
See the [deployment and recovery record](local-deployment-2026-10-30.md).
Fresh Windows release verification passed **235/235** tests. Real provider
collectors remain gated; this deployment does not enroll accounts or certify live
provider context. The dated undeployed statements below describe earlier snapshots.

2026-10-29: [invocation failure feedback](identity-resource-contracts.md#invocation-failure-feedback--seventh-increment-2026-10-29)
revokes exact scoped proof after ordinary adapter failures. Conditional writes
preserve newer evidence and changed resource identity. Success never renews proof;
storage failure stops further dispatch and is retained in task/review reasons.
The [provider-context audit](provider-context-audit-2026-10-29.md) inspected Codex
0.154.0 and AGY 1.4.9 without account reads or model calls; it did not establish a
certifiable invocation binding, so real scoped collectors remain unregistered.
Windows build and **235/235** tests passed, including 13 new feedback regressions.
The current-content secret scan checked 168 files without findings; production
dependency audit reported zero vulnerabilities. Package dry-run includes both
new runtime modules (89 files); `git diff --check` passed. Local review completed;
no independent peer approval is claimed for this increment. No live configuration
change, deployment, commit, push or remote CI is claimed.

2026-10-28: [trusted scoped collection lifecycle](identity-resource-contracts.md#trusted-collection-lifecycle--sixth-increment-2026-10-28)
adds durable pending observations, exact context/proof validation, bounded
cancellation and atomic conditional completion. Interrupted or superseded attempts
cannot revive old success. The internal coordinator uses trusted runtime collectors;
live provider registration, context certification and dispatch revalidation remain
gated. No live account changes, resource probes or deployment are included.
Completed verification on 2026-10-29: Windows build and **222/222** tests passed,
including 15 collector regressions; the package includes the new module (87 files).
Secret scan (166 files) and production dependency audit passed. AGY's inline design
review timed out; local review completed. No commit/push or remote CI is claimed.

2026-10-28: the next identity/resource increment adds
[scoped resource doctor](identity-resource-contracts.md#scoped-resource-doctor--fifth-increment-2026-10-28).
It shares dispatch eligibility checks, reports exact-scope blockers and reads existing
environment state without creating tasks, writing observations or invoking models.
This is local development work; live scoped collectors/provider-context certification,
deployment and exact-change remote CI remain pending.
Windows build and **207/207** tests passed; package dry-run, current-content secret
scan (164 files) and production dependency audit passed. AGY review was permission
blocked; local review completed without an independent-approval claim. No deployment,
commit or push was performed for this increment.

2026-10-24: the accumulated host/tool-selection/AGY and opt-in resource-routing
work was locally deployed with verified backups. Jev/REA dependency remediation
was included after the release audit. See the [deployment record](local-deployment-2026-10-24.md)
for artifact identity, exact host scope, recovery and verification limitations.
This supersedes earlier deployment-pending statements; live resource activation
and provider certification remain pending. Exact-SHA remote CI is separate evidence.

2026-10-23: [resource contracts](identity-resource-contracts.md#scoped-dispatch-consumption--fourth-increment-2026-10-23)
now have opt-in adapter/scheduler consumption of exact scoped observations,
dispatch-time revalidation, reviewer refresh, and durable assignment provenance.
Legacy configurations remain compatible. Trusted live scoped collectors, provider
context certification, deployment and exact-SHA three-platform CI remain open.
Windows build and 198 Node tests passed; the secret scan (163 files) and production
dependency audit were clean. AGY's bounded review timed out, so independent approval
is not claimed. See the resource-contract verification section for scope.

2026-10-21: [task-based tool selection](task-tool-selection.md) now shares one
selector across CLI/MCP, delegated prompts and automatic runtime context packaging,
with durable selection records. Recommendations are not execution/authentication
evidence. ChatGPT web is excluded by user choice. Build/typecheck and 184 Node tests
passed locally; remote three-platform CI is not claimed.

2026-10-18 development increment: [host integration readiness](host-integration-readiness.md)
adds scoped five-host configuration reconciliation, Jev environment/stdin forwarding,
optional pinned REA, and a Claude Code bootstrap. Registration, authenticated function,
active-session loading and runtime scheduling remain distinct. No public release or
cross-platform live-host certification is implied. See the
[dated verification report](host-integration-verification-2026-10-21.md).

Current hardening slice: [Phase 0 foundation hardening](phase-0-hardening.md).
The dated verification below is historical, not a claim that the current HEAD's
three-platform CI passed. The next approved slice after Phase 0 is Identity and
Resource Contracts; the earlier next-slice recommendation below is superseded.
Its [initial increments](identity-resource-contracts.md) now supply validated
resource metadata, exact capability matching, revisioned environment persistence
and scoped observations with expiration and configuration-sensitive invalidation.
Opt-in scheduler/adapter consumption is implemented locally; live scoped collectors
and Phase-0 live-install follow-up CI are still open.

Updated: 2026-10-03. Status: **unpublished development foundation; roadmap incomplete**.
Plan: [accepted architecture](phase-1-plan.md). Baseline: `3bce3a4` / v0.3.0,
with 19 passing bridge tests before development. Current package: `0.4.0-dev.0`,
private. No Technical Preview, public support certification, or production readiness
is implied by this ledger.

Work is maintained on the isolated `phase1-runtime` branch. On 2026-10-03 the user
authorized committing and pushing this development branch. See Git history for the
resulting commits; that source handoff is not an npm release, a merge to main, or a
deployment. The live configuration and original main checkout remain unchanged.

## Implemented development scope

| Area | Implemented and locally exercised | Still required |
| --- | --- | --- |
| Architecture | Original brief, accepted plan, seven ADRs, support matrix, runtime guide | Maintain evidence as subsequent slices land |
| Task authority | Separate task SQLite database, append-only events, transactional projections, revision checks, replay validation, evidence, execution/repository leases | Full decision/supersession model, retention, migrations beyond the initial schema |
| Environment | Versioned manifest validation; separate environment database; scoped ownership, observations, operation journal; setup/doctor/sync/update/repair/rollback/uninstall for managed files | Migration from integrations.json; reviewed CLI/MCP/skill/plugin installation recipes; broader upgrade recovery |
| Authentication | Provider-owned login guidance; separate presence/authentication/verification; scoped expiring observations persisted across processes | Live-provider authentication matrix; configuration-sensitive invalidation and broader integration authentication |
| Scheduling | Generic registry, exact model/effort selection, competence filters, deterministic cost/latency tie-breaking, N-agent selection tests | Quota-pool cooldown handling, specialists, bounded re-review, governed replacement policies |
| Context | Adaptive conservative allocation, mandatory evidence protection, checkpoint validity and delta selection logic | Live session/delta integration, accepted-decision lifecycle, retention and measured allocation profiles |
| Adapters | Codex and Antigravity protocol implementations, stdin prompts, normalized failures, explicit experimental opt-in | Live sandbox, cancellation, authentication, recursion and platform certification |
| Execution | Isolated worktree, observed tests, unavailable-review degradation, compensating verification, safe checkpoint restart, patch export and validation | Interrupted mid-tool reconciliation and recovery beyond completed checkpoints |
| Git and gates | Streaming dirty-content fingerprints; original-base patches; immutable verified-byte application; signed expiring host receipts with durable one-use consumption | Trusted human-origin signer/transport and exclusive mutation access; CLI/MCP integration remains disabled |
| Host surfaces | Development CLI and task MCP share the runtime; existing bridge schemas retained | Review-submission surface, thin native host skills/plugins, trusted approval channels |
| Packaging | Node 24 guard, allowlisted npm contents, local pack/install smoke, three-OS core CI definition | Actual cross-platform CI results, release integrity qualification, external preview testing and publication |

Graphify, Headroom and Jev connectors are **not implemented** in this slice. Reserved
switches and disabled-integration fixture runs establish that the conservative core
does not require them; they do not prove connector behavior or outage recovery.
The third adapter is deterministic test data, not a third real provider.

## Verification evidence

Local environment: Windows, Node 24.18.0. Historical foundation verification on 2026-09-27:

- Type-check and build passed.
- **52/52 tests passed**, including the original bridge checks and new runtime,
  environment, authentication, context, security, CLI/MCP and repository tests.
- The restart fixture runs eight scenarios: single-agent and injected reviewer
  quota failure, each with Graphify, Headroom, Jev, and all three disabled. Separate
  processes checkpoint/resume/export/integrate; approvals are labelled `test-harness`,
  never represented as real human authorization. No real model calls are involved.
- Publication scanner passed current tracked/untracked candidates (99 files) and
  all reachable history blobs (74). Canary tests prove it
  reads index content, detects historical/quoted credentials, and omits secret values
  from findings. Pattern scanning is a safeguard, not a guarantee against every secret.
- PowerShell parsing passed for install.ps1, bootstrap.ps1 and secret-scan.ps1;
  Python syntax parsing passed for validate.py. The live validator was not run.
- The sandboxed sync safety test passed all seven checks with the documented
  PowerShell 7 host: drift, apply, idempotence, conflict refusal, preservation of
  user edits, source update and backup recovery. An initial Windows PowerShell 5
  invocation treated an expected child error as fatal; that host is unsupported.
- `git diff --check` passed; Windows line-ending notices are not validation failures.
- `npm pack` created an allowlisted archive. Installing that archive into an isolated
  temporary prefix and executing its version command passed, reporting development
  maturity and `releaseSupported: false`. The first smoke command misread npm's
  keyed JSON result as an array; the corrected exact-archive installation passed.

The CI matrix is configured for Windows, macOS and Linux but has not been run on
remote CI in this task. Local passing tests are not platform certification. No live
provider invocation, external preview exercise, published package, or host deployment
is claimed.

## Independent review and fixes

A read-only Codex review using GPT-6 Astra with High reasoning completed. An initial
quota interruption was disclosed; the same reviewer later finished. Findings were
reproduced with local regressions and fixed:

- Per-operation intent journaling prevents a partially applied environment plan from
  adopting unrelated files. Same-content temporary recovery is allowed only after intent.
- Managed-root replacement by a junction fails closed; inverse ownership survives
  rollback of repairs where the formerly owned file was absent.
- Quoted/nested credentials are rejected or sanitized before shared persistence.
- Provider verification survives new processes without extending the original expiry.
- Agent-accessible terminal confirmation cannot manufacture human approval: CLI
  integration is disabled until a trusted channel exists.
- Patch approval binds the bytes consumed by Git, not a mutable pathname. A regression
  replaces the file after checking and confirms only the originally approved bytes apply.
- Codex responses require a successful terminal turn; failure/error/unfinished/malformed
  streams cannot turn an earlier APPROVE message into a successful review.

The reviewer assessed this as a development foundation conditional on the final two
fixes, not as Preview-ready. The lead verified those fixes and reran the full suite;
this is not a second independent review of the amended patch.

## October 3 continuation

The same isolated development branch was continued after relocation to D drive.
The fresh baseline passed 52/52 tests before this continuation. A successful
Antigravity review now supplements the earlier built-in Codex review. See the
[review, findings and rulings](../reviews/2026-10-03-antigravity.md).

Implemented in this continuation:

- Failed/unlaunchable tests persist BLOCKED with failed evidence instead of RUNNING.
- Verification that changes exportable files blocks patch production and retains artifacts.
- Repository file-content hashing uses streams instead of whole-file buffers.
- Pinned host receipt verification replaces the unsigned integration callback. Exact
  task/repository/revision/patch/policy binding, expiry and unique durable consumption
  are enforced before Git starts. INTEGRATING survives interruption without reapplication.
- CLI/MCP cannot configure a signing authority or invoke integration. A genuine host
  approval UI/signer and its isolation remain unimplemented; signatures do not prove
  human origin without that trusted producer. See [ADR-007](../decisions/007-trusted-approval-boundary.md).

New failure paths were observed RED before production changes. Verification on
2026-10-03: typecheck/build passed; 61/61 tests passed (including all eight separate-process
vertical-slice scenarios with signed fixture receipts); current publication scan passed
106 tracked/untracked files; package dry-run and git diff --check passed. The restart
approval test initially had a double-close in fixture cleanup; the fixture was corrected
without weakening the production lifecycle assertions. No live login, configuration
deployment, commit, push or publication occurred. This does not change certification.

## Delivery position and next slice

Phase 0 documentation is recorded. Phase 1 hardening and Phase 2 foundation have
substantial implementations but are not release-qualified. Phase 3 adapters are
experimental. Phase 4 is proven with deterministic fixture adapters and a test-only
host signer, not yet with live adapters/trusted human approval. Phase 5 has
baseline allocation/checkpoint logic, not the full context lifecycle. Phases 6, 9 and
10 remain planned. Phase 7 has N-agent selection evidence; Phase 8 has development
packaging only. No phase is promoted solely because a test executable exists.

The next implementation slice must provision/certify a trusted host approval producer and
exercise the same end-to-end workflow with exact real adapter selections in a disposable
repository. Obtain the appropriate user authorization before any credential flow or
paid/live consultation. Keep the production integration surface disabled until human
origin, exact operation scope, expiry and one-time consumption are demonstrably enforced.
Continue manifest recipes, decision/evidence lifecycle and optional connectors behind
their declared boundaries, followed by cross-platform and external Preview qualification.

## Rulings and shared interfaces

- Keep work isolated; origin integration and live deployment are deliberate later actions.
- The approved architecture is the spec. The initial implementation was kept uncommitted
  and recorded in this ledger; the subsequent explicit branch-push authorization does
  not authorize npm publication, a main-branch merge or live deployment.
- Minimal context/checkpoint/store precede the runnable slice; no second writable authority.
- Environment desired state, ownership and actual observations remain separate.
- Exact model/effort and a generic registry replace fixed agent-pair assumptions.
- The legacy bridge retains its no-tier schema; FAST/STANDARD are new runtime workflow
  presets, not model classes or permission to use lightweight Codex workers.
- Credentials remain provider-owned. Unknown authentication or quota remains unknown.
- Simulated evidence, CLI discovery and installed executables cannot certify live adapters.
