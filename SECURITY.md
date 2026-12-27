# Security Policy

## Project Status

durable-agents is an experimental case study. It is not published to npm, it has no releases or git tags, and nobody is committed to maintaining it. No version is formally supported, and there is no commitment to issue security fixes.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
discussions, or pull requests.**

Report vulnerabilities privately through one of these channels:

1. **GitHub Security Advisories (preferred).** Open a private report via the
   ["Report a vulnerability"](https://github.com/antonalag/durable-agents/security/advisories/new)
   button on the repository's **Security** tab. This keeps the report
   confidential until it is disclosed.
2. **Email.** If you cannot use GitHub Security Advisories, email
   **anjoalDev@gmail.com** with the details below.

Please include as much of the following as you can:

- A description of the vulnerability and its impact
- The affected version(s) and environment (Node.js version, store backend)
- Step-by-step reproduction instructions or a minimal proof of concept
- Any relevant logs, stack traces, or configuration (with secrets redacted)

## What to Expect

There is no service-level agreement. Reports are read and handled on a best-effort basis, with no guaranteed acknowledgement time, fix, or release. Any fix would be made on `main` only; no patch releases are produced. If you want to disclose publicly, you do not need to wait for a response, but please allow a reasonable period after sending a private report.

## Scope

In scope:

- The `durable-agents` library code in this repository (runtime, stores,
  adapters, dashboard, CLI).

Out of scope:

- Vulnerabilities in third-party dependencies — report those to the respective
  maintainers.
- Issues that require a pre-compromised host, a malicious `costFunction` or
  workflow function supplied by the operator, or physical/privileged access to
  the machine running the runtime.

## Dashboard Deployment

The web dashboard (`durable-agents/dashboard` and `node dist/cli.js dashboard`)
has **no authentication or authorization**. Anyone who can reach its port can
read run listings, step timelines, costs, and the `/events` stream.

- **Default bind:** `startDashboard()` binds to `127.0.0.1` unless you pass a
  `hostname`. The CLI always uses this default.
- **Remote exposure is opt-in:** setting `hostname` to `'0.0.0.0'`, `'::'`, or
  any other non-loopback address exposes the dashboard to the network. The
  dashboard logs a warning when the bound address is not loopback. Only do this
  on a trusted network, or behind a reverse proxy that enforces authentication
  and TLS.
- **Rejected values:** `''`, `'0'`, values containing whitespace, and
  non-strings are rejected, so an all-interfaces bind cannot happen silently.
- **Event stream contents:** `/events` sends only allow-listed metadata (ids,
  counters, costs, enums). Workflow `result`, `error` details, run `config`
  (including `metadata`), and fencing `generation` are never sent.
- **Known limitation, DNS rebinding:** the dashboard does not validate the
  `Host` header. A loopback bind does not protect against DNS rebinding, so a
  malicious page opened in a local browser could read dashboard data. This is
  not yet mitigated.

## Handling Secrets and Data

When preparing a report, **do not include real credentials, API keys, tokens,
or production data.** Redact connection strings and use placeholder values. The
runtime persists workflow inputs, outputs, and metadata to the configured store;
treat that store as sensitive and secure it accordingly in your deployment.
