# CLAUDE.md

Paseo monitors and controls your local AI coding agents from anywhere — your code stays on your machine.

**Supported agents:** Claude Code, Codex, GitHub Copilot, OpenCode, Pi, Antigravity, Muse Code.

## Repository map

- `packages/server` — Daemon: agent lifecycle, WebSocket API, MCP server
- `packages/app` — Mobile + web client (Expo)
- `packages/cli` — Docker-style CLI (`paseo run/ls/logs/wait`)
- `packages/relay` — E2E encrypted relay for remote access
- `packages/desktop` — Electron desktop wrapper
- `packages/website` — Marketing site (paseo.sh)

## Docs

`docs/` is the source of truth for system and process knowledge. **"The docs" / "check the X docs" always mean this directory, not the web.** Skim relevant docs before non-trivial work; read [writing-docs.md](docs/writing-docs.md) before editing docs.

- [product.md](docs/product.md) — Product scope, audience, direction
- [architecture.md](docs/architecture.md) — System design, package layering, WS protocol, data flow
- [agent-lifecycle.md](docs/agent-lifecycle.md) — Agent states, hierarchy, archive semantics, tabs, subagents
- [data-model.md](docs/data-model.md) — File JSON persistence, Zod schemas, atomic writes, no migrations
- [glossary.md](docs/glossary.md) — Authoritative terminology (UI label wins)
- [coding-standards.md](docs/coding-standards.md) — Type hygiene, errors, state design, React, file layout
- [writing-docs.md](docs/writing-docs.md) — Rules for adding, organizing, and editing `docs/` (voice, layering)
- [design.md](docs/design.md) — Design system: tokens, buttons, density, alignment, forbidden patterns
- [forms.md](docs/forms.md) — Non-React form model, form kit, load-state gating (schedule form)
- [hover.md](docs/hover.md) — Canonical hover pattern (plain `View` + `onPointerEnter`/`Leave`, inner `Pressable`)
- [unistyles.md](docs/unistyles.md) — Unistyles gotchas (`useUnistyles()` forbidden, alternatives)
- [floating-panels.md](docs/floating-panels.md) — Popovers: Android Portal/Modal escape, lifecycle, keyboard/status-bar offsets
- [keyboard-shortcuts.md](docs/keyboard-shortcuts.md) — Binding table, key sources, badges vs routing, iOS `UIKeyCommand`
- [menus.md](docs/menus.md) — Menu engine: popover vs sheet, submenus, hover intent
- [expo-router.md](docs/expo-router.md) — Expo Router ownership, startup restore, native blank-screen gotchas
- [notifications.md](docs/notifications.md) — Notification taps, native replay/ack, startup handoff, payload QA
- [file-icons.md](docs/file-icons.md) — Material icon theme for file explorer
- [providers.md](docs/providers.md) — Adding an agent provider end-to-end
- [forge-providers.md](docs/forge-providers.md) — Adding a git forge: registry/manifest, GHES, two facts tiers
- [custom-providers.md](docs/custom-providers.md) — Custom providers: Z.AI, Qwen, ACP, profiles, custom binaries
- [plugins.md](docs/plugins.md) — Local plugin manifest, directory config, RPCs, native surfaces
- [website-i18n.md](docs/website-i18n.md) — Website locales, Markdown pairs, `{#id}` anchors, Chinese style
- [service-proxy.md](docs/service-proxy.md) — Public URLs for workspace scripts, DNS, reverse proxy
- [relay-endpoint-security.md](docs/relay-endpoint-security.md) — Relay E2EE: Noise NK, framing, `requireProtectedSecurity`, close codes
- [development.md](docs/development.md) — Dev server, build sync gotchas, CLI, agent state, Playwright MCP
- [rpc-namespacing.md](docs/rpc-namespacing.md) — Dotted WS RPC namespaces and `.request`/`.response` pairs
- [protocol-compatibility.md](docs/protocol-compatibility.md) — Version drift, protocol vs feature contract, gating, `COMPAT`
- [protocol-validation.md](docs/protocol-validation.md) — `zod-aot` inbound WS validation, compiler regressions, schema purity
- [connected-hosts.md](docs/connected-hosts.md) — Host registrations, routed SDK scopes, authority boundaries
- [permissions.md](docs/permissions.md) — Daemon permissions, principals, credentials, pairing, Hub authority
- [terminal-performance.md](docs/terminal-performance.md) — Terminal latency pipeline, coalescing/backpressure, benchmarks
- [terminal-rendering.md](docs/terminal-rendering.md) — Native terminal: xterm grid, clusters, emoji widths, regressions
- [agent-stream-performance.md](docs/agent-stream-performance.md) — Assistant text coalescing window and paced reveal
- [agent-stream-disclosure.md](docs/agent-stream-disclosure.md) — Chat expand/collapse: hold contract, native anchors, window cost
- [markdown-renderer.md](docs/markdown-renderer.md) — Shared Markdown engine, vendored fork, selection, links, images
- [native-text-selection.md](docs/native-text-selection.md) — Native diagram grouping, selection boundaries, inline images
- [file-observation.md](docs/file-observation.md) — Recursive watcher ownership, Linux limits, teardown invariants
- [testing.md](docs/testing.md) — TDD workflow, determinism, real deps over mocks, test layout
- [qa.md](docs/qa.md) — PR QA bar: platform matrix, version drift, performance, UI proof
- [mobile-testing.md](docs/mobile-testing.md) — Maestro and mobile test workflows
- [mobile-panels.md](docs/mobile-panels.md) — Compact panel ownership, worklet motion, Fabric constraints
- [explorer-sidebar.md](docs/explorer-sidebar.md) — Explorer sidebar, side-pane, and compact sheet contracts
- [ad-hoc-daemon-testing.md](docs/ad-hoc-daemon-testing.md) — Isolated in-process daemon test harness
- [browser-capture-harness.md](docs/browser-capture-harness.md) — Electron screenshot harness and compositor gotcha
- [android.md](docs/android.md) — App variants, EAS workflows, version codes, F-Droid builds
- [docker.md](docs/docker.md) — Daemon + web UI in Docker, volumes, agent images, security
- [release.md](docs/release.md) — Release playbook, draft releases, completion checklist
- [terminal-worker.md](docs/terminal-worker.md) — Terminal worker process, socket/record/secret, protocol draining, Windows
- [terminal-activity.md](docs/terminal-activity.md) — Terminal activity tracker, agent hooks, adding hook providers
- [SECURITY.md](SECURITY.md) — Relay threat model, E2E encryption, DNS rebinding, agent auth
- [public-docs/hub/security.md](public-docs/hub/security.md) — Public Hub trust boundaries, untrusted triggers, provider/output controls

