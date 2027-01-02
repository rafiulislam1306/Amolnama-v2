// src/utils/helpers.js

// The shop operates in Bangladesh. Business dates must not depend on the
// phone's timezone/clock settings (audit P2-8): always derive "today" in
// Asia/Dhaka. Old data uses DD/MM/YYYY strings — keep that format.
export const BUSINESS_TIME_ZONE = 'Asia/Dhaka';

const _dhakaFormatter = (() => {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            timeZone: BUSINESS_TIME_ZONE,
            day: '2-digit', month: '2-digit', year: 'numeric'
        });
    } catch (_) {
        return null;
    }
})();

export function getBusinessDateParts(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (_dhakaFormatter && !Number.isNaN(d.getTime())) {
        const parts = {};
        for (const p of _dhakaFormatter.formatToParts(d)) {
            if (p.type === 'day' || p.type === 'month' || p.type === 'year') parts[p.type] = p.value;
        }
        if (parts.day && parts.month && parts.year) {
            return { day: parts.day, month: parts.month, year: parts.year };
        }
    }
    // Fallback: device-local (only if Intl/timezone data unavailable)
    return {
        day: String(d.getDate()).padStart(2, '0'),
        month: String(d.getMonth() + 1).padStart(2, '0'),
        year: String(d.getFullYear())
    };
}

export function getStrictDate(date = new Date()) {
    const { day, month, year } = getBusinessDateParts(date);
    return `${day}/${month}/${year}`;
}

// YYYY-MM-DD in Asia/Dhaka — for date-picker defaults that must agree with getStrictDate().
export function getBusinessISODate(date = new Date()) {
    const { day, month, year } = getBusinessDateParts(date);
    return `${year}-${month}-${day}`;
}

// --- Money (audit P2-6): exact paisa rounding at write boundaries.
// Old float data stays readable; new writes are rounded half-up to 2dp so
// cashAmt + mfsAmt === amount exactly after rounding.
export function roundMoney(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    // epsilon nudge counters binary float error (e.g. 457.505 -> 457.51)
    return sign * Math.round((Math.abs(n) + 1e-9) * 100) / 100;
}

export function toPaisa(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    return sign * Math.round((Math.abs(n) + 1e-9) * 100);
}

// Coerce any stored value (possibly type-confused by an attacker, audit P0-3)
// to a finite number for safe rendering/math.
export function num(val, fallback = 0) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
}

export function generateUuid() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        }
    } catch (_) { /* fall through */ }
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function generateReceiptNo() {
    const { day, month } = getBusinessDateParts();
    // 8 chars from crypto randomness (was 4 Math.random chars — collisions, P1-6)
    let random = '';
    try {
        const bytes = new Uint8Array(5);
        crypto.getRandomValues(bytes);
        random = [...bytes].map(b => b.toString(36).padStart(2, '0')).join('').slice(0, 8).toUpperCase();
    } catch (_) {
        random = Math.random().toString(36).substring(2, 10).toUpperCase();
    }
    return `TXN-${day}${month}-${random}`;
}

export function formatToGBDate(iso) {
    if (!iso) return null;
    if (typeof iso !== 'string') iso = String(iso);
    if (iso.includes('/')) return iso;
    // Defensive check to prevent undefined/undefined/undefined errors
    if (!iso.includes('-')) return iso;

    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
}

// Center header date pill (V1): "Today · 2 Jan", past: "1 Jan".
export function centerDateLabel(isoDate, todayIso = getBusinessISODate()) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const parts = String(isoDate || todayIso).split('-');
    if (parts.length !== 3) return 'Today';
    const [year, month, day] = parts;
    const short = `${Number(day)} ${months[Number(month) - 1] || ''}`.trim();
    if (isoDate === todayIso) return `Today · ${short}`;
    return year === String(todayIso).slice(0, 4) ? short : `${short} ${year}`;
}

