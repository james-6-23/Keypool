import { Fragment, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  ExternalLink,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useUpdater } from '@/hooks/useUpdater';
import { isTauri } from '@/lib/ipc';
import { useTranslation } from '@/lib/i18n';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatReleaseDate(raw: string | null, lang: string): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(lang, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function openExternalUrl(url: string) {
  if (isTauri()) {
    void import('@tauri-apps/plugin-opener')
      .then(({ openUrl }) => openUrl(url))
      .catch(() => {
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Safely renders the Markdown subset emitted by `scripts/generate-changelog.mjs`
 * (headings, bullet lists, **bold**, `code`, and GitHub compare links) as plain
 * React elements — no HTML injection surface.
 */
function renderInline(text: string): ReactNode[] {
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)]+)/g;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={match.index} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={match.index}
          className="rounded bg-foreground/[0.06] px-1 py-0.5 font-mono text-[11px] text-foreground/85"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      parts.push(
        <button
          key={match.index}
          type="button"
          onClick={() => openExternalUrl(token)}
          className="inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline"
        >
          <span>{token.replace(/^https?:\/\/github\.com\//, '')}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </button>,
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function ChangelogView({ body }: { body: string }) {
  const { t } = useTranslation();
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== '---');

  if (lines.length === 0) {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        {t('updater.noChangelog')}
      </p>
    );
  }

  const blocks: Array<
    | { kind: 'heading'; text: string }
    | { kind: 'list'; items: string[] }
    | { kind: 'paragraph'; text: string }
  > = [];

  for (const line of lines) {
    if (line.startsWith('### ') || line.startsWith('## ')) {
      blocks.push({
        kind: 'heading',
        text: line.replace(/^#{2,3}\s+/, ''),
      });
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      const item = line.slice(2).trim();
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'list') {
        prev.items.push(item);
      } else {
        blocks.push({ kind: 'list', items: [item] });
      }
    } else {
      blocks.push({ kind: 'paragraph', text: line });
    }
  }

  return (
    <div className="space-y-3 text-[12.5px] leading-relaxed text-foreground/85">
      {blocks.map((block, idx) => {
        if (block.kind === 'heading') {
          return (
            <h4
              key={idx}
              className="text-[12.5px] font-semibold tracking-tight text-foreground"
            >
              {block.text}
            </h4>
          );
        }
        if (block.kind === 'list') {
          return (
            <ul key={idx} className="space-y-1.5 pl-4">
              {block.items.map((item, itemIdx) => (
                <li
                  key={itemIdx}
                  className="list-disc marker:text-muted-foreground/60"
                >
                  {renderInline(item)}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="text-[11.5px] text-muted-foreground">
            {renderInline(block.text)}
          </p>
        );
      })}
    </div>
  );
}

export function UpdateDialog() {
  const { t, i18n } = useTranslation();
  const {
    available,
    dialogOpen,
    setDialogOpen,
    status,
    progress,
    error,
    downloadAndInstall,
    skipAvailableVersion,
  } = useUpdater();

  if (!available) return null;

  const isBusy = status === 'downloading' || status === 'installing';
  const releaseDate = formatReleaseDate(available.date, i18n.language);
  const percent =
    progress && progress.total && progress.total > 0
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : null;

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={(next) => {
        if (!isBusy) setDialogOpen(next);
      }}
    >
      <DialogContent className="max-w-[30rem] gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b border-border/50 px-5 pb-4 pt-5">
          <div className="flex items-start gap-3">
            <BrandLogo className="h-10 w-10 shrink-0 rounded-[10px] ring-1 ring-black/[0.08] dark:ring-white/[0.12]" />
            <div className="min-w-0 flex-1">
              <DialogTitle className="flex items-center gap-2 text-[15px] font-semibold">
                <span>{t('updater.dialogTitle')}</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-semibold text-primary">
                  <Sparkles className="h-3 w-3" />
                  v{available.version}
                </span>
              </DialogTitle>
              <DialogDescription className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px]">
                <span className="font-mono text-muted-foreground">
                  v{available.currentVersion}
                </span>
                <ArrowRight className="h-3 w-3 text-muted-foreground/70" />
                <span className="font-mono font-medium text-foreground">
                  v{available.version}
                </span>
                {releaseDate && (
                  <Fragment>
                    <span aria-hidden>·</span>
                    <span>{releaseDate}</span>
                  </Fragment>
                )}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Scrollable Changelog Body */}
        <div className="max-h-[18rem] overflow-y-auto px-5 py-4">
          <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {t('updater.changelogLabel')}
          </div>
          <ChangelogView body={available.body} />
        </div>

        {/* Download Progress / Error Feedback */}
        {(isBusy || error) && (
          <div className="border-t border-border/45 bg-foreground/[0.025] px-5 py-3">
            {isBusy && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                    {status === 'installing'
                      ? t('updater.installing')
                      : t('updater.downloading')}
                  </span>
                  {progress && (
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatBytes(progress.downloaded)}
                      {progress.total
                        ? ` / ${formatBytes(progress.total)}`
                        : ''}
                      {percent !== null ? ` · ${percent}%` : ''}
                    </span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[hsl(var(--provider-openrouter))] to-primary transition-[width] duration-200"
                    style={{
                      width:
                        status === 'installing'
                          ? '100%'
                          : `${percent ?? 24}%`,
                    }}
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t('updater.gracefulRestartHint')}
                </p>
              </div>
            )}

            {error && !isBusy && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/10 px-3 py-2 text-[11.5px] text-destructive"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="break-all">{error}</span>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="flex items-center justify-between border-t border-border/50 bg-foreground/[0.02] px-5 py-3 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onClick={skipAvailableVersion}
            className="text-[12px] text-muted-foreground"
          >
            {t('updater.skipVersion')}
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() => setDialogOpen(false)}
            >
              {t('updater.later')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isBusy}
              onClick={() => void downloadAndInstall()}
              className="gap-1.5"
            >
              {isBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>
                {error ? t('updater.retryUpdate') : t('updater.installAndRelaunch')}
              </span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
