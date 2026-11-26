# DSH Ask + Chinese maps — Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Floorplan skill answer its map's Ask bar with the current DSH model (no Claude Code / Codex CLI needed), and let a map be generated entirely in Chinese — content, chrome, and code-generated text.

**Architecture:** Two halves. (1) A small DSH host plugin (`dsh/floorplan-ask`) registers a loopback-only HTTP route `/api/floorplan-ask`, answers with `ctx.get('llm').stream(...)` using the session's default provider/model, and publishes `~/.floorplan-ask/endpoint.json` (url + token, mode 0600). The map's generated `floorplan/serve.mjs` gains a `dsh` engine that discovers that file and POSTs questions to it over plain HTTP instead of spawning a CLI. (2) A `project.language` field (`"en"` default, `"zh"`) drives: build-time validation + `<html lang>` + `graph.meta.language`, agent instructions to write content in Chinese, a runtime i18n dictionary inlined into the page (`window.FLOORPLAN_I18N`) translating viewer + panel chrome, and language-aware English/Chinese strings in the Health/Screens text that the build generates.

**Tech Stack:** Node ≥18, ESM only, zero runtime dependencies (repo rule), `node --test`; DSH host plugin bundle (`@local/floorplan-ask`) using `llm` + `webServer` services; plain HTTP between `serve.mjs` (127.0.0.1) and the DSH web server (127.0.0.1).

**Spec:** `docs/superpowers/specs/2026-11-26-dsh-ask-zh-map-design.md`

## Global Constraints

- No new npm dependencies; no bundler; every new runtime file must be plain ESM that Node 18 can execute.
- Existing behavior must stay byte-identical when `project.language` is absent and engine is `claude`/`codex` — the existing 56 test files are the contract (`npm test` must pass untouched).
- The `dsh` engine participates only when it is the `want` engine (`--engine dsh`, `FLOORPLAN_ENGINE=dsh`, or `graph.meta.agent === 'dsh'`). It must never join the CLI fallback list; otherwise tests and machines without DSH start behaving differently.
- Everything network-facing is loopback only: the plugin route validates `host` header + `remoteAddress`; `serve.mjs` only POSTs to a `http://(127.0.0.1|localhost|[::1])` URL read from the endpoint file; the token header is `x-floorplan-token` on both sides.
- The endpoint file is written with mode `0600` and removed on plugin dispose; never log the token.
- `LLM messages content` is a content-block array: `[{ type: 'text', text }]`. A bare string throws `DeepSeek Messages transport failed` (verified in the spike).
- DSH host plugins are cached by plugin id: editing `dsh/floorplan-ask` does not hot-reload in a running DSH. Final install needs a DSH restart (or a fresh plugin id for verification only).
- Skill payload files that ship to users must be added to `CHECKSUMS.txt` via `tools/checksums.mjs`; the installed copy at `$DSH_HOME/skills/floorplan` is synced by copy, not symlink.
- Do not commit anything under `floorplan/` (the map dir ignores itself); do not commit the spike copy `dsh/floorplan-ask-v2`.

## Review Focus (each item must be covered by a test)

1. **No tool loop escapes into the plugin.** The plugin only calls `llm.stream` with `messages`/`system`; it never registers tools, never reads the filesystem beyond the endpoint file, never spawns anything. Test `tests/dsh-plugin.test.mjs` asserts the request shape handed to `llm.stream`.
2. **Engine selection is unchanged for claude/codex.** `tests/ask.test.mjs` and `tests/serve.test.mjs` pass without modification; a new test asserts that with `FLOORPLAN_ENGINE=''` and a fake Claude CLI, a `dsh` endpoint file present does not change the chosen engine.
3. **Loopback + token enforcement on both sides.** Plugin: wrong token → 401, non-loopback Host/peer → 403, body >64KB → 400. Serve: refuses non-loopback endpoint URLs; sends the token only to that URL.
4. **English output unchanged.** With no `language` field, `graph.meta.language === 'en'`, `<html lang="en">`, `window.FLOORPLAN_I18N === null`, and every existing string/byte assertion passes.
5. **Chinese output is complete enough to look deliberate.** A zh build has: `<html lang="zh">`, translated static chrome (assert a sample of `data-i18n` strings in the HTML), `window.FLOORPLAN_I18N` inlined *before* the main script, and Chinese Health issue text for at least the `secret` and `env-file` kinds.
6. **Page safety is untouched.** I18N injection goes through `scriptJson` inside the existing `withPolicy(..., 'local')` page; no raw user content is interpolated into scripts; `tests/hostile-content.test.mjs` and `tests/export.test.mjs` pass.
7. **Idempotent refresh.** Rebuilding an existing zh map keeps `project.language`, keeps translated descriptions, and `refresh.mjs` does not strip the new field.
8. **Rollout is reversible and documented.** Uninstall plugin (`plugin_manager remove_bundle`) and restore English map with one `git checkout -- .` on `floorplan/`; the plan's last task records the exact commands and a restart requirement.

