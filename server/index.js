const config = {
    // if true, log all actions to console instead of just join/part sessions
    verbose: false,

    // Feature flags.  Set to false to disable.  Accessible in player.ejs via features['name'] and in client js via feature_name
    features: {
        promode: true,
        trafficLight: true,
        emojiResponses: false,
    },

    // These are the keys to enable/disable when switching promode on/off
    promodeKeys: [
        'amType2',
        'amDepth2',
        'amFreq2',
        'tOn',
        'tOff',
        'tAtt',
    ],
};

const { logger } = require('./utils');
const { DEFAULT_AM_MODE, modeOf } = require('../shared/am-modes.js');

// ELECTRON_CONFIG names a config file other than config.js in the app's folder, as the
// tests use to run the server with settings of their own
try {
    const siteConfig = require(
        process.env.ELECTRON_CONFIG
            ? require('path').resolve(process.env.ELECTRON_CONFIG)
            : '../config.js',
    );
    if (siteConfig && typeof siteConfig === 'object') {
        Object.assign(config, siteConfig);
    }
} catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') {
        logger('[] Error loading config.js: %s', err);
    }
}

// Settings a host gives through the environment, over config.js: the Docker image
// leaves config.js out, so in a container these are the only way to set them.
// DB_PATH: where the database is kept; the image points it into its volume.
// TRUST_PROXY: Express's trust proxy, the proxies in front of the server: a number of
// hops, true, or addresses and names such as loopback, comma-separated. Unset trusts
// loopback and private-network addresses.
if (process.env.DB_PATH) {
    config.dbPath = process.env.DB_PATH;
}
if (process.env.TRUST_PROXY) {
    const value = process.env.TRUST_PROXY.trim();
    const trustProxy = value === 'true' ?
        true
        : value === 'false' ?
        false
        : /^\d+$/.test(value) ?
        parseInt(value, 10)
        : value;
    config.security = { ...config.security, trustProxy };
}

// The instance's AM mode is Fixed unless config.js picks another known mode. A typo
// stops the server here rather than quietly playing the wrong mode.
const configuredAmMode = config.amMode ?? DEFAULT_AM_MODE;
const amMode = modeOf(configuredAmMode);
if (amMode === null) {
    let value;
    try {
        value = JSON.stringify(String(configuredAmMode).slice(0, 40)).slice(1, -1);
    } catch {
        value = typeof configuredAmMode;
    }
    logger(`[] Unknown amMode '${value}' in config.js: use 'fixed' or 'relative'`);
    process.exit(1);
}
config.amMode = amMode;

const express = require('express');
const path = require('path');
const http = require('http');
const socketIo = require('socket.io');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const ElectronState = require('./electron-state');
const automatedDriverConfig = require('./automated-driver-config');
const inputValidationMiddleware = require('./input-validation');
const socketHandler = require('./socket-handler');
const { generateAutomatedSessId, validSessId, trustProxySetting, resolveBottleImage } = require('./utils');
const fs = require('fs');

const publicDir = path.join(__dirname, '..', 'public');
const bottleImage = resolveBottleImage(config.bottleImage, publicDir);
if (bottleImage.moved) {
    logger(
        "[] bottleImage '%s' is now at '%s'; update it in config.js",
        config.bottleImage,
        bottleImage.path,
    );
} else if (!bottleImage.found) {
    logger("[] bottleImage '%s' was not found under public/", bottleImage.path);
}

// Get git version by reading .git directory directly
function getGitVersion() {
    try {
        let ref = fs.readFileSync(path.join(__dirname, '..', '.git', 'HEAD'), 'utf8').trim();
        if (ref.startsWith('ref: ')) {
            // It's a symbolic ref like "ref: refs/heads/main"
            const refPath = path.join(__dirname, '..', '.git', ref.slice(5));
            ref = fs.readFileSync(refPath, 'utf8').trim();
        }
        return ref.slice(0, 7); // Short hash
    } catch (e) {
        return 'unknown';
    }
}

