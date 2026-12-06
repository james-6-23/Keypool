import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UpdateDialog } from './UpdateDialog';
import {
  __setUpdaterAdapterForTests,
  UpdaterProvider,
  useUpdater,
  type UpdaterAdapter,
} from '@/hooks/useUpdater';
import { setLanguage } from '@/lib/i18n';

function TriggerHarness() {
  const { checkForUpdates } = useUpdater();
  return (
    <>
      <button
        type="button"
        onClick={() => void checkForUpdates({ silent: false })}
      >
        Trigger Check
      </button>
      <UpdateDialog />
    </>
  );
}

describe('UpdateDialog and useUpdater', () => {
  beforeEach(() => {
    localStorage.clear();
    setLanguage('en');
  });

  afterEach(() => {
    __setUpdaterAdapterForTests(null);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('shows categorized changelog and downloads + relaunches on confirm', async () => {
    const user = userEvent.setup();
    const relaunch = vi.fn().mockResolvedValue(undefined);
    const downloadAndInstall = vi.fn(async (onProgress, onInstalling) => {
      onProgress({ downloaded: 5_000_000, total: 10_000_000 });
      onInstalling();
    });

    const adapter: UpdaterAdapter = {
      getCurrentVersion: async () => '0.2.3',
      check: async () => ({
        info: {
          version: '0.3.0',
          currentVersion: '0.2.3',
          date: '2026-12-06T14:30:00Z',
          body: [
            '### ✨ New Features',
            '- **updater**: In-app signed auto-update (`abc1234`)',
            '',
            '### 🐛 Bug Fixes',
            '- Fixed popover corner clipping',
          ].join('\n'),
        },
        downloadAndInstall,
      }),
      relaunch,
    };
    __setUpdaterAdapterForTests(adapter);

    render(
      <UpdaterProvider>
        <TriggerHarness />
      </UpdaterProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Trigger Check' }));

    expect(await screen.findByText('Update Available')).toBeInTheDocument();
    expect(screen.getByText('v0.2.3')).toBeInTheDocument();
    expect(screen.getAllByText('v0.3.0').length).toBeGreaterThan(0);
    expect(screen.getByText('✨ New Features')).toBeInTheDocument();
    expect(screen.getByText(/In-app signed auto-update/)).toBeInTheDocument();
    expect(screen.getByText('abc1234')).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: 'Update & Relaunch' }),
    );

    await waitFor(() => {
      expect(downloadAndInstall).toHaveBeenCalledTimes(1);
      expect(relaunch).toHaveBeenCalledTimes(1);
    });
  });

  it('persists skipped version and closes the dialog', async () => {
    const user = userEvent.setup();
    __setUpdaterAdapterForTests({
      getCurrentVersion: async () => '0.2.3',
      check: async () => ({
        info: {
          version: '0.3.0',
          currentVersion: '0.2.3',
          date: null,
          body: '### Notes\n- Minor update',
        },
        downloadAndInstall: async () => {},
      }),
      relaunch: async () => {},
    });

    render(
      <UpdaterProvider>
        <TriggerHarness />
      </UpdaterProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Trigger Check' }));
    await screen.findByText('Update Available');

    await user.click(
      screen.getByRole('button', { name: 'Skip this version' }),
    );

    expect(localStorage.getItem('keypool:skipped-update-version')).toBe('0.3.0');
    await waitFor(() => {
      expect(screen.queryByText('Update Available')).not.toBeInTheDocument();
    });
  });
});
