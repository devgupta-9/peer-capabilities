# Development runtime guide
This is an **unpublished development foundation**, not the npm Technical Preview.
Read [implementation status](architecture/implementation-status.md) before enabling
real adapters. The released v0.3.0 bridge/installer remains a separate compatibility path.

## Local build
From the repository's peer-agents directory:
```powershell
npm ci --ignore-scripts
npm run build
npm test
node bin/peer-capabilities.mjs --help
```
Node >=24 is required. Node 24 is the initial test target. No postinstall performs
host setup. The package remains private; do not publish it before the preview gates.

## Reproducible managed-file setup
Use an explicitly selected, disposable directory to try the example:
```powershell
node bin/peer-capabilities.mjs setup --manifest examples/environment.json --root ./sandbox-environment
node bin/peer-capabilities.mjs setup --manifest examples/environment.json --root ./sandbox-environment --apply
node bin/peer-capabilities.mjs doctor --manifest examples/environment.json --root ./sandbox-environment
```
The first command journals an inspectable plan; only --apply writes managed files.
The example creates peer-policy.md. Agent/integration entries are declarations only:
this engine does NOT yet install CLIs, MCPs, plugins or skills. Existing matching
files are observed, never silently adopted. User edits produce conflicts.

update/sync/repair use the same manifest/root options. rollback requires
--id OPERATION --apply. uninstall --root DIRECTORY --apply removes only owned
unchanged files. Default environment state is under ~/.peer-capabilities/environments,
keyed by root; --state-dir selects a separate explicit state location. One ledger
is bound to one canonical managed root. Task history and provider credentials are
not removed by uninstall.

Interrupted APPLYING operations can be reconciled with EnvironmentManager.apply(id).
The CLI does not yet expose an environment-operation resume command. CONFLICT
operations require a fresh reviewed plan; preserved temporary files may need
inspection. No upstream package installer is claimed to be transactional.

## Agents and authentication
examples/runtime.json is a starting template, not an executable model recommendation.
Use the existing peer_capabilities discovery or the providers' official model
commands to fill exact model/effort profiles. Competence/cost/context capacity are
human-maintained policy inputs, not learned rankings or certified benchmarks.
Native executable overrides are supported; Windows .cmd/.ps1 shims are rejected.
No free model bypasses the configured competence threshold.

```powershell
node bin/peer-capabilities.mjs discover --repo REPOSITORY --config runtime.json
node bin/peer-capabilities.mjs verify --repo REPOSITORY --config runtime.json
```
Real adapters require experimental:true explicitly and remain uncertified. verify
spends one harmless model consultation per configured adapter, without tools by
instruction; complete official provider login yourself first. Codex login status
can provide authentication evidence; Antigravity authentication may be UNKNOWN
until verify succeeds. A successful verification is scoped to the CLI version and
exact model, expires after 15 minutes, and is stored without credentials. It does
not certify every model. UNKNOWN never means authenticated. Discovery failure
does not imply a need to copy credentials.

