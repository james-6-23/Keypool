import {
  Claude,
  DeepSeek,
  Gemini,
  Grok,
  Groq,
  HuggingFace,
  Minimax,
  Mistral,
  Moonshot,
  Nvidia,
  Ollama,
  OpenAI,
  OpenRouter,
  Tongyi,
  Zhipu,
} from '@lobehub/icons';
import { Layers, Server } from 'lucide-react';
import {
  customPoolSlug,
  type CustomPool,
  type KeyProvider,
} from '@/lib/ipc/types';
import { findCustomPool } from '@/lib/providers';
import type { ProviderIconId } from '@/lib/tester/providerCatalog';
import { cn } from '@/lib/utils';

export type PoolBrandIconId =
  ProviderIconId | 'newapi' | 'minimax' | 'cerebras' | 'zai' | 'opencode';

/** Letter badges for vendors without a bundled `@lobehub/icons` mark. */
const MONOGRAM_BADGES: Record<
  'cerebras' | 'zai' | 'opencode',
  { text: string; className: string }
> = {
  cerebras: { text: 'C', className: 'bg-[#f05a28] text-white' },
  zai: { text: 'Z', className: 'bg-zinc-900 text-white ring-1 ring-white/15' },
  opencode: {
    text: 'oc',
    className: 'bg-zinc-900 text-white ring-1 ring-white/15',
  },
};

/**
 * Matches a known AI provider/vendor brand from one or more hint strings
 * (upstream base URL, custom pool slug, display name, or vendor hint).
 *
 * Ordering matters: specific providers (e.g. `groq`, whose base URL is
 * `https://api.groq.com/openai`) are checked before `openai`.
 */
export function matchVendorIconId(
  ...hints: Array<string | null | undefined>
): PoolBrandIconId | null {
  const hay = hints
    .filter((h): h is string => Boolean(h && h.trim()))
    .join(' ')
    .toLowerCase();
  if (!hay) return null;

  if (hay.includes('openrouter')) return 'openrouter';
  if (hay.includes('deepseek')) return 'deepseek';
  if (hay.includes('anthropic') || hay.includes('claude')) return 'claude';
  if (hay.includes('gemini') || hay.includes('googleapis')) return 'gemini';
  if (
    hay.includes('grok') ||
    hay.includes('api.x.ai') ||
    /(^|[^a-z0-9])x-?ai($|[^a-z0-9])/.test(hay)
  ) {
    return 'grok';
  }
  if (hay.includes('groq')) return 'groq';
  if (hay.includes('nvidia')) return 'nvidia';
  if (hay.includes('minimax') || hay.includes('hailuo')) return 'minimax';
  if (hay.includes('cerebras')) return 'cerebras';
  if (hay.includes('opencode')) return 'opencode';
  if (/(^|[^a-z0-9])z[.-]?ai($|[^a-z0-9])/.test(hay)) return 'zai';
  if (
    hay.includes('siliconflow') ||
    hay.includes('siliconcloud') ||
    hay.includes('硅基')
  ) {
    return 'siliconflow';
  }
  if (
    hay.includes('qwen') ||
    hay.includes('dashscope') ||
    hay.includes('tongyi') ||
    hay.includes('通义') ||
    hay.includes('千问')
  ) {
    return 'qwen';
  }
  if (hay.includes('mistral')) return 'mistral';
  if (hay.includes('huggingface') || hay.includes('hf.co')) {
    return 'huggingface';
  }
  if (hay.includes('moonshot') || hay.includes('kimi')) return 'moonshot';
  if (
    hay.includes('zhipu') ||
    hay.includes('bigmodel') ||
    hay.includes('智谱')
  ) {
    return 'zhipu';
  }
  if (hay.includes('ollama') || hay.includes(':11434')) return 'ollama';
  if (/new[\s_-]*api/.test(hay) || /one[\s_-]*api/.test(hay)) return 'newapi';
  if (hay.includes('openai')) return 'openai';
  return null;
}

export interface PoolIconTarget {
  provider?: KeyProvider | null;
  pool?: Pick<CustomPool, 'slug' | 'displayName' | 'baseUrl'> | null;
  pools?: readonly CustomPool[];
}

