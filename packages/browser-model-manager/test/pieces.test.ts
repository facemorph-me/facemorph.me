// Small pieces (15 December 2026): a file whose every try was cut short on its way (a work laptop's network let about
// 10 MB of each large response through and then held the rest) is asked for again as the site's small pieces. These
// tests pin when that happens, and above all when it does not: a download that works makes exactly the requests it
// made before, and other failures (a refusal, wrong full-length bytes, a cancellation, a small file, an offline device)
// fail exactly as before, without one request for a piece.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  acquireUncachedBytes,
  createModelCache,
  cutShort,
  SMALL_PIECE_BYTES,
  type AssetInput,
  type BlobStore,
  type CacheEvent,
  type Fetcher,
} from '../src/cache/model-cache.ts';
import type { ShardStore } from '../src/cache/shard-store.ts';
import type { AcquisitionGrant } from '../src/contracts/grant.ts';

const MiB = 1024 * 1024;
const SITE = 'https://site.example';
const MIRROR = 'https://mirror.example';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytesOf = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_, i) => (i * 31 + seed * 7 + (i >> 9)) % 251);
const owner = 'face:pieces' as const;

/** The site's files by path: each runtime file, and its small pieces as hosting/next-static/pieces.py writes them. */
function site(files: Uint8Array[], { pieces = true } = {}) {
  const served = new Map<string, Uint8Array>();
  for (const file of files) {
    const digest = sha(file);
    served.set(`/runtime/chunks/${digest}.bin`, file);
    if (!pieces || file.length <= SMALL_PIECE_BYTES) continue;
    const list = [];
    for (let at = 0; at < file.length; at += SMALL_PIECE_BYTES) {
      const piece = file.subarray(at, Math.min(at + SMALL_PIECE_BYTES, file.length));
      served.set(`/runtime/pieces/${sha(piece)}.bin`, piece);
      list.push({ sha256: sha(piece), size: piece.length });
    }
    served.set(
      `/runtime/pieces/${digest}.json`,
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 1,
          sha256: digest,
          size: file.length,
          pieceBytes: SMALL_PIECE_BYTES,
          pieces: list,
        }),
      ),
    );
  }
  return served;
}
const unitOf = (file: Uint8Array): AssetInput => ({
  sha256: sha(file),
  size: file.length,
  url: `${SITE}/runtime/chunks/${sha(file)}.bin`,
});
const chunked = (files: Uint8Array[]): AssetInput => {
  const whole = new Uint8Array(files.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const file of files) {
    whole.set(file, at);
    at += file.length;
  }
  return {
    sha256: sha(whole),
    size: whole.length,
    url: `${SITE}/runtime/assets/${sha(whole)}/model.onnx`,
    chunks: files.map(unitOf),
  };
};
const approval = (...assets: AssetInput[]): AcquisitionGrant => ({
  manifestSha256: 'manifest',
  route: 'cpu',
  purpose: 'generate',
  assets: assets.map((a) => ({ sha256: a.sha256, bytes: a.size, priority: 'foreground-required' })),
  owners: [owner],
  remainingBytes: assets.reduce((n, a) => n + a.size, 0) * 12,
});

/** How one request goes: in full, refused with a status, or cut short after `cut` bytes and `after` that held, closed or reset. */
type Fault =
  | 'ok'
  | { status: number }
  | { cut: number; after: 'hold' | 'close' | 'reset' }
  | { offline: true }
  | { corrupt: true };
/**
 * A network in front of `served`: every request is logged as origin + path + query, and `fault` decides how it goes
 * (path is the URL's path; `n` counts requests to that path, from 0).
 */
function network(served: Map<string, Uint8Array>, fault: (path: string, n: number) => Fault) {
  const log: string[] = [];
  const seen = new Map<string, number>();
  const fetcher: Fetcher = async (url, init) => {
    const u = new URL(url);
    log.push(u.origin + u.pathname + u.search);
    const n = seen.get(u.pathname) ?? 0;
    seen.set(u.pathname, n + 1);
    const body = served.get(u.pathname);
    const how = fault(u.pathname, n);
    if (typeof how === 'object' && 'offline' in how) throw new TypeError('Failed to fetch');
    if (!body) return new Response('not found', { status: 404 });
    if (typeof how === 'object' && 'status' in how)
      return new Response('refused', { status: how.status });
    if (typeof how === 'object' && 'corrupt' in how) {
      const wrong = body.slice();
      wrong[0] = wrong[0]! ^ 1;
      return new Response(wrong);
    }
    // A cut beyond the end of a body leaves it whole: a scanner's limit only reaches larger responses.
    if (how === 'ok' || ('cut' in how && how.cut >= body.length)) return new Response(body.slice());
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.slice(0, how.cut));
          if (how.after === 'close') controller.close();
          else if (how.after === 'reset')
            setTimeout(() => controller.error(new TypeError('network error')), 1);
          else
            init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), {
              once: true,
            });
        },
      }),
    );
  };
  return { fetcher, log };
}
const isPiece = (url: string) => url.includes('/runtime/pieces/');
/** Like the work laptop: every response larger than 3.5 MiB stops there (about 10 MB there; these files are smaller). */
const CUT = 3.5 * MiB;
const scanner =
  (then: 'hold' | 'close' | 'reset' = 'hold') =>
  (path: string): Fault =>
    path.startsWith('/runtime/pieces/') ? 'ok' : { cut: CUT, after: then };