## Execution Order

Tasks 1 → 2 → 3 (plugin, then agent detection, then the engine that uses it). Tasks 4 → 6 and 4 → 7 after Task 4 defines `language`. Task 5 is independent of 6/7 but must land before Task 8's zh rebuild. Task 8 last.

---

### Task 1: Productize the DSH plugin (test-first)

**Files:**
- Create: `dsh/floorplan-ask/lib/ask.mjs`
- Create: `dsh/floorplan-ask/lib/endpoint.mjs`
- Create: `tests/dsh-plugin.test.mjs`
- Modify: `dsh/floorplan-ask/index.js` (thin wiring over the two modules; keep the registered route shape)
- Modify: `dsh/floorplan-ask/package.json` (version `1.0.0`; keep `files` complete)

**Interfaces:**
- `ask.mjs` exports:
  - `PREFIX = '/api/floorplan-ask'`, `TOKEN_HEADER = 'x-floorplan-token'`
  - `isLoopback(req): boolean` — host header ∈ {127.0.0.1, localhost, [::1]}:port and `req.socket.remoteAddress` loopback.
  - `leafOf(url): 'health' | 'ask' | null`
  - `readJsonBody(req, maxBytes = 65536): Promise<object>` — rejects on oversize/bad JSON.
  - `askModel({ llm, route, question, system, timeoutMs = 120000 }): Promise<{ answer, provider, model }>` — single streamed completion; messages content is always `[{ type: 'text', text }]`; throws on `finish.kind !== 'stop'`.
  - `createHandler({ token, llm, version, getRoute, log }): (req, res) => void` — GET/POST dispatch, JSON replies `{ ... }`, 401/403/404/400/502.
- `endpoint.mjs` exports:
  - `endpointFile(home = os.homedir()): string`
  - `writeEndpoint(file, payload): void` — mkdirp + `mode: 0o600`.
  - `removeEndpoint(file): void`
  - `publishEndpoint({ webServer, getRoute, token, version, file, log }): () => void` — tries `webServer.getOrigin()` immediately and every 500ms until it returns, writes `{ url, token, provider, model, version, pid, updatedAt }` once; disposer clears timer + removes file.
- `index.js` exports `inject = ['llm', 'webServer']` and `apply(ctx, config)`; `PREFIX` and route behavior unchanged.

- [ ] Write `tests/dsh-plugin.test.mjs` with a fake ctx (`effect`, `get('agentDefaultModel')`, `webServer.register/getOrigin`, fake `llm.stream` yielding `text-delta` + `finish`), a real `Readable` request with `headers/method/url/socket` attached, and a capturing response. Assert: health 200 shape `{ ok, plugin, version, provider, model, providers }`; ask 200 `{ answer }` with the collected deltas; missing/wrong token 401 (both routes); non-loopback host 403; body 65KB 400; `finish.reason.kind === 'error'` → 502; `llm.stream` received `messages[0].content` deep-equal `[{ type: 'text', text }]`; `publishEndpoint` writes mode 0600 and the disposer removes the file.
- [ ] Run `node --test tests/dsh-plugin.test.mjs` — expect failure (modules missing).
- [ ] Implement `lib/ask.mjs` and `lib/endpoint.mjs`; rewrite `index.js` to wire them; bump `package.json` to `1.0.0`.
- [ ] Run `node --test tests/dsh-plugin.test.mjs` — expect pass.
- [ ] Run `npm test` — expect all existing tests still pass.
- [ ] Commit: `feat(dsh): productize floorplan-ask plugin with testable route/endpoint modules`.

