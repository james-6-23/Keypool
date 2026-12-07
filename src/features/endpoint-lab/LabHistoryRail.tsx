import { useState } from 'react';
import {
  Bookmark,
  Check,
  CheckCircle2,
  Clock,
  History,
  PanelRightOpen,
  Pencil,
  Play,
  Server,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '@/components/ui/sheet';
import type {
  EndpointPresetSummary,
  ProbeRunSummary,
} from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { formatRelative } from '@/lib/utils';
import { protocolShortLabelKey } from './types';

interface LabHistoryRailProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presets: EndpointPresetSummary[];
  history: ProbeRunSummary[];
  onLoadPreset: (preset: EndpointPresetSummary) => void;
  onPromotePreset?: (preset: EndpointPresetSummary) => void;
  onRenamePreset: (preset: EndpointPresetSummary, nextLabel: string) => void;
  onDeletePreset: (id: string) => void;
  onLoadHistoryRun: (run: ProbeRunSummary) => void;
  onDeleteHistoryRun: (id: string) => void;
  /** Open the Verification History screen, optionally focused on one run. */
  onOpenHistoryRun: (id: string | null) => void;
}

export function LabHistoryRail({
  open,
  onOpenChange,
  presets,
  history,
  onLoadPreset,
  onPromotePreset,
  onRenamePreset,
  onDeletePreset,
  onLoadHistoryRun,
  onDeleteHistoryRun,
  onOpenHistoryRun,
}: LabHistoryRailProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'presets' | 'history'>('presets');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState('');

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={t('common.close')} className="w-[380px]">
        <div className="border-b border-border/60 px-4 pb-3 pt-4">
          <SheetTitle className="text-[14px] font-semibold tracking-tight">
            {t('lab.history.title')}
          </SheetTitle>
          <SheetDescription className="mt-0.5 text-[11.5px] text-muted-foreground">
            {t('lab.history.subtitle')}
          </SheetDescription>

          <div role="tablist" className="seg-track mt-3">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'presets'}
              data-active={tab === 'presets'}
              onClick={() => setTab('presets')}
              className="seg-item px-3 text-[11.5px]"
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span>{t('lab.history.presetsTab')}</span>
              <span className="tabular text-[10.5px] opacity-75">
                {presets.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              data-active={tab === 'history'}
              onClick={() => setTab('history')}
              className="seg-item px-3 text-[11.5px]"
            >
              <Clock className="h-3.5 w-3.5" />
              <span>{t('lab.history.runsTab')}</span>
              <span className="tabular text-[10.5px] opacity-75">
                {history.length}
              </span>
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {tab === 'presets' ? (
            presets.length === 0 ? (
              <div className="py-12 text-center text-[12px] text-muted-foreground">
                {t('lab.history.emptyPresets')}
              </div>
            ) : (
              presets.map((preset) => {
                const isEditing = editingId === preset.id;
                return (
                  <div
                    key={preset.id}
                    className="surface-card rounded-xl p-3 text-[12px]"
                  >
                    {isEditing ? (
                      <form
                        className="flex items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const next = draftLabel.trim();
                          if (next) onRenamePreset(preset, next);
                          setEditingId(null);
                        }}
                      >
                        <Input
                          value={draftLabel}
                          onChange={(e) => setDraftLabel(e.target.value)}
                          className="h-7 flex-1 text-[12px]"
                          autoFocus
                        />
                        <Button
                          type="submit"
                          size="icon"
                          className="h-7 w-7 shrink-0"
                          aria-label={t('common.save')}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 shrink-0"
                          onClick={() => setEditingId(null)}
                          aria-label={t('common.cancel')}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </form>
                    ) : (
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold text-foreground">
                            {preset.label}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {preset.baseUrl}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                            {preset.keyMasked && (
                              <code className="rounded bg-foreground/[0.05] px-1.5 py-0.5 font-mono">
                                {preset.keyMasked}
                              </code>
                            )}
                            {preset.protocolHint && (
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">
                                {t(protocolShortLabelKey(preset.protocolHint))}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            title={t('lab.history.loadPreset')}
                            aria-label={t('lab.history.loadPreset')}
                            onClick={() => {
                              onLoadPreset(preset);
                              onOpenChange(false);
                            }}
                          >
                            <Play className="h-3.5 w-3.5 text-primary" />
                          </Button>
                          {onPromotePreset && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              title={t('lab.actionBar.promoteToPool')}
                              aria-label={t('lab.actionBar.promoteToPool')}
                              onClick={() => {
                                onPromotePreset(preset);
                                onOpenChange(false);
                              }}
                            >
                              <Server className="h-3.5 w-3.5 text-primary" />
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            title={t('lab.history.renamePreset')}
                            aria-label={t('lab.history.renamePreset')}
                            onClick={() => {
                              setEditingId(preset.id);
                              setDraftLabel(preset.label);
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 hover:text-destructive"
                            title={t('common.delete')}
                            aria-label={t('common.delete')}
                            onClick={() => onDeletePreset(preset.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )
          ) : history.length === 0 ? (
            <div className="py-12 text-center text-[12px] text-muted-foreground">
              {t('lab.history.emptyRuns')}
            </div>
          ) : (
            history.map((run) => (
              <div
                key={run.id}
                className="surface-card rounded-xl p-3 text-[12px]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-semibold text-foreground">
                        {run.host}
                      </span>
                      <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {t(protocolShortLabelKey(run.protocol))}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">
                      {run.baseUrl}
                    </div>
                    <div className="tabular mt-1.5 flex items-center gap-2 text-[11px]">
                      <span className="inline-flex items-center gap-1 font-medium text-status-active">
                        <CheckCircle2 className="h-3 w-3" />
                        {run.modelsPassed}
                      </span>
                      {run.modelsFailed > 0 && (
                        <span className="inline-flex items-center gap-1 font-medium text-status-dead">
                          <XCircle className="h-3 w-3" />
                          {run.modelsFailed}
                        </span>
                      )}
                      <span className="text-muted-foreground">
                        / {run.modelsTotal}
                      </span>
                      <span className="ml-auto text-[10.5px] text-muted-foreground">
                        {formatRelative(t, run.createdAt)}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      title={t('lab.history.viewDetail')}
                      aria-label={t('lab.history.viewDetail')}
                      onClick={() => onOpenHistoryRun(run.id)}
                    >
                      <PanelRightOpen className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      title={t('lab.history.rerun')}
                      aria-label={t('lab.history.rerun')}
                      onClick={() => {
                        onLoadHistoryRun(run);
                        onOpenChange(false);
                      }}
                    >
                      <Play className="h-3.5 w-3.5 text-primary" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 hover:text-destructive"
                      title={t('common.delete')}
                      aria-label={t('common.delete')}
                      onClick={() => onDeleteHistoryRun(run.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
        {tab === 'history' && (
          <div className="border-t border-border/60 p-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full gap-1.5"
              onClick={() => onOpenHistoryRun(null)}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              {t('lab.history.openFullHistory')}
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
