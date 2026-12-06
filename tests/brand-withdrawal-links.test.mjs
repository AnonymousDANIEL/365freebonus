import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const project = fileURLToPath(new URL("../", import.meta.url));
const fixture = mkdtempSync(path.join(tmpdir(), "brand-withdrawal-links-"));
const require = createRequire(path.join(fixture, "tests.cjs"));
symlinkSync(path.join(project, "node_modules"), path.join(fixture, "node_modules"), "dir");
writeFileSync(path.join(fixture, "package.json"), '{"type":"commonjs"}');
const compiled = new Set();
function compile(relative) {
  relative = path.normalize(relative);
  if (compiled.has(relative)) return;
  compiled.add(relative);
  const target = path.join(fixture, relative + ".js");
  mkdirSync(path.dirname(target), { recursive: true });
  if (relative === "app/chatgpt-auth") {
    writeFileSync(target, "exports.getChatGPTUser = async () => ({id: 'fixture-editor'});");
    return;
  }
  const text = readFileSync(path.join(project, relative + ".ts"), "utf8");
  for (const { fileName } of ts.preProcessFile(text).importedFiles) {
    if (fileName.startsWith(".")) compile(path.join(path.dirname(relative), fileName));
  }
  writeFileSync(target, ts.transpileModule(text, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText);
}
const entries = ["app/api/admin/brands/route", "app/api/admin/brands/[id]/route",
  "app/api/admin/withdrawal-sources/route", "app/api/directory/route", "app/lib/server-directory",
  "app/lib/withdrawal-source", "app/lib/withdrawal-store", "app/api/withdrawals/route"];
entries.forEach(compile);
const [brands, brandEdit, sources, publicDirectory, repository, reader, withdrawalStore, publicFeed] = entries.map(entry => require("./" + entry + ".js"));
const origin = "https://directory.example";
const env = Object.fromEntries(["DATA_DIR", "APP_URL"].map(k => [k, process.env[k]]));
process.env.DATA_DIR = path.join(fixture, "data");
process.env.APP_URL = origin;
test.after(() => {
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined) delete process.env[key]; else process.env[key] = val;
  }
  rmSync(fixture, { recursive: true, force: true });
});

const visit = "https://visit.example/RF123";
const sourceA = "https://provider.example/withdrawals-a", sourceB = "https://provider.example/withdrawals-b";
const change = (url, expectedUrl = null) => ({ withdrawalSourceChange: { url, expectedUrl } });
function body(slug, overrides = {}) {
  return { name: slug, slug, category: "All", tagline: "Brand", description: "Independent directory entry.",
    color: "#aabbcc", icon: "sparkles", imageUrl: "", featured: false, published: true,
    sortOrder: 12, link: visit, ...overrides };
}
const request = (endpoint, method, data) => new Request(origin + endpoint, {
  method, headers: { "content-type": "application/json", origin }, body: JSON.stringify(data),
});
const create = async form => {
  const res = await brands.POST(request("/api/admin/brands", "POST", form));
  const data = await res.json(); assert.equal(res.status, 201, JSON.stringify(data)); return data.brand;
};
const update = (id, form) => brandEdit.PUT(request("/api/admin/brands/" + id, "PUT", form), { params: Promise.resolve({ id }) });
const privateRows = async () => (await (await brands.GET()).json()).brands;
const sourceRows = async () => (await (await sources.GET(new Request(origin + "/api/admin/withdrawal-sources"))).json()).sources;

test("brand editor saves the private withdrawal source beside the public visit link and never publishes it", async () => {
  const form = body("private-field", change(sourceA));
  const brand = await create(form);
  assert.equal(brand.withdrawalUrl, sourceA);
  assert.equal((await privateRows()).find(x => x.id === brand.id).withdrawalUrl, sourceA);
  const panel = (await sourceRows()).find(x => x.brandId === brand.id);
  assert.equal(panel.brandUrl, visit); assert.equal(panel.customUrl, sourceA);
  const directory = await (await publicDirectory.GET(new Request(origin + "/api/directory"))).json();
  const card = directory.brands.find(x => x.id === brand.id);
  const detail = repository.readPublicBrandBySlug(brand.slug);
  for (const value of [card, detail]) {
    assert.equal(value.link, visit);
    assert.equal("withdrawalUrl" in value, false);
    assert.equal("withdrawalSourceChange" in value, false);
  }
  assert.ok(!JSON.stringify([directory, detail]).includes(sourceA));
});