### Task 2: Detect DSH as the building agent

**Files:**
- Modify: `skills/floorplan/scripts/lib/agent.mjs`
- Modify: `tests/agents.test.mjs`

**Interfaces:**
- `DETECT` gains `dsh: (env) => !!(env.DSH_SESSION_ID || env.DSH_HOME)`; keep object order so `AGENTS = ['claude', 'codex', 'dsh', 'none']`; `CLI_NAMES.dsh = 'DSH'`.
- `detectAgent(args, env)` priority unchanged: explicit `args.agent`/`FLOORPLAN_AGENT` → unattended `'none'` → env detection → `'claude'`.

- [ ] Add failing assertions to `tests/agents.test.mjs`: `detectAgent({}, { DSH_SESSION_ID: 'x' }) === 'dsh'`; `{ DSH_HOME: '/h' } === 'dsh'`; `{ FLOORPLAN_AGENT: 'dsh' } === 'dsh'`; `{ CODEX_THREAD_ID, DSH_HOME } === 'codex'` (codex wins by order); plain env `=== 'claude'`; unattended stays `'none'`.
- [ ] Run `node --test tests/agents.test.mjs` — expect failure.
- [ ] Implement the DETECT/CLI_NAMES additions.
- [ ] Run `node --test tests/agents.test.mjs` and `npm test` — pass.
- [ ] Commit: `feat(agent): recognise a DSH session as the agent that built the map`.

### Task 3: Add the `dsh` engine to `serve.mjs`

**Files:**
- Modify: `skills/floorplan/assets/serve.mjs` (ENGINES at L158, selection L174–182, version/banner, `ask()` L426, `runAgent` L386, `/api/health` L561)
- Modify: `skills/floorplan/scripts/open.mjs` (ASK line + CLI table)
- Create: `tests/dsh-engine.test.mjs`

**Interfaces:**
- `DSH_ENDPOINT_FILE = process.env.FLOORPLAN_DSH_ENDPOINT || path.join(os.homedir(), '.floorplan-ask', 'endpoint.json')`
- `readDshEndpoint(): { url, token, provider, model } | null` — accepts only `http://` URLs whose host is `127.0.0.1`, `localhost`, or `[::1]`.
- `ENGINES.dsh = { name: 'DSH', site: 'https://github.com/haydenschmitty/floorplan', structured: true, find: findDsh, run: null }` with `findDsh(): { cmd: url, args: [], path: 'DSH endpoint', endpoint } | null`.
- Candidate order: `isEngine(asked) ? [asked] : [want, ...Object.keys(ENGINES).filter(k => k !== want && k !== 'dsh')]` — `dsh` never becomes a fallback.
- `version` for DSH = `` `${endpoint.provider}/${endpoint.model}` ``; banner prints `asking via DSH (<provider>/<model>)`.
- `/api/health` additionally returns `provider`, `model`, `plugin: 'floorplan-ask'` when the engine is DSH.
- `runAgent(res, send, body)` first line: `if (cli.endpoint) return runDshAgent(res, send, body);`; `runDshAgent` builds `system = mode.instructions + '\n\n' + mapContext() + '\n\nReturn only one JSON object matching this schema: ' + JSON.stringify(mode.schema)` and POSTs `{ question: questionText, system }` to `endpoint.url + '/ask'` with `x-floorplan-token`, 120s timeout, then `send('answer', ...)` via `parseAnswer({ result: body.answer })`. `mapContext()` is a bounded (~100KB) digest of `G`: project summary, nodes (id/label/summary/kind), flows, tour, files (path/name/description), routes.
- `open.mjs`: ASK line for DSH prints `questions run through DSH (<provider>/<model>)`; missing case points at installing `dsh/floorplan-ask`.

