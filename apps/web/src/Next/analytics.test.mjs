import test from 'node:test';
import assert from 'node:assert/strict';
import {clean, allowed, deviceProperties, inputKind, HOST, MEASUREMENT_ID, GA_UNTIL, setStatsSink, modelArrival, jobStarted, jobFinished, setJobContext, resetVisitForTests, ARRIVAL_KEY} from './analytics.mjs';

// These tests pin what Google Analytics did during the comparison period, which ended on 14 December 2026 (the test
// 'Google Analytics stops for everyone' pins the end): they run on a clock inside that period, not today's.
Date.now = () => GA_UNTIL - 7 * 86400000;

const env = (over = {}) => ({location: {hostname: HOST, protocol: 'https:'}, navigator: {}, ...over});

// After the production promotion (29 November 2026) facemorph.me serves this app, so it is a production host too.
test('only the production hosts run analytics', () => {
  assert.equal(allowed(env()), true);
  assert.equal(allowed(env({location: {hostname: 'facemorph.me', protocol: 'https:'}})), true);
  for (const hostname of ['localhost', 'labs.facemorph.me', 'www.facemorph.me', 'tauri.localhost', 'next.facemorph.me.evil.test', 'facemorph.me.evil.test'])
    assert.equal(allowed(env({location: {hostname, protocol: 'https:'}})), false, hostname);
  assert.equal(allowed(env({location: {hostname: HOST, protocol: 'http:'}})), false);
  assert.equal(allowed({}), false);
});
test('automation, Save-Data, GPC and DNT switch it off', () => {
  assert.equal(allowed(env({navigator: {webdriver: true}})), false);
  assert.equal(allowed(env({navigator: {connection: {saveData: true}}})), false);
  assert.equal(allowed(env({navigator: {globalPrivacyControl: true}})), false);
  assert.equal(allowed(env({navigator: {doNotTrack: '1'}})), false);
  // effectiveType is deliberately not a reason to be timid (AGENTS.md).
  assert.equal(allowed(env({navigator: {connection: {effectiveType: '3g'}}})), true);
});
test('clean keeps closed vocabularies and bounded numbers, and drops everything else', () => {
  const kept = clean({action: 'morph', outcome: 'failed', route: 'webgpu', error_kind: 'memory', error_stage: 'synthesis', duration_ms: 1234.567, faces: 3, frames: 96, input_kind: 'photo', morph_kind: 'full-smooth-figure8'});
  assert.deepEqual(kept, {action: 'morph', outcome: 'failed', route: 'webgpu', error_kind: 'memory', error_stage: 'synthesis', duration_ms: 1234.6, faces: 3, frames: 96, input_kind: 'photo', morph_kind: 'full-smooth-figure8'});
  const dropped = clean({name: 'Alice', seed: 12345, file: 'me.jpg', message: 'Failed to fetch https://x', outcome: 'exploded', route: 'gpu9000', error_stage: 'Has Spaces', duration_ms: -5, faces: -1, frames: NaN, email: 'a@b.c'});
  assert.deepEqual(dropped, {});
  // No fixed face count (fm-id4c): a large count is recorded as it is, never clamped or dropped.
  for (const faces of [64, 65, 150, 9999]) assert.deepEqual(clean({faces}), {faces});
});
test('input kinds describe what was given without keeping it', () => {
  assert.equal(inputKind([{mode: 'text', value: 'hello'}, {mode: 'text', value: 'world'}]), 'name');
  assert.equal(inputKind([{mode: 'text', value: '4242'}]), 'seed');
  assert.equal(inputKind([{mode: 'photo'}]), 'photo');
  assert.equal(inputKind([{mode: 'photo'}, {mode: 'text', value: 'hello'}]), 'mixed');
  assert.equal(inputKind([]), undefined);
});
test('device properties are coarse bands, never raw values', () => {
  const p = deviceProperties({userAgent: 'Mozilla/5.0 (iPhone)', hardwareConcurrency: 6, deviceMemory: 4, gpu: {}}, true);
  assert.deepEqual(p, {platform: 'ios', webgpu: 'yes', cores_band: '5-8', memory_band: '4gb', isolated: 'yes'});
  assert.equal(deviceProperties({userAgent: 'x'}, undefined).cores_band, 'unknown');
});
test('the measurement id is the facemorph.me GA4 stream', () => assert.equal(MEASUREMENT_ID, 'G-F5F6JBLJ54'));

