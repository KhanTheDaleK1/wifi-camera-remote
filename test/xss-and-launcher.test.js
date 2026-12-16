const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

// utils.js sets `window.Logger`; stub `window` before requiring so the
// module-scope escapeHtml definition + CommonJS export hook run headlessly.
global.window = {};
const { escapeHtml } = require('../public/js/utils');

test('escapeHtml neutralizes tags, quotes, and event-handler payloads', () => {
  assert.strictEqual(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.strictEqual(escapeHtml('"><script>alert(1)</script>'), '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.strictEqual(escapeHtml("a'b"), 'a&#39;b');
  assert.strictEqual(escapeHtml('a & b'), 'a &amp; b');
  assert.strictEqual(escapeHtml(null), '');
  assert.strictEqual(escapeHtml(undefined), '');
  assert.strictEqual(escapeHtml(42), '42');
  assert.ok(!escapeHtml('<svg onload=alert(1)>').includes('<svg'));
});

test('front-end no longer interpolates untrusted names into innerHTML unescaped', () => {
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

  // The previously-vulnerable patterns must be gone.
  assert.ok(!read('public/js/remote.js').includes("${c.meta.name ||"), 'remote.js camera name must be escaped');
  assert.ok(!read('public/js/remote.js').includes("${x.label ||"), 'remote.js lens label must be escaped');
  assert.ok(!read('public/control.html').includes("${c.meta.name ||"), 'control.html camera name must be escaped');
  assert.ok(!read('public/control.html').includes("${x.label ||"), 'control.html lens label must be escaped');
  assert.ok(!read('public/studio.html').includes("${f.name}"), 'studio.html recording name must be escaped');
  assert.ok(!read('public/studio.html').includes("onclick=\"toggleCamera"), 'studio.html must not inline-interpolate device id/name into onclick');
  assert.ok(!read('public/obs.html').includes("${name ||"), 'obs.html label must be escaped');

  // And the escaped variants must be present where those values render.
  assert.ok(read('public/js/remote.js').includes('escapeHtml(c.meta.name'), 'remote.js should escape camera name');
  assert.ok(read('public/control.html').includes('escapeHtml'), 'control.html should use escapeHtml');
  assert.ok(read('public/studio.html').includes('escapeHtml(f.name)'), 'studio.html should escape recording name');
  assert.ok(read('public/obs.html').includes('escapeHtml(name'), 'obs.html should escape label');
});

test('every page that uses escapeHtml loads js/utils.js first', () => {
  const pages = ['public/control.html', 'public/obs.html', 'public/remote.html', 'public/studio.html'];
  for (const rel of pages) {
    const html = fs.readFileSync(path.join(root, rel), 'utf8');
    const utilsIdx = html.indexOf('js/utils.js');
    assert.ok(utilsIdx !== -1, `${rel} must load js/utils.js`);
    // utils.js must appear before any inline script that calls escapeHtml.
    const firstUse = html.indexOf('escapeHtml(');
    assert.ok(firstUse === -1 || utilsIdx < firstUse, `${rel}: utils.js must load before first escapeHtml use`);
  }
});

test('android-launcher rejects unsafe device ids and never builds a shell string', () => {
  const launcher = require('../src/android-launcher');
  assert.strictEqual(launcher.isSafeAdbDeviceId('emulator-5554'), true);
  assert.strictEqual(launcher.isSafeAdbDeviceId('192.168.1.5:5555'), true);
  assert.strictEqual(launcher.isSafeAdbDeviceId('a; rm -rf /'), false);
  assert.strictEqual(launcher.isSafeAdbDeviceId('$(touch /tmp/pwn)'), false);
  assert.strictEqual(launcher.isSafeAdbDeviceId('x`id`'), false);
  assert.strictEqual(launcher.isSafeAdbDeviceId(''), false);
  assert.strictEqual(launcher.isSafeAdbDeviceId(null), false);

  const plan = launcher.adbArgsForNewDevice('emulator-5554', 3001, 3002);
  assert.ok(plan, 'safe id should produce a plan');
  assert.deepStrictEqual(plan.launchArgs, [
    '-s', 'emulator-5554', 'shell', 'am', 'start',
    '-a', 'android.intent.action.VIEW', '-d', 'https://localhost:3001/camera.html'
  ]);
  assert.strictEqual(launcher.adbArgsForNewDevice('a; rm -rf /', 3001, 3002), null);

  const src = fs.readFileSync(path.join(root, 'src/android-launcher.js'), 'utf8');
  assert.ok(!/\bexec\s*\(/.test(src), 'must not use shell exec() with interpolated ids');
  assert.ok(src.includes('execFile'), 'must use execFile with argv arrays');
});

test('envPort honours explicit 0 but falls back to documented defaults when unset/invalid', () => {
  const helpers = require('../src/server-helpers');
  assert.strictEqual(helpers.envPort(undefined, 3001), 3001);
  assert.strictEqual(helpers.envPort('', 3001), 3001);
  assert.strictEqual(helpers.envPort('0', 3001), 0);
  assert.strictEqual(helpers.envPort('3001', 3002), 3001);
  assert.strictEqual(helpers.envPort('not-a-port', 3001), 3001);
  assert.strictEqual(helpers.envPort('99999', 3001), 3001);
  assert.strictEqual(helpers.envPort('-5', 3001), 3001);
});

test('server fails clearly instead of crashing obscurely when certs are missing', () => {
  const src = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
  assert.ok(src.includes('CERTS_DIR') || src.includes('certs'), 'server should reference certs dir');
  assert.ok(src.includes('generate_cert.sh'), 'missing-cert error should point at the generator script');
  assert.ok(!src.includes('node_modules/express/package.json'), 'sanity: no accidental literal');
});

test('generate_cert.sh is location-independent and install script points at real pages', () => {
  const certScript = fs.readFileSync(path.join(root, 'scripts/generate_cert.sh'), 'utf8');
  assert.ok(certScript.includes('BASH_SOURCE'), 'cert script must resolve its own directory');
  assert.ok(certScript.includes('ROOT_DIR'), 'cert script must resolve repo root');
  assert.ok(!certScript.includes('../certs'), 'cert script must not hardcode the fragile ../certs relative path');

  const installCmd = fs.readFileSync(path.join(root, 'Install_and_Run.command'), 'utf8');
  assert.ok(!installCmd.includes('host.html'), 'Install_and_Run.command must not reference dead host.html');
  assert.ok(installCmd.includes('studio.html'), 'Install_and_Run.command should point at the Studio Hub');
});
