import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const srv = createServer((q, r) => {
  r.setHeader('content-type', 'text/html');
  r.end('<!doctype html><title>p</title>');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const origin = `http://localhost:${srv.address().port}`;
const lanes = Number(process.argv[2] || 4);
for (let round = 0; round < Number(process.argv[3] || 5); round++) {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'opfsq-')), {
    headless: true,
  });
  const page = await ctx.newPage();
  await page.goto(origin);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 40 * 1024 * 1024 });
  await page.reload();
  const out = await page.evaluate(async (lanes) => {
    const dir = await navigator.storage.getDirectory();
    const errs = [];
    let next = 0;
    const lane = async () => {
      while (next < 10) {
        const i = next++;
        try {
          const h = await dir.getFileHandle('u' + i, { create: true });
          const w = await h.createWritable({ keepExistingData: false });
          try {
            await w.write(new Uint8Array(16 * 1024 * 1024 - 64 - i));
            await w.write(new Uint8Array(64));
            await w.close();
          } catch (e) {
            await w.abort?.().catch(() => {});
            throw e;
          }
        } catch (e) {
          errs.push(`${i}:${e.name}:${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: lanes }, lane));
    return errs;
  }, lanes);
  console.log(`round ${round} lanes ${lanes}:`, JSON.stringify(out));
  await ctx.close();
}
srv.close();
