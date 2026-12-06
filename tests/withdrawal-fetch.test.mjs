import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {EventEmitter} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import https from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import ts from 'typescript';

const fixture = mkdtempSync(path.join(tmpdir(), '365-withdrawal-fetch-'));
const filename = path.join(fixture, 'fetch.cjs');
writeFileSync(filename, ts.transpileModule(readFileSync(new URL('../app/lib/withdrawal-fetch.ts', import.meta.url), 'utf8'),
  {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText);
const {fetchWithdrawalSource} = createRequire(import.meta.url)(filename);
test.after(() => rmSync(fixture, {recursive: true, force: true}));

const base = 'https://brand.example';
function publicSite(t, replies, addresses = [{address: '8.8.8.8', family: 4}]) {
  const calls = [];
  t.mock.method(dns, 'lookup', async () => addresses);
  t.mock.method(https, 'request', (url, options, cb) => {
    const req = new EventEmitter();
    req.end = body => {
      options.lookup(url.hostname, {all: true}, (error, bound) => {
        if (error) { req.emit('error', error); return; }
        calls.push({url, options, body, bound});
        const reply = replies[calls.length - 1];
        const res = Readable.from(reply.chunks ?? [Buffer.from('{"withdraw":[]}')]);
        res.statusCode = reply.status ?? 200;
        res.headers = {'content-type': 'text/html; charset=utf-8', ...reply.headers};
        cb(res);
      });
    };
    return req;
  });
  return calls;
}

test('a public widget request posts only its two fixed fields and reads gzipped JSON served as HTML', async t => {
  const text = '{"withdraw":[]}';
  const calls = publicSite(t, [{chunks: [gzipSync(text)], headers: {'content-encoding': 'gzip'}}]);
  const url = base + '/getLiveStat.php';
  assert.deepEqual(await fetchWithdrawalSource(url, {allowedOrigins: [base], walletMerchantId: '103'}),
    {url, contentType: 'text/html', text});
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.agent, false);
  assert.deepEqual(calls[0].bound, [{address: '8.8.8.8', family: 4}]);
  assert.equal(calls[0].body, 'background=1&mId=103');
  assert.equal(calls[0].options.headers.cookie, undefined);
  assert.equal(calls[0].options.headers.authorization, undefined);
});

test('a public document may redirect inside its brand origin and reports its final URL', async t => {
  const calls = publicSite(t, [{status: 302, headers: {location: '/latest'}}, {}]);
  assert.equal((await fetchWithdrawalSource(base)).url, base + '/latest');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.options.method === 'GET' && c.body === undefined));
});

test('POST redirects and foreign GET redirects never receive a second request', async t => {
  const calls = publicSite(t, [
    {status: 307, headers: {location: '/another'}},
    {status: 302, headers: {location: 'https://different.example/list'}},
  ]);
  await assert.rejects(fetchWithdrawalSource(base + '/getLiveStat.php', {walletMerchantId: '103'}));
  await assert.rejects(fetchWithdrawalSource(base));
  assert.equal(calls.length, 2);
});

test('an unapproved starting origin, URL credentials, non-HTTPS targets and non-widget POSTs are rejected before I/O', async t => {
  const outgoing = t.mock.method(https, 'request', () => { throw new Error('unexpected request'); });
  for (const [url, options] of [
    [base, {allowedOrigins: ['https://different.example']}], ['http://brand.example/'], ['https://user:pass@brand.example/'],
    ['https://127.0.0.1/'], ['https://[::1]/'], ['https://brand.local/'], ['https://brand.example:3000/'],
    [base + '/different', {walletMerchantId: '103'}], [base + '/getLiveStat.php?a=b', {walletMerchantId: '103'}],
    [base + '/getLiveStat.php', {walletMerchantId: '1&other=value'}],
  ]) await assert.rejects(fetchWithdrawalSource(url, options));
  assert.equal(outgoing.mock.callCount(), 0);
});

for (const [address, family] of [['127.0.0.1', 4], ['169.254.169.254', 4], ['::ffff:127.0.0.1', 6], ['2002:7f00:1::1', 6], ['fc00::5', 6]]) {
  test('mixed public DNS answers with a reserved address are refused: ' + address, async t => {
    const calls = publicSite(t, [], [{address: '8.8.8.8', family: 4}, {address, family}]);
    await assert.rejects(fetchWithdrawalSource(base));
    assert.equal(calls.length, 0);
  });
}

test('body limits apply on the wire and after decompression; partial status or binary content is rejected', async t => {
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1);
  publicSite(t, [{chunks: [oversized]}, {chunks: [gzipSync(oversized)], headers: {'content-encoding': 'gzip'}},
    {status: 206}, {headers: {'content-type': 'image/png'}}]);
  for (let i = 0; i < 4; i++) await assert.rejects(fetchWithdrawalSource(base));
});

test('caller cancellation stops work before DNS', async t => {
  const calls = publicSite(t, []);
  await assert.rejects(fetchWithdrawalSource(base, {signal: AbortSignal.abort()}));
  assert.equal(calls.length, 0);
});

test('valid provider Retry-After is propagated for throttling and unavailable responses', async t => {
  const instant = Date.UTC(2026, 11, 7);
  t.mock.method(Date, 'now', () => instant);
  publicSite(t, [{status:429, headers:{'retry-after':'120'}},{status:503,headers:{'retry-after':new Date(instant+240000).toUTCString()}},
    {status:403,headers:{'retry-after':'500'}}]);
  await assert.rejects(fetchWithdrawalSource(base), e => e.retryAfterAt === instant + 120000);
  await assert.rejects(fetchWithdrawalSource(base), e => e.retryAfterAt === instant + 240000);
  await assert.rejects(fetchWithdrawalSource(base), e => !e.retryAfterAt);
});
