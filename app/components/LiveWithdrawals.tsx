'use client';

import { Component, createRef, memo, startTransition, useEffect, useMemo, useState } from 'react';
import { isSafeImageUrl } from '../lib/image-url';
import { formatWithdrawalAmount } from '../lib/withdrawal-format';
import type { PublicWithdrawalFeed, PublicWithdrawalItem } from '../lib/withdrawal-types';
import './live-withdrawals.css';

type Language = 'EN' | 'BM' | '中文';
const copy = {
  EN: {
    title: 'Live withdrawals',
    brand: 'Brand', amount: 'Withdrawal amount', game: 'Game', checked: 'Last checked',
    delayed: 'Updates delayed', empty: 'No public withdrawal records available yet.',
    unavailable: 'Withdrawal records are temporarily unavailable.', more: 'Show more records', less: 'Show fewer records',
  },
  BM: {
    title: 'Rekod pengeluaran terkini',
    brand: 'Jenama', amount: 'Jumlah pengeluaran', game: 'Permainan', checked: 'Semakan terakhir',
    delayed: 'Kemas kini tertangguh', empty: 'Belum ada rekod pengeluaran awam untuk dipaparkan.',
    unavailable: 'Rekod pengeluaran tidak tersedia buat masa ini.', more: 'Papar lebih banyak rekod', less: 'Papar lebih sedikit rekod',
  },
  '中文': {
    title: '实时提款记录',
    brand: '品牌', amount: '提款金额', game: '游戏', checked: '最近检查',
    delayed: '更新延迟', empty: '暂无可展示的公开提款记录。',
    unavailable: '暂时无法读取提款记录。', more: '查看更多记录', less: '收起记录',
  },
};
const locales = { EN: 'en-GB', BM: 'ms-MY', '中文': 'zh-CN' };
const previewSize = 8;
const pollMs = 60_000;

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}

function validFeed(value: unknown): value is PublicWithdrawalFeed {
  if (typeof value !== 'object' || value === null) return false;
  const feed = value as Partial<PublicWithdrawalFeed>;
  return typeof feed.stale === 'boolean' && (feed.checkedAt === null || timestamp(feed.checkedAt))
    && (feed.lastAttemptAt === undefined || timestamp(feed.lastAttemptAt))
    && (feed.restrictedSources === undefined || (Number.isSafeInteger(feed.restrictedSources) && feed.restrictedSources >= 0))
    && Array.isArray(feed.items) && feed.items.every(item => item && typeof item.id === 'string'
      && typeof item.brandName === 'string' && !!item.brandName.trim() && typeof item.brandSlug === 'string' && typeof item.logoUrl === 'string'
      && typeof item.amount === 'string' && /^\d{1,20}(?:\.\d{1,8})?$/.test(item.amount)
      && typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency)
      && (item.game == null || typeof item.game === 'string')
      && (item.occurredAt === null || timestamp(item.occurredAt)) && timestamp(item.checkedAt) && typeof item.stale === 'boolean');
}

function BrandLogo({ name, url }: { name: string; url: string }) {
  const [failed, setFailed] = useState(false);
  return <span className="withdrawal-logo" aria-hidden="true">
    {url && isSafeImageUrl(url) && !failed
      ? <img src={url} width="48" height="38" alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      : Array.from(name.trim())[0]}
  </span>;
}

// Keep existing DOM rows and animated logos when identical records are seen again.
// A successful source check with a different timestamp has no visible effect on a fresh row.
function sameVisibleRow(a: PublicWithdrawalItem, b: PublicWithdrawalItem) {
  return a.id === b.id && a.brandName === b.brandName && a.brandSlug === b.brandSlug && a.logoUrl === b.logoUrl
    && a.game === b.game && a.amount === b.amount && a.currency === b.currency && a.stale === b.stale
    && (!a.stale || a.checkedAt === b.checkedAt);
}

