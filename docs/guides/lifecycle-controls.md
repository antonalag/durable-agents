# Lifecycle Controls Guide

This guide covers the controls that stop a run: budget limits, loop detection, the kill switch and graceful stop, and the events they emit. All of them act at step boundaries. None of them interrupts a step function that is already running, and none of them reverts side effects that have already happened.

## Budget Enforcement

Budget enforcement sets limits on step count, wall-clock time and recorded cost. Limits are checked **before every `ctx.step()` call** and **before and after every `ctx.parallel()` group**. When a limit is reached, the run moves to a graceful stop. Calls made through `withDurability`, `idempotent()` or the LangGraph adapter do not go through these checks.

How each limit behaves:

- **`maxSteps`** counts the run's executed `ctx.step()` and `ctx.parallel()` steps, including those executed before a crash; steps served from the journal during a recovery are not counted twice. The check happens before a step starts, so the step that finds the limit reached still runs, as the summary step of the graceful stop. With `maxSteps: 2` and a workflow of five steps, three steps run and the run ends `terminated` with `terminationReason: 'budget_exceeded'` (checked manually).
- **`maxDurationMs`** is measured from the start of the run (or of the recovery) and is also only checked at step boundaries, so a long step can run past it.
- **`maxCostUsd` does not limit spending in a normal run.** The running cost is the sum of the outcomes recorded under `ctx.step()` and `ctx.parallel()` keys, and those outcomes always record a cost of 0. Costs recorded by `withDurability` are not added, and the LangGraph adapter has no budget governance. During a recovery, the costs of all outcomes already recorded for the run are summed as the starting cost. See the limitation under [`BudgetConfig`](../api-reference.md#budgetconfig).

### BudgetConfig

```typescript
import { DurableWorkflow } from 'durable-agents';

const workflow = new DurableWorkflow('my-agent', agentFn, {
  store,
  budget: {
    maxSteps: 20,           // graceful stop once 20 steps have run (one summary step follows)
    maxDurationMs: 60_000,  // graceful stop at the first step boundary after 60 seconds
    maxCostUsd: 0.50,       // not enforced in a normal run (see above)
    warningThreshold: 0.8,  // emit warning at 80% usage (default)
  },
});
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxCostUsd` | `number \| undefined` | — | Limit on the summed recorded cost. Not reached in a normal run (see above) |
| `maxSteps` | `number \| undefined` | — | Step count at which the graceful stop starts |
| `maxDurationMs` | `number \| undefined` | — | Wall-clock time from run start, checked at step boundaries |
| `warningThreshold` | `number` | `0.8` | Fraction (0–1) at which a `budget:warning` event fires |

### How It Works

1. Before each step, `checkBudget` evaluates all configured limits against the run's current totals and elapsed time.
2. When the metric closest to its limit crosses `warningThreshold` (default 80%), the runtime emits a `budget:warning` event, once per metric.
3. When any metric reaches or exceeds its limit, the runtime emits `budget:exceeded` and starts a **graceful stop**: the step being entered runs as the summary step, and the next step call throws.

### BudgetCheckResult

`checkBudget` returns a structured result:

```typescript
interface BudgetCheckResult {
  status: 'ok' | 'warning' | 'exceeded';
  triggeredBy?: 'maxCostUsd' | 'maxSteps' | 'maxDurationMs';
  percentUsed: number;
}
```

The `triggeredBy` field tells you which limit caused the highest usage. When multiple limits are configured, the worst status wins.

## Loop Detection

Loop detection analyzes recent step history **after each step** to catch agents stuck in repetitive patterns.

### LoopConfig

```typescript
const workflow = new DurableWorkflow('research-agent', agentFn, {
  store,
  loopDetection: {
    windowSize: 10,          // analyze last 10 steps
    maxRepetitions: 3,       // flag after 3+ consecutive repetitions
    maxNoProgressSteps: 4,   // flag after 4 steps with identical output
    action: 'graceful_stop', // trigger graceful stop (default)
  },
});
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `windowSize` | `number` | `10` | Number of recent steps to analyze |
| `maxRepetitions` | `number` | `3` | Consecutive same-tool calls before flagging |
| `maxNoProgressSteps` | `number` | `4` | Consecutive identical-output steps before flagging |
| `action` | `'graceful_stop' \| 'emit_only'` | `'graceful_stop'` | What to do when a loop is detected |

### Detection Types

The detector checks three patterns in order:

#### 1. Same Tool (`same_tool`)

The agent is calling the same tool over and over. Detected when the last N consecutive steps all have the same node name, where N exceeds `maxRepetitions`.

```
step: search → search → search → search  ← flagged (4 > 3)
```

#### 2. No Progress (`no_progress`)

The agent is executing steps but producing identical outputs. Detected when the last `maxNoProgressSteps` steps all have the same output hash.

```
step: analyze (hash: abc) → refine (hash: abc) → retry (hash: abc) → check (hash: abc)  ← flagged
```

#### 3. Oscillation (`oscillation`)

The agent is bouncing between two tools in an A-B-A-B pattern. Detected when alternating pairs exceed `maxRepetitions`.

```
step: search → summarize → search → summarize → search → summarize → search → summarize  ← flagged
```

### Post-Step Analysis

After each step completes, the runtime:

1. Records the step's node name and output hash in the history window
2. Calls `detectLoop` with the window and config
3. If a loop is detected, emits a `loop:detected` event
4. If `action` is `'graceful_stop'`, transitions the run to stopping phase
5. If `action` is `'emit_only'`, the event fires but execution continues

## Kill Switch

Stops a run without a summary step. The stop is **cooperative**: it takes effect at the next step boundary, not in the middle of a step.

```typescript
await workflow.terminate(runId, 'User requested abort');
```

### Behavior

- `terminate()` first writes status `'terminated'` to the store, with `terminationReason: 'kill_switch'` and a `terminationDetail` field containing your reason string. Then it aborts the run's `AbortController`.
- A step function that is already running is **not** interrupted: it runs to completion and its outcome is recorded. The signal is checked when the next `ctx.step()` or `ctx.parallel()` call starts, and that call throws an `AbortError`. A step function can observe `ctx.signal` itself to stop earlier.
- The heartbeat keeps writing until the workflow function returns, because `run()` stops it on exit. In a manual check, `terminate()` resolved immediately, the in-flight step finished about 500 ms later, the heartbeat kept advancing in between, and `run()` then resolved with `undefined`.
- No summary step is executed after the abort.
- Side effects that already happened are not reverted.
- `run()` resolves with `undefined` instead of the workflow's result (see [`DurableWorkflow`](../api-reference.md#durableworkflow)).
- `terminate()` only works on runs started by the same `DurableWorkflow` instance; for other runs it throws `DurableError('RUN_TERMINATED')`.

### When to Use

Kill switch is for emergency situations:
- The agent is producing harmful output
- A deployment rollback needs to stop all in-flight runs
- The user explicitly cancels via UI

For non-emergency stops where you want a clean summary, use graceful stop instead.

## Graceful Stop

Graceful stop gives the agent one final chance to produce a summary before shutting down. It's triggered automatically by budget enforcement and loop detection, but you can also trigger it programmatically.

### State Machine

```
running → stopping → terminated
```

1. **running** — Normal execution. Steps execute as usual.
2. **stopping** — The next step call is allowed (the "summary step") but no steps after that.
3. **terminated** — Execution is complete. No more steps are allowed.

### How It Works

1. When a graceful stop is triggered (budget exceeded or loop detected), the lifecycle phase transitions from `running` to `stopping`.
2. The next `ctx.step()` call is permitted — this is the summary step. A `ctx.parallel()` group is not permitted as a summary step; it throws an `AbortError`.
3. The summary step's promise is subject to a **30-second timeout**. When it expires, the promise is rejected; the step function itself is not cancelled and may keep running.
4. After the summary step completes (or times out), the phase transitions to `terminated`.
5. Any subsequent `ctx.step()` calls throw an `AbortError`.
6. If the workflow function then ends with that error, the run is stored as `terminated` with the termination reason (`'budget_exceeded'` or `'loop_detected'`) in its metadata, and `run()` resolves with `undefined`. If the summary step was the workflow's last step and the function returns normally, the run is stored as `completed`.

### Summary Step Timeout

The 30-second timeout (`SUMMARY_STEP_TIMEOUT_MS`) keeps the run from waiting forever on a summary step:

```typescript
// Internally, the runtime wraps the summary step:
const result = await withTimeout(originalStep(name, fn), 30_000);
```

`withTimeout` only rejects the promise it returns; it does not stop the underlying function. When it fires, the summary step call throws and the run moves to `terminated` status, while the step function may still be running.

## Configuration Examples

### Step Budget Only

A workflow where a step limit is enough and loops are not a concern (for example, a human drives each turn):

```typescript
const chatbot = new DurableWorkflow('support-bot', handleChat, {
  store,
  budget: {
    maxSteps: 50,
    warningThreshold: 0.9, // warn late since human is driving
  },
});
```

### Autonomous Agent with Loop Detection

A research agent that runs unsupervised — loops are the primary risk:

```typescript
const researcher = new DurableWorkflow('researcher', researchFn, {
  store,
  loopDetection: {
    windowSize: 8,
    maxRepetitions: 3,
    maxNoProgressSteps: 3,
    action: 'graceful_stop',
  },
});
```

### Both Controls Combined

Step and time limits together with loop detection:

```typescript
const agent = new DurableWorkflow('long-agent', agentFn, {
  store,
  budget: {
    maxSteps: 100,
    maxDurationMs: 300_000, // 5 minutes
    warningThreshold: 0.8,
  },
  loopDetection: {
    windowSize: 10,
    maxRepetitions: 3,
    maxNoProgressSteps: 4,
    action: 'graceful_stop',
  },
});

// Monitor events
agent.on('budget:warning', (e) => {
  console.warn(`Budget ${(e.percentUsed * 100).toFixed(0)}% used`);
});

agent.on('loop:detected', (e) => {
  console.warn(`Loop detected: ${e.loopType} at step ${e.detectedAtStep}`);
});
```

### Emit-Only Loop Detection (Monitoring Without Stopping)

If you want visibility into loops without stopping the agent (useful during development):

```typescript
const dev = new DurableWorkflow('dev-agent', agentFn, {
  store,
  loopDetection: {
    windowSize: 10,
    maxRepetitions: 5, // higher tolerance
    action: 'emit_only', // don't stop, just emit event
  },
});

dev.on('loop:detected', (e) => {
  // Log it, send to monitoring, but don't interrupt
  metrics.increment('agent.loop_detected', { type: e.loopType });
});
```

## Event Hooks

All lifecycle control events are emitted through the workflow's typed `EventBus`. Subscribe with `workflow.on()`.

### `budget:warning`

Fired when a budget metric crosses the warning threshold. Fires once per metric.

```typescript
interface BudgetWarningEvent {
  type: 'budget:warning';
  timestamp: Date;
  runId: string;
  currentCost: number;
  budgetLimit: number;
  percentUsed: number; // 0–1 fraction
}
```

```typescript
workflow.on('budget:warning', (event) => {
  slack.send(`⚠️ Agent ${event.runId} at ${(event.percentUsed * 100).toFixed(0)}% budget`);
});
```

### `budget:exceeded`

Fired when a budget metric reaches its limit. The workflow will begin graceful stop.

```typescript
interface BudgetExceededEvent {
  type: 'budget:exceeded';
  timestamp: Date;
  runId: string;
  currentCost: number;
  budgetLimit: number;
  action: 'graceful_stop' | 'terminate';
}
```

```typescript
workflow.on('budget:exceeded', (event) => {
  logger.error(`Run ${event.runId} exceeded budget: $${event.currentCost}/$${event.budgetLimit}`);
});
```

### `loop:detected`

Fired when the loop detector identifies a repetitive pattern.

```typescript
interface LoopDetectedEvent {
  type: 'loop:detected';
  timestamp: Date;
  runId: string;
  loopType: 'same_tool' | 'no_progress' | 'oscillation';
  detectedAtStep: number;
  repetitions: number;
}
```

```typescript
workflow.on('loop:detected', (event) => {
  logger.warn(
    `Loop: ${event.loopType} detected at step ${event.detectedAtStep} ` +
    `(${event.repetitions} repetitions)`
  );
});
```

### Subscribing and Unsubscribing

```typescript
// Subscribe
const handler = (e: BudgetWarningEvent) => console.log(e);
workflow.on('budget:warning', handler);

// Unsubscribe when no longer needed
workflow.off('budget:warning', handler);
```

### All Available Events

For completeness, the full event map also includes runtime lifecycle events:

| Event | When |
|-------|------|
| `run:started` | A new run begins |
| `run:completed` | A run finishes successfully |
| `run:failed` | A run fails with an error |
| `run:recovered` | A stale run is recovered from journal |
| `step:started` | A step begins execution |
| `step:completed` | A step finishes (includes cost and duration) |
| `budget:warning` | A budget metric crosses the warning threshold |
| `budget:exceeded` | A budget metric is exceeded (graceful stop begins) |
| `loop:detected` | A repetitive pattern is identified |
