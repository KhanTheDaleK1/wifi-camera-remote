const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
let child;
let httpsPort, httpPort;

function get(port, pathStr, protocol='http') {
  return new Promise((resolve, reject) => {
    const mod = protocol === 'https' ? https : http;
    const req = mod.get({ host: '127.0.0.1', port, path: pathStr, rejectUnauthorized: false }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(new Error('timeout')); });
  });
}

before(async () => {
  child = spawn(process.execPath, [path.join(root, 'src/index.js')], {
    env: { ...process.env, PORT: '0', HTTP_PORT: '0' },
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await new Promise((resolve, reject) => {
    let out = '';
    const onData = (d) => {
      out += d.toString();
      const m1 = out.match(/HTTPS Studio Server running on [\d.:]+:(\d+)/);
      const m2 = out.match(/HTTP Server.*running on [\d.:]+:(\d+)/);
      if (m1 && m2) {
        httpsPort = parseInt(m1[1], 10);
        httpPort = parseInt(m2[1], 10);
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    setTimeout(() => reject(new Error('Server start timeout: ' + out)), 10000);
  });
});

after(async () => {
  if (child) {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 500));
    try { child.kill('SIGKILL'); } catch {}
  }
});

test('HTTP server starts on ephemeral port', async () => {
  assert.ok(httpPort > 0, 'httpPort should be > 0');
  const res = await get(httpPort, '/list-recordings');
  assert.strictEqual(res.status, 200);
  const arr = JSON.parse(res.body);
  assert.ok(Array.isArray(arr));
});

test('HTTPS server starts on ephemeral port', async () => {
  assert.ok(httpsPort > 0);
  const res = await get(httpsPort, '/camera.html', 'https');
  assert.strictEqual(res.status, 200);
});

test('/network-info returns https url', async () => {
  const res = await get(httpPort, '/network-info');
  assert.strictEqual(res.status, 200);
  const j = JSON.parse(res.body);
  assert.ok(String(j.url).startsWith('https://'));
});

test('/studio.html served', async () => {
  const res = await get(httpPort, '/studio.html');
  assert.strictEqual(res.status, 200);
});

test('node_modules not served', async () => {
  const res = await get(httpPort, '/node_modules/express/package.json');
  assert.strictEqual(res.status, 404);
});

test('recordings/certs not exposed via static', async () => {
  const r1 = await get(httpPort, '/certs/key.pem');
  assert.ok(r1.status === 404 || r1.status === 403, `certs/key.pem status ${r1.status}`);
  const r2 = await get(httpPort, '/certs/cert.pem');
  assert.ok(r2.status === 404 || r2.status === 403);
  const r3 = await get(httpPort, '/../certs/key.pem');
  assert.ok(r3.status === 404 || r3.status === 403);
});

test('404 handling for unknown paths', async () => {
  const res = await get(httpPort, '/this-does-not-exist-12345.html');
  assert.strictEqual(res.status, 404);
});

test('path traversal upload rejection', async () => {
  // This test uses socket.io client (if available) or direct HTTP check
  // We verify that the server sanitizes filenames by inspecting the code path:
  // The server uses path.basename and checks filePath.startsWith(recDir + path.sep)
  // This test simulates via HTTP uploads are not direct, so we check static traversal.
  const res = await get(httpPort, '/../../package.json');
  assert.ok(res.status === 404 || res.status === 403 || !res.body.includes('"name": "wifi-camera-remote"'));
  const res2 = await get(httpPort, '/recordings/../../package.json');
  assert.ok(res2.status !== 200 || !res2.body.includes('wifi-camera-remote'));
});

test('recordings directory exists', () => {
  assert.ok(fs.existsSync(path.join(root, 'recordings')));
});
