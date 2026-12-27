# API Reference

Complete reference for all public exports from `durable-agents`.

---

## Classes

### DurableWorkflow

Main orchestrator that runs a workflow function with step-level journaling, budget enforcement, loop detection, and heartbeat-based stale detection.

```ts
class DurableWorkflow<TInput, TOutput> {
  readonly name: string;
  readonly eventBus: EventBus;

  constructor(name: string, fn: WorkflowFn<TInput, TOutput>, opts: DurableWorkflowOptions);

  on<K extends keyof EventMap>(type: K, handler: (event: EventMap[K]) => void): void;
  off<K extends keyof EventMap>(type: K, handler: (event: EventMap[K]) => void): void;
  run(input: TInput, options?: { signal?: AbortSignal }): Promise<TOutput>;
  terminate(runId: string, reason: string): Promise<void>;
}
```

**Parameters (constructor):**

| Param | Type | Description |
|-------|------|-------------|
| `name` | `string` | Unique workflow name |
| `fn` | `WorkflowFn<TInput, TOutput>` | Async function receiving `(ctx, input)` |
| `opts` | `DurableWorkflowOptions` | Store, budget, loop, heartbeat config |

**Usage:**

```ts
import { DurableWorkflow, SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore(':memory:');
const workflow = new DurableWorkflow('research', async (ctx, input: string) => {
  const data = await ctx.step('fetch', () => fetchData(input));
  return ctx.step('summarize', () => summarize(data));
}, { store });

const result = await workflow.run('quantum computing');
```

