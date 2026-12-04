# Unified Context baseline

Status: locally implemented slices under the accepted Phase-1 plan and ADR-005.
The resource lifecycle was deployed on 2026-10-30. Real provider collection remains
gated independently; this slice does not depend on Graphify, Headroom or Jev.

## Current slice and acceptance

1. Validate complete evidence identity, content and provenance on reads. Reject
   missing/corrupt evidence before accepting or replaying a linked decision.
2. Append evidence-backed decisions and explicit supersession/staleness events;
   update canonical task projections in the existing transaction. Preserve legacy
   task replay without rewriting history or introducing another writable authority.
3. Hydrate lead/reviewer packages with current decisions and required evidence.
   Invalidate decisions against the actual dirty-state repository fingerprint.
   Retain stale decisions as labelled material requiring reconsideration; avoid
   treating superseded statements as current instructions.

Verification: deterministic store/context regressions, fixture runtime dispatch
and restart, then the complete Node suite, build, publication scan and package check.

## Implemented behavior

The trusted `TaskStore.acceptDecision(taskId, expectedRevision, value)` operation
requires a new UUID, statement, exact repository fingerprint and one or more
existing evidence IDs. Evidence must identify the same snapshot. Optional
`supersedes` references one active or stale predecessor. Its transition and the
replacement's acceptance are one event/projection transaction. Reusing an ID,
replacing an already superseded decision or supplying stale task revisions fails.

`DECISION_ACCEPTED` projects `ACTIVE`; `DECISIONS_INVALIDATED` projects `STALE`;
accepting a replacement projects the predecessor as `SUPERSEDED`. Source rollback
does not reactivate either state. These are engineering lifecycle states and do
not imply an independent review or a human authorization.

`readEvidence` checks its complete record shape, content hash, requested/embedded
ID and the content-addressed identity over text, source, version and classification.
Collection time is validated metadata, not an independently attested timestamp.
Decision append, task replay and ordinary reads of a decision-bearing task validate
linked evidence. A missing/corrupt historical record blocks further mutations and
rebuild instead of silently losing provenance.

Before lead hydration and after lead verification, the runtime compares decisions
with the isolated worktree's actual fingerprint. It repeats the check before reviewer
hydration. This includes dirty content and supports tasks with only one agent.
Source sampling is a snapshot; existing repository leases do not prevent arbitrary
external processes from editing files, and this increment adds no OS sandbox.

Agent packages contain active/stale decisions with mandatory linked evidence;
superseded history contains IDs/status/replacement references. Stale statements
remain visible as claims requiring reconsideration. Acceptance events in the
package carry references without duplicate historical statements; `sourceEventHash`
locates their original immutable event, rather than claiming the projected payload
is the original hash preimage. Full durable history remains available for audit.
Required evidence never becomes optional to meet a context ceiling. An oversized
package returns `INSUFFICIENT_CONTEXT` with the existing split/retrieval guidance;
the task is durably blocked before dispatch and its worktree/evidence are retained.
Linked evidence in the package carries source/version/classification/content hash;
its content-addressed identity is rechecked and duplicate IDs are rejected.

## Compatibility and scope

No new database or parallel store was introduced. Existing tasks retain their old
projection shape until their first decision event, and replay does not rewrite
earlier events. Old binaries cannot replay new decision event types; do not run
mixed/downgraded runtimes against decision-bearing task state without a compatible
recovery plan. Missing evidence cannot be reconstructed from a decision statement.

The authoring surface is currently the trusted runtime library. The existing task
context surface exposes canonical state; runtime/CLI status reports expose
`engineeringDecisions` separately from human approvals. Native/CLI decision-authoring
workflows remain deferred. Agent output does not automatically accept a decision.

## Contract boundary

Decision acceptance is a trusted runtime/library operation with optimistic revision
checking, not a new agent-callable approval surface. Engineering decisions cannot
authorize integration, deployment, credentials or billing. Supporting evidence is
provenance, not an automatic claim that the decision is correct or independently
reviewed. Existing signed human gates and integration boundaries remain in force.

The default dependency boundary is a complete repository snapshot, including dirty
state. Any snapshot change conservatively marks affected snapshot-bound decisions
stale. The file-scoped increment below supports explicit narrower dependencies. Explicit replacement
needs a new decision ID and evidence for the new snapshot. Restoring old source
does not silently reactivate stale or superseded decisions.

Physical compaction/deletion, semantic extraction, live session deltas, optional connectors
and native decision-authoring interfaces remain later increments.

## Review and follow-up

