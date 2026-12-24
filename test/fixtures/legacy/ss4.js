/*
 * SmartStim 4 session files (.SmrtStm4, .ss4), converted to a script this player plays.
 * The playlist driver on the server has its own copy, for the files it plays.
 *
 * Compatibility Note:
 *   This does not support the SineSquare modulation types because
 *   in the > 1000 SmrtStim4 files I have, not one uses them.
 *
 *   It also doesn't support ramping on all settings like SmartStim
 *   did, mostly because the extra controls in the UI are way too
 *   much.  I could add and hide them like with the freq-ramp which
 *   I did add, but there hasn't been enough demand to get me to
 *   do it yet.
 */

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
    const out = {};
    Object.keys(ss4TagMap).forEach((key) => {
        let val = getSubtrackValue(step, ss4TagMap[key]);
        if (val === undefined) {
            return;
        }

        /* ss4 expresses volume as 0-1 and ramp rate accordingly */
        if (key === 'volume' || key === 'rampRate') {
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

// ---------------------------------------------------------------------------

/** A SmartStim 4 file's XML as a version 2 script, one second between its tracks */
export function convertSS4ToElectron(xmlstring) {
    const parser = new DOMParser();
    const xml = parser.parseFromString(xmlstring, 'text/xml');
    const out = { meta: { version: 2 }, left: [], right: [] };
    let scriptTime = 0;

    const session = xml.getElementsByTagName('Session')[0];
    if (session !== undefined) {
        out['meta']['driverName'] = session.getAttribute('Creator');
        out['meta']['driverComments'] = `${session.getAttribute('Name')} ${session.getAttribute('Description')}`;
    }

    const tracks = xml.getElementsByTagName('Track');
    Array.from(tracks).forEach((track) => {
        const trackTime = parseFloat(track.getAttribute('Time').replace(/,/g, '.')) * 1000;
        if (isNaN(trackTime)) return;
        const subtracks = track.getElementsByTagName('Subtrack');
        const left = subtracks[0];
        const leftstep = convertSS4Step(left);
        if (Object.keys(leftstep).length > 0) {
            out['left'].push({ stamp: scriptTime, message: leftstep });
        }

        const right = subtracks[1];
        const rightstep = convertSS4Step(right);
        if (Object.keys(rightstep).length > 0) {
            out['right'].push({ stamp: scriptTime, message: rightstep });
        }

        scriptTime += trackTime + 1000;
    });

    return out;
}
