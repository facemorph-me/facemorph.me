#!/usr/bin/env node
// Production promotion (fm-fy2.12, runbook action production-promotion): facemorph.me from legacy Vercel (classic
// master) to the on-device app. Production is its own Worker, facemorph-production (hosting/publish-targets.json),
// deployed first by release.yml site=promote target=production with a green next run's artifact; next.facemorph.me
// keeps deploying every push for testing (operator, 30 November 2026). Same mechanism as next.facemorph.me
// (hosting/next-static/attach-domain.py): the apex A record to Vercel is removed and facemorph.me is attached to
// facemorph-production as a Workers Custom Domain. The existing facemorph.me/stats/* route keeps the statistics Worker
// in front of /stats/. Then classic deploy.yml (the Vercel publisher) is disabled so only one publisher remains.
//
//   node scripts/delivery/promote-production.mjs check      read-only: every precondition and the exact plan
//   node scripts/delivery/promote-production.mjs go         check, then switch; restores DNS if the attach fails
//   node scripts/delivery/promote-production.mjs rollback   facemorph.me back to Vercel (classic master)
//   node scripts/delivery/promote-production.mjs status     what facemorph.me serves now
//
// Credentials: CLOUDFLARE_API_TOKEN if set, else the logged-in `cf` session (refreshed by `cf auth whoami`; the token
// is read at run time and never printed). gh must be logged in for the classic workflow switch.
// Every step prints one JSON line; the before-state is written to --state (default: a file in the OS temp dir) so a
// rollback can restore the exact record.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ACCOUNT = '8f550a622a484c03d9267efd45573583';
const ZONE = '893772fe7a5a4ee368f71706bc19e609';
const HOST = 'facemorph.me';
const WORKER = 'facemorph-production';
// The promoted Worker's own address: what facemorph.me must serve once attached.
const REFERENCE = 'facemorph-production.cdilga.workers.dev'; // the Worker's own address (workers.dev stays on)
const VERCEL = { type: 'A', name: HOST, content: '76.76.21.21', proxied: false, ttl: 1 };
const CLASSIC = { repo: 'facemorph-me/facemorph.me-classic', workflow: 'deploy.yml' };
const STATS_ROUTE = `${HOST}/stats/*`;

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PATH = `${join(REPO, 'node_modules/.bin')}${delimiter}${process.env.PATH}`;
const [command = 'check', ...rest] = process.argv.slice(2);
const opt = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);
const STATE = opt('--state', join(tmpdir(), 'facemorph-promotion-state.json'));
const log = (step, ok, detail = {}) =>
  process.stdout.write(`${JSON.stringify({ step, ok, ...detail })}\n`);
const run = (cmd, args, timeout = 120_000) => {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout,
    env: { ...process.env, PATH },
    maxBuffer: 1 << 26,
  });
  return {
    status: r.status ?? 1,
    out: r.stdout ?? '',
    err: (r.stderr ?? '') + (r.error ? String(r.error) : ''),
  };
};

function token() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  run('cf', ['auth', 'whoami']); // refreshes the session token when it has expired
  return JSON.parse(readFileSync(join(homedir(), '.config/cloudflare/config/default.json'), 'utf8'))
    .oauth_token;
}
const TOKEN = token();
async function api(path, method = 'GET', body) {
  const init = {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(`https://api.cloudflare.com/client/v4/${path}`, init);
  const json = await r.json().catch(() => ({}));
  if (!json.success)
    throw new Error(
      `${method} ${path}: ${r.status} ${JSON.stringify(json.errors ?? json).slice(0, 300)}`,
    );
  return json.result;
}

const records = () => api(`zones/${ZONE}/dns_records?name=${HOST}&per_page=100`);
const domains = () => api(`accounts/${ACCOUNT}/workers/domains?hostname=${HOST}`);
const routes = () => api(`zones/${ZONE}/workers/routes`);
const sha256 = async (url) => {
  const r = await fetch(url, { redirect: 'manual', headers: { 'Cache-Control': 'no-cache' } });
  // Cloudflare's zone analytics beacon is injected at the edge on zone hosts only (not workers.dev): not the build.
  const text = (await r.text()).replace(
    /<script[^>]*static\.cloudflareinsights\.com\/beacon\.min\.js[^>]*><\/script>/g,
    '',
  );
  const bytes = new TextEncoder().encode(text);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  return {
    status: r.status,
    digest,
    server: r.headers.get('server'),
    vercel: r.headers.has('x-vercel-id'),
  };
};

async function state() {
  const [recs, doms, rts] = await Promise.all([records(), domains(), routes()]);
  const ours = doms.filter((d) => d.hostname === HOST);
  const workflow = run('gh', [
    'api',
    `repos/${CLASSIC.repo}/actions/workflows/${CLASSIC.workflow}`,
    '--jq',
    '.state',
  ]);
  const [live, reference] = await Promise.all([
    sha256(`https://${HOST}/`),
    sha256(`https://${REFERENCE}/`),
  ]);
  return {
    at: new Date().toISOString(),
    addressRecords: recs
      .filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type))
      .map(({ id, type, name, content, proxied, ttl }) => ({
        id,
        type,
        name,
        content,
        proxied,
        ttl,
      })),
    customDomain: ours.map(({ id, hostname, service, environment }) => ({
      id,
      hostname,
      service,
      environment,
    })),
    statsRoute: rts.some((r) => r.pattern === STATS_ROUTE && r.script === 'facemorph-stats'),
    classicDeploy:
      workflow.status === 0
        ? workflow.out.trim()
        : `unknown (${workflow.err.trim().slice(0, 120)})`,
    served: { [HOST]: live, [REFERENCE]: reference, samePage: live.digest === reference.digest },
  };
}

