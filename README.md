# LibreChat (Dopame OS Port)

Port of [LibreChat-AI/LibreChat](https://github.com/LibreChat-AI/LibreChat) (`v0.8.9`, commit `d4e85d2205`, MIT License) to Dopame OS (`acdev 1.2.3`, Bun `1.4.5`, Linux `x86_64`).

## Summary of Changes

- **Packaging & Config (`acde.config.jsonc`, `scripts/acde-build.mjs`)**:
  - Configured `acde.config.jsonc` (`id: "librechat"`, `framework: "script"`, `heapMb: 2048`, `multiple: true`, `icon: "client/public/assets/icon-192x192.png"`, `backend: { entry: "acde-backend/server.ts", port: 3080, lifetime: "app", files: ["acde-backend/bin"] }`, and 5 Dopame supervisor `actions`).
  - Pinned `@acde/api` to the bundled `acdev 1.2.3` SDK (`file:./.acde-sdk`, synced via `acdev sdk update`) with `bunfig.toml` (`linker = "hoisted"`) and `bun.lock` for deterministic `bun install --frozen-lockfile` on Linux.
  - Split backend bundling: thin `acde-backend/server.ts` entry (~3.7 MB, instant startup) lazily loads pre-bundled minified CJS `librechat-api.cjs` after secrets, Meilisearch, and MongoDB are ready; replaced native `sharp` and optional `@livekit/rtc-node` with pure-JS compatibility stubs (`acde-backend/stubs/`) so zero platform-specific `.node` binaries are required.
- **Zero-Config Secrets, Auth & Same-Origin `http://acde.local` (`acde-backend/secrets.ts`, `packages/api/src/oauth/csrf.ts`, `packages/api/src/auth/hashing.ts`, `packages/api/src/utils/ports.ts`)**:
  - Auto-generates `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CREDS_KEY` (64 hex), `CREDS_IV` (32 hex), `MEILI_MASTER_KEY`, and `SESSION_SECRET` atomically (`tmp + rename`, mode `0600`) in `ACDE_APP_DATA/config.json` on first boot (zero hardcoded secrets).
  - Under `ACDE_APP_ID`: sets `DOMAIN_CLIENT=http://acde.local`, `DOMAIN_SERVER=http://acde.local`, `cookie.secure: false`, `SameSite=Lax`, disables HSTS/CSP/compression (preventing SSE buffering), redirects writable `uploads`/`images` to `ACDE_APP_DATA`, disables file logging into read-only `.acde/`, bypasses `hash-worker.cjs` (`require.resolve`) in favor of in-process `bcryptjs`, and normalizes AF_UNIX `req.ip` fallback for `express-rate-limit` v8.
- **Built-in Offline OpenAI-Compatible Local Model Server (`packages/api/src/dopame/mockOpenAI.ts`)**:
  - Auto-creates `ACDE_APP_DATA/librechat.yaml` on first boot with a ready-to-use **`Dopame Local`** OpenAI-compatible endpoint (`dopame-demo-chat`, `dopame-demo-coder`, `dopame-demo-writer`) intercepted in-process (works 100% offline with progressive SSE streaming, title generation, and preset system-instruction adherence, without breaking `acde-listen.js` AF_UNIX sockets or interfering with real OpenAI/Anthropic/Google/custom endpoints).
- **Bundled Meilisearch (`acde-backend/meilisearch.ts`)**:
  - Bundles Linux `x86_64` Meilisearch `v1.35.1` (downloaded & SHA-256 verified at build time), copies/chmods `+x` into `ACDE_APP_DATA/bin/meilisearch` at runtime, resolves NixOS `ld-linux-x86-64.so.2` and shared library paths from `/proc/self/maps` when `/lib64/ld-linux-x86-64.so.2` is absent, binds an ephemeral free port on `127.0.0.1:<port>` with DB in `ACDE_APP_DATA/meili`, waits for authenticated readiness, initializes `convos` and `messages` indexes with `filterableAttributes: ['user']`, and shuts down cleanly within 1.5s on `SIGTERM`/`SIGINT` so LMDB never locks across restarts. Includes an instant in-process Meilisearch HTTP API fallback on non-Linux dev hosts or if binary spawn fails.
- **External MongoDB (现场安装) & Graceful Offline UI (`acde-backend/mongo.ts`, `acde-backend/server.ts`)**:
  - MongoDB is **not** bundled (SSPL license). On Linux, automatically probes `/tmp/mongodb-27017.sock` (AF_UNIX preferred) and falls back to `mongodb://127.0.0.1:27017/LibreChat` (or any URI set via `MONGO_URI` or saved via the UI reconnect dialog).
  - When MongoDB is not running, the backend still starts cleanly, serves the UI, exposes unauthenticated `GET /api/dopame/health` and `POST /api/dopame/mongo-reconnect`, and retries every 5s in the background instead of crashing.
- **Dopame OS (`libacde`) Frontend Compatibility & Bonus Features (`client/`)**:
  - Removed `VitePWA`/Service Worker registration and hidden audio iframe; built `client/` as a self-contained classic IIFE bundle (`base: '/'`, `format: 'iife'`, `cssCodeSplit: false`, `<script defer src="/assets/index.*.js">`) so it loads identically across Linux, macOS, and Windows `acdev 1.2.3` without ESM local-file resolution issues while supporting dynamic `import('acde:actions')`.
  - Installed `libacde` compatibility shims (`client/index.html`, `client/src/dopame/shims.ts`, `client/src/main.jsx`, `client/src/utils/ttscache.ts`, `client/src/utils/map.ts`): unified receiver-checked `Node.prototype` + subclass (`Document.prototype`, `Element.prototype`, etc.) `nodeType`/`nodeName` getter fixing both DOMPurify and Ariakit portals, `axios` `fetch` adapter (`['fetch', 'xhr']`) + same-origin XHR `withCredentials` defaulting for `HttpOnly` cookies on `http://acde.local`, `performance.measure` try/catch guard, `typeof crypto.subtle?.digest` guard for Dopame ISO, and root-relative `/assets/*` paths.
  - Added semantic accessibility labels/roles/live status (`+10`), 5 callable supervisor actions (`+15`), 4 non-duplicate Dopame Studio productivity features (`+20`), and an interactive MongoDB-offline setup & reconnect banner (`DopameHealthBanner.tsx`).

## External Service Requirement: MongoDB (现场安装)

LibreChat requires MongoDB (`>= 6.0`, tested with `7.0` / `8.0`, standalone mode is sufficient — no replica set required).

On Linux / Dopame OS, start MongoDB locally using either the default Unix socket or TCP loopback:

```bash
# Example (standalone local MongoDB, listening on 127.0.0.1:27017 and /tmp/mongodb-27017.sock)
mongod --dbpath /var/lib/mongodb --bind_ip 127.0.0.1 --port 27017
```

LibreChat automatically detects `/tmp/mongodb-27017.sock` first, then `mongodb://127.0.0.1:27017/LibreChat`. Before initial setup completes, you can also click **Configure URI** in the in-app MongoDB status banner, enter a custom `mongodb://...` URI, and click **Save & Connect** (or click **Retry Connection** after starting `mongod`). Once LibreChat has initialized with a MongoDB URI, rebinding to a different URI over HTTP is blocked (`403`) — update `MONGO_URI` or `ACDE_APP_DATA/config.json` and restart LibreChat to change it.

## Core Feature Verification Steps

1. **Sign Up & Sign In (注册登录)**:
   - Open LibreChat (`http://acde.local`), register a new local email/password account, and sign in.
   - Reload the window and confirm the session persists (cookie `SameSite=Lax`, no `Secure` flag over HTTP) and authenticated API calls succeed.
2. **Select Model & Stream Reply (选模型发消息，回复流式出现)**:
   - Select **`Dopame Local`** -> `dopame-demo-chat` (or `dopame-demo-coder` / `dopame-demo-writer`), or configure any real OpenAI-compatible API key in `ACDE_APP_DATA/librechat.yaml`.
   - Send a prompt and confirm assistant tokens stream progressively via SSE into the conversation view.
3. **Search Previous Conversations (搜索找到之前的会话)**:
   - Send a message containing a distinct keyword (e.g. `quantum-pineapple`), start a new chat, then use the sidebar search box to search `quantum-pineapple`.
   - Confirm Meilisearch finds and opens the previous conversation.
4. **Create & Chat with a Preset (新建一个预设并用它对话)**:
   - Configure custom model parameters / system instructions, click **Save As Preset**, give it a title (e.g. `Concise Reviewer`), and save.
   - Select the saved preset, start a conversation with it, and confirm the streamed response reflects the preset's system instruction.
5. **Cold-Restart Persistence**:
   - Close the app window completely (`acdev stop`), reopen it, and confirm your account, conversations, Meilisearch search results, and saved presets remain intact.

## Bonus Features & Verification (+45 pts)

### 1. AI Supervisor Operability — 总管能操作 (+10)
All 4 core flows expose explicit semantic roles, accessible names, and text status in `acdev inspect` (zero pixel coordinates, no `opacity: 0` hiding interactive actions):
- **Auth (`LoginForm.tsx`, `Registration.tsx`)**: Labeled form fields + visible `role="status"` loading feedback (`Signing in...` / `Creating account...`).
- **Model Selector (`ModelSelector.tsx`, `CustomMenu.tsx`)**: Dynamic trigger label including active model (`Select a model: <model>` / `模型选择: <model>`) and labeled combobox search input.
- **Chat Header & Streaming Status (`DopameHeaderControls.tsx`)**: Live `role="status"` pill (`Ready` -> `Streaming response...` -> `Response complete` + active preset title).
- **Presets (`PresetItems.tsx`, `SaveAsPresetDialog.tsx`)**: Always-reachable Pin/Edit/Delete icon buttons (`sm:opacity-65`) with preset-specific `aria-label`s, plus accessible Custom Instructions and Temperature inputs inside Save As Preset.
- **Search (`SearchBar.tsx`, `Search.tsx`, `SearchButtons.tsx`)**: `role="searchbox"` sidebar input, visible `Searching conversations...` status, and titled `Go to conversation: <title>` buttons.

### 2. AI Supervisor Callable Actions — 总管能调用 (+15)
Declared in `acde.config.jsonc` (`actions`) and registered via runtime-computed `acde:actions` dynamic import in `client/src/dopame/actions.ts` (`DopameActionsBridge.tsx`):

| Action | Description | Risk / Mode |
| --- | --- | --- |
| `send_chat_message` | Send a prompt to a selected/default model (auto-resolving custom `endpointType`), stream SSE reply, and return `{ conversationId, messageId, endpoint, model, reply, latencyMs }`. | Non-destructive, `longRunning` |
| `search_conversations` | Search previous conversations & messages via Meilisearch/conversation search and return `{ query, total, results }`. | `readOnly` |
| `create_and_apply_preset` | Create and persist a LibreChat preset (validating persisted `presetId`) and optionally apply it in the active chat UI. | Non-destructive |
| `list_presets_and_models` | Discover default endpoint/model, full model catalog, and saved user presets. | `readOnly` |
| `export_redacted_conversation` | Export a conversation as PII-redacted Markdown with per-category counts. | `readOnly` |

### 3. Four New Non-Duplicate Features — 新增实用功能 (+20, +5 each)
Click **`Studio`** (`Open Dopame Studio tools`) in the chat header to open the **Dopame Studio Tools** modal (plus an `Open Link` tab for pasting `/c/<id>` or `/share/<id>` routes inside Dopame's frameless desktop window):

1. **Safe Redacted Export (`client/src/dopame/redaction.ts`)**: Locally scrubs Emails, API Keys/Tokens, Phone Numbers, IPv4 Addresses, Cards/IDs, and custom comma-separated sensitive terms before Copy or `.md` download, displaying live per-category redaction counters and redacted Markdown preview.
2. **Structured Handoff Brief & Persistent Action Checklist (`client/src/dopame/handoff.ts`)**: Deterministically extracts user goals, takeaways, code blocks, and TODO/action items into a per-conversation persistent checklist (`localStorage`), lets you check/add/remove items, copy Markdown, or click **Start Fresh Chat with Handoff** to pre-fill a new chat composer.
3. **Message Revision & Response Diff Viewer (`client/src/dopame/diff.ts`)**: Automatically detects edited/regenerated sibling message revisions (and compares any two messages in the thread) with exact word/line LCS diffing, added/removed word counts, similarity %, and Unified vs. Split views.
4. **Prompt A/B Assertion Evaluation Bench (`client/src/dopame/evalBench.ts`)**: Lets you build persistent multi-case prompt test suites (`localStorage`), load settings from any saved preset, run live streaming evaluations against `Dopame Local` or any configured model with `mustContain` / `mustNotContain` / `minWords` assertions, and view/export a latency-ms PASS/FAIL Scorecard table.

## Local Build & Test

```bash
bun install --frozen-lockfile
bun test client/src/dopame/__tests__/dopame.spec.ts
bun test tests/meilisearch-nixos.spec.ts
acdev check --platform linux
acdev build
acdev dev
acdev test
```

## AI Tools Disclosure

- **Tools used**: Antigravity (Google Gemini) + Codex CLI (`gpt-6.2-astra`) + official `acdev` skill.
- **Scope**: Upstream repository audit, Dopame OS backend/auth/Meilisearch/MongoDB/mock-LLM packaging & adaptation, `libacde` frontend compatibility shims, semantic accessibility & bonus tooling, and E2E test authoring; verified locally and via `ubuntu-24.04` GitHub Actions CI.

## License

Upstream MIT License preserved intact in [LICENSE](./LICENSE). Original project by [LibreChat-AI/LibreChat](https://github.com/LibreChat-AI/LibreChat) authors. All Dopame OS port modifications are released under the MIT License.
