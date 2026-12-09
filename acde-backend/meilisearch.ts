import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const STANDARD_LINUX_LOADER = '/lib64/ld-linux-x86-64.so.2';

export interface NixOsLoaderInfo {
  ldLinuxPath: string | null;
  libDirs: string[];
  hasLibGcc: boolean;
}

export interface LinuxSpawnCommand {
  command: string;
  args: string[];
  viaLoader: boolean;
  libraryPath: string | null;
}

export interface LinuxLoaderFsDeps {
  platform?: NodeJS.Platform;
  existsSync?: (p: string) => boolean;
  readFileSync?: (p: string, enc: BufferEncoding) => string;
  readdirSync?: (p: string) => string[];
}

export interface MeilisearchStatus {
  connected: boolean;
  mode: 'binary' | 'in-process' | 'offline';
  url: string | null;
  error: string | null;
}

const IN_PROCESS_HOST = 'http://acde-meili.local';

function safeExists(existsFn: (p: string) => boolean, p: string): boolean {
  try {
    return existsFn(p);
  } catch {
    return false;
  }
}

function safeReaddir(readdirFn: (p: string) => string[], p: string): string[] {
  try {
    return readdirFn(p);
  } catch {
    return [];
  }
}

/**
 * Pure parser for Linux `/proc/self/maps` that extracts the active glibc dynamic
 * linker (`ld-linux-x86-64.so.2`) and shared library directories (`libgcc_s.so.1`,
 * `libc.so.6`, `libm.so.6`, etc.). Uses POSIX path semantics so unit tests behave
 * identically across Windows, macOS, and Linux.
 */
export function parseNixOsLoaderFromProcMaps(mapsText: string): NixOsLoaderInfo {
  let ldLinuxPath: string | null = null;
  let libcDir: string | null = null;
  let hasLibGcc = false;

  const libGccDirs: string[] = [];
  const glibcDirs: string[] = [];
  const otherLibDirs: string[] = [];

  for (const rawLine of mapsText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const match = line.match(/^[0-9a-f]+-[0-9a-f]+\s+\S+\s+[0-9a-f]+\s+\S+\s+\d+\s+(\/.+)$/i);
    if (!match) continue;

    const mappedPath = match[1].trim();
    if (!mappedPath || mappedPath.endsWith(' (deleted)')) continue;

    const base = path.posix.basename(mappedPath);
    const dir = path.posix.dirname(mappedPath);

    if (base === 'ld-linux-x86-64.so.2') {
      if (!ldLinuxPath) {
        ldLinuxPath = mappedPath;
      }
      glibcDirs.push(dir);
    } else if (/^libc\.so(\.\d+)*$/.test(base)) {
      if (!libcDir) {
        libcDir = dir;
      }
      glibcDirs.push(dir);
    } else if (/^libm\.so(\.\d+)*$/.test(base)) {
      glibcDirs.push(dir);
    } else if (/^libgcc_s\.so(\.\d+)*$/.test(base)) {
      hasLibGcc = true;
      libGccDirs.push(dir);
    } else if (
      /^lib[^/]+\.so(\.[\d.]+)*$/.test(base) &&
      (dir.startsWith('/nix/store/') ||
        dir.startsWith('/lib') ||
        dir.startsWith('/usr/lib') ||
        dir.startsWith('/run/'))
    ) {
      otherLibDirs.push(dir);
    }
  }

  if (!ldLinuxPath && libcDir) {
    ldLinuxPath = path.posix.join(libcDir, 'ld-linux-x86-64.so.2');
  }

  const seen = new Set<string>();
  const libDirs: string[] = [];
  for (const dir of [...libGccDirs, ...glibcDirs, ...otherLibDirs]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      libDirs.push(dir);
    }
  }

  return { ldLinuxPath, libDirs, hasLibGcc };
}

/**
 * Resolves how to invoke a Linux x86_64 ELF binary.
 *
 * - On non-Linux hosts or standard FHS Linux where `/lib64/ld-linux-x86-64.so.2` exists,
 *   spawns `binPath` directly with `args` untouched.
 * - Inside NixOS / Dopame CES `bwrap` sandboxes where `/lib64/ld-linux-x86-64.so.2` is
 *   absent, discovers the guest's `ld-linux-x86-64.so.2` and library directories from
 *   `/proc/self/maps` (with `/nix/store` fallback if present) and invokes the binary via
 *   `ld-linux-x86-64.so.2 --library-path <dirs> <binPath> ...args`.
 */
