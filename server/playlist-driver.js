const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { logger } = require('./utils.js');
const { cleanChannelMessage, cleanPainMessage, cleanBottleSeconds } = require('./message-limits.js');
const { usesProMode } = require('../shared/pro-mode.js');
const { readScript } = require('../shared/script-reader.js');
const { convertSS4 } = require('../shared/ss4.js');
const { modeOf } = require('../shared/am-modes.js');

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
        this.lastModes = { left: null, right: null };
        // The stop a bad file stored for each channel, while it is the channel's last
        // stored message: the next bad file stores and sends nothing more
        this.stoppedWith = { left: null, right: null };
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

        // A file that cannot play stops the channels, rather than leaving riders on the
        // last file's last step and giving a rider who joins later nothing at all
        const stopChannels = () => {
            ['left', 'right'].forEach((ch) => {
                if (!channels.includes(ch)) return;
                const stop = { active: false };
                const lastMode = this.lastModes[ch];
                if (lastMode !== null && lastMode !== 'fixed') stop.amMode = lastMode;
                // A playlist whose files are all bad stored and sent this every 250 ms
                const stopText = JSON.stringify(stop);
                if (this.stoppedWith[ch] === stopText) return;
                electronState.storeLastMessage(sessId, ch, stop);
                this.stoppedWith[ch] = stopText;
                const update = electronState.forRiders(stop);
                this.lastModes[ch] = modeOf(update.amMode) ?? 'fixed';
                electronState.emitChannel(sessId, ch, update);
            });
        };
        const modeChannels = () => ['left', 'right'].filter((ch) => channels.includes(ch));
        // Whether a bad file's stops are all that is stored for the channels
        const stoppedByBadFile = () =>
            modeChannels().length > 0 && modeChannels().every((ch) => this.stoppedWith[ch] !== null);
        const clearMessages = () => {
            electronState.clearLastMessages(sessId);
            this.stoppedWith = { left: null, right: null };
        };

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
                // After a bad file the stored stops stay until a file plays, for riders
                // who join meanwhile
                const keptStops = stoppedByBadFile();
                if (!keptStops) clearMessages();

                try {
                    filepath = this.nextFile();
                    const scriptRaw = fs.readFileSync(filepath, 'utf8');
                    let input = scriptRaw;
                    if (filepath.match(/\.(SmrtStm4|ss4)$/)) {
                        const dom = new JSDOM();
                        let converted;
                        try {
                            converted = convertSS4(scriptRaw, dom.window.DOMParser);
                        } finally {
                            dom.window.close();
                        }
                        if (!converted.ok) {
                            logRefusedFile(sessId, filepath, converted.reason);
                            stopChannels();
                            return;
                        }
                        input = converted.script;
                    }
                    const result = readScript(input);
                    if (!result.ok) {
                        logRefusedFile(sessId, filepath, result.reason);
                        stopChannels();
                        return;
                    }
                    if (keptStops) clearMessages();
                    script = result.script;
                    firstStepStamp = result.firstStamp;
                    scriptDuration = result.duration;
                    scriptTimer = result.firstStamp;
                    fileDriver = result.meta.driverName
                        ? result.meta.driverName.replace(/[^A-Za-z0-9' !@.^&-]/g, '')
                        : '';
                } catch (err) {
                    logger('[%s] Error parsing file %s: %s', sessId, logName(filepath), logText(err));
                    stopChannels();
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

                ['left', 'right'].forEach((ch) => {
                    if (!channels.includes(ch)) return;
                    const first = script[ch]?.[0];
                    if (!first) return;
                    const stepMode = modeOf(first.amMode) ?? 'fixed';
                    const lastMode = this.lastModes[ch];
                    if (lastMode !== null && lastMode !== stepMode) {
                        const stop = { active: false, amMode: lastMode };
                        electronState.storeLastMessage(sessId, ch, stop);
                        this.stoppedWith[ch] = null;
                        const update = electronState.forRiders(stop);
                        this.lastModes[ch] = modeOf(update.amMode) ?? lastMode;
                        electronState.emitChannel(sessId, ch, update);
                    }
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
                        const message = step['message'] && typeof step['message'] === 'object'
                            ? { ...step['message'] }
                            : {};
                        const stepMode = modeOf(step.amMode) ?? 'fixed';
                        if (stepMode !== 'fixed') message.amMode = stepMode;
                        const cleaned = ch.startsWith('pain-')
                            ? cleanPainMessage(message)
                            : cleanChannelMessage(message);
                        // A pain step missing a field would be scheduled all the same
                        if (cleaned === null) return;
                        delete cleaned.sessId;
                        electronState.storeLastMessage(sessId, ch, cleaned);
                        const update = electronState.forRiders(cleaned);
                        if (ch === 'left' || ch === 'right') {
                            this.stoppedWith[ch] = null;
                            this.lastModes[ch] = modeOf(update.amMode) ?? 'fixed';
                            electronState.emitChannel(sessId, ch, update);
                        } else {
                            electronState.getRiderSockets(sessId).forEach((s) => {
                                s.emit(ch, update);
                            });
                        }
                    }
                }
            });

            const timed = Number.isFinite(scriptDuration) && scriptDuration > 0;
            const progress = timed ? (scriptTimer - firstStepStamp) / scriptDuration : 1;
            // A channel plays one step a tick, so steps queued at the end play before
            // the file ends
            const stepsDue = channels.some((ch) => {
                const step = script[ch]?.[channel_pos[ch]];
                return step !== undefined && step['stamp'] !== undefined && step['stamp'] <= scriptTimer;
            });
            if ((!timed || progress >= 1) && !stepsDue) {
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
                // Stopping can throw as playing did, and must not end the server either
                try {
                    stopChannels();
                } catch (stopErr) {
                    logger('[%s] Error stopping the channels: %s', sessId, logText(stopErr));
                }
            }
        }, 250);

        logger('[%s] Playlist driver has been initialized', sessId);
    }
}

module.exports = PlaylistDriver;
module.exports.shuffled = shuffled;
module.exports.logText = logText;
