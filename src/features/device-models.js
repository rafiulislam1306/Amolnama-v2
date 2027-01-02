// Device model lists for Device Sale and Stock In.
//
// The built-in list is the exact 157-model Sheet Items registry in
// core/constants.js. A model first created through Stock In is also
// remembered on this device (localStorage) and merged into both entry
// lists, so it can be searched and selected straight away. The Sheet
// remains the registry of record; this local copy only keeps the entry
// screens usable without a Catalog / Inventory Groups edit (adding a
// model there would also put it in the Store catalog or under drawer
// stock tracking, which a device model must not be).
import { DEVICE_MODEL_GROUPS, DEVICE_MODELS } from '../core/constants.js';

export const CUSTOM_DEVICE_MODELS_KEY = 'amolnama_custom_device_models_v1';
export const DEVICE_MODEL_CATEGORIES = ['Handset', 'Alo', 'Device'];

export function normalizeModelName(value) {
    return String(value === null || value === undefined ? '' : value)
        .trim().replace(/\s+/g, ' ');
}

export function modelKey(value) {
    return normalizeModelName(value).toLowerCase();
}

const BUILT_IN_KEYS = new Set(DEVICE_MODELS.map(modelKey));

export function isBuiltInDeviceModel(value) {
    return BUILT_IN_KEYS.has(modelKey(value));
}

function defaultStorage() {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            return window.localStorage;
        }
    } catch (_) { /* storage blocked: lists still work without it */ }
    try {
        if (typeof localStorage !== 'undefined') return localStorage;
    } catch (_) { /* ignore */ }
    return null;
}

// Keep only well-formed, non-duplicate custom models. A name that is
// already a built-in model is dropped: the built-in entry wins.
export function cleanCustomDeviceModels(list) {
    const seen = new Set();
    const out = [];
    for (const entry of Array.isArray(list) ? list : []) {
        const name = normalizeModelName(entry?.name);
        const category = DEVICE_MODEL_CATEGORIES.includes(entry?.category)
            ? entry.category : '';
        const key = modelKey(name);
        if (!name || name.length > 80 || !category) continue;
        if (/^[=+\-@\t]/.test(name)) continue;
        if (BUILT_IN_KEYS.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push({ name, category });
    }
    return out;
}

export function loadCustomDeviceModels(storage = defaultStorage()) {
    try {
        const raw = storage?.getItem(CUSTOM_DEVICE_MODELS_KEY);
        return cleanCustomDeviceModels(raw ? JSON.parse(raw) : []);
    } catch (_) {
        return [];
    }
}

export function customDeviceModelNames(storage = defaultStorage()) {
    return loadCustomDeviceModels(storage).map(m => m.name);
}

// Remember a model after its Stock In succeeds. Returns the stored
// list. Saving is best-effort: a blocked/full localStorage must never
// fail a Stock In that already reached the Sheet.
export function rememberCustomDeviceModel(model, storage = defaultStorage()) {
    const current = loadCustomDeviceModels(storage);
    const next = cleanCustomDeviceModels([...current, model]);
    try {
        storage?.setItem(CUSTOM_DEVICE_MODELS_KEY, JSON.stringify(next));
    } catch (_) { /* best effort only */ }
    return next;
}

// Built-in groups with this device's custom models merged into their
// category group. Extra names (Catalog / Inventory Groups) keep their
// existing "Other Models" group and never duplicate a known model.
export function mergedDeviceModelGroups({
    customModels = loadCustomDeviceModels(),
    extraModels = []
} = {}) {
    const groups = DEVICE_MODEL_GROUPS.map(g => ({
        label: g.label, models: [...g.models]
    }));
    const known = new Set(DEVICE_MODELS.map(modelKey));
    for (const model of cleanCustomDeviceModels(customModels)) {
        const group = groups.find(g => g.label === model.category);
        if (!group || known.has(modelKey(model.name))) continue;
        known.add(modelKey(model.name));
        group.models.push(model.name);
    }
    const extra = [];
    for (const name of extraModels || []) {
        const model = normalizeModelName(name);
        if (!model || known.has(modelKey(model))) continue;
        known.add(modelKey(model));
        extra.push(model);
    }
    if (extra.length) {
        groups.push({ label: 'Other Models', models: extra.sort() });
    }
    return groups;
}

// Search match: every typed word must appear in the model name, so
// "redmi 15c 6/128" narrows instead of needing the exact full name.
export function matchesModelSearch(name, query) {
    const q = normalizeModelName(query).toLowerCase();
    if (!q) return true;
    const haystack = normalizeModelName(name).toLowerCase();
    return q.split(' ').every(token => haystack.includes(token));
}

export function filterDeviceModelGroups(groups, query) {
    return (groups || [])
        .map(g => ({
            label: g.label,
            models: (g.models || []).filter(m => matchesModelSearch(m, query))
        }))
        .filter(g => g.models.length > 0);
}

export function filterModelNames(names, query) {
    return (names || []).filter(m => matchesModelSearch(m, query));
}

// Exact existing name for typed text (case/space-insensitive), or ''.
// The registry spelling wins, so "gdl  g2" saves as "GDL G2".
export function exactModelMatch(names, value) {
    const key = modelKey(value);
    if (!key) return '';
    return (names || []).find(name => modelKey(name) === key) || '';
}

// Category for a model first typed in Stock In (Eric, 2027-01-02:
// no Add option, no category field — lifting auto-adds the model).
// Alo-branded names are Alo, router/modem names are Device, every
// other new model is a Handset.
export function inferModelCategory(value) {
    const name = normalizeModelName(value);
    if (/^alo\b/i.test(name)) return 'Alo';
    if (/\b(router|modem)\b/i.test(name)) return 'Device';
    return 'Handset';
}

// One field for search + select (Eric, 2027-01-02): typing filters
// the suggestion list under the same input, tapping a suggestion
// fills the exact name. Free text stays in the field, so Stock In
// can auto-add a new model on save.
export function attachModelCombobox(input, list, {
    getOptions = () => [],
    onInput = () => {}
} = {}) {
    if (!input || !list) return;
    input._modelOptions = getOptions;
    input._modelOnInput = onInput;
    if (input.dataset.comboboxBound) return;
    input.dataset.comboboxBound = 'true';

    const hide = () => {
        list.hidden = true;
        list.innerHTML = '';
        input.setAttribute('aria-expanded', 'false');
    };
    const render = () => {
        const options = input._modelOptions() || [];
        const matches = filterModelNames(options, input.value).slice(0, 40);
        if (!matches.length
            || (matches.length === 1
                && modelKey(matches[0]) === modelKey(input.value))) {
            hide();
            return;
        }
        list.innerHTML = '';
        for (const name of matches) {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = 'model-combobox-option';
            option.setAttribute('role', 'option');
            option.textContent = name;
            option.addEventListener('pointerdown', (event) => {
                event.preventDefault();
                input.value = name;
                hide();
                input._modelOnInput();
            });
            list.appendChild(option);
        }
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
    };
    input.addEventListener('focus', render);
    input.addEventListener('input', () => {
        render();
        input._modelOnInput();
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') hide();
        if (event.key === 'Enter' && !list.hidden) {
            const first = list.querySelector('.model-combobox-option');
            if (first) {
                event.preventDefault();
                input.value = first.textContent;
                hide();
                input._modelOnInput();
            }
        }
    });
    input.addEventListener('blur', () => setTimeout(hide, 150));
}
