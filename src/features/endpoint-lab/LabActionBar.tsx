import { useState } from 'react';
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  Code2,
  Copy,
  FileText,
  KeyRound,
  Loader2,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import type { KeyProvider } from '@/lib/ipc/types';
import type { ClientSnippetTarget } from '@/lib/tester/clientSnippets';
import type { ReportFormat } from '@/lib/tester/report';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface LabActionBarProps {
  passedCount: number;
  failedCount: number;
  totalModels: number;

  reportFormat: ReportFormat;
  onReportFormatChange: (fmt: ReportFormat) => void;
  includeFullKey: boolean;
  onIncludeFullKeyChange: (next: boolean) => void;
  testedOnly: boolean;
  onTestedOnlyChange: (next: boolean) => void;
  onCopyReport: () => void;

  defaultPresetLabel: string;
  savingPreset: boolean;
  onSavePreset: (label: string) => void;

  onCopyClientConfig: (target: ClientSnippetTarget) => void;

  importableProvider: KeyProvider | null;
  importingToPool: boolean;
  onImportToKeypool: (provider: KeyProvider) => void;
  onPromoteToPool?: () => void;
}

export function LabActionBar({
  passedCount,
  failedCount,
  totalModels,
  reportFormat,
  onReportFormatChange,
  includeFullKey,
  onIncludeFullKeyChange,
  testedOnly,
  onTestedOnlyChange,
  onCopyReport,
  defaultPresetLabel,
  savingPreset,
  onSavePreset,
  onCopyClientConfig,
  importableProvider,
  importingToPool,
  onImportToKeypool,
  onPromoteToPool,
}: LabActionBarProps) {
  const { t } = useTranslation();
  const [presetFormOpen, setPresetFormOpen] = useState(false);
  const [presetName, setPresetName] = useState('');

  const canCopyReport = totalModels > 0;

  const openPresetForm = () => {
    setPresetName(defaultPresetLabel);
    setPresetFormOpen(true);
  };

  return (
    <div className="glass-elevated flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2">
      <div className="tabular flex items-center gap-3 text-[11.5px] text-muted-foreground">
        <span>{t('lab.actionBar.modelsCount', { count: totalModels })}</span>
        {passedCount > 0 && (
          <span className="inline-flex items-center gap-1 font-medium text-status-active">
            <span className="h-1.5 w-1.5 rounded-full bg-status-active" />
            {passedCount}
          </span>
        )}
        {failedCount > 0 && (
          <span className="inline-flex items-center gap-1 font-medium text-status-dead">
            <span className="h-1.5 w-1.5 rounded-full bg-status-dead" />
            {failedCount}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {/* Copy Report split button: muted when 0 models, primary blue when actionable */}
        <div
          className={cn(
            'inline-flex items-center overflow-hidden rounded-full border transition-all',
            canCopyReport
              ? 'border-primary/35 bg-primary text-primary-foreground shadow-sm'
              : 'border-border/60 bg-foreground/[0.04] text-muted-foreground opacity-60',
          )}
        >
          <button
            type="button"
            disabled={!canCopyReport}
            onClick={onCopyReport}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              canCopyReport
                ? 'hover:bg-white/10'
                : 'cursor-not-allowed',
            )}
          >
            <FileText className="h-3.5 w-3.5" />
            <span>{t('lab.actionBar.copyReport')}</span>
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={!canCopyReport}
                aria-label={t('lab.actionBar.reportOptionsAria')}
                className={cn(
                  'inline-flex h-8 items-center border-l px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  canCopyReport
                    ? 'border-white/20 hover:bg-white/15'
                    : 'cursor-not-allowed border-border/50',
                )}
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top" className="w-56">
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  onReportFormatChange('telegram');
                }}
                className="justify-between text-[12px]"
              >
                <span>{t('lab.actionBar.formatTelegram')}</span>
                {reportFormat === 'telegram' && (
                  <Check className="h-3.5 w-3.5 text-primary" />
                )}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  onReportFormatChange('markdown');
                }}
                className="justify-between text-[12px]"
              >
                <span>{t('lab.actionBar.formatMarkdown')}</span>
                {reportFormat === 'markdown' && (
                  <Check className="h-3.5 w-3.5 text-primary" />
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  onIncludeFullKeyChange(!includeFullKey);
                }}
                className="justify-between text-[12px]"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
                  {includeFullKey
                    ? t('lab.actionBar.fullKeyOn')
                    : t('lab.actionBar.maskedKeyDefault')}
                </span>
                {includeFullKey && (
                  <Check className="h-3.5 w-3.5 text-status-cooling" />
                )}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  onTestedOnlyChange(!testedOnly);
                }}
                className="justify-between text-[12px]"
              >
                <span>{t('lab.actionBar.testedOnly')}</span>
                {testedOnly && <Check className="h-3.5 w-3.5 text-primary" />}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {/* Save Preset inline form or trigger */}
        {presetFormOpen ? (
          <form
            className="flex items-center gap-1 rounded-full border border-border/70 bg-background/80 py-0.5 pl-2.5 pr-1"
            onSubmit={(e) => {
              e.preventDefault();
              onSavePreset(presetName.trim() || defaultPresetLabel);
              setPresetFormOpen(false);
            }}
          >
            <Input
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder={t('lab.actionBar.presetLabelPlaceholder')}
              aria-label={t('lab.actionBar.presetLabelPlaceholder')}
              className="h-7 w-36 border-0 bg-transparent px-1 text-[11.5px] shadow-none focus-visible:ring-0"
              autoFocus
            />
            <Button
              type="submit"
              size="sm"
              disabled={savingPreset}
              className="h-6 rounded-full px-2.5 text-[11px]"
            >
              {savingPreset ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                t('common.save')
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setPresetFormOpen(false)}
              className="h-6 rounded-full px-2 text-[11px]"
            >
              {t('common.cancel')}
            </Button>
          </form>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 rounded-full px-3 text-[12px]"
            onClick={openPresetForm}
          >
            <BookmarkPlus className="h-3.5 w-3.5" />
            <span>{t('lab.actionBar.savePreset')}</span>
          </Button>
        )}

        {/* Copy Config dropdown */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 rounded-full px-3 text-[12px]"
            >
              <Code2 className="h-3.5 w-3.5" />
              <span>{t('lab.actionBar.copyConfig')}</span>
              <ChevronDown className="h-3 w-3 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className="w-48">
            <DropdownMenuItem
              onSelect={() => onCopyClientConfig('claudeCode')}
              className="gap-2 text-[12px]"
            >
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              Claude Code (.env)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => onCopyClientConfig('openaiCodex')}
              className="gap-2 text-[12px]"
            >
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              OpenAI / Codex (.env)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => onCopyClientConfig('cherryStudio')}
              className="gap-2 text-[12px]"
            >
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              Cherry Studio (JSON)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => onCopyClientConfig('curl')}
              className="gap-2 text-[12px]"
            >
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              cURL
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Promote tested endpoint or preset to a dynamic Custom Pool */}
        {onPromoteToPool && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onPromoteToPool}
            className="h-8 gap-1.5 rounded-full border-primary/35 bg-primary/[0.06] px-3 text-[12px] text-primary hover:bg-primary/12"
          >
            <Server className="h-3.5 w-3.5" aria-hidden />
            <span>{t('lab.actionBar.promoteToPool')}</span>
          </Button>
        )}

        {/* Import to Keypool (when OpenRouter / DeepSeek detected) */}
        {importableProvider && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={importingToPool}
            onClick={() => onImportToKeypool(importableProvider)}
            className="h-8 gap-1.5 rounded-full px-3 text-[12px]"
          >
            {importingToPool ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <KeyRound className="h-3.5 w-3.5 text-primary" />
            )}
            <span>
              {t('lab.actionBar.importToKeypool', {
                provider: t(`providers.${importableProvider}`),
              })}
            </span>
          </Button>
        )}
      </div>
    </div>
  );
}
