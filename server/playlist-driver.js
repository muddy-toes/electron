const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { logger } = require('./utils.js');
const { cleanChannelMessage, cleanPainMessage, cleanBottleSeconds } = require('./message-limits.js');
const { usesProMode } = require('../shared/pro-mode.js');
const { readScript } = require('../shared/script-reader.js');

const FILE_AM_MODES = Object.freeze(['fixed']);
const PLAYER_MODE_REASON = 'this player does not play Relative files yet';

const ss4TagMap = {
    volume: 'Vol',
    rampRate: 'VolC',
    freq: 'BF',
    freqRampRate: 'BFC',
    amType: 'PAM_Pattern',
    amDepth: 'PAM_MD',
    amFreq: 'PAM_MF',
    amType2: 'SAM_Pattern',
    amDepth2: 'SAM_MD',
    amFreq2: 'SAM_MF',
    fmType: 'BFM_Pattern',
    fmDepth: 'BFM_MD',
    fmFreq: 'BFM_MF',
    tOn: 'TOn',
    tOff: 'TOff',
    tAtt: 'TAtt',
};

const ss4DefaultStep = {
    active: true,
    rampRate: 0,
    freqRampRate: 0,
    amType: 'none',
    amFreq: 0,
    amDepth: 10,
    amType2: 'none',
    amFreq2: 0,
    amDepth2: 10,
    fmType: 'none',
    fmFreq: 0,
    fmDepth: 10,
    tOn: 0.1,
    tAtt: 0.1,
    tOff: 0,
};

// Text from a file (its name, a parse error quoting its content) is logged JSON-escaped
// and capped, so it cannot break a log line or send codes to a terminal
function logText(value) {
    let text;
    try {
        text = String(value ?? '');
    } catch {
        text = typeof value;
    }
    return JSON.stringify(text.slice(0, 200));
}

function logName(filepath) {
    return logText(path.basename(String(filepath ?? '')));
}

function logRefusedFile(sessId, filepath, reason) {
    logger('[%s] Refusing file %s: %s', sessId, logName(filepath), logText(reason));
}

function scriptUsesPromode(script) {
    const channels = ['left', 'right', 'pain-left', 'pain-right'];
    for (const ch of channels) {
        if (script[ch] && script[ch][0] && script[ch][0]['stamp'] !== undefined) {
            for (const step of script[ch]) {
                const msg = step['message'];
                if (usesProMode(msg)) {
                    return true;
                }
            }
        }
    }
    return false;
}

// A copy of list in random order, each order as likely as any other (Fisher-Yates).
// Sorting with a random comparison favoured some orders over others.
function shuffled(list) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

class PlaylistDriver {
    constructor(sessId, config) {
        this.verbose = false;

        // read all config values and transfer them as properties for this object
        Object.entries(config).forEach(([key, value]) => {
            this[key] = value;
        });

        // set initial internal state
        this.sessId = sessId;
        this.script = false;
        this.fileDriver = '';
        this.startTime = new Date();
        this.firstStepStamp = 0;
        this.scriptTimer = 0;
        this.scriptDuration = 0;
        this.channel_pos = {};
        this.filenames_joined = '';
        this.playlist = [];
        this.playlist_index = 0;

        // Don't repeat files from the playlist within the past N entries:
        this.lastNFiles = [];
        this.noRepeatNFiles = 10;
        this.shufflePlaylist();
    }

    shufflePlaylist(force = false) {
        try {
            const filenames = fs.readdirSync(path.resolve(this.directory));
            if (!force && this.filenames_joined === filenames.join()) {
                return;
            }
            logger('[] Files in playlist directory changed, resetting playlist.');
            this.playlist_index = 0;
            this.filenames_joined = filenames.join();
            if (filenames.length === 0) {
                logger('[] Playlist directory is empty: %s', this.directory);
                this.playlist = [];
                return;
            }

            this.playlist = shuffled(filenames);
        } catch (error) {
            logger('[] Error reading directory: %s', error);
            return;
        }
    }

    nextFile() {
        this.shufflePlaylist();
        this.playlist_index++;
        if (this.playlist_index >= this.playlist.length) this.playlist_index = 0;
        return path.join(this.directory, this.playlist[this.playlist_index]);
    }

    getSubtrackValue(xml, tagName) {
        const tag = xml.getElementsByTagName(tagName)[0];
        if (tag === undefined || tag.length === 0) return;
        const val = tag.getAttribute('V');
        if (tagName.match(/_Pattern$/)) return tag.getAttribute('Type');
        if (val.match(/[0-9]/)) return parseFloat(val.replace(/,/, '.'));
        if (val.match(/True/)) return true;
        if (val.match(/False/)) return false;
    }