async function check() {
  const s = await state();
  const problems = [];
  const vercelOnly =
    s.addressRecords.length === 1 &&
    s.addressRecords[0].type === 'A' &&
    s.addressRecords[0].content === VERCEL.content &&
    s.customDomain.length === 0;
  const promoted =
    s.addressRecords.length === 0 &&
    s.customDomain.length === 1 &&
    s.customDomain[0].service === WORKER;
  if (!vercelOnly && !promoted)
    problems.push(
      'facemorph.me DNS is neither the Vercel A record alone nor the promoted custom domain',
    );
  if (!s.statsRoute) problems.push(`route ${STATS_ROUTE} -> facemorph-stats is missing`);
  if (s.served[REFERENCE].status !== 200)
    problems.push(`${REFERENCE} answered ${s.served[REFERENCE].status}`);
  log('state', true, s);
  log('check', problems.length === 0, {
    phase: vercelOnly ? 'before (Vercel)' : promoted ? 'promoted' : 'unexpected',
    problems,
  });
  return { s, vercelOnly, promoted, ok: problems.length === 0 };
}

async function waitFor(predicate, what, seconds = 300) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const live = await sha256(`https://${HOST}/`).catch((e) => ({ status: 0, error: String(e) }));
    if (await predicate(live)) return log(`wait: ${what}`, true, { live });
    if (Date.now() > end)
      return (log(`wait: ${what}`, false, { live, note: `not seen within ${seconds}s` }), false);
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function go() {
  const { s, vercelOnly, promoted, ok } = await check();
  if (!ok) return process.exit(1);
  if (promoted) return log('go', true, { note: 'already promoted; nothing changed' });
  if (!vercelOnly) return process.exit(1);
  writeFileSync(STATE, `${JSON.stringify(s, null, 2)}\n`);
  log('before-state', true, { file: STATE });
  const record = s.addressRecords[0];
  await api(`zones/${ZONE}/dns_records/${record.id}`, 'DELETE');
  log('dns: remove Vercel A record', true, { id: record.id, content: record.content });
  try {
    const d = await api(`accounts/${ACCOUNT}/workers/domains`, 'PUT', {
      hostname: HOST,
      service: WORKER,
      zone_id: ZONE,
      environment: 'production',
    });
    log('custom domain: attach facemorph.me -> facemorph-production', true, {
      id: d.id,
      hostname: d.hostname,
      service: d.service,
    });
  } catch (error) {
    log('custom domain: attach facemorph.me -> facemorph-production', false, {
      error: String(error),
    });
    const restored = await api(`zones/${ZONE}/dns_records`, 'POST', { ...VERCEL, ttl: record.ttl });
    log('dns: restore Vercel A record', true, { id: restored.id });
    return process.exit(1);
  }
  const reference = (await sha256(`https://${REFERENCE}/`)).digest;
  await waitFor(
    (live) => live.status === 200 && live.digest === reference,
    `facemorph.me serves the same page as ${REFERENCE}`,
  );
  const disabled = run('gh', ['workflow', 'disable', CLASSIC.workflow, '-R', CLASSIC.repo]);
  log('classic deploy.yml (Vercel publisher): disable', disabled.status === 0, {
    detail: (disabled.out + disabled.err).trim().slice(0, 200),
  });
  log('next', true, {
    run: [
      'node scripts/delivery/post-delivery-check.mjs --mode app --host facemorph.me',
      'node scripts/delivery/annotate-cutover.mjs --action production-promotion --host facemorph.me --digest <deploy-next digest>',
    ],
  });
}

async function rollback() {
  const s = await state();
  for (const d of s.customDomain) {
    await api(`accounts/${ACCOUNT}/workers/domains/${d.id}`, 'DELETE');
    log('custom domain: detach', true, d);
  }
  let saved;
  try {
    saved = JSON.parse(readFileSync(STATE, 'utf8')).addressRecords[0];
  } catch {}
  const want = saved && saved.content === VERCEL.content ? { ...VERCEL, ttl: saved.ttl } : VERCEL;
  if (!s.addressRecords.some((r) => r.type === 'A' && r.content === VERCEL.content)) {
    const created = await api(`zones/${ZONE}/dns_records`, 'POST', want);
    log('dns: restore Vercel A record', true, { id: created.id, content: want.content });
  }
  const enabled = run('gh', ['workflow', 'enable', CLASSIC.workflow, '-R', CLASSIC.repo]);
  log('classic deploy.yml: enable', enabled.status === 0, {
    detail: (enabled.out + enabled.err).trim().slice(0, 200),
  });
  await waitFor(
    (live) => live.status === 200 && live.vercel,
    'facemorph.me served by Vercel again',
  );
}

const commands = { check, go, rollback, status: async () => log('status', true, await state()) };
if (!commands[command]) {
  process.stderr.write('usage: promote-production.mjs check|go|rollback|status [--state <file>]\n');
  process.exit(2);
}
await commands[command]();
