/*
 * The automated driver's form: its spinners, and a check of its ranges before it is sent.
 */

import { CONTROLS } from '/shared/limits.js';
import { makeSelectMenus } from './select-menus.js';

$(document).ready(() => {
    function initSpinners() {
        $('.spinner-volume').spinner(CONTROLS['volume']);
        $('.spinner-frequency').spinner(CONTROLS['frequency']);
    }

    function initValidation() {
        document.getElementById('automated-session-form').addEventListener('submit', (event) => {
            event.preventDefault();

            const minFrequencyInput = document.getElementsByName('min-frequency')[0];
            const maxFrequencyInput = document.getElementsByName('max-frequency')[0];
            const startFrequencyInput = document.getElementsByName('start-frequency')[0];
            const startVolumeInput = document.getElementsByName('start-volume')[0];

            const minFrequency = parseInt(minFrequencyInput.value);
            const maxFrequency = parseInt(maxFrequencyInput.value);
            const startFrequency = parseInt(startFrequencyInput.value);
            const startVolume = parseInt(startVolumeInput.value);

            let errorMsg = '';

            // Each check asks whether the value is in range, so an empty field (NaN) fails
            // here too, instead of reaching the server and its bare "Invalid input values"
            if (!(minFrequency >= 100 && minFrequency <= 3000)) {
                errorMsg += 'Minimum frequency should be between 100 and 3000.\n';
            }

            if (!(maxFrequency >= 100 && maxFrequency <= 3000)) {
                errorMsg += 'Maximum frequency should be between 100 and 3000.\n';
            }

            // The server requires this too
            if (minFrequency >= maxFrequency) {
                errorMsg += 'Minimum frequency should be below the maximum frequency.\n';
            }

            if (!(startFrequency >= minFrequency && startFrequency <= maxFrequency)) {
                errorMsg += 'Starting frequency should be between the minimum and maximum frequencies.\n';
            }

            if (!(startVolume >= 1 && startVolume <= 90)) {
                errorMsg += 'Starting volume should be between 1% and 90%.\n';
            }

            if (errorMsg) {
                alert(errorMsg);
            } else {
                event.target.submit();
            }
        });
    }

    initValidation();
    initSpinners();
    makeSelectMenus($('select'));
});
