import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { collectAssets } from './browser/acquisition-budget.mjs';
import { pinnedEncoderStreamAssets } from './encoder-stream-inventory.mjs';
import { routeAssets, photoAssets, measure } from './model-inventory.mjs';

const asset = (sha, size) => ({ sha256: sha.repeat(64).slice(0, 64), size, url: 'https://next.facemorph.me/runtime/assets/' + sha });
const manifest = {
  runtime: { assets: [asset('a', 10)] }, mapping: asset('b', 20), average: asset('c', 1), noise: [asset('d', 5)],
  synthesis: asset('e', 100), webgpu: { prefix: asset('f', 150), suffix: asset('g', 30) }, webgl: asset('h', 90),
  landmarks: asset('i', 95), photoCanary: asset('j', 2), photoCanaries: [asset('k', 3)],
  encoderStream: asset('l', 1), encoder: asset('m', 1000)
};
const cacheWith = (present, descriptor) => ({
  has: async asset => present.has(asset.sha256),
  peek: async asset => descriptor && asset.sha256 === manifest.encoderStream.sha256 ? { text: async () => JSON.stringify(descriptor) } : null
});

test('the route set follows the route the device will use', () => {
  const sizes = route => routeAssets(manifest, route).reduce((sum, a) => sum + a.size, 0);
  assert.equal(sizes('cpu'), 136);
  assert.equal(sizes('webgpu'), 216);
  // The direct engine downloads the block-stream coefficients, not the ORT split graph.
  assert.equal(routeAssets(manifest, 'webgpu', 'direct').reduce((sum, a) => sum + a.size, 0), sizes('webgl'));
  assert.equal(sizes('webgl'), 126);
});

test('a missing encoder descriptor counts the encoder as still to download, without fetching', async () => {
  const listed = await photoAssets(manifest, cacheWith(new Set()));
  assert.equal(listed.estimated, true);
  const result = await measure(listed.assets, cacheWith(new Set()), listed.extraBytes);
  assert.equal(result.ready, false);
  assert.equal(result.total, 95 + 2 + 3 + 1 + 1000);
});

test('with the descriptor cached, readiness is exact over every shard', async () => {
  const shards = [asset('n', 500), asset('o', 500)];
  const all = new Set([...Object.values(manifest).flatMap(v => Array.isArray(v) ? v : [v]).map(a => a.sha256), ...shards.map(s => s.sha256)]);
  const listed = await photoAssets(manifest, cacheWith(all, { shards }));
  assert.equal(listed.estimated, false);
  assert.deepEqual(await measure(listed.assets, cacheWith(all), listed.extraBytes), { present: 1101, total: 1101, ready: true });
  all.delete(shards[1].sha256);
  const partial = await measure(listed.assets, cacheWith(all), 0);
  assert.equal(partial.ready, false);
  assert.equal(partial.total - partial.present, 500);
});

test('the route set counts the correctness canaries and sample indices the worker fetches before the first face', () => {
  const withChecks = { ...manifest, canaries: [{ w: asset('p', 7), png: asset('q', 3) }], sampleIndices: asset('r', 2) };
  const sizes = route => routeAssets(withChecks, route).reduce((sum, a) => sum + a.size, 0);
  assert.equal(sizes('cpu'), 136 + 7 + 3 + 2);
  assert.equal(sizes('webgpu'), 216 + 7 + 3 + 2);
});
// fm-9kr8: chunks an interrupted download already stored count as present, so the inventory (and the failure's
// remaining figure) is what is still to transfer; a cache without partial knowledge keeps whole-asset presence.
test('measure counts stored chunks of a partly downloaded asset', async () => {
  const { measure } = await import('./model-inventory.mjs');
  const a = { sha256: 'a'.repeat(64), size: 100 }, b = { sha256: 'b'.repeat(64), size: 50 };
  const partial = { has: async asset => asset === b, heldBytes: async asset => (asset === b ? 50 : 30) };
  assert.deepEqual(await measure([a, b], partial), { present: 80, total: 150, ready: false });
  const whole = { has: async asset => asset === b };
  assert.deepEqual(await measure([a, b], whole), { present: 50, total: 150, ready: false });
});

// The pinned runtime manifest's streamed encoder receipt matches the tracked descriptor byte for
// byte, so the first photo decision asks for exactly the assets the approved descriptor will fetch.
test('the pinned encoder-stream receipt matches the tracked descriptor and gives one exact photo inventory', async () => {
  const controlSha = 'd9e37e50a436e9fb7c0c7f973e70adee353c808f48c6a51fa5a9186f1c650a5c';
  const pinnedManifest = JSON.parse(
    readFileSync(
      new URL(`../../../../import/runtime-manifests/control/${controlSha}/manifest.json`, import.meta.url),
      'utf8',
    ),
  );
  const descriptorBytes = readFileSync(
    new URL(
      '../../../../import/runtime-manifests/encoder-stream/417811d879ac9ef5a8714f38a453571d86e7168047e3d22b7d809b74905bf468/manifest.json',
      import.meta.url,
    ),
  );
  const stream = pinnedManifest.encoderStream;
  assert.equal(createHash('sha256').update(descriptorBytes).digest('hex'), stream.sha256);
  assert.equal(descriptorBytes.byteLength, stream.size);
  const descriptor = JSON.parse(descriptorBytes.toString('utf8'));
  const slim = (a) => ({ sha256: a.sha256, size: a.size, url: a.url });
  assert.deepEqual(pinnedEncoderStreamAssets(pinnedManifest), collectAssets(descriptor).map(slim));

  const missing = cacheWith(new Set());
  const before = await photoAssets(pinnedManifest, missing);
  const after = await photoAssets(pinnedManifest, cacheWith(new Set(), descriptor));
  assert.equal(before.estimated, false);
  assert.equal(before.extraBytes, undefined);
  assert.equal(after.estimated, false);
  assert.deepEqual(before.assets.map(slim), after.assets.map(slim));
  const empty = await measure(before.assets, missing);
  assert.equal(empty.total, 1_193_411_879);
  assert.equal(empty.present, 0);
  assert.equal(empty.ready, false);
  const all = new Set(before.assets.map((a) => a.sha256));
  assert.deepEqual(await measure(before.assets, cacheWith(all)), {
    present: empty.total,
    total: empty.total,
    ready: true,
  });
});
