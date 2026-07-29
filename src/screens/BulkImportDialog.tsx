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
import { parseKeys } from '@/lib/keyParser';

export function BulkImportDialog() {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState('');
  const addKeys = useAddKeys();

  const parsed = useMemo(() => parseKeys(raw), [raw]);
  const canSubmit = parsed.valid.length > 0 && !addKeys.isPending;

  const reset = () => {
    setRaw('');
    addKeys.reset();
  };

  const submit = () => {
    addKeys.mutate(raw, {
      onSuccess: (result) => {
        const bits = [`${result.added} added`];
        if (result.duplicates > 0) bits.push(`${result.duplicates} duplicate`);
        if (result.invalid > 0) bits.push(`${result.invalid} invalid`);
        if (result.added > 0) {
          toast.success('Keys imported', { description: bits.join(' · ') });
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
          {parsed.duplicates > 0 && (
            <span>
              <strong className="tabular text-status-cooling">
                {parsed.duplicates}
              </strong>{' '}
              <span className="text-muted-foreground">repeated in paste</span>
            </span>
          )}
          {parsed.invalid.length > 0 && (
            <span>
              <strong className="tabular text-status-dead">
                {parsed.invalid.length}
              </strong>{' '}
              <span className="text-muted-foreground">
                not a key (no sk-or-v1- prefix)
              </span>
            </span>
          )}
        </div>

        {parsed.invalid.length > 0 && (
          <div className="max-h-24 overflow-y-auto rounded-md border border-status-dead/30 bg-status-dead/5 p-2">
            <div className="mb-1 flex items-center gap-1.5 text-2xs font-medium text-status-dead">
              <AlertTriangle className="h-3 w-3" />
              These lines will be skipped
            </div>
            <ul className="space-y-0.5 font-mono text-2xs text-muted-foreground">
              {parsed.invalid.slice(0, 12).map((line) => (
                <li key={line} className="truncate">
                  {line}
                </li>
              ))}
              {parsed.invalid.length > 12 && (
                <li>+{parsed.invalid.length - 12} more</li>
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
