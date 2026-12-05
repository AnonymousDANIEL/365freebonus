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
const code = compile('../app/components/LiveWithdrawals.tsx');
function load(react = React, globals = {}) {
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, AbortController, ...globals, require(name) {
    if (name === '../lib/image-url') return images.exports;
    if (name === 'react') return react;
    if (name.endsWith('.css')) return {};
    return require(name);
  } });
  return mod.exports.default;
}
const checkedAt = Date.UTC(2026, 11, 5, 8, 47);
const item = { id: 'test-row', brandSlug: 'test-brand', brandName: 'Fixture Brand', logoUrl: '/api/images/0123456789abcdef0123456789abcdef.gif',
  amount: '138.40', currency: 'MYR', occurredAt: Date.UTC(2026, 11, 5, 7, 12), checkedAt, stale: false };
const initialFeed = { items: [item], checkedAt, stale: false };
const component = load();
function render(feed, lang = 'EN') { return renderToStaticMarkup(React.createElement(component, { initialFeed: feed, lang })); }

test('server renders attributed amount, source time in MYT, and original animated logo', () => {
  const html = render(initialFeed);
  assert.match(html, /Each brand reports its own withdrawals/);
  assert.match(html, /not independently confirmed payment/);
  assert.match(html, /Fixture Brand/);
  assert.match(html, /<span>MYR <\/span>138\.40/);
  assert.match(html, /src="\/api\/images\/0123456789abcdef0123456789abcdef\.gif"/);
  assert.match(html, /07:12:00.000Z">[^<]*15:12/);
  assert.match(html, /08:47:00.000Z">[^<]*16:47/);
});

test('missing payout time, unsafe artwork, delayed sources and empty status are handled separately', () => {
  const html = render({ ...initialFeed, items: [{ ...item, stale: true, logoUrl: 'javascript:alert(1)', occurredAt: null }], stale: true });
  assert.match(html, /Time not published/);
  assert.match(html, /Updates delayed/);
  assert.match(html, /class="withdrawal-logo" aria-hidden="true">F<\/span>/);
  assert.doesNotMatch(html, /<img|javascript:|07:12:00.000Z/);
  const empty = { items: [], checkedAt: null, stale: false };
  assert.match(render(empty, '中文'), /暂无可展示的公开提款记录/);
  assert.match(render({ ...empty, stale: true }, 'BM'), /Rekod pengeluaran tidak tersedia buat masa ini/);
  assert.doesNotMatch(render(empty), /<table|<time/);
});

test('verified regional limits appear alongside the last check, with or without available withdrawals', () => {
  const attempted = checkedAt + 10 * 60_000;
  const blocked = { items: [], checkedAt: null, stale: false, restrictedSources: 1, lastAttemptAt: attempted };
  const html = render(blocked);
  assert.match(html, /1 brand restricts access from this site’s region/);
  assert.match(html, /Last checked · <time dateTime="2026-12-05T08:57:00.000Z"/);
  assert.doesNotMatch(html, /<table|Withdrawal amount/);
  const partial = { ...initialFeed, restrictedSources: 2, lastAttemptAt: attempted };
  assert.match(render(partial), /2 brands restrict access/);
  assert.match(render(partial), /Last checked · <time dateTime="2026-12-05T08:47:00.000Z"/);
  assert.match(render(partial, '中文'), /有 2 个品牌限制本站服务器所在地区访问提款记录/);
  assert.match(render(partial, 'BM'), /2 jenama mengehadkan akses/);
  assert.match(render(partial), /Fixture Brand/);
  assert.doesNotMatch(render(initialFeed), /restricts? access/);
  assert.doesNotMatch(render({ ...initialFeed, restrictedSources: 0 }), /restricts? access/);
});

test('first render limits rows on a long feed', () => {
  const items = Array.from({ length: 9 }, (_, i) => ({ ...item, id: `row-${i}` }));
  const html = render({ ...initialFeed, items });
  assert.equal(html.match(/scope="row"/g).length, 8);
  assert.match(html, /aria-expanded="false">Show more records/);
});

test('poll failures preserve good records, hidden tabs pause, and a valid response restores the feed', async () => {
  const timers = new Map(), listeners = new Map(), states = [], requests = [];
  let effect, cursor = 0, timerId = 0;
  const document = { hidden: false, addEventListener: (name, callback) => listeners.set(name, callback), removeEventListener: name => listeners.delete(name) };
  const window = { setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; }, clearTimeout: id => timers.delete(id) };
  const react = { useMemo: fn => fn(), useEffect: fn => { effect = fn; }, useState(value) {
    const i = cursor++; states[i] ??= value; return [states[i], next => { states[i] = next; }];
  } };
  const outcomes = [{ ok: false }, { ok: true, json: async () => ({ ...initialFeed, items: [{ ...item, checkedAt: -1 }] }) }, { ok: true, json: async () => ({ items: [], checkedAt, stale: false }) }];
  const View = load(react, { window, document, fetch: async (url, options) => { requests.push([url, options]); return outcomes.shift(); } });
  View({ initialFeed, lang: 'EN' });
  const cleanup = effect();
  async function poll() {
    const tick = [...timers].find(([, timer]) => timer.delay === 60_000);
    assert.ok(tick); timers.delete(tick[0]); await tick[1].fn();
  }
  await poll();
  assert.equal(states[0], initialFeed);
  assert.equal(states[1], true);
  await poll();
  assert.equal(states[0], initialFeed);
  document.hidden = true; listeners.get('visibilitychange')();
  assert.equal(timers.size, 0);
  document.hidden = false; listeners.get('visibilitychange')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states[0].items.length, 0);
  assert.equal(states[1], false);
  assert.deepEqual(requests.map(([url]) => url), Array(3).fill('/api/withdrawals'));
  cleanup();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});
