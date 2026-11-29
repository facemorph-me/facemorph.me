// The built shell (dist/, from `npm run build`) in real Chromium, Firefox and WebKit at desktop and phone width:
// - its rows match the control goldens (parity rows exactly, after the DECLARED product changes below; repair and
//   declared rows are owner-graded);
// - every link and control in it is operated as a person would: the element at its visible centre must be the
//   control (elementFromPoint), a real mouse click or touch tap lands on it, and its target is the one shown;
// - every bundler-emitted worker loads.
// fetch-control runs first and the replay refuses goldens recorded from any other control.
//   node --test test/e2e/shell.e2e.ts        (screenshots in test-results/shell/)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { chromium, firefox, webkit, type Browser, type BrowserType } from 'playwright';
import { SHELL_ROWS, SNAPSHOT_IN_PAGE } from '../goldens/snapshot.ts';
import { press } from '../support/operate.ts';
import { serve, type Served } from '../support/serve.ts';

const app = new URL('../../', import.meta.url);
const repo = new URL('../../', app);
const results = new URL('test-results/shell/', app);
const goldens = JSON.parse(readFileSync(new URL('test/goldens/goldens.json', app), 'utf8')).sections
  .shell;
const WIDTHS = goldens.recorder.widths as Record<string, { width: number; height: number }>;
const ENGINES: Record<string, BrowserType> = { chromium, firefox, webkit };
// FACEMORPH_E2E_ENGINES=chromium,... narrows the run; FACEMORPH_E2E_CHROMIUM=/usr/bin/chromium (with optional
// FACEMORPH_E2E_CHROMIUM_ARGS, e.g. --disable-features=WebGPU) runs the chromium case on that browser instead.
const only = process.env['FACEMORPH_E2E_ENGINES']?.split(',');
const chromiumPath = process.env['FACEMORPH_E2E_CHROMIUM'];
const chromiumArgs = process.env['FACEMORPH_E2E_CHROMIUM_ARGS']?.split(' ').filter(Boolean) ?? [];
const launch = (engine: string, type: BrowserType) =>
  engine === 'chromium' && chromiumPath
    ? type.launch({ executablePath: chromiumPath, args: chromiumArgs })
    : type.launch();

// Each operated case: what to press, where it must lead.
const CASES = [
  {
    id: 'strip-what-changed',
    selector: 'aside.next-preview-strip a[href="/retirement/"]',
    href: /^http:\/\/127\.0\.0\.1:\d+\/retirement\/$/,
  },
  {
    id: 'strip-issue',
    selector: 'aside.next-preview-strip a[target="_blank"]',
    href: /^https:\/\/github\.com\/facemorph-me\/facemorph\.me\/issues\/new\?template=bug-report\.yml&/,
  },
  {
    id: 'header-home',
    selector: 'main.next-product > header a[href="/"]',
    href: /^http:\/\/127\.0\.0\.1:\d+\/$/,
  },
  {
    id: 'footer-contact',
    selector: 'footer.next-footer a[href^="mailto:"]',
    href: /^mailto:checkfaceml@gmail\.com$/,
  },
  {
    id: 'footer-source',
    selector: 'footer.next-footer a[href="https://github.com/facemorph-me/facemorph.me"]',
    href: /^https:\/\/github\.com\/facemorph-me\/facemorph\.me$/,
  },
  {
    id: 'footer-issue',
    selector: 'footer.next-footer a[target="_blank"]',
    href: /^https:\/\/github\.com\/facemorph-me\/facemorph\.me\/issues\/new\?template=bug-report\.yml&/,
  },
  {
    id: 'footer-notices',
    selector: 'footer.next-footer a.next-footer-notices',
    href: /^http:\/\/127\.0\.0\.1:\d+\/runtime\/notices\/index\.html$/,
  },
  {
    id: 'footer-privacy',
    selector: 'footer.next-footer a.next-footer-privacy',
    href: /^http:\/\/127\.0\.0\.1:\d+\/#debug-reporting$/,
  },
] as const;

