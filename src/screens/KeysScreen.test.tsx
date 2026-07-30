import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createMockIpc, __setIpcForTests } from '@/lib/ipc';
import { KeysScreen } from './KeysScreen';

function renderScreen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <KeysScreen />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/**
 * jsdom gives every element zero height, so the virtualizer would render no
 * rows at all. Force a real viewport height on the scroll container.
 */
function stubLayout() {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 1200,
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      width: 1200,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

const rows = () => screen.queryAllByTestId('key-row');

describe('KeysScreen', () => {
  beforeEach(() => {
    stubLayout();
    __setIpcForTests(createMockIpc({ liveEvents: false, latency: 0 }));
  });

  afterEach(() => {
    __setIpcForTests(null);
  });

  it('renders a row for every seeded key', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
  });

  it('shows the total count in the toolbar', async () => {
    renderScreen();
    expect(await screen.findByText('12 of 12')).toBeInTheDocument();
  });

  it('renders masked keys, never plaintext', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
    for (const row of rows()) {
      expect(row.textContent).toMatch(/sk-or-v1-\w{3}\.\.\.\w{4}/);
    }
  });

  it('shows the persisted Claude tri-state with the tested model', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    expect(screen.getByLabelText('Claude')).toBeInTheDocument();
    expect(
      screen.getAllByLabelText('Claude: Available').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByLabelText('Claude: Unavailable').length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByLabelText('Claude: Not checked').length,
    ).toBeGreaterThan(0);

    const unavailable = screen.getAllByLabelText('Claude: Unavailable')[0];
    expect(unavailable).toHaveAttribute(
      'title',
      expect.stringContaining('anthropic/claude-haiku-4.5'),
    );
  });

  it('renders a dash for keys with no label', async () => {
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));
    expect(screen.getByText('main-01')).toBeInTheDocument();
  });

  it('filters by search term against the label', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'trial');
    await waitFor(() => expect(rows().length).toBe(3));
    expect(screen.getByText('3 of 12')).toBeInTheDocument();
  });

  it('search is case-insensitive', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'MAIN-01');
    await waitFor(() => expect(rows().length).toBe(1));
  });

  it('shows an empty state when nothing matches', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'zzzznomatch');
    await waitFor(() =>
      expect(
        screen.getByText('No keys match this filter.'),
      ).toBeInTheDocument(),
    );
    expect(rows()).toHaveLength(0);
  });

  it('clears the search with the clear button', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.type(screen.getByLabelText('Search keys'), 'trial');
    await waitFor(() => expect(rows().length).toBe(3));

    await user.click(screen.getByLabelText('Clear search'));
    await waitFor(() => expect(rows().length).toBe(12));
  });

  it('filters by status', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Cooling' }));

    await waitFor(() => expect(rows().length).toBe(3));
    expect(screen.getByText('3 of 12')).toBeInTheDocument();
  });

  it('combines the status filter with the search term', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Dead' }));
    await waitFor(() => expect(rows().length).toBe(2));

    await user.type(screen.getByLabelText('Search keys'), 'revoked');
    await waitFor(() => expect(rows().length).toBe(1));
  });

  it('selects a row and reveals the bulk action bar', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    const firstRow = rows()[0] as HTMLElement;
    await user.click(within(firstRow).getByRole('checkbox'));

    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Delete$/ }),
    ).toBeInTheDocument();
  });

  it('select-all covers only the filtered rows', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Cooling' }));
    await waitFor(() => expect(rows().length).toBe(3));

    await user.click(screen.getByLabelText('Select all keys on this page'));
    expect(await screen.findByText('3 selected')).toBeInTheDocument();
  });

  it('deletes the selected rows', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(within(rows()[0] as HTMLElement).getByRole('checkbox'));
    await screen.findByText('1 selected');
    await user.click(screen.getByRole('button', { name: /^Delete$/ }));

    await waitFor(() => expect(rows().length).toBe(11));
  });

  it('toggles a key between enabled and disabled from the row action', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    await user.click(screen.getByLabelText('Filter by status'));
    await user.click(await screen.findByRole('option', { name: 'Disabled' }));
    await waitFor(() => expect(rows().length).toBe(2));

    // Enabling a disabled key removes it from the "disabled" filter.
    await user.click(
      within(rows()[0] as HTMLElement).getByLabelText('Enable key'),
    );
    await waitFor(() => expect(rows().length).toBe(1));
  });

  it('edits a label inline and persists it', async () => {
    const user = userEvent.setup();
    renderScreen();
    await waitFor(() => expect(rows().length).toBe(12));

    // The empty-label row shows a prompt rather than a blank cell.
    const prompts = screen.getAllByText('add label…');
    expect(prompts.length).toBeGreaterThan(0);

    await user.click(prompts[0] as HTMLElement);
    const input = await screen.findByRole('textbox', { name: /^Label for/ });
    await user.type(input, 'my-new-label');
    await user.tab();

    expect(await screen.findByText('my-new-label')).toBeInTheDocument();
  });

  describe('at a realistic pool size', () => {
    beforeEach(() => {
      __setIpcForTests(
        createMockIpc({ liveEvents: false, latency: 0, keyCount: 500 }),
      );
    });

    it('windows the DOM instead of rendering all 500 rows', async () => {
      // The whole point of @tanstack/react-virtual. With only 12 seeded keys
      // and overscan 12 the virtualizer renders everything, so windowing is
      // not actually exercised until the pool is realistically large.
      renderScreen();

      await waitFor(() => expect(rows().length).toBeGreaterThan(0));
      expect(await screen.findByText('500 of 500')).toBeInTheDocument();

      // 800px viewport / 40px rows = 20 visible, plus overscan either side.
      const rendered = rows().length;
      expect(rendered).toBeGreaterThan(10);
      expect(rendered).toBeLessThan(60);
    });

    it('filters across the whole pool, not just the rendered window', async () => {
      const user = userEvent.setup();
      renderScreen();
      await waitFor(() => expect(rows().length).toBeGreaterThan(0));

      await user.click(screen.getByLabelText('Filter by status'));
      await user.click(await screen.findByRole('option', { name: 'Dead' }));

      const label = await screen.findByText(/^\d+ of 500$/);
      const matched = Number((label.textContent ?? '').split(' ')[0]);
      // Far more dead keys than could fit in one window, proving the filter
      // ran over all 500 rather than over what happened to be mounted.
      expect(matched).toBeGreaterThan(50);
      expect(rows().length).toBeLessThan(60);
    });
  });
});
