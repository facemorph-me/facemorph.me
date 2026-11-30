// The retired API's hosts, in Node (fm-9dz): the clock and MODE choose notice or off; before switch-off the origin's
// response passes through unchanged plus the notice headers; after it, nothing is fetched and each kind of request gets
// its notice. The HTML popup itself is checked in workerd (runtime.workerd.mjs), where HTMLRewriter exists.
import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { noticeResponse, offResponse, switchedOff } from './worker.mjs';
import { ANNOUNCED_AT, OFF_AT, OFF_DATE, RETIREMENT, SELF_HOST } from './notice.mjs';

test('switch-off is Saturday 5 December 2026 00:00 in Melbourne, and MODE overrides the clock', () => {
  assert.equal(new Date(OFF_AT).toISOString(), '2026-12-04T13:00:00.000Z');
  assert.equal(OFF_DATE, 'Saturday 5 December 2026');
  assert.equal(switchedOff({}, OFF_AT - 1), false);
  assert.equal(switchedOff({}, OFF_AT), true);
  assert.equal(switchedOff({ MODE: 'auto' }, OFF_AT + 1), true);
  assert.equal(switchedOff({ MODE: 'off' }, OFF_AT - 86_400_000), true);
  assert.equal(switchedOff({ MODE: 'notice' }, OFF_AT + 86_400_000), false);
});

test('before switch-off: the origin answers, unchanged, with Deprecation, Sunset and Link', async () => {
  const seen = [];
  const image = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
  const response = await noticeResponse(
    new Request('https://api.facemorph.me/api/face/?value=test&dim=64'),
    {
      fetchImpl: async (request) => {
        seen.push(request.url);
        return new Response(image, {
          headers: {
            'Content-Type': 'image/jpg',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=604800',
          },
        });
      },
    },
  );
  assert.deepEqual(seen, ['https://api.facemorph.me/api/face/?value=test&dim=64']);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
  assert.equal(response.headers.get('Content-Type'), 'image/jpg');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=604800');
  assert.equal(response.headers.get('Deprecation'), `@${ANNOUNCED_AT / 1000}`);
  assert.equal(response.headers.get('Sunset'), 'Fri, 04 Dec 2026 13:00:00 GMT');
  assert.match(response.headers.get('Link'), new RegExp(`<${RETIREMENT}>; rel="sunset"`));
  assert.match(response.headers.get('Access-Control-Expose-Headers'), /Sunset/);
});

test('before switch-off, an unreachable origin is a plain 502 that names the date, not a claim it is off', async () => {
  const response = await noticeResponse(new Request('https://api.facemorph.me/api/face/'), {
    fetchImpl: async () => {
      throw new TypeError('connect failed');
    },
  });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.match(text, /switches off for good on Saturday 5 December 2026/);
  assert.doesNotMatch(text, /was switched off/);
});

test('after switch-off: nothing is fetched, and each kind of request gets its notice', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('an origin was contacted after switch-off');
  try {
    const off = (url, init) => worker.fetch(new Request(url, init), { MODE: 'off' });
    const image = await off('https://api.facemorph.me/api/face/?value=test&dim=300');
    assert.equal(image.status, 410);
    assert.equal(image.headers.get('Content-Type'), 'image/svg+xml');
    assert.equal(image.headers.get('Access-Control-Allow-Origin'), '*');
    assert.match(await image.text(), /switched off/);
    for (const path of [
      '/api/morphframe/?from_value=a&to_value=b',
      '/api/gif/',
      '/api/webp/',
      '/api/linkpreview/',
      '/api/hello',
    ])
      assert.equal(
        (await off(`https://api.facemorph.me${path}`)).headers.get('Content-Type'),
        'image/svg+xml',
        path,
      );
    for (const [url, init] of [
      ['https://api.facemorph.me/api/hashdata/?value=test'],
      ['https://api.facemorph.me/status/'],
      ['https://e4e.facemorph.me/api/encodeimage/', { method: 'POST', body: 'x' }],
      ['https://api.facemorph.me/api/registerlatent/', { method: 'POST', body: '{}' }],
    ]) {
      const json = await off(url, init);
      assert.equal(json.status, 410, url);
      const body = await json.json();
      assert.equal(body.error, 'gone');
      assert.equal(body.selfHost, SELF_HOST);
      assert.match(body.message, /switched off on Saturday 5 December 2026/);
    }
    const video = await off('https://api.facemorph.me/api/mp4/?from_value=a&to_value=b');
    assert.equal(video.status, 410);
    assert.match(video.headers.get('Content-Type'), /^text\/plain/);
    for (const url of [
      'https://checkface.facemorph.me/',
      'https://checkface.facemorph.me/api',
      'https://api.facemorph.me/',
    ]) {
      const page = await off(url, {
        headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      });
      assert.equal(page.status, 410, url);
      assert.match(page.headers.get('Content-Type'), /^text\/html/);
      const html = await page.text();
      assert.match(html, /was switched off on <span class="fm-date">Saturday 5 December 2026/);
      assert.match(html, /docker compose up/);
      assert.match(html, /NVIDIA/);
    }
    const preflight = await off('https://api.facemorph.me/api/encodeimage/', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
    const head = await off('https://api.facemorph.me/api/face/', { method: 'HEAD' });
    assert.equal(head.status, 410);
    assert.equal(await head.text(), '');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('only the three retired hosts are answered', async () => {
  const response = await worker.fetch(new Request('https://facemorph.me/'), { MODE: 'off' });
  assert.equal(response.status, 404);
  assert.equal(offResponse(new Request('https://api.facemorph.me/robots.txt')).status, 200);
});

test('names.facemorph.me is shut down: every path goes to facemorph.me/names/, before and after the API date', async () => {
  for (const env of [{ MODE: 'notice' }, { MODE: 'off' }, {}])
    for (const path of ['/', '/alice', '/?name=bob']) {
      const response = await worker.fetch(new Request(`https://names.facemorph.me${path}`), env);
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('Location'), 'https://facemorph.me/names/');
    }
});
