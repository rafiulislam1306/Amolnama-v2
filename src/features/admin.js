// src/features/admin.js
import { collection, doc, setDoc, getDoc, getDocs, updateDoc, deleteDoc, deleteField, query, where, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { getStrictDate, formatToGBDate, generateReceiptNo, generateTxId, escapeHtml, escapeJsSingleQuote, formatUserIdentifier, isApprovedUser, safeImageUrl, sanitizePhoneForTel, num, roundMoney, generateUuid, getBusinessISODate } from '../utils/helpers.js';
import { showAppAlert, showFlashMessage, openModal, closeModal, refreshCustomDropdowns, setButtonLoading, markInputError, clearInputError, scrollPillIntoView } from '../utils/ui-helpers.js';
import { getPhysicalItems, getInventoryChange, getNormalizedTrackAs } from './inventory.js';
import { DEFAULT_LOW_STOCK_THRESHOLD, normalizeThreshold, parseOptionalItemThreshold } from '../utils/stock-alerts.js';
import { canStartImpersonation, requireRealRole, getRealRole, getImpersonationAuditMeta, DEFAULT_AVATAR_SVG } from '../utils/impersonation.js';
import { ReadCache, invalidateUserCaches, invalidateDeskCaches } from '../utils/read-cache.js';
import { writeGuardedTransactions, isStockGuardError } from './stock-guard-write.js';
import { selectTodaysOpenSessions, resolveDrawerDisplay, isPersonalDrawerId, isAgentLessSession, isEmptySession } from '../utils/desk-session.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { isAdminRole, normalizeRole } from '../utils/roles.js';
import { SHEET_PRIVATE_PATH, sheetEndpointSavePlan } from '../utils/sheet-endpoint.js';
import { roleLabel, userStatus, userDisplayTitle, validateNickname, sortUsersForManagement, matchesUserRoleFilter, countUsersByFilter, validateUserDelete, userActivityLine, findDuplicateGroups, duplicateUids, validateApprovalIdentity } from '../utils/user-management.js';

let isSaving = false;
let cachedUsersForManagement = [];
let activeUserRoleFilter = 'all';
let activeAdminCatalogCategory = 'all';
const busyUserActions = new Set(); // double-submit guard per user card

// ==========================================
//   PRIVILEGE GUARDS + AUDIT (P1-4/P2-5)
// ==========================================
// Every privileged admin action checks the REAL signed-in role, never the
// effective/impersonated role: acting as a floor agent must not strip an
// admin of admin tools, and acting as an admin must never grant them.
// (Client guards are UX/defense-in-depth; Firestore rules are the barrier.)
// Pre-upgrade rule restored 2026-12-16: admin tools are Center Admin only
// (System Owner is an observer and does not get admin tools).
function guardRealRole(roles = ['admin'], message = 'Admin only.') {
    if (requireRealRole(AppState, roles)) return true;
    showAppAlert('Access Denied', message);
    return false;
}

function realActor() {
    return {
        uid: AppState.realUser?.uid || AppState.currentUser?.uid || '',
        name: AppState.realUserNickname || AppState.realUserDisplayName || AppState.realUser?.displayName || AppState.userNickname || AppState.userDisplayName || 'Admin'
    };
}

/**
 * Best-effort audit trail for admin changes (P2-5): audit_logs/{uuid}
 * { action, byUid, byName, at, details, ...impersonation meta }.
 * Never blocks or fails the action it describes.
 */
export async function writeAuditLog(action, details = {}) {
    try {
        const actor = realActor();
        if (!actor.uid) return false;
        await setDoc(doc(db, 'audit_logs', generateUuid()), {
            action: String(action || 'admin_action'),
            byUid: actor.uid,
            byName: actor.name,
            byRole: getRealRole(AppState),
            at: serverTimestamp(),
            dateStr: getStrictDate(),
            details: details && typeof details === 'object' ? details : { value: String(details) },
            ...(getImpersonationAuditMeta(AppState) || {})
        });
        return true;
    } catch (err) {
        console.warn('Audit log write failed (non-blocking):', err?.code || err);
        return false;
    }
}

/** Commits batch operations in chunks under Firestore's 500-op limit. */
async function commitChunked(ops, chunkSize = 400) {
    for (let i = 0; i < ops.length; i += chunkSize) {
        const batch = writeBatch(db);
        ops.slice(i, i + chunkSize).forEach(op => op(batch));
        await batch.commit();
    }
}

/**
 * Deletes transaction docs with a trash_audit tombstone per doc (snapshot +
 * who/when/why) so admin bulk deletes are recoverable/auditable. If the
 * tombstone write is rejected (e.g. rules not yet deployed), falls back to
 * plain deletes rather than breaking the admin's shift, and records the
 * fallback in audit_logs.
 */
async function deleteTxDocsWithTombstones(txDocs, reason) {
    const docs = Array.isArray(txDocs) ? txDocs : [];
    if (docs.length === 0) return 0;
    const actor = realActor();
    const tombstoneOps = [];
    docs.forEach(d => {
        const data = typeof d.data === 'function' ? d.data() : (d.data || {});
        tombstoneOps.push(batch => batch.set(doc(db, 'trash_audit', generateUuid()), {
            txId: d.id,
            deletedByUid: actor.uid,
            deletedByName: actor.name,
            permanentlyDeletedByUid: actor.uid,
            permanentlyDeletedBy: actor.name,
            deletedAt: serverTimestamp(),
            reason: String(reason || 'admin_delete'),
            snapshot: data,
            ...(getImpersonationAuditMeta(AppState) || {})
        }));
        tombstoneOps.push(batch => batch.delete(doc(db, 'transactions', d.id)));
    });
    try {
        await commitChunked(tombstoneOps, 400); // 200 docs per batch (2 ops each)
    } catch (err) {
        console.warn('Tombstone delete failed, falling back to plain delete:', err?.code || err);
        await commitChunked(docs.map(d => batch => batch.delete(doc(db, 'transactions', d.id))));
        await writeAuditLog('tx_delete_tombstone_fallback', { reason, count: docs.length, error: err?.code || 'unknown' });
    }
    return docs.length;
}

/**
 * Hierarchy protection for user-config changes (P2-4). Pure and exported
 * for tests. `users` is the loaded staff list (may be empty when unknown;
 * last-admin checks then only use what is known).
 */
export function validateUserConfigChange({ actorUid, actorRole, targetUid, targetCurrentRole = 'user', newRole = 'user', users = [], newApproved = true, newDisabled = false, targetCurrentlyApproved = true }) {
    const fail = (reason) => ({ ok: false, reason });
    const actor = normalizeRole(actorRole);
    const targetRole = normalizeRole(targetCurrentRole);
    const nextRole = normalizeRole(newRole);
    if (!isAdminRole(actor)) return fail('Center Admin only.');
    const validRoles = ['user', 'manager', 'center_manager', 'admin', 'super_admin', 'owner'];
    if (!validRoles.includes(nextRole)) return fail('Invalid role.');
    // Only a Super Admin may change a Super Admin account (role,
    // approval or disabled state) — a regular admin saving the card
    // must never silently demote/disable it.
    if (targetRole === 'super_admin' && actor !== 'super_admin'
        && (nextRole !== 'super_admin' || newApproved === false || newDisabled === true)) {
        return fail('Super Admin only.');
    }
    // Pre-upgrade rule: a Center Admin may promote to / change System Owner.
    const isSelf = actorUid && targetUid && actorUid === targetUid;
    if (isSelf && targetRole === 'super_admin' && nextRole !== 'super_admin') {
        return fail('Cannot demote yourself. Ask another Super Admin.');
    }
    if (isSelf && !['admin', 'super_admin', 'owner'].includes(nextRole)) {
        return fail('Cannot demote yourself. Ask another Center Admin.');
    }
    if (isSelf && (newApproved === false || newDisabled === true)) {
        return fail('Cannot disable or unapprove yourself.');
    }
    const list = Array.isArray(users) ? users : [];
    // Owner is observer and cannot manage users — only admin counts,
    // else demoting the sole admin to owner locks user management.
    const countsAsAdmin = (role, approved, disabled) => isAdminRole(role) && approved !== false && disabled !== true;
    if (countsAsAdmin(targetRole, targetCurrentlyApproved, false)
        && !countsAsAdmin(nextRole, newApproved, newDisabled)
        && list.length > 0) {
        const remaining = list.filter(u => u && u.id !== targetUid
            && countsAsAdmin(u.role || 'user', u.approved, u.disabled === true)).length;
        if (remaining === 0) return fail('Last Approved Center Admin. Promote someone first.');
    }
    return { ok: true, reason: '' };
}

// ==========================================
//   ADMIN CATALOG & INVENTORY SETTINGS
// ==========================================
function syncCatalogDraftFromDom() {
    let orderCounter = 1;
    document.querySelectorAll('.admin-row').forEach(row => {
        const key = row.getAttribute('data-key');
        if (AppState.globalCatalog[key]) {
            if (row.classList.contains('deleted-row')) {
                AppState.globalCatalog[key].isActive = false;
            } else {
                const nameVal = row.querySelector('.i-name')?.value ?? AppState.globalCatalog[key].name;
                AppState.globalCatalog[key].name = nameVal;
                AppState.globalCatalog[key].display = nameVal;
                AppState.globalCatalog[key].price = Math.min(1000000, Math.max(0, roundMoney(row.querySelector('.i-price')?.value)));
                AppState.globalCatalog[key].cat = row.querySelector('.i-cat')?.value || AppState.globalCatalog[key].cat;
                AppState.globalCatalog[key].trackAs = row.querySelector('.i-track')?.value ?? AppState.globalCatalog[key].trackAs;
                const lowStockEl = row.querySelector('.i-low-stock');
                if (lowStockEl) {
                    const parsedThresh = parseOptionalItemThreshold(lowStockEl.value);
                    if (parsedThresh === null) {
                        delete AppState.globalCatalog[key].lowStockThreshold;
                    } else if (!Number.isNaN(parsedThresh)) {
                        AppState.globalCatalog[key].lowStockThreshold = parsedThresh;
                    }
                }
                AppState.globalCatalog[key].managerOnly = row.querySelector('.i-manager-only') ? row.querySelector('.i-manager-only').checked : false;
                AppState.globalCatalog[key].order = orderCounter++;
            }
        }
    });
}

export function clearAdminSearch() {
    const input = document.getElementById('admin-search');
    if (input) {
        input.value = '';
        if (typeof input.focus === 'function') input.focus();
    }
    const clearBtn = document.getElementById('admin-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    filterAdminCatalog();
}

export function filterAdminCatalogByCategory(cat = 'all', pillEl = null) {
    activeAdminCatalogCategory = cat || 'all';
    document.querySelectorAll('#modal-settings [data-admin-cat]').forEach(p => {
        const isMatch = pillEl ? (p === pillEl) : (p.getAttribute('data-admin-cat') === activeAdminCatalogCategory);
        p.classList.toggle('active', isMatch);
        p.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    });
    if (pillEl) scrollPillIntoView(pillEl);
    filterAdminCatalog();
}

export function resetAdminCatalogFilters() {
    const input = document.getElementById('admin-search');
    if (input) input.value = '';
    const clearBtn = document.getElementById('admin-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    filterAdminCatalogByCategory('all');
}

export function filterAdminCatalog() {
    const input = document.getElementById('admin-search');
    const text = input ? input.value.toLowerCase().trim() : '';
    const clearBtn = document.getElementById('admin-search-clear');
    if (clearBtn) clearBtn.classList.toggle('visible', text.length > 0);

    const container = document.getElementById('settings-list-container');
    if (!container) return;

    let visibleCount = 0;
    let totalActiveCount = 0;
    const children = Array.from(container.children);
    let currentGroupHeader = null;
    let currentGroupVisibleCount = 0;

    children.forEach(el => {
        if (el.getAttribute && el.getAttribute('data-catalog-group') === 'true') {
            if (currentGroupHeader) {
                currentGroupHeader.style.display = currentGroupVisibleCount > 0 ? 'flex' : 'none';
            }
            currentGroupHeader = el;
            currentGroupVisibleCount = 0;
        } else if (el.classList && el.classList.contains('admin-row-card')) {
            if (el.classList.contains('deleted-row')) {
                el.style.display = 'none';
                return;
            }
            totalActiveCount++;
            const rowCat = el.querySelector('.i-cat')?.value || el.getAttribute('data-cat') || '';
            const matchesCat = activeAdminCatalogCategory === 'all' || rowCat === activeAdminCatalogCategory;
            const nameVal = el.querySelector('.i-name')?.value?.toLowerCase() || '';
            const trackVal = el.querySelector('.i-track')?.value?.toLowerCase() || '';
            const priceVal = String(el.querySelector('.i-price')?.value || '').toLowerCase();
            const matchesSearch = !text || nameVal.includes(text) || trackVal.includes(text) || priceVal.includes(text);
            const matches = matchesCat && matchesSearch;
            el.style.display = matches ? 'flex' : 'none';
            if (matches) {
                visibleCount++;
                currentGroupVisibleCount++;
            }
        }
    });

    if (currentGroupHeader) {
        currentGroupHeader.style.display = currentGroupVisibleCount > 0 ? 'flex' : 'none';
    }

    const isFiltered = activeAdminCatalogCategory !== 'all' || text.length > 0;
    const countBar = document.getElementById('admin-catalog-count-bar');
    if (countBar) {
        if (totalActiveCount === 0) {
            countBar.style.display = 'none';
        } else {
            countBar.style.display = 'flex';
            countBar.innerHTML = isFiltered
                ? `<span>${visibleCount}/${totalActiveCount} catalog items</span><button type="button" class="ledger-reset-link" onclick="Amolnama.resetAdminCatalogFilters()">Reset Filters</button>`
                : `<span>${totalActiveCount} active catalog item${totalActiveCount === 1 ? '' : 's'}</span>`;
        }
    }

    const emptyEl = document.getElementById('admin-catalog-empty');
    if (emptyEl) {
        emptyEl.style.display = (visibleCount === 0 && isFiltered) ? 'block' : 'none';
    }
}

export function toggleAddForm() {
    if (!guardRealRole()) return;
    const f = document.getElementById('admin-add-form');
    if (!f) return;
    f.style.display = f.style.display === 'none' ? 'block' : 'none'; 
}

export function renderInventoryGroupsAdmin() {
    const groupsEl = document.getElementById('admin-inventory-groups');
    if (groupsEl) {
        if (AppState.globalInventoryGroups.length === 0) {
            groupsEl.innerHTML = `<span style="font-size: 0.8rem; color: var(--text-secondary);">No SKUs yet.</span>`;
        } else {
            let html = '';
            AppState.globalInventoryGroups.forEach((group, index) => {
                html += `<span class="admin-sku-chip">
                    ${escapeHtml(group)} 
                    <button type="button" class="admin-sku-remove-btn" onclick="removeInventoryGroup(${index})" title="Remove SKU" aria-label="Remove SKU ${escapeHtml(group)}">✕</button>
                </span>`;
            });
            groupsEl.innerHTML = html;
        }
    }
    populateTrackAsDropdowns();
}

export function addInventoryGroup() {
    if (!guardRealRole()) return;
    const input = document.getElementById('new-inv-group-name');
    if (!input) return;
    clearInputError(input);
    const val = input.value.trim();
    if (!val) {
        markInputError(input);
        showAppAlert("Invalid Input", "Enter SKU name.");
        return;
    }
    if (AppState.globalInventoryGroups.includes(val)) {
        markInputError(input);
        showAppAlert("Duplicate SKU", `"${val}" already in Master SKUs.`);
        return;
    }
    AppState.globalInventoryGroups.push(val);
    input.value = '';
    renderInventoryGroupsAdmin();
    showFlashMessage("SKU added. Tap Publish to save.");
}

export function removeInventoryGroup(index) {
    if (!guardRealRole()) return;
    if (!Number.isInteger(index) || index < 0 || index >= AppState.globalInventoryGroups.length) return;
    showAppAlert("Remove SKU", "Remove from Master SKUs? Linked buttons need reassignment.", true, () => {
        if (index < 0 || index >= AppState.globalInventoryGroups.length) return;
        AppState.globalInventoryGroups.splice(index, 1);
        renderInventoryGroupsAdmin();
        showFlashMessage("SKU removed. Tap Publish to save.");
    });
}

function buildTrackOptionsHtml(selectedVal = '') {
    let options = `<option value="" ${selectedVal === '' ? 'selected' : ''}>None (Digital/Service)</option>`;
    AppState.globalInventoryGroups.forEach(g => {
        const sel = selectedVal === g ? 'selected' : '';
        options += `<option value="${escapeHtml(g)}" ${sel}>${escapeHtml(g)}</option>`;
    });
    return options;
}

function populateTrackAsDropdowns() {
    const newSelect = document.getElementById('new-item-track');
    if (newSelect) {
        const prev = newSelect.value || '';
        newSelect.innerHTML = buildTrackOptionsHtml(prev);
        refreshCustomDropdowns(newSelect);
    }
    document.querySelectorAll('.admin-row .i-track').forEach(sel => {
        const prev = sel.value || '';
        sel.innerHTML = buildTrackOptionsHtml(prev);
        sel.value = AppState.globalInventoryGroups.includes(prev) ? prev : '';
        refreshCustomDropdowns(sel);
    });
}

export function openSettings() {
    if (!guardRealRole()) return;
    const container = document.getElementById('settings-list-container');
    container.innerHTML = '';
    const searchInput = document.getElementById('admin-search');
    if (searchInput) searchInput.value = '';
    const clearBtn = document.getElementById('admin-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    activeAdminCatalogCategory = 'all';
    document.querySelectorAll('#modal-settings [data-admin-cat]').forEach(p => {
        const isAll = p.getAttribute('data-admin-cat') === 'all';
        p.classList.toggle('active', isAll);
        p.setAttribute('aria-pressed', isAll ? 'true' : 'false');
    });
    const addForm = document.getElementById('admin-add-form');
    if (addForm) addForm.style.display = 'none';
    
    renderInventoryGroupsAdmin();
    renderUserManagementAdmin(); 
    populateAdminTransferSection();
    
    const agentsCountInput = document.getElementById('admin-transfer-agents-count');
    if (agentsCountInput) agentsCountInput.value = num(AppState.globalTransferAgentsCount, 6) || 6;

    const currentGlobalThreshold = normalizeThreshold(AppState.globalLowStockThreshold, DEFAULT_LOW_STOCK_THRESHOLD);
    const lowStockInput = document.getElementById('admin-low-stock-threshold');
    if (lowStockInput) {
        clearInputError(lowStockInput);
        lowStockInput.value = String(currentGlobalThreshold);
        if (!lowStockInput.dataset.boundLowStockSync) {
            lowStockInput.dataset.boundLowStockSync = '1';
            lowStockInput.addEventListener('input', () => {
                const liveVal = normalizeThreshold(lowStockInput.value, DEFAULT_LOW_STOCK_THRESHOLD);
                document.querySelectorAll('#settings-list-container .i-low-stock').forEach(el => {
                    el.placeholder = `Default (${liveVal})`;
                });
            });
        }
    }

    // Day Close settings (Admin only modal): show presence only —
    // endpoint URL and secret values are never displayed.
    const eodEnabledInput = document.getElementById('admin-eod-enabled');
    if (eodEnabledInput) eodEnabledInput.checked = AppState.eodReconciliation === true;
    const eodUrlInput = document.getElementById('admin-eod-endpoint-url');
    if (eodUrlInput) {
        eodUrlInput.value = '';
        eodUrlInput.placeholder = AppState.eodSheetEndpointUrl
            ? 'Saved — blank keeps it' : 'Not set';
    }
    const eodSecretInput = document.getElementById('admin-eod-secret');
    if (eodSecretInput) {
        eodSecretInput.value = '';
        eodSecretInput.placeholder = AppState.eodSheetSecret
            ? 'Saved — blank keeps it' : 'Not set';
    }
    const eodClearInput = document.getElementById('admin-eod-clear-endpoint');
    if (eodClearInput) eodClearInput.checked = false;

    const categories = [
        { id: 'new-sim', title: 'New SIMs', color: 'var(--success-text)' },
        { id: 'paid-rep', title: 'Paid Replacements', color: 'var(--warning-text)' },
        { id: 'cards', title: 'Cards', color: 'var(--purple-text)' },
        { id: 'foc', title: 'Free of Cost', color: 'var(--info-text)' },
        { id: 'service', title: 'Services', color: 'var(--accent-color)' },
        { id: 'free-action', title: 'Free Actions', color: 'var(--text-secondary)' }
    ];

    const activeItems = Object.entries(AppState.globalCatalog).map(([key, item]) => ({key, ...item})).filter(i => i.isActive).sort((a, b) => num(a.order) - num(b.order));

    categories.forEach(cat => {
        const catItems = activeItems.filter(i => i.cat === cat.id);
        if(catItems.length > 0) {
            const catHeader = document.createElement('div');
            catHeader.className = 'admin-group-title';
            catHeader.setAttribute('data-catalog-group', 'true');
            catHeader.style.color = cat.color;
            catHeader.innerText = cat.title;
            container.appendChild(catHeader);

            catItems.forEach(item => {
                const trackOptions = buildTrackOptionsHtml(item.trackAs || '');
                const userCurrency = '৳';
                const safeKey = escapeHtml(item.key);
                const row = document.createElement('div');
                row.className = 'admin-row-card admin-row';
                row.setAttribute('data-key', item.key);
                row.setAttribute('data-cat', item.cat || '');
                row.innerHTML = `
                    <div class="admin-row-header">
                        <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
                        <input type="text" class="settings-input i-name" style="flex:1; border:none; background:transparent; font-weight:800; font-size:1.02rem; color:var(--text-primary); padding:0; min-width:0; box-shadow:none;" value="${escapeHtml(item.name)}">
                        <button type="button" class="delete-btn" style="color: var(--danger-text); padding: 6px; border-radius: 8px; font-size: 1.1rem; flex-shrink: 0; display: flex; align-items: center; justify-content: center; background: var(--danger-bg); border: 1px solid var(--danger-border);" onclick="removeRow(this)" title="Delete Item" aria-label="Delete ${escapeHtml(item.name)}">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                        </button>
                    </div>
                    <div class="admin-row-body">
                        <div style="min-width: 0;">
                            <label class="admin-label">Price (${userCurrency})</label>
                            <input type="number" class="settings-input i-price" style="padding: 10px 12px; width: 100%; box-sizing: border-box; border-radius: 12px;" value="${num(item.price)}">
                        </div>
                        <div style="min-width: 0;">
                            <label class="admin-label">Category</label>
                            <select class="settings-input i-cat" style="padding: 10px 12px; width: 100%; box-sizing: border-box; border-radius: 12px;">
                                <option value="new-sim" ${item.cat==='new-sim'?'selected':''}>New SIM</option>
                                <option value="paid-rep" ${item.cat==='paid-rep'?'selected':''}>Paid Replacement</option>
                                <option value="cards" ${item.cat==='cards'?'selected':''}>Cards</option>
                                <option value="foc" ${item.cat==='foc'?'selected':''}>FOC</option>
                                <option value="service" ${item.cat==='service'?'selected':''}>Service</option>
                                <option value="free-action" ${item.cat==='free-action'?'selected':''}>Free Action</option>
                            </select>
                        </div>
                        <div style="min-width: 0;">
                            <label class="admin-label">Deducts from Stock:</label>
                            <select class="settings-input i-track" style="padding: 10px 12px; width: 100%; box-sizing: border-box; border-radius: 12px;">
                                ${trackOptions}
                            </select>
                        </div>
                        <div style="min-width: 0;">
                            <label class="admin-label">Low-Stock Below (Qty)</label>
                            <input type="number" min="0" step="1" inputmode="numeric" class="settings-input i-low-stock" style="padding: 10px 12px; width: 100%; box-sizing: border-box; border-radius: 12px;" placeholder="Default (${currentGlobalThreshold})" value="${item.lowStockThreshold !== undefined && item.lowStockThreshold !== null ? num(item.lowStockThreshold) : ''}">
                        </div>
                        <div style="grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; margin-top: 4px; padding-top: 8px; border-top: 1px dashed var(--border-color);">
                            <input type="checkbox" class="i-manager-only" id="mgr_${safeKey}" ${item.managerOnly ? 'checked' : ''} style="width: 18px; height: 18px; cursor: pointer; accent-color: var(--danger-text);">
                            <label for="mgr_${safeKey}" class="admin-label" style="margin: 0; color: var(--danger-text); font-weight: 700; cursor: pointer; display: flex; align-items: center; gap: 4px;">
                                Restricted (Center Manager Only)
                            </label>
                        </div>
                    </div>
                `;
                container.appendChild(row); setupDragAndDrop(row); 
            });
        }
    });

    const emptyNotice = document.createElement('div');
    emptyNotice.id = 'admin-catalog-empty';
    emptyNotice.className = 'empty-state';
    emptyNotice.style.display = 'none';
    emptyNotice.style.padding = '36px 16px';
    emptyNotice.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <p>No Matching Items</p>
        <span>Try another search, or reset filter.</span>
        <button type="button" class="btn-outline" style="height: auto; padding: 8px 16px; font-size: 0.82rem; margin-top: 10px;" onclick="Amolnama.resetAdminCatalogFilters()">Reset Filters</button>
    `;
    container.appendChild(emptyNotice);

    if (typeof window.initCustomDropdowns === 'function') window.initCustomDropdowns();
    refreshCustomDropdowns();
    filterAdminCatalog();
    openModal('modal-settings');
}

let draggedEl = null;
function setupDragAndDrop(row) {
    const handle = row.querySelector('.drag-handle'); row.setAttribute('draggable', 'true');
    row.addEventListener('dragstart', () => { draggedEl = row; setTimeout(() => { if (row) row.style.opacity = '0.5'; }, 0); });
    row.addEventListener('dragend', () => { if (draggedEl) draggedEl.style.opacity = '1'; draggedEl = null; });
    row.addEventListener('dragover', (e) => { e.preventDefault(); if (!draggedEl || draggedEl === row) return; const box = row.getBoundingClientRect(); const offset = e.clientY - box.top - box.height / 2; if (offset > 0) row.parentNode.insertBefore(draggedEl, row.nextSibling); else row.parentNode.insertBefore(draggedEl, row); });
    handle.addEventListener('touchstart', () => { draggedEl = row; row.style.opacity = '0.5'; row.style.boxShadow = '0 4px 12px rgba(0,0,0,0.1)'; }, { passive: true });
    handle.addEventListener('touchmove', (e) => { if (!draggedEl) return; e.preventDefault(); const touch = e.touches[0]; const target = document.elementFromPoint(touch.clientX, touch.clientY); const targetRow = target ? target.closest('.admin-row') : null; if (targetRow && targetRow !== draggedEl) { const box = targetRow.getBoundingClientRect(); const offset = touch.clientY - box.top - box.height / 2; if (offset > 0) targetRow.parentNode.insertBefore(draggedEl, targetRow.nextSibling); else targetRow.parentNode.insertBefore(draggedEl, targetRow); } }, { passive: false });
    handle.addEventListener('touchend', () => { if(!draggedEl) return; draggedEl.style.opacity = '1'; draggedEl.style.boxShadow = 'none'; draggedEl = null; });
}

export function removeRow(btn) {
    if (!guardRealRole()) return;
    showAppAlert("Delete Item", "Delete this menu button?", true, () => {
        const row = btn.closest('.admin-row');
        if (row) {
            row.style.display = 'none';
            row.classList.add('deleted-row');
            filterAdminCatalog();
        }
    });
}

export function addNewItem() {
    if (!guardRealRole()) return;
    const nameInput = document.getElementById('new-item-name');
    const priceInput = document.getElementById('new-item-price');
    const lowStockInput = document.getElementById('new-item-low-stock');
    clearInputError(nameInput);
    clearInputError(priceInput);
    clearInputError(lowStockInput);

    const nameVal = nameInput ? nameInput.value.trim() : '';
    const priceVal = priceInput && priceInput.value !== '' ? roundMoney(priceInput.value) : NaN;
    const catVal = document.getElementById('new-item-category').value;
    const trackVal = document.getElementById('new-item-track').value;
    const lowStockVal = parseOptionalItemThreshold(lowStockInput ? lowStockInput.value : '');

    if (!nameVal || isNaN(priceVal) || priceVal < 0 || priceVal > 1000000) {
        if (!nameVal) markInputError(nameInput);
        if (isNaN(priceVal) || priceVal < 0) markInputError(priceInput);
        showAppAlert("Invalid Item", "Enter valid name and price (0 or more).");
        return;
    }

    if (Number.isNaN(lowStockVal)) {
        markInputError(lowStockInput);
        showAppAlert("Invalid Threshold", "Threshold must be 0 or more. Blank = default.");
        return;
    }

    syncCatalogDraftFromDom();
    const newKey = "item_" + Date.now();
    const newOrder = Object.keys(AppState.globalCatalog).length + 1;
    const newItemObj = { name: nameVal, display: nameVal, price: priceVal, cat: catVal, trackAs: trackVal, isActive: true, order: newOrder };
    if (lowStockVal !== null) {
        newItemObj.lowStockThreshold = lowStockVal;
    }
    AppState.globalCatalog[newKey] = newItemObj;
    if (nameInput) nameInput.value = '';
    if (priceInput) priceInput.value = '';
    if (lowStockInput) lowStockInput.value = '';
    if (typeof window.renderAppUI === 'function') window.renderAppUI(); 
    openSettings();
    showFlashMessage("Item added. Tap Publish to save.");
}

export async function saveSettings() {
    if (!AppState.currentUser) return;
    if (!guardRealRole()) return;

    const thresholdInput = document.getElementById('admin-low-stock-threshold');
    clearInputError(thresholdInput);
    let nextGlobalThreshold = normalizeThreshold(AppState.globalLowStockThreshold, DEFAULT_LOW_STOCK_THRESHOLD);
    if (thresholdInput) {
        const parsedGlobal = parseOptionalItemThreshold(thresholdInput.value);
        if (Number.isNaN(parsedGlobal)) {
            markInputError(thresholdInput);
            showAppAlert("Invalid Threshold", "Default threshold must be 0 or more.");
            return;
        }
        nextGlobalThreshold = parsedGlobal === null ? DEFAULT_LOW_STOCK_THRESHOLD : parsedGlobal;
    }

    const invalidItemInput = Array.from(document.querySelectorAll('.admin-row:not(.deleted-row) .i-low-stock')).find(el => {
        clearInputError(el);
        return Number.isNaN(parseOptionalItemThreshold(el.value));
    });
    if (invalidItemInput) {
        markInputError(invalidItemInput);
        showAppAlert("Invalid Threshold", "Item thresholds must be 0 or more. Blank = default.");
        return;
    }

    // Day Close endpoint fields: blank keeps the saved value; values
    // are validated here and never logged or put in the audit details.
    const eodUrlValue = document.getElementById('admin-eod-endpoint-url')?.value.trim() || '';
    const eodSecretValue = document.getElementById('admin-eod-secret')?.value || '';
    const eodClear = document.getElementById('admin-eod-clear-endpoint')?.checked === true;
    if (eodUrlValue) {
        let urlOk = false;
        try {
            const parsed = new URL(eodUrlValue);
            urlOk = parsed.protocol === 'https:' && parsed.hostname === 'script.google.com';
        } catch (_) { urlOk = false; }
        if (!urlOk) {
            showAppAlert("Invalid Endpoint", "Must be an https://script.google.com Web App URL.");
            return;
        }
    }
    if (eodSecretValue && eodSecretValue.length < 16) {
        showAppAlert("Invalid Secret", "Secret must be 16+ characters.");
        return;
    }

    syncCatalogDraftFromDom();
    const catalogNames = Object.values(AppState.globalCatalog || {})
        .filter(c => c && c.isActive !== false).map(c => String(c.name || '').trim().toLowerCase());
    if (catalogNames.some(n => !n) || new Set(catalogNames).size !== catalogNames.length) {
        showAppAlert("Duplicate Item", "Names must be filled and unique. Fix, then publish.");
        return;
    }
    const saveBtn = document.getElementById('admin-save-settings-btn');
    setButtonLoading(saveBtn, true, 'Publishing…');
    try {
        const agentsCountInput = document.getElementById('admin-transfer-agents-count');
        if (agentsCountInput) {
            AppState.globalTransferAgentsCount = Math.min(50, Math.max(1, parseInt(agentsCountInput.value, 10) || 6));
        }
        AppState.globalLowStockThreshold = nextGlobalThreshold;

        const eodEnabled = document.getElementById('admin-eod-enabled')?.checked === true;
        const settingsWrite = {
            catalog: AppState.globalCatalog,
            inventoryGroups: AppState.globalInventoryGroups,
            transferAgentsCount: AppState.globalTransferAgentsCount,
            lowStockThreshold: AppState.globalLowStockThreshold,
            eodReconciliation: eodEnabled,
            dayCloseEnabled: eodEnabled,
            lastModifiedByUid: realActor().uid,
            lastModifiedByName: realActor().name,
            updatedAt: serverTimestamp()
        };
        // Endpoint URL + secret go to global_private/eod (manager+
        // read, Admin write); legacy global/settings copies are
        // deleted in the same save once the full pair is known.
        // Pre-rules rollout: if the private write is denied, fall
        // back to the legacy fields so Day Close keeps working
        // until Eric publishes the updated rules.
        const endpointPlan = sheetEndpointSavePlan({
            clear: eodClear, urlValue: eodUrlValue, secretValue: eodSecretValue,
            currentUrl: AppState.eodSheetEndpointUrl,
            currentSecret: AppState.eodSheetSecret
        });
        let endpointPrivateSaved = false;
        if (endpointPlan.privateWrite) {
            try {
                await setDoc(doc(db, ...SHEET_PRIVATE_PATH), {
                    ...endpointPlan.privateWrite,
                    updatedByUid: realActor().uid,
                    updatedAt: serverTimestamp()
                }, { merge: true });
                endpointPrivateSaved = true;
            } catch (_) { endpointPrivateSaved = false; }
        }
        if (endpointPrivateSaved && endpointPlan.deleteLegacy) {
            settingsWrite.eodSheetEndpointUrl = deleteField();
            settingsWrite.eodSheetSecret = deleteField();
        } else if (!endpointPrivateSaved && endpointPlan.privateWrite) {
            if (eodClear) {
                settingsWrite.eodSheetEndpointUrl = '';
                settingsWrite.eodSheetSecret = '';
            } else {
                if (eodUrlValue) settingsWrite.eodSheetEndpointUrl = eodUrlValue;
                if (eodSecretValue) settingsWrite.eodSheetSecret = eodSecretValue;
            }
        }
        await setDoc(doc(db, 'global', 'settings'), settingsWrite, { merge: true });
        AppState.eodReconciliation = eodEnabled;
        if (endpointPlan.privateWrite) {
            AppState.eodSheetEndpointUrl = endpointPlan.nextUrl;
            AppState.eodSheetSecret = endpointPlan.nextSecret;
        }
        ReadCache.invalidate('global_settings');
        await writeAuditLog('catalog_settings_update', {
            itemCount: Object.keys(AppState.globalCatalog || {}).length,
            activeItemCount: Object.values(AppState.globalCatalog || {}).filter(i => i && i.isActive).length,
            inventoryGroups: [...(AppState.globalInventoryGroups || [])],
            transferAgentsCount: AppState.globalTransferAgentsCount,
            lowStockThreshold: AppState.globalLowStockThreshold,
            eodReconciliation: AppState.eodReconciliation,
            eodEndpointConfigured: Boolean(AppState.eodSheetEndpointUrl && AppState.eodSheetSecret)
        });
        localStorage.setItem('amolnama_cache_global', JSON.stringify({
            catalog: AppState.globalCatalog,
            inventoryGroups: AppState.globalInventoryGroups,
            transferAgentsCount: AppState.globalTransferAgentsCount,
            lowStockThreshold: AppState.globalLowStockThreshold
        }));
        if (typeof window.renderAppUI === 'function') window.renderAppUI(); 
        closeModal('modal-settings');
        showFlashMessage("Settings saved.");
    } catch(e) {
        showAppAlert("Save Failed", "Could not save settings.");
    } finally {
        setButtonLoading(saveBtn, false);
    }
}

// ==========================================
//  NICKNAME & USER MANAGEMENT
// ==========================================
function matchesRoleFilter(role, filterKey, user = null) {
    if (filterKey === 'pending') return userStatus(user || {}) === 'pending';
    return matchesUserRoleFilter(role, filterKey);
}

const USER_FILTER_LABELS = { all: 'All Roles', user: 'Floor Agents', managers: 'Managers', admin: 'Admins & Owners', pending: 'Pending' };

function renderUserFilterCounts() {
    const counts = countUsersByFilter(cachedUsersForManagement);
    document.querySelectorAll('#modal-nicknames [data-role-filter]').forEach(pill => {
        const key = pill.getAttribute('data-role-filter');
        const label = USER_FILTER_LABELS[key] || key;
        const count = counts[key] ?? 0;
        pill.innerHTML = `${escapeHtml(label)} <span class="user-filter-count">${count}</span>`;
        pill.setAttribute('aria-label', `${label}, ${count} staff`);
    });
}

export function filterUsersList() {
    renderUsersList();
}

export function clearUsersSearch() {
    const input = document.getElementById('users-search');
    if (input) {
        input.value = '';
        if (typeof input.focus === 'function') input.focus();
    }
    const clearBtn = document.getElementById('users-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    renderUsersList();
}

export function filterUsersByRole(roleFilter = 'all', pillEl = null) {
    activeUserRoleFilter = roleFilter || 'all';
    document.querySelectorAll('#modal-nicknames [data-role-filter]').forEach(p => {
        const isMatch = pillEl ? (p === pillEl) : (p.getAttribute('data-role-filter') === activeUserRoleFilter);
        p.classList.toggle('active', isMatch);
        p.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    });
    if (pillEl) scrollPillIntoView(pillEl);
    renderUsersList();
}

export function resetUsersFilters() {
    const input = document.getElementById('users-search');
    if (input) input.value = '';
    const clearBtn = document.getElementById('users-search-clear');
    if (clearBtn) clearBtn.classList.remove('visible');
    filterUsersByRole('all');
}

export function renderUsersList(usersOverride = null) {
    if (Array.isArray(usersOverride)) {
        cachedUsersForManagement = usersOverride;
    }
    const container = document.getElementById('nickname-list-container');
    if (!container) return;

    const searchInput = document.getElementById('users-search');
    const queryText = searchInput ? searchInput.value.toLowerCase().trim() : '';
    const clearBtn = document.getElementById('users-search-clear');
    if (clearBtn) clearBtn.classList.toggle('visible', queryText.length > 0);

    renderUserFilterCounts();
    const filteredUsers = sortUsersForManagement(cachedUsersForManagement.filter(u => {
        const currentRole = normalizeRole(u.role);
        if (!matchesRoleFilter(currentRole, activeUserRoleFilter, u)) return false;
        if (!queryText) return true;
        const userIdentifier = u.email ? formatUserIdentifier(u.email) : 'No contact linked';
        const haystack = [
            u.nickname || '',
            u.displayName || '',
            userIdentifier,
            u.id || '',
            currentRole,
            u.linkedPhone || '',
            userStatus(u)
        ].join(' ').toLowerCase();
        return haystack.includes(queryText);
    }));

    const isFiltered = activeUserRoleFilter !== 'all' || queryText.length > 0;
    const countBar = document.getElementById('users-count-bar');
    if (countBar) {
        if (cachedUsersForManagement.length === 0) {
            countBar.style.display = 'none';
        } else {
            countBar.style.display = 'flex';
            const pendingCount = countUsersByFilter(cachedUsersForManagement).pending;
            countBar.innerHTML = isFiltered
                ? `<span>${filteredUsers.length}/${cachedUsersForManagement.length} staff</span><button type="button" class="ledger-reset-link" onclick="Amolnama.resetUsersFilters()">Reset Filters</button>`
                : `<span>${cachedUsersForManagement.length} staff${pendingCount ? ` · <strong style="color:var(--warning-text);">${pendingCount} Pending Approval</strong>` : ''}</span>`;
        }
    }

    if (cachedUsersForManagement.length === 0) {
        container.innerHTML = `
            <div class="empty-state" style="padding: 32px 16px;">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>
                <p>No Staff Yet</p>
            </div>
        `;
        return;
    }

    if (filteredUsers.length === 0) {
        container.innerHTML = `
            <div class="empty-state" style="padding: 32px 16px;">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
                <p>No Matching Staff</p>
                <span>No match for search or role.</span>
                <button type="button" class="btn-outline" style="height: auto; padding: 8px 16px; font-size: 0.82rem; margin-top: 10px;" onclick="Amolnama.resetUsersFilters()">Reset Filters</button>
            </div>
        `;
        return;
    }

    const realUid = AppState.realUser?.uid || AppState.currentUser?.uid || '';
    const effectiveAdminRole = AppState.realUser ? AppState.realUserRole : AppState.currentUserRole;
    const activeUid = AppState.currentUser?.uid || '';

    const dupGroups = findDuplicateGroups(cachedUsersForManagement);
    const dupSet = duplicateUids(cachedUsersForManagement);
    let html = dupGroups.length ? `<div class="user-duplicate-banner" role="alert" style="background:var(--warning-bg);border:1px solid var(--warning-border);border-radius:14px;padding:12px 14px;margin-bottom:12px;">
        <strong>⚠ Duplicates: ${dupGroups.map(g => escapeHtml(g.label)).join(', ')}</strong>
        <div style="font-size:0.82rem;margin-top:4px;">Duplicates split sales and handover. Keep the used account, rename uniquely, Disable or Delete the other. History never merges automatically.</div></div>` : '';
    filteredUsers.forEach(u => {
        const uid = u.id;
        const safeUidAttr = escapeHtml(uid);
        const safeUidJs = escapeJsSingleQuote(uid);
        const userIdentifier = u.email ? formatUserIdentifier(u.email) : 'No contact linked';
        const currentNick = u.nickname || '';
        const currentRole = normalizeRole(u.role);
        const canPerformCashActions = Boolean(u.canPerformCashActions);
        const isPending = u.approved === false && u.disabled !== true;
        const isDisabled = u.disabled === true;
        const isApproved = isApprovedUser(u);
        const avatarUrl = safeImageUrl(typeof u.photoURL === 'string' ? u.photoURL : '', DEFAULT_AVATAR_SVG);
        const telHref = u.linkedPhone ? sanitizePhoneForTel(u.linkedPhone) : '';
        const status = userStatus(u);
        const approvalBadgeHTML = status === 'disabled'
            ? '<span class="user-status-badge is-disabled">Disabled</span>'
            : status === 'pending'
                ? '<span class="user-status-badge is-pending">Pending Approval</span>'
                : '<span class="user-status-badge is-approved">Approved</span>';
        const roleBadgeHTML = `<span class="user-role-badge">${escapeHtml(roleLabel(currentRole))}</span>`;
        const cardTitle = userDisplayTitle(u, userIdentifier);
        const activityLine = userActivityLine(u, getStrictDate());
        const isSelfCard = uid === realUid;
        const deleteVerdict = validateUserDelete({ actorUid: realUid, actorRole: effectiveAdminRole, targetUid: uid, target: u, users: cachedUsersForManagement });
        const deleteBtnHTML = `<button type="button" class="user-delete-btn" ${deleteVerdict.ok ? '' : 'disabled'} title="${escapeHtml(deleteVerdict.ok ? 'Delete user' : deleteVerdict.reason)}" aria-label="Delete ${escapeHtml(cardTitle)}" onclick="Amolnama.deleteUser('${safeUidJs}', this)">Delete</button>`;
        const approveActionHTML = !isApproved
            ? `<button type="button" class="user-impersonate-btn" onclick="approveUser('${safeUidJs}', this)">Approve</button>`
            : '';

        let impersonateActionHTML = '';
        if (AppState.isImpersonating && uid === activeUid) {
            impersonateActionHTML = `<span class="user-active-indicator">Active Now</span>`;
        } else if (AppState.isImpersonating && uid === realUid) {
            impersonateActionHTML = `<button type="button" class="user-impersonate-btn is-return" onclick="Amolnama.exitImpersonation()">Return to Admin</button>`;
        } else if (isApproved && canStartImpersonation({ realUserRole: effectiveAdminRole, realUid, targetUid: uid })) {
            impersonateActionHTML = `<button type="button" class="user-impersonate-btn" onclick="Amolnama.impersonateUser('${safeUidJs}')">Act As</button>`;
        }

        const roleSelectHTML = `
            <select id="role_${safeUidAttr}" class="settings-input" onchange="const w = document.getElementById('cash_perm_wrapper_${safeUidJs}'); if (w) w.style.display = this.value === 'manager' ? 'flex' : 'none';" style="padding: 8px; width: 100%; box-sizing: border-box; font-size: 16px; min-height: 44px; border: 1px solid var(--border-color); border-radius: 10px; background: var(--surface-color); color: var(--text-primary);">
                <option value="user" ${currentRole === 'user' ? 'selected' : ''}>Floor Agent</option>
                <option value="manager" ${currentRole === 'manager' ? 'selected' : ''}>Floor Manager</option>
                <option value="center_manager" ${currentRole === 'center_manager' ? 'selected' : ''}>Center Manager</option>
                <option value="admin" ${currentRole === 'admin' ? 'selected' : ''}>Center Admin</option>
                <option value="super_admin" ${currentRole === 'super_admin' ? 'selected' : ''}>Super Admin</option>
                <option value="owner" ${currentRole === 'owner' ? 'selected' : ''} >System Owner</option>
            </select>
        `;

        html += `
            <div id="user_card_${safeUidAttr}" class="user-mgmt-card" data-init-nick="${escapeHtml(currentNick)}" data-init-role="${escapeHtml(currentRole)}" data-init-cash="${canPerformCashActions ? '1' : '0'}" data-init-approved="${isApproved ? '1' : '0'}" data-init-disabled="${isDisabled ? '1' : '0'}">
                <div class="user-card-head">
                    <img src="${escapeHtml(avatarUrl)}" alt="" class="user-card-avatar">
                    <div class="user-card-identity">
                        <div class="user-card-title">${escapeHtml(cardTitle)}${isSelfCard ? ' <span class="user-self-tag">(You)</span>' : ''}</div>
                        <div class="user-card-sub">${escapeHtml(userIdentifier)}${telHref ? ` · <a href="tel:${escapeHtml(telHref)}">${escapeHtml(u.linkedPhone)}</a>` : ''} · UID ${escapeHtml(uid.substring(0, 6))}</div>
                        ${activityLine ? `<div class="user-card-activity">${escapeHtml(activityLine)}</div>` : ''}
                    </div>
                    <span class="user-dirty-badge">Unsaved</span>
                </div>
                <div class="user-card-badges">${roleBadgeHTML}${approvalBadgeHTML}${currentNick ? '' : '<span class="user-status-badge is-nonick">No Nickname</span>'}${dupSet.has(uid) ? '<span class="user-status-badge is-pending">Duplicate</span>' : ''}</div>
                <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: end;">
                    <div style="min-width: 0;">
                        <label class="admin-label" for="nick_${safeUidAttr}" style="font-size: 0.74rem; margin-bottom: 4px;">Nickname</label>
                        <input type="text" id="nick_${safeUidAttr}" class="settings-input" maxlength="60" autocomplete="off" style="padding: 8px 10px; width: 100%; box-sizing: border-box; font-size: 16px; min-height: 44px;" placeholder="Nickname" value="${escapeHtml(currentNick)}">
                        ${currentNick ? '' : '<div class="user-nick-hint">No nickname — generic drawer name.</div>'}
                    </div>
                    <div style="min-width: 0;">
                        <label class="admin-label" for="role_${safeUidAttr}" style="font-size: 0.74rem; margin-bottom: 4px;">Role</label>
                        ${roleSelectHTML}
                    </div>
                </div>
                <div id="cash_perm_wrapper_${safeUidAttr}" class="user-cash-perm-box" style="display: ${currentRole === 'manager' ? 'flex' : 'none'};">
                    <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
                        <span style="font-size: 0.82rem; font-weight: 800; color: var(--success-text);">Allow Cash Actions</span>
                        <span style="font-size: 0.72rem; color: var(--text-secondary);">Cash & device sales for Floor Manager</span>
                    </div>
                    <label style="position: relative; display: inline-flex; align-items: center; cursor: pointer;">
                        <input type="checkbox" id="cash_perm_${safeUidAttr}" ${canPerformCashActions ? 'checked' : ''} style="width: 24px; height: 24px; accent-color: var(--success-text); cursor: pointer;">
                    </label>
                </div>
                <div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;">
                    <label style="display:inline-flex;align-items:center;gap:7px;font-size:0.85rem;font-weight:700;cursor:pointer;min-height:44px;padding:0 4px;">
                        <input type="checkbox" id="approved_${safeUidAttr}" ${u.approved !== false ? 'checked' : ''} style="width:22px;height:22px;accent-color:var(--success-text);cursor:pointer;"> Approved
                    </label>
                    <label style="display:inline-flex;align-items:center;gap:7px;font-size:0.85rem;font-weight:700;color:var(--danger-text);cursor:pointer;min-height:44px;padding:0 4px;">
                        <input type="checkbox" id="disabled_${safeUidAttr}" ${isDisabled ? 'checked' : ''} style="width:22px;height:22px;accent-color:var(--danger-text);cursor:pointer;"> Disabled
                    </label>
                </div>
                <div class="user-card-actions">
                    ${deleteBtnHTML}
                    <span class="user-card-actions-spacer"></span>
                    ${approveActionHTML}
                    ${impersonateActionHTML}
                    <button type="button" class="user-save-btn" onclick="saveUserConfig('${safeUidJs}', 'nick_${safeUidJs}', 'role_${safeUidJs}', this)">Save</button>
                </div>
            </div>
        `;
    });

    container.innerHTML = html;

    // Bind live dirty state listeners
    filteredUsers.forEach(u => {
        const uid = u.id;
        const card = document.getElementById(`user_card_${uid}`);
        const nickEl = document.getElementById(`nick_${uid}`);
        const roleEl = document.getElementById(`role_${uid}`);
        const permEl = document.getElementById(`cash_perm_${uid}`);
        const approvedEl = document.getElementById(`approved_${uid}`);
        const disabledEl = document.getElementById(`disabled_${uid}`);
        if (!card) return;

        const updateDirty = () => {
            const curNick = (nickEl?.value || '').trim();
            const curRole = roleEl?.value || 'user';
            const curCash = Boolean(permEl?.checked && curRole === 'manager');
            const curApproved = Boolean(approvedEl?.checked) && !disabledEl?.checked;
            const isDirty = (
                curNick !== (card.getAttribute('data-init-nick') || '') ||
                curRole !== (card.getAttribute('data-init-role') || 'user') ||
                (curCash ? '1' : '0') !== (card.getAttribute('data-init-cash') || '0') ||
                (curApproved ? '1' : '0') !== (card.getAttribute('data-init-approved') || '1') ||
                (disabledEl?.checked ? '1' : '0') !== (card.getAttribute('data-init-disabled') || '0')
            );
            card.classList.toggle('is-dirty', isDirty);
        };

        nickEl?.addEventListener('input', updateDirty);
        roleEl?.addEventListener('change', updateDirty);
        permEl?.addEventListener('change', updateDirty);
        approvedEl?.addEventListener('change', updateDirty);
        disabledEl?.addEventListener('change', updateDirty);
    });

    if (typeof window.initCustomDropdowns === 'function') window.initCustomDropdowns();
    refreshCustomDropdowns(Array.from(container.querySelectorAll('select.settings-input')));
}

export async function openNicknameManager() {
  if (!guardRealRole(['admin'], 'Only Center Admins can manage users and roles.')) return;
  const searchInput = document.getElementById('users-search');
  if (searchInput) searchInput.value = '';
  const clearBtn = document.getElementById('users-search-clear');
  if (clearBtn) clearBtn.classList.remove('visible');
  activeUserRoleFilter = 'all';
  document.querySelectorAll('#modal-nicknames [data-role-filter]').forEach(p => {
      const isAll = p.getAttribute('data-role-filter') === 'all';
      p.classList.toggle('active', isAll);
      p.setAttribute('aria-pressed', isAll ? 'true' : 'false');
  });

  openModal('modal-nicknames');
  const container = document.getElementById('nickname-list-container');
  container.innerHTML = '<div class="spinner" style="margin: 0 auto; border-top-color: var(--purple-text);"></div>';
    
  try {
      const usersSnap = await getDocs(collection(db, 'users'));
      const loaded = [];
      usersSnap.forEach(docSnap => {
          loaded.push({ id: docSnap.id, ...docSnap.data() });
      });
      cachedUsersForManagement = sortUsersForManagement(loaded);
      renderUsersList();
  } catch(e) {
      container.innerHTML = '<p style="color: var(--danger-text); font-size: 0.9rem; font-weight: 600; text-align: center; padding: 20px;">Could not load users.</p>';
  }
}

export async function saveUserConfig(uid, nickInputId, roleSelectId, btnEl = null) {
    if (!guardRealRole(['admin'], 'Only Center Admins can manage users and roles.')) return;
    if (busyUserActions.has(uid)) return;
    const nickEl = document.getElementById(nickInputId);
    const roleEl = document.getElementById(roleSelectId);
    const cachedForNick = cachedUsersForManagement.find(u => u.id === uid) || null;
    const nickVerdict = validateNickname(nickEl ? nickEl.value : '', {
        uid, users: cachedUsersForManagement, currentNickname: cachedForNick?.nickname || ''
    });
    if (!nickVerdict.ok) {
        if (nickEl) { markInputError(nickEl, nickVerdict.reason); nickEl.focus(); }
        showAppAlert('Nickname Problem', nickVerdict.reason);
        return;
    }
    if (nickEl) { clearInputError(nickEl); nickEl.value = nickVerdict.nickname; }
    const newNick = nickVerdict.nickname;
    const newRole = roleEl ? roleEl.value : 'user';
    const permCheckbox = document.getElementById('cash_perm_' + uid);
    const canPerformCashActions = Boolean(permCheckbox && permCheckbox.checked && newRole === 'manager');
    const approvedCheckbox = document.getElementById('approved_' + uid);
    const disabledCheckbox = document.getElementById('disabled_' + uid);
    const cachedTarget = cachedUsersForManagement.find(u => u.id === uid) || null;
    // Absent checkboxes (older cached DOM) preserve the current state;
    // grandfathered docs (no approved field) count as approved.
    const newDisabled = disabledCheckbox ? Boolean(disabledCheckbox.checked) : cachedTarget?.disabled === true;
    const newApproved = approvedCheckbox ? Boolean(approvedCheckbox.checked) && !newDisabled
        : isApprovedUser(cachedTarget || {});

    if (newApproved && !isApprovedUser(cachedTarget || {})) {
        const idVerdict = validateApprovalIdentity(
            { ...(cachedTarget || {}), id: uid, nickname: newNick }, cachedUsersForManagement);
        if (!idVerdict.ok) { showAppAlert('Duplicate Account', idVerdict.reason); return; }
    }
    busyUserActions.add(uid);
    setButtonLoading(btnEl, true, 'Saving…');

    try {
        // Resolve the target's CURRENT role/approval for hierarchy checks;
        // prefer a fresh read, fall back to the loaded list.
        let targetCurrent = cachedTarget;
        try {
            const targetSnap = await getDoc(doc(db, 'users', uid));
            if (targetSnap.exists()) targetCurrent = { id: uid, ...targetSnap.data() };
        } catch (_) { /* offline: cached list is the best available */ }
        const actor = realActor();
        const verdict = validateUserConfigChange({
            actorUid: actor.uid,
            actorRole: getRealRole(AppState),
            targetUid: uid,
            targetCurrentRole: targetCurrent?.role || 'user',
            newRole,
            users: cachedUsersForManagement,
            newApproved,
            newDisabled,
            targetCurrentlyApproved: isApprovedUser(targetCurrent || {})
        });
        if (!verdict.ok) {
            showAppAlert('Not Allowed', verdict.reason);
            return;
        }

        const wasApproved = isApprovedUser(targetCurrent || {});
        const update = {
            nickname: newNick,
            role: newRole,
            canPerformCashActions: canPerformCashActions,
            approved: newApproved,
            disabled: newDisabled,
            updatedByUid: actor.uid,
            updatedByName: actor.name,
            updatedAt: serverTimestamp()
        };
        if (newApproved && !wasApproved) {
            update.approvedAt = serverTimestamp();
            update.approvedByUid = actor.uid;
            update.approvedByName = actor.name;
        } else if (!newApproved) {
            update.approvedAt = null;
        }
        await updateDoc(doc(db, 'users', uid), update);
        await writeAuditLog('user_config_update', {
            targetUid: uid,
            targetName: targetCurrent?.nickname || targetCurrent?.displayName || targetCurrent?.email || '',
            before: { role: targetCurrent?.role || 'user', approved: wasApproved, disabled: targetCurrent?.disabled === true, nickname: targetCurrent?.nickname || '' },
            after: { role: newRole, approved: newApproved, disabled: newDisabled, nickname: newNick, canPerformCashActions }
        });
        invalidateUserCaches();
        showFlashMessage("User updated.");

        // Update cached user in-memory and clear dirty flag without losing scroll position
        const cachedIdx = cachedUsersForManagement.findIndex(u => u.id === uid);
        if (cachedIdx > -1) {
            cachedUsersForManagement[cachedIdx] = {
                ...cachedUsersForManagement[cachedIdx],
                nickname: newNick,
                role: newRole,
                canPerformCashActions,
                approved: newApproved,
                disabled: newDisabled
            };
        }

        const card = document.getElementById(`user_card_${uid}`);
        if (card) {
            card.setAttribute('data-init-nick', newNick);
            card.setAttribute('data-init-role', newRole);
            card.setAttribute('data-init-cash', canPerformCashActions ? '1' : '0');
            card.setAttribute('data-init-approved', newApproved ? '1' : '0');
            card.setAttribute('data-init-disabled', newDisabled ? '1' : '0');
            card.classList.remove('is-dirty');
        }
        
        if (uid === AppState.realUser?.uid) {
            AppState.realUserRole = newRole;
            AppState.realUserNickname = newNick;
            AppState.realUserApproved = newApproved;
        }
        if (uid === AppState.currentUser?.uid) {
            AppState.userNickname = newNick;
            AppState.currentUserRole = newRole;
            AppState.canPerformCashActions = canPerformCashActions;
            AppState.isApproved = newApproved;

            const floorMgrCashBar = document.getElementById('floor-manager-cash-bar');
            if (floorMgrCashBar) {
                const showCashBar = normalizeRole(AppState.currentUserRole) === 'manager' && Boolean(AppState.canPerformCashActions);
                floorMgrCashBar.style.display = showCashBar ? 'block' : 'none';
            }

            const rName = document.getElementById('report-user-name');
            if (rName) rName.innerText = AppState.userNickname || AppState.userDisplayName;
            
            const roleBadge = document.getElementById('hub-user-role');
            if (roleBadge) {
                let displayRole = 'Floor Agent';
                if (newRole === 'manager') displayRole = 'Floor Manager';
                if (newRole === 'center_manager') displayRole = 'Center Manager';
                if (newRole === 'admin') displayRole = 'Center Admin';
                if (newRole === 'super_admin') displayRole = 'Super Admin';
                if (newRole === 'owner') displayRole = 'System Owner';
                
                roleBadge.innerText = displayRole;
                roleBadge.style.background = newRole === 'user' ? 'var(--bg-color)' : 'var(--info-bg)';
                roleBadge.style.color = newRole === 'user' ? 'var(--text-secondary)' : 'var(--info-text)';
                roleBadge.style.borderColor = newRole === 'user' ? 'var(--border-color)' : 'var(--info-border)';
            }

            const hubAdmin = document.getElementById('hub-admin-section');
            if (hubAdmin) {
                hubAdmin.style.display = isAdminRole(newRole) ? 'flex' : 'none';
            }
        }
        
        if (AppState.currentDeskId && window.renderDeskDashboard) window.renderDeskDashboard(AppState.currentDeskId);
        if (document.getElementById('tab-floor')?.classList.contains('active') && window.renderLiveFloorTab) window.renderLiveFloorTab();
        renderUserManagementAdmin();

        const scrollBody = document.getElementById('nicknames-scroll-body');
        const prevScroll = scrollBody ? scrollBody.scrollTop : 0;
        renderUsersList();
        if (scrollBody) scrollBody.scrollTop = prevScroll;
    } catch(e) {
        console.error('Save user failed:', e?.code || e);
        showAppAlert("Error", e?.code === 'permission-denied'
            ? 'Permission denied. Center Admin only.'
            : 'Could not save. Check connection — changes stay on card.');
    } finally {
        busyUserActions.delete(uid);
        setButtonLoading(btnEl, false);
    }
}

/**
 * One-tap approval for pending/disabled accounts (P0-1). Exported for
 * main.js to bind into window.Amolnama; also attached to window directly
 * below so the button works even before that binding lands.
 */
export async function approveUser(uid, btnEl = null) {
    if (!guardRealRole(['admin'], 'Only Center Admins can approve users.')) return false;
    const targetUid = String(uid || '').trim();
    if (!targetUid || busyUserActions.has(targetUid)) return false;
    const targetUser = cachedUsersForManagement.find(u => u.id === targetUid) || null;
    if (targetUser) {
        const idVerdict = validateApprovalIdentity(targetUser, cachedUsersForManagement);
        if (!idVerdict.ok) { showAppAlert('Duplicate Account', idVerdict.reason); return false; }
    }
    busyUserActions.add(targetUid);
    setButtonLoading(btnEl, true, 'Approving…');
    try {
        const actor = realActor();
        await updateDoc(doc(db, 'users', targetUid), {
            approved: true,
            approvedAt: serverTimestamp(),
            approvedByUid: actor.uid,
            approvedByName: actor.name,
            disabled: false,
            updatedByUid: actor.uid,
            updatedByName: actor.name,
            updatedAt: serverTimestamp()
        });
        invalidateUserCaches();
        await writeAuditLog('user_approved', { targetUid, targetName: targetUser ? userDisplayTitle(targetUser) : '', before: { status: targetUser ? userStatus(targetUser) : '' }, after: { status: 'approved' } });
        const cachedIdx = cachedUsersForManagement.findIndex(u => u.id === targetUid);
        if (cachedIdx > -1) {
            cachedUsersForManagement[cachedIdx] = { ...cachedUsersForManagement[cachedIdx], approved: true, disabled: false };
        }
        showFlashMessage('Approved. User can sign in.');
        renderUsersList();
        renderUserManagementAdmin();
        return true;
    } catch (e) {
        console.error('Approve user failed:', e?.code || e);
        showAppAlert('Approve Failed', 'Could not approve. Try again.');
        return false;
    } finally {
        busyUserActions.delete(targetUid);
        setButtonLoading(btnEl, false);
    }
}

if (typeof window !== 'undefined') {
    window.approveUser = approveUser;
    if (window.Amolnama) window.Amolnama.approveUser = approveUser;
}

/**
 * Delete a user profile (users/{uid}) — Center Admin only, never self,
 * never the last Center Admin. Transactions/sessions/history are kept;
 * if the person logs in again they return as approval-pending.
 */
export async function deleteUser(uid, btnEl = null) {
    if (!guardRealRole(['admin'], 'Only Center Admins can delete users.')) return false;
    const targetUid = String(uid || '').trim();
    if (!targetUid || busyUserActions.has(targetUid)) return false;
    const actor = realActor();

    let target = cachedUsersForManagement.find(u => u.id === targetUid) || null;
    try {
        const snap = await getDoc(doc(db, 'users', targetUid));
        if (snap.exists()) target = { id: targetUid, ...snap.data() };
    } catch (_) { /* offline: cached list is the best available */ }

    const verdict = validateUserDelete({
        actorUid: actor.uid, actorRole: getRealRole(AppState),
        targetUid, target, users: cachedUsersForManagement
    });
    if (!verdict.ok) { showAppAlert('Cannot Delete', verdict.reason); return false; }

    const identifier = target.email ? formatUserIdentifier(target.email) : 'No contact linked';
    const title = userDisplayTitle(target, identifier);
    let openSessionNote = '';
    try {
        const todayStr = getStrictDate();
        const snap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
        const open = snap.docs.map(d => d.data()).filter(d => d.dateStr === todayStr
            && (d.openedByUid === targetUid || d.deskId === `personal_${targetUid}`));
        if (open.length > 0) {
            openSessionNote = `\n\n⚠️ Open desk today. Close it first.`;
        }
    } catch (_) { /* warning only; delete guard already passed */ }

    if (openSessionNote) { showAppAlert('Close Desk First', `${title} has an open desk. Close or kick first.`); return false; }
    showAppAlert('Delete User?',
        `Delete ${title} (${roleLabel(target.role || 'user')}, ${userStatus(target)})?\n\nSales history stays. Sign-in again = Pending Approval.${openSessionNote}`,
        true, async () => {
            if (busyUserActions.has(targetUid)) return;
            busyUserActions.add(targetUid);
            setButtonLoading(btnEl, true, 'Deleting…');
            try {
                await deleteDoc(doc(db, 'users', targetUid));
                invalidateUserCaches();
                await writeAuditLog('user_deleted', {
                    targetUid,
                    targetName: title,
                    targetRole: target.role || 'user',
                    targetStatus: userStatus(target),
                    targetNickname: target.nickname || '',
                    hadOpenSessionToday: Boolean(openSessionNote)
                });
                cachedUsersForManagement = cachedUsersForManagement.filter(u => u.id !== targetUid);
                showFlashMessage(`${title} deleted.`);
                renderUsersList();
                renderUserManagementAdmin();
                return true;
            } catch (e) {
                console.error('Delete user failed:', e?.code || e);
                showAppAlert('Delete Failed', e?.code === 'permission-denied'
                    ? 'Permission denied. Disable instead, or publish latest rules.'
                    : 'Check connection and try again.');
                return false;
            } finally {
                busyUserActions.delete(targetUid);
                setButtonLoading(btnEl, false);
            }
        }, 'Delete');
    return true;
}

if (typeof window !== 'undefined') {
    window.deleteUser = deleteUser;
    if (window.Amolnama) window.Amolnama.deleteUser = deleteUser;
}

export async function saveAdminNickname(uid, inputId) {
    if (!guardRealRole(['admin'], 'Only Center Admins can manage users and roles.')) return;
    // Keep legacy helper for compatibility, delegates to config
    const nickInput = document.getElementById(inputId);
    const verdict = validateNickname(nickInput ? nickInput.value : '', {
        uid, users: cachedUsersForManagement,
        currentNickname: cachedUsersForManagement.find(u => u.id === uid)?.nickname || ''
    });
    if (!verdict.ok) { showAppAlert('Nickname Problem', verdict.reason); return; }
    const newNick = verdict.nickname;
    try {
        await updateDoc(doc(db, 'users', uid), { nickname: newNick, updatedByUid: realActor().uid, updatedAt: serverTimestamp() });
        await writeAuditLog('user_nickname_update', { targetUid: uid, nickname: newNick });
        showFlashMessage("Nickname saved.");
        
        if (uid === AppState.currentUser.uid) {
            AppState.userNickname = newNick;
            const rName = document.getElementById('report-user-name');
            if (rName) rName.innerText = AppState.userNickname || AppState.userDisplayName;
        }
        if (AppState.currentDeskId && window.renderDeskDashboard) window.renderDeskDashboard(AppState.currentDeskId);
        if (document.getElementById('tab-floor')?.classList.contains('active') && window.renderLiveFloorTab) window.renderLiveFloorTab();
        renderUserManagementAdmin();
    } catch(e) { showAppAlert("Save Failed", "Could not save nickname."); }
}

export async function renderUserManagementAdmin() {
    const container = document.getElementById('admin-user-management-list');
    if (!container) return;
    if (!requireRealRole(AppState, ['admin'])) { container.innerHTML = ''; return; }
    container.innerHTML = '<div class="spinner" style="width: 24px; height: 24px; border-width: 3px; margin: 0 auto; border-top-color: var(--warning-text);"></div>';

    const agentSelect = document.getElementById('admin-delete-data-agent');

    try {
        const usersSnap = await getDocs(collection(db, 'users'));
        const users = [];
        usersSnap.forEach(docSnap => {
            users.push({ id: docSnap.id, ...docSnap.data() });
        });

        // Sort agents alphabetically for a better UX
        users.sort((a, b) => {
            const nameA = (a.nickname || a.displayName || a.email?.split('@')[0] || '').toLowerCase();
            const nameB = (b.nickname || b.displayName || b.email?.split('@')[0] || '').toLowerCase();
            return nameA.localeCompare(nameB);
        });

        cachedUsersForManagement = users;
        let html = '';
        let pendingHtml = '';
        let activeCount = 0;
        let agentSelectHTML = '<option value="">Select Agent</option>';

        users.forEach(u => {
            const uid = u.id;
            const formattedContact = u.email ? formatUserIdentifier(u.email) : 'No email';
            const displayName = u.nickname || u.displayName || (u.email ? formatUserIdentifier(u.email) : 'Unknown');
            
            agentSelectHTML += `<option value="${escapeHtml(uid)}">${escapeHtml(displayName)} (${escapeHtml(formattedContact)})</option>`;

            if (!isApprovedUser(u)) {
                const badge = u.disabled === true ? 'Disabled' : 'Pending Approval';
                pendingHtml += `
                    <div style="background: var(--warning-bg); border: 1px solid var(--warning-border); padding: 12px 14px; border-radius: 14px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
                        <div style="min-width: 0; flex: 1;">
                            <strong style="color: var(--text-primary); font-size: 0.95rem; font-weight: 800; display: block; overflow-wrap: anywhere;">${escapeHtml(displayName)}</strong>
                            <div style="font-size: 0.8rem; color: var(--warning-text); font-weight: 700; overflow-wrap: anywhere;">${badge} · ${escapeHtml(formattedContact)}</div>
                        </div>
                        <button type="button" class="btn-outline" style="padding: 6px 14px; font-size: 0.8rem; height: 34px; border-color: var(--success-border); color: var(--success-text); border-radius: 10px; font-weight: 800;" onclick="approveUser('${escapeJsSingleQuote(uid)}', this)">Approve</button>
                    </div>
                `;
            }

            if (u.assignedDeskId) {
                activeCount++;
                const deskName = String(u.assignedDeskId).replace('_', ' ').toUpperCase();

                html += `
                    <div style="background: var(--surface-color); border: 1px solid var(--border-color); padding: 12px 14px; border-radius: 14px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; box-shadow: 0 1px 4px rgba(0,0,0,0.02);">
                        <div style="min-width: 0; flex: 1;">
                            <strong style="color: var(--text-primary); font-size: 0.95rem; font-weight: 800; display: block; overflow-wrap: anywhere;">${escapeHtml(displayName)}</strong>
                            <div style="font-size: 0.8rem; color: var(--warning-text); font-weight: 700; overflow-wrap: anywhere;">
                                Active on ${escapeHtml(deskName)}
                            </div>
                        </div>
                        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                            <button type="button" class="btn-outline" style="padding: 6px 12px; font-size: 0.8rem; height: 34px; border-color: var(--warning-border); color: var(--warning-text); border-radius: 10px; font-weight: 700;" onclick="kickAgent('${escapeJsSingleQuote(uid)}')">Kick</button>
                            <button type="button" class="btn-outline" style="padding: 6px 12px; font-size: 0.8rem; height: 34px; border-color: var(--danger-border); color: var(--danger-text); background: var(--danger-bg); border-radius: 10px; font-weight: 700;" onclick="nukeAgent('${escapeJsSingleQuote(uid)}', '${escapeJsSingleQuote(displayName)}')">Kick & Delete</button>
                        </div>
                    </div>
                `;
            }
        });

        if (agentSelect) {
            agentSelect.innerHTML = agentSelectHTML;
            refreshCustomDropdowns(agentSelect);
        }

        container.innerHTML = pendingHtml + (activeCount > 0 ? html : `
            <div class="empty-state" style="padding: 24px 12px; opacity: 0.8;">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 44px; height: 44px; margin-bottom: 8px; color: var(--text-secondary);"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
                <p style="font-size: 0.95rem; font-weight: 700; color: var(--text-secondary);">No Agents on Desks</p>
            </div>
        `);
    } catch (e) { container.innerHTML = '<p style="color: var(--danger-text); font-size: 0.85rem; font-weight: 600; text-align: center; padding: 20px;">Offline · No desk data</p>'; }
}

export function kickAgent(uid) {
    if (!guardRealRole()) return;
    if (uid === realActor().uid) { showAppAlert("Not Allowed", "Cannot kick yourself. Use Release Desk."); return; }
    showAppAlert("Kick Agent", "Kick from desk? Sales data stays.", true, async () => {
        if (!guardRealRole()) return;
        try {
            await setDoc(doc(db, 'users', uid), { assignedDeskId: null, assignedDate: null, lastModifiedByUid: realActor().uid, updatedAt: serverTimestamp() }, { merge: true });
            invalidateDeskCaches();
            await writeAuditLog('agent_kicked', { targetUid: uid });
            showFlashMessage("Agent kicked.");
            renderUserManagementAdmin();
        } catch(e) { showAppAlert("Kick Failed", "Could not kick agent."); }
    });
}

export function nukeAgent(uid, agentName) {
    if (!guardRealRole()) return;
    if (uid === realActor().uid) { showAppAlert("Not Allowed", "Cannot delete your own data."); return; }
    showAppAlert("Kick & Delete Today", `Kick ${agentName} and delete ALL their transactions today? Permanent.`, true, async () => {
        if (!guardRealRole()) return;
        try {
            await setDoc(doc(db, 'users', uid), { assignedDeskId: null, assignedDate: null, lastModifiedByUid: realActor().uid, updatedAt: serverTimestamp() }, { merge: true });
            const targetDateStr = getStrictDate();
            const txSnap = await getDocs(query(collection(db, 'transactions'), where('agentId', '==', uid), where('dateStr', '==', targetDateStr)));
            const deleted = await deleteTxDocsWithTombstones(txSnap.docs, 'nuke_agent_today');
            invalidateDeskCaches();
            await writeAuditLog('agent_nuked', { targetUid: uid, targetName: String(agentName || ''), dateStr: targetDateStr, deletedCount: deleted });
            showFlashMessage(`Kicked · Today's data deleted.`);
            renderUserManagementAdmin();
        } catch(e) { showAppAlert("Delete Failed", "Could not complete. Try again."); }
    }, "Kick & Delete");
}

export function deleteAgentDateData() {
    if (!guardRealRole()) return;

    const agentSelect = document.getElementById('admin-delete-data-agent');
    const dateInput = document.getElementById('admin-delete-data-date');
    clearInputError(agentSelect);
    clearInputError(dateInput);
    
    if (!agentSelect || !agentSelect.value) {
        markInputError(agentSelect);
        showAppAlert("Invalid Input", "Select an agent.");
        return;
    }
    if (!dateInput || !dateInput.value) {
        markInputError(dateInput);
        showAppAlert("Invalid Input", "Select a date.");
        return;
    }

    const uid = agentSelect.value;
    const agentName = agentSelect.options[agentSelect.selectedIndex].text.split(' (')[0];
    const rawDate = dateInput.value;
    const dateStr = formatToGBDate(rawDate);

    showAppAlert(
        "Delete Data", 
        `Delete all transactions for ${agentName} on ${dateStr}? Permanent.`, 
        true, 
        async () => {
            if (isSaving) return;
            isSaving = true;
            try {
                const txSnap = await getDocs(query(
                    collection(db, 'transactions'), 
                    where('agentId', '==', uid), 
                    where('dateStr', '==', dateStr)
                ));

                if (txSnap.empty) {
                    showAppAlert("No Data", `No transactions for ${agentName} on ${dateStr}.`);
                    return;
                }

                const deleted = await deleteTxDocsWithTombstones(txSnap.docs, 'delete_agent_date_data');
                await writeAuditLog('agent_date_data_deleted', { targetUid: uid, targetName: agentName, dateStr, deletedCount: deleted });
                ReadCache.invalidate(`historical_txs:${dateStr}`);
                showFlashMessage(`Deleted ${txSnap.size} transactions · ${agentName} · ${dateStr}`);
                
                // Reset fields
                dateInput.value = '';
                agentSelect.value = '';
                refreshCustomDropdowns(agentSelect);
            } catch(e) { 
                showAppAlert("Delete Failed", "Could not delete. Try again."); 
                console.error(e);
            } finally {
                isSaving = false;
            }
        }, 
        "Delete Data"
    );
}

export function resetMyDeskLock() {
    if (!AppState.currentUser) return;
    showAppAlert("Release Desk", "Release desk? Back to Floor Map.", true, async () => {
        try {
            await setDoc(doc(db, 'users', AppState.currentUser.uid), { assignedDeskId: null, assignedDate: null, lastModifiedByUid: realActor().uid, updatedAt: serverTimestamp() }, { merge: true });
            window.location.reload();
        } catch(e) { showAppAlert("Release Failed", "Could not release desk."); }
    });
}

export function forceCloseAllDesks() {
    if (!guardRealRole()) return;
    showAppAlert("Force Close All", "Close all desks? Every agent is signed out.", true, async () => {
        if (!guardRealRole()) return;
        try {
            const snap = await getDocs(collection(db, 'desks'));
            await commitChunked(snap.docs.map(d => batch => batch.set(doc(db, 'desks', d.id), { status: 'closed', currentSessionId: null, updatedByUid: realActor().uid, updatedAt: serverTimestamp() }, { merge: true })));
            const sSnap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
            await commitChunked(sSnap.docs.map(sess => batch => batch.update(doc(db, 'sessions', sess.id), { status: 'closed', closedBy: 'Admin Override', closedByUid: realActor().uid })));
            await writeAuditLog('force_close_all_desks', { deskCount: snap.size, sessionCount: sSnap.size });
            window.location.reload();
        } catch(e) { showAppAlert("Close Failed", "Could not force-close desks."); }
    }, "Force Close");
}

export function nukeTodaysLedger() {
    if (!guardRealRole()) return;
    showAppAlert("Delete Ledger", "Delete today's ledger permanently? Cannot be undone.", true, async () => {
        if (!guardRealRole()) return;
        try {
            const targetDateStr = getStrictDate();
            const snap = await getDocs(query(collection(db, 'transactions'), where('dateStr', '==', targetDateStr)));
            const deleted = await deleteTxDocsWithTombstones(snap.docs, 'nuke_todays_ledger');
            await writeAuditLog('todays_ledger_nuked', { dateStr: targetDateStr, deletedCount: deleted });
            window.location.reload();
        } catch(e) { showAppAlert("Delete Failed", "Could not delete ledger."); }
    }, "Delete Entire Ledger");
}

export function fixPastManagerDrops() {
    if (!guardRealRole()) return;
    showAppAlert("Fix Drops", "Fix past ৳0 Manager Drops?", true, async () => {
        if (!guardRealRole()) return;
        try {
            const q = query(collection(db, 'transactions'), where('type', '==', 'adjustment'));
            const snap = await getDocs(q);
            const ops = [];
            snap.docs.forEach(docSnap => {
                const tx = docSnap.data();
                if (tx.name === 'Physical Cash' && num(tx.amount) === 0 && num(tx.cashAmt) !== 0) {
                    ops.push(batch => batch.update(doc(db, 'transactions', docSnap.id), { amount: roundMoney(Math.abs(num(tx.cashAmt))), qty: 1 }));
                }
            });
            await commitChunked(ops);
            const count = ops.length;
            await writeAuditLog('fix_past_manager_drops', { fixedCount: count });
            showAppAlert("Fixed", `Fixed ${count} manager drops. Reloading…`, false, () => {
                window.location.reload();
            }, "Got it");
        } catch (e) {
            showAppAlert("Fix Failed", e.message);
        }
    }, "Fix");
}

// ==========================================
//   ADMIN AUDIT LOGS
// ==========================================

export function openAuditModal() {
    if (!guardRealRole()) return;
    openModal('modal-audit');
    document.getElementById('audit-date').value = getBusinessISODate();
    fetchAuditLogs();
}

export async function fetchAuditLogs() {
    if (!requireRealRole(AppState, ['admin'])) return;
    const dateEl = document.getElementById('audit-date');
    const val = dateEl ? dateEl.value : '';
    if (!val) return;
    const targetDateStr = formatToGBDate(val);
    const container = document.getElementById('audit-results');
    if (!container) return;
    container.innerHTML = '<div class="spinner" style="margin: 20px auto; border-top-color: var(--warning-text);"></div>';

    const emptyAuditHtml = `
        <div class="empty-state" style="padding: 40px 20px;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
            <p>No Closed Sessions</p>
            <span>Pick another date.</span>
        </div>
    `;

    try {
        const snap = await getDocs(query(collection(db, 'sessions'), where('dateStr', '==', targetDateStr)));
        if (snap.empty) {
            container.innerHTML = emptyAuditHtml;
            return;
        }

        let closedCount = 0;
        let balancedCount = 0;
        let varianceCount = 0;
        let cardsHtml = '';

        snap.forEach(docSnap => {
            const s = docSnap.data();
            if (s.status !== 'closed' && s.status !== 'pending' && s.status !== 'closed_by_system') return;

            closedCount++;
            const varianceNum = roundMoney(s.variance);
            let badgeClass = 'is-balanced';
            let vText = 'Balanced';
            if (varianceNum < 0) {
                badgeClass = 'is-shortage';
                vText = `Shortage -৳${Math.abs(varianceNum)}`;
                varianceCount++;
            } else if (varianceNum > 0) {
                badgeClass = 'is-overage';
                vText = `Overage +৳${varianceNum}`;
                varianceCount++;
            } else {
                balancedCount++;
            }

            cardsHtml += `
                <div class="admin-form-card" style="padding: 16px; margin-bottom: 0;">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom: 12px; border-bottom: 1px solid var(--border-color); padding-bottom: 10px;">
                        <h4 style="margin:0; color:var(--text-primary); font-size: 1.05rem; font-weight: 800; min-width: 0; overflow-wrap: anywhere;">${escapeHtml(String(s.deskId || 'Unknown').replace('_',' ').toUpperCase())}</h4>
                        <span style="font-size:0.78rem; color:var(--text-secondary); font-weight: 600; min-width: 0; overflow-wrap: anywhere;">Closed by ${escapeHtml(s.closedBy || 'Unknown')}</span>
                    </div>
                    <div class="tabular-nums" style="display:grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 12px;">
                        <div style="min-width: 0; overflow-wrap: anywhere;">Mid-Day Drop <strong style="color: var(--accent-color);">৳${num(s.managerDrop)}</strong></div>
                        <div style="min-width: 0; overflow-wrap: anywhere;">Expected Cash <strong style="color: var(--success-text);">৳${num(s.expectedClosing?.cash)}</strong></div>
                        <div style="min-width: 0; overflow-wrap: anywhere;">Actual Count <strong style="color: var(--text-primary);">৳${num(s.actualClosing?.cash)}</strong></div>
                    </div>
                    <div style="padding-top: 10px; border-top: 1px dashed var(--border-color); display: flex; justify-content: center;">
                        <span class="audit-status-badge ${badgeClass}">${vText}</span>
                    </div>
                </div>
            `;
        });

        if (closedCount === 0) {
            container.innerHTML = emptyAuditHtml;
            return;
        }

        const summaryHtml = `
            <div class="audit-summary-strip">
                <div class="audit-summary-box">
                    <span class="audit-summary-label">Closed Desks</span>
                    <span class="audit-summary-val">${closedCount}</span>
                </div>
                <div class="audit-summary-box">
                    <span class="audit-summary-label" style="color: var(--success-text);">Balanced</span>
                    <span class="audit-summary-val" style="color: var(--success-text);">${balancedCount}</span>
                </div>
                <div class="audit-summary-box">
                    <span class="audit-summary-label" style="color: ${varianceCount > 0 ? 'var(--warning-text)' : 'var(--text-secondary)'};">With Variance</span>
                    <span class="audit-summary-val" style="color: ${varianceCount > 0 ? 'var(--warning-text)' : 'var(--text-secondary)'};">${varianceCount}</span>
                </div>
            </div>
        `;

        container.innerHTML = summaryHtml + cardsHtml;
    } catch(e) {
        container.innerHTML = `<p style="color: var(--danger-text); font-weight: 600; text-align: center; padding: 20px;">Could not load logs.</p>`;
    }
}

export async function healTodaysOpeningStock() {
    if (!guardRealRole()) return;
    if (!navigator.onLine) { showAppAlert("Offline", "Internet required for fixes."); return; }

    showAppAlert("Fix Opening Stock", "Recalculate today's opening stock from last open day? Live transactions stay.", true, async () => {
        const todayStr = getStrictDate();
        showFlashMessage("Recalculating stock…");
        
        try {
            // 1. Get all of today's active sessions
            const todaysSessionsSnap = await getDocs(query(collection(db, 'sessions'), where('dateStr', '==', todayStr)));

            for (const docSnap of todaysSessionsSnap.docs) {
                const todaySessionId = docSnap.id;
                const deskId = docSnap.data().deskId;

                // 2. Fetch all past sessions for this specific desk
                const pastSnap = await getDocs(query(collection(db, 'sessions'), where('deskId', '==', deskId)));

                let latestPastDateStr = '';
                let maxTime = -1; 

                // 3. Find the most recent date BEFORE today
                pastSnap.forEach(pSnap => {
                    let s = pSnap.data();
                    if (s.dateStr && s.dateStr !== todayStr) {
                        let t = (s.openedAt && typeof s.openedAt.toMillis === 'function') ? s.openedAt.toMillis() : 0;
                        if (t === 0) {
                            let parts = s.dateStr.split('/');
                            if (parts.length === 3) {
                                t = new Date(`${parts[2]}-${parts[1]}-${parts[0]}T00:00:00`).getTime();
                            }
                        }

                        if (t > maxTime) {
                            maxTime = t;
                            latestPastDateStr = s.dateStr;
                        }
                    }
                });

                if (latestPastDateStr) {
                    let earliestTime = Infinity;
                    let trueOpeningInv = {};

                    // 4. Find the EARLIEST session on that past date to get its starting stock
                    pastSnap.forEach(pSnap => {
                        let s = pSnap.data();
                        if (s.dateStr === latestPastDateStr) {
                            let t = (s.openedAt && typeof s.openedAt.toMillis === 'function') ? s.openedAt.toMillis() : 0;
                            if (t === 0) t = Date.now(); 
                            
                            if (t < earliestTime) {
                                earliestTime = t;
                                trueOpeningInv = {};
                                if (s.openingBalances?.inventory) {
                                    Object.entries(s.openingBalances.inventory).forEach(([k, v]) => {
                                        let normKey = getNormalizedTrackAs(k);
                                        if (normKey) trueOpeningInv[normKey] = (trueOpeningInv[normKey] || 0) + Math.trunc(num(v));
                                    });
                                }
                            }
                        }
                    });

                    let carryOverInv = { ...trueOpeningInv };

                    // 5. Add ALL transactions from that past date to calculate the final leftovers
                    const txSnap = await getDocs(query(collection(db, 'transactions'), where('deskId', '==', deskId), where('dateStr', '==', latestPastDateStr), where('isDeleted', '==', false)));

                    txSnap.forEach(tDoc => {
                        let tx = tDoc.data();
                        let change = getInventoryChange(tx);
                        let normTrackAs = getNormalizedTrackAs(tx.trackAs);
                        if (change !== 0 && normTrackAs) carryOverInv[normTrackAs] = (carryOverInv[normTrackAs] || 0) + change;
                    });

                    // 6. Safely UPDATE today's session with the correct inventory math
                    await updateDoc(doc(db, 'sessions', todaySessionId), {
                        'openingBalances.inventory': carryOverInv
                    });
                }
            }
            
            await writeAuditLog('heal_todays_opening_stock', { dateStr: todayStr, sessionCount: todaysSessionsSnap.size });
            showFlashMessage("Opening stock fixed.");
            setTimeout(() => window.location.reload(), 1500);
            
        } catch (e) {
            console.error(e);
            showAppAlert("Fix Failed", "Could not recalculate stock. Try again.");
        }
    }, "Heal Stock");
}

export async function runLedgerDiagnostic() {
    if (!guardRealRole()) return;
    if (!AppState.currentDeskId || AppState.currentDeskId === 'sandbox') {
        showAppAlert("No Active Desk", "Join a desk first.");
        return;
    }

    showFlashMessage("Running diagnostic…");
    let log = `=== LEDGER DIAGNOSTIC ===\n`;
    log += `Date: ${getStrictDate()}\n`;
    log += `Desk: ${AppState.currentDeskId} (${AppState.currentDeskName})\n`;
    log += `Session: ${AppState.currentSessionId}\n\n`;

    try {
        log += `[ SESSIONS LOGGED TODAY ]\n`;
        const sessSnap = await getDocs(query(collection(db, 'sessions'), where('dateStr', '==', getStrictDate()), where('deskId', '==', AppState.currentDeskId)));
        
        if (sessSnap.empty) log += `  ERROR: No sessions exist for today!\n`;
        
        sessSnap.forEach(d => {
            let s = d.data();
            let tStr = (s.openedAt && typeof s.openedAt.toMillis === 'function') ? new Date(s.openedAt.toMillis()).toLocaleTimeString() : 'MISSING_TIMESTAMP';
            log += `> Session: ${d.id}\n`;
            log += `  Status: ${s.status} | Opened: ${tStr}\n`;
            log += `  Opening Inventory Keys: ${Object.keys(s.openingBalances?.inventory || {}).length}\n`;
            log += `  Raw Inv Data: ${JSON.stringify(s.openingBalances?.inventory || {})}\n\n`;
        });

        log += `[ TRANSACTIONS LOGGED TODAY ]\n`;
        const txSnap = await getDocs(query(collection(db, 'transactions'), where('dateStr', '==', getStrictDate()), where('deskId', '==', AppState.currentDeskId)));
        
        let txs = [];
        txSnap.forEach(d => txs.push({docId: d.id, ...d.data()}));
        txs.sort((a,b) => num(a.id) - num(b.id)); 

        log += `Total TX Count: ${txs.length}\n`;
        txs.forEach(t => {
            let delStr = t.isDeleted ? '[DELETED] ' : '';
            log += `  ${t.time} | ${delStr}${t.type} | ${t.name} (Qty: ${num(t.qty)}) | Amt: ${num(t.amount)}\n`;
        });

        const textArea = document.createElement("textarea");
        textArea.value = log;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand("copy");
        document.body.removeChild(textArea);

        showAppAlert("Diagnostic Copied", "Send the copied log to the developer.", false, null, "Got it");

    } catch (e) {
        console.error(e);
        showAppAlert("Diagnostic Failed", e.message);
    }
}

export async function healDeskTransfers() {
    if (!guardRealRole()) return;
    if (!navigator.onLine) { showAppAlert("Offline", "Internet required for fixes."); return; }

    showAppAlert("Fix Transfers", "Re-link today's transfers sent to stale sessions? Continue?", true, async () => {
        const todayStr = getStrictDate();
        showFlashMessage("Scanning transfers…");
        
        try {
            // 1. Fetch all of today's sessions
            const sessSnap = await getDocs(query(collection(db, 'sessions'), where('dateStr', '==', todayStr)));
            
            // 2. Identify the active (latest opened) session ID for each desk
            let activeSessionMap = new Map(); // deskId -> { id, time, openedByUid }
            sessSnap.docs.forEach(docSnap => {
                const s = docSnap.data();
                if (s.status === 'open') {
                    const newTime = (s.openedAt && typeof s.openedAt.toMillis === 'function') ? s.openedAt.toMillis() : (s.openedAt?.seconds ? s.openedAt.seconds * 1000 : 0);
                    const existing = activeSessionMap.get(s.deskId);
                    if (!existing || newTime > existing.time) {
                        activeSessionMap.set(s.deskId, { id: docSnap.id, time: newTime, openedByUid: s.openedByUid });
                    }
                }
            });

            // 3. Fetch all of today's remote transfer_in transactions
            const txSnap = await getDocs(query(
                collection(db, 'transactions'), 
                where('dateStr', '==', todayStr), 
                where('type', '==', 'transfer_in'),
                where('isRemoteTransfer', '==', true)
            ));

            let fixedCount = 0;
            const ops = [];

            txSnap.docs.forEach(docSnap => {
                const tx = docSnap.data();
                const activeSession = activeSessionMap.get(tx.deskId);
                if (activeSession) {
                    let updates = {};
                    if (tx.sessionId !== activeSession.id) {
                        updates.sessionId = activeSession.id;
                    }
                    if (activeSession.openedByUid && activeSession.openedByUid !== 'system' && tx.agentId !== activeSession.openedByUid) {
                        updates.agentId = activeSession.openedByUid;
                    }
                    if (Object.keys(updates).length > 0) {
                        const txDocId = docSnap.id;
                        ops.push(batch => batch.update(doc(db, 'transactions', txDocId), updates));
                        fixedCount++;
                    }
                }
            });

            if (fixedCount > 0) {
                await commitChunked(ops);
                await writeAuditLog('heal_desk_transfers', { dateStr: todayStr, fixedCount });
                showFlashMessage(`Fixed ${fixedCount} transfers.`);
                setTimeout(() => window.location.reload(), 1500);
            } else {
                showAppAlert("All Clear", "All transfers linked correctly.", false, null, "Great");
            }
            
        } catch (e) {
            console.error(e);
            showAppAlert("Fix Failed", "Could not complete fix. Try again.");
        }
    }, "Heal Transfers");
}

export async function healDuplicateSessions() {
    if (!guardRealRole()) return;
    if (!navigator.onLine) { showAppAlert("Offline", "Internet required for fixes."); return; }

    showAppAlert("Fix Sessions", "Merge duplicate sessions and re-link today's transactions to active drawers? Continue?", true, async () => {
        const todayStr = getStrictDate();
        showFlashMessage("Scanning sessions…");

        try {
            // 1. Fetch all of today's sessions & transactions
            const [sessSnap, txSnap] = await Promise.all([
                getDocs(query(collection(db, 'sessions'), where('dateStr', '==', todayStr))),
                getDocs(query(collection(db, 'transactions'), where('dateStr', '==', todayStr)))
            ]);
            
            // Group sessions by deskId
            const deskSessionsMap = new Map();
            sessSnap.docs.forEach(docSnap => {
                const s = docSnap.data();
                if (!s.deskId) return;
                if (!deskSessionsMap.has(s.deskId)) {
                    deskSessionsMap.set(s.deskId, []);
                }
                deskSessionsMap.get(s.deskId).push(docSnap);
            });

            // Count references per sessionId
            const txCountMap = {};
            txSnap.docs.forEach(docSnap => {
                const tx = docSnap.data();
                if (tx.sessionId) {
                    txCountMap[tx.sessionId] = (txCountMap[tx.sessionId] || 0) + 1;
                }
            });

            let mergedTxCount = 0;
            let deletedSessionCount = 0;
            const primarySessionByDesk = new Map();
            const ops = [];

            // 2. Pick the canonical primary session per desk & merge any duplicate sessions
            for (const [deskId, sessions] of deskSessionsMap.entries()) {
                sessions.sort((a, b) => {
                    const aDet = a.id.startsWith('sess_');
                    const bDet = b.id.startsWith('sess_');
                    if (aDet && !bDet) return -1;
                    if (!aDet && bDet) return 1;

                    const aCount = txCountMap[a.id] || 0;
                    const bCount = txCountMap[b.id] || 0;
                    if (aCount !== bCount) return bCount - aCount;

                    const aOpen = a.data().status === 'open' ? 1 : 0;
                    const bOpen = b.data().status === 'open' ? 1 : 0;
                    if (aOpen !== bOpen) return bOpen - aOpen;

                    const aTime = (a.data().openedAt && typeof a.data().openedAt.toMillis === 'function') ? a.data().openedAt.toMillis() : (a.data().openedAt?.seconds ? a.data().openedAt.seconds * 1000 : 0);
                    const bTime = (b.data().openedAt && typeof b.data().openedAt.toMillis === 'function') ? b.data().openedAt.toMillis() : (b.data().openedAt?.seconds ? b.data().openedAt.seconds * 1000 : 0);
                    return aTime - bTime;
                });

                const primarySession = sessions[0];
                const secondarySessions = sessions.slice(1);
                primarySessionByDesk.set(deskId, primarySession.id);

                if (secondarySessions.length > 0) {
                    const pData = primarySession.data();
                    // Opening stock only. Legacy stored session cash is
                    // ignored and left untouched on the primary doc.
                    let mergedOpeningInventory = pData.openingBalances?.inventory || {};
                    let inventoryUpdated = false;

                    secondarySessions.forEach(secSnap => {
                        const secData = secSnap.data();
                        if (secData.openingBalances) {
                            if (Object.keys(mergedOpeningInventory).length === 0 && secData.openingBalances.inventory && Object.keys(secData.openingBalances.inventory).length > 0) {
                                mergedOpeningInventory = secData.openingBalances.inventory;
                                inventoryUpdated = true;
                            }
                        }
                        const secId = secSnap.id; ops.push(batch => batch.delete(doc(db, 'sessions', secId)));
                        deletedSessionCount++;
                    });

                    if (inventoryUpdated) {
                        const primaryId = primarySession.id;
                        const inventoryCopy = mergedOpeningInventory;
                        ops.push(batch => batch.update(doc(db, 'sessions', primaryId), { 'openingBalances.inventory': inventoryCopy }));
                    }
                    const primaryDeskSessionId = primarySession.id;
                    ops.push(batch => batch.update(doc(db, 'desks', deskId), { currentSessionId: primaryDeskSessionId }));
                }
            }

            // 3. Re-link ALL of today's transactions whose sessionId does not match their desk's primary session
            //    (covers both duplicate today sessions AND stale yesterday/overnight sessionIds!)
            txSnap.docs.forEach(docSnap => {
                const tx = docSnap.data();
                if (!tx.deskId) return;
                const canonicalSessionId = primarySessionByDesk.get(tx.deskId);
                if (canonicalSessionId && tx.sessionId !== canonicalSessionId) {
                    const txDocId = docSnap.id;
                    ops.push(batch => batch.update(doc(db, 'transactions', txDocId), { sessionId: canonicalSessionId }));
                    mergedTxCount++;
                }
            });

            if (mergedTxCount === 0 && deletedSessionCount === 0) {
                showAppAlert("All Clear", "All sessions clean. Transactions linked.", false, null, "Great");
                return;
            }

            await commitChunked(ops);
            await writeAuditLog('heal_duplicate_sessions', { dateStr: todayStr, mergedTxCount, deletedSessionCount });
            showFlashMessage(`Fixed ${mergedTxCount} transactions · ${deletedSessionCount} duplicate sessions`);
            setTimeout(() => window.location.reload(), 1500);

        } catch (e) {
            console.error(e);
            showAppAlert("Fix Failed", "Could not complete fix. Try again.");
        }
    }, "Heal Now");
}

export async function populateAdminTransferSection() {
    if (!requireRealRole(AppState, ['admin'])) return;
    const srcSelect = document.getElementById('admin-transfer-source');
    const destSelect = document.getElementById('admin-transfer-dest');
    const itemSelect = document.getElementById('admin-transfer-item');
    if (!srcSelect || !destSelect || !itemSelect) return;

    srcSelect.innerHTML = '<option value="">Loading…</option>';
    destSelect.innerHTML = '<option value="">Loading…</option>';
    itemSelect.innerHTML = '';

    // Populate items
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        itemSelect.appendChild(opt);
    });

    try {
        const activeSessionsSnap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
        let optionsHTML = '<option value="">-- Select Drawer --</option>';
        
        // Same selection + naming as Floor/Desk Transfer so every drawer
        // list agrees (today first, then dedupe; nickname over generic).
        const todaysSessions = selectTodaysOpenSessions(
            activeSessionsSnap.docs.map(d => ({ id: d.id, data: d.data() })),
            getStrictDate()
        );

        for (const docSnap of todaysSessions) {
            const deskData = docSnap.data;
            let userData = undefined;
            let deskInfo = null;
            try {
                const ownerUid = isPersonalDrawerId(deskData.deskId)
                    ? deskData.deskId.slice('personal_'.length)
                    : (deskData.openedByUid || null);
                if (ownerUid) {
                    const uSnap = await getDoc(doc(db, 'users', ownerUid));
                    userData = uSnap.exists() ? uSnap.data() : null;
                }
                if (!isPersonalDrawerId(deskData.deskId)) {
                    const deskSnap = await getDoc(doc(db, 'desks', deskData.deskId));
                    deskInfo = deskSnap.exists() ? deskSnap.data() : null;
                }
            } catch (e) { userData = undefined; console.error(e); }

            // Hide empty agent-less ghosts ("Rangpur") here too; a ghost
            // holding cash/stock/txs stays selectable for recovery.
            const isAgentLess = isAgentLessSession({ session: deskData, userData });
            if (isAgentLess) {
                const sessionTxs = (AppState.transactions || []).filter(tx => txBelongsToDeskOnDate(tx, {
                    deskId: deskData.deskId, sessionId: docSnap.id, dateStr: getStrictDate()
                }));
                let liveCash = 0;
                const liveInv = {};
                Object.entries(deskData.openingBalances?.inventory || {}).forEach(([k, v]) => {
                    const nk = getNormalizedTrackAs(k);
                    liveInv[nk] = (liveInv[nk] || 0) + Math.trunc(num(v));
                });
                sessionTxs.forEach(tx => {
                    const safeCashAmt = (tx.cashAmt !== undefined && tx.cashAmt !== null) ? num(tx.cashAmt) : (tx.payment === 'Cash' ? num(tx.amount) : 0);
                    liveCash = roundMoney(liveCash + safeCashAmt);
                    const change = getInventoryChange(tx);
                    if (change !== 0) {
                        const nk = getNormalizedTrackAs(tx.trackAs);
                        liveInv[nk] = (liveInv[nk] || 0) + change;
                    }
                });
                const totalStockQty = Object.values(liveInv).reduce((sum, qty) => sum + Math.max(0, Math.trunc(num(qty))), 0);
                if (isEmptySession({ totalStockQty, liveCash, txCount: sessionTxs.length })) continue;
            }

            const resolvedName = resolveDrawerDisplay({ session: deskData, userData: userData || null, deskDocData: deskInfo, isAgentLess });
            optionsHTML += `<option value="${escapeHtml(deskData.deskId)}|${escapeHtml(docSnap.id)}|${escapeHtml(deskData.openedByUid || '')}|${escapeHtml((resolvedName.agentName || '').replace(/\|/g, ''))}">${escapeHtml(resolvedName.displayDeskName)}</option>`;
        }

        srcSelect.innerHTML = optionsHTML;
        destSelect.innerHTML = optionsHTML;
        refreshCustomDropdowns([srcSelect, destSelect, itemSelect]);
    } catch (e) {
        console.error("Error populating admin transfers:", e);
        srcSelect.innerHTML = '<option value="">Load Failed</option>';
        destSelect.innerHTML = '<option value="">Load Failed</option>';
        refreshCustomDropdowns([srcSelect, destSelect, itemSelect]);
    }
}

