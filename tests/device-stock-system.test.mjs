import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

// Minimal browser globals for modules that bind UI helpers on import.
globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
};
globalThis.document = {
    body: { appendChild: () => {}, classList: { add: () => {}, remove: () => {} } },
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    activeElement: null,
    getElementById: () => null,
    createElement: () => ({
        style: {}, dataset: {}, classList: { add: () => {}, remove: () => {} },
        setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
};
globalThis.localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {}
};

const { DEVICE_MODEL_GROUPS, DEVICE_MODELS, STOCK_IN_ITEMS } =
    await import('../src/core/constants.js');
const deviceModels = await import('../src/features/device-models.js');
const transfers = await import('../src/features/transfers.js');
const stockIn = await import('../src/features/stock-in.js');
const { hashString } = await import('../src/utils/sheet-endpoint.js');
const { unknownDeviceModels } = await import('../src/features/eod/submit.js');
const { UPDATE_NOTICES } = await import('../src/utils/update-notices.js');

const memStorage = () => {
    const m = new Map();
    return {
        getItem: k => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        map: m
    };
};

test('exact 157 models: Handset 149 + Device 2 + Alo 6, no duplicates', () => {
    assert.deepEqual(DEVICE_MODEL_GROUPS.map(g => [g.label, g.models.length]),
        [['Handset', 149], ['Device', 2], ['Alo', 6]]);
    assert.equal(DEVICE_MODELS.length, 157);
    assert.equal(new Set(DEVICE_MODELS.map(m => m.toLowerCase())).size, 157);
    // Locks the exact registry names and order from the Items audit.
    assert.equal(
        crypto.createHash('sha256')
            .update(JSON.stringify(DEVICE_MODELS)).digest('hex'),
        '1bd7e7f48a0a71314d0b3e70eb7806a2d43aae5b115c4fb5e4a156118c305f09');
    // Exact spelling/spacing kept, old generic seed names gone.
    for (const model of ['TECNO 40 5G  4/128', 'TECNO SPARK 40 6 /128',
        'HONER 6C 6/256', 'INFINX SMART 10 PLUS 4/128',
        'Motorolla A 300', 'Nokia 110 Power', 'Alo Remote Switch']) {
        assert.ok(DEVICE_MODELS.includes(model), model);
    }
    for (const model of ['BENCO', 'Alo CC Camera A3A', 'Nokia 110']) {
        assert.equal(DEVICE_MODELS.includes(model), false, model);
    }
    for (const model of DEVICE_MODELS) {
        assert.equal(STOCK_IN_ITEMS.filter(i => i === model).length, 1, model);
    }
});

test('search filters by every typed word; no match is empty', () => {
    const groups = deviceModels.mergedDeviceModelGroups({ customModels: [] });
    const redmi = deviceModels.filterDeviceModelGroups(groups, 'redmi 15c 6/128');
    assert.deepEqual(redmi, [{ label: 'Handset', models: ['REDMI 15C 6/128'] }]);
    assert.deepEqual(
        deviceModels.filterModelNames(DEVICE_MODELS, 'alo tracker pro'),
        ['Alo Vehicle Tracker Pro']);
    assert.deepEqual(deviceModels.filterModelNames(DEVICE_MODELS, 'zzzz'), []);
    assert.equal(deviceModels.filterModelNames(DEVICE_MODELS, '').length, 157);
});

test('custom model: remembered locally, merged into both lists, searchable', () => {
    const storage = memStorage();
    const stored = deviceModels.rememberCustomDeviceModel(
        { name: '  Walton   New X1 ', category: 'Handset' }, storage);
    assert.deepEqual(stored, [{ name: 'Walton New X1', category: 'Handset' }]);
    assert.deepEqual(deviceModels.loadCustomDeviceModels(storage), stored);
    // Duplicate, built-in and bad-category entries never store twice.
    deviceModels.rememberCustomDeviceModel(
        { name: 'walton new x1', category: 'Alo' }, storage);
    deviceModels.rememberCustomDeviceModel(
        { name: 'GDL G2', category: 'Handset' }, storage);
    deviceModels.rememberCustomDeviceModel(
        { name: 'Other Phone', category: 'Phone' }, storage);
    assert.equal(deviceModels.loadCustomDeviceModels(storage).length, 1);

    const saleOptions = transfers.deviceModelOptions(
        { globalCatalog: {}, globalInventoryGroups: [] },
        { customModels: stored });
    assert.ok(saleOptions.includes('Walton New X1'));
    assert.equal(saleOptions.length, 158);
    const saleGroups = transfers.deviceModelGroups(
        { globalCatalog: {}, globalInventoryGroups: [] },
        { customModels: stored });
    assert.ok(saleGroups.find(g => g.label === 'Handset')
        .models.includes('Walton New X1'));

    const stockOptions = stockIn.stockInItemOptions(
        { globalCatalog: {}, globalInventoryGroups: [] },
        { customModels: stored });
    assert.ok(stockOptions.includes('Walton New X1'));
    assert.deepEqual(
        deviceModels.filterModelNames(stockOptions, 'walton x1'),
        ['Walton New X1']);
    // Corrupt local copy never breaks the lists.
    storage.setItem(deviceModels.CUSTOM_DEVICE_MODELS_KEY, 'not-json');
    assert.deepEqual(deviceModels.loadCustomDeviceModels(storage), []);
});

test('Stock In payload: old payload and hash unchanged without new model', () => {
    const actor = { uid: 'uid-1', name: 'Rafi', role: 'admin' };
    const input = {
        date: '31/12/2026', item: 'GDL G2', qty: 3,
        liftingPrice: 1000, invoice: 'INV-1'
    };
    const { ok, payload } = stockIn.buildStockInPayload(
        input, actor, { todayStr: '31/12/2026' });
    assert.ok(ok);
    assert.equal('isNewModel' in payload, false);
    assert.equal('modelCategory' in payload, false);
    // Legacy hash input, byte for byte.
    assert.equal(payload.hash, hashString(
        ['2026-12-31', 'GDL G2', '3', '1000', 'INV-1', 'uid-1'].join('|')));
    const audit = stockIn.buildStockInAudit(payload, actor, 'verified');
    assert.equal('isNewModel' in audit.details, false);
    // Exact registry spacing survives into the payload.
    const exact = stockIn.buildStockInPayload(
        { ...input, item: 'TECNO 40 5G  4/128' }, actor,
        { todayStr: '31/12/2026' });
    assert.equal(exact.payload.item, 'TECNO 40 5G  4/128');
});

test('Stock In payload: new model fields, hash, validation', () => {
    const actor = { uid: 'uid-1', name: 'Rafi', role: 'admin' };
    const input = {
        date: '31/12/2026', item: 'Walton New X1', qty: 2,
        liftingPrice: 9000, invoice: 'INV-2',
        isNewModel: true, modelCategory: 'Handset'
    };
    const { ok, payload } = stockIn.buildStockInPayload(
        input, actor, { todayStr: '31/12/2026' });
    assert.ok(ok);
    assert.equal(payload.isNewModel, true);
    assert.equal(payload.modelCategory, 'Handset');
    const plain = stockIn.buildStockInPayload(
        { ...input, isNewModel: false, modelCategory: 'Handset' }, actor,
        { todayStr: '31/12/2026' }).payload;
    assert.equal('isNewModel' in plain, false);
    assert.notEqual(payload.hash, plain.hash);
    assert.notEqual(payload.stockInId, plain.stockInId);
    const otherCategory = stockIn.buildStockInPayload(
        { ...input, modelCategory: 'Device' }, actor,
        { todayStr: '31/12/2026' }).payload;
    assert.notEqual(payload.hash, otherCategory.hash);
    const audit = stockIn.buildStockInAudit(payload, actor, 'verified');
    assert.equal(audit.details.isNewModel, true);
    assert.equal(audit.details.modelCategory, 'Handset');

    // No category field in UI: category is inferred from the name.
    const noCategory = stockIn.buildStockInPayload(
        { ...input, modelCategory: '' }, actor, { todayStr: '31/12/2026' });
    assert.equal(noCategory.ok, true);
    assert.equal(noCategory.payload.modelCategory, 'Handset');
    assert.equal(noCategory.payload.hash, payload.hash);
    const alo = stockIn.buildStockInPayload(
        { ...input, item: 'Alo Camera X9', modelCategory: '' }, actor,
        { todayStr: '31/12/2026' });
    assert.equal(alo.payload.modelCategory, 'Alo');
    const router = stockIn.buildStockInPayload(
        { ...input, item: 'New Pocket Router 2', modelCategory: '' }, actor,
        { todayStr: '31/12/2026' });
    assert.equal(router.payload.modelCategory, 'Device');
    const noName = stockIn.buildStockInPayload(
        { ...input, item: '  ' }, actor, { todayStr: '31/12/2026' });
    assert.equal(noName.ok, false);
    assert.match(noName.errors.join(' '), /Enter item or model/i);
    // Typed existing name is never new: plain legacy payload.
    const duplicate = stockIn.buildStockInPayload(
        { ...input, item: 'gdl g2' }, actor, { todayStr: '31/12/2026' });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.payload.item, 'GDL G2');
    assert.equal('isNewModel' in duplicate.payload, false);
});