function memoryShards() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const shards: ShardStore = {
    read: async (digest) => files.get(digest)?.slice(),
    has: async (digest, size) => files.get(digest)?.length === size,
    write: async (digest, bytes) => {
      files.set(digest, new Uint8Array(bytes));
    },
    remove: async (digest) => {
      files.delete(digest);
    },
  };
  return { files, shards };
}
function memoryStore() {
  const entries = new Map<string, Uint8Array>();
  const store: BlobStore = {
    get: async (key) => {
      const bytes = entries.get(key);
      return bytes ? new Response(bytes.slice()) : undefined;
    },
    put: async (key, response) => {
      entries.set(key, new Uint8Array(await response.arrayBuffer()));
    },
    remove: async (key) => entries.delete(key),
  };
  return { entries, store };
}
const quick = { retryDelaysMs: [1, 1, 1, 1], stallMs: 40, slots: null } as const;

function cacheFor(fetcher: Fetcher, { shards = true, timeoutMs = 300000 } = {}) {
  const events: CacheEvent[] = [];
  const local = memoryShards();
  const blobs = memoryStore();
  const cache = createModelCache({
    ...quick,
    store: blobs.store,
    shards: shards ? local.shards : null,
    fetcher,
    timeoutMs,
    alternateOrigins: [MIRROR],
    report: (event) => events.push(event),
  });
  return { cache, events, shards: local.files, blobs: blobs.entries };
}

const big = [bytesOf(5 * MiB + 123, 1), bytesOf(9 * MiB + 7, 2), bytesOf(3 * MiB, 3)];
const model = chunked(big);

test('cutShort: a stall or deadline, or a begun response that dropped or ended short; never a full-length body', () => {
  const begun = { received: 10, headersAt: 1 };
  const before = { received: 0 };
  assert.equal(cutShort('stalled', before, 100), true);
  assert.equal(cutShort('timeout', before, 100), true);
  assert.equal(cutShort('network', begun, 100), true);
  assert.equal(cutShort('integrity', begun, 100), true);
  assert.equal(
    cutShort('network', before, 100),
    false,
    'an offline device fails before a response',
  );
  assert.equal(cutShort('integrity', { received: 100, headersAt: 1 }, 100), false, 'wrong bytes');
  assert.equal(cutShort('stalled', { received: 100, headersAt: 1 }, 100), false);
  for (const failure of ['http', 'opaque', 'oversize', 'no-body', 'storage', 'other'])
    assert.equal(cutShort(failure, begun, 100), false, failure);
});

test('a download that works makes exactly the requests it made before, and none for a piece', async () => {
  const served = site(big);
  const { fetcher, log } = network(served, () => 'ok');
  const { cache, events, shards } = cacheFor(fetcher);
  const handle = await cache.acquire(model, { grant: approval(model), owner });
  assert.equal(sha(await handle.bytes()), model.sha256);
  // One request per chunk, at its own URL, and nothing else.
  assert.deepEqual([...log].sort(), model.chunks!.map((c) => c.url).sort());
  assert.ok(!log.some(isPiece));
  assert.ok(!events.some((e) => e.status === 'pieces' || e.status === 'attempt-ok'));
  assert.deepEqual([...shards.keys()].sort(), model.chunks!.map((c) => c.sha256).sort());
});