export async function getDeskSessionStock(deskId, sessionId, itemName) {
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === itemName);
    let trackAs = catItem ? (catItem.trackAs === '' ? '' : (catItem.trackAs || itemName)) : itemName;
    let normTarget = getNormalizedTrackAs(trackAs);

    if (!AppState.globalInventoryGroups.includes(normTarget)) return Infinity;

    try {
        const sessionSnap = await getDoc(doc(db, 'sessions', sessionId));
        if (!sessionSnap.exists()) return 0;
        const sessionData = sessionSnap.data();
        let stock = 0;
        if (sessionData.openingBalances?.inventory) {
            Object.entries(sessionData.openingBalances.inventory).forEach(([k, v]) => {
                if (getNormalizedTrackAs(k) === normTarget) stock += num(v);
            });
        }

        // Fetch all transactions for this session
        const txSnap = await getDocs(query(
            collection(db, 'transactions'), 
            where('sessionId', '==', sessionId), 
            where('isDeleted', '==', false)
        ));

        txSnap.forEach(docSnap => {
            const tx = docSnap.data();
            if (getNormalizedTrackAs(tx.trackAs) === normTarget) {
                stock += getInventoryChange(tx);
            }
        });
        return stock;
    } catch (e) {
        console.error("Error checking desk session stock:", e);
        return 0;
    }
}

