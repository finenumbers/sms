export interface AutoRefreshOptions {
  /** Async refresh callback. `isBackground` is true for automatic ticks/visibility wakeups. */
  task: (isBackground: boolean) => Promise<void> | void;
  /** Polling interval when active/pending items exist (e.g. queued/sent/held/processing). */
  fastIntervalMs: number;
  /** Polling interval when all items are in settled/idle state. */
  idleIntervalMs: number;
  /** Returns true when fast polling should be used. Defaults to false (always idle interval). */
  isHot?: () => boolean;
  /** Optional predicate to check whether this panel/view is currently active/visible. */
  isActive?: () => boolean;
  /** Optional element whose `hidden` attribute transitions trigger an immediate wakeup refresh. */
  watchVisibilityEl?: HTMLElement | null;
  /** Optional backoff cap on consecutive background failures (ms). Defaults to 30000. */
  maxErrorBackoffMs?: number;
  /** Minimum gap between visibility-change immediate refreshes (ms). Defaults to 1500. */
  wakeupCooldownMs?: number;
}

export interface AutoRefreshController {
  /** Start scheduling automatic background ticks (does not run immediately unless `runNow` is true). */
  start: (runNow?: boolean) => void;
  /** Run an immediate refresh (optionally as foreground/manual) and reset the timer. */
  triggerNow: (isBackground?: boolean) => Promise<void>;
  /** Notify the controller that hot/idle state may have changed so it can reschedule sooner. */
  reschedule: () => void;
  /** Permanently stop timers and disconnect listeners (call on unmount). */
  stop: () => void;
}

/**
 * Adaptive, visibility-aware auto-refresh scheduler:
 * - Uses recursive setTimeout (never overlaps slow requests).
 * - Switches automatically between fastIntervalMs (hot/pending data) and idleIntervalMs (settled data).
 * - Pauses when browser tab is hidden or watched tabpanel is hidden, and refreshes immediately on return.
 * - Applies bounded backoff on transient network errors without piling up requests.
 */
export function createAutoRefresh(options: AutoRefreshOptions): AutoRefreshController {
  const {
    task,
    fastIntervalMs,
    idleIntervalMs,
    isHot,
    isActive,
    watchVisibilityEl,
    maxErrorBackoffMs = 30_000,
    wakeupCooldownMs = 1_500,
  } = options;

  let stopped = false;
  let started = false;
  let inFlight = false;
  let pendingManual = false;
  let timerId: number | null = null;
  let consecutiveErrors = 0;
  let lastRunFinishedAt = 0;
  let wasElHidden = watchVisibilityEl ? watchVisibilityEl.hidden : false;

  const canRunNow = (): boolean => {
    if (stopped) return false;
    if (document.visibilityState !== 'visible') return false;
    if (watchVisibilityEl && watchVisibilityEl.hidden) return false;
    if (isActive && !isActive()) return false;
    return true;
  };

  const clearTimer = (): void => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
  };

  const computeDelay = (): number => {
    const base = isHot && isHot() ? fastIntervalMs : idleIntervalMs;
    if (consecutiveErrors <= 0) return base;
    const backedOff = base * Math.min(4, 2 ** consecutiveErrors);
    return Math.min(maxErrorBackoffMs, Math.max(base, backedOff));
  };

  const scheduleNext = (): void => {
    clearTimer();
    if (stopped || !started) return;
    if (!canRunNow()) return;

    const delay = computeDelay();
    timerId = window.setTimeout(() => {
      timerId = null;
      void execute(true);
    }, delay);
  };

  const execute = async (isBackground: boolean): Promise<void> => {
    if (stopped) return;
    if (isBackground && !canRunNow()) return;
    if (inFlight) {
      if (!isBackground) {
        pendingManual = true;
      }
      return;
    }

    clearTimer();
    inFlight = true;
    try {
      await task(isBackground);
      consecutiveErrors = 0;
    } catch {
      if (isBackground) {
        consecutiveErrors += 1;
      }
    } finally {
      inFlight = false;
      lastRunFinishedAt = Date.now();
      if (!stopped && pendingManual) {
        pendingManual = false;
        void execute(false);
      } else if (!stopped && started) {
        scheduleNext();
      }
    }
  };

  const handleWakeup = (): void => {
    if (stopped || !started) return;
    if (!canRunNow()) {
      clearTimer();
      return;
    }
    const elapsed = Date.now() - lastRunFinishedAt;
    if (elapsed >= wakeupCooldownMs && !inFlight) {
      void execute(true);
    } else {
      scheduleNext();
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      handleWakeup();
    } else {
      clearTimer();
    }
  };

  const onOnline = () => {
    consecutiveErrors = 0;
    handleWakeup();
  };

  let observer: MutationObserver | null = null;
  if (watchVisibilityEl) {
    observer = new MutationObserver(() => {
      const nowHidden = watchVisibilityEl.hidden;
      if (wasElHidden && !nowHidden) {
        wasElHidden = false;
        handleWakeup();
      } else if (!wasElHidden && nowHidden) {
        wasElHidden = true;
        clearTimer();
      }
    });
    observer.observe(watchVisibilityEl, {
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);

  return {
    start(runNow = false) {
      if (stopped) return;
      started = true;
      if (runNow) {
        void execute(false);
      } else {
        // Prevent an immediate duplicate wakeup right after initial foreground load
        if (lastRunFinishedAt === 0 && canRunNow()) {
          lastRunFinishedAt = Date.now();
        }
        scheduleNext();
      }
    },
    async triggerNow(isBackground = false) {
      if (stopped) return;
      await execute(isBackground);
    },
    reschedule() {
      if (!stopped && started && !inFlight) {
        scheduleNext();
      }
    },
    stop() {
      stopped = true;
      started = false;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      observer?.disconnect();
      observer = null;
    },
  };
}
