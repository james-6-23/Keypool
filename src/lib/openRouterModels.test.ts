import { describe, expect, it } from 'vitest';
import { filterClaudeModels } from './openRouterModels';

describe('filterClaudeModels', () => {
  it('keeps regular Claude ids in API order and removes duplicates', () => {
    expect(
      filterClaudeModels([
        { id: 'openai/gpt-4o', name: 'GPT-4o' },
        {
          id: 'anthropic/claude-haiku-4.5',
          name: 'Claude Haiku 4.5',
        },
        {
          id: 'anthropic/claude-sonnet-4',
          name: 'Claude Sonnet 4',
        },
        {
          id: 'anthropic/claude-haiku-4.5',
          name: 'Duplicate',
        },
      ]).map((model) => model.id),
    ).toEqual(['anthropic/claude-haiku-4.5', 'anthropic/claude-sonnet-4']);
  });

  it('excludes non-Claude ids and non-interactive variants', () => {
    expect(
      filterClaudeModels([
        {
          id: 'anthropic/claude-sonnet-4:batch',
          name: 'Claude Sonnet 4 Batch',
        },
        { id: 'anthropic/claude-', name: 'Missing model name' },
        { id: 'anthropic/not-claude', name: 'Near match' },
        { id: 'google/gemini-2.5-pro', name: 'Gemini' },
      ]),
    ).toEqual([]);
  });
});
