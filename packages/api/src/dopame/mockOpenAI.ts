import crypto from 'node:crypto';

export const DOPAME_MOCK_BASE_URL = 'http://acde-mock.local/v1';

export const DOPAME_MOCK_MODELS = [
  'dopame-demo-chat',
  'dopame-demo-coder',
  'dopame-demo-writer',
] as const;

export function isDopameMockBaseURL(url?: string | null): boolean {
  if (!url || typeof url !== 'string') {
    return false;
  }
  try {
    return new URL(url).hostname.toLowerCase() === 'acde-mock.local';
  } catch {
    return false;
  }
}

interface ChatMessage {
  role?: string;
  content?: string | Array<{ type?: string; text?: string }>;
}

function extractText(content: ChatMessage['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractConversationTitle(text: string): string {
  // Extract the user's message from LibreChat's "Conversation:\nUser: ...\nAI: ..." prompt
  const userLineMatch = text.match(/(?:^|\n)\s*(?:User|Human)\s*:\s*([^\n]+)/i);
  const source = userLineMatch ? userLineMatch[1] : text;
  const cleaned = source.replace(/[^\p{L}\p{N}\s_-]/gu, ' ').trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.length > 0) {
    return words.join(' ').slice(0, 48);
  }
  return 'Dopame Local Chat';
}

function isTitleGenerationPrompt(systemJoined: string, lastUserText: string): boolean {
  const combined = `${systemJoined}\n${lastUserText}`.toLowerCase();
  return (
    combined.includes('5-word-or-less') ||
    combined.includes('5 words or less') ||
    combined.includes('title for the conversation') ||
    combined.includes('only return the title itself') ||
    (combined.includes('concise title') && combined.includes('conversation')) ||
    (systemJoined.toLowerCase().includes('title') &&
      (systemJoined.toLowerCase().includes('concise') ||
        systemJoined.toLowerCase().includes('summarize') ||
        systemJoined.toLowerCase().includes('short')))
  );
}

function generateMockReply(body: Record<string, unknown>): { text: string; isTitle: boolean } {
  const model = typeof body.model === 'string' ? body.model : DOPAME_MOCK_MODELS[0];
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];

  const systemParts: string[] = [];
  let lastUserText = '';

  for (const msg of messages) {
    const role = msg?.role ?? '';
    const text = extractText(msg?.content).trim();
    if (!text) continue;
    if (role === 'system' || role === 'developer') {
      systemParts.push(text);
    } else if (role === 'user') {
      lastUserText = text;
    }
  }

  const systemJoined = systemParts.join('\n').trim();

  // Handle LibreChat automatic conversation title generation (both completion & structured modes)
  if (isTitleGenerationPrompt(systemJoined, lastUserText)) {
    return { text: extractConversationTitle(lastUserText), isTitle: true };
  }

  const personaTag =
    model === 'dopame-demo-coder'
      ? '[Code Assistant]'
      : model === 'dopame-demo-writer'
        ? '[Writing Assistant]'
        : '[Local Demo Assistant]';

  const presetNote = systemJoined
    ? `\n\n**Active Preset / System Instruction Applied:**\n> ${systemJoined.slice(0, 300)}`
    : '';

  const userPreview = lastUserText || '(empty prompt)';

  if (model === 'dopame-demo-coder') {
    return {
      isTitle: false,
      text:
        `${personaTag} Model \`${model}\` (offline OpenAI-compatible local server) received your request:\n\n` +
        `> ${userPreview}\n\n` +
        '```ts\n' +
        `export function replyToPrompt(input: string): string {\n` +
        `  return \`Processed locally on Dopame OS: \${input}\`;\n` +
        `}\n` +
        '```\n' +
        presetNote +
        `\n\nAll responses stream via SSE offline with zero API keys required.`,
    };
  }

  if (model === 'dopame-demo-writer') {
    return {
      isTitle: false,
      text:
        `${personaTag} Model \`${model}\` drafted a structured response for:\n\n` +
        `**Topic:** ${userPreview}\n\n` +
        `- **Summary**: Your message was processed locally by the built-in OpenAI-compatible streaming service.\n` +
        `- **Persistence**: This conversation is stored in MongoDB and indexed in Meilisearch for instant full-text search.\n` +
        `- **Custom Endpoints**: You can also configure real OpenAI-compatible providers anytime in \`librechat.yaml\`.` +
        presetNote,
    };
  }

  return {
    isTitle: false,
    text:
      `${personaTag} Hello from **${model}** running locally on Dopame OS!\n\n` +
      `You asked: "${userPreview}"\n\n` +
      `This reply was streamed over SSE by LibreChat's built-in offline OpenAI-compatible model endpoint — ` +
      `so chat, presets, and Meilisearch conversation search all work out of the box without paid API keys.` +
      presetNote,
  };
}

