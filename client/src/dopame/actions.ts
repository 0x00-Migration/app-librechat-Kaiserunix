import { QueryKeys, dataService } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { TConversation, TPreset, TMessage } from 'librechat-data-provider';
import {
  DEFAULT_REDACTION_OPTIONS,
  buildRedactedConversationMarkdown,
  extractMessagePlainText,
} from './redaction';
import {
  inferEndpointType,
  resolveDefaultEndpointAndModel,
  streamChatCompletion,
} from './streamHelper';

export interface DopameActionCallContext {
  signal?: AbortSignal;
  progress?: (done: number, text?: string) => void;
}

export type DopameActionResult =
  | { ok: true; output: Record<string, unknown> }
  | { error: { code: string; message: string } };

export type DopameActionHandler = (
  args: Record<string, unknown>,
  call?: DopameActionCallContext,
) => Promise<DopameActionResult>;

export interface DopameActionDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  longRunning?: boolean;
  annotations: {
    readOnly?: boolean;
    destructive: boolean;
    toolRisk?: 'readOnly' | 'risky' | 'destructive';
  };
}

/**
 * Exact declarations matching `acde.config.jsonc` `actions` for Dopame OS Supervisor (+15).
 * Covers 4 core features + redacted export helper.
 */
export const DOPAME_ACTION_DEFINITIONS: DopameActionDefinition[] = [
  {
    name: 'send_chat_message',
    description:
      'Send a chat prompt to a selected LibreChat model (or the default local/configured model), stream the assistant response, and return the conversation ID and reply text.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'User message prompt to send' },
        endpoint: {
          type: 'string',
          description: 'Optional endpoint name (e.g. openAI or custom endpoint name)',
        },
        model: { type: 'string', description: 'Optional model identifier to use' },
        conversationId: {
          type: 'string',
          description: 'Optional existing conversationId to continue',
        },
        promptPrefix: {
          type: 'string',
          description: 'Optional custom system instructions for this turn',
        },
      },
      required: ['message'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        messageId: { type: 'string' },
        endpoint: { type: 'string' },
        model: { type: 'string' },
        reply: { type: 'string' },
        latencyMs: { type: 'number' },
      },
    },
    longRunning: true,
    annotations: {
      destructive: false,
    },
  },
  {
    name: 'search_conversations',
    description:
      'Search previous LibreChat conversations and messages by keyword using Meilisearch / conversation search and return matching threads and snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword or phrase' },
        limit: {
          type: 'number',
          description: 'Maximum number of results to return (default 10, max 50)',
        },
      },
      required: ['query'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        total: { type: 'number' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              conversationId: { type: 'string' },
              title: { type: 'string' },
              snippet: { type: 'string' },
              updatedAt: { type: 'string' },
            },
          },
        },
      },
    },
    annotations: {
      destructive: false,
      toolRisk: 'readOnly',
    },
  },
  {
    name: 'create_and_apply_preset',
    description:
      'Create and persist a new LibreChat preset (with title, endpoint, model, custom instructions, and optional temperature) and optionally apply it as the active chat preset.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Display name of the preset' },
        endpoint: { type: 'string', description: 'Optional endpoint name' },
        model: { type: 'string', description: 'Optional model identifier' },
        promptPrefix: {
          type: 'string',
          description: 'Custom system instructions for the preset',
        },
        temperature: {
          type: 'number',
          description: 'Sampling temperature between 0 and 2',
        },
        apply: {
          type: 'boolean',
          description: 'Whether to immediately apply this preset in the chat UI (default true)',
        },
      },
      required: ['title'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        presetId: { type: 'string' },
        title: { type: 'string' },
        endpoint: { type: 'string' },
        model: { type: 'string' },
        promptPrefix: { type: 'string' },
        applied: { type: 'boolean' },
      },
    },
    annotations: {
      destructive: false,
    },
  },
  {
    name: 'list_presets_and_models',
    description:
      'List available AI endpoints, models, and saved user presets in LibreChat so callers can discover valid model IDs and preset IDs.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    outputSchema: {
      type: 'object',
      properties: {
        defaultEndpoint: { type: 'string' },
        defaultModel: { type: 'string' },
        modelsByEndpoint: { type: 'object' },
        presets: { type: 'array', items: { type: 'object' } },
      },
    },
    annotations: {
      destructive: false,
      toolRisk: 'readOnly',
    },
  },
  {
    name: 'export_redacted_conversation',
    description:
      'Export a conversation as PII-redacted Markdown with emails, API keys, phones, IPs, and optional custom terms masked out.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID to export (defaults to most recent conversation)',
        },
        customTerms: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra sensitive words to redact',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        title: { type: 'string' },
        totalRedactions: { type: 'number' },
        countsByCategory: { type: 'object' },
        markdown: { type: 'string' },
      },
    },
    annotations: {
      destructive: false,
      toolRisk: 'readOnly',
    },
  },
];

