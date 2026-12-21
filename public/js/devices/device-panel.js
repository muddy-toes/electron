// Device panels: what every device panel shares
// A panel's elements are named after its prefix (coyote-max-a-slider, coyote-error), so
// this fills in the settings, follows the sliders and the frequency mapping, opens and
// closes the panel and shows errors for any device. coyote/ui.js adds what is the
// Coyote's own: scanning, the status line and its buttons.
// The markup names what its controls do, and bindControls() wires them: a button's
// data-action, a field's data-setting, a frequency mapping option's data-freq-mode.

import { describeError } from './device-output.js';

class DevicePanel {
    constructor(prefix, device) {
        this.prefix = prefix;
        this.device = device;
        DevicePanel.panels.push(this);
        this.watchHelpTooltip();
    }

    el(name) {
        return document.getElementById(`${this.prefix}-${name}`);
    }

    /**
     * Wires the panel's controls, and its Enable button in the page's header (actions.enable).
     * A [data-action] control runs its action when clicked; a button in the panel's header
     * does so without also opening or closing the panel. A [data-setting] field sets its
     * setting: a slider as it moves, a checkbox to whether it is checked, any other once
     * changed. A [data-freq-mode] option becomes the frequency mapping mode when clicked
     * or when one of its fields takes the focus.
     */
    bindControls(actions, updateSetting = (setting, value) => this.updateSetting(setting, value)) {
        const panel = this.el('panel');
        this.el('toggler')?.addEventListener('click', () => actions.enable());
        for (const control of panel.querySelectorAll('[data-action]')) {
            const action = actions[control.dataset.action];
            if (!action) throw new Error(`No action ${control.dataset.action} in the ${this.prefix} panel`);
            control.addEventListener('click', (event) => {
                if (control.tagName === 'BUTTON') event.stopPropagation();
                action();
            });
        }
        for (const field of panel.querySelectorAll('[data-setting]')) {
            const checkbox = field.type === 'checkbox';
            field.addEventListener(field.type === 'range' ? 'input' : 'change', () => {
                updateSetting(field.dataset.setting, checkbox ? field.checked : field.value);
            });
        }
        for (const option of panel.querySelectorAll('[data-freq-mode]')) {
            const choose = () => this.setFreqMappingMode(option.dataset.freqMode);
            option.addEventListener('click', choose);
            option.addEventListener('focusin', choose);
        }
    }

    // Shows the panel, opened if it was left open. Its Enable button stays, as Disable.
    show({ restoreExpanded = true } = {}) {
        this.el('panel').classList.remove('hidden');
        this.showToggler(true);
        if (restoreExpanded && !this.device.settings.panelCollapsed) {
            this.setExpanded(true);
        }
    }

    isShown() {
        return !this.el('panel').classList.contains('hidden');
    }

    // Disable: disconnects the device, then hides the panel and offers Enable again
    async close(disconnect) {
        await disconnect();
        this.el('panel').classList.add('hidden');
        this.showToggler(false);
    }

    showToggler(enabled) {
        const button = this.el('toggler');
        if (!button) return;
        if (!button.dataset.label) button.dataset.label = button.textContent;
        button.textContent = enabled ? button.dataset.label.replace(/^Enable/, 'Disable') : button.dataset.label;
        button.classList.toggle('enabled', enabled);
    }

    setExpanded(expanded) {
        const panel = this.el('panel');
        panel.querySelector('.coyote-content').classList.toggle('expanded', expanded);
        panel.querySelector('.toggle-icon').classList.toggle('expanded', expanded);
    }

    // Shown and opened, so its keys apply
    isOpen() {
        const panel = this.el('panel');
        return !!panel && !panel.classList.contains('hidden')
            && panel.querySelector('.coyote-content').classList.contains('expanded');
    }

    toggle() {
        const expanded = this.isOpen();
        this.setExpanded(!expanded);
        this.device.settings.panelCollapsed = expanded;
        this.device.saveSettings();
    }

    showSettings() {
        const settings = this.device.settings;
        if (this.device.hasMaxIntensities) {
            this.showMax('a', settings.maxIntensityA);
            this.showMax('b', settings.maxIntensityB);
        }
        this.el('freq-low').value = settings.freqBandLow;
        this.el('freq-high').value = settings.freqBandHigh;
        this.el('freq-width').value = settings.freqCenterWidth;
        this.showFreqMappingMode(settings.freqMappingMode || 'fixed');
        const softRamp = this.el('soft-ramp');
        if (softRamp) softRamp.checked = settings.softRampEnabled;
    }

    showMax(channel, value) {
        this.el(`max-${channel}-slider`).value = value;
        this.el(`max-${channel}-display`).textContent = this.maxText(value);
    }

    // The percentage, then the strength it sends where the device has a scale to show
    maxText(value) {
        const strength = this.device.strengthOf ? this.device.strengthOf(value) : null;
        return `${value}%${strength === null ? '' : ` · ${strength}`}`;
    }