- [ ] Write `tests/dsh-engine.test.mjs`: start a fake endpoint on `127.0.0.1:0` (`node:http`) that records requests and returns `{ answer: JSON.stringify({ answer: 'mapped' }) }`; write the endpoint file to a temp path; `shopApp()` + `scan.mjs` + `build.mjs --agent dsh`; spawn `serve.mjs --no-open` with `FLOORPLAN_ENGINE: 'dsh'`, `FLOORPLAN_DSH_ENDPOINT: <file>`, `FLOORPLAN_NO_PROMPTS: '1'`; assert `/api/health` → `{ cli: true, engine: 'dsh', provider, model }`; POST `/api/ask` → SSE answer `mapped`; the fake endpoint received `x-floorplan-token` and a `system` containing a map label; no `claude` process is spawned (leave `FLOORPLAN_CLAUDE` unset and assert health was still DSH). Second test: `FLOORPLAN_ENGINE: ''` + fake Claude CLI (`FLOORPLAN_CLAUDE` to `tests/fixtures/fake-cli`) + the same endpoint file → health engine is `claude` (dsh not a fallback).
- [ ] Run `node --test tests/dsh-engine.test.mjs` — expect failure.
- [ ] Implement the engine, `readDshEndpoint`, `runDshAgent`, `mapContext`, health fields, banner, and open.mjs lines.
- [ ] Run `node --test tests/dsh-engine.test.mjs` then `npm test` — pass (existing `ask.test.mjs`/`serve.test.mjs` untouched).
- [ ] Commit: `feat(serve): add a DSH engine that asks the DSH plugin over loopback`.

### Task 4: `project.language` in build + schema

**Files:**
- Modify: `skills/floorplan/scripts/build.mjs` (project validation ~L147, `graph.meta` L564, page assembly L620–648)
- Modify: `skills/floorplan/assets/viewer.html` (L2 `<html lang="__FLOORPLAN_LANG__">`)
- Modify: `skills/floorplan/references/schema.md` (project row ~L12)
- Modify: `skills/floorplan/SKILL.md` (Audience section, report step)
- Create: `tests/language.test.mjs`

**Interfaces:**
- `const LANGUAGES = ['en', 'zh']`; `project.language` optional, default `'en'`; anything else fails the build with `project.language must be "en" or "zh"`.
- `graph.meta.language` mirrors it; `<html lang="<lang>">`; page title `zh` → `` `${project.name} 地图` ``; plain-language `jargonIn` check runs only when `language === 'en'`.
- `schema.md` documents `language | "en" | "zh" | no | ...` under `project`.

- [ ] Write `tests/language.test.mjs`: (a) default build → `graph.meta.language === 'en'`, HTML has `<html lang="en">`; (b) zh build → `<html lang="zh">`, title ends with `地图`; (c) `language: 'fr'` → `build.mjs` exits non-zero and names the field.
- [ ] Run `node --test tests/language.test.mjs` — expect failure.
- [ ] Implement validation, meta field, HTML lang + title replacement, plain-language gate; update `schema.md` and the SKILL.md Audience paragraph.
- [ ] Run `node --test tests/language.test.mjs`, `node --test tests/plain-language.test.mjs`, `npm test` — pass.
- [ ] Commit: `feat(build): add project.language (en default, zh) to the map`.

### Task 5: Instruct the agent to write in the map's language

