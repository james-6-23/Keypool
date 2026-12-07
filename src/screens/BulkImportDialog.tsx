import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ClipboardPaste,
  FileUp,
  Loader2,
  Upload,
} from 'lucide-react';
import { PoolIcon } from '@/components/PoolIcon';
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
import { useAddKeys, usePools } from '@/hooks/useIpc';
import { INVALID_REASON_KEY, invalidLines, parseKeys } from '@/lib/keyParser';
import {
  customProviderId,
  isCustomProvider,
  type KeyProvider,
} from '@/lib/ipc';
import { findCustomPool } from '@/lib/providers';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export function BulkImportDialog({
  onImported,
  openRequest = null,
  onOpenRequestHandled,
  open: controlledOpen,
  onOpenChange: onControlledOpenChange,
  defaultProvider = 'openRouter',
  hideTrigger = false,
}: {
  onImported?: (addedIds: string[]) => void;
  openRequest?: number | null;
  onOpenRequestHandled?: (requestId: number) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultProvider?: KeyProvider;
  hideTrigger?: boolean;
}) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (onControlledOpenChange) onControlledOpenChange(next);
    else setInternalOpen(next);
  };

  const [raw, setRaw] = useState('');
  const [provider, setProvider] = useState<KeyProvider>(defaultProvider);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addKeys = useAddKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];
  const lastOpenRequest = useRef<number | null>(null);
  const activeCustomPool = useMemo(
    () => findCustomPool(provider, customPools),
    [provider, customPools],
  );

  useEffect(() => {
    if (open) {
      setProvider(defaultProvider);
    }
  }, [open, defaultProvider]);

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

  const reasonsByLine = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const entry of parsed.invalid) {
      const set = map.get(entry.line) ?? new Set<string>();
      const reasonKey =
        entry.reason === 'badPrefix' && isCustomProvider(provider)
          ? 'import.reason.invalidCustom'
          : entry.reason === 'badPrefix' && provider === 'deepSeek'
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

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setRaw((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
    toast.success(t('workbench.import.fileLoaded', { name: file.name }));
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void loadFile(file);
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (!text?.trim()) {
        toast.info(t('workbench.import.clipboardEmpty'));
        return;
      }
      setRaw((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
    } catch {
      toast.info(t('workbench.import.clipboardEmpty'));
    }
  };

  const submit = () => {
    const submittedRaw = raw;
    addKeys.mutate(
      { raw: submittedRaw, provider },
      {
        onSuccess: (result) => {
          const bits = [
            t('import.result.added', { count: result.added.length }),
          ];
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
          setOpen(false);
        },
        onError: (err) => {
          toast.error(t('import.toast.fail'), { description: err.message });
        },
      },
    );
  };

  const lines = raw.split('\n');
  const isCustom = isCustomProvider(provider);
  const placeholder = isCustom
    ? activeCustomPool?.keyPrefixHint
      ? t('import.placeholderCustomHint', {
          prefix: activeCustomPool.keyPrefixHint,
        })
      : t('import.placeholderCustom')
    : provider === 'deepSeek'
      ? t('import.placeholderDeepSeek')
      : t('import.placeholder');

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (addKeys.isPending) return;
        setOpen(next);
        if (!next) reset();
      }}
    >
      {!hideTrigger && (
        <DialogTrigger asChild>
          <Button size="sm" className="gap-1.5">
            <Upload className="h-3.5 w-3.5" aria-hidden />
            <span>{t('keys.import')}</span>
          </Button>
        </DialogTrigger>
      )}
      <DialogContent className="max-w-[46rem]">
        <DialogHeader>
          <DialogTitle>{t('import.title')}</DialogTitle>
          <DialogDescription>
            {isCustom
              ? t('import.descCustom', {
                  pool: activeCustomPool?.displayName ?? provider,
                })
              : provider === 'deepSeek'
                ? t('import.descDeepSeek')
                : t('import.desc')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-medium text-muted-foreground">
              {t('import.providerLabel')}
            </span>
            <Select
              value={provider}
              onValueChange={(value) => setProvider(value as KeyProvider)}
            >
              <SelectTrigger
                aria-label={t('import.providerLabel')}
                className="h-8 w-[10.5rem] text-[12px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="openRouter">
                  <span className="inline-flex items-center gap-1.5">
                    <PoolIcon provider="openRouter" size={13} />
                    <span>{t('providers.openRouter')}</span>
                  </span>
                </SelectItem>
                <SelectItem value="deepSeek">
                  <span className="inline-flex items-center gap-1.5">
                    <PoolIcon provider="deepSeek" size={13} />
                    <span>{t('providers.deepSeek')}</span>
                  </span>
                </SelectItem>
                {customPools.map((pool) => (
                  <SelectItem
                    key={pool.slug}
                    value={customProviderId(pool.slug)}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <PoolIcon pool={pool} size={13} />
                      <span className="truncate">{pool.displayName}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.env,.csv,text/plain"
              className="hidden"
              onChange={(e) => {
                void loadFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-[12px]"
              onClick={() => fileInputRef.current?.click()}
            >
              <FileUp className="h-3.5 w-3.5" aria-hidden />
              {t('workbench.import.pickFile')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-[12px]"
              onClick={() => void handlePasteClipboard()}
            >
              <ClipboardPaste className="h-3.5 w-3.5" aria-hidden />
              {t('workbench.import.pasteClipboard')}
            </Button>
          </div>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={cn(
            'relative rounded-lg border transition-colors',
            dragging
              ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
              : 'border-input bg-background',
          )}
        >
          <textarea
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            rows={10}
            wrap="off"
            spellCheck={false}
            autoComplete="off"
            placeholder={placeholder}
            aria-label={t('import.textareaAria')}
            className="w-full resize-y rounded-lg bg-transparent p-3 font-mono text-[12px] leading-5 text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
          />
          <div className="flex items-center justify-between border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>{t('workbench.import.dropHint')}</span>
            <span className="tabular">{lines.length}L</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-status-active/12 px-2.5 py-0.5 font-medium text-status-active tabular">
            {t('import.preview.valid', { count: parsed.valid.length })}
          </span>
          {parsed.duplicatesInPaste > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-status-cooling/12 px-2.5 py-0.5 font-medium text-status-cooling tabular">
              {t('import.preview.duplicates', {
                count: parsed.duplicatesInPaste,
              })}
            </span>
          )}
          {parsed.invalid.length > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-status-dead/12 px-2.5 py-0.5 font-medium text-status-dead tabular">
              {t('import.preview.invalid', { count: parsed.invalid.length })}
            </span>
          )}
          <span className="ml-auto text-[11px] text-muted-foreground">
            {t('import.preview.existingNote')}
          </span>
        </div>

        {reasonsByLine.length > 0 && (
          <div
            role="alert"
            className="max-h-28 overflow-y-auto rounded-lg border border-status-dead/30 bg-status-dead/[0.06] px-3 py-2 text-[11.5px]"
          >
            <div className="mb-1 flex items-center gap-1.5 font-medium text-status-dead">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
              <span>
                {t('import.invalidHeading', { count: badLines.length })}
              </span>
            </div>
            <ul className="space-y-0.5 font-mono text-[11px] text-muted-foreground">
              {reasonsByLine.slice(0, 12).map(([line, reasons]) => (
                <li key={line}>
                  {t('import.invalidLine', {
                    line: line + 1,
                    reasons: reasons.join(', '),
                  })}
                </li>
              ))}
            </ul>
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={addKeys.isPending}
            onClick={() => setOpen(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            onClick={submit}
          >
            {addKeys.isPending && (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
            )}
            {t('import.submit', { count: parsed.valid.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
