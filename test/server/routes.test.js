'use strict';

// The server's HTTP routes, from outside: the server runs as it does in production, as a
// child process, with a config and a database of the test's own.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const dirs = [];
let server;
let base;

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.on('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

// Runs a server of its own, with the given config settings, and waits until it answers.
async function startServer(settings) {
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-routes-'));
    dirs.push(serverDir);
    const configPath = path.join(serverDir, 'config.js');
    fs.writeFileSync(
        configPath,
        `module.exports = ${JSON.stringify({ listen_addr: '127.0.0.1', ...settings })};\n`,
    );
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    let log = '';
    const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd: serverDir,
        env: {
            ...process.env,
            PORT: String(port),
            DB_PATH: path.join(serverDir, 'state.sqlite3'),
            ELECTRON_CONFIG: configPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => {
        log += d;
    });
    child.stderr.on('data', (d) => {
        log += d;
    });
    for (let i = 0; i < 100; i++) {
        try {
            await fetch(`${url}/healthz`);
            return { base: url, child, log: () => log };
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
    throw new Error(`The server did not start:\n${log}`);
}

async function stopServer(child) {
    if (child && child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await exited;
    }
}

// Runs a server with this config.js source and waits for it to exit, at most 5 s.
async function runToExit(configSource) {
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-routes-'));
    dirs.push(serverDir);
    const configPath = path.join(serverDir, 'config.js');
    fs.writeFileSync(configPath, configSource);
    const port = await freePort();
    let log = '';
    const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd: serverDir,
        env: {
            ...process.env,
            PORT: String(port),
            DB_PATH: path.join(serverDir, 'state.sqlite3'),
            ELECTRON_CONFIG: configPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => {
        log += d;
    });
    child.stderr.on('data', (d) => {
        log += d;
    });
    const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`The server did not exit within 5 s:\n${log}`));
        }, 5000);
        child.once('exit', (exitCode) => {
            clearTimeout(timer);
            resolve(exitCode);
        });
    });
    return { code, log };
}

before(async () => {
    const started = await startServer({
        features: { promode: true, trafficLight: true, coyote: true, twobridge: true, emojiResponses: true },
        security: { rateLimit: { windowMs: 60000, maxRequests: 2 } },
        indexFootnotesFile: false,
    });
    server = started.child;
    base = started.base;
});

