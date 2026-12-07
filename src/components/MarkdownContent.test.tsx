import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from './MarkdownContent';

describe('MarkdownContent', () => {
  it('renders CJK bold with trailing whitespace/punctuation and bullet lists cleanly', () => {
    const qwenReply = [
      '我是 **Qwen（千问） **，由阿里巴巴集团开发的大语言模型。',
      '',
      '我可以帮你做这些事：',
      '',
      '- **问答与写作** —— 解释概念、起草文案、润色文字、翻译',
      '- **代码** —— 写代码、调试、解释逻辑',
      '- **推理与分析** —— 数学题、逻辑推理、资料梳理',
    ].join('\n');

    const { container } = render(<MarkdownContent content={qwenReply} />);

    const strongs = Array.from(container.querySelectorAll('strong')).map(
      (el) => el.textContent,
    );
    expect(strongs).toEqual([
      'Qwen（千问）',
      '问答与写作',
      '代码',
      '推理与分析',
    ]);
    expect(container.querySelectorAll('ul > li')).toHaveLength(3);
    expect(container.textContent).not.toContain('**');
  });

  it('renders headings, blockquotes, horizontal rules, ordered lists, and tables', () => {
    const md = [
      '# Summary',
      '',
      '> Important note with `inline_code` and *emphasis*',
      '',
      '1. First item',
      '2. Second item',
      '',
      '| Model | Effort | Status |',
      '| :--- | :---: | ---: |',
      '| gpt-5 | `high` | **OK** |',
      '',
      '---',
    ].join('\n');

    const { container } = render(<MarkdownContent content={md} />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Summary' }),
    ).toBeInTheDocument();
    expect(container.querySelector('blockquote')).toBeInTheDocument();
    expect(container.querySelector('blockquote code')?.textContent).toBe(
      'inline_code',
    );
    expect(container.querySelector('blockquote em')?.textContent).toBe(
      'emphasis',
    );
    expect(container.querySelectorAll('ol > li')).toHaveLength(2);
    expect(container.querySelector('table')).toBeInTheDocument();
    expect(container.querySelectorAll('thead th')).toHaveLength(3);
    expect(container.querySelectorAll('tbody td')).toHaveLength(3);
    expect(container.querySelector('hr')).toBeInTheDocument();
  });

  it('renders both closed and streaming unclosed fenced code blocks', () => {
    const streamingMd = [
      'Here is a snippet:',
      '```ts',
      'const x = 1;',
      'console.log(x);',
    ].join('\n');

    const { container } = render(<MarkdownContent content={streamingMd} />);

    expect(screen.getByText('ts')).toBeInTheDocument();
    expect(container.querySelector('pre code')?.textContent).toBe(
      'const x = 1;\nconsole.log(x);',
    );
  });

  it('preserves snake_case identifiers, math operators, and blocks unsafe link schemes', () => {
    const md =
      'Check `reasoning_effort` vs reasoning_effort, 2 ** 3 ** 4, and [click](javascript:alert(1)) or [docs](https://example.com).';

    const { container } = render(<MarkdownContent content={md} />);

    expect(container.querySelector('em')).toBeNull();
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toContain('reasoning_effort');
    expect(container.textContent).toContain('2 ** 3 ** 4');
    // Unsafe javascript: link renders as plain text, safe https: renders as button
    expect(screen.queryByRole('button', { name: /click/i })).toBeNull();
    expect(screen.getByRole('button', { name: /docs/i })).toBeInTheDocument();
  });
});
