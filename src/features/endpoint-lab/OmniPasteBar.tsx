import { useState } from 'react';
import {
  Claude,
  DeepSeek,
  Gemini,
  Ollama,
  OpenAI,
  OpenRouter,
} from '@lobehub/icons';
import {
  AlertTriangle,
  Check,
  ClipboardPaste,
  Coins,
  Eye,
  EyeOff,
  Hash,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type {
  BalanceSnapshot,
  TesterClipboardPeek,
} from '@/lib/ipc/types';
import { maskApiKey } from '@/lib/tester/parser';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export interface OmniPasteBarProps {
  clipboardPeek: TesterClipboardPeek | null;
  clipboardDismissed: boolean;
  onDismissClipboard: () => void;
  onConsumeClipboard: () => void;

  hasSession: boolean;
  baseUrl: string;
  onBaseUrlChange: (value: string) => void;
  rawUrlMode: boolean;
  onRawUrlModeChange: (next: boolean) => void;

  apiKeys: string[];
  activeKeyIndex: number;
  onActiveKeyIndexChange: (idx: number) => void;
  onActiveKeyEdit: (value: string) => void;

  /** When loaded from a saved preset, secret lives in Rust SQLite only. */
  presetId: string | null;
  presetLabel: string | null;
  presetKeyMasked: string | null;
  onClearPresetKey: () => void;

  vendorHint: string | null;
  balance: BalanceSnapshot | null;
  warnings: string[];

  autoTestTop3: boolean;
  onAutoTestTop3Change: (next: boolean) => void;

  detecting: boolean;
  onPasteRawText: (raw: string) => void;
  onDetect: () => void;
}

export function VendorIcon({
  vendorHint,
  baseUrl,
  size = 15,
}: {
  vendorHint: string | null;
  baseUrl: string;
  size?: number;
}) {
  const hay = `${vendorHint ?? ''} ${baseUrl}`.toLowerCase();
  if (hay.includes('openrouter')) return <OpenRouter size={size} />;
  if (hay.includes('deepseek')) return <DeepSeek.Color size={size} />;
  if (hay.includes('anthropic') || hay.includes('claude')) {
    return <Claude.Color size={size} />;
  }
  if (hay.includes('gemini') || hay.includes('googleapis')) {
    return <Gemini.Color size={size} />;
  }
  if (hay.includes('ollama')) return <Ollama size={size} />;
  if (hay.includes('openai')) return <OpenAI size={size} />;
  return <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />;
}

function formatBalanceText(balance: BalanceSnapshot): string {
  if (balance.remainingUsd !== null && balance.totalUsd !== null) {
    const sym = balance.currency === 'CNY' ? '¥' : '$';
    return `${sym}${balance.remainingUsd.toFixed(2)} / ${sym}${balance.totalUsd.toFixed(2)}`;
  }
  if (balance.remainingUsd !== null) {
    const sym = balance.currency === 'CNY' ? '¥' : '$';
    return `${sym}${balance.remainingUsd.toFixed(2)}`;
  }
  return balance.rawText ?? '—';
}

export function OmniPasteBar({
  clipboardPeek,
  clipboardDismissed,
  onDismissClipboard,
  onConsumeClipboard,
  hasSession,
  baseUrl,
  onBaseUrlChange,
  rawUrlMode,
  onRawUrlModeChange,
  apiKeys,
  activeKeyIndex,
  onActiveKeyIndexChange,
  onActiveKeyEdit,
  presetId,
  presetLabel,
  presetKeyMasked,
  onClearPresetKey,
  vendorHint,
  balance,
  warnings,
  autoTestTop3,
  onAutoTestTop3Change,
  detecting,
  onPasteRawText,
  onDetect,
}: OmniPasteBarProps) {
  const { t } = useTranslation();
  const [pasteDraft, setPasteDraft] = useState('');
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [revealKey, setRevealKey] = useState(false);

  const activeKey = apiKeys[activeKeyIndex] ?? '';
  const usingPresetSecret =
    presetId !== null && activeKey.trim().length === 0 && presetKeyMasked !== null;

  const submitDraft = () => {
    const trimmed = pasteDraft.trim();
    if (!trimmed) return;
    onPasteRawText(trimmed);
    setPasteDraft('');
    setShowPasteBox(false);
  };

  const showClipboardBanner =
    clipboardPeek?.detected === true &&
    clipboardPeek.host !== null &&
    !clipboardDismissed;

  return (
    <div className="space-y-2.5">
      {showClipboardBanner && (
        <div
          role="region"
          aria-label={t('lab.clipboard.bannerAria')}
          className="glass-pill animate-page-in flex items-center justify-between gap-2 rounded-2xl border-primary/30 bg-primary/[0.08] px-3.5 py-2 text-[12.5px] dark:bg-primary/[0.14]"
        >
          <button
            type="button"
            onClick={onConsumeClipboard}
            className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
          >
            <Zap
              className="h-3.5 w-3.5 shrink-0 text-primary"
              aria-hidden
            />
            <span className="truncate font-medium text-foreground">
              {t('lab.clipboard.banner', {
                host: clipboardPeek.host,
                count: clipboardPeek.keyCount,
              })}
            </span>
            {clipboardPeek.vendorHint && (
              <span className="hidden rounded-full bg-background/70 px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground sm:inline">
                {clipboardPeek.vendorHint}
              </span>
            )}
            <span className="ml-auto shrink-0 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground">
              {t('lab.clipboard.quickTest')}
            </span>
          </button>
          <button
            type="button"
            onClick={onDismissClipboard}
            aria-label={t('common.close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {!hasSession || showPasteBox ? (
        <div className="panel p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-primary/12 text-primary">
                <ClipboardPaste className="h-4 w-4" aria-hidden />
              </span>
              <div>
                <h2 className="text-[13px] font-semibold tracking-tight text-foreground">
                  {t('lab.paste.title')}
                </h2>
                <p className="text-[11.5px] text-muted-foreground">
                  {t('lab.paste.subtitle')}
                </p>
              </div>
            </div>
            {hasSession && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 rounded-full px-2.5 text-[11.5px]"
                onClick={() => setShowPasteBox(false)}
              >
                {t('common.cancel')}
              </Button>
            )}
          </div>

          <textarea
            value={pasteDraft}
            onChange={(e) => setPasteDraft(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text');
              if (pasted.trim()) {
                e.preventDefault();
                onPasteRawText(pasted);
                setPasteDraft('');
                setShowPasteBox(false);
              }
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                submitDraft();
              }
            }}
            rows={3}
            placeholder={t('lab.paste.placeholder')}
            aria-label={t('lab.paste.placeholder')}
            className="mt-3 w-full resize-none rounded-xl border border-border/70 bg-background/60 px-3 py-2.5 font-mono text-[12px] leading-relaxed text-foreground placeholder:font-sans placeholder:text-muted-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[11.5px] text-muted-foreground select-none">
              <Switch
                checked={autoTestTop3}
                onCheckedChange={onAutoTestTop3Change}
                aria-label={t('lab.paste.autoTestTop3')}
              />
              <span>{t('lab.paste.autoTestTop3')}</span>
            </label>

            <div className="flex items-center gap-2">
              <span className="hidden text-[11px] text-muted-foreground sm:inline">
                {t('lab.paste.zeroCostNote')}
              </span>
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1.5 rounded-full px-3.5 text-[12px]"
                disabled={!pasteDraft.trim() || detecting}
                onClick={submitDraft}
              >
                {detecting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {t('lab.paste.parseAndDetect')}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="panel px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Vendor badge */}
            <div className="glass-pill inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium">
              <VendorIcon vendorHint={vendorHint} baseUrl={baseUrl} />
              <span className="max-w-[130px] truncate">
                {presetLabel || vendorHint || t('lab.vendorCustom')}
              </span>
            </div>

            {/* Editable Base URL + # Raw URL toggle */}
            <div className="flex min-w-[220px] flex-[2] items-center gap-1 rounded-xl border border-border/70 bg-background/60 px-2 focus-within:ring-2 focus-within:ring-ring">
              <Input
                value={baseUrl}
                onChange={(e) => onBaseUrlChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onDetect();
                  }
                }}
                aria-label={t('lab.endpoint.baseUrlAria')}
                placeholder="https://api.example.com/v1"
                className="h-8 border-0 bg-transparent px-1 font-mono text-[12px] shadow-none focus-visible:ring-0"
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onRawUrlModeChange(!rawUrlMode)}
                    aria-pressed={rawUrlMode}
                    aria-label={t('lab.endpoint.rawUrlToggle')}
                    className={cn(
                      'inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 font-mono text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      rawUrlMode
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
                    )}
                  >
                    <Hash className="h-3 w-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('lab.endpoint.rawUrlHelp')}
                </TooltipContent>
              </Tooltip>
            </div>

            {/* Key input / preset badge + multi-key switcher */}
            <div className="flex min-w-[190px] flex-[1.3] items-center gap-1 rounded-xl border border-border/70 bg-background/60 px-2 focus-within:ring-2 focus-within:ring-ring">
              {usingPresetSecret ? (
                <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 px-1">
                  <Lock
                    className="h-3 w-3 shrink-0 text-primary"
                    aria-hidden
                  />
                  <span className="truncate font-mono text-[11.5px] text-foreground/90">
                    {presetKeyMasked}
                  </span>
                  <button
                    type="button"
                    onClick={onClearPresetKey}
                    className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    {t('lab.endpoint.overrideKey')}
                  </button>
                </div>
              ) : (
                <>
                  <KeyRound
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <input
                    type={revealKey ? 'text' : 'password'}
                    value={activeKey}
                    onChange={(e) => onActiveKeyEdit(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        onDetect();
                      }
                    }}
                    aria-label={t('lab.endpoint.apiKeyAria')}
                    placeholder={
                      activeKey
                        ? maskApiKey(activeKey)
                        : t('lab.endpoint.apiKeyOptional')
                    }
                    className="h-8 min-w-0 flex-1 bg-transparent px-1 font-mono text-[12px] text-foreground placeholder:font-sans placeholder:text-muted-foreground/75 focus:outline-none"
                  />
                  {activeKey && (
                    <button
                      type="button"
                      onClick={() => setRevealKey((v) => !v)}
                      aria-label={
                        revealKey
                          ? t('lab.endpoint.hideKey')
                          : t('lab.endpoint.revealKey')
                      }
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {revealKey ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </>
              )}

              {apiKeys.length > 1 && (
                <button
                  type="button"
                  onClick={() =>
                    onActiveKeyIndexChange((activeKeyIndex + 1) % apiKeys.length)
                  }
                  title={t('lab.endpoint.switchKeyHint')}
                  className="shrink-0 rounded-md bg-primary/12 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-primary transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {`Key ${activeKeyIndex + 1}/${apiKeys.length}`}
                </button>
              )}
            </div>

            {/* Balance pill */}
            {balance && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="glass-pill tabular inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium text-status-active">
                    <Coins className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span>{formatBalanceText(balance)}</span>
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('lab.endpoint.balanceSource', { source: balance.source })}
                </TooltipContent>
              </Tooltip>
            )}

            {/* Actions: Re-detect + Paste new */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1.5 rounded-full px-3 text-[12px]"
                disabled={!baseUrl.trim() || detecting}
                onClick={onDetect}
              >
                {detecting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {t('lab.endpoint.detect')}
              </Button>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1 rounded-full px-2.5 text-[11.5px]"
                onClick={() => setShowPasteBox(true)}
              >
                <ClipboardPaste className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">
                  {t('lab.endpoint.pasteNew')}
                </span>
              </Button>
            </div>
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2 text-[11px] text-muted-foreground">
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
              <Switch
                checked={autoTestTop3}
                onCheckedChange={onAutoTestTop3Change}
                aria-label={t('lab.paste.autoTestTop3')}
              />
              <span>{t('lab.paste.autoTestTop3')}</span>
            </label>

            <div className="flex items-center gap-2">
              {rawUrlMode && (
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                  <Check className="h-3 w-3" />
                  {t('lab.endpoint.rawUrlActive')}
                </span>
              )}
              <span>{t('lab.paste.shortcutHint')}</span>
            </div>
          </div>

          {warnings.length > 0 && (
            <div className="mt-2 flex items-start gap-2 rounded-xl border border-status-cooling/30 bg-status-cooling/[0.08] px-3 py-1.5 text-[11.5px] text-status-cooling">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                {warnings.map((w, idx) => (
                  <div key={idx}>{w}</div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
