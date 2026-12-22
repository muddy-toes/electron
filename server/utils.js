const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

// generates the random token that only the driver of a session will
// possess and will be used to authenticate their requests.  From crypto, not
// Math.random: Math.random's outputs can be predicted from earlier ones.

function generateToken() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 16; i++) {
        text += possible.charAt(crypto.randomInt(possible.length));
    }
    return text;
}

function generateAutomatedSessId() {
    let text = 'AUTO';
    const possible = '0123456789';
    for (let i = 0; i < 6; i++) {
        text += possible.charAt(crypto.randomInt(possible.length));
    }
    return text;
}

function validSessId(sessId) {
    return sessId.match(/^[a-z0-9_-]{10}$/i);
}

function logger(...args) {
    args[0] = `[%s] ${args[0]}`;
    args.splice(1, 0, (new Date()).toLocaleString());
    console.log(...args);
}

// A path from the config, relative to the app's folder (the one holding config.js) rather
// than the folder it was started from: started elsewhere, it served no page scripts and
// opened a new, empty database there. An absolute path is kept as it is.
function appPath(p) {
    return path.resolve(__dirname, '..', p);
}

// Express's trust proxy default: the reverse proxy on the same machine and the private
// networks Docker and most hosts put it on. A connection from anywhere else is a visitor
// writing x-forwarded-for themselves, so it is not believed.
const DEFAULT_TRUST_PROXY = 'loopback, uniquelocal';

// The trust proxy setting from config.security, keeping an explicit false or 0
// (trust nothing) and falling back to the default when it is unset.
// A blank string counts as unset: Express cannot compile one and throws at startup.
function trustProxySetting(security) {
    const trustProxy = security?.trustProxy;
    const unset = trustProxy === undefined || trustProxy === null ||
        (typeof trustProxy === 'string' && trustProxy.trim() === '');
    return unset ? DEFAULT_TRUST_PROXY : trustProxy;
}

// The bundled images moved to public/img/, but a config.js from before then still says
// bottleImage: 'bottle.png'. Look for a configured name where it says first, then under
// img/, and leave it untouched when neither exists.
function resolveBottleImage(configured, publicDir) {
    const value = configured === undefined || configured === null ? '' : String(configured).replace(/^\/+/, '');
    if (!value) {
        return {
            path: 'img/bottle.png',
            moved: false,
            found: fs.existsSync(path.join(publicDir, 'img', 'bottle.png')),
        };
    }
    if (fs.existsSync(path.join(publicDir, value))) {
        return { path: value, moved: false, found: true };
    }
    if (fs.existsSync(path.join(publicDir, 'img', value))) {
        return { path: `img/${value}`, moved: true, found: true };
    }
    return { path: value, moved: false, found: false };
}

module.exports = {
    appPath,
    generateToken,
    generateAutomatedSessId,
    validSessId,
    logger,
    DEFAULT_TRUST_PROXY,
    trustProxySetting,
    resolveBottleImage,
};