Local review covers event/projection atomicity, restart/legacy compatibility,
evidence integrity, context/source consistency and approval boundaries. A bounded
inline AGY review using `gemini-3.8-flash-high` with high effort timed out on
2026-11-08. No retry, substitution or independent approval is claimed.

This increment does not address the resource invocation crash window documented
in the previous slice, provider account binding, or hostile concurrent filesystem
writers. No live configuration, credentials, deployment, commit or push changed.

## Verification — 2026-11-08

Windows / Node 24.18.0 build and full suite passed **246/246** tests. Eleven new
regressions cover transactional acceptance/supersession, restart/rebuild, strict
evidence links, provenance/content corruption, explicit invalidation and rollback,
protected context, actual lead/reviewer hydration, single-agent checkpoints,
secret/forged inputs, legacy projection compatibility, atomic bulk invalidation
and durable context-budget failure before dispatch.

Current-content secret scan: 172 tracked/untracked files, zero findings. Production
dependency audit: zero vulnerabilities. Package dry-run: 91 files including the new
decision module/source map. Whitespace checks passed. This is local deterministic
evidence; remote CI, live provider behavior and desktop activation are not claimed.

## Selective retrieval and retention planning — 2026-11-10

The runtime derives evidence scope from validated task events. The trusted library
can append `EVIDENCE_LINKED` with an existing evidence ID and an optional `mandatory`
flag. Acceptance and replay validate the record. Task queries include observed test
results, lead reports, decision support, explicit links and stored context evidence.
Historical context hashes that identify external patches retain their locator role.

The deterministic `lexical-v1` selector ranks optional evidence by Unicode word
overlap, then event sequence and evidence ID. Only current-snapshot, explicitly
linked optional evidence or lead reports enter automatic hydration. Active/stale
decision support, observed tests and explicitly mandatory links always enter the
required set. Superseded-only support remains retrievable through history. Packages
record omitted IDs, and allocation accounts for omission metadata and the package
hash before adding optional bodies. Source versions remain attached to evidence.

CLI and MCP expose metadata queries and exact record reads. Queries have bounded
pages and byte budgets. Their cursors bind the task revision and query parameters.
A changed revision requires restarting pagination. Exact reads verify task scope,
provenance and content identity, and reject oversized responses with
`INSUFFICIENT_CONTEXT`. Callers can increase the retrieval budget or split their
consultation. This baseline loads task-linked records locally for lexical ranking.
Indexed retrieval and automatic iterative agent consultations remain future work.

`retention` derives a repository-wide `references-v1` report in a consistent SQLite
transaction. Current obligations propose HOT, historical/optional references propose
WARM, and unreferenced records propose COLD. Shared evidence receives the strongest
obligation across tasks. Every referenced record is protected, including superseded
decision support and prior context packages. Corrupt or missing stored evidence
blocks the report. External patch locators are listed separately.

This increment deliberately implements retention planning. Physical storage stays
HOT and `deletionAllowed` is false. Archive movement, compression, deletion and
event compaction need a separately verified recovery workflow. Immutable events,
approvals and artifacts remain available for replay and reconciliation.

The task database remains the authority, with its existing schema and transaction
boundary. Earlier tasks use their existing events for scope discovery. Older
binaries cannot replay the new `EVIDENCE_LINKED` event. Deploy a compatible runtime
before using new event types, and preserve database backups for rollback.

Jev recommended the retention-plan boundary. Its subsequent diff review returned
low confidence on coverage and application safety, without a concrete defect trace.
Local source review and regression checks provide the implementation evidence.
Headroom processed the large suite log and reported zero token savings for that
input. The Graphify project query reported a missing index, so implementation
relationships were checked against source.

Fresh AGY discovery listed CLI 1.5.3 and `claude-sonnet-4-6`, with a bridge-wide
`high` effort option. The bounded inline review was rejected because that model
does not support `--effort`. This exposed a catalog-to-invocation mismatch and
provided no independent assessment. No model substitution was attempted.

## Verification — 2026-11-10

Windows / Node 24.18.0 build and the full suite passed **254/254** tests. Eight new
regressions cover task scoping, ranking and revision pagination, exact Unicode
retrieval/reopen, required evidence selection, query byte limits, protected/shared
retention, corruption, package allocation and CLI dispatch. Expanded MCP checks
exercise query/read and explicit oversized-response errors. Publication scanning
checked 174 files with zero findings, the production audit reported zero
vulnerabilities, and the package dry-run included 93 files with both new modules.
The implementation commit `d383513` subsequently passed remote Windows, macOS and
Linux CI and was deployed locally under explicit user authorization. Live session
qualification remains pending. [Deployment record](local-deployment-2026-11-10.md)

