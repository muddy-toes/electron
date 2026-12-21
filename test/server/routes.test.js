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
let dir;
let server;
let base;
let output = '';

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

before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-routes-'));
    const configPath = path.join(dir, 'config.js');
    fs.writeFileSync(
        configPath,
        `module.exports = ${
            JSON.stringify({
                listen_addr: '127.0.0.1',
                features: { promode: true, trafficLight: true, coyote: true, twobridge: true, emojiResponses: true },
                security: { rateLimit: { windowMs: 60000, maxRequests: 2 } },
                indexFootnotesFile: false,
            })
        };\n`,
    );
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd: dir,
        env: {
            ...process.env,
            PORT: String(port),
            DB_PATH: path.join(dir, 'state.sqlite3'),
            ELECTRON_CONFIG: configPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => {
        output += d;
    });
    server.stderr.on('data', (d) => {
        output += d;
    });
    for (let i = 0; i < 100; i++) {
        try {
            await fetch(`${base}/healthz`);
            return;
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
    throw new Error(`The server did not start:\n${output}`);
});

after(async () => {
    if (server && server.exitCode === null) {
        const exited = new Promise((resolve) => server.once('exit', resolve));
        server.kill('SIGTERM');
        await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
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
