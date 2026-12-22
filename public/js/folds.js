/*
 * The parts of a page that fold away: a button.group-toggle folds the element its
 * aria-controls names, sliding, and this browser remembers it by that element's id.
 * Folding only hides: what is in it keeps its values and keeps working.
 */

const STORAGE_KEY = 'folded-groups';
const SLIDE_MS = 200;

function readFolded() {
    try {
        return new Set(JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? []);
    } catch {
        return new Set();
    }
}

function saveFolded(folded) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...folded]));
    } catch {
        // Storage refused (a private window): the fold lasts until the page reloads
    }
}

function setFolded($toggle, folded, animate) {
    $toggle.attr('aria-expanded', String(!folded));
    const $body = $(`#${$toggle.attr('aria-controls')}`);
    if (animate) {
        $body.stop(true, true)[folded ? 'slideUp' : 'slideDown'](SLIDE_MS);
    } else {
        $body.toggle(!folded);
    }
}

/** Folds what was folded last time, and lets each toggle fold its part */
export function initFolds() {
    const folded = readFolded();
    $('.group-toggle[aria-controls]').each(function () {
        setFolded($(this), folded.has($(this).attr('aria-controls')), false);
    });

    $(document).on('click', '.group-toggle[aria-controls]', function () {
        const fold = $(this).attr('aria-expanded') === 'true';
        setFolded($(this), fold, true);
        const now = readFolded();
        if (fold) now.add($(this).attr('aria-controls'));
        else now.delete($(this).attr('aria-controls'));
        saveFolded(now);
    });
}
