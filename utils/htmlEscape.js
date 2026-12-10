/** Escape text before it goes into an HTML email. User-controlled values (names, titles) must never be inserted raw. */
const escapeHtml = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
module.exports = { escapeHtml };
