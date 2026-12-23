/*
 * The settings the server writes into the player page, as JSON in its #page-settings
 * block rather than as an inline script: the features turned on, the cam list, the
 * emoji picker's and the auto-bottle's config, and the idle timeout.
 */

const block = document.getElementById('page-settings');
const settings = block ? JSON.parse(block.textContent) : {};

/** The features config.js turns on, by name: features.coyote, features.promode, ... */
export const features = settings.features ?? {};
/** The instance's AM mode from config.js: 'fixed' unless the server runs 'relative' */
export const instanceAmMode = settings.amMode ?? 'fixed';
export const camUrlList = settings.camUrlList ?? [];
export const emojiPickerConfig = settings.emojiPicker ?? {};
export const autoBottleConfig = settings.autoBottle ?? null;
/** Hours a hidden tab stays connected: 6 unless configured, 0 for ever */
export const idleTimeoutHours = settings.idleTimeoutHours ?? 6;
