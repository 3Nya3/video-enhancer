'use strict';

// CPU-only checks that the high-resolution skip drops the upscaler and nothing
// else. Runs the whole production content script against a recording GL mock.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const file = path.join(__dirname, '../content.js');
const source = fs.readFileSync(file, 'utf8');

function harness() {
  const h = { uploads: [], draws: [], uniforms: {}, paired: [] };
  const constants = {};
  const gl = new Proxy({
    getError: () => gl.NO_ERROR,
    checkFramebufferStatus: () => gl.FRAMEBUFFER_COMPLETE,
    texImage2D: (...args) => { if (args.at(-1)?.videoWidth) h.uploads.push(args.at(-1).frame); },
    texSubImage2D: (...args) => { if (args.at(-1)?.videoWidth) h.uploads.push(args.at(-1).frame); },
    useProgram: program => { h.program = program; },
    uniform1f: (location, value) => { h.uniforms[location] = value; },
    drawArrays: () => h.draws.push(h.program),
  }, {
    get(target, name) {
      if (name in target) return target[name];
      if (/^[A-Z]/.test(name)) return constants[name] ??= Object.keys(constants).length + 1;
      return () => ({});
    },
  });
  const quiet = { log() {}, warn() {} };
  const context = vm.createContext({
    require: createRequire(file), __dirname: path.dirname(file), console: quiet, performance, URL, AbortController,
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  vm.runInContext(fs.readFileSync(path.join(file, '../fi-core.js'), 'utf8'), context);
  vm.runInContext(source, context, { filename: file }); // Without a page this is only its self-check.
  Object.assign(context, { h, gl });
  context.window = { screen: { height: 2160 }, devicePixelRatio: 1, innerWidth: 1920, innerHeight: 1080, addEventListener() {}, removeEventListener() {} };
  context.document = { hidden: false, addEventListener() {}, removeEventListener() {}, getElementById: () => null };
  vm.runInContext(`
    videoOverlayGeometry = () => ({ left: 0, top: 0, width: 1920, height: 1080, screenWidth: h.output[0], screenHeight: h.output[1], clip: 'none' });
    fixedToViewport = () => false;
    warmFiPrograms = fiWarmGpu = scheduleRescan = observeVideoLayout = () => {};
    fiAfterVideoUpload = video => { h.paired.push(video.videoHeight); return false; };
    createOverlay = () => { throw new Error('the overlay already exists'); };
    h.output = [3840, 2160];
    const parent = {}, style = { display: 'none' };
    canvas = { width: 1, height: 1, style, dataset: {}, parentNode: parent };
    globalThis.video = { videoWidth: 3840, videoHeight: 2160, readyState: 4, paused: false, frame: 1, parentElement: parent,
      requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {} };
    this.install = gpu => { gl = gpu; program = 'direct'; rcasProgram = 'rcas'; easuProgram = 'easu'; uStrengthLoc = 'strength'; currentVideo = video; };
  `, context);
  context.install(gl);
  h.video = context.video;
  h.run = code => vm.runInContext(code, context);
  h.apply = patch => { context.patch = patch; h.run('applySettings({ ...settings, ...patch })'); };
  h.state = () => h.run('snapshot()');
  h.style = () => h.run('canvas.style');
  h.nextFrame = () => { h.video.frame++; h.run('draw({ newVideoFrame: true })'); };
  h.resize = (width, height) => {
    Object.assign(h.video, { videoWidth: width, videoHeight: height });
    h.video.frame++;
    h.run('handleVideoReset({ type: "resize", target: video })');
  };
  // Start from a running upscaler without the mode-off path, which drops the video.
  h.run('settings = normalizeSettings({ mode: "rcas" }); activateRenderer(true);');
  return h;
}
const shown = h => h.style().visibility === 'visible';

// Nothing but the upscaler is on: the page's own video plays and no GL work is done.
{
  const h = harness();
  assert.equal(h.state().bypassed, true);
  assert.equal(shown(h), false);
  h.nextFrame();
  assert.deepEqual([h.uploads, h.draws], [[], []]);
}

// A picture slider shows the 4K frame without the upscaler or its sharpening.
for (const mode of ['rcas', 'ravu', 'artcnn']) {
  const h = harness();
  h.apply({ mode });
  h.apply({ saturation: 150 });
  let state = h.state();
  assert.deepEqual([state.bypassed, state.upscaleSkipped, state.canRender], [false, true, true], mode);
  assert.equal(state.pipeline, 'Native', mode);
  assert.equal(h.uniforms.strength, 0, `${mode}: no sharpening`);
  assert.equal(h.style().filter, 'saturate(1.5)');
  assert.equal(shown(h), true);
  assert.deepEqual(h.draws, ['direct'], `${mode}: one plain pass`);
  assert.equal(h.state().settings.mode, mode, 'the chosen mode is kept for smaller videos');

  h.apply({ saturation: 100 });
  state = h.state();
  assert.deepEqual([state.bypassed, shown(h)], [true, false], `${mode}: a reset goes back to the page's own video`);
}

// Frame interpolation receives 4K frames, and turning it off restores the bypass.
{
  const h = harness();
  h.apply({ fiInfra: true });
  assert.deepEqual([h.state().bypassed, h.state().pipeline, shown(h)], [false, 'Native', true]);
  h.nextFrame();
  assert.deepEqual(h.paired, [2160, 2160]);
  h.apply({ fiInfra: false });
  assert.deepEqual([h.state().bypassed, shown(h)], [true, false]);

  // Leaving the bypass must not show the frame from before it, even when paused.
  h.video.paused = true;
  h.video.frame = 99;
  h.apply({ brightness: 10 });
  assert.equal(h.uploads.at(-1), 99);
}

// The WebGPU path gets the same answer.
{
  const h = harness();
  h.apply({ mode: 'ravu', fiInfra: true, gamma: 120 });
  h.run('fiGpuEngine = { compositor: { ready: true, canRenderDimensions: () => true } }');
  const config = JSON.parse(JSON.stringify(h.run('fiDirectConfig()')));
  assert.equal(config.algorithm, 'native');
  assert.equal(config.strength, 0);
  assert.equal(config.picture.gamma, 1.2);
}

// Gamma has no effect on the WebGL path, so on its own it is no reason to copy 4K frames.
{
  const h = harness();
  h.apply({ gamma: 120 });
  assert.equal(h.state().bypassed, true);
}

// The same settings on a smaller video still upscale, in both directions of a quality switch.
{
  const h = harness();
  h.apply({ contrast: 120 });
  h.resize(1920, 1080);
  assert.deepEqual([h.state().upscaleSkipped, h.state().pipeline], [false, 'EASU → RCAS']);
  h.resize(3840, 2160);
  assert.deepEqual([h.state().upscaleSkipped, h.state().pipeline], [true, 'Native']);
  h.apply({ bypassAt: 'never' });
  assert.deepEqual([h.state().upscaleSkipped, h.state().pipeline], [false, 'RCAS']);
}

console.log('PASS: the high-resolution skip drops only the upscaler; picture sliders and interpolation stay on (mock GL, not shader execution)');