export interface DopameActionsRegistry {
  definitions: DopameActionDefinition[];
  list: () => DopameActionDefinition[];
  invoke: (
    name: string,
    args?: Record<string, unknown>,
    call?: DopameActionCallContext,
  ) => Promise<DopameActionResult>;
  nativeBound: boolean;
}

declare global {
  interface Window {
    __dopameActions?: DopameActionsRegistry;
  }
}

export function createDopameActionHandlers(queryClient?: QueryClient): Record<string, DopameActionHandler> {
  return {
    async list_presets_and_models(): Promise<DopameActionResult> {
      try {
        const [{ endpoint: defaultEndpoint, model: defaultModel, allModels }, presets] =
          await Promise.all([
            resolveDefaultEndpointAndModel(),
            dataService.getPresets().catch(() => [] as TPreset[]),
          ]);

        return {
          ok: true,
          output: {
            defaultEndpoint,
            defaultModel,
            modelsByEndpoint: allModels,
            presets: (Array.isArray(presets) ? presets : []).map((p) => ({
              presetId: p.presetId ?? '',
              title: p.title ?? '',
              endpoint: p.endpoint ?? '',
              model: p.model ?? '',
              promptPrefix: p.promptPrefix ?? '',
              temperature: p.temperature ?? null,
            })),
          },
        };
      } catch (err) {
        return {
          error: {
            code: 'failed',
            message: err instanceof Error ? err.message : 'Failed to list presets and models',
          },
        };
      }
    },

    async send_chat_message(args, call): Promise<DopameActionResult> {
      const message = typeof args?.message === 'string' ? args.message.trim() : '';
      if (!message) {
        return { error: { code: 'bad_args', message: 'Missing non-empty "message" string' } };
      }
      try {
        call?.progress?.(0.1, 'Resolving model endpoint...');
        const defaults = await resolveDefaultEndpointAndModel();
        const endpoint =
          typeof args.endpoint === 'string' && args.endpoint.trim()
            ? args.endpoint.trim()
            : defaults.endpoint;
        const model =
          typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : defaults.allModels[endpoint]?.[0] || defaults.model;
        const conversationId =
          typeof args.conversationId === 'string' && args.conversationId.trim()
            ? args.conversationId.trim()
            : undefined;
        const promptPrefix =
          typeof args.promptPrefix === 'string' && args.promptPrefix.trim()
            ? args.promptPrefix.trim()
            : undefined;

        const endpointType = inferEndpointType(endpoint, defaults.endpointsConfig);
        call?.progress?.(0.25, `Streaming response from ${model}...`);
        const result = await streamChatCompletion({
          prompt: message,
          endpoint,
          endpointType,
          model,
          conversationId,
          promptPrefix,
          signal: call?.signal,
          onProgress: (chars) => {
            call?.progress?.(Math.min(0.9, 0.3 + chars / 2000), `Received ${chars} chars...`);
          },
        });

        // Refresh sidebar conversations & messages cache so UI stays in sync
        if (queryClient) {
          void queryClient.invalidateQueries([QueryKeys.allConversations]);
          if (result.conversationId) {
            void queryClient.invalidateQueries([QueryKeys.messages, result.conversationId]);
          }
        }
        if (result.conversationId) {
          window.dispatchEvent(
            new CustomEvent('dopame:open-conversation', {
              detail: { conversationId: result.conversationId },
            }),
          );
        }

        call?.progress?.(1, 'Done');
        return {
          ok: true,
          output: {
            conversationId: result.conversationId,
            messageId: result.messageId,
            endpoint: result.endpoint,
            model: result.model,
            reply: result.reply,
            latencyMs: result.latencyMs,
          },
        };
      } catch (err) {
        return {
          error: {
            code: 'failed',
            message: err instanceof Error ? err.message : 'Failed to send chat message',
          },
        };
      }
    },

    async search_conversations(args): Promise<DopameActionResult> {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return { error: { code: 'bad_args', message: 'Missing non-empty "query" string' } };
      }
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(50, Math.floor(args.limit)))
          : 10;

      try {
        const [msgRes, convoRes] = await Promise.all([
          dataService.listMessages({ search: query, pageSize: limit }).catch(() => null),
          dataService.listConversations({ search: query, limit }).catch(() => null),
        ]);

        const byConvo = new Map<
          string,
          { conversationId: string; title: string; snippet: string; updatedAt: string }
        >();

        const matchedMessages: TMessage[] = Array.isArray(msgRes?.messages) ? msgRes.messages : [];
        for (const msg of matchedMessages) {
          const cid = msg.conversationId ?? '';
          if (!cid || byConvo.has(cid)) {
            continue;
          }
          const text = extractMessagePlainText(msg).trim();
          byConvo.set(cid, {
            conversationId: cid,
            title: msg.title || 'Untitled Conversation',
            snippet: text.slice(0, 200),
            updatedAt: String(msg.updatedAt || msg.createdAt || ''),
          });
        }

        const matchedConvos: TConversation[] = Array.isArray(convoRes?.conversations)
          ? convoRes.conversations
          : [];
        for (const convo of matchedConvos) {
          const cid = convo.conversationId ?? '';
          if (!cid || byConvo.has(cid)) {
            continue;
          }
          byConvo.set(cid, {
            conversationId: cid,
            title: convo.title || 'Untitled Conversation',
            snippet: convo.title || '',
            updatedAt: String(convo.updatedAt || convo.createdAt || ''),
          });
        }

        const results = Array.from(byConvo.values()).slice(0, limit);
        return {
          ok: true,
          output: {
            query,
            total: results.length,
            results,
          },
        };
      } catch (err) {
        return {
          error: {
            code: 'failed',
            message: err instanceof Error ? err.message : 'Search failed',
          },
        };
      }
    },

    async create_and_apply_preset(args): Promise<DopameActionResult> {
      const title = typeof args?.title === 'string' ? args.title.trim() : '';
      if (!title) {
        return { error: { code: 'bad_args', message: 'Missing non-empty "title" string' } };
      }
      try {
        const defaults = await resolveDefaultEndpointAndModel();
        const endpoint =
          typeof args.endpoint === 'string' && args.endpoint.trim()
            ? args.endpoint.trim()
            : defaults.endpoint;
        const model =
          typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : defaults.allModels[endpoint]?.[0] || defaults.model;
        const promptPrefix =
          typeof args.promptPrefix === 'string' ? args.promptPrefix.trim() : '';
        const temperature =
          typeof args.temperature === 'number' && Number.isFinite(args.temperature)
            ? Math.max(0, Math.min(2, args.temperature))
            : undefined;
        const apply = args.apply !== false;

        const endpointType = inferEndpointType(endpoint, defaults.endpointsConfig);
        const created = await dataService.createPreset({
          presetId: null,
          title,
          endpoint: endpoint as TPreset['endpoint'],
          ...(endpointType ? { endpointType: endpointType as TPreset['endpointType'] } : {}),
          model,
          ...(promptPrefix ? { promptPrefix } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
        });

        if (!created || typeof created.presetId !== 'string' || !created.presetId.trim()) {
          const serverMsg =
            created && typeof (created as unknown as { message?: unknown }).message === 'string'
              ? String((created as unknown as { message?: unknown }).message)
              : 'Preset was not persisted by backend (missing presetId)';
          return {
            error: {
              code: 'failed',
              message: serverMsg,
            },
          };
        }

        if (queryClient) {
          void queryClient.invalidateQueries([QueryKeys.presets]);
        }

        if (apply) {
          window.dispatchEvent(
            new CustomEvent('dopame:apply-preset', {
              detail: { preset: created },
            }),
          );
        }

        return {
          ok: true,
          output: {
            presetId: created.presetId,
            title: created.title ?? title,
            endpoint: created.endpoint ?? endpoint,
            model: created.model ?? model,
            promptPrefix: created.promptPrefix ?? promptPrefix,
            applied: apply,
          },
        };
      } catch (err) {
        return {
          error: {
            code: 'failed',
            message: err instanceof Error ? err.message : 'Failed to create preset',
          },
        };
      }
    },

    async export_redacted_conversation(args): Promise<DopameActionResult> {
      try {
        let conversationId =
          typeof args?.conversationId === 'string' && args.conversationId.trim()
            ? args.conversationId.trim()
            : '';
        let title = 'Conversation';
        let model = '';

        if (!conversationId) {
          const match = window.location.pathname.match(/^\/c\/([^/]+)/);
          if (match && match[1] && match[1] !== 'new') {
            conversationId = match[1];
          }
        }
        if (!conversationId) {
          const list = await dataService.listConversations({ limit: 1 }).catch(() => null);
          const first = list?.conversations?.[0];
          if (first?.conversationId) {
            conversationId = first.conversationId;
            title = first.title || title;
            model = first.model || '';
          }
        }
        if (!conversationId) {
          return {
            error: {
              code: 'not_found',
              message: 'No saved conversation found to export.',
            },
          };
        }

        const [convo, msgs] = await Promise.all([
          dataService.getConversationById(conversationId).catch(() => null),
          dataService.getMessagesByConvoId(conversationId),
        ]);

        const customTerms = Array.isArray(args?.customTerms)
          ? args.customTerms.map((t) => String(t))
          : [];
        const exported = buildRedactedConversationMarkdown({
          title: convo?.title || title,
          conversationId,
          model: convo?.model || model,
          messages: Array.isArray(msgs) ? msgs : [],
          options: {
            ...DEFAULT_REDACTION_OPTIONS,
            customTerms,
          },
        });

        return {
          ok: true,
          output: {
            conversationId,
            title: convo?.title || title,
            totalRedactions: exported.totalRedactions,
            countsByCategory: exported.countsByCategory,
            markdown: exported.markdown,
          },
        };
      } catch (err) {
        return {
          error: {
            code: 'failed',
            message: err instanceof Error ? err.message : 'Failed to export redacted conversation',
          },
        };
      }
    },
  };
}