function tokenizeForStream(text: string): string[] {
  // Split into small readable chunks (words + whitespace/punctuation) for smooth SSE streaming
  const matches = text.match(/(\S+\s*|\n+)/g);
  if (!matches || matches.length === 0) {
    return [text];
  }
  return matches;
}

export async function dopameMockOpenAIFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const urlStr =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  const parsed = new URL(urlStr);
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const pathname = parsed.pathname.replace(/\/+$/, '');

  // GET /v1/models
  if (method === 'GET' && pathname.endsWith('/models')) {
    const created = Math.floor(Date.now() / 1000);
    return new Response(
      JSON.stringify({
        object: 'list',
        data: DOPAME_MOCK_MODELS.map((id) => ({
          id,
          object: 'model',
          created,
          owned_by: 'dopame-local',
        })),
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }

  // Parse JSON request body
  let body: Record<string, unknown> = {};
  try {
    const raw =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
    if (raw) {
      body = JSON.parse(raw) as Record<string, unknown>;
    }
  } catch {
    body = {};
  }

  const model = typeof body.model === 'string' ? body.model : DOPAME_MOCK_MODELS[0];
  const stream = body.stream === true;
  const { text: replyText, isTitle } = generateMockReply(body);
  const id = `chatcmpl-dopame-${crypto.randomBytes(6).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);

  // If LibreChat requested structured output (tools/function calling or json_schema) for title generation
  if (!stream && isTitle) {
    const tools = Array.isArray(body.tools)
      ? (body.tools as Array<{ type?: string; function?: { name?: string } }>)
      : [];
    const firstToolName = tools[0]?.function?.name;
    const responseFormat = body.response_format as { type?: string } | undefined;
    const structuredPayload = JSON.stringify({ title: replyText, language: 'English' });

    if (firstToolName) {
      return new Response(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `call_${crypto.randomBytes(6).toString('hex')}`,
                    type: 'function',
                    function: {
                      name: firstToolName,
                      arguments: structuredPayload,
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (responseFormat?.type === 'json_schema' || responseFormat?.type === 'json_object') {
      return new Response(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: structuredPayload },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
  }

  if (stream) {
    const chunks = tokenizeForStream(replyText);
    const encoder = new TextEncoder();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    const readable = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          // Role preamble chunk
          const first = {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(first)}\n\n`));

          for (const token of chunks) {
            if (signal?.aborted) {
              break;
            }
            const chunk = {
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta: { content: token }, finish_reason: null }],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            await new Promise((resolve) => setTimeout(resolve, 18));
          }

          if (!signal?.aborted) {
            const doneChunk = {
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: Math.max(8, Math.ceil(JSON.stringify(body.messages ?? []).length / 4)),
                completion_tokens: Math.max(8, Math.ceil(replyText.length / 4)),
                total_tokens:
                  Math.max(8, Math.ceil(JSON.stringify(body.messages ?? []).length / 4)) +
                  Math.max(8, Math.ceil(replyText.length / 4)),
              },
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneChunk)}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return new Response(readable, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  }

  // Non-streaming JSON response
  const promptTokens = Math.max(8, Math.ceil(JSON.stringify(body.messages ?? []).length / 4));
  const completionTokens = Math.max(8, Math.ceil(replyText.length / 4));
  return new Response(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: replyText },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}
