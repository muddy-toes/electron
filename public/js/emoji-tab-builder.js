/*
 * The emoji tab builder (/emoji-tab-builder/): emoji picked in the picker, turned into
 * the array a customTabs entry of the emoji picker's config takes.
 */

import EmojiPicker from '/js/emoji-picker.js';

const textarea = document.getElementById('emoji-textarea');
const output = document.getElementById('output');
const countEl = document.getElementById('emoji-count');
const copiedMsg = document.getElementById('copied-msg');

function updateCount() {
    const emoji = getEmojiFromTextarea();
    const n = emoji.length;
    countEl.textContent = `${n} emoji`;
}

function getEmojiFromTextarea() {
    // Extract emoji characters from the textarea, stripping whitespace
    const text = textarea.value.replace(/\s+/g, '');
    if (!text) return [];
    // Use the Unicode segmenter to properly split grapheme clusters
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
        const segments = segmenter.segment(text);
        const result = [];
        for (const s of segments) {
            result.push(s.segment);
        }
        return result;
    }
    // Fallback: spread into array (works for most emoji but not all ZWJ sequences)
    return [...text];
}

function toUnicodeEscape(str) {
    let result = '';
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code > 0x7f) {
            result += `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
        } else {
            result += str[i];
        }
    }
    return result;
}

// Picker
new EmojiPicker(document.getElementById('picker-container'), {
    recentlyUsed: {
        enabled: true,
        storageKey: 'emoji-tab-builder-recent',
    },
    onEmojiClick(emoji) {
        textarea.value += emoji.unicode;
        updateCount();
        output.classList.remove('visible');
    },
});

// Generate
document.getElementById('generate-btn').addEventListener('click', () => {
    const emoji = getEmojiFromTextarea();
    if (emoji.length === 0) {
        output.textContent = '// No emoji selected';
        output.classList.add('visible');
        return;
    }
    const items = emoji.map((e) => {
        return `'${toUnicodeEscape(e)}'`;
    });
    output.textContent = `[${items.join(', ')}]`;
    output.classList.add('visible');
});

// Copy
document.getElementById('copy-btn').addEventListener('click', () => {
    if (!output.classList.contains('visible') || !output.textContent) return;
    navigator.clipboard.writeText(output.textContent).then(() => {
        copiedMsg.classList.add('show');
        setTimeout(() => {
            copiedMsg.classList.remove('show');
        }, 1500);
    });
});

// Clear
document.getElementById('clear-btn').addEventListener('click', () => {
    textarea.value = '';
    output.classList.remove('visible');
    updateCount();
});

// Update count on manual edits
textarea.addEventListener('input', updateCount);
