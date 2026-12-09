import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { ensureLibreChatYaml, getAppDataDir, loadOrCreateConfig } from './secrets';
import { MeilisearchManager } from './meilisearch';
import { MongoConnectionManager } from './mongo';
import { dopameMockOpenAIFetch, isDopameMockBaseURL } from '../packages/api/src/dopame/mockOpenAI';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MODELS = ['dopame-demo-chat', 'dopame-demo-coder', 'dopame-demo-writer'];
const MOCK_ENDPOINT_NAME = 'Dopame Local';
const INITIAL_BOOT_WAIT_MS = 20000;

type ManagedLibreChatApp = Express & {
  startManagedServer?: (server: http.Server) => Promise<Express>;
  isMongoConnected?: () => boolean;
  reconnectMongo?: (uriOverride?: string) => Promise<void>;
};

function installMockOpenAIFetchInterceptor(): void {
  const g = globalThis as typeof globalThis & { __dopameMockFetchInstalled?: boolean };
  if (g.__dopameMockFetchInstalled) return;
  g.__dopameMockFetchInstalled = true;

  const origFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (isDopameMockBaseURL(urlStr)) {
      return dopameMockOpenAIFetch(input, init);
    }
    return origFetch(input, init);
  }) as typeof globalThis.fetch;
}