    convertSS4Step(step) {
        const out = {};
        Object.keys(ss4TagMap).forEach((key) => {
            let val = this.getSubtrackValue(step, ss4TagMap[key]);
            if (val === undefined) {
                return;
            }

            /* ss4 expresses volume as 0-1 */
            if (key === 'volume') {
                val *= 100;
            }
            else if (key.match(/Depth$/) && typeof val === 'number' && val < 0) {
                val = val * -1;
            }

            out[key] = val;
        });

        if (Number.isFinite(out['rampRate'])) {
            if (out['rampRate'] > 0) {
                out['rampTarget'] = 100;
            }
            else {
                out['rampTarget'] = 0;
            }
        }

        if (out['amType'] === undefined && out['amFreq'] !== 0 && out['amDepth'] !== 0) {
            out['amType'] = 'sine';
        }

        if (out['amType2'] === undefined && out['amFreq2'] !== 0 && out['amDepth2'] !== 0) {
            out['amType2'] = 'sine';
        }

        if (out['fmType'] === undefined && out['fmFreq'] !== 0 && out['fmDepth'] !== 0) {
            out['fmType'] = 'sine';
        }

        return out;
    }

    /* Compatibility Note:
     *   This does not support the SineSquare modulation types because
     *   in the > 1000 SmrtStim4 files I have, not one uses them.
     */
    convertSS4ToElectron(xmlstring) {
        const dom = new JSDOM();
        try {
            const parser = new dom.window.DOMParser();
            const xml = parser.parseFromString(xmlstring, 'text/xml');
            const out = { meta: { version: 2 }, left: [], right: [] };
            let scriptTime = 0;

            const session = xml.getElementsByTagName('Session')[0];
            if (session !== undefined) {
                out['meta']['driverName'] = session.getAttribute('Creator');
                out['meta']['driverComments'] = `${session.getAttribute('Name')} ${
                    session.getAttribute('Description')
                }`;
            }

            const tracks = xml.getElementsByTagName('Track');
            let firstStep = true;
            Array.from(tracks).forEach((track) => {
                const trackTime = parseFloat(track.getAttribute('Time').replace(/,/g, '.')) * 1000;
                if (isNaN(trackTime)) return;
                const subtracks = track.getElementsByTagName('Subtrack');
                const left = subtracks[0];
                const leftstep = { ...ss4DefaultStep, ...this.convertSS4Step(left) };
                if (firstStep && leftstep['volume'] === undefined) leftstep['volume'] = 50;
                if (Object.keys(leftstep).length > 0) {
                    out['left'].push({ stamp: scriptTime, message: leftstep });
                }

                const right = subtracks[1];
                const rightstep = { ...ss4DefaultStep, ...this.convertSS4Step(right) };
                if (firstStep && rightstep['volume'] === undefined) rightstep['volume'] = 50;
                if (Object.keys(rightstep).length > 0) {
                    out['right'].push({ stamp: scriptTime, message: rightstep });
                }

                scriptTime += trackTime + 1000;
                firstStep = false;
            });

            return out;
        } finally {
            dom.window.close();
        }
    }