Antigravity transport follows the official
[stdin streaming protocol](https://antigravity.google/docs/cli/headless/).
Native SQLite uses the APIs documented for
[Node 24](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html).
Provider filesystem/tool/recursion enforcement remains a live certification gate;
neither prompts nor change-detection tripwires are a sandbox.

## Using Graphify from a development session

Graphify's MCP queries need a code index for the checkout being inspected. With
Graphify's Python environment active, run the following from the repository root
to build or refresh it locally.

```sh
python -m graphify extract . --code-only --no-cluster --no-dedup --exclude ".superpowers/**"
```

Set `project_path` to that repository when calling `query_graph`. For example,
query `consultReviewers` at depth 1 to trace the runtime's review dispatch. The
code-only index skips document extraction and uses local parsers. Git ignores
`graphify-out/`. Inspect source directly for constructs the parser skips.
The host can make these queries today. The runtime records tool recommendations;
its automatic Graphify connector remains planned.

## Adaptive context budgets

FAST and STANDARD set retrieval preferences. Both protect the task constraints,
decisions, required evidence and current review patch. An optional `context`
field inside the runtime configuration's `policy` object overrides defaults.
For example, this profile reserves output for one exact provider/model pair and
limits the combined context packages for a task.

```json
{
  "context": {
    "version": 1,
    "taskInputBudget": 120000,
    "presets": {
      "FAST": { "targetPercent": 30, "maxInput": 32000 }
    },
    "models": [
      { "provider": "example", "model": "example-model", "outputReserve": 4096 }
    ]
  }
}
```

Substitute the provider and model identifiers reported by discovery. Version 1
sets a default retrieval target from the preset, role and complexity. Setting
`targetPercent` overrides that target as a percentage of the window. Mandatory
material can exceed the target. Optional evidence fits below it and the package
lists omitted evidence IDs. Model and preset `maxInput` values are hard ceilings.
The smaller ceiling applies.

Usable capacity starts at the discovered model window. Host instructions,
output, tool results, the safety margin and known adapter-added instructions
each reserve space. The model profile accepts `hostReserve`, `outputReserve`,
`toolReserve`, and `safetyMargin` in estimated input units. These dispatches
start fresh sessions, so prior session occupancy is zero. Resource-bound models
also respect the smaller verified catalog/profile window.

The scheduler tries eligible choices in policy order and sizes the complete
package before invoking a candidate. A candidate that cannot fit consumes no
review attempt or task budget. An explicit lead selection remains binding.
When every eligible candidate is too small, the task records
`INSUFFICIENT_CONTEXT` and retains the evidence for a split consultation or
a larger budget.

`CONTEXT_PACKAGED` records the allocation and `estimatedInput` before each
dispatch. The estimate charges one unit per UTF-8 byte of the serialized
context, including JSON escaping and the package hash. `taskInputBudget` covers
these packages across leads, reviewers and replacements. An interruption after
the reservation leaves the charge in history. The task report exposes their sum
as `estimatedContextInput`. Provider billing, hidden system prompts, cache hits
and actual tokenizer counts require separate observations.

Versions with these changes can reopen historical checkpoints. Tasks started
with the new `DISPATCH_STARTED` event require an updated reader. Reopening an
older checkpoint for patch export does not dispatch an agent or add a charge.

## Bounded reviewer replacement

To allow a second reviewer attempt, merge this object into the existing `policy`
object in the runtime configuration.

```json
{ "review": { "maxAttempts": 2 } }
```

`maxAttempts` counts the initial reviewer. The default is 1 and the supported
range is 1–4. Each replacement requires another eligible adapter identity. The
built-in CLI currently has two live adapter types, Codex and Antigravity. With
one leading and the other unavailable, the CLI runs compensating verification.
The runtime library can use additional registered adapters. Local fixture tests
exercise replacement with three or more identities.

After a confirmed quota, rate, login, model, service or CLI availability failure,
the scheduler refreshes discovery and skips previously attempted reviewers.
A quota or rate failure also excludes that provider's affected quota pool for
this review. Approval, change requests and blocking findings end consultation.
Timeouts, policy denials and ambiguous results end the replacement loop.
An interrupted invocation, source drift or failed resource-feedback write
requires reconciliation. A replacement cannot clear a material objection.

The task report lists attempts, exact selections, context hashes, source
fingerprints, patch hashes and outcomes. A later independent approval can coexist
with an earlier degraded attempt. With no independent approval, the runtime
records compensating verification before a task can proceed. Each reviewed
patch must retain its exact bytes through export. The current review context
supports UTF-8 Git patch text, including Git's text encoding of binary patches.

Existing task histories still replay. Tasks containing `REVIEW_ATTEMPT_STARTED`
require a version of the runtime that understands this event. Use that version
when reopening their task databases.

## Scoped resource doctor

For an existing repository environment with opt-in resource bindings:

```powershell
node bin/peer-capabilities.mjs resources doctor --repo REPOSITORY --config runtime.json
```

Use `--state-dir DIRECTORY` when that environment was created in a separate
location. The command opens existing state read-only. Missing state produces
`ENVIRONMENT_NOT_INITIALIZED`; it does not create a database or enroll accounts.
It runs CLI version/catalog/status discovery, never a model consultation, login,
repair, task or evidence write. `--apply` is rejected.

The JSON report distinguishes `ELIGIBLE`, `BLOCKED` and `NOT_RESOURCE_BOUND`.
Per-binding diagnostics include the exact worker/model/role/effort/version/configuration
scope where discovery permits it, a reason and next action. Current observations
include separate authentication, availability, verification and expiration fields.
Missing, expired or invalidated evidence is never reported as current. Auth handles,
account metadata, raw provider errors and evidence contents are omitted.

Exit code is zero when at least one configured bound adapter has an eligible
candidate and no configured bound adapter is blocked; otherwise it is one. A
candidate is only eligible for resource routing: task competence/context, repository
policy, dispatch revalidation and human gates still apply. This snapshot does not
certify provider account identity, tools or model competence. Legacy unbound adapters
receive no scoped readiness claim.

An internal trusted collection coordinator now supports pending state, exact
context/check validation, cancellation and conditional completion. Its lifecycle
is tested with deterministic collectors; real provider collectors remain
unregistered pending context and process-cleanup certification. Until those exist,
missing scoped evidence is an explicit blocker; generic `verify` cannot authorize a bound adapter.
See [resource contracts](architecture/identity-resource-contracts.md).

For resource-bound task execution, quota/authentication/service and other invocation
failures now revoke the exact selected proof in environment state. Successful calls
do not extend its lifetime. Newer proof is preserved; other roles/bindings are not
implicitly changed. Task/review reasons report whether feedback was `RECORDED`,
`SUPERSEDED` or `FAILED`. A persisted reviewer outage may use compensating tests;
failure to persist feedback blocks the task and adapter instance. A durable intent
is committed before a resource-bound provider call. If completion cannot be saved,
the pending intent blocks further dispatch even after reopening the environment.
Repair storage and reconcile preserved processes/artifacts before fresh verification
and trusted recovery. No call is automatically replayed.

`resources doctor` reports `INVOCATION_PENDING` for the exact affected scope.
Other scopes retain their own evidence and policy. Expiry or fresh verification
alone cannot remove the fence. Trusted operator library code can inspect
`EnvironmentManager.pendingResourceInvocations(scope)` and, after process/artifact
reconciliation and fresh scoped verification, call
`reconcileResourceInvocation(intent, evidenceReference)`. Recovery checks the exact
intent and refuses a live/reused owner PID. The evidence reference is a non-secret
hash supplied by trusted code, not a proof of human approval. This writer is absent
from CLI/MCP; process-tree reconciliation is not automated or certified yet.

The first reservation upgrades the environment database to schema version 2.
Keep compatible runtime/state backups and stop old readers before upgrading;
mixed-runtime use and in-place downgrade are unsupported. Task archival's separate
version-2 migration and the workspace-enrollment registry are independent.
See [ADR-012](decisions/012-durable-resource-invocations.md).

The [provider-context audit](architecture/provider-context-audit-2026-10-29.md)
keeps live scoped collection gated. This feedback path does not authorize accounts,
switch providers, certify tools or change legacy unbound adapter behavior.

## Governed tasks
Use a clean fixture repository first. Configure a real verification command and
exact model profiles; keep test commands within the authorized task scope.
```powershell
node bin/peer-capabilities.mjs run --repo REPOSITORY --config runtime.json --objective "Task objective" --checkpoint-only
node bin/peer-capabilities.mjs resume --repo REPOSITORY --config runtime.json --id TASK_ID
node bin/peer-capabilities.mjs status --repo REPOSITORY --config runtime.json --id TASK_ID
```
By default, `run` selects the lead and attempts one independent review when an
eligible reviewer exists. Unavailable review triggers compensating verification.
`--checkpoint-only` stops at a durable checkpoint. Resume exports and verifies
the patch. Integration requires a separate approval.
Task state, worktrees and patches live under the repository's common Git directory.
Full policy and dirty-source fingerprints are checked before export/integration.
Tests currently prove restart through separate driver processes; arbitrary mid-tool
termination requires manual process/artifact reconciliation and does not redispatch.

CLI/MCP integration is **disabled** pending a trusted host approval mechanism.
A terminal/PTY and repeated digest are not proof of human origin. Inspect and apply
the exported patch through your existing explicitly approved host workflow. The
library now requires a receipt signed by an explicitly pinned host authority; an
agent-supplied callback no longer works. Receipts bind the task/repository/revision,
patch and policy, expire within five minutes, and are consumed durably before Git
mutation. Tests use an ephemeral fixture signer labelled test-harness. No real
human-facing host signer or isolation boundary is certified or configured yet.
See [ADR-007](decisions/007-trusted-approval-boundary.md).

After receipt consumption a task is INTEGRATING until success is durably recorded.
Interruption/failure leaves that state for explicit reconciliation; resume does not
reapply or reuse consent. Git and SQLite are not one atomic transaction. Repository
leases protect participating runtimes, not arbitrary external writers; certified
integration will also require exclusive host-controlled mutation access.

Failing or unlaunchable verification commands now record failed evidence and BLOCKED
state. Commands that change tracked or non-ignored repository content also block:
test-generated debris cannot silently enter the patch. Put disposable test output
in appropriate ignored/temp paths; ignored files remain outside this fingerprint
tripwire, so it is not a sandbox. Blocked tasks require worktree inspection and a
new governed task, not an implicit retry that ignores a prior failed test. Agent-created
untracked files remain part of the proposed patch and require review. Verification
commands use a native executable and argv; Windows npm.cmd is not launched implicitly
through a shell. Configure the intended native runner explicitly.

## Evidence-backed task decisions

The trusted runtime library can accept a task decision linked to existing evidence
and an exact repository snapshot. It supports explicit replacements and stale-source
events in the same append-oriented task database. There is no new agent-callable
decision approval or automatic acceptance of model output.

Lead and reviewer packages include current/stale decisions with their mandatory
evidence. Source changes mark snapshot-bound decisions stale, including in tasks
with only one agent; restoring old files does not reactivate them. Stale claims are
labelled for reconsideration. Superseded statements stay in durable history and
appear as history references in agent packages. Missing/corrupt evidence blocks
replay/mutations. Required evidence exceeding the allocation blocks the task before
dispatch and preserves artifacts for a smaller consultation. Status reports expose
`engineeringDecisions` separately from human approvals. See the
[lifecycle contract](architecture/unified-context-baseline.md).

## Explicit decision source files

Trusted runtime integrations can call
`Runtime.acceptDecision(taskId, expectedRevision, input)` with `sourceFiles`, a list
of 1–128 repository-relative regular files. The runtime captures their content,
mode and index fingerprints from the authorized task checkout. Supporting evidence
must match the repository snapshot being accepted. Omit `sourceFiles` to retain
whole-repository invalidation.

Changes outside a declared scope can preserve an active decision after a recorded
source check. Changed/deleted dependencies mark it stale. The decision keeps its
accepted `sourceFingerprint` and evidence provenance, with `validatedFingerprint`
recording the most recent successful file-scope check. Existing CLI/MCP status
and context reads include these fields. Scope completeness is the trusted author's
responsibility. [Source dependency contract](architecture/unified-context-baseline.md#explicit-source-dependencies--2026-11-13)

## Host integration

`node bin/peer-capabilities.mjs mcp --repo REPOSITORY --config runtime.json`
starts a separate development MCP surface bound to that repository and local
policy. No registration is changed automatically.
The task tools include `v1_task_create`, `v1_task_status`, `v1_task_context`,
`v1_task_dispatch`, `v1_task_resume`, `v1_task_evidence_query` and
`v1_task_evidence_read`. The server also exposes `select_task_tools`.
The existing peer-agents MCP and its exact legacy schemas remain separate.

## Evidence retrieval and retention planning

Inspect existing repository task state through the development CLI.

```powershell
node bin/peer-capabilities.mjs evidence query --repo REPOSITORY --id TASK_UUID --input query.json
node bin/peer-capabilities.mjs evidence read --repo REPOSITORY --id TASK_UUID --input read.json
node bin/peer-capabilities.mjs retention --repo REPOSITORY
```

The optional query JSON accepts `query`, `limit` (1–100, default 20), `maxBytes`
(1 KiB–16 MiB, default 64 KiB), and a returned `cursor`. Results contain metadata
and evidence IDs. Read JSON requires `evidenceId` and accepts the same byte-budget
range. It returns the complete validated record or an explicit insufficient-budget
error. MCP takes the same fields plus the task `id`. Cursors expire when the task
revision or query parameters change. Evidence reads require a task-history link.

Runtime hydration selects current-source optional evidence deterministically and
preserves mandatory decisions, tests and explicit required links. Omitted IDs remain
visible. Trusted library authors can append `EVIDENCE_LINKED` events with an evidence
ID and optional `mandatory` flag. The public host surfaces expose retrieval.

The retention command produces a read-only HOT/WARM/COLD plan across repository
tasks. Historical references remain protected. `physicalStorage` shows HOT or
ARCHIVED, and `storedBytes` reports the current encoded record size. Inspection
commands use existing task state.

### Reversible evidence storage

Select explicit evidence IDs in a JSON file shaped as `{"ids":["<evidence-id>"]}`.
Preview the operation, inspect the returned scope, hashes and byte counts, then
apply that saved plan.

```powershell
node bin/peer-capabilities.mjs retention archive --repo REPOSITORY --input selection.json > archive-plan.json
node bin/peer-capabilities.mjs retention archive --repo REPOSITORY --input archive-plan.json --apply
node bin/peer-capabilities.mjs retention restore --repo REPOSITORY --input selection.json > restore-plan.json
node bin/peer-capabilities.mjs retention restore --repo REPOSITORY --input restore-plan.json --apply
```

Each plan supports 1–100 IDs and at most 32 MiB of original record bytes, with a
16 MiB individual archive limit. Archive eligibility covers unarchived WARM/COLD
records whose encoding reduces stored bytes. A changed plan dependency requires
a fresh preview. Repeating the same plan returns its original operation receipt,
including after a later restore. Use a fresh plan for a subsequent operation.

The first archive apply upgrades the task database to schema version 2. Use a
compatible runtime for reads and restoration. Restore retains the version-2
journal. Existing evidence query/read and task replay decode archived records
automatically. Later mandatory references can use already archived records through
the same validated read path. The CLI/library owns storage mutations, and the MCP
surface provides evidence retrieval. [Storage decision](decisions/011-evidence-archival.md)

## Limits
Baseline allocation is conservative and byte-estimated. Mandatory material that
cannot fit fails explicitly. Delta logic is unit-tested, but real adapters currently
use fresh sessions/full packages; verified live delta/session reuse is not complete.
Graphify/Headroom/Jev connectors, cross-task decision promotion, physical compaction/deletion,
specialist/re-review flows, trusted host approvals and live platform certification
remain planned. Their switches are reserved configuration, not evidence of active
connectors. All fixture scenarios run without requiring any optional integration.
