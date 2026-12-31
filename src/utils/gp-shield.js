// GP Shield (Eric, 2026-12-31): one GP Shield entry is the sale.
// It auto-counts as 51 taka Powerload (ERS) per qty; agents do not give
// a separate 51 taka ERS entry. The live catalog item is custom-made in
// Firestore with price 0, so the price is enforced here in code — display,
// entry and drawer cash all use 51 without any catalog edit.
export const GP_SHIELD_PRICE = 51;

export function isGpShieldName(name) {
    return /^(gp|grameenphone)\s*shield$/i
        .test(String(name || '').trim().replace(/\s+/g, ' '));
}

export function isGpShieldItem(item) {
    if (!item) return false;
    return isGpShieldName(item.name) || isGpShieldName(item.trackAs);
}

// Enforced unit price for a catalog item (GP Shield always 51).
export function catalogUnitPrice(item, storedPrice) {
    return isGpShieldItem(item) ? GP_SHIELD_PRICE : storedPrice;
}