export function resolveLinuxSpawnCommand(
  binPath: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps?: LinuxLoaderFsDeps,
): LinuxSpawnCommand {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') {
    return { command: binPath, args: [...args], viaLoader: false, libraryPath: null };
  }

  const existsFn = deps?.existsSync ?? fs.existsSync;
  if (safeExists(existsFn, STANDARD_LINUX_LOADER)) {
    return { command: binPath, args: [...args], viaLoader: false, libraryPath: null };
  }

  const readFileFn =
    deps?.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  const readdirFn =
    deps?.readdirSync ?? ((p: string) => fs.readdirSync(p, 'utf8') as string[]);

  let parsed: NixOsLoaderInfo = { ldLinuxPath: null, libDirs: [], hasLibGcc: false };
  try {
    const mapsText = readFileFn('/proc/self/maps', 'utf8');
    parsed = parseNixOsLoaderFromProcMaps(mapsText);
  } catch {
    // Fall back to /nix/store probing below
  }

  let ldLinuxPath =
    parsed.ldLinuxPath && safeExists(existsFn, parsed.ldLinuxPath) ? parsed.ldLinuxPath : null;

  let nixStoreEntries: string[] | null = null;
  const getNixStoreEntries = (): string[] => {
    if (nixStoreEntries === null) {
      nixStoreEntries = safeReaddir(readdirFn, '/nix/store');
    }
    return nixStoreEntries;
  };

  if (!ldLinuxPath) {
    for (const entry of getNixStoreEntries()) {
      if (!/-glibc-/i.test(entry) || /-(dev|bin|doc|debug|locales|info|man|static|getent)$/i.test(entry)) {
        continue;
      }
      const candidate = path.posix.join('/nix/store', entry, 'lib', 'ld-linux-x86-64.so.2');
      if (safeExists(existsFn, candidate)) {
        ldLinuxPath = candidate;
        break;
      }
    }
  }

  if (!ldLinuxPath) {
    return { command: binPath, args: [...args], viaLoader: false, libraryPath: null };
  }

  const seen = new Set<string>();
  const libraryDirs: string[] = [];
  const addDir = (dir?: string | null) => {
    const trimmed = dir?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      libraryDirs.push(trimmed);
    }
  };

  for (const existing of (env.LD_LIBRARY_PATH ?? '').split(':')) {
    addDir(existing);
  }
  for (const dir of parsed.libDirs) {
    addDir(dir);
  }
  addDir(path.posix.dirname(ldLinuxPath));

  const hasLibGcc =
    parsed.hasLibGcc ||
    libraryDirs.some((dir) => safeExists(existsFn, path.posix.join(dir, 'libgcc_s.so.1')));

  if (!hasLibGcc) {
    let foundLibGcc = false;
    for (const stdDir of ['/run/current-system/sw/lib', '/usr/lib64', '/usr/lib']) {
      if (safeExists(existsFn, path.posix.join(stdDir, 'libgcc_s.so.1'))) {
        addDir(stdDir);
        foundLibGcc = true;
        break;
      }
    }
    if (!foundLibGcc) {
      const entries = getNixStoreEntries();
      const preferred = entries.filter((e) => /gcc.*-lib(?:gcc)?$/i.test(e));
      const fallback = entries.filter((e) => /gcc/i.test(e) && !/gcc.*-lib(?:gcc)?$/i.test(e));
      for (const entry of [...preferred, ...fallback]) {
        const libDir = path.posix.join('/nix/store', entry, 'lib');
        if (safeExists(existsFn, path.posix.join(libDir, 'libgcc_s.so.1'))) {
          addDir(libDir);
          break;
        }
      }
    }
  }

  const libraryPath = libraryDirs.length > 0 ? libraryDirs.join(':') : null;
  const spawnArgs = libraryPath
    ? ['--library-path', libraryPath, binPath, ...args]
    : [binPath, ...args];

  return {
    command: ldLinuxPath,
    args: spawnArgs,
    viaLoader: true,
    libraryPath,
  };
}

/**
 * Returns true ONLY when a Meilisearch startup failure looks like a transient
 * TCP bind/port collision worth retrying on another random port. Spawn errors
 * (`ENOENT`, `EACCES`, `ENOEXEC`), dynamic-linker/shared-library errors, and
 * timeouts return false so startup falls back immediately without stalling.
 */