test('start at load queues the tag config and loads the script, without any product event', async () => {
  const scripts = [];
  globalThis.dataLayer = [];
  globalThis.document = {readyState: 'complete', createElement: () => ({}), head: {appendChild: script => scripts.push(script)}};
  globalThis.requestIdleCallback = callback => callback();
  const fresh = await import('./analytics.mjs?start-at-load');
  assert.equal(fresh.start(env()), true);
  const calls = globalThis.dataLayer.map(entry => Array.from(entry));
  assert.equal(calls[0][0], 'consent');
  assert.equal(calls[0][2].ad_storage, 'denied');
  const config = calls.find(call => call[0] === 'config');
  assert.equal(config[1], MEASUREMENT_ID);
  assert.deepEqual(config[2].linker.domains, ['facemorph.me', 'next.facemorph.me']);
  assert.equal(config[2].allow_google_signals, false);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, 'https://www.googletagmanager.com/gtag/js?id=' + MEASUREMENT_ID);
  // Idempotent: a second call must not queue a second config or load a second script.
  assert.equal(fresh.start(env()), false);
  assert.equal(scripts.length, 1);
  // Off-host it does nothing at all.
  const other = await import('./analytics.mjs?other-host');
  globalThis.dataLayer = [];
  assert.equal(other.start(env({location: {hostname: 'labs.facemorph.me', protocol: 'https:'}})), false);
  assert.equal(globalThis.dataLayer.length, 0);
  delete globalThis.document; delete globalThis.requestIdleCallback; delete globalThis.dataLayer;
});

test('Google Analytics stops for everyone from 14 December 2026, Melbourne midnight (end of the comparison period)', () => {
  const page = {location: {hostname: 'facemorph.me', protocol: 'https:'}, navigator: {}};
  assert.equal(new Date(GA_UNTIL).toISOString(), '2026-12-13T13:00:00.000Z');
  assert.equal(allowed(page, {now: GA_UNTIL - 1}), true);
  assert.equal(allowed(page, {now: GA_UNTIL}), false);
  assert.equal(allowed(page, {now: GA_UNTIL + 86400000}), false);
});

test('a visit reports where its face model came from once, then its faces and each face count it first reaches', () => {
  const sent = [];
  setStatsSink((kind, data) => sent.push([kind, data]), () => false);
  const run = (action, outcome) => { jobStarted({action, provider: 'webgpu', warm: true, target: 'x'}); jobFinished({action, outcome, provider: 'webgpu', elapsedMs: 50}); };
  const store = new Map(), storage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)};
  try {
    resetVisitForTests();
    // Faces before the state is known are not attributed to either kind of visit.
    setJobContext(() => ({faces: 1}));
    run('face', 'completed');
    assert.equal(sent.some(([k]) => k === 'arrival_faces'), false);
    modelArrival('stored', storage);
    modelArrival('none', storage);
    assert.deepEqual(sent.filter(([k]) => k === 'arrival'), [['arrival', {models: 'stored', device: 'first'}]]);
    sent.length = 0;
    setJobContext(() => ({faces: 4}));
    run('names', 'completed');
    setJobContext(() => ({faces: 30}));
    run('faces', 'cancelled');
    run('morph', 'completed');
    setJobContext(() => ({faces: 17}));
    run('blend', 'completed');
    // Only completed face-drawing jobs count: 4 then 17, so the visit passes 1, 5 and 20 faces, each once.
    assert.deepEqual(sent.filter(([k]) => k === 'arrival_faces' || k === 'visit_reach'), [
      ['arrival_faces', {models: 'stored', n: 4}],
      ['visit_reach', {models: 'stored', faces: 1}],
      ['arrival_faces', {models: 'stored', n: 17}],
      ['visit_reach', {models: 'stored', faces: 5}],
      ['visit_reach', {models: 'stored', faces: 20}],
    ]);
    // The next visit on this browser in the same state is not a new device; a new state is.
    resetVisitForTests(); sent.length = 0;
    modelArrival('stored', storage);
    resetVisitForTests();
    modelArrival('none', storage);
    assert.deepEqual(sent.filter(([k]) => k === 'arrival'), [['arrival', {models: 'stored', device: 'again'}], ['arrival', {models: 'none', device: 'first'}]]);
    assert.equal(store.get(ARRIVAL_KEY + 'stored'), '1');
    // Storage that refuses never throws into the product; the visit counts as seen.
    resetVisitForTests(); sent.length = 0;
    modelArrival('partial', {getItem() { throw Error('denied'); }});
    assert.deepEqual(sent, [['arrival', {models: 'partial', device: 'again'}]]);
  } finally {
    resetVisitForTests();
    setStatsSink(() => {}, () => false);
    setJobContext(() => ({}));
  }
});
