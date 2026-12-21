/*
 * The automated session's page: the link riders join it by, on this server's address.
 */

const linkText = document.getElementById('link-text');
const url = `${window.location.origin}/player/play/${linkText.dataset.sessionid}`;
linkText.textContent = url;
document.getElementById('link-href').href = url;
