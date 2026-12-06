import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
function compile(path) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  return ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
}
const images = { exports: {} };
vm.runInNewContext(compile('../app/lib/image-url.ts'), { module: images, exports: images.exports, URL });
const formatter = { exports: {} };
vm.runInNewContext(compile('../app/lib/withdrawal-format.ts'), { module: formatter, exports: formatter.exports });
const code = compile('../app/components/LiveWithdrawals.tsx');
function load(react = React, globals = {}) {
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, AbortController, ...globals, require(name) {
    if (name === '../lib/image-url') return images.exports;
    if (name === '../lib/withdrawal-live-client') return { subscribeWithdrawalChanges: globals.subscribeWithdrawalChanges };
    if (name === '../lib/withdrawal-format') return formatter.exports;
    if (name === 'react') return react;
    if (name.endsWith('.css')) return {};
    return require(name);
  } });
  return mod.exports.default;
}
const checkedAt = Date.UTC(2026, 11, 5, 8, 47);
const item = { id: 'test-row', brandSlug: 'test-brand', brandName: 'Fixture Brand', logoUrl: '/api/images/0123456789abcdef0123456789abcdef.gif',
  amount: '138.40', currency: 'MYR', game: 'JILI', occurredAt: Date.UTC(2026, 11, 5, 7, 12), checkedAt, stale: false };
const initialFeed = { items: [item], checkedAt, stale: false };
const component = load();
function render(feed, lang = 'EN', props = {}) { return renderToStaticMarkup(React.createElement(component, { initialFeed: feed, lang, ...props })); }

test('server renders the source game, amount and original animated logo', () => {
  const html = render(initialFeed);
  assert.match(html, /<h2[^>]*>Live withdrawals<\/h2>/);
  assert.match(html, /Fixture Brand/);
  assert.match(html, /<span>MYR <\/span>138\.40/);
  assert.match(html, /src="\/api\/images\/0123456789abcdef0123456789abcdef\.gif"/);
  for (const [lang, label] of [['EN', 'Game'], ['BM', 'Permainan'], ['中文', '游戏']]) {
    const localized = render(initialFeed, lang);
    assert.ok(localized.includes(`<th scope="col" class="withdrawal-game">${label}</th>`));
    assert.ok(localized.includes(`<small class="withdrawal-mobile-game">${label} · JILI</small>`));
    assert.ok(localized.includes('<td class="withdrawal-game">JILI</td>'));
    assert.doesNotMatch(localized, /<time|Reported time|Time not published|MYT|Masa dilaporkan|来源公布时间/i);
  }
});

test('withdrawal amounts use comma thousands groups and two exact decimal places in every language', () => {
  const examples = [
    ['0.01', '0.01'], ['31.2', '31.20'], ['999', '999.00'], ['1000', '1,000.00'],
    ['12345.60', '12,345.60'], ['999999.995', '1,000,000.00'], ['1.005', '1.01'],
    ['9007199254740993.994', '9,007,199,254,740,993.99'], ['00000031.32', '31.32'],
  ];
  for (const [value, display] of examples) {
    for (const lang of ['EN', 'BM', '中文']) {
      assert.ok(render({ ...initialFeed, items: [{ ...item, amount: value }] }, lang)
        .includes('<span>MYR </span>' + display + '</td>'));
    }
  }
  for (const invalid of ['', 'unknown', '12,345.67', '1e3']) assert.equal(formatter.exports.formatWithdrawalAmount(invalid), '—');
});

test('missing game labels, unsafe artwork, delayed sources and empty status are handled separately', () => {
  const html = render({ ...initialFeed, items: [{ ...item, stale: true, logoUrl: 'javascript:alert(1)', game: null, occurredAt: null }], stale: true });
  assert.match(html, /<td class="withdrawal-game">—<\/td>/);
  assert.match(html, /<small class="withdrawal-mobile-game">Game · —<\/small>/);
  assert.doesNotMatch(html, /Time not published/);
  assert.match(html, /Updates delayed/);
  assert.match(html, /<small class="withdrawal-stale">[^<]*Last checked <time dateTime="2026-12-05T08:47:00.000Z"/);
  assert.match(html, /class="withdrawal-logo" aria-hidden="true">F<\/span>/);
  assert.doesNotMatch(html, /<img|javascript:|07:12:00.000Z/);
  const empty = { items: [], checkedAt: null, stale: false };
  assert.match(render(empty, '中文'), /暂无可展示的公开提款记录/);
  assert.match(render({ ...empty, stale: true }, 'BM'), /Rekod pengeluaran tidak tersedia buat masa ini/);
  assert.doesNotMatch(render(empty), /<table|<time/);
});

