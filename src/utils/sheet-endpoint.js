// Shared Sheet endpoint config + hash (EOD Final Submit and Stock In).
// URL + secret live in global/settings, are read into AppState in
// app-init, and are never hardcoded, logged or displayed.

function clean(value) {
    return String(value === null || value === undefined ? '' : value)
        .trim().replace(/\s+/g, ' ');
}

// Identical algorithm in apps-script/EodSubmit.gs (eodHash_).
export function hashString(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function endpointConfig(state = {}) {
    const url = clean(state.eodSheetEndpointUrl);
    const secret = String(state.eodSheetSecret || '');
    let urlOk = false;
    try {
        const parsed = new URL(url);
        urlOk = parsed.protocol === 'https:' && parsed.hostname === 'script.google.com';
    } catch (_) { urlOk = false; }
    const configured = urlOk && secret.length >= 16;
    return {
        url: configured ? url : '',
        secret: configured ? secret : '',
        configured,
        error: configured ? ''
            : 'Sheet endpoint is not configured. Admin: add the Apps Script URL and secret in Settings.'
    };
}
