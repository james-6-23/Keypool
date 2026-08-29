import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Loader2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAddKeys } from '@/hooks/useIpc';
import { INVALID_REASON_KEY, invalidLines, parseKeys } from '@/lib/keyParser';
import type { KeyProvider } from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';

export function BulkImportDialog({
  onImported,
  openRequest = null,
  onOpenRequestHandled,
}: {
  /** Receives the ids of newly added keys so the table can highlight them. */
  onImported?: (addedIds: string[]) => void;
  /** Lets another screen open the editor without exposing its internal state. */
  openRequest?: number | null;
  onOpenRequestHandled?: (requestId: number) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState('');
  const [provider, setProvider] = useState<KeyProvider>('openRouter');
  const addKeys = useAddKeys();
  const lastOpenRequest = useRef<number | null>(null);

  useEffect(() => {
    if (openRequest === null || lastOpenRequest.current === openRequest) return;
    lastOpenRequest.current = openRequest;
    setOpen(true);
    onOpenRequestHandled?.(openRequest);
  }, [onOpenRequestHandled, openRequest]);

  const parsed = useMemo(() => parseKeys(raw, provider), [provider, raw]);
  const canSubmit = parsed.valid.length > 0 && !addKeys.isPending;

  const badLines = useMemo(
    () => invalidLines(parsed.invalid),
    [parsed.invalid],
  );

  /**
   * One line can hold several bad segments, so `invalid` may repeat a line.
   * Collapse to one entry per line — that matches how the user reads the
   * textarea, and it is what the contract says the field is for.
   */
  const reasonsByLine = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const entry of parsed.invalid) {
      const set = map.get(entry.line) ?? new Set<string>();
      const reasonKey =
        entry.reason === 'badPrefix' && provider === 'deepSeek'
          ? 'import.reason.badPrefixDeepSeek'
          : INVALID_REASON_KEY[entry.reason];
      set.add(t(reasonKey));
      map.set(entry.line, set);
    }
    return [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([line, reasons]) => [line, [...reasons]] as const);
  }, [parsed.invalid, provider, t]);

  const reset = () => {
    setRaw('');
    addKeys.reset();
  };

  const submit = () => {
    const submittedRaw = raw;
    // The backend continues provider-specific balance checks (and OpenRouter's
    // Claude check) after insertion. App-level progress remains visible.
    setOpen(false);
    addKeys.mutate(
      { raw: submittedRaw, provider },
      {
        onSuccess: (result) => {
          const bits = [
            t('import.result.added', { count: result.added.length }),
          ];
          // The two duplicate kinds mean different things: one is a slip, the
          // other is the normal cost of re-importing your key file.
          if (result.duplicatesExisting > 0) {
            bits.push(
              t('import.result.duplicatesExisting', {
                count: result.duplicatesExisting,
              }),
            );
          }
          if (result.duplicatesInPaste > 0) {
            bits.push(
              t('import.result.duplicatesInPaste', {
                count: result.duplicatesInPaste,
              }),
            );
          }
          if (result.invalid.length > 0) {
            bits.push(
              t('import.result.invalid', { count: result.invalid.length }),
            );
          }
          if (result.unauthorizedRemoved > 0) {
            bits.push(
              t('import.result.unauthorizedRemoved', {
                count: result.unauthorizedRemoved,
              }),
            );
          }
          if (result.added.length > 0) {
            toast.success(t('import.toast.ok'), {
              description: bits.join(' · '),
            });
            onImported?.(result.added);
          } else if (result.unauthorizedRemoved > 0) {
            toast.warning(t('import.toast.unauthorizedRemoved'), {
              description: bits.join(' · '),
            });
          } else {
            toast.warning(t('import.toast.none'), {
              description: bits.join(' · '),
            });
          }
          reset();
        },
        onError: (error: Error) => {
          // Keep `raw` in component state so reopening the dialog does not make
          // the user paste a large key list again after a failed command.
          toast.error(t('import.toast.failed'), { description: error.message });
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next && !addKeys.isPending) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" disabled={addKeys.isPending}>
          <Upload className="h-3.5 w-3.5" />
          {t('import.trigger')}
        </Button>
      </DialogTrigger>

      {/*
        Wide enough for a full sk-or-v1-… key (~73 chars) on one line in mono
        12px — wrapping mid-key makes paste review painful.
      */}
      <DialogContent className="max-w-[46rem]">
        <DialogHeader>
          <DialogTitle>{t('import.title')}</DialogTitle>
          <DialogDescription>
            {t(`import.descriptionByProvider.${provider}`)}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-3">
          <span className="text-xs font-medium text-muted-foreground">
            {t('import.provider')}
          </span>
          <Select
            value={provider}
            onValueChange={(value) => setProvider(value as KeyProvider)}
            disabled={addKeys.isPending}
          >
            <SelectTrigger className="w-44" aria-label={t('import.provider')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="openRouter">
                {t('providers.openRouter')}
              </SelectItem>
              <SelectItem value="deepSeek">
                {t('providers.deepSeek')}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <textarea
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          rows={12}
          spellCheck={false}
          autoComplete="off"
          wrap="off"
          aria-label={t('import.textareaAria')}
          placeholder={
            provider === 'openRouter'
              ? 'sk-or-v1-...\nsk-or-v1-...'
              : 'sk-...\nsk-...'
          }
          className="min-h-[16rem] w-full resize-y overflow-x-auto whitespace-pre rounded-xl border border-input bg-transparent p-3 font-mono text-[12px] leading-6 shadow-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />

        {/* Pre-submit parse preview */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span>
            <strong className="tabular text-status-active">
              {parsed.valid.length}
            </strong>{' '}
            <span className="text-muted-foreground">
              {t('import.preview.ready')}
            </span>
          </span>
          {parsed.duplicatesInPaste > 0 && (
            <span>
              <strong className="tabular text-status-cooling">
                {parsed.duplicatesInPaste}
              </strong>{' '}
              <span className="text-muted-foreground">
                {t('import.preview.repeated')}
              </span>
            </span>
          )}
          {parsed.invalid.length > 0 && (
            <span>
              <strong className="tabular text-status-dead">
                {badLines.length}
              </strong>{' '}
              <span className="text-muted-foreground">
                {t('import.preview.skipped', { count: badLines.length })}
              </span>
            </span>
          )}
        </div>

        {parsed.invalid.length > 0 && (
          <div className="max-h-24 overflow-y-auto rounded-md border border-status-dead/30 bg-status-dead/5 p-2">
            <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-status-dead">
              <AlertTriangle className="h-3 w-3" />
              {t('import.skippedHeading')}
            </div>
            {/*
              Line number and reason only — never the line content. A near-miss
              line is often a truncated real key, and echoing it into the UI
              (and from there into screenshots and logs) leaks key material.
              CONTRACT.md §3.2 makes this a hard constraint.

              `line` is 1-based here purely for display; the contract's value is
              0-based, matching what an editor gutter would show after +1.
            */}
            <ul className="space-y-0.5 text-2xs text-muted-foreground">
              {reasonsByLine.slice(0, 12).map(([line, reasons]) => (
                <li key={line}>
                  {t('import.skippedLine', {
                    line: line + 1,
                    reasons: reasons.join(t('common.listSeparator')),
                  })}
                </li>
              ))}
              {reasonsByLine.length > 12 && (
                <li>
                  {t('import.moreLines', { count: reasonsByLine.length - 12 })}
                </li>
              )}
            </ul>
          </div>
        )}

        {parsed.valid.length > 0 && (
          <p className="text-2xs leading-relaxed text-muted-foreground">
            {t('import.cannotDedupeNote')}
          </p>
        )}

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => setOpen(false)}
            disabled={addKeys.isPending}
          >
            {t('common.cancel')}
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {addKeys.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {parsed.valid.length > 0
              ? t('import.submitCount', { count: parsed.valid.length })
              : t('import.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
