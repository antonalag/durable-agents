# Core Concepts

This page explains the fundamental ideas behind durable-agents: how your agent's work is persisted, how recovery works after a crash, and how the runtime tracks liveness and prevents runaway behavior.

## Outcome Journaling

Outcome journaling is the core mechanism that makes agent workflows durable. Every time a step executes successfully, its result is recorded to a persistent journal store. If the process crashes and restarts, the runtime replays cached results from the journal instead of re-executing expensive LLM calls.

Think of it as a transaction log for your agent — every completed operation is written to durable storage before the workflow moves on.

### How It Works

1. Your workflow calls `ctx.step(name, fn)`.
2. The runtime computes a deterministic **operation key** for this step.
3. If no cached outcome exists for that key, `fn` executes and the result is recorded.
4. When that run is recovered and the step is called again with the same name at the same position, the same operation key is found in the journal, so the cached result is returned immediately and `fn` is not called.

```mermaid
sequenceDiagram
    participant W as Workflow
    participant S as Step (ctx.step)
    participant J as Journal Store

    Note over W,J: First execution (fresh mode)
    W->>S: ctx.step("analyze", fn)
    S->>S: Compute operation key
    S->>J: Check for cached outcome
    J-->>S: Not found
    S->>S: Execute fn()
    S->>J: Record outcome (result, duration, tokens)
    S-->>W: Return result

    Note over W,J: Recovery (replay mode)
    W->>S: ctx.step("analyze", fn)
    S->>S: Compute operation key
    S->>J: Check for cached outcome
    J-->>S: Found — return cached result
    S-->>W: Return cached result (fn never called)
```

The journal store persists three entities:

- **ExecutionRun** — the top-level workflow execution with status, totals, and config.
- **Step** — an individual operation within a run, ordered by sequence number.
- **OutcomeRecord** — the actual result of a step, keyed by a deterministic operation key.

## Recovery Semantics

When a process crashes mid-execution, recovery brings the workflow back to where it left off. The `RecoveryEngine` handles this by loading all completed outcomes from the journal and building a **replay cursor** — a lookup map of operation keys to their cached results.

### Replay vs Re-Execute

The runtime operates in one of two modes:

| Mode | When | Behavior |
|------|------|----------|
| **fresh** | Normal first execution | Every step calls `fn`, records outcome to journal |
| **replay** | Recovery after crash | Steps with cached outcomes return immediately; new steps execute normally |

There is no explicit "switch" between modes. The `DurableContextImpl` checks the replay cursor on every `ctx.step()` call. If a cached outcome exists for the computed operation key, it returns the cached result. If not, it executes the function and records the outcome. This means a recovery run seamlessly transitions from replaying cached steps to executing fresh ones.

### The Replay Cursor

The replay cursor is a `Map<string, OutcomeRecord>` built by the `RecoveryEngine`:

1. Load all steps for the run, ordered by sequence.
2. For each completed step, load its outcomes.
3. Index outcomes by their `operationKey`.

During recovery, the context starts in `'replay'` mode with this pre-built cursor. As steps execute, they hit the cache and skip `fn` execution until reaching a step that wasn't completed before the crash — at which point normal execution resumes.

### What Gets Skipped

Only the user-provided function (`fn`) is skipped during replay. The runtime still:
- Increments the internal sequence counter.
- Returns the cached result to the workflow.
- Allows the workflow to proceed to the next step.

This ensures the workflow's control flow remains identical regardless of whether it's a fresh run or a recovery.

## Operation Keys

Operation keys are deterministic, collision-resistant identifiers computed for each step. They are the mechanism that links a step call in code to its cached outcome in the journal.

### How They're Computed

```typescript
operationKey = SHA-256(superjson(runId) + '\0' + superjson(stepName) + '\0' + superjson(sequence))
```