// Center hero sync status (V15): one compact pill, four states.
// Day lock is shown by the hero watermark, not status text.
export function centerHeroSyncState({ offline = false, pending = 0,
    syncing = false, syncedTime = null } = {}) {
    if (offline) return {
        state: 'offline', title: 'Offline',
        detail: syncedTime ? `· last synced ${syncedTime}` : '· not synced yet'
    };
    if (pending > 0) return {
        state: 'pending', title: `${pending} pending`, detail: '· will sync'
    };
    if (syncing) return { state: 'syncing', title: 'Syncing', detail: '' };
    if (syncedTime) return {
        state: 'synced', title: 'Synced', detail: `· ${syncedTime}`
    };
    return { state: 'syncing', title: 'Syncing', detail: '' };
}

export function centerHeroStatusText(options = {}) {
    const { title, detail } = centerHeroSyncState(options);
    return detail ? `${title} ${detail}` : title;
}

// Device-local YYYY-MM-DD for formatting an explicit Date object.
// For "today" use getBusinessISODate() so pickers agree with getStrictDate().
export function formatLocalISODate(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function isViewingHistoricalDate() {
    if (typeof document === 'undefined') return false;
    const datePicker = document.getElementById('report-date-picker');
    if (!datePicker || !datePicker.value) return false;
    return formatToGBDate(datePicker.value) !== getStrictDate();
}

export function escapeHtml(val) {
    if (val === null || val === undefined) return '';
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function escapeJsSingleQuote(val) {
    if (val === null || val === undefined) return '';
    return escapeHtml(
        String(val)
            .replace(/\\/g, '\\\\')
            .replace(/'/g, '\\x27')
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n')
            .replace(/</g, '\\x3c')
    );
}

// Only http(s) and inline image data URLs may be used as img src (P3-1).
export function safeImageUrl(val, fallback = '') {
    if (typeof val !== 'string' || !val) return fallback;
    const v = val.trim();
    if (/^https?:\/\//i.test(v)) return v;
    if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(v)) return v;
    return fallback;
}

// Digits/+ only for tel: hrefs (P3-1).
export function sanitizePhoneForTel(val) {
    return String(val ?? '').replace(/[^\d+]/g, '');
}

export function formatUserIdentifier(email) {
    if (!email) return 'No Email Linked';
    if (email.startsWith('phone_') && email.endsWith('@amolnama.internal')) {
        const phone = email.slice('phone_'.length, -'@amolnama.internal'.length);
        return `Phone: ${phone}`;
    }
    return email;
}

// Approval gate (P0-1) with grandfathering: existing user docs have no
// `approved` field and must keep working; only approved === false blocks.
export function isApprovedUser(userData) {
    if (!userData || typeof userData !== 'object') return true;
    if (userData.disabled === true) return false;
    return userData.approved !== false;
}

export function debounce(fn, waitMs = 150) {
    let timer = null;
    return function debounced(...args) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; fn.apply(this, args); }, waitMs);
    };
}

export function safeJsonParse(raw, fallback = null) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw !== 'string') return fallback;
    try {
        const parsed = JSON.parse(raw);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (_) {
        return fallback;
    }
}

let _lastGeneratedTxId = 0;
export function generateTxId() {
    const now = Date.now();
    _lastGeneratedTxId = now > _lastGeneratedTxId ? now : _lastGeneratedTxId + 1;
    return _lastGeneratedTxId;
}

export function safeStorageGetJson(key, fallback = null) {
    try {
        if (typeof localStorage === 'undefined') return fallback;
        return safeJsonParse(localStorage.getItem(key), fallback);
    } catch (_) {
        return fallback;
    }
}

export function safeStorageSet(key, value) {
    try {
        if (typeof localStorage === 'undefined') return false;
        const serialized = typeof value === 'string' ? value : JSON.stringify(value);
        localStorage.setItem(key, serialized);
        return true;
    } catch (_) {
        return false;
    }
}
