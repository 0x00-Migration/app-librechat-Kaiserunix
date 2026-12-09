import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MeilisearchManager,
  STANDARD_LINUX_LOADER,
  isPortBindFailure,
  parseNixOsLoaderFromProcMaps,
  resolveLinuxSpawnCommand,
} from '../acde-backend/meilisearch';

const NIXOS_GLIBC_DIR = '/nix/store/4nlgxhb09sdr51nc9hdm8az5b08vzkgx-glibc-2.39-52/lib';
const NIXOS_GCC_LIB_DIR = '/nix/store/8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f-gcc-13.2.0-lib/lib';
const NIXOS_LOADER_PATH = `${NIXOS_GLIBC_DIR}/ld-linux-x86-64.so.2`;

const SAMPLE_NIXOS_PROC_MAPS = [
  '55a1b2c00000-55a1b6000000 r-xp 00000000 00:1a 1001                       /nix/store/aaaa1111-bun-1.4.5/bin/bun',
  `7f8a10000000-7f8a10028000 r--p 00000000 00:1a 1002                       ${NIXOS_GLIBC_DIR}/libc.so.6`,
  `7f8a10028000-7f8a10180000 r-xp 00028000 00:1a 1002                       ${NIXOS_GLIBC_DIR}/libc.so.6`,
  `7f8a10200000-7f8a10204000 r--p 00000000 00:1a 1003                       ${NIXOS_GLIBC_DIR}/libm.so.6`,
  `7f8a10400000-7f8a10402000 r--p 00000000 00:1a 1004                       ${NIXOS_GCC_LIB_DIR}/libgcc_s.so.1`,
  `7f8a10600000-7f8a10605000 r-xp 00000000 00:1a 1005                       ${NIXOS_GCC_LIB_DIR}/libstdc++.so.6.0.32`,
  `7f8a10800000-7f8a10801000 r-xp 00000000 00:1a 1006                       ${NIXOS_LOADER_PATH}`,
  '7f8a10900000-7f8a10902000 r--p 00000000 00:1a 1007                       /nix/store/deadbeef-old-lib/lib/libfoo.so.1 (deleted)',
  '7f8a10a00000-7f8a10a04000 rw-p 00000000 00:00 0                          [heap]',
  '7ffd12340000-7ffd12361000 rw-p 00000000 00:00 0                          [stack]',
  '7ffd123fe000-7ffd12400000 r-xp 00000000 00:00 0                          [vdso]',
].join('\n');

