/*
 * A channel's control groups. AM, FM, the volume ramp and Pro Mode's on/off cycle fold
 * away under their headings (folds.js); a folded group says in its heading what is set
 * in it, so a modulation or ramp that plays is never out of sight. A modulation's
 * frequency and depth show only with a waveform picked.
 */

import { onOffCycleRuns } from '/shared/pro-mode.js';

const SLIDE_MS = 200;

const WAVEFORMS = { sine: 'Sine', sawtooth: 'Sawtooth', square: 'Square', triangle: 'Triangle' };

function field($col, name) {
    return $col.find(`[name="${name}"]`).val();
}

// "Sine 2 Hz, 30 %", or null with no waveform
function modulation($col, prefix, depthUnit) {
    const type = field($col, `${prefix}-type`);
    if (!type || type === 'none') return null;
    return `${WAVEFORMS[type] ?? type} ${field($col, `${prefix}-frequency`)} Hz, ${
        field($col, `${prefix}-depth`)
    } ${depthUnit}`;
}

// What a folded group says it holds
const SUMMARIES = {
    am: ($col) =>
        [modulation($col, 'am', '%'), $col.find('[name="am2-type"]').length ? modulation($col, 'am2', '%') : null]
            .filter(Boolean)
            .join(' + ') || 'Off',
    fm: ($col) => modulation($col, 'fm', 'Hz') ?? 'Off',
    ramp: ($col) => {
        const rate = parseFloat(field($col, 'ramp-rate'));
        return rate > 0 ? `to ${field($col, 'ramp-target')} % at ${rate} %/sec` : 'Off';
    },
    // The cycle runs with both Time On and Time Off above 0
    interval: ($col) => {
        const on = parseFloat(field($col, 'ton'));
        const off = parseFloat(field($col, 'toff'));
        return onOffCycleRuns(on, off) ? `${on} s on, ${off} s off` : 'Off';
    },
};

function summarize($col) {
    $col.find('.control-group[data-group]').each(function () {
        const summary = SUMMARIES[$(this).data('group')]?.($col);
        $(this).find('> h3 .group-summary').text(summary ?? '');
    });
}

// Shows or hides the rows themselves: inside a folded group they are out of sight
// either way
function showModulationRows($col, animate) {
    $col.find('.mod-details').each(function () {
        const type = field($col, $(this).data('type-field'));
        const show = !!type && type !== 'none';
        if (show === ($(this).css('display') !== 'none') && !$(this).is(':animated')) return;
        if (animate) {
            $(this).stop(true, true)[show ? 'slideDown' : 'slideUp'](SLIDE_MS);
        } else {
            $(this).stop(true, true).toggle(show);
        }
    });
}

/**
 * Brings a channel's groups up to its fields: the rows each waveform shows, and what a
 * folded group says. For fields set without a change event: a script's steps, the
 * driver's updates on a rider's page.
 */
export function refreshControlGroups(channelName) {
    const $col = $(`#${channelName}-channel-column`);
    showModulationRows($col, false);
    summarize($col);
}

/** Opens a modulation's rows as its waveform is picked, and keeps the summaries current */
export function initControlGroups() {
    $('.channel-column').on('selectmenuchange', 'select', function () {
        showModulationRows($(this).closest('.channel-column'), true);
    });
    $('.channel-column').on('change selectmenuchange spinstop slidestop', function () {
        summarize($(this));
    });

    ['left', 'right'].forEach(refreshControlGroups);
}
