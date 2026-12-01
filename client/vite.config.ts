import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { constants } from 'zlib';
import { defineConfig } from 'vite';
import { Features } from 'lightningcss';
import { THEME_BOOT_FILE } from 'librechat-data-provider';
import { createRequire } from 'module';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { compression, defineAlgorithm } from 'vite-plugin-compression2';
import type { Plugin, Rollup } from 'vite';
import { sandpackConsoleIsolation } from './src/lib/sandpack.ts';
import { bundledThemeBoot, injectThemeCacheVersion } from './src/Providers/bootVersion.ts';
import { localeAliases, resolveLocale, supportedLocales } from './src/locales/resolve.ts';

const require = createRequire(import.meta.url);

/**
 * vite-plugin-node-polyfills uses @rollup/plugin-inject to replace bare globals (e.g. `process`)
 * with imports like `import process from 'vite-plugin-node-polyfills/shims/process'`. When the
 * consuming module (e.g. recoil) is hoisted to the monorepo root, Vite's ESM resolver walks up
 * from there and never finds the shims (installed only in client/node_modules). This map resolves
 * the shim specifiers to absolute paths via CJS require.resolve anchored to the client directory.
 */
const NODE_POLYFILL_SHIMS: Record<string, string> = {
  'vite-plugin-node-polyfills/shims/process': require.resolve(
    'vite-plugin-node-polyfills/shims/process',
  ),
  'vite-plugin-node-polyfills/shims/buffer': require.resolve(
    'vite-plugin-node-polyfills/shims/buffer',
  ),
  'vite-plugin-node-polyfills/shims/global': require.resolve(
    'vite-plugin-node-polyfills/shims/global',
  ),
};

// https://vitejs.dev/config/
const backendPort = (process.env.BACKEND_PORT && Number(process.env.BACKEND_PORT)) || 3080;
/** IPv6 hosts arrive unbracketed (valid for the listen address) but must be
 *  bracketed inside a URL, or the proxy target parses as host `:` port soup. */
const backendHost = process.env.HOST?.includes(':') ? `[${process.env.HOST}]` : process.env.HOST;
const backendURL = backendHost
  ? `http://${backendHost}:${backendPort}`
  : `http://localhost:${backendPort}`;
const buildSourceMap = process.env.NODE_ENV === 'development';
const QUERY_DEVTOOLS_CHUNK_MODULES = [
  '@tanstack/react-query-devtools',
  '@tanstack/match-sorter-utils',
  'node_modules/superjson',
  'node_modules/copy-anything',
  'node_modules/is-what',
];

export default defineConfig(({ command }) => ({
  base: '/',
  server: {
    allowedHosts:
      (process.env.VITE_ALLOWED_HOSTS && process.env.VITE_ALLOWED_HOSTS.split(',')) || [],
    host: process.env.HOST || 'localhost',
    port: (process.env.PORT && Number(process.env.PORT)) || 3090,
    strictPort: false,
    proxy: {
      '/api': {
        target: backendURL,
        changeOrigin: true,
      },
      '/oauth': {
        target: backendURL,
        changeOrigin: true,
      },
    },
  },
  // Set the directory where environment variables are loaded from and restrict prefixes
  envDir: '../',
  envPrefix: ['VITE_', 'SCRIPT_', 'DOMAIN_', 'ALLOW_', 'REACT_APP_THEME_'],
  plugins: [
    sandpackConsoleIsolation(),
    react(),
    {
      name: 'node-polyfills-shims-resolver',
      resolveId(id) {
        return NODE_POLYFILL_SHIMS[id] ?? null;
      },
    },
    nodePolyfills(),
    themeCacheVersion(),
    bootLoadingLabels(),
    classicBundleHtml(),
    copyPublicAssets(),
    ...(buildSourceMap ? [sourcemapExclude({ excludeNodeModules: true })] : []),
  ],
  optimizeDeps: {
    rolldownOptions: { plugins: [sandpackConsoleIsolation()] },
    include: [
      'vite-plugin-node-polyfills/shims/buffer',
      'vite-plugin-node-polyfills/shims/process',
      'vite-plugin-node-polyfills/shims/global',
    ],
  },
  publicDir: command === 'serve' ? './public' : false,
  css: {
    /** The CSS minifier lowers `:dir()` for `build.cssTarget` browsers into a `:lang()` list,
     *  which mirrors by UI language instead of the element's direction and breaks LTR islands
     *  in an RTL page. Tailwind keeps `:dir()` for the same reason; the minifier has to agree. */
    lightningcss: { exclude: Features.DirSelector },
  },
  build: {
    sourcemap: buildSourceMap,
    outDir: './dist',
    minify: 'oxc',
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        format: 'iife',
        name: 'LibreChatApp',
        codeSplitting: false,
        entryFileNames: 'assets/[name].[hash].js',
        assetFileNames: (assetInfo) => {
          if (assetInfo.names?.[0] && /\.(woff|woff2|eot|ttf|otf)$/.test(assetInfo.names[0])) {
            return 'assets/fonts/[name][extname]';
          }
          return 'assets/[name].[hash][extname]';
        },
      },
      /**
       * Ignore "use client" warning since we are not using SSR
       * @see {@link https://github.com/TanStack/query/pull/5161#issuecomment-1477389761 Preserve 'use client' directives TanStack/query#5161}
       */
      onwarn(warning, warn) {
        if (warning.message.includes('Error when using sourcemap')) {
          return;
        }
        warn(warning);
      },
    },
    chunkSizeWarningLimit: 25000,
  },
  resolve: {
    alias: {
      '~': path.join(import.meta.dirname, 'src/'),
      'micromark-extension-math': require.resolve('micromark-extension-llm-math'),
    },
  },
}));