    // After a disconnect, or a connect that failed or was cancelled: both max intensities
    // back at zero, in the settings as on the sliders, so the next connect starts silent
    // and the panel says so. Zeroing only the sliders left a level set before connecting
    // in place, to play while the sliders showed 0%.
    resetMax() {
        this.device.settings.maxIntensityA = 0;
        this.device.settings.maxIntensityB = 0;
        this.device.saveSettings();
        this.showMax('a', 0);
        this.showMax('b', 0);
    }

    updateSetting(setting, value) {
        this.device.setSetting(setting, value);

        // A frequency field shows what the setting kept, as a field left empty keeps it
        const freqField = DevicePanel.freqFields[setting];
        if (freqField) this.el(freqField).value = this.device.settings[setting];

        if (setting === 'maxIntensityA') {
            this.el('max-a-display').textContent = this.maxText(value);
        } else if (setting === 'maxIntensityB') {
            this.el('max-b-display').textContent = this.maxText(value);
        }
    }

    // A max intensity one step down or up, from the keyboard
    nudge(setting, delta) {
        const value = Math.max(0, Math.min(100, this.device.settings[setting] + delta));
        this.updateSetting(setting, value);
        this.el(setting === 'maxIntensityA' ? 'max-a-slider' : 'max-b-slider').value = value;
    }

    setFreqMappingMode(mode) {
        this.device.setSetting('freqMappingMode', mode);
        this.showFreqMappingMode(mode);
    }

    showFreqMappingMode(mode) {
        const centered = mode === 'centered';
        const fixedOption = this.el('freq-fixed-option');
        const centeredOption = this.el('freq-centered-option');
        if (!fixedOption || !centeredOption) return;

        fixedOption.classList.toggle('active', !centered);
        fixedOption.classList.toggle('inactive', centered);
        centeredOption.classList.toggle('active', centered);
        centeredOption.classList.toggle('inactive', !centered);
        this.el('freq-fixed-check').checked = !centered;
        this.el('freq-centered-check').checked = centered;
    }

    // A message in the panel, in place of an alert that would block the page. The first
    // opens the panel, as a collapsed one hides it, without changing whether it opens
    // next time; one that repeats, as a failing send does, leaves it as the user put it.
    showError(message) {
        const error = this.el('error');
        if (!error) return;
        const first = error.style.display === 'none';
        error.textContent = message;
        error.style.display = 'block';
        if (first && this.isShown()) this.setExpanded(true);
    }

    // An error while connected (a send, a sample), with the time it happened, as it stays
    // until the next connect. The device has logged it already.
    reportError(error) {
        this.showError(`${new Date().toLocaleTimeString()}: ${describeError(error)}`);
    }

    clearError() {
        const error = this.el('error');
        if (!error) return;
        error.textContent = '';
        error.style.display = 'none';
    }

    watchHelpTooltip() {
        document.addEventListener('click', e => {
            const helpIcon = this.el('freq-help');
            const helpTooltip = this.el('freq-help-tooltip');
            if (!helpIcon || !helpTooltip) return;

            if (e.target === helpIcon) {
                helpTooltip.classList.toggle('visible');
            } else if (!helpTooltip.contains(e.target)) {
                helpTooltip.classList.remove('visible');
            }
        });
    }
}

// Every panel on the page, for the keys
DevicePanel.panels = [];

// The frequency settings' fields, by setting
DevicePanel.freqFields = {
    freqBandLow: 'freq-low',
    freqBandHigh: 'freq-high',
    freqCenterWidth: 'freq-width',
};

// Keyboard shortcuts for max intensity: V/B = Channel A down/up, N/M = Channel B down/up,
// on every device with max intensities whose panel is open. A step a press: a held key's
// repeats, some 30 a second, would run the max up faster than anyone means to.
const DEVICE_PANEL_KEYS = {
    v: { setting: 'maxIntensityA', delta: -1 },
    b: { setting: 'maxIntensityA', delta: 1 },
    n: { setting: 'maxIntensityB', delta: -1 },
    m: { setting: 'maxIntensityB', delta: 1 },
};

document.addEventListener('keydown', (e) => {
    // A keydown can come without a key, as Chrome's autofill sends one
    const key = typeof e.key === 'string' && DEVICE_PANEL_KEYS[e.key.toLowerCase()];
    if (!key) return;

    // A shortcut, such as Cmd+M to minimize, is the browser's or the system's
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    // Skip if focus is in an input/textarea/select
    const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    const open = DevicePanel.panels.filter(panel => panel.device.hasMaxIntensities && panel.isOpen());
    if (open.length === 0) return;

    e.preventDefault();
    if (e.repeat) return;
    open.forEach(panel => panel.nudge(key.setting, key.delta));
});

export { DevicePanel };