describe('NixOS /proc/self/maps loader parser & spawn resolver', () => {
  it('extracts ld-linux-x86-64.so.2 and deduplicated libgcc_s/glibc dirs from NixOS /proc/self/maps', () => {
    const info = parseNixOsLoaderFromProcMaps(SAMPLE_NIXOS_PROC_MAPS);
    expect(info.ldLinuxPath).toBe(NIXOS_LOADER_PATH);
    expect(info.hasLibGcc).toBe(true);
    expect(info.libDirs).toEqual([NIXOS_GCC_LIB_DIR, NIXOS_GLIBC_DIR]);
    expect(info.libDirs.some((d) => d.includes('bun-1.4.5'))).toBe(false);
    expect(info.libDirs.some((d) => d.includes('deadbeef'))).toBe(false);
  });

  it('derives ld-linux-x86-64.so.2 beside libc.so.6 when loader path is symlinked or omitted', () => {
    const mapsOnlyLibc = [
      `7f8a10000000-7f8a10028000 r--p 00000000 00:1a 1002 ${NIXOS_GLIBC_DIR}/libc.so.6`,
      `7f8a10800000-7f8a10801000 r-xp 00000000 00:1a 1006 ${NIXOS_GLIBC_DIR}/ld-2.39.so`,
    ].join('\n');
    const info = parseNixOsLoaderFromProcMaps(mapsOnlyLibc);
    expect(info.ldLinuxPath).toBe(NIXOS_LOADER_PATH);
    expect(info.hasLibGcc).toBe(false);
    expect(info.libDirs).toEqual([NIXOS_GLIBC_DIR]);
  });

  it('spawns binary directly on standard Linux when /lib64/ld-linux-x86-64.so.2 exists', () => {
    const meiliArgs = ['--http-addr', '127.0.0.1:41234', '--no-analytics'];
    const cmd = resolveLinuxSpawnCommand('/data/bin/meilisearch', meiliArgs, {}, {
      platform: 'linux',
      existsSync: (p) => p === STANDARD_LINUX_LOADER,
    });
    expect(cmd).toEqual({
      command: '/data/bin/meilisearch',
      args: meiliArgs,
      viaLoader: false,
      libraryPath: null,
    });
  });

  it('spawns binary directly on non-Linux hosts', () => {
    const meiliArgs = ['--http-addr', '127.0.0.1:41234'];
    const cmd = resolveLinuxSpawnCommand('C:\\app\\meilisearch', meiliArgs, {}, {
      platform: 'win32',
      existsSync: () => false,
    });
    expect(cmd.viaLoader).toBe(false);
    expect(cmd.command).toBe('C:\\app\\meilisearch');
    expect(cmd.args).toEqual(meiliArgs);
  });

  it('invokes NixOS ld-linux-x86-64.so.2 --library-path when /lib64 loader is absent', () => {
    const binPath = '/home/user/.local/share/librechat/bin/meilisearch';
    const meiliArgs = ['--http-addr', '127.0.0.1:43210', '--db-path', '/data/meili'];
    const cmd = resolveLinuxSpawnCommand(
      binPath,
      meiliArgs,
      { LD_LIBRARY_PATH: '/custom/lib' },
      {
        platform: 'linux',
        existsSync: (p) => p === NIXOS_LOADER_PATH || p === `${NIXOS_GCC_LIB_DIR}/libgcc_s.so.1`,
        readFileSync: (p) => {
          if (p === '/proc/self/maps') return SAMPLE_NIXOS_PROC_MAPS;
          throw new Error(`Unexpected read: ${p}`);
        },
        readdirSync: () => [],
      },
    );

    expect(cmd.viaLoader).toBe(true);
    expect(cmd.command).toBe(NIXOS_LOADER_PATH);
    expect(cmd.libraryPath).toBe(`/custom/lib:${NIXOS_GCC_LIB_DIR}:${NIXOS_GLIBC_DIR}`);
    expect(cmd.args).toEqual([
      '--library-path',
      `/custom/lib:${NIXOS_GCC_LIB_DIR}:${NIXOS_GLIBC_DIR}`,
      binPath,
      ...meiliArgs,
    ]);
  });

  it('falls back to /nix/store scan for libgcc_s.so.1 when not yet mapped in /proc/self/maps', () => {
    const mapsWithoutLibGcc = [
      `7f8a10000000-7f8a10028000 r--p 00000000 00:1a 1002 ${NIXOS_GLIBC_DIR}/libc.so.6`,
      `7f8a10800000-7f8a10801000 r-xp 00000000 00:1a 1006 ${NIXOS_LOADER_PATH}`,
    ].join('\n');
    const gccLibgccDir = '/nix/store/9999aaaa-gcc-14.2.1-libgcc/lib';

    const cmd = resolveLinuxSpawnCommand('/data/bin/meilisearch', ['--no-analytics'], {}, {
      platform: 'linux',
      existsSync: (p) => p === NIXOS_LOADER_PATH || p === `${gccLibgccDir}/libgcc_s.so.1`,
      readFileSync: () => mapsWithoutLibGcc,
      readdirSync: (dir) =>
        dir === '/nix/store'
          ? ['1111-coreutils-9.5', '9999aaaa-gcc-14.2.1-libgcc']
          : [],
    });

    expect(cmd.viaLoader).toBe(true);
    expect(cmd.command).toBe(NIXOS_LOADER_PATH);
    expect(cmd.libraryPath).toBe(`${NIXOS_GLIBC_DIR}:${gccLibgccDir}`);
    expect(cmd.args.slice(0, 3)).toEqual([
      '--library-path',
      `${NIXOS_GLIBC_DIR}:${gccLibgccDir}`,
      '/data/bin/meilisearch',
    ]);
  });

  it('classifies port bind collisions vs non-retryable spawn/loader failures accurately', () => {
    expect(isPortBindFailure('Error: Address already in use (os error 98)', null)).toBe(true);
    expect(isPortBindFailure('Failed to bind 127.0.0.1:41234', null)).toBe(true);
    expect(isPortBindFailure('Address already in use', new Error('spawn ENOENT'))).toBe(false);
    expect(
      isPortBindFailure(
        'meilisearch: error while loading shared libraries: libgcc_s.so.1: cannot open shared object file',
        null,
      ),
    ).toBe(false);
    expect(isPortBindFailure('', null)).toBe(false);
  });
});

