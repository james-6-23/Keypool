import { useEffect, useId, useRef, useState } from 'react';
import { Claude, DeepSeek, Gemini, Ollama, OpenAI } from '@lobehub/icons';
import { Cpu, Loader2 } from 'lucide-react';
import { getIpc } from '@/lib/ipc';
import type { CatalogModel, ProtocolKind } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { formatContextWindow, formatModelCost } from './catalogUtils';

function MiniFamilyIcon({ modelId }: { modelId: string }) {
  const lower = modelId.toLowerCase();
  if (lower.includes('claude') || lower.includes('anthropic')) {
    return <Claude.Color size={13} />;
  }
  if (lower.includes('gemini') || lower.includes('gemma')) {
    return <Gemini.Color size={13} />;
  }
  if (lower.includes('deepseek')) {
    return <DeepSeek.Color size={13} />;
  }
  if (
    lower.includes('gpt') ||
    lower.includes('codex') ||
    /^o[134]/.test(lower)
  ) {
    return <OpenAI size={13} />;
  }
  if (lower.includes('qwen') || lower.includes('llama')) {
    return <Ollama size={13} />;
  }
  return <Cpu className="h-3 w-3 text-muted-foreground" aria-hidden />;
}

/** Split multi-entry manual input (`a, b, par`) into `{ prefix: "a, b, ", token: "par" }`. */
function extractLastToken(raw: string): { prefix: string; token: string } {
  const match = raw.match(/^(.*[\s,，;；])([^\s,，;；]*)$/);
  if (!match) {
    return { prefix: '', token: raw };
  }
  return { prefix: match[1] ?? '', token: match[2] ?? '' };
}

export interface ModelAutocompleteInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmitProbe: () => void;
  baseUrl?: string | null;
  vendorHint?: string | null;
  protocol: ProtocolKind;
  existingModelIds?: Set<string>;
  placeholder: string;
  ariaLabel: string;
  autoFocus?: boolean;
  inputClassName?: string;
  containerClassName?: string;
}