## Quick start

```bash
npm run dev                  # Start dev daemon
npm run dev:app              # Start Expo against dev daemon
npm run dev:desktop          # Start Electron desktop dev
npm run cli -- ls -a -g      # List all agents
npm run cli -- daemon status # Check daemon status
npm run typecheck            # Run after changes
npm run lint                 # Lint with oxlint
npm run format               # Auto-format with oxfmt
npm run format:check         # Check formatting without writing
```

Dev commands use checkout-local state (`PASEO_HOME=.dev/paseo-home`, auto-targeted by `npm run cli`). Packaged desktop and production daemon use `~/.paseo` on port `6767`.

When Mo requests an APK, run `npm run build:apk:arm64` (`artifacts/paseo-dogfood-arm64.apk`, no device needed); `npm run build:apk` builds all four Android ABIs. See [docs/development.md](docs/development.md) for setup and build sync gotchas.

## Release branches

Merge normal PRs into `main`, even while a beta soaks or a release is finalizing. Releases build from `origin/main` or a release tag; see [release base and source](docs/release.md#release-base-and-source).

## Critical rules

- **NEVER restart the main Paseo daemon on port 6767 without permission** — it manages all running agents; restarting it kills your own process.
- **NEVER assume a timeout means the service needs restarting** — timeouts can be transient.
- **NEVER add auth checks to tests** — agent providers handle their own auth.
- **Read [docs/expo-router.md](docs/expo-router.md) before changing app routes, startup routing, remembered workspace restore, or active workspace selection.**
- **NEVER run the full test suite locally.** Heavy parallel suites freeze the machine:
  - Run only the targeted test file(s) covering the code you changed: `npx vitest run <file> --bail=1`
  - Never run `npm run test` for an entire workspace unless explicitly asked.
  - For any broader run, redirect output to a file (`npx vitest run <file> --bail=1 > /tmp/test-output.txt 2>&1`) and read it afterward.
  - Never re-run a test suite another agent already reported green — trust the result.
  - Push to CI / GitHub Actions for full-suite verification.
- Add tests to existing suites and reuse their npm scripts and CI jobs instead of creating feature-specific ones.
- **Scope routine checks to affected packages.** For desktop main-process changes, start with `npm run build:main --workspace=@getpaseo/desktop`; build the full DMG only for installer, packaging, or signing checks ([custom desktop builds](docs/development.md#custom-desktop-builds)).
- **Build workspace packages before diagnosing cross-package type errors.** Rebuilding refreshes `dist` declarations across workspaces:
  - `npm run build:client` — rebuild protocol and client declarations.
  - `npm run build:server` — rebuild highlight, plugin, relay, protocol, client, server, and CLI declarations.
  - Never patch inferred callback parameters or add duplicate types to silence stale declaration errors.
- **Always use npm scripts for formatting (`oxfmt`) and linting (`oxlint`).** Never run `npx eslint`, `npx oxfmt`, `npx oxlint`, or package-local binaries directly. Run `npm run format` (or targeted scripts) before committing:
  - `npm run lint -- packages/app/src/components/message.tsx`
  - `npm run format:files -- CLAUDE.md packages/app/src/components/message.tsx`
- **The protocol stays backward-compatible. Features don't have to.** Read [docs/protocol-compatibility.md](docs/protocol-compatibility.md) before touching `packages/protocol`:
  - **Protocol contract (always):** old clients parse new daemon messages and vice versa. New fields are optional; never narrow, remove, or require. Wire schemas stay pure — no `.transform()`, `.catch()`, or `.preprocess()`.
  - **Feature contract (per-feature):** gate once on `server_info.features.*`, then run or tell the user to update the host. No fallback paths or defensive branches.
  - **Tag every shim:** `// COMPAT(name): added in vX, remove after <date>` at the site to delete (`rg "COMPAT\("` tracks cleanup).
  - **Dotted RPC namespaces:** follow [docs/rpc-namespacing.md](docs/rpc-namespacing.md) (`domain.provider.operation.request` / `.response`). Don't add new flat RPC names.

## Platform gating

Code is cross-platform by default across iOS, Android, web (browser), and Electron desktop. Import `isWeb`, `isNative`, and `getIsElectron` from `@/constants/platform`, and `useIsCompactFormFactor` from `@/constants/layout`:

- **`isWeb` (const, exception):** DOM APIs (`document`, `window`, `<div>`, `addEventListener`, `ResizeObserver`).
- **`isNative` (const):** native-only APIs (Haptics, `StatusBar.currentHeight`, push tokens, camera, `expo-av`).
- **`getIsElectron()` (cached fn):** desktop bridge (file dialogs, titlebar drag, daemon, updates, dock badges).
- **`useIsCompactFormFactor()` (hook):** layout decisions (phone vs tablet/desktop: sidebar overlay, modal, single vs split).
- **Hover-revealed UI:** `isHovered || isNative || isCompact` (always visible on native/compact).
- **iOS/Android-only:** inline `Platform.OS === "ios"` / `"android"` (rare).

Rules:

- **Prefer Metro file extensions over large `if` blocks.** Split platform modules into `.web.ts` / `.native.ts`, and use `.electron.ts` / `.electron.tsx` for Electron-only web APIs (`webviewTag`, preload bridges; desktop sets `PASEO_WEB_PLATFORM=electron`, resolving `.electron.*` → `.web.*` → base/`.native.*`). Keep inline `if (isWeb)` to a few lines or props.
- **NEVER use raw DOM APIs without `isWeb`.** Casting a RN ref to `HTMLElement` outside a web-only path crashes native.
- **Follow [docs/hover.md](docs/hover.md) for hover.** Track hover on a plain `View` with `onPointerEnter`/`onPointerLeave` and keep press handling on a separate inner `Pressable`. Pointer events do not fire on native (no `if (isWeb)` guard needed); pair hover-revealed controls with `isHovered || isNative || isCompact`.
- **Never use `Platform.OS` for layout** (use breakpoints), and never redeclare `const isWeb = Platform.OS === "web"` locally.

## Debugging

Daemon logs and traces live in `$PASEO_HOME/daemon.log`.
