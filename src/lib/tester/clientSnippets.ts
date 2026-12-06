import type { ProtocolKind } from '@/lib/ipc/types';
import { maskApiKey } from './parser';

export type ClientSnippetTarget =
  | 'claudeCode'
  | 'openaiCodex'
  | 'cherryStudio'
  | 'curl';

export interface ClientSnippetOptions {
  baseUrl: string;
  rawUrlMode: boolean;
  protocol: ProtocolKind;
  /** Plaintext key when user has an ephemeral key; null when preset-backed or keyless. */
  apiKey: string | null;
  /** Masked key fallback for preset-backed endpoints (never exposes secret). */
  keyMasked: string | null;
  modelId: string;
  vendorHint?: string | null;
  /** Default false for presets; when true and `apiKey` is provided, embeds plaintext key. */
  includeSecret?: boolean;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function ensureV1Base(baseUrl: string, rawUrlMode: boolean): string {
  const clean = stripTrailingSlash(baseUrl);
  if (rawUrlMode) return clean;
  if (/\/v\d+(?:beta)?$/i.test(clean)) return clean;
  return `${clean}/v1`;
}

function anthropicRootBase(baseUrl: string): string {
  return stripTrailingSlash(baseUrl).replace(/\/v1$/i, '');
}

function resolveKeyValue(opts: ClientSnippetOptions): string {
  if (opts.includeSecret && opts.apiKey) {
    return opts.apiKey;
  }
  if (opts.keyMasked) {
    return opts.keyMasked;
  }
  if (opts.apiKey) {
    return maskApiKey(opts.apiKey);
  }
  return 'YOUR_API_KEY';
}

function escapeShellDouble(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function buildCurlEndpoint(
  baseUrl: string,
  rawUrlMode: boolean,
  protocol: ProtocolKind,
  modelId: string,
): string {
  const clean = stripTrailingSlash(baseUrl);
  if (rawUrlMode) return clean;
  switch (protocol) {
    case 'openaiChat':
      return `${ensureV1Base(clean, false)}/chat/completions`;
    case 'openaiResponses':
      return `${ensureV1Base(clean, false)}/responses`;
    case 'anthropicMessages':
      return `${anthropicRootBase(clean)}/v1/messages`;
    case 'geminiNative': {
      const root = clean.replace(/\/v1beta$/i, '');
      return `${root}/v1beta/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
    }
  }
}

export function buildClientSnippet(
  target: ClientSnippetTarget,
  opts: ClientSnippetOptions,
): string {
  const key = resolveKeyValue(opts);
  const model = opts.modelId || 'gpt-5';
  const cleanBase = stripTrailingSlash(opts.baseUrl);

  switch (target) {
    case 'claudeCode': {
      const base = anthropicRootBase(cleanBase);
      return [
        `export ANTHROPIC_BASE_URL="${escapeShellDouble(base)}"`,
        `export ANTHROPIC_AUTH_TOKEN="${escapeShellDouble(key)}"`,
        'export ANTHROPIC_API_KEY=""',
      ].join('\n');
    }

    case 'openaiCodex': {
      const base = ensureV1Base(cleanBase, opts.rawUrlMode);
      return [
        `export OPENAI_BASE_URL="${escapeShellDouble(base)}"`,
        `export OPENAI_API_KEY="${escapeShellDouble(key)}"`,
      ].join('\n');
    }

    case 'cherryStudio': {
      const providerType =
        opts.protocol === 'anthropicMessages'
          ? 'anthropic'
          : opts.protocol === 'geminiNative'
            ? 'gemini'
            : opts.protocol === 'openaiResponses'
              ? 'openai-response'
              : 'openai';
      const apiHost = opts.rawUrlMode ? `${cleanBase}#` : cleanBase;
      return JSON.stringify(
        {
          name: opts.vendorHint || 'Custom Endpoint',
          type: providerType,
          apiHost,
          apiKey: key,
          models: [model],
        },
        null,
        2,
      );
    }

    case 'curl': {
      const url = buildCurlEndpoint(
        cleanBase,
        opts.rawUrlMode,
        opts.protocol,
        model,
      );
      if (opts.protocol === 'anthropicMessages') {
        const body = JSON.stringify({
          model,
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: 'Hello, who are you?' }],
        });
        return [
          `curl "${escapeShellDouble(url)}" \\`,
          '  -H "Content-Type: application/json" \\',
          '  -H "anthropic-version: 2023-06-01" \\',
          `  -H "x-api-key: ${escapeShellDouble(key)}" \\`,
          `  -d '${body}'`,
        ].join('\n');
      }
      if (opts.protocol === 'geminiNative') {
        const body = JSON.stringify({
          contents: [
            { role: 'user', parts: [{ text: 'Hello, who are you?' }] },
          ],
        });
        return [
          `curl "${escapeShellDouble(url)}" \\`,
          '  -H "Content-Type: application/json" \\',
          `  -H "x-goog-api-key: ${escapeShellDouble(key)}" \\`,
          `  -d '${body}'`,
        ].join('\n');
      }
      if (opts.protocol === 'openaiResponses') {
        const body = JSON.stringify({
          model,
          stream: true,
          input: 'Hello, who are you?',
        });
        return [
          `curl "${escapeShellDouble(url)}" \\`,
          '  -H "Content-Type: application/json" \\',
          `  -H "Authorization: Bearer ${escapeShellDouble(key)}" \\`,
          `  -d '${body}'`,
        ].join('\n');
      }
      const body = JSON.stringify({
        model,
        stream: true,
        messages: [{ role: 'user', content: 'Hello, who are you?' }],
      });
      return [
        `curl "${escapeShellDouble(url)}" \\`,
        '  -H "Content-Type: application/json" \\',
        `  -H "Authorization: Bearer ${escapeShellDouble(key)}" \\`,
        `  -d '${body}'`,
      ].join('\n');
    }
  }
}
