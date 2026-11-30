// A storage refusal that the browser words as a cancellation (fm-jzuq). Chromium can reject an OPFS write or a
// Cache.put that the origin's quota refuses with AbortError "Failed to write data to data pipe" instead of
// QuotaExceededError: measured on GitHub-hosted runners on 30 November 2026 (run 46335010911, 1 to 2 of 24 refused
// 16 MiB writes on both ubuntu-24.04 and ubuntu-26.04). Nobody cancelled, so the cache must report it as the quota
// refusal it is (the app then continues without durable storage), and a real cancellation must stay a cancellation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  CacheQuotaExceeded,
  createModelCache,
  type AssetInput,
  type CacheEvent,
  type Fetcher,
} from '../src/cache/model-cache.ts';
import type { ShardStore } from '../src/cache/shard-store.ts';
import type { AcquisitionGrant } from '../src/contracts/grant.ts';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const owner = 'face:refusal' as const;
const parts = [0, 1, 2].map((p) => Uint8Array.from({ length: 4096 }, (_, i) => (i * 7 + p) % 251));
const whole = Uint8Array.from(parts.flatMap((p) => [...p]));
const chunked: AssetInput = {
  sha256: sha(whole),
  size: whole.byteLength,
  url: 'https://model.example/model.bin',
  chunks: parts.map((p, i) => ({
    sha256: sha(p),
    size: p.byteLength,
    url: `https://model.example/model/part-${i}`,
  })),
};
const single: AssetInput = {
  sha256: sha(parts[0]!),
  size: 4096,
  url: 'https://model.example/one.bin',
};
const grant = (asset: AssetInput): AcquisitionGrant => ({
  manifestSha256: 'manifest',
  route: 'cpu',
  purpose: 'generate',
  assets: [{ sha256: asset.sha256, bytes: asset.size, priority: 'foreground-required' }],
  owners: [owner],
  remainingBytes: asset.size,
});
const fetcher: Fetcher = async (url) => {
  const i = /part-(\d)$/.exec(url)?.[1];
  return new Response(
    i === undefined ? (url.endsWith('one.bin') ? parts[0]! : whole) : parts[Number(i)]!,
  );
};
const dataPipe = () => new DOMException('Failed to write data to data pipe', 'AbortError');
const emptyStore = {
  get: async () => undefined,
  put: async () => {},
  remove: async () => {},
};
function shardsThat(write: ShardStore['write']): ShardStore {
  const held = new Map<string, Uint8Array>();
  return {
    read: async (hash) => held.get(hash) as Uint8Array<ArrayBuffer> | undefined,
    has: async (hash, size) => held.get(hash)?.byteLength === size,
    write: async (hash, bytes) => {
      await write(hash, bytes);
      held.set(hash, bytes);
    },
    remove: async (hash) => void held.delete(hash),
  };
}

test('an OPFS write the browser refuses as AbortError "Failed to write data to data pipe" is a quota refusal', async () => {
  const events: CacheEvent[] = [];
  const cache = createModelCache({
    fetcher,
    slots: null,
    retryDelaysMs: [],
    store: emptyStore,
    shards: shardsThat(async (hash) => {
      if (hash === chunked.chunks![1]!.sha256) throw dataPipe();
    }),
    report: (event) => events.push(event),
  });
  const refused = await cache.acquire(chunked, { grant: grant(chunked), owner }).then(
    () => assert.fail('acquire resolved'),
    (error: unknown) => error,
  );
  assert.ok(refused instanceof CacheQuotaExceeded, `got ${String(refused)}`);
  assert.equal(refused.name, 'QuotaExceededError');
  assert.equal(refused.error.code, 'quota');
  assert.equal((refused.cause as Error).message, 'Failed to write data to data pipe');
  assert.ok(events.some((e) => e.status === 'quota-exceeded'));
});

test('a Cache Storage put the browser refuses as the same AbortError is a quota refusal', async () => {
  const events: CacheEvent[] = [];
  const cache = createModelCache({
    fetcher,
    slots: null,
    retryDelaysMs: [],
    shards: null,
    store: {
      ...emptyStore,
      put: async (_hash, response) => {
        await response.arrayBuffer();
        throw dataPipe();
      },
    },
    report: (event) => events.push(event),
  });
  await assert.rejects(cache.acquire(single, { grant: grant(single), owner }), {
    name: 'QuotaExceededError',
  });
  assert.ok(events.some((e) => e.status === 'quota-exceeded'));
});

test('a real cancellation during the write is still a cancellation, never a quota refusal', async () => {
  const events: CacheEvent[] = [];
  const controller = new AbortController();
  const cache = createModelCache({
    fetcher,
    slots: null,
    retryDelaysMs: [],
    store: emptyStore,
    shards: shardsThat(async () => {
      controller.abort();
      throw dataPipe();
    }),
    report: (event) => events.push(event),
  });
  await assert.rejects(
    cache.acquire(chunked, { grant: grant(chunked), owner, signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.ok(!events.some((e) => e.status === 'quota-exceeded'));
});
