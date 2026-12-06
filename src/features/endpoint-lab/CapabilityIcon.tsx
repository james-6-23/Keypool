import {
  ArrowUpDown,
  Braces,
  Brain,
  Eye,
  Globe,
  Image,
  Paperclip,
  Waypoints,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type { CapabilityBadge, CapabilityKey } from '@/lib/ipc/types';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { capabilityLabelKey } from './types';

export const CAPABILITY_ICON_MAP: Record<CapabilityKey, LucideIcon> = {
  vision: Eye,
  tools: Wrench,
  reasoning: Brain,
  structuredOutput: Braces,
  files: Paperclip,
  webSearch: Globe,
  embedding: Waypoints,
  rerank: ArrowUpDown,
  imageGen: Image,
};

interface CapabilityTone {
  icon: string;
  pill: string;
  verifiedPill: string;
}

export const CAPABILITY_TONE: Record<CapabilityKey, CapabilityTone> = {
  vision: {
    icon: 'text-emerald-600 dark:text-emerald-400',
    pill: 'border-emerald-500/20 bg-emerald-500/[0.09] text-emerald-600 dark:border-emerald-400/25 dark:bg-emerald-400/[0.12] dark:text-emerald-400',
    verifiedPill:
      'border-emerald-500/45 bg-emerald-500/[0.16] text-emerald-700 dark:border-emerald-400/50 dark:bg-emerald-400/[0.2] dark:text-emerald-300',
  },
  tools: {
    icon: 'text-amber-600 dark:text-amber-400',
    pill: 'border-amber-500/20 bg-amber-500/[0.09] text-amber-600 dark:border-amber-400/25 dark:bg-amber-400/[0.12] dark:text-amber-400',
    verifiedPill:
      'border-amber-500/45 bg-amber-500/[0.16] text-amber-700 dark:border-amber-400/50 dark:bg-amber-400/[0.2] dark:text-amber-300',
  },
  reasoning: {
    icon: 'text-violet-600 dark:text-violet-400',
    pill: 'border-violet-500/20 bg-violet-500/[0.09] text-violet-600 dark:border-violet-400/25 dark:bg-violet-400/[0.12] dark:text-violet-400',
    verifiedPill:
      'border-violet-500/45 bg-violet-500/[0.16] text-violet-700 dark:border-violet-400/50 dark:bg-violet-400/[0.2] dark:text-violet-300',
  },
  structuredOutput: {
    icon: 'text-sky-600 dark:text-sky-400',
    pill: 'border-sky-500/20 bg-sky-500/[0.09] text-sky-600 dark:border-sky-400/25 dark:bg-sky-400/[0.12] dark:text-sky-400',
    verifiedPill:
      'border-sky-500/45 bg-sky-500/[0.16] text-sky-700 dark:border-sky-400/50 dark:bg-sky-400/[0.2] dark:text-sky-300',
  },
  files: {
    icon: 'text-indigo-600 dark:text-indigo-400',
    pill: 'border-indigo-500/20 bg-indigo-500/[0.09] text-indigo-600 dark:border-indigo-400/25 dark:bg-indigo-400/[0.12] dark:text-indigo-400',
    verifiedPill:
      'border-indigo-500/45 bg-indigo-500/[0.16] text-indigo-700 dark:border-indigo-400/50 dark:bg-indigo-400/[0.2] dark:text-indigo-300',
  },
  webSearch: {
    icon: 'text-cyan-600 dark:text-cyan-400',
    pill: 'border-cyan-500/20 bg-cyan-500/[0.09] text-cyan-600 dark:border-cyan-400/25 dark:bg-cyan-400/[0.12] dark:text-cyan-400',
    verifiedPill:
      'border-cyan-500/45 bg-cyan-500/[0.16] text-cyan-700 dark:border-cyan-400/50 dark:bg-cyan-400/[0.2] dark:text-cyan-300',
  },
  embedding: {
    icon: 'text-slate-600 dark:text-slate-400',
    pill: 'border-slate-500/20 bg-slate-500/[0.09] text-slate-600 dark:border-slate-400/25 dark:bg-slate-400/[0.12] dark:text-slate-400',
    verifiedPill:
      'border-slate-500/45 bg-slate-500/[0.16] text-slate-700 dark:border-slate-400/50 dark:bg-slate-400/[0.2] dark:text-slate-300',
  },
  rerank: {
    icon: 'text-teal-600 dark:text-teal-400',
    pill: 'border-teal-500/20 bg-teal-500/[0.09] text-teal-600 dark:border-teal-400/25 dark:bg-teal-400/[0.12] dark:text-teal-400',
    verifiedPill:
      'border-teal-500/45 bg-teal-500/[0.16] text-teal-700 dark:border-teal-400/50 dark:bg-teal-400/[0.2] dark:text-teal-300',
  },
  imageGen: {
    icon: 'text-rose-600 dark:text-rose-400',
    pill: 'border-rose-500/20 bg-rose-500/[0.09] text-rose-600 dark:border-rose-400/25 dark:bg-rose-400/[0.12] dark:text-rose-400',
    verifiedPill:
      'border-rose-500/45 bg-rose-500/[0.16] text-rose-700 dark:border-rose-400/50 dark:bg-rose-400/[0.2] dark:text-rose-300',
  },
};

export function CapabilityIcon({
  capability,
  className,
  colored = true,
}: {
  capability: CapabilityKey;
  className?: string;
  colored?: boolean;
}) {
  const Icon = CAPABILITY_ICON_MAP[capability];
  return (
    <Icon
      className={cn(
        'h-3.5 w-3.5 shrink-0',
        colored && CAPABILITY_TONE[capability].icon,
        className,
      )}
      strokeWidth={1.9}
      aria-hidden
    />
  );
}

/**
 * Compact icon-only semantic vector micro-badge (Cherry Studio / macOS style).
 * Keeps every model row crisp on a single horizontal line with full tooltip details.
 */
export function CapabilityIconBadge({ badge }: { badge: CapabilityBadge }) {
  const { t } = useTranslation();
  const Icon = CAPABILITY_ICON_MAP[badge.capability];
  const tone = CAPABILITY_TONE[badge.capability];
  const isVerified = badge.source === 'verified';
  const isFailed = badge.source === 'failed';
  const label = t(capabilityLabelKey(badge.capability));

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={label}
          className={cn(
            'relative inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border transition-colors',
            isVerified && tone.verifiedPill,
            isFailed &&
              'border-border/50 bg-foreground/[0.03] text-muted-foreground/45 opacity-55',
            !isVerified && !isFailed && tone.pill,
          )}
        >
          <Icon className="h-[13px] w-[13px]" strokeWidth={1.95} aria-hidden />
          {isVerified && (
            <span
              className="absolute -right-[2px] -top-[2px] h-[6px] w-[6px] rounded-full bg-status-active ring-[1.5px] ring-background"
              aria-hidden
            />
          )}
          {isFailed && (
            <span
              className="pointer-events-none absolute inset-x-[3px] top-1/2 h-[1.25px] -rotate-45 bg-muted-foreground/65"
              aria-hidden
            />
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="space-y-0.5">
        <div className="flex items-center gap-1.5 font-medium">
          <Icon className="h-3 w-3" strokeWidth={2} />
          <span>{label}</span>
        </div>
        <div className="text-[11px] opacity-80">
          {t(`lab.capabilities.source.${badge.source}`)}
          {badge.detail ? ` · ${badge.detail}` : ''}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
