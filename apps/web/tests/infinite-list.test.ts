// @vitest-environment happy-dom
import type { PaginatedResponse } from '@finenumbers/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClientChunkedTable, createCursorInfiniteTable } from '../src/lib/infinite-list';

interface TestItem {
  id: string;
  status: string;
}

function createTableDom(): { tableWrap: HTMLElement; tbody: HTMLElement } {
  document.body.innerHTML = `
    <div id="host">
      <div id="wrap" class="fn-table-wrap">
        <table><tbody id="tbody"></tbody></table>
      </div>
    </div>
  `;
  const tableWrap = document.getElementById('wrap')!;
  const tbody = document.getElementById('tbody')!;
  tableWrap.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: 400,
      left: 0,
      right: 800,
      width: 800,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  return { tableWrap, tbody };
}

describe('infinite-list controllers', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recovers from filter reset error with retry button and re-renders when next refresh returns same data (H14)', async () => {
    const { tableWrap, tbody } = createTableDom();
    const page1: PaginatedResponse<TestItem> = {
      items: [
        { id: '1', status: 'delivered' },
        { id: '2', status: 'sent' },
      ],
      total: 2,
      page: 1,
      limit: 30,
      hasMore: false,
      nextCursor: null,
    };

    let shouldFail = false;
    const fetchPage = vi.fn(async () => {
      if (shouldFail) {
        throw new Error('temporary network error');
      }
      return page1;
    });

    const table = createCursorInfiniteTable<TestItem>({
      tbody,
      tableWrap,
      colSpan: 2,
      pageSize: 30,
      emptyText: 'Пусто',
      errorText: 'Ошибка загрузки',
      getId: (i) => i.id,
      fetchPage,
      renderRow: (i) => `<tr data-id="${i.id}"><td>${i.id}</td><td>${i.status}</td></tr>`,
    });

    // 1. Initial load succeeds
    await table.reset({ showLoading: true });
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(2);

    // 2. Filter reset fails -> must NOT stay stuck on "Загрузка…", must show error + retry button
    shouldFail = true;
    await expect(table.reset({ showLoading: true })).rejects.toThrow('temporary network error');
    expect(tbody.textContent).toContain('Ошибка загрузки');
    expect(tbody.querySelector('[data-infinite-reset-retry]')).not.toBeNull();

    // 3. Background refresh with identical payload MUST re-render rows (lastWindowSig was cleared!)
    shouldFail = false;
    const changed = await table.refresh(true);
    expect(changed).toBe(true);
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(2);

    table.destroy();
  });

  it('handles cursor loadMore with total: null without losing initial total and deduplicates items', async () => {
    const { tableWrap, tbody } = createTableDom();
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { id: 'a', status: 'delivered' },
          { id: 'b', status: 'delivered' },
        ],
        total: 4,
        page: 1,
        limit: 2,
        hasMore: true,
        nextCursor: 'cur-2',
      } satisfies PaginatedResponse<TestItem>)
      .mockResolvedValueOnce({
        items: [
          { id: 'b', status: 'delivered' }, // duplicate
          { id: 'c', status: 'delivered' },
          { id: 'd', status: 'delivered' },
        ],
        total: null,
        page: 1,
        limit: 2,
        hasMore: false,
        nextCursor: null,
      } satisfies PaginatedResponse<TestItem>);

    const table = createCursorInfiniteTable<TestItem>({
      tbody,
      tableWrap,
      colSpan: 2,
      pageSize: 2,
      emptyText: 'Пусто',
      errorText: 'Ошибка',
      getId: (i) => i.id,
      fetchPage,
      renderRow: (i) => `<tr data-id="${i.id}"><td>${i.id}</td><td>${i.status}</td></tr>`,
    });

    await table.reset({ showLoading: true });
    expect(table.getItems().map((x) => x.id)).toEqual(['a', 'b']);
    expect(table.getTotal()).toBe(4);

    await table.loadMore();
    expect(table.getItems().map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(table.getTotal()).toBe(4);
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(4);

    table.destroy();
  });

  it('does not show false "+N new items" banner when top rows leave a mutating status filter (M12)', async () => {
    const { tableWrap, tbody } = createTableDom();
    // Simulate scrolled down so refresh(true) enters the head-diff branch
    tableWrap.getBoundingClientRect = () =>
      ({
        top: -400,
        bottom: 200,
        left: 0,
        right: 800,
        width: 800,
        height: 600,
        x: 0,
        y: -400,
        toJSON: () => ({}),
      }) as DOMRect;

    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { id: '10', status: 'queued' },
          { id: '9', status: 'queued' },
          { id: '8', status: 'queued' },
        ],
        total: 10,
        page: 1,
        limit: 3,
        hasMore: true,
        nextCursor: 'c1',
      } satisfies PaginatedResponse<TestItem>)
      // Item 10 left the "queued" filter, so older item 7 shifted up into page 1
      .mockResolvedValueOnce({
        items: [
          { id: '9', status: 'queued' },
          { id: '8', status: 'queued' },
          { id: '7', status: 'queued' },
        ],
        total: 9,
        page: 1,
        limit: 3,
        hasMore: true,
        nextCursor: 'c2',
      } satisfies PaginatedResponse<TestItem>)
      // Later, brand new item 11 arrives at the top
      .mockResolvedValueOnce({
        items: [
          { id: '11', status: 'queued' },
          { id: '9', status: 'queued' },
          { id: '8', status: 'queued' },
        ],
        total: 10,
        page: 1,
        limit: 3,
        hasMore: true,
        nextCursor: 'c3',
      } satisfies PaginatedResponse<TestItem>);

    const table = createCursorInfiniteTable<TestItem>({
      tbody,
      tableWrap,
      colSpan: 2,
      pageSize: 3,
      emptyText: 'Пусто',
      errorText: 'Ошибка',
      getId: (i) => i.id,
      fetchPage,
      renderRow: (i) => `<tr data-id="${i.id}"><td>${i.id}</td><td>${i.status}</td></tr>`,
    });

    await table.reset({ showLoading: true });
    const bar = document.querySelector<HTMLElement>('.fn-new-items-bar')!;
    expect(bar.hidden).toBe(true);

    // Older item shifted up from page 2 -> MUST NOT show banner!
    await table.refresh(true);
    expect(bar.hidden).toBe(true);

    // Real new item at top -> MUST show banner (+1)
    await table.refresh(true);
    expect(bar.hidden).toBe(false);
    expect(bar.textContent).toContain('+1');

    table.destroy();
  });

  it('getLiveItems bounds monitored rows to pageSize when exceeding maxLiveWindowRows (M12)', async () => {
    const { tableWrap, tbody } = createTableDom();
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { id: '1', status: 'delivered' },
          { id: '2', status: 'delivered' },
        ],
        total: 4,
        page: 1,
        limit: 2,
        hasMore: true,
        nextCursor: 'c2',
      } satisfies PaginatedResponse<TestItem>)
      .mockResolvedValueOnce({
        items: [
          { id: '3', status: 'sent' },
          { id: '4', status: 'sent' },
        ],
        total: null,
        page: 1,
        limit: 2,
        hasMore: false,
        nextCursor: null,
      } satisfies PaginatedResponse<TestItem>);

    const table = createCursorInfiniteTable<TestItem>({
      tbody,
      tableWrap,
      colSpan: 2,
      pageSize: 2,
      maxLiveWindowRows: 3,
      emptyText: 'Пусто',
      errorText: 'Ошибка',
      getId: (i) => i.id,
      fetchPage,
      renderRow: (i) => `<tr data-id="${i.id}"><td>${i.id}</td><td>${i.status}</td></tr>`,
    });

    await table.reset({ showLoading: true });
    await table.loadMore();

    // 4 items loaded > maxLiveWindowRows (3): getLiveItems() only returns the refreshed pageSize (2)
    expect(table.getItems()).toHaveLength(4);
    expect(table.getLiveItems().map((x) => x.id)).toEqual(['1', '2']);

    table.destroy();
  });

  it('createClientChunkedTable renders chunks and preserves rendered count on background update', () => {
    const { tableWrap, tbody } = createTableDom();
    const items = Array.from({ length: 12 }, (_, idx) => ({
      id: String(idx + 1),
      status: 'ok',
    }));

    const chunked = createClientChunkedTable<TestItem>({
      tbody,
      tableWrap,
      colSpan: 2,
      chunkSize: 5,
      emptyText: 'Нет записей',
      renderRow: (item) => `<tr data-id="${item.id}"><td>${item.id}</td><td>${item.status}</td></tr>`,
    });

    chunked.setItems(items);
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(5);

    const moreBtn = document.querySelector<HTMLButtonElement>('[data-chunk-more]')!;
    expect(moreBtn).not.toBeNull();
    moreBtn.click();
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(10);

    // Background update preserves renderedCount = 10
    chunked.setItems(items, { preserveRenderedCount: true });
    expect(tbody.querySelectorAll('tr[data-id]')).toHaveLength(10);

    // Empty state
    chunked.setItems([]);
    expect(tbody.textContent).toContain('Нет записей');

    chunked.destroy();
  });
});
