// Small pieces (15 December 2026), in real Chromium on the shipped destination (deploy-next from `npm run build:next`;
// CPU, WebGPU off). A work laptop's model downloads stopped on every try: each large response began (HTTP 200), about
// 10 MB arrived, and then nothing. A local HTTPS server stands in for the site and the models mirror and behaves like
// that network's scanner: any response over 10 MB is cut after its first 10,000,000 bytes and the connection is held
// open, silent. The site's small pieces (hosting/next-static/pieces.py) are served beside the runtime.
//  1. Cut: a cold first face still arrives. Every cut file is asked for in full first (the usual tries at the site and
//     the mirror), then in pieces; the debug record says so file by file; the face is made; and a reload makes the
//     next face from storage, with no model request at all, as after any download.
//  2. Healthy: with nothing cut, a cold first face makes exactly the model requests the build before this change made
//     (FACEMORPH_BASELINE_DEPLOY_OUT, a deploy-next built from the parent commit): the same URLs, statuses and bytes,
//     and not one request for a piece.
//  3. Live (FACEMORPH_LIVE_NEXT=1 only): the same scanner in front of the real https://next.facemorph.me and its mirror,
//     so the deployed site's pieces are what rescue the face (CPU; FACEMORPH_LIVE_WEBGPU=1 lets the browser use WebGPU,
//     whose route reads the large single-request coefficient files).
//   FACEMORPH_REQUIRE_RUNTIME=1 FACEMORPH_BASELINE_DEPLOY_OUT=<dir> node --test test/e2e/download-pieces.e2e.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { startControl, ORIGIN, ORIGIN_HOST, PORT, REPO } from '../parity/control-server.ts';
import { readIdentity } from '../../../../scripts/import/build-next.mjs';
import { press } from '../support/operate.ts';

const runtime = process.env['FACEMORPH_RUNTIME_DIR'] ?? join(REPO, '.cache/runtime');
const results = join(REPO, 'apps/web/test-results/download-pieces');
const built = resolve(process.env['FACEMORPH_DEPLOY_OUT'] ?? REPO);
const baseline = process.env['FACEMORPH_BASELINE_DEPLOY_OUT'];
const CONSENT = 'facemorph-debug-consent-v1';
const COLLECTOR = `${ORIGIN}/diagnostics/events`;
const MIRROR_HOST = 'models.facemorph.me';
/** What the laptop saw: about 10 MB of each large file. */
const CUT = 10_000_000;
mkdirSync(results, { recursive: true });

function runtimeOrSkip(t: { skip(reason: string): void }): boolean {
  if (existsSync(join(runtime, 'manifest.json'))) return true;
  const reason = `untested: no acquired runtime at ${runtime}; run on the runtime lane`;
  if (process.env['FACEMORPH_REQUIRE_RUNTIME'] === '1') throw Error(reason);
  t.skip(reason);
  return false;
}

interface Seen {
  host: string;
  path: string;
  status: number;
  bytes: number;
  cut: boolean;
  done: boolean;
}
/**
 * The site and the mirror in one local HTTPS server, forwarding to the control server. With `scan` on, a /runtime/
 * response larger than CUT sends its headers and first CUT bytes and then holds the connection open without a byte.
 * /runtime/pieces/ is answered from `pieces` (the staged site carries them; the mirror never does).
 */