/**
 * Writes the deployment-theme cache version into the boot script's check, the same value
 * `themeCache.ts` stamps on the entries it stores, so a role added to the registry retires
 * every entry stored before it without anyone remembering to bump a number. It also emits
 * the bundled themes resolved for the boot script, which the server embeds in a first visit.
 */
export function themeCacheVersion(): Plugin {
  return {
    name: 'theme-cache-version',
    transformIndexHtml: injectThemeCacheVersion,
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: THEME_BOOT_FILE,
        source: JSON.stringify(bundledThemeBoot()),
      });
    },
  };
}

/**
 * The shell's loading indicator announces itself before i18n loads, so the build inlines each
 * locale's `com_ui_loading` and the boot script picks the one for the language it detected.
 */
export function bootLoadingLabels(): Plugin {
  return {
    name: 'boot-loading-labels',
    transformIndexHtml: (html) =>
      html.replace(
        "'__BOOT_LOADING_LABELS__'",
        JSON.stringify(readLoadingLabels()).replace(/</g, '\\u003c'),
      ),
  };
}

function readLoadingLabels(): Record<string, string> {
  const localesDir = path.join(import.meta.dirname, 'src/locales');
  const labelOf = (locale: string): string | undefined => {
    const file = path.join(localesDir, locale, 'translation.json');
    const label = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, 'utf8')).com_ui_loading
      : undefined;
    return typeof label === 'string' ? label : undefined;
  };
  const english = labelOf('en') ?? 'Loading...';
  /* Every key the app's `resolveLocale` accepts, exact or alias, mapped through it, so the
     shell announces the locale the app is about to load (`zh-tw` is Traditional, `pt` is
     European Portuguese). The shell falls back to the base language, then to English. */
  const labels: Record<string, string> = {};
  for (const key of [
    ...supportedLocales.map((locale) => locale.toLowerCase()),
    ...Object.keys(localeAliases),
  ]) {
    labels[key] = labelOf(resolveLocale(key)) ?? english;
  }
  return labels;
}

/**
 * Converts Vite's emitted `<script type="module" crossorigin src="...">` into a classic
 * deferred `<script defer src="...">` for the IIFE bundle so `libacde` loads the bundle
 * identically over local files or the same-origin Dopame backend on Linux, macOS, and Windows.
 */
export function classicBundleHtml(): Plugin {
  return {
    name: 'classic-bundle-html',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html
          .replace(/<link\s+rel="modulepreload"[^>]*>\s*/g, '')
          .replace(
            /<script\s+type="module"\s+(?:crossorigin\s+)?src="([^"]+)"\s*><\/script>/g,
            '<script defer src="$1"></script>',
          )
          .replace(
            /<link\s+rel="stylesheet"\s+crossorigin\s+href="([^"]+)"\s*\/?>/g,
            '<link rel="stylesheet" href="$1">',
          );
      },
    },
  };
}

/**
 * Libraries the app reaches only through `import()`. Kept for reference when switching back to ESM splitting.
 */
const LAZY_ONLY_PACKAGES =
  /\/node_modules\/(?:@sentry|@hyperdx|@opentelemetry|katex|rehype-katex|highlight\.js|lowlight|rehype-highlight|mermaid|@codesandbox|@tanstack\/react-query-devtools|superjson|@mcp-ui|html-to-image|heic-to|monaco-editor)\//;