describe('MeilisearchManager fast-fail fallback (no 90s Bun ENOENT hang)', () => {
  const origFetch = globalThis.fetch;
  const savedEnv = {
    MEILI_HOST: process.env.MEILI_HOST,
    MEILI_MASTER_KEY: process.env.MEILI_MASTER_KEY,
    SEARCH: process.env.SEARCH,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-meili-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts retries immediately on missing binary ENOENT and falls back in <1000ms', async () => {
    const dataDir = makeTempDir();
    const missingBin = path.join(dataDir, 'nonexistent-meilisearch-binary');
    const manager = new MeilisearchManager();
    let spawnAttempts = 0;

    const startedAt = Date.now();
    const status = await manager.start({
      dataDir,
      webDistDir: dataDir,
      masterKey: 'test-master-key-123456',
      binaryPathOverride: missingBin,
      readyTimeoutMs: 18_000,
      onSpawnAttempt: () => {
        spawnAttempts += 1;
      },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(spawnAttempts).toBe(1);
    expect(elapsedMs).toBeLessThan(1000);
    expect(status).toEqual({
      connected: true,
      mode: 'in-process',
      url: 'http://acde-meili.local',
      error: null,
    });
    expect(process.env.MEILI_HOST).toBe('http://acde-meili.local');

    // Confirm the in-process fallback actually serves authenticated requests
    const healthRes = await fetch('http://acde-meili.local/health');
    expect(healthRes.ok).toBe(true);
    expect(await healthRes.json()).toEqual({ status: 'available' });

    const idxRes = await fetch('http://acde-meili.local/indexes', {
      headers: { Authorization: 'Bearer test-master-key-123456' },
    });
    expect(idxRes.ok).toBe(true);
  });

  const makeStderrExitCommand = (stderrMessage: string, exitCode: number) =>
    process.platform === 'win32'
      ? {
          command: 'cmd.exe',
          args: ['/d', '/s', '/c', `echo ${stderrMessage} 1>&2 & exit /b ${exitCode}`],
        }
      : {
          command: '/bin/sh',
          args: ['-c', `echo ${JSON.stringify(stderrMessage)} >&2; exit ${exitCode}`],
        };

  it('aborts retries immediately when binary exits with shared-library loader error', async () => {
    const dataDir = makeTempDir();
    const manager = new MeilisearchManager();
    let spawnAttempts = 0;
    const cmd = makeStderrExitCommand(
      'error while loading shared libraries: libgcc_s.so.1: cannot open shared object file',
      127,
    );

    const startedAt = Date.now();
    const status = await manager.start({
      dataDir,
      webDistDir: dataDir,
      masterKey: 'test-master-key-123456',
      binaryPathOverride: 'simulated-meilisearch',
      readyTimeoutMs: 18_000,
      resolveSpawnCommand: () => ({
        command: cmd.command,
        args: cmd.args,
        viaLoader: true,
        libraryPath: NIXOS_GLIBC_DIR,
      }),
      onSpawnAttempt: () => {
        spawnAttempts += 1;
      },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(spawnAttempts).toBe(1);
    expect(elapsedMs).toBeLessThan(1000);
    expect(status.connected).toBe(true);
    expect(status.mode).toBe('in-process');
  });

  it('preserves 5-attempt retry behavior ONLY on genuine port bind collisions', async () => {
    const dataDir = makeTempDir();
    const manager = new MeilisearchManager();
    let spawnAttempts = 0;
    const cmd = makeStderrExitCommand('Error: Address already in use (os error 98)', 1);

    const status = await manager.start({
      dataDir,
      webDistDir: dataDir,
      masterKey: 'test-master-key-123456',
      binaryPathOverride: 'simulated-meilisearch-bind-conflict',
      readyTimeoutMs: 5_000,
      resolveSpawnCommand: () => ({
        command: cmd.command,
        args: cmd.args,
        viaLoader: false,
        libraryPath: null,
      }),
      onSpawnAttempt: () => {
        spawnAttempts += 1;
      },
    });

    expect(spawnAttempts).toBe(5);
    expect(status.connected).toBe(true);
    expect(status.mode).toBe('in-process');
  });
});
