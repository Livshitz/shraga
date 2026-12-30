# AGENTS.md

Guidance for coding agents (Claude Code, Cursor, and others) working in this repository.

## What Shraga is

Shraga is a self-hostable, multi-user web UI for delegating work to AI coding agents. The server
owns conversations, sessions, skills, scheduling and an MCP endpoint; the browser is a thin React
client. It runs anywhere Bun runs: a laptop, a home server, a VM.

**Library-first.** The public surface is `createShraga(options)` in `src/index.ts` (the package
`main`/`exports`/`types`). You configure it with typed `ShragaOptions`, register against the seams
(`registerFeature` / `registerEngine` / `registerExtension` / `registerWebhook` / `on`), then
`await start()` → a `ServerHandle` (`{ app, server, port, url, emitEvent, on, registerExtension,
registerWebhook, stop }`). Everything else dogfoods this: `src/server/index.ts` (run-from-source)
and `src/cli.ts` (the bin) are both `createShraga(fromEnv()).start()`. `src/index.ts` only
type-imports the server graph and dynamic-imports `bootServer()` inside `start()`, so importing the
package does not eagerly resolve `DATA_DIR`.

Two consumption tiers exist today: (1) **CLI** — `bunx shraga`, env-configured, zero code; (2)
**library embed** — `import { createShraga } from 'shraga'`, wire it, own the lifecycle. *(A
cwd-based `shraga.config.ts` for the library tier is not built — configure via options/env.)*

## Layout

| Path | What it is |
| --- | --- |
| `src/index.ts` | Public library entry: `createShraga`, `fromEnv`, `ShragaOptions`, exported types |
| `src/server/boot.ts` | `bootServer(registrations)` — the actual HTTP/WS bootstrap; returns the `ServerHandle` |
| `src/server/index.ts` | Run-from-source entry (`bun run src/server/index.ts`) = `createShraga(fromEnv()).start()` |
| `src/server/` | Express + WebSocket server |
| `src/client/` | React 19 + Vite + Tailwind + shadcn/ui SPA |
| `src/cli.ts` | The `shraga` bin — dogfoods `createShraga(fromEnv()).start()` |
| `defaults/` | Canonical source for runtime-seeded content (skills, extensions, config template) |
| `data/` | Runtime state. Created at boot, seeded from `defaults/`. Not tracked |
| `docs/` | Architecture and concept notes |

- **Runtime**: Bun. **No database**: all persistence is flat JSON/JSONL files under `data/`.
- All data paths go through `src/server/paths.ts` (`dataPath()`), which honours `DATA_DIR`.
- `defaults/` → `data/` seeding happens in `src/server/seed.ts` at startup. Skills and extensions
  are treated as code (overwritten on boot); other files are only created when missing.

## A restart never loses accepted work

Before you tell anyone "got it" / "queued", the work must be on disk. Two owners, nothing else:
- a turn of a web, Slack, API or scheduled session: the `running` mark in the session index (`sessions.ts`), resumed by
  `boot.ts`;
- everything else (page presses, polls, finished jobs, mails, webhooks, queued fires): `src/server/accepted-runs.ts`.
  `acceptRun()` before you answer, `started/answered/done/failed` as it goes, and `onRunRecovery(kind, …)` to finish it after a
  restart. Never keep accepted work only in a closure, a timer or a promise chain.

`turn-cutoff.ts` is what a turn sees when the server stops: `interrupted`, never an error, and `RESUME_PROMPT` tells the resumed
turn to look at what already happened, so that nothing is done twice. `restart-survival.e2e.test.ts` kills a real server at an
early, a middle and a late point for every door; a new door gets a case there (`RESTART_FULL=1` = every combination).

The service manager must signal only the server, not its children, or nothing can be wound down: systemd `KillMode=mixed`, with
`TimeoutStopSec` above `SHRAGA_DRAIN_MS` (how long a shutdown lets running turns finish by themselves, default 8 s).

## The extension seams

Shraga's core is deliberately small. Optional functionality attaches through these seams. Read
them before adding a feature: most things belong in a seam, not in core. Each seam is reachable two
ways that funnel to the SAME registry — programmatically before boot (`createShraga(...)
.registerFeature/.registerExtension/.on(...)`, collected into `bootServer(registrations)`), or via
the file/env doors below. `boot.ts` flushes the programmatic registrations at the same point their
file-based equivalents mount.

