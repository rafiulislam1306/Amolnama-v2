// tests/ui-polish.test.mjs — UI/UX polish round (2026-12-16)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function mockClassList(initial = []) {
    const set = new Set(initial);
    return {
        add: (...c) => c.forEach(x => set.add(x)),
        remove: (...c) => c.forEach(x => set.delete(x)),
        contains: (c) => set.has(c)
    };
}

function mockElement(id = '', classes = []) {
    const listeners = {};
    return {
        id, tagName: 'DIV', dataset: {}, style: {}, attributes: {},
        classList: mockClassList(classes), parentElement: null, isConnected: true,
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        addEventListener(evt, fn) { (listeners[evt] = listeners[evt] || []).push(fn); },
        dispatch(evt) { (listeners[evt.type] || []).forEach(fn => fn(evt)); },
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        contains: () => false,
        focus() { globalThis.document.activeElement = this; }
    };
}

const registry = new Map();
Object.defineProperty(globalThis, 'navigator', {
    value: { vibrate: () => false, onLine: true }, configurable: true
});
globalThis.requestAnimationFrame = (cb) => cb();
globalThis.window = {
    addEventListener: () => {}, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
};
globalThis.document = {
    body: mockElement('body'), activeElement: null,
    documentElement: { style: { setProperty() {} } },
    getElementById: (id) => registry.get(id) || null,
    querySelector: () => null, querySelectorAll: () => [],
    createElement: () => mockElement('created'),
    addEventListener: () => {}
};
globalThis.document.activeElement = globalThis.document.body;

const {
    sheetDismissThreshold, computeVisualViewportHeight,
    openModal, closeModal, requestCloseModal, isModalDirty
} = await import('../src/utils/ui-helpers.js');

const rootDir = process.cwd();
const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf-8');
const styleCss = fs.readFileSync(path.join(rootDir, 'src', 'style.css'), 'utf-8');

function registerAlert() {
    for (const id of ['app-alert-title', 'app-alert-message', 'app-alert-cancel',
        'app-alert-confirm', 'app-alert-icon', 'modal-app-alert']) {
        registry.set(id, mockElement(id, ['modal-overlay']));
    }
}

test('sheet drag threshold is capped for tall sheets, floored for small', () => {
    assert.equal(sheetDismissThreshold(1000), 140);
    assert.equal(sheetDismissThreshold(500), 110);
    assert.equal(sheetDismissThreshold(200), 72);
    assert.equal(sheetDismissThreshold(0), 96);
});

test('visual viewport height prefers the keyboard-shrunk height', () => {
    assert.equal(computeVisualViewportHeight(800, 460), 460);
    assert.equal(computeVisualViewportHeight(800, 0), 800);
    assert.equal(computeVisualViewportHeight(800, 900), 800);
    assert.equal(computeVisualViewportHeight(0, 0), 0);
});

test('dirty-guarded form warns before user close, programmatic close is instant', () => {
    registerAlert();
    const modal = mockElement('modal-transfer', ['modal-overlay']);
    modal.dataset.dirtyGuard = 'true';
    registry.set('modal-transfer', modal);

    openModal('modal-transfer');
    assert.equal(isModalDirty('modal-transfer'), false);
    // Clean close: no warning.
    assert.equal(requestCloseModal('modal-transfer'), true);
    assert.equal(modal.classList.contains('active'), false);

    openModal('modal-transfer');
    const input = mockElement('amount'); input.tagName = 'INPUT'; input.type = 'number';
    modal.dispatch({ type: 'input', target: input });
    assert.equal(isModalDirty('modal-transfer'), true);
    // Dirty user close: warning shown, modal stays open.
    assert.equal(requestCloseModal('modal-transfer'), false);
    assert.equal(modal.classList.contains('active'), true);
    assert.equal(registry.get('modal-app-alert').classList.contains('active'), true);
    assert.equal(registry.get('app-alert-title').innerText, 'Discard Changes?');
    // Destructive confirm focuses Cancel, not Discard.
    assert.equal(registry.get('modal-app-alert').dataset.focusTarget, 'app-alert-cancel');

    // Save path closes instantly and clears dirty state.
    closeModal('modal-transfer');
    assert.equal(modal.classList.contains('active'), false);
    assert.equal(isModalDirty('modal-transfer'), false);
});

test('search typing does not mark a guarded form dirty', () => {
    const modal = registry.get('modal-transfer');
    openModal('modal-transfer');
    const search = mockElement('item-search'); search.tagName = 'INPUT'; search.type = 'search';
    modal.dispatch({ type: 'input', target: search });
    assert.equal(isModalDirty('modal-transfer'), false);
    closeModal('modal-transfer');
});

test('guarded form modals are wired in index.html', () => {
    for (const id of ['modal-transfer', 'modal-manager-cash', 'modal-main-stock',
        'modal-return-stock', 'modal-desk-transfer', 'modal-add-recycle-sim',
        'modal-recycle-status-update', 'modal-link-phone']) {
        assert.match(indexHtml, new RegExp(`id="${id}" class="modal-overlay" data-dirty-guard="true"`), id);
        assert.match(indexHtml, new RegExp(`requestCloseModal\\('${id}'\\)`), id);
    }
});

test('polish CSS contract: keyboard-safe sheets, 44px targets, 16px inputs', () => {
    assert.match(styleCss, /--vvh/);
    assert.match(styleCss, /\.toggle-option \{[^}]*min-height: 44px/);
    assert.match(styleCss, /\.delete-btn \{ min-width: 44px; min-height: 44px/);
    assert.match(styleCss, /font-size: 16px; \}/);
    assert.match(indexHtml, /interactive-widget=resizes-content/);
});
