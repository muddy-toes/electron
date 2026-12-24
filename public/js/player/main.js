/*
 * The player page: the driver's (/player/drive/<session>) and a rider's
 * (/player/play/<session>), or a rider's on their own (/player/play/solo). It joins the
 * session over the socket and wires the page to it, once the page is ready.
 */

import { initCopyButtons } from '../copy-buttons.js';
import { initFolds } from '../folds.js';
import { initPromodeToggler } from '../pro-mode.js';
import { initTrafficLight } from '../traffic-light.js';
import { followChannelUpdates } from './channel-updates.js';
import { AutoBottle, BottleCountdown } from './bottle.js';
import * as channels from './channels.js';
import { Driver } from './driver.js';
import { liveMode } from './live-mode.js';
import { initPhoneLayout } from './phone-layout.js';
import { Rider } from './rider.js';
import { ScriptPlayer } from './script-player.js';
import { Session } from './session.js';
import { initVisualizationTabs } from './sketch.js';

$(() => {
    initVisualizationTabs();
    initPromodeToggler();
    channels.initChannels();
    if (typeof channels.setFormMode === 'function') {
        for (const ch of ['left', 'right']) {
            channels.setFormMode(ch, liveMode(), { convert: false });
        }
    }
    initFolds();
    initCopyButtons();
    initPhoneLayout();

    const session = new Session();
    session.trackPlaying();
    session.disconnectWhenIdle();

    const bottle = new BottleCountdown();
    const scriptPlayer = new ScriptPlayer(session, bottle);
    scriptPlayer.pauseOnStop();

    const rider = new Rider(session, bottle);
    followChannelUpdates(session, () => session.mode !== 'play' || rider.riding);

    if (session.mode === 'play') {
        if (session.sessId === 'solo') {
            scriptPlayer.initControls();
        } else {
            rider.start();
        }
    } else {
        const autoBottle = new AutoBottle(session, bottle);
        new Driver(session, { scriptPlayer, bottle, autoBottle }).start();
    }

    initTrafficLight();
});