after(async () => {
    await stopServer(server);
    for (const d of dirs) {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

const get = (url) => fetch(base + url, { redirect: 'manual' });

function startForm(fields = {}) {
    return new URLSearchParams({
        // The form's own defaults
        'min-frequency': '1000',
        'max-frequency': '1500',
        'start-frequency': '1250',
        'start-volume': '30',
        'fm-preset': '4',
        'am-preset': '0',
        'am2-preset': '0',
        'session-duration': '45',
        'pain-probability': '0',
        'pain-intensity': '4',
        'bottle-prompting': '0',
        'public-session': 'No',
        ...fields,
    });
}

const post = (body) => fetch(`${base}/start-automated-driver`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

test('the health check answers ok', async () => {
    const res = await get('/healthz');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
});

test('the home page lists no sessions on a new server', async () => {
    const res = await get('/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<title>/);
    assert.doesNotMatch(html, /indexFootnotesFile specified/);
});

test("a session's driver and rider pages render, named Anonymous before the driver names themselves", async () => {
    for (const mode of ['drive', 'play']) {
        const res = await get(`/player/${mode}/routes0001`);
        assert.equal(res.status, 200, mode);
        assert.match(await res.text(), /value="Anonymous"/);
    }
});

test('solo play renders with the rider as their own driver', async () => {
    const res = await get('/player/play/solo');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Yourself/);
});

test("a playlist session's rider page renders no response UI and loads no emoji script", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    dirs.push(directory);
    const started = await startServer({
        features: { trafficLight: true, emojiResponses: true, promode: true },
        indexFootnotesFile: false,
        playlistSession: { sessId: 'playlist01', directory, channels: ['left', 'right', 'bottle'] },
    });
    try {
        const playlistDoc = new JSDOM(
            await (await fetch(`${started.base}/player/play/playlist01`)).text(),
        ).window.document;
        assert.equal(playlistDoc.getElementById('response-items'), null);
        assert.equal(playlistDoc.getElementById('current-emoji'), null);
        assert.equal(playlistDoc.getElementById('traffic-light'), null);
        assert.equal(playlistDoc.querySelector('script[src="/js/emoji-response.js"]'), null);

        const normalDoc = new JSDOM(
            await (await fetch(`${started.base}/player/play/normal0001`)).text(),
        ).window.document;
        assert.ok(normalDoc.getElementById('response-items'));
        assert.ok(normalDoc.getElementById('traffic-light'));
        assert.ok(normalDoc.getElementById('current-emoji'));
        assert.ok(normalDoc.querySelector('script[src="/js/emoji-response.js"]'));
    } finally {
        await stopServer(started.child);
    }
});

test("without a traffic light, a playlist session's rider page still shows no emoji box", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    dirs.push(directory);
    const started = await startServer({
        features: { trafficLight: false, emojiResponses: true, promode: true },
        indexFootnotesFile: false,
        playlistSession: { sessId: 'playlist02', directory, channels: ['left', 'right', 'bottle'] },
    });
    try {
        const playlistDoc = new JSDOM(
            await (await fetch(`${started.base}/player/play/playlist02`)).text(),
        ).window.document;
        assert.equal(playlistDoc.getElementById('current-emoji'), null);
        assert.equal(playlistDoc.querySelector('script[src="/js/emoji-response.js"]'), null);

        const normalDoc = new JSDOM(
            await (await fetch(`${started.base}/player/play/normal0002`)).text(),
        ).window.document;
        assert.ok(normalDoc.querySelector('#ride-info #current-emoji'));
    } finally {
        await stopServer(started.child);
    }
});

test('a player URL with an unknown mode or a session ID the server would refuse is not found', async () => {
    for (
        const url of [
            '/player/watch/routes0001',
            '/player/play/short',
            '/player/drive/solo',
            '/player/play/bad%20id%20!!',
        ]
    ) {
        const res = await get(url);
        assert.equal(res.status, 404, url);
    }
});

test('the page scripts, the shared ranges, styles, fonts, images and standalone pages are served', async () => {
    for (
        const url of [
            '/js/player/main.js',
            '/shared/limits.js',
            '/js/vendor/emoji-data.json',
            '/fonts/fonts.css',
            '/fonts/cabin-latin-400-normal.woff2',
            '/css/vendor/jquery-ui-1.14.1/jquery-ui.css',
            '/css/vendor/jquery-ui-1.14.1/images/ui-icons_cccccc_256x240.png',
            '/js/vendor/jquery-3.7.1.min.js',
            '/css/styles.css',
            '/img/bottle.png',
            '/img/external-link-icon.png',
            '/favicon.ico',
            '/robots.txt',
            '/analyze/',
            '/emoji-tab-builder/',
        ]
    ) {
        const res = await get(url);
        assert.equal(res.status, 200, url);
    }
    assert.equal((await get('/js/no-such-file.js')).status, 404);
});

test('no page gives two elements the same id', async () => {
    for (
        const url of [
            '/',
            '/player/drive/idtest0001',
            '/player/play/solo',
            '/config-automated-driver',
            '/emoji-tab-builder/',
            '/analyze/',
        ]
    ) {
        const html = await (await get(url)).text();
        const ids = [...html.matchAll(/\sid=["']([^"']+)["']/g)].map((m) => m[1]);
        assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], url);
    }
});

test("every form field on the site's own pages has a label, or a name of its own", async () => {
    for (const url of ['/', '/player/drive/labeltest1', '/player/play/solo', '/config-automated-driver']) {
        const doc = new JSDOM(await (await get(url)).text()).window.document;
        const fields = [...doc.querySelectorAll('input:not([type=hidden]), select, textarea')];
        assert.ok(fields.length > 0, url);
        const unnamed = fields.filter((el) =>
            !(el.labels?.length || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title)
        );
        assert.deepEqual(unnamed.map((el) => el.id || el.name), [], url);
    }
});

test("every page runs only the site's own scripts, none inline, but the analyzer, which may use its CDNs", async () => {
    for (
        const url of [
            '/',
            '/player/drive/csptest001',
            '/player/play/solo',
            '/config-automated-driver',
            '/emoji-tab-builder/',
        ]
    ) {
        const res = await get(url);
        const csp = res.headers.get('content-security-policy');
        // blob: for p5.sound's audio worklets
        assert.match(csp, /(^|;)script-src 'self' blob:;/, url);
        assert.match(csp, /script-src-attr 'none'/, url);
        // A script with no src would not run: only the JSON settings block may be inline
        const html = await res.text();
        const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/g)].map((m) => m[1]);
        assert.deepEqual(inline.filter((attrs) => !/type="application\/json"/.test(attrs)), [], url);
        assert.doesNotMatch(html, /\son[a-z]+="/, `${url} has an inline handler`);
    }
    const analyzer = (await get('/analyze/')).headers.get('content-security-policy');
    assert.match(analyzer, /script-src 'self' 'unsafe-eval' https:\/\/cdn\.plot\.ly https:\/\/cdnjs\.cloudflare\.com;/);
});