test("stale source edits conflict atomically, while unrelated changes preserve the current independent source", async () => {
  const form = body("concurrent-edit");
  const { id } = await create({ ...form, ...change(sourceA) });
  const newVisit = "https://new-visit.example/RF456";
  const edited = await sources.PUT(request("/api/admin/withdrawal-sources", "PUT",
    { brandId: id, url: sourceB, expectedUrl: sourceA }));
  assert.equal(edited.status, 200);
  const unrelated = await update(id, { ...form, link: newVisit });
  assert.equal(unrelated.status, 200);
  assert.equal((await unrelated.json()).brand.withdrawalUrl, sourceB);
  const conflict = await update(id, { ...form, name: "stale edit", ...change(sourceA, null) });
  assert.equal(conflict.status, 409);
  const stored = (await privateRows()).find(x => x.id === id);
  assert.deepEqual([stored.name, stored.link, stored.withdrawalUrl], [form.name, newVisit, sourceB]);
  const cleared = await update(id, { ...form, link: newVisit, ...change(null, sourceB) });
  assert.equal(cleared.status, 200);
  const after = (await sourceRows()).find(x => x.brandId === id);
  assert.deepEqual([after.brandUrl, after.customUrl, after.status], [newVisit, null, "unconfigured"]);
});

test("an unpublished draft can store a withdrawal source in advance and publish it without re-entering the source", async () => {
  const form = body("draft-source", { published: false });
  const draft = await create({ ...form, ...change(sourceB) });
  assert.equal(draft.withdrawalUrl, sourceB);
  assert.equal(repository.readPublicBrandBySlug(form.slug), null);
  assert.equal((await sourceRows()).some(x => x.brandId === draft.id), false);
  assert.equal((await update(draft.id, { ...form, published: true })).status, 200);
  const published = (await sourceRows()).find(x => x.brandId === draft.id);
  assert.equal(published.customUrl, sourceB);
  assert.equal(repository.readPublicBrandBySlug(form.slug).link, visit);
});

test("invalid withdrawal URLs cannot create a brand or partially save unrelated edits", async () => {
  const form = body("bad-source");
  const insecure = "http://provider.example/withdrawals";
  const denied = await brands.POST(request("/api/admin/brands", "POST", { ...form, ...change(insecure) }));
  assert.equal(denied.status, 400);
  assert.equal((await privateRows()).some(x => x.slug === form.slug), false);
  const created = await create(form);
  assert.equal(created.withdrawalUrl, null);
  const invalid = await update(created.id, { ...form, name: "must roll back", ...change("https://user:secret@provider.example/withdrawals") });
  assert.equal(invalid.status, 400);
  const preserved = (await privateRows()).find(x => x.id === created.id);
  assert.deepEqual([preserved.name, preserved.withdrawalUrl, preserved.link], [form.name, null, visit]);
});

test("an independently configured homepage becomes a sanitized public withdrawal list and clearing it removes the list", async t => {
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = path.join(fixture, "end-to-end-data");
  t.after(() => { process.env.DATA_DIR = previous; });
  const publicVisit = "https://visit.example/RF98765";
  const configured = "https://issuer.example/private-widget";
  const brand = await create(body("homepage-payouts", { link: publicVisit, ...change(configured) }));
  const [claim, ...others] = withdrawalStore.claimWithdrawalSources(50);
  assert.deepEqual(others, []);
  assert.deepEqual([claim.brandId, claim.url], [brand.id, configured]);
  const html = `<table><thead><tr><td colspan="3">Latest Successful Withdrawals</td></tr>
    <tr><th>Player</th><th>Amount (MYR)</th><th>Game provider</th></tr></thead><tbody>
    <tr><td>private-member PLAYER WITHDRAWAL</td><td>RM25.88</td><td>Game Studio</td></tr>
    <tr><td>topup-member PLAYER DEPOSIT</td><td>RM888.00</td><td>Game Studio</td></tr>
    <tr data-status="pending"><td>private-member PLAYER WITHDRAWAL</td><td>RM555.00</td><td>Game Studio</td></tr>
    <tr><td>private-member PLAYER WITHDRAWAL</td><td>RM50.10</td><td>Game Studio</td></tr>
    </tbody></table>`;
  const calls = [];
  const read = reader.createWithdrawalReader(async url => {
    calls.push(url); assert.equal(url, configured); return { url, contentType: "text/html", text: html };
  });
  assert.equal(withdrawalStore.finishWithdrawalCheck(claim, await read(claim.url)), true);
  assert.deepEqual(calls, [configured]);
  const published = publicFeed.GET(new Request(origin + "/api/withdrawals")); assert.equal(published.status, 200);
  assert.equal(published.headers.get("cache-control"), "no-store");
  const feed = await published.json();
  assert.deepEqual(feed.items.map(row => [row.brandName, row.currency, row.amount, row.game]),
    [["homepage-payouts", "MYR", "25.88", "Game Studio"], ["homepage-payouts", "MYR", "50.10", "Game Studio"]]);
  assert.doesNotMatch(JSON.stringify(feed), /issuer\.example|visit\.example|RF98765|member|legacyKey|888\.00|555\.00/);
  assert.equal((await sources.PUT(request("/api/admin/withdrawal-sources", "PUT",
    { brandId: brand.id, url: null, expectedUrl: configured }))).status, 200);
  assert.deepEqual((await publicFeed.GET(new Request(origin + "/api/withdrawals")).json()).items, []);
  assert.deepEqual(withdrawalStore.claimWithdrawalSources(50), []);
  assert.equal(repository.readPublicBrandBySlug(brand.slug).link, publicVisit);
});