## Explicit source dependencies — 2026-11-13

The next local increment adds optional file scopes for engineering decisions.
The trusted library method `Runtime.acceptDecision(taskId, expectedRevision, input)`
accepts the existing decision ID, statement, evidence and supersession fields, plus
an optional `sourceFiles` list. It captures the repository and file fingerprints
itself under the existing repository/task lease, rechecks the repository snapshot,
then appends the decision with an optimistic revision check.

An omitted file list preserves whole-repository invalidation. An explicit list must
contain 1–128 unique regular files present in the Git snapshot. The existing native
path identity and containment logic protects traversal. Capture rejects absolute
or escaping paths, absent files, untracked ignored files, duplicate normalized paths and symlinks.
Source snapshots reject physical parent paths that escape the repository.

Each declared dependency records its working-file content, filesystem mode and
Git index versions through a digest. The same traversal computes the original
whole-repository fingerprint, retaining its byte-compatible identity. File checks
detect edits, removal, renaming, staging-only changes and file-type changes.

When a repository fingerprint changes, the runtime compares every affected active
decision with its declared scope. `DECISION_SOURCES_CHECKED` records the observations
and updates the canonical projection atomically. Matching file dependencies retain
ACTIVE status and receive a `validatedFingerprint` for the observed repository.
Changed or missing dependencies become STALE. Repository-wide decisions retain
their conservative invalidation behavior. Incomplete, duplicate and scope-narrowing
observation events are rejected. Replay reproduces the same outcome.
An unavailable or unsafe source snapshot rejects revalidation and preserves the
existing records for reconciliation.

The accepted `sourceFingerprint` and supporting evidence versions retain their
original provenance. Hydration requires an active decision's latest validated
fingerprint to match the package source, and still validates its evidence against
the accepted snapshot. Stale decisions require explicit replacement even after
source rollback. Single-agent and reviewer paths perform the same checks.

File scopes are explicit engineering claims about dependency completeness. Authors
must include relevant configuration and contract files. Directory membership,
unlisted imports, Git history and semantic relationships require a repository-wide
scope or a later dependency model. Automatic scope inference, symbol-level claims,
physical compaction and verified provider-session deltas remain future work.

This increment adds a trusted library authoring surface. The runtime's CLI/MCP
surfaces expose the resulting state through their existing read operations. Source
observation uses current snapshots and runtime leases, with the existing limitation
that arbitrary external filesystem writers can race the runtime. The new event type
requires a compatible reader when opening task state after an upgrade.

Jev recommended explicit file scopes for this increment. Source inspection and
deterministic tests establish behavior. The project still has no Graphify index.

### Verification

Windows / Node 24.18.0 build and the complete suite passed **266/266** tests,
including 12 new regression cases. Coverage includes legacy fingerprint identity,
unrelated edits, mixed scoped/repository-wide invalidation, unchanged evidence
provenance, durable replay, deletion, renaming, staged-only changes, symlinks,
junction escape rejection, atomic event validation, conservative fallback,
reviewer hydration, restart/resume and single-agent edits. The suite also exercises
filesystem mode changes on POSIX platforms during a future cross-platform run.

The current-content secret scan checked 176 files with zero findings. The
production dependency audit reported zero vulnerabilities. The package dry-run
contained 93 files, including the updated runtime modules, and whitespace checks
passed. This record captures local verification. GitHub Actions records
cross-platform checks for each pushed commit. Deployment and live provider
qualification remain pending.

## Reversible archival — 2026-11-13

The next local storage increment implements lossless archive/restore operations
over explicit evidence IDs. The existing retention report supplies eligibility and
continues to report deletion as disabled. Operator CLI/library methods generate a
digest-bound preview and apply it in one SQLite transaction with an append-only
receipt. Physical evidence representation and canonical task events share the task
database, with their existing ownership boundaries.

The first archive transaction migrates the task schema to version 2. New readers
accept both task versions, while environment state retains its own version. A
versioned gzip/base64 envelope replaces each selected JSON body. Decode verifies
the bounded original length and checksum, then the ordinary evidence schema,
secret exclusions, content hash and provenance. Restore reproduces the exact
original JSON bytes, including whitespace and metadata.

Current HOT obligations block new archival. Historical and unreferenced records
remain retrievable through existing query/read, hydration and replay paths. A later
mandatory link can make an archived record logically HOT while its physical storage
stays ARCHIVED. Required material remains available through exact decoding.

The plan binds database scope, revisions, journal state, retention classification
and affected byte hashes. Stale plans, wrong-database requests and conflicting
operation IDs fail before mutation. Repeated operation IDs return their original
receipt. Mid-batch failure rolls back records, migration and journal together.
Recorded bytes shrink when archival succeeds. SQLite free pages and WAL files can
retain allocated space until separately qualified maintenance.

