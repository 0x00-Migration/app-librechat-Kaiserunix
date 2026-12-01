import type { TMessage } from 'librechat-data-provider';
import { extractMessagePlainText } from './redaction';

export interface HandoffChecklistItem {
  id: string;
  text: string;
  done: boolean;
  source: 'auto' | 'user';
}

export interface ExtractedCodeBlock {
  language: string;
  code: string;
  author: string;
}

export interface HandoffBrief {
  title: string;
  conversationId: string;
  model: string;
  turnCount: number;
  userPrompts: string[];
  keyTakeaways: string[];
  codeBlocks: ExtractedCodeBlock[];
  suggestedActions: string[];
}

const STORAGE_PREFIX = 'dopame:handoff-checklist:';

export function loadHandoffChecklist(conversationId: string): HandoffChecklistItem[] | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${conversationId || 'new'}`);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed.filter(
      (item): item is HandoffChecklistItem =>
        item &&
        typeof item.id === 'string' &&
        typeof item.text === 'string' &&
        typeof item.done === 'boolean',
    );
  } catch {
    return null;
  }
}

export function saveHandoffChecklist(conversationId: string, items: HandoffChecklistItem[]): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${conversationId || 'new'}`, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors
  }
}

export function analyzeConversationForHandoff({
  title,
  conversationId,
  model,
  messages,
}: {
  title?: string | null;
  conversationId?: string | null;
  model?: string | null;
  messages: Array<Partial<TMessage>>;
}): HandoffBrief {
  const userPrompts: string[] = [];
  const keyTakeaways: string[] = [];
  const codeBlocks: ExtractedCodeBlock[] = [];
  const suggestedActions: string[] = [];
  const seenActions = new Set<string>();

  const addAction = (candidate: string) => {
    const cleaned = candidate.replace(/^[-*•\d.)\s\[\]xX]+/, '').trim();
    if (cleaned.length < 4 || cleaned.length > 180) {
      return;
    }
    const key = cleaned.toLowerCase();
    if (seenActions.has(key)) {
      return;
    }
    seenActions.add(key);
    suggestedActions.push(cleaned);
  };

  for (const msg of messages) {
    const text = extractMessagePlainText(msg).trim();
    if (!text) {
      continue;
    }
    const author = msg.isCreatedByUser ? 'User' : msg.sender || 'Assistant';

    if (msg.isCreatedByUser) {
      const firstLine = text.split('\n')[0].trim();
      userPrompts.push(firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine);
    } else {
      // Extract fenced code blocks
      const codeRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
      let match: RegExpExecArray | null;
      while ((match = codeRegex.exec(text)) !== null) {
        const snippet = match[2].trim();
        if (snippet) {
          codeBlocks.push({
            language: match[1] || 'text',
            code: snippet.length > 400 ? `${snippet.slice(0, 397)}...` : snippet,
            author,
          });
        }
      }

      // Extract takeaways and checklist actions from non-code text
      const withoutCode = text.replace(/```[\s\S]*?```/g, '');
      const lines = withoutCode
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      for (const line of lines) {
        if (
          /^[-*]\s*\[\s?\]\s+/.test(line) ||
          /^(?:TODO|ACTION|NEXT STEP|FOLLOW[\s-]?UP)\s*:/i.test(line)
        ) {
          addAction(line);
        } else if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
          const item = line.replace(/^[-*•\d.)\s]+/, '').trim();
          if (item.length >= 8 && item.length <= 180) {
            if (keyTakeaways.length < 6) {
              keyTakeaways.push(item);
            }
            if (
              /^(?:verify|check|run|test|update|configure|create|review|deploy|start|install|fix|add|remove|ensure)\b/i.test(
                item,
              )
            ) {
              addAction(item);
            }
          }
        }
      }

      if (keyTakeaways.length < 4 && lines.length > 0) {
        const lead = lines[0].replace(/^#+\s*/, '');
        if (lead.length >= 10 && !keyTakeaways.includes(lead)) {
          keyTakeaways.push(lead.length > 180 ? `${lead.slice(0, 177)}...` : lead);
        }
      }
    }
  }

  if (suggestedActions.length === 0 && userPrompts.length > 0) {
    addAction(`Review latest assistant response for "${userPrompts[userPrompts.length - 1].slice(0, 60)}"`);
    addAction('Verify generated outputs before applying to production');
  }

  return {
    title: title || 'Untitled Conversation',
    conversationId: conversationId || 'new',
    model: model || 'default',
    turnCount: messages.length,
    userPrompts,
    keyTakeaways: keyTakeaways.slice(0, 8),
    codeBlocks: codeBlocks.slice(0, 8),
    suggestedActions: suggestedActions.slice(0, 10),
  };
}

export function formatHandoffMarkdown(brief: HandoffBrief, checklist: HandoffChecklistItem[]): string {
  const lines: string[] = [
    `# Conversation Handoff Brief: ${brief.title}`,
    '',
    `- **Conversation ID**: \`${brief.conversationId}\``,
    `- **Model**: ${brief.model}`,
    `- **Messages Analyzed**: ${brief.turnCount}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    '',
    '## User Goals & Prompts',
    ...(brief.userPrompts.length > 0
      ? brief.userPrompts.map((p, idx) => `${idx + 1}. ${p}`)
      : ['_No user prompts recorded yet._']),
    '',
    '## Key Takeaways & Decisions',
    ...(brief.keyTakeaways.length > 0
      ? brief.keyTakeaways.map((t) => `- ${t}`)
      : ['_No assistant takeaways extracted yet._']),
    '',
    '## Action Checklist',
    ...(checklist.length > 0
      ? checklist.map((item) => `- [${item.done ? 'x' : ' '}] ${item.text}`)
      : ['- [ ] No checklist items yet']),
  ];

  if (brief.codeBlocks.length > 0) {
    lines.push('', '## Extracted Code & Commands');
    brief.codeBlocks.forEach((blk, idx) => {
      lines.push(`\n### Snippet ${idx + 1} (${blk.language})`, `\`\`\`${blk.language}`, blk.code, '```');
    });
  }

  return `${lines.join('\n')}\n`;
}

export function buildContinuationPrompt(brief: HandoffBrief, checklist: HandoffChecklistItem[]): string {
  const pending = checklist.filter((c) => !c.done);
  const parts = [
    `Continue from previous thread "${brief.title}" (${brief.turnCount} messages).`,
    brief.keyTakeaways.length > 0
      ? `Key context:\n${brief.keyTakeaways.slice(0, 4).map((t) => `- ${t}`).join('\n')}`
      : '',
    pending.length > 0
      ? `Open checklist items:\n${pending.map((c) => `- ${c.text}`).join('\n')}`
      : '',
  ].filter(Boolean);
  return parts.join('\n\n');
}