function resolveWebDistDir(): string {
  const candidates = [
    process.env.ACDE_WEB_DIST ? path.resolve(process.env.ACDE_WEB_DIST) : null,
    // Built package layout (acdev 1.2.3+): .acde/backend/acde-backend/server.js -> .acde/web
    path.resolve(CURRENT_DIR, '..', '..', 'web'),
    // Built package layout (acdev 0.1.3): .acde/backend/server.js -> .acde/web
    path.resolve(CURRENT_DIR, '..', 'web'),
    // Source/dev layouts
    path.resolve(CURRENT_DIR, '..', 'dist'),
    path.resolve(CURRENT_DIR, '..', 'client', 'dist'),
    path.resolve(process.cwd(), 'dist'),
    path.resolve(process.cwd(), 'client', 'dist'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'index.html'))) {
        return dir;
      }
    } catch {
      // Keep searching
    }
  }
  return candidates[0] ?? path.resolve(CURRENT_DIR, '..', 'web');
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT) || 3080;
  const dataDir = getAppDataDir();
  const webDistDir = resolveWebDistDir();

  // 1. Atomically load or create all required runtime secrets BEFORE importing LibreChat.
  const cfg = loadOrCreateConfig(dataDir);
  const yamlPath = ensureLibreChatYaml(dataDir);

  // 2. Populate environment variables read at module-load time by LibreChat modules.
  process.env.ACDE_MANAGED_BOOT = 'true';
  process.env.ACDE_WEB_DIST = webDistDir;
  process.env.PORT = String(port);
  process.env.HOST = '127.0.0.1';
  process.env.JWT_SECRET = cfg.JWT_SECRET;
  process.env.JWT_REFRESH_SECRET = cfg.JWT_REFRESH_SECRET;
  process.env.CREDS_KEY = cfg.CREDS_KEY;
  process.env.CREDS_IV = cfg.CREDS_IV;
  process.env.MEILI_MASTER_KEY = cfg.MEILI_MASTER_KEY;
  process.env.SESSION_SECRET = cfg.SESSION_SECRET;
  process.env.CONFIG_PATH = process.env.CONFIG_PATH || yamlPath;
  process.env.LIBRECHAT_TEMP_CREDENTIALS_PATH = path.join(dataDir, '.env.temp');

  // Dopame OS serves app pages over plain HTTP at http://acde.local with NODE_ENV=production.
  process.env.DOMAIN_CLIENT = process.env.DOMAIN_CLIENT || 'http://acde.local';
  process.env.DOMAIN_SERVER = process.env.DOMAIN_SERVER || 'http://acde.local';
  process.env.SESSION_COOKIE_SECURE = process.env.SESSION_COOKIE_SECURE || 'false';
  process.env.HSTS_ENABLED = 'false';
  process.env.CSP_ENABLED = 'false';
  process.env.DISABLE_COMPRESSION = 'true'; // Avoid gzip buffering SSE chunks
  process.env.LOG_TO_FILE = 'false'; // Never write logs into read-only .acde/
  process.env.DEBUG_LOGGING = 'false';
  process.env.NO_INDEX = 'true';

  // Local auth & zero-config UX defaults for clean-room review
  process.env.ALLOW_REGISTRATION = process.env.ALLOW_REGISTRATION || 'true';
  process.env.ALLOW_EMAIL_LOGIN = process.env.ALLOW_EMAIL_LOGIN || 'true';
  process.env.ALLOW_UNVERIFIED_EMAIL_LOGIN = process.env.ALLOW_UNVERIFIED_EMAIL_LOGIN || 'true';
  process.env.ALLOW_SOCIAL_LOGIN = process.env.ALLOW_SOCIAL_LOGIN || 'false';
  process.env.ALLOW_PASSWORD_RESET = process.env.ALLOW_PASSWORD_RESET || 'false';
  process.env.BAN_VIOLATIONS = process.env.BAN_VIOLATIONS || 'false';
  process.env.SEARCH = 'true';
  process.env.MEILI_NO_ANALYTICS = 'true';
  process.env.AGENT_TRIGGERS_SELF_URL = `http://127.0.0.1:${port}`;
  process.env.SCHEDULES_SINGLE_PROCESS = process.env.SCHEDULES_SINGLE_PROCESS || 'true';
  process.env.CONTINUE_ON_UNCAUGHT_EXCEPTION = 'true';

  // Ensure standard writable dirs exist under ACDE_APP_DATA
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'images'), { recursive: true });

  // 3. Install belt-and-suspenders local mock OpenAI fetch interceptor, signal handlers,
  //    and manager instances BEFORE binding HTTP so early SIGTERM stops Meilisearch cleanly.
  installMockOpenAIFetchInterceptor();
  const meili = new MeilisearchManager();
  const mongo = new MongoConnectionManager(dataDir, cfg.mongoUri);

  let httpServer: http.Server | null = null;
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[dopame] Received ${signal}, stopping Meilisearch and HTTP server...`);
    await meili.stopChild().catch(() => undefined);
    try {
      httpServer?.close();
    } catch {
      // Ignore
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  let librechatApp: ManagedLibreChatApp | null = null;
  let librechatBootError: string | null = null;
  let bootPromise: Promise<boolean> | null = null;
  let initialBootPromise: Promise<boolean> | null = null;
  let meiliReadyPromise: Promise<unknown> | null = null;

  const getHealthPayload = () => {
    const mStatus = mongo.getStatus();
    const liveMongoConnected = librechatApp
      ? (librechatApp.isMongoConnected?.() ?? mStatus.connected)
      : mStatus.connected;
    return {
      ok: true,
      ready: Boolean(librechatApp) && liveMongoConnected,
      bootError: librechatBootError,
      mongo: {
        ...mStatus,
        connected: liveMongoConnected,
      },
      meilisearch: meili.getStatus(),
      mockModel: {
        enabled: true,
        endpoint: MOCK_ENDPOINT_NAME,
        models: MOCK_MODELS,
      },
    };
  };

  class MongoRebindForbiddenError extends Error {
    constructor() {
      super(
        'Changing the MongoDB URI over HTTP is disabled after initial setup. Update MONGO_URI or ACDE_APP_DATA/config.json and restart LibreChat.',
      );
      this.name = 'MongoRebindForbiddenError';
    }
  }

  const bootLibreChat = async (overrideUri?: string): Promise<boolean> => {
    while (bootPromise) {
      await bootPromise;
      if (librechatApp && !overrideUri && librechatApp.isMongoConnected?.() !== false) {
        return true;
      }
    }
    if (
      overrideUri &&
      (Boolean(librechatApp) || Boolean(mongo.getSavedUri())) &&
      !mongo.matchesConfiguredUri(overrideUri)
    ) {
      throw new MongoRebindForbiddenError();
    }
    if (librechatApp && !overrideUri && librechatApp.isMongoConnected?.() !== false) {
      return true;
    }

    const run = async (): Promise<boolean> => {
      if (meiliReadyPromise) {
        try {
          await meiliReadyPromise;
        } catch (err) {
          console.warn('[dopame] Meilisearch initialization rejected; continuing boot:', err);
          meiliReadyPromise = null;
        }
      }

      const mStatus = await mongo.discover(overrideUri);
      if (!mStatus.connected) {
        librechatBootError = mStatus.error;
        return false;
      }

      if (librechatApp) {
        try {
          if (overrideUri || librechatApp.isMongoConnected?.() === false) {
            await librechatApp.reconnectMongo?.(mongo.getActiveRawUri() || overrideUri);
          }
          librechatBootError = null;
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          librechatBootError = msg;
          console.error('[dopame] Failed to reconnect MongoDB on mounted LibreChat:', err);
          return false;
        }
      }

      try {
        // Load pre-bundled minified CJS LibreChat API bundle at runtime so:
        // 1) .acde/backend/server.js stays <4 MB and starts listening in <200ms (zero 84MB ESM parse stall),
        // 2) process.env (secrets, MEILI_HOST, MONGO_URI, paths) is fully configured BEFORE any LibreChat module loads.
        const apiCandidates = [
          path.resolve(CURRENT_DIR, 'bin', 'librechat-api.cjs'),
          path.resolve(CURRENT_DIR, 'acde-backend', 'bin', 'librechat-api.cjs'),
          path.resolve(webDistDir, '_acde_bin', 'librechat-api.cjs'),
          path.resolve(process.cwd(), 'acde-backend', 'bin', 'librechat-api.cjs'),
          path.resolve(CURRENT_DIR, '..', 'api', 'server', 'index.js'),
        ];
        const apiEntry = apiCandidates.find((p) => fs.existsSync(p));
        if (!apiEntry) {
          throw new Error(`LibreChat API bundle not found. Checked: ${apiCandidates.join(', ')}`);
        }
        const runtimeRequire = createRequire(import.meta.url);
        const mod = runtimeRequire(apiEntry) as
          | ManagedLibreChatApp
          | { default?: ManagedLibreChatApp };
        const lcApp = ('default' in mod && mod.default ? mod.default : mod) as ManagedLibreChatApp;
        if (typeof lcApp.startManagedServer !== 'function') {
          throw new Error(`${apiEntry} does not expose startManagedServer`);
        }
        await lcApp.startManagedServer(httpServer!);
        librechatApp = lcApp;
        librechatBootError = null;
        console.log(`[dopame] LibreChat backend initialized and mounted (${path.basename(apiEntry)}).`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        librechatBootError = msg;
        console.error('[dopame] Failed to initialize LibreChat backend:', err);
        return false;
      }
    };

    const p = run().finally(() => {
      if (bootPromise === p) {
        bootPromise = null;
      }
    });
    bootPromise = p;
    return p;
  };

  // 4. Start outer Express host IMMEDIATELY so http://acde.local never hangs or crashes when MongoDB is offline.
  const hostApp = express();
  hostApp.disable('x-powered-by');
  hostApp.set('trust proxy', 1);

  // AF_UNIX sockets may leave req.ip undefined; normalize early for express-rate-limit v8.
  hostApp.use((req, _res, next) => {
    if (!req.ip) {
      Object.defineProperty(req, 'ip', {
        value: '127.0.0.1',
        configurable: true,
        enumerable: true,
      });
    }
    next();
  });

  // Unauthenticated Dopame health & MongoDB reconnect endpoints (always available)
  hostApp.get('/api/dopame/health', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json(getHealthPayload());
  });

  hostApp.post('/api/dopame/mongo-reconnect', express.json({ limit: '64kb' }), async (req: Request, res: Response) => {
    const requestedUri = typeof req.body?.uri === 'string' ? req.body.uri.trim() : '';
    const isInitialized = Boolean(librechatApp) || Boolean(mongo.getSavedUri());
    if (requestedUri && isInitialized && !mongo.matchesConfiguredUri(requestedUri)) {
      res.set('Cache-Control', 'no-store');
      res.status(403).json({
        ...getHealthPayload(),
        error:
          'Changing the MongoDB URI over HTTP is disabled after initial setup. Update MONGO_URI or ACDE_APP_DATA/config.json and restart LibreChat.',
      });
      return;
    }
    const effectiveOverride = !isInitialized && requestedUri ? requestedUri : undefined;
    try {
      const connected = await bootLibreChat(effectiveOverride);
      res.set('Cache-Control', 'no-store');
      res.status(connected ? 200 : 503).json(getHealthPayload());
    } catch (err) {
      if (err instanceof MongoRebindForbiddenError) {
        res.set('Cache-Control', 'no-store');
        res.status(403).json({
          ...getHealthPayload(),
          error: err.message,
        });
        return;
      }
      throw err;
    }
  });

  hostApp.get('/health', (_req: Request, res: Response) => res.status(200).send('OK'));
  hostApp.get('/livez', (_req: Request, res: Response) => res.status(200).send('OK'));

  // Never serve internal packaged backend bundles or binaries over HTTP.
  hostApp.use('/_acde_bin', (_req: Request, res: Response) => {
    res.status(404).end();
  });

  // On a cold start the page's first /api/auth/refresh arrives before LibreChat is mounted;
  // a 503 there drops a still-valid refreshToken session to /login. Hold only that request until
  // the initial MongoDB discovery + mount settles, so /api/config and the offline UI stay instant
  // (later offline retries keep answering 503 fast).
  hostApp.post('/api/auth/refresh', async (_req: Request, _res: Response, next: NextFunction) => {
    if (!librechatApp && initialBootPromise) {
      await Promise.race([
        initialBootPromise.catch(() => false),
        new Promise((resolve) => setTimeout(resolve, INITIAL_BOOT_WAIT_MS)),
      ]);
    }
    next();
  });

  // Delegate to mounted full LibreChat app once initialized
  hostApp.use((req, res, next) => {
    if (librechatApp) {
      return librechatApp(req, res, next);
    }
    return next();
  });

  // Graceful offline fallbacks when MongoDB is not running yet
  hostApp.get('/api/config', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      appTitle: 'LibreChat',
      serverDomain: 'http://acde.local',
      emailLoginEnabled: true,
      registrationEnabled: true,
      socialLoginEnabled: false,
      emailEnabled: false,
      passwordResetEnabled: false,
      dopameMongoOffline: true,
      mongo: mongo.getStatus(),
    });
  });

  hostApp.get('/api/banner', (_req: Request, res: Response) => {
    res.status(200).json(null);
  });

  hostApp.use('/api', (_req: Request, res: Response) => {
    res.status(503).json({
      code: 'MONGO_UNAVAILABLE',
      error:
        'MongoDB is not running or unreachable. Start MongoDB (e.g. mongod on /tmp/mongodb-27017.sock or 127.0.0.1:27017) and retry.',
      ...getHealthPayload(),
    });
  });

  if (fs.existsSync(webDistDir)) {
    hostApp.use(express.static(webDistDir, { index: false }));
  }

  hostApp.use((_req: Request, res: Response) => {
    const indexFile = path.join(webDistDir, 'index.html');
    if (fs.existsSync(indexFile)) {
      res.type('html').send(fs.readFileSync(indexFile, 'utf8'));
    } else {
      res
        .status(503)
        .type('html')
        .send(
          '<!doctype html><html><body><h1>LibreChat (Dopame OS)</h1><p>Frontend assets missing or MongoDB offline. Check /api/dopame/health.</p></body></html>',
        );
    }
  });

  httpServer = http.createServer(hostApp);
  const boundServer = httpServer;
  await new Promise<void>((resolve, reject) => {
    boundServer.once('error', reject);
    boundServer.listen(port, '127.0.0.1', () => {
      console.log(`[dopame] LibreChat host listening on 127.0.0.1:${port} (webDist=${webDistDir})`);
      resolve();
    });
  });

  // 5. Start Meilisearch asynchronously (awaited inside bootLibreChat before loading LibreChat),
  //    then kick off initial MongoDB discovery & LibreChat mount; poll gently every 5s while offline.
  meiliReadyPromise = meili.start({
    dataDir,
    webDistDir,
    masterKey: cfg.MEILI_MASTER_KEY,
  });

  initialBootPromise = bootLibreChat();
  const ok = await initialBootPromise;
  initialBootPromise = null;
  if (!ok) {
    console.warn(
      `[dopame] MongoDB unavailable at startup (${mongo.getStatus().error}). Serving offline setup UI and retrying every 5s.`,
    );
    const retryTimer = setInterval(async () => {
      if (librechatApp || shuttingDown) {
        clearInterval(retryTimer);
        return;
      }
      const connected = await bootLibreChat();
      if (connected) {
        clearInterval(retryTimer);
      }
    }, 5000);
    retryTimer.unref();
  }
}

main().catch((err) => {
  console.error('[dopame] Fatal startup error:', err);
  process.exit(1);
});
