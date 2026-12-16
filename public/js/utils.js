// Escape text for safe interpolation into HTML (attribute + text contexts).
// Camera names, lens labels, and recording filenames come from untrusted
// devices / the filesystem — never inject them via innerHTML unescaped.
window.escapeHtml = function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

// Shared Logger
window.Logger = {
    source: 'Unknown',
    socket: null,
    
    init(socket, sourceName) {
        this.socket = socket;
        this.source = sourceName;
        
        const debugEl = document.getElementById('debug-console');
        
        // Hook Console
        const oldLog = console.log;
        const oldErr = console.error;
        
        const safeStringify = (obj) => {
            try {
                const seen = new WeakSet();
                return JSON.stringify(obj, (key, value) => {
                    if (typeof value === "object" && value !== null) {
                        if (seen.has(value)) return;
                        seen.add(value);
                    }
                    return value;
                });
            } catch (e) { return '[Circular/Error]'; }
        };

        console.log = (...args) => {
            oldLog.apply(console, args);
            const msg = args.map(a => (typeof a === 'object' ? safeStringify(a) : String(a))).join(' ');
            if (debugEl) {
                const line = document.createElement('div');
                line.innerText = `> ${msg}`;
                debugEl.appendChild(line);
                debugEl.scrollTop = debugEl.scrollHeight;
            }
            this.emit('INFO', [msg]);
        };
        
        console.error = (...args) => {
            oldErr.apply(console, args);
            const msg = args.map(a => (typeof a === 'object' ? safeStringify(a) : String(a))).join(' ');
            if (debugEl) {
                const line = document.createElement('div');
                line.style.color = 'red';
                line.innerText = `! ${msg}`;
                debugEl.appendChild(line);
                debugEl.scrollTop = debugEl.scrollHeight;
            }
            this.emit('ERROR', [msg]);
        };
        
        window.onerror = (msg, url, line) => {
            console.error(`Uncaught: ${msg} @ ${line}`);
        };
    },
    
    emit(level, args) {
        if (!this.socket || !this.socket.connected) return;
        const message = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
        this.socket.emit('log', { source: this.source, level, message });
    }
};

// Node test hook: allow requiring this file headlessly to unit-test escapeHtml.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { escapeHtml: window.escapeHtml };
}