export function isPortBindFailure(stderr: string, spawnError: Error | null): boolean {
  if (spawnError) {
    return false;
  }
  return /address already in use|eaddrinuse|addrinuse|failed to bind|cannot assign requested address/i.test(
    stderr,
  );
}

/**
 * Checks if a TCP port on 127.0.0.1 is NOT listening by attempting a client connect.
 * NEVER uses net.createServer().listen(0) because acde-listen.js hijacks listen()
 * to AF_UNIX sockets!
 */
function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (available: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(available);
    };
    socket.setTimeout(300);
    socket.once('connect', () => done(false));
    socket.once('timeout', () => done(true));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      done(err.code === 'ECONNREFUSED' || err.code === 'EHOSTUNREACH');
    });
  });
}

async function pickFreeLoopbackPort(attempts = 20): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    const port = 40000 + Math.floor(Math.random() * 20000);
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  return 47700 + Math.floor(Math.random() * 1000);
}

function findBundledMeiliBinary(webDistDir: string): string | null {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return null;
  }
  const candidates = [
    path.resolve(CURRENT_DIR, 'bin', 'meilisearch-linux-amd64'),
    path.resolve(CURRENT_DIR, 'acde-backend', 'bin', 'meilisearch-linux-amd64'),
    path.resolve(webDistDir, '_acde_bin', 'meilisearch-linux-amd64'),
    path.resolve(process.cwd(), 'acde-backend', 'bin', 'meilisearch-linux-amd64'),
    path.resolve(process.cwd(), '.cache', 'meilisearch', 'v1.35.1', 'meilisearch-linux-amd64'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && fs.statSync(candidate).size > 1_000_000) {
        return candidate;
      }
    } catch {
      // Keep scanning
    }
  }
  return null;
}

/**
 * Ensures the binary is executable inside ACDE_APP_DATA/bin/meilisearch.
 * GitHub Actions upload-artifact strips Unix +x bits on loose files, and .acde/
 * may be mounted read-only, so copying to ACDE_APP_DATA/bin + chmod 0o755 guarantees execution.
 */
function prepareExecutableBinary(srcPath: string, dataDir: string): string {
  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const dstPath = path.join(binDir, 'meilisearch');
  const srcStat = fs.statSync(srcPath);

  let needsCopy = true;
  if (fs.existsSync(dstPath)) {
    try {
      const dstStat = fs.statSync(dstPath);
      if (dstStat.size === srcStat.size) {
        needsCopy = false;
      }
    } catch {
      needsCopy = true;
    }
  }

  if (needsCopy) {
    const tmpPath = `${dstPath}.${process.pid}.${Date.now()}.tmp`;
    fs.copyFileSync(srcPath, tmpPath);
    fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, dstPath);
  } else {
    try {
      fs.chmodSync(dstPath, 0o755);
    } catch {
      // Ignore if already executable
    }
  }
  return dstPath;
}

async function rawLoopbackFetch(url: string, init?: RequestInit): Promise<Response> {
  // Always use the underlying global fetch; NO_PROXY includes 127.0.0.1
  return fetch(url, init);
}