async function scannerServer(pieces: string | null, live = false) {
  const { createServer, request: upstream } = await import('node:https');
  const dir = mkdtempSync(join(tmpdir(), 'facemorph-scanner-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      `/CN=${ORIGIN_HOST}`,
    ].concat(['-keyout', join(dir, 'key'), '-out', join(dir, 'cert')]),
    { stdio: 'ignore' },
  );
  const state = { scan: false };
  const log: Seen[] = [];
  const held = new Set<import('node:http').ServerResponse>();
  const server = createServer(
    { key: readFileSync(join(dir, 'key')), cert: readFileSync(join(dir, 'cert')) },
    (req, res) => {
      const host = String(req.headers.host ?? '').split(':')[0] ?? '';
      const url = new URL(req.url!, ORIGIN);
      const path = url.pathname;
      if (path.startsWith('/runtime/pieces/') && !live) {
        const file = pieces && host === ORIGIN_HOST ? join(pieces, path.slice(16)) : null;
        if (!file || !/^[a-f0-9]{64}\.(bin|json)$/.test(path.slice(16)) || !existsSync(file)) {
          log.push({ host, path, status: 404, bytes: 0, cut: false, done: true });
          res.writeHead(404, { 'access-control-allow-origin': '*' });
          res.end();
          return;
        }
        const body = readFileSync(file);
        log.push({
          host,
          path: path + url.search,
          status: 200,
          bytes: body.length,
          cut: false,
          done: true,
        });
        res.writeHead(200, {
          'content-type': path.endsWith('.json') ? 'application/json' : 'application/octet-stream',
          'content-length': String(body.length),
          'access-control-allow-origin': '*',
          'cross-origin-resource-policy': 'cross-origin',
          'cache-control': 'public, max-age=31536000, immutable',
        });
        res.end(body);
        return;
      }
      // Live: the real host the browser asked for, uncompressed so every large file has its declared length.
      const forward = upstream(
        live
          ? {
              hostname: host,
              port: 443,
              servername: host,
              path: req.url,
              method: req.method,
              headers: { ...req.headers, host, 'accept-encoding': 'identity' },
            }
          : {
              hostname: '127.0.0.1',
              port: PORT,
              path: req.url,
              method: req.method,
              headers: { ...req.headers, host: ORIGIN_HOST },
              rejectUnauthorized: false,
            },
        (source) => {
          const size = Number(source.headers['content-length'] ?? -1);
          const cut = state.scan && path.startsWith('/runtime/') && size > CUT;
          const seen: Seen = {
            host,
            path: path + url.search,
            status: source.statusCode!,
            bytes: 0,
            cut,
            done: false,
          };
          log.push(seen);
          res.writeHead(source.statusCode!, {
            ...source.headers,
            'access-control-allow-origin': '*',
          });
          source.on('data', (chunk: Buffer) => {
            if (!cut) {
              seen.bytes += chunk.length;
              res.write(chunk);
              return;
            }
            if (seen.bytes >= CUT) return;
            const part = chunk.subarray(0, CUT - seen.bytes);
            seen.bytes += part.length;
            res.write(part);
            if (seen.bytes >= CUT) {
              source.destroy();
              held.add(res); // the connection stays open, silent, as the scanner holds it
            }
          });
          source.on('end', () => {
            if (cut) return;
            seen.done = true;
            res.end();
          });
        },
      );
      req.pipe(forward);
    },
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    state,
    log,
    stop: async () => {
      for (const res of held) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const tile = (page: Page, i: number) => page.locator('section.next-face').nth(i);
async function operate(page: Page, control: ReturnType<Page['locator']>) {
  const landed = await press(page, control, { touch: false });
  assert.ok(landed.inside, `pressed ${control} at its visible position`);
}
/** Answers the first-visit prompts by operating them, as a returning visitor has. */
async function settle(page: Page) {
  await page.locator('section.next-face').first().waitFor();
  for (const control of [
    page.locator('.next-model-toast').getByRole('button', { name: 'Not now' }),
    page.getByRole('button', { name: 'Ask me later' }),
  ])
    if (
      await control.waitFor({ timeout: 4000 }).then(
        () => true,
        () => false,
      )
    )
      await operate(page, control);
}
/** Generates face `i` by its button, accepting the download decision when it is asked. */
async function generate(page: Page, i: number) {
  await operate(page, tile(page, i).locator('.next-input-row .next-face-generate'));
  const accept = page.locator('.next-download-accept');
  if (
    await accept.waitFor({ timeout: 5000 }).then(
      () => true,
      () => false,
    )
  )
    await operate(page, accept);
}
const filled = (page: Page, i: number, timeout: number) =>
  page.waitForFunction(
    (i) =>
      document.querySelectorAll('section.next-face')[i]?.getAttribute('data-next-state') ===
      'filled',
    i,
    { timeout },
  );

interface Row {
  event: string;
  run?: string;
  stage?: string;
  asset?: string;
  piece?: number;
  pieces?: number;
  piecesStep?: string;
  failure?: string;
  receivedKb?: number;
  attempt?: number;
  mirror?: boolean;
}

/** A cold browser context on the site through the scanner, with the collector answered locally and recorded. */
async function journey(
  browser: Browser,
  { consent = false }: { consent?: boolean } = {},
): Promise<{ page: Page; rows: () => Row[]; close: () => Promise<void> }> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true,
  });
  const uploads: Row[] = [];
  await context.route(COLLECTOR, async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as { run: string; events: Row[] };
    for (const e of body.events ?? []) uploads.push({ ...e, run: e.run ?? body.run });
    await route
      .fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
      .catch(() => {});
  });
  if (consent)
    await context.addInitScript((key: string) => {
      try {
        localStorage.setItem(
          key,
          JSON.stringify({
            choice: 'on',
            basis: 'checkbox',
            at: '2026-12-15',
            policy: 'trial-2026-10',
          }),
        );
      } catch {}
    }, CONSENT);
  const page = await context.newPage();
  return { page, rows: () => uploads, close: () => context.close() };
}