The `computeOperationKey` function:
1. Takes variable inputs (typically `runId`, `stepName`, `sequence`).
2. Serializes each input with [superjson](https://github.com/blitz-js/superjson) (preserving Date, Map, Set, etc.).
3. Sorts object keys for determinism.
4. Joins serialized parts with a null byte separator.
5. Produces a SHA-256 hex digest.

### Why This Matters

- **Idempotency** — the same step in the same run always maps to the same key. If the outcome exists, re-execution is skipped.
- **Collision avoidance** — SHA-256 with distinct inputs makes accidental collisions effectively impossible.
- **Cross-restart stability** — the key doesn't depend on timestamps or random IDs, so it's identical across process restarts.

Because keys are positional (`runId + stepName + sequence`), they stop matching if the workflow's step names or order change between the original run and recovery. To make recovery across such changes explicit and safe — rather than silently re-executing or replaying a stale result — declare a `workflowVersion`; see [Workflow Version Compatibility](./guides/recovery.md#workflow-version-compatibility).

### Usage in the Idempotent Decorator

The idempotency APIs use the same store lookup, with a different key. `idempotent(ctx, name, args, fn)` computes the key from the run id, the name and the arguments. `ctx.idempotent(key, fn)` takes the key you pass:

```typescript
const result = await ctx.idempotent('send-email-user-123', async () => {
  return await sendEmail(user);
});
// A later call with the same key returns the recorded result instead of calling fn,
// in this run or in any other run on the same store, because the key does not contain the run id.
```

Neither call is exactly-once: see [What `idempotent()` and `ctx.idempotent()` Actually Do](#what-idempotent-and-ctxidempotent-actually-do).

## Heartbeats

A heartbeat is a periodic liveness signal written to the journal store. It lets the system detect when a process has crashed without cleanly shutting down.

### How It Works

When a run starts, a `Heartbeat` instance begins updating the run's `lastHeartbeat` timestamp at a configurable interval (default: 10 seconds). If the process crashes, the heartbeat stops updating. Other processes (or a restart) can detect that the heartbeat has gone stale.

### Stale Detection

A run is considered **stale** when:
- Its status is `'running'` or `'recovering'` AND
- Its `lastHeartbeat` is older than `staleTimeoutMs` (default: 30 seconds)

The `findStaleRuns(timeoutMs)` query on the journal store returns all runs matching this condition. Staleness is computed by this query each time; it is not written to the run's status (see [ExecutionRun Lifecycle](#executionrun-lifecycle)).

### Configuration

```typescript
const workflow = new DurableWorkflow('my-agent', fn, {
  store,
  heartbeatIntervalMs: 10_000,  // How often to update heartbeat (default: 10s)
  staleTimeoutMs: 30_000,       // How long before a run is considered stale (default: 30s)
  autoRecover: true,            // Automatically recover stale runs on startup
});
```

**Rule of thumb:** `staleTimeoutMs` should be at least 2–3× `heartbeatIntervalMs` to avoid false positives from temporary GC pauses or network hiccups.

### Auto-Recovery

When `autoRecover: true` is set, the workflow checks for stale runs on startup (via `queueMicrotask`) and feeds them into the `RecoveryEngine`. Each stale run is recovered independently — if one fails, the others still proceed.

## Steps and Runs

The data model has two main entities for tracking execution progress: **ExecutionRun** (the top-level workflow execution) and **Step** (an individual operation within a run).

### ExecutionRun Lifecycle

These are the statuses the runtime writes to the `runs` table:

```
createRun → pending → running ──→ completed | failed | terminated
                         │
                         │  stale (derived, see below) + claimRunForRecovery
                         ▼
                     recovering ──→ completed | failed | terminated
                         │
                         └─ stale again + claimRunForRecovery → recovering
```

| Status | Written by | Meaning |
|--------|-----------|---------|
| `pending` | `createRun` | Run row created. `DurableWorkflow.run()` and the LangGraph adapter's `beforeAgent` replace it with `running` right away |
| `running` | `run()`, `beforeAgent` | The run is executing in the process that started it |
| `recovering` | `claimRunForRecovery` | A recovery has claimed the run and advanced its generation. A run whose recovery was refused with `INCOMPATIBLE_RECOVERY` stays here |
| `completed` | `run()`, `RecoveryEngine.recover()`, `afterAgent` | The workflow function returned |
| `failed` | `run()`, `recover()`, `beforeAgent` | The workflow function threw during a normal run or a recovery. The LangGraph adapter's `beforeAgent` also marks matching stale runs `failed` |
| `terminated` | `terminate()`, graceful stop in `run()` or `recover()` | Stopped by the kill switch, a budget limit or the loop detector |

**`stale` is a condition, not a stored status.** A run is stale when its status is `running` or `recovering` and its `lastHeartbeat` is older than `staleTimeoutMs`. `findStaleRuns()` computes this at query time. `RunStatus` declares a `'stale'` value, but the runtime never writes it, so a run never appears with status `stale`.

A run can also stay in `running` (or `recovering`) indefinitely: when its process crashed and the run has not been recovered yet, or when `run()` ended because the caller's `AbortSignal` fired, which writes no status. Both become stale once the heartbeat stops.

`completed`, `failed` and `terminated` are final: `findStaleRuns()` and `claimRunForRecovery()` only consider `running` and `recovering`.

An `ExecutionRun` tracks aggregate totals:

```typescript
totals: {
  cost: number;          // Total USD spent
  tokens: number;        // Total tokens consumed
  steps: number;         // Total steps executed
  recoveryCount: number; // How many times this run was recovered
}
```

### Step Lifecycle

Each step row has its own status. The runtime creates every step directly as `running`:

```
createStep → running ──→ completed   (outcome recorded)
                    └──→ failed      (fn threw)
```

| Status | Written by | Meaning |
|--------|-----------|---------|
| `running` | `createStep` in `ctx.step()`, `ctx.parallel()`, `ctx.idempotent()` and `withDurability` | The step row exists and its function has started |
| `completed` | The same calls, after the outcome is recorded; `RecoveryEngine.recover()` for rows that have an outcome but were left `running` | The function returned and its outcome is in the journal |
| `failed` | `ctx.step()`, `ctx.parallel()` and `withDurability` when the function throws | No outcome was recorded |

A step can stay `running` permanently. This happens when the process died while the function ran (the re-execution during recovery creates a **new** row and the old one is left as it is), when the step's outcome write was fenced, or when the function passed to `ctx.idempotent()` threw, since that call does not mark its step `failed`.

Steps served from the journal during a recovery create no row at all.

`StepStatus` also declares `'pending'` and `'skipped'`. The runtime never writes either; the store only stores them if a caller creates or updates a step with that status itself.

Steps are ordered by a `sequence` number (0-indexed) that determines their position within the run. This sequence is critical for operation key computation and replay ordering.

### Parallel Steps

The `ctx.parallel()` method executes multiple steps concurrently. Each parallel branch gets its own sequence number (allocated contiguously), its own step record, and its own outcome. If any branch fails, the error propagates after all branches settle (using `Promise.allSettled` internally).

> **Limitation — sibling branches are not cancelled on failure.** When one branch fails, `ctx.parallel()` waits for all branches to settle and then throws the first rejection; it does not abort the siblings. A sibling that was still executing when the group failed may already have persisted its outcome, or may be left as a step in `running` state. Because the run then fails and can later be recovered, such a sibling can be **re-executed during recovery** (or replayed from its persisted outcome if it completed). This is accepted behavior in v0.1.1; parallel branch cancellation is deferred to v0.2. As with any re-execution window, guard non-idempotent side effects in parallel branches with external idempotency keys.

## Event System

The runtime emits typed events throughout a workflow's lifecycle. You can subscribe to these events for monitoring, logging, alerting, or building custom UIs like the built-in dashboard.

### EventBus

The `EventBus` is a simple typed pub/sub system:

```typescript
const workflow = new DurableWorkflow('my-agent', fn, { store });

workflow.on('step:completed', (event) => {
  console.log(`Step ${event.nodeName} completed in ${event.durationMs}ms`);
});

workflow.on('budget:warning', (event) => {
  console.log(`Budget ${(event.percentUsed * 100).toFixed(0)}% consumed`);
});
```

### Available Events

| Event | Fired When |
|-------|-----------|
| `run:started` | A new run begins executing |
| `run:completed` | A run finishes successfully |
| `run:failed` | A run encounters an unrecoverable error |
| `run:recovered` | A stale run is successfully recovered from the journal |
| `step:started` | A step begins executing |
| `step:completed` | A step finishes and its outcome is recorded |
| `budget:warning` | Cost/steps/duration reaches the warning threshold (default: 80%) |
| `budget:exceeded` | Cost/steps/duration exceeds the configured limit |
| `loop:detected` | The loop detector identifies a repetitive pattern |

### Event Payloads

Every event extends `BaseEvent` with a `timestamp` and `runId`. Specific events add relevant data:

- **`run:completed`** — includes the final `result` and aggregate `totals`.
- **`run:recovered`** — includes `recoveredFromStep` (where fresh execution resumed) and `totalStepsRecovered`.
- **`step:completed`** — includes `nodeName`, `sequence`, `cost` (TokenCost), and `durationMs`.
- **`budget:warning`** — includes `currentCost`, `budgetLimit`, and `percentUsed` (0–1 fraction).
- **`loop:detected`** — includes `loopType` (`'same_tool'` | `'no_progress'` | `'oscillation'`), `detectedAtStep`, and `repetitions`.

### Subscribing and Unsubscribing

```typescript
const handler = (event: StepCompletedEvent) => { /* ... */ };

// Subscribe
workflow.on('step:completed', handler);

// Unsubscribe
workflow.off('step:completed', handler);
```

The `EventBus` is also used internally by the dashboard's SSE endpoint to stream live updates to the browser.

## Crash Window (Side-Effect Window)

There is an unavoidable gap between when your function (`fn`) returns and when the runtime persists the outcome to the journal store via `recordOutcome()`. If the process crashes inside this window, the outcome is lost — and on recovery, `fn` will execute again.

```
fn() returns  ──→  [CRASH WINDOW]  ──→  recordOutcome() persists to store
```

This is not a bug. It's an inherent property of any system where side effects happen outside a transactional boundary. The library provides **durable replay of persisted outcomes**: once an outcome is written to the journal, a recovery of that run returns it instead of calling `fn` again. It does NOT provide **exactly-once execution of external side effects**. Those are different guarantees.

### What `idempotent()` and `ctx.idempotent()` Actually Do

Both look the operation key up in the store before calling `fn`, and return the recorded result if one exists. They differ in the key:

- `idempotent(ctx, name, args, fn)` computes `SHA-256(runId, name, args)`, so a recorded result is only reused within the same run.
- `ctx.idempotent(key, fn)` uses `key` as is. Outcomes are looked up by key across the whole store, without filtering by run, so a key that does not contain the run id (for example `'charge-order-123'`) also returns a result recorded by an earlier run.

Neither is a guarantee that `fn` runs at most once. If the process crashes between `fn()` and the persistence of its outcome, nothing was recorded, so the next call (or the recovery) calls `fn()` again. Concurrent calls with the same key are not coordinated either (see [Scope and Boundaries](#scope-and-boundaries)).

### Protecting Non-Idempotent Side Effects

For operations where re-execution is unsafe (charging a credit card, sending a notification, provisioning a resource), rely on **external idempotency keys** rather than the library alone:

- **Stripe:** pass an `Idempotency-Key` header with each charge request.
- **Databases:** use unique constraints or `INSERT ... ON CONFLICT DO NOTHING`.
- **Messaging:** use deduplication IDs (SQS `MessageDeduplicationId`, Kafka producer ID).

```typescript
const charge = await ctx.idempotent('charge-order-123', async () => {
  // The Stripe idempotency key protects against double-charging
  // even if this function runs twice due to a crash window re-execution.
  return await stripe.charges.create(
    { amount: 2000, currency: 'usd', customer: 'cus_xxx' },
    { idempotencyKey: 'order-123-charge' }
  );
});
```

The library reuses a result once it has been persisted. The external idempotency key covers what the library cannot: a crash in the window, or two concurrent calls with the same key.

## Concurrency Model

Concurrent recovery of the same run is coordinated by **single-database generation fencing**. Each run row has a `recovery_generation` column. A normally started run holds generation 0. `claimRunForRecovery` moves a stale run to `recovering` and increments its generation in one `UPDATE ... RETURNING` statement, and the claimant receives the new value.

Every journal write that depends on owning the run carries the generation the writer holds, and the SQL statement only applies when it still matches the persisted value:

| Write | Check in the SQL statement | When it is rejected |
|---|---|---|
| `updateRun` (status, metadata, totals; also used by `terminate()`) | `WHERE run_id = ? AND recovery_generation = ?` | Throws `DurableError('FENCED')` |
| `createStep` | `INSERT ... SELECT ... WHERE (SELECT recovery_generation FROM runs ...) = ?` | Throws `FENCED` |
| `updateStep` | generation of the step's run, by subquery | Throws `FENCED` |
| `recordOutcome` | generation of the run that owns the step, by subquery | Throws `FENCED` |
| `updateHeartbeat` | `WHERE run_id = ? AND recovery_generation = ?` | Returns `false`; the heartbeat stops and emits `heartbeat:fenced` |

`createRun`, `deleteRun`, `deleteRunsOlderThan` and all reads are not fenced. This is fencing against one database. It is **not** distributed leader election or coordination across stores.

### What the fence protects, and what it does not

The fence protects the **journal**: a superseded worker cannot add steps or outcomes to the run, change its status or totals, or keep its heartbeat fresh. It does **not** protect external side effects.

Inside `ctx.step()` the order is: `createStep` (fenced), then `fn()`, then `recordOutcome` (fenced), then `updateStep`. That gives two cases for a worker that has been superseded:

- **Superseded before the step starts.** `createStep` is rejected and `fn` is never called.
- **Superseded while `fn` is running.** `fn` runs to completion, including any charge, email or model call it makes, and only the following `recordOutcome` is rejected. The new owner does not find an outcome for that step and runs it again. The side effect can therefore happen twice.

`idempotent()`, `ctx.idempotent()` and `withDurability` follow the same order (`createStep` before `fn`). The LangGraph adapter records its outcome after the model call.

### What Happens With Multiple Workers

If two workers claim the same stale run, each claim gets a distinct, strictly increasing generation, and only the worker holding the highest one can write. The superseded worker learns that it lost the run when one of its writes is rejected, or when its heartbeat is not applied:

- A rejected write throws `DurableError('FENCED')`. `run()` and `RecoveryEngine.recover()` then abort the run's signal, write **no** terminal state and emit **no** `run:failed`. The abort is cooperative: a step function that is already running is not interrupted, and the next `ctx.step()` call throws.
- A heartbeat that is not applied stops beating and emits `heartbeat:fenced`, so the worker no longer keeps the run looking alive. On its own this does not abort the run; the worker stops at its next rejected write.

The tests cover two engines that both claim the run before either writes ([`tests/integration/recovery-fencing-race.test.ts`](../tests/integration/recovery-fencing-race.test.ts)), and 40 iterations of two PostgreSQL connections racing `createStep` and `recordOutcome` after both claims ([`tests/integration/postgres-concurrent-fencing.test.ts`](../tests/integration/postgres-concurrent-fencing.test.ts)). In both, the superseded worker leaves no rows and the winner completes.

### Scope and Boundaries

- **Single database.** The fence relies on each statement reading the current generation. In SQLite, writes are serialized by the database lock, which also applies when several processes share one file. In PostgreSQL, `createStep`, `updateStep` and `recordOutcome` read the generation through a subquery without an explicit row lock. The case where a claim commits while such a write is in progress is not covered by the current tests, so its behavior is not verified.
- **Side-effect window.** A crash between `fn()` returning and `recordOutcome()` persisting can still re-execute an external side effect on recovery. Pair non-idempotent side effects with external idempotency keys.
- **Concurrent same-key `idempotent()` is not single-flighted.** Two concurrent calls with the same operation key (same process or across processes) can both find no persisted outcome and both run `fn()`. The `UNIQUE(operation_key)` constraint still prevents duplicate persistence (only one outcome is stored), but the side effect may have run twice. There is no in-process lock or single-flight coordination; use external idempotency keys for non-idempotent side effects.
- **LangGraph adapter.** The LangGraph adapter recovery path is outside the fence: it creates a new run and marks the matching stale runs `failed` instead of claiming a generation.

### Deployment notes

- **Several recovery workers against one store:** the fence ensures that only the latest claimant's journal writes are accepted. It does not stop a superseded worker from finishing a step function that had already started.
- **Partition by run ID (optional):** routing recovery for a run to a deterministic worker reduces fenced, wasted work. It is not required for journal correctness.
