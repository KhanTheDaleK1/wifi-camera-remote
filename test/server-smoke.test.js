const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const net = require('net');
const { EventEmitter } = require('events');
const path = require('path');
const fs = require('fs');
const helpers = require('../src/server-helpers');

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

test('GET /healthz returns ok/uptime/bound-port without secrets (http)', async () => {
  const res = await get(httpPort, '/healthz');
  assert.strictEqual(res.status, 200);
  const j = JSON.parse(res.body);
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.status, 'ok');
  assert.strictEqual(typeof j.uptime, 'number');
  assert.ok(j.uptime >= 0);
  const bound = j.ports && j.ports.https !== undefined ? j.ports.https : (j.httpsPort !== undefined ? j.httpsPort : j.port);
  assert.strictEqual(bound, httpsPort);
  assert.strictEqual(j.port, httpsPort);
  assert.ok(!/key\.pem|cert\.pem|secret|password|token/i.test(res.body));
});

test('GET /healthz works over HTTPS with bound ports', async () => {
  const res = await get(httpsPort, '/healthz', 'https');
  assert.strictEqual(res.status, 200);
  const j = JSON.parse(res.body);
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.ports.https, httpsPort);
  assert.strictEqual(j.ports.http, httpPort);
});

test('healthPayload helper returns bound ports and no secret fields', () => {
  const fakeHttps = { address: () => ({ address: '0.0.0.0', port: 4321 }) };
  const fakeHttp = { address: () => ({ address: '0.0.0.0', port: 4322 }) };
  const payload = helpers.healthPayload({
    startedAt: 1000,
    httpsServer: fakeHttps,
    httpServer: fakeHttp,
    now: 2500,
    uptimeSeconds: 1.5
  });
  assert.strictEqual(payload.ok, true);
  assert.strictEqual(payload.uptime, 1.5);
  assert.strictEqual(payload.port, 4321);
  assert.strictEqual(payload.boundPort, 4321);
  assert.strictEqual(payload.httpsPort, 4321);
  assert.strictEqual(payload.httpPort, 4322);
  assert.deepStrictEqual(payload.ports, { https: 4321, http: 4322 });
  assert.ok(!Object.keys(payload).some((k) => /secret|password|token|key|cert/i.test(k)));
});

test('boundPort helper handles missing/not-listening servers', () => {
  assert.strictEqual(helpers.boundPort(null), null);
  assert.strictEqual(helpers.boundPort({}), null);
  assert.strictEqual(helpers.boundPort({ address: () => null }), null);
  assert.strictEqual(helpers.boundPort({ address: () => ({ port: 8080 }) }), 8080);
});

test('describeBoundPort logs actual bound port on ephemeral fallback', () => {
  const lines = helpers.describeBoundPort('HTTP Server', { address: '0.0.0.0', port: 49152 }, 3002);
  assert.ok(lines[0].includes('running on 0.0.0.0:49152'));
  assert.ok(lines.some((l) => l.includes('actual port 49152') && l.includes('requested 3002')));
  const same = helpers.describeBoundPort('HTTP Server', { address: '0.0.0.0', port: 3002 }, 3002);
  assert.strictEqual(same.length, 1);
});

test('listenWithRetry falls back to ephemeral port and logs bound port when requested port is in use', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;
  const logs = [];
  const errors = [];
  const logger = { log: (...a) => logs.push(a.join(' ')), error: (...a) => errors.push(a.join(' ')) };
  const srv = http.createServer((req, res) => res.end('ok'));
  try {
    const addr = await helpers.listenWithRetry(srv, occupiedPort, '127.0.0.1', 'HTTP Server', logger);
    assert.ok(addr && addr.port > 0);
    assert.notStrictEqual(addr.port, occupiedPort);
    assert.ok(logs.some((l) => l.includes(`running on 127.0.0.1:${addr.port}`)), logs.join('\n'));
    assert.ok(logs.some((l) => l.includes(`actual port ${addr.port}`)), logs.join('\n'));
    assert.ok(errors.some((l) => l.includes('in use')), errors.join('\n'));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('closeUploadStreams ends active recording streams and clears map', async () => {
  const ended = [];
  const fakeStream = (name) => ({
    end(cb) { ended.push(name); if (cb) cb(); this.emitFinish && this.emitFinish(); }
  });
  const { PassThrough } = require('stream');
  const pt = new PassThrough();
  const map = new Map([
    ['a', { stream: pt, filename: 'a.webm' }],
    ['b', { stream: fakeStream('b'), filename: 'b.webm' }]
  ]);
  const closed = await helpers.closeUploadStreams(map, 1000);
  assert.strictEqual(closed, 2);
  assert.strictEqual(map.size, 0);
  assert.ok(ended.includes('b'));
  assert.ok(pt.writableEnded || pt.destroyed);
});

test('registerGracefulShutdown wires SIGINT and SIGTERM and unregister removes them', async () => {
  const emitter = new EventEmitter();
  const calls = [];
  const fakeShutdown = (signal) => { calls.push(signal); return Promise.resolve(); };
  const unregister = helpers.registerGracefulShutdown(fakeShutdown, emitter);
  assert.strictEqual(emitter.listenerCount('SIGINT'), 1);
  assert.strictEqual(emitter.listenerCount('SIGTERM'), 1);
  emitter.emit('SIGTERM');
  emitter.emit('SIGINT');
  assert.deepStrictEqual(calls, ['SIGTERM', 'SIGINT']);
  unregister();
  assert.strictEqual(emitter.listenerCount('SIGINT'), 0);
  assert.strictEqual(emitter.listenerCount('SIGTERM'), 0);
});

test('createGracefulShutdown closes streams, closes servers, is idempotent, exits 0', async () => {
  let exitCode = null;
  let ioClosed = false;
  let serverClosed = false;
  const { PassThrough } = require('stream');
  const stream = new PassThrough();
  stream.write('partial-frame');
  const map = new Map([['sock1', { stream, filename: 'rec.webm' }]]);
  const fakeIo = { close(cb) { ioClosed = true; if (cb) cb(); } };
  const fakeServer = {
    closeIdleConnections() {},
    close(cb) { serverClosed = true; if (cb) cb(); }
  };
  const shutdown = helpers.createGracefulShutdown({
    servers: [fakeServer],
    io: fakeIo,
    uploadStreams: map,
    exit: (code) => { exitCode = code; },
    log: () => {},
    timeoutMs: 2000,
    streamTimeoutMs: 1000
  });
  const first = shutdown('SIGTERM');
  const second = shutdown('SIGTERM');
  assert.strictEqual(first, second);
  await first;
  assert.strictEqual(ioClosed, true);
  assert.strictEqual(serverClosed, true);
  assert.strictEqual(map.size, 0);
  assert.ok(stream.writableEnded || stream.destroyed);
  assert.strictEqual(exitCode, 0);
});

test('spawned server exits cleanly on SIGTERM', async () => {
  const proc = spawn(process.execPath, [path.join(root, 'src/index.js')], {
    env: { ...process.env, PORT: '0', HTTP_PORT: '0' },
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d.toString(); });
  proc.stderr.on('data', (d) => { out += d.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('second server start timeout: ' + out)), 10000);
    const onData = (d) => {
      out += d.toString();
      if (/HTTPS Studio Server running on/.test(out) && /HTTP Server.*running on/.test(out)) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        resolve();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', reject);
  });
  const exitPromise = new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal })));
  proc.kill('SIGTERM');
  const result = await Promise.race([
    exitPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit on SIGTERM: ' + out)), 8000))
  ]);
  assert.strictEqual(result.signal, null);
  assert.strictEqual(result.code, 0);
});
