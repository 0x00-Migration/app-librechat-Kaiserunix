import fs from 'node:fs';
import { MongoClient } from 'mongodb';
import { saveCustomMongoUri } from './secrets';

export interface MongoStatus {
  connected: boolean;
  uri: string | null;
  candidates: string[];
  error: string | null;
  lastAttemptAt: string | null;
}

const LINUX_SOCKET_CANDIDATES = [
  '/tmp/mongodb-27017.sock',
  '/run/mongodb/mongodb-27017.sock',
  '/var/run/mongodb/mongodb-27017.sock',
];

const DEFAULT_TCP_URI = 'mongodb://127.0.0.1:27017/LibreChat';

export function redactMongoCredentials(input: string): string {
  return input.replace(/(mongodb(?:\+srv)?:\/\/)([^/@\s]+)@/gi, '$1***@');
}

export function buildMongoCandidates(options: {
  explicitUri?: string;
  savedUri?: string;
}): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const add = (uri?: string | null) => {
    const trimmed = uri?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      list.push(trimmed);
    }
  };

  add(options.explicitUri);
  add(options.savedUri);

  // Official Dopame rule: prefer AF_UNIX socket on Linux/macOS when present,
  // then fall back to 127.0.0.1:27017.
  if (process.platform !== 'win32') {
    for (const sockPath of LINUX_SOCKET_CANDIDATES) {
      try {
        if (fs.existsSync(sockPath)) {
          add(`mongodb://${encodeURIComponent(sockPath)}/LibreChat`);
        }
      } catch {
        // Ignore stat failures
      }
    }
  }

  add(DEFAULT_TCP_URI);
  return list;
}

async function probeMongoUri(uri: string, timeoutMs = 3500): Promise<void> {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: timeoutMs,
    connectTimeoutMS: timeoutMs,
    socketTimeoutMS: timeoutMs,
    maxPoolSize: 1,
  });
  try {
    await client.connect();
    await client.db().command({ ping: 1 });
  } finally {
    await client.close().catch(() => undefined);
  }
}

export class MongoConnectionManager {
  private status: MongoStatus = {
    connected: false,
    uri: null,
    candidates: [],
    error: null,
    lastAttemptAt: null,
  };
  private inFlight: Promise<MongoStatus> | null = null;
  private attemptSeq = 0;
  private dataDir: string;
  private savedUri?: string;

  constructor(dataDir: string, savedUri?: string) {
    this.dataDir = dataDir;
    this.savedUri = savedUri;
  }

  getStatus(): MongoStatus {
    return {
      ...this.status,
      uri: this.status.uri ? redactMongoCredentials(this.status.uri) : null,
      candidates: this.status.candidates.map(redactMongoCredentials),
      error: this.status.error ? redactMongoCredentials(this.status.error) : null,
    };
  }

  getActiveRawUri(): string | null {
    return this.status.uri;
  }

  getSavedUri(): string | null {
    return this.savedUri || null;
  }

  matchesConfiguredUri(candidate: string): boolean {
    const trimmed = candidate.trim();
    if (!trimmed) return true;
    const known = [this.status.uri, this.savedUri].filter((u): u is string => Boolean(u));
    return known.some((u) => u === trimmed || redactMongoCredentials(u) === trimmed);
  }

  markConnected(uri: string): void {
    this.status = {
      ...this.status,
      connected: true,
      uri,
      error: null,
      lastAttemptAt: new Date().toISOString(),
    };
  }

  markDisconnected(error: string): void {
    this.status = {
      ...this.status,
      connected: false,
      error,
      lastAttemptAt: new Date().toISOString(),
    };
  }

  async discover(overrideUri?: string): Promise<MongoStatus> {
    if (this.inFlight && !overrideUri) {
      return this.inFlight;
    }

    const mySeq = ++this.attemptSeq;

    const run = async (): Promise<MongoStatus> => {
      let validatedOverride: string | undefined;
      if (overrideUri) {
        const trimmed = overrideUri.trim();
        if (!/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
          const err = 'Invalid MongoDB URI: must start with mongodb:// or mongodb+srv://';
          if (mySeq === this.attemptSeq) {
            this.status = {
              ...this.status,
              connected: false,
              error: err,
              lastAttemptAt: new Date().toISOString(),
            };
          }
          return this.getStatus();
        }
        validatedOverride = trimmed;
      }

      const candidates = buildMongoCandidates({
        explicitUri: validatedOverride || process.env.MONGO_URI_OVERRIDE || process.env.MONGO_URI,
        savedUri: this.savedUri,
      });

      let lastError = 'MongoDB is not reachable on any configured address.';
      for (const uri of candidates) {
        try {
          await probeMongoUri(uri, 3500);
          process.env.MONGO_URI = uri;
          if (validatedOverride && uri === validatedOverride) {
            saveCustomMongoUri(this.dataDir, validatedOverride);
            this.savedUri = validatedOverride;
          }
          if (mySeq === this.attemptSeq || !this.status.connected) {
            this.status = {
              connected: true,
              uri,
              candidates,
              error: null,
              lastAttemptAt: new Date().toISOString(),
            };
          }
          return this.getStatus();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = `${redactMongoCredentials(uri)}: ${msg}`;
        }
      }

      // Never allow a stale failed probe to clobber a newer successful connection.
      if (mySeq === this.attemptSeq && !this.status.connected) {
        this.status = {
          connected: false,
          uri: candidates[0] ?? DEFAULT_TCP_URI,
          candidates,
          error: lastError,
          lastAttemptAt: new Date().toISOString(),
        };
      }
      return this.getStatus();
    };

    const p = run().finally(() => {
      if (this.inFlight === p) {
        this.inFlight = null;
      }
    });
    this.inFlight = p;
    return p;
  }
}
