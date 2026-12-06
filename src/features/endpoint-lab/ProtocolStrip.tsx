import { Claude, Gemini, OpenAI } from '@lobehub/icons';
import { Sparkles } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type {
  ProtocolDetection,
  ProtocolDetectionStatus,
  ProtocolKind,
} from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  PROTOCOL_ORDER,
  protocolShortLabelKey,
  type ProtocolSelection,
} from './types';

interface ProtocolStripProps {
  selected: ProtocolSelection;
  effectiveProtocol: ProtocolKind;
  detections: ProtocolDetection[];
  onSelect: (next: ProtocolSelection) => void;
}

function ProtocolIcon({ protocol }: { protocol: ProtocolKind }) {
  switch (protocol) {
    case 'openaiChat':
    case 'openaiResponses':
      return <OpenAI size={13} />;
    case 'anthropicMessages':
      return <Claude.Color size={13} />;
    case 'geminiNative':
      return <Gemini.Color size={13} />;
  }
}

function statusDotClass(status: ProtocolDetectionStatus): string {
  switch (status) {
    case 'verified':
      return 'bg-status-active shadow-[0_0_7px_hsl(var(--status-active)/0.65)]';
    case 'partial':
      return 'bg-status-cooling';
    case 'unsupported':
      return 'bg-status-dead/80';
    case 'untested':
      return 'bg-muted-foreground/40';
  }
}

export function ProtocolStrip({
  selected,
  effectiveProtocol,
  detections,
  onSelect,
}: ProtocolStripProps) {
  const { t } = useTranslation();
  const byProtocol = new Map(detections.map((d) => [d.protocol, d]));

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div
        role="tablist"
        aria-label={t('lab.protocol.aria')}
        className="seg-track max-w-full overflow-x-auto"
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected === 'auto'}
          data-active={selected === 'auto'}
          onClick={() => onSelect('auto')}
          className="seg-item shrink-0"
        >
          <Sparkles className="h-3 w-3 text-primary" aria-hidden />
          <span>{t('lab.protocol.auto')}</span>
          {selected === 'auto' && (
            <span className="rounded-full bg-primary/12 px-1.5 py-0.2 text-[10px] font-medium text-primary">
              {t(protocolShortLabelKey(effectiveProtocol))}
            </span>
          )}
        </button>

        {PROTOCOL_ORDER.map((protocol) => {
          const active = selected === protocol;
          const info = byProtocol.get(protocol);
          const status: ProtocolDetectionStatus = info?.status ?? 'untested';
          const btn = (
            <button
              type="button"
              role="tab"
              aria-selected={active}
              data-active={active}
              onClick={() => onSelect(protocol)}
              className="seg-item shrink-0"
            >
              <ProtocolIcon protocol={protocol} />
              <span>{t(protocolShortLabelKey(protocol))}</span>
              <span
                aria-label={t(`lab.protocol.status.${status}`)}
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  statusDotClass(status),
                )}
              />
            </button>
          );

          if (!info) return <span key={protocol}>{btn}</span>;
          return (
            <Tooltip key={protocol}>
              <TooltipTrigger asChild>{btn}</TooltipTrigger>
              <TooltipContent side="bottom" className="max-w-xs space-y-0.5">
                <div className="font-medium">
                  {t(protocolShortLabelKey(protocol))} ·{' '}
                  {t(`lab.protocol.status.${status}`)}
                </div>
                <div className="break-all font-mono text-[10.5px] opacity-85">
                  {info.endpointUrl}
                </div>
                {info.detail && (
                  <div className="text-[11px] opacity-80">{info.detail}</div>
                )}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
