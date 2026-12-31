'use strict';

// CPU-only checks of shared and per-site settings in the production content script.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `source section exists: ${startMarker}`);
  return source.slice(start, end);
}
const production = [
  section('const DEFAULT_SETTINGS', '// Shader parameters for the WebGPU compositor'),
  section('function normalizeSettings(', '// ----'),
  section('// Settings saved for one site', 'function snapshot('),
  section('function runSpike(', '// ----'),
].join('\n');
const copy = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));

const topFrame = hostname => { const view = { location: { hostname } }; view.top = view; return view; };
// A real sub-frame has its own hostname, which must never be used as the site.
const subFrame = (ancestorOrigins, hostname = 'player.example') => ({ top: {}, location: { hostname, ancestorOrigins } });

async function harness(view, stored = {}) {
  const h = { stored: copy(stored), applied: [] };
  const context = vm.createContext({
    window: view, location: view.location, URL, h,
    ext: {
      runtime: { onMessage: { addListener: fn => { h.message = fn; } }, sendMessage: async report => { h.reports.push(report); } },
      storage: {
        onChanged: { addListener: fn => { h.changed = fn; } },
        local: { get: async defaults => { h.requested = Object.keys(defaults); return copy({ ...defaults, ...h.stored }); } },
      },
    },
  });
  vm.runInContext(`
    const log = () => {}, attachDiscoveryListeners = () => {}, rescan = () => {}, toggleOverlay = () => {};
    let settingsLoaded = false, settings;
    const applySettings = value => { settings = normalizeSettings(value); h.applied.push(settings); };
    const snapshot = () => ({ settings: { ...settings }, site: siteHost, scope: activeScope() });
    ${production}
    settings = normalizeSettings(DEFAULT_SETTINGS);
    runSpike();
  `, context);
  h.reports = [];
  h.state = () => vm.runInContext('snapshot()', context);
  h.pageSite = other => { context.other = other; return vm.runInContext('pageSite(other)', context); };
  // Browser behaviour: storage changes first, every frame hears about it later.
  h.store = changes => {
    const event = {};
    for (const [key, newValue] of Object.entries(changes)) {
      event[key] = { oldValue: h.stored[key], ...(newValue === undefined ? {} : { newValue: copy(newValue) }) };
      if (newValue === undefined) delete h.stored[key]; else h.stored[key] = copy(newValue);
    }
    h.changed(event, 'local');
  };
  h.send = message => { let answer; h.message(copy(message), {}, value => { answer = value; }); return answer; };
  await tick();
  return h;
}