> **`terminate()` semantics:**
>
> - `terminate()` persists the 'terminated' status to the durable store before aborting local execution (persistence-first semantics).
> - If the store write fails, the error propagates to the caller and the run remains eligible for stale recovery (the abort signal still fires for best-effort local cleanup).
> - The abort is cooperative: a step function that is already running is not interrupted (see [Kill Switch](./guides/lifecycle-controls.md#kill-switch)).
> - It throws `DurableError('RUN_TERMINATED')` if the run is not active in this `DurableWorkflow` instance.

> **What `run()` resolves with.** `run()` always creates a new run; it never resumes an existing one (recovery goes through `RecoveryEngine` or `autoRecover`). It resolves with the workflow function's return value when the run completes, and rejects with the function's error after marking the run `failed`. In these cases it **resolves with `undefined`** instead, without throwing, even though the declared return type is `TOutput`:
>
> - the run was stopped with `terminate()` (status `terminated`, `metadata.terminationReason: 'kill_switch'`);
> - a budget limit or the loop detector stopped it (status `terminated`, `terminationReason` `'budget_exceeded'` or `'loop_detected'`);
> - one of its writes was fenced because another worker claimed the run (no status is written by this worker);
> - the `signal` passed in `options` was aborted (no status is written; the run stays `running` until it becomes stale).
>
> To tell a completed run from a stopped one, read the run from the store (`store.getRun(runId)`; the id is in the `run:started` event) and check its `status`.

---

### DurableContextImpl

Execution context passed to workflow functions. Provides `step`, `parallel`, and `idempotent` primitives that journal outcomes for replay on crash recovery.

```ts
class DurableContextImpl {
  readonly run: ExecutionRun;
  readonly signal: AbortSignal;

  constructor(opts: DurableContextOptions);

  step<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  parallel<T>(steps: Array<{ name: string; fn: () => T | Promise<T> }>): Promise<T[]>;
  idempotent<T>(operationKey: string, fn: () => T | Promise<T>): Promise<T>;
}
```

**Usage:**

```ts
// Inside a workflow function:
const result = await ctx.step('analyze', () => analyzeData(input));
const [a, b] = await ctx.parallel([
  { name: 'taskA', fn: () => doA() },
  { name: 'taskB', fn: () => doB() },
]);
```

---

### RecoveryEngine

Detects stale runs and recovers an existing run. `recover()` loads every outcome recorded for the run's steps into a replay cursor, then calls the workflow function again from the beginning with the given input. A `ctx.step()` call whose key (run id, name, position) is in the cursor returns the recorded result without calling its function; any other step runs normally. Loading an outcome into the cursor does not mean it is used: a step that is no longer called with the same name at the same position runs again. A step that was interrupted before its outcome was recorded also runs again.

```ts
class RecoveryEngine {
  constructor(store: JournalStore, eventBus: EventBus, staleTimeoutMs: number);

  detectStaleRuns(): Promise<ExecutionRun[]>;
  recover<TInput, TOutput>(
    runId: string,
    fn: WorkflowFn<TInput, TOutput>,
    input: TInput,
    generation: number,
    currentWorkflowVersion?: string,
  ): Promise<TOutput>;
}
```

**Parameters (constructor):**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `store` | `JournalStore` | — | Persistence backend |
| `eventBus` | `EventBus` | — | Event emitter for recovery events |
| `staleTimeoutMs` | `number` | — | Heartbeat silence threshold (ms) |

The `generation` passed to `recover()` is the fencing token returned by `claimRunForRecovery` (the `RecoveryClaim.generation`). The engine threads it into every ownership-sensitive write, so a worker whose claim has been superseded is rejected rather than corrupting the winner's journal.

`currentWorkflowVersion` is compared with the `workflowVersion` stored in the run's configuration before any cursor is built. If they differ, including when only one of them is defined, `recover()` throws `DurableError('INCOMPATIBLE_RECOVERY')` and leaves the run in `recovering`. Pass the same value the workflow was started with, or omit it if the run was started without one. See [Workflow Version Compatibility](./guides/recovery.md#workflow-version-compatibility).

**Usage:**

```ts
import { EventBus, RecoveryEngine, SqliteJournalStore, type WorkflowFn } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
const workflowFn: WorkflowFn<{ topic: string }, string> = async (ctx, input) =>
  ctx.step('research', () => `notes about ${input.topic}`);

const engine = new RecoveryEngine(store, new EventBus(), 30_000);
for (const run of await engine.detectStaleRuns()) {
  if (run.config.name !== 'research') continue; // only recover runs of this workflow
  const claim = await store.claimRunForRecovery(run.runId);
  if (!claim) continue; // run is terminal, or another worker raced ahead
  await engine.recover(
    claim.run.runId,
    workflowFn,
    claim.run.metadata.input as { topic: string }, // DurableWorkflow.run() stores the input here
    claim.generation,
    'research@1', // the workflowVersion the run was started with; omit if it had none
  );
}
```

> **Generation fencing scope.** Generation fencing applies to the core `RecoveryEngine` recovery path only. When a stale run is reclaimed, its `recovery_generation` advances and every subsequent ownership-sensitive write (`updateHeartbeat`, `createStep`, `recordOutcome`, `updateStep`, `updateRun`, including `terminate()`) must carry the held generation; a stale worker's writes are rejected with `DurableError('FENCED')`.
>
> This is single-database fencing for the documented single-store deployment model — it is **not** distributed leader election or universal cross-store coordination. The LangGraph adapter recovery path is deliberately **outside** the fence: it uses a create-new-run recovery model (it marks matching stale runs failed and starts a fresh run) rather than reclaiming a generation. See the [recovery guide](./guides/recovery.md).

---

### EventBus

Typed pub/sub for lifecycle events. Used internally by `DurableWorkflow` and exposed for custom monitoring.

```ts
class EventBus {
  on<K extends keyof EventMap>(type: K, handler: (event: EventMap[K]) => void): void;
  off<K extends keyof EventMap>(type: K, handler: (event: EventMap[K]) => void): void;
  emit<K extends keyof EventMap>(type: K, event: EventMap[K]): void;
}
```

**Usage:**

```ts
import { EventBus } from 'durable-agents';

const bus = new EventBus();
bus.on('step:completed', (event) => {
  console.log(`Step ${event.nodeName} completed in ${event.durationMs}ms`);
});
```

---

### Heartbeat

Periodically updates `lastHeartbeat` on a run to signal liveness. Used by the runtime to detect stale runs.

```ts
class Heartbeat {
  constructor(
    store: JournalStore,
    runId: string,
    intervalMs: number,
    generation: number,   // the fencing generation the caller holds
    eventBus?: EventBus,  // receives heartbeat:failed and heartbeat:fenced
  );

  start(): void;
  stop(): void;
  isRunning(): boolean;
}
```

Each beat calls `store.updateHeartbeat(runId, generation)`. If the update is not applied because the run's generation has moved on, the heartbeat stops itself and emits `heartbeat:fenced`. A store error emits `heartbeat:failed`. `DurableWorkflow` and `RecoveryEngine` create and stop heartbeats themselves; constructing one directly is only needed when driving the store by hand.

**Usage:**

```ts
import { EventBus, Heartbeat, SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
const run = await store.createRun({ name: 'manual-run' });
const heartbeat = new Heartbeat(store, run.runId, 10_000, run.recoveryGeneration, new EventBus());
heartbeat.start();
// ... do work ...
heartbeat.stop();
```

---

### SqliteJournalStore

SQLite-backed `JournalStore` using `better-sqlite3`. File-based storage, appropriate for development, experimentation and scenarios compatible with its concurrency characteristics.

```ts
class SqliteJournalStore implements JournalStore {
  constructor(filePath: string);
}
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `filePath` | `string` | Path to SQLite file, or `':memory:'` for in-memory |

**Usage:**

```ts
import { SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
```

**Schema management:** the constructor enables WAL mode and foreign keys, then creates the schema from an inline DDL string. The SQL lives in the source instead of being read from a file at runtime, which avoids filesystem lookups inside the bundled output. A database created by an earlier version gets the `cost_usd`, `recovery_generation` and `owner_token` columns added on open.

---

### PostgresJournalStore

PostgreSQL-backed `JournalStore` using `pg.Pool`. Centralized storage for scenarios where several processes share one database.

```ts
class PostgresJournalStore implements JournalStore {
  constructor(config: PoolConfig);
}
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `config` | `PoolConfig` (from `pg`) | PostgreSQL connection pool configuration |

**Usage:**

```ts
import { PostgresJournalStore } from 'durable-agents';

const store = new PostgresJournalStore({
  connectionString: process.env.DATABASE_URL,
});
await store.migrate(); // required before first use; idempotent
```

**Schema management:** unlike the SQLite store, the constructor does not touch the database. `migrate()` runs an inline SQL constant (`CREATE ... IF NOT EXISTS`) and then `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` for `cost_usd`, `recovery_generation` and `owner_token`, so it is safe to call on every startup. As in the SQLite store, the SQL is embedded in the source rather than read from a file at runtime.

---

## Functions

### checkBudget

Evaluates current run totals against budget limits. Returns status (`ok`, `warning`, `exceeded`) and which limit triggered.

```ts
function checkBudget(input: BudgetCheckInput): BudgetCheckResult;
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `input.totals` | `{ cost: number; tokens: number; steps: number }` | Current usage totals |
| `input.elapsedMs` | `number` | Elapsed wall-clock time |
| `input.config` | `BudgetConfig \| undefined` | Budget limits |

**Returns:** `BudgetCheckResult` — `{ status, triggeredBy?, percentUsed }`

**Usage:**

```ts
import { checkBudget } from 'durable-agents';

const result = checkBudget({
  totals: { cost: 0.08, tokens: 5000, steps: 4 },
  elapsedMs: 12000,
  config: { maxCostUsd: 0.10, warningThreshold: 0.8 },
});
// result.status === 'warning', result.triggeredBy === 'maxCostUsd'
```

---

### detectLoop

Analyzes step history for repetitive patterns: same-tool repetition, no-progress, and oscillation.

```ts
function detectLoop(history: readonly StepRecord[], config: LoopConfig | undefined): LoopDetectionResult;
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `history` | `readonly StepRecord[]` | Recent step records with `nodeName`, `sequence`, `outputHash?` |
| `config` | `LoopConfig \| undefined` | Detection thresholds |

**Returns:** `LoopDetectionResult` — `{ detected, loopType?, repetitions?, action? }`

**Usage:**

```ts
import { detectLoop } from 'durable-agents';

const result = detectLoop(stepHistory, {
  windowSize: 10,
  maxRepetitions: 3,
  action: 'graceful_stop',
});
if (result.detected) console.log(`Loop: ${result.loopType}`);
```

---

### idempotent

Reuses a recorded result for a tool call within one run. Computes the operation key `SHA-256(runId, toolName, args)` and calls `ctx.idempotent(key, fn)`: if an outcome with that key is already recorded, it returns that result instead of calling `fn`. Because the key contains the run id, a different run does not see the result.

```ts
function idempotent<TArgs, TResult>(
  ctx: DurableContextImpl,
  toolName: string,
  args: TArgs,
  fn: () => Promise<TResult>,
): Promise<TResult>;
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `ctx` | `DurableContextImpl` | Current execution context |
| `toolName` | `string` | Unique tool identifier |
| `args` | `TArgs` | Tool arguments (used for key computation) |
| `fn` | `() => Promise<TResult>` | Function to execute (skipped on cache hit) |

**Returns:** `Promise<TResult>`

**Usage:**

```ts
import { idempotent } from 'durable-agents';

const result = await idempotent(ctx, 'web-search', { query: 'AI agents' }, async () => {
  return await searchWeb('AI agents');
});
```

> **Semantics and limitations:**
>
> **`idempotent()` and `ctx.idempotent()` have different scopes.** `idempotent()` builds a key that includes the run id, so it deduplicates within one run. `ctx.idempotent(key, fn)` uses `key` as is, and `JournalStore.getOutcomeByKey()` looks outcomes up by key across the whole store without filtering by run. A literal key such as `'send-email-user-123'` therefore returns a result recorded by an earlier run.
>
> **Not exactly-once.** If the process crashes between `fn()` returning and the outcome being persisted, nothing was recorded and `fn()` is called again on the next attempt or recovery.
>
> **Concurrent same-key calls are not coordinated.** Both functions check for an existing outcome and, if none exists, run `fn()` and record the result, with no lock between the check and the write. If two calls with the *same* key run concurrently (in the same process or across processes), both may observe "no outcome yet" and both may execute `fn()`. The `UNIQUE(operation_key)` constraint still prevents duplicate *persistence* (the second `recordOutcome` is rejected), but the side effect inside `fn()` may have already run twice. There is no locking or single-flight coordination.
>
> For external operations requiring stronger guarantees (e.g., sending payments, dispatching webhooks), pair with service-level idempotency keys provided by the downstream service.

---

### serialize / deserialize

Type-preserving serialization using SuperJSON. Handles `Date`, `Map`, `Set`, `Buffer`, `BigInt`, etc.

```ts
function serialize(value: unknown): string;
function deserialize<T = unknown>(serialized: string): T;
```

**Usage:**

```ts
import { serialize, deserialize } from 'durable-agents';

const json = serialize({ date: new Date(), map: new Map([['a', 1]]) });
const restored = deserialize(json);
// restored.date instanceof Date === true
```

---

### computeOperationKey

Generates a deterministic SHA-256 hex key from any number of inputs. Used internally to produce stable operation keys for idempotency and replay.

```ts
function computeOperationKey(...inputs: unknown[]): string;
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `...inputs` | `unknown[]` | Any serializable values (order matters) |

**Returns:** `string` — 64-char hex SHA-256 hash

**Usage:**

```ts
import { computeOperationKey } from 'durable-agents';

const key = computeOperationKey('run-123', 'search', { query: 'test' });
// '8a3f...' (deterministic for same inputs)
```

---

### validateRunConfig

Validates a workflow configuration. Throws `DurableError` with code `'INVALID_CONFIG'` on validation failures.

```ts
function validateRunConfig(config: {
  name: string;
  heartbeatIntervalMs?: number;
  staleTimeoutMs?: number;
  budget?: BudgetConfig;
  loopDetection?: LoopConfig;
}): void;
```

**Throws:** `DurableError` if:
- `name` is empty
- `heartbeatIntervalMs >= staleTimeoutMs`
- Budget or loop detection values are out of range

**Usage:**

```ts
import { validateRunConfig } from 'durable-agents';

validateRunConfig({
  name: 'my-workflow',
  heartbeatIntervalMs: 5000,
  staleTimeoutMs: 30000,
  budget: { maxCostUsd: 1.0 },
});
```

---

### withTimeout

Wraps a promise with a timeout. Rejects with `Error('Summary step timeout')` if the promise doesn't settle within `ms`.

```ts
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T>;
```

**Parameters:**

| Param | Type | Description |
|-------|------|-------------|
| `promise` | `Promise<T>` | Promise to race against timeout |
| `ms` | `number` | Timeout in milliseconds |

**Returns:** `Promise<T>`

**Usage:**

```ts
import { withTimeout } from 'durable-agents';

const result = await withTimeout(fetchData(), 5000);
```

---

## Types and Interfaces

### RunConfig

Configuration for a workflow run.

```ts
interface RunConfig {
  name: string;
  workflowVersion?: string;       // Opt-in recovery compatibility token
  maxSteps?: number;
  budget?: BudgetConfig;
  loopDetection?: LoopConfig;
  heartbeatIntervalMs?: number;   // Default: 10000
  staleTimeoutMs?: number;        // Default: 30000
  autoRecover?: boolean;
  metadata?: Record<string, unknown>;
}
```

---

### BudgetConfig

Cost, step, and duration limits for a run.

```ts
interface BudgetConfig {
  maxCostUsd?: number;
  maxSteps?: number;
  maxDurationMs?: number;
  warningThreshold?: number;  // Default: 0.8 (fires warning at 80%)
  costFunction?: (tokens: { inputTokens: number; outputTokens: number }) => number;
}
```

`costFunction` converts extracted token counts into a USD cost. It is applied only inside the adapters (LangGraph, AI SDK), where token counts are available, before the adapter persists its outcome. It must be a pure, synchronous function — no network calls or async work. If it throws, or returns `NaN`, `Infinity`, or a negative value, the adapter throws and the outcome is not persisted. The cost it produces is recorded on the outcome, but it is not counted towards `maxCostUsd` during a normal run (see the limitation below).

```ts
const budget: BudgetConfig = {
  maxCostUsd: 1.0,
  costFunction: ({ inputTokens, outputTokens }) =>
    inputTokens * 0.000003 + outputTokens * 0.000015,
};
```

> **Limitation: `maxCostUsd` does not limit spending in a normal run.** The budget's running cost is built from the outcomes recorded under `ctx.step()` and `ctx.parallel()` keys. Those outcomes always record `costUsd: 0`, and the runtime never applies `costFunction` to them. The costs that `withDurability` records are stored under a different key and are not added during the run, and the LangGraph adapter has no budget governance. In a manual check, five `withDurability` calls recorded 5 USD in total against `maxCostUsd: 0.5`, no `budget:exceeded` event fired, and the run completed with `totals.cost` 0. During a recovery, the costs of all outcomes already recorded for the run, adapters' included, are summed as the starting cost, so they can count towards the limit from that point on. The runtime tests exercise `maxCostUsd` by injecting costs into `ctx.step()` outcomes through a wrapped or mocked store; no test combines `maxCostUsd` with an adapter.
>
> `maxSteps` and `maxDurationMs` do not depend on costs. All limits are checked at step boundaries (before each `ctx.step()`, and before and after each `ctx.parallel()` group), so a step that is running is never interrupted by a budget. See [Budget Enforcement](./guides/lifecycle-controls.md#budget-enforcement).

---

### LoopConfig

Thresholds for loop detection patterns.

```ts
interface LoopConfig {
  windowSize?: number;           // Default: 10
  maxRepetitions?: number;       // Default: 3
  maxNoProgressSteps?: number;   // Default: 4
  action?: 'graceful_stop' | 'emit_only';  // Default: 'graceful_stop'
}
```

---

### ExecutionRun

Represents a workflow execution with its current state and cumulative totals.

```ts
interface ExecutionRun {
  runId: string;
  status: RunStatus;
  config: RunConfig;
  metadata: Record<string, unknown>;
  totals: { cost: number; tokens: number; steps: number; recoveryCount: number };
  createdAt: Date;
  updatedAt: Date;
  recoveryGeneration: number;
  ownerToken?: string;
}

type RunStatus =
  | 'pending'
  | 'running'
  | 'recovering'
  | 'completed'
  | 'failed'
  | 'stale'
  | 'terminated';
```

---

### Step

An individual step within a run.

```ts
interface Step {
  stepId: string;
  runId: string;
  nodeName: string;
  sequence: number;
  status: StepStatus;
  startedAt: Date;
  completedAt?: Date;
  inputStateHash?: string;
  cost: TokenCost;
  attempt: number;
}

type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
```

> **`sequence: -1` (out-of-band marker):** Steps created by `ctx.idempotent()` and by the AI SDK adapter's `withDurability()` use `sequence: -1`. This is an intentional marker for steps that are not allocated a positional sequence — they are keyed by an explicit `operationKey` rather than by position in the run. It is not an error or a sentinel for "unknown"; positional steps (via `ctx.step()` / `ctx.parallel()`) always receive a non-negative sequence.

---

### OutcomeRecord

Cached result of an operation, keyed by operation key for replay.

```ts
interface OutcomeRecord {
  outcomeId: string;
  stepId: string;
  operationType: OperationType;
  operationKey: string;
  result: unknown;
  tokens: TokenCost;
  durationMs: number;
  recordedAt: Date;
}

type OperationType = 'llm_call' | 'tool_call' | 'custom';
```

---

### TokenCost

Token usage and estimated cost for a single operation.

```ts
interface TokenCost {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
```

---

### JournalStore

Persistence interface for runs, steps, and outcomes. Implement this to add a custom backend.

Ownership-sensitive writes (`updateRun`, `createStep`, `updateStep`, `recordOutcome`, `updateHeartbeat`) take a mandatory `expectedGeneration` and are applied only while the run's persisted `recovery_generation` still matches it. On mismatch, `updateRun`/`createStep`/`updateStep`/`recordOutcome` throw `DurableError('FENCED')`; `updateHeartbeat` does not throw and returns `false` instead. See [Generation fencing](#recoveryengine).

```ts
interface JournalStore {
  createRun(config: RunConfig): Promise<ExecutionRun>;
  getRun(runId: string): Promise<ExecutionRun | null>;
  updateRun(
    runId: string,
    updates: Partial<Pick<ExecutionRun, 'status' | 'metadata' | 'totals'>>,
    expectedGeneration: number,
  ): Promise<ExecutionRun>;
  listRuns(filter?: ListRunsFilter): Promise<ExecutionRun[]>;
  deleteRun(runId: string): Promise<void>;

  createStep(step: Omit<Step, 'completedAt'>, expectedGeneration: number): Promise<Step>;
  getStep(stepId: string): Promise<Step | null>;
  updateStep(
    stepId: string,
    updates: Partial<Pick<Step, 'status' | 'completedAt' | 'cost' | 'attempt'>>,
    expectedGeneration: number,
  ): Promise<Step>;
  listSteps(runId: string): Promise<Step[]>;

  recordOutcome(outcome: OutcomeRecord, expectedGeneration: number): Promise<OutcomeRecord>;
  getOutcome(outcomeId: string): Promise<OutcomeRecord | null>;
  getOutcomeByKey(operationKey: string): Promise<OutcomeRecord | null>;
  listOutcomes(stepId: string): Promise<OutcomeRecord[]>;

  updateHeartbeat(runId: string, expectedGeneration: number): Promise<boolean>;
  findStaleRuns(timeoutMs: number): Promise<ExecutionRun[]>;

  claimRunForRecovery(runId: string): Promise<RecoveryClaim | null>;
  deleteRunsOlderThan(maxAgeMs: number): Promise<number>;
}

interface RecoveryClaim {
  run: ExecutionRun;
  generation: number;
  ownerToken: string;
}
```

---

### DurableEvent / EventMap

Union of all lifecycle events and the typed event map.

```ts
type DurableEvent =
  | RunStartedEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunRecoveredEvent
  | StepStartedEvent
  | StepCompletedEvent
  | BudgetWarningEvent
  | BudgetExceededEvent
  | LoopDetectedEvent
  | HeartbeatFailedEvent
  | HeartbeatFencedEvent;

type EventMap = {
  'run:started': RunStartedEvent;
  'run:completed': RunCompletedEvent;
  'run:failed': RunFailedEvent;
  'run:recovered': RunRecoveredEvent;
  'step:started': StepStartedEvent;
  'step:completed': StepCompletedEvent;
  'budget:warning': BudgetWarningEvent;
  'budget:exceeded': BudgetExceededEvent;
  'loop:detected': LoopDetectedEvent;
  'heartbeat:failed': HeartbeatFailedEvent;
  'heartbeat:fenced': HeartbeatFencedEvent;
};
```

`heartbeat:failed` fires when a heartbeat write rejects (transient store error). `heartbeat:fenced` fires when a heartbeat write is not applied because the run's generation advanced past the one this worker holds — the heartbeat stops beating and yields the run to the newer claimant.

---

### DurableWorkflowOptions

Options for the `DurableWorkflow` constructor.

```ts
interface DurableWorkflowOptions {
  store: JournalStore;
  heartbeatIntervalMs?: number;   // Default: 10000
  staleTimeoutMs?: number;        // Default: 30000
  autoRecover?: boolean;
  eventBus?: EventBus;
  budget?: BudgetConfig;
  loopDetection?: LoopConfig;
  workflowVersion?: string;       // Stored in each run's config; recovery refuses a mismatch
}
```

`workflowVersion` is copied into the configuration of every run the workflow starts, and `autoRecover` passes it to `RecoveryEngine.recover()`. See [Workflow Version Compatibility](./guides/recovery.md#workflow-version-compatibility).

---

### WorkflowFn

The signature for a workflow function.

```ts
type WorkflowFn<TInput, TOutput> = (ctx: DurableContextImpl, input: TInput) => Promise<TOutput>;
```

---

### RunPhase / TerminationReason

Lifecycle phase and termination reason for active runs.

```ts
type RunPhase = 'running' | 'stopping' | 'terminated';
type TerminationReason = 'budget_exceeded' | 'loop_detected' | 'kill_switch';
```

---

### BudgetStatus / BudgetCheckInput / BudgetCheckResult

Types used by `checkBudget`.

```ts
type BudgetStatus = 'ok' | 'warning' | 'exceeded';

interface BudgetCheckInput {
  totals: { cost: number; tokens: number; steps: number };
  elapsedMs: number;
  config: BudgetConfig | undefined;
}

interface BudgetCheckResult {
  status: BudgetStatus;
  triggeredBy?: 'maxCostUsd' | 'maxSteps' | 'maxDurationMs';
  percentUsed: number;
}
```

---

### LoopType / LoopAction / StepRecord / LoopDetectionResult

Types used by `detectLoop`.

```ts
type LoopType = 'same_tool' | 'no_progress' | 'oscillation';
type LoopAction = 'graceful_stop' | 'emit_only';

interface StepRecord {
  nodeName: string;
  sequence: number;
  outputHash?: string;
}

interface LoopDetectionResult {
  detected: boolean;
  loopType?: LoopType;
  repetitions?: number;
  action?: LoopAction;
}
```

---

## Errors

### DurableError

Base error class with a machine-readable `code` field.

```ts
class DurableError extends Error {
  readonly code: DurableErrorCode;
  readonly cause?: Error;

  constructor(code: DurableErrorCode, message: string, options?: { cause?: Error });
  toJSON(): { code: string; message: string; cause?: string };
}

type DurableErrorCode =
  | 'BUDGET_EXCEEDED'
  | 'LOOP_DETECTED'
  | 'RUN_TERMINATED'
  | 'STORE_ERROR'
  | 'INVALID_CONFIG'
  | 'FENCED'
  | 'INCOMPATIBLE_RECOVERY'
  | 'DASHBOARD_PORT_IN_USE';
```

Codes the library actually throws:

| Code | Thrown by |
|------|-----------|
| `INVALID_CONFIG` | Configuration validation in the `DurableWorkflow` constructor, an invalid `costFunction` result in the adapters, an invalid dashboard `hostname` |
| `FENCED` | Ownership-sensitive `JournalStore` writes when the caller's held generation no longer matches the run's persisted `recovery_generation` (see [Concurrency Model](./concepts.md#concurrency-model)). `DurableWorkflow.run()` catches it and resolves with `undefined`; `RecoveryEngine.recover()` rethrows it |
| `INCOMPATIBLE_RECOVERY` | `RecoveryEngine.recover()` and the LangGraph adapter's `beforeAgent`, when the run's `workflowVersion` does not match the current one |
| `RUN_TERMINATED` | `DurableWorkflow.terminate()`, when the run is not active in that instance |
| `DASHBOARD_PORT_IN_USE` | `startDashboard()`, when the port is taken |

`BUDGET_EXCEEDED`, `LOOP_DETECTED` and `STORE_ERROR` are declared but not thrown anywhere in the current code. A budget or loop stop does not reject `run()`; it resolves with `undefined` (see [`DurableWorkflow`](#durableworkflow)).

**Usage:**

```ts
import { DurableWorkflow, DurableError } from 'durable-agents';

try {
  await workflow.run(input);
} catch (err) {
  if (err instanceof DurableError) {
    console.error(`[${err.code}] ${err.message}`);
  }
}
```

---

### DurableAdapterError

Error class for adapter-specific failures. It is exported, but the current adapters do not throw it.

```ts
class DurableAdapterError extends Error {
  readonly adapter: 'langgraph' | 'ai-sdk';
  readonly code: string;

  constructor(message: string, adapter: 'langgraph' | 'ai-sdk', code: string);
}
```

---

### PeerDependencyError

Thrown when a required peer dependency for an adapter is missing.

```ts
class PeerDependencyError extends DurableAdapterError {
  constructor(packageName: string, minVersion: string, adapter: 'langgraph' | 'ai-sdk');
}
```

**Usage:**

```ts
import { PeerDependencyError } from 'durable-agents';

try {
  const { createDurableMiddleware } = await import('durable-agents/langgraph');
} catch (err) {
  if (err instanceof PeerDependencyError) {
    console.error(err.message);
    // "durable-agents/langgraph requires "@langchain/langgraph" (>=0.2.0)..."
  }
}
```

---

## Subpath Exports

### `durable-agents/langgraph`

LangGraph.js framework adapter. Requires `@langchain/langgraph` >= 0.2.0 as a peer dependency.

```ts
import { createDurableMiddleware, extractLangGraphTokens } from 'durable-agents/langgraph';
```

#### createDurableMiddleware

Creates an object with optional `beforeAgent`, `afterModel`, and `afterAgent` hooks for the caller to invoke. It is an experimental prototype: it does not attach to a LangGraph graph and does not replay recorded responses. See the [Adapters Guide](./guides/adapters.md#langgraph-adapter-experimental-prototype) for what it does.

```ts
function createDurableMiddleware(options: LangGraphDurableOptions): DurableMiddleware;

interface LangGraphDurableOptions {
  store: JournalStore;
  config: RunConfig;
  eventBus?: EventBus;
}
```

**Usage:**

```ts
import { createDurableMiddleware } from 'durable-agents/langgraph';
import { SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
const middleware = createDurableMiddleware({
  store,
  config: { name: 'research-agent' },
});
```

#### extractLangGraphTokens

Extracts token usage from a LangGraph model response.

```ts
function extractLangGraphTokens(response: unknown): TokenCost;
```

---

### `durable-agents/ai-sdk`

Vercel AI SDK adapter. Requires `ai` >= 4.0.0 as a peer dependency.

```ts
import { withDurability, extractAiSdkTokens } from 'durable-agents/ai-sdk';
```

#### withDurability

Wraps a call with outcome journaling. If an outcome with its operation key is already recorded (for example when the run is being recovered), it returns that result instead of calling `fn`. Its token extractor reads `usage.promptTokens` and `usage.completionTokens`, which AI SDK 7 does not expose, and the cost it records is not counted towards `maxCostUsd` during a normal run (see [`BudgetConfig`](#budgetconfig)). See the [Adapters Guide](./guides/adapters.md#ai-sdk-adapter-withdurability).

```ts
function withDurability<T>(
  durableCtx: AiSdkDurableContext,
  name: string,
  fn: () => Promise<T>,
): Promise<T>;

interface AiSdkDurableContext {
  store: JournalStore;
  ctx: DurableContextImpl;
  eventBus: EventBus;
}
```

**Usage:**

```ts
import { withDurability } from 'durable-agents/ai-sdk';

const result = await withDurability(durableCtx, 'generate-summary', async () => {
  return await generateText({ model, prompt });
});
```

> **Operation-key contract (name uniqueness):**
>
> `withDurability` derives its operation key from the run id and the `name` only — `computeOperationKey(run.runId, name)`. It does **not** include a positional sequence. Within a single run, `name` is therefore the durable identity of the call:
>
> - **Give each distinct AI SDK call a unique `name` per run.** Two calls with different names produce distinct outcomes.
> - **Reusing the same `name` in the same run targets the same durable outcome.** The second call returns the first call's cached result instead of executing again. This is what makes replay work on recovery, but if you reuse a `name` for a genuinely different call, the second call will silently return the first result rather than run.
>
> This differs from `ctx.step()`, which is keyed by position (`name` + sequence), so repeated `ctx.step('x', ...)` calls are distinct operations. For `withDurability`, uniqueness is on `name` alone.

#### extractAiSdkTokens

Extracts token usage from an AI SDK response.

```ts
function extractAiSdkTokens(response: unknown): TokenCost;
```

---

### `durable-agents/dashboard`

Web dashboard for inspecting runs, steps, and live events.

```ts
import { startDashboard } from 'durable-agents/dashboard';
```

#### startDashboard

Starts the Hono web server. If an `eventBus` is given, it also serves an SSE event stream at `/events`.

```ts
function startDashboard(options: DashboardOptions): Promise<DashboardServer>;

interface DashboardOptions {
  store: JournalStore;
  port?: number;        // Default: 3100
  hostname?: string;    // Default: '127.0.0.1' (loopback only)
  eventBus?: EventBus;
}

interface DashboardServer {
  port: number;
  close(): Promise<void>;
}
```

**Usage:**

```ts
import { startDashboard } from 'durable-agents/dashboard';
import { SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
const server = await startDashboard({ store, port: 3100 });
// Dashboard at http://127.0.0.1:3100
await server.close();
```

**Security:** the dashboard has no authentication.

- **Bind address:** by default it binds only to `127.0.0.1`. A non-loopback `hostname` such as `'0.0.0.0'` or `'::'` must be set explicitly, and the dashboard then logs a warning via `console.warn`. The check uses the address the server actually bound to.
- **Rejected values:** `''`, `'0'`, values containing whitespace, and non-strings are rejected with `DurableError` code `INVALID_CONFIG`.
- **SSE payloads:** `/events` sends an allow-listed subset of each event and never includes `config`, `result`, `error`, or `generation`.
- **Errors:** startup rejects with `DurableError` code `DASHBOARD_PORT_IN_USE` if the port is taken.

See the [Dashboard Guide](./guides/dashboard.md#network-exposure) for the full field list and known limitations.
