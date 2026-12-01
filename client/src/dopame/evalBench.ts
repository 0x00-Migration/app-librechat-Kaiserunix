export interface EvalTestCase {
  id: string;
  name: string;
  input: string;
  mustContain: string;
  mustNotContain: string;
  minWords: number;
}

export interface EvalCaseResult {
  caseId: string;
  caseName: string;
  input: string;
  passed: boolean;
  reasons: string[];
  reply: string;
  wordCount: number;
  latencyMs: number;
  model: string;
  endpoint: string;
  error?: string;
}

export interface EvalSuite {
  id: string;
  name: string;
  promptTemplate: string;
  systemInstructions: string;
  endpoint: string;
  model: string;
  cases: EvalTestCase[];
  lastRunAt?: string;
  lastResults?: EvalCaseResult[];
}

const STORAGE_KEY = 'dopame:eval-bench:v1';

export function createDefaultEvalSuite(endpoint = 'openAI', model = 'dopame-demo-chat'): EvalSuite {
  return {
    id: 'default-suite',
    name: 'Core Assistant Quality Check',
    promptTemplate: 'Respond clearly and accurately to this request:\n\n{{input}}',
    systemInstructions: 'Be concise, accurate, and structured.',
    endpoint,
    model,
    cases: [
      {
        id: 'case-1',
        name: 'Factual summary check',
        input: 'Summarize why local-first apps improve privacy in two sentences.',
        mustContain: 'local, privacy',
        mustNotContain: 'ERROR_CRASH',
        minWords: 6,
      },
      {
        id: 'case-2',
        name: 'Checklist formatting check',
        input: 'Give a 3-item deployment checklist for a web app.',
        mustContain: 'check',
        mustNotContain: '',
        minWords: 6,
      },
    ],
  };
}

export function loadEvalSuites(defaultEndpoint?: string, defaultModel?: string): EvalSuite[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as EvalSuite[];
      }
    }
  } catch {
    // Fallback to default suite
  }
  return [createDefaultEvalSuite(defaultEndpoint, defaultModel)];
}

export function saveEvalSuites(suites: EvalSuite[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(suites));
  } catch {
    // Ignore storage quota errors
  }
}

export function evaluateReplyAgainstCase(
  testCase: EvalTestCase,
  reply: string,
): { passed: boolean; reasons: string[]; wordCount: number } {
  const trimmed = reply.trim();
  const wordCount = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
  const lower = trimmed.toLowerCase();
  const reasons: string[] = [];

  if (wordCount === 0) {
    reasons.push('Response is empty');
  }

  if (testCase.minWords > 0 && wordCount < testCase.minWords) {
    reasons.push(`Word count ${wordCount} < min ${testCase.minWords}`);
  }

  const requiredKeywords = testCase.mustContain
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  for (const kw of requiredKeywords) {
    if (!lower.includes(kw.toLowerCase())) {
      reasons.push(`Missing required keyword "${kw}"`);
    }
  }

  const forbiddenKeywords = testCase.mustNotContain
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  for (const kw of forbiddenKeywords) {
    if (lower.includes(kw.toLowerCase())) {
      reasons.push(`Contains forbidden keyword "${kw}"`);
    }
  }

  return {
    passed: reasons.length === 0,
    reasons,
    wordCount,
  };
}

export async function runEvalSuite({
  suite,
  endpointOverride,
  modelOverride,
  signal,
  onCaseComplete,
}: {
  suite: EvalSuite;
  endpointOverride?: string;
  modelOverride?: string;
  signal?: AbortSignal;
  onCaseComplete?: (index: number, total: number, result: EvalCaseResult) => void;
}): Promise<EvalCaseResult[]> {
  const endpoint = endpointOverride || suite.endpoint;
  const model = modelOverride || suite.model;
  const results: EvalCaseResult[] = [];
  const { streamChatCompletion } = await import('./streamHelper');

  for (let i = 0; i < suite.cases.length; i++) {
    if (signal?.aborted) {
      break;
    }
    const testCase = suite.cases[i];
    const prompt = suite.promptTemplate.includes('{{input}}')
      ? suite.promptTemplate.replace(/\{\{input\}\}/g, testCase.input)
      : `${suite.promptTemplate}\n\n${testCase.input}`;

    const started = performance.now();
    try {
      const completion = await streamChatCompletion({
        prompt,
        endpoint,
        model,
        promptPrefix: suite.systemInstructions || undefined,
        isTemporary: true,
        signal,
      });
      const verdict = evaluateReplyAgainstCase(testCase, completion.reply);
      const caseResult: EvalCaseResult = {
        caseId: testCase.id,
        caseName: testCase.name,
        input: testCase.input,
        passed: verdict.passed,
        reasons: verdict.reasons,
        reply: completion.reply,
        wordCount: verdict.wordCount,
        latencyMs: completion.latencyMs,
        model,
        endpoint,
      };
      results.push(caseResult);
      onCaseComplete?.(i + 1, suite.cases.length, caseResult);
    } catch (err) {
      const caseResult: EvalCaseResult = {
        caseId: testCase.id,
        caseName: testCase.name,
        input: testCase.input,
        passed: false,
        reasons: [err instanceof Error ? err.message : 'Execution failed'],
        reply: '',
        wordCount: 0,
        latencyMs: Math.round(performance.now() - started),
        model,
        endpoint,
        error: err instanceof Error ? err.message : String(err),
      };
      results.push(caseResult);
      onCaseComplete?.(i + 1, suite.cases.length, caseResult);
    }
  }

  return results;
}

export function formatEvalScorecardMarkdown(suite: EvalSuite, results: EvalCaseResult[]): string {
  const passedCount = results.filter((r) => r.passed).length;
  const avgLatency =
    results.length > 0
      ? Math.round(results.reduce((sum, r) => sum + r.latencyMs, 0) / results.length)
      : 0;

  const lines = [
    `# Prompt Evaluation Scorecard: ${suite.name}`,
    '',
    `- **Model**: ${suite.endpoint} / ${suite.model}`,
    `- **Pass Rate**: ${passedCount}/${results.length} (${results.length ? Math.round((passedCount / results.length) * 100) : 0}%)`,
    `- **Avg Latency**: ${avgLatency} ms`,
    `- **Run At**: ${new Date().toISOString()}`,
    '',
    '| Case | Status | Words | Latency (ms) | Notes |',
    '| :--- | :---: | ---: | ---: | :--- |',
    ...results.map(
      (r) =>
        `| ${r.caseName.replace(/\|/g, '\\|')} | ${r.passed ? 'PASS' : 'FAIL'} | ${r.wordCount} | ${r.latencyMs} | ${(r.passed ? 'All assertions passed' : r.reasons.join('; ')).replace(/\|/g, '\\|')} |`,
    ),
    '',
  ];
  return lines.join('\n');
}