test('UI: one Item / Model field, no Add option, auto-add on save', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    for (const id of ['mgr-cash-handset-model', 'mgr-cash-model-list',
        'mgr-cash-model-hint', 'stock-in-item', 'stock-in-item-list',
        'stock-in-item-hint']) {
        assert.ok(html.includes(`id="${id}"`), id);
    }
    // Separate search fields and the Add/new-model block are gone.
    for (const gone of ['mgr-cash-model-search', 'stock-in-search',
        'stock-in-new-model', '+ New model', 'Search Model',
        'New Model Name']) {
        assert.equal(html.includes(gone), false, gone);
    }
    assert.match(html, /<input type="text" id="stock-in-item"/);
    assert.match(html, /<input type="text" id="mgr-cash-handset-model"/);
    assert.match(html, /placeholder="Search or type model"/);
    assert.match(html, /placeholder="Search or select model"/);

    const sale = fs.readFileSync('src/features/transfers.js', 'utf8');
    assert.match(sale, /attachModelCombobox\(/);
    assert.match(sale, /exactModelMatch\(\s*deviceModelOptions\(\),/);
    assert.match(sale, /Select existing model\. New model: Stock In first\./);
    assert.match(fs.readFileSync('src/features/cash-actions.js', 'utf8'),
        /Select existing model\. New model: Stock In first\./);
    assert.equal(sale.includes('+ New model'), false);

    const stock = fs.readFileSync('src/features/stock-in.js', 'utf8');
    assert.match(stock, /attachModelCombobox\(/);
    assert.match(stock, /exactModelMatch\(stockInOptions, typed\)/);
    assert.match(stock, /isNewModel: true,\s*modelCategory: inferModelCategory\(typed\)/);
    assert.match(stock, /adds on save/);
    assert.match(stock, /rememberCustomDeviceModel\(\{/);
    assert.equal(stock.includes('+ New model'), false);
    assert.equal(stock.includes('NEW_MODEL_VALUE'), false);

    // Combobox helpers: exact match canonicalises, category infers.
    assert.equal(deviceModels.exactModelMatch(DEVICE_MODELS, 'gdl  g2'), 'GDL G2');
    assert.equal(deviceModels.exactModelMatch(DEVICE_MODELS, 'GDL'), '');
    assert.equal(deviceModels.inferModelCategory('Alo Camera X9'), 'Alo');
    assert.equal(deviceModels.inferModelCategory('Pocket Router 2'), 'Device');
    assert.equal(deviceModels.inferModelCategory('Walton X1'), 'Handset');

    const notice = UPDATE_NOTICES.find(
        n => n.id === '2027-01-02-device-model-search');
    assert.ok(notice);
    assert.deepEqual(notice.lines, [
        'Item / Model: type to search, tap the exact model.',
        'New model? Type it in Stock In — saving adds it.'
    ]);
});

test('unknown model warning remains; known and custom models do not warn', () => {
    const payload = { devices: [
        { item: 'Nokia 110', qty: 1, price: 3099 },
        { item: 'Nokia 110 Power', qty: 1, price: 3199 },
        { item: 'Walton New X1', qty: 1, price: 9999 }
    ]};
    assert.deepEqual(unknownDeviceModels(payload),
        ['Nokia 110', 'Walton New X1']);
    assert.deepEqual(unknownDeviceModels(payload, ['Walton New X1']),
        ['Nokia 110']);
    const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
    assert.match(ui, /customDeviceModelNames\(\)/);
    assert.match(ui, /Unknown model:.*profit wrong until Stock In/);
});
