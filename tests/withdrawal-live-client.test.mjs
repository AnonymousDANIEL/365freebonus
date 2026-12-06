import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../app/lib/withdrawal-live-client.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function target() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) { let set = listeners.get(type); if (!set) listeners.set(type, set = new Set()); set.add(fn); },
    removeEventListener(type, fn) { const set = listeners.get(type); set?.delete(fn); if (!set?.size) listeners.delete(type); },
    fire(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function harness({ supported = true, hidden = false, read = async () => {} } = {}) {
  let at = 0, seq = 0;
  const timers = new Map(), reads = [], sources = [], states = [];
  function set(fn, ms, repeat = false) {
    const id = ++seq; timers.set(id, { fn, ms, at: at + ms, repeat }); return id;
  }
  const clear = id => timers.delete(id);
  const window = {
    ...target(), setTimeout: (fn, ms) => set(fn, ms), setInterval: (fn, ms) => set(fn, ms, true),
    clearTimeout: clear, clearInterval: clear,
  };
  if (supported) window.EventSource = class FakeEventSource {
    constructor(url) { Object.assign(this, target()); this.url = url; this.readyState = 0; sources.push(this); }
    ready() { this.readyState = 1; this.fire('ready'); }
    fail() { this.readyState = 0; this.onerror?.(); }
    close() { this.readyState = 2; }
  };
  const document = { ...target(), hidden };
  const mod = { exports: {} };
  vm.runInNewContext(code, { window, document, module: mod, exports: mod.exports, Date: { now: () => at }, AbortController });
  const url = '/api/withdrawals/events?brand=fixture';
  const stop = mod.exports.subscribeWithdrawalChanges(url, signal => {
    reads.push({ at, signal }); return read(signal, reads.length);
  }, state => states.push(state));
  async function advance(ms) {
    const end = at + ms;
    for (let n = 0; ; n++) {
      if (n > 1000) throw Error('Timer loop');
      await settle();
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a,b) => a[1].at-b[1].at || a[0]-b[0])[0];
      if (!next) break;
      const [id,t] = next; at = t.at;
      if (!t.repeat) timers.delete(id); else t.at += t.ms;
      t.fn();
    }
    at = end;
    await settle();
  }
  function visible(yes) { document.hidden = !yes; document.fire('visibilitychange'); }
  return { reads, sources, states, timers, window, document, stop, advance, visible, url };
}

test('ready synchronizes the initial snapshot exactly once and a healthy silent stream performs no timed reads', async () => {
  const h = harness();
  assert.deepEqual(h.states,['connecting']); assert.equal(h.sources.length,1); assert.equal(h.sources[0].url,h.url);
  assert.equal(h.reads.length,0);
  const stream = h.sources[0]; stream.ready();
  await h.advance(0);
  assert.deepEqual(h.states,['connecting','live']);
  assert.equal(h.reads.length,1); assert.equal(h.timers.size,0);
  stream.fire('heartbeat'); await h.advance(15 * 60_000); assert.equal(h.reads.length,1);
  stream.fire('change'); await h.advance(100); assert.equal(h.reads.length,2);
  h.stop();
  assert.equal(stream.readyState,2); assert.equal(h.timers.size,0);
  assert.equal(h.document.listeners.size,0); assert.equal(h.window.listeners.size,0);
  stream.fire('change'); stream.fail(); await h.advance(60_000); assert.equal(h.reads.length,2);
});

test('bursts coalesce and changes received during a read schedule exactly one trailing snapshot', async () => {
  const first = deferred(), h = harness({ read: (_, n) => n === 1 ? first.promise : Promise.resolve() });
  const stream = h.sources[0]; stream.ready(); await h.advance(0);
  for (let i = 0; i < 50; i++) stream.fire('change');
  await h.advance(2_000); assert.equal(h.reads.length,1);
  first.resolve(); await h.advance(0); assert.deepEqual(h.reads.map(r => r.at),[0,2000]);
  for (let i = 0; i < 50; i++) stream.fire('change');
  await h.advance(749); assert.equal(h.reads.length,2);
  await h.advance(1); assert.equal(h.reads.length,3);
  await h.advance(100_000); assert.equal(h.reads.length,3); h.stop();
});