**1. Server features: `src/server/features.ts`**
An add-on calls `registerFeature({ name, register(ctx), flags?, sidecarRoutes? })` before startup;
the single `mountFeatures(ctx)` call in `index.ts` mounts them all. `register` receives a
`FeatureContext` (`app`, `requireAuth`, `broadcast`, `passive`). A feature can also contribute:
- `flags`: capability flags merged into `GET /api/features`, so an add-on turns its own UI on.
- `sidecarRoutes`: url-prefix → localhost port, folded into the core WebSocket proxy table.

The core registers nothing here. A throwing feature is contained (logged; others still mount).

**2. Client slots: `src/client/lib/slots.tsx`**
A typed set of render slots (`inputAdornments`, `settingsSections`, `toolRenderers`,
`extensionBlocks`, `conversationController`, `statusChips`, `sidebarExtras`, …). The core ships an
empty slot set, so no core component statically imports add-on code and the core bundle contains
none. Slot argument types stay minimal and local; never import an add-on type into the seam.

**3. Route extensions: `data/extensions/*.ext.ts`**
Drop-in route modules, each a `export default register(router, ctx)`. Loaded by
`src/server/extensions.ts` into a Router mounted **before** the SPA catch-all. `ctx` gives
`dataPath`, `requireAuth`, `emitEvent` and `registerWebhook`. Use these for per-deployment public
routes (webhooks, OAuth callbacks) without touching `src/`. New files hot-load; editing an existing
one needs a restart. `defaults/extensions/selftest.ext.ts` is the canonical example; read it first.

**4. Typed event bus + webhooks: `src/server/events/`**
An in-process bus (`bus.ts`) with typed sources (`types.ts`). Subscribe with `on(source, handler)`
(pre-boot via `createShraga`, or via `ServerHandle.on` when runtime registration is enabled) and
publish with `emitEvent`. A verified vendor webhook is declared with `registerWebhook({ source,
verify })` (`events/webhook.ts`): it mounts a PUBLIC `POST /api/webhooks/<source>`, runs the
per-vendor `verify` over the raw body, and on success emits the typed event — which in turn fires
matching `event`-trigger schedules. A webhook IS an extension (it mounts on the same Router before
the SPA catch-all); the factory sugar reuses that seam rather than inventing a parallel one.

**5. Webhook lane: `src/server/webhook-lane/`**
A prebuilt `ServerFeature` for the case where an EXTERNAL chat product owns the UI and cannot hold
an HTTP response open for a whole agent run. `createWebhookLaneFeature({ name, route,
onTurnAccepted?, channel?, source?, streamer? })` returns a feature you pass to `registerFeature`.
It mounts `POST <route>`, authenticated with an ordinary shraga API key (`validateApiKey` on the
`Authorization: Bearer` header, 401 otherwise), requires `connId`/`convId`/`msgId`/`prompt` plus a
`callback.url` (https, or loopback) and `callback.secret` in the body, answers `{ status:
'accepted' }` immediately, then runs the turn and POSTs the answer back progressively to that
callback, each delivery HMAC-signed with the per-turn secret. `onTurnAccepted(link)` is a
NOTIFICATION, not a gate: it fires once per accepted turn before the run starts so an add-on can
persist the connection, and a throw is caught and logged — the turn still runs and still answers.
`runWebhookTurn(...)` is exported separately for an add-on that brings its own ingress. The core
registers nothing here and declares no flag; where links are persisted, which may receive proactive
posts, and the route path are all the add-on's.

### The overlay contract

`SHRAGA_OVERLAY` points at an external module **outside the core release tree**. `boot.ts` does
`await import(SHRAGA_OVERLAY)` (resolved relative to CWD) **before** `mountFeatures()`; the overlay
module calls `registerFeature(...)` at import time (side-effect registration, importing the core's
`features.ts`). It runs IN the core process and shares the core's singletons, so it is not a
sandbox — it is the sanctioned way private / per-deployment features (e.g. a Gmail add-on)
attach without forking the repo. A missing or throwing overlay is caught and logged; the
core never crashes on it. The overlay module **must live outside the release tree** so redeploys
(which replace the tree) don't wipe it. Prefer a programmatic `createShraga().registerFeature(...)`
embed when you own the entry point; use `SHRAGA_OVERLAY` when you're running the stock CLI/binary
and only want to inject an external module.

