import { useState, type ClipboardEvent, type RefObject } from 'react';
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
  Bookmark,
  Check,
  ClipboardPaste,
  Coins,
  Eye,
  EyeOff,
  Hash,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type {
  BalanceSnapshot,
  EndpointPresetSummary,
  TesterClipboardPeek,
} from '@/lib/ipc/types';
import { maskApiKey, parseEndpointInput } from '@/lib/tester/parser';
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
  apiKeyInputRef?: RefObject<HTMLInputElement>;
  needsKeyHint?: boolean;

  /** When loaded from a saved preset, secret lives in Rust SQLite only. */
  presetId: string | null;
  presetLabel: string | null;
  presetKeyMasked: string | null;
  onClearPresetKey: () => void;

  presets?: EndpointPresetSummary[];
  onLoadPreset?: (preset: EndpointPresetSummary) => void;

  vendorHint: string | null;
  balance: BalanceSnapshot | null;
  warnings: string[];
  modelsCount: number;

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

const UNLIMITED_QUOTA_THRESHOLD = 10_000_000;

function formatBalanceText(
  balance: BalanceSnapshot,
  unlimitedLabel: string,
): { compact: string; full: string } {
  const sym = balance.currency === 'CNY' ? '¥' : '$';
  const full =
    balance.remainingUsd !== null && balance.totalUsd !== null
      ? `${sym}${balance.remainingUsd.toFixed(2)} / ${sym}${balance.totalUsd.toFixed(2)}`
      : balance.remainingUsd !== null
        ? `${sym}${balance.remainingUsd.toFixed(2)}`
        : (balance.rawText ?? '—');

  const isUnlimited =
    (balance.totalUsd !== null &&
      balance.totalUsd >= UNLIMITED_QUOTA_THRESHOLD) ||
    (balance.remainingUsd !== null &&
      balance.remainingUsd >= UNLIMITED_QUOTA_THRESHOLD);

  return {
    compact: isUnlimited ? unlimitedLabel : full,
    full,
  };
}