test("public brand feed scopes rows and rejects ambiguous, private or unknown brands without falling back", async t => {
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = path.join(fixture, "brand-scoped-feed");
  t.after(() => { process.env.DATA_DIR = previous; });
  const alpha = await create(body("alpha-feed", change(sourceA)));
  const beta = await create(body("beta-feed", change(sourceB)));
  await create(body("no-source-feed"));
  await create(body("hidden-feed", { published: false, ...change(sourceA) }));
  const processed = new Set();
  for (let claims; (claims = withdrawalStore.claimWithdrawalSources(10)).length;) for (const claim of claims) {
    processed.add(claim.brandId);
    assert.ok([alpha.id,beta.id].includes(claim.brandId));
    withdrawalStore.finishWithdrawalCheck(claim, [{ key: 'private-reference', game: claim.brandId===alpha.id?'JILI':'META2',
      amount: '1.00', currency: 'MYR', occurredAt: null }]);
  }
  assert.equal(processed.size,2);
  const get = query => publicFeed.GET(new Request(origin + "/api/withdrawals" + query));
  const response = get("?brand=alpha-feed");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const alphaFeed = await response.json();
  assert.deepEqual(alphaFeed.items.map(r=>[r.brandSlug,r.game]), [["alpha-feed","JILI"]]);
  assert.doesNotMatch(JSON.stringify(alphaFeed),/META2|private-reference|provider\.example|visit\.example/);
  assert.deepEqual(await get("?brand=no-source-feed").json(), { items: [], checkedAt: null, stale: false });
  for (const value of ["?brand=", "?brand=alpha-feed&brand=beta-feed", "?brand=%20alpha-feed", "?brand=alpha%2Ffeed",
    "?brand=ALPHA-feed", "?brand="+ "a".repeat(101)]) {
    const r = get(value); assert.equal(r.status,400); assert.deepEqual(await r.json(), { error: "Invalid brand" });
  }
  for (const slug of ["missing-feed","hidden-feed"]) {
    const r=get("?brand="+slug); assert.equal(r.status,404); assert.deepEqual(await r.json(), { error: "Brand not found" });
  }
  const all = get(""); assert.equal(all.status,200);
  assert.deepEqual((await all.json()).items.map(r=>r.brandSlug).sort(), ["alpha-feed","beta-feed"]);
});

test("unchanged directory polls send an empty 304 and public edits invalidate the previous version", async () => {
  const first = await publicDirectory.GET(new Request(origin + "/api/directory"));
  const version = first.headers.get("etag");
  assert.ok(version);
  const poll = tag => publicDirectory.GET(new Request(origin + "/api/directory", { headers: { "If-None-Match": tag } }));
  const same = await poll(version);
  assert.equal(same.status, 304); assert.equal(await same.text(), "");
  const brand = await create(body("directory-poll-update"));
  const changed = await poll(version);
  assert.equal(changed.status, 200);
  assert.ok((await changed.json()).brands.some(item => item.id === brand.id));
  assert.notEqual(changed.headers.get("etag"), version);
});
