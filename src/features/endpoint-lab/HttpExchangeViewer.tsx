import { useMemo, useState, type ReactNode } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  ListTree,
  WrapText,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ProbeModelResult } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import {
  formatResponsePayload,
  prettyFormatJson,
} from '@/lib/tester/exchangeFormat';
import { cn } from '@/lib/utils';

type ExchangeTab = 'response' | 'request' | 'headers';

/** Lightweight, zero-dependency JSON token highlighter for crisp code blocks. */
function highlightJson(text: string): ReactNode[] {
  const tokenRe =
    /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(\b(?:true|false|null)\b)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  const out: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const [full, propKey, strVal, boolOrNull, numVal] = match;
    if (propKey) {
      const colonIdx = propKey.lastIndexOf(':');
      out.push(
        <span key={key++} className="text-sky-700 dark:text-sky-300">
          {propKey.slice(0, colonIdx)}
        </span>,
      );
      out.push(propKey.slice(colonIdx));
    } else if (strVal) {
      out.push(
        <span key={key++} className="text-emerald-700 dark:text-emerald-300">
          {strVal}
        </span>,
      );
    } else if (boolOrNull) {
      out.push(
        <span key={key++} className="text-violet-700 dark:text-violet-300">
          {boolOrNull}
        </span>,
      );
    } else if (numVal) {
      out.push(
        <span key={key++} className="text-amber-700 dark:text-amber-300">
          {numVal}
        </span>,
      );
    } else {
      out.push(full);
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}

function formatByteSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function HttpExchangeViewer({
  result,
  compact = false,
  onCopy,
}: {
  result: ProbeModelResult;
  compact?: boolean;
  onCopy?: (text: string, label: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ExchangeTab>('response');
  const [responseView, setResponseView] = useState<'parsed' | 'raw'>('parsed');
  const [wrap, setWrap] = useState(true);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const formattedResponse = useMemo(
    () =>
      result.responseBody
        ? formatResponsePayload(result.responseBody, result.protocol)
        : null,
    [result.responseBody, result.protocol],
  );

  const formattedRequest = useMemo(
    () => (result.requestBody ? prettyFormatJson(result.requestBody) : null),
    [result.requestBody],
  );

  const reqHeaders = useMemo(
    () => Object.entries(result.requestHeaders ?? {}),
    [result.requestHeaders],
  );
  const respHeaders = useMemo(
    () => Object.entries(result.responseHeaders ?? {}),
    [result.responseHeaders],
  );

  const hasRequest = Boolean(result.requestUrl || formattedRequest);
  const hasResponse = Boolean(formattedResponse);
  const hasHeaders = reqHeaders.length > 0 || respHeaders.length > 0;

  if (!hasRequest && !hasResponse && !hasHeaders) {
    return null;
  }

  const doCopy = (text: string, tag: string, toastMsg: string) => {
    if (onCopy) {
      onCopy(text, toastMsg);
    } else {
      void navigator.clipboard
        ?.writeText(text)
        .then(() => toast.success(toastMsg))
        .catch(() => toast.error(t('keys.toast.copyFailed')));
    }
    setCopiedKey(tag);
    window.setTimeout(
      () => setCopiedKey((cur) => (cur === tag ? null : cur)),
      1300,
    );
  };

  const activeResponseText = formattedResponse
    ? responseView === 'parsed' && formattedResponse.prettyJson
      ? formattedResponse.prettyJson
      : formattedResponse.raw
    : null;
  const activeResponseIsJson = Boolean(
    formattedResponse &&
      (responseView === 'parsed' || !formattedResponse.isSseStream) &&
      formattedResponse.prettyJson,
  );

  const activeCopyPayload =
    tab === 'response'
      ? activeResponseText
      : tab === 'request'
        ? formattedRequest
        : JSON.stringify(
            {
              requestUrl: result.requestUrl ?? null,
              requestHeaders: result.requestHeaders ?? {},
              responseHeaders: result.responseHeaders ?? {},
            },
            null,
            2,
          );

  return (
    <div className="overflow-hidden rounded-xl border border-border/55 bg-background/60 dark:bg-white/[0.02]">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/45 bg-foreground/[0.02] px-2.5 py-1.5">
        <div className="flex items-center gap-1" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'response'}
            onClick={() => setTab('response')}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors',
              tab === 'response'
                ? 'bg-primary/14 text-primary'
                : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
            )}
          >
            <ArrowDownLeft className="h-3 w-3" aria-hidden />
            <span>{t('lab.exchange.response')}</span>
            {result.httpStatus !== null && (
              <span
                className={cn(
                  'tabular ml-0.5 rounded px-1 py-px font-mono text-[9.5px] font-semibold',
                  result.httpStatus >= 200 && result.httpStatus < 300
                    ? 'bg-status-active/15 text-status-active'
                    : 'bg-status-dead/15 text-status-dead',
                )}
              >
                {result.httpStatus}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'request'}
            onClick={() => setTab('request')}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors',
              tab === 'request'
                ? 'bg-primary/14 text-primary'
                : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
            )}
          >
            <ArrowUpRight className="h-3 w-3" aria-hidden />
            <span>{t('lab.exchange.request')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'headers'}
            onClick={() => setTab('headers')}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11px] font-medium transition-colors',
              tab === 'headers'
                ? 'bg-primary/14 text-primary'
                : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
            )}
          >
            <ListTree className="h-3 w-3" aria-hidden />
            <span>{t('lab.exchange.headers')}</span>
            <span className="tabular font-mono text-[10px] opacity-70">
              {reqHeaders.length + respHeaders.length}
            </span>
          </button>
        </div>

        {/* Right Controls: Parsed/Raw SSE toggle + Byte Size + Wrap + Copy */}
        <div className="flex items-center gap-1">
          {tab === 'response' &&
            formattedResponse?.isSseStream &&
            formattedResponse.prettyJson && (
              <div className="flex items-center rounded-lg border border-border/50 bg-background/70 p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setResponseView('parsed')}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 font-medium transition-colors',
                    responseView === 'parsed'
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('lab.exchange.parsedJson')}
                </button>
                <button
                  type="button"
                  onClick={() => setResponseView('raw')}
                  className={cn(
                    'rounded-md px-1.5 py-0.5 font-medium transition-colors',
                    responseView === 'raw'
                      ? 'bg-primary/15 text-primary'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('lab.exchange.rawSse', {
                    count: formattedResponse.sseEventCount,
                  })}
                </button>
              </div>
            )}

          {activeCopyPayload && tab !== 'headers' && (
            <span className="tabular hidden px-1 font-mono text-[10px] text-muted-foreground/75 sm:inline">
              {formatByteSize(activeCopyPayload)}
            </span>
          )}

          {tab !== 'headers' && (
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              aria-pressed={wrap}
              title={t('lab.exchange.toggleWrap')}
              aria-label={t('lab.exchange.toggleWrap')}
              className={cn(
                'inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                wrap
                  ? 'bg-foreground/[0.08] text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
              )}
            >
              <WrapText className="h-3 w-3" />
            </button>
          )}

          {activeCopyPayload && (
            <button
              type="button"
              onClick={() =>
                doCopy(
                  activeCopyPayload,
                  tab,
                  tab === 'request'
                    ? t('lab.exchange.copiedRequest')
                    : tab === 'response'
                      ? t('lab.exchange.copiedResponse')
                      : t('lab.exchange.copiedHeaders'),
                )
              }
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
            >
              {copiedKey === tab ? (
                <Check className="h-3 w-3 text-status-active" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>{t('common.copy')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Request URL strip (shown on Request tab) */}
      {tab === 'request' && result.requestUrl && (
        <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-foreground/[0.015] px-3 py-1.5 font-mono text-[11px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <Code2 className="h-3 w-3 shrink-0 text-primary/80" aria-hidden />
            <span className="truncate text-foreground/90">
              {result.requestUrl}
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              doCopy(result.requestUrl!, 'url', t('lab.exchange.copiedUrl'))
            }
            className="shrink-0 rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
          >
            {copiedKey === 'url' ? (
              <Check className="h-3 w-3 text-status-active" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>
      )}

      {/* Content Area */}
      {tab === 'response' ? (
        activeResponseText ? (
          <div
            className={cn(
              'overflow-auto bg-background/50 p-3 dark:bg-black/25',
              compact ? 'max-h-[22rem]' : 'max-h-[28rem]',
            )}
          >
            <pre
              className={cn(
                'select-text font-mono text-[11.5px] leading-[1.6] text-foreground/90',
                wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
              )}
            >
              {activeResponseIsJson
                ? highlightJson(activeResponseText)
                : activeResponseText}
            </pre>
          </div>
        ) : (
          <div className="px-3 py-6 text-center text-[11.5px] text-muted-foreground">
            {t('lab.exchange.noResponseBody')}
          </div>
        )
      ) : tab === 'request' ? (
        formattedRequest ? (
          <div
            className={cn(
              'overflow-auto bg-background/50 p-3 dark:bg-black/25',
              compact ? 'max-h-[20rem]' : 'max-h-[26rem]',
            )}
          >
            <pre
              className={cn(
                'select-text font-mono text-[11.5px] leading-[1.6] text-foreground/90',
                wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
              )}
            >
              {highlightJson(formattedRequest)}
            </pre>
          </div>
        ) : (
          <div className="px-3 py-6 text-center text-[11.5px] text-muted-foreground">
            {t('lab.exchange.noRequestBody')}
          </div>
        )
      ) : (
        <div
          className={cn(
            'divide-y divide-border/45 overflow-auto text-[11px]',
            compact ? 'max-h-[20rem]' : 'max-h-[26rem]',
          )}
        >
          {reqHeaders.length > 0 && (
            <div className="p-3">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('lab.exchange.requestHeaders')}
              </div>
              <div className="space-y-1 font-mono">
                {reqHeaders.map(([k, v]) => (
                  <div
                    key={k}
                    className="flex items-start justify-between gap-3"
                  >
                    <span className="shrink-0 text-sky-700 dark:text-sky-300">
                      {k}
                    </span>
                    <span className="min-w-0 break-all text-right text-foreground/85">
                      {v}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {respHeaders.length > 0 && (
            <div className="p-3">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('lab.exchange.responseHeaders')}
              </div>
              <div className="space-y-1 font-mono">
                {respHeaders.map(([k, v]) => (
                  <div
                    key={k}
                    className="flex items-start justify-between gap-3"
                  >
                    <span className="shrink-0 text-emerald-700 dark:text-emerald-300">
                      {k}
                    </span>
                    <span className="min-w-0 break-all text-right text-foreground/85">
                      {v}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {!hasHeaders && (
            <div className="px-3 py-6 text-center text-muted-foreground">
              {t('lab.exchange.noHeaders')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
