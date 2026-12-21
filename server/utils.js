const path = require('path');
const crypto = require('crypto');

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

module.exports = {
    appPath,
    generateToken,
    generateAutomatedSessId,
    validSessId,
    logger,
};
