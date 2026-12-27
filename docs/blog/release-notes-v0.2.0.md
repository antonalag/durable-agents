## durable-agents v0.2.0 (draft, unreleased)

> Draft release notes. The candidate version is 0.2.0 because the changes below
> are breaking for some dashboard deployments. `package.json` has not been
> bumped yet.

### Security

- **Dashboard binds to loopback by default.** `startDashboard()` and
  `npx durable-agents dashboard` now listen on `127.0.0.1`. Before, they
  listened on all interfaces. The dashboard has no authentication, so it was
  previously reachable by anyone on the network.
- **Explicit `hostname` option.** `startDashboard({ hostname })` lets you
  choose the bind address.
  - `'0.0.0.0'` and `'::'` are allowed when set explicitly.
  - A `console.warn` warning is logged whenever the address the server
    actually bound to is not loopback (`127.0.0.0/8`, `::1`, or IPv4-mapped
    loopback).
  - `''`, `'0'`, values containing whitespace, and non-strings are rejected
    with `DurableError('INVALID_CONFIG')`.
- **Accurate startup log.** The startup log now shows the real bound address,
  with IPv6 in brackets (`http://[::1]:3100`), and labels wildcard binds as
  "all interfaces".
- **SSE payloads are allow-listed.** `/events` no longer serializes the full
  event object.
  - `result` (`run:completed`), `error` (`run:failed`, `heartbeat:failed`),
    `config` (`run:started`, including `metadata`), and `generation`
    (`heartbeat:fenced`) are never sent.
  - Before this change, workflow outputs, run metadata, and error properties
    (including `DurableError` messages and causes) could reach any client of
    the stream.

### Breaking changes

- **Remote and container access to the dashboard.** Deployments that reached
  the dashboard from another host, or through a published Docker port, now need
  `hostname: '0.0.0.0'` (or `'::'`). The CLI has no flag for this and always
  binds to `127.0.0.1`.
- **`/events` payload shape.** Consumers of the SSE stream lose `result`,
  `error`, `config`, and `generation`. The fields still sent per event are
  listed in the [Dashboard Guide](../guides/dashboard.md#event-payloads). To
  get full event objects, subscribe to the in-process `EventBus`.

### Known limitations

- **No live table updates.** The runs list does not update automatically. The
  bundled htmx build does not include the SSE extension. This predates this
  release and will be addressed separately.
- **No DNS rebinding protection.** The dashboard does not validate the `Host`
  header, so a loopback bind does not protect against DNS rebinding.
- **No authentication.** Use an authenticating reverse proxy for any
  non-loopback deployment.
