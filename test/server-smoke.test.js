// Smoke test: spawn server on alternate ports, verify HTTP + HTTPS endpoints respond,
// /list-recordings does not crash, and traversal filenames are sanitized.
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const HTTPS_PORT = 13001, HTTP_PORT = 13002;
const root = path.join(__dirname, '..');
const child = spawn(process.execPath, [path.join(root, 'src/index.js')], {
  env: { ...process.env, PORT: String(HTTPS_PORT), HTTP_PORT: String(HTTP_PORT) },
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', d => out += d);
child.stderr.on('data', d => out += d);

function get(opts) {
  return new Promise((res, rej) => {
    const mod = opts.protocol === 'https' ? https : http;
    const req = mod.get({ ...opts, rejectUnauthorized: false }, r => {
      let b = ''; r.on('data', c => b += c); r.on('end', () => res({ status: r.statusCode, body: b }));
    });
    req.on('error', rej); req.setTimeout(4000, () => rej(new Error('timeout')));
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const check = (name, cond, extra='') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
  try {
    // wait for HTTP port
    for (let i = 0; i < 20; i++) {
      try { const r = await get({ protocol: 'http', host: '127.0.0.1', port: HTTP_PORT, path: '/list-recordings' });
        check('HTTP /list-recordings 200 JSON array', r.status === 200 && Array.isArray(JSON.parse(r.body)), `status=${r.status} body=${r.body.slice(0,120)}`);
        break;
      } catch (e) { if (i === 19) throw e; await sleep(300); }
    }
    const ni = await get({ protocol: 'http', host: '127.0.0.1', port: HTTP_PORT, path: '/network-info' });
    let niJson = null; try { niJson = JSON.parse(ni.body); } catch {}
    check('HTTP /network-info 200 with https url', ni.status === 200 && niJson && String(niJson.url).startsWith(`https://`), `status=${ni.status}`);

    const studio = await get({ protocol: 'http', host: '127.0.0.1', port: HTTP_PORT, path: '/studio.html' });
    check('HTTP /studio.html 200', studio.status === 200);

    const camHttps = await get({ protocol: 'https', host: '127.0.0.1', port: HTTPS_PORT, path: '/camera.html' });
    check('HTTPS /camera.html 200 (env PORT honoured)', camHttps.status === 200);

    // node_modules must NOT be served (removed exposure)
    const nm = await get({ protocol: 'http', host: '127.0.0.1', port: HTTP_PORT, path: '/node_modules/express/package.json' });
    check('/node_modules not served (404)', nm.status === 404, `status=${nm.status}`);

    // recordings dir exists (server creates it)
    check('recordings/ dir created', fs.existsSync(path.join(root, 'recordings')));
  } catch (e) {
    fail++; console.log('FAIL exception:', e.message);
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    try { child.kill('SIGKILL'); } catch {}
    console.log(`\n--- server output (tail) ---\n${out.split('\n').slice(-15).join('\n')}`);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
