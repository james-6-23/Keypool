import type { ProtocolKind } from '@/lib/ipc/types';

export interface FormattedResponsePayload {
  /** Pretty-printed JSON object (directly from JSON body, or reconstructed from SSE stream). */
  prettyJson: string | null;
  /** True when `prettyJson` was assembled from an SSE stream rather than a single buffered JSON body. */
  isSseStream: boolean;
  /** Number of SSE data frames parsed when `isSseStream` is true. */
  sseEventCount: number;
  /** Verbatim raw wire body as received from upstream (scrubbed of secrets). */
  raw: string;
}

/** Pretty-print a JSON string if valid; otherwise return trimmed text as-is. */
export function prettyFormatJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

interface SseFrame {
  event: string | null;
  data: string;
}

function parseSseFrames(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  let currentEvent: string | null = null;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length > 0) {
      frames.push({ event: currentEvent, data: dataLines.join('\n') });
    }
    currentEvent = null;
    dataLines = [];
  };

  for (const line of raw.split(/\r?\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim() || null;
    } else if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }
  flush();
  return frames;
}

function reconstructAnthropicMessage(
  events: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  let base: Record<string, unknown> | null = null;
  const blocks = new Map<number, Record<string, unknown>>();
  let usage: Record<string, unknown> | null = null;

  for (const ev of events) {
    const type = ev.type;
    if (type === 'message_start' && ev.message && typeof ev.message === 'object') {
      base = { ...(ev.message as Record<string, unknown>) };
      if (base.usage && typeof base.usage === 'object') {
        usage = { ...(base.usage as Record<string, unknown>) };
      }
    } else if (
      type === 'content_block_start' &&
      typeof ev.index === 'number' &&
      ev.content_block &&
      typeof ev.content_block === 'object'
    ) {
      blocks.set(ev.index, { ...(ev.content_block as Record<string, unknown>) });
    } else if (
      type === 'content_block_delta' &&
      typeof ev.index === 'number' &&
      ev.delta &&
      typeof ev.delta === 'object'
    ) {
      const delta = ev.delta as Record<string, unknown>;
      const block = blocks.get(ev.index) ?? {};
      const deltaType = delta.type;
      if (deltaType === 'text_delta' && typeof delta.text === 'string') {
        block.type = block.type ?? 'text';
        block.text = `${typeof block.text === 'string' ? block.text : ''}${delta.text}`;
      } else if (
        deltaType === 'thinking_delta' &&
        typeof delta.thinking === 'string'
      ) {
        block.type = block.type ?? 'thinking';
        block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${delta.thinking}`;
      } else if (
        deltaType === 'signature_delta' &&
        typeof delta.signature === 'string'
      ) {
        block.type = block.type ?? 'thinking';
        block.signature = `${typeof block.signature === 'string' ? block.signature : ''}${delta.signature}`;
      } else if (
        deltaType === 'input_json_delta' &&
        typeof delta.partial_json === 'string'
      ) {
        block.partial_json = `${typeof block.partial_json === 'string' ? block.partial_json : ''}${delta.partial_json}`;
      }
      blocks.set(ev.index, block);
    } else if (type === 'message_delta') {
      if (!base) base = { type: 'message', role: 'assistant' };
      if (ev.delta && typeof ev.delta === 'object') {
        const d = ev.delta as Record<string, unknown>;
        if (d.stop_reason !== undefined) base.stop_reason = d.stop_reason;
        if (d.stop_sequence !== undefined) base.stop_sequence = d.stop_sequence;
      }
      if (ev.usage && typeof ev.usage === 'object') {
        usage = { ...(usage ?? {}), ...(ev.usage as Record<string, unknown>) };
      }
    }
  }

  if (!base && blocks.size === 0) return null;
  const orderedBlocks = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, block]) => {
      if (typeof block.partial_json === 'string') {
        try {
          const parsed = JSON.parse(block.partial_json);
          const { partial_json: _ignored, ...rest } = block;
          return { ...rest, input: parsed };
        } catch {
          return block;
        }
      }
      return block;
    });

  const out: Record<string, unknown> = {
    ...(base ?? { type: 'message', role: 'assistant' }),
    content: orderedBlocks,
  };
  if (usage) out.usage = usage;
  return out;
}

function reconstructOpenAiChat(
  events: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  let id: unknown;
  let model: unknown;
  let created: unknown;
  let systemFingerprint: unknown;
  let usage: unknown;
  const choicesMap = new Map<
    number,
    {
      index: number;
      role: string;
      content: string;
      reasoning_content: string;
      finish_reason: unknown;
    }
  >();

  for (const ev of events) {
    if (ev.id !== undefined) id = ev.id;
    if (ev.model !== undefined) model = ev.model;
    if (ev.created !== undefined) created = ev.created;
    if (ev.system_fingerprint !== undefined) {
      systemFingerprint = ev.system_fingerprint;
    }
    if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;

    if (Array.isArray(ev.choices)) {
      for (const ch of ev.choices) {
        if (!ch || typeof ch !== 'object') continue;
        const c = ch as Record<string, unknown>;
        const idx = typeof c.index === 'number' ? c.index : 0;
        const entry = choicesMap.get(idx) ?? {
          index: idx,
          role: 'assistant',
          content: '',
          reasoning_content: '',
          finish_reason: null,
        };
        if (c.delta && typeof c.delta === 'object') {
          const d = c.delta as Record<string, unknown>;
          if (typeof d.role === 'string') entry.role = d.role;
          if (typeof d.content === 'string') entry.content += d.content;
          if (typeof d.reasoning_content === 'string') {
            entry.reasoning_content += d.reasoning_content;
          } else if (typeof d.reasoning === 'string') {
            entry.reasoning_content += d.reasoning;
          }
        }
        if (c.finish_reason !== undefined && c.finish_reason !== null) {
          entry.finish_reason = c.finish_reason;
        }
        choicesMap.set(idx, entry);
      }
    }
  }

  if (choicesMap.size === 0 && !model && !id) return null;

  const choices = [...choicesMap.values()]
    .sort((a, b) => a.index - b.index)
    .map((c) => {
      const message: Record<string, unknown> = {
        role: c.role,
        content: c.content,
      };
      if (c.reasoning_content) {
        message.reasoning_content = c.reasoning_content;
      }
      return {
        index: c.index,
        message,
        finish_reason: c.finish_reason,
      };
    });

  const out: Record<string, unknown> = {
    ...(id !== undefined ? { id } : {}),
    object: 'chat.completion',
    ...(created !== undefined ? { created } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(systemFingerprint !== undefined
      ? { system_fingerprint: systemFingerprint }
      : {}),
    choices,
    ...(usage !== undefined ? { usage } : {}),
  };
  return out;
}

function reconstructOpenAiResponses(
  events: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (
      (ev.type === 'response.completed' ||
        ev.type === 'response.incomplete' ||
        ev.type === 'response.failed') &&
      ev.response &&
      typeof ev.response === 'object'
    ) {
      return ev.response as Record<string, unknown>;
    }
  }
  let base: Record<string, unknown> | null = null;
  let text = '';
  for (const ev of events) {
    if (ev.type === 'response.created' && ev.response && typeof ev.response === 'object') {
      base = { ...(ev.response as Record<string, unknown>) };
    }
    if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
      text += ev.delta;
    }
  }
  if (!base && !text) return null;
  return {
    ...(base ?? { object: 'response' }),
    ...(text ? { output_text: text } : {}),
  };
}

function reconstructGeminiResponse(
  events: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  let modelVersion: unknown;
  let usageMetadata: unknown;
  let finishReason: unknown;
  let text = '';

  for (const ev of events) {
    if (ev.modelVersion !== undefined) modelVersion = ev.modelVersion;
    if (ev.usageMetadata && typeof ev.usageMetadata === 'object') {
      usageMetadata = ev.usageMetadata;
    }
    if (Array.isArray(ev.candidates)) {
      const first = ev.candidates[0] as Record<string, unknown> | undefined;
      if (first?.finishReason) finishReason = first.finishReason;
      const content = first?.content as Record<string, unknown> | undefined;
      if (Array.isArray(content?.parts)) {
        for (const p of content.parts) {
          if (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string') {
            text += (p as Record<string, unknown>).text as string;
          }
        }
      }
    }
  }

  if (!text && !modelVersion && !usageMetadata) return null;
  return {
    ...(modelVersion !== undefined ? { modelVersion } : {}),
    candidates: [
      {
        index: 0,
        content: { role: 'model', parts: [{ text }] },
        ...(finishReason !== undefined ? { finishReason } : {}),
      },
    ],
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  };
}

/**
 * Inspect a raw HTTP response body from a probe run.
 * - Direct JSON bodies are pretty-printed verbatim.
 * - SSE streams are reconstructed into a complete protocol JSON object
 *   (preserving `thinking`, `signature`, `model`, `id`, `usage`, etc.) while
 *   keeping the untouched wire SSE stream available in `raw`.
 */
export function formatResponsePayload(
  rawBody: string,
  protocol: ProtocolKind,
): FormattedResponsePayload {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return {
      prettyJson: null,
      isSseStream: false,
      sseEventCount: 0,
      raw: rawBody,
    };
  }

  // Case 1: Single buffered JSON response (or JSON error body)
  try {
    const parsed = JSON.parse(trimmed);
    return {
      prettyJson: JSON.stringify(parsed, null, 2),
      isSseStream: false,
      sseEventCount: 0,
      raw: rawBody,
    };
  } catch {
    // Fall through to SSE detection
  }

  // Case 2: SSE event stream
  const frames = parseSseFrames(rawBody);
  if (frames.length > 0) {
    const jsonEvents: Array<Record<string, unknown>> = [];
    for (const f of frames) {
      const data = f.data.trim();
      if (!data || data === '[DONE]') continue;
      try {
        const obj = JSON.parse(data);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          jsonEvents.push(obj as Record<string, unknown>);
        }
      } catch {
        /* ignore malformed frame */
      }
    }

    let reconstructed: Record<string, unknown> | null = null;
    if (jsonEvents.length > 0) {
      switch (protocol) {
        case 'anthropicMessages':
          reconstructed = reconstructAnthropicMessage(jsonEvents);
          break;
        case 'openaiChat':
          reconstructed = reconstructOpenAiChat(jsonEvents);
          break;
        case 'openaiResponses':
          reconstructed = reconstructOpenAiResponses(jsonEvents);
          break;
        case 'geminiNative':
          reconstructed = reconstructGeminiResponse(jsonEvents);
          break;
      }
      // Fallback: if protocol mismatch or custom relay returned a single JSON payload inside SSE
      if (!reconstructed) {
        reconstructed =
          reconstructAnthropicMessage(jsonEvents) ??
          reconstructOpenAiChat(jsonEvents) ??
          reconstructOpenAiResponses(jsonEvents) ??
          reconstructGeminiResponse(jsonEvents) ??
          (jsonEvents.length === 1
            ? jsonEvents[0]!
            : { events: jsonEvents });
      }
    }

    return {
      prettyJson: reconstructed ? JSON.stringify(reconstructed, null, 2) : null,
      isSseStream: true,
      sseEventCount: frames.length,
      raw: rawBody,
    };
  }

  return {
    prettyJson: null,
    isSseStream: false,
    sseEventCount: 0,
    raw: rawBody,
  };
}
