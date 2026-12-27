# Adapters Guide

`durable-agents` exports two framework adapters as subpaths: `durable-agents/ai-sdk` (`withDurability`) and `durable-agents/langgraph` (`createDurableMiddleware`). Both are **experimental prototypes**. Their tests use mocks; no test or example in this repository imports the AI SDK or LangGraph. Neither adapter is needed to use the core API (`DurableWorkflow`, `ctx.step()`, `ctx.parallel()`, `idempotent()`), and neither is covered by the guarantees described in [Core Concepts](../concepts.md) beyond what is listed below.

| Adapter | What it is | Main limitations |
|---|---|---|
| `withDurability` | A wrapper that records the result of one call under a key built from the run id and a name | Calls with the same name collide; its token extractor does not match AI SDK 7; its costs do not count towards `maxCostUsd`; a model call can still be repeated |
| `createDurableMiddleware` | Three hooks the caller invokes around its own code | No working integration with a LangGraph graph; does not replay recorded responses; does not create step rows; outside generation fencing |

## Peer dependencies and installation

`ai`, `@langchain/langgraph` and `@langchain/core` are optional peer dependencies. `withDurability` and `createDurableMiddleware` check, each time they are called, that their framework package can be resolved, and throw `PeerDependencyError` if it cannot. The check does not compare versions.

This repository is not published to npm; the npm package called `durable-agents` belongs to another project. To try the adapters, build the repository and install the local tarball as described in [Getting Started](../getting-started.md), then install the framework package next to it.

## AI SDK adapter (`withDurability`)

```ts
function withDurability<T>(
  durableCtx: { store: JournalStore; ctx: DurableContextImpl; eventBus: EventBus },
  name: string,
  fn: () => Promise<T>,
): Promise<T>;
```

What it does, in order (`src/adapters/ai-sdk.ts`):

1. Computes the operation key `SHA-256(runId, name)`. There is no sequence number in the key.
2. If the store already holds an outcome with that key, returns its result without calling `fn`.
3. Otherwise creates a step row (fenced, `sequence: -1`), calls `fn`, reads token counts from the result, applies `budget.costFunction` if there is one, records the outcome (fenced) and marks the step `completed`. If `fn` throws, the step is marked `failed` and no outcome is recorded.

It is called from inside a `DurableWorkflow` function, which provides `ctx`:

```ts
import { generateText, type LanguageModel } from 'ai';
import { withDurability } from 'durable-agents/ai-sdk';
import { DurableWorkflow, EventBus, SqliteJournalStore } from 'durable-agents';

declare const model: LanguageModel; // any AI SDK model

const store = new SqliteJournalStore('./journal.db');
const eventBus = new EventBus();

const workflow = new DurableWorkflow(
  'planning-agent',
  async (ctx, input: { task: string }) => {
    // Each call needs a name that is unique within the run (see the limitations below).
    const plan = await withDurability({ store, ctx, eventBus }, 'generate-plan', () =>
      generateText({ model, prompt: `Create a plan for: ${input.task}` }),
    );
    return plan.text;
  },
  { store, eventBus },
);
```

Limitations:

- **Calls with the same name collide.** Because the key is the run id and the name, a second call with the same name in the same run returns the first call's result without calling `fn`. In a manual check, two calls named `'generate'` both returned the first result and `fn` ran once.
- **The token extractor does not match AI SDK 7.** It reads `usage.promptTokens` and `usage.completionTokens`. AI SDK 7.1.21 reports `usage.inputTokens` and `usage.outputTokens`, so the recorded token counts are 0 and a `costFunction` receives zeros.
- **Its costs do not count towards `maxCostUsd`.** The budget only adds up outcomes recorded under `ctx.step()` and `ctx.parallel()` keys. `withDurability` calls are not counted in the run's step total or seen by loop detection either. See [`BudgetConfig`](../api-reference.md#budgetconfig).
- **Reuse happens only within the same run.** Calling `workflow.run()` again after a crash creates a new run with a new id, so every `withDurability` call runs again. The recorded results are reused only when the crashed run itself is recovered with `autoRecover` or `RecoveryEngine.recover()`, which requires the run to be stale (see the [Recovery Guide](./recovery.md)).
- **A model call can still be repeated.** If the process dies after `fn` returns but before the outcome is recorded, the call runs again on recovery. If another worker claims the run while `fn` is running, `fn` completes and only the outcome write is rejected.

## LangGraph adapter (experimental prototype)

`createDurableMiddleware({ store, config, eventBus? })` returns `{ beforeAgent, afterModel, afterAgent }`. There is no demonstrated working use with a LangGraph graph, so this guide shows no integration code. What the implementation does (`src/adapters/langgraph.ts`):

- **The hooks do not attach to a graph.** They are not a LangGraph middleware or checkpointer; the caller has to invoke them. In the public `DurableMiddleware` type the three hooks are optional properties, and their argument types require fields (`runId`, `config`, `step`, `totals`) that the implementation partly ignores.
- **`beforeAgent`** looks for stale runs with the same `config.name`, checks `workflowVersion` against the most recent one (throwing `INCOMPATIBLE_RECOVERY` on a mismatch), loads that run's outcomes, marks every matching stale run `failed`, creates a **new** run and starts its heartbeat. This recovery path is outside generation fencing: it never claims a generation.
- **`afterModel`** runs after the model call, so it cannot avoid that call. If the loaded outcomes contain its key, it returns without recording and **without returning the recorded response**: nothing is replayed to the graph or to the caller. Otherwise it extracts `usage_metadata.input_tokens` and `output_tokens` from the response, applies `costFunction`, and records the outcome under the caller's `step.stepId`.
- **It does not create step rows.** The outcome write requires a step row with that id in the same run. With a step id that is not in the store, the write was rejected with `DurableError('FENCED')` in a manual check against the SQLite store.
- **`afterAgent`** stops the heartbeat, marks the run `completed` with the totals passed in (or the run's own totals) and emits `run:completed`.
- **No `DurableContextImpl` for graph nodes.** The adapter creates a context internally but does not expose it, so `ctx.step()` and `idempotent()` cannot be used from graph nodes through the adapter.
- **No budget or loop governance.** `budget` and `loopDetection` in `config` are not enforced by the adapter.
