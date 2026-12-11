import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { createAppServer } from './server.mjs';

const page = await readFile(new URL('./public/index.html', import.meta.url));
const html = page.toString();
const assetDirectory = new URL('./public/assets/', import.meta.url);
const assets = await readdir(assetDirectory);
let externalCalls = 0;
const server = createAppServer({ env: {}, send: async () => { externalCalls++; throw new Error('Unexpected external request'); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
test.after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.equal(externalCalls, 0);
});
function request(target, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: target, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('HTML is compressed losslessly and always revalidated', async t => {
  for (const [encoding, decode] of [['br', brotliDecompressSync], ['gzip', gunzipSync], ['identity', value => value]]) {
    const result = await request('/', { 'Accept-Encoding': encoding });
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-encoding'], encoding === 'identity' ? undefined : encoding);
    assert.equal(result.headers['cache-control'], 'no-cache');
    assert.equal(result.headers.vary, 'Accept-Encoding');
    assert.equal(Number(result.headers['content-length']), result.body.length);
    assert.deepEqual(decode(result.body), page);
    if (encoding !== 'identity') assert.ok(result.body.length < 20000, 'HTML transfer must stay under 20 KB');
    t.diagnostic(encoding + ': ' + result.body.length + ' bytes');
  }
});

test('HEAD and conditional requests work for each compressed representation', async () => {
  const result = await request('/', { 'Accept-Encoding': 'br' });
  const head = await request('/index.html', { 'Accept-Encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-length'], result.headers['content-length']);
  assert.equal(head.headers.etag, result.headers.etag);
  const unchanged = await request('/', { 'Accept-Encoding': 'br', 'If-None-Match': 'W/' + result.headers.etag });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body.length, 0);
  const differentRepresentation = await request('/', { 'Accept-Encoding': 'identity', 'If-None-Match': result.headers.etag });
  assert.equal(differentRepresentation.status, 200);
  assert.notEqual(differentRepresentation.headers.etag, result.headers.etag);
});

test('compression negotiation honors explicitly disabled encodings', async () => {
  const plain = await request('/', { 'Accept-Encoding': 'br;q=0, gzip;q=0' });
  assert.deepEqual(plain.body, page);
  assert.equal(plain.headers['content-encoding'], undefined);
  const gzip = await request('/', { 'Accept-Encoding': 'br;q=0, gzip' });
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  const unacceptable = await request('/', { 'Accept-Encoding': '*;q=0' });
  assert.equal(unacceptable.status, 406);
});

test('all fonts and photos have valid hashes, MIME types, and immutable caching', async () => {
  assert.equal(assets.length, 8);
  const types = { woff2: 'font/woff2', svg: 'image/svg+xml', jpg: 'image/jpeg' };
  for (const name of assets) {
    const bytes = await readFile(new URL(name, assetDirectory));
    assert.equal(name.split('.')[1], createHash('sha256').update(bytes).digest('hex').slice(0, 12));
    const result = await request('/assets/' + name);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, bytes);
    assert.equal(result.headers['content-type'], types[name.split('.').at(-1)]);
    assert.equal(result.headers['cache-control'], 'public, max-age=31536000, immutable');
    const unchanged = await request('/assets/' + name, { 'If-None-Match': result.headers.etag });
    assert.equal(unchanged.status, 304);
    if (name.endsWith('.svg')) {
      const compressed = await request('/assets/' + name, { 'Accept-Encoding': 'br' });
      assert.deepEqual(brotliDecompressSync(compressed.body), bytes);
    }
  }
});

test('static inventory cannot expose application files or traverse folders', async () => {
  for (const target of ['/server.mjs', '/.env', '/lib/booking.mjs', '/assets/../server.mjs', '/assets/%2e%2e/server.mjs', '/assets/..%5cserver.mjs', '/assets/missing.000000000000.jpg']) {
    assert.equal((await request(target)).status, 404, target);
  }
  for (const target of ['/', '/assets/' + assets[0]]) {
    const result = await request(target, {}, 'POST');
    assert.equal(result.status, 405);
    assert.equal(result.headers.allow, 'GET, HEAD');
  }
});

test('HTML references resolve and both booking buttons keep their spacing', () => {
  const references = [...html.matchAll(/assets\/([a-z]+\.[a-f0-9]{12}\.(?:woff2|jpg|svg))/g)].map(match => match[1]);
  assert.equal(new Set(references).size, 8);
  for (const name of references) assert.ok(assets.includes(name));
  assert.equal(new Set(references.filter(name => name.endsWith('.woff2'))).size, 5);
  assert.equal((html.match(/rel="preload" as="font"/g) || []).length, 2);
  assert.ok(html.includes('.booking-form>button.full-width{margin-top:22px}'));
  assert.ok(!html.includes('.booking-form>button[type="submit"]{margin-top:22px}'));
  assert.equal((html.match(/class="button button-primary full-width"[^>]*type="submit"|type="submit"[^>]*class="button button-primary full-width"/g) || []).length, 2);
  assert.ok(!html.includes(';base64,'));
  assert.ok(html.includes('function parseUkrainianPhone('));
  assert.ok(html.includes('FormSubmit'));
  assert.ok(html.includes('Lead'));
});
