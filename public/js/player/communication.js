// functions that handle sending and receiving stuff to/from the server via
// a socket and updating the UI accordingly
$(function () {
    // helper function to keep values in the correct ranges
    function clamp(a, b, c) {
        return Math.max(b, Math.min(c, a));
    }

    // A pause fades from full volume to silence in this long; a resume fades back up at
    // the same rate. Its rate, 100 / PAUSE_RAMP_SECS, has to be within the ramp rate's
    // range, 0-10, or it is clamped to 10 on every page: 5 s here took 10 s.
    const PAUSE_RAMP_SECS = 10;

    const path = window.location.pathname;
    const pathParts = path.split('/');
    const mode = pathParts[2];
    const sessId = pathParts[3];
    const socket = io({
        reconnection: true, // Enable auto-reconnection (default: true)
        reconnectionAttempts: Infinity, // Number of attempts (default: Infinity)
        reconnectionDelay: 1000, // Initial delay in ms (default: 1000)
        reconnectionDelayMax: 5000, // Maximum delay (default: 5000)
        randomizationFactor: 0.5, // Randomization factor (default: 0.5)
    });
    const channels = ['left', 'right', 'pain-left', 'pain-right', 'bottle'];
    const scriptInterval = 250; // ms

    // Sends a driver's event to riders, or nothing while offline. socket.io queues what is
    // emitted while offline and sends it all on reconnect: shocks or a bottle prompt
    // clicked during an outage reached every rider minutes later, at once. Not volatile:
    // socket.io drops a volatile event whenever another went out in the same tick, as a
    // script step's channel update and shock do, even while connected.
    // A channel update not sent is not lost: the driver's settings as they are then are
    // sent once reconnected. A shock or bottle prompt is, and the driver is told.
    function emitNow(event, data, notSent = 'that was not sent to riders') {
        if (socket.connected) {
            socket.emit(event, data);
            return;
        }
        $('#status-message .not-sent').remove();
        $('#status-message').append('<p class="not-sent"><b>Not connected to the server: ' + notSent + '.</b></p>');
    }
    // Whether each channel is playing as the session has it: started by Apply or a
    // channel update, stopped by STOP or one. Not the oscillator's own state: a pain
    // sequence plays on a stopped channel's oscillator, and the channel stays stopped.
    const channelPlaying = { left: false, right: false };
    $(window).on('applied-left applied-right stopped-left stopped-right', function (e) {
        const [kind, channel] = e.type.split('-');
        channelPlaying[channel] = kind === 'applied';
    });

    let driverToken = '';
    let script = {};
    let authorizedPlaying = false;
    let scriptDuration = 0;
    let scriptVersion = 0;
    let transient_idx = 1;
    let firstStepStamp = 0;
    let scriptTimer = 0;
    let applysteps = true;
    // The timer that lets steps apply again once Play's fade up has ended, and the steps
    // whose own ramps carry on after it, by channel
    let holdTimer = null;
    let resumedRamps = {};
    let bottleSecs = 0;
    let autoBottleTimerId = null;
    let autoBottleStatusTimerId = null;
    let autoBottleNextFireTime = null;
    let channel_pos = {};
    resetChannelPositions();

    let position_dragging = false;

    const IDLE_TIMEOUT_MS = (typeof idleTimeoutHours !== 'undefined' ? idleTimeoutHours : 6) * 60 * 60 * 1000;
    let idleTimer = null;
    let idleDisconnected = false;

    if (sessId !== 'solo' && IDLE_TIMEOUT_MS > 0) {
        $('#idle-reconnect-btn').on('click', function () {
            $('#idle-disconnect-overlay').css('display', 'none');
            idleDisconnected = false;
            socket.connect();
        });

        document.addEventListener('visibilitychange', function () {
            if (document.hidden) {
                if (!idleDisconnected) {
                    idleTimer = setTimeout(function () {
                        if (window.console) console.log('Tab idle, disconnecting');
                        idleDisconnected = true;
                        socket.disconnect();
                    }, IDLE_TIMEOUT_MS);
                }
            } else {
                if (idleTimer) {
                    clearTimeout(idleTimer);
                    idleTimer = null;
                }
                if (idleDisconnected) {
                    $('#idle-disconnect-overlay').css('display', 'flex');
                }
            }
        });
    }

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

    function getSubtrackValue(xml, tagName) {
        const tag = xml.getElementsByTagName(tagName)[0];
        if (tag === undefined) return;
        const val = tag.getAttribute('V');
        if (tagName.match(/_Pattern$/)) return tag.getAttribute('Type');
        if (val.match(/[0-9]/)) return parseFloat(val.replace(/,/, '.'));
        if (val.match(/True/)) return true;
        if (val.match(/False/)) return false;
    }

    function convertSS4Step(step) {
        let out = {};
        Object.keys(ss4TagMap).forEach(function (key) {
            let val = getSubtrackValue(step, ss4TagMap[key]);
            if (val === undefined)
                return;

            /* ss4 expresses volume as 0-1 and ramp rate accordingly */
            if (key == 'volume' || key == 'rampRate')
                val *= 100;
            else if (key.match(/Depth$/) && typeof val == 'number' && val < 0)
                val = val * -1;

            out[key] = val;
        });

        if (Number.isFinite(out['rampRate'])) {
            if (out['rampRate'] > 0)
                out['rampTarget'] = 100;
            else
                out['rampTarget'] = 0;
        }

        if (out['amType'] === undefined && out['amFreq'] !== 0 && out['amDepth'] !== 0)
            out['amType'] = 'sine';

        if (out['amType2'] === undefined && out['amFreq2'] !== 0 && out['amDepth2'] !== 0)
            out['amType2'] = 'sine';

        if (out['fmType'] === undefined && out['fmFreq'] !== 0 && out['fmDepth'] !== 0)
            out['fmType'] = 'sine';

        return out;
    }

    /* Compatibility Note:
     *   This does not support the SineSquare modulation types because
     *   in the > 1000 SmrtStim4 files I have, not one uses them.
     *
     *   It also doesn't support ramping on all settings like SmartStim
     *   did, mostly because the extra controls in the UI are way too
     *   much.  I could add and hide them like with the freq-ramp which
     *   I did add, but there hasn't been enough demand to get me to
     *   do it yet.
     */
    function convertSS4ToElectron(xmlstring) {
        const parser = new DOMParser();
        const xml = parser.parseFromString(xmlstring, 'text/xml');
        let out = { meta: { version: 2 }, left: [], right: [] };
        let scriptTime = 0;

        const session = xml.getElementsByTagName('Session')[0];
        if (session !== undefined) {
            out['meta']['driverName'] = session.getAttribute('Creator');
            out['meta']['driverComments'] = session.getAttribute('Name') + ' ' + session.getAttribute('Description');
        }

        const tracks = xml.getElementsByTagName('Track');
        Array.from(tracks).forEach(function (track) {
            const trackTime = parseFloat(track.getAttribute('Time').replace(/,/g, '.')) * 1000;
            if (isNaN(trackTime)) return;
            const subtracks = track.getElementsByTagName('Subtrack');
            const left = subtracks[0];
            const leftstep = convertSS4Step(left);
            if (Object.keys(leftstep).length > 0)
                out['left'].push({ stamp: scriptTime, message: leftstep });

            const right = subtracks[1];
            const rightstep = convertSS4Step(right);
            if (Object.keys(rightstep).length > 0)
                out['right'].push({ stamp: scriptTime, message: rightstep });

            scriptTime += trackTime + 1000;
        });

        return out;
    }

    function resetChannelPositions() {
        channel_pos = {};
        channels.forEach((ch) => channel_pos[ch] = 0);
    }

    function startScriptPlaying(ramp_up = true) {
        if (window.script_player_interval === undefined) {
            $('#playPauseButton').attr('title', 'Pause');
            $('#rider-bottle-countdown-container').show();
            // The script's steps wait for the fade back up: applied before it ends, the
            // step's volume cut it short with a jump
            const rampSecs = resumeScriptVolume();
            if (ramp_up) applysteps = false;
            // (and a tick of the 100 ms ramp more, so the fade has surely ended). The
            // timer of an earlier Play is cleared: left, it let steps apply in the middle
            // of this one's fade, which they cut short with a jump.
            clearTimeout(holdTimer);
            holdTimer = setTimeout(function () {
                holdTimer = null;
                applysteps = true;
                continueResumedRamps();
            }, rampSecs * 1000 + 200);
            window.script_player_interval = setInterval(script_increment_and_run, scriptInterval);
        }
    }

    // The channel's step in effect at the script's time: the last one already due, or
    // before the first, the first. Its position is no guide: after a step it points at
    // the next, after a seek at the one in effect.
    function stepInEffect(ch) {
        const steps = script[ch];
        if (!Array.isArray(steps) || steps.length === 0) return undefined;
        let current = steps[0];
        for (const step of steps) {
            if (step['stamp'] !== undefined && step['stamp'] <= scriptTimer) current = step;
            else break;
        }
        return current;
    }

    // A step's channel as it stands ms after the step: its volume and frequency moved
    // along its ramps as a player moves them, a tenth of the rate 10 times a second, the
    // frequency kept to 0.1 Hz, and a ramp that has ended stopped. The server catches a
    // rider who joins late up the same way.
    function stepAfter(message, ms) {
        const out = { ...message };
        const steps = Math.floor(Math.max(0, ms) / 100);
        if (steps === 0) return out;
        const volume = parseFloat(out['volume']);
        const target = parseFloat(out['rampTarget']);
        const rate = Math.min(10, Math.max(0, parseFloat(out['rampRate']) || 0));
        if (rate > 0 && Number.isFinite(volume) && Number.isFinite(target)) {
            const moved = rate / 10 * steps;
            out['volume'] = target > volume ? Math.min(target, volume + moved) : Math.max(target, volume - moved);
            if (Math.abs(out['volume'] - target) < 0.0005) out['rampRate'] = 0;
        }
        const freq = parseFloat(out['freq']);
        const freqRate = Math.min(10, Math.max(-10, parseFloat(out['freqRampRate']) || 0));
        if (freqRate !== 0 && Number.isFinite(freq)) {
            const tenths = (value) => Math.round(value * 10) / 10;
            const unbounded = tenths(tenths(freq + freqRate) + tenths(freqRate) * (steps - 1));
            out['freq'] = Math.min(3000, Math.max(10, unbounded));
            if (out['freq'] !== unbounded) out['freqRampRate'] = 0;
        }
        return out;
    }

    // Fades each channel from where it is to where its step has got to, and returns how
    // many seconds the longer fade takes. A step with a ramp of its own carries on with
    // it once the fade has ended: Play inside a fade from 80 to 20, paused at 30, faded
    // back up to 80, the step's start, and stayed there until the next step.
    function resumeScriptVolume() {
        const rate = 100 / PAUSE_RAMP_SECS;
        let secs = 0;
        resumedRamps = {};
        ['left', 'right'].forEach(function (ch) {
            // A channel with no steps has nothing to fade up to; reading the missing step
            // threw, and Play did nothing. Nor does a step that sets no volume.
            const step = stepInEffect(ch);
            if (!step || !step['message'] || step['message']['volume'] === undefined) return;
            // A channel stopped meanwhile, by STOP, fades in from silence: left alone it
            // stayed silent until the script's next step for it
            const playing = channelPlaying[ch];
            const current_vol = playing ? parseFloat($(`#${ch}-channel-column input[name=volume]`).val()) || 0 : 0;
            // Where the step has got to now, and where it will have got to once the fade
            // up to there ends
            const since = scriptTimer - (step['stamp'] || 0);
            let at = stepAfter(step['message'], since);
            const fadeSecs = Math.abs(parseFloat(at['volume']) - current_vol) / rate || 0;
            at = stepAfter(step['message'], since + fadeSecs * 1000);
            if (at['rampRate'] > 0) resumedRamps[ch] = step;
            if (playing && Number(at['volume']) === current_vol) {
                if (resumedRamps[ch]) applyStep(ch, { ...at, volume: current_vol });
                delete resumedRamps[ch];
                return;
            }
            secs = Math.max(secs, Math.abs(parseFloat(at['volume']) - current_vol) / rate || 0);
            applyStep(ch, { ...at, rampTarget: at['volume'], rampRate: rate, volume: current_vol });
        });
        return secs;
    }

    // Once Play's fade up has ended, each step with a ramp of its own carries on with it,
    // from where the fade left the channel, unless the script has gone on to its next step
    function continueResumedRamps() {
        Object.entries(resumedRamps).forEach(function ([ch, step]) {
            if (stepInEffect(ch) !== step) return;
            const at = stepAfter(step['message'], scriptTimer - (step['stamp'] || 0));
            if (!(at['rampRate'] > 0)) return;
            applyStep(ch, { ...at, volume: $(`#${ch}-channel-column input[name=volume]`).val() });
        });
        resumedRamps = {};
    }

    function stopScriptPlaying(ramp_down = true, stop_pain = ramp_down) {
        if (window.script_player_interval !== undefined) {
            clearInterval(window.script_player_interval);
            window.script_player_interval = undefined;
            clearTimeout(holdTimer);
            holdTimer = null;
            resumedRamps = {};
            $('#playPauseButton').attr('title', 'Play');
            $('#rider-bottle-countdown-container').hide();

            // Fades out the channels that are playing. Applying a stopped one would start
            // it, at its old volume, to fade it out from there; so would one whose
            // oscillator only a pain sequence runs, once the sequence ended.
            if (ramp_down) {
                ['left', 'right'].forEach(function (ch) {
                    const $channelCol = $(`#${ch}-channel-column`);
                    // A pain sequence running on the channel, from a step, is stopped
                    // with it, here and for riders, by its STOP: it shocked on through a
                    // Pause or a Cancel, and its channel came back at its old volume
                    // after. Play fades a stopped channel in from silence.
                    if (stop_pain && window.painRunning && window.painRunning(ch)) {
                        $channelCol.find('.stop-btn').click();
                        return;
                    }
                    if (!channelPlaying[ch]) return;
                    $channelCol.find('input[name=ramp-target]').val(0);
                    $channelCol.find('input[name=ramp-rate]').val(100 / PAUSE_RAMP_SECS);
                    $channelCol.find('.apply-btn').click();
                });
            }
        }
    }

    // A STOP, by button or Escape, pauses a playing script. It stopped only the channels,
    // and the script's next step started them again, for every rider. Play resumes it.
    $(window).on('stopped-left stopped-right', function () {
        if (window.script_player_interval !== undefined) stopScriptPlaying(false);
    });

    function formatTime(seconds) {
        let minutes = Math.floor(seconds / 60);
        let secs = Math.floor(seconds % 60);
        if (minutes < 0) minutes = 0;
        if (secs < 0) secs = 0;
        return `${minutes}:${secs < 10 ? '0' : ''}${secs}`;
    }

    function updateScriptTimes() {
        // Held at the end while steps held for the fade up wait to be applied
        const currentTime = Math.min(scriptDuration / 1000, parseInt(scriptTimer / 1000) - firstStepStamp / 1000);
        const remainingTime = Math.max(0, scriptDuration / 1000 - currentTime);
        // if (window.console) console.log("timer/first/duration %d/%d/%d current/remain: %d/%d", scriptTimer, firstStepStamp, scriptDuration, currentTime, remainingTime);
        $('#time-info').text(`${formatTime(currentTime)} / ${formatTime(remainingTime)}`);
    }

    function resumeAtPosition(msecs, ramp_up = true) {
        stopScriptPlaying(false);
        channels.forEach(function (ch) {
            if (script[ch] === undefined)
                return;

            channel_pos[ch] = 0;
            for (let ch_pos = 0; script[ch][ch_pos] !== undefined; ch_pos++) {
                if (window.console)
                    console.log('ch_pos=%d, channel=%s, step=%o, msecs=%d', ch_pos, ch, script[ch][ch_pos], msecs);
                if (script[ch][ch_pos]['stamp'] !== undefined && script[ch][ch_pos]['stamp'] <= msecs)
                    channel_pos[ch] = ch_pos;
                else
                    break;
            }

            // We only want left & right to start with the previous step, the rest should start with the next future step:
            if (ch != 'left' && ch != 'right')
                channel_pos[ch]++;

            if (window.console) {
                try {
                    console.log(
                        'Channel %s at %d.  Position %d, next stamp %d',
                        ch,
                        msecs,
                        channel_pos[ch],
                        script[ch][channel_pos[ch]]['stamp'],
                    );
                } catch (e) {}
            }
        });
        scriptTimer = msecs;
        startScriptPlaying(ramp_up);
    }

    function script_increment_and_run() {
        if (!script) {
            return;
        }
        scriptTimer += scriptInterval;
        if (applysteps) {
            channels.forEach(function (ch) {
                const ch_pos = channel_pos[ch];
                if (
                    script[ch] !== undefined && script[ch][ch_pos] !== undefined &&
                    script[ch][ch_pos]['stamp'] !== undefined && script[ch][ch_pos]['stamp'] <= scriptTimer
                ) {
                    const step = script[ch][ch_pos];
                    channel_pos[ch]++;
                    applyStep(ch, step['message']);
                }
            });
        }
        const percent = Math.min(100, ((scriptTimer - firstStepStamp) / scriptDuration * 100).toFixed(0));
        // The script ends once its steps are all applied: those held for the fade up after
        // Play are applied when it ends, so a script that ends during it waits for them
        if (percent >= 100 && applysteps && !stepsDue()) {
            $('.show-not-playing').show();
            $('.show-playing').hide();
            $('#progressBar').css('width', '0%');
            $('#progressHandle').css('left', '0%');
            // A pain sequence its last step started plays out, and the channel fades
            // after it
            stopScriptPlaying(true, false);
            socket.emit('setFilePlaying', {
                sessId: sessId,
                driverToken: driverToken,
                filePlaying: '',
                fileDriver: '',
                duration: 0,
            });
        } else {
            $('#progressBar').css('width', `${percent}%`);
            $('#progressHandle').css('left', `${percent}%`);
        }
        updateScriptTimes();
    }

    // Whether a channel has a step due that is not applied yet
    function stepsDue() {
        return channels.some(function (ch) {
            const step = script[ch] !== undefined ? script[ch][channel_pos[ch]] : undefined;
            return step !== undefined && step['stamp'] !== undefined && step['stamp'] <= scriptTimer;
        });
    }

    function applyStep(channel, step) {
        if (window.console) console.log('Step %s: %o', channel, step);
        const chmatch = channel.match(/^pain-(left|right)/);
        if (chmatch) {
            executePain(chmatch[1], step);
            step['sessId'] = sessId;
            step['driverToken'] = driverToken;
            emitNow(channel, step);
        } else if (channel == 'bottle' && step['bottleDuration']) {
            const secs = parseInt(step['bottleDuration']) || 0;
            emitNow('triggerBottle', { sessId: sessId, driverToken: driverToken, bottleDuration: secs });
            bottleCountdown(secs);
        } else {
            // These fields may not be in all json files.  If they're not there, set them to their inactive defaults:
            if (step['amType2'] === undefined) step['amType2'] = 'none';
            if (step['tOn'] === undefined) step['tOn'] = 0.1;
            if (step['tOff'] === undefined) step['tOff'] = 0;
            if (step['freqRampRate'] === undefined) step['freqRampRate'] = 0;

            const $channelCol = $(`#${channel}-channel-column`);
            if (step['volume'] !== undefined) $channelCol.find('input[name="volume"]').val(step['volume']);
            if (step['freq'] !== undefined) $channelCol.find('input[name="frequency"]').val(step['freq']);
            if (step['amType'] !== undefined)
                $channelCol.find('select[name="am-type"]').val(step['amType']).selectmenu('refresh');
            if (step['amDepth'] !== undefined) $channelCol.find('input[name="am-depth"]').val(step['amDepth']);
            if (step['amFreq'] !== undefined) $channelCol.find('input[name="am-frequency"]').val(step['amFreq']);
            if (step['amType2'] !== undefined)
                $channelCol.find('select[name="am2-type"]').val(step['amType2']).selectmenu('refresh');
            if (step['amDepth2'] !== undefined) $channelCol.find('input[name="am2-depth"]').val(step['amDepth2']);
            if (step['amFreq2'] !== undefined) $channelCol.find('input[name="am2-frequency"]').val(step['amFreq2']);
            if (step['fmType'] !== undefined)
                $channelCol.find('select[name="fm-type"]').val(step['fmType']).selectmenu('refresh');
            if (step['fmDepth'] !== undefined) $channelCol.find('input[name="fm-depth"]').val(step['fmDepth']);
            if (step['fmFreq'] !== undefined) $channelCol.find('input[name="fm-frequency"]').val(step['fmFreq']);
            if (step['rampTarget'] !== undefined) $channelCol.find('input[name="ramp-target"]').val(step['rampTarget']);
            if (step['rampRate'] !== undefined) $channelCol.find('input[name="ramp-rate"]').val(step['rampRate']);
            if (step['freqRampRate'] !== undefined)
                $channelCol.find('input[name="freq-ramp-rate"]').val(step['freqRampRate']);
            if (step['tOn'] !== undefined) $channelCol.find('input[name="ton"]').val(step['tOn']);
            if (step['tOff'] !== undefined) $channelCol.find('input[name="toff"]').val(step['tOff']);
            if (step['tAtt'] !== undefined) $channelCol.find('input[name="tatt"]').val(step['tAtt']);
            $channelCol.find('.apply-btn').click();
        }
    }

    function setLastBottleTime() {
        const now = new Date();
        let hours = now.getHours();
        let ampm = 'AM';
        if (hours >= 12) ampm = 'PM';
        if (hours >= 13) hours -= 12;
        const timestr = `${hours}:${String(now.getMinutes()).padStart(2, '0')} ${ampm}`;
        $('.lastBottle').text(`Last bottle prompt at: ${timestr}`);
        $('.lastBottleTime').text(timestr);
    }

    // The countdown's one timer: each prompt started its own, so a second prompt during a
    // countdown counted down two seconds every second
    let bottleTimer;

    function bottleCountdown(secs = 0) {
        clearTimeout(bottleTimer);
        if (secs > 0) bottleSecs = secs;
        if (bottleSecs === 0) {
            $('#trigger-bottle-prompt').prop('disabled', false); // re-enable the trigger button
            $('.bottle-countdown, #rider-bottle-countdown').fadeOut(); // hide the blocker and driver's display
            return false;
        }

        setLastBottleTime();

        /* Most of this is positioning the bottle and digits.  I set their
         * opacities to 0.01 and show them to get their width, since you can't get
         * the width of a display:none object, then set the opacity to 1 to show it.
         *
         * The rider display is #rider-bottle-countdown which contains a .bottle-countdown and the
         * driver's display is just a .bottle-countdown because it's much simpler.
         */
        const center_line_px = $(window).width() / 2;
        const bottle_img = $('#rider-bottle-countdown img');
        bottle_img.css('opacity', '0.01');
        $('#rider-bottle-countdown').show(); // the modal background blocker
        const img_width = bottle_img.width();
        bottle_img.css('left', `${center_line_px - img_width / 2}px`).css('opacity', '1');
        $('#trigger-bottle-prompt').prop('disabled', true); // disable the trigger button while we're counting
        $('.bottle-countdown .seconds').text(bottleSecs.toString());
        const rider_seconds_div = $('#rider-bottle-countdown .seconds');
        rider_seconds_div.css('opacity', '0.01');
        $('.bottle-countdown').css('display', 'inline-block');
        rider_seconds_div.css('left', `${center_line_px - (rider_seconds_div.width() / 2)}px`).css('opacity', '1');
        $('.bottle-countdown').fadeOut(800);
        bottleTimer = setTimeout(function () {
            if (bottleSecs > 0) {
                bottleSecs--;
                bottleCountdown();
            }
        }, 1000);
    }

    function highlightDriveInfo(durationSecs) {
        const $driveInfo = $('#drive-info');
        $driveInfo.addClass('bottle-highlight');
        setTimeout(function () {
            $driveInfo.removeClass('bottle-highlight');
        }, durationSecs * 1000);
    }

    function scheduleAutoBottle() {
        clearAutoBottle();
        const intensity = $('#auto-bottle-intensity').val();
        if (
            intensity === 'off' || typeof autoBottleConfig === 'undefined' ||
            !autoBottleConfig || !autoBottleConfig[intensity]
        ) {
            $('#auto-bottle-status').text('');
            return;
        }

        const range = autoBottleConfig[intensity];
        const minSecs = range[0];
        const maxSecs = range[1];
        const delaySecs = Math.floor(Math.random() * (maxSecs - minSecs + 1)) + minSecs;
        autoBottleNextFireTime = Date.now() + delaySecs * 1000;

        autoBottleTimerId = setTimeout(function () {
            const secs = parseInt($('#bottle-duration').val()) || 5;
            emitNow('triggerBottle', { sessId: sessId, driverToken: driverToken, bottleDuration: secs });
            bottleCountdown(secs);
            highlightDriveInfo(secs);

            // Schedule the next one after the countdown finishes
            autoBottleTimerId = null;
            autoBottleNextFireTime = null;
            if (autoBottleStatusTimerId) {
                clearInterval(autoBottleStatusTimerId);
                autoBottleStatusTimerId = null;
            }
            $('#auto-bottle-status').text('');
            const countdownMs = secs * 1000 + 500;
            setTimeout(function () {
                if ($('#auto-bottle-intensity').val() !== 'off') {
                    scheduleAutoBottle();
                }
            }, countdownMs);
        }, delaySecs * 1000);

        updateAutoBottleStatus();
        autoBottleStatusTimerId = setInterval(updateAutoBottleStatus, 15000);
    }

    function clearAutoBottle() {
        if (autoBottleTimerId) {
            clearTimeout(autoBottleTimerId);
            autoBottleTimerId = null;
        }
        if (autoBottleStatusTimerId) {
            clearInterval(autoBottleStatusTimerId);
            autoBottleStatusTimerId = null;
        }
        autoBottleNextFireTime = null;
        $('#auto-bottle-status').text('');
    }

    function updateAutoBottleStatus() {
        if (!autoBottleNextFireTime) {
            $('#auto-bottle-status').text('');
            return;
        }
        const remainingSecs = Math.max(0, Math.round((autoBottleNextFireTime - Date.now()) / 1000));
        const mins = Math.floor(remainingSecs / 60);
        if (mins > 0) {
            $('#auto-bottle-status').text('(next in ~' + mins + 'm)');
        } else {
            $('#auto-bottle-status').text('(next in <1m)');
        }
    }

    function initSaveLoadScript() {
        initLoadScriptOnly();

        $('#clear-steps').on('click', function () {
            if (confirm('Clear Steps - Are you sure?'))
                socket.emit('clearSessionMessages', { sessId: sessId, driverToken: driverToken });
        });

        $('#save-session-messages').on('click', function () {
            socket.emit('getSessionMessages', { sessId: sessId, driverToken: driverToken });
        });
        $('#save-session-messages').show();

        socket.on('connect_error', function (msg) {
            if (window.console) console.log('socket connect error: %o', msg);
        });

        socket.on('sessionMessages', function (msg) {
            if (window.File && window.FileReader && window.FileList && window.Blob) {
                let element = document.createElement('a');
                element.setAttribute('href', 'data:application/json;charset=utf-8,' + encodeURIComponent(msg));
                element.setAttribute('download', `${sessId}.json`);
                element.style.display = 'none';
                document.body.appendChild(element);
                element.click();
                document.body.removeChild(element);
            } else {
                $('#messages-target').text(msg);
                $('#status-message').append('<p>The File APIs are not fully supported by your browser.</p>');
            }
        });
    }

    function transient_message(msg) {
        const tidx = transient_idx++;
        // As text: messages can carry a loaded file's comments, which must not run as HTML
        $('#status-message').append($(`<p class="transient" id="transient${tidx}"></p>`).text(msg));
        setTimeout(function () {
            $(`#transient${tidx}`).slideUp(1000, function () {
                $(this).remove();
            });
        }, 5000);
    }

    function initLoadScriptOnly() {
        $('.save-load-bar').show();

        $('#cancel-script').on('click', function () {
            try {
                stopScriptPlaying();
                script = {};
                $('.show-not-playing').show();
                $('.show-playing').hide();
                transient_message('Cancelled script');
                socket.emit('setFilePlaying', {
                    sessId: sessId,
                    driverToken: driverToken,
                    filePlaying: '',
                    fileDriver: '',
                    duration: 0,
                });
            } catch (e) {
                if (window.console) console.log('Error cancelling script: %o', e);
                $('#status-message').append(`<p>Error cancelling script</p>`);
            }
        });

        $('#load-file-picker').change(function () {
            if (this.files && this.files[0]) {
                const filename = this.files[0].name;
                let filetype = 'electron';
                if (feature_promode && filename.match(/\.(SmrtStm4|ss4)$/)) {
                    filetype = 'ss4';
                }
                window.scriptFiletype = filetype;
                const reader = new FileReader();
                reader.onload = function (e) {
                    try {
                        // Each file states its own version, or has none and is a version 1
                        // file; a version left over from the previous file must not count
                        scriptVersion = 0;
                        switch (filetype) {
                            case 'ss4':
                                script = convertSS4ToElectron(e.target.result);
                                $('.promode').slideDown(); // Ensure SS4 controls are visible, but don't update user's promode setting
                                break;
                            case 'electron':
                                script = JSON.parse(e.target.result);
                                break;
                            default:
                                throw 'Invalid file type';
                        }

                        let fileDriver = '';
                        if (script['meta']) {
                            if (script['meta']['version']) {
                                scriptVersion = parseInt(script['meta']['version']) || 1;
                            }
                            if (script['meta']['driverName']) {
                                fileDriver = script['meta']['driverName'].replace(/[^A-Za-z0-9' !@.\^\&\-]/g, '');
                                transient_message(`Loaded file is by driver "${fileDriver}"`);
                            }
                            if (script['meta']['driverComments']) {
                                transient_message(`File comments: ${script['meta']['driverComments'].slice(0, 100)}`);
                            }
                            delete script['meta'];
                        }

                        // Upgrade script version
                        if (scriptVersion > 2) {
                            $('#status-message').append(`<p>Cannot load version ${scriptVersion} script.</p>`);
                            return false;
                        } else if (scriptVersion < 2) {
                            channels.forEach(function (ch) {
                                if (
                                    script[ch] !== undefined && script[ch][0] !== undefined &&
                                    script[ch][0]['stamp'] !== undefined
                                ) {
                                    let channelSum = 0;
                                    for (var j = 0; j < script[ch].length; j++) {
                                        channelSum += script[ch][j]['stamp'];
                                        script[ch][j]['stamp'] = channelSum;
                                    }
                                }
                            });
                            scriptVersion = 2;
                        }

                        let scriptUsesPromode = false;
                        try {
                            channels.forEach(function (ch) {
                                if (
                                    script[ch] !== undefined && script[ch][0] !== undefined &&
                                    script[ch][0]['stamp'] !== undefined
                                ) {
                                    script[ch].forEach(function (step) {
                                        const msg = step['message'];
                                        if (
                                            (msg['amType2'] !== undefined && msg['amType2'] != 'none') ||
                                            ((msg['tOn'] !== undefined && msg['tOn'] > 0) &&
                                                (msg['tOff'] !== undefined && msg['tOff'] > 0) &&
                                                (msg['tAtt'] !== undefined && msg['tAtt'] > 0))
                                        ) {
                                            scriptUsesPromode = true;
                                        }
                                    });
                                }
                            });
                        } catch (e) {
                            if (window.console) console.log('Parse error: %o', e);
                            $('#status-message').append(`<p>Error parsing script file</p>`);
                        }
                        togglePromode(scriptUsesPromode);

                        // Set the script time to 1000ms prior to the first action, otherwise the thing could sit there for minutes after loading before
                        // anything happens.
                        try {
                            let firstStep = Number.MAX_SAFE_INTEGER;
                            let lastStep = 0;
                            channels.forEach(function (ch) {
                                if (
                                    script[ch] !== undefined && script[ch][0] !== undefined &&
                                    script[ch][0]['stamp'] !== undefined
                                ) {
                                    script[ch].forEach(function (step) {
                                        if (step['stamp'] < firstStep) {
                                            firstStep = step['stamp'];
                                        }
                                        if (step['stamp'] > lastStep) {
                                            lastStep = step['stamp'];
                                        }
                                    });
                                }
                            });
                            if (firstStep > 1000) {
                                scriptTimer = firstStep - 1000;
                            } else {
                                scriptTimer = 0;
                            }
                            firstStepStamp = scriptTimer;
                            scriptDuration = lastStep;
                            if (window.console)
                                console.log('firstStepStamp=%d, scriptDuration=%d', firstStepStamp, scriptDuration);
                        } catch (e) {
                            if (window.console) console.log('Failed to adjust first step start times: %o', e);
                        }

                        socket.emit('setFilePlaying', {
                            sessId: sessId,
                            driverToken: driverToken,
                            filePlaying: filename,
                            fileDriver: fileDriver,
                            duration: scriptDuration,
                        });
                        $('.show-not-playing').hide();
                        $('.show-playing').show();
                        resetChannelPositions();
                        startScriptPlaying(false);
                    } catch (e) {
                        if (window.console) console.log('Parse error: %o', e);
                        $('#status-message').append(`<p>Error parsing script file</p>`);
                    }
                };
                reader.readAsText(this.files[0]);
            }
        });

        $('#playPauseButton').on('click', function () {
            if (window.script_player_interval !== undefined) { // is playing
                stopScriptPlaying();
            } else {
                startScriptPlaying();
            }
        });

        $('#progressHandle').on('mousedown', function () {
            position_dragging = true;
            stopScriptPlaying(false);
        });

        $(document).on('mousemove', function (e) {
            if (!position_dragging) return;

            const containerRect = $('.progress-container')[0].getBoundingClientRect();
            let newX = e.clientX - containerRect.left;
            newX = Math.max(0, Math.min(newX, containerRect.width)); // Clamp within container

            const percent = (newX / containerRect.width) * 100;
            $('#progressBar').css('width', `${percent}%`);
            $('#progressHandle').css('left', `${percent}%`);

            // Update time display while dragging
            if (!isNaN(scriptDuration)) {
                scriptTimer = (newX / containerRect.width) * scriptDuration;
                updateScriptTimes();
            }
        });

        $(document).on('mouseup', function () {
            if (!position_dragging) return;
            position_dragging = false;
            resumeAtPosition(scriptTimer);
        });
    }


    ['left', 'right'].forEach(function (channel) {
        socket.on(channel, function (msg) {
            if (window.console)
                console.log(
                    'UPD %s, %s, %o, %o, %o, %o',
                    channel,
                    mode,
                    authorizedPlaying,
                    msg,
                    msg.volume,
                    msg['volume'],
                );
            if (!authorizedPlaying && mode == 'play') return;

            const $channelCol = $(`#${channel}-channel-column`);
            // if (window.console) console.log("SET %s volume=%o, clamped to %o", channelSel, msg.volume, clamp(msg.volume, 0, 100));
            // NOTE: If you change any of these ranges, also change it in applyChanges in public/js/player/channels.js
            $channelCol.find('input[name="volume"]').val(clamp(msg.volume, 0, 100));
            $channelCol.find('input[name="frequency"]').val(clamp(msg.freq, 10, 3000));
            $channelCol.find('select[name="am-type"]').val(msg.amType).selectmenu('refresh');
            $channelCol.find('input[name="am-depth"]').val(clamp(msg.amDepth, 0, 100));
            $channelCol.find('input[name="am-frequency"]').val(clamp(msg.amFreq, 0, 100));
            $channelCol.find('select[name="am2-type"]').val(msg.amType2).selectmenu('refresh');
            $channelCol.find('input[name="am2-depth"]').val(clamp(msg.amDepth2, 0, 100));
            $channelCol.find('input[name="am2-frequency"]').val(clamp(msg.amFreq2, 0, 100));
            $channelCol.find('select[name="fm-type"]').val(msg.fmType).selectmenu('refresh');
            $channelCol.find('input[name="fm-depth"]').val(clamp(msg.fmDepth, 0, 1000));
            $channelCol.find('input[name="fm-frequency"]').val(clamp(msg.fmFreq, 0, 100));
            $channelCol.find('input[name="ramp-rate"]').val(clamp(msg.rampRate, 0, 10));
            $channelCol.find('input[name="ramp-target"]').val(clamp(msg.rampTarget, 0, 100));
            $channelCol.find('input[name="freq-ramp-rate"]').val(clamp(msg.freqRampRate, -10, 10));
            $channelCol.find('input[name="ton"]').val(clamp(msg.tOn, 0, 60));
            const ton_current = parseFloat($channelCol.find('input[name="ton"]').val());
            $channelCol.find('input[name="toff"]').val(clamp(msg.tOff, 0, 60));
            $channelCol.find('input[name="tatt"]').val(clamp(msg.tAtt, 0, ton_current));
            channelPlaying[channel] = !!msg.active;
            if (msg.active) {
                applyChanges(channel);
            } else {
                stopChannel(channel);
            }
        });
    });


    if (mode == 'play') {
        if (sessId == 'solo') {
            initLoadScriptOnly();
            return;
        }

        // How long a rider plays on without the server, through a network blip, before
        // both channels are stopped: the driver can no longer change or stop them.
        const LINK_LOST_STOP_MS = 10000;
        let linkLostTimer = null;
        let stoppedForLostLink = false;
        let connectedBefore = false;
        let currentEmoji = null;

        socket.on('disconnect', function (reason) {
            if (window.console) console.log('Disconnected (%s), reconnecting...', reason);
            clearTimeout(linkLostTimer);
            // The idle timeout disconnects on purpose, and nothing reconnects until the
            // rider returns: stop at once
            const wait = reason === 'io client disconnect' ? 0 : LINK_LOST_STOP_MS;
            linkLostTimer = setTimeout(stopForLostLink, wait);
        });

        function stopForLostLink() {
            linkLostTimer = null;
            if (!authorizedPlaying) return;
            stopChannel('left');
            stopChannel('right');
            stoppedForLostLink = true;
            $('#status-message').html(
                '<p>Lost the connection to the session, so the audio is stopped. It follows the driver again once reconnected.</p>',
            );
        }

        // socket.io 4 fires connect on every reconnect; it has no reconnect event on the
        // socket. Join again, and catch up with the driver: a change or a STOP sent while
        // this page was offline never reached it.
        socket.on('connect', function () {
            clearTimeout(linkLostTimer);
            linkLostTimer = null;
            if (connectedBefore) {
                if (window.console) console.log('Reconnected, re-registering with session...');
                socket.emit('registerRider', { sessId: sessId });
                if (authorizedPlaying) socket.emit('requestLast', { sessId: sessId });
                $(window).trigger('traffic-light');
                if (currentEmoji) socket.emit('emojiResponse', { sessId: sessId, emoji: currentEmoji });
                if (stoppedForLostLink && authorizedPlaying) {
                    $('#status-message').html('<p>Reconnected: following the driver again.</p>');
                }
            }
            stoppedForLostLink = false;
            connectedBefore = true;
        });

        // let the server know we want to join this session and display an error
        // message if it fails
        $('#status-message').html(
            '<p>Joined session with Session ID ' + sessId + '. To start riding, click the button below.</p>',
        );
        socket.emit('registerRider', { sessId: sessId });
        // Turned away on joining, or on joining again after a reconnect: the session has
        // ended meanwhile. A rider who was riding is stopped, since nothing can change or
        // stop their channels any more; they played on, for good.
        socket.on('riderRejected', function () {
            $('#initialize-audio').hide();
            if (authorizedPlaying) {
                authorizedPlaying = false;
                stopChannel('left');
                stopChannel('right');
                $('#rider-stop').hide();
                $('#status-message').html('<p>Session ' + sessId + ' has ended, so the audio is stopped.</p>');
                return;
            }
            $('#status-message').html('<p>Could not join session ' + sessId + '. Please check the Session ID.</p>');
        });

        $('#initialize-audio').show();
        $('#initialize-audio a').click(function () {
            authorizedPlaying = true;
            socket.emit('requestLast', { sessId: sessId });
            $('#initialize-audio').hide();
            $('#rider-stop').show();
            $('#status-message').html('<p>Have a good ride!</p>');
            return false;
        });

        // A rider's own stop, by button or Escape: both channels fall silent, and so does
        // any device following them, and the driver's changes are ignored until the rider
        // starts again, from wherever the driver is then. Riders have no channel STOP
        // buttons, since those send to the whole session, so Escape stopped only devices.
        function stopRiding() {
            if (!authorizedPlaying) return;
            authorizedPlaying = false;
            stopChannel('left');
            stopChannel('right');
            $('#rider-stop').hide();
            $('#initialize-audio a').text('Audio stopped. Click here to ride again');
            $('#initialize-audio').show();
            $('#status-message').html(
                "<p>You stopped the audio. The driver's changes are ignored until you start again.</p>",
            );
        }

        $('#rider-stop button').on('click', stopRiding);
        document.addEventListener('keyup', function (e) {
            if (e.key === 'Escape') stopRiding();
        });

        $('#ride-info').show();

        // show traffic light / emoji response container
        if (!sessId.match(/^AUTO\d+/))
            $('#response-items').show();

        // event listeners for traffic light system
        if (typeof feature_trafficLight !== 'undefined' && feature_trafficLight) {
            $(window).on('traffic-light', function () {
                const data = {
                    sessId: sessId,
                    color: $('#traffic-light button.active').data('traffic-light'),
                };
                socket.emit('trafficLight', data);
                return false;
            });
        }

        // emoji response system
        $(window).on('emoji-response', function (e, emoji) {
            currentEmoji = emoji || null;
            socket.emit('emojiResponse', { sessId: sessId, emoji: emoji });
        });

        function initialize_cam_url_warning_dismissal() {
            $('#cam-url .cam-url-link a').on('click', function () {
                $('#cam-url .cam-url-warning').slideUp();
            });
        }

        socket.on('driverLost', function () {
            const driveUrl = document.location.href.replace('/play/', '/drive/');
            $('#status-message').html(
                '<p><b>The driver has left.</b>  Give this url to someone else and they can become the driver:<br/><b></b></p>',
            );
            $('#status-message b:last').text(driveUrl);
        });

        socket.on('driverGained', function () {
            $(window).trigger('traffic-light');
            $('#status-message').html('<p>A new driver has arrived!</p>');
        });

        socket.on('driverReturned', function () {
            $(window).trigger('traffic-light');
            if ($('#status-message').text().match(/driver has left/)) {
                $('#status-message').html('<p>Your driver has returned!</p>');
            }
        });

        // receive pain events
        ['pain-left', 'pain-right'].forEach(function (channel) {
            socket.on(channel, function (msg) {
                if (window.console) console.log('PAIN %o, %o', channel, msg);
                if (!authorizedPlaying) return;
                const channelName = channel == 'pain-left' ? 'left' : 'right';
                executePain(channelName, msg);
            });
        });

        socket.on('bottle', function (msg) {
            if (!authorizedPlaying) return;
            if (!msg || !msg.bottleDuration || isNaN(parseInt(msg.bottleDuration))) return;
            bottleCountdown(parseInt(msg.bottleDuration));
        });

        // This is the rider updateFlags.  There is another for drivers
        socket.on('updateFlags', function (msg) {
            if (msg['blindfoldRiders']) {
                $('#controls').slideUp();
                $('#file-playing-blindfold').hide();
                $('#nocontrols').fadeIn();
            } else if (msg['blindfoldRiders'] == false) {
                $('#nocontrols').fadeOut();
                $('#file-playing-blindfold').show();
                $('#controls').slideDown();
            }

            if (msg['proMode'] !== undefined) {
                if (msg['proMode'])
                    $('.promode').slideDown();
                else
                    $('.promode').slideUp();
            }

            const name = (msg['driverName'] || 'Anonymous').replace(/[^A-Za-z0-9' !@.\^\&\-]/g, '');
            $('#driver-nametag .nametag').text(name);

            if (msg['camUrl']) {
                if (!camUrlList || camUrlList.length == 0) {
                    const $camLink = $('<a target="_blank"></a>');
                    $camLink.attr('href', msg['camUrl']);
                    $camLink.text(msg['camUrl']);
                    $('#cam-url .cam-url-link').empty().append($camLink);
                    initialize_cam_url_warning_dismissal();
                    $('#cam-url .cam-url-warning').show();
                } else {
                    const camlistItem = camUrlList.filter((item) => item.name == msg['camUrl'])[0];
                    if (camlistItem !== undefined) {
                        if (camlistItem['url'] === undefined && camlistItem['message'] !== undefined) {
                            $('#cam-url .cam-url-link').text(camlistItem['message']);
                        } else {
                            const $camListLink = $('<a target="_blank"></a>');
                            $camListLink.attr('href', camlistItem['url']);
                            $camListLink.text(camlistItem['name']);
                            $('#cam-url .cam-url-link').empty().append($camListLink);
                        }
                    }
                }
                $('#cam-url').fadeIn();
            } else {
                $('#cam-url').fadeOut();
            }

            if (msg['filePlaying']) {
                $('#file-playing .file-playing-info').text(msg['filePlaying']);
                $('#file-playing .file-driver-info').text(`by ${msg['fileDriver'] || 'Unknown'}`);
                $('#file-playing').fadeIn();
            } else {
                $('#file-playing').fadeOut();
            }

            if (msg['driverComments']) {
                $('#comments .message').text(msg['driverComments']);
                $('#comments').fadeIn();
            } else {
                $('#comments').fadeOut();
            }
        });

        initialize_cam_url_warning_dismissal();
        $('button.apply-btn').remove();
        $('button.pain-btn').remove();
        $('button.stop-btn').remove();
        $('#drive-info').remove();
        $('#promode-toggler').remove();
    } else {
        // ---DRIVER---
        // The Pro Mode fields play as they say only with Pro Mode on (promode.js)
        window.drivesProFields = true;
        $('#status-message').html('<p>Attempting to register as driver of Session ID ' + sessId + '.</p>');
        // Each session's driver token is kept under its own key, for a driver who reloads
        // the page to get the session back. There was one slot for all sessions, so a
        // second driver tab overwrote the first's: opening it lost the first's token.
        // A token in the old slot for this session is carried over.
        const tokenKey = 'driverToken:' + sessId;
        if (localStorage.sessId === sessId && localStorage.storedToken && !localStorage.getItem(tokenKey)) {
            localStorage.setItem(tokenKey, localStorage.storedToken);
        }
        if (window.console)
            console.log(
                'Attempting to register as driver of %s, with a stored token: %s',
                sessId,
                !!localStorage.getItem(tokenKey),
            );
        socket.emit('registerDriver', { sessId: sessId, driverToken: localStorage.getItem(tokenKey) || undefined });

        // The server sends a driverToken on every registration, the first and each one after
        // a reconnect. The listeners and the timer below are set up on the first only:
        // setting them up again would double each of them on every reconnect.
        let driverSetUp = false;

        socket.on('driverToken', function (msg) {
            driverToken = msg;
            localStorage.setItem(tokenKey, driverToken);
            const link = ('' + window.location).replace('/drive/', '/play/');
            const line1 = 'Registered successfully on the network! Driving session with Session ID ' + sessId + '.';
            const line2 = 'Send the following link to the people you want to drive:<br>' + '<strong>' + link +
                '</strong>';
            $('#status-message').html('<p>' + line1 + '<br>' + line2 + '</p>');

            // initialize box that displays how many riders are connected
            $('#drive-info').show();
            socket.emit('getRiderCount', { sessId: sessId, driverToken: driverToken });

            // Registered again after a reconnect: what this page shows is the driver's
            // latest, changes made while offline included, so riders are sent that. On the
            // first registration the page takes the session's last settings instead, for a
            // driver who reloaded it.
            if (driverSetUp) {
                $(window).trigger('resend-left');
                $(window).trigger('resend-right');
                return;
            }
            socket.emit('requestLast', { sessId: sessId });
            driverSetUp = true;

            $('#public-session').on('change', function (e) {
                const new_state = $(e.currentTarget).is(':checked');
                socket.emit('setPublicSession', { sessId: sessId, driverToken: driverToken, publicSession: new_state });
            });

            $('#blindfold-riders').on('change', function (e) {
                const new_state = $(e.currentTarget).is(':checked');
                socket.emit('setBlindfoldRiders', {
                    sessId: sessId,
                    driverToken: driverToken,
                    blindfoldRiders: new_state,
                });
            });

            $(document).on('promode-off', function () {
                socket.emit('setPromode', { sessId: sessId, driverToken: driverToken, proMode: false });
            });
            $(document).on('promode-on', function () {
                socket.emit('setPromode', { sessId: sessId, driverToken: driverToken, proMode: true });
            });

            $('.set-settings').on('click', function () {
                const name = $('#driver-name').val().replace(/[^A-Za-z0-9' !@.\^\&\-]/g, '');
                const comments = $('#driver-comments').val().slice(0, 100);
                const url = $('#driver-cam-url').val();
                if (camUrlList.length == 0) {
                    if (url && !url.match(/^https?:\/\//i)) {
                        $('#status-message').append('<p>Invalid Cam URL.  Has to be an HTTP/HTTPS URL.</p>');
                        return false;
                    }
                } else {
                    if (camUrlList.map((item) => item.name).filter((name) => name === url)[0] === undefined) {
                        $('#status-message').append('<p>Invalid Cam Selection.  Item not in list</p>');
                        return false;
                    }
                }
                socket.emit('setSettings', {
                    sessId: sessId,
                    driverToken: driverToken,
                    driverName: name,
                    camUrl: url,
                    driverComments: comments,
                });
            });

            $('#bottle-duration').on('input', function () {
                $('#bottle-duration-val').text($('#bottle-duration').val());
            });

            $('#trigger-bottle-prompt').on('click', function () {
                const secs = parseInt($('#bottle-duration').val()) || 0;
                emitNow('triggerBottle', { sessId: sessId, driverToken: driverToken, bottleDuration: secs });
                bottleCountdown(secs);
                highlightDriveInfo(secs);
                // Reset auto-bottle timer so we don't get back-to-back bottles
                if ($('#auto-bottle-intensity').length && $('#auto-bottle-intensity').val() !== 'off') {
                    clearAutoBottle();
                    const countdownMs = secs * 1000 + 500;
                    setTimeout(function () {
                        if ($('#auto-bottle-intensity').val() !== 'off') {
                            scheduleAutoBottle();
                        }
                    }, countdownMs);
                }
            });

            $('#auto-bottle-intensity').on('change', function () {
                scheduleAutoBottle();
            });

            $('#rider-bottle-countdown-container').hide();

            socket.on('disconnect', function (reason) {
                if (window.console) console.log('Disconnected (%s), reconnecting...', reason);
            });

            // socket.io 4 fires connect on every reconnect. Register again as the driver of
            // this tab's session with this tab's token. It used the session and token in
            // localStorage, which are whichever driver tab registered last: a blip in one
            // tab took over another tab's session, and its own changes went nowhere.
            // resume: the server sends this page none of the session's last settings, which
            // would undo what the driver changed while offline.
            socket.on('connect', function () {
                if (window.console) console.log('Reconnected, registering again as driver');
                socket.emit('registerDriver', { sessId: sessId, driverToken: driverToken, resume: true });
            });

            // This is the driver updateFlags, there is another for riders
            socket.on('updateFlags', function (msg) {
                $('#blindfold-riders').prop('checked', msg['blindfoldRiders'] ? true : false);
                $('#public-session').prop('checked', msg['publicSession'] ? true : false);
                $('#driver-name').val(msg['driverName']);
                $('#driver-cam-url').val(msg['camUrl']);
                $('#driver-comments').val(msg['driverComments']);
                if (msg['proMode'] !== undefined) {
                    if (msg['proMode'])
                        $('.promode').slideDown();
                    else
                        $('.promode').slideUp();
                }
            });

            // update the rider count every 5 seconds
            setInterval(function () {
                // Not queued while offline, where these piled up and went out at once
                if (socket.connected) socket.emit('getRiderCount', { sessId: sessId, driverToken: driverToken });
            }, 5000);

            socket.on('riderCount', function (msg) {
                // render traffic light bars, based on the status of the riders
                if (typeof feature_trafficLight !== 'undefined' && feature_trafficLight) {
                    const total = msg.total;
                    const bars = [
                        { colorClass: 'red', value: msg.R },
                        { colorClass: 'yellow', value: msg.Y },
                        { colorClass: 'green', value: msg.G },
                        { colorClass: 'none', value: msg.N },
                    ];

                    bars.forEach(function (bar) {
                        const element = document.querySelector(`.traffic-bar.${bar.colorClass}`);
                        if (element) element.style.width = `${total === 0 ? 0 : (bar.value / total) * 100}%`;
                    });
                }

                // update the rider count on the page
                $('#rider-count-number').text(msg.total);

                // render emoji responses if present
                if (typeof feature_emojiResponses !== 'undefined' && feature_emojiResponses && msg.emojis) {
                    const row = document.getElementById('emoji-responses-row');
                    if (row) {
                        row.innerHTML = '';
                        msg.emojis.sort().forEach(function (emoji) {
                            const span = document.createElement('span');
                            span.className = 'emoji-response';
                            span.textContent = emoji;
                            row.appendChild(span);
                        });

                        // shrink font if needed to fit on one row
                        const count = msg.emojis.length;
                        if (count > 0) {
                            const containerWidth = (row.parentElement || row).offsetWidth;
                            const emWidth = containerWidth / count / 16; // approximate em per emoji
                            if (emWidth < 1.6) {
                                const size = Math.max(0.8, containerWidth / (count * 16 * 1.6));
                                row.style.fontSize = size + 'em';
                            } else {
                                row.style.fontSize = '1.2em';
                            }
                        }
                    }
                }
            });

            initSaveLoadScript();
            socket.on('sessionMessagesCleared', function () {
                transient_message('Steps Cleared');
            });
        });

        // Why the server refused: a server from before the reason says nothing, and meant
        // someone else was driving
        socket.on('driverRejected', function (msg) {
            const reasons = {
                invalid: 'This session ID cannot be driven. Please create a new session.',
                sessionLimit:
                    'Too many new sessions were started from your address in the last hour. Please try again later, or drive one you already started.',
                driven: 'Someone else is already driving this session. Please create a new one.',
            };
            const reason = reasons[msg && msg.reason] || reasons.driven;
            $('#status-message').append(
                $('<p>').text(reason).append('<br>Any changes you make will NOT be sent to riders.'),
            );
        });

        // set listeners to send events to the server
        // Each channel's settings as this page last sent them, or meant to while offline,
        // its volume and frequency moved along by its ramps
        const lastSent = {};
        ['left', 'right'].forEach(function (channel) {
            const $channelCol = $(`#${channel}-channel-column`);

            // helper function to assemble the data we want to send to the server,
            // including all signal generation parameters
            const getDataToSend = function () {
                return {
                    sessId: sessId,
                    driverToken: driverToken,
                    active: true,
                    volume: parseFloat($channelCol.find('input[name="volume"]').val()),
                    freq: parseFloat($channelCol.find('input[name="frequency"]').val()),
                    amType: $channelCol.find('select[name="am-type"]').val(),
                    amDepth: parseFloat($channelCol.find('input[name="am-depth"]').val()),
                    amFreq: parseFloat($channelCol.find('input[name="am-frequency"]').val()),
                    amType2: proModeField('am2-type', $channelCol.find('select[name="am2-type"]').val()),
                    amDepth2: parseFloat($channelCol.find('input[name="am2-depth"]').val()),
                    amFreq2: parseFloat($channelCol.find('input[name="am2-frequency"]').val()),
                    fmType: $channelCol.find('select[name="fm-type"]').val(),
                    fmDepth: parseFloat($channelCol.find('input[name="fm-depth"]').val()),
                    fmFreq: parseFloat($channelCol.find('input[name="fm-frequency"]').val()),
                    rampTarget: parseFloat($channelCol.find('input[name="ramp-target"]').val()),
                    rampRate: parseFloat($channelCol.find('input[name="ramp-rate"]').val()),
                    freqRampRate: parseFloat($channelCol.find('input[name="freq-ramp-rate"]').val()),
                    tOn: parseFloat(proModeField('ton', $channelCol.find('input[name="ton"]').val())),
                    tOff: parseFloat(proModeField('toff', $channelCol.find('input[name="toff"]').val())),
                    tAtt: parseFloat(proModeField('tatt', $channelCol.find('input[name="tatt"]').val())),
                };
            };

            // helper function to assemble the pain function data to send it to the server
            const getPainDataToSend = function () {
                return {
                    sessId: sessId,
                    driverToken: driverToken,
                    volume: 0.01 * parseFloat($('input[name="pain-volume"]').val()),
                    frequency: parseFloat($('input[name="pain-frequency"]').val()),
                    shockDuration: parseFloat($('input[name="pain-duration"]').val()),
                    timeBetweenShocks: parseFloat($('input[name="pain-time-between"]').val()),
                    numberOfShocks: parseInt($('input[name="pain-number"]').val()),
                };
            };

            // register event listeners for applying changes, stopping a channel and using
            // the pain tool (total 6 events, 3 per channel)
            const channelNotSent = 'riders get these settings once it is back';
            $(window).on('applied-' + channel, function () {
                const data = getDataToSend();
                data.active = true;
                lastSent[channel] = data;
                emitNow(channel, data, channelNotSent);
                return false;
            });

            $(window).on('stopped-' + channel, function () {
                const data = getDataToSend();
                data.active = false;
                lastSent[channel] = data;
                emitNow(channel, data, channelNotSent);
                return false;
            });

            // A ramp's progress, so a resend starts riders where the driver's ramp is
            $(window).on('ramped-' + channel, function (e, values) {
                if (lastSent[channel]) Object.assign(lastSent[channel], values);
            });

            // The channel as this page last sent it, with its ramps' progress, after a
            // reconnect: the fields may hold changes the driver has not applied, which
            // riders must not get. A channel this page has sent nothing for keeps what the
            // server has.
            $(window).on('resend-' + channel, function () {
                if (!lastSent[channel]) return false;
                const data = { ...lastSent[channel], active: channelPlaying[channel] };
                emitNow(channel, data, channelNotSent);
                return false;
            });

            $(window).on('pain-' + channel, function () {
                const data = getPainDataToSend();
                emitNow('pain-' + channel, data);
                return false;
            });
        });
    }
});