for (const then of ['hold', 'close', 'reset'] as const)
  test(`every try cut short (${then}): after the usual retries at the site and the mirror, the file arrives in small pieces`, async () => {
    const served = site(big);
    const { fetcher, log } = network(served, scanner(then));
    const { cache, events, shards } = cacheFor(fetcher);
    const handle = await cache.acquire(model, { grant: approval(model), owner });
    assert.equal(sha(await handle.bytes()), model.sha256);
    // Stored exactly as a working download stores it: one shard per manifest chunk, under the chunk's own digest.
    const healthy = memoryShards();
    for (const chunk of big) await healthy.shards.write(sha(chunk), chunk);
    assert.deepEqual([...shards.keys()].sort(), [...healthy.files.keys()].sort());
    for (const [digest, bytes] of shards) assert.deepEqual(bytes, healthy.files.get(digest));
    const first = model.chunks![0]!;
    const own = log.filter((url) => url.startsWith(`${SITE}/runtime/chunks/${first.sha256}`));
    const mirrored = log.filter((url) =>
      url.startsWith(`${MIRROR}/runtime/chunks/${first.sha256}`),
    );
    const started = events.filter((e) => e.status === 'pieces' && e['step'] === 'started');
    if (then === 'close') {
      // A body that ends early is not retried today, so that one try is all there is before the pieces.
      assert.equal(own.length + mirrored.length, 1);
      assert.equal(started[0]!['failure'], 'integrity');
    } else {
      assert.equal(own.length + mirrored.length, 5, 'the normal path ran all of its tries first');
      assert.ok(mirrored.length >= 2, 'and the mirror had its turns');
    }
    // The 3 MiB chunk is at the piece size or under: it is never split, and here it arrives whole.
    assert.ok(!log.some((url) => url.includes(`/runtime/pieces/${sha(big[2]!)}`)));
    assert.equal(started.length >= 1, true);
    assert.equal(started[0]!['received'], CUT);
    const recovered = events.filter((e) => e.status === 'pieces' && e['step'] === 'recovered');
    assert.ok(recovered.some((e) => e.sha256 === first.sha256 && e['pieces'] === 2));
    const ok = events.filter((e) => e.status === 'attempt-ok' && e.sha256 === first.sha256);
    assert.deepEqual(
      ok.map((e) => e['piece']),
      [0, 1],
    );
  });

test('once pieces have rescued a file, the next large file goes to them first', async () => {
  const served = site(big);
  const { fetcher, log } = network(served, scanner('hold'));
  const { cache, events } = cacheFor(fetcher);
  const first = { ...unitOf(big[0]!) };
  const second = { ...unitOf(big[1]!) };
  await cache.acquire(first, { grant: approval(first, second), owner });
  log.length = 0;
  await cache.acquire(second, { grant: approval(first, second), owner });
  assert.equal(log[0], `${SITE}/runtime/pieces/${second.sha256}.json`);
  assert.ok(!log.some((url) => url.includes(`/runtime/chunks/${second.sha256}`)));
  assert.ok(events.some((e) => e.status === 'pieces' && e['step'] === 'preferred'));
});

const cases: [
  string,
  (path: string, n: number) => Fault,
  AssetInput,
  RegExp | ((e: unknown) => boolean),
][] = [
  ['refused (HTTP 403)', () => ({ status: 403 }), unitOf(big[0]!), /HTTP 403/],
  ['not found (HTTP 404)', () => ({ status: 404 }), unitOf(big[0]!), /HTTP 404/],
  ['wrong full-length bytes', () => ({ corrupt: true }), unitOf(big[0]!), /integrity mismatch/],
  ['an offline device', () => ({ offline: true }), unitOf(big[0]!), /Failed to fetch/],
  [
    'a file at the piece size or under, cut short',
    () => ({ cut: MiB, after: 'hold' }),
    unitOf(big[2]!),
    (e) => (e as { stalled?: boolean }).stalled === true,
  ],
  [
    'a server fault on one try and cuts on the others',
    (_p, n) => (n === 0 ? { status: 503 } : { cut: MiB, after: 'hold' }),
    unitOf(big[0]!),
    (e) => (e as { stalled?: boolean }).stalled === true,
  ],
];
for (const [name, fault, asset, expected] of cases)
  test(`no piece is asked for: ${name}`, async () => {
    const { fetcher, log } = network(site(big), fault);
    const { cache, events } = cacheFor(fetcher);
    await assert.rejects(cache.acquire(asset, { grant: approval(asset), owner }), expected);
    assert.ok(!log.some(isPiece), log.join('\n'));
    assert.ok(!events.some((e) => e.status === 'pieces'));
  });

test('no piece is asked for when the visitor cancels a held download', async () => {
  const { fetcher, log } = network(site(big), scanner('hold'));
  const { cache } = cacheFor(fetcher);
  const asset = unitOf(big[0]!);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('cancelled', 'AbortError')), 20);
  await assert.rejects(
    cache.acquire(asset, { grant: approval(asset), owner, signal: controller.signal }),
    { name: 'AbortError' },
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(!log.some(isPiece));
});

