import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as withdrawalFormat from "../app/lib/withdrawal-format.ts";

const code = ts.transpileModule(readFileSync(new URL("../app/[adminPath]/WithdrawalSourcesSettings.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const brand = id => ({ brandId: id, brandName: id, brandUrl: `https://${id}.example.com/`, customUrl: null, effectiveUrl: null, status: "unconfigured", checkedAt: null, verifiedAt: null, nextCheckAt: null, recentRecords: [], recordCount: 0 });
function harness(initialSources, getRecords) {
  const hooks = [], calls = [], jsx = (type, props) => ({ type, props });
  let cursor, tree, tick, mount, cleanup, state, serverRows = initialSources;
  const mod = { exports: {} };
  const react = {
    useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = initial; return [hooks[i], v => { hooks[i] = typeof v === "function" ? v(hooks[i]) : v; }]; },
    useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
    useCallback(fn) { const i = cursor++; return hooks[i] ??= fn; },
    useEffect(fn) { const i = cursor++; if (!hooks[i]) { hooks[i] = true; mount = fn; } },
  };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, Error, Intl, document: { hidden: false },
    window: {},
    require(name) {
      if (name === "../lib/withdrawal-live-client") return { subscribeWithdrawalChanges(url, read, onState) {
        assert.equal(url, "/api/admin/withdrawal-sources/events");
        const request = new AbortController(); state = onState;
        tick = () => read(request.signal); state("live"); void tick(); return () => request.abort();
      } };
      if (name === "../lib/withdrawal-format") return withdrawalFormat;
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "lucide-react" || name.endsWith(".css")) return {};
      throw new Error("Unexpected import " + name);
    },
  });
  async function request(path, method = "GET", body) {
    calls.push({ path, method, body });
    if (path.includes("?recordsFor=")) return getRecords(decodeURIComponent(path.split("?recordsFor=")[1]));
    if (method === "PUT") {
      const row = serverRows.find(item => item.brandId === body.brandId);
      if (row.customUrl !== body.expectedUrl) throw Object.assign(new Error("来源已更改"), { status: 409 });
      serverRows = serverRows.map(item => item === row ? { ...row, customUrl: body.url, effectiveUrl: body.url, status: body.url ? "pending" : "unconfigured", recentRecords: [], recordCount: 0 } : item);
    }
    return { sources: serverRows };
  }
  function render() {
    cursor = 0; tree = mod.exports.default({ request, signInPath: "/fixture-login" });
    if (mount) { cleanup = mount(); mount = null; }
  }
  async function settle() { await new Promise(resolve => setImmediate(resolve)); render(); }
  function nodes(value, list = []) {
    if (Array.isArray(value)) value.forEach(item => nodes(item, list));
    else if (value && typeof value === "object") { list.push(value); nodes(value.props?.children, list); }
    return list;
  }
  function find(type, label) {
    const hit = nodes(tree).find(n => n.type === type && (!label || n.props["aria-label"] === label ||
      n.props.type === label || JSON.stringify(n.props.children ?? "").includes(label)));
    assert.ok(hit, label || type); return hit.props;
  }
  render();
  return { calls, find, settle, cleanup: () => cleanup(), refresh: async () => { await tick(); await settle(); }, notifyState(value) { state(value); render(); },
    change(type, value) { find("input", type).onChange({ target: { value } }); render(); },
    replace(rows) { serverRows = rows; },
    async submit() { find("form").onSubmit({ preventDefault() {} }); await settle(); },
    async click(label) { find("button", label).onClick(); await settle(); },
  };
}


test("brand selection, saving and removing a source never fall back to the directory visit URL", async t => {
  const h = harness([brand("first"), brand("second")]); t.after(h.cleanup); await h.settle();
  await h.click("second");
  assert.equal(h.find("input", "url").value, "");
  h.change("url", "https://provider.example/withdrawals"); await h.submit();
  assert.equal(h.find("input", "url").value, "https://provider.example/withdrawals");
  await h.click("移除来源");
  assert.equal(h.find("input", "url").value, "");
  assert.ok(h.find("p", "后台才会开始检查"));
  assert.ok(h.find("span", "此品牌已停止检查"));
  assert.deepEqual(h.calls.filter(c => c.method === "PUT").map(c => [c.body.brandId, c.body.url, c.body.expectedUrl]),
    [["second", "https://provider.example/withdrawals", null], ["second", null, "https://provider.example/withdrawals"]]);
});

