import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { Constants, EndpointURLs, EModelEndpoint, dataService } from 'librechat-data-provider';

export interface StreamCompletionParams {
  prompt: string;
  endpoint: string;
  endpointType?: string | null;
  model: string;
  conversationId?: string | null;
  parentMessageId?: string | null;
  promptPrefix?: string | null;
  temperature?: number | null;
  isTemporary?: boolean;
  signal?: AbortSignal;
  onProgress?: (chars: number, preview: string) => void;
}

export interface StreamCompletionResult {
  conversationId: string;
  messageId: string;
  model: string;
  endpoint: string;
  reply: string;
  latencyMs: number;
}

export function getAuthHeaderToken(): string {
  const header =
    (axios.defaults.headers.common?.Authorization as string | undefined) ||
    (axios.defaults.headers.common?.authorization as string | undefined) ||
    '';
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }
  return '';
}

export async function ensureAuthToken(): Promise<string> {
  const existing = getAuthHeaderToken();
  if (existing) {
    return existing;
  }
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as { token?: string };
      if (data?.token) {
        return data.token;
      }
    }
  } catch {
    // Ignore
  }
  return '';
}

function extractTextFromResponseMessage(msg: Record<string, unknown> | undefined): string {
  if (!msg) {
    return '';
  }
  if (typeof msg.text === 'string' && msg.text.length > 0) {
    return msg.text;
  }
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') {
        continue;
      }
      const p = part as Record<string, unknown>;
      if (typeof p.text === 'string') {
        parts.push(p.text);
      } else if (
        p.text &&
        typeof p.text === 'object' &&
        typeof (p.text as Record<string, unknown>).value === 'string'
      ) {
        parts.push(String((p.text as Record<string, unknown>).value));
      }
    }
    return parts.join('');
  }
  return '';
}

const BUILTIN_ENDPOINTS = new Set<string>(Object.values(EModelEndpoint));

export function inferEndpointType(
  endpoint: string,
  endpointsConfig?: Record<string, unknown> | null,
): string | undefined {
  const cfg = endpointsConfig?.[endpoint] as { type?: string } | undefined;
  if (cfg && typeof cfg.type === 'string' && cfg.type.trim()) {
    return cfg.type.trim();
  }
  if (endpoint && !BUILTIN_ENDPOINTS.has(endpoint)) {
    return EModelEndpoint.custom;
  }
  return undefined;
}

/**
 * Resolves a default working endpoint + model from LibreChat's live backend catalog.
 */
export async function resolveDefaultEndpointAndModel(): Promise<{
  endpoint: string;
  endpointType?: string;
  model: string;
  allModels: Record<string, string[]>;
  endpointsConfig: Record<string, unknown>;
}> {
  const [endpointsConfig, modelsConfig] = await Promise.all([
    dataService.getAIEndpoints().catch(() => ({} as Record<string, unknown>)),
    dataService.getModels().catch(() => ({} as Record<string, string[]>)),
  ]);

  const epMap = (endpointsConfig && typeof endpointsConfig === 'object'
    ? endpointsConfig
    : {}) as Record<string, unknown>;

  const allModels: Record<string, string[]> = {};
  if (modelsConfig && typeof modelsConfig === 'object') {
    for (const [ep, list] of Object.entries(modelsConfig)) {
      if (Array.isArray(list) && list.length > 0) {
        allModels[ep] = list.map((m) => String(m));
      }
    }
  }

  // Prefer configured local demo / openAI / first available endpoint with models
  const configuredKeys = Object.keys(epMap);
  const preferredOrder = [
    ...configuredKeys.filter((k) => /dopame|local|demo|mock/i.test(k)),
    ...Object.keys(allModels).filter((k) => /dopame|local|demo|mock/i.test(k)),
    EModelEndpoint.openAI,
    ...configuredKeys,
    ...Object.keys(allModels),
  ];

  for (const ep of preferredOrder) {
    const list = allModels[ep];
    if (list && list.length > 0) {
      return {
        endpoint: ep,
        endpointType: inferEndpointType(ep, epMap),
        model: list[0],
        allModels,
        endpointsConfig: epMap,
      };
    }
  }

  return {
    endpoint: EModelEndpoint.openAI,
    endpointType: undefined,
    model: 'dopame-demo-chat',
    allModels,
    endpointsConfig: epMap,
  };
}

/**
 * Sends a prompt through LibreChat's resumable SSE chat endpoint and collects the full streamed reply.
 */
