import type { TMessage } from 'librechat-data-provider';

export type RedactionCategory = 'email' | 'apiKey' | 'phone' | 'ip' | 'idCard' | 'custom';

export interface RedactionOptions {
  email: boolean;
  apiKey: boolean;
  phone: boolean;
  ip: boolean;
  idCard: boolean;
  customTerms: string[];
}

export const DEFAULT_REDACTION_OPTIONS: RedactionOptions = {
  email: true,
  apiKey: true,
  phone: true,
  ip: true,
  idCard: true,
  customTerms: [],
};

export interface RedactionFinding {
  category: RedactionCategory;
  originalPreview: string;
  replacement: string;
}

export interface RedactionResult {
  redactedText: string;
  totalRedactions: number;
  countsByCategory: Record<RedactionCategory, number>;
  findings: RedactionFinding[];
}

const RULES: Array<{
  category: Exclude<RedactionCategory, 'custom'>;
  regex: RegExp;
  replacement: string;
}> = [
  {
    category: 'apiKey',
    regex:
      /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    category: 'apiKey',
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/g,
    replacement: 'Bearer [REDACTED_API_KEY]',
  },
  {
    category: 'email',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
  {
    category: 'ip',
    regex:
      /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
    replacement: '[REDACTED_IP]',
  },
  {
    category: 'idCard',
    regex: /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b\d{17}[\dXx]\b/g,
    replacement: '[REDACTED_ID]',
  },
  {
    category: 'phone',
    regex:
      /(?<!\d)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{3})[\s.-]?\d{3,4}[\s.-]?\d{4}(?!\d)/g,
    replacement: '[REDACTED_PHONE]',
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskPreview(raw: string): string {
  if (raw.length <= 6) {
    return '***';
  }
  return `${raw.slice(0, 3)}…${raw.slice(-2)}`;
}

export function extractMessagePlainText(message: Partial<TMessage> | null | undefined): string {
  if (!message) {
    return '';
  }
  if (typeof message.text === 'string' && message.text.trim().length > 0) {
    return message.text;
  }
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const part of message.content) {
      if (!part || typeof part !== 'object') {
        continue;
      }
      const p = part as Record<string, unknown>;
      if (typeof p.text === 'string' && p.text.trim()) {
        parts.push(p.text);
      } else if (
        p.text &&
        typeof p.text === 'object' &&
        typeof (p.text as Record<string, unknown>).value === 'string'
      ) {
        const v = String((p.text as Record<string, unknown>).value);
        if (v.trim()) {
          parts.push(v);
        }
      }
    }
    return parts.join('\n\n');
  }
  return '';
}

export function redactText(input: string, options: RedactionOptions = DEFAULT_REDACTION_OPTIONS): RedactionResult {
  const countsByCategory: Record<RedactionCategory, number> = {
    email: 0,
    apiKey: 0,
    phone: 0,
    ip: 0,
    idCard: 0,
    custom: 0,
  };
  const findings: RedactionFinding[] = [];
  let output = input;

  for (const rule of RULES) {
    if (!options[rule.category]) {
      continue;
    }
    output = output.replace(rule.regex, (match) => {
      countsByCategory[rule.category] += 1;
      if (findings.length < 40) {
        findings.push({
          category: rule.category,
          originalPreview: maskPreview(match),
          replacement: rule.replacement,
        });
      }
      return rule.replacement;
    });
  }

  const terms = options.customTerms
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const term of terms) {
    const rx = new RegExp(escapeRegExp(term), 'gi');
    output = output.replace(rx, (match) => {
      countsByCategory.custom += 1;
      if (findings.length < 40) {
        findings.push({
          category: 'custom',
          originalPreview: maskPreview(match),
          replacement: '[REDACTED_CUSTOM]',
        });
      }
      return '[REDACTED_CUSTOM]';
    });
  }

  const totalRedactions = Object.values(countsByCategory).reduce((sum, n) => sum + n, 0);
  return {
    redactedText: output,
    totalRedactions,
    countsByCategory,
    findings,
  };
}

export function buildRedactedConversationMarkdown({
  title,
  conversationId,
  model,
  messages,
  options,
}: {
  title?: string | null;
  conversationId?: string | null;
  model?: string | null;
  messages: Array<Partial<TMessage>>;
  options?: RedactionOptions;
}): RedactionResult & { markdown: string } {
  const effectiveOptions = options ?? DEFAULT_REDACTION_OPTIONS;
  const headerLines = [
    `# ${title || 'Untitled Conversation'} (Redacted Export)`,
    '',
    `- **Conversation ID**: \`${conversationId || 'unsaved'}\``,
    `- **Model**: ${model || 'default'}`,
    `- **Exported At**: ${new Date().toISOString()}`,
    '',
    '---',
    '',
  ];

  const bodyBlocks: string[] = [];
  for (const msg of messages) {
    const role = msg.isCreatedByUser ? 'User' : msg.sender || 'Assistant';
    const text = extractMessagePlainText(msg).trim();
    if (!text) {
      continue;
    }
    bodyBlocks.push(`### ${role}\n\n${text}`);
  }

  const rawMarkdown = `${headerLines.join('\n')}${bodyBlocks.join('\n\n---\n\n')}\n`;
  const result = redactText(rawMarkdown, effectiveOptions);
  return {
    ...result,
    markdown: result.redactedText,
  };
}