async function launch(port: number, { webgpu = false } = {}) {
  return chromium.launch({
    args: [
      `--host-resolver-rules=MAP ${ORIGIN_HOST}:443 127.0.0.1:${port}, MAP ${MIRROR_HOST}:443 127.0.0.1:${port}`,
      '--ignore-certificate-errors',
      ...(webgpu
        ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan']
        : ['--disable-features=WebGPU']),
    ],
  });
}

test(
  'a network that cuts every large model file at 10 MB and holds it: the first face arrives through small pieces',
  { timeout: 2_400_000 },
  async (t) => {
    if (!runtimeOrSkip(t)) return;
    const artifact = readIdentity(built);
    assert.deepEqual(artifact.findings, []);
    const pieces = mkdtempSync(join(tmpdir(), 'facemorph-pieces-'));
    const made = JSON.parse(
      execFileSync(
        'python3',
        [
          '-I',
          join(REPO, 'hosting/next-static/pieces.py'),
          '--runtime',
          runtime,
          '--output',
          pieces,
        ],
        {
          encoding: 'utf8',
        },
      ),
    ) as { files: number };
    assert.ok(made.files > 0);
    const site = await startControl({
      runtime,
      artifact: resolve(built, 'deploy-next'),
      source: artifact.identity.deploySource.buildId,
    });
    const scanner = await scannerServer(pieces);
    const browser = await launch(scanner.port);
    try {
      scanner.state.scan = true;
      const { page, rows, close } = await journey(browser, { consent: true });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(ORIGIN);
      await settle(page);
      const began = Date.now();
      await generate(page, 0);
      await filled(page, 0, 1_800_000).catch(async (error) => {
        await page.screenshot({ path: join(results, 'cut-timeout.png') });
        writeFileSync(
          join(results, 'cut-timeout.json'),
          JSON.stringify({ rows: rows(), server: scanner.log }, null, 1),
        );
        throw error;
      });
      const faceMs = Date.now() - began;
      // The record reaches the collector in batches; give the last one a moment.
      for (let i = 0; i < 40 && !rows().some((r) => r.piecesStep === 'recovered'); i++)
        await page.waitForTimeout(250);
      const cutFiles = [
        ...new Set(scanner.log.filter((s) => s.cut).map((s) => s.path.split('?')[0]!)),
      ];
      assert.ok(cutFiles.length > 0, 'the scanner cut the large files');
      const pieceRequests = scanner.log.filter((s) => s.path.startsWith('/runtime/pieces/'));
      assert.ok(
        pieceRequests.every((s) => s.status === 200 && s.host === ORIGIN_HOST),
        JSON.stringify(pieceRequests),
      );
      assert.ok(pieceRequests.every((s) => s.bytes <= 4 * 1024 * 1024));
      const started = rows().filter((r) => r.piecesStep === 'started');
      const recovered = rows().filter((r) => r.piecesStep === 'recovered');
      const pieceTries = rows().filter(
        (r) => r.stage === 'download-attempt' && Number.isInteger(r.piece),
      );
      assert.ok(
        started.length >= 1,
        `the record says pieces started: ${JSON.stringify(
          rows()
            .filter((r) => r.stage === 'download-attempt')
            .slice(0, 20),
        )}`,
      );
      assert.ok(
        ['stalled', 'timeout'].includes(started[0]!.failure ?? ''),
        JSON.stringify(started[0]),
      );
      assert.ok(
        (started[0]!.receivedKb ?? 0) >= Math.floor(CUT / 1024) - 1,
        `how far the file got: ${started[0]!.receivedKb} KB`,
      );
      assert.ok(recovered.length >= 1, 'and that they recovered the file');
      assert.ok(
        pieceTries.some((r) => r.failure === 'ok'),
        'each piece try is recorded',
      );
      // The first cut file had its usual tries first: the site, the mirror, in turn.
      const first = cutFiles[0]!;
      const triesAtFirst = scanner.log.filter(
        (s) => s.path.split('?')[0] === first && !s.path.startsWith('/runtime/pieces/'),
      );
      assert.ok(triesAtFirst.length >= 1);
      if (!started[0]!.failure?.startsWith('timeout'))
        assert.ok(
          triesAtFirst.some((s) => s.host === MIRROR_HOST),
          'the mirror had its turn before the pieces',
        );
      assert.deepEqual(errors, []);
      // A later visit reads what the pieces stored exactly as it reads a normal download: no model request at all.
      const before = scanner.log.length;
      await page.reload();
      await settle(page);
      await generate(page, 1);
      await filled(page, 1, 600_000);
      const after = scanner.log
        .slice(before)
        .filter((s) => /^\/runtime\/(chunks|assets|pieces)\//.test(s.path));
      assert.deepEqual(after, [], 'the next face comes from storage');
      writeFileSync(
        join(results, 'cut.json'),
        JSON.stringify(
          {
            faceMs,
            cutFiles,
            started,
            recovered,
            pieceTries: pieceTries.length,
            server: scanner.log,
          },
          null,
          1,
        ),
      );
      t.diagnostic(
        `first face through the scanner in ${Math.round(faceMs / 1000)} s; ${cutFiles.length} files cut, ${started.length} went to pieces (${started.map((s) => s.failure).join(',')}), ${recovered.length} recovered, ${pieceRequests.length} piece requests`,
      );
      await close();
    } finally {
      await browser.close();
      await scanner.stop();
      await site.stop();
      rmSync(pieces, { recursive: true, force: true });
    }
  },
);

/** Every model request of one cold first face through an honest network: host, path, status and bytes, sorted. */
async function healthyRequests(deployOut: string): Promise<string[]> {
  const artifact = readIdentity(deployOut);
  assert.deepEqual(artifact.findings, []);
  const site = await startControl({
    runtime,
    artifact: resolve(deployOut, 'deploy-next'),
    source: artifact.identity.deploySource.buildId,
  });
  const scanner = await scannerServer(null);
  const browser = await launch(scanner.port);
  try {
    const { page, close } = await journey(browser);
    await page.goto(ORIGIN);
    await settle(page);
    await generate(page, 0);
    await filled(page, 0, 600_000);
    await page.waitForTimeout(3000); // a warm-up that follows the face is part of the same visit
    await close();
    // Bytes only for a response that finished: one still arriving when the visit ends is counted by its request.
    return scanner.log
      .filter((s) => s.path.startsWith('/runtime/') || s.host === MIRROR_HOST)
      .map((s) => `${s.host} ${s.path} ${s.status} ${s.done ? s.bytes : 'unfinished'}`)
      .sort();
  } finally {
    await browser.close();
    await scanner.stop();
    await site.stop();
  }
}

test(
  'with nothing cut, a cold first face makes exactly the model requests the build before this change made',
  { timeout: 1_800_000 },
  async (t) => {
    if (!runtimeOrSkip(t)) return;
    if (!baseline) {
      if (process.env['FACEMORPH_REQUIRE_RUNTIME'] === '1')
        throw Error('FACEMORPH_BASELINE_DEPLOY_OUT names no baseline build');
      t.skip('untested: no FACEMORPH_BASELINE_DEPLOY_OUT baseline build');
      return;
    }
    const before = await healthyRequests(resolve(baseline));
    const now = await healthyRequests(built);
    writeFileSync(join(results, 'healthy.json'), JSON.stringify({ before, now }, null, 1));
    assert.ok(before.length > 0);
    assert.ok(!now.some((line) => line.includes('/runtime/pieces/')), 'no piece is asked for');
    assert.deepEqual(now, before);
    t.diagnostic(`${now.length} model requests, identical to the baseline build's`);
  },
);

test(
  'live: through the same scanner, the deployed next.facemorph.me pieces rescue a cold first face',
  { timeout: 2_400_000 },
  async (t) => {
    if (process.env['FACEMORPH_LIVE_NEXT'] !== '1') {
      t.skip('live only: FACEMORPH_LIVE_NEXT=1');
      return;
    }
    const webgpu = process.env['FACEMORPH_LIVE_WEBGPU'] === '1';
    const scanner = await scannerServer(null, true);
    const browser = await launch(scanner.port, { webgpu });
    try {
      scanner.state.scan = true;
      const { page, rows, close } = await journey(browser, { consent: true });
      await page.goto(ORIGIN);
      await settle(page);
      const route = await page.evaluate(async () =>
        'gpu' in navigator
          ? Boolean(
              await (
                navigator as unknown as { gpu: { requestAdapter(): Promise<unknown> } }
              ).gpu.requestAdapter(),
            )
          : false,
      );
      const began = Date.now();
      await generate(page, 0);
      await filled(page, 0, 1_800_000).catch(async (error) => {
        await page.screenshot({
          path: join(results, `live-timeout${webgpu ? '-webgpu' : ''}.png`),
        });
        writeFileSync(
          join(results, `live-timeout${webgpu ? '-webgpu' : ''}.json`),
          JSON.stringify({ rows: rows(), server: scanner.log }, null, 1),
        );
        throw error;
      });
      const faceMs = Date.now() - began;
      for (let i = 0; i < 40 && !rows().some((r) => r.piecesStep === 'recovered'); i++)
        await page.waitForTimeout(250);
      const cut = [...new Set(scanner.log.filter((s) => s.cut).map((s) => s.path.split('?')[0]!))];
      const pieceRequests = scanner.log.filter((s) => s.path.startsWith('/runtime/pieces/'));
      const started = rows().filter((r) => r.piecesStep === 'started');
      const recovered = rows().filter((r) => r.piecesStep === 'recovered');
      writeFileSync(
        join(results, `live${webgpu ? '-webgpu' : ''}.json`),
        JSON.stringify(
          { faceMs, adapter: route, cut, started, recovered, server: scanner.log },
          null,
          1,
        ),
      );
      assert.ok(cut.length > 0, 'the scanner cut the large files');
      assert.ok(
        started.length >= 1 && recovered.length >= 1,
        JSON.stringify({ started, recovered }),
      );
      assert.ok(
        pieceRequests.length > 0 &&
          pieceRequests.every((s) => s.status === 200 && s.host === ORIGIN_HOST),
        JSON.stringify(pieceRequests.filter((s) => s.status !== 200)),
      );
      t.diagnostic(
        `live next${webgpu ? ` (WebGPU adapter: ${route})` : ' (CPU)'}: first face in ${Math.round(faceMs / 1000)} s; cut ${cut.join(', ')}; started ${started.map((s) => `${s.asset?.slice(0, 8)}:${s.failure}@${s.receivedKb}KB`).join(' ')}; ${recovered.length} files recovered by ${pieceRequests.length} piece requests`,
      );
      await close();
    } finally {
      await browser.close();
      await scanner.stop();
    }
  },
);
