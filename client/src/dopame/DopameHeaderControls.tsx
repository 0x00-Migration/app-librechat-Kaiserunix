import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import type { TMessage, TPreset } from 'librechat-data-provider';
import { Sparkles } from 'lucide-react';
import { Button, TooltipAnchor } from '@librechat/client';
import { useChatContext } from '~/Providers';
import usePresets from '~/hooks/Conversations/usePresets';
import type { DopameStudioTab } from './DopameStudioModal';

const DopameStudioModal = lazy(() => import('./DopameStudioModal'));

interface DopameHeaderControlsProps {
  isSubmitting: boolean;
}

export default function DopameHeaderControls({ isSubmitting }: DopameHeaderControlsProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { conversation, getMessages } = useChatContext();
  const { onSelectPreset } = usePresets();
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioTab, setStudioTab] = useState<DopameStudioTab>('redact');
  const [phaseLabel, setPhaseLabel] = useState<'Ready' | 'Streaming response...' | 'Response complete'>('Ready');
  const wasSubmittingRef = useRef(false);

  // Track streaming lifecycle into clear readable text for Dopame's AI supervisor (+10)
  useEffect(() => {
    if (isSubmitting) {
      wasSubmittingRef.current = true;
      setPhaseLabel('Streaming response...');
    } else if (wasSubmittingRef.current) {
      wasSubmittingRef.current = false;
      setPhaseLabel('Response complete');
    }
  }, [isSubmitting]);

  useEffect(() => {
    if (!isSubmitting) {
      setPhaseLabel('Ready');
      wasSubmittingRef.current = false;
    }
  }, [conversation?.conversationId, isSubmitting]);

  // Listen to supervisor action UI sync events (open conversation / apply preset)
  useEffect(() => {
    const onOpenConvo = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId?: string }>).detail;
      if (detail?.conversationId) {
        navigate(`/c/${detail.conversationId}`);
      }
    };
    const onApplyPreset = (e: Event) => {
      const detail = (e as CustomEvent<{ preset?: TPreset }>).detail;
      if (detail?.preset) {
        onSelectPreset(detail.preset);
      }
    };
    const onOpenStudio = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: DopameStudioTab }>).detail;
      if (detail?.tab) {
        setStudioTab(detail.tab);
      }
      setStudioOpen(true);
    };

    window.addEventListener('dopame:open-conversation', onOpenConvo);
    window.addEventListener('dopame:apply-preset', onApplyPreset);
    window.addEventListener('dopame:open-studio', onOpenStudio);
    return () => {
      window.removeEventListener('dopame:open-conversation', onOpenConvo);
      window.removeEventListener('dopame:apply-preset', onApplyPreset);
      window.removeEventListener('dopame:open-studio', onOpenStudio);
    };
  }, [navigate, onSelectPreset]);

  const activeMessages: TMessage[] = (() => {
    const live = typeof getMessages === 'function' ? getMessages() : null;
    if (Array.isArray(live) && live.length > 0) {
      return live;
    }
    const convoId = conversation?.conversationId;
    if (convoId) {
      const cached = queryClient.getQueryData<TMessage[]>([QueryKeys.messages, convoId]);
      if (Array.isArray(cached)) {
        return cached;
      }
    }
    return [];
  })();

  const activePresetTitle = conversation?.presetId && conversation?.title ? conversation.title : null;
  const statusText = activePresetTitle ? `${phaseLabel} · Preset: ${activePresetTitle}` : phaseLabel;

  return (
    <div className="flex items-center gap-1.5">
      <span
        role="status"
        aria-live="polite"
        data-testid="dopame-chat-status"
        className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium md:inline-flex ${
          isSubmitting
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            : 'border-border-light bg-surface-secondary/70 text-text-secondary'
        }`}
      >
        <span
          aria-hidden="true"
          className={`size-1.5 rounded-full ${
            isSubmitting ? 'animate-pulse bg-amber-500' : 'bg-emerald-500'
          }`}
        />
        <span>{statusText}</span>
      </span>

      <TooltipAnchor
        description="Dopame Studio Tools"
        render={
          <Button
            type="button"
            variant="header-action"
            aria-label="Open Dopame Studio tools"
            data-testid="dopame-studio-button"
            onClick={(e) => {
              e.currentTarget.blur();
              setStudioTab('redact');
              setStudioOpen(true);
            }}
            className="h-9 gap-1.5 px-2.5 text-xs font-medium"
          >
            <Sparkles className="size-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Studio</span>
          </Button>
        }
      />

      {studioOpen && (
        <Suspense fallback={null}>
          <DopameStudioModal
            open={studioOpen}
            initialTab={studioTab}
            onClose={() => setStudioOpen(false)}
            conversation={conversation}
            messages={activeMessages}
          />
        </Suspense>
      )}
    </div>
  );
}
