import type { PaginatedResponse } from '@finenumbers/shared';

let scrollHelpersInitialized = false;

/**
 * Initializes global window-scroll UX once per document:
 * 1. Keeps CSS variable `--fn-sticky-top` synchronized with the sticky top chrome height
 *    so sticky table headers sit flush below the topbar (including impersonation banner).
 * 2. Renders a floating "↑ Наверх" button when scrolled down the page.
 */
export function initWindowScrollHelpers(): void {
  if (scrollHelpersInitialized) return;
  scrollHelpersInitialized = true;

  const updateStickyOffset = () => {
    const chrome =
      document.querySelector<HTMLElement>('.fn-top-chrome') ??
      document.querySelector<HTMLElement>('header[data-topnav]');
    const height = chrome ? Math.ceil(chrome.getBoundingClientRect().height) : 64;
    document.documentElement.style.setProperty('--fn-sticky-top', `${Math.max(0, height)}px`);
  };

  updateStickyOffset();

  const chromeEl =
    document.querySelector<HTMLElement>('.fn-top-chrome') ??
    document.querySelector<HTMLElement>('header[data-topnav]');

  if (chromeEl && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(updateStickyOffset);
    ro.observe(chromeEl);
  }
  window.addEventListener('resize', updateStickyOffset, { passive: true });

  // Floating scroll-to-top button
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fn-scroll-top-btn';
  btn.textContent = '↑ Наверх';
  btn.setAttribute('aria-label', 'Прокрутить страницу наверх');
  btn.hidden = true;
  document.body.appendChild(btn);

  const syncScrollTopBtn = () => {
    btn.hidden = window.scrollY < 480;
  };
  window.addEventListener('scroll', syncScrollTopBtn, { passive: true });
  syncScrollTopBtn();

  btn.addEventListener('click', () => {
    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: prefersReduced ? 'auto' : 'smooth' });
  });
}

/**
 * Enables viewport-sticky table headers on a `.fn-table-wrap` whenever the table does NOT
 * require horizontal scrolling, and automatically falls back to `overflow-x: auto` when narrow.
 */
export function attachStickyTableHeader(tableWrap: HTMLElement): () => void {
  const table = tableWrap.querySelector<HTMLTableElement>('table');
  if (!table) return () => {};

  const sync = () => {
    // Temporarily measure whether content fits without horizontal overflow
    const hadSticky = tableWrap.classList.contains('fn-table-wrap--sticky');
    if (hadSticky) {
      tableWrap.classList.remove('fn-table-wrap--sticky');
    }
    const overflowsX = table.scrollWidth > tableWrap.clientWidth + 1;
    tableWrap.classList.toggle('fn-table-wrap--sticky', !overflowsX);
  };

  let rafId: number | null = null;
  const scheduleSync = () => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      sync();
    });
  };

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(scheduleSync);
    ro.observe(tableWrap);
    ro.observe(table);
  }
  window.addEventListener('resize', scheduleSync, { passive: true });
  scheduleSync();

  return () => {
    if (rafId !== null) window.cancelAnimationFrame(rafId);
    ro?.disconnect();
    window.removeEventListener('resize', scheduleSync);
    tableWrap.classList.remove('fn-table-wrap--sticky');
  };
}

function isElementEffectivelyHidden(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  if (!el.isConnected) return true;
  if (el.hidden) return true;
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hidden) return true;
    cur = cur.parentElement;
  }
  return false;
}

export interface CursorInfiniteTableOptions<T> {
  tbody: HTMLElement;
  tableWrap: HTMLElement;
  colSpan: number;
  pageSize?: number;
  maxLiveWindowRows?: number;
  visibilityEl?: HTMLElement | null;
  emptyText: string;
  errorText: string;
  loadingText?: string;
  getId: (item: T) => string;
  getItemSignature?: (item: T) => unknown;
  fetchPage: (params: { cursor: string | null; limit: number }) => Promise<PaginatedResponse<T>>;
  renderRow: (item: T, index: number) => string;
  onAfterRender?: (items: T[], tbody: HTMLElement) => void;
  onDataChanged?: (items: T[], isBackground: boolean) => void;
}

