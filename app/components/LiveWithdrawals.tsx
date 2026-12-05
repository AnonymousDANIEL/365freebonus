'use client';

import { useEffect, useMemo, useState } from 'react';
import { isSafeImageUrl } from '../lib/image-url';
import type { PublicWithdrawalFeed } from '../lib/withdrawal-types';
import './live-withdrawals.css';

type Language = 'EN' | 'BM' | '中文';
const copy = {
  EN: {
    title: 'Live withdrawals', note: 'Each brand reports its own withdrawals in the currency shown. We have not independently confirmed payment.',
    brand: 'Brand', amount: 'Withdrawal amount', reported: 'Reported time', checked: 'Last checked',
    restricted: (count: number) => `${count} ${count === 1 ? 'brand restricts' : 'brands restrict'} access from this site’s region.`,
    delayed: 'Updates delayed', noTime: 'Time not published', empty: 'No public withdrawal records available yet.',
    unavailable: 'Withdrawal records are temporarily unavailable.', more: 'Show more records', less: 'Show fewer records',
  },
  BM: {
    title: 'Rekod pengeluaran terkini', note: 'Setiap jenama melaporkan pengeluaran dalam mata wang yang tertera. Kami belum mengesahkan pembayaran secara bebas.',
    brand: 'Jenama', amount: 'Jumlah pengeluaran', reported: 'Masa dilaporkan', checked: 'Semakan terakhir',
    restricted: (count: number) => `${count} jenama mengehadkan akses dari lokasi pelayan laman ini.`,
    delayed: 'Kemas kini tertangguh', noTime: 'Masa tidak dinyatakan', empty: 'Belum ada rekod pengeluaran awam untuk dipaparkan.',
    unavailable: 'Rekod pengeluaran tidak tersedia buat masa ini.', more: 'Papar lebih banyak rekod', less: 'Papar lebih sedikit rekod',
  },
  '中文': {
    title: '实时提款记录', note: '记录由各品牌公布，按原币种显示。本站未独立核实实际到账情况。',
    brand: '品牌', amount: '提款金额', reported: '来源公布时间', checked: '最近检查',
    restricted: (count: number) => `有 ${count} 个品牌限制本站服务器所在地区访问提款记录。`,
    delayed: '更新延迟', noTime: '未公布时间', empty: '暂无可展示的公开提款记录。',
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

export default function LiveWithdrawals({ initialFeed, lang }: { initialFeed: PublicWithdrawalFeed; lang: Language }) {
  const [feed, setFeed] = useState(initialFeed);
  const [loadFailed, setLoadFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const t = copy[lang];
  const format = useMemo(() => new Intl.DateTimeFormat(locales[lang], {
    timeZone: 'Asia/Kuala_Lumpur', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }), [lang]);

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
        const response = await fetch('/api/withdrawals', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('Withdrawal feed unavailable');
        const result: unknown = await response.json();
        if (!validFeed(result)) throw new Error('Invalid withdrawal feed');
        if (!stopped) { setFeed(result); setLoadFailed(false); }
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
  }, [initialFeed.checkedAt, initialFeed.lastAttemptAt]);

  function time(at: number) {
    return <time dateTime={new Date(at).toISOString()} suppressHydrationWarning>{format.format(at)}</time>;
  }

  const lastCheck = feed.checkedAt ?? feed.lastAttemptAt;
  const restricted = feed.restrictedSources ?? 0;
  const delayed = loadFailed || feed.stale;
  const items = expanded ? feed.items : feed.items.slice(0, previewSize);
  return <section className="withdrawals section-shell" id="withdrawals" aria-labelledby="withdrawals-title">
    <div className="withdrawal-panel">
      <header className="withdrawal-heading">
        <div>
          <h2 id="withdrawals-title">{t.title}</h2>
          <p>{t.note}</p>
        </div>
        <div className="withdrawal-check" role="status">
          {lastCheck !== undefined && <span>{t.checked} · {time(lastCheck)} MYT</span>}
          {restricted > 0 && <span>{t.restricted(restricted)}</span>}
          {delayed && <strong>{t.delayed}</strong>}
        </div>
      </header>
      {items.length ? <>
        <table className="withdrawal-table" aria-labelledby="withdrawals-title">
          <thead><tr><th scope="col">{t.brand}</th><th scope="col" className="withdrawal-time">{t.reported} (MYT)</th><th scope="col">{t.amount}</th></tr></thead>
          <tbody>{items.map(item => <tr key={item.id}>
            <th scope="row"><div className="withdrawal-company">
              <BrandLogo key={item.logoUrl} url={item.logoUrl} name={item.brandName} />
              <span className="withdrawal-company-text">
                <strong>{item.brandName}</strong>
                <small className="withdrawal-mobile-time">{item.occurredAt === null ? t.noTime : <>{time(item.occurredAt)} MYT</>}</small>
                {item.stale && <small className="withdrawal-stale">{t.delayed} · {t.checked} {time(item.checkedAt)} MYT</small>}
              </span>
            </div></th>
            <td className="withdrawal-time">{item.occurredAt === null ? t.noTime : time(item.occurredAt)}</td>
            <td className="withdrawal-amount">{item.currency && <span>{item.currency} </span>}{item.amount}</td>
          </tr>)}</tbody>
        </table>
        {feed.items.length > previewSize && <button type="button" className="withdrawal-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? t.less : t.more}</button>}
      </> : <p className="withdrawal-empty">{delayed ? t.unavailable : t.empty}</p>}
    </div>
  </section>;
}
