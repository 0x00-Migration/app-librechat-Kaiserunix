# LibreChat (Dopame OS Port)

Port of [LibreChat-AI/LibreChat](https://github.com/LibreChat-AI/LibreChat) (`v0.8.9`, commit `d4e85d2205`, MIT License) to Dopame OS (`acdev 0.1.3`, Bun `1.4.5`, Linux `x86_64`).

## Summary of Changes

- **Packaging & Config (`acde.config.jsonc`, `scripts/acde-build.mjs`)**:
  - Configured `acde.config.jsonc` (`id: "librechat"`, `framework: "script"`, `heapMb: 2048`, `multiple: true`, `icon: "client/public/assets/icon-192x192.png"`, `backend: { entry: "acde-backend/server.ts", port: 3080, files: [...] }`, and 5 Dopame supervisor `actions`).
  - Kept `@acde/api` pinned to the official HTTPS tarball URL (`https://pkgs.dopame.ai/acdev/0.1.3/acde-api-0.1.3.tar.gz`) with `bunfig.toml` (`linker = "hoisted"`) and `bun.lock` for deterministic `bun install --frozen-lockfile` on Linux.
  - Split backend bundling: thin `acde-backend/server.ts` entry (~3.7 MB, instant startup) lazily loads pre-bundled minified CJS `librechat-api.cjs` after secrets, Meilisearch, and MongoDB are ready; replaced native `sharp` and optional `@livekit/rtc-node` with pure-JS compatibility stubs (`acde-backend/stubs/`) so zero platform-specific `.node` binaries are required.
- **Zero-Config Secrets, Auth & Same-Origin `http://acde.local` (`acde-backend/secrets.ts`, `packages/api/src/oauth/csrf.ts`, `packages/api/src/auth/hashing.ts`, `packages/api/src/utils/ports.ts`)**:
  - Auto-generates `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CREDS_KEY` (64 hex), `CREDS_IV` (32 hex), `MEILI_MASTER_KEY`, and `SESSION_SECRET` atomically (`tmp + rename`, mode `0600`) in `ACDE_APP_DATA/config.json` on first boot (zero hardcoded secrets).
  - Under `ACDE_APP_ID`: sets `DOMAIN_CLIENT=http://acde.local`, `DOMAIN_SERVER=http://acde.local`, `cookie.secure: false`, `SameSite=Lax`, disables HSTS/CSP/compression (preventing SSE buffering), redirects writable `uploads`/`images` to `ACDE_APP_DATA`, disables file logging into read-only `.acde/`, bypasses `hash-worker.cjs` (`require.resolve`) in favor of in-process `bcryptjs`, and normalizes AF_UNIX `req.ip` fallback for `express-rate-limit` v8.
- **Built-in Offline OpenAI-Compatible Local Model Server (`packages/api/src/dopame/mockOpenAI.ts`)**:
  - Auto-creates `ACDE_APP_DATA/librechat.yaml` on first boot with a ready-to-use **`Dopame Local`** OpenAI-compatible endpoint (`dopame-demo-chat`, `dopame-demo-coder`, `dopame-demo-writer`) intercepted in-process (works 100% offline with progressive SSE streaming, title generation, and preset system-instruction adherence, without breaking `acde-listen.js` AF_UNIX sockets or interfering with real OpenAI/Anthropic/Google/custom endpoints).
- **Bundled Meilisearch (`acde-backend/meilisearch.ts`)**:
  - Bundles Linux `x86_64` Meilisearch `v1.35.1` (downloaded & SHA-256 verified at build time), copies/chmods `+x` into `ACDE_APP_DATA/bin/meilisearch` at runtime, binds an ephemeral free port on `127.0.0.1:<port>` with DB in `ACDE_APP_DATA/meili`, waits for authenticated readiness, initializes `convos` and `messages` indexes with `filterableAttributes: ['user']`, and shuts down cleanly within 1.5s on `SIGTERM`/`SIGINT` so LMDB never locks across restarts. Includes an in-process Meilisearch HTTP API fallback on non-Linux dev hosts.
- **External MongoDB (现场安装) & Graceful Offline UI (`acde-backend/mongo.ts`, `acde-backend/server.ts`)**:
  - MongoDB is **not** bundled (SSPL license). On Linux, automatically probes `/tmp/mongodb-27017.sock` (AF_UNIX preferred) and falls back to `mongodb://127.0.0.1:27017/LibreChat` (or any URI set via `MONGO_URI` or saved via the UI reconnect dialog).
  - When MongoDB is not running, the backend still starts cleanly, serves the UI, exposes unauthenticated `GET /api/dopame/health` and `POST /api/dopame/mongo-reconnect`, and retries every 5s in the background instead of crashing.
- **Dopame OS (`libacde`) Frontend Compatibility & Bonus Features (`client/`)**:
  - Stripped `VitePWA`/Service Worker registration, added `Node.prototype` DOMPurify & `performance.measure` shims, guarded `SharedArrayBuffer`, added semantic accessibility labels/status for AI supervisor operation, wired 5 callable actions, and added 4 Dopame-native productivity tools in the Dopame Studio modal.

## External Service Requirement: MongoDB (现场安装)

LibreChat requires MongoDB (`>= 6.0`, tested with `7.0` / `8.0`, standalone mode is sufficient — no replica set required).

On Linux / Dopame OS, start MongoDB locally using either the default Unix socket or TCP loopback:

```bash
# Example (standalone local MongoDB, listening on 127.0.0.1:27017 and /tmp/mongodb-27017.sock)
mongod --dbpath /var/lib/mongodb --bind_ip 127.0.0.1 --port 27017
```

LibreChat automatically detects `/tmp/mongodb-27017.sock` first, then `mongodb://127.0.0.1:27017/LibreChat`. You can also enter a custom `mongodb://...` URI directly in the in-app MongoDB status banner and click **Reconnect**.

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

## Local Build & Test

```bash
bun install --frozen-lockfile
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
