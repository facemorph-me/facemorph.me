import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, increments, exposition, StatsCounters } from './worker.mjs';

// An in-memory stand-in for the Durable Object's SQLite storage, enough for the two statements it runs.
function fakeSql() {
  const rows = new Map();
  return {
    rows,
    exec(sql, key, by) {
      if (sql.startsWith('INSERT')) rows.set(key, (rows.get(key) || 0) + by);
      return { toArray: () => [...rows].map(([k, value]) => ({ key: k, value })) };
    },
  };
}
function env(token = 'scrape-secret') {
  const sql = fakeSql();
  const obj = new StatsCounters({ storage: { sql } });
  return {
    sql,
    SCRAPE_TOKEN: token,
    COUNTERS: {
      idFromName: () => 'global',
      get: () => ({ fetch: (u, i) => obj.fetch(new Request(u, i)) }),
    },
  };
}
const beacon = (events) => JSON.stringify({ v: 1, events });
const post = (body, headers = {}) =>
  new Request('https://next.facemorph.me/stats/v1', {
    method: 'POST',
    body,
    headers: {
      origin: 'https://next.facemorph.me',
      'sec-fetch-site': 'same-origin',
      'user-agent': 'Mozilla/5.0 (iPhone)',
      'cf-connecting-ip': '203.0.113.' + Math.floor(Math.random() * 250),
      ...headers,
    },
  });

test('valid beacon becomes aggregate counters only', async () => {
  const e = env();
  const res = await handle(
    post(
      beacon([
        { t: 'visit', platform: 'ios', visit: 'first' },
        {
          t: 'job',
          action: 'photo',
          route: 'cpu',
          outcome: 'completed',
          platform: 'ios',
          ms: 31000,
        },
        { t: 'job', action: 'face', route: 'webgpu', outcome: 'failed', platform: 'desktop' },
        { t: 'export', kind: 'image', method: 'save' },
      ]),
    ),
    e,
  );
  assert.equal(res.status, 204);
  const keys = [...e.sql.rows.keys()];
  assert.ok(
    keys.includes('fm_web_visits_total{app="candidate",host="next",platform="ios",visit="first"}'),
  );
  assert.ok(
    keys.includes(
      'fm_web_jobs_total{app="candidate",host="next",action="photo",route="cpu",platform="ios",outcome="completed"}',
    ),
  );
  assert.equal(
    e.sql.rows.get(
      'fm_web_job_duration_seconds_bucket{app="candidate",host="next",action="photo",route="cpu",platform="ios",le="60"}',
    ),
    1,
  );
  assert.equal(
    e.sql.rows.get(
      'fm_web_job_duration_seconds_bucket{app="candidate",host="next",action="photo",route="cpu",platform="ios",le="30"}',
    ),
    0,
    'every bucket exists from the first observation, 0 where the value does not reach it',
  );
  assert.ok(keys.every((k) => k.startsWith('fm_web_')));
  assert.ok(!keys.some((k) => k.includes('203.0.113')), 'no address stored');
});

test('unknown vocabulary, free text and oversized values are dropped or clamped', () => {
  const inc = increments({
    v: 1,
    events: [
      { t: 'job', action: 'hello world', route: 'cpu', outcome: 'completed', ms: 5 },
      { t: 'visit', platform: 'ios', visit: 'sneaky"}' },
      { t: 'frames', n: 1e12 },
      {
        t: 'job',
        action: 'face',
        route: 'mars',
        outcome: 'completed',
        platform: 'toaster',
        ms: 1e12,
      },
    ],
  });
  const keys = [...inc.keys()];
  assert.ok(
    !keys.some(
      (k) =>
        k.includes('hello') || k.includes('sneaky') || k.includes('mars') || k.includes('toaster'),
    ),
  );
  assert.equal(
    inc.get('fm_web_morph_frames_total{app="candidate",host="next",platform="unknown"}'),
    100000,
  );
  assert.equal(
    inc.get(
      'fm_web_job_duration_seconds_sum{app="candidate",host="next",action="face",route="unknown",platform="unknown"}',
    ),
    3600,
  );
});

test('malformed or oversized beacons are refused', async () => {
  const e = env();
  assert.equal((await handle(post('not json'), e)).status, 400);
  assert.equal((await handle(post(JSON.stringify({ v: 2, events: [] })), e)).status, 400);
  assert.equal(
    (await handle(post(beacon(Array.from({ length: 201 }, () => ({ t: 'visit' })))), e)).status,
    400,
  );
  assert.equal(
    (await handle(post(beacon([{ t: 'visit', pad: 'x'.repeat(5000) }])), e)).status,
    413,
  );
  assert.equal(increments({ v: 1, events: Array.from({ length: 201 }, () => ({})) }), null);
  assert.equal(e.sql.rows.size, 0);
});