**Files:**
- Modify: `skills/floorplan/SKILL.md` (new "Language" bullet under Audience; report step mentions writing the report in the user's language — already partly there at L127)
- Modify: `skills/floorplan/references/writing-descriptions.md` (new section "Writing in Chinese")
- Modify: `skills/floorplan/workflow.json` (`jobs.architecture`, `jobs.descriptions`, `jobs.update_architecture` prompts)
- Create: `tests/language-instructions.test.mjs`

**Interfaces:** none at runtime; the contract is the JSON files staying valid and the instructions naming `project.language` and Simplified Chinese.

- [ ] Write `tests/language-instructions.test.mjs`: `JSON.parse` of `workflow.json` succeeds; `architecture` + `descriptions` job prompts contain `project.language`; `SKILL.md` contains `project.language` and a "Writing in Chinese" reference; `references/writing-descriptions.md` contains a `## Writing in Chinese` section with at least three concrete style rules.
- [ ] Run the test — expect failure.
- [ ] Edit the three files: rule = if `project.language === 'zh'`, write every `project.summary`, node `label`/`summary`, file/route description, flow title, and tour step in Simplified Chinese; keep code identifiers, paths, HTTP methods and file names in their original form; use `动宾短语`-style short labels; avoid translationese; punctuation full-width where the text is Chinese only.
- [ ] Run the test and `node -e "JSON.parse(require('fs').readFileSync('skills/floorplan/workflow.json','utf8'))"` — pass.
- [ ] Commit: `docs(skill): tell the agent how to write a Chinese map`.

### Task 6: Runtime Chinese chrome (viewer + panels)

**Files:**
- Create: `skills/floorplan/assets/i18n/zh.json` (flat dictionary, English text → Chinese)
- Modify: `skills/floorplan/assets/viewer.html` (i18n placeholder, `data-i18n` attributes in the static body template L564–618, `T()` in the main script, translate dynamic strings)
- Modify: `skills/floorplan/assets/ui/{05-theme,06-blueprint,10-glossary,20-health,25-recent,30-screens,40-tour,50-cloud,60-export}.js` (wrap visible strings with `T()`)
- Modify: `skills/floorplan/scripts/build.mjs` (read `assets/i18n/zh.json`, replace a `/*__I18N__*/` placeholder before the main script)
- Create: `tests/i18n.test.mjs`

**Interfaces:**
- Page gets `<script>window.FLOORPLAN_I18N = null|{...};</script>` before the main script; viewer defines `const I18N = window.FLOORPLAN_I18N || {}; const T = (s) => (typeof I18N[s] === 'string' ? I18N[s] : s);` plus a startup pass over `[data-i18n]` (textContent), `[data-i18n-title]` (title), `[data-i18n-placeholder]` (placeholder), `[data-i18n-aria]` (aria-label).
- Panels read `window.FLOORPLAN_I18N` with the same fallback (each file gets a local `T`).
- Serve error codes shown by the Ask panel are translated via `T('error.<code>')` when present.

- [ ] Write `tests/i18n.test.mjs`: en build → `window.FLOORPLAN_I18N = null`; zh build → dictionary inlined **before** `const G = window.FLOORPLAN;`, HTML contains at least `data-i18n="Zoom in (+)"` and the zh dictionary maps it to `放大`; assert `zh.json` values are all non-empty strings and the file has ≥80 entries (a smoke floor, not a completeness proof); assert the zh page has no `__I18N__` placeholder left.
- [ ] Run — expect failure.
- [ ] Implement the dictionary (start from the strings listed in the spike: zoom controls, ask placeholder/heading, loading/checking/laying-out, search, flows, panel headings, context menu, palette hints, tour buttons, health/recent/screens/export panel labels), the viewer `T`/data-attribute pass, and panel wrapping.
- [ ] Run `node --test tests/i18n.test.mjs` plus `node --test tests/hostile-content.test.mjs tests/theme.test.mjs tests/export.test.mjs` — pass.
- [ ] Commit: `feat(viewer): translate the map chrome for zh maps via an inlined i18n dictionary`.

### Task 7: Language-aware generated text (Health, checked summary)

**Files:**
- Modify: `skills/floorplan/scripts/lib/health.mjs` (all issue `title/detail/notes/fix` template strings; `buildHealth({ ..., language })`)
- Modify: `skills/floorplan/scripts/lib/health-csharp.mjs` (same treatment)
- Modify: `skills/floorplan/scripts/build.mjs` (pass `language` to `buildHealth`)
- Modify: `tests/health.test.mjs` (new zh assertions; existing en assertions untouched)

**Interfaces:**
- `buildHealth({ graph, scan, arch, root, language = 'en' })`; local helper `const L = (en, zh) => (language === 'zh' ? zh : en);` wrapping every user-visible sentence; no change to issue structure or severities.
- The map's "what was checked" lines come from the same helper; console output of `build.mjs` stays English (developer-facing).

- [ ] Add failing zh assertions: build a fixture with a tracked `.env` (env-file kind) and a hard-coded secret (secret kind) with `arch.project.language = 'zh'`; assert every `graph.health.issues[].title` matches `/[\u4e00-\u9fff]/` and that the English build still contains the exact existing strings.
- [ ] Run `node --test tests/health.test.mjs` — expect failure on the zh assertions only.
- [ ] Wrap all templates in `health.mjs`/`health-csharp.mjs` with `L(en, zh)`; thread `language` through; pass it from `build.mjs`.
- [ ] Run `node --test tests/health.test.mjs tests/health-checked.test.mjs` and `npm test` — pass.
- [ ] Commit: `feat(health): write health findings in the map's language`.

### Task 8: Rollout — install, sync, rebuild this repo's map in Chinese

**Files:**
- Modify: `floorplan/architecture.json` (`project.language: "zh"`, translate labels/summaries/flows/tour/annotations)
- Modify: `floorplan/descriptions/*.json` (translate every `name`/`description`, keys unchanged)
- Modify: `CHECKSUMS.txt` (via `tools/checksums.mjs`)
- Remove: `dsh/floorplan-ask-v2/` (spike; untracked), `~/.floorplan-ask/endpoint-v2.json`, `~/.floorplan-ask/plugin-v2.log`
- Read first: `tools/checksums.mjs` usage, then run it.

- [ ] Run `npm test` one more time on the finished skill (all 56 files + new ones).
- [ ] Sync the skill payload: `rsync -a --delete skills/floorplan/ "$DSH_HOME/skills/floorplan/"` (needs the workspace-write approval for `$DSH_HOME`; verify with `diff -rq`).
- [ ] Install the plugin: `plugin_manager({ action: 'install_bundle', target: '<abs>/dsh/floorplan-ask' })`; expect `application: "applied"`. Remove the two spike bundles (`@local/floorplan-ask`, `@local/floorplan-ask-v2`) and tell the user DSH Desktop needs one restart for host-plugin code to reload (session spike finding).
- [ ] Verify end-to-end with the spike's proven path: after install (new id or restart), `GET <url>/api/floorplan-ask/health` with the token from `~/.floorplan-ask/endpoint.json` → `{ ok: true, provider, model }`; `POST .../ask` with a Chinese question → Chinese answer.
- [ ] Translate this repo's map: set `floorplan/architecture.json` `project.language: "zh"`, rewrite `project.summary`, node labels/summaries, flows, tour, annotations in Simplified Chinese; rewrite all 14 `floorplan/descriptions/*.json` (125 file/route entries) in Chinese keeping keys exact.
- [ ] `node "$DSH_HOME/skills/floorplan/scripts/build.mjs" . --json` → descriptions 100%, 0 unassigned; then `recent.mjs` → write `floorplan/recent-work.json` → rebuild; then `open.mjs` and verify the served page: Chinese chrome, Chinese cards, Chinese health text, Ask shows DSH.
- [ ] Regenerate `CHECKSUMS.txt` with `node tools/checksums.mjs` (read the script's expected args first); commit `feat: DSH Ask engine + Chinese maps`.
- [ ] Report to the user in Chinese: what changed, how to use (`/floorplan` then Ask), the DSH-restart note, how to uninstall/rollback, and the current map URL.

## Self-Review

- [ ] Spec coverage: Ask-by-DSH (Tasks 1–3), Chinese content (Tasks 4–5), Chinese chrome (Task 6), Chinese generated text (Task 7), rollout + this repo's map (Task 8).
- [ ] Placeholder scan: no "TBD"/"similar to Task N" steps; every step names a file, command, or assertion.
- [ ] Type/signature consistency: `askModel({ llm, route, question, system, timeoutMs })` in Task 1 == what `createHandler` calls; `readDshEndpoint()` / `runDshAgent` names in Task 3 match the tests written there; `buildHealth({ ..., language })` in Task 7 matches the call-site edit listed in the same task.
- [ ] Review Focus item → test mapping: (1) Task 1 test; (2) Task 3 second test + untouched `ask.test.mjs`; (3) Task 1 + Task 3 tests; (4) Task 4 tests + existing suite; (5) Task 4/6/7 tests; (6) Task 6 command list incl. hostile-content; (7) Task 4/6 language tests re-run after refresh if a refresh fixture exists (add one in Task 4 if needed); (8) Task 8 checklist.
- [ ] Size check: single subsystem (skill payload + one small DSH plugin) — one plan is right.

## Execution handoff

Plan saved to `docs/superpowers/plans/2026-11-26-dsh-ask-zh-map.md`. After review, choose how to execute:

1. **Subagent-driven (recommended)** — dispatch a fresh subagent per task, review each task's diff before the next, fastest feedback, keeps this session's context clean.
2. **Native (inline)** — implement task-by-task in this session, then a fresh reviewer pass over the whole branch.

Which one?