// Declared changes to parity rows (agreed product changes, applied before the exact comparison). Each must be
// present exactly once, so a missing or doubled change still fails; everything else in the row stays exact.
type Snap = {
  tag?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  text?: string;
  children?: Snap[];
};
// fm-s3o (0fd4cd5): the Report-error link opens this repository's bug-report.yml form; the control's link named
// next-facemorph.yml. The new template appears exactly once in the row and is compared as the control's.
const issueTemplate =
  (id: string) =>
  (row: Snap): Snap => {
    const text = JSON.stringify(row);
    const found = text.split('template=bug-report.yml').length - 1;
    assert.equal(found, 1, `${id}: the declared bug-report.yml issue link appears exactly once`);
    return JSON.parse(
      text.replace('template=bug-report.yml', 'template=next-facemorph.yml'),
    ) as Snap;
  };
const DECLARED: Record<string, (row: Snap) => Snap> = {
  'shell.preview-strip': issueTemplate('shell.preview-strip'),
  // fm-szbf: a "Privacy & reports" link to the debug-reporting dialog; fm-gbdt: a "Licences and notices" link to
  // the runtime's notices. Both are operated in CASES.
  // Production copy (fm-8lq, promotion 29 November 2026): the footer's version line drops "Preview".
  'shell.footer': (input) => {
    const versioned = JSON.stringify(input);
    assert.equal(
      versioned.split('"Version <build>"').length - 1,
      1,
      'shell.footer: the declared "Version" line appears exactly once',
    );
    const row = issueTemplate('shell.footer')(
      JSON.parse(versioned.replace('"Version <build>"', '"Preview version <build>"')) as Snap,
    );
    const added = ['next-footer-privacy', 'next-footer-notices'];
    const removed = new Map(added.map((c) => [c, 0]));
    const strip = (node: Snap): Snap => ({
      ...node,
      ...(node.children && {
        children: node.children
          .filter((child) => {
            const link =
              child.tag === 'p' && child.children?.length === 1 ? child.children[0] : undefined;
            const which = added.find((c) => link?.classes?.includes(c));
            if (which) removed.set(which, removed.get(which)! + 1);
            return !which;
          })
          .map(strip),
      }),
    });
    const stripped = strip(row);
    for (const [c, n] of removed)
      assert.equal(n, 1, `shell.footer: the declared .${c} link appears exactly once`);
    return stripped;
  },
};

// The production strip (declared row, fm-8lq): what replaced the preview notice, asserted exactly. It says the site
// runs on the device and when the old API retires, links to /retirement/ and to an issue, and nothing else.
const PRODUCTION_STRIP = {
  strong: 'facemorph.me now runs on your device.',
  lead: 'The old server API retires on Saturday 5 December 2026.',
  links: [
    { text: 'What changed', href: '/retirement/' },
    { text: 'Report an issue', target: '_blank' },
  ],
};
const textOf = (node: Snap): string =>
  [node.text ?? '', ...(node.children ?? []).map(textOf)].filter(Boolean).join(' ');
const linksOf = (node: Snap): Snap[] =>
  node.tag === 'a' ? [node] : (node.children ?? []).flatMap(linksOf);
function assertProductionStrip(row: Snap, where: string): void {
  assert.equal(row.attrs?.['aria-label'], 'About the new facemorph.me', `${where}: strip label`);
  const [lead, links] = row.children ?? [];
  assert.equal(lead!.children?.[0]?.tag, 'strong', `${where}: strip lead starts in bold`);
  assert.equal(
    lead!.children?.[0]?.text,
    PRODUCTION_STRIP.strong,
    `${where}: strip lead, bold part`,
  );
  assert.equal(lead!.text, PRODUCTION_STRIP.lead, `${where}: strip lead, rest`);
  const found = linksOf(links!);
  assert.deepEqual(
    found.map((a) => a.text),
    PRODUCTION_STRIP.links.map((l) => l.text),
    `${where}: strip links`,
  );
  assert.equal(found[0]!.attrs?.['href'], '/retirement/', `${where}: What changed link`);
  assert.equal(found[1]!.attrs?.['target'], '_blank', `${where}: issue link`);
  assert.doesNotMatch(textOf(row), /preview|classic/i, `${where}: no preview or classic wording`);
}