test('only same-origin POSTs from the app hosts are accepted; automation is ignored', async () => {
  const e = env();
  const body = beacon([{ t: 'visit', platform: 'ios', visit: 'first' }]);
  assert.equal((await handle(post(body, { origin: 'https://evil.example' }), e)).status, 403);
  assert.equal((await handle(post(body, { 'sec-fetch-site': 'cross-site' }), e)).status, 403);
  assert.equal(
    (await handle(post(body, { 'user-agent': 'Mozilla/5.0 HeadlessChrome/130' }), e)).status,
    204,
  );
  assert.equal((await handle(new Request('https://next.facemorph.me/stats/v1'), e)).status, 405);
  assert.equal(e.sql.rows.size, 0);
});

test('a client sending too fast is rate limited', async () => {
  const e = env();
  const body = beacon([{ t: 'visit', platform: 'desktop', visit: 'returning' }]);
  const statuses = [];
  for (let i = 0; i < 25; i++)
    statuses.push((await handle(post(body, { 'cf-connecting-ip': '198.51.100.7' }), e)).status);
  assert.ok(statuses.slice(0, 20).every((s) => s === 204));
  assert.ok(statuses.slice(20).every((s) => s === 429));
});

test('metrics need the bearer token and render Prometheus text', async () => {
  const e = env();
  await handle(post(beacon([{ t: 'ttfr', cache: 'cold', platform: 'android', ms: 8000 }])), e);
  const scrape = (auth) =>
    handle(
      new Request('https://next.facemorph.me/stats/metrics', {
        headers: auth ? { authorization: auth } : {},
      }),
      e,
    );
  assert.equal((await scrape()).status, 401);
  assert.equal((await scrape('Bearer wrong-secret!')).status, 401);
  const res = await scrape('Bearer scrape-secret');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /# TYPE fm_web_time_to_first_result_seconds histogram/);
  assert.match(
    text,
    /fm_web_time_to_first_result_seconds_bucket\{app="candidate",host="next",cache="cold",platform="android",le="10"\} 1/,
  );
  assert.match(
    text,
    /fm_web_time_to_first_result_seconds_count\{app="candidate",host="next",cache="cold",platform="android"\} 1/,
  );
});

test('exposition ignores keys outside the fm_web_ families', () => {
  assert.equal(exposition([{ key: 'other_total{a="b"}', value: 3 }]), '');
});

test('app and host labels separate candidate, monorepo and the two hosts', () => {
  const inc = increments(
    { v: 1, app: 'monorepo', events: [{ t: 'visit', platform: 'ios', visit: 'first' }] },
    'facemorph',
  );
  assert.ok(
    inc.has('fm_web_visits_total{app="monorepo",host="facemorph",platform="ios",visit="first"}'),
  );
  const odd = increments({
    v: 1,
    app: 'evil"}',
    events: [{ t: 'visit', platform: 'ios', visit: 'first' }],
  });
  assert.ok(
    odd.has('fm_web_visits_total{app="candidate",host="next",platform="ios",visit="first"}'),
  );
});