const LISTEN_PORT = process.env.PORT || config.listen_port || 5000;
const LISTEN_ADDR = config.listen_addr || '0.0.0.0';
const electronState = new ElectronState(config);
const app = express();
app.set('trust proxy', trustProxySetting(config.security));
const server = http.createServer(app);

// Configure Socket.IO with CORS based on config
// Every client event is a few hundred bytes; socket.io's default limit is 1 MB, which
// a client could send over and over to be stored and relayed.
// A connection that goes silent, with no word from the network that it went, is noticed
// only when a ping goes unanswered: within pingInterval + pingTimeout, which is when a
// rider's page counts the link as lost and starts its 10 s to stopping. socket.io's
// defaults, 25 s + 20 s, kept a rider playing for nearly a minute.
const socketIoOptions = { maxHttpBufferSize: 16 * 1024, pingInterval: 10000, pingTimeout: 10000 };
const securityConfig = config.security || {};
if (securityConfig.allowedOrigins) {
    if (securityConfig.allowedOrigins === '*') {
        socketIoOptions.cors = { origin: '*', methods: ['GET', 'POST'] };
    } else if (Array.isArray(securityConfig.allowedOrigins)) {
        socketIoOptions.cors = { origin: securityConfig.allowedOrigins, methods: ['GET', 'POST'] };
    }
}
const io = socketIo(server, socketIoOptions);
const electronVersion = getGitVersion();

function remote_ip(req) {
    return req.header('x-forwarded-for') || req.socket.remoteAddress;
}

function version() {
    return electronVersion;
}

// middleware we need for form submission
app.use(express.urlencoded({ extended: false }));

// The theme the visitor picked, from the cookie themes.js sets: the pages are sent in
// it, rather than switched to it once they show. Unset, they follow the system's.
app.use((req, res, next) => {
    res.locals.theme = /(?:^|;\s*)theme=(dark|light)(?:;|$)/.exec(req.headers.cookie || '')?.[1] ?? null;
    next();
});

// Security headers via helmet, with a Content-Security-Policy: the pages run only the
// site's own scripts, none inline. Inline styles stay allowed, as the markup sets
// style attributes. p5.sound runs its clock in a worker from a blob: URL, and loads its
// audio worklets from blob: URLs, which script-src governs: blocked, p5 never runs the
// sketch's setup(), and the visualizations and devices get no analysers. Only script
// already running can make a blob: URL. Requests are not upgraded to https, as a server
// on a home network is reached over http. Set security.contentSecurityPolicy to false in
// config.js to send no Content-Security-Policy, for footnotes with inline scripts or
// other sites' widgets.
const PAGE_CSP = {
    useDefaults: false,
    directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'blob:'],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        mediaSrc: ["'self'", 'blob:'],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
    },
};
// The script analyzer loads Plotly and html2canvas from their CDNs, and Plotly 1.x
// compiles code with eval when it loads. The analyzer has no session or socket: only
// it gets those.
const ANALYZER_CDNS = ['https://cdn.plot.ly', 'https://cdnjs.cloudflare.com'];
const ANALYZER_CSP = {
    ...PAGE_CSP,
    directives: { ...PAGE_CSP.directives, scriptSrc: ["'self'", "'unsafe-eval'", ...ANALYZER_CDNS] },
};
// Only an explicit false turns it off; unset, null or anything else keeps it on.
const cspEnabled = securityConfig.contentSecurityPolicy !== false;
if (!cspEnabled) {
    logger('[] Content-Security-Policy is off (security.contentSecurityPolicy: false)');
}
const pageHelmet = helmet({ contentSecurityPolicy: cspEnabled ? PAGE_CSP : false });
const analyzerHelmet = helmet({ contentSecurityPolicy: cspEnabled ? ANALYZER_CSP : false });
app.use((req, res, next) => (req.path.startsWith('/analyze') ? analyzerHelmet : pageHelmet)(req, res, next));