test('the public header omits the explanation, check times and regional limits in all three languages', () => {
  const attempted = checkedAt + 10 * 60_000;
  const blocked = { items: [], checkedAt: null, stale: false, restrictedSources: 33, lastAttemptAt: attempted };
  const partial = { ...initialFeed, restrictedSources: 2, lastAttemptAt: attempted };
  const detail = /<p\b|<time\b|Last checked|restricts? access|最近检查|限制本站|Semakan terakhir|mengehadkan akses/i;
  for (const lang of ['EN', 'BM', '中文']) {
    for (const feed of [blocked, partial, { ...partial, stale: true }]) {
      const html = render(feed, lang);
      const header = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
      assert.ok(header);
      assert.doesNotMatch(header, detail);
      if (feed.items.length) assert.match(html, /Fixture Brand/);
      else {
        assert.match(html, /class="withdrawal-empty"/);
        assert.doesNotMatch(html, /<table/);
      }
    }
  }
});

test('source games keep API arrival order across brands even when amounts and reported times differ', () => {
  const items = [
    { ...item, id: 'new', brandName: 'Zeta', game: 'META2', amount: '1.00', occurredAt: null },
    { ...item, id: 'older', brandName: 'Alpha', game: 'ACEWIN', amount: '3000.01', occurredAt: checkedAt },
    { ...item, id: 'oldest', brandName: 'Zeta', game: 'TWOJ2', amount: '99.00', occurredAt: checkedAt + 1000 },
  ];
  const html = render({ ...initialFeed, items });
  assert.deepEqual([...html.matchAll(/<td class="withdrawal-game">([^<]*)<\/td>/g)].map(match => match[1]),
    ['META2', 'ACEWIN', 'TWOJ2']);
});

test('brand details show two columns, only their own source rows, and a true empty state', () => {
  const foreign = { ...item, id: 'foreign', brandSlug: 'elsewhere', game: 'OTHER_GAME' };
  const props = { brandSlug: item.brandSlug, brandName: 'Fixture Brand' };
  const html = render({ ...initialFeed, items: [foreign, item] }, 'EN', props);
  assert.match(html, /class="withdrawal-source-name">Fixture Brand/);
  assert.match(html, /scope="row" class="withdrawal-game-name">JILI/);
  assert.match(html, /<span>MYR <\/span>138\.40/);
  assert.doesNotMatch(html, /OTHER_GAME|withdrawal-company|scope="col">Brand</);
  assert.match(render({ ...initialFeed, items: [foreign] }, 'EN', props), /No public withdrawal records available/);
});

test('homepage links the logo and brand only when the directory approved its exact detail path', () => {
  const withPath = path => render(initialFeed, 'EN', { brandPaths: new Map([[item.brandSlug, path]]) });
  assert.match(withPath('/test-brand'), /<a class="withdrawal-company withdrawal-brand-link" href="\/test-brand#withdrawals">[\s\S]*?<strong>Fixture Brand<\/strong>/);
  for (const value of ['/wrong', '//foreign.invalid/test-brand', '', undefined]) {
    assert.doesNotMatch(withPath(value), /withdrawal-brand-link/);
  }
});

test('first render limits rows on a long feed', () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ ...item, id: `row-${i}` }));
  const html = render({ ...initialFeed, items });
  assert.equal(html.match(/scope="row"/g).length, 8);
  assert.match(html, /aria-expanded="false">Show more records/);
});

