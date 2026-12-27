# Examples

Three TypeScript scripts that run against the compiled library. Each one prints `PASS`/`FAIL` checks or its journal contents, and exits with a non-zero code when something fails.

| Script | Uses the framework it is named after? | What it demonstrates |
|---|---|---|
| [`demo-crash-recovery.ts`](./demo-crash-recovery.ts) | Not applicable | A run killed with `SIGKILL` in one process and recovered by `autoRecover` in a second process. Completed steps are replayed, the interrupted step runs again |
| [`ai-sdk-tool-agent.ts`](./ai-sdk-tool-agent.ts) | **No.** The AI SDK is not imported; the model call and the tool are local stand-ins, and `withDurability` is not used | `idempotent()` returns the recorded result for a repeated call within one run, and does not share results between runs |
| [`langgraph-research-agent.ts`](./langgraph-research-agent.ts) | **No.** LangGraph is not imported and the `durable-agents/langgraph` adapter is not used | A multi-stage pipeline of `ctx.step()` calls with a `ctx.parallel()` fan-out, lifecycle events and the resulting journal. No crash or recovery |

The header comment of each script lists what is simulated and what it does not show. The adapters for LangGraph and the AI SDK are unverified prototypes; the scripts describe their API but do not exercise it.

## Running them

From a checkout of this repository:

```bash
pnpm install --frozen-lockfile
pnpm build                                  # the examples import the compiled package from dist/

node examples/demo-crash-recovery.ts
node examples/ai-sdk-tool-agent.ts
node examples/langgraph-research-agent.ts
```

- **TypeScript runner.** The scripts are run by Node.js itself, using its built-in TypeScript type stripping, so no `tsx` or other runner is needed. Type stripping is enabled by default from Node.js 22.18.0. Node.js 22.6.0 to 22.17.x need the `--experimental-strip-types` flag (`node --experimental-strip-types examples/...`), and Node.js 22.0 to 22.5 cannot run the scripts directly. The commands above were checked with Node.js 22.24.0 and 26.15.0 only.
- **`pnpm build` first.** The scripts import `durable-agents`, which resolves to this package's own `dist/` build through its `exports` field. Without a build the import fails with `ERR_MODULE_NOT_FOUND`.
- **Platform.** `demo-crash-recovery.ts` sends `SIGKILL` to a child process, so it needs Linux or macOS. It was run on Linux only.
- **Temporary files.** Each script creates its SQLite journal in a new directory under the system temporary directory and deletes it before exiting.

## Type-checking them

The examples are not part of `pnpm typecheck` (which covers `src/`) or `pnpm typecheck:tests`. After `pnpm build` they can be checked with the repository's TypeScript compiler:

```bash
pnpm exec tsc --noEmit --strict --target es2022 --module nodenext --moduleResolution nodenext \
  --skipLibCheck --verbatimModuleSyntax examples/*.ts
```

`--verbatimModuleSyntax` makes the compiler reject imports that Node.js type stripping cannot run, such as a type imported without the `type` keyword.
