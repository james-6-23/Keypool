import {
  Claude,
  DeepSeek,
  Gemini,
  Grok,
  Groq,
  HuggingFace,
  Mistral,
  Moonshot,
  Nvidia,
  Ollama,
  OpenAI,
  OpenRouter,
  Tongyi,
  Zhipu,
} from '@lobehub/icons';
import { Layers, Sparkles } from 'lucide-react';
import type { ProviderIconId } from '@/lib/tester/providerCatalog';

export function ProviderBrandIcon({
  icon,
  size = 15,
}: {
  icon: ProviderIconId;
  size?: number;
}) {
  switch (icon) {
    case 'openai':
      return <OpenAI size={size} />;
    case 'claude':
      return <Claude.Color size={size} />;
    case 'gemini':
      return <Gemini.Color size={size} />;
    case 'openrouter':
      return <OpenRouter size={size} />;
    case 'deepseek':
      return <DeepSeek.Color size={size} />;
    case 'grok':
      return <Grok size={size} />;
    case 'groq':
      return <Groq size={size} />;
    case 'nvidia':
      return <Nvidia.Color size={size} />;
    case 'siliconflow':
      return (
        <Layers
          style={{ width: size, height: size }}
          className="shrink-0 text-indigo-500 dark:text-indigo-400"
          aria-hidden
        />
      );
    case 'qwen':
      return <Tongyi.Color size={size} />;
    case 'mistral':
      return <Mistral.Color size={size} />;
    case 'huggingface':
      return <HuggingFace.Color size={size} />;
    case 'moonshot':
      return <Moonshot size={size} />;
    case 'zhipu':
      return <Zhipu.Color size={size} />;
    case 'ollama':
      return <Ollama size={size} />;
  }
}

export function VendorIcon({
  vendorHint,
  baseUrl,
  size = 15,
}: {
  vendorHint: string | null;
  baseUrl: string;
  size?: number;
}) {
  const hay = `${vendorHint ?? ''} ${baseUrl}`.toLowerCase();
  if (hay.includes('openrouter')) return <OpenRouter size={size} />;
  if (hay.includes('deepseek')) return <DeepSeek.Color size={size} />;
  if (hay.includes('anthropic') || hay.includes('claude')) {
    return <Claude.Color size={size} />;
  }
  if (hay.includes('gemini') || hay.includes('googleapis')) {
    return <Gemini.Color size={size} />;
  }
  if (hay.includes('xai') || hay.includes('grok') || hay.includes('api.x.ai')) {
    return <Grok size={size} />;
  }
  if (hay.includes('groq')) return <Groq size={size} />;
  if (hay.includes('nvidia')) return <Nvidia.Color size={size} />;
  if (hay.includes('siliconflow') || hay.includes('硅基')) {
    return <ProviderBrandIcon icon="siliconflow" size={size} />;
  }
  if (
    hay.includes('qwen') ||
    hay.includes('dashscope') ||
    hay.includes('通义') ||
    hay.includes('千问')
  ) {
    return <Tongyi.Color size={size} />;
  }
  if (hay.includes('mistral')) return <Mistral.Color size={size} />;
  if (hay.includes('huggingface')) return <HuggingFace.Color size={size} />;
  if (hay.includes('moonshot') || hay.includes('kimi')) {
    return <Moonshot size={size} />;
  }
  if (
    hay.includes('zhipu') ||
    hay.includes('bigmodel') ||
    hay.includes('智谱')
  ) {
    return <Zhipu.Color size={size} />;
  }
  if (hay.includes('ollama')) return <Ollama size={size} />;
  if (hay.includes('openai')) return <OpenAI size={size} />;
  return <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />;
}