async function waitForMeiliReady(
  baseUrl: string,
  masterKey: string,
  child: ChildProcess,
  timeoutMs = 20_000,
  shouldAbort?: () => boolean,
): Promise<boolean> {
  const isChildDead = () =>
    Boolean(shouldAbort?.()) || child.exitCode !== null || child.signalCode !== null;

  if (isChildDead()) {
    return false;
  }

  let aborted = false;
  let wakeSleep: (() => void) | null = null;
  let activeFetchAbort: AbortController | null = null;

  const triggerAbort = () => {
    if (aborted) return;
    aborted = true;
    try {
      activeFetchAbort?.abort();
    } catch {
      // Ignore abort errors
    }
    const wake = wakeSleep;
    wakeSleep = null;
    wake?.();
  };

  child.once('error', triggerAbort);
  child.once('exit', triggerAbort);
  child.once('close', triggerAbort);

  const deadline = Date.now() + timeoutMs;
  try {
    while (!aborted && !isChildDead() && Date.now() < deadline) {
      activeFetchAbort = new AbortController();
      try {
        const healthRes = await rawLoopbackFetch(`${baseUrl}/health`, {
          signal: activeFetchAbort.signal,
        });
        if (aborted || isChildDead()) {
          return false;
        }
        if (healthRes.ok) {
          const health = (await healthRes.json()) as { status?: string };
          if (health?.status === 'available') {
            // Verify authenticated API access too (not just unauthenticated /health)
            const authRes = await rawLoopbackFetch(`${baseUrl}/indexes`, {
              headers: { Authorization: `Bearer ${masterKey}` },
              signal: activeFetchAbort.signal,
            });
            if (authRes.ok) {
              return true;
            }
          }
        }
      } catch {
        // Still booting or aborted
      } finally {
        activeFetchAbort = null;
      }

      if (aborted || isChildDead()) {
        return false;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, Math.min(250, remaining));
        wakeSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return false;
  } finally {
    child.off('error', triggerAbort);
    child.off('exit', triggerAbort);
    child.off('close', triggerAbort);
  }
}

async function waitForMeiliTask(
  baseUrl: string,
  masterKey: string,
  taskUid: number,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await rawLoopbackFetch(`${baseUrl}/tasks/${taskUid}`, {
        headers: { Authorization: `Bearer ${masterKey}` },
      });
      if (res.ok) {
        const task = (await res.json()) as { status?: string; error?: unknown };
        if (task.status === 'succeeded' || task.status === 'failed' || task.status === 'canceled') {
          return;
        }
      }
    } catch {
      // Retry poll
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Ensures `convos` and `messages` indexes exist with `filterableAttributes: ['user']`
 * and awaits task completion so search works immediately after the first chat message.
 */
async function ensureMeiliIndexes(baseUrl: string, masterKey: string): Promise<void> {
  const headers = {
    Authorization: `Bearer ${masterKey}`,
    'Content-Type': 'application/json',
  };

  const specs = [
    { uid: 'convos', primaryKey: 'conversationId' },
    { uid: 'messages', primaryKey: 'messageId' },
  ];

  for (const { uid, primaryKey } of specs) {
    try {
      const createRes = await rawLoopbackFetch(`${baseUrl}/indexes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ uid, primaryKey }),
      });
      if (createRes.ok) {
        const task = (await createRes.json()) as { taskUid?: number };
        if (typeof task?.taskUid === 'number') {
          await waitForMeiliTask(baseUrl, masterKey, task.taskUid);
        }
      }
    } catch {
      // Index may already exist
    }

    try {
      const settingsRes = await rawLoopbackFetch(`${baseUrl}/indexes/${uid}/settings`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          filterableAttributes: ['user'],
          sortableAttributes: ['createdAt', 'updatedAt'],
        }),
      });
      if (settingsRes.ok) {
        const task = (await settingsRes.json()) as { taskUid?: number };
        if (typeof task?.taskUid === 'number') {
          await waitForMeiliTask(baseUrl, masterKey, task.taskUid);
        }
      }
    } catch (err) {
      console.warn(`[dopame:meili] Failed to configure settings for ${uid}:`, err);
    }
  }
}

// ============================================================================
// In-process Meilisearch HTTP API fallback (used on Windows/macOS local dev
// where the Linux x86_64 ELF binary cannot execute; real Linux Dopame OS uses
// the bundled Meilisearch binary above).
// ============================================================================

interface LocalMeiliIndex {
  uid: string;
  primaryKey: string;
  settings: {
    filterableAttributes: string[];
    sortableAttributes: string[];
    searchableAttributes: string[];
  };
  docs: Record<string, Record<string, unknown>>;
}

interface LocalMeiliStore {
  nextTaskUid: number;
  indexes: Record<string, LocalMeiliIndex>;
}

function installInProcessMeilisearch(dataDir: string, masterKey: string): void {
  const storePath = path.join(dataDir, 'meili-local.json');
  let store: LocalMeiliStore = { nextTaskUid: 1, indexes: {} };

  if (fs.existsSync(storePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')) as LocalMeiliStore;
      if (parsed && typeof parsed === 'object' && parsed.indexes) {
        store = parsed;
      }
    } catch {
      store = { nextTaskUid: 1, indexes: {} };
    }
  }

  const persist = () => {
    const tmp = `${storePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    fs.renameSync(tmp, storePath);
  };

  const ensureIndex = (uid: string, primaryKey?: string): LocalMeiliIndex => {
    if (!store.indexes[uid]) {
      store.indexes[uid] = {
        uid,
        primaryKey:
          primaryKey || (uid === 'convos' ? 'conversationId' : uid === 'messages' ? 'messageId' : 'id'),
        settings: {
          filterableAttributes: ['user'],
          sortableAttributes: ['createdAt', 'updatedAt'],
          searchableAttributes: ['*'],
        },
        docs: {},
      };
    }
    return store.indexes[uid];
  };

  ensureIndex('convos', 'conversationId');
  ensureIndex('messages', 'messageId');
  persist();

  const makeTask = (indexUid?: string, type = 'documentAdditionOrUpdate') => {
    const taskUid = store.nextTaskUid++;
    return {
      taskUid,
      uid: taskUid,
      indexUid: indexUid ?? null,
      status: 'succeeded',
      type,
      enqueuedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
  };

  const matchesFilter = (doc: Record<string, unknown>, filter?: unknown): boolean => {
    if (!filter) return true;
    const exprs = Array.isArray(filter) ? filter : [filter];
    for (const raw of exprs) {
      if (typeof raw !== 'string') continue;
      // Split AND clauses
      const clauses = raw.split(/\s+AND\s+/i);
      for (const clause of clauses) {
        const trimmed = clause.trim().replace(/^\((.*)\)$/, '$1').trim();
        if (!trimmed) continue;
        const neqMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*!=\s*["']?([^"']+)["']?$/);
        if (neqMatch) {
          const [, field, unexpected] = neqMatch;
          const actual = doc[field];
          if (actual != null && String(actual) === unexpected) {
            return false;
          }
          continue;
        }
        const eqMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*["']?([^"']+)["']?$/);
        if (eqMatch) {
          const [, field, expected] = eqMatch;
          const actual = doc[field];
          if (actual == null || String(actual) !== expected) {
            return false;
          }
          continue;
        }
        const isNullMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s+IS\s+NULL$/i);
        if (isNullMatch) {
          const val = doc[isNullMatch[1]];
          if (val != null) return false;
          continue;
        }
        const notExistsMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s+NOT\s+EXISTS$/i);
        if (notExistsMatch) {
          if (doc[notExistsMatch[1]] !== undefined) return false;
          continue;
        }
      }
    }
    return true;
  };

  const searchIndex = (
    idx: LocalMeiliIndex,
    params: { q?: string; filter?: unknown; limit?: number; offset?: number; sort?: string[] },
  ) => {
    const q = (params.q ?? '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const limit = typeof params.limit === 'number' ? params.limit : 20;
    const offset = typeof params.offset === 'number' ? params.offset : 0;

    let hits = Object.values(idx.docs).filter((doc) => {
      if (!matchesFilter(doc, params.filter)) return false;
      if (tokens.length === 0) return true;
      const hay = JSON.stringify(doc).toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });

    if (Array.isArray(params.sort) && params.sort.length > 0) {
      const [field, dir] = params.sort[0].split(':');
      const mul = dir === 'asc' ? 1 : -1;
      hits = hits.sort((a, b) => {
        const av = String(a[field] ?? '');
        const bv = String(b[field] ?? '');
        return av < bv ? -mul : av > bv ? mul : 0;
      });
    } else {
      hits = hits.sort((a, b) => {
        const at = Date.parse(String(a.updatedAt ?? a.createdAt ?? '')) || 0;
        const bt = Date.parse(String(b.updatedAt ?? b.createdAt ?? '')) || 0;
        return bt - at;
      });
    }

    const total = hits.length;
    const sliced = hits.slice(offset, offset + limit);
    return {
      hits: sliced,
      query: params.q ?? '',
      processingTimeMs: 1,
      limit,
      offset,
      estimatedTotalHits: total,
      nbHits: total,
    };
  };

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const origFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      return origFetch(input, init);
    }
    if (parsed.hostname.toLowerCase() !== 'acde-meili.local') {
      return origFetch(input, init);
    }
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';

    if (pathname === '/health') {
      return jsonRes({ status: 'available' });
    }
    if (pathname === '/version') {
      return jsonRes({
        commitSha: 'local-in-process',
        commitDate: '2026-01-01T00:00:00Z',
        pkgVersion: '1.35.1',
      });
    }

    // Check bearer auth when masterKey is set
    const authHeader =
      (init?.headers instanceof Headers
        ? init.headers.get('authorization')
        : Array.isArray(init?.headers)
          ? init.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1]
          : (init?.headers as Record<string, string> | undefined)?.Authorization ||
            (init?.headers as Record<string, string> | undefined)?.authorization) ||
      (input instanceof Request ? input.headers.get('authorization') : null);
    if (masterKey && authHeader && authHeader !== `Bearer ${masterKey}`) {
      return jsonRes({ message: 'Invalid API key', code: 'invalid_api_key' }, 403);
    }

    let body: unknown = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const raw =
          typeof init?.body === 'string'
            ? init.body
            : init?.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : input instanceof Request
                ? await input.clone().text()
                : '';
        if (raw) body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
    }

    // /tasks/:uid
    const taskMatch = pathname.match(/^\/tasks\/(\d+)$/);
    if (taskMatch) {
      return jsonRes({
        uid: Number(taskMatch[1]),
        status: 'succeeded',
        type: 'documentAdditionOrUpdate',
      });
    }

    // /indexes
    if (pathname === '/indexes') {
      if (method === 'GET') {
        return jsonRes({
          results: Object.values(store.indexes).map((idx) => ({
            uid: idx.uid,
            primaryKey: idx.primaryKey,
          })),
          offset: 0,
          limit: 20,
          total: Object.keys(store.indexes).length,
        });
      }
      if (method === 'POST') {
        const b = (body ?? {}) as { uid?: string; primaryKey?: string };
        if (b.uid) {
          ensureIndex(b.uid, b.primaryKey);
          persist();
        }
        return jsonRes(makeTask(b.uid, 'indexCreation'), 202);
      }
    }

    // /indexes/:uid...
    const idxMatch = pathname.match(/^\/indexes\/([^/]+)(.*)$/);
    if (idxMatch) {
      const uid = decodeURIComponent(idxMatch[1]);
      const sub = idxMatch[2] || '';
      const idx = ensureIndex(uid);

      if (sub === '' && method === 'GET') {
        return jsonRes({ uid: idx.uid, primaryKey: idx.primaryKey });
      }
      if (sub === '/stats' && method === 'GET') {
        return jsonRes({
          numberOfDocuments: Object.keys(idx.docs).length,
          isIndexing: false,
          fieldDistribution: {},
        });
      }
      if (sub === '/settings') {
        if (method === 'GET') {
          return jsonRes(idx.settings);
        }
        if (method === 'PATCH' || method === 'PUT') {
          idx.settings = { ...idx.settings, ...((body as Record<string, unknown>) || {}) } as LocalMeiliIndex['settings'];
          persist();
          return jsonRes(makeTask(uid, 'settingsUpdate'), 202);
        }
      }
      if (sub === '/settings/filterable-attributes') {
        if (method === 'GET') return jsonRes(idx.settings.filterableAttributes);
        if (method === 'PUT' && Array.isArray(body)) {
          idx.settings.filterableAttributes = body.map(String);
          persist();
          return jsonRes(makeTask(uid, 'settingsUpdate'), 202);
        }
      }
      if (sub === '/documents') {
        if (method === 'POST' || method === 'PUT') {
          const docs = Array.isArray(body) ? body : body ? [body] : [];
          const pk = parsed.searchParams.get('primaryKey') || idx.primaryKey;
          for (const d of docs) {
            if (!d || typeof d !== 'object') continue;
            const rec = d as Record<string, unknown>;
            const id = rec[pk] ?? rec.id ?? rec._id;
            if (id != null) {
              idx.docs[String(id)] =
                method === 'PUT' && idx.docs[String(id)]
                  ? { ...idx.docs[String(id)], ...rec }
                  : rec;
            }
          }
          persist();
          return jsonRes(makeTask(uid, 'documentAdditionOrUpdate'), 202);
        }
        if (method === 'DELETE') {
          idx.docs = {};
          persist();
          return jsonRes(makeTask(uid, 'documentDeletion'), 202);
        }
        if (method === 'GET') {
          const limit = Number(parsed.searchParams.get('limit') || 20);
          const offset = Number(parsed.searchParams.get('offset') || 0);
          const all = Object.values(idx.docs);
          return jsonRes({
            results: all.slice(offset, offset + limit),
            offset,
            limit,
            total: all.length,
          });
        }
      }
      if (sub === '/documents/delete-batch' && method === 'POST') {
        if (Array.isArray(body)) {
          for (const id of body) {
            delete idx.docs[String(id)];
          }
          persist();
        }
        return jsonRes(makeTask(uid, 'documentDeletion'), 202);
      }
      const singleDoc = sub.match(/^\/documents\/([^/]+)$/);
      if (singleDoc) {
        const docId = decodeURIComponent(singleDoc[1]);
        if (method === 'GET') {
          return idx.docs[docId]
            ? jsonRes(idx.docs[docId])
            : jsonRes({ message: 'Document not found', code: 'document_not_found' }, 404);
        }
        if (method === 'DELETE') {
          delete idx.docs[docId];
          persist();
          return jsonRes(makeTask(uid, 'documentDeletion'), 202);
        }
      }
      if (sub === '/search') {
        if (method === 'POST') {
          const params = (body ?? {}) as {
            q?: string;
            filter?: unknown;
            limit?: number;
            offset?: number;
            sort?: string[];
          };
          return jsonRes(searchIndex(idx, params));
        }
        if (method === 'GET') {
          return jsonRes(
            searchIndex(idx, {
              q: parsed.searchParams.get('q') ?? '',
              filter: parsed.searchParams.get('filter') ?? undefined,
              limit: parsed.searchParams.get('limit') ? Number(parsed.searchParams.get('limit')) : 20,
              offset: parsed.searchParams.get('offset') ? Number(parsed.searchParams.get('offset')) : 0,
            }),
          );
        }
      }
    }

    return jsonRes({ message: `Unhandled local Meilisearch route: ${method} ${pathname}` }, 404);
  }) as typeof globalThis.fetch;
}

