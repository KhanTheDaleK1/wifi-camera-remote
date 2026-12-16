const fs = require('fs');
const path = require('path');
const express = require('express');
const https = require('https');
const http = require('http');
const socketIo = require('socket.io');
const os = require('os');
const QRCode = require('qrcode');
const androidLauncher = require('./android-launcher');
const {
    envPort,
    boundPort,
    healthPayload,
    listenWithRetry,
    createGracefulShutdown,
    registerGracefulShutdown
} = require('./server-helpers');

const startedAt = Date.now();

// Explicit `PORT=0`/`HTTP_PORT=0` (tests) still yields an ephemeral port;
// unset/invalid falls back to the documented defaults instead of random ports.
const PORT = envPort(process.env.PORT, 3001);
const HTTP_PORT = envPort(process.env.HTTP_PORT, 3002);

// First non-internal IPv4 address (replaces the vulnerable `ip` package;
// GHSA-2p57-rm9w-gvfp has no fix). Mirrors ip.address() default behaviour.
function primaryIpv4Address() {
    const interfaces = os.networkInterfaces();
    for (const ifname of Object.keys(interfaces)) {
        for (const iface of interfaces[ifname] || []) {
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
    }
    return '127.0.0.1';
}
const app = express();

// Path to project root
const rootDir = path.join(__dirname, '..');

// Ensure recordings directory exists
const recDir = path.join(rootDir, 'recordings');
if (!fs.existsSync(recDir)) fs.mkdirSync(recDir, { recursive: true });

const certsDir = process.env.CERTS_DIR || path.join(rootDir, 'certs');
const keyPath = path.join(certsDir, 'key.pem');
const certPath = path.join(certsDir, 'cert.pem');
if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    console.error(`[Server] Missing TLS certificates in ${certsDir}. ` +
        `Generate them with: bash scripts/generate_cert.sh (or set CERTS_DIR).`);
    console.error('[Server] Exiting — the HTTPS camera server (port 3001) cannot start without certs/key.pem and certs/cert.pem.');
    process.exit(1);
}

const server = https.createServer({
  key: fs.readFileSync(keyPath),
  cert: fs.readFileSync(certPath)
}, app);

const httpServer = http.createServer(app);

const io = socketIo(server, {
    cors: { origin: "*" },
    transports: ['websocket', 'polling'] 
});
io.attach(httpServer);

app.get('/healthz', (req, res) => {
    res.json(healthPayload({
        startedAt,
        httpsServer: server,
        httpServer,
        uptimeSeconds: process.uptime()
    }));
});

app.use(express.static(path.join(rootDir, 'public')));
app.use('/recordings', express.static(path.join(rootDir, 'recordings')));

app.use(function(req, res, next) {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
    next();
});

app.get('/list-recordings', (req, res) => {
    console.log('[API] /list-recordings requested');
    fs.readdir(recDir, (err, files) => {
        if (err) return res.status(500).json({ error: err.message });
        const sorted = [];
        for (const f of files) {
            if (f.startsWith('.')) continue;
            try {
                const st = fs.statSync(path.join(recDir, f));
                if (st.isFile()) sorted.push({ name: f, time: st.mtime.getTime() });
            } catch (e) { /* file vanished between readdir and stat; skip it */ }
        }
        sorted.sort((a, b) => b.time - a.time);
        res.json(sorted);
    });
});

app.get('/network-info', async (req, res) => {
    let HOST_IP = process.env.HOST_IP || primaryIpv4Address();
    
    // Auto-detect and prioritize iPhone USB Tethering IP
    const interfaces = os.networkInterfaces();
    for (const ifname of Object.keys(interfaces)) {
        for (const iface of interfaces[ifname]) {
            if ('IPv4' === iface.family && !iface.internal) {
                // Priority 1: iPhone USB (usually 172.20.x.x on enX)
                if (ifname.includes('en') && (iface.address.startsWith('172.20.'))) {
                    HOST_IP = iface.address;
                    break;
                }
            }
        }
    }

    const boundHttpsPort = boundPort(server) || PORT;
    const url = `https://${HOST_IP}:${boundHttpsPort}/camera.html`;
    try {
        const qr = await QRCode.toDataURL(url);
        res.json({ url, qr });
    } catch (e) {
        res.status(500).send(e.toString());
    }
});

// --- File Upload (Tethered Recording) ---

// Upload State Tracking
const uploadStreams = new Map(); // socket.id -> { stream, filename }

