import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, Database, CheckCircle2, ChevronDown, ChevronUp } from 'lucide-react';

export interface DopameHealthResponse {
  ok?: boolean;
  ready?: boolean;
  bootError?: string | null;
  mongo?: {
    connected: boolean;
    uri?: string;
    error?: string | null;
  };
  meilisearch?: {
    connected: boolean;
    mode?: string;
    url?: string;
  };
  mockModel?: {
    enabled: boolean;
    endpoint?: string;
    models?: string[];
  };
}

declare global {
  interface Window {
    __dopameHealth?: DopameHealthResponse | null;
  }
}

const HEALTH_EVENT = 'dopame:health-refresh';

export function triggerDopameHealthRefresh(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(HEALTH_EVENT));
  }
}

export default function DopameHealthBanner() {
  const [health, setHealth] = useState<DopameHealthResponse | null>(null);
  const [uriInput, setUriInput] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>('');

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/dopame/health', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return;
      }
      const data = (await res.json()) as DopameHealthResponse;
      window.__dopameHealth = data;
      setHealth(data);
      if (data.mongo?.uri) {
        setUriInput((prev) => prev || data.mongo?.uri || '');
      }
    } catch {
      // Backend may still be booting; retry on next poll
    }
  }, []);

  useEffect(() => {
    void fetchHealth();
    const onRefresh = () => {
      void fetchHealth();
    };
    window.addEventListener(HEALTH_EVENT, onRefresh);
    return () => {
      window.removeEventListener(HEALTH_EVENT, onRefresh);
    };
  }, [fetchHealth]);

  // Poll while MongoDB is offline, backend is not ready yet, or before first response arrives
  useEffect(() => {
    if (health?.mongo?.connected === true && health?.ready !== false) {
      return;
    }
    const id = window.setInterval(() => {
      void fetchHealth();
    }, 8000);
    return () => window.clearInterval(id);
  }, [health?.mongo?.connected, health?.ready, fetchHealth]);

  const handleReconnect = async (e?: React.FormEvent) => {
    if (e) {
      e.preventDefault();
    }
    setReconnecting(true);
    setStatusMessage('Reconnecting to MongoDB...');
    try {
      const body: Record<string, string> = {};
      if (uriInput.trim()) {
        body.uri = uriInput.trim();
      }
      const res = await fetch('/api/dopame/mongo-reconnect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as DopameHealthResponse & {
        message?: string;
        error?: string;
      };
      if (res.ok && data.mongo?.connected) {
        window.__dopameHealth = data;
        setHealth(data);
        setStatusMessage('Connected to MongoDB. Reloading LibreChat...');
        window.setTimeout(() => {
          window.location.reload();
        }, 400);
      } else {
        setHealth((prev) => (data.mongo ? { ...prev, ...data } : prev));
        setStatusMessage(
          data.mongo?.error ||
            data.error ||
            data.message ||
            'MongoDB is still unreachable. Start mongod and try again.',
        );
      }
    } catch (err) {
      setStatusMessage(
        err instanceof Error ? err.message : 'Failed to reach LibreChat backend health endpoint.',
      );
    } finally {
      setReconnecting(false);
    }
  };

  const mongoOffline = health?.mongo?.connected === false;
  const backendBootFailed =
    health?.mongo?.connected === true && health?.ready === false && Boolean(health?.bootError);

  if (!health || (!mongoOffline && !backendBootFailed)) {
    return null;
  }

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="dopame-mongo-offline-banner"
      className="fixed inset-x-0 top-0 z-[120] border-b border-amber-500/40 bg-amber-50/95 px-4 py-3 text-amber-950 shadow-md backdrop-blur dark:border-amber-400/30 dark:bg-zinc-900/95 dark:text-amber-100"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-2.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden="true"
            />
            <div className="min-w-0 text-sm">
              <p className="font-semibold">
                {mongoOffline
                  ? 'MongoDB is not connected — local MongoDB service required'
                  : 'LibreChat backend failed to initialize'}
              </p>
              {mongoOffline ? (
                <p className="mt-0.5 text-xs opacity-90">
                  LibreChat stores accounts, conversations, and presets in your local MongoDB
                  instance (not bundled due to SSPL). Start MongoDB (e.g.{' '}
                  <code className="rounded bg-black/10 px-1 py-0.5 font-mono dark:bg-white/10">
                    sudo systemctl start mongodb
                  </code>{' '}
                  or{' '}
                  <code className="rounded bg-black/10 px-1 py-0.5 font-mono dark:bg-white/10">
                    mongod --dbpath ~/mongodb-data
                  </code>
                  ) and reconnect.
                </p>
              ) : (
                <p className="mt-0.5 text-xs opacity-90">
                  MongoDB is reachable, but LibreChat backend initialization reported an error. Click
                  Retry Connection to re-run startup.
                </p>
              )}
              {(health.mongo?.error || health.bootError) && (
                <p className="mt-1 font-mono text-xs text-red-700 dark:text-red-300">
                  Details: {mongoOffline ? health.mongo?.error || health.bootError : health.bootError}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
              aria-label="Configure MongoDB connection URI"
              className="inline-flex items-center gap-1 rounded-md border border-amber-700/30 bg-white/70 px-2.5 py-1.5 text-xs font-medium text-amber-950 hover:bg-white dark:border-amber-300/20 dark:bg-zinc-800 dark:text-amber-100 dark:hover:bg-zinc-700"
            >
              <Database className="size-3.5" aria-hidden="true" />
              <span>Configure URI</span>
              {showAdvanced ? (
                <ChevronUp className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleReconnect()}
              disabled={reconnecting}
              aria-label="Retry MongoDB connection"
              data-testid="dopame-mongo-retry-button"
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
            >
              <RefreshCw
                className={`size-3.5 ${reconnecting ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{reconnecting ? 'Reconnecting...' : 'Retry Connection'}</span>
            </button>
          </div>
        </div>

        {showAdvanced && (
          <form
            onSubmit={(e) => void handleReconnect(e)}
            aria-label="MongoDB connection settings"
            className="flex flex-wrap items-end gap-2 border-t border-amber-500/20 pt-2"
          >
            <div className="min-w-[260px] flex-1">
              <label
                htmlFor="dopame-mongo-uri"
                className="mb-1 block text-xs font-medium opacity-90"
              >
                MongoDB URI (Unix socket or TCP)
              </label>
              <input
                id="dopame-mongo-uri"
                type="text"
                value={uriInput}
                onChange={(e) => setUriInput(e.target.value)}
                placeholder="mongodb://127.0.0.1:27017/LibreChat"
                className="w-full rounded-md border border-amber-700/30 bg-white px-2.5 py-1.5 font-mono text-xs text-zinc-900 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
              />
            </div>
            <button
              type="submit"
              disabled={reconnecting}
              aria-label="Apply MongoDB URI and reconnect"
              className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-60 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
            >
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              <span>Save &amp; Connect</span>
            </button>
          </form>
        )}

        {statusMessage && (
          <p role="status" aria-live="polite" className="text-xs font-medium">
            {statusMessage}
          </p>
        )}
      </div>
    </div>
  );
}