export class MeilisearchManager {
  private child: ChildProcess | null = null;
  private status: MeilisearchStatus = {
    connected: false,
    mode: 'offline',
    url: null,
    error: null,
  };
  private stopping = false;

  getStatus(): MeilisearchStatus {
    return { ...this.status };
  }

  async start(options: {
    dataDir: string;
    webDistDir: string;
    masterKey: string;
    binaryPathOverride?: string;
    readyTimeoutMs?: number;
    resolveSpawnCommand?: (
      binPath: string,
      args: string[],
      env: NodeJS.ProcessEnv,
    ) => LinuxSpawnCommand;
    onSpawnAttempt?: (attempt: number, cmd: LinuxSpawnCommand) => void;
  }): Promise<MeilisearchStatus> {
    const { dataDir, webDistDir, masterKey } = options;
    const readyTimeoutMs = options.readyTimeoutMs ?? 18_000;
    const spawnResolver = options.resolveSpawnCommand ?? resolveLinuxSpawnCommand;

    // Ensure loopback traffic never goes through system proxy
    const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
    const loopbackNoProxy = ['localhost', '127.0.0.1', '::1', 'acde-meili.local', 'acde-mock.local']
      .filter((h) => !existingNoProxy.includes(h))
      .join(',');
    if (loopbackNoProxy) {
      const merged = existingNoProxy ? `${existingNoProxy},${loopbackNoProxy}` : loopbackNoProxy;
      process.env.NO_PROXY = merged;
      process.env.no_proxy = merged;
    }

    const bundledSrc = options.binaryPathOverride ? null : findBundledMeiliBinary(webDistDir);
    if (options.binaryPathOverride || bundledSrc) {
      try {
        const binPath = options.binaryPathOverride
          ? options.binaryPathOverride
          : prepareExecutableBinary(bundledSrc!, dataDir);
        const dbPath = path.join(dataDir, 'meili');
        fs.mkdirSync(dbPath, { recursive: true });

        // Up to 5 bind attempts ONLY for transient TCP port collisions;
        // spawn/loader/non-bind failures abort immediately and fall back to in-process.
        for (let attempt = 0; attempt < 5; attempt++) {
          const port = await pickFreeLoopbackPort();
          const baseUrl = `http://127.0.0.1:${port}`;
          const meiliArgs = [
            '--http-addr',
            `127.0.0.1:${port}`,
            '--db-path',
            dbPath,
            '--no-analytics',
            '--env',
            'production',
          ];
          const childEnv: NodeJS.ProcessEnv = {
            ...process.env,
            MEILI_NO_ANALYTICS: 'true',
            MEILI_MASTER_KEY: masterKey,
          };
          const spawnCmd = spawnResolver(binPath, meiliArgs, childEnv);
          options.onSpawnAttempt?.(attempt, spawnCmd);

          const child = spawn(spawnCmd.command, spawnCmd.args, {
            cwd: dataDir,
            env: childEnv,
            stdio: ['ignore', 'ignore', 'pipe'],
          });

          let stderrBuf = '';
          let spawnError: Error | null = null;
          let exited = false;
          let closed = false;
          const closePromise = new Promise<void>((resolve) => {
            child.once('close', () => {
              closed = true;
              resolve();
            });
          });

          child.stderr?.on('data', (chunk) => {
            stderrBuf = (stderrBuf + String(chunk)).slice(-2000);
          });
          child.on('error', (spawnErr) => {
            spawnError = spawnErr;
            stderrBuf = (stderrBuf + `\n${spawnErr.message}`).slice(-2000);
            if (this.child === child) {
              this.child = null;
            }
            if (!this.stopping) {
              this.status = {
                ...this.status,
                connected: false,
                error: `Meilisearch process error: ${spawnErr.message}`,
              };
            }
          });
          child.on('exit', (code, signal) => {
            exited = true;
            if (this.child === child && !this.stopping) {
              this.child = null;
              this.status = {
                ...this.status,
                connected: false,
                error: `Meilisearch exited unexpectedly (code=${code}, signal=${signal})`,
              };
            }
          });

          this.child = spawnError ? null : child;
          const ok = await waitForMeiliReady(
            baseUrl,
            masterKey,
            child,
            readyTimeoutMs,
            () => spawnError !== null || exited,
          );
          if (ok) {
            await ensureMeiliIndexes(baseUrl, masterKey);
            process.env.MEILI_HOST = baseUrl;
            process.env.MEILI_MASTER_KEY = masterKey;
            process.env.SEARCH = 'true';
            this.status = {
              connected: true,
              mode: 'binary',
              url: baseUrl,
              error: null,
            };
            console.log(
              `[dopame:meili] Bundled Meilisearch ready at ${baseUrl}${spawnCmd.viaLoader ? ' (via NixOS ld-linux)' : ''} (db: ${dbPath})`,
            );
            return this.getStatus();
          }

          if (exited && !closed && !spawnError) {
            await Promise.race([
              closePromise,
              new Promise<void>((resolve) => setTimeout(resolve, 50)),
            ]);
          }

          await this.stopChild();
          console.warn(
            `[dopame:meili] Attempt ${attempt + 1} on port ${port} failed: ${stderrBuf.trim() || 'no stderr output'}`,
          );

          if (!isPortBindFailure(stderrBuf, spawnError)) {
            console.warn(
              '[dopame:meili] Non-port-collision startup failure; aborting binary retries and falling back to in-process Meilisearch.',
            );
            break;
          }
        }
      } catch (err) {
        console.warn('[dopame:meili] Failed to launch bundled Meilisearch binary:', err);
      }
    }

    // Fallback for non-Linux dev hosts (Windows/macOS) or if binary could not launch
    installInProcessMeilisearch(dataDir, masterKey);
    process.env.MEILI_HOST = IN_PROCESS_HOST;
    process.env.MEILI_MASTER_KEY = masterKey;
    process.env.SEARCH = 'true';
    this.status = {
      connected: true,
      mode: 'in-process',
      url: IN_PROCESS_HOST,
      error: null,
    };
    console.log(`[dopame:meili] In-process Meilisearch fallback active (${IN_PROCESS_HOST})`);
    return this.getStatus();
  }

  /**
   * Stops the spawned Meilisearch child within <1.5s so LMDB is cleanly unlocked
   * before Dopame OS's 3-second SIGTERM->SIGKILL backend shutdown budget expires.
   */
  async stopChild(): Promise<void> {
    if (this.stopping || !this.child) return;
    this.stopping = true;
    const proc = this.child;
    this.child = null;

    try {
      if (proc.exitCode === null && proc.signalCode === null && typeof proc.pid === 'number') {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            proc.off('exit', finish);
            proc.off('close', finish);
            resolve();
          };

          const timer = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // Already gone
            }
            finish();
          }, 1500);

          proc.once('exit', finish);
          proc.once('close', finish);

          try {
            const sent = proc.kill('SIGTERM');
            if (!sent) {
              finish();
            }
          } catch {
            finish();
          }
        });
      }
    } finally {
      this.stopping = false;
    }
  }
}
