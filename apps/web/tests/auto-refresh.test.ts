// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutoRefresh } from '../src/lib/auto-refresh';

describe('createAutoRefresh scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('switches between fast and idle intervals based on isHot and stops cleanly', async () => {
    let hot = true;
    const task = vi.fn().mockResolvedValue(undefined);
    const ctrl = createAutoRefresh({
      task,
      fastIntervalMs: 1_000,
      idleIntervalMs: 5_000,
      isHot: () => hot,
    });

    ctrl.start(false);
    expect(task).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).toHaveBeenCalledTimes(1);
    expect(task).toHaveBeenLastCalledWith(true);

    hot = false;
    ctrl.reschedule();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(task).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(task).toHaveBeenCalledTimes(2);

    ctrl.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('applies bounded exponential backoff on background errors and resets on success', async () => {
    let fail = true;
    const task = vi.fn().mockImplementation(async () => {
      if (fail) throw new Error('network error');
    });

    const ctrl = createAutoRefresh({
      task,
      fastIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      maxErrorBackoffMs: 4_000,
    });

    ctrl.start(false);
    // First failure at 1s -> backoff = 1000 * 2^1 = 2000ms
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(task).toHaveBeenCalledTimes(1);

    // Fires at +2s -> second failure -> backoff = 4000ms
    await vi.advanceTimersByTimeAsync(500);
    expect(task).toHaveBeenCalledTimes(2);

    fail = false;
    await vi.advanceTimersByTimeAsync(3_500);
    expect(task).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(task).toHaveBeenCalledTimes(3);

    // Back to normal 1s interval after success
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).toHaveBeenCalledTimes(4);

    ctrl.stop();
  });

  it('pauses when watchVisibilityEl is hidden and wakes up immediately when shown', async () => {
    document.body.innerHTML = `<div id="panel" hidden></div>`;
    const panel = document.getElementById('panel')!;
    const task = vi.fn().mockResolvedValue(undefined);

    const ctrl = createAutoRefresh({
      task,
      fastIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      watchVisibilityEl: panel,
      wakeupCooldownMs: 500,
    });

    ctrl.start(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(task).toHaveBeenCalledTimes(0);

    // Unhide panel -> MutationObserver triggers immediate wakeup
    panel.hidden = false;
    await Promise.resolve();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(1);

    // Hide again -> timer cleared
    panel.hidden = true;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(task).toHaveBeenCalledTimes(1);

    ctrl.stop();
  });

  it('queues a pending manual trigger when a background run is already in flight', async () => {
    let resolveFirst!: () => void;
    let calls = 0;
    const task = vi.fn().mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    const ctrl = createAutoRefresh({
      task,
      fastIntervalMs: 1_000,
      idleIntervalMs: 1_000,
    });

    ctrl.start(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(task).toHaveBeenCalledTimes(1);
    expect(task).toHaveBeenNthCalledWith(1, true);

    // Trigger manual refresh while first background call is still pending
    await ctrl.triggerNow(false);
    expect(task).toHaveBeenCalledTimes(1);

    // Resolve first call -> queued manual call runs immediately with isBackground = false
    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(2);
    expect(task).toHaveBeenNthCalledWith(2, false);

    ctrl.stop();
  });

  it('does not trigger a duplicate immediate wakeup right after start(false) when visible (L5)', async () => {
    const task = vi.fn().mockResolvedValue(undefined);
    const ctrl = createAutoRefresh({
      task,
      fastIntervalMs: 5_000,
      idleIntervalMs: 5_000,
      wakeupCooldownMs: 1_500,
    });

    ctrl.start(false);
    // Visibility wakeup right after initial mount should respect cooldown
    await vi.advanceTimersByTimeAsync(200);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(task).toHaveBeenCalledTimes(0);

    // After cooldown passes, visibility wakeup runs immediately
    await vi.advanceTimersByTimeAsync(1_400);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(task).toHaveBeenCalledTimes(1);

    ctrl.stop();
  });
});
