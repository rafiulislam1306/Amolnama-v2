// tests/upgrade-ui-shell.test.mjs
// Chunk F static contracts: CSP/zoom, a11y shell, modal/dropdown semantics,
// keyboard shortcuts, PWA/SW hardening, manifest.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf-8');
const indexHtml = read('index.html');
const styleCss = read('src', 'style.css');
const mainJs = read('src', 'main.js');
const authJs = read('src', 'features', 'auth.js');
const uiHelpers = read('src', 'utils', 'ui-helpers.js');
const pwaJs = read('src', 'features', 'pwa.js');
const swJs = read('public', 'sw.js');
const manifest = JSON.parse(read('public', 'manifest.json'));

test('index: zoom allowed, CSP meta, no CDN PDF scripts', () => {
    assert.doesNotMatch(indexHtml, /maximum-scale|user-scalable=no/);
    assert.match(indexHtml, /name="viewport" content="width=device-width, initial-scale=1\.0, viewport-fit=cover(, interactive-widget=resizes-content)?"/);
    assert.match(indexHtml, /http-equiv="Content-Security-Policy"/);
    for (const directive of [
        "script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com",
        "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com",
        "https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com",
        "img-src 'self' data: blob: https:",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "frame-src 'self' blob: https://*.firebaseapp.com https://accounts.google.com",
        "object-src 'none'", "base-uri 'self'", "form-action 'self'"
    ]) assert.ok(indexHtml.includes(directive), `CSP missing: ${directive}`);
    assert.doesNotMatch(indexHtml, /cdnjs\.cloudflare\.com|html2canvas|html2pdf/);
    assert.match(indexHtml, /name="description"/);
    assert.match(indexHtml, /theme-color" media="\(prefers-color-scheme: light\)"/);
    assert.match(indexHtml, /theme-color" media="\(prefers-color-scheme: dark\)"/);
    assert.match(indexHtml, /apple-mobile-web-app-capable" content="yes"/);
    assert.match(indexHtml, /Noto\+Sans\+Bengali/);
    assert.doesNotMatch(indexHtml, /Outfit:wght@400;500;600;700;800;900/);
});

test('index: live regions, labels, pending screen, install in hub', () => {
    assert.match(indexHtml, /id="offline-banner" role="status" aria-live="polite"/);
    assert.match(indexHtml, /id="flash-live-region"[^>]*aria-live="polite"/);
    assert.match(indexHtml, /id="auth-error" role="alert"/);
    assert.match(indexHtml, /id="ers-display"[^>]*aria-live="polite"[^>]*data-digits="1"/);
    assert.match(indexHtml, /<label class="sr-only" for="rates-operator-select">Operator<\/label>/);
    assert.match(indexHtml, /id="manage-rates-search" aria-label=/);
    assert.match(indexHtml, /id="report-date-picker" aria-label="Select report date"/);
    assert.match(indexHtml, /id="pending-approval-screen"[^>]*role="dialog"/);
    assert.match(indexHtml, /id="pending-approval-screen"[\s\S]*?onclick="logout\(\)"/);
    // Idle lock removed by owner decision (2026-12-16): no lock screen,
    // no unlock prompt; login/PIN and pending approval stay.
    assert.doesNotMatch(indexHtml, /idle-lock-screen|idle-unlock-btn|unlockSession/);
    // No idle-lock timer/overlay is armed anywhere; stale state is cleared.
    assert.doesNotMatch(authJs, /IDLE_LOCK_MS|lockSessionNow|unlockSession|sessionLocked|noteActivity|resetIdleTimer|idle-lock-screen|modal-session-lock/);
    assert.doesNotMatch(mainJs, /idle-lock-screen|modal-session-lock/);
    assert.match(authJs, /removeItem\('amolnama_locked_at'\)/);
    // Sensitive-action re-auth and Phone+PIN sign-in stay.
    assert.match(authJs, /reauthenticateCurrentUser/);
    assert.match(indexHtml, /id="install-app-btn-hub" data-install-app/);
    assert.match(indexHtml, /id="ios-install-guidance"/);
    // Header is no longer a giant role=button; a real button opens the hub
    assert.doesNotMatch(indexHtml, /<header[^>]*role="button"/);
    assert.match(indexHtml, /class="header-profile-button" aria-label="Open Profile Hub"/);
    assert.match(indexHtml, /class="nav-item active" aria-current="page"/);
});

test('index: money inputs decimal + autocomplete off, required key fields', () => {
    for (const id of ['mgr-cash-amount', 'stock-in-price',
        'new-item-price', 'edit-tx-amount', 'edit-tx-cash', 'edit-tx-mfs']) {
        const tag = indexHtml.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] || '';
        assert.match(tag, /inputmode="decimal"/, id);
        assert.match(tag, /autocomplete="off"/, id);
    }
    for (const id of ['auth-phone-input', 'transfer-qty', 'mgr-cash-amount',
        'main-stock-qty', 'desk-transfer-qty', 'add-recycle-number', 'link-pin-input']) {
        const tag = indexHtml.match(new RegExp(`<(?:input|select)[^>]*id="${id}"[^>]*>`))?.[0] || '';
        assert.match(tag, /required aria-required="true"/, id);
    }
});

test('css: AA gradients/tokens, 44px targets, ERS shrink, wrap, selectable money', () => {
    assert.match(styleCss, /--text-secondary: #52637a/);
    assert.match(styleCss, /linear-gradient\(135deg, #0369a1, #1d4ed8\)/);
    assert.match(styleCss, /linear-gradient\(135deg, #047857, #065f46\)/);
    assert.match(styleCss, /linear-gradient\(135deg, #6d28d9, #4338ca\)/);
    assert.doesNotMatch(styleCss, /\.modal-close \{[^}]*color: #ef4444/);
    assert.match(styleCss, /\.store-pill, \.desk-filter-pill, \.ledger-seg-btn[\s\S]*?min-height: 44px/);
    assert.match(styleCss, /\.search-clear-btn \{\s*width: 44px; height: 44px/);
    assert.match(styleCss, /\.settings-input, \.pos-input[\s\S]*?font-size: 1rem/);
    assert.match(styleCss, /\.nav-item \{ font-size: 0\.75rem; \}/);
    assert.match(styleCss, /\.ers-display\[data-digits="7"\]/);
    assert.doesNotMatch(styleCss, /\.ers-display \{[^}]*text-overflow: ellipsis/);
    assert.match(styleCss, /\.flash-pill \{[\s\S]*?white-space: normal !important/);
    assert.match(styleCss, /'Noto Sans Bengali'/);
    assert.match(styleCss, /\.tabular-nums, \.history-item, \.ers-display,[\s\S]*?user-select: text/);
    assert.match(styleCss, /\.tab-content \{ overscroll-behavior-y: auto; \}/);
});

test('ui-helpers: dialog semantics, inert, stack, destructive focus, dropdown a11y', () => {
    assert.match(uiHelpers, /export function getTopModalId/);
    assert.match(uiHelpers, /const modalStack = \[\]/);
    assert.match(uiHelpers, /sibling\.inert = true/);
    assert.match(uiHelpers, /modalEl\.setAttribute\('aria-modal', 'true'\)/);
    assert.match(uiHelpers, /modalEl\.setAttribute\('aria-labelledby', heading\.id\)/);
    assert.match(uiHelpers, /dataset\.focusTarget = destructive \? 'app-alert-cancel'/);
    assert.match(uiHelpers, /setAttribute\('aria-invalid', 'true'\)/);
    assert.match(uiHelpers, /aria-describedby/);
    assert.match(uiHelpers, /msg\.setAttribute\('role', 'status'\)/);
    assert.match(uiHelpers, /trigger\.setAttribute\('aria-activedescendant', o\.id\)/);
    assert.match(uiHelpers, /e\.key === 'Home' \|\| e\.key === 'End'/);
    assert.match(uiHelpers, /typeaheadBuffer/);
    assert.match(uiHelpers, /export \{ debounce \}/);
    assert.match(uiHelpers, /export function initDatePickerLabels/);
    assert.match(uiHelpers, /export function disconnectCustomDropdownObservers/);
});

test('main: error net, no Ctrl+F hijack, Ctrl+Enter saves, aria-current', () => {
    assert.match(mainJs, /window\.addEventListener\('error'/);
    assert.match(mainJs, /window\.addEventListener\('unhandledrejection'/);
    assert.doesNotMatch(mainJs, /ctrlKey && event\.key === 'f'/);
    assert.match(mainJs, /event\.ctrlKey && !event\.metaKey && !event\.altKey && event\.key === 'Enter'/);
    assert.match(mainJs, /saveErs\(event\.shiftKey \? 'MFS' : 'Cash'\)/);
    assert.match(mainJs, /setAttribute\('aria-current', 'page'\)/);
    assert.match(mainJs, /getTopModalId\(\)/);
    assert.match(mainJs, /initErsDigitObserver/);
    assert.match(mainJs, /dataset\.digits/);
});

test('pwa/sw/manifest hardening', () => {
    assert.match(pwaJs, /reg\.waiting/);
    assert.match(pwaJs, /setInterval\(\(\) => \{ reg\.update\(\)/);
    assert.match(pwaJs, /pwa-update-banner/);
    assert.match(pwaJs, /hasDirtyInput/);
    assert.match(pwaJs, /updateViaCache: 'none'/);
    assert.match(pwaJs, /Auto-apply when nothing is in progress/);
    assert.match(read('public', 'sw.js'), /await self\.skipWaiting\(\);/);
    assert.match(pwaJs, /showIosInstallGuidance/);
    assert.match(pwaJs, /querySelectorAll\('\[data-install-app\]'\)/);

    assert.match(swJs, /function isCacheable\(request\)/);
    assert.match(swJs, /MAX_CACHE_ENTRIES = 80/);
    assert.match(swJs, /name\.startsWith\('amolnama-'\)/);
    assert.match(swJs, /await self\.clients\.claim\(\)/);
    assert.match(swJs, /Promise\.all\(CORE_ASSETS\.map/); // install fails if shell cannot precache
    assert.match(swJs, /console\.warn\('SW: cache\.put failed'/);
    assert.doesNotMatch(swJs, /url\.includes\('firebase'\)/);

    assert.equal(manifest.lang, 'en');
    assert.ok(manifest.description);
    assert.ok(manifest.id && manifest.scope && manifest.start_url);
    assert.equal(manifest.theme_color, manifest.background_color);
    const purposes = manifest.icons.map(i => i.purpose).sort();
    assert.deepEqual(purposes, ['any', 'any', 'maskable', 'maskable']);
});