function reconcile(previous: PublicWithdrawalFeed, next: PublicWithdrawalFeed) {
  const byId = new Map(previous.items.map(item => [item.id, item]));
  const items = next.items.map(item => {
    const old = byId.get(item.id);
    return old && sameVisibleRow(old, item) ? old : item;
  });
  return previous.stale === next.stale && items.length === previous.items.length && items.every((item, i) => item === previous.items[i])
    ? previous : { ...next, items };
}

const WithdrawalRow = memo(function WithdrawalRow({ item, lang, scoped, href, format }: {
  item: PublicWithdrawalItem; lang: Language; scoped: boolean; href?: string; format: Intl.DateTimeFormat;
}) {
  const t = copy[lang];
  const delayed = item.stale && <small className="withdrawal-stale">{t.delayed} · {t.checked} <time
    dateTime={new Date(item.checkedAt).toISOString()} suppressHydrationWarning>{format.format(item.checkedAt)}</time> MYT</small>;
  const title = !scoped && <>
    <BrandLogo key={item.logoUrl} url={item.logoUrl} name={item.brandName} />
    <span className="withdrawal-company-text"><strong>{item.brandName}</strong>
      <small className="withdrawal-mobile-game">{t.game} · {item.game || '—'}</small>{delayed}
    </span>
  </>;
  return <tr data-withdrawal-id={item.id}>
    {scoped ? <th scope="row" className="withdrawal-game-name">{item.game || '—'}{delayed}</th> : <>
      <th scope="row">{href
        ? <a className="withdrawal-company withdrawal-brand-link" href={href}>{title}</a>
        : <div className="withdrawal-company">{title}</div>}</th>
      <td className="withdrawal-game">{item.game || '—'}</td>
    </>}
    <td className="withdrawal-amount">{item.currency && <span>{item.currency} </span>}{formatWithdrawalAmount(item.amount)}</td>
  </tr>;
});

type TableProps = { items: PublicWithdrawalItem[]; expanded: boolean; lang: Language; scoped: boolean;
  format: Intl.DateTimeFormat; brandPaths?: ReadonlyMap<string, string> };
type ReadingPosition = { row: HTMLTableRowElement; top: number } | null;

class WithdrawalTable extends Component<TableProps> {
  private readonly body = createRef<HTMLTableSectionElement>();

  getSnapshotBeforeUpdate(previous: TableProps): ReadingPosition {
    // In an expanded list keep the same visible row at the same screen position when
    // new records are inserted above it. Do not pin the reader when viewing the newest row.
    const rows = this.body.current?.rows;
    if (!previous.expanded || !this.props.expanded || previous.items === this.props.items || !rows?.length
      || rows[0].getBoundingClientRect().bottom >= 0 || rows[rows.length - 1].getBoundingClientRect().bottom <= 0) return null;
    let low = 0, high = rows.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid].getBoundingClientRect().bottom > 0) high = mid; else low = mid + 1;
    }
    const retained = new Set(this.props.items.map(item => item.id));
    for (let i = low; i < rows.length; i++) {
      const row = rows[i], top = row.getBoundingClientRect().top;
      if (top >= window.innerHeight) break;
      if (retained.has(row.dataset.withdrawalId ?? '')) return { row, top };
    }
    return null;
  }

  componentDidUpdate(_previous: TableProps, _state: unknown, anchor: ReadingPosition) {
    if (!anchor?.row.isConnected) return;
    const delta = anchor.row.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) window.scrollBy({ top: delta, behavior: 'instant' });
  }

  render() {
    const { items, lang, scoped, format, brandPaths } = this.props;
    const t = copy[lang];
    return <table className={scoped ? 'withdrawal-table withdrawal-by-brand' : 'withdrawal-table'} aria-labelledby="withdrawals-title">
      <thead><tr>{!scoped && <th scope="col">{t.brand}</th>}
        <th scope="col" className={scoped ? 'withdrawal-game-name' : 'withdrawal-game'}>{t.game}</th><th scope="col">{t.amount}</th>
      </tr></thead>
      <tbody ref={this.body}>{items.map(item => {
        const path = !scoped && brandPaths?.get(item.brandSlug);
        const href = path && path === '/' + item.brandSlug && /^\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path) ? path + '#withdrawals' : undefined;
        return <WithdrawalRow key={item.id} item={item} lang={lang} scoped={scoped} href={href} format={format} />;
      })}</tbody>
    </table>;
  }
}