    run(electronState) {
        this.verbose = electronState.getVerbose();
        let filepath;
        const sessId = this.sessId;
        const channels = this.channels;
        const channel_pos = this.channel_pos;
        let script = this.script;
        let fileDriver = this.fileDriver;
        let firstStepStamp = this.firstStepStamp;
        let scriptDuration = this.scriptDuration;
        let scriptTimer = this.scriptTimer;
        let playing = false;
        let stoppedPlayingAt = 0;

        const tick = () => {
            const riderCount = electronState.getRiderSockets(sessId).length;
            if (riderCount === 0) {
                if (playing) {
                    stoppedPlayingAt = Date.now();
                    if (electronState.getVerbose()) logger('Last rider left, stop playing at %s', new Date());
                }
                playing = false;
                return;
            } else if (riderCount > 0 && !playing) {
                playing = true;
                // If we were stopped for  more than a minute, start a new file
                if (Date.now() - stoppedPlayingAt > 60000) {
                    if (electronState.getVerbose()) {
                        logger(
                            'Starting new file for new rider, was stopped for %f mins',
                            ((Date.now() - stoppedPlayingAt) / 60000).toFixed(1),
                        );
                    }
                    script = false;
                } else {
                    if (electronState.getVerbose()) logger('Resuming play for new rider');
                }
            }

            if (!script) {
                electronState.clearLastMessages(sessId);

                try {
                    filepath = this.nextFile();
                    const scriptRaw = fs.readFileSync(filepath, 'utf8');
                    const input = filepath.match(/\.(SmrtStm4|ss4)$/)
                        ? this.convertSS4ToElectron(scriptRaw)
                        : scriptRaw;
                    const result = readScript(input);
                    if (!result.ok) {
                        logRefusedFile(sessId, filepath, result.reason);
                        return;
                    }
                    // A version 3 file plays only if every step is in a mode this player plays
                    const unplayable = channels.some((ch) =>
                        (result.script[ch] ?? []).some((step) => !FILE_AM_MODES.includes(step.amMode))
                    );
                    if (unplayable) {
                        logRefusedFile(sessId, filepath, PLAYER_MODE_REASON);
                        return;
                    }
                    script = result.script;
                    firstStepStamp = result.firstStamp;
                    scriptDuration = result.duration;
                    scriptTimer = result.firstStamp;
                    fileDriver = result.meta.driverName
                        ? result.meta.driverName.replace(/[^A-Za-z0-9' !@.^&-]/g, '')
                        : '';
                } catch (err) {
                    logger('[%s] Error parsing file %s: %s', sessId, logName(filepath), logText(err));
                    return;
                }
                this.lastNFiles.push(filepath);
                if (this.lastNFiles.length > this.noRepeatNFiles) this.lastNFiles.splice(0, 1);

                logger('[%s] Now playing: %s', sessId, logName(filepath));

                const usesPromode = scriptUsesPromode(script);
                electronState.setSessionFlag(sessId, 'proMode', usesPromode);

                const fileinfo = path.basename(filepath).replace(/[^A-Za-z0-9' !@.^&-]/g, '');
                electronState.setSessionFlag(sessId, 'filePlaying', fileinfo);
                electronState.setSessionFlag(sessId, 'fileDriver', fileDriver);
                const flags = electronState.getSessionFlags(sessId);
                // if (electronState.getVerbose()) logger("[%s] updateRidersFlags, flags=%o", sessId, flags);
                electronState.getRiderSockets(sessId).forEach((s) => {
                    s.emit('updateFlags', flags);
                });

                channels.forEach((ch) => channel_pos[ch] = 0);

                return;
            } /* end of loading new file */

            scriptTimer += 250;
            channels.forEach((ch) => {
                const ch_pos = channel_pos[ch];
                if (
                    script[ch] !== undefined && script[ch][ch_pos] !== undefined &&
                    script[ch][ch_pos]['stamp'] !== undefined && script[ch][ch_pos]['stamp'] <= scriptTimer
                ) {
                    const step = script[ch][ch_pos];
                    channel_pos[ch]++;

                    // if (electronState.getVerbose()) logger("[%s] Step %s: %o", sessId, ch, step);
                    // A file's steps are cleaned as a driver's messages are: a file shared
                    // around is no more to be trusted than a driver's client
                    // A recording holds a bottle's seconds in its message, as a player reads
                    // them; a file written by hand may hold them in the step
                    const bottleDuration = step['message']?.['bottleDuration'] ?? step['bottleDuration'];
                    if (ch === 'bottle') {
                        if (!bottleDuration) return;
                        const secs = cleanBottleSeconds(bottleDuration);
                        // if (electronState.getVerbose()) logger("[%s] triggerBottle, duration=%d", sessId, secs);
                        electronState.storeLastMessage(sessId, 'bottle', { bottleDuration: secs });
                        electronState.getRiderSockets(sessId).forEach((s) => {
                            s.emit('bottle', { bottleDuration: secs });
                        });
                    } else if (ch === 'left' || ch === 'right' || ch === 'pain-left' || ch === 'pain-right') {
                        const message = step['message'] && typeof step['message'] === 'object' ? step['message'] : {};
                        const cleaned = ch.startsWith('pain-')
                            ? cleanPainMessage(message)
                            : cleanChannelMessage(message);
                        // A pain step missing a field would be scheduled all the same
                        if (cleaned === null) return;
                        delete cleaned.sessId;
                        electronState.storeLastMessage(sessId, ch, cleaned);
                        const update = electronState.forRiders(cleaned);
                        if (ch === 'left' || ch === 'right') {
                            electronState.emitChannel(sessId, ch, update);
                        } else {
                            electronState.getRiderSockets(sessId).forEach((s) => {
                                s.emit(ch, update);
                            });
                        }
                    }
                }
            });

            const percent = ((scriptTimer - firstStepStamp) / scriptDuration * 100).toFixed(0);
            if (percent >= 100) {
                script = false;
            }
            /*
            const currentTime = parseInt(scriptTimer / 1000) - firstStepStamp / 1000;
            const remainingTime = scriptDuration / 1000 - currentTime;
            logger("[%s] Script playback %f / %f", this.sessId, currentTime, remainingTime);
            */
        };

        // An exception in a timer ends the whole server. A file that throws, such as one
        // holding null or a driverName that is not text, is logged and skipped instead.
        this.intervalId = setInterval(() => {
            try {
                tick();
            } catch (err) {
                logger('[%s] Error playing file %s, skipping it: %s', sessId, logName(filepath), logText(err));
                script = false;
            }
        }, 250);

        logger('[%s] Playlist driver has been initialized', sessId);
    }
}

module.exports = PlaylistDriver;
module.exports.shuffled = shuffled;
module.exports.logText = logText;
