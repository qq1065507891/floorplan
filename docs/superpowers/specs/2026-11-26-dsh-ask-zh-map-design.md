# Floorplan: Ask answered by DSH, and Chinese maps

Date: 2026-11-26
Status: awaiting approval
Scope: the locally installed `floorplan` skill (source of truth: this clone; installed copy: `$DSH_HOME/skills/floorplan`).

## Problem

The Floorplan skill draws a self-contained map (`floorplan/index.html`) and its Ask bar answers questions
by shelling out to the Claude Code CLI or Codex. Two things are wrong for this machine:

1. The person using the map works in DSH (DeepSeek Harness). They should not need a separate Claude / Codex
   sign-in to ask the map a question; DSH already has a model configured (`deepseek-official` /
   `deepseek-flash`).
2. Maps are written in English: labels, descriptions, flows, tour, health prose, and the whole viewer UI.
   The person wants the generated map in Chinese.

## Goals

- `serve.mjs` gains an engine `dsh`: Ask (and flow generation) run through the DSH app's current model,
  with no CLI and no API key, when DSH is running.
- DSH detection: a map built from a DSH session records `dsh` as the agent that built it.
- A map generated for a Chinese-speaking request is Chinese: AI-written content *and* the viewer's UI
  strings. English remains the default for English requests.
- Repo test suite (`node --test`) stays green; new behavior has tests.

## Non-goals

