import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import type { TConversation, TMessage, TPreset } from 'librechat-data-provider';
import {
  X,
  ShieldCheck,
  ClipboardCheck,
  GitCompare,
  FlaskConical,
  Link2,
  Copy,
  Download,
  Play,
  Square,
  Plus,
  Trash2,
  ArrowRight,
} from 'lucide-react';
import {
  DEFAULT_REDACTION_OPTIONS,
  buildRedactedConversationMarkdown,
  extractMessagePlainText,
  type RedactionOptions,
} from './redaction';
import {
  analyzeConversationForHandoff,
  buildContinuationPrompt,
  formatHandoffMarkdown,
  loadHandoffChecklist,
  saveHandoffChecklist,
  type HandoffChecklistItem,
} from './handoff';
import { computeTextDiff } from './diff';
import {
  formatEvalScorecardMarkdown,
  loadEvalSuites,
  runEvalSuite,
  saveEvalSuites,
  type EvalCaseResult,
  type EvalSuite,
} from './evalBench';
import { resolveDefaultEndpointAndModel } from './streamHelper';

export type DopameStudioTab = 'redact' | 'handoff' | 'diff' | 'eval' | 'link';

interface DopameStudioModalProps {
  open: boolean;
  initialTab?: DopameStudioTab;
  onClose: () => void;
  conversation: TConversation | null | undefined;
  messages: TMessage[];
}

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadMarkdown(filename: string, content: string): void {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'export';
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName.endsWith('.md') ? safeName : `${safeName}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function DopameStudioModal({
  open,
  initialTab = 'redact',
  onClose,
  conversation,
  messages,
}: DopameStudioModalProps) {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<DopameStudioTab>(initialTab);
  const [statusNotice, setStatusNotice] = useState('');
  const [allTreeMessages, setAllTreeMessages] = useState<TMessage[]>(messages);

  const convoId = conversation?.conversationId || 'new';
  const convoTitle = conversation?.title || 'Untitled Conversation';
  const convoModel = conversation?.model || '';

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setStatusNotice('');
    }
  }, [open, initialTab]);

  // Close on Escape (guarded against IME composition)
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  // Fetch full saved conversation tree (including sibling revisions) when opening modal
  useEffect(() => {
    setAllTreeMessages(messages);
    if (!open || !convoId || convoId === 'new' || convoId === 'pending') {
      return;
    }
    let cancelled = false;
    dataService
      .getMessagesByConvoId(convoId)
      .then((fetched) => {
        if (!cancelled && Array.isArray(fetched) && fetched.length > 0) {
          setAllTreeMessages(fetched);
        }
      })
      .catch(() => {
        // Keep active messages prop fallback
      });
    return () => {
      cancelled = true;
    };
  }, [open, convoId, messages]);

  // ---------------- TAB 1: PII REDACTED SAFE EXPORT ----------------
  const [redactionOpts, setRedactionOpts] = useState<RedactionOptions>(DEFAULT_REDACTION_OPTIONS);
  const [customTermsInput, setCustomTermsInput] = useState('');

  const effectiveRedactionOpts = useMemo<RedactionOptions>(
    () => ({
      ...redactionOpts,
      customTerms: customTermsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    }),
    [redactionOpts, customTermsInput],
  );

  const redactedExport = useMemo(
    () =>
      buildRedactedConversationMarkdown({
        title: convoTitle,
        conversationId: convoId,
        model: convoModel,
        messages: allTreeMessages.length > 0 ? allTreeMessages : messages,
        options: effectiveRedactionOpts,
      }),
    [convoTitle, convoId, convoModel, allTreeMessages, messages, effectiveRedactionOpts],
  );

  const handleCopyRedacted = async () => {
    const ok = await copyTextSafely(redactedExport.markdown);
    setStatusNotice(
      ok
        ? `Copied redacted Markdown (${redactedExport.totalRedactions} items scrubbed).`
        : 'Clipboard unavailable; you can download the Markdown file directly.',
    );
  };

  const handleDownloadRedacted = () => {
    downloadMarkdown(`${convoTitle}-redacted.md`, redactedExport.markdown);
    setStatusNotice(`Downloaded redacted export (${redactedExport.totalRedactions} items scrubbed).`);
  };

  // ---------------- TAB 2: HANDOFF BRIEF & CHECKLIST ----------------
  const handoffBrief = useMemo(
    () =>
      analyzeConversationForHandoff({
        title: convoTitle,
        conversationId: convoId,
        model: convoModel,
        messages: allTreeMessages.length > 0 ? allTreeMessages : messages,
      }),
    [convoTitle, convoId, convoModel, allTreeMessages, messages],
  );

  const [checklist, setChecklist] = useState<HandoffChecklistItem[]>([]);
  const [newTaskText, setNewTaskText] = useState('');

  useEffect(() => {
    if (!open) {
      return;
    }
    const saved = loadHandoffChecklist(convoId);
    if (saved && saved.length > 0) {
      setChecklist(saved);
    } else {
      const initial: HandoffChecklistItem[] = handoffBrief.suggestedActions.map((text, idx) => ({
        id: `auto-${idx}`,
        text,
        done: false,
        source: 'auto',
      }));
      setChecklist(initial);
    }
  }, [open, convoId, handoffBrief.suggestedActions]);

  const updateChecklist = useCallback(
    (next: HandoffChecklistItem[]) => {
      setChecklist(next);
      saveHandoffChecklist(convoId, next);
    },
    [convoId],
  );

  const handleAddChecklistItem = (e: React.FormEvent) => {
    e.preventDefault();
    const text = newTaskText.trim();
    if (!text) {
      return;
    }
    updateChecklist([
      ...checklist,
      { id: `user-${Date.now()}`, text, done: false, source: 'user' },
    ]);
    setNewTaskText('');
    setStatusNotice(`Added checklist item "${text}".`);
  };

  const handoffMarkdown = useMemo(
    () => formatHandoffMarkdown(handoffBrief, checklist),
    [handoffBrief, checklist],
  );

  const handleCopyHandoff = async () => {
    const ok = await copyTextSafely(handoffMarkdown);
    setStatusNotice(ok ? 'Copied handoff brief Markdown.' : 'Unable to copy to clipboard.');
  };

  const handleInjectFreshChat = () => {
    const prompt = buildContinuationPrompt(handoffBrief, checklist);
    onClose();
    navigate('/c/new');
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('dopame:set-composer-text', { detail: { text: prompt } }));
    }, 120);
  };

  // ---------------- TAB 3: MESSAGE REVISION & RESPONSE DIFF ----------------
  const diffCandidates = useMemo(() => {
    const source = allTreeMessages.length > 0 ? allTreeMessages : messages;
    return source
      .map((m, idx) => ({
        id: m.messageId || `msg-${idx}`,
        parentId: m.parentMessageId || '',
        role: m.isCreatedByUser ? 'User' : m.sender || 'Assistant',
        isUser: Boolean(m.isCreatedByUser),
        text: extractMessagePlainText(m).trim(),
        index: idx + 1,
      }))
      .filter((m) => m.text.length > 0);
  }, [allTreeMessages, messages]);

  const siblingGroups = useMemo(() => {
    const map = new Map<string, typeof diffCandidates>();
    for (const item of diffCandidates) {
      if (!item.parentId) {
        continue;
      }
      const key = `${item.parentId}:${item.isUser ? 'u' : 'a'}`;
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return Array.from(map.values()).filter((g) => g.length >= 2);
  }, [diffCandidates]);

  const [baseMsgId, setBaseMsgId] = useState('');
  const [compareMsgId, setCompareMsgId] = useState('');
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified');

  useEffect(() => {
    if (!open || diffCandidates.length === 0) {
      return;
    }
    if (siblingGroups.length > 0) {
      const grp = siblingGroups[siblingGroups.length - 1];
      setBaseMsgId(grp[grp.length - 2].id);
      setCompareMsgId(grp[grp.length - 1].id);
      return;
    }
    const assistantMsgs = diffCandidates.filter((m) => !m.isUser);
    if (assistantMsgs.length >= 2) {
      setBaseMsgId(assistantMsgs[assistantMsgs.length - 2].id);
      setCompareMsgId(assistantMsgs[assistantMsgs.length - 1].id);
    } else if (diffCandidates.length >= 2) {
      setBaseMsgId(diffCandidates[0].id);
      setCompareMsgId(diffCandidates[diffCandidates.length - 1].id);
    } else {
      setBaseMsgId(diffCandidates[0].id);
      setCompareMsgId(diffCandidates[0].id);
    }
  }, [open, diffCandidates, siblingGroups]);

  const baseMessage = diffCandidates.find((m) => m.id === baseMsgId) ?? diffCandidates[0];
  const compareMessage =
    diffCandidates.find((m) => m.id === compareMsgId) ??
    diffCandidates[diffCandidates.length - 1];

  const diffResult = useMemo(
    () => computeTextDiff(baseMessage?.text ?? '', compareMessage?.text ?? ''),
    [baseMessage?.text, compareMessage?.text],
  );

  // ---------------- TAB 4: PROMPT A/B ASSERTION EVAL BENCH ----------------
  const [suites, setSuites] = useState<EvalSuite[]>(() => loadEvalSuites());
  const activeSuite = suites[0];
  const [availableModels, setAvailableModels] = useState<Record<string, string[]>>({});
  const [savedPresets, setSavedPresets] = useState<TPreset[]>([]);
  const [evalRunning, setEvalRunning] = useState(false);
  const [evalProgress, setEvalProgress] = useState('');
  const evalAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || activeTab !== 'eval') {
      return;
    }
    let cancelled = false;
    Promise.all([
      resolveDefaultEndpointAndModel(),
      dataService.getPresets().catch(() => [] as TPreset[]),
    ])
      .then(([catalog, presets]) => {
        if (cancelled) {
          return;
        }
        setAvailableModels(catalog.allModels);
        setSavedPresets(Array.isArray(presets) ? presets : []);
        setSuites((prev) => {
          const first = prev[0];
          if (!first) {
            return prev;
          }
          const hasValidModel = catalog.allModels[first.endpoint]?.includes(first.model);
          if (hasValidModel) {
            return prev;
          }
          const updated = [{ ...first, endpoint: catalog.endpoint, model: catalog.model }, ...prev.slice(1)];
          saveEvalSuites(updated);
          return updated;
        });
      })
      .catch(() => {
        // Ignore catalog lookup error
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab]);

  const updateActiveSuite = useCallback((patch: Partial<EvalSuite>) => {
    setSuites((prev) => {
      const next = [{ ...prev[0], ...patch }, ...prev.slice(1)];
      saveEvalSuites(next);
      return next;
    });
  }, []);

  const handleRunEval = async () => {
    if (!activeSuite || evalRunning) {
      return;
    }
    const controller = new AbortController();
    evalAbortRef.current = controller;
    setEvalRunning(true);
    setEvalProgress(`Running evaluation (0/${activeSuite.cases.length})...`);
    setStatusNotice('');
    try {
      const results = await runEvalSuite({
        suite: activeSuite,
        signal: controller.signal,
        onCaseComplete: (done, total, r) => {
          setEvalProgress(`Completed ${done}/${total}: ${r.caseName} (${r.passed ? 'PASS' : 'FAIL'})`);
        },
      });
      updateActiveSuite({
        lastRunAt: new Date().toISOString(),
        lastResults: results,
      });
      const passed = results.filter((r) => r.passed).length;
      setEvalProgress(`Evaluation complete: ${passed}/${results.length} passed.`);
    } catch (err) {
      setEvalProgress(err instanceof Error ? err.message : 'Evaluation stopped.');
    } finally {
      setEvalRunning(false);
      evalAbortRef.current = null;
    }
  };

  const handleStopEval = () => {
    evalAbortRef.current?.abort();
    setEvalRunning(false);
    setEvalProgress('Evaluation cancelled.');
  };

  const handleApplyPresetToEval = (presetId: string) => {
    const preset = savedPresets.find((p) => p.presetId === presetId);
    if (!preset) {
      return;
    }
    updateActiveSuite({
      endpoint: String(preset.endpoint || activeSuite.endpoint),
      model: String(preset.model || activeSuite.model),
      systemInstructions: preset.promptPrefix || activeSuite.systemInstructions,
    });
    setStatusNotice(`Loaded preset "${preset.title}" into Eval Bench.`);
  };

  const handleCopyScorecard = async () => {
    if (!activeSuite?.lastResults?.length) {
      return;
    }
    const md = formatEvalScorecardMarkdown(activeSuite, activeSuite.lastResults);
    const ok = await copyTextSafely(md);
    setStatusNotice(ok ? 'Copied evaluation scorecard Markdown.' : 'Unable to copy scorecard.');
  };

  // ---------------- TAB 5: IN-APP LINK OPENER (NO ADDRESS BAR) ----------------
  const [linkInput, setLinkInput] = useState('');
  const [linkError, setLinkError] = useState('');

  const handleOpenInAppLink = (e: React.FormEvent) => {
    e.preventDefault();
    setLinkError('');
    const raw = linkInput.trim();
    if (!raw) {
      setLinkError('Enter a conversation or share path (e.g. /share/... or /c/...).');
      return;
    }
    try {
      let targetPath = raw;
      if (/^https?:\/\//i.test(raw)) {
        const parsed = new URL(raw);
        if (
          parsed.hostname !== 'acde.local' &&
          parsed.hostname !== window.location.hostname &&
          parsed.hostname !== 'localhost' &&
          parsed.hostname !== '127.0.0.1'
        ) {
          setLinkError('Only LibreChat paths (/c/..., /share/..., /search) can open inside this window.');
          return;
        }
        targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
      if (!targetPath.startsWith('/')) {
        targetPath = `/${targetPath}`;
      }
      onClose();
      navigate(targetPath);
    } catch {
      setLinkError('Invalid URL or path.');
    }
  };

  if (!open) {
    return null;
  }

  const tabs: Array<{ id: DopameStudioTab; label: string; icon: React.ReactNode }> = [
    { id: 'redact', label: 'Safe Export', icon: <ShieldCheck className="size-4" aria-hidden="true" /> },
    { id: 'handoff', label: 'Handoff Brief', icon: <ClipboardCheck className="size-4" aria-hidden="true" /> },
    { id: 'diff', label: 'Response Diff', icon: <GitCompare className="size-4" aria-hidden="true" /> },
    { id: 'eval', label: 'Eval Bench', icon: <FlaskConical className="size-4" aria-hidden="true" /> },
    { id: 'link', label: 'Open Link', icon: <Link2 className="size-4" aria-hidden="true" /> },
  ];

  const evalResults: EvalCaseResult[] = activeSuite?.lastResults ?? [];
  const evalPassedCount = evalResults.filter((r) => r.passed).length;
  const endpointOptions = Object.keys(availableModels);
  const currentEndpointModels = availableModels[activeSuite?.endpoint] ?? [];

  const modalContent = (
    <div
      className="fixed inset-0 z-[999] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="dopame-studio-title"
        data-testid="dopame-studio-dialog"
        className="bg-surface-primary border-border-medium text-text-primary flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border shadow-2xl"
      >
        {/* Header */}
        <div className="border-border-light bg-surface-primary relative z-20 flex shrink-0 items-center justify-between border-b px-5 py-3.5">
          <div>
            <h2 id="dopame-studio-title" className="text-base font-semibold tracking-tight">
              Dopame Studio Tools
            </h2>
            <p className="text-text-secondary text-xs">
              Offline-ready privacy export, handoff checklist, revision diff, prompt evals, and in-app navigation
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Dopame Studio"
            data-testid="dopame-studio-close"
            className="text-text-secondary hover:bg-surface-hover hover:text-text-primary rounded-lg p-1.5"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>

        {/* Tab bar */}
        <div
          role="tablist"
          aria-label="Dopame Studio features"
          className="border-border-light bg-surface-secondary relative z-20 flex shrink-0 flex-wrap gap-1 border-b px-4 py-2"
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`dopame-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`dopame-panel-${tab.id}`}
                data-testid={`dopame-tab-${tab.id}`}
                onClick={() => {
                  setActiveTab(tab.id);
                  setStatusNotice('');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                  selected
                    ? 'bg-surface-primary text-text-primary border-border-medium border shadow-xs'
                    : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="relative z-0 min-h-0 flex-1 overflow-y-auto p-5">

          {/* TAB 1: SAFE EXPORT */}
          {activeTab === 'redact' && (
            <div
              role="tabpanel"
              id="dopame-panel-redact"
              aria-labelledby="dopame-tab-redact"
              className="flex flex-col gap-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-text-secondary text-sm">
                  Scrub PII and credentials locally before copying or exporting this thread.
                </p>
                <span
                  role="status"
                  data-testid="redaction-count-badge"
                  className="bg-surface-tertiary text-text-primary rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums"
                >
                  {redactedExport.totalRedactions} items redacted
                </span>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <fieldset className="border-border-light rounded-lg border p-3">
                  <legend className="text-text-secondary px-1 text-xs font-semibold">
                    Auto-redaction rules
                  </legend>
                  <div className="mt-1 grid grid-cols-2 gap-2 text-sm">
                    {(
                      [
                        ['email', 'Emails'],
                        ['apiKey', 'API Keys & Tokens'],
                        ['phone', 'Phone Numbers'],
                        ['ip', 'IPv4 Addresses'],
                        ['idCard', 'Cards / IDs'],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key} className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          checked={redactionOpts[key]}
                          onChange={(e) =>
                            setRedactionOpts((prev) => ({ ...prev, [key]: e.target.checked }))
                          }
                          className="rounded"
                        />
                        <span>
                          {label}{' '}
                          <span className="text-text-secondary text-xs tabular-nums">
                            ({redactedExport.countsByCategory[key]})
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                <div className="border-border-light flex flex-col justify-between gap-2 rounded-lg border p-3">
                  <label htmlFor="dopame-custom-terms" className="text-xs font-semibold">
                    Custom sensitive keywords (comma-separated)
                  </label>
                  <input
                    id="dopame-custom-terms"
                    data-testid="redact-custom-terms-input"
                    type="text"
                    value={customTermsInput}
                    onChange={(e) => setCustomTermsInput(e.target.value)}
                    placeholder="e.g. ProjectPhoenix, InternalSecret"
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                  />
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleCopyRedacted()}
                      data-testid="copy-redacted-button"
                      className="bg-surface-tertiary hover:bg-surface-hover text-text-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium"
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                      <span>Copy Redacted Markdown</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadRedacted}
                      data-testid="download-redacted-button"
                      className="border-border-medium hover:bg-surface-hover text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium"
                    >
                      <Download className="size-3.5" aria-hidden="true" />
                      <span>Download Redacted .md</span>
                    </button>
                  </div>
                </div>
              </div>

              <div>
                <h3 className="text-text-secondary mb-1.5 text-xs font-semibold uppercase tracking-wider">
                  Redacted Markdown Preview
                </h3>
                <pre
                  data-testid="redacted-markdown-preview"
                  className="border-border-light bg-surface-secondary text-text-primary max-h-64 overflow-auto rounded-lg border p-3 font-mono text-xs whitespace-pre-wrap"
                >
                  {redactedExport.markdown}
                </pre>
              </div>
            </div>
          )}

          {/* TAB 2: HANDOFF BRIEF */}
          {activeTab === 'handoff' && (
            <div
              role="tabpanel"
              id="dopame-panel-handoff"
              aria-labelledby="dopame-tab-handoff"
              className="flex flex-col gap-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-text-secondary text-sm">
                  Deterministic handoff brief &amp; persistent checklist extracted from{' '}
                  <strong className="text-text-primary tabular-nums">{handoffBrief.turnCount}</strong>{' '}
                  messages ({handoffBrief.codeBlocks.length} code blocks).
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyHandoff()}
                    data-testid="copy-handoff-button"
                    className="border-border-medium hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium"
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    <span>Copy Handoff Markdown</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleInjectFreshChat}
                    data-testid="handoff-new-chat-button"
                    className="bg-surface-tertiary hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold"
                  >
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                    <span>Start Fresh Chat with Handoff</span>
                  </button>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="border-border-light flex flex-col gap-2.5 rounded-lg border p-3.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
                    Action Checklist ({checklist.filter((c) => c.done).length}/{checklist.length} done)
                  </h3>
                  <ul className="flex max-h-52 flex-col gap-1.5 overflow-y-auto" aria-label="Handoff checklist">
                    {checklist.map((item) => (
                      <li key={item.id} className="flex items-start justify-between gap-2 text-sm">
                        <label className="flex cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            checked={item.done}
                            onChange={(e) =>
                              updateChecklist(
                                checklist.map((c) =>
                                  c.id === item.id ? { ...c, done: e.target.checked } : c,
                                ),
                              )
                            }
                            className="mt-1 rounded"
                          />
                          <span className={item.done ? 'text-text-secondary line-through' : ''}>
                            {item.text}
                          </span>
                        </label>
                        <button
                          type="button"
                          aria-label={`Remove checklist item ${item.text}`}
                          onClick={() =>
                            updateChecklist(checklist.filter((c) => c.id !== item.id))
                          }
                          className="text-text-secondary hover:text-text-primary shrink-0 p-1"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                  <form onSubmit={handleAddChecklistItem} className="mt-auto flex gap-2 pt-2">
                    <label htmlFor="dopame-new-checklist-item" className="sr-only">
                      New checklist item
                    </label>
                    <input
                      id="dopame-new-checklist-item"
                      data-testid="handoff-new-item-input"
                      type="text"
                      value={newTaskText}
                      onChange={(e) => setNewTaskText(e.target.value)}
                      placeholder="Add follow-up action..."
                      className="border-border-medium bg-surface-secondary text-text-primary min-w-0 flex-1 rounded-md border px-2.5 py-1.5 text-sm"
                    />
                    <button
                      type="submit"
                      data-testid="handoff-add-item-button"
                      aria-label="Add checklist item"
                      className="bg-surface-tertiary hover:bg-surface-hover inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                      <span>Add</span>
                    </button>
                  </form>
                </div>

                <div className="flex flex-col gap-1.5">
                  <h3 className="text-text-secondary text-xs font-semibold uppercase tracking-wider">
                    Structured Handoff Preview
                  </h3>
                  <pre
                    data-testid="handoff-markdown-preview"
                    className="border-border-light bg-surface-secondary text-text-primary max-h-64 flex-1 overflow-auto rounded-lg border p-3 font-mono text-xs whitespace-pre-wrap"
                  >
                    {handoffMarkdown}
                  </pre>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: MESSAGE REVISION & RESPONSE DIFF */}
          {activeTab === 'diff' && (
            <div
              role="tabpanel"
              id="dopame-panel-diff"
              aria-labelledby="dopame-tab-diff"
              className="flex flex-col gap-4"
            >
              {diffCandidates.length < 2 ? (
                <p role="status" className="text-text-secondary text-sm">
                  Send at least two messages (or edit/regenerate a reply) to compare responses side by side.
                </p>
              ) : (
                <>
                  {siblingGroups.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-text-secondary text-xs font-medium">
                        Detected edited/regenerated revisions:
                      </span>
                      {siblingGroups.map((grp, idx) => (
                        <button
                          key={grp[0].id}
                          type="button"
                          onClick={() => {
                            setBaseMsgId(grp[grp.length - 2].id);
                            setCompareMsgId(grp[grp.length - 1].id);
                          }}
                          className="border-border-medium hover:bg-surface-hover rounded-md border px-2.5 py-1 text-xs font-medium"
                        >
                          Revision Set #{idx + 1} ({grp.length} versions)
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <label htmlFor="dopame-diff-base" className="text-xs font-semibold">
                        Base message (Version A)
                      </label>
                      <select
                        id="dopame-diff-base"
                        data-testid="diff-base-select"
                        value={baseMessage?.id || ''}
                        onChange={(e) => setBaseMsgId(e.target.value)}
                        className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                      >
                        {diffCandidates.map((m) => (
                          <option key={m.id} value={m.id}>
                            #{m.index} [{m.role}] {m.text.slice(0, 56)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label htmlFor="dopame-diff-compare" className="text-xs font-semibold">
                        Compare message (Version B)
                      </label>
                      <select
                        id="dopame-diff-compare"
                        data-testid="diff-compare-select"
                        value={compareMessage?.id || ''}
                        onChange={(e) => setCompareMsgId(e.target.value)}
                        className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                      >
                        {diffCandidates.map((m) => (
                          <option key={m.id} value={m.id}>
                            #{m.index} [{m.role}] {m.text.slice(0, 56)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      role="status"
                      data-testid="diff-stats-summary"
                      className="flex flex-wrap items-center gap-3 text-xs font-medium tabular-nums"
                    >
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{diffResult.addedWords} added words
                      </span>
                      <span className="text-rose-700 dark:text-rose-400">
                        -{diffResult.removedWords} removed words
                      </span>
                      <span className="text-text-secondary">
                        {diffResult.similarityPercent}% similarity
                      </span>
                    </div>
                    <div className="inline-flex gap-1">
                      <button
                        type="button"
                        aria-pressed={diffMode === 'unified'}
                        onClick={() => setDiffMode('unified')}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                          diffMode === 'unified'
                            ? 'bg-surface-tertiary text-text-primary'
                            : 'text-text-secondary hover:bg-surface-hover'
                        }`}
                      >
                        Unified View
                      </button>
                      <button
                        type="button"
                        aria-pressed={diffMode === 'split'}
                        onClick={() => setDiffMode('split')}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                          diffMode === 'split'
                            ? 'bg-surface-tertiary text-text-primary'
                            : 'text-text-secondary hover:bg-surface-hover'
                        }`}
                      >
                        Split View
                      </button>
                    </div>
                  </div>

                  {diffMode === 'unified' ? (
                    <div
                      data-testid="diff-output"
                      className="border-border-light bg-surface-secondary max-h-64 overflow-auto rounded-lg border p-3.5 text-sm leading-relaxed whitespace-pre-wrap"
                    >
                      {diffResult.segments.map((seg, idx) => {
                        if (seg.type === 'add') {
                          return (
                            <ins
                              key={idx}
                              className="rounded bg-emerald-500/20 px-0.5 text-emerald-900 no-underline dark:text-emerald-200"
                            >
                              {seg.text}
                            </ins>
                          );
                        }
                        if (seg.type === 'remove') {
                          return (
                            <del
                              key={idx}
                              className="rounded bg-rose-500/20 px-0.5 text-rose-900 line-through dark:text-rose-200"
                            >
                              {seg.text}
                            </del>
                          );
                        }
                        return <span key={idx}>{seg.text}</span>;
                      })}
                    </div>
                  ) : (
                    <div
                      data-testid="diff-output"
                      className="grid max-h-64 gap-3 overflow-auto sm:grid-cols-2"
                    >
                      <div className="border-border-light bg-surface-secondary rounded-lg border p-3 text-sm whitespace-pre-wrap">
                        <div className="text-text-secondary mb-1.5 text-xs font-semibold">
                          Version A (#{baseMessage?.index})
                        </div>
                        {diffResult.segments
                          .filter((s) => s.type !== 'add')
                          .map((seg, idx) =>
                            seg.type === 'remove' ? (
                              <del
                                key={idx}
                                className="rounded bg-rose-500/20 px-0.5 text-rose-900 dark:text-rose-200"
                              >
                                {seg.text}
                              </del>
                            ) : (
                              <span key={idx}>{seg.text}</span>
                            ),
                          )}
                      </div>
                      <div className="border-border-light bg-surface-secondary rounded-lg border p-3 text-sm whitespace-pre-wrap">
                        <div className="text-text-secondary mb-1.5 text-xs font-semibold">
                          Version B (#{compareMessage?.index})
                        </div>
                        {diffResult.segments
                          .filter((s) => s.type !== 'remove')
                          .map((seg, idx) =>
                            seg.type === 'add' ? (
                              <ins
                                key={idx}
                                className="rounded bg-emerald-500/20 px-0.5 text-emerald-900 no-underline dark:text-emerald-200"
                              >
                                {seg.text}
                              </ins>
                            ) : (
                              <span key={idx}>{seg.text}</span>
                            ),
                          )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* TAB 4: PROMPT A/B ASSERTION EVAL BENCH */}
          {activeTab === 'eval' && activeSuite && (
            <div
              role="tabpanel"
              id="dopame-panel-eval"
              aria-labelledby="dopame-tab-eval"
              className="flex flex-col gap-4"
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="flex flex-col gap-1">
                  <label htmlFor="eval-suite-name" className="text-xs font-semibold">
                    Suite name
                  </label>
                  <input
                    id="eval-suite-name"
                    type="text"
                    value={activeSuite.name}
                    onChange={(e) => updateActiveSuite({ name: e.target.value })}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="eval-endpoint" className="text-xs font-semibold">
                    Endpoint
                  </label>
                  <select
                    id="eval-endpoint"
                    value={activeSuite.endpoint}
                    onChange={(e) => {
                      const nextEp = e.target.value;
                      const nextModel = availableModels[nextEp]?.[0] || activeSuite.model;
                      updateActiveSuite({ endpoint: nextEp, model: nextModel });
                    }}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                  >
                    {endpointOptions.length === 0 ? (
                      <option value={activeSuite.endpoint}>{activeSuite.endpoint}</option>
                    ) : (
                      endpointOptions.map((ep) => (
                        <option key={ep} value={ep}>
                          {ep}
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="eval-model" className="text-xs font-semibold">
                    Model
                  </label>
                  <select
                    id="eval-model"
                    value={activeSuite.model}
                    onChange={(e) => updateActiveSuite({ model: e.target.value })}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-sm"
                  >
                    {currentEndpointModels.length === 0 ? (
                      <option value={activeSuite.model}>{activeSuite.model}</option>
                    ) : (
                      currentEndpointModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>

              {savedPresets.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="eval-load-preset" className="text-text-secondary text-xs font-medium">
                    Load settings from saved preset:
                  </label>
                  <select
                    id="eval-load-preset"
                    defaultValue=""
                    onChange={(e) => {
                      if (e.target.value) {
                        handleApplyPresetToEval(e.target.value);
                      }
                    }}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2 py-1 text-xs"
                  >
                    <option value="">Choose a preset...</option>
                    {savedPresets.map((p) => (
                      <option key={p.presetId || p.title} value={p.presetId || ''}>
                        {p.title || p.model}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor="eval-system-prompt" className="text-xs font-semibold">
                    System instructions
                  </label>
                  <textarea
                    id="eval-system-prompt"
                    rows={2}
                    value={activeSuite.systemInstructions}
                    onChange={(e) => updateActiveSuite({ systemInstructions: e.target.value })}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor="eval-prompt-template" className="text-xs font-semibold">
                    Prompt template (use {'{{input}}'})
                  </label>
                  <textarea
                    id="eval-prompt-template"
                    rows={2}
                    value={activeSuite.promptTemplate}
                    onChange={(e) => updateActiveSuite({ promptTemplate: e.target.value })}
                    className="border-border-medium bg-surface-secondary text-text-primary rounded-md border px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-text-secondary text-xs font-semibold uppercase tracking-wider">
                    Test Cases ({activeSuite.cases.length})
                  </h3>
                  <button
                    type="button"
                    data-testid="eval-add-case-button"
                    onClick={() =>
                      updateActiveSuite({
                        cases: [
                          ...activeSuite.cases,
                          {
                            id: `case-${Date.now()}`,
                            name: `Case ${activeSuite.cases.length + 1}`,
                            input: 'Explain one benefit of unit testing.',
                            mustContain: 'test',
                            mustNotContain: '',
                            minWords: 4,
                          },
                        ],
                      })
                    }
                    className="border-border-medium hover:bg-surface-hover inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium"
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    <span>Add Test Case</span>
                  </button>
                </div>

                <div className="flex max-h-44 flex-col gap-2 overflow-y-auto">
                  {activeSuite.cases.map((tc, idx) => (
                    <div
                      key={tc.id}
                      className="border-border-light bg-surface-secondary/60 grid gap-2 rounded-lg border p-2.5 sm:grid-cols-12"
                    >
                      <input
                        aria-label={`Test case ${idx + 1} name`}
                        value={tc.name}
                        onChange={(e) =>
                          updateActiveSuite({
                            cases: activeSuite.cases.map((c) =>
                              c.id === tc.id ? { ...c, name: e.target.value } : c,
                            ),
                          })
                        }
                        placeholder="Case name"
                        className="border-border-medium bg-surface-primary text-text-primary rounded border px-2 py-1 text-xs sm:col-span-3"
                      />
                      <input
                        aria-label={`Test case ${idx + 1} input`}
                        value={tc.input}
                        onChange={(e) =>
                          updateActiveSuite({
                            cases: activeSuite.cases.map((c) =>
                              c.id === tc.id ? { ...c, input: e.target.value } : c,
                            ),
                          })
                        }
                        placeholder="Prompt input"
                        className="border-border-medium bg-surface-primary text-text-primary rounded border px-2 py-1 text-xs sm:col-span-4"
                      />
                      <input
                        aria-label={`Test case ${idx + 1} required keywords`}
                        value={tc.mustContain}
                        onChange={(e) =>
                          updateActiveSuite({
                            cases: activeSuite.cases.map((c) =>
                              c.id === tc.id ? { ...c, mustContain: e.target.value } : c,
                            ),
                          })
                        }
                        placeholder="Must contain (csv)"
                        className="border-border-medium bg-surface-primary text-text-primary rounded border px-2 py-1 text-xs sm:col-span-3"
                      />
                      <input
                        aria-label={`Test case ${idx + 1} minimum words`}
                        type="number"
                        min={0}
                        value={tc.minWords}
                        onChange={(e) =>
                          updateActiveSuite({
                            cases: activeSuite.cases.map((c) =>
                              c.id === tc.id
                                ? { ...c, minWords: Math.max(0, Number(e.target.value) || 0) }
                                : c,
                            ),
                          })
                        }
                        className="border-border-medium bg-surface-primary text-text-primary rounded border px-2 py-1 text-xs tabular-nums sm:col-span-1"
                      />
                      <button
                        type="button"
                        aria-label={`Remove test case ${tc.name}`}
                        disabled={activeSuite.cases.length <= 1}
                        onClick={() =>
                          updateActiveSuite({
                            cases: activeSuite.cases.filter((c) => c.id !== tc.id),
                          })
                        }
                        className="text-text-secondary hover:text-text-primary flex items-center justify-center rounded p-1 disabled:opacity-30 sm:col-span-1"
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {!evalRunning ? (
                    <button
                      type="button"
                      onClick={() => void handleRunEval()}
                      data-testid="eval-run-button"
                      className="bg-surface-tertiary hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold"
                    >
                      <Play className="size-3.5" aria-hidden="true" />
                      <span>Run Evaluation Suite</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleStopEval}
                      className="border-border-medium hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-xs font-semibold"
                    >
                      <Square className="size-3.5" aria-hidden="true" />
                      <span>Stop</span>
                    </button>
                  )}
                  {evalResults.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleCopyScorecard()}
                      className="border-border-medium hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium"
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                      <span>Copy Scorecard Markdown</span>
                    </button>
                  )}
                </div>
                {evalProgress && (
                  <span role="status" data-testid="eval-status" className="text-text-secondary text-xs font-medium">
                    {evalProgress}
                  </span>
                )}
              </div>

              {evalResults.length > 0 && (
                <div className="border-border-light overflow-x-auto rounded-lg border">
                  <div className="border-border-light bg-surface-secondary flex items-center justify-between border-b px-3 py-2 text-xs font-semibold tabular-nums">
                    <span>
                      Scorecard: {evalPassedCount}/{evalResults.length} passed
                    </span>
                    <span className="text-text-secondary">
                      Avg{' '}
                      {Math.round(
                        evalResults.reduce((s, r) => s + r.latencyMs, 0) / evalResults.length,
                      )}{' '}
                      ms
                    </span>
                  </div>
                  <table className="w-full border-collapse text-left text-xs" data-testid="eval-scorecard-table">
                    <thead>
                      <tr className="border-border-light text-text-secondary border-b">
                        <th className="px-3 py-2 font-medium">Case</th>
                        <th className="px-3 py-2 font-medium">Verdict</th>
                        <th className="px-3 py-2 text-right font-medium">Words</th>
                        <th className="px-3 py-2 text-right font-medium">Latency</th>
                        <th className="px-3 py-2 font-medium">Details / Output Preview</th>
                      </tr>
                    </thead>
                    <tbody>
                      {evalResults.map((r) => (
                        <tr key={r.caseId} className="border-border-light border-b last:border-b-0">
                          <td className="px-3 py-2 font-medium">{r.caseName}</td>
                          <td className="px-3 py-2">
                            <span
                              className={`rounded px-1.5 py-0.5 font-semibold ${
                                r.passed
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                              }`}
                            >
                              {r.passed ? 'PASS' : 'FAIL'}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.wordCount}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.latencyMs} ms</td>
                          <td className="max-w-xs px-3 py-2">
                            <div className="truncate text-text-secondary">
                              {r.passed ? r.reply.slice(0, 90) : r.reasons.join('; ')}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* TAB 5: IN-APP LINK OPENER */}
          {activeTab === 'link' && (
            <div
              role="tabpanel"
              id="dopame-panel-link"
              aria-labelledby="dopame-tab-link"
              className="flex flex-col gap-3"
            >
              <p className="text-text-secondary text-sm">
                Dopame OS windows have no browser address bar. Paste any LibreChat conversation or
                shared link path here to open it directly inside this window.
              </p>
              <form onSubmit={handleOpenInAppLink} className="flex flex-wrap gap-2">
                <label htmlFor="dopame-inapp-link" className="sr-only">
                  LibreChat link or path
                </label>
                <input
                  id="dopame-inapp-link"
                  data-testid="inapp-link-input"
                  type="text"
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  placeholder="/share/<shareId> or /c/<conversationId>"
                  className="border-border-medium bg-surface-secondary text-text-primary min-w-[260px] flex-1 rounded-md border px-3 py-2 font-mono text-sm"
                />
                <button
                  type="submit"
                  data-testid="inapp-link-open-button"
                  className="bg-surface-tertiary hover:bg-surface-hover rounded-lg px-4 py-2 text-sm font-medium"
                >
                  Open in App
                </button>
              </form>
              {linkError && (
                <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
                  {linkError}
                </p>
              )}
            </div>
          )}
        </div>
        {statusNotice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="dopame-studio-status"
            className="border-border-light bg-surface-secondary text-text-primary relative z-20 shrink-0 border-t px-5 py-2.5 text-xs font-medium"
          >
            {statusNotice}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