test("status updates, filtering and switching cannot corrupt an unsaved source", async t => {
  const row = brand("first"), second = brand("second"), h = harness([row, second]); t.after(h.cleanup); await h.settle();
  h.change("url", "https://draft.example/");
  h.change("search", "SECOND"); assert.throws(() => h.find("button", "first"));
  await h.click("second"); assert.equal(h.find("input", "url").value, "");
  await h.click("清除搜索"); await h.click("first"); assert.equal(h.find("input", "url").value, "https://draft.example/");
  h.replace([{ ...row, customUrl: "https://other.example/", status: "empty" }, second]);
  await h.submit(); // A concurrent admin save completed after the previous refresh.
  assert.equal(h.find("input", "url").value, "https://draft.example/");
  await h.refresh(); await h.submit(); assert.equal(h.calls.filter(c => c.method === "PUT").length, 1);
  await h.click("载入最新网址"); assert.equal(h.find("input", "url").value, "https://other.example/");
  assert.ok(h.calls.every(c => c.path === "/api/admin/withdrawal-sources"));
});

test("restricted, empty, unsupported and unconfigured sources have distinct results with no invented rows", async t => {
  const row = { ...brand("first"), customUrl: "https://feed.example/", nextCheckAt: 1796529600000 };
  const h = harness([{ ...row, status: "restricted" }]); t.after(h.cleanup); await h.settle();
  assert.ok(h.find("p", "每 1 分钟自动重试")); assert.throws(() => h.find("table"));
  assert.ok(h.find("dd", "后台自动重试")); assert.throws(() => h.find("dt", "下次重试"));
  h.replace([{ ...row, status: "empty" }]); await h.refresh(); assert.ok(h.find("p", "目前没有记录")); assert.ok(h.find("span", "0 条"));
  h.replace([{ ...row, status: "unsupported" }]); await h.refresh(); assert.ok(h.find("p", "没有可识别的公开提款列表"));
  h.replace([brand("first")]); await h.refresh(); assert.ok(h.find("dd", "未设置来源"));
  assert.throws(() => h.find("table")); assert.throws(() => h.find("p", "每 1 分钟自动重试"));
});

test("verified records show grouped amounts and games, keeping check times separate as change notifications update the selected brand", async t => {
  const row = { ...brand("first"), customUrl: "https://safe-feed.example/", recordCount: 2, verifiedAt: 1796529600000,
    recentRecords: [{ id: "first", amount: "1234567.89", currency: "MYR", game: "JILI", occurredAt: null }, { id: "second", amount: "11.30", currency: "SGD", game: null, occurredAt: 1796529600000 }] };
  const h = harness([{ ...row, status: "ok" }]); t.after(h.cleanup); await h.settle();
  assert.ok(h.find("td", "1,234,567.89")); assert.ok(h.find("td", "SGD"));
  assert.ok(h.find("dd", "检测到变化即更新")); assert.throws(() => h.find("dt", "下次计划检查"));
  h.notifyState("reconnecting"); assert.ok(h.find("dd", "正在重连")); assert.ok(h.find("td", "JILI"));
  h.notifyState("live");
  assert.ok(h.find("th", "游戏")); assert.ok(h.find("td", "JILI")); assert.ok(h.find("td", "—"));
  assert.throws(() => h.find("th", "来源公布时间")); assert.ok(h.find("span", "上次同步时的成功读取")); assert.ok(h.find("table"));
  const update = { ...row, status: "ok", verifiedAt: row.verifiedAt + 60_000,
    recentRecords: [{ id: "new", amount: "1000.00", currency: "MYR", game: "MEGA888", occurredAt: null }, row.recentRecords[0]] };
  h.replace([update]); await h.refresh();
  const refreshed = h.find("tbody").children;
  assert.deepEqual(Array.from(refreshed, tr => tr.props.children[1].props.children), ["MEGA888", "JILI"]);
  assert.ok(h.find("td", "1,000.00")); assert.equal(refreshed[0].props.children[0].props.children[2], "1,000.00");
  h.replace([{ ...row, status: "failed" }]); await h.refresh();
  assert.ok(h.find("p", "未能完成读取")); assert.ok(h.find("td", "1,234,567.89"));
  h.change("search", "nobody"); assert.ok(h.find("p", "没有匹配的品牌"));
});

const rows = Array.from({ length: 13 }, (_, i) => ({ id: "wd-" + i, game: "Studio " + i, amount: `51${String(i).padStart(2, "0")}.90`, currency: "MYR", occurredAt: null }));
const withRecords = id => ({ ...brand(id), customUrl: "https://feeds.example/" + id, status: "ok",
  recordCount: rows.length, recentRecords: rows.slice(0, 10), verifiedAt: 1680000000000 });