const emptyFeed: PublicWithdrawalFeed = { items: [], checkedAt: null, stale: false };

export default function LiveWithdrawals({ initialFeed, lang, brandSlug, brandName, brandPaths }: {
  initialFeed: PublicWithdrawalFeed; lang: Language; brandSlug?: string; brandName?: string; brandPaths?: ReadonlyMap<string, string>;
}) {
  const [feed, setFeed] = useState(initialFeed);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const t = copy[lang];
  const format = useMemo(() => new Intl.DateTimeFormat(locales[lang], {
    timeZone: 'Asia/Kuala_Lumpur', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }), [lang]);
  const endpoint = brandSlug ? '/api/withdrawals?brand=' + encodeURIComponent(brandSlug) : '/api/withdrawals';

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let pending: AbortController | undefined;
    function schedule(delay = pollMs) {
      window.clearTimeout(timer);
      if (!stopped && !document.hidden) timer = window.setTimeout(refresh, delay);
    }
    async function refresh() {
      if (stopped || document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const deadline = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store' });
        if (brandSlug && response.status === 404) {
          if (!stopped) { setFeed(emptyFeed); setLoadFailed(false); }
          return;
        }
        if (!response.ok) throw new Error('Withdrawal feed unavailable');
        const result: unknown = await response.json();
        if (!validFeed(result) || (brandSlug && result.items.some(item => item.brandSlug !== brandSlug))) throw new Error('Invalid withdrawal feed');
        if (!stopped) startTransition(() => { setFeed(previous => reconcile(previous, result)); setLoadFailed(false); });
      } catch {
        if (!stopped) setLoadFailed(true);
      } finally {
        window.clearTimeout(deadline);
        pending = undefined;
        schedule();
      }
    }
    function visibilityChanged() {
      window.clearTimeout(timer);
      if (!document.hidden) void refresh();
    }
    schedule(initialFeed.checkedAt === null && initialFeed.lastAttemptAt === undefined ? 1_000 : pollMs);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      pending?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [endpoint, brandSlug, initialFeed.checkedAt, initialFeed.lastAttemptAt]);

  const delayed = loadFailed || feed.stale;
  const scopedItems = useMemo(() => brandSlug ? feed.items.filter(item => item.brandSlug === brandSlug) : feed.items, [brandSlug, feed.items]);
  const items = useMemo(() => expanded ? scopedItems : scopedItems.slice(0, previewSize), [expanded, scopedItems]);
  return <section className="withdrawals section-shell" id="withdrawals" aria-labelledby="withdrawals-title">
    <div className="withdrawal-panel">
      <header className="withdrawal-heading">
        {brandSlug && brandName ? <div><span className="withdrawal-source-name">{brandName}</span>
          <h2 id="withdrawals-title">{t.title}</h2></div> : <h2 id="withdrawals-title">{t.title}</h2>}
        {delayed && <div className="withdrawal-check" role="status"><strong>{t.delayed}</strong></div>}
      </header>
      {items.length ? <>
        <WithdrawalTable items={items} expanded={expanded} lang={lang} scoped={Boolean(brandSlug)} brandPaths={brandPaths} format={format} />
        {scopedItems.length > previewSize && <button type="button" className="withdrawal-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? t.less : t.more}</button>}
      </> : <p className="withdrawal-empty">{delayed ? t.unavailable : t.empty}</p>}
    </div>
  </section>;
}
