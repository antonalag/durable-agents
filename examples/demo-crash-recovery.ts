/**
 * Crash and recovery across two real processes.
 *
 * What it shows:
 *   1. A first child process starts a five-step durable workflow on a SQLite journal.
 *   2. While the third step ("draft") is running, this script kills that child with SIGKILL.
 *      Nothing in the child gets a chance to clean up or to mark the run.
 *   3. After the run's heartbeat has gone stale, a second child process constructs the same
 *      workflow with `autoRecover: true`. The library finds the stale run, claims it and
 *      re-invokes the workflow function with a replay cursor built from the journal.
 *   4. This script then reads the journal and an execution log written by the step functions,
 *      and checks that "research" and "analyze" ran once, "draft" ran twice (once in each
 *      process), and "review" and "publish" ran once, in the second process.
 *
 * What it does not show:
 *   - Exactly-once execution. The interrupted step runs again, so any side effect it had
 *     before the kill would happen twice.
 *   - Continuous recovery. `autoRecover` scans once, when the workflow is constructed, and only
 *     picks up runs that are already stale at that moment.
 *   - PostgreSQL, concurrent recovery workers or generation fencing between them.
 *
 * Requirements: run `pnpm build` first; a POSIX system, because it sends SIGKILL (verified on Linux
 * only; macOS has not been tested); Node.js that can run TypeScript directly (see examples/README.md).
 *
 * Known limitation: interrupting this script itself (for example with Ctrl-C) skips its cleanup and
 * can leave the temporary directory behind.
 *
 * Run: node examples/demo-crash-recovery.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DurableWorkflow, SqliteJournalStore, type WorkflowFn } from 'durable-agents';

const WORKFLOW_NAME = 'crash-demo';
const STEPS = ['research', 'analyze', 'draft', 'review', 'publish'] as const;
const CRASH_STEP = 'draft';
const HEARTBEAT_INTERVAL_MS = 200;
const STALE_TIMEOUT_MS = 1_000;
const CHILD_TIMEOUT_MS = 15_000;
const EXPECTED_LOADED_OUTCOMES = 2; // "research" and "analyze" completed before the kill

type Role = 'first' | 'recover';
type ChildMessage =
  | { event: 'run-started'; runId: string }
  | { event: 'inside-step'; step: string }
  // outcomesLoaded is run:recovered's totalStepsRecovered: the number of journaled outcomes loaded
  // into the replay cursor, not the number of steps that were actually served from it.
  | { event: 'recovered'; runId: string; outcomesLoaded: number }
  | { event: 'error'; message: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Child process: runs the workflow ("first") or recovers it ("recover").
// ---------------------------------------------------------------------------

async function runChild(role: Role, dir: string): Promise<void> {
  // Writes to a pipe are asynchronous on POSIX, so a message is only guaranteed to reach the parent
  // once its write callback has run. Every process.exit() below waits for it.
  const send = (message: ChildMessage) =>
    new Promise<void>((resolve) => process.stdout.write(`@@${JSON.stringify(message)}\n`, () => resolve()));
  const store = new SqliteJournalStore(join(dir, 'journal.db'));
  const executionLog = join(dir, 'executions.log');

  const workflowFn: WorkflowFn<{ topic: string }, string[]> = async (ctx, input) => {
    const results: string[] = [];
    for (const name of STEPS) {
      const result = await ctx.step(name, async () => {
        // Written outside the journal, so the parent can count real executions.
        appendFileSync(executionLog, `${process.pid} ${name}\n`);
        console.log(`  executing ${name}`);
        if (role === 'first' && name === CRASH_STEP) {
          await send({ event: 'inside-step', step: name });
          await sleep(CHILD_TIMEOUT_MS); // the parent kills this process while it waits here
        }
        await sleep(50);
        return `${name} of "${input.topic}"`;
      });
      results.push(result);
    }
    return results;
  };

  const workflow = new DurableWorkflow(WORKFLOW_NAME, workflowFn, {
    store,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    staleTimeoutMs: STALE_TIMEOUT_MS,
    autoRecover: role === 'recover',
  });

  if (role === 'first') {
    workflow.on('run:started', (event) => void send({ event: 'run-started', runId: event.runId }));
    await workflow.run({ topic: 'durable execution' });
    await send({ event: 'error', message: 'the first process finished instead of being killed' });
    store.close();
    process.exit(1);
  }

  let finished = false;
  workflow.on('run:recovered', (event) => {
    finished = true;
    // The write callback runs on a later tick, after RecoveryEngine.recover() has returned.
    void send({ event: 'recovered', runId: event.runId, outcomesLoaded: event.totalStepsRecovered }).then(() => {
      store.close();
      process.exit(0);
    });
  });
  workflow.on('run:failed', (event) => {
    finished = true;
    void send({ event: 'error', message: `recovery failed: ${event.error.message}` }).then(() => process.exit(1));
  });
  // The heartbeat keeps the process alive while a recovery runs. If the event loop empties without a
  // recovery, the startup scan found no stale run to recover (or the recovery stopped without a
  // run:failed event, as a fenced or version-incompatible recovery does).
  process.on('beforeExit', () => {
    if (finished) return;
    finished = true;
    void send({ event: 'error', message: 'process 2 finished without recovering any run' }).then(() =>
      process.exit(1),
    );
  });
}

// ---------------------------------------------------------------------------
// Parent process: orchestrates the two children and checks the outcome.
// ---------------------------------------------------------------------------

interface ChildHandle {
  child: ChildProcess;
  messages: AsyncIterator<ChildMessage>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startChild(role: Role, dir: string, label: string): ChildHandle {
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [...process.execArgv, script, role, dir], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout! });
  const queue: ChildMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  lines.on('line', (line) => {
    if (line.startsWith('@@')) {
      queue.push(JSON.parse(line.slice(2)) as ChildMessage);
      wake?.();
    } else {
      console.log(`[${label}, pid ${child.pid}]${line}`);
    }
  });
  lines.on('close', () => {
    closed = true;
    wake?.();
  });
  const messages: AsyncIterator<ChildMessage> = {
    async next() {
      while (queue.length === 0 && !closed) {
        await new Promise<void>((resolve) => (wake = resolve));
      }
      const value = queue.shift();
      return value ? { value, done: false } : { value: undefined, done: true };
    },
  };
  return { child, messages, exited };
}

async function nextMessage(handle: ChildHandle, expected: ChildMessage['event']): Promise<ChildMessage> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for "${expected}" from pid ${handle.child.pid}`)),
      CHILD_TIMEOUT_MS,
    );
  });
  const result = await Promise.race([handle.messages.next(), timeout]).finally(() => clearTimeout(timer));
  if (result.done) throw new Error(`pid ${handle.child.pid} exited before sending "${expected}"`);
  if (result.value.event === 'error') throw new Error(result.value.message);
  if (result.value.event !== expected) {
    throw new Error(`expected "${expected}" from pid ${handle.child.pid}, got "${result.value.event}"`);
  }
  return result.value;
}

interface RunView {
  runId: string;
  status: string;
  recoveryCount: number;
}

// Read-only: lists runs and steps. Opening the store creates missing tables (none here) and sets
// WAL mode; it does not change any run, step or outcome.
async function describeJournal(dir: string, title: string): Promise<RunView[]> {
  const store = new SqliteJournalStore(join(dir, 'journal.db'));
  try {
    const views: RunView[] = [];
    console.log(`\n${title}`);
    for (const run of await store.listRuns()) {
      const steps = await store.listSteps(run.runId);
      console.log(
        `  run ${run.runId}: status=${run.status}, recoveryGeneration=${run.recoveryGeneration}, recoveryCount=${run.totals.recoveryCount}`,
      );
      console.log(`    steps: ${steps.map((s) => `${s.nodeName}=${s.status}`).join(', ')}`);
      views.push({ runId: run.runId, status: run.status, recoveryCount: run.totals.recoveryCount });
    }
    return views;
  } finally {
    store.close();
  }
}

async function runParent(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'durable-agents-crash-demo-'));
  const children: ChildProcess[] = [];
  const failures: string[] = [];
  const check = (ok: boolean, description: string) => {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${description}`);
    if (!ok) failures.push(description);
  };

  try {
    console.log(`Journal: ${join(dir, 'journal.db')}\n`);
    console.log('Phase 1: start the workflow in a child process and kill it during "draft".');
    const first = startChild('first', dir, 'process 1');
    children.push(first.child);
    const started = await nextMessage(first, 'run-started');
    const runId = started.event === 'run-started' ? started.runId : '';
    await nextMessage(first, 'inside-step');
    first.child.kill('SIGKILL');
    const firstExit = await first.exited;
    console.log(`process 1 (pid ${first.child.pid}) ended by signal ${firstExit.signal}`);

    await describeJournal(dir, 'Journal after the kill (read by this parent process):');

    console.log(
      `\nWaiting ${STALE_TIMEOUT_MS + 500} ms so the run's last heartbeat is older than staleTimeoutMs (${STALE_TIMEOUT_MS} ms).`,
    );
    await sleep(STALE_TIMEOUT_MS + 500);

    console.log('\nPhase 2: start a second child process with autoRecover: true.');
    const second = startChild('recover', dir, 'process 2');
    children.push(second.child);
    const recovered = await nextMessage(second, 'recovered');
    const secondExit = await second.exited;
    const outcomesLoaded = recovered.event === 'recovered' ? recovered.outcomesLoaded : -1;
    const recoveredRunId = recovered.event === 'recovered' ? recovered.runId : '';
    console.log(`process 2 (pid ${second.child.pid}) exited with code ${secondExit.code}`);

    const after = await describeJournal(dir, 'Journal after recovery (read by this parent process):');

    const executions = readFileSync(join(dir, 'executions.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const [pid, step] = line.split(' ');
        return { pid: Number(pid), step };
      });
    const ranIn = (step: string) => executions.filter((e) => e.step === step).map((e) => e.pid);
    const p1 = first.child.pid!;
    const p2 = second.child.pid!;

    console.log('\nStep executions (from the log written by the step functions):');
    for (const step of STEPS) {
      console.log(`  ${step.padEnd(8)} ran in pid(s): ${ranIn(step).join(', ')}`);
    }

    console.log('\nChecks:');
    check(firstExit.signal === 'SIGKILL', 'process 1 was killed by SIGKILL');
    check(p1 !== p2, 'recovery ran in a different process');
    check(secondExit.code === 0, 'process 2 exited normally after recovering');
    check(recoveredRunId === runId, 'the recovered run is the run that was killed');
    check(after.length === 1, 'no new run was created (the journal holds one run)');
    check(after[0]?.status === 'completed', 'the run status is "completed"');
    check(after[0]?.recoveryCount === 1, 'the run records recoveryCount = 1');
    // Which steps were actually served from the journal is checked below from the execution log.
    check(
      outcomesLoaded === EXPECTED_LOADED_OUTCOMES,
      `${EXPECTED_LOADED_OUTCOMES} journaled outcomes were loaded into the replay cursor`,
    );
    const ranExactlyIn = (step: string, pids: number[]) => JSON.stringify(ranIn(step)) === JSON.stringify(pids);
    check(ranExactlyIn('research', [p1]), '"research" ran once, in process 1; process 2 did not execute it');
    check(ranExactlyIn('analyze', [p1]), '"analyze" ran once, in process 1; process 2 did not execute it');
    check(ranExactlyIn('draft', [p1, p2]), '"draft" ran in process 1 and again in process 2');
    check(ranExactlyIn('review', [p2]), '"review" ran once, in process 2');
    check(ranExactlyIn('publish', [p2]), '"publish" ran once, in process 2');

    console.log('\nLimits of this recovery:');
    console.log('  - "draft" ran twice. A side effect it had before the kill would have happened twice.');
    console.log('  - The interrupted "draft" step row stays "running"; the re-executed step is a new row.');
    console.log('  - Recovery happened only because process 2 was started after the run went stale.');
    console.log('    Restarting sooner, or calling workflow.run() again, does not resume this run.');
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
    if (existsSync(dir)) failures.push(`temporary directory ${dir} was not removed`);
  }

  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
}

const [role, dir] = process.argv.slice(2);
if (role === 'first' || role === 'recover') {
  await runChild(role, dir);
} else {
  try {
    await runParent();
  } catch (error) {
    console.error('Demo failed:', error);
    process.exit(1);
  }
}
