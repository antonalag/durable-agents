/**
 * Simulated tool-calling agent: what `idempotent()` does and does not deduplicate.
 *
 * Framework use: none. The Vercel AI SDK (`ai` package) is not imported. `mockGenerateText`
 * stands in for a model call and `sendWebhook` for a side-effecting tool; both are local functions.
 * The `withDurability` adapter from `durable-agents/ai-sdk` is not exercised either.
 *
 * What it shows:
 *   - Within one run, a second `idempotent()` call with the same tool name and arguments returns the
 *     recorded result and does not call the tool again.
 *   - A second run with the same input does call the tool again: the idempotency key includes the
 *     run id, so recorded results are not shared between runs.
 *
 * What it does not show: crash recovery, the window between a tool's side effect and the moment its
 * result is recorded (a crash there makes the tool run again on recovery), concurrent calls with the
 * same key (they are not coordinated), or any behavior of the real AI SDK.
 *
 * Requirements: run `pnpm build` first; Node.js that can run TypeScript directly (see examples/README.md).
 *
 * Run: node examples/ai-sdk-tool-agent.ts
 *
 * For reference, this is how the unverified adapter is called inside a workflow function. It is not
 * run here, and it has known problems: it keys outcomes by run id and name only, so two calls with
 * the same name in one run return the first result, and its token extractor reads
 * `usage.promptTokens`/`usage.completionTokens`, which AI SDK 7.1.21 does not expose
 * (it reports `inputTokens`/`outputTokens`).
 *
 *   import { generateText } from 'ai';
 *   import { withDurability } from 'durable-agents/ai-sdk';
 *
 *   const eventBus = new EventBus();
 *   const workflow = new DurableWorkflow('agent', async (ctx, input) => {
 *     const plan = await withDurability({ store, ctx, eventBus }, 'generate-plan', () =>
 *       generateText({ model, prompt: `Plan for: ${input.task}` }),
 *     );
 *     // ...
 *   }, { store, eventBus });
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableWorkflow, EventBus, SqliteJournalStore, idempotent } from 'durable-agents';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Stand-in for a model call. The usage field names follow the shape the adapter's extractor reads,
// not the shape of AI SDK 7.
async function mockGenerateText(prompt: string) {
  await sleep(30);
  return {
    text: `Response to: ${prompt.slice(0, 40)}`,
    usage: { promptTokens: 150, completionTokens: 45 },
  };
}

// Stand-in for a side-effecting tool. The counter records how many times it really ran.
let webhookCalls = 0;
async function sendWebhook(payload: string) {
  webhookCalls++;
  await sleep(20);
  return { status: 'delivered', id: `wh-${webhookCalls}`, payloadLength: payload.length };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-sdk-example-'));
  const store = new SqliteJournalStore(join(dir, 'agent.db'));
  const eventBus = new EventBus();
  const failures: string[] = [];
  const check = (ok: boolean, description: string) => {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${description}`);
    if (!ok) failures.push(description);
  };

  try {
    const workflow = new DurableWorkflow(
      'simulated-tool-agent',
      async (ctx, input: { task: string }) => {
        const plan = await ctx.step('generate-plan', () => mockGenerateText(`Plan for: ${input.task}`));
        console.log(`  generate-plan: "${plan.text}"`);

        // The key is computed from (run id, tool name, arguments).
        const args = { url: 'https://api.example.com/hook', payload: plan.text };
        const first = await idempotent(ctx, 'send-notification', args, () => sendWebhook(plan.text));
        console.log(`  send-notification, 1st call: ${first.id}`);
        const second = await idempotent(ctx, 'send-notification', args, () => sendWebhook(plan.text));
        console.log(`  send-notification, 2nd call with the same arguments: ${second.id}`);

        const summary = await ctx.step('generate-summary', () =>
          mockGenerateText(`Summarize webhook result: ${first.status}`),
        );
        console.log(`  generate-summary: "${summary.text}"`);
        return { first, second };
      },
      { store, eventBus },
    );

    console.log('\nRun 1');
    const run1 = await workflow.run({ task: 'summarize latest research papers' });
    const callsAfterRun1 = webhookCalls;

    console.log('\nRun 2 (same input, new run)');
    await workflow.run({ task: 'summarize latest research papers' });

    console.log('\nChecks:');
    check(callsAfterRun1 === 1, 'run 1 called the tool once for two identical idempotent() calls');
    check(
      JSON.stringify(run1.first) === JSON.stringify(run1.second),
      'run 1: the second call returned the recorded result of the first',
    );
    check(webhookCalls === 2, 'run 2 called the tool again: recorded results are not shared between runs');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
}

main().catch((error) => {
  console.error('Example failed:', error);
  process.exit(1);
});