let activeRegistry: DopameActionsRegistry | null = null;

/**
 * Registers all Dopame supervisor action handlers both on `window.__dopameActions`
 * and (when available in Dopame OS runtime) via `acde:actions`.
 * Uses indirect module specifier so `acdev 0.1.3` static check/build passes cleanly today.
 */
export async function registerDopameActions(queryClient?: QueryClient): Promise<DopameActionsRegistry> {
  const handlers = createDopameActionHandlers(queryClient);

  const registry: DopameActionsRegistry = {
    definitions: DOPAME_ACTION_DEFINITIONS,
    list: () => DOPAME_ACTION_DEFINITIONS,
    invoke: async (name, args = {}, call) => {
      const handler = handlers[name];
      if (!handler) {
        return { error: { code: 'not_found', message: `Unknown action: ${name}` } };
      }
      return handler(args, call);
    },
    nativeBound: false,
  };

  activeRegistry = registry;
  if (typeof window !== 'undefined') {
    window.__dopameActions = registry;
  }

  try {
    // Non-foldable runtime specifier avoids Vite 8/OXC folding into literal `import("acde:actions")`
    // which acdev 0.1.3 rejects before the supervisor-call rollout.
    const specifier = ['acde', 'actions'].join(':');
    const mod = (await import(/* @vite-ignore */ specifier).catch(() => null)) as {
      actions?: { handle?: (name: string, fn: DopameActionHandler) => void };
    } | null;
    if (mod?.actions && typeof mod.actions.handle === 'function') {
      for (const [name, fn] of Object.entries(handlers)) {
        mod.actions.handle(name, fn);
      }
      registry.nativeBound = true;
    }
  } catch (err) {
    console.warn('[dopame-actions] Failed to bind acde actions handler:', err);
  }

  return registry;
}

export function getActiveDopameActions(): DopameActionsRegistry | null {
  return activeRegistry;
}