test("security.contentSecurityPolicy: false sends no Content-Security-Policy, keeping helmet's other headers", async () => {
    const started = await startServer({ security: { contentSecurityPolicy: false } });
    try {
        for (const url of ['/', '/player/play/solo/', '/analyze/']) {
            const res = await fetch(started.base + url);
            assert.equal(res.status, 200, url);
            assert.equal(res.headers.get('content-security-policy'), null, url);
            assert.ok(res.headers.get('x-frame-options'), `${url} keeps X-Frame-Options`);
        }
    } finally {
        await stopServer(started.child);
    }
    assert.match(started.log(), /Content-Security-Policy is off/);
});

test('a device the config leaves off has no panel, no script and no way to fetch either', async () => {
    const started = await startServer({ features: {} });
    try {
        const player = await (await fetch(`${started.base}/player/play/solo/`)).text();
        for (const name of ['coyote', 'twobridge']) {
            assert.doesNotMatch(player, new RegExp(`id="${name}-(panel|toggler)"`), `${name} on the player page`);
            assert.doesNotMatch(player, new RegExp(`/js/devices/${name}/ui\\.js`), `${name} script on the player page`);
            assert.equal((await fetch(`${started.base}/devices/${name}`)).status, 404, `/devices/${name}`);
        }
    } finally {
        await stopServer(started.child);
    }
});

test("pages come in the theme picked in the cookie, or else in the system's", async () => {
    const media = async (cookie) => {
        const res = await fetch(`${base}/`, { headers: cookie ? { cookie } : {} });
        return /id="darkmode-stylesheet"\s+media="([^"]*)"/.exec(await res.text())?.[1];
    };
    assert.equal(await media(null), '(prefers-color-scheme: dark)');
    assert.equal(await media('theme=dark'), 'all');
    assert.equal(await media('other=1; theme=light'), 'not all');
    assert.equal(await media('theme=purple'), '(prefers-color-scheme: dark)');
    assert.equal(await media('notheme=dark'), '(prefers-color-scheme: dark)');
});

test("the analyzer's and the emoji tab builder's old addresses lead to them", async () => {
    for (
        const [from, to] of [
            ['/emoji-tab-builder.html', '/emoji-tab-builder/'],
            ['/emoji-tab-builder/index.html', '/emoji-tab-builder/'],
            ['/analyze/index.html', '/analyze/'],
        ]
    ) {
        const res = await get(from);
        assert.equal(res.status, 301, from);
        assert.equal(res.headers.get('location'), to, from);
    }
    for (const url of ['/analyze', '/emoji-tab-builder']) {
        assert.equal((await get(url)).status, 200, url);
    }
});

test('the automated driver form renders', async () => {
    const res = await get('/config-automated-driver');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /start-automated-driver/);
});

test('an unknown amMode in config.js stops the server with a clear error', async () => {
    const result = await runToExit(
        `module.exports = ${JSON.stringify({ listen_addr: '127.0.0.1', amMode: 'Relative' })};\n`,
    );
    assert.equal(result.code, 1);
    assert.ok(
        result.log.includes("Unknown amMode 'Relative' in config.js: use 'fixed' or 'relative'"),
        result.log,
    );
});

test('an amMode that cannot be turned into text is logged by type and still stops the server', async () => {
    const result = await runToExit(
        "module.exports = { listen_addr: '127.0.0.1', amMode: { toString: 1 } };\n",
    );
    assert.equal(result.code, 1);
    assert.ok(
        result.log.includes("Unknown amMode 'object' in config.js: use 'fixed' or 'relative'"),
        result.log,
    );
});

test('the player page carries the instance mode in its page settings', async () => {
    const amModeOf = async (url) => {
        const doc = new JSDOM(await (await fetch(url)).text()).window.document;
        return JSON.parse(doc.getElementById('page-settings').textContent).amMode;
    };
    for (const urlPath of ['/player/drive/routes0001', '/player/play/solo']) {
        assert.equal(await amModeOf(base + urlPath), 'fixed', urlPath);
    }
    const started = await startServer({ amMode: 'relative' });
    try {
        for (const urlPath of ['/player/drive/routes0001', '/player/play/solo']) {
            assert.equal(await amModeOf(started.base + urlPath), 'relative', urlPath);
        }
    } finally {
        await stopServer(started.child);
    }
});

test('starting an automated driver: a valid form starts one, an invalid one is refused, and the limit holds', async () => {
    const started = await post(startForm());
    assert.equal(started.status, 200);
    assert.match(await started.text(), /AUTO[A-Za-z0-9_-]{6}/);

    const invalid = await post(startForm({ 'session-duration': 'forever' }));
    assert.equal(invalid.status, 400);

    // Two a minute, as this test's config sets
    const limited = await post(startForm());
    assert.equal(limited.status, 429);
});