Archival is an explicit operator action. The MCP task surface retains its existing
retrieval tools. Runtime downgrade compatibility, size limits, idempotency and
recovery semantics are documented in the ADR. [ADR-011](../decisions/011-evidence-archival.md)

### Verification

The Windows build and complete suite passed **276/276** tests. The additional
process-termination regression passed separately after that suite started. It
exited during an evidence update, recovered the original records and version-1
schema, then safely retried the same plan. Eleven archival cases cover exact
Unicode/metadata restoration, restart and idempotency, protected eligibility,
historical replay and later mandatory links, cross-database and stale previews,
archive/restore transaction failures, ignored writes, corrupt archives and journals,
bounded decompression, secret-bearing raw metadata, and normal CLI/MCP paths.

The current-content secret scan checked 179 files with zero findings. The
production dependency audit reported zero vulnerabilities, and the package dry-run
included 95 files with the new storage module. Whitespace checks passed. This
increment is local and uncommitted, with remote CI and deployment pending.


## Checkpointed lead hydration

On the development branch, run `peer-capabilities hydrate --repo <repository> --config <policy-file> --id <task-id>` while the task is checkpointed. MCP clients can call `v1_task_hydrate` with the task ID. The operation refreshes context before patch export. It accounts for the serialized package against the task input budget and leaves implementation, tests, review, and integration in their existing states.

A full package contains the current canonical task, constraints, decisions, selected evidence, observed test evidence, and projected event history. The current Codex and Antigravity adapters return this package to the calling host. A conversation ID alone cannot establish which package the provider retained.

An adapter with a verified context channel may deliver directly to its retained lead session. It must establish the exact recipient, report the acknowledged package hash and occupied context, and atomically reject delivery if the binding changes. Only that channel receives a delta. The host receives a delivery receipt. The delta names its base package and cursor, includes all later events, and repeats current state and mandatory evidence.

The runtime uses the event cursor and source fingerprint of the package actually sent. The later Git export checkpoint covers additional work the lead may never have seen. A historical package without binding metadata, a different source at original dispatch, or an unknown acknowledgement requires a full package. Changes to the verified worktree or original repository baseline require reconciliation. A delivery failure retains the input reservation and cannot advance the adapter's acknowledgement. Insufficient capacity is reported before delivery.


### Live provider session qualification on Windows x64

On 2026-12-04 the operator probe started a fresh conversation in a temporary, empty Git repository, supplied a random marker, and resumed the returned session ID in a second process. The second prompt asked for the previous marker without supplying it. A pass required the same session ID, an exact response, complete provider output, and no reported tool activity. Each successful combination used two model turns.

| Native CLI tested | Requested model and effort | Named-session recall | Conditional delta delivery |
|---|---|---|---|
| Codex 0.154.0, registered bridge executable | gpt-6-astra, low | Verified | Unverified |
| Codex 0.154.0, registered bridge executable | gpt-6.2-sol, low | Model unavailable on first turn | Unverified |
| Codex 0.173.0-alpha.4.1, desktop executable | gpt-6.2-sol, low | Verified | Unverified |
| Antigravity 1.5.24, registered executable | gemini-4-hydrogen-high, high | Verified with sandbox enabled | Unverified |

These are local observations for the named executables and requested models. This test uses the desktop Codex executable headlessly. It does not attach to an existing desktop chat. Codex's shared model cache included a model absent from the registered executable's own `debug models` catalog. Resolve the binary first when reproducing a result.

**Run the probe** from the source checkout inside `peer-agents`, after `npm run build`:

```text
node scripts/qualify-session.mjs <codex|antigravity> <model> <effort> <absolute-native-executable>
```

The probe uses provider-owned login, read-only Codex or sandboxed Antigravity plan mode, and at most two inference turns. It prints an outcome with version, platform and requested model. The temporary Git fixture is removed. Provider-managed synthetic conversation history follows the provider's retention rules. The normal Codex adapter continues to request ephemeral execution.

**Production decision.** Both adapters continue to return full context. Neither inspected CLI documents an atomic check of retained package hash, session head and occupied context when accepting the next turn. Codex app-server exposes token-usage notifications and `turn/steer.expectedTurnId` for steering an active turn. Its turn-start schema provides no equivalent documented retained-package precondition. Resume-by-ID and successful recall alone cannot guard against an intervening turn or compaction. Enabling deltas requires a provider-specific conditional-delivery contract and a test that changes the session between observation and send and verifies rejection before delivery.
