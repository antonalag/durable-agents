/**
 * Simulated research pipeline written with `DurableWorkflow` steps.
 *
 * Framework use: none. LangGraph.js is not imported, and the `durable-agents/langgraph` adapter is
 * not exercised. The node functions below are local stand-ins with fixed outputs; no model is called.
 * The file name reflects the shape of the pipeline (nodes and a parallel fan-out), not an integration.
 *
 * What it shows:
 *   - Each pipeline stage is a `ctx.step()` whose result is recorded in the SQLite journal.
 *   - Two independent stages run concurrently with `ctx.parallel()`, which assigns their sequence
 *     numbers before starting them. In one crash test, two `ctx.step()` calls started together with
 *     `Promise.all` were not replay-safe (recovery executed one of them again), while the same
 *     scenario written with `ctx.parallel()` executed each branch once. That is the only scenario
 *     tested; it is not a general guarantee that `ctx.parallel()` makes concurrent code replay-safe.
 *   - Lifecycle events (`run:started`, `step:completed`, `run:completed`) and the journal contents
 *     after the run.
 *
 * What it does not show: a crash or a recovery (see demo-crash-recovery.ts), real model calls,
 * cancellation of the sibling branch when one parallel branch fails (siblings are not cancelled),
 * or any behavior of LangGraph.
 *
 * Requirements: run `pnpm build` first; Node.js that can run TypeScript directly (see examples/README.md).
 *
 * Run: node examples/langgraph-research-agent.ts
 *
 * About the `durable-agents/langgraph` adapter. It is an experimental prototype with no working usage
 * to show, so this file gives no code for it. What its implementation does:
 *   - `createDurableMiddleware({ store, config })` returns `beforeAgent`, `afterModel` and `afterAgent`
 *     hooks for the caller to invoke. They are not a LangGraph middleware or checkpointer and do not
 *     attach to a graph. In the public `DurableMiddleware` type the hooks are optional, and their
 *     argument types require fields (such as `runId`) that the implementation does not read.
 *   - `beforeAgent` looks for stale runs with the same name, loads the outcomes of the most recent one,
 *     marks all of them `failed` and creates a new run. This recovery path is outside generation fencing.
 *   - `afterModel` is called after the model call, so it cannot avoid repeating that call. When the
 *     loaded outcomes contain its key, it returns without recording and without returning the recorded
 *     response, so nothing is replayed to the caller.
 *   - `afterModel` records outcomes under the caller's `step.stepId`, but the adapter does not create
 *     step rows. With a step id that is not in the store, the write was rejected with
 *     `DurableError('FENCED')` in a manual check against the SQLite store.
 *   - It has not been tested against LangGraph; its tests use mocks.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableWorkflow, SqliteJournalStore } from 'durable-agents';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function searchNode(query: string) {
  await sleep(40);
  return {
    query,
    results: [
      'Outcome journaling records step results for replay',
      'Generation fencing rejects writes from a superseded worker',
      'A crash between a side effect and its journal write re-runs the step',
    ],
  };
}

async function summarizeNode(results: string[]) {
  await sleep(35);
  return { summary: `Summary of ${results.length} sources`, keyPoints: results.length };
}

async function factCheckNode(summary: string) {
  await sleep(30);
  return { checked: summary, confidence: 0.95 };
}

async function citeSourcesNode(results: string[]) {
  await sleep(25);
  return { citations: results.map((r, i) => `[${i + 1}] ${r}`) };
}

async function compileNode(data: { summary: string; citations: string[]; confidence: number }) {
  await sleep(45);
  return {
    report: `${data.summary} (${data.citations.length} citations, ${(data.confidence * 100).toFixed(0)}% confidence)`,
  };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'research-pipeline-'));
  const store = new SqliteJournalStore(join(dir, 'journal.db'));

  try {
    const workflow = new DurableWorkflow(
      'research-pipeline',
      async (ctx, input: { query: string }) => {
        const search = await ctx.step('search', () => searchNode(input.query));
        const summary = await ctx.step('summarize', () => summarizeNode(search.results));

        // Concurrent stages use ctx.parallel instead of Promise.all over ctx.step; the header explains
        // what was tested and what is not guaranteed.
        // ctx.parallel takes a single result type, so the branch results are narrowed afterwards.
        type FactCheck = Awaited<ReturnType<typeof factCheckNode>>;
        type Citations = Awaited<ReturnType<typeof citeSourcesNode>>;
        const [factCheck, citations] = (await ctx.parallel<FactCheck | Citations>([
          { name: 'fact-check', fn: () => factCheckNode(summary.summary) },
          { name: 'cite-sources', fn: () => citeSourcesNode(search.results) },
        ])) as [FactCheck, Citations];

        return ctx.step('compile', () =>
          compileNode({
            summary: summary.summary,
            citations: citations.citations,
            confidence: factCheck.confidence,
          }),
        );
      },
      { store },
    );

    workflow.on('run:started', (e) => console.log(`event run:started    run=${e.runId}`));
    workflow.on('step:completed', (e) =>
      console.log(`event step:completed ${e.nodeName.padEnd(12)} sequence=${e.sequence} ${e.durationMs}ms`),
    );
    workflow.on('run:completed', (e) => console.log(`event run:completed  steps=${e.totals.steps}`));

    const result = await workflow.run({ query: 'durable execution patterns' });
    console.log(`\nResult: ${result.report}`);

    console.log('\nJournal contents:');
    for (const run of await store.listRuns()) {
      console.log(`  run ${run.runId}: status=${run.status}`);
      for (const step of await store.listSteps(run.runId)) {
        console.log(`    sequence ${step.sequence}: ${step.nodeName} (${step.status})`);
      }
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('Example failed:', error);
  process.exit(1);
});
