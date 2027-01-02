// Shared Sheet endpoint config + hash (EOD Final Submit and Stock In).
// URL + secret live in global_private/eod (manager+ read, Admin write
// in rules), are read into AppState in app-init for manager+ only,
// and are never hardcoded, logged or displayed. Legacy copies in
// global/settings (readable by all approved staff) are fallback-only
// for manager+ until an Admin save migrates + deletes them.
import { isManagerRole } from './roles.js';

export const SHEET_PRIVATE_PATH = ['global_private', 'eod'];

const strField = (data, key) =>
    (data && typeof data[key] === 'string' ? data[key] : '');

/**
 * Pick the endpoint values to load. Agents get nothing, ever.
 * privateData: object when global_private/eod exists (even if
 * cleared/empty — that wins), null when absent/unreadable (rules
 * not published yet) -> legacy global/settings fallback.
 */
export function resolveSheetEndpoint({ role, privateData = null, legacyData = null } = {}) {
    if (!isManagerRole(role)) return { url: '', secret: '' };
    const source = privateData && typeof privateData === 'object'
        ? privateData : legacyData;
    return {
        url: strField(source, 'eodSheetEndpointUrl'),
        secret: strField(source, 'eodSheetSecret')
    };
}

/**
 * Admin Settings save plan. Blank input keeps the loaded value.
 * Writes the private doc; legacy fields are deleted only when the
 * full pair is known (never lose a secret this session could not
 * load, e.g. while impersonating an agent).
 */
export function sheetEndpointSavePlan({
    clear = false, urlValue = '', secretValue = '',
    currentUrl = '', currentSecret = ''
} = {}) {
    if (clear) {
        return {
            privateWrite: { eodSheetEndpointUrl: '', eodSheetSecret: '' },
            deleteLegacy: true, nextUrl: '', nextSecret: ''
        };
    }
    const nextUrl = urlValue || currentUrl || '';
    const nextSecret = secretValue || currentSecret || '';
    if (nextUrl && nextSecret) {
        return {
            privateWrite: {
                eodSheetEndpointUrl: nextUrl, eodSheetSecret: nextSecret
            },
            deleteLegacy: true, nextUrl, nextSecret
        };
    }
    if (urlValue || secretValue) {
        const privateWrite = {};
        if (urlValue) privateWrite.eodSheetEndpointUrl = urlValue;
        if (secretValue) privateWrite.eodSheetSecret = secretValue;
        return { privateWrite, deleteLegacy: false, nextUrl, nextSecret };
    }
    return { privateWrite: null, deleteLegacy: false, nextUrl, nextSecret };
}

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
            : 'Sheet not set up. Admin: add URL + secret in Settings.'
    };
}