function localizeWarning(
  warning: string,
  t: (key: string) => string,
): { text: string; isNoModels: boolean } {
  const lower = warning.toLowerCase();
  if (lower.includes('no models discovered from /models')) {
    return { text: t('lab.warnings.noModels'), isNoModels: true };
  }
  if (lower.includes('populated from pasted candidate models')) {
    return { text: t('lab.warnings.fallbackCandidates'), isNoModels: false };
  }
  if (lower.includes('duplicate nextpagetoken')) {
    return { text: t('lab.warnings.geminiCycle'), isNoModels: false };
  }
  return { text: warning, isNoModels: false };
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
  apiKeyInputRef,
  needsKeyHint = false,
  presetId,
  presetLabel,
  presetKeyMasked,
  onClearPresetKey,
  presets = [],
  onLoadPreset,
  vendorHint,
  balance,
  warnings,
  modelsCount,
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
  const [quickUrl, setQuickUrl] = useState('');
  const [quickKey, setQuickKey] = useState('');

  const activeKey = apiKeys[activeKeyIndex] ?? '';
  const usingPresetSecret =
    presetId !== null &&
    activeKey.trim().length === 0 &&
    presetKeyMasked !== null;

  const submitDraft = () => {
    const trimmed = pasteDraft.trim();
    if (!trimmed) return;
    onPasteRawText(trimmed);
    setPasteDraft('');
    setShowPasteBox(false);
  };

  const submitQuickManual = () => {
    const u = quickUrl.trim();
    if (!u) return;
    const raw = quickKey.trim() ? `${u}\n${quickKey.trim()}` : u;
    onPasteRawText(raw);
    setQuickUrl('');
    setQuickKey('');
  };

  const handleSmartFieldPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted.trim()) return;
    // Intercept multi-line snippets or text containing both a URL and a key
    const hasNewline = /[\r\n]/.test(pasted.trim());
    const parsed = parseEndpointInput(pasted);
    if (
      (parsed.baseUrl && parsed.apiKeys.length > 0) ||
      (hasNewline && parsed.baseUrl)
    ) {
      e.preventDefault();
      onPasteRawText(pasted);
    }
  };

  const showClipboardBanner =
    clipboardPeek?.detected === true &&
    clipboardPeek.host !== null &&
    !clipboardDismissed;

  // Suppress redundant "no models" banner when the dedicated Empty/Manual Model Entry card is shown
  const visibleWarnings = warnings
    .map((w) => localizeWarning(w, t))
    .filter((w) => !(w.isNoModels && modelsCount === 0));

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
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Zap className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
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
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/12 text-primary">
                <ClipboardPaste className="h-4 w-4" aria-hidden />
              </span>
              <div>
                <h2 className="text-[13.5px] font-semibold tracking-tight text-foreground">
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
            className="mt-3 w-full resize-none rounded-xl border border-border/65 bg-background/55 px-3 py-2.5 font-mono text-[12px] leading-relaxed text-foreground placeholder:font-sans placeholder:text-muted-foreground/75 transition-all focus-visible:border-primary/60 focus-visible:bg-background/80 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-primary/15"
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

            <div className="flex items-center gap-2.5">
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

          {!hasSession && (
            <>
              <div className="mt-3.5 flex items-center gap-3">
                <div className="h-px flex-1 bg-border/50" />
                <span className="text-[11px] text-muted-foreground/80">
                  {t('lab.paste.orManual')}
                </span>
                <div className="h-px flex-1 bg-border/50" />
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitQuickManual();
                }}
                className="mt-3 flex flex-wrap items-center gap-2"
              >
                <div className="flex h-9 min-w-[220px] flex-[2] items-center gap-2 rounded-xl border border-border/65 bg-background/55 px-2.5 transition-all focus-within:border-primary/60 focus-within:bg-background/80 focus-within:ring-[3px] focus-within:ring-primary/15">
                  <Link2
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <input
                    type="text"
                    value={quickUrl}
                    onChange={(e) => setQuickUrl(e.target.value)}
                    onPaste={handleSmartFieldPaste}
                    placeholder="https://api.example.com/v1"
                    className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
                  />
                </div>
                <div className="flex h-9 min-w-[180px] flex-[1.4] items-center gap-2 rounded-xl border border-border/65 bg-background/55 px-2.5 transition-all focus-within:border-primary/60 focus-within:bg-background/80 focus-within:ring-[3px] focus-within:ring-primary/15">
                  <KeyRound
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <input
                    type="password"
                    value={quickKey}
                    onChange={(e) => setQuickKey(e.target.value)}
                    onPaste={handleSmartFieldPaste}
                    placeholder={t('lab.endpoint.apiKeyOptional')}
                    className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground placeholder:font-sans placeholder:text-muted-foreground/65 focus:outline-none"
                  />
                </div>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={!quickUrl.trim() || detecting}
                  className="h-9 shrink-0 gap-1.5 rounded-xl px-3.5 text-[12px]"
                >
                  {detecting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  {t('lab.endpoint.detectInitial')}
                </Button>
              </form>

              {presets.length > 0 && onLoadPreset && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Bookmark className="h-3 w-3" aria-hidden />
                    {t('lab.paste.recentPresets')}:
                  </span>
                  {presets.slice(0, 4).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => onLoadPreset(preset)}
                      className="glass-pill inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium text-foreground/90 transition-all hover:border-primary/40 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <VendorIcon
                        vendorHint={preset.vendorHint}
                        baseUrl={preset.baseUrl}
                        size={12}
                      />
                      <span className="max-w-[140px] truncate">
                        {preset.label}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="panel px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Vendor chip */}
            <div className="glass-pill inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-xl px-2.5 text-[12px] font-medium">
              <VendorIcon vendorHint={vendorHint} baseUrl={baseUrl} />
              <span className="max-w-[120px] truncate">
                {presetLabel || vendorHint || t('lab.vendorCustom')}
              </span>
            </div>

            {/* Unified Base URL + # Raw URL toggle (zero double-box seam) */}
            <div className="flex h-[34px] min-w-[220px] flex-[2] items-center gap-1.5 rounded-xl border border-border/65 bg-background/55 px-2.5 transition-all focus-within:border-primary/60 focus-within:bg-background/80 focus-within:ring-[3px] focus-within:ring-primary/15">
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => onBaseUrlChange(e.target.value)}
                onPaste={handleSmartFieldPaste}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onDetect();
                  }
                }}
                aria-label={t('lab.endpoint.baseUrlAria')}
                placeholder="https://api.example.com/v1"
                className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground placeholder:text-muted-foreground/65 focus:outline-none"
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onRawUrlModeChange(!rawUrlMode)}
                    aria-pressed={rawUrlMode}
                    aria-label={t('lab.endpoint.rawUrlToggle')}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 font-mono text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      rawUrlMode
                        ? 'bg-primary text-primary-foreground shadow-sm'
                        : 'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.11] hover:text-foreground',
                    )}
                  >
                    <Hash className="h-3 w-3" />
                    {rawUrlMode && <Check className="h-2.5 w-2.5" />}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('lab.endpoint.rawUrlHelp')}
                </TooltipContent>
              </Tooltip>
            </div>

            {/* Unified Key input / preset badge + multi-key switcher */}
            <div
              className={cn(
                'flex h-[34px] min-w-[190px] flex-[1.4] items-center gap-1.5 rounded-xl border bg-background/55 px-2.5 transition-all focus-within:border-primary/60 focus-within:bg-background/80 focus-within:ring-[3px] focus-within:ring-primary/15',
                needsKeyHint
                  ? 'border-status-cooling/55 bg-status-cooling/[0.04]'
                  : 'border-border/65',
              )}
            >
              {usingPresetSecret ? (
                <div className="flex h-full min-w-0 flex-1 items-center gap-1.5">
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
                    className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                  >
                    {t('lab.endpoint.overrideKey')}
                  </button>
                </div>
              ) : (
                <>
                  <KeyRound
                    className={cn(
                      'h-3.5 w-3.5 shrink-0',
                      needsKeyHint
                        ? 'text-status-cooling'
                        : 'text-muted-foreground',
                    )}
                    aria-hidden
                  />
                  <input
                    ref={apiKeyInputRef}
                    type={revealKey ? 'text' : 'password'}
                    value={activeKey}
                    onChange={(e) => onActiveKeyEdit(e.target.value)}
                    onPaste={handleSmartFieldPaste}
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
                        : needsKeyHint
                          ? t('lab.endpoint.apiKeyNeeded')
                          : t('lab.endpoint.apiKeyOptional')
                    }
                    className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground placeholder:font-sans placeholder:text-muted-foreground/70 focus:outline-none"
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
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                    onActiveKeyIndexChange(
                      (activeKeyIndex + 1) % apiKeys.length,
                    )
                  }
                  title={t('lab.endpoint.switchKeyHint')}
                  className="shrink-0 rounded-md bg-primary/12 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-primary transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {`Key ${activeKeyIndex + 1}/${apiKeys.length}`}
                </button>
              )}
            </div>

            {/* Balance pill */}
            {balance &&
              (() => {
                const formatted = formatBalanceText(
                  balance,
                  t('lab.endpoint.unlimitedBalance'),
                );
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <div className="glass-pill tabular inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-xl px-2.5 text-[11.5px] font-medium text-status-active">
                        <Coins className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span>{formatted.compact}</span>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="space-y-0.5">
                      <div>
                        {t('lab.endpoint.balanceSource', {
                          source: balance.source,
                        })}
                      </div>
                      {formatted.compact !== formatted.full && (
                        <div className="font-mono text-[10.5px] opacity-80">
                          {formatted.full}
                        </div>
                      )}
                    </TooltipContent>
                  </Tooltip>
                );
              })()}

            {/* Actions: Detect + compact Paste New icon button */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="h-[34px] gap-1.5 rounded-xl px-3.5 text-[12px]"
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

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t('lab.endpoint.pasteNew')}
                    className="h-[34px] w-[34px] rounded-xl p-0 text-muted-foreground hover:text-foreground"
                    onClick={() => setShowPasteBox(true)}
                  >
                    <ClipboardPaste className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('lab.endpoint.pasteNew')} · {t('lab.paste.shortcutHint')}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>

          {visibleWarnings.length > 0 && (
            <div className="mt-2 flex items-start gap-2 rounded-xl border border-status-cooling/25 bg-status-cooling/[0.07] px-3 py-1.5 text-[11.5px] text-status-cooling">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                {visibleWarnings.map((w, idx) => (
                  <div key={idx}>{w.text}</div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