- No upstream PR, no npm publishing, no changes to the plugin marketplace metadata (unless trivial).
- No direct DeepSeek API key path (rejected: DSH's key cannot be read outside its credential store).
- No rework of the map's data model beyond adding a language field.
- No translation of user-authored content (architecture.json descriptions are generated, not user text).

## Constraints

- DSH has no CLI. Its local HTTP API (`/api/status`, `/api/rpc`) requires connection auth (401 from outside).
  Therefore the integration point is a **DSH host plugin**: it can register a loopback HTTP route
  (`webServer.register`) and call the model in-process (`ctx.get('llm').stream(...)`).
- DSH plugin API facts (verified from the installed bundles): `webServer.register({kind:'prefix', path, handler})`
  takes raw Node `req/res`; `llm.stream({provider, model, messages, system, reasoningEffort, signal})`
  yields chunks (`text-delta`, `finish`, …); `agentDefaultModel.currentSelection()` returns the configured
  provider/model/reasoning.
- The map must stay self-contained and offline-first: no external requests from the page; the only network
  traffic is page → its own local server → DSH loopback.
- The skill's own scripts run under plain Node (>=18) with zero dependencies; the plugin is the only new
  installed component, and only on this machine.

## Approaches considered

**A. DSH host plugin + `dsh` engine in serve.mjs (chosen).**
Small plugin (package.json + cordis.patch.yml + index.js + locale + icon) installed through Plugin Manager.
On activation it registers `POST /api/floorplan-ask` on the DSH web server, writes a private endpoint file
(`~/.floorplan-ask/endpoint.json`, mode 0600: origin, token, provider, model), and removes both on dispose.
`serve.mjs` adds engine `dsh` that discovers that file, health-checks it, and posts questions; the plugin
calls `llm.stream` and streams progress + a JSON answer back.
Pros: genuinely answered by DSH's current model, reuses the existing DeepSeek subscription, no key, no CLI.
Cons: needs the plugin installed; Ask only works while DSH runs (map otherwise falls back to an installed
CLI, or says what is missing).

**B. serve.mjs calls a DeepSeek/OpenAI-compatible API directly.** Rejected: requires the person to supply an
API key (DSH's stored key is not readable), duplicates billing/config, and does not actually use DSH.

**C. Both A and B with fallback.** Rejected: second configuration surface and code path for little value.

## Design

### 1. DSH plugin `floorplan-ask` (new, lives in this clone under `dsh/floorplan-ask/`, git-ignored)

- `package.json`: `@local/floorplan-ask`, `private`, `type: module`, `exports` runtime + `./locale/*.json`
  + `./icon`, `dsh.bundle.patch: ./cordis.patch.yml`, `files` complete; `cordis.patch.yml` inserts
  `{id: floorplan-ask, name: '@local/floorplan-ask', config: {}}`.
- `index.js` (`export function apply(ctx, config)`, `inject: ['llm','webServer']`):
  - resolve origin via `webServer.getOrigin()`; generate a random token; read provider/model/reasoning from
    `agentDefaultModel.currentSelection()` (fallback: config, then the value captured at activation).
  - write `$HOME/.floorplan-ask/endpoint.json` (0600) and register the prefix route; both disposers run via
    `ctx.effect` so uninstall/deactivation removes the file and the route.
  - `GET /api/floorplan-ask/health` → `{ok, provider, model, pluginVersion}` (requires the token header).
  - `POST /api/floorplan-ask/ask` → validates: loopback peer/host, `x-floorplan-token`, JSON body ≤ 64 KB,
    `question` string; builds `messages` from a `system` prompt (the map's Ask instructions) + the person's
    question; iterates `llm.stream`, collects text deltas, returns `{answer}` with a bounded timeout
    (AbortSignal). Errors become HTTP 4xx/5xx JSON; nothing is written to disk besides the endpoint file.
  - The plugin does not persist configuration by editing the profile; the endpoint path is fixed.
- `locale/en.json`, `locale/zh.json`, `icon.svg`: required display metadata.

### 2. `dsh` engine in serve.mjs / agent.mjs (core skill change)

- New module `scripts/lib/dsh-endpoint.mjs` — read/validate the endpoint file, health check, POST ask;
  used by `serve.mjs` (runtime) and available to tests. Zero dependencies, uses `fetch` (Node 18+).
- `agents/` detection (`scripts/lib/agent.mjs`): `dsh: (env) => !!(env.DSH_SESSION_ID || env.DSH_HOME)`,
  placed after `codex`; `FLOORPLAN_AGENT=dsh` overrides; `CLI_NAMES.dsh = 'DSH'`.
- `assets/serve.mjs`:
  - `ENGINES.dsh = { name: 'DSH', structured: true, find: dshEndpointFound(), run: dshRun }` where
    `run` is an HTTP runner (`{ direct: true, start(body, mode, out) }`) instead of a CLI spec; `runAgent`
    branches on `direct` (no spawn, no cwd/env inheritance). Progress events map to SSE `progress`;
    `answer` carries the parsed JSON (schema still requested in the prompt; `parseAnswer` fallback kept,
    one automatic retry on unparseable output).
  - Engine selection: `dsh` participates only as `want` (asked via `--engine dsh`/`FLOORPLAN_ENGINE`,
    or when `graph.json.meta.agent === 'dsh'`); it is never appended to the CLI fallback list, so existing
    machines never suddenly switch engines and the test suite stays deterministic.
  - `cli`-missing branch becomes `engine`-missing; messages name DSH and how to get it (`/health` URL,
    plugin install path). `canChange` stays true for `dsh` (blueprint Change still validated by plan/build
    and Undo snapshots).
  - `open.mjs` banner: `ASK works: DSH (deepseek-flash)` / a Chinese-aware "not found" line.
- Tests: `tests/dsh.test.mjs` — fake endpoint HTTP server: discovery (file present/missing/stale), health
  gating, ask round-trip mapping to SSE answer/progress, token propagation, unparseable answer retry,
  engine-order isolation (dsh only when wanted). Existing `ask.test.mjs`/`serve.test.mjs` must stay green.

### 3. Language of generated maps

- `architecture.json` gains optional `project.language` (`"en"` default; `"zh"` for Chinese). Schema,
  `choosing-boundaries` guidance and `build.mjs` validation updated; unknown values warn and fall back to
  `en`. `build.mjs` writes `graph.meta.language` and `<html lang="…">` accordingly.
- Generation instructions: `SKILL.md` / `workflow.json` / `references/writing-descriptions.md` say to write
  all map prose in the language the person is using, with a Chinese style section (short 2–6 字 names,
  one-line descriptions, no English jargon, keep code identifiers and routes as-is), and to set
  `project.language`. `names.mjs` plain-language checks apply to English only; a Chinese map is not warned
  about English jargon lists.
- This repo's own map is regenerated in Chinese as the acceptance demo (`architecture.json` language `zh`,
  125 descriptions rewritten, recent-work/health/tour/flows in Chinese).

### 4. Viewer i18n (content + UI chrome)

- New `assets/i18n/en.mjs` / `assets/i18n/zh.mjs`: flat string tables (`ask.placeholder`, `health.largeFiles`,
  …) plus `t(key, vars)`; used by (a) `build.mjs`/`health.mjs`/`screens.mjs` for generated prose
  (English default keeps existing tests byte-compatible), and (b) the page, inlined by `build.mjs` for the
  map's language with English fallback.
- `viewer.html`: new placeholder `/*__I18N__*/` before the main script defines `window.FLOORPLAN_I18N`
  (`lang`, `t`); all user-visible literals in markup/JS go through `t()`; static markup strings use
  `data-i18n` attributes applied on boot; `<title>`/brand use the map name (e.g. "Floorplan 地图").
- The nine `assets/ui/*.js` panels (theme, blueprint, glossary, health, recent, screens, tour, cloud,
  export) switch every visible string to `t()`. Missing keys fall back to English so a partially
  translated build never shows blank text.
- `serve.mjs` user-facing failure messages return stable `code`s the viewer renders through the same table;
  `page-safety` policies unchanged. `floorplan/query.mjs` output stays English (machine-readable, dev tool).

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Plugin cannot reach `webServer`/`llm` from the profile context, or `llm.stream` needs session context | Phase-0 spike: minimal plugin with `/health` + one echo ask; verify before building the rest |
| DSH route is reachable by other local processes | loopback checks + 0600 token file; no secrets in the route; timeout |
| Plugin install affects the whole profile | install via Plugin Manager with the user's approval; uninstall restores; `remove_bundle` documented |
| i18n edits break the page | English fallback dictionary; `node --test` (build/page-safety tests) plus a fresh `build.mjs` on this repo and the fixture app; visual check in the served map |
| Tests become machine-dependent because the plugin is installed | `dsh` never in the fallback order; tests pin `FLOORPLAN_DSH_ENDPOINT` to a temp path |
| Upstream repo gets local-only files | plugin, design doc and sync script stay git-ignored/untracked; deliverable is the working skill + a summary of the diff |

## Rollout

1. Phase 0 — spike plugin (health only), install, verify loopback + model call, then remove.
2. Phase 1 — full plugin, `dsh` engine, agent detection, open.mjs banner, tests.
3. Phase 2 — language field + generation instructions (Chinese content).
4. Phase 3 — viewer/panels i18n + generated-prose tables + serve code localization.
5. Phase 4 — install/sync to `$DSH_HOME/skills/floorplan`, regenerate this repo's map in Chinese, verify
   Ask in the live map, run the full test suite, report.

Rollback: repo clone is clean (git); revert with `git checkout -- .`, delete untracked additions
(`dsh/`, spec, templates); `plugin_manager remove_bundle` uninstalls the plugin; re-sync the installed
skill from the clone.

## Testing / acceptance

- `node --test` in the clone: all existing + new `dsh` tests pass.
- Plugin: `/api/floorplan-ask/health` 200 with token, 401 without, non-loopback rejected; ask returns
  Chinese answer for a Chinese question about the map.
- Serve: `--engine dsh` serves the page with `ENGINE=D SH`, Ask streams progress and an answer board;
  stopping the plugin makes the server fall back with a clear message.
- Map: fresh `build.mjs` on this repo with `project.language: "zh"` produces a Chinese map whose UI
  strings are Chinese; `http://127.0.0.1:4378` shows it.
