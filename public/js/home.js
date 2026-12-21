/*
 * The home page: joining a session by its ID, starting one, and the FAQ.
 */

// A new session's ID: 10 characters, without the l and 1 that read alike
function generateSessionId() {
    const possible = 'abcdefghijkmnopqrstuvwxyz023456789';
    let text = '';
    for (let i = 0; i < 10; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

function showWarning(shown) {
    document.getElementById('join-session-warning-text').style.display = shown ? '' : 'none';
    document.getElementById('session-id').style.border = shown ? '1px solid #f00' : '';
}

// Joins the session when it exists, and says so when it does not
async function joinSession(sessionId) {
    showWarning(false);
    const url = `/player/play/${encodeURIComponent(sessionId)}`;
    const response = await fetch(url).catch(() => null);
    if (response?.status === 200) {
        window.location = url;
    } else {
        showWarning(true);
    }
}

// The FAQ slides open under its heading, whose chevron turns; closed, nothing in it can
// be reached by Tab
function showFaq(shown) {
    const content = document.getElementById('faq-content');
    content.style.maxHeight = shown ? '2000px' : '0';
    content.inert = !shown;
    document.getElementById('faq-toggle').setAttribute('aria-expanded', String(shown));
}

// ---------------------------------------------------------------------------

const on = (id, handler) => document.getElementById(id).addEventListener('click', handler);

document.getElementById('session-id').addEventListener('keyup', () => showWarning(false));
on('join-session-btn', () => joinSession(document.getElementById('session-id').value));
on('create-automated-session', () => window.location = '/config-automated-driver/');
on('create-session', () => window.location = `/player/drive/${generateSessionId()}`);
on('play-solo', () => window.location = '/player/play/solo/');
on('faq-toggle', (event) => showFaq(event.currentTarget.getAttribute('aria-expanded') !== 'true'));
