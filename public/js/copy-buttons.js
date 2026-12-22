/*
 * Copy buttons: a button.copy-btn copies its data-copy-text, or the text of the element
 * its data-copy-from names, and a note under it says so for a moment. The clipboard API needs a secure
 * page (https, or localhost); on plain http the text is copied the old way, from a
 * selection.
 */

const COPIED_MS = 1500;

function copyBySelection(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
        return document.execCommand('copy');
    } finally {
        area.remove();
    }
}

async function copy(text) {
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Refused (no permission, page not focused): try the old way
        }
    }
    return copyBySelection(text);
}

/** Wires every copy button on the page, now and later */
export function initCopyButtons() {
    $(document).on('click', '.copy-btn', async function () {
        const $button = $(this);
        const text = ($button.attr('data-copy-text') ?? $(`#${$button.attr('data-copy-from')}`).text()).trim();
        if (!text) return;
        const copied = await copy(text);
        $button.children('.copy-note').remove();
        const $note = $('<span class="copy-note" role="status"></span>')
            .text(copied ? 'Copied' : 'Copy failed')
            .toggleClass('failed', !copied);
        $button.toggleClass('copied', copied).append($note);
        setTimeout(() => {
            $button.removeClass('copied');
            $note.fadeOut(200, () => $note.remove());
        }, COPIED_MS);
    });
}
