# Dashboard Guide

The durable-agents dashboard is a lightweight web UI for monitoring workflow runs and inspecting step timelines. Pages are rendered on request, so the runs list only shows new state after you reload the page. When an `EventBus` is provided, the dashboard also exposes an SSE event stream at `/events` for programmatic consumers (see [SSE Event Stream](#sse-event-stream)). You can start it programmatically from your application or via the CLI.

## Starting Programmatically

Import `startDashboard` from the `durable-agents/dashboard` subpath:

```typescript
import { startDashboard } from 'durable-agents/dashboard';
import { SqliteJournalStore } from 'durable-agents';
import { EventBus } from 'durable-agents';

const store = new SqliteJournalStore('./agent.db');
const eventBus = new EventBus();

const server = await startDashboard({ store, port: 3100, eventBus });
console.log(`Dashboard at http://localhost:${server.port}`);
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `store` | `JournalStore` | *(required)* | The journal store to read runs and steps from |
| `port` | `number` | `3100` | HTTP port for the dashboard server |
| `hostname` | `string` | `'127.0.0.1'` | Address to bind. Loopback only by default; see [Network Exposure](#network-exposure) |
| `eventBus` | `EventBus` | `undefined` | Enables the `/events` SSE stream when provided |

### Network Exposure

The dashboard has **no authentication**. Anyone who can reach its port can read every run, step timeline, and the live event stream. For that reason it binds to `127.0.0.1` (loopback) by default and is only reachable from the same machine.

To expose it on a network, set `hostname` explicitly:

```typescript
// All IPv4 interfaces. Only do this on a trusted network or behind an
// authenticating reverse proxy.
const server = await startDashboard({ store, hostname: '0.0.0.0' });
```

- `'0.0.0.0'` (all IPv4 interfaces) and `'::'` (all IPv6 interfaces, plus IPv4 on dual-stack hosts) are allowed, but only when set explicitly.
- Whether the bind is loopback is decided from the address the server actually bound to, not from the text you configured. `127.0.0.0/8`, `::1`, and IPv4-mapped loopback (`::ffff:127.0.0.1`) count as loopback. `'localhost'` counts as loopback if it resolves to one of those.
- When the bound address is not loopback, the dashboard logs a `WARNING` (via `console.warn`) saying it has no authentication. For `0.0.0.0` and `::` the warning says it is listening on all network interfaces.
- The startup log prints the real bound address. IPv6 addresses are shown in brackets, e.g. `http://[::1]:3100`.
- These values are rejected with `DurableError` code `INVALID_CONFIG`: an empty string, any value containing whitespace, a non-string value, and `'0'`. Node treats `''` and `'0'` as "all interfaces" without that being obvious, so they are refused. Write `'0.0.0.0'` or `'::'` instead.

**Docker and other containers.** Before this change the dashboard listened on all interfaces. Inside a container, a loopback bind cannot be reached through a published port (`docker run -p 3100:3100`). If you relied on that, pass `hostname: '0.0.0.0'` and restrict access at the network level.

**Known limitation: DNS rebinding.** The dashboard does not validate the `Host` header. A loopback bind stops direct remote connections, but it does not protect against DNS rebinding: a malicious web page opened in a browser on the same machine could still read the dashboard through it. Do not run the dashboard on machines where you browse untrusted sites if its data is sensitive.

### Return Value

`startDashboard` returns a `Promise<DashboardServer>`:

```typescript
interface DashboardServer {
  port: number;
  close(): Promise<void>;
}
```

Call `server.close()` to shut down the HTTP server gracefully.

### Error Handling

If the requested port is already in use, `startDashboard` rejects with a `DurableError`:

```typescript
try {
  const server = await startDashboard({ store, port: 3100 });
} catch (err) {
  if (err.code === 'DASHBOARD_PORT_IN_USE') {
    console.error('Port 3100 is taken, try a different port');
  }
}
```

## Starting via CLI

The dashboard can also be started from the CLI, with no application code. The package is not published to npm, so run the CLI from a built checkout of this repository (`pnpm build`):

```bash
node dist/cli.js dashboard --port 3100 --db ./agent.db
```

### CLI Options

| Flag | Default | Description |
|------|---------|-------------|
| `--port <number>` | `3100` | HTTP port |
| `--db <path>` | `./durable-agents.db` | SQLite database file |
| `--postgres <url>` | — | Use PostgreSQL instead of SQLite |

Using PostgreSQL:

```bash
node dist/cli.js dashboard --postgres postgresql://localhost:5432/agents
```

The CLI connects to the specified store and opens the dashboard. Press `Ctrl+C` to stop.

The CLI always binds to `127.0.0.1` and has no flag to change the address. To expose the dashboard on a network, start it programmatically with an explicit `hostname` (see [Network Exposure](#network-exposure)).

## Runs List

The root page (`/`) displays all workflow runs in a table:

| Column | Description |
|--------|-------------|
| Run ID | Truncated identifier, links to run detail |
| Workflow | The `name` from `RunConfig` |
| Status | Badge with the stored run status: `pending`, `running`, `recovering`, `completed`, `failed` or `terminated` (see [ExecutionRun Lifecycle](../concepts.md#executionrun-lifecycle)) |
| Cost | Total USD cost of the run |
| Steps | Number of completed steps |
| Created | Timestamp when the run started |
| Updated | Timestamp of most recent activity |

### Sorting and Filtering

Append query params to sort and filter the list:

```
http://localhost:3100/?sort=cost&status=running
```

Supported `sort` values: `status`, `cost`, `steps`, `createdAt`, `updatedAt`.

The `status` filter is an exact match on the stored run status, so the useful values are `pending`, `running`, `recovering`, `completed`, `failed` and `terminated`. Staleness is not a stored status: `?status=stale` always returns an empty list, and a stale run is listed under `running` or `recovering`. To list the runs that are stale right now, use the [`recover` CLI command](#cli-recovery-command).

The badge styles also cover `stale` and the step status `skipped`, which are declared in the types, but the runtime never writes either value.

## Run Detail

Navigate to `/runs/:id` to see the full step timeline for a specific run.

### Run Metadata

At the top of the page you'll see:

- **Run ID** — full identifier
- **Workflow** — configuration name
- **Status** — current run status
- **Total Cost** — accumulated USD cost
- **Total Steps** — number of steps executed
- **Recoveries** — how many times this run was recovered

### Step Timeline

The timeline table shows every step in execution order:

| Column | Description |
|--------|-------------|
| # | Sequence number |
| Step Name | The node/operation name |
| Status | `completed`, `failed`, or `running` |
| Duration | Wall clock time for the step |
| Tokens / Cost | Token count and USD cost |
| Attempt | Execution attempt number |

### Recovery Indicators

The view highlights steps with `attempt > 1` with a `↻ recovered` badge, but the runtime always creates steps with `attempt: 1` and never increments it, so the badge does not appear in practice. Steps served from the journal during a recovery create no new row. A step that was interrupted by a crash and re-executed appears twice: the old row stays `running` and the re-execution is a new row. The run's **Recoveries** count shows whether it was recovered.

## SSE Event Stream

The dashboard exposes a Server-Sent Events stream at `/events` that forwards runtime events from the `EventBus`.

### How It Works

Each event is written as a standard SSE message. The `event:` line carries the event type and the `data:` line carries a JSON object:

```
event: run:started
data: {"type":"run:started","runId":"abc123","timestamp":"2026-01-02T03:04:05.000Z"}

event: step:completed
data: {"type":"step:completed","runId":"abc123","timestamp":"2026-01-02T03:04:05.000Z","stepId":"6f1c…","nodeName":"search","sequence":0,"cost":{"inputTokens":10,"outputTokens":20,"costUsd":0.01},"durationMs":42}

```

### Event Payloads

The stream is unauthenticated, so the `data` object is built from an allow-list. Every message includes `type`, `runId`, and `timestamp` (ISO 8601). The other fields depend on the event:

| Event | Additional fields |
|-------|-------------------|
| `run:started` | none |
| `run:completed` | `totals` (`cost`, `tokens`, `steps`, `recoveryCount`) |
| `run:failed` | `lastCompletedStep` (when known) |
| `run:recovered` | `recoveredFromStep`, `totalStepsRecovered` |
| `step:started` | `stepId`, `nodeName`, `sequence` |
| `step:completed` | `stepId`, `nodeName`, `sequence`, `cost` (`inputTokens`, `outputTokens`, `costUsd`), `durationMs` |
| `budget:warning` | `currentCost`, `budgetLimit`, `percentUsed` |
| `budget:exceeded` | `currentCost`, `budgetLimit`, `action` |
| `loop:detected` | `loopType`, `detectedAtStep`, `repetitions` |
| `heartbeat:failed` | none |
| `heartbeat:fenced` | none |

These fields are **never** sent, even though the in-process `EventBus` events carry them:

- `config` on `run:started`, including `config.metadata` and budget settings
- `result` on `run:completed`
- `error` on `run:failed` and `heartbeat:failed`: no message, stack, `cause`, or other error properties
- `generation` on `heartbeat:fenced`

Nested objects (`totals`, `cost`) are rebuilt from the listed keys only. To get the full event objects, subscribe to the `EventBus` in your own process instead of reading `/events`.

### Live Table Updates (Not Working)

The runs list page has htmx SSE attributes:

```html
<div hx-ext="sse" sse-connect="/events" sse-swap="run:started,run:completed,run:failed">
```

These attributes have no effect. The bundled htmx (2.0.4 core) does not include the SSE extension, so the browser never opens a connection to `/events` and the table **does not update automatically**. Reload the page to see new state. This was already the case before the SSE payload changes and will be fixed separately.

### Requirement: EventBus

The `/events` endpoint only works if you pass an `eventBus` to `startDashboard`. Without it, the endpoint returns a `400` response. The CLI does not currently attach an `EventBus`, so `/events` returns `400` when the dashboard is started from the CLI.

## CLI Recovery Command

The `recover` command lists stale runs. Despite its name, it does not recover them:

```bash
node dist/cli.js recover --db ./agent.db
```

### Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--db <path>` | `./durable-agents.db` | SQLite database file |
| `--postgres <url>` | — | Use PostgreSQL instead of SQLite |
| `--timeout <ms>` | `30000` | Heartbeat staleness threshold in milliseconds |

### What It Reports

The command detects runs in `running` or `recovering` whose heartbeat is older than the timeout and prints them. It does not claim or re-execute them; recovery happens in a process that constructs the workflow with `autoRecover` enabled or calls `RecoveryEngine.recover()` (see the [Recovery Guide](./recovery.md#manual-recovery-via-cli)):

```
Detected 2 stale run(s):
  Stale run: 3f2c9a1e-7b4d-4e1a-9c2f-5d8e6a7b1c0d (research-workflow)
  Stale run: 8a1d4e2b-0c9f-4b7e-a3d5-2e6f9c8b4a1d (summarize-workflow)

Summary: 2 stale run(s) detected.
Note: Run your workflow process with autoRecover enabled to perform actual recovery.
```

If all runs are healthy:

```
All runs are healthy — no stale runs found.
```

Use `--timeout` to control how long a run must be silent before it's considered stale. The default (30 seconds) matches the library's default `staleTimeoutMs`; the default heartbeat interval is 10 seconds. A run is reported once its last heartbeat is older than the timeout, so with the defaults a crashed run appears after about 30 seconds.