test('compute and model-ready timings become their own histograms', () => {
  const inc = increments({
    v: 1,
    events: [
      { t: 'compute', action: 'face', route: 'webgpu', platform: 'desktop', ms: 80 },
      { t: 'model', phase: 'cache', platform: 'android', ms: 4000 },
      { t: 'model', phase: 'download', platform: 'ios', ms: 45000 },
      { t: 'model', phase: 'compile', platform: 'ios', ms: 10 },
      { t: 'compute', action: 'face', route: 'webgpu', ms: -1 },
      { t: 'job_warm', action: 'names', route: 'cpu', platform: 'android', ms: 2500 },
    ],
  });
  assert.equal(
    inc.get(
      'fm_web_job_warm_seconds_bucket{app="candidate",host="next",action="names",route="cpu",platform="android",le="5"}',
    ),
    1,
  );
  assert.equal(
    inc.get(
      'fm_web_compute_seconds_bucket{app="candidate",host="next",action="face",route="webgpu",platform="desktop",le="0.1"}',
    ),
    1,
  );
  assert.equal(
    inc.get(
      'fm_web_model_ready_seconds_count{app="candidate",host="next",phase="cache",platform="android"}',
    ),
    1,
  );
  assert.equal(
    inc.get(
      'fm_web_model_ready_seconds_sum{app="candidate",host="next",phase="download",platform="ios"}',
    ),
    45,
  );
  assert.ok(![...inc.keys()].some((k) => k.includes('compile')), 'unknown phase dropped');
  assert.equal(
    [...inc.keys()].filter((k) => k.startsWith('fm_web_compute_seconds_count')).length,
    1,
    'negative duration dropped',
  );
  const text = exposition([...inc].map(([key, value]) => ({ key, value })));
  assert.match(text, /# TYPE fm_web_compute_seconds histogram/);
  assert.match(text, /# TYPE fm_web_model_ready_seconds histogram/);
});

test('host comes from the Origin header, never the body; app defaults to candidate', async () => {
  const e = env();
  const visit = { t: 'visit', platform: 'android', visit: 'returning' };
  const sent = (body, origin) =>
    handle(post(JSON.stringify(body), { origin }), e).then((r) => r.status);
  assert.equal(
    await sent({ v: 1, host: 'next', app: 'monorepo', events: [visit] }, 'https://facemorph.me'),
    204,
  );
  assert.equal(
    await sent({ v: 1, host: 'facemorph', events: [visit] }, 'https://next.facemorph.me'),
    204,
  );
  const keys = [...e.sql.rows.keys()].filter((k) => k.startsWith('fm_web_visits_total'));
  assert.deepEqual(keys.sort(), [
    'fm_web_visits_total{app="candidate",host="next",platform="android",visit="returning"}',
    'fm_web_visits_total{app="monorepo",host="facemorph",platform="android",visit="returning"}',
  ]);
});

test('stops, the download prompt and feature uses become their own counters (30 November 2026)', () => {
  const inc = increments(
    {
      v: 1,
      app: 'monorepo',
      events: [
        {
          t: 'stop',
          action: 'face',
          route: 'webgpu',
          platform: 'ios',
          outcome: 'failed',
          kind: 'memory',
          stage: 'synthesis',
        },
        {
          t: 'stop',
          action: 'photo',
          route: 'cpu',
          platform: 'android',
          outcome: 'interrupted',
          kind: 'aborted',
          stage: 'download',
        },
        {
          t: 'stop',
          action: 'face',
          route: 'cpu',
          platform: 'desktop',
          outcome: 'cancelled',
          kind: 'secret text',
          stage: '/home/x',
        },
        { t: 'stop', action: 'face', outcome: 'completed' },
        { t: 'gate', platform: 'desktop', scope: 'route', decision: 'shown' },
        { t: 'gate', platform: 'desktop', scope: 'route', decision: 'accepted' },
        { t: 'gate', platform: 'ios', scope: 'whatever', decision: 'declined' },
        { t: 'gate', platform: 'ios', scope: 'route', decision: 'maybe' },
        { t: 'use', platform: 'android', feature: 'names', outcome: 'ready' },
        { t: 'use', platform: 'android', feature: 'other', outcome: 'ready' },
        { t: 'arrival', platform: 'ios', models: 'stored', device: 'first' },
        { t: 'arrival', platform: 'desktop', models: 'none', device: 'first' },
        { t: 'arrival', platform: 'desktop', models: 'partial', device: 'whoever' },
        { t: 'arrival', platform: 'desktop', models: 'evicted', device: 'first' },
        { t: 'arrival_faces', platform: 'desktop', models: 'stored', n: 37 },
        { t: 'arrival_faces', platform: 'desktop', models: 'stored', n: 3 },
        { t: 'arrival_faces', platform: 'desktop', models: 'none', n: 1e9 },
        { t: 'arrival_faces', platform: 'desktop', models: 'none', n: -1 },
        { t: 'visit_reach', platform: 'android', models: 'none', faces: 20 },
        { t: 'visit_reach', platform: 'android', models: 'none', faces: 21 },
      ],
    },
    'facemorph',
  );
  const site = 'app="monorepo",host="facemorph"';
  assert.deepEqual(Object.fromEntries(inc), {
    [`fm_web_job_stops_total{${site},action="face",route="webgpu",platform="ios",outcome="failed",kind="memory",stage="synthesis"}`]: 1,
    [`fm_web_job_stops_total{${site},action="photo",route="cpu",platform="android",outcome="interrupted",kind="aborted",stage="download"}`]: 1,
    // Unknown words never reach a label: the kind and the stage fall back to their catch-alls.
    [`fm_web_job_stops_total{${site},action="face",route="cpu",platform="desktop",outcome="cancelled",kind="unknown",stage="other"}`]: 1,
    [`fm_web_download_prompts_total{${site},platform="desktop",scope="route",decision="shown"}`]: 1,
    [`fm_web_download_prompts_total{${site},platform="desktop",scope="route",decision="accepted"}`]: 1,
    [`fm_web_download_prompts_total{${site},platform="ios",scope="other",decision="declined"}`]: 1,
    [`fm_web_feature_uses_total{${site},platform="android",feature="names",outcome="ready"}`]: 1,
    // An unknown arrival state is dropped, never counted under a made-up label.
    [`fm_web_model_arrivals_total{${site},platform="ios",models="stored",device="first"}`]: 1,
    [`fm_web_model_arrivals_total{${site},platform="desktop",models="none",device="first"}`]: 1,
    [`fm_web_model_arrivals_total{${site},platform="desktop",models="partial",device="again"}`]: 1,
    // Faces add up per state; a count is capped at one job's bound and a nonsense one is dropped.
    [`fm_web_arrival_faces_total{${site},platform="desktop",models="stored"}`]: 40,
    [`fm_web_arrival_faces_total{${site},platform="desktop",models="none"}`]: 4096,
    // Only the fixed face counts become labels.
    [`fm_web_visit_faces_reached_total{${site},platform="android",models="none",faces="20"}`]: 1,
  });
  const text = exposition([...inc].map(([key, value]) => ({ key, value })));
  for (const name of [
    'fm_web_job_stops_total',
    'fm_web_download_prompts_total',
    'fm_web_feature_uses_total',
    'fm_web_model_arrivals_total',
    'fm_web_arrival_faces_total',
    'fm_web_visit_faces_reached_total',
  ])
    assert.match(text, new RegExp(`# TYPE ${name} counter`));
  for (const key of inc.keys()) assert.ok(key.length <= 300, key);
});