test("full records load only on demand and can be collapsed back to the ten-row preview", async t => {
  const a = withRecords("A/B");
  const h = harness([a], id => ({ brandId: id, verifiedAt: a.verifiedAt, records: rows })); t.after(h.cleanup); await h.settle();
  assert.equal(h.calls.length, 1); assert.throws(() => h.find("td", "5,112.90"));
  await h.click("查看全部 13 条"); assert.ok(h.find("td", "5,112.90"));
  assert.equal(h.calls[1].path, "/api/admin/withdrawal-sources?recordsFor=A%2FB");
  await h.click("收起记录"); assert.throws(() => h.find("td", "5,112.90")); assert.ok(h.find("td", "5,109.90"));
});

test("an expanded list stays open and refreshes new amounts and games on the next change notification", async t => {
  let source = withRecords("Current"), all = rows;
  const h = harness([source], () => ({ brandId: source.brandId, verifiedAt: source.verifiedAt, records: all }));
  t.after(h.cleanup); await h.settle(); await h.click("查看全部 13 条");
  assert.ok(h.find("td", "Studio 12")); await h.refresh();
  assert.equal(h.calls.filter(c => c.path.includes("?recordsFor=")).length, 1);
  const top = { id: "new", game: "MEGA888", amount: "999.00", currency: "MYR", occurredAt: null };
  all = [top, ...rows]; source = { ...source, verifiedAt: source.verifiedAt + 60_000, recordCount: all.length, recentRecords: all.slice(0, 10) };
  h.replace([source]); await h.refresh();
  assert.ok(h.find("button", "收起记录")); assert.ok(h.find("td", "5,112.90")); assert.ok(h.find("td", "999.00"));
  assert.deepEqual(Array.from(h.find("tbody").children, tr => tr.props.children[1].props.children), all.map(r => r.game));
});

test("a change at another brand never reloads an expanded, unchanged selection even when its check time advances", async t => {
  let a = { ...withRecords("A"), revision: "a1" }, b = { ...withRecords("B"), revision: "b1" };
  const h = harness([a, b], () => ({ brandId: a.brandId, revision: a.revision, verifiedAt: a.verifiedAt + 10_000, records: rows }));
  t.after(h.cleanup); await h.settle(); await h.click("查看全部 13 条");
  assert.ok(h.find("td", "5,112.90")); assert.ok(h.find("button", "收起记录"));
  a = { ...a, verifiedAt: a.verifiedAt + 20_000 }; b = { ...b, revision: "b2" };
  h.replace([a, b]); await h.refresh();
  assert.equal(h.calls.filter(c => c.path.includes("?recordsFor=")).length, 1);
  assert.ok(h.find("button", "收起记录"));
  a = { ...a, revision: "a2" }; h.replace([a, b]); await h.refresh();
  assert.equal(h.calls.filter(c => c.path.includes("?recordsFor=")).length, 2);
  assert.ok(h.find("td", "5,112.90"));
});

test("a late full-list response cannot cross brands or appear on a different verified snapshot", async t => {
  const a = withRecords("Brand A"), b = withRecords("Brand B"), pending = [];
  const h = harness([a, b], () => new Promise(resolve => { pending.push(resolve); })); t.after(h.cleanup); await h.settle();
  await h.click("查看全部 13 条"); assert.equal(h.find("button", "正在读取全部记录").disabled, true);
  await h.click("Brand B"); pending.shift()({ brandId: a.brandId, verifiedAt: a.verifiedAt, records: rows }); await h.settle();
  assert.throws(() => h.find("td", "5,112.90")); await h.click("Brand A"); assert.throws(() => h.find("td", "5,112.90"));
  await h.click("查看全部 13 条");
  h.replace([{ ...a, verifiedAt: a.verifiedAt + 60000 }, b]); await h.refresh();
  pending.shift()({ brandId: a.brandId, verifiedAt: a.verifiedAt, records: rows }); await h.settle();
  assert.throws(() => h.find("td", "5,112.90")); assert.ok(h.find("td", "5,109.90"));
  pending.shift()({ brandId: a.brandId, verifiedAt: a.verifiedAt + 60_000, records: rows }); await h.settle();
  assert.ok(h.find("td", "5,112.90")); assert.ok(h.find("button", "收起记录"));
});

test("full-list errors keep the preview and provide an auth handoff; mismatched replies are never shown", async t => {
  const a = withRecords("Brand A"); let forbidden = true;
  const h = harness([a], () => {
    if (forbidden) throw Object.assign(new Error("登录已失效"), { status: 401 });
    return { brandId: "Brand B", verifiedAt: a.verifiedAt, records: rows };
  }); t.after(h.cleanup); await h.settle();
  await h.click("查看全部 13 条"); assert.ok(h.find("td", "5,100.90")); assert.ok(h.find("a", "重新登入"));
  assert.throws(() => h.find("td", "5,112.90")); forbidden = false;
  await h.click("查看全部 13 条"); assert.ok(h.find("p", "提款记录已更新")); assert.throws(() => h.find("td", "5,112.90"));
});