export async function streamChatCompletion(
  params: StreamCompletionParams,
): Promise<StreamCompletionResult> {
  const startedAt = performance.now();
  const token = await ensureAuthToken();
  if (!token) {
    throw new Error('Authentication required: sign in to LibreChat first.');
  }

  const endpoint = params.endpoint;
  let endpointType = params.endpointType || undefined;
  if (!endpointType && endpoint && !BUILTIN_ENDPOINTS.has(endpoint)) {
    const epCfg = await dataService.getAIEndpoints().catch(() => ({} as Record<string, unknown>));
    endpointType = inferEndpointType(endpoint, epCfg as Record<string, unknown>);
  }
  const model = params.model;
  const userMessageId = uuidv4();
  const startUrl = `${EndpointURLs[EModelEndpoint.agents]}/${encodeURIComponent(endpoint)}`;

  const payload: Record<string, unknown> = {
    text: params.prompt,
    sender: 'User',
    clientTimestamp: new Date().toISOString(),
    isCreatedByUser: true,
    parentMessageId: params.parentMessageId || Constants.NO_PARENT,
    messageId: userMessageId,
    conversationId: params.conversationId || null,
    endpoint,
    ...(endpointType ? { endpointType } : {}),
    model,
    isTemporary: params.isTemporary === true,
    ...(params.promptPrefix ? { promptPrefix: params.promptPrefix } : {}),
    ...(typeof params.temperature === 'number' && Number.isFinite(params.temperature)
      ? { temperature: params.temperature }
      : {}),
  };

  const startRes = await fetch(startUrl, {
    method: 'POST',
    credentials: 'same-origin',
    signal: params.signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => startRes.statusText);
    throw new Error(`Chat start failed (${startRes.status}): ${errText.slice(0, 240)}`);
  }

  const contentType = startRes.headers.get('content-type') || '';
  let conversationId = params.conversationId || '';
  let messageId = '';
  let reply = '';

  const processSSEBody = async (response: Response) => {
    const reader = response.body?.getReader();
    if (!reader) {
      return;
    }
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';

      for (const rawFrame of frames) {
        const dataLines = rawFrame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) {
          continue;
        }
        const jsonStr = dataLines.join('\n');
        if (!jsonStr || jsonStr === '[DONE]') {
          continue;
        }
        try {
          const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
          if (typeof parsed.conversationId === 'string' && parsed.conversationId) {
            conversationId = parsed.conversationId;
          }
          if (parsed.final) {
            const respMsg = parsed.responseMessage as Record<string, unknown> | undefined;
            const convo = parsed.conversation as Record<string, unknown> | undefined;
            if (convo && typeof convo.conversationId === 'string') {
              conversationId = convo.conversationId;
            }
            if (respMsg) {
              if (typeof respMsg.messageId === 'string') {
                messageId = respMsg.messageId;
              }
              const finalText = extractTextFromResponseMessage(respMsg);
              if (finalText) {
                reply = finalText;
              }
            }
          } else if (typeof parsed.text === 'string') {
            reply = parsed.text;
            params.onProgress?.(reply.length, reply.slice(-120));
          } else if (
            parsed.event === 'on_message_delta' &&
            parsed.data &&
            typeof parsed.data === 'object'
          ) {
            const delta = (parsed.data as Record<string, unknown>).delta as
              | Record<string, unknown>
              | undefined;
            if (delta && Array.isArray(delta.content)) {
              for (const part of delta.content) {
                if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
                  reply += String((part as Record<string, unknown>).text);
                }
              }
              params.onProgress?.(reply.length, reply.slice(-120));
            }
          } else if (parsed.error) {
            const errMsg =
              typeof parsed.error === 'string'
                ? parsed.error
                : typeof (parsed.error as Record<string, unknown>).message === 'string'
                  ? String((parsed.error as Record<string, unknown>).message)
                  : 'Model stream returned an error';
            throw new Error(errMsg);
          }
        } catch (err) {
          if (err instanceof SyntaxError) {
            continue;
          }
          throw err;
        }
      }
    }
  };

  if (contentType.includes('text/event-stream')) {
    await processSSEBody(startRes);
  } else {
    const startData = (await startRes.json()) as {
      streamId?: string;
      conversationId?: string;
      responseMessage?: Record<string, unknown>;
    };
    if (startData.conversationId) {
      conversationId = startData.conversationId;
    }
    if (startData.streamId) {
      const streamUrl = `${EndpointURLs[EModelEndpoint.agents]}/stream/${encodeURIComponent(startData.streamId)}`;
      const streamRes = await fetch(streamUrl, {
        method: 'GET',
        credentials: 'same-origin',
        signal: params.signal,
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
      });
      if (!streamRes.ok) {
        const errText = await streamRes.text().catch(() => streamRes.statusText);
        throw new Error(`Stream attach failed (${streamRes.status}): ${errText.slice(0, 240)}`);
      }
      await processSSEBody(streamRes);
    } else if (startData.responseMessage) {
      reply = extractTextFromResponseMessage(startData.responseMessage);
      if (typeof startData.responseMessage.messageId === 'string') {
        messageId = startData.responseMessage.messageId;
      }
    }
  }

  // Fallback: if final frame didn't include text body, read latest persisted assistant message
  if (!reply && conversationId) {
    try {
      const msgs = await dataService.getMessagesByConvoId(conversationId);
      const lastAssistant = [...msgs].reverse().find((m) => !m.isCreatedByUser);
      if (lastAssistant) {
        reply = extractTextFromResponseMessage(lastAssistant as unknown as Record<string, unknown>);
        messageId = messageId || lastAssistant.messageId || '';
      }
    } catch {
      // Ignore fallback error
    }
  }

  return {
    conversationId,
    messageId,
    model,
    endpoint,
    reply,
    latencyMs: Math.round(performance.now() - startedAt),
  };
}