/**
 * Resolves the brand icon ID for either a built-in provider (`openRouter`,
 * `deepSeek`) or a custom pool. Checks `pool.baseUrl` first (so editing an
 * existing pool's upstream URL updates its brand even though `slug` is
 * immutable), then falls back to `pool.slug`, `pool.displayName`, and finally
 * the raw `custom:<slug>` provider identifier.
 */
export function resolvePoolBrandIcon({
  provider,
  pool,
  pools,
}: PoolIconTarget): PoolBrandIconId | null {
  if (provider === 'openRouter') return 'openrouter';
  if (provider === 'deepSeek') return 'deepseek';

  const resolvedPool =
    pool ?? (provider && pools ? findCustomPool(provider, pools) : null);

  if (resolvedPool) {
    return (
      matchVendorIconId(resolvedPool.baseUrl) ??
      matchVendorIconId(resolvedPool.slug, resolvedPool.displayName)
    );
  }

  if (provider) {
    const slug = customPoolSlug(provider);
    if (slug) return matchVendorIconId(slug);
  }

  return null;
}

export function BrandIcon({
  icon,
  size = 15,
  className,
}: {
  icon: PoolBrandIconId;
  size?: number;
  className?: string;
}) {
  const wrap = (node: React.ReactNode) => (
    <span
      aria-hidden="true"
      data-pool-icon={icon}
      className={cn(
        'inline-flex shrink-0 items-center justify-center leading-none',
        className,
      )}
    >
      {node}
    </span>
  );

  switch (icon) {
    case 'openai':
      return wrap(<OpenAI size={size} />);
    case 'claude':
      return wrap(<Claude.Color size={size} />);
    case 'gemini':
      return wrap(<Gemini.Color size={size} />);
    case 'openrouter':
      return wrap(<OpenRouter size={size} />);
    case 'deepseek':
      return wrap(<DeepSeek.Color size={size} />);
    case 'grok':
      return wrap(<Grok size={size} />);
    case 'groq':
      return wrap(<Groq size={size} />);
    case 'nvidia':
      return wrap(<Nvidia.Color size={size} />);
    case 'minimax':
      return wrap(<Minimax.Color size={size} />);
    case 'cerebras':
    case 'zai':
    case 'opencode': {
      const badge = MONOGRAM_BADGES[icon];
      return wrap(
        <span
          style={{
            width: size,
            height: size,
            fontSize: Math.max(
              7,
              Math.round(size * (badge.text.length > 1 ? 0.5 : 0.62)),
            ),
          }}
          className={cn(
            'inline-flex items-center justify-center rounded-[28%] font-bold leading-none tracking-tight',
            badge.className,
          )}
        >
          {badge.text}
        </span>,
      );
    }
    case 'siliconflow':
      return wrap(
        <Layers
          style={{ width: size, height: size }}
          className="shrink-0 text-indigo-500 dark:text-indigo-400"
          aria-hidden
        />,
      );
    case 'newapi':
      return wrap(
        <Layers
          style={{ width: size, height: size }}
          className="shrink-0 text-primary"
          aria-hidden
        />,
      );
    case 'qwen':
      return wrap(<Tongyi.Color size={size} />);
    case 'mistral':
      return wrap(<Mistral.Color size={size} />);
    case 'huggingface':
      return wrap(<HuggingFace.Color size={size} />);
    case 'moonshot':
      return wrap(<Moonshot size={size} />);
    case 'zhipu':
      return wrap(<Zhipu.Color size={size} />);
    case 'ollama':
      return wrap(<Ollama size={size} />);
  }
}

export interface PoolIconProps extends PoolIconTarget {
  size?: number;
  className?: string;
}

/**
 * Shared brand icon for both built-in pools (`openRouter`, `deepSeek`) and
 * dynamic custom pools. Falls back to `<Server />` only when no known vendor
 * matches.
 */
export function PoolIcon({
  provider,
  pool,
  pools,
  size = 14,
  className,
}: PoolIconProps) {
  const icon = resolvePoolBrandIcon({ provider, pool, pools });
  if (icon !== null) {
    return <BrandIcon icon={icon} size={size} className={className} />;
  }

  return (
    <span
      aria-hidden="true"
      data-pool-icon="generic"
      className={cn(
        'inline-flex shrink-0 items-center justify-center leading-none',
        className,
      )}
    >
      <Server
        style={{ width: size, height: size }}
        className="shrink-0 text-primary"
        aria-hidden
      />
    </span>
  );
}