io.on('connection', (socket) => {
    const clientIp = socket.request.connection.remoteAddress;
    console.log(`[Server] Connected: ${socket.id} from ${clientIp}`);

    // --- Tethered Upload Handlers ---
    socket.on('start-upload', (arg, ack) => {
        const filename = arg && arg.filename;
        try {
            if (!filename || typeof filename !== 'string') throw new Error("Invalid filename");
            // Close any previous stream for this socket before overwriting the map entry.
            const prev = uploadStreams.get(socket.id);
            if (prev) { prev.stream.end(); uploadStreams.delete(socket.id); }
            const safeName = path.basename(filename);
            const filePath = path.join(recDir, safeName); // Sanitize filename
            if (!safeName || filePath === recDir || !filePath.startsWith(recDir + path.sep)) {
                throw new Error("Invalid filename");
            }
            const stream = fs.createWriteStream(filePath);
            stream.on('error', (err) => console.error(`[Upload] Stream error for ${safeName}: ${err.message}`));
            uploadStreams.set(socket.id, { stream, filename: safeName });
            console.log(`[Upload] Started streaming: ${safeName}`);
            if (ack) ack({ success: true });
        } catch (e) {
            console.error(`[Upload] Start failed: ${e.message}`);
            if (ack) ack({ success: false, error: e.message });
        }
    });

    socket.on('upload-chunk', (data, ack) => {
        const active = uploadStreams.get(socket.id);
        if (!active) {
            if (ack) ack({ success: false, error: "No active stream" });
            return;
        }
        
        // Write chunk to disk
        active.stream.write(data, (err) => {
            if (err) {
                console.error(`[Upload] Write error: ${err.message}`);
                if (ack) ack({ success: false, error: err.message });
            } else {
                if (ack) ack({ success: true });
            }
        });
    });

    socket.on('end-upload', (data, ack) => {
        const active = uploadStreams.get(socket.id);
        if (active) {
            active.stream.end();
            console.log(`[Upload] Finished: ${active.filename}`);
            uploadStreams.delete(socket.id);
            if (ack) ack({ success: true });
        }
    });

    socket.on('cancel-upload', () => {
        const active = uploadStreams.get(socket.id);
        if (active) {
            active.stream.end();
            console.warn(`[Upload] Cancelled/Aborted: ${active.filename}`);
            // Optional: Delete partial file? For safety, we keep it.
            uploadStreams.delete(socket.id);
        }
    });

    // Camera Registration
    socket.on('join-camera', (meta) => {
        socket.join('camera');
        socket.cameraMeta = meta || {}; // Store name/device info
        console.log(`[Camera Joined] ${socket.id} - ${JSON.stringify(meta)}`);
        io.to('remote').emit('camera-joined', { id: socket.id, meta: socket.cameraMeta });
    });

    socket.on('join-remote', () => {
        socket.join('remote');
        // Send list of existing cameras to the new remote
        const cameras = [];
        const room = io.sockets.adapter.rooms.get('camera');
        
        console.log(`[Server] Remote ${socket.id} joining. Camera room size: ${room ? room.size : 0}`);
        
        if (room) {
            for (const id of room) {
                const s = io.sockets.sockets.get(id);
                if (s) {
                    cameras.push({ id: s.id, meta: s.cameraMeta || { name: 'Unknown' } });
                }
            }
        }
        console.log(`[Server] Sending camera list to ${socket.id}: ${JSON.stringify(cameras.map(c => c.id))}`);
        socket.emit('camera-list', cameras);
    });

    // Multi-Cam Signaling Routing
    
    // Camera -> Remote (Targeted Offer)
    socket.on('offer', (data) => {
        // data can be just payload (legacy broadcast) or { target, payload }
        if (data.target) {
            io.to(data.target).emit('offer', { from: socket.id, payload: data.payload });
        } else {
            io.to('remote').emit('offer', { from: socket.id, payload: data });
        }
    });
    
    socket.on('camera-candidate', (data) => {
        if (data.target) {
            io.to(data.target).emit('camera-candidate', { from: socket.id, payload: data.payload });
        } else {
            // Legacy broadcast (mostly unused now)
            io.to('remote').emit('camera-candidate', { from: socket.id, payload: data });
        }
    });

    // Remote -> Specific Camera
    socket.on('answer', (data) => {
        // data: { target: 'socket_id', payload: sdp }
        // We need to tell the camera WHO sent the answer
        io.to(data.target).emit('answer', { from: socket.id, payload: data.payload });
    });

    socket.on('remote-candidate', (data) => {
        io.to(data.target).emit('remote-candidate', { from: socket.id, payload: data.payload });
    });

    // Targeted Commands (Remote -> Camera)
    const cmds = ['start-recording', 'stop-recording', 'take-photo', 'switch-camera', 'switch-lens', 'control-camera', 'request-state', 'set-gain', 'set-tether', 'set-audio-mode', 'set-track-mode'];
    cmds.forEach(cmd => {
        socket.on(cmd, (data) => {
            const payload = (data && data.payload) ? data.payload : data;
            const msg = { from: socket.id, payload: payload };
            
            if (data && data.target) {
                if (data.target === 'all') {
                    io.to('camera').emit(cmd, msg);
                } else {
                    io.to(data.target).emit(cmd, msg);
                }
            } else {
                io.to('camera').emit(cmd, msg); // Legacy
            }
        });
    });

    // Feedback (Camera -> Remote)
    // Wrap with ID so remote knows which camera sent it
    socket.on('camera-state', (s) => io.to('remote').emit('camera-state', { from: socket.id, payload: s }));
    socket.on('camera-devices', (d) => io.to('remote').emit('camera-devices', { from: socket.id, payload: d }));
    socket.on('camera-capabilities', (c) => io.to('remote').emit('camera-capabilities', { from: socket.id, payload: c }));
    socket.on('thermal-warning', (w) => io.to('remote').emit('thermal-warning', { from: socket.id, payload: w }));
    
    // --- New: Video Switcher Logic ---
    // 1. Thumbnails (Camera -> Docks)
    socket.on('preview-frame', (frame) => {
        // frame: base64 string
        // Broadcast to 'remote' room (which includes the dock)
        io.to('remote').emit('preview-frame', { from: socket.id, payload: frame });
    });

    // 2. Program Switcher (Dock -> OBS View)
    socket.on('program-change', (targetId) => {
        // targetId: 'grid' or specific socketId
        io.emit('program-change', targetId); // Broadcast to everyone (OBS View listens)
    });

    socket.on('log', (data) => {
        console.log(`[${data.source}] [${data.level}] ${data.message}`);
        // Forward logs to remote for debugging
        io.to('remote').emit('remote-log', data);
    });

    socket.on('disconnect', () => {
        console.log('[Server] Disconnected:', socket.id);
        const active = uploadStreams.get(socket.id);
        if (active) {
            active.stream.end();
            uploadStreams.delete(socket.id);
            console.warn(`[Upload] Stream closed on disconnect: ${active.filename}`);
        }
        if (socket.cameraMeta) {
            io.to('remote').emit('camera-left', { id: socket.id });
        }
    });
});

