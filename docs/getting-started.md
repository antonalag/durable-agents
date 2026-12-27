# Getting Started

This guide builds `durable-agents` from source, installs the local build into a scratch project, runs a two-step workflow, kills the process in the middle of the run, and recovers it.

`durable-agents` is a case study, not a published package. The name `durable-agents` on npm belongs to an unrelated project, so **do not run `npm install durable-agents`**. Everything below uses a tarball built from this repository.

## Prerequisites

- **Node.js 22 or later** (`node --version`). The repository's TypeScript examples, described at the end of this guide, have a stricter requirement.
- **pnpm 11**, to build the repository.
- **npm**, to install the tarball in the scratch project. Any package manager that installs local tarballs should work; the steps below were run with npm.
- A platform where the native `better-sqlite3` module installs. On Linux x64, npm printed a warning that the `better-sqlite3` install script was not run, and the SQLite store still loaded.

## 1. Build and pack the library

```bash
git clone https://github.com/antonalag/durable-agents.git
cd durable-agents
pnpm install --frozen-lockfile
pnpm build
npm pack --pack-destination /tmp     # creates /tmp/durable-agents-0.1.1.tgz
```

## 2. Create a scratch project

```bash
mkdir /tmp/durable-agents-demo
cd /tmp/durable-agents-demo
npm init -y
npm install /tmp/durable-agents-0.1.1.tgz
```

The package is imported as `durable-agents`. In this project that name resolves to the tarball you just installed.

## 3. Write a workflow

Save this as `agent.mjs`. It is plain JavaScript, so it runs with `node` and needs no TypeScript runner.

```javascript
import { DurableWorkflow, SqliteJournalStore } from 'durable-agents';

const store = new SqliteJournalStore('./journal.db');
const recoveryMode = process.env.RECOVER === '1';

const workflow = new DurableWorkflow(
  'demo-agent',
  async (ctx, input) => {
    const research = await ctx.step('research', () => {
      console.log('executing: research');
      return `notes about ${input.topic}`;
    });

    const analysis = await ctx.step('analyze', () => {
      console.log('executing: analyze');
      if (process.env.CRASH_IN_ANALYZE === '1') {
        process.kill(process.pid, 'SIGKILL'); // the process dies here, before 'analyze' is journaled
      }
      return `analysis of: ${research}`;
    });

    return analysis;
  },
  {
    store,
    heartbeatIntervalMs: 200,
    staleTimeoutMs: 1000,
    autoRecover: recoveryMode,
  },
);

workflow.on('run:recovered', (event) => {
  console.log(`recovered run ${event.runId}: ${event.totalStepsRecovered} step(s) replayed from the journal`);
});

if (recoveryMode) {
  // autoRecover starts one scan when the workflow is constructed; give it time to finish.
  await new Promise((resolve) => setTimeout(resolve, 3000));
} else {
  console.log('result:', await workflow.run({ topic: 'durable execution' }));
}

for (const run of await store.listRuns()) {
  const steps = await store.listSteps(run.runId);
  console.log(
    `run ${run.runId.slice(0, 8)} status=${run.status} recoveryCount=${run.totals.recoveryCount} steps=${steps.map((s) => `${s.nodeName}:${s.status}`).join(',')}`,
  );
}
store.close();
```

The short `heartbeatIntervalMs` and `staleTimeoutMs` values make the demo fast. The defaults are 10 seconds and 30 seconds.

## 4. Run it normally

```bash
node agent.mjs
```

Output from a run of this guide (run ids differ on every run):

```
executing: research
executing: analyze
result: analysis of: notes about durable execution
run 236afc5f status=completed recoveryCount=0 steps=research:completed,analyze:completed
```

`journal.db` now holds one completed run with two recorded outcomes. Delete it before the next section so the output is easier to read:

```bash
rm -f journal.db journal.db-wal journal.db-shm
```

## 5. Kill the process in the middle of the run

```bash
CRASH_IN_ANALYZE=1 node agent.mjs
```

```
executing: research
executing: analyze
```

The process is killed with `SIGKILL` (exit code 137) while `analyze` is running. The journal holds the outcome of `research`, the `analyze` step row is still `running`, and so is the run. Nothing cleaned up, as with a real crash.

## 6. Recover the run

Wait until the run is stale, that is, until its last heartbeat is older than `staleTimeoutMs` (1 second here), and then start a process that constructs the same workflow with `autoRecover: true`:

```bash
sleep 2
RECOVER=1 node agent.mjs
```

```
executing: analyze
recovered run 50a61ead-abb9-4566-a132-892767d8cfa8: 1 step(s) replayed from the journal
run 50a61ead status=completed recoveryCount=1 steps=research:completed,analyze:running,analyze:completed
```