export function ModelAutocompleteInput({
  value,
  onChange,
  onSubmitProbe,
  baseUrl,
  vendorHint,
  protocol,
  existingModelIds,
  placeholder,
  ariaLabel,
  autoFocus = false,
  inputClassName,
  containerClassName,
}: ModelAutocompleteInputProps) {
  const { t } = useTranslation();
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [suggestions, setSuggestions] = useState<CatalogModel[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);

  const { prefix, token } = extractLastToken(value);
  const query = token.trim();

  // Close dropdown on outside click
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // Debounced catalog search when focused & typing (or explicitly opened)
  useEffect(() => {
    if (!focused || (!open && query.length === 0)) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void getIpc()
        .testerModelsCatalogSearch({
          query,
          baseUrl: baseUrl || null,
          vendorHint: vendorHint || null,
          protocol,
          limit: 8,
        })
        .then((res) => {
          if (cancelled) return;
          setSuggestions(res);
          setActiveIndex(res.length > 0 ? 0 : -1);
          if (query.length > 0 && res.length > 0) {
            setOpen(true);
          }
        })
        .catch(() => {
          if (!cancelled) setSuggestions([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 110);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [focused, open, query, baseUrl, vendorHint, protocol]);

  const applySuggestion = (model: CatalogModel) => {
    const next = `${prefix}${model.id}`;
    onChange(next);
    setOpen(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  };

  return (
    <div ref={rootRef} className={cn('relative flex-1', containerClassName)}>
      <input
        ref={inputRef}
        type="text"
        value={value}
        autoFocus={autoFocus}
        role="combobox"
        aria-expanded={open && suggestions.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={
          open && activeIndex >= 0 && suggestions[activeIndex]
            ? `${listboxId}-opt-${activeIndex}`
            : undefined
        }
        placeholder={placeholder}
        aria-label={ariaLabel}
        onFocus={() => {
          setFocused(true);
          if (query.length > 0) {
            setOpen(true);
          }
        }}
        onBlur={() => {
          setFocused(false);
        }}
        onChange={(e) => {
          const nextVal = e.target.value;
          onChange(nextVal);
          const nextToken = extractLastToken(nextVal).token.trim();
          if (nextToken.length > 0) {
            setOpen(true);
          } else {
            setOpen(false);
            setActiveIndex(-1);
          }
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            setOpen(false);
            onSubmitProbe();
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!open) {
              setOpen(true);
              return;
            }
            if (suggestions.length > 0) {
              setActiveIndex((prev) =>
                prev < suggestions.length - 1 ? prev + 1 : 0,
              );
            }
            return;
          }
          if (e.key === 'ArrowUp') {
            if (!open || suggestions.length === 0) return;
            e.preventDefault();
            setActiveIndex((prev) =>
              prev > 0 ? prev - 1 : suggestions.length - 1,
            );
            return;
          }
          if (e.key === 'Escape' && open) {
            e.preventDefault();
            setOpen(false);
            setActiveIndex(-1);
            return;
          }
          if (
            (e.key === 'Enter' || e.key === 'Tab') &&
            open &&
            activeIndex >= 0 &&
            suggestions[activeIndex]
          ) {
            // Only intercept Enter/Tab when user actively navigated or token isn't already exact match
            const picked = suggestions[activeIndex];
            if (
              e.key === 'Tab' ||
              picked.id.toLowerCase() !== query.toLowerCase()
            ) {
              e.preventDefault();
              applySuggestion(picked);
            }
          }
        }}
        className={inputClassName}
      />

      {open && (suggestions.length > 0 || loading) && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t('lab.models.autocompleteAria')}
          className="popover-surface absolute left-0 right-0 top-[calc(100%+6px)] z-50 max-h-[260px] overflow-y-auto rounded-xl border border-border/70 bg-popover/95 p-1 shadow-lg backdrop-blur-md"
        >
          {loading && suggestions.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-3 text-[11px] text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{t('lab.models.catalogSearching')}</span>
            </div>
          ) : (
            suggestions.map((m, idx) => {
              const isActive = idx === activeIndex;
              const alreadyAdded = existingModelIds?.has(m.id) ?? false;
              const ctx = formatContextWindow(m.contextLimit);
              const cost = formatModelCost(m.inputCostPerM, m.outputCostPerM);
              return (
                <button
                  key={`${m.providerId}:${m.id}`}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onMouseDown={(e) => {
                    // Prevent input blur before selection applies
                    e.preventDefault();
                    applySuggestion(m);
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors',
                    isActive
                      ? 'bg-primary/12 text-foreground'
                      : 'text-foreground/90 hover:bg-foreground/[0.05]',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-border/50 bg-background/70">
                      <MiniFamilyIcon modelId={m.id} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-[11.5px] font-medium">
                          {m.id}
                        </span>
                        {alreadyAdded && (
                          <span className="shrink-0 rounded bg-foreground/[0.07] px-1 py-[0.5px] text-[9.5px] text-muted-foreground">
                            {t('lab.models.alreadyAdded')}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 truncate text-[10px] text-muted-foreground">
                        <span className="truncate">{m.name}</span>
                        <span>·</span>
                        <span className="shrink-0">{m.providerName}</span>
                        {m.releaseDate && (
                          <>
                            <span>·</span>
                            <span className="tabular shrink-0 font-mono">
                              {m.releaseDate}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  {(ctx || cost) && (
                    <div className="flex shrink-0 items-center gap-1 font-mono text-[10px] text-muted-foreground">
                      {ctx && (
                        <span className="rounded bg-foreground/[0.05] px-1.5 py-0.5">
                          {ctx}
                        </span>
                      )}
                      {cost && (
                        <span className="rounded bg-foreground/[0.05] px-1.5 py-0.5">
                          {cost}
                        </span>
                      )}
                    </div>
                  )}
                </button>
              );
            })
          )}
          <div className="mt-0.5 flex items-center justify-between border-t border-border/40 px-2 pt-1 pb-0.5 text-[9.5px] text-muted-foreground/80">
            <span>{t('lab.models.autocompleteHint')}</span>
            <span className="font-mono">models.dev</span>
          </div>
        </div>
      )}
    </div>
  );
}