test('pieces that are missing or wrong: the visitor sees its own failure, and the record says why', async () => {
  for (const variant of ['missing', 'wrong'] as const) {
    const served = site(big);
    const digest = sha(big[0]!);
    if (variant === 'missing') served.delete(`/runtime/pieces/${digest}.json`);
    else {
      const list = JSON.parse(
        new TextDecoder().decode(served.get(`/runtime/pieces/${digest}.json`)!),
      );
      list.pieces[0].size -= 1;
      served.set(`/runtime/pieces/${digest}.json`, new TextEncoder().encode(JSON.stringify(list)));
    }
    const { fetcher } = network(served, scanner('hold'));
    const { cache, events } = cacheFor(fetcher);
    const asset = unitOf(big[0]!);
    await assert.rejects(
      cache.acquire(asset, { grant: approval(asset), owner }),
      (e) => (e as { stalled?: boolean }).stalled === true,
    );
    const failed = events.find((e) => e.status === 'pieces' && e['step'] === 'failed')!;
    assert.equal(failed['failure'], variant === 'missing' ? 'http' : 'other');
    if (variant === 'missing') assert.equal(failed['httpStatus'], 404);
  }
});

test('a single-request file cut short is stored from its pieces exactly where its own download stores it', async () => {
  const plainBytes = bytesOf(17 * MiB + 5, 9); // over the 16 MiB shard unit: one streamed request into the store
  const plain = unitOf(plainBytes);
  const served = site([plainBytes]);
  const healthy = cacheFor(network(served, () => 'ok').fetcher);
  await healthy.cache.acquire(plain, { grant: approval(plain), owner });
  const { fetcher, log } = network(served, (path, n) =>
    path.startsWith('/runtime/pieces/') ? 'ok' : n === 0 ? { cut: MiB, after: 'reset' } : 'ok',
  );
  const cut = cacheFor(fetcher);
  const handle = await cut.cache.acquire(plain, { grant: approval(plain), owner });
  assert.equal(sha(await handle.bytes()), plain.sha256);
  assert.deepEqual([...cut.blobs.keys()], [...healthy.blobs.keys()]);
  assert.deepEqual(cut.blobs.get(plain.sha256), healthy.blobs.get(plain.sha256));
  assert.equal(cut.shards.size, healthy.shards.size);
  assert.equal(log.filter((url) => url.includes('/runtime/chunks/')).length, 1, 'its one request');
  assert.equal(log.filter((url) => url.endsWith('.bin') && isPiece(url)).length, 5);
});

test('a single-request file whose request goes silent reaches its pieces after the request deadline', async () => {
  const plainBytes = bytesOf(17 * MiB + 5, 9);
  const plain = unitOf(plainBytes);
  const { fetcher } = network(site([plainBytes]), scanner('hold'));
  const { cache, events } = cacheFor(fetcher, { timeoutMs: 60 });
  const handle = await cache.acquire(plain, { grant: approval(plain), owner });
  assert.equal(sha(await handle.bytes()), plain.sha256);
  const started = events.find((e) => e.status === 'pieces' && e['step'] === 'started')!;
  assert.equal(started['failure'], 'timeout');
});

test('a quiet single request is waited out as before, and observers hear that it is quiet, never more than its deadline allows', async () => {
  const plainBytes = bytesOf(17 * MiB + 5, 9);
  const plain = unitOf(plainBytes);
  const { fetcher, log } = network(site([plainBytes]), scanner('hold'));
  const { cache, events } = cacheFor(fetcher, { timeoutMs: 400 });
  await cache.acquire(plain, { grant: approval(plain), owner });
  const quiet = events.filter((e) => e.status === 'quiet');
  // 40 ms stalls inside a 400 ms deadline: a notice every 40 ms of silence, at most 9, then the deadline ends it.
  assert.ok(quiet.length >= 5 && quiet.length <= 9, `${quiet.length} notices`);
  assert.equal(quiet[0]!['received'], CUT);
  assert.equal(
    log.filter((url) => url.includes('/runtime/chunks/')).length,
    1,
    'still one request',
  );
  const started = events.find((e) => e.status === 'pieces' && e['step'] === 'started')!;
  assert.equal(started['failure'], 'timeout');
});

test('explicit uncached acquisition takes the same fallback', async () => {
  const { fetcher, log } = network(site(big), scanner('hold'));
  const asset = unitOf(big[1]!);
  const out = await acquireUncachedBytes(
    asset,
    { grant: approval(asset), owner },
    { ...quick, fetcher, alternateOrigins: [MIRROR] },
  );
  assert.equal(sha(out), asset.sha256);
  assert.equal(log.filter((url) => isPiece(url) && url.endsWith('.bin')).length, 3);
});

test('a download that works without the cache makes the same requests as before', async () => {
  const { fetcher, log } = network(site(big), () => 'ok');
  const out = await acquireUncachedBytes(
    model,
    { grant: approval(model), owner },
    { ...quick, fetcher, alternateOrigins: [MIRROR] },
  );
  assert.equal(sha(out), model.sha256);
  assert.deepEqual(
    log,
    model.chunks!.map((c) => c.url),
  );
});
