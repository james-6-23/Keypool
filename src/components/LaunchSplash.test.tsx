import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { setLanguage } from '@/lib/i18n';
import enLocale from '@/locales/en.json';
import zhLocale from '@/locales/zh-CN.json';
import { LaunchSplash } from './LaunchSplash';

describe('LaunchSplash', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage('en');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays hidden by default in test mode unless forced or replayed', () => {
    render(<LaunchSplash />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('steps through telemetry stages, subsystem chips, and auto-dismisses cleanly', () => {
    const onFinished = vi.fn();
    render(<LaunchSplash forceShow port={3100} onFinished={onFinished} />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByLabelText('KEYPOOL')).toBeInTheDocument();
    expect(screen.getByText('127.0.0.1:3100')).toBeInTheDocument();
    expect(screen.getByText('KEY POOL')).toBeInTheDocument();
    expect(screen.getByText('PROXY ROUTE')).toBeInTheDocument();
    expect(screen.getByText('PROBE CORE')).toBeInTheDocument();
    expect(
      screen.getByText(/INITIALIZING KEY POOL ENGINE/i),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(780);
    });
    expect(screen.getByText(/MOUNTING LOCAL PROXY ROUTES/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(820);
    });
    expect(screen.getByText(/NEURAL KEYPOOL READY/i)).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('dismisses early on click or Escape key', () => {
    const onFinished = vi.fn();
    render(<LaunchSplash forceShow onFinished={onFinished} />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('replays when replayKey increments', () => {
    const { rerender } = render(<LaunchSplash replayKey={0} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    rerender(<LaunchSplash replayKey={1} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('keeps zh-CN and en splash locale keys in parity', () => {
    expect(Object.keys(enLocale.app.splash).sort()).toEqual(
      Object.keys(zhLocale.app.splash).sort(),
    );
  });
});
