[![CI](https://github.com/antonalag/durable-agents/actions/workflows/ci.yml/badge.svg)](https://github.com/antonalag/durable-agents/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/antonalag/durable-agents)](./LICENSE)

# durable-agents

An experimental TypeScript library that journals the result of each workflow step to SQLite or PostgreSQL and replays the journaled results when a crashed run is recovered. It is kept as a backend engineering case study.

> **Status.** This is an experiment that has been turned into a technical case study. It is not a maintained product and it is not published to npm: the name `durable-agents` on npm belongs to an unrelated project, so `npm install durable-agents` installs someone else's package. No release or git tag exists. Read the code, run it and test it, but do not use it as a production dependency.

## Contents

- [The problem](#the-problem)
- [How it works](#how-it-works)
- [What it guarantees](#what-it-guarantees)
- [Engineering decisions worth reading](#engineering-decisions-worth-reading)
- [What it does not guarantee](#what-it-does-not-guarantee)
- [Running and testing it](#running-and-testing-it)
- [Examples](#examples)
- [Documentation](#documentation)

## The problem

A workflow that runs several expensive steps in sequence, such as the model and tool calls of an LLM agent, loses its progress when the process dies. Restarting from the beginning repeats work that already succeeded, and if more than one process tries to resume the same run, both may write its state.

`durable-agents` explores two questions:

1. How can a restarted process continue a run without executing again the steps whose results were already saved?
2. How can the store reject writes from a worker that no longer owns the run?

The library does not know anything about LLMs. It journals whatever a step function returns.

## How it works

```mermaid
flowchart LR
    W[DurableWorkflow] -->|run| C[DurableContext]
    C -->|step / parallel| S[(JournalStore<br/>SQLite or PostgreSQL)]
    H[Heartbeat] -->|updateHeartbeat| S
    R[RecoveryEngine] -->|findStaleRuns<br/>claimRunForRecovery| S
    R -->|re-invokes the workflow<br/>with a replay cursor| C
```

| Component | File | Responsibility |
|---|---|---|
| `JournalStore` | [`src/stores/interface.ts`](./src/stores/interface.ts) | Persistence contract: runs, steps, outcomes, heartbeats, recovery claims |
| `SqliteJournalStore`, `PostgresJournalStore` | [`src/stores/`](./src/stores/) | Two implementations of the same contract |
| `DurableWorkflow` | [`src/runtime/workflow.ts`](./src/runtime/workflow.ts) | Starts runs, `terminate()`, and the optional recovery scan at startup |
| `DurableContextImpl` | [`src/runtime/context.ts`](./src/runtime/context.ts) | `ctx.step()`, `ctx.parallel()`, `ctx.idempotent()` and the replay lookup |
| `RecoveryEngine` | [`src/runtime/recovery.ts`](./src/runtime/recovery.ts) | Builds the replay cursor from the journal and re-invokes the workflow function |
| `Heartbeat` | [`src/runtime/heartbeat.ts`](./src/runtime/heartbeat.ts) | Periodic liveness write; stops when its writes are fenced |
| Operation keys | [`src/serialization/operation-key.ts`](./src/serialization/operation-key.ts) | SHA-256 of the run id, step name and sequence number |

The data model has three tables: `runs`, `steps` and `outcomes`.

**Normal execution.** `workflow.run(input)` creates a run, stores the input in the run's metadata and starts a heartbeat. Each `ctx.step(name, fn)` computes an operation key from the run id, the step name and a sequence number. It then runs `fn` and records the result under that key.

**Recovery.** A run whose status is `running` or `recovering` and whose heartbeat is older than `staleTimeoutMs` is stale. A recovering process claims it with an atomic update, loads its outcomes into a replay cursor keyed by operation key, and calls the workflow function again from the beginning with the stored input. A step whose key is in the cursor returns the recorded result without calling `fn`. The first step without a recorded result runs normally.

```mermaid
sequenceDiagram
    participant P1 as Process 1
    participant P2 as Process 2 (restart)
    participant J as Journal

    P1->>J: step "research": run fn, record outcome
    P1->>J: step "analyze": run fn
    Note over P1: process dies before "analyze" is recorded
    P2->>J: find stale runs, claim run (generation + 1)
    P2->>J: load outcomes into the replay cursor
    P2->>P2: step "research": key found, return recorded result
    P2->>J: step "analyze": key not found, run fn, record outcome
```

[Core Concepts](./docs/concepts.md) and the [Recovery Guide](./docs/guides/recovery.md) describe each phase in detail.

## What it guarantees

Each guarantee holds only under the conditions stated next to it.

| Guarantee | Conditions | Where to look |
|---|---|---|
| A step whose outcome was recorded is not executed again during recovery; its recorded result is returned | The run is recovered through `RecoveryEngine` (directly or via `autoRecover`), and the workflow calls its steps with the same names in the same order | [`context.ts`](./src/runtime/context.ts), [`tests/runtime/recovery.test.ts`](./tests/runtime/recovery.test.ts) |
| Claiming a stale run is atomic: one `UPDATE ... RETURNING` moves it to `recovering`, increments `recovery_generation` and returns the new generation | Both stores | [`sqlite.ts`](./src/stores/sqlite.ts), [`postgres.ts`](./src/stores/postgres.ts), [`tests/stores/claim-recovery.test.ts`](./tests/stores/claim-recovery.test.ts) |
| Generation fencing: run, step, outcome and heartbeat writes include the generation the writer holds and are rejected with `DurableError('FENCED')` when it no longer matches. A superseded worker stops its heartbeat, aborts, and writes no terminal state | One database shared by all workers. Applies to the core `RecoveryEngine` path, not to the LangGraph adapter | [`tests/integration/recovery-fencing-race.test.ts`](./tests/integration/recovery-fencing-race.test.ts), [`tests/integration/postgres-concurrent-fencing.test.ts`](./tests/integration/postgres-concurrent-fencing.test.ts) |
| Recovery refuses to replay a journal written by an incompatible workflow version (`DurableError('INCOMPATIBLE_RECOVERY')`) before any step runs | Opt-in: the workflow declares `workflowVersion` | [Workflow Version Compatibility](./docs/guides/recovery.md#workflow-version-compatibility), [`tests/runtime/workflow-version-compatibility.test.ts`](./tests/runtime/workflow-version-compatibility.test.ts) |
| SQLite and PostgreSQL behave the same at the contract level | Both stores run the same contract suite | [`tests/stores/journal-store.suite.ts`](./tests/stores/journal-store.suite.ts) |

### What a recovery needs

A crashed run is recovered only when all of these hold:

- The journal (the SQLite file or the PostgreSQL database) still contains the run.
- The run's status is `running` or `recovering` and its last heartbeat is older than `staleTimeoutMs` (30 seconds by default).
- A process constructs a `DurableWorkflow` with the **same workflow name** and `autoRecover: true`, or calls `RecoveryEngine.recover()` itself. The workflow function must call the same steps in the same order, because replay matches steps by name and position.

Calling `workflow.run()` again after a crash does **not** resume the crashed run. It starts a new run and executes every step, and the crashed run stays in `running`. [Getting Started](./docs/getting-started.md) shows both behaviors with a real process kill.

## Engineering decisions worth reading

- **Journal results, not events.** The library records each step's result and replays it by key; it does not replay an event history against deterministic workflow code. The cost is that keys are positional, which is why the opt-in `workflowVersion` gate exists ([Non-Deterministic Workflow Changes](./docs/guides/recovery.md#non-deterministic-workflow-changes)).
- **Fencing tokens in SQL.** Every ownership-sensitive statement carries `AND recovery_generation = ?`, and a stale worker learns that it lost the run from a rejected write instead of from a lock it may no longer hold ([Concurrency Model](./docs/concepts.md#concurrency-model)).
- **Claim in one statement.** The recovery claim is a single compare-and-set that returns the new generation, so no other claim can interleave between reading and incrementing it.
- **One contract, two stores.** [`tests/stores/journal-store.suite.ts`](./tests/stores/journal-store.suite.ts) runs unchanged against SQLite and against PostgreSQL in a container started by Testcontainers.
- **Property-based tests.** fast-check covers serialization round-trips, operation-key determinism, store behavior, budget and loop detection, and recovery logic (`tests/**/*.property.test.ts`).
- **Documented limits.** The side-effect window and the lack of single-flight in `idempotent()` are tested and documented as accepted behavior ([`tests/runtime/crash-window.test.ts`](./tests/runtime/crash-window.test.ts)).
- **Dashboard hardening.** Loopback bind by default, rejection of ambiguous bind addresses, and an allow-list for SSE payloads so results, errors and run configuration never reach the unauthenticated stream ([`CHANGELOG.md`](./CHANGELOG.md)).

Stack: TypeScript 5.7 (strict, ESM with a CommonJS build), Node.js 22+, `better-sqlite3`, `pg`, superjson, Hono for the dashboard, Vitest, fast-check, Testcontainers.

## What it does not guarantee

- **No exactly-once execution of side effects.** If the process dies after a step's `fn` has run but before its outcome is recorded, the step runs again on recovery. External effects (payments, emails, writes to other systems) need their own idempotency keys. See [Crash Window](./docs/concepts.md#crash-window-side-effect-window).
- **The two idempotency APIs have different scopes, and neither is exactly-once.** The `idempotent(ctx, name, args, fn)` helper builds its key from the run id, the name and the arguments, so its deduplication is limited to that run. `ctx.idempotent(key, fn)` uses the key you pass as is, and the store looks outcomes up by key without filtering by run, so a literal key such as `'send-email-user-123'` returns the result recorded by an earlier run. In both cases two concurrent calls with the same key are not coordinated (both can run `fn`; only one outcome is stored), and a crash between `fn` and the recording of its result makes `fn` run again.
- **Recovery happens at startup, not continuously.** `autoRecover` scans for stale runs once, when the `DurableWorkflow` is constructed. A run that becomes stale later, or that was not yet stale at that moment, is not picked up until another process starts. There is no background scheduler, retry policy, timer or wait primitive.
- **`failed` and `terminated` runs are not recovered.** Only runs in `running` or `recovering` are candidates. A run whose recovery attempt throws is marked `failed` and is not retried.
- **Concurrent `ctx.step()` calls are not safe for replay.** The sequence number in a step's key is read when the step starts and advanced when it finishes (or immediately on a replay hit). In a manual crash test (not part of `tests/`) that started two `ctx.step()` calls with `Promise.all` and then killed the process in a later step, recovery executed one of the two steps again. The same scenario written with `ctx.parallel()`, which assigns the sequence numbers before starting any branch, executed each branch once. Other concurrency patterns have not been tested. `ctx.parallel()` also does not cancel sibling branches when one fails.
- **The tests simulate crashes.** They make runs stale by backdating heartbeats and by throwing from inside steps or store calls. No test in `tests/` kills a real process. Real process kills appear only in [`examples/demo-crash-recovery.ts`](./examples/demo-crash-recovery.ts) and in the walkthrough in [Getting Started](./docs/getting-started.md). Each covers one scenario, and neither is run by `pnpm test` or CI.
- **The framework adapters are unverified prototypes.** No test imports LangGraph or the AI SDK; the adapters are tested against mocks.
  - `createDurableMiddleware` (`durable-agents/langgraph`) returns its own `beforeAgent`/`afterModel`/`afterAgent` hooks, which you call yourself; it is not a LangGraph middleware or checkpointer and does not attach to a graph. `afterModel` runs after the model call, so recovery does not avoid repeating that call, and when it finds a recorded outcome it returns without passing that outcome back, so nothing is replayed to the caller. It records outcomes under the caller's step id but does not create step rows; with a step id that is not in the store, the write was rejected with `DurableError('FENCED')` in a manual check. Its recovery path creates a new run and marks the stale ones `failed`, outside the generation fence.
  - `withDurability` (`durable-agents/ai-sdk`) keys its outcome by run id and name only, so two calls with the same name in one run return the first result. Its token extractor reads `promptTokens`/`completionTokens`, which AI SDK 7.1.21 does not expose (it uses `inputTokens`/`outputTokens`).
- **`maxCostUsd` does not limit spending in a normal run.** The budget's running cost is the sum of the outcomes recorded under `ctx.step()` and `ctx.parallel()` keys, and those outcomes always record a cost of 0. The costs that `withDurability` records (with a `costFunction`) are not added to it, and the LangGraph adapter has no budget governance at all. In a manual check, five `withDurability` calls recorded 5 USD against `maxCostUsd: 0.5` and the run completed with a cost of 0. Recorded adapter costs are only counted as the starting cost of a recovery. `maxSteps` and `maxDurationMs` do work; all budgets are checked between steps, not during one (see [Lifecycle Controls](./docs/guides/lifecycle-controls.md#budget-enforcement)).
- **The kill switch is cooperative.** `workflow.terminate(runId, reason)` persists `terminated` and aborts the run's signal. A step function that is already running is not interrupted; the next `ctx.step()` call throws.
- **The dashboard has no authentication.** It binds to `127.0.0.1` by default and does not validate the `Host` header, so the loopback bind does not protect against DNS rebinding. The runs table does not refresh by itself. See [Network Exposure](./docs/guides/dashboard.md#network-exposure).
- **No distributed coordination.** Fencing works against a single database. It is not leader election across stores.

## Running and testing it

Requirements:

- Node.js 22 or later (`engines` in `package.json`; CI uses Node 22).
- pnpm 11 (the version pinned in `packageManager`).
- `better-sqlite3` is a native module, installed as a regular dependency.
- Docker, for the PostgreSQL tests: [`tests/stores/postgres.test.ts`](./tests/stores/postgres.test.ts) and [`tests/integration/postgres-concurrent-fencing.test.ts`](./tests/integration/postgres-concurrent-fencing.test.ts) start a `postgres:16-alpine` container with Testcontainers.

```bash
git clone https://github.com/antonalag/durable-agents.git
cd durable-agents
pnpm install --frozen-lockfile
pnpm build            # compiles to dist/; required before running the examples or the CLI
pnpm test             # Vitest; needs Docker for the PostgreSQL tests
pnpm lint
pnpm typecheck
pnpm typecheck:tests
```

### Using it from another local project

The package is not on npm. To try it from another project, pack it into a tarball outside the repository and install the tarball:

```bash
# inside the durable-agents checkout
pnpm build
npm pack --pack-destination /tmp     # creates /tmp/durable-agents-0.1.1.tgz

# inside your test project
npm install /tmp/durable-agents-0.1.1.tgz
```

The installed package is imported as `durable-agents`, but it is this local build, not the npm package of the same name. [Getting Started](./docs/getting-started.md) continues from here with a first workflow and a crash-and-recover run.

### PostgreSQL store

`SqliteJournalStore` creates its schema in the constructor. `PostgresJournalStore` does not: call `migrate()` once before using it. Migration is idempotent, so calling it on every startup is safe. Without it, the first query fails with `relation "runs" does not exist`.

```typescript
import { DurableWorkflow, PostgresJournalStore } from 'durable-agents';

const store = new PostgresJournalStore({ connectionString: process.env.DATABASE_URL });
await store.migrate();

const workflow = new DurableWorkflow('my-agent', myFn, { store });
```

### Dashboard and CLI

```bash
node dist/cli.js dashboard --port 3100     # serves http://127.0.0.1:3100 from ./durable-agents.db
node dist/cli.js recover --db ./agent.db   # lists stale runs; it does not re-execute them
```

The dashboard renders the run list and step timelines on each request; reload the page to see new state. Details are in the [Dashboard Guide](./docs/guides/dashboard.md).

## Examples

The examples are TypeScript files that Node.js runs directly through its built-in type stripping; no `tsx` or other runner is needed. They import the package's public API, which resolves to the local `dist/` build, so run `pnpm build` first:

```bash
pnpm build
node examples/demo-crash-recovery.ts
node examples/ai-sdk-tool-agent.ts
node examples/langgraph-research-agent.ts
```

Running a `.ts` file directly is a stricter requirement than the package's `engines` field (Node.js 22 or later). Type stripping is enabled by default from Node.js 22.18.0; Node.js 22.6.0 to 22.17.x need `node --experimental-strip-types`, and earlier versions cannot run the files directly. The examples were run with Node.js 22.24.0 and 26.15.0. Each script exits with a non-zero code when it fails or, where it has checks, when a check fails. The examples are not run by `pnpm test` or by CI. [`examples/README.md`](./examples/README.md) has the details and the command to type-check them.

| Example | What is real and what is simulated | What it shows | What it does not show |
|---|---|---|---|
| [`demo-crash-recovery.ts`](./examples/demo-crash-recovery.ts) | Real child processes, a real `SIGKILL` and a real SQLite journal. The step functions only log their execution, wait briefly and return a string | One scenario: a five-step workflow is killed during `draft`; a second process started with `autoRecover: true` recovers the same run id. The steps completed before the kill do not run again, `draft` runs again, and the remaining steps run in the second process. It checks 13 conditions and counts step executions in a log kept outside the journal | Exactly-once execution (the interrupted step runs twice), recovery of a run that is not yet stale, other workflows or failure points, PostgreSQL, concurrent recovery workers. It needs a POSIX system for `SIGKILL` and has been run on Linux only; macOS is untested |
| [`ai-sdk-tool-agent.ts`](./examples/ai-sdk-tool-agent.ts) | Simulated. The model and the tool are local functions; the AI SDK is not imported and `withDurability` is not used | Within one run, a second `idempotent()` call with the same name and arguments returns the recorded result without calling the tool. A second run calls the tool again, because results are not shared between runs | Crash recovery, protection in the window between a tool's side effect and the recording of its result, any behavior of the AI SDK |
| [`langgraph-research-agent.ts`](./examples/langgraph-research-agent.ts) | Simulated. The pipeline stages are local functions; LangGraph and the `durable-agents/langgraph` adapter are not used | A pipeline of `ctx.step()` calls with a `ctx.parallel()` fan-out (not `Promise.all` over `ctx.step()`), its lifecycle events and the resulting journal | A crash or recovery, any behavior of LangGraph or of the adapter. Its use of `ctx.parallel()` follows the one crash scenario described above and is not a general guarantee of replay-safe concurrency |

## Documentation

- [Getting Started](./docs/getting-started.md): local install, first workflow, crash and recovery with a real process kill.
- [Core Concepts](./docs/concepts.md): outcome journaling, replay, operation keys, heartbeats, the crash window and the concurrency model.
- [Recovery Guide](./docs/guides/recovery.md): stale detection, `RecoveryEngine`, `autoRecover`, edge cases and `workflowVersion`.
- [API Reference](./docs/api-reference.md): public exports.
- [Lifecycle Controls](./docs/guides/lifecycle-controls.md): budgets, loop detection, graceful stop and the kill switch.
- [Dashboard Guide](./docs/guides/dashboard.md): web UI, CLI, network exposure and the SSE stream.
- [Adapters Guide](./docs/guides/adapters.md): what the experimental LangGraph and AI SDK adapters actually do, and their limitations.
- [CHANGELOG](./CHANGELOG.md): what changed in each recorded version, and what is unreleased.

The guides and the API reference were checked against the code for this case study. Where any document and the code disagree, the code is authoritative.

## License

[MIT](./LICENSE). Security reports: see [SECURITY.md](./SECURITY.md).
