import { describe, expect, it } from 'vitest';
import { formatResponsePayload, prettyFormatJson } from './exchangeFormat';

describe('exchangeFormat', () => {
  it('pretty-prints direct JSON payloads', () => {
    const out = formatResponsePayload(
      '{"id":"msg_1","model":"claude-opus-5-5","content":[{"type":"text","text":"hi"}]}',
      'anthropicMessages',
    );
    expect(out.isSseStream).toBe(false);
    expect(out.prettyJson).toContain('"model": "claude-opus-5-5"');
    expect(prettyFormatJson('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  it('reconstructs Anthropic SSE streams including thinking & signature blocks', () => {
    const rawSse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_011ChmJKzy1Dq7PTSANc7eSz","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"usage":{"input_tokens":14,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"CAQSggcKEAgU"}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello from Claude"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
    ].join('\n');

    const out = formatResponsePayload(rawSse, 'anthropicMessages');
    expect(out.isSseStream).toBe(true);
    expect(out.sseEventCount).toBe(7);
    expect(out.prettyJson).not.toBeNull();
    const parsed = JSON.parse(out.prettyJson!);
    expect(parsed.id).toBe('msg_011ChmJKzy1Dq7PTSANc7eSz');
    expect(parsed.model).toBe('claude-opus-5-5');
    expect(parsed.content[0]).toEqual({
      type: 'thinking',
      thinking: '',
      signature: 'CAQSggcKEAgU',
    });
    expect(parsed.content[1]).toEqual({
      type: 'text',
      text: 'Hello from Claude',
    });
    expect(parsed.stop_reason).toBe('end_turn');
    expect(parsed.usage).toEqual({ input_tokens: 14, output_tokens: 12 });
    expect(out.raw).toBe(rawSse);
  });

  it('reconstructs OpenAI Chat SSE chunks into a chat.completion object', () => {
    const rawSse = [
      'data: {"id":"chatcmpl-1","model":"gpt-5","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi "},"finish_reason":null}]}',
      '',
      'data: {"id":"chatcmpl-1","model":"gpt-5","choices":[{"index":0,"delta":{"content":"there"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
      '',
      'data: [DONE]',
    ].join('\n');

    const out = formatResponsePayload(rawSse, 'openaiChat');
    expect(out.isSseStream).toBe(true);
    const parsed = JSON.parse(out.prettyJson!);
    expect(parsed.object).toBe('chat.completion');
    expect(parsed.model).toBe('gpt-5');
    expect(parsed.choices[0].message.content).toBe('Hi there');
    expect(parsed.usage.total_tokens).toBe(7);
  });
});
