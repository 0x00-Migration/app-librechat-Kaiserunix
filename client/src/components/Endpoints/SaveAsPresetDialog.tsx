import React, { useEffect, useId, useState } from 'react';
import { useCreatePresetMutation } from 'librechat-data-provider/react-query';
import {
  OGDialogTemplate,
  OGDialog,
  Button,
  Input,
  Label,
  useToastContext,
} from '@librechat/client';
import type { TEditPresetProps } from '~/common';
import { NotificationSeverity } from '~/common';
import { cleanupPreset } from '~/utils';
import { useLocalize } from '~/hooks';

const SaveAsPresetDialog = ({ open, onOpenChange, preset }: TEditPresetProps) => {
  const localize = useLocalize();
  const formId = useId();
  const inputId = `${formId}-name`;
  const instructionsId = `${formId}-instructions`;
  const tempId = `${formId}-temperature`;
  const [title, setTitle] = useState<string>(preset.title ?? localize('com_endpoint_my_preset'));
  const [promptPrefix, setPromptPrefix] = useState<string>(preset.promptPrefix ?? '');
  const [temperature, setTemperature] = useState<string>(
    typeof preset.temperature === 'number' ? String(preset.temperature) : '',
  );
  const createPresetMutation = useCreatePresetMutation();
  const { showToast } = useToastContext();

  const submitPreset = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedTemp = temperature.trim() === '' ? undefined : Number(temperature);
    const _preset = cleanupPreset({
      preset: {
        ...preset,
        title,
        ...(promptPrefix.trim() ? { promptPrefix: promptPrefix.trim() } : {}),
        ...(typeof parsedTemp === 'number' && Number.isFinite(parsedTemp)
          ? { temperature: Math.max(0, Math.min(2, parsedTemp)) }
          : {}),
      },
    });

    const toastTitle =
      (_preset.title ?? '') ? `\`${_preset.title}\`` : localize('com_endpoint_preset_title');

    createPresetMutation.mutate(_preset, {
      onSuccess: () => {
        showToast({
          message: `${toastTitle} ${localize('com_ui_saved')}`,
        });
        onOpenChange(false); // Close the dialog on success
      },
      onError: () => {
        showToast({
          message: localize('com_endpoint_preset_save_error'),
          severity: NotificationSeverity.ERROR,
        });
      },
    });
  };

  useEffect(() => {
    if (open) {
      setTitle(preset.title ?? localize('com_endpoint_my_preset'));
      setPromptPrefix(preset.promptPrefix ?? '');
      setTemperature(typeof preset.temperature === 'number' ? String(preset.temperature) : '');
    }
  }, [localize, open, preset.title, preset.promptPrefix, preset.temperature]);

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        title={localize('com_endpoint_save_as_preset')}
        className="z-[90] w-11/12 max-w-md"
        overlayClassName="z-[80]"
        showCloseButton={false}
        main={
          <form
            id={formId}
            aria-label={localize('com_endpoint_save_as_preset')}
            onSubmit={submitPreset}
            className="flex w-full flex-col items-center gap-3"
          >
            <div className="grid w-full items-center gap-1.5">
              <Label htmlFor={inputId} className="text-start text-sm font-medium">
                {localize('com_endpoint_preset_name')}
              </Label>
              <Input
                id={inputId}
                data-testid="preset-name-input"
                value={title || ''}
                onChange={(e) => setTitle(e.target.value || '')}
                placeholder={localize('com_endpoint_preset_custom_name_placeholder')}
                className="rounded-theme-control flex h-10 max-h-10 w-full resize-none"
              />
            </div>
            <div className="grid w-full items-center gap-1.5">
              <Label htmlFor={instructionsId} className="text-start text-sm font-medium">
                Custom instructions (optional)
              </Label>
              <textarea
                id={instructionsId}
                data-testid="preset-instructions-input"
                rows={3}
                value={promptPrefix}
                onChange={(e) => setPromptPrefix(e.target.value)}
                placeholder="e.g. Answer concisely with bullet points and code examples."
                className="border-border-medium bg-surface-primary text-text-primary rounded-theme-control focus-visible:ring-focus-control w-full resize-y border px-3 py-2 text-sm focus:outline-hidden focus-visible:ring-2"
              />
            </div>
            <div className="grid w-full items-center gap-1.5">
              <Label htmlFor={tempId} className="text-start text-sm font-medium">
                Temperature (optional, 0–2)
              </Label>
              <Input
                id={tempId}
                data-testid="preset-temperature-input"
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(e.target.value)}
                placeholder="0.7"
                className="rounded-theme-control flex h-10 max-h-10 w-full"
              />
            </div>
            {createPresetMutation.isLoading && (
              <p role="status" className="text-text-secondary w-full text-xs">
                Saving preset...
              </p>
            )}
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={formId}
            variant="submit"
            data-testid="save-preset-submit"
            disabled={createPresetMutation.isLoading}
          >
            {createPresetMutation.isLoading ? 'Saving...' : localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
};

export default SaveAsPresetDialog;
