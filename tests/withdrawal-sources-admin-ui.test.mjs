import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("../app/[adminPath]/WithdrawalSourcesSettings.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const brand = id => ({ brandId: id, brandName: id, brandUrl: `https://${id}.example.com/`, customUrl: null, effectiveUrl: `https://${id}.example.com/`, status: "pending", checkedAt: null, recordCount: 0 });
function harness(initialSources) {
  const hooks = [], calls = [], jsx = (type, props) => ({ type, props });
  let cursor, tree, tick, mount, cleanup, serverRows = initialSources;
  const mod = { exports: {} };
  const react = {
    useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = initial; return [hooks[i], v => { hooks[i] = v; }]; },
    useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
    useCallback(fn) { const i = cursor++; return hooks[i] ??= fn; },
    useEffect(fn) { const i = cursor++; if (!hooks[i]) { hooks[i] = true; mount = fn; } },
  };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, Error, Intl, document: { hidden: false },
    window: { setInterval(fn) { tick = fn; return 42; }, clearInterval() {} },
    require(name) {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "lucide-react" || name.endsWith(".css")) return {};
      throw new Error("Unexpected import " + name);
    },
  });
  async function request(path, method = "GET", body) {
    calls.push({ path, method, body });
    if (method === "PUT") {
      const row = serverRows.find(item => item.brandId === body.brandId);
      if (row.customUrl !== body.expectedUrl) throw Object.assign(new Error("来源已更改"), { status: 409 });
      serverRows = serverRows.map(item => item === row ? { ...row, customUrl: body.url } : item);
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
    const hit = nodes(tree).find(n => n.type === type && (!label || JSON.stringify(n.props.children).includes(label)));
    assert.ok(hit, label || type); return hit.props;
  }
  render();
  return { calls, find, settle, cleanup: () => cleanup(), refresh: async () => { tick(); await settle(); },
    change(type, value) { find(type).onChange({ target: { value } }); render(); },
    replace(rows) { serverRows = rows; },
    async submit() { find("form").onSubmit({ preventDefault() {} }); await settle(); },
    async click(label) { find("button", label).onClick(); await settle(); },
  };
}

test("saving a selected brand's URL and restoring its directory link writes only that brand", async t => {
  const h = harness([brand("one"), brand("two")]); t.after(h.cleanup); await h.settle();
  h.change("select", "two");
  h.change("input", "https://provider.example/withdrawals");
  await h.submit();
  assert.equal(h.find("input").value, "https://provider.example/withdrawals");
  await h.click("移除自定义来源");
  assert.equal(h.find("input").value, "");
  assert.deepEqual(h.calls.filter(c => c.method === "PUT").map(c => [c.body.brandId, c.body.url, c.body.expectedUrl]),
    [["two", "https://provider.example/withdrawals", null], ["two", null, "https://provider.example/withdrawals"]]);
});

test("status updates preserve a typed URL and guard against another admin changing its source", async t => {
  const row = brand("one"), h = harness([row]); t.after(h.cleanup); await h.settle();
  h.change("input", "https://draft.example/");
  h.replace([{ ...row, customUrl: "https://other.example/", status: "ok", recordCount: 5 }]);
  await h.submit(); // The server reports a concurrent change before the browser's next poll.
  assert.equal(h.find("input").value, "https://draft.example/");
  await h.refresh(); await h.submit();
  assert.equal(h.calls.filter(c => c.method === "PUT").length, 1, "a stale draft cannot overwrite the new source");
  await h.click("载入最新网址");
  assert.equal(h.find("input").value, "https://other.example/");
  assert.ok(h.calls.every(c => c.path === "/api/admin/withdrawal-sources"));
});


test("the admin distinguishes a regional block from a confirmed empty public list", async t => {
  const row = brand("one"), h = harness([{ ...row, status: "restricted" }]);
  t.after(h.cleanup); await h.settle();
  assert.ok(h.find("p", "这次未能读取提款列表"));
  assert.ok(h.find("p", "每 1 分钟自动重试"));
  assert.ok(h.find("dd", "未能读取"));
  h.replace([{ ...row, status: "empty" }]); await h.refresh();
  assert.ok(h.find("dd", "来源暂无提款记录"));
  assert.ok(h.find("dd", "0 条"));
  assert.throws(() => h.find("p", "这次未能读取提款列表"));
});

test("the admin displays the URL the checker really uses, independently of the brand visit link", async t => {
  const row = { ...brand("one"), brandUrl: "https://one.example.com/RF1234", effectiveUrl: "https://one.example.com/" };
  const h = harness([row]); t.after(h.cleanup); await h.settle();
  assert.equal(h.find("dd", "https://one.example.com/").children, row.effectiveUrl);
  h.replace([{ ...row, customUrl: row.brandUrl, effectiveUrl: row.brandUrl }]); await h.refresh();
  assert.equal(h.find("dd", "https://one.example.com/").children, row.brandUrl);
});
