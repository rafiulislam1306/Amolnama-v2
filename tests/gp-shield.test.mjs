import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GP_SHIELD_PRICE, catalogUnitPrice, isGpShieldName } from '../src/utils/gp-shield.js';
import { defaultCatalog } from '../src/core/constants.js';

test('GP Shield: enforced 51 price beats stored catalog 0, other items untouched', () => {
    assert.equal(GP_SHIELD_PRICE, 51);
    assert.equal(catalogUnitPrice({ name: 'GP Shield', price: 0 }, 0), 51);
    assert.equal(catalogUnitPrice({ name: 'Custom', trackAs: 'GP Shield' }, 0), 51);
    assert.equal(catalogUnitPrice({ name: 'Prime', price: 400 }, 400), 400);
    assert.equal(catalogUnitPrice({ name: 'FOC Regular', price: 0 }, 0), 0);
    assert.ok(isGpShieldName('GP Shield') && isGpShieldName('Grameenphone Shield'));
    assert.ok(!isGpShieldName('GP 50 Tk Card'));
    const shield = Object.values(defaultCatalog).find(i => i.name === 'GP Shield');
    assert.equal(shield.price, 51);
    assert.equal(shield.cat, 'service');
});

test('GP Shield: entry paths enforce 51 x qty (tap, quantity, central save)', () => {
    const tx = fs.readFileSync(new URL('../src/features/transactions.js', import.meta.url), 'utf8');
    assert.match(tx, /selectItem\(itemName, price\) \{\s+if \(isGpShieldName\(itemName\)\) price = GP_SHIELD_PRICE;/);
    assert.match(tx, /instantSaveItem\(itemName, price\) \{\s+if \(isGpShieldName\(itemName\)\) price = GP_SHIELD_PRICE;/);
    assert.match(tx, /amount = enforced;/);
    const catalog = fs.readFileSync(new URL('../src/features/catalog.js', import.meta.url), 'utf8');
    assert.match(catalog, /catalogUnitPrice\(item,/);
});