// Rate limiting for automated session creation
const rateLimitConfig = securityConfig.rateLimit || {};
const automatedDriverLimiter = rateLimit({
    windowMs: rateLimitConfig.windowMs || 60000,
    limit: rateLimitConfig.maxRequests || 5,
    message: 'Too many automated sessions created, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
});

// set template engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));

// For a host's health checks, which rendered the home page every 30 seconds: answers
// ok while the server runs and its database answers, and logs nothing
app.get('/healthz', (req, res) => {
    try {
        electronState.statement('SELECT 1').get();
        res.type('text/plain').send('ok');
    } catch (err) {
        res.status(503).type('text/plain').send('database unavailable');
    }
});

// The footnotes file is named relative to views/, as config.js-dist says; the home page,
// in views/pages, would look for it beside itself
const footnotesFile = config.indexFootnotesFile
    ? path.resolve(__dirname, '..', 'views', config.indexFootnotesFile)
    : config.indexFootnotesFile;

// home page
app.get('/', (req, res) => {
    logger('[] %s GET /', remote_ip(req));
    res.render('pages/index', { publicSessions: electronState.getPublicSessions(), indexFootnotesFile: footnotesFile });
});

// actually start new automated driver
app.use('/start-automated-driver', automatedDriverLimiter);
app.use('/start-automated-driver', inputValidationMiddleware.validateAutomatedDriverInput);
app.post('/start-automated-driver', (req, res) => {
    logger('[] %s GET /start-automated-driver', remote_ip(req));
    const minFrequency = parseInt(req.body['min-frequency']);
    const maxFrequency = parseInt(req.body['max-frequency']);
    const startFrequency = parseInt(req.body['start-frequency']);
    const startVolume = parseInt(req.body['start-volume']);
    const fmPreset = parseInt(req.body['fm-preset']);
    const amPreset = parseInt(req.body['am-preset']);
    const amPreset2 = parseInt(req.body['am2-preset']);
    const sessionDuration = parseInt(req.body['session-duration']);
    const painProbability = parseInt(req.body['pain-probability']);
    const painIntensity = parseInt(req.body['pain-intensity']);
    const bottlePromptingRaw = req.body['bottle-prompting'].split(/-/);
    const bottlePromptingMin = bottlePromptingRaw[0] === '0' ? 0 : parseInt(bottlePromptingRaw[0]);
    const bottlePromptingMax = bottlePromptingRaw[0] === '0' ? 0 : parseInt(bottlePromptingRaw[1]);
    const publicSession = req.body['public-session'] === 'Yes';
    const sessId = generateAutomatedSessId();

    const painProbDesc = {
        5: 'Low',
        10: 'Medium',
        20: 'High',
        30: 'Very High',
    };
    const painLevelDesc = {
        4: 'Low',
        8: 'Medium',
        10: 'High',
        15: 'Very High',
    };
    let driverComments = `${sessionDuration}m ${publicSession ? 'public ' : ''}session. `;
    driverComments += painProbability === 0
        ? 'No pain tools. '
        : `Pain tools ${painProbDesc[painProbability]} probability at a ${painLevelDesc[painIntensity]} level. `;
    driverComments += bottlePromptingMax === 0 ? 'No bottle prompting. ' : 'Bottle prompting used. ';

    const sessionConfig = {
        ...automatedDriverConfig,
        verbose: config.verbose,
        bottlePromptingMin,
        bottlePromptingMax,
        sessionDuration,
        minFMDepth: fmPreset,
        maxFMDepth: fmPreset * 3,
        minAMDepth: amPreset,
        maxAMDepth: amPreset * 3,
        minAMDepth2: amPreset2,
        maxAMDepth2: amPreset2 * 3,
        minFrequency,
        maxFrequency,
        initialFrequency: startFrequency,
        startVolume,
        painProbability,
        painIntensity,
        proMode: amPreset2 !== 0,
        driverComments,
        publicSession,
    };

    if (config.verbose) logger('[%s] Starting AutomatedDriver with config: %o', sessId, sessionConfig);
    if (electronState.startAutomatedDriver(sessId, sessionConfig)) {
        res.render('pages/automated', { sessId, sessDuration: sessionConfig.sessionDuration });
    } else {
        res.status(500).send('Failed to start automated driver');
    }
});

