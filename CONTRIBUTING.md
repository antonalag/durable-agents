# Contributing to durable-agents

durable-agents is an experimental case study, not a maintained product. There is no guarantee that issues or pull requests will be reviewed, answered or merged, and no release or support commitment. The repository is public so that the code, tests and documentation can be read and run.

## Development Setup

Requirements: Node.js 22 or later, pnpm 11 (pinned in `packageManager`), and Docker for the PostgreSQL tests.

```bash
git clone https://github.com/antonalag/durable-agents.git
cd durable-agents
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

`pnpm test` starts a `postgres:16-alpine` container with Testcontainers for `tests/stores/postgres.test.ts` and `tests/integration/postgres-concurrent-fencing.test.ts`, so the Docker daemon must be running. Without a running Docker daemon those two files cannot start their container; the other test files do not need it.

## If You Still Want to Propose a Change

1. Fork the repo and create a branch from `main`.
2. Write tests for any new functionality.
3. Make sure `pnpm build && pnpm test && pnpm lint` passes.
4. Open a PR with a clear description.

## Code Style

- TypeScript strict mode.
- ESM imports with `.js` extensions.
- Property-based tests with fast-check for algorithmic code.
- Formatting and lint rules are in `.prettierrc` and `eslint.config.js`.

## Build and Test Notes

- **TypeScript is pinned to 5.7.3** in `package.json`. The pin was recorded when the project was set up because tsup's declaration plugin was incompatible with TypeScript 7.x at the time. tsup now runs with `dts: false` and declarations are emitted by `tsc --emitDeclarationOnly` as part of `pnpm build`.
- **Store contract tests.** `tests/stores/journal-store.suite.ts` is a single suite that both `tests/stores/sqlite.test.ts` and `tests/stores/postgres.test.ts` run against their store, so the two implementations are held to the same `JournalStore` contract.
- **Property-based tests.** fast-check covers serialization round-trips, operation-key determinism, store behavior and the runtime's budget, loop-detection and recovery logic (the `*.property.test.ts` files).
- **Bundle size gate.** `tests/bundle-size.test.ts` fails if the core entry point exceeds 50 KB minified. The measurement leaves `better-sqlite3`, `pg`, `superjson` and the dashboard dependencies external, so it does not include install size.

## Commit Format

```
<type>(<scope>): <description>
```

Types: `feat`, `fix`, `docs`, `test`, `chore`, `refactor`