export interface CursorInfiniteTableController<T> {
  /** Load page 1 from scratch (used on mount, filter change, manual reset). */
  reset: (options?: { showLoading?: boolean }) => Promise<void>;
  /**
   * Smart refresh for auto-refresh polling or manual refresh button:
   * - Foreground (`isBackground = false`): reloads fresh head while keeping table responsive.
   * - Background (`isBackground = true`):
   *   - If near top & <= 150 loaded rows: silently refreshes loaded window without resetting scroll.
   *   - If scrolled deep or > 150 rows: updates existing visible head items in place and shows
   *     a non-intrusive "Появились новые записи" banner when new records arrive at the top.
   */
  refresh: (isBackground?: boolean) => Promise<boolean>;
  /** Load the next cursor page and append rows to tbody. */
  loadMore: () => Promise<void>;
  /** Returns all currently loaded items across all fetched pages. */
  getItems: () => T[];
  /** Returns only items inside the active background-refreshed window (safe for `isHot` polling). */
  getLiveItems: () => T[];
  /** Returns total server-reported count matching current filters. */
  getTotal: () => number;
  /** Returns true if initial load has succeeded at least once. */
  isInitialized: () => boolean;
  /** Clean up observers and injected DOM helpers. */
  destroy: () => void;
}

const LIVE_WINDOW_MAX_ROWS = 150;