// set parameters for new automated driver
app.get('/config-automated-driver', (req, res) => {
    logger('[] %s GET /config-automated-driver', remote_ip(req));
    res.render('pages/automated-config');
});

// player page
app.get('/player/:mode/:sessId', (req, res) => {
    const mode = req.params.mode;
    const sessId = req.params.sessId;
    logger('[%s] %s GET /player/%s/%s', sessId, remote_ip(req), mode, sessId);
    if ((mode === 'play' || mode === 'drive') && validSessId(sessId)) {
        // joining or driving a session
        // A session not started yet has no flags: {}, which || did not replace
        const flags = { driverName: 'Anonymous', ...electronState.getSessionFlags(sessId) };
        res.render('pages/player', {
            automatedSession: sessId.match(/^AUTO/) ? true : false,
            flags,
            features: config.features,
            camUrlList: config.camUrlList,
            bottleImage: bottleImage.path,
            playlistSession: config.playlistSession !== undefined && config.playlistSession.sessId === sessId,
            emojiPicker: config.emojiPicker || {},
            autoBottle: config.autoBottle || null,
            idleTimeoutHours: config.idleTimeoutHours,
            amMode: electronState.config.amMode,
            version: version(),
        });
    } else if (mode === 'play' && sessId === 'solo') {
        logger('[] User playing solo');
        // solo play
        res.render('pages/player', {
            automatedSession: false,
            flags: { driverName: 'Yourself' },
            features: config.features,
            camUrlList: [],
            bottleImage: bottleImage.path,
            playlistSession: false,
            emojiPicker: config.emojiPicker || {},
            autoBottle: config.autoBottle || null,
            idleTimeoutHours: config.idleTimeoutHours,
            amMode: electronState.config.amMode,
            version: version(),
        });
    } else {
        // something went wrong -> 404!
        res.status(404);
        res.send('Not found');
    }
});

// assign callbacks to handle sockets, which is the core
// of the remote driving functionality
io.on('connection', socketHandler(electronState));

// The script analyzer and the emoji tab builder, at the addresses they had as folders
// of public/ (without the slash too: Express's routes ignore it). Their files' old
// addresses lead to them.
app.get('/analyze/', (req, res) => res.render('pages/analyze'));
app.get('/emoji-tab-builder/', (req, res) => res.render('pages/emoji-tab-builder'));
for (
    const [from, to] of [
        ['/analyze/index.html', '/analyze/'],
        ['/emoji-tab-builder.html', '/emoji-tab-builder/'],
        ['/emoji-tab-builder/index.html', '/emoji-tab-builder/'],
    ]
) {
    app.get(from, (req, res) => res.redirect(301, to));
}

// init the server!
app.use(express.static(path.join(__dirname, '..', 'public')));
// The ranges the server and the page share
app.use('/shared', express.static(path.join(__dirname, '..', 'shared')));
server.listen(
    LISTEN_PORT,
    LISTEN_ADDR,
    () => logger('[] e l e c t r o n initialized and server now listening on %s:%d', LISTEN_ADDR, LISTEN_PORT),
);
logger('[] Running version %s', version());

// Docker and the hosting platforms stop the app with SIGTERM, Ctrl-C sends SIGINT. Close
// the database, so its write-ahead log is folded back in, and exit at once rather than be
// killed ten seconds later. Sessions stay in the database for their drivers to come back
// to on the next start.
function shutdown(signal) {
    logger('[] %s received, shutting down', signal);
    try {
        electronState.close();
    } finally {
        process.exit(0);
    }
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

if (config.playlistSession !== undefined) {
    logger('[] Starting playlistSession with %o', config.playlistSession);
    electronState.startPlaylistDriver(config.playlistSession);
}
