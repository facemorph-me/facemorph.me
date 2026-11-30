// The deployed entry in workerd (fm-9dz): HTMLRewriter puts the bar and popup into the docs pages and the API root
// before switch-off, other responses pass through byte for byte, and after switch-off no request leaves the Worker.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const fromMiniflare = createRequire(createRequire(import.meta.url).resolve('miniflare'));
const supported = fromMiniflare('workerd').compatibilityDate;
const DOCS =
  '<!doctype html><html><head><title>API Docs | Checkface</title></head><body><h1>API</h1></body></html>';
function runtime(mode, outbound) {
  return new Miniflare({
    modules: true,
    scriptPath: fileURLToPath(new URL('./entry.mjs', import.meta.url)),
    modulesRules: [{ type: 'ESModule', include: ['**/*.mjs'], fallthrough: true }],
    compatibilityDate: supported < '2026-09-16' ? supported : '2026-09-16',
    cf: false,
    bindings: { MODE: mode },
    outboundService: outbound,
  });
}

test('before switch-off: the popup on HTML pages, everything else unchanged, every request to its origin', async () => {
  const seen = [];
  const mf = runtime('notice', async (request) => {
    seen.push(new URL(request.url).host + new URL(request.url).pathname);
    const path = new URL(request.url).pathname;
    if (path === '/')
      return new Response(
        new URL(request.url).host === 'checkface.facemorph.me' ? DOCS : 'It works',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
    return Response.json({ value: 'test' }, { headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  try {
    const docs = await mf.dispatchFetch('https://checkface.facemorph.me/');
    const html = await docs.text();
    assert.equal(docs.status, 200);
    assert.match(html, /<body><style>/, 'the bar and popup open the body');
    assert.match(html, /The FaceMorph API switches off on Saturday 5 December 2026/);
    assert.match(html, /docker compose -f self-host\/compose.yml up/);
    assert.match(html, /<h1>API<\/h1><\/body>/, 'the page itself is kept');
    assert.equal(docs.headers.get('Sunset'), 'Fri, 04 Dec 2026 13:00:00 GMT');
    const root = await (await mf.dispatchFetch('https://api.facemorph.me/')).text();
    assert.match(root, /^It works<style>/, 'a page without <body> gets the popup appended');
    const json = await mf.dispatchFetch('https://api.facemorph.me/api/hashdata/?value=test');
    assert.deepEqual(await json.json(), { value: 'test' });
    assert.equal(json.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(json.headers.get('Link'), /rel="sunset"/);
    assert.deepEqual(seen, [
      'checkface.facemorph.me/',
      'api.facemorph.me/',
      'api.facemorph.me/api/hashdata/',
    ]);
  } finally {
    await mf.dispose();
  }
});

test('after switch-off: the Worker answers alone', async () => {
  const mf = runtime('off', async () => assert.fail('an origin was contacted after switch-off'));
  try {
    const face = await mf.dispatchFetch('https://api.facemorph.me/api/face/?value=x');
    assert.equal(face.status, 410);
    assert.equal(face.headers.get('Content-Type'), 'image/svg+xml');
    await face.arrayBuffer();
    const docs = await mf.dispatchFetch('https://checkface.facemorph.me/api', {
      headers: { Accept: 'text/html' },
    });
    assert.equal(docs.status, 410);
    assert.match(await docs.text(), /was switched off/);
  } finally {
    await mf.dispose();
  }
});