// The transport has separate lifecycle, retry and reconnection tests. Drive its invalidation
// callback here to test actual HTTP snapshots, brand isolation and component teardown.
function liveView(brandSlug) {
  const states = [], requests = [], streams = [], responses = [];
  let effect, refresh, stopped = false;
  const react = { ...React, startTransition: fn => fn(), useMemo: fn => fn(), useEffect: fn => { effect = fn; },
    useState(value) { const i = states.length; states.push(value); return [value, next => {
      states[i] = typeof next === 'function' ? next(states[i]) : next;
    }]; } };
  const view = load(react, {
    subscribeWithdrawalChanges(path, handler) { streams.push(path); refresh = handler; return () => { stopped = true; }; },
    fetch(url, opts) { requests.push([url, opts]); return Promise.resolve(responses.shift()); },
  });
  view({ initialFeed, lang: 'EN', brandSlug });
  const cleanup = effect();
  const change = (response, signal = new AbortController().signal) => { responses.push(response); return refresh(signal); };
  return { states, requests, streams, change, cleanup, isStopped: () => stopped };
}
const snapshot = items => ({ ok: true, json: async () => ({ ...initialFeed, items }) });

test('homepage subscribes to changes and retains the last good records through a failed snapshot', async () => {
  const h = liveView();
  assert.deepEqual(h.streams, ['/api/withdrawals/events']);
  assert.equal(h.requests.length, 0);
  await assert.rejects(h.change({ ok: false }), /unavailable/);
  assert.equal(h.states[0], initialFeed);
  assert.equal(h.states[1], true);
  for (const invalid of [{ ...item, checkedAt: -1 }, { ...item, game: { unexpected: 'field' } }]) {
    await assert.rejects(h.change(snapshot([invalid])), /Invalid withdrawal feed/);
    assert.equal(h.states[0], initialFeed);
  }
  const newest = { ...item, id: 'newest-row', brandName: 'Zeta', amount: '9.00', game: 'LUCKY365' };
  const signal = new AbortController().signal;
  await h.change(snapshot([newest, item]),signal);
  assert.deepEqual(h.states[0].items.map(row => row.game), ['LUCKY365', 'JILI']);
  assert.equal(h.states[0].items[1], item);
  assert.equal(h.states[1], false);
  assert.ok(h.requests.every(([url, opts]) => url === '/api/withdrawals' && opts.cache === 'no-store'));
  assert.equal(h.requests.at(-1)[1].signal, signal);
  h.cleanup(); assert.ok(h.isStopped());
});

test('a scoped change reads only the subscribed brand and revocation clears its old records', async () => {
  const h = liveView(item.brandSlug);
  assert.deepEqual(h.streams, ['/api/withdrawals/events?brand=test-brand']);
  const next = { ...item, id: 'fresh', amount: '1500' }, checked = { ...item, checkedAt: item.checkedAt + 60_000 };
  await h.change(snapshot([checked])); assert.equal(h.states[0], initialFeed);
  await assert.rejects(h.change(snapshot([{ ...item, brandSlug: 'another' }])), /Invalid withdrawal feed/);
  assert.equal(h.states[0], initialFeed);
  await h.change(snapshot([next, checked])); assert.equal(h.states[0].items[1], item); assert.equal(h.states[0].items[0].id, 'fresh');
  await h.change({ status: 404, ok: false }); assert.equal(h.states[0].items.length, 0); assert.equal(h.states[1], false);
  assert.ok(h.requests.every(([url]) => url === '/api/withdrawals?brand=test-brand'));
  h.cleanup();
});

test('an obsolete pending snapshot cannot update a hidden or unmounted brand view', async () => {
  for (const leave of ['abort', 'unmount']) {
    const h = liveView(item.brandSlug), controller = new AbortController();
    let resolveBody, started;
    const ready = new Promise(resolve => { started = resolve; });
    const pending = h.change({ ok: true, json() {
      started(); return new Promise(resolve => { resolveBody = resolve; });
    } }, controller.signal);
    await ready;
    if (leave === 'abort') controller.abort(); else h.cleanup();
    resolveBody({ ...initialFeed, items: [] });
    await pending;
    assert.equal(h.states[0],initialFeed); assert.equal(h.states[1],false);
    if (leave === 'abort') h.cleanup();
    assert.ok(h.isStopped());
  }
});