export async function executeAdminDrawerTransfer() {
    if (!AppState.currentUser) {
        showAppAlert("Session Expired", "Sign in again.");
        return;
    }
    if (!guardRealRole()) return;
    if (isSaving) return;

    const srcSelect = document.getElementById('admin-transfer-source');
    const destSelect = document.getElementById('admin-transfer-dest');
    const itemSelect = document.getElementById('admin-transfer-item');
    const qtyInput = document.getElementById('admin-transfer-qty');

    if (!srcSelect || !destSelect || !itemSelect || !qtyInput) return;

    clearInputError(srcSelect);
    clearInputError(destSelect);
    clearInputError(itemSelect);
    clearInputError(qtyInput);

    const srcVal = srcSelect.value;
    const destVal = destSelect.value;
    const itemName = itemSelect.value;
    const qty = parseInt(qtyInput.value, 10);

    if (!srcVal) { markInputError(srcSelect); showAppAlert("Invalid Selection", "Select From Drawer."); return; }
    if (!destVal) { markInputError(destSelect); showAppAlert("Invalid Selection", "Select To Drawer."); return; }
    if (srcVal === destVal) { markInputError(destSelect); showAppAlert("Invalid Selection", "From and To drawers must differ."); return; }
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) { markInputError(qtyInput); showAppAlert("Invalid Input", "Enter qty 1–10,000."); return; }
    if (!itemName || !getPhysicalItems().includes(itemName)) { markInputError(itemSelect); showAppAlert("Invalid Selection", "Select a valid item."); return; }

    let [srcDeskId, srcSessionId, srcAgentId] = srcVal.split('|');
    let [destDeskId, destSessionId, destAgentId] = destVal.split('|');
    if (srcDeskId && destDeskId && srcDeskId === destDeskId) {
        markInputError(destSelect); showAppAlert("Invalid Selection", "From and To drawers must differ."); return;
    }
    if (!srcDeskId || !srcSessionId || !destDeskId || !destSessionId) {
        showAppAlert("Invalid Desk", "From or To drawer invalid.");
        return;
    }
    let srcDeskName = (srcSelect.options && srcSelect.selectedIndex >= 0) ? srcSelect.options[srcSelect.selectedIndex].text : srcDeskId;
    let destDeskName = (destSelect.options && destSelect.selectedIndex >= 0) ? destSelect.options[destSelect.selectedIndex].text : destDeskId;

    isSaving = true;
    try {
        showFlashMessage("Checking stock…");
        let available = await getDeskSessionStock(srcDeskId, srcSessionId, itemName);
        if (available < qty) {
            showAppAlert("Insufficient Stock", `Only ${num(available)}× ${itemName} in ${srcDeskName}. Nothing transferred.`);
            return;
        }

        let timeStr = new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit', timeZone: 'Asia/Dhaka'});
        let dateStr = getStrictDate();
        // Deterministic ids from one clientTxId: a retried/double-submitted
        // transfer overwrites the same two docs instead of duplicating stock.
        const clientTxId = generateUuid();
        let transferGroupId = 'tr_' + clientTxId;
        const actor = realActor();
        const auditMeta = {
            clientTxId,
            createdByUid: actor.uid,
            createdByName: actor.name,
            // Always stamped (not only while impersonating): the tx is
            // written on behalf of the drawer agents, and rules require
            // actedByAdminUid == the real admin for such creates.
            actedByAdminUid: actor.uid,
            actedByAdminName: actor.name,
            ...(getImpersonationAuditMeta(AppState) || {})
        };

        let senderTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Sent to ${destDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: srcDeskId, sessionId: srcSessionId, agentId: srcAgentId || AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, transferGroupId: transferGroupId, docId: `tx_${clientTxId}_out`, ...auditMeta, timestamp: serverTimestamp() };
        let receiverTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Received from ${srcDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: destDeskId, sessionId: destSessionId, agentId: destAgentId || AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, isRemoteTransfer: true, transferGroupId: transferGroupId, docId: `tx_${clientTxId}_in`, ...auditMeta, timestamp: serverTimestamp() };

        await writeGuardedTransactions([senderTx, receiverTx]);
        await writeAuditLog('admin_drawer_transfer', {
            clientTxId, transferGroupId, itemName, qty,
            srcDeskId, srcSessionId, destDeskId, destSessionId
        });
        qtyInput.value = '';
        srcSelect.value = '';
        destSelect.value = '';
        refreshCustomDropdowns([srcSelect, destSelect]);
        showFlashMessage(`Transferred ${qty}× ${itemName} · ${srcDeskName} → ${destDeskName}`);
        
        // Refresh UI if necessary
        if (typeof window.renderDeskDashboard === 'function' && AppState.currentDeskId) {
            window.renderDeskDashboard(AppState.currentDeskId);
        }
        if (document.getElementById('tab-floor')?.classList.contains('active') && window.renderLiveFloorTab) {
            window.renderLiveFloorTab();
        }
        // Refresh selects
        await populateAdminTransferSection();
    } catch (e) {
        console.error("Admin transfer failed:", e);
        showAppAlert("Transfer Failed", isStockGuardError(e)
            ? `Insufficient stock: ${e.message} Nothing transferred.`
            : "Could not complete transfer.");
    } finally {
        isSaving = false;
    }
}