// Start Server

const gracefulShutdown = createGracefulShutdown({
    servers: [server, httpServer],
    io,
    uploadStreams,
    exit: (code) => process.exit(code)
});

if (require.main === module) {
    registerGracefulShutdown(gracefulShutdown);
    const listenWithRetryPromiseHttps = listenWithRetry(server, PORT, '0.0.0.0', 'HTTPS Studio Server').catch((e) => {
        console.error('[Server] HTTPS Studio Server failed to start:', e);
    });
    const listenWithRetryPromiseHttp = listenWithRetry(httpServer, HTTP_PORT, '0.0.0.0', 'HTTP Server').catch((e) => {
        console.error('[Server] HTTP Server failed to start:', e);
    });
    // Android Auto-Launcher: only watch adb when ports are the documented defaults,
    // so ephemeral test runs (PORT=0) don't spawn adb polling. Override with
    // ANDROID_AUTO_LAUNCH=1/0.
    const autoLaunchEnabled = process.env.ANDROID_AUTO_LAUNCH !== undefined
        ? (process.env.ANDROID_AUTO_LAUNCH === '1' || process.env.ANDROID_AUTO_LAUNCH === 'true')
        : (PORT !== 0 && HTTP_PORT !== 0);
    if (autoLaunchEnabled) {
        Promise.allSettled([
            listenWithRetryPromiseHttps,
            listenWithRetryPromiseHttp
        ]).then(() => {
            androidLauncher.httpsPort = boundPort(server) || PORT;
            androidLauncher.httpPort = boundPort(httpServer) || HTTP_PORT;
            androidLauncher.start();
        });
    }
}

module.exports = {
    app,
    server,
    httpServer,
    io,
    uploadStreams,
    primaryIpv4Address,
    boundPort,
    gracefulShutdown,
    listenWithRetry,
    startedAt
};
