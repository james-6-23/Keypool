import { useMemo, useState } from 'react';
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
import { useAddKeys } from '@/hooks/useIpc';
import { INVALID_REASON_LABEL, invalidLines, parseKeys } from '@/lib/keyParser';

export function BulkImportDialog({
  onImported,
}: {
  /** Receives the ids of newly added keys so the table can highlight them. */
  onImported?: (addedIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState('');
  const addKeys = useAddKeys();

  const parsed = useMemo(() => parseKeys(raw), [raw]);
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
      set.add(INVALID_REASON_LABEL[entry.reason]);
      map.set(entry.line, set);
    }
    return [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([line, reasons]) => [line, [...reasons]] as const);
  }, [parsed.invalid]);

  const reset = () => {
    setRaw('');
    addKeys.reset();
  };

  const submit = () => {
    addKeys.mutate(raw, {
      onSuccess: (result) => {
        const bits = [`${result.added.length} added`];
        // The two duplicate kinds mean different things: one is a slip, the
        // other is the normal cost of re-importing your key file.
        if (result.duplicatesExisting > 0) {
          bits.push(`${result.duplicatesExisting} already in pool`);
        }
        if (result.duplicatesInPaste > 0) {
          bits.push(`${result.duplicatesInPaste} repeated in paste`);
        }
        if (result.invalid.length > 0) {
          bits.push(`${result.invalid.length} invalid`);
        }
        if (result.added.length > 0) {
          toast.success('Keys imported', { description: bits.join(' · ') });
          onImported?.(result.added);
        } else {
          toast.warning('Nothing imported', { description: bits.join(' · ') });
        }
        setOpen(false);
        reset();
      },
      onError: (error: Error) => {
        toast.error('Import failed', { description: error.message });
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm">
          <Upload className="h-3.5 w-3.5" />
          Bulk import
        </Button>
      </DialogTrigger>

      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Import keys</DialogTitle>
          <DialogDescription>
            Paste OpenRouter keys separated by newlines or commas. Whitespace is
            trimmed and repeats within the paste are dropped automatically.
          </DialogDescription>
        </DialogHeader>

        <textarea
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          rows={9}
          spellCheck={false}
          autoComplete="off"
          aria-label="Keys to import"
          placeholder={'sk-or-v1-...\nsk-or-v1-...'}
          className="w-full resize-y rounded-md border border-input bg-transparent p-2.5 font-mono text-xs leading-relaxed shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />

        {/* Pre-submit parse preview */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <span>
            <strong className="tabular text-status-active">
              {parsed.valid.length}
            </strong>{' '}
            <span className="text-muted-foreground">ready to import</span>
          </span>
          {parsed.duplicatesInPaste > 0 && (
            <span>
              <strong className="tabular text-status-cooling">
                {parsed.duplicatesInPaste}
              </strong>{' '}
              <span className="text-muted-foreground">repeated in paste</span>
            </span>
          )}
          {parsed.invalid.length > 0 && (
            <span>
              <strong className="tabular text-status-dead">
                {badLines.length}
              </strong>{' '}
              <span className="text-muted-foreground">
                {badLines.length === 1 ? 'line' : 'lines'} will be skipped
              </span>
            </span>
          )}
        </div>

        {parsed.invalid.length > 0 && (
          <div className="max-h-24 overflow-y-auto rounded-md border border-status-dead/30 bg-status-dead/5 p-2">
            <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-status-dead">
              <AlertTriangle className="h-3 w-3" />
              Skipped lines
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
                  Line {line + 1} — {reasons.join(', ')}
                </li>
              ))}
              {reasonsByLine.length > 12 && (
                <li>+{reasonsByLine.length - 12} more lines</li>
              )}
            </ul>
          </div>
        )}

        {parsed.valid.length > 0 && (
          <p className="text-2xs leading-relaxed text-muted-foreground">
            Keys already in your pool cannot be detected before submitting —
            stored keys are masked, so there is nothing to compare against. The
            exact duplicate count comes back from the server.
          </p>
        )}

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => setOpen(false)}
            disabled={addKeys.isPending}
          >
            Cancel
          </Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {addKeys.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Import {parsed.valid.length > 0 ? parsed.valid.length : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
