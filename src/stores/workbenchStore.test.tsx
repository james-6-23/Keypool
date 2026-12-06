import { describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  WorkbenchProvider,
  createWorkbenchStore,
  useWorkbench,
  useWorkbenchActions,
} from './workbenchStore';

describe('workbench store subscriptions', () => {
  it('only re-renders a consumer when the fields it picked change', () => {
    const store = createWorkbenchStore();
    const renders = { screen: 0, actions: 0 };

    function ScreenConsumer() {
      const wb = useWorkbench('screen');
      renders.screen += 1;
      return <div data-testid="screen">{wb.screen}</div>;
    }
    function ActionsOnly() {
      useWorkbenchActions();
      renders.actions += 1;
      return null;
    }
    const wrap = (children: ReactNode) => (
      <WorkbenchProvider store={store}>{children}</WorkbenchProvider>
    );
    render(
      wrap(
        <>
          <ScreenConsumer />
          <ActionsOnly />
        </>,
      ),
    );
    const base = { ...renders };

    // Probe ticks and filter keystrokes must not touch these consumers.
    act(() => {
      for (let i = 0; i < 5; i += 1) {
        store.actions.setLabStatus({
          hasSession: true,
          isProbing: true,
          progress: { completed: i, total: 5 },
        });
        store.actions.setKeysFilter((prev) => ({ ...prev, search: `q${i}` }));
      }
    });
    expect(renders).toEqual(base);

    act(() => store.actions.navigate('logs'));
    expect(screen.getByTestId('screen')).toHaveTextContent('logs');
    expect(renders.screen).toBe(base.screen + 1);
    expect(renders.actions).toBe(base.actions);
  });

  it('keeps actions referentially stable and blocks navigation behind a dirty guard', () => {
    const store = createWorkbenchStore();
    const first = store.actions;
    const unregister = store.actions.registerDirtyGuard(() => true);

    store.actions.navigate('keys');
    expect(store.getState().screen).toBe('dashboard');
    expect(store.getState().unsavedPrompt?.target).toBe('keys');

    store.getState().unsavedPrompt!.onConfirm();
    expect(store.getState().screen).toBe('keys');
    expect(store.getState().unsavedPrompt).toBeNull();
    expect(store.actions).toBe(first);
    unregister();
  });
});
