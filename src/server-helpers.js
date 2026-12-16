'use strict';

function envPort(rawValue, fallback) {
    if (rawValue === undefined || rawValue === null || rawValue === '') return fallback;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return fallback;
    const int = Math.floor(parsed);
    return int >= 0 && int <= 65535 ? int : fallback;
}

function boundPort(serverLike) {
    if (!serverLike || typeof serverLike.address !== 'function') return null;
    try {
        const addr = serverLike.address();
        if (addr && typeof addr === 'object' && Number.isFinite(addr.port)) return addr.port;
    } catch (e) { /* server not listening yet */ }
    return null;
}

function healthPayload({ startedAt = Date.now(), httpsServer = null, httpServer = null, now = Date.now(), uptimeSeconds } = {}) {
    const elapsedMs = Math.max(0, now - startedAt);
    const uptime = typeof uptimeSeconds === 'number' && Number.isFinite(uptimeSeconds)
        ? uptimeSeconds
        : elapsedMs / 1000;
    const httpsPort = boundPort(httpsServer);
    const httpPort = boundPort(httpServer);
    return {
        ok: true,
        status: 'ok',
        uptime,
        uptimeSeconds: uptime,
        uptimeMs: elapsedMs,
        timestamp: new Date(now).toISOString(),
        port: httpsPort,
        boundPort: httpsPort,
        httpsPort,
        httpPort,
        ports: { https: httpsPort, http: httpPort }
    };
}

function describeBoundPort(label, addr, requestedPort) {
    const port = addr && typeof addr === 'object' ? addr.port : addr;
    const address = addr && typeof addr === 'object' ? (addr.address || '0.0.0.0') : '0.0.0.0';
    const lines = [`[Server] ${label} running on ${address}:${port}`];
    if (requestedPort !== undefined && requestedPort !== null && Number(port) !== Number(requestedPort)) {
        lines.push(`[Server] ${label} bound to actual port ${port} (requested ${requestedPort}, ephemeral fallback)`);
    }
    return lines;
}

function listenWithRetry(server, port, host, label, logger = console) {
    const log = (logger && typeof logger.log === 'function') ? logger.log.bind(logger) : console.log;
    const logError = (logger && typeof logger.error === 'function') ? logger.error.bind(logger) : console.error;
    let retried = false;

    return new Promise((resolve, reject) => {
        const onError = (e) => {
            if (e && e.code === 'EADDRINUSE' && !retried) {
                retried = true;
                logError(`[Server] Port ${port} in use for ${label}, trying random (ephemeral) port`);
                server.listen(0, host, onListening);
                return;
            }
            logError(`[Server] ${label} error:`, e);
            reject(e);
        };
        const onListening = () => {
            server.removeListener('error', onError);
            const addr = server.address();
            for (const line of describeBoundPort(label, addr, port)) log(line);
            resolve(addr);
        };
        server.once('error', onError);
        server.listen(port, host, onListening);
    });
}

function streamClosePromise(stream, timeoutMs) {
    if (!stream || typeof stream.end !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        try {
            if (stream.writableFinished || stream.destroyed) return done();
            if (typeof stream.once === 'function') {
                stream.once('finish', done);
                stream.once('close', done);
                stream.once('error', done);
            }
            stream.end(() => done());
        } catch (e) {
            done();
        }
    });
}

async function closeUploadStreams(uploadStreams, timeoutMs = 3000) {
    let entries = [];
    if (!uploadStreams) return 0;
    if (typeof uploadStreams.values === 'function') entries = Array.from(uploadStreams.values());
    else if (Array.isArray(uploadStreams)) entries = uploadStreams.slice();
    else if (typeof uploadStreams[Symbol.iterator] === 'function') entries = Array.from(uploadStreams);
    const streams = entries.map((entry) => (entry && typeof entry.end === 'function') ? entry : (entry && entry.stream)).filter(Boolean);
    await Promise.all(streams.map((s) => streamClosePromise(s, timeoutMs)));
    if (typeof uploadStreams.clear === 'function') uploadStreams.clear();
    return streams.length;
}

function closeServer(server, timeoutMs = 5000) {
    if (!server || typeof server.close !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (e) { /* ignore */ }
            done();
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        try {
            if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
            server.close(() => done());
        } catch (e) {
            done();
        }
    });
}

function createGracefulShutdown(options = {}) {
    const {
        servers = [],
        io = null,
        uploadStreams = null,
        exit = (code) => process.exit(code),
        log = console.log,
        timeoutMs = 5000,
        streamTimeoutMs = 3000
    } = options;
    let shutdownPromise = null;

    const shutdown = (signal = 'SIGTERM') => {
        if (shutdownPromise) return shutdownPromise;
        shutdownPromise = (async () => {
            try { log(`[Server] Received ${signal}, shutting down gracefully...`); } catch (e) { /* ignore */ }
            const forceTimer = setTimeout(() => {
                try { log('[Server] Graceful shutdown timed out, forcing exit'); } catch (e) { /* ignore */ }
                exit(1);
            }, timeoutMs);
            if (typeof forceTimer.unref === 'function') forceTimer.unref();
            try {
                if (io && typeof io.close === 'function') {
                    await new Promise((resolve) => {
                        try { io.close(() => resolve()); } catch (e) { resolve(); }
                    });
                }
                const closedStreams = await closeUploadStreams(uploadStreams, streamTimeoutMs);
                if (closedStreams) {
                    try { log(`[Server] Closed ${closedStreams} active recording stream(s)`); } catch (e) { /* ignore */ }
                }
                await Promise.all((servers || []).filter(Boolean).map((s) => closeServer(s, timeoutMs)));
            } catch (e) {
                try { log(`[Server] Error during shutdown: ${e.message}`); } catch (err) { /* ignore */ }
            } finally {
                clearTimeout(forceTimer);
            }
            try { log('[Server] Shutdown complete'); } catch (e) { /* ignore */ }
            exit(0);
        })();
        return shutdownPromise;
    };
    shutdown.isRunning = () => shutdownPromise !== null;
    return shutdown;
}

function registerGracefulShutdown(shutdown, emitter = process) {
    if (typeof shutdown !== 'function') throw new TypeError('shutdown must be a function');
    const onSigint = () => { shutdown('SIGINT'); };
    const onSigterm = () => { shutdown('SIGTERM'); };
    emitter.on('SIGINT', onSigint);
    emitter.on('SIGTERM', onSigterm);
    return function unregister() {
        emitter.removeListener('SIGINT', onSigint);
        emitter.removeListener('SIGTERM', onSigterm);
    };
}

module.exports = {
    envPort,
    boundPort,
    healthPayload,
    describeBoundPort,
    listenWithRetry,
    closeUploadStreams,
    closeServer,
    createGracefulShutdown,
    registerGracefulShutdown
};
