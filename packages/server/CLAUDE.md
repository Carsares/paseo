# CLAUDE.md — Paseo Server

Supplements [../../CLAUDE.md](../../CLAUDE.md) for `packages/server` (root rules on port `6767`, targeted tests, `oxfmt`/`oxlint`, and protocol compatibility apply).

## Commands

```bash
# Repo root
npm run build:server               # Rebuild server stack + CLI declarations
npm run typecheck:server           # Typecheck server dependency stack
npm run cli -- inspect <agent-id>  # Inspect agent details

# Inside packages/server
npm run dev                        # Start dev daemon (tsx)
npm run build                      # Build lib + scripts to dist/
npm run start                      # Run production daemon from dist/
npm run typecheck                  # Typecheck server source
npx vitest run <file> --bail=1     # Run targeted test file (optional: -t "<name>")
```

## Server-specific rules

- **Relative `.js` imports in shipped code:** Always use relative `.js` paths (including type imports) inside `packages/server/src/`. Never use `@server/*` aliases in shipped code — TypeScript emits them verbatim and production Node has no alias resolver (Vitest supports the alias in tests only).
- **No barrel `index.ts` re-exports:** Import directly from the owning module.
- **Naming & strict TS:** Use `kebab-case.ts` with collocated `*.test.ts`. `noUnusedLocals`, `noUnusedParameters`, and `noFallthroughCasesInSwitch` are enabled; infer types via `z.infer<typeof schema>`.

## Key paths

- `scripts/supervisor-entrypoint.ts` — Production daemon entrypoint
- `src/server/exports.ts`, `bootstrap.ts`, `websocket-server.ts`, `session.ts`, `relay-transport.ts`
- `src/server/agent/agent-manager.ts`, `agent-storage.ts`, `providers/`
- State & logs: `$PASEO_HOME/agents/{cwd-with-dashes}/{agent-id}.json`, `$PASEO_HOME/daemon.log`

## Relevant docs

- [../../CLAUDE.md](../../CLAUDE.md) — Repo map, critical rules, quick start
- [../../docs/architecture.md](../../docs/architecture.md) — System design, WS protocol, data flow
- [../../docs/coding-standards.md](../../docs/coding-standards.md) — Type hygiene, errors, state design
- [../../docs/testing.md](../../docs/testing.md) — TDD workflow, determinism, real deps
- [../../SECURITY.md](../../SECURITY.md) — Relay threat model, E2E encryption