test('a disconnection falls back temporarily and reconnect readiness catches up once before returning to idle', async () => {
  const h = harness(), original = h.sources[0];
  original.ready(); await h.advance(1_000); assert.equal(h.reads.length,1);
  original.fail(); assert.equal(original.readyState,2); assert.equal(h.states.at(-1),'reconnecting');
  await h.advance(0); assert.equal(h.reads.length,2);
  await h.advance(2_000); const replacement = h.sources[1]; assert.ok(replacement);
  original.fire('change'); original.ready(); await h.advance(200); assert.equal(h.reads.length,2);
  replacement.ready(); await h.advance(0); assert.equal(h.reads.length,3); assert.equal(h.states.at(-1),'live');
  assert.equal(h.timers.size,0); h.window.fire('online'); await h.advance(120_000);
  assert.equal(h.sources.length,2); assert.equal(h.reads.length,3); h.stop();
});

test('hidden tabs close streams and abort pending snapshots, then catch up with a fresh subscription when visible', async () => {
  const waiting = deferred(), h = harness({ hidden:true, read: (_, n) => n === 1 ? waiting.promise : Promise.resolve() });
  await h.advance(60_000); assert.equal(h.reads.length,0); assert.equal(h.sources.length,0);
  h.visible(true); const before = h.sources[0]; before.ready(); await h.advance(0);
  h.visible(false); assert.ok(h.reads[0].signal.aborted); assert.equal(before.readyState,2); assert.equal(h.timers.size,0);
  before.fail(); h.window.fire('online'); await h.advance(60_000); assert.equal(h.sources.length,1);
  h.visible(true); h.sources[1].ready(); await h.advance(0); assert.equal(h.reads.length,2);
  waiting.reject(Error('late obsolete failure')); await h.advance(120_000); assert.equal(h.reads.length,2);
  h.stop();
});

test('an unsupported browser uses a fallback only while visible and stops on cleanup', async () => {
  const h = harness({ supported:false });
  await h.advance(0); assert.equal(h.states.at(-1),'fallback'); assert.equal(h.reads.length,1);
  await h.advance(90_000); assert.equal(h.reads.length,4); assert.equal(h.sources.length,0);
  h.visible(false); await h.advance(90_000); assert.equal(h.reads.length,4); assert.equal(h.timers.size,0);
  h.visible(true); await h.advance(0); assert.equal(h.reads.length,5);
  h.stop(); await h.advance(90_000); assert.equal(h.reads.length,5);
});

test('a stalled connection without a ready frame unwinds and falls back, then resumes cleanly', async () => {
  const h = harness();
  await h.advance(12_000); assert.equal(h.sources[0].readyState,2); assert.equal(h.states.at(-1),'reconnecting');
  assert.equal(h.reads.length,1); await h.advance(2_000);
  assert.equal(h.sources.length,2); h.sources[1].ready(); await h.advance(0);
  assert.equal(h.states.at(-1),'live'); assert.equal(h.reads.length,2); assert.equal(h.timers.size,0); h.stop();
});

test('failed reads retry with capped backoff without another event, then stop immediately upon success', async () => {
  const h = harness({ read: async (_, n) => { if(n <= 7) throw Error('temporary'); } });
  h.sources[0].ready(); await h.advance(92_000);
  assert.deepEqual(h.reads.map(r => r.at),[0,1000,3000,7000,15000,31000,61000,91000]);
  await h.advance(180_000); assert.equal(h.reads.length,8); assert.equal(h.timers.size,0); h.stop();
});

test('the deadline aborts a hung read and its snapshot retries', async () => {
  const h = harness({ read: (signal,n) => n === 1 ? new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Error('aborted')), { once:true });
  }) : Promise.resolve() });
  h.sources[0].ready(); await h.advance(15_000);
  assert.ok(h.reads[0].signal.aborted); assert.equal(h.reads.length,1);
  await h.advance(1_000); assert.equal(h.reads.length,2); h.stop();
});
