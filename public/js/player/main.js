/*
 * The player page: the driver's (/player/drive/<session>) and a rider's
 * (/player/play/<session>), or a rider's on their own (/player/play/solo). It joins the
 * session over the socket and wires the page to it, once the page is ready.
 */

import { initCopyButtons } from '../copy-buttons.js';
import { initFolds } from '../folds.js';
import { features } from '../page-settings.js';
import { initPromodeToggler } from '../pro-mode.js';
import { initTrafficLight } from '../traffic-light.js';
import { followChannelUpdates } from './channel-updates.js';
import { AutoBottle, BottleCountdown } from './bottle.js';
import { initChannels } from './channels.js';
import { Driver } from './driver.js';
import { initPhoneLayout } from './phone-layout.js';
import { Rider } from './rider.js';
import { ScriptPlayer } from './script-player.js';
import { Session } from './session.js';
import { initVisualizationTabs } from './sketch.js';

$(() => {
    initVisualizationTabs();
    initPromodeToggler();
    initChannels();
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

window.startCoyote = () => void addPanel('coyote', 'Enable Coyote BT');
window.startTwoBridge = () => void addPanel('twobridge', 'Enable TwoBridge');

async function addPanel(name, label) {
    if (features[name]) return;
    const res = await fetch(`/devices/${name}`);
    if (!res.ok) throw new Error(`No ${name} panel: ${res.status}`);
    const panel = await res.text();
    if (features[name]) return;
    features[name] = true;

    // Before the dark theme, which overrides it
    $('#darkmode-stylesheet').before('<link rel="stylesheet" href="/css/devices.css">');
    $('#main-container').before(panel);
    $('.app-tools').prepend(`<button id="${name}-toggler" class="coyote-toggler">${label}</button>`);
    await import(`/js/devices/${name}/ui.js`);
    document.getElementById(`${name}-toggler`).click();
}
