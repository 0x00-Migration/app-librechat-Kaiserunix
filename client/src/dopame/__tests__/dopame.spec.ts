import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_REDACTION_OPTIONS,
  buildRedactedConversationMarkdown,
  redactText,
} from '../redaction';
import {
  analyzeConversationForHandoff,
  buildContinuationPrompt,
  formatHandoffMarkdown,
} from '../handoff';
import { computeTextDiff } from '../diff';
import { evaluateReplyAgainstCase } from '../evalBench';

describe('Dopame Studio pure engines', () => {
  it('redacts emails, API keys, IPs, phones, and custom terms accurately', () => {
    const sample =
      'Contact alice@example.com or +1-415-555-0199 from 192.168.1.42 using sk-test1234567890abcdef and ProjectOrion.';
    const res = redactText(sample, {
      ...DEFAULT_REDACTION_OPTIONS,
      customTerms: ['ProjectOrion'],
    });
    expect(res.redactedText).toContain('[REDACTED_EMAIL]');
    expect(res.redactedText).toContain('[REDACTED_PHONE]');
    expect(res.redactedText).toContain('[REDACTED_IP]');
    expect(res.redactedText).toContain('[REDACTED_API_KEY]');
    expect(res.redactedText).toContain('[REDACTED_CUSTOM]');
    expect(res.redactedText).not.toContain('alice@example.com');
    expect(res.redactedText).not.toContain('sk-test1234567890abcdef');
    expect(res.totalRedactions).toBeGreaterThanOrEqual(5);

    const exported = buildRedactedConversationMarkdown({
      title: 'Security Review',
      conversationId: 'c-1',
      model: 'offline-chat',
      messages: [
        { isCreatedByUser: true, text: 'My email is bob@company.org' },
        { isCreatedByUser: false, sender: 'Assistant', text: 'Avoid leaking ghp_1234567890abcdef1234' },
      ],
    });
    expect(exported.markdown).toContain('[REDACTED_EMAIL]');
    expect(exported.markdown).toContain('[REDACTED_API_KEY]');
    expect(exported.totalRedactions).toBe(2);
  });

  it('extracts structured handoff brief, code blocks, and checklist', () => {
    const brief = analyzeConversationForHandoff({
      title: 'Deploy Plan',
      conversationId: 'c-2',
      model: 'offline-chat',
      messages: [
        { isCreatedByUser: true, text: 'How do we ship the release safely?' },
        {
          isCreatedByUser: false,
          sender: 'Assistant',
          text: [
            'Follow these steps:',
            '- Verify database backup before migration',
            '- [ ] Run smoke tests on staging',
            'TODO: Notify team in release channel',
            '```bash',
            'acdev check --platform linux && acdev build',
            '```',
          ].join('\n'),
        },
      ],
    });
    expect(brief.turnCount).toBe(2);
    expect(brief.userPrompts).toHaveLength(1);
    expect(brief.codeBlocks).toHaveLength(1);
    expect(brief.codeBlocks[0].language).toBe('bash');
    expect(brief.suggestedActions.length).toBeGreaterThanOrEqual(2);

    const md = formatHandoffMarkdown(brief, [
      { id: '1', text: 'Run smoke tests on staging', done: true, source: 'auto' },
      { id: '2', text: 'Tag v1.0 release', done: false, source: 'user' },
    ]);
    expect(md).toContain('- [x] Run smoke tests on staging');
    expect(md).toContain('- [ ] Tag v1.0 release');

    const prompt = buildContinuationPrompt(brief, [
      { id: '1', text: 'Run smoke tests on staging', done: true, source: 'auto' },
      { id: '2', text: 'Tag v1.0 release', done: false, source: 'user' },
    ]);
    expect(prompt).toContain('Tag v1.0 release');
    expect(prompt).not.toContain('Run smoke tests on staging');
  });

  it('computes exact word-level LCS diff and similarity percentage', () => {
    const diff = computeTextDiff(
      'LibreChat runs smoothly on Linux desktops.',
      'LibreChat runs fast and smoothly on Dopame OS desktops.',
    );
    expect(diff.addedWords).toBe(4);
    expect(diff.removedWords).toBe(1);
    expect(diff.unchangedWords).toBe(5);
    expect(diff.similarityPercent).toBe(50);
    expect(diff.segments.some((s) => s.type === 'add' && s.text.includes('Dopame'))).toBe(true);
    expect(diff.segments.some((s) => s.type === 'remove' && s.text.includes('Linux'))).toBe(true);
  });

  it('evaluates prompt assertion rules accurately', () => {
    const pass = evaluateReplyAgainstCase(
      {
        id: '1',
        name: 'Privacy test',
        input: 'test',
        mustContain: 'local, privacy',
        mustNotContain: 'error',
        minWords: 5,
      },
      'Running local models significantly strengthens user privacy.',
    );
    expect(pass.passed).toBe(true);
    expect(pass.wordCount).toBe(7);

    const fail = evaluateReplyAgainstCase(
      {
        id: '2',
        name: 'Strict test',
        input: 'test',
        mustContain: 'checklist',
        mustNotContain: 'forbidden',
        minWords: 10,
      },
      'Short forbidden reply.',
    );
    expect(fail.passed).toBe(false);
    expect(fail.reasons.length).toBe(3);
  });
});
