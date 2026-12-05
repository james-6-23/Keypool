import { useEffect, useState, type ReactNode } from 'react';
import { Claude, DeepSeek, OpenRouter } from '@lobehub/icons';
import {
  Activity,
  Check,
  CircleAlert,
  Copy,
  Loader2,
  Pencil,
  Power,
  RefreshCw,
  ScrollText,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '@/components/ui/sheet';
import { StatusBadge } from '@/components/StatusBadge';
import { useSetKeyLabel } from '@/hooks/useIpc';
import { currencyBalances } from '@/lib/credits';
import {
  CLAUDE_ROUTABLE_CREDITS_MINIMUM,
  creditsHttpStatus,
  persistedClaudeProbeState,
} from '@/lib/keyHealth';
import { useTranslation } from '@/lib/i18n';
import {
  cn,
  formatCompact,
  formatDateTime,
  formatNumber,
  formatRelative,
} from '@/lib/utils';
import type { ApiKey } from '@/lib/ipc';

function formatMoney(value: number, currency: string | null): string {
  if (currency === 'USD') return `$${value.toFixed(2)}`;
  if (currency === 'CNY') return `¥${value.toFixed(2)}`;
  return currency ? `${value.toFixed(2)} ${currency}` : value.toFixed(2);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 px-1 text-[11px] font-medium text-muted-foreground">
        {title}
      </h3>
      <div className="overflow-hidden rounded-lg border border-border/70 bg-card dark:bg-white/[0.03]">
        {children}
      </div>
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border/60 px-3 py-2 text-[12px] last:border-0">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right font-medium">{children}</span>
    </div>
  );
}

export function KeyDetailSheet({
  apiKey,
  onOpenChange,
  probeModel,
  isProbing,
  isRefreshing,
  actionsDisabled,
  onToggleEnabled,
  onRefreshCredits,
  onProbe,
  onDelete,
  onCopy,
  onViewLogs,
}: {
  apiKey: ApiKey | null;
  onOpenChange: (open: boolean) => void;
  probeModel: string;
  isProbing: boolean;
  isRefreshing: boolean;
  actionsDisabled: boolean;
  onToggleEnabled: (key: ApiKey) => void;
  onRefreshCredits: (key: ApiKey) => void;
  onProbe: (key: ApiKey) => void;
  onDelete: (key: ApiKey) => void;
  onCopy: (key: ApiKey) => void;
  onViewLogs?: (key: ApiKey) => void;
}) {
  const { t } = useTranslation();

  return (
    <Sheet open={apiKey !== null} onOpenChange={onOpenChange}>
      {apiKey !== null && (
        <SheetContent closeLabel={t('common.close')}>
          <KeyDetailBody
            apiKey={apiKey}
            probeModel={probeModel}
            isProbing={isProbing}
            isRefreshing={isRefreshing}
            actionsDisabled={actionsDisabled}
            onToggleEnabled={onToggleEnabled}
            onRefreshCredits={onRefreshCredits}
            onProbe={onProbe}
            onDelete={onDelete}
            onCopy={onCopy}
            onViewLogs={onViewLogs}
          />
        </SheetContent>
      )}
    </Sheet>
  );
}