let site: Served;
before(async () => {
  const out = execFileSync(
    process.execPath,
    [new URL('scripts/import/fetch-control.mjs', repo).pathname],
    { encoding: 'utf8' },
  );
  assert.ok(
    JSON.parse(out.trim().split('\n').at(-1) ?? '{}').summary?.ok,
    `fetch-control refused the control:\n${out}`,
  );
  const record = JSON.parse(readFileSync(new URL('import/control-artifact.json', repo), 'utf8'));
  const lines = record.files
    .filter((f: { path: string }) => f.path.startsWith('deploy-next/'))
    .map((f: { path: string; sha256: string }) => `${f.sha256}  ${f.path}\n`)
    .join('');
  assert.equal(
    goldens.control.deploy_next_sha256,
    createHash('sha256').update(lines).digest('hex'),
    'goldens were recorded from another control: record them again',
  );
  // The built artifact: deploy-next/ under FACEMORPH_DEPLOY_OUT, else this build's dist/.
  const built = process.env['FACEMORPH_DEPLOY_OUT'];
  const dir = built ? `${built}/deploy-next` : new URL('dist', app).pathname;
  assert.ok(existsSync(`${dir}/index.html`), `no ${dir}/index.html: run the build first`);
  site = await serve(dir);
  mkdirSync(results, { recursive: true });
});
after(async () => {
  await site?.close();
});

// Records where a real pointer press lands and which link it would follow, without leaving the page.
for (const [engine, type] of Object.entries(ENGINES).filter(([e]) => !only || only.includes(e))) {
  test(`${engine}${engine === 'chromium' && chromiumPath ? ` (${chromiumPath} ${chromiumArgs.join(' ')})` : ''}: shell rows match the control, every link is operable, every emitted worker loads`, async () => {
    const browser: Browser = await launch(engine, type);
    try {
      for (const [width, viewport] of Object.entries(WIDTHS)) {
        const touch = width === 'phone';
        const context = await browser.newContext({
          viewport,
          hasTouch: touch,
          isMobile: touch && engine !== 'firefox',
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(`${site.origin}/`);
        await page.waitForSelector('footer.next-footer');
        const rows = (await page.evaluate(
          `(${SNAPSHOT_IN_PAGE})(${JSON.stringify(SHELL_ROWS)})`,
        )) as Record<string, unknown>;
        for (const row of goldens.rows as { id: string; freeze: string }[]) {
          if (row.freeze !== 'parity') continue; // repair and declared rows are owner-graded, never asserted
          const golden = JSON.parse(
            readFileSync(new URL(`test/goldens/control/${row.id}/${width}.json`, app), 'utf8'),
          );
          const declared = DECLARED[row.id];
          assert.deepEqual(
            declared ? declared(rows[row.id] as Snap) : rows[row.id],
            golden,
            `${engine} ${width}: ${row.id} differs from the control`,
          );
        }
        assertProductionStrip(rows['shell.preview-strip'] as Snap, `${engine} ${width}`);
        await page.waitForFunction(() =>
          document
            .getAnimations()
            .every(
              (x) => x.effect?.getTiming().iterations === Infinity || x.playState !== 'running',
            ),
        );
        await page.screenshot({
          path: new URL(`${engine}-${width}-shell.png`, results).pathname,
          fullPage: true,
          animations: 'disabled',
        });
        // The composed app now mounts its first-visit toast. Dismiss it with real input before
        // operating footer links beneath it, as a visitor would.
        const later = page.locator('.next-consent-toast [aria-label="Ask me later"]');
        if (await later.count()) {
          await press(page, later, { touch });
          await later.waitFor({ state: 'hidden' });
        }
        for (const c of CASES) {
          const landed = await press(page, page.locator(c.selector).first(), {
            touch,
            follow: false,
          });
          assert.ok(
            landed.inside,
            `${engine} ${width} ${c.id}: the press landed outside the control`,
          );
          assert.match(
            landed.href ?? '',
            c.href,
            `${engine} ${width} ${c.id}: leads to ${landed.href}`,
          );
          await page.screenshot({
            path: new URL(`${engine}-${width}-${c.id}.png`, results).pathname,
          });
        }
        assert.deepEqual(errors, [], `${engine} ${width}: page errors`);
        await context.close();
      }
      const page = await browser.newPage();
      await page.goto(`${site.origin}/worker-check.html`);
      await page.waitForFunction('window.__workerCheck', null, { timeout: 30_000 });
      const workers = (await page.evaluate('window.__workerCheck')) as {
        worker: string;
        ok: boolean;
        error?: string;
      }[];
      assert.deepEqual(
        workers.filter((w) => !w.ok),
        [],
        `${engine}: emitted workers that failed to load`,
      );
      assert.equal(workers.length, 4);
    } finally {
      await browser.close();
    }
  });
}
