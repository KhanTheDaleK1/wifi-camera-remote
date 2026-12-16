const { execFile } = require('child_process');

function isSafeAdbDeviceId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9._:\-]+$/.test(id);
}

function adbArgsForNewDevice(id, httpsPort, httpPort) {
    if (!isSafeAdbDeviceId(id)) return null;
    const url = `https://localhost:${httpsPort}/camera.html`;
    return {
        reverseArgsList: [
            ['reverse', `tcp:${httpsPort}`, `tcp:${httpsPort}`],
            ['reverse', `tcp:${httpPort}`, `tcp:${httpPort}`]
        ],
        launchArgs: ['-s', id, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]
    };
}

class AndroidLauncher {
    constructor({ httpsPort = 3001, httpPort = 3002, execFileImpl = execFile } = {}) {
        this.knownDevices = new Set();
        this.interval = null;
        this.httpsPort = httpsPort;
        this.httpPort = httpPort;
        this.execFileImpl = execFileImpl;
    }

    start() {
        console.log('[Auto-Launch] Watching for Android devices...');
        this.checkDevices();
        this.interval = setInterval(() => this.checkDevices(), 3000); // Check every 3 seconds
        if (this.interval && typeof this.interval.unref === 'function') this.interval.unref();
    }

    stop() {
        if (this.interval) clearInterval(this.interval);
        this.interval = null;
    }

    checkDevices() {
        this.execFileImpl('adb', ['devices'], (err, stdout) => {
            if (err) {
                // ADB might not be installed or path issue
                return; 
            }

            const currentDevices = new Set();
            const lines = stdout.split('\n').slice(1); // Skip first line "List of devices attached"

            lines.forEach(line => {
                const parts = line.split('\t');
                if (parts.length >= 2 && parts[1].trim() === 'device') {
                    const id = parts[0];
                    currentDevices.add(id);

                    if (!this.knownDevices.has(id)) {
                        this.handleNewDevice(id);
                    }
                }
            });

            this.knownDevices = currentDevices;
        });
    }

    handleNewDevice(id) {
        const plan = adbArgsForNewDevice(id, this.httpsPort, this.httpPort);
        if (!plan) {
            console.error(`[Auto-Launch] Skipping unsafe device id: ${String(id)}`);
            return;
        }
        console.log(`[Auto-Launch] New Device Detected: ${id}`);

        const runReverse = (index) => {
            if (index >= plan.reverseArgsList.length) {
                console.log(`[Auto-Launch] Ports forwarded (${this.httpsPort}/${this.httpPort}) for ${id}`);
                this.execFileImpl('adb', plan.launchArgs, (e) => {
                    if (!e) console.log(`[Auto-Launch] 🚀 Launched Camera App on ${id}`);
                    else console.error(`[Auto-Launch] Failed to launch camera on ${id}: ${e.message}`);
                });
                return;
            }
            this.execFileImpl('adb', plan.reverseArgsList[index], (err) => {
                if (err) {
                    console.error(`[Auto-Launch] Port forwarding failed for ${id}`);
                    return;
                }
                runReverse(index + 1);
            });
        };
        runReverse(0);
    }
}

module.exports = new AndroidLauncher();
module.exports.AndroidLauncher = AndroidLauncher;
module.exports.isSafeAdbDeviceId = isSafeAdbDeviceId;
module.exports.adbArgsForNewDevice = adbArgsForNewDevice;