function KeyDetailBody({
  apiKey,
  probeModel,
  isProbing,
  isRefreshing,
  actionsDisabled,
  onToggleEnabled,
  onRefreshCredits,
  onProbe,
  onDelete,
  onCopy,
  onViewLogs,
}: {
  apiKey: ApiKey;
  probeModel: string;
  isProbing: boolean;
  isRefreshing: boolean;
  actionsDisabled: boolean;
  onToggleEnabled: (key: ApiKey) => void;
  onRefreshCredits: (key: ApiKey) => void;
  onProbe: (key: ApiKey) => void;
  onDelete: (key: ApiKey) => void;
  onCopy: (key: ApiKey) => void;
  onViewLogs?: (key: ApiKey) => void;
}) {
  const { t } = useTranslation();
  const setKeyLabel = useSetKeyLabel();
  const [editingLabel, setEditingLabel] = useState(false);
  const [draftLabel, setDraftLabel] = useState(apiKey.label);

  useEffect(() => {
    setDraftLabel(apiKey.label);
    setEditingLabel(false);
  }, [apiKey.id, apiKey.label]);

  const saveLabel = () => {
    const trimmed = draftLabel.trim();
    if (trimmed === apiKey.label) {
      setEditingLabel(false);
      return;
    }
    setKeyLabel.mutate(
      { id: apiKey.id, label: trimmed },
      {
        onSuccess: () => {
          setEditingLabel(false);
          toast.success(t('workbench.inspector.labelSaved'));
        },
        onError: (err) => {
          toast.error(err.message);
        },
      },
    );
  };

  const balances = [...currencyBalances(apiKey).entries()];
  const ratio =
    apiKey.creditsRemaining !== null &&
    apiKey.creditsTotal !== null &&
    apiKey.creditsTotal > 0
      ? Math.min(1, Math.max(0, apiKey.creditsRemaining / apiKey.creditsTotal))
      : null;
  const claudeState = isProbing
    ? 'checking'
    : persistedClaudeProbeState(apiKey, probeModel);
  const disabled = apiKey.status === 'disabled';

  return (
    <>
      <div className="border-b border-border/70 px-4 pb-4 pt-4">
        <div className="flex items-center gap-2.5 pr-8">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-card dark:bg-white/[0.04]">
            {apiKey.provider === 'openRouter' ? (
              <OpenRouter size={18} />
            ) : (
              <DeepSeek.Color size={18} />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <SheetTitle className="text-[14px] font-semibold tracking-tight">
              {t('keys.detail.title')}
            </SheetTitle>
            <SheetDescription className="text-[11.5px] text-muted-foreground">
              {t(`providers.${apiKey.provider}`)}
            </SheetDescription>
          </div>
        </div>

        <div className="mt-3">
          {editingLabel ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                saveLabel();
              }}
            >
              <Input
                value={draftLabel}
                onChange={(e) => setDraftLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setDraftLabel(apiKey.label);
                    setEditingLabel(false);
                  }
                }}
                placeholder={t('workbench.inspector.labelPlaceholder')}
                className="h-7 text-[12px]"
                autoFocus
                maxLength={64}
              />
              <Button
                type="submit"
                size="icon"
                variant="default"
                className="h-7 w-7 shrink-0"
                disabled={setKeyLabel.isPending}
                aria-label={t('workbench.inspector.saveLabel')}
              >
                <Check className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                onClick={() => {
                  setDraftLabel(apiKey.label);
                  setEditingLabel(false);
                }}
                aria-label={t('common.cancel')}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditingLabel(true)}
              className="group flex w-full items-center justify-between gap-2 rounded-md border border-transparent px-2 py-1 text-left text-[12px] transition-colors hover:border-border/70 hover:bg-muted/40"
            >
              <span
                className={cn(
                  'truncate',
                  apiKey.label
                    ? 'font-medium text-foreground'
                    : 'italic text-muted-foreground',
                )}
              >
                {apiKey.label || t('workbench.inspector.noLabel')}
              </span>
              <Pencil
                className="h-3 w-3 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100"
                aria-hidden
              />
            </button>
          )}
        </div>

        <div className="mt-2 flex items-center gap-1.5">
          <code className="code-chip min-w-0 flex-1 truncate py-1">
            {apiKey.keyMasked}
          </code>
          <Button
            variant="outline"
            size="icon"
            onClick={() => onCopy(apiKey)}
            aria-label={t('keys.copyKey')}
            title={t('keys.copyKey')}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <StatusBadge
            status={apiKey.status}
            cooldownUntil={apiKey.cooldownUntil}
            creditsHttpStatus={creditsHttpStatus(apiKey.creditsError)}
          />
          {onViewLogs && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-2 text-[11.5px] text-muted-foreground hover:text-foreground"
              onClick={() => onViewLogs(apiKey)}
            >
              <ScrollText className="h-3 w-3" aria-hidden />
              {t('workbench.inspector.viewLogs')}
            </Button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        <Section title={t('keys.detail.balance')}>
          {balances.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-muted-foreground">
              {t('keys.detail.neverChecked')}
            </div>
          ) : (
            <div className="px-3 py-3">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                {balances.map(([currency, value]) => (
                  <span
                    key={currency}
                    className={cn(
                      'tabular text-[22px] font-semibold tracking-tight',
                      value <= 0 ? 'text-status-dead' : 'text-status-active',
                    )}
                  >
                    {formatMoney(value, currency)}
                  </span>
                ))}
              </div>
              {ratio !== null && (
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-foreground/[0.08]">
                  <div
                    className={cn(
                      'h-full rounded-full',
                      ratio <= 0
                        ? 'bg-status-dead'
                        : apiKey.provider === 'openRouter' &&
                            apiKey.creditsRemaining !== null &&
                            apiKey.creditsRemaining <=
                              CLAUDE_ROUTABLE_CREDITS_MINIMUM
                          ? 'bg-status-cooling'
                          : 'bg-status-active',
                    )}
                    style={{ width: `${Math.max(2, ratio * 100)}%` }}
                  />
                </div>
              )}
            </div>
          )}
          {apiKey.creditsUsed !== null && (
            <Row label={t('keys.col.used')}>
              {formatMoney(apiKey.creditsUsed, apiKey.creditsCurrency)}
            </Row>
          )}
          {apiKey.creditsTotal !== null && (
            <Row label={t('keys.col.total')}>
              {formatMoney(apiKey.creditsTotal, apiKey.creditsCurrency)}
            </Row>
          )}
          <Row label={t('keys.detail.checkedAt')}>
            {apiKey.creditsCheckedAt === null
              ? t('time.never')
              : formatDateTime(apiKey.creditsCheckedAt)}
          </Row>
          {apiKey.creditsError !== null && (
            <div className="flex gap-2 border-t border-status-cooling/25 bg-status-cooling/[0.07] px-3 py-2 text-[11.5px] text-status-cooling">
              <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {t('keys.detail.refreshFailed')} · {apiKey.creditsError}
              </span>
            </div>
          )}
        </Section>

        {apiKey.provider === 'openRouter' && (
          <Section title={t('keys.detail.claude')}>
            <Row label={t('keys.col.status')}>
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-1.5 py-[3px] text-[11px] leading-none',
                  claudeState === 'available' &&
                    'bg-status-active/12 text-status-active',
                  claudeState === 'unavailable' &&
                    'bg-status-dead/12 text-status-dead',
                  claudeState === 'checking' && 'bg-primary/12 text-primary',
                  claudeState === 'stale' &&
                    'bg-status-cooling/12 text-status-cooling',
                  claudeState === 'unchecked' &&
                    'bg-foreground/[0.06] text-muted-foreground',
                )}
              >
                {claudeState === 'checking' ? (
                  <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Claude.Color size={11} aria-hidden />
                )}
                {t(`keys.claude.${claudeState}`)}
              </span>
            </Row>
            <Row label={t('keys.detail.model')}>
              <span className="font-mono text-[11px]">
                {apiKey.claudeModel ?? probeModel}
              </span>
            </Row>
            <Row label={t('keys.detail.checkedAt')}>
              {apiKey.claudeCheckedAt === null
                ? t('time.never')
                : formatDateTime(apiKey.claudeCheckedAt)}
            </Row>
            {apiKey.claudeError !== null && (
              <div className="border-t border-border/60 px-3 py-2 font-mono text-[11px] leading-relaxed text-status-dead">
                {apiKey.claudeError}
              </div>
            )}
          </Section>
        )}

        <Section title={t('keys.detail.activity')}>
          <Row label={t('keys.detail.requests')}>
            <span className="tabular">
              {formatNumber(apiKey.totalRequests)}
            </span>
          </Row>
          <Row label={t('keys.detail.tokens')}>
            <span className="tabular">{formatCompact(apiKey.totalTokens)}</span>
          </Row>
          <Row label={t('keys.col.fails')}>
            <span
              className={cn(
                'tabular',
                apiKey.consecutiveFailures > 0 && 'text-status-cooling',
              )}
            >
              {apiKey.consecutiveFailures}
            </span>
          </Row>
          <Row label={t('keys.col.lastUsed')}>
            {formatRelative(t, apiKey.lastUsedAt)}
          </Row>
          {apiKey.cooldownUntil !== null && (
            <Row label={t('keys.detail.cooldownUntil')}>
              {formatDateTime(apiKey.cooldownUntil)}
            </Row>
          )}
          <Row label={t('keys.detail.createdAt')}>
            {formatDateTime(apiKey.createdAt)}
          </Row>
        </Section>

        <Section title={t('keys.col.lastError')}>
          <pre className="whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
            {apiKey.lastError ?? t('keys.detail.none')}
          </pre>
        </Section>
      </div>

      <div className="flex items-center gap-1.5 border-t border-border/70 px-4 py-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() => onToggleEnabled(apiKey)}
          disabled={actionsDisabled}
        >
          <Power
            className={cn('h-3.5 w-3.5', !disabled && 'text-status-active')}
          />
          {disabled ? t('keys.enableKey') : t('keys.disableKey')}
        </Button>
        <Button
          variant="outline"
          size="icon"
          onClick={() => onRefreshCredits(apiKey)}
          disabled={actionsDisabled || isRefreshing}
          aria-label={t('keys.refreshCredits')}
          title={t('keys.refreshCredits')}
        >
          {isRefreshing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary motion-reduce:animate-none" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5 text-primary" />
          )}
        </Button>
        <Button
          variant="outline"
          size="icon"
          onClick={() => onProbe(apiKey)}
          disabled={actionsDisabled || isProbing}
          aria-label={t('keys.probeThis')}
          title={t('keys.probeThis')}
        >
          {isProbing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          ) : (
            <Activity className="h-3.5 w-3.5" />
          )}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={() => onDelete(apiKey)}
          disabled={actionsDisabled}
        >
          <Trash2 className="h-3.5 w-3.5" />
          {t('keys.deleteKey')}
        </Button>
      </div>
    </>
  );
}