### The CLI extension seam

`SHRAGA_CLI_EXT` is the command-line twin of the overlay. The core owns a short fixed list of
subcommands (`user`, `ingress`); `src/cli.ts` hands ANY other non-flag first argument to the module
this env var names, so a downstream distribution ships its own commands without the core naming
them. The path is resolved against CWD and imported for side effects with `process.argv`
UNTOUCHED — the module parses argv itself and calls `process.exit()` once it has handled the
command. Returning without exiting falls through to the normal server boot, which is what an
unrecognised subcommand already did. It runs AFTER env resolution (so `DATA_DIR`/`PORT` are settled
and the extension sees the same data dir the server would) and BEFORE any boot. A failed import is
logged and exits non-zero. It is an env var and not a registry because there is no server process
to register against: this is a one-shot CLI, and the path must come from the deployment.

### The core rule

**Core must never name add-on concepts.** Seams stay generic: the core declares no add-on flags,
imports no add-on types, and hardcodes no add-on vocabulary. An add-on declares itself through
`flags` / `sidecarRoutes` / slots. If you find yourself adding an add-on's name to a core file,
that is the signal you're on the wrong side of the seam.

*(Known gap: a few core call-sites still carry legacy add-on vocabulary. Don't add more, and
prefer the seam when you touch that code.)*

## Auth

Pluggable via `AUTH_PROVIDER` (`src/server/auth.ts`):
- `local` (default): self-hosted accounts, no external dependency. Local login/register routes
  exist only in this mode.
- `firebase`: verifies Firebase ID tokens. Requires the Firebase config; an optional add-on.

Keep new routes gated like their siblings. `requireAuth` is the shared guard; API keys use the
`uck_` prefix (`src/server/api-keys.ts`). Authorization (principal → role → profile, owner-only routes,
`SECURITY_ENFORCE`) lives in `src/server/security/`; see `.claude/skills/shraga/SKILL.md` → Security model.
Gate policy/config/skills/MCP admin routes with `requireOwner()` (`security/owner-only.ts`), which also
refuses the agent's internal token.

## Conventions

- **Keep files lean** (~250 lines). Split into modules rather than growing a file.
- **Reuse existing primitives**: shadcn components live in `src/client/components/ui/`. Check for
  an existing pattern before adding a dependency or inventing a mechanism.
- **DRY**: reuse the shared types (`WsEvent`, `ConvBlock`, `ChatMessage`).
- **Log with a bracketed prefix**: `[ws]`, `[http]`, `[sessions]`, `[seed]`, `[config]`,
  `[features]`. Match the surrounding module.
- **Never swallow an error silently.** With `.catch(() => fallback)`, log the error first.
- **Never let an ambiguous failure drive a destructive write.** If a read failure collapses to
  `null`/`[]`/`{}` and that value can reach a path that overwrites persisted state, make failure
  distinct from empty (throw on error; reserve the empty value for a genuine absence).
- **No secrets in the repo.** Only `.env.example` is tracked. `VITE_*` vars are baked into the
  client bundle at build time; never put anything project-specific in one for a default build.
- Prefer simple, direct solutions. Touch only what the task needs.

## Dev loop

```bash
bun install
cp .env.example .env      # fill in ANTHROPIC_API_KEY
bun run dev               # server (:3033) + Vite (:3032, HTTPS self-signed by default)
bun run dev:http          # same, plain HTTP (DEV_HTTPS=0)
```

Verify before you call it done:

```bash
bun run typecheck         # tsc --noEmit, must be 0 errors
bun run test:changed      # after an edit: only the tests it reaches (by imports), seconds
bun run test              # the whole suite, 4 files at a time, about a minute: once before a commit
bun run test:full         # the same tests one by one, as CI and releases run them
bun run build             # vite build → dist/client
bun run start             # serve the built app
```

`bun run build` bakes `VITE_*` from your environment into the bundle. Build in a clean environment
when producing anything you intend to distribute.