(async () => {
  const h = await harness(topFrame('news.example'));

  // The site is always the page in the address bar.
  assert.equal(h.pageSite(topFrame('news.example')), 'news.example');
  assert.equal(h.pageSite(topFrame('')), '', 'a top-level about:blank page has no site');
  const list = (...origins) => origins;
  assert.equal(h.pageSite(subFrame(list('https://news.example'))), 'news.example', 'an embedded player belongs to the page around it');
  assert.equal(h.pageSite(subFrame(list('https://ads.example', 'https://news.example:8443'))), 'news.example', 'the last ancestor is the top page');
  assert.equal(h.pageSite(subFrame(list('https://news.example'), '')), 'news.example', 'about:blank and srcdoc frames use the page around them');
  assert.equal(h.pageSite(subFrame(list('null'))), '', 'an opaque top page has no site');
  assert.equal(h.pageSite(subFrame(list('https://news.example', 'null'))), '', 'a masked top page is never replaced by a nearer ancestor');
  assert.equal(h.pageSite(subFrame(undefined)), '', 'Firefox before 148 cannot name the top page');
  assert.equal(h.pageSite(subFrame(list())), '');
  assert.equal(h.pageSite(subFrame(list('not a url'))), '');
  assert.equal(h.pageSite({ get top() { throw new Error('blocked'); } }), '');

  // Without a profile nothing changes for existing users.
  assert.equal(h.state().scope, 'global');
  assert.equal(h.state().site, 'news.example');
  h.store({ mode: 'ravu', strength: 40 });
  assert.equal(h.state().settings.mode, 'ravu');
  assert.equal(h.state().settings.strength, 40);
  h.store({ strength: undefined });
  assert.equal(h.state().settings.strength, 100, 'a removed key returns to its default');
  const applied = h.applied.length;
  h.store({ 'site:other.example': { mode: 'off' }, fvNeuralModelV1: { id: 'x' } });
  assert.equal(h.applied.length, applied, 'settings of another site are not applied here');

  // Site settings win, missing keys inherit, shared-only keys always stay shared.
  const shared = { mode: 'rcas', strength: 20, saturation: 130, bypassAt: '1080', compare: true, fiNeuralRevision: 5 };
  // A complete profile as the store version 0.0.76 writes it: no picture or bypass keys.
  const fromStore = { mode: 'ravu', strength: 70, protectNoise: false, quality: 'high', interaction: 'quality', resumeMode: 'ravu',
    fiInfra: true, fiSceneCut: true, fiHalfLuma: true, fiBlockMatch: true, fiFallback: true, fiEngine: 'ifrnet', fiProfile: 'quality' };
  for (const view of [topFrame('news.example'), subFrame(list('https://news.example'))]) {
    const own = await harness(view, { ...shared, 'site:news.example': fromStore });
    assert.equal(own.state().scope, 'site');
    const s = own.state().settings;
    assert.deepEqual([s.mode, s.strength, s.fiInfra, s.fiProfile], ['ravu', 70, true, 'quality']);
    assert.deepEqual([s.saturation, s.bypassAt], [130, '1080'], 'keys unknown to the store version inherit the shared value');
    assert.equal(s.interaction, 'smooth', 'the retired choice falls back to the default');
    assert.equal(s.compare, true, 'comparison stays shared across tabs');

    // A slider preview is applied but not stored. Unrelated events must keep it.
    own.send({ type: 'fv-settings', site: 'news.example', settings: { strength: 55 } });
    const before = own.applied.length;
    own.store({ mode: 'native', strength: 10 });
    assert.equal(own.applied.length, before, 'shared changes do not reach keys the site has');
    own.store({ saturation: 90 });
    assert.equal(own.state().settings.saturation, 90, 'shared changes reach keys the site lacks');
    assert.equal(own.state().settings.strength, 55, 'a storage event for the other scope keeps the live preview');
    own.store({ outline: true, fiDebug: 2, fiNeuralRevision: 6 });
    assert.deepEqual([own.state().settings.outline, own.state().settings.fiDebug, own.state().settings.fiNeuralRevision], [true, 2, 6]);
    own.store({ 'site:news.example': { ...fromStore, quality: 'balanced' } });
    assert.equal(own.state().settings.quality, 'balanced', 'another tab of this site is followed');
    assert.equal(own.state().settings.strength, 55, 'only the key that changed is applied');

    // Shared-only keys inside a profile are ignored rather than frozen.
    own.store({ 'site:news.example': { ...fromStore, compare: false, fiNeuralRevision: 1 } });
    assert.deepEqual([own.state().settings.compare, own.state().settings.fiNeuralRevision], [true, 6]);
    own.store({ 'site:news.example': undefined });
    assert.equal(own.state().scope, 'global');
    assert.equal(own.state().settings.mode, 'native', 'a removed profile returns to the shared settings');
  }

  // Previews in the shared scope survive events for this or another site.
  const live = await harness(topFrame('news.example'), shared);
  live.send({ type: 'fv-settings', site: 'news.example', settings: { strength: 33 } });
  live.store({ 'site:other.example': { strength: 1 } });
  live.store({ quality: 'auto' });
  assert.deepEqual([live.state().settings.strength, live.state().settings.quality], [33, 'auto']);

  // Switching: the message and the storage event may arrive in either order.
  const profile = { mode: 'artcnn', strength: 60 };
  for (const eventFirst of [true, false]) {
    const page = await harness(topFrame('news.example'), shared);
    let answer;
    const step = (value, settings) => {
      if (eventFirst) page.store({ 'site:news.example': value });
      answer = page.send({ type: 'fv-profile', site: 'news.example', settings, report: true });
      if (!eventFirst) page.store({ 'site:news.example': value });
    };
    step(profile, profile);
    assert.deepEqual([answer.scope, answer.settings.mode, answer.settings.strength], ['site', 'artcnn', 60]);
    assert.equal(page.reports.at(-1).state.scope, 'site', 'the answer is also pushed for pages with several frames');
    page.send({ type: 'fv-settings', site: 'news.example', settings: { strength: 5 } });
    step(undefined, null);
    assert.deepEqual([answer.scope, answer.settings.mode, answer.settings.strength], ['global', 'rcas', 20],
      'All sites restores the stored shared settings, also after an unsaved preview');
    assert.equal(page.state().settings.strength, 20);
  }

  // A frame that cannot name its page uses shared settings only.
  const unknown = await harness(subFrame(undefined), { ...shared, 'site:player.example': { mode: 'off' }, 'site:': { mode: 'off' } });
  assert.ok(!unknown.requested.some(key => key.startsWith('site:')));
  assert.deepEqual([unknown.state().site, unknown.state().scope, unknown.state().settings.mode], ['', 'global', 'rcas']);
  unknown.store({ 'site:': { mode: 'off' } });
  assert.equal(unknown.state().settings.mode, 'rcas');
  assert.equal(unknown.send({ type: 'fv-settings', site: 'news.example', settings: { mode: 'off' } }), undefined, 'edits of a site do not answer here');
  assert.equal(unknown.send({ type: 'fv-profile', site: 'news.example', settings: profile }), undefined);
  assert.equal(unknown.state().settings.mode, 'rcas');
  assert.equal(unknown.send({ type: 'fv-settings', site: '', settings: { mode: 'native' } }).settings.mode, 'native');
  assert.equal(unknown.send({ type: 'fv-status' }).site, '', 'status requests reach every frame');

  console.log('PASS: page site from every kind of frame, shared/site merge, store-version profiles, storage events, previews and scope switching (CPU mocks).');
})().catch(error => { console.error(error); process.exitCode = 1; });