- `research` did not run again: its recorded result was returned from the journal.
- `analyze` ran again, because its outcome was never recorded. Any side effect it had before the crash would have happened twice. This is the [crash window](./concepts.md#crash-window-side-effect-window).
- The interrupted `analyze` step row is left in `running`; the re-executed step is a new row.
- The same run id was recovered, and its `recoveryCount` is now 1.

Starting the recovery process again does nothing, because the run is now `completed`.

## What a recovery needs

The recovery in step 6 worked because all of these were true:

1. **The journal still has the run.** The same `journal.db` file (or the same PostgreSQL database) is used.
2. **The run is stale.** Its status is `running` or `recovering` and its heartbeat is older than `staleTimeoutMs`. Runs that are `completed`, `failed` or `terminated` are never recovered.
3. **The same workflow is registered.** A `DurableWorkflow` with the same name (`'demo-agent'`) is constructed with `autoRecover: true`, or the process calls `RecoveryEngine.recover()` itself. The input is read back from the journal.
4. **The steps are called in the same order with the same names.** Replay matches steps by an operation key built from the run id, the step name and the step's position. To refuse replay after a change in the workflow's steps, declare a [`workflowVersion`](./guides/recovery.md#workflow-version-compatibility).

What does **not** recover the run:

- **Calling `workflow.run()` again.** It always creates a new run. Running `node agent.mjs` after the crash in step 5 executed both steps again, and the crashed run stayed in `running`:

  ```
  executing: research
  executing: analyze
  result: analysis of: notes about durable execution
  run b641da8c status=completed recoveryCount=0 steps=research:completed,analyze:completed
  run 982ca550 status=running recoveryCount=0 steps=research:completed,analyze:running
  ```

- **Restarting too early.** `autoRecover` scans once, when the workflow is constructed. If the run is not stale yet at that moment, it is skipped, and no later scan happens in that process. With the default `staleTimeoutMs` of 30 seconds, a restart within 30 seconds of the crash recovers nothing.
- **The CLI.** `node dist/cli.js recover --db ./journal.db` (from the repository checkout) lists stale runs; it does not re-execute them.

## Using PostgreSQL instead

```javascript
import { PostgresJournalStore } from 'durable-agents';

const store = new PostgresJournalStore({ connectionString: process.env.DATABASE_URL });
await store.migrate(); // required before first use; idempotent
```

Unlike the SQLite store, `PostgresJournalStore` does not create its schema in the constructor. Recovery behaves the same way: [generation fencing](./concepts.md#concurrency-model) lets several processes race to recover the same run against one database, and only the latest claimant's writes are accepted. The walkthrough above was run with SQLite only.

## The crash-recovery demo in the repository

[`examples/demo-crash-recovery.ts`](../examples/demo-crash-recovery.ts) automates the kill-and-recover sequence above and checks the result. Run it from the root of the repository checkout built in step 1, not from the scratch project:

```bash
node examples/demo-crash-recovery.ts
```

Node.js runs the `.ts` file directly through its built-in type stripping, so no `tsx` is needed. Type stripping is enabled by default from Node.js 22.18.0; Node.js 22.6.0 to 22.17.x need `node --experimental-strip-types examples/demo-crash-recovery.ts`, and earlier versions cannot run the file directly. The script imports the package's public API, which resolves to the checkout's `dist/` build, so `pnpm build` must have run first.

What it does: a first child process runs a five-step workflow on a SQLite journal in a temporary directory. The script kills that process with `SIGKILL` while it runs the `draft` step, waits until the run is stale, and starts a second process with `autoRecover: true`. It then checks 13 conditions, among them that the same run id was recovered, that `research` and `analyze` did not run again, that `draft` ran in both processes, and that `review` and `publish` ran in the second. Step executions are counted in a log kept outside the journal. The script exits with code 1 if any check fails, and deletes its temporary directory unless the script itself is interrupted (for example with Ctrl-C).

What it does not show: exactly-once execution (the interrupted `draft` step runs twice), recovery of a run that is not yet stale, other workflows or failure points, PostgreSQL, or concurrent recovery workers. It is one scenario, not a proof that any workflow recovers. It needs a POSIX system for `SIGKILL` and has been run on Linux only; macOS is untested.

The other two scripts in `examples/` are simulations that do not crash or recover. The [README](../README.md#examples) and [`examples/README.md`](../examples/README.md) describe all three.

## Next steps

- [Core Concepts](./concepts.md): journaling, replay, operation keys, heartbeats, the crash window and the concurrency model.
- [Recovery Guide](./guides/recovery.md): `RecoveryEngine`, `autoRecover`, edge cases and `workflowVersion`.
- [Lifecycle Controls](./guides/lifecycle-controls.md): budgets, loop detection and the kill switch.
- The [README](../README.md#what-it-does-not-guarantee) lists what the library does not guarantee.
