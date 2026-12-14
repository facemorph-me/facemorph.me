// Small pieces (15 December 2026; hosting/next-static/pieces.py): the site's half of the model cache's fallback for a
// file whose every try was cut short. Pins the layout the cache reads, the piece size both sides use, that the retired
// encoder gets none, that pieces are cached as immutable and that the shared models mirror never carries them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PIECES = join(REPO, 'hosting/next-static/pieces.py');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;

test("the piece size is the model cache's", () => {
  const ts = readFileSync(
    join(REPO, 'packages/browser-model-manager/src/cache/model-cache.ts'),
    'utf8',
  );
  const py = readFileSync(PIECES, 'utf8');
  assert.match(ts, /export const SMALL_PIECE_BYTES = 4 \* 1024 \* 1024;/);
  assert.match(py, /^PIECE_BYTES = 4 \* 1024 \* 1024/m);
});

test('every large runtime file is listed and split exactly; small files and the retired encoder get none', () => {
  const root = mkdtempSync(join(tmpdir(), 'facemorph-pieces-'));
  try {
    const runtime = join(root, 'runtime');
    const file = (path, bytes) => {
      mkdirSync(join(runtime, path, '..'), { recursive: true });
      writeFileSync(join(runtime, path), bytes);
      return bytes;
    };
    const fill = (n, seed) =>
      Buffer.from(Uint8Array.from({ length: n }, (_, i) => (i * 13 + seed) % 251));
    const coefficients = file('assets/aa/b8-coefficients.bin', fill(9 * MiB + 3, 1));
    const chunk = fill(16 * MiB, 2);
    file(`chunks/${sha(chunk)}.bin`, chunk);
    const retired = fill(5 * MiB, 3);
    file(`chunks/${sha(retired)}.bin`, retired);
    const part = file('encoder-stream/x/part-000.onnx', fill(4 * MiB + 1, 4));
    file('assets/aa/small.bin', fill(4 * MiB, 5)); // exactly the piece size: fetched whole, never split
    file(
      'manifest.json',
      JSON.stringify({ encoder: { sha256: 'e'.repeat(64), chunks: [{ sha256: sha(retired) }] } }),
    );
    const run = spawnSync('python3', ['-I', PIECES, '--runtime', runtime], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      files: 3,
      pieces: 3 + 4 + 2,
      bytes: 9 * MiB + 3 + 16 * MiB + 4 * MiB + 1,
    });
    const out = join(runtime, 'pieces');
    for (const bytes of [coefficients, chunk, part]) {
      const list = JSON.parse(readFileSync(join(out, `${sha(bytes)}.json`), 'utf8'));
      assert.equal(list.schemaVersion, 1);
      assert.equal(list.sha256, sha(bytes));
      assert.equal(list.size, bytes.length);
      assert.equal(list.pieceBytes, 4 * MiB);
      const joined = Buffer.concat(
        list.pieces.map((p) => readFileSync(join(out, `${p.sha256}.bin`))),
      );
      assert.ok(joined.equals(bytes));
      for (const p of list.pieces) {
        assert.ok(p.size > 0 && p.size <= 4 * MiB);
        assert.equal(sha(readFileSync(join(out, `${p.sha256}.bin`))), p.sha256);
      }
    }
    const listed = readdirSync(out).filter((n) => n.endsWith('.json'));
    assert.equal(listed.length, 3, 'nothing for the 4 MiB file or the retired encoder chunk');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pieces are immutable at the edge, and the shared models mirror never carries them', async () => {
  const headers = JSON.parse(readFileSync(join(REPO, 'hosting/next-static/headers.json'), 'utf8'));
  assert.equal(
    headers['/runtime/pieces/*']['Cache-Control'],
    'public, max-age=31536000, immutable',
  );
  const targets = JSON.parse(
    readFileSync(join(REPO, 'hosting/publish-targets.json'), 'utf8'),
  ).targets;
  for (const [name, target] of Object.entries(targets))
    if (target.mirror?.prefixes)
      assert.ok(
        !target.mirror.prefixes.split(',').some((p) => 'runtime/pieces/'.startsWith(p)),
        name,
      );
});