export function createCursorInfiniteTable<T>(
  options: CursorInfiniteTableOptions<T>,
): CursorInfiniteTableController<T> {
  const {
    tbody,
    tableWrap,
    colSpan,
    pageSize = 30,
    maxLiveWindowRows: maxLiveWindowRowsOption = LIVE_WINDOW_MAX_ROWS,
    visibilityEl = null,
    emptyText,
    errorText,
    loadingText = 'Загрузка…',
    getId,
    getItemSignature,
    fetchPage,
    renderRow,
    onAfterRender,
    onDataChanged,
  } = options;

  const effectiveMaxLiveWindowRows = Math.max(pageSize, maxLiveWindowRowsOption);

  let items: T[] = [];
  let total = 0;
  let headBaselineTotal = 0;
  let nextCursor: string | null = null;
  let hasMore = false;
  let initialized = false;
  let isLoadingInitial = false;
  let isLoadingMore = false;
  let isRefreshing = false;
  let activeRefreshToken = 0;
  let loadMoreError = false;
  let pendingNewCount = 0;
  let generation = 0;
  let mutationSeq = 0;
  let lastWindowSig = '';
  let tbodyNeedsFullRender = false;
  let destroyed = false;

  // Inject "new items available" banner right before tableWrap
  const newItemsBar = document.createElement('div');
  newItemsBar.className = 'fn-new-items-bar';
  newItemsBar.hidden = true;
  newItemsBar.innerHTML = `
    <span class="fn-new-items-text"></span>
    <button type="button" class="fn-btn-yellow fn-btn-sm" data-new-items-apply>Показать новые</button>
  `;
  const newItemsText = newItemsBar.querySelector<HTMLElement>('.fn-new-items-text')!;
  const newItemsApplyBtn = newItemsBar.querySelector<HTMLButtonElement>('[data-new-items-apply]')!;
  tableWrap.parentElement?.insertBefore(newItemsBar, tableWrap);

  // Inject footer + sentinel right after tableWrap
  const footerEl = document.createElement('div');
  footerEl.className = 'fn-infinite-footer';
  footerEl.hidden = true;

  const sentinelEl = document.createElement('div');
  sentinelEl.className = 'fn-infinite-sentinel';
  sentinelEl.setAttribute('aria-hidden', 'true');

  if (tableWrap.nextSibling) {
    tableWrap.parentElement?.insertBefore(footerEl, tableWrap.nextSibling);
    tableWrap.parentElement?.insertBefore(sentinelEl, footerEl.nextSibling);
  } else {
    tableWrap.parentElement?.appendChild(footerEl);
    tableWrap.parentElement?.appendChild(sentinelEl);
  }

  const detachSticky = attachStickyTableHeader(tableWrap);

  const serializeItemSig = (item: T): string =>
    JSON.stringify(getItemSignature ? getItemSignature(item) : item);

  const computeListSig = (list: T[], nextTotal: number, nextHasMore: boolean): string =>
    JSON.stringify({
      total: nextTotal,
      hasMore: nextHasMore,
      items: list.map((item) => (getItemSignature ? getItemSignature(item) : item)),
    });

  const patchRowsInPlace = (indices: number[]): boolean => {
    if (tbody.children.length !== items.length) return false;
    const scratch = document.createElement('tbody');
    for (const idx of indices) {
      const existingRow = tbody.children[idx];
      if (!existingRow) return false;
      scratch.innerHTML = renderRow(items[idx], idx);
      if (scratch.children.length !== 1) return false;
      existingRow.replaceWith(scratch.firstElementChild!);
    }
    return true;
  };

  const isNearTableTop = (): boolean => {
    const rect = tableWrap.getBoundingClientRect();
    return rect.top >= -180;
  };

  const renderNewItemsBar = () => {
    if (pendingNewCount > 0) {
      newItemsText.textContent = `Появились новые записи (+${pendingNewCount.toLocaleString('ru-RU')})`;
      newItemsBar.hidden = false;
    } else {
      newItemsBar.hidden = true;
    }
  };

  const renderFooter = () => {
    if (!initialized || items.length === 0) {
      footerEl.hidden = true;
      footerEl.innerHTML = '';
      return;
    }

    const shownStr = items.length.toLocaleString('ru-RU');
    const totalStr = Math.max(total, items.length).toLocaleString('ru-RU');

    if (isLoadingMore) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показано ${shownStr} из ${totalStr} · Загрузка…</span>
      `;
      return;
    }

    if (loadMoreError) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показано ${shownStr} из ${totalStr} · Не удалось загрузить следующую порцию</span>
        <button type="button" class="outline fn-btn-sm" data-infinite-retry>Повторить</button>
      `;
      return;
    }

    if (hasMore) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показано ${shownStr} из ${totalStr}</span>
        <button type="button" class="outline fn-btn-sm" data-infinite-more>Показать ещё</button>
      `;
      return;
    }

    if (items.length > pageSize) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показаны все ${shownStr} записей</span>
      `;
      return;
    }

    footerEl.hidden = true;
    footerEl.innerHTML = '';
  };

  const appendRowsHtml = (html: string) => {
    const scratch = document.createElement('tbody');
    scratch.innerHTML = html;
    tbody.append(...Array.from(scratch.children));
  };

  const renderAllRows = () => {
    tbodyNeedsFullRender = false;
    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${colSpan}" class="fn-empty-state">${emptyText}</td></tr>`;
    } else {
      tbody.innerHTML = items.map((item, idx) => renderRow(item, idx)).join('');
    }
    onAfterRender?.(items, tbody);
    renderFooter();
  };

  const isSentinelInRange = (): boolean => {
    if (destroyed || !initialized || !hasMore || isLoadingMore || isLoadingInitial || loadMoreError) {
      return false;
    }
    if (isElementEffectivelyHidden(visibilityEl ?? tableWrap)) return false;
    const rect = sentinelEl.getBoundingClientRect();
    return rect.top <= window.innerHeight + 320;
  };

  const checkAutoLoadMore = () => {
    if (isSentinelInRange()) {
      void loadMore();
    }
  };

  const loadMore = async (): Promise<void> => {
    if (destroyed || isLoadingInitial || isLoadingMore || !hasMore || !nextCursor) return;
    if (isElementEffectivelyHidden(visibilityEl ?? tableWrap)) return;

    const gen = generation;
    isLoadingMore = true;
    loadMoreError = false;
    renderFooter();

    try {
      const res = await fetchPage({ cursor: nextCursor, limit: pageSize });
      if (destroyed || gen !== generation) return;

      const existingIds = new Set(items.map(getId));
      const freshItems: T[] = [];
      for (const item of res.items) {
        const id = getId(item);
        if (!existingIds.has(id)) {
          existingIds.add(id);
          freshItems.push(item);
        }
      }

      const startIndex = items.length;
      if (freshItems.length > 0) {
        items = items.concat(freshItems);
        const rowsHtml = freshItems.map((item, offset) => renderRow(item, startIndex + offset)).join('');
        appendRowsHtml(rowsHtml);
      }

      total = Math.max(total, typeof res.total === 'number' ? res.total : 0, items.length);
      const serverHasMore = Boolean(res.hasMore && res.nextCursor);
      const prevCursor = nextCursor;
      // Guard against infinite loop if server returned a cursor with 0 new unique rows or identical cursor
      nextCursor =
        serverHasMore && freshItems.length > 0 && res.nextCursor !== prevCursor
          ? (res.nextCursor ?? null)
          : null;
      hasMore = Boolean(nextCursor);
      mutationSeq += 1;
      lastWindowSig = computeListSig(items, total, hasMore);

      isLoadingMore = false;
      onAfterRender?.(items, tbody);
      renderFooter();

      if (hasMore) {
        window.requestAnimationFrame(checkAutoLoadMore);
      }
    } catch (err) {
      if (destroyed || gen !== generation) return;
      console.error(err);
      isLoadingMore = false;
      loadMoreError = true;
      renderFooter();
    }
  };

  const reset = async (opts?: { showLoading?: boolean }): Promise<void> => {
    if (destroyed) return;
    const showLoading = opts?.showLoading ?? !initialized;
    const gen = ++generation;
    mutationSeq += 1;
    isLoadingInitial = true;
    isLoadingMore = false;
    loadMoreError = false;
    pendingNewCount = 0;
    renderNewItemsBar();

    if (showLoading) {
      lastWindowSig = '';
      tbodyNeedsFullRender = true;
      tbody.innerHTML = `<tr><td colspan="${colSpan}" class="fn-loading-state">${loadingText}</td></tr>`;
      footerEl.hidden = true;
    }

    try {
      const res = await fetchPage({ cursor: null, limit: pageSize });
      if (destroyed || gen !== generation) return;

      items = res.items;
      const initialTotal = typeof res.total === 'number' ? res.total : res.items.length;
      total = initialTotal;
      headBaselineTotal = initialTotal;
      const serverHasMore = Boolean(res.hasMore && res.nextCursor);
      nextCursor = serverHasMore ? (res.nextCursor ?? null) : null;
      hasMore = Boolean(nextCursor);
      initialized = true;
      isLoadingInitial = false;
      mutationSeq += 1;
      lastWindowSig = computeListSig(items, total, hasMore);

      renderAllRows();
      onDataChanged?.(items, false);

      if (hasMore) {
        window.requestAnimationFrame(checkAutoLoadMore);
      }
    } catch (err) {
      if (destroyed || gen !== generation) return;
      console.error(err);
      isLoadingInitial = false;
      if (showLoading || !initialized) {
        lastWindowSig = '';
        tbodyNeedsFullRender = true;
        tbody.innerHTML = `
          <tr>
            <td colspan="${colSpan}" class="fn-empty-state">
              <div class="fn-error-retry">
                <span>${errorText}</span>
                <button type="button" class="outline fn-btn-sm" data-infinite-reset-retry>Повторить</button>
              </div>
            </td>
          </tr>
        `;
        footerEl.hidden = true;
      }
      throw err;
    }
  };

  const refresh = async (isBackground = false): Promise<boolean> => {
    if (destroyed) return false;
    if (!initialized) {
      await reset({ showLoading: !isBackground });
      return true;
    }
    if (isLoadingInitial || isLoadingMore || isRefreshing) return false;

    if (!isBackground) {
      const prevSig = lastWindowSig;
      await reset({ showLoading: false });
      return lastWindowSig !== prevSig;
    }

    const gen = generation;
    const mut = mutationSeq;
    const refreshToken = ++activeRefreshToken;
    isRefreshing = true;

    try {
      const nearTop = isNearTableTop();
      const canRefreshFullWindow = nearTop && items.length <= effectiveMaxLiveWindowRows;

      if (canRefreshFullWindow) {
        const targetLimit = Math.min(effectiveMaxLiveWindowRows, Math.max(pageSize, items.length));
        const res = await fetchPage({ cursor: null, limit: targetLimit });
        if (destroyed || gen !== generation || mut !== mutationSeq || isLoadingMore) return false;

        const serverHasMore = Boolean(res.hasMore && res.nextCursor);
        const refreshedTotal = typeof res.total === 'number' ? res.total : total;
        const nextSig = computeListSig(res.items, refreshedTotal, serverHasMore);
        if (nextSig === lastWindowSig) {
          return false;
        }

        const prevItems = items;
        const sameOrderAndIds =
          prevItems.length > 0 &&
          res.items.length === prevItems.length &&
          res.items.every((item, idx) => getId(item) === getId(prevItems[idx]));

        const changedIndices: number[] = [];
        if (sameOrderAndIds) {
          for (let i = 0; i < res.items.length; i += 1) {
            if (serializeItemSig(res.items[i]) !== serializeItemSig(prevItems[i])) {
              changedIndices.push(i);
            }
          }
        }

        items = res.items;
        total = refreshedTotal;
        headBaselineTotal = refreshedTotal;
        nextCursor = serverHasMore ? (res.nextCursor ?? null) : null;
        hasMore = Boolean(nextCursor);
        pendingNewCount = 0;
        loadMoreError = false;
        lastWindowSig = nextSig;

        renderNewItemsBar();
        if (!tbodyNeedsFullRender && sameOrderAndIds && tbody.children.length === prevItems.length) {
          if (changedIndices.length === 0) {
            renderFooter();
          } else if (patchRowsInPlace(changedIndices)) {
            onAfterRender?.(items, tbody);
            renderFooter();
          } else {
            renderAllRows();
          }
        } else {
          renderAllRows();
        }
        onDataChanged?.(items, true);
        return true;
      }

      // Scrolled deep down or > effectiveMaxLiveWindowRows loaded:
      // Fetch only fresh page 1; update existing items in place without shifting scroll,
      // and show a non-intrusive sticky banner if brand-new records appeared at the top.
      const res = await fetchPage({ cursor: null, limit: pageSize });
      if (destroyed || gen !== generation || mut !== mutationSeq || isLoadingMore) return false;

      const existingIndex = new Map<string, number>();
      items.forEach((item, idx) => existingIndex.set(getId(item), idx));

      const changedIndices: number[] = [];
      let leadingNewCount = 0;
      let seenExisting = false;

      for (const fresh of res.items) {
        const id = getId(fresh);
        const idx = existingIndex.get(id);
        if (idx === undefined) {
          if (!seenExisting) {
            leadingNewCount += 1;
          }
        } else {
          seenExisting = true;
          const oldSig = serializeItemSig(items[idx]);
          const newSig = serializeItemSig(fresh);
          if (oldSig !== newSig) {
            items[idx] = fresh;
            changedIndices.push(idx);
          }
        }
      }

      const inPlaceChanged = changedIndices.length > 0;
      const hasServerTotal = typeof res.total === 'number';
      const headTotal = hasServerTotal ? (res.total as number) : headBaselineTotal;
      const freshHeadNewCount = seenExisting
        ? leadingNewCount
        : hasServerTotal && headBaselineTotal > 0 && headTotal <= headBaselineTotal
          ? 0
          : leadingNewCount;
      const totalDelta = Math.max(0, headTotal - headBaselineTotal);
      const nextPending = Math.max(freshHeadNewCount, totalDelta);

      if (hasServerTotal && freshHeadNewCount === 0 && headTotal < headBaselineTotal) {
        headBaselineTotal = headTotal;
      }

      let anythingChanged = inPlaceChanged;

      if (typeof res.total === 'number' && res.total > total) {
        total = res.total;
        anythingChanged = true;
      }

      if (nextPending !== pendingNewCount) {
        pendingNewCount = nextPending;
        renderNewItemsBar();
        anythingChanged = true;
      }

      if (inPlaceChanged) {
        lastWindowSig = computeListSig(items, total, hasMore);
        if (patchRowsInPlace(changedIndices)) {
          onAfterRender?.(items, tbody);
          renderFooter();
        } else {
          const savedScrollY = window.scrollY;
          renderAllRows();
          if (Math.abs(window.scrollY - savedScrollY) > 4) {
            window.scrollTo({ top: savedScrollY, behavior: 'auto' });
          }
        }
        onDataChanged?.(items, true);
      } else if (anythingChanged) {
        renderFooter();
      }

      return anythingChanged;
    } finally {
      if (refreshToken === activeRefreshToken) {
        isRefreshing = false;
      }
    }
  };

  // Click handlers on footer, error retry & new-items bar
  const onTbodyRetryClick = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-infinite-reset-retry]')) {
      void reset({ showLoading: true }).catch(() => {});
    }
  };
  tbody.addEventListener('click', onTbodyRetryClick);

  footerEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-infinite-more]') || target?.closest('[data-infinite-retry]')) {
      loadMoreError = false;
      void loadMore();
    }
  });

  newItemsApplyBtn.addEventListener('click', () => {
    pendingNewCount = 0;
    renderNewItemsBar();
    void reset({ showLoading: false })
      .then(() => {
        const top = tableWrap.getBoundingClientRect().top + window.scrollY - 88;
        window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      })
      .catch(() => {});
  });

  // IntersectionObserver + passive scroll fallback for window scrolling
  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      { root: null, rootMargin: '300px 0px' },
    );
    observer.observe(sentinelEl);
  }

  let scrollCheckRaf: number | null = null;
  const onWindowScroll = () => {
    if (!hasMore || isLoadingMore || loadMoreError) return;
    if (scrollCheckRaf !== null) return;
    scrollCheckRaf = window.requestAnimationFrame(() => {
      scrollCheckRaf = null;
      checkAutoLoadMore();
    });
  };
  window.addEventListener('scroll', onWindowScroll, { passive: true });

  return {
    reset,
    refresh,
    loadMore,
    getItems: () => items,
    getLiveItems: () =>
      isNearTableTop() && items.length <= effectiveMaxLiveWindowRows
        ? items
        : items.slice(0, pageSize),
    getTotal: () => total,
    isInitialized: () => initialized,
    destroy() {
      destroyed = true;
      generation += 1;
      mutationSeq += 1;
      activeRefreshToken += 1;
      isRefreshing = false;
      tbody.removeEventListener('click', onTbodyRetryClick);
      observer?.disconnect();
      observer = null;
      window.removeEventListener('scroll', onWindowScroll);
      if (scrollCheckRaf !== null) window.cancelAnimationFrame(scrollCheckRaf);
      detachSticky();
      newItemsBar.remove();
      footerEl.remove();
      sentinelEl.remove();
    },
  };
}