/**
 * App modules that only message surfaces load. A static import of a barrel that registers them
 * (the message parts barrel registers the full markdown renderer) puts them on every page.
 */
const LAZY_ONLY_MODULES =
  /\/client\/src\/components\/(?:Chat\/Messages\/Content\/(?:Markdown|ContentParts|Parts\/renderers)\.tsx|Chat\/Messages\/hosts\.ts)$/;

export function lazyChunkGuard(): Plugin {
  return {
    name: 'lazy-chunk-guard',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = new Map<string, Rollup.OutputChunk>();
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') {
          chunks.set(output.fileName, output);
        }
      }
      /* Everything an entry loads before any `import()`: its static import closure. */
      const boot = new Set<string>();
      const pending = [...chunks.values()].filter((chunk) => chunk.isEntry).map((c) => c.fileName);
      while (pending.length > 0) {
        const fileName = pending.pop() as string;
        if (boot.has(fileName)) {
          continue;
        }
        boot.add(fileName);
        pending.push(...(chunks.get(fileName)?.imports ?? []));
      }
      const leaks: string[] = [];
      for (const fileName of boot) {
        for (const id of chunks.get(fileName)?.moduleIds ?? []) {
          const path = id.replace(/\\/g, '/');
          const match = path.match(LAZY_ONLY_PACKAGES);
          if (match) {
            leaks.push(`${match[0].slice(14, -1)} in ${fileName}`);
          }
          const module = path.match(LAZY_ONLY_MODULES);
          if (module) {
            leaks.push(`${module[0].slice(1)} in ${fileName}`);
          }
        }
      }
      if (leaks.length > 0) {
        this.error(
          `Lazy-only libraries or modules reached by static imports at boot: ${[...new Set(leaks)].join(', ')}. ` +
            'A chunk rule in vite.config.ts probably grouped them with code the boot path imports.',
        );
      }
    },
  };
}

interface SourcemapExclude {
  excludeNodeModules?: boolean;
}

export function sourcemapExclude(opts?: SourcemapExclude): Plugin {
  return {
    name: 'sourcemap-exclude',
    transform(code: string, id: string) {
      if (opts?.excludeNodeModules && id.includes('node_modules')) {
        return {
          code,
          // https://github.com/rollup/rollup/blob/master/docs/plugin-development/index.md#source-code-transformations
          map: { mappings: '' },
        };
      }
    },
  };
}

/**
 * Production builds set `publicDir: false`, so nothing under public/ reaches dist on its
 * own. This copies what the server actually has to serve: all of public/assets (the PWA
 * icons plus the endpoint, tool and language logos referenced at runtime) and robots.txt.
 * The font files live in the component library (`packages/client/src/theme/fonts`) and are
 * emitted as bundle assets through the `@font-face` rules `tokens.css` imports, so only their
 * licence texts are copied, next to them in assets/fonts: the SIL OFL lets a font be
 * redistributed only with its licence.
 *
 * The copy MUST happen inside the build. vite-plugin-pwa globs dist/ for
 * `workbox.globPatterns` from its `closeBundle` hook, which runs after every plugin's
 * `writeBundle`, so copying here is what lets the `assets/*.png` icon patterns match. An
 * `npm run build && node scripts/post-build.cjs` chain cannot: it runs after the service
 * worker has already been generated, so the icons were silently absent from the precache
 * manifest.
 */
export function copyPublicAssets(): Plugin {
  const publicDir = path.resolve(import.meta.dirname, 'public');
  const fontsDir = path.resolve(import.meta.dirname, '../packages/client/src/theme/fonts');
  let outDir = path.resolve(import.meta.dirname, 'dist');
  return {
    name: 'copy-public-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      await fs.promises.cp(path.join(publicDir, 'assets'), path.join(outDir, 'assets'), {
        recursive: true,
      });
      await fs.promises.copyFile(
        path.join(publicDir, 'robots.txt'),
        path.join(outDir, 'robots.txt'),
      );
      const licences = (await fs.promises.readdir(fontsDir)).filter((name) =>
        name.endsWith('.txt'),
      );
      await fs.promises.mkdir(path.join(outDir, 'assets', 'fonts'), { recursive: true });
      await Promise.all(
        licences.map((name) =>
          fs.promises.copyFile(
            path.join(fontsDir, name),
            path.join(outDir, 'assets', 'fonts', name),
          ),
        ),
      );
    },
  };
}
