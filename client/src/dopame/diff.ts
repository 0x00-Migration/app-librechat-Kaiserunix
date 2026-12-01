export interface DiffSegment {
  type: 'same' | 'add' | 'remove';
  text: string;
}

export interface DiffResult {
  segments: DiffSegment[];
  addedWords: number;
  removedWords: number;
  unchangedWords: number;
  similarityPercent: number;
}

function tokenizeWords(input: string): string[] {
  if (!input) {
    return [];
  }
  return input.match(/\S+|\s+/g) ?? [];
}

function countNonWhitespaceTokens(tokens: string[]): number {
  let count = 0;
  for (const t of tokens) {
    if (t.trim().length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Computes an exact LCS word-level diff between two message strings.
 * Caps LCS matrix size safely for huge responses by falling back to line-level diff.
 */
export function computeTextDiff(baseText: string, compareText: string): DiffResult {
  const rawA = tokenizeWords(baseText);
  const rawB = tokenizeWords(compareText);

  const useLines = rawA.length * rawB.length > 400_000;
  const a = useLines ? baseText.split(/(\n)/) : rawA;
  const b = useLines ? compareText.split(/(\n)/) : rawB;

  const m = a.length;
  const n = b.length;

  // Classic DP LCS table (typed Int32Array for speed & low memory)
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const segments: DiffSegment[] = [];
  const push = (type: DiffSegment['type'], token: string) => {
    if (!token) {
      return;
    }
    const last = segments[segments.length - 1];
    if (last && last.type === type) {
      last.text += token;
    } else {
      segments.push({ type, text: token });
    }
  };

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      push('same', a[i]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      push('remove', a[i]);
      i += 1;
    } else {
      push('add', b[j]);
      j += 1;
    }
  }
  while (i < m) {
    push('remove', a[i++]);
  }
  while (j < n) {
    push('add', b[j++]);
  }

  let addedWords = 0;
  let removedWords = 0;
  let unchangedWords = 0;

  for (const seg of segments) {
    const w = countNonWhitespaceTokens(tokenizeWords(seg.text));
    if (seg.type === 'add') {
      addedWords += w;
    } else if (seg.type === 'remove') {
      removedWords += w;
    } else {
      unchangedWords += w;
    }
  }

  const totalUnique = unchangedWords + addedWords + removedWords;
  const similarityPercent =
    totalUnique === 0 ? 100 : Math.round((unchangedWords / totalUnique) * 100);

  return {
    segments,
    addedWords,
    removedWords,
    unchangedWords,
    similarityPercent,
  };
}
