#!/usr/bin/env bun
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const MEILI_VERSION = 'v1.35.1';
const MEILI_FILENAME = 'meilisearch-linux-amd64';
const MEILI_URL = `https://github.com/meilisearch/meilisearch/releases/download/${MEILI_VERSION}/${MEILI_FILENAME}`;
// Verified SHA-256 for official Meilisearch v1.35.1 meilisearch-linux-amd64
// (ELF DT_NEEDED: libgcc_s.so.1, libm.so.6, libc.so.6, ld-linux-x86-64.so.2 — zero libssl.so.3/libicu)
const MEILI_EXPECTED_SHA256 =
  process.env.ACDE_MEILI_SHA256 ||
  'fe20439ecfec1eb380f069dda0d9a2c2a595b35b915f416deb89214aab98d98e';

function run(cmd, args, cwd = ROOT, extraEnv = {}) {
  console.log(`[acde-build] > (${path.relative(ROOT, cwd) || '.'}) ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')} in ${cwd}`);
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function ensureMeilisearchBinary() {
  if (process.env.ACDE_SKIP_MEILI_BIN === '1') {
    console.log('[acde-build] ACDE_SKIP_MEILI_BIN=1 set; skipping Meilisearch binary bundling.');
    return null;
  }

  const cacheDir = path.join(ROOT, '.cache', 'meilisearch', MEILI_VERSION);
  const cachedBin = path.join(cacheDir, MEILI_FILENAME);
  fs.mkdirSync(cacheDir, { recursive: true });

  if (!fs.existsSync(cachedBin) || fs.statSync(cachedBin).size < 10_000_000) {
    console.log(`[acde-build] Downloading Meilisearch ${MEILI_VERSION} (${MEILI_FILENAME})...`);
    const tmp = `${cachedBin}.${process.pid}.tmp`;
    const res = await fetch(MEILI_URL, {
      redirect: 'follow',
      headers: { 'User-Agent': 'librechat-dopame-build' },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download Meilisearch (${res.status} ${res.statusText}): ${MEILI_URL}`);
    }
    const writer = fs.createWriteStream(tmp);
    const reader = res.body.getReader();
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        writer.write(Buffer.from(value));
      }
      await new Promise((resolve, reject) => {
        writer.end((err) => (err ? reject(err) : resolve(undefined)));
      });
    } catch (err) {
      writer.destroy();
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    fs.renameSync(tmp, cachedBin);
    console.log(`[acde-build] Downloaded ${(total / 1048576).toFixed(1)} MB -> ${cachedBin}`);
  } else {
    console.log(`[acde-build] Reusing cached Meilisearch ${MEILI_VERSION} binary.`);
  }

  const digest = await sha256File(cachedBin);
  console.log(`[acde-build] Meilisearch SHA-256: ${digest}`);
  if (MEILI_EXPECTED_SHA256 && digest !== MEILI_EXPECTED_SHA256.toLowerCase()) {
    throw new Error(
      `Meilisearch SHA-256 mismatch! Expected ${MEILI_EXPECTED_SHA256}, got ${digest}`,
    );
  }

  if (process.platform !== 'win32') {
    fs.chmodSync(cachedBin, 0o755);
  }
  return cachedBin;
}

function copyDir(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

async function main() {
  const bunBin = process.execPath;

  // 1. Build workspace libraries in strict topological order
  const workspaces = [
    'packages/data-provider',
    'packages/data-schemas',
    'packages/api',
    'packages/client',
    'packages/chat',
  ];
  for (const ws of workspaces) {
    run(bunBin, ['run', 'b:build'], path.join(ROOT, ws));
  }

  // 2. Build Vite frontend
  run(bunBin, ['--bun', 'run', 'b:build'], path.join(ROOT, 'client'), {
    NODE_ENV: 'production',
    NODE_OPTIONS: '--max-old-space-size=6144',
  });

  const clientDist = path.join(ROOT, 'client', 'dist');
  const rootDist = path.join(ROOT, 'dist');
  if (!fs.existsSync(path.join(clientDist, 'index.html'))) {
    throw new Error(`Expected built frontend at ${path.join(clientDist, 'index.html')}`);
  }

  // 3. Stage frontend output into root dist/ for acdev framework="script"
  copyDir(clientDist, rootDist);

  // 4. Bundle LibreChat Express API into a minified CJS bundle so .acde/backend/server.js
  //    stays <4 MB (instant startup) and loads the full API lazily after secrets/Meili/Mongo are ready.
  //    Replace @librechat/agents' computed createRequire(lazyRequire.cjs) with static requires so
  //    every LLM adapter (openai, anthropic, google, vertexai, mistral, openrouter, bedrock) and
  //    mathjs are bundled cleanly into librechat-api.cjs with zero runtime node_modules/ dependency.
  const apiOutDir = path.join(ROOT, 'acde-backend', 'bin');
  fs.mkdirSync(apiOutDir, { recursive: true });
  let patchedLazyRequire = 0;
  const agentsLazyRequirePlugin = {
    name: 'agents-lazy-require-static',
    setup(build) {
      build.onLoad(
        { filter: /[\\/]@librechat[\\/]agents[\\/]dist[\\/]cjs[\\/]lazyRequire\.cjs$/ },
        () => {
          patchedLazyRequire += 1;
          return {
            loader: 'js',
            contents: `
const INTERNAL_MODULES = {
  'llm/openai/index': () => require('./llm/openai/index.cjs'),
  'llm/anthropic/index': () => require('./llm/anthropic/index.cjs'),
  'llm/google/index': () => require('./llm/google/index.cjs'),
  'llm/vertexai/index': () => require('./llm/vertexai/index.cjs'),
  'llm/mistral/index': () => require('./llm/mistral/index.cjs'),
  'llm/openrouter/index': () => require('./llm/openrouter/index.cjs'),
  'llm/bedrock/index': () => require('./llm/bedrock/index.cjs'),
};
const LAZY_MODULES = {
  mathjs: () => require('mathjs'),
};
const sourceModeModules = new Map();
function isBuiltRuntime() {
  return true;
}
function registerSourceModeModules(modules) {
  for (const [relativePath, moduleExports] of Object.entries(modules)) {
    sourceModeModules.set(relativePath, moduleExports);
  }
}
function requireInternalModule(relativePath) {
  const loader = INTERNAL_MODULES[relativePath];
  if (loader) {
    return loader();
  }
  const provided = sourceModeModules.get(relativePath);
  if (provided != null) {
    return provided;
  }
  throw new Error('Bundled @librechat/agents missing internal module: ' + relativePath);
}
function requireLazyModule(specifier) {
  const loader = LAZY_MODULES[specifier];
  if (loader) {
    return loader();
  }
  throw new Error('Bundled @librechat/agents missing lazy module: ' + specifier);
}
exports.isBuiltRuntime = isBuiltRuntime;
exports.registerSourceModeModules = registerSourceModeModules;
exports.requireInternalModule = requireInternalModule;
exports.requireLazyModule = requireLazyModule;
`,
          };
        },
      );
    },
  };

  console.log('[acde-build] Bundling api/server/index.js -> librechat-api.cjs (with static @librechat/agents adapters)...');
  const buildResult = await Bun.build({
    entrypoints: [path.join(ROOT, 'api', 'server', 'index.js')],
    outdir: apiOutDir,
    naming: 'librechat-api.cjs',
    target: 'node',
    format: 'cjs',
    minify: true,
    plugins: [agentsLazyRequirePlugin],
  });
  if (!buildResult.success) {
    for (const log of buildResult.logs) {
      console.error('[acde-build] Bun.build:', log);
    }
    throw new Error('Failed to bundle librechat-api.cjs via Bun.build');
  }
  if (patchedLazyRequire === 0) {
    throw new Error(
      'agentsLazyRequirePlugin did not match @librechat/agents/dist/cjs/lazyRequire.cjs; refusing to emit broken clean-room bundle.',
    );
  }
  console.log(`[acde-build] Patched @librechat/agents lazyRequire statically (${patchedLazyRequire} match).`);
  const apiBundleSrc = path.join(apiOutDir, 'librechat-api.cjs');
  const apiBundleWebDst = path.join(rootDist, '_acde_bin', 'librechat-api.cjs');
  fs.mkdirSync(path.dirname(apiBundleWebDst), { recursive: true });
  fs.copyFileSync(apiBundleSrc, apiBundleWebDst);
  console.log(
    `[acde-build] Staged librechat-api.cjs (${(fs.statSync(apiBundleSrc).size / 1048576).toFixed(1)} MB).`,
  );

  // 5. Bundle Linux x86_64 Meilisearch binary into BOTH dist/_acde_bin/ (acdev 0.1.3)
  //    and acde-backend/bin/ (backend.files for acdev 0.1.4+)
  const meiliBin = await ensureMeilisearchBinary();
  if (meiliBin) {
    const targets = [
      path.join(rootDist, '_acde_bin', MEILI_FILENAME),
      path.join(ROOT, 'acde-backend', 'bin', MEILI_FILENAME),
    ];
    for (const target of targets) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(meiliBin, target);
      if (process.platform !== 'win32') {
        fs.chmodSync(target, 0o755);
      }
    }
    console.log('[acde-build] Staged Meilisearch Linux x86_64 binary for packaging.');
  }

  console.log('[acde-build] Complete.');
}

main().catch((err) => {
  console.error('[acde-build] Failed:', err);
  process.exit(1);
});
