# Changelog

Notable changes to this project, reconstructed from the git history and checked against the current code. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

No version of this project has been released: the repository has no git tags, no GitHub releases and no npm publication, and the publish job in `.github/workflows/release-package.yml` is disabled. The version numbers below are the values recorded in `package.json`.

## [Unreleased]

Changes merged after `package.json` was set to 0.1.1 (2026-10-02).

### Added

- **`workflowVersion` recovery compatibility gate (opt-in).** A workflow can declare a version string. Recovery compares it with the value stored in the run's configuration and, on a mismatch, throws `DurableError('INCOMPATIBLE_RECOVERY')` before building a replay cursor or running any step. If neither side declares a version, the previous positional replay behavior applies. If only one side declares one, recovery is refused. The gate applies to `RecoveryEngine`, to `autoRecover`, and to the LangGraph adapter. See [Workflow Version Compatibility](./docs/guides/recovery.md#workflow-version-compatibility).
- **`startDashboard({ hostname })`.** Chooses the address the dashboard binds to. The values `''` and `'0'`, strings containing whitespace, and non-strings are rejected with `DurableError('INVALID_CONFIG')`.
- Tests for recovery of a `ctx.parallel` group that crashes midway, and for concurrent recovery fencing against PostgreSQL.

### Changed

- **The dashboard binds to loopback (`127.0.0.1`) by default.** The previous implementation did not specify a `hostname` and relied on the server's default listening behavior. The dashboard has no authentication, so the bind address determines who can reach it. Deployments that reach the dashboard from another host or through a published container port must now pass `hostname: '0.0.0.0'` (or `'::'`). The CLI has no flag for this and always binds to loopback.
- `startDashboard` logs a `console.warn` when the address the socket actually bound to is not loopback, and its startup log shows that address, with IPv6 literals in brackets.
- **The `/events` SSE stream no longer serializes whole event objects.** Payloads are built from an allow-list of fields. `result` (`run:completed`), `error` (`run:failed`, `heartbeat:failed`), `config` (`run:started`, which includes run metadata) and the fencing `generation` (`heartbeat:fenced`) are never sent. Consumers that need full event objects can subscribe to the in-process `EventBus`. The fields that are sent are listed in the [Dashboard Guide](./docs/guides/dashboard.md#event-payloads).

### Known limitations

- The dashboard has no authentication and does not validate the `Host` header, so a loopback bind does not protect against DNS rebinding.
- The runs table does not update on its own. The bundled htmx build does not include the SSE extension, so the `/events` stream is available but the page does not consume it.

## [0.1.1]

Version recorded in `package.json` on 2026-10-02.

### Added

- **Recovery generation fencing.** `claimRunForRecovery` is a single-statement compare-and-set that moves a run to `recovering`, advances `recovery_generation` by one and stamps an owner token. Run, step, outcome and heartbeat writes carry the generation the caller holds and are rejected with `DurableError('FENCED')` when it no longer matches. A superseded worker stops its heartbeat, aborts, and writes no terminal state. Implemented in both the SQLite and PostgreSQL stores. The fence covers journal writes in a single database; it is not distributed leader election. See [Concurrency Model](./docs/concepts.md#concurrency-model).
- `'recovering'` run status, and `heartbeat:failed` and `heartbeat:fenced` events for observing heartbeat problems.
- `budget.costFunction`: a pure function from token counts to USD. The AI SDK and LangGraph adapters reject results that are not finite, non-negative numbers (`DurableError('INVALID_CONFIG')`).
- Budget and loop governance now apply to recovery runs as well as to normal runs, and the totals recorded before the crash seed the recovery run's accumulators.
- `PostgresJournalStore.migrate()` also adds the `cost_usd`, `recovery_generation` and `owner_token` columns; `SqliteJournalStore` adds them when opening an older file.
- `SECURITY.md`, `CODE_OF_CONDUCT.md`, and a typecheck step for the tests in CI.
- A release workflow that builds and validates the package tarball for tags matching `v*`. Its publish job is disabled.

### Changed

- `workflow.terminate()` returns `Promise<void>`. It persists the `terminated` status before aborting local execution.
- The LangGraph adapter, when several stale runs match, recovers from the most recent one and marks all of them `failed`.

### Fixed

- The recovery cursor now includes the outcomes of every step, not only those whose status is `completed`.
- The CommonJS build of `durable-agents/langgraph` and `durable-agents/ai-sdk` now loads (`import.meta.url` is shimmed for the CJS output).
- `@types/pg` is a regular dependency, because `pg`'s `PoolConfig` appears in the published declarations.

## [0.1.0]

Version recorded in `package.json` from the first commit (2026-08-03). The features below were implemented between 2026-08-03 and 2026-08-15.

### Added

- **Runtime.** `DurableWorkflow` with `ctx.step()` and `ctx.parallel()`. Each step outcome is recorded in a journal under a deterministic operation key (SHA-256 of run id, step name and sequence), and `RecoveryEngine` re-invokes the workflow function with a replay cursor so that steps whose outcome is already journaled return the recorded result instead of running again.
- **Liveness and recovery.** A heartbeat that updates the run's `lastHeartbeat`, stale-run detection, `RecoveryEngine.recover()`, and `autoRecover`, which recovers matching stale runs once when the workflow is constructed.
- **Journal stores.** `SqliteJournalStore` (WAL mode) and `PostgresJournalStore`, both implementing the `JournalStore` contract and both tested with the same contract suite. Both support `deleteRunsOlderThan()`.
- **Serialization.** `serialize()` and `deserialize()` built on superjson, with `Date`, `Map`, `Set`, `BigInt` and `Buffer` round-tripping.
- **`idempotent()`.** Returns the recorded outcome when one exists for the operation key, so a call whose outcome was already journaled is not executed again. The key built by `idempotent(ctx, name, args, fn)` includes the run id, so the protection does not extend across runs.
- **Lifecycle controls.** `checkBudget` (cost, step and duration limits with a warning threshold), `detectLoop` (same-tool, no-progress and oscillation patterns), a graceful stop that allows one final summary step, and `workflow.terminate(runId, reason)` as a kill switch. The kill switch is cooperative: an in-flight step function is not interrupted.
- **Events and errors.** A typed `EventBus` with `workflow.on()` and `workflow.off()`, typed `DurableError` codes, and `validateRunConfig()` for configuration errors at construction time.
- **Framework adapters.** `createDurableMiddleware` (`durable-agents/langgraph`) exposes `beforeAgent`, `afterModel` and `afterAgent` hooks, and `withDurability` (`durable-agents/ai-sdk`) wraps a call and records the step's result. It also tries to extract token usage from the result, but the extractor reads `promptTokens` and `completionTokens`, which are not the usage fields exposed by AI SDK 7.1.21 (`inputTokens` and `outputTokens`), so it is not compatible with that version. Both packages are optional peer dependencies. The adapters are tested against mocks, not against the real frameworks.
- **Dashboard and CLI.** `startDashboard({ store, port })` serves a run list with sorting and status filtering and a run detail page with a step timeline, plus an optional `/events` SSE stream. `durable-agents dashboard` starts it from the command line, and `durable-agents recover` lists stale runs without re-executing them.
- Property-based tests (fast-check) for serialization, operation keys, stores and runtime logic, and a test that fails when the core bundle exceeds 50 KB minified.