export interface ClientChunkedTableOptions<T> {
  tbody: HTMLElement;
  tableWrap: HTMLElement;
  colSpan: number;
  chunkSize?: number;
  emptyText: string;
  renderRow: (item: T, index: number) => string;
  onAfterRender?: (visibleItems: T[], allItems: T[], tbody: HTMLElement) => void;
}

export interface ClientChunkedTableController<T> {
  setItems: (items: T[], options?: { preserveRenderedCount?: boolean }) => void;
  getAllItems: () => T[];
  destroy: () => void;
}

/**
 * Window-scrolled infinite chunked renderer for client-side filtered directory tables
 * (e.g., Admin Numbers and Admin Clients) with sticky header & "Показать ещё" fallback.
 */
export function createClientChunkedTable<T>(
  options: ClientChunkedTableOptions<T>,
): ClientChunkedTableController<T> {
  const {
    tbody,
    tableWrap,
    colSpan,
    chunkSize = 50,
    emptyText,
    renderRow,
    onAfterRender,
  } = options;

  let allItems: T[] = [];
  let renderedCount = 0;
  let destroyed = false;

  const footerEl = document.createElement('div');
  footerEl.className = 'fn-infinite-footer';
  footerEl.hidden = true;

  const sentinelEl = document.createElement('div');
  sentinelEl.className = 'fn-infinite-sentinel';
  sentinelEl.setAttribute('aria-hidden', 'true');

  if (tableWrap.nextSibling) {
    tableWrap.parentElement?.insertBefore(footerEl, tableWrap.nextSibling);
    tableWrap.parentElement?.insertBefore(sentinelEl, footerEl.nextSibling);
  } else {
    tableWrap.parentElement?.appendChild(footerEl);
    tableWrap.parentElement?.appendChild(sentinelEl);
  }

  const detachSticky = attachStickyTableHeader(tableWrap);

  const renderFooter = () => {
    const total = allItems.length;
    if (total === 0) {
      footerEl.hidden = true;
      footerEl.innerHTML = '';
      return;
    }

    if (renderedCount < total) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показано ${renderedCount.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')}</span>
        <button type="button" class="outline fn-btn-sm" data-chunk-more>Показать ещё</button>
      `;
      return;
    }

    if (total > chunkSize) {
      footerEl.hidden = false;
      footerEl.innerHTML = `
        <span class="fn-infinite-status tabular">Показаны все ${total.toLocaleString('ru-RU')} записей</span>
      `;
      return;
    }

    footerEl.hidden = true;
    footerEl.innerHTML = '';
  };

  const appendNextChunk = () => {
    if (destroyed || renderedCount >= allItems.length) return;
    if (isElementEffectivelyHidden(tableWrap)) return;

    const nextEnd = Math.min(allItems.length, renderedCount + chunkSize);
    const slice = allItems.slice(renderedCount, nextEnd);
    if (slice.length === 0) return;

    const html = slice.map((item, offset) => renderRow(item, renderedCount + offset)).join('');
    const scratch = document.createElement('tbody');
    scratch.innerHTML = html;
    tbody.append(...Array.from(scratch.children));
    renderedCount = nextEnd;
    renderFooter();
    onAfterRender?.(allItems.slice(0, renderedCount), allItems, tbody);

    if (renderedCount < allItems.length) {
      window.requestAnimationFrame(() => {
        if (destroyed || renderedCount >= allItems.length) return;
        const rect = sentinelEl.getBoundingClientRect();
        if (rect.top <= window.innerHeight + 320) {
          appendNextChunk();
        }
      });
    }
  };

  const setItems = (
    nextItems: T[],
    opts?: { preserveRenderedCount?: boolean },
  ) => {
    if (destroyed) return;
    const prevRendered = renderedCount;
    allItems = nextItems;

    if (allItems.length === 0) {
      renderedCount = 0;
      tbody.innerHTML = `<tr><td colspan="${colSpan}" class="fn-empty-state">${emptyText}</td></tr>`;
      renderFooter();
      onAfterRender?.([], allItems, tbody);
      return;
    }

    const targetCount = opts?.preserveRenderedCount
      ? Math.min(allItems.length, Math.max(chunkSize, prevRendered))
      : Math.min(allItems.length, chunkSize);

    renderedCount = targetCount;
    tbody.innerHTML = allItems
      .slice(0, renderedCount)
      .map((item, idx) => renderRow(item, idx))
      .join('');
    renderFooter();
    onAfterRender?.(allItems.slice(0, renderedCount), allItems, tbody);

    if (renderedCount < allItems.length) {
      window.requestAnimationFrame(() => {
        if (destroyed || renderedCount >= allItems.length) return;
        const rect = sentinelEl.getBoundingClientRect();
        if (rect.top <= window.innerHeight + 320) {
          appendNextChunk();
        }
      });
    }
  };

  footerEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-chunk-more]')) {
      appendNextChunk();
    }
  });

  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          appendNextChunk();
        }
      },
      { root: null, rootMargin: '300px 0px' },
    );
    observer.observe(sentinelEl);
  }

  let scrollCheckRaf: number | null = null;
  const onWindowScroll = () => {
    if (renderedCount >= allItems.length) return;
    if (scrollCheckRaf !== null) return;
    scrollCheckRaf = window.requestAnimationFrame(() => {
      scrollCheckRaf = null;
      const rect = sentinelEl.getBoundingClientRect();
      if (rect.top <= window.innerHeight + 320) {
        appendNextChunk();
      }
    });
  };
  window.addEventListener('scroll', onWindowScroll, { passive: true });

  return {
    setItems,
    getAllItems: () => allItems,
    destroy() {
      destroyed = true;
      observer?.disconnect();
      observer = null;
      window.removeEventListener('scroll', onWindowScroll);
      if (scrollCheckRaf !== null) window.cancelAnimationFrame(scrollCheckRaf);
      detachSticky();
      footerEl.remove();
      sentinelEl.remove();
    },
  };
}
