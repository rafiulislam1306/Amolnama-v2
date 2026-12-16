// src/utils/ui-helpers.js
import { safeStorageGetJson, debounce } from './helpers.js';

// Re-exported so search inputs can debounce re-renders (P2-17) via ui-helpers.
export { debounce };

let alertConfirmCallback = null;
let alertFocusTarget = 'confirm';
const modalOpenerMap = new Map();
// Open-order modal stack (P2-20): Escape/focus-trap act on the most recently
// opened modal, not the last one in DOM order.
const modalStack = [];
// Modals staff typed into (opt-in via data-dirty-guard): warn before a
// user-initiated close throws the typing away (UI polish round).
const dirtyModals = new Set();
let inertedElements = [];

export function getTopModalId() {
    for (let i = modalStack.length - 1; i >= 0; i--) {
        const el = typeof document !== 'undefined' ? document.getElementById(modalStack[i]) : null;
        if (el && el.classList && el.classList.contains('active')) return modalStack[i];
    }
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        const active = Array.from(document.querySelectorAll('.modal-overlay.active'));
        if (active.length > 0) return active[active.length - 1].id || null;
    }
    return null;
}

function restoreInert() {
    inertedElements.forEach(({ el, prevInert, prevAriaHidden }) => {
        try {
            if ('inert' in el) el.inert = prevInert;
            if (prevInert) el.setAttribute('inert', ''); else el.removeAttribute('inert');
            if (prevAriaHidden === null) el.removeAttribute('aria-hidden');
            else el.setAttribute('aria-hidden', prevAriaHidden);
        } catch (_) {}
    });
    inertedElements = [];
}

// Inert everything outside the top modal so background content leaves the
// tab order / accessibility tree while a dialog is open (P2-15).
export function refreshInert() {
    restoreInert();
    const topId = getTopModalId();
    if (!topId || typeof document === 'undefined' || !document.body) return;
    const top = document.getElementById(topId);
    if (!top || !top.parentElement) return;
    const keepIds = new Set(['flash-live-region', 'offline-banner', 'offline-sync-banner']);
    let node = top;
    while (node && node !== document.body && node.parentElement) {
        const parent = node.parentElement;
        Array.from(parent.children || []).forEach(sibling => {
            if (sibling === node) return;
            if (keepIds.has(sibling.id)) return;
            if (sibling.classList && (sibling.classList.contains('flash-pill') || sibling.classList.contains('pwa-update-banner'))) return;
            if (['SCRIPT', 'STYLE', 'LINK'].includes(sibling.tagName)) return;
            inertedElements.push({
                el: sibling,
                prevInert: 'inert' in sibling ? !!sibling.inert : sibling.hasAttribute('inert'),
                prevAriaHidden: sibling.getAttribute('aria-hidden')
            });
            try {
                if ('inert' in sibling) sibling.inert = true;
                sibling.setAttribute('inert', '');
                sibling.setAttribute('aria-hidden', 'true');
            } catch (_) {}
        });
        node = parent;
    }
}

function getFocusableInModal(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    const selector = 'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
    return Array.from(container.querySelectorAll(selector)).filter(el => {
        if (!el) return false;
        if (el.style && el.style.display === 'none') return false;
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            try {
                const cs = window.getComputedStyle(el);
                if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
            } catch (_) {}
        }
        return true;
    });
}

function ensureModalFocusTrap() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (document._amolnamaFocusTrapBound) return;
    document._amolnamaFocusTrapBound = true;

    document.addEventListener('keydown', (e) => {
        if (typeof document.querySelectorAll !== 'function') return;
        const topId = getTopModalId();
        if (!topId) return;
        const topModal = document.getElementById(topId);
        if (!topModal) return;
        if (e.key === 'Tab') {
            const focusable = getFocusableInModal(topModal);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = document.activeElement;

            if (e.shiftKey) {
                if (!active || active === first || (typeof topModal.contains === 'function' && !topModal.contains(active))) {
                    e.preventDefault();
                    if (typeof last.focus === 'function') last.focus();
                }
            } else {
                if (!active || active === last || (typeof topModal.contains === 'function' && !topModal.contains(active))) {
                    e.preventDefault();
                    if (typeof first.focus === 'function') first.focus();
                }
            }
        } else if (e.key === 'Enter' && topModal.id === 'modal-app-alert' && document.activeElement === document.body) {
            // Never Enter-confirm a destructive alert whose safe default is
            // Cancel (review H9); focus Cancel instead.
            e.preventDefault();
            if (alertFocusTarget === 'cancel') {
                document.getElementById('app-alert-cancel')?.focus?.();
            } else {
                executeAlertConfirm();
            }
        }
    });
}

export function markInputError(elOrId, message) {
    if (typeof document === 'undefined') return null;
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
    if (!el) return null;
    if (el.classList && typeof el.classList.add === 'function') {
        el.classList.add('input-error');
    }
    if (typeof el.setAttribute === 'function') el.setAttribute('aria-invalid', 'true');

    // Inline error text wired via aria-describedby (P2-18)
    let errorId = null;
    if (el.id && typeof document.createElement === 'function') {
        errorId = `${el.id}-error`;
        let errorEl = typeof document.getElementById === 'function' ? document.getElementById(errorId) : null;
        if (!errorEl) {
            errorEl = document.createElement('div');
            errorEl.id = errorId;
            errorEl.className = 'input-error-message';
            if (typeof errorEl.setAttribute === 'function') errorEl.setAttribute('role', 'alert');
            const anchor = (typeof el.closest === 'function' && el.closest('.custom-select-wrapper')) || el;
            if (anchor.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
                anchor.parentNode.insertBefore(errorEl, anchor.nextSibling || null);
            }
        }
        errorEl.innerText = message || 'Please check this field.';
        if (typeof el.getAttribute === 'function' && typeof el.setAttribute === 'function') {
            const existing = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
            if (!existing.includes(errorId)) existing.push(errorId);
            el.setAttribute('aria-describedby', existing.join(' '));
        }
    }

    const wrapper = typeof el.closest === 'function' ? el.closest('.custom-select-wrapper') : null;
    const customTrigger = wrapper && typeof wrapper.querySelector === 'function'
        ? wrapper.querySelector('.custom-select-trigger')
        : null;
    if (customTrigger && customTrigger.classList && typeof customTrigger.classList.add === 'function') {
        customTrigger.classList.add('input-error');
        if (typeof customTrigger.setAttribute === 'function') {
            customTrigger.setAttribute('aria-invalid', 'true');
            if (errorId) customTrigger.setAttribute('aria-describedby', errorId);
        }
        if (typeof customTrigger.focus === 'function') {
            try { customTrigger.focus(); } catch (_) {}
        }
    } else if (typeof el.focus === 'function') {
        try { el.focus(); } catch (_) {}
    }
    if (el.dataset && !el.dataset.errBound && typeof el.addEventListener === 'function') {
        const clearHandler = () => clearInputError(el);
        el.addEventListener('input', clearHandler);
        el.addEventListener('change', clearHandler);
        el.dataset.errBound = 'true';
    }
    return el;
}

export function clearInputError(elOrId) {
    if (typeof document === 'undefined') return;
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
    if (!el) return;
    if (el.classList && typeof el.classList.remove === 'function') {
        el.classList.remove('input-error');
    }
    if (typeof el.removeAttribute === 'function') el.removeAttribute('aria-invalid');
    if (el.id) {
        const errorId = `${el.id}-error`;
        const errorEl = typeof document.getElementById === 'function' ? document.getElementById(errorId) : null;
        if (errorEl && typeof errorEl.remove === 'function') errorEl.remove();
        if (typeof el.getAttribute === 'function' && typeof el.setAttribute === 'function') {
            const remaining = (el.getAttribute('aria-describedby') || '')
                .split(/\s+/).filter(id => id && id !== errorId);
            if (remaining.length > 0) el.setAttribute('aria-describedby', remaining.join(' '));
            else if (typeof el.removeAttribute === 'function') el.removeAttribute('aria-describedby');
        }
    }
    const wrapper = typeof el.closest === 'function' ? el.closest('.custom-select-wrapper') : null;
    const customTrigger = wrapper && typeof wrapper.querySelector === 'function'
        ? wrapper.querySelector('.custom-select-trigger')
        : null;
    if (customTrigger && customTrigger.classList && typeof customTrigger.classList.remove === 'function') {
        customTrigger.classList.remove('input-error');
        if (typeof customTrigger.removeAttribute === 'function') {
            customTrigger.removeAttribute('aria-invalid');
            customTrigger.removeAttribute('aria-describedby');
        }
    }
}

export function scrollPillIntoView(pillEl) {
    if (!pillEl || typeof pillEl.scrollIntoView !== 'function') return;
    try {
        pillEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    } catch (_) {
        try { pillEl.scrollIntoView(); } catch (__) {}
    }
}

export function showAppAlert(title, message, isConfirm = false, confirmCallback = null, confirmText = "OK") {
    if (navigator.vibrate) navigator.vibrate([50, 50, 50]); 
    
    document.getElementById('app-alert-title').innerText = title;
    document.getElementById('app-alert-message').innerText = message;
    
    let cancelBtn = document.getElementById('app-alert-cancel');
    let confirmBtn = document.getElementById('app-alert-confirm');
    let iconBox = document.getElementById('app-alert-icon');
    
    confirmBtn.innerText = confirmText;
    
    if (isConfirm) {
        cancelBtn.style.display = 'block';
        iconBox.style.color = 'var(--warning-text, #b45309)'; 
        iconBox.innerHTML = '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
        confirmBtn.style.background = 'var(--accent-color)';
    } else {
        cancelBtn.style.display = 'none';
        iconBox.style.color = 'var(--danger-text, #dc2626)'; 
        iconBox.innerHTML = '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>';
        confirmBtn.style.background = '#dc2626'; 
    }
    
    const alertModal = document.getElementById('modal-app-alert');
    if (alertModal) {
        if (typeof alertModal.setAttribute === 'function') {
            alertModal.setAttribute('role', 'alertdialog');
            alertModal.setAttribute('aria-modal', 'true');
            alertModal.setAttribute('aria-labelledby', 'app-alert-title');
            alertModal.setAttribute('aria-describedby', 'app-alert-message');
        }
        // Destructive confirms focus Cancel so reflexive Enter cannot confirm (P3-12)
        const destructive = isConfirm && /delete|remove|nuke|empty|kick|destroy|erase|wipe|clear all|reset|discard/i.test(`${title} ${confirmText}`);
        if (alertModal.dataset) {
            alertModal.dataset.focusTarget = destructive ? 'app-alert-cancel' : 'app-alert-confirm';
        }
        alertFocusTarget = destructive ? 'cancel' : 'confirm';
        if (destructive && confirmBtn.style) confirmBtn.style.background = '#b91c1c';
    }
    alertConfirmCallback = confirmCallback;
    openModal('modal-app-alert');
}

export function executeAlertConfirm() {
    const cb = alertConfirmCallback;
    alertConfirmCallback = null;
    closeModal('modal-app-alert');
    if (typeof cb === 'function') cb();
}

export function setButtonLoading(btn, isLoading, loadingText = 'Saving...') {
    if (!btn) return;
    if (isLoading) {
        btn.dataset.originalHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<span style="display: inline-flex; align-items: center; justify-content: center; gap: 8px;">
            <svg style="animation: spin 1s linear infinite; width: 18px; height: 18px; flex-shrink: 0;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-opacity="0.25"></circle>
                <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor"></path>
            </svg>
            <span>${loadingText}</span>
        </span>`;
    } else {
        btn.disabled = false;
        if (btn.dataset.originalHtml) {
            btn.innerHTML = btn.dataset.originalHtml;
            delete btn.dataset.originalHtml;
        }
    }
}
window.setButtonLoading = setButtonLoading;

// Exposed globally for compatibility with transaction saves
window.renderOfflineBanner = function(count) {
    if (window.updateNetworkStatus) window.updateNetworkStatus();
}

export function showFlashMessage(text) {
    if (navigator.vibrate) navigator.vibrate(50); 
    let msg = document.createElement('div');
    msg.className = 'flash-pill';
    msg.setAttribute('role', 'status');
    msg.setAttribute('aria-live', 'polite');
    msg.setAttribute('aria-atomic', 'true');
    const liveRegion = document.getElementById('flash-live-region');
    if (liveRegion) {
        liveRegion.textContent = '';
        setTimeout(() => { liveRegion.textContent = text; }, 30);
    }
    // Use innerText to completely prevent Cross-Site Scripting (XSS)
    msg.innerText = text;
    
    // Inject smooth, native-feeling slide and scale spring animation directly
    msg.style.cssText = `
        position: fixed; top: calc(24px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%) translateY(-20px) scale(0.9);
        background: rgba(18, 12, 38, 0.92); color: #ffffff; padding: 12px 24px; border-radius: 16px;
        font-weight: 700; font-size: 0.9rem; box-shadow: 0 12px 32px rgba(124, 58, 237, 0.25);
        border: 1px solid rgba(167, 139, 250, 0.2); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
        z-index: 100000; opacity: 0; transition: all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1);
        white-space: normal; overflow-wrap: anywhere; max-width: min(92vw, 480px); pointer-events: none; text-align: center;
    `;
    
    document.body.appendChild(msg); 
    
    // Trigger slide down and scale up with spring physics
    setTimeout(() => {
        msg.style.transform = 'translateX(-50%) translateY(0) scale(1)';
        msg.style.opacity = '1';
    }, 10);

    // Trigger slide up, scale down and remove
    setTimeout(() => {
        msg.style.transform = 'translateX(-50%) translateY(-20px) scale(0.9)';
        msg.style.opacity = '0';
        setTimeout(() => msg.remove(), 400);
    }, 2700);
}


// Sheet drag-dismiss: 25% of a tall sheet is a long thumb travel, so cap
// the distance; keep a floor so a small sheet does not close on a nudge.
export function sheetDismissThreshold(sheetHeight) {
    const h = Number(sheetHeight) || 0;
    if (h <= 0) return 96;
    return Math.min(140, Math.max(72, h * 0.22));
}

// Height actually visible above the soft keyboard.
export function computeVisualViewportHeight(innerHeight, visualHeight) {
    const inner = Number(innerHeight) || 0;
    const visual = Number(visualHeight) || 0;
    if (visual > 0 && (inner <= 0 || visual <= inner)) return Math.round(visual);
    return Math.round(inner);
}

let visualViewportBound = false;
export function initVisualViewport() {
    if (visualViewportBound || typeof window === 'undefined' || typeof document === 'undefined') return;
    visualViewportBound = true;
    const apply = () => {
        const vv = window.visualViewport;
        const h = computeVisualViewportHeight(window.innerHeight, vv && vv.height);
        const rootStyle = document.documentElement && document.documentElement.style;
        if (h > 0 && rootStyle && typeof rootStyle.setProperty === 'function') {
            try { rootStyle.setProperty('--vvh', `${h}px`); } catch (_) {}
        }
    };
    apply();
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
        window.visualViewport.addEventListener('resize', apply);
        window.visualViewport.addEventListener('scroll', apply);
    }
    if (typeof window.addEventListener === 'function') {
        window.addEventListener('orientationchange', () => setTimeout(apply, 250));
    }
    // Keep the focused field (and its submit button below it) visible
    // when the keyboard opens inside a sheet.
    if (typeof document.addEventListener === 'function') {
        document.addEventListener('focusin', (e) => {
            const el = e && e.target;
            if (!el || typeof el.scrollIntoView !== 'function') return;
            if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
            const modal = typeof el.closest === 'function' ? el.closest('.modal-overlay.active') : null;
            if (!modal) return;
            setTimeout(() => {
                try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {}
            }, 280);
        });
    }
}

export function isModalDirty(modalId) {
    return dirtyModals.has(modalId);
}

// User-initiated close (X / Cancel / overlay tap / Escape / drag): if the
// staff member typed into a guarded form, confirm before discarding.
// Programmatic closeModal() after a successful save stays instant.
export function requestCloseModal(modalId) {
    if (!dirtyModals.has(modalId)) {
        closeModal(modalId);
        return true;
    }
    showAppAlert(
        'Discard Changes?',
        'You typed something in this form. Closing now will discard it.',
        true,
        () => closeModal(modalId),
        'Discard'
    );
    return false;
}

function bindDirtyGuard(modalEl, modalId) {
    if (!modalEl || !modalEl.dataset || modalEl.dataset.dirtyGuard !== 'true') return;
    dirtyModals.delete(modalId);
    if (modalEl.dataset.dirtyBound === 'true' || typeof modalEl.addEventListener !== 'function') return;
    modalEl.dataset.dirtyBound = 'true';
    const mark = (e) => {
        const el = e && e.target;
        if (!el || !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
        if (el.type === 'search' || /search/i.test(el.id || '')) return;
        if (modalEl.classList && modalEl.classList.contains('active')) dirtyModals.add(modalId);
    };
    modalEl.addEventListener('input', mark);
    modalEl.addEventListener('change', mark);
}

export function openModal(modalId) {
    if (typeof document === 'undefined') return;
    ensureModalFocusTrap();
    const modalEl = document.getElementById(modalId);
    if (!modalEl) return;
    initVisualViewport();
    bindDirtyGuard(modalEl, modalId);

    const currentActive = document.activeElement;
    if (currentActive && typeof modalEl.contains === 'function' && !modalEl.contains(currentActive)) {
        modalOpenerMap.set(modalId, currentActive);
    } else if (currentActive && !modalOpenerMap.has(modalId)) {
        modalOpenerMap.set(modalId, currentActive);
    }

    // Dialog semantics (P2-15): role/aria-modal/aria-labelledby from heading
    if (typeof modalEl.setAttribute === 'function') {
        const existingRole = typeof modalEl.getAttribute === 'function' ? modalEl.getAttribute('role') : null;
        if (!existingRole) modalEl.setAttribute('role', 'dialog');
        modalEl.setAttribute('aria-modal', 'true');
        const heading = typeof modalEl.querySelector === 'function'
            ? modalEl.querySelector('h1, h2, h3, h4, .modal-title')
            : null;
        if (heading) {
            if (!heading.id) heading.id = `${modalId}-title`;
            if (typeof heading.setAttribute === 'function' && !heading.getAttribute('tabindex')) {
                heading.setAttribute('tabindex', '-1');
            }
            modalEl.setAttribute('aria-labelledby', heading.id);
        } else if (typeof modalEl.getAttribute === 'function' && !modalEl.getAttribute('aria-label')) {
            modalEl.setAttribute('aria-label', modalId.replace(/^modal-/, '').replace(/-/g, ' '));
        }
    }

    const stackIdx = modalStack.indexOf(modalId);
    if (stackIdx >= 0) modalStack.splice(stackIdx, 1);
    modalStack.push(modalId);
    modalEl.classList.add('active');
    refreshInert();

    const scheduleFocus = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    scheduleFocus(() => {
        if (!modalEl.classList.contains('active')) return;
        let preferred = null;
        const focusTargetId = modalEl.dataset && modalEl.dataset.focusTarget;
        if (focusTargetId) preferred = document.getElementById(focusTargetId);
        if (!preferred) {
            const focusable = getFocusableInModal(modalEl);
            // First form field, else heading, else close/first control (not the X by default)
            // First form field — but not search boxes / qty keypad, where
            // auto-focus would pop the soft keyboard over the sheet.
            preferred = (modalId === 'modal-quantity' ? null : focusable.find(el =>
                ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)
                && el.type !== 'search' && !/search/i.test(el.id || '')))
                || (typeof modalEl.querySelector === 'function' ? modalEl.querySelector('h1, h2, h3, h4, .modal-title') : null)
                || focusable[0];
        }
        if (preferred && typeof preferred.focus === 'function') {
            try { preferred.focus(); } catch (_) {}
        }
    });
}

export function closeModal(modalId) {
    if (typeof document === 'undefined') return;
    if (modalId === 'modal-app-alert') {
        alertConfirmCallback = null;
    }
    dirtyModals.delete(modalId);
    const overlay = document.getElementById(modalId);
    const stackIdx = modalStack.indexOf(modalId);
    if (stackIdx >= 0) modalStack.splice(stackIdx, 1);
    if (!overlay) { refreshInert(); return; }
    overlay.classList.remove('active');
    // Reset any inline transform/opacity left behind by drag physics or animation forwards-fill
    const content = typeof overlay.querySelector === 'function'
        ? overlay.querySelector('.modal-content, .bottom-sheet') : null;
    if (content && content.style) {
        content.style.transform = '';
        content.style.transition = '';
        content.style.opacity = '';
    }
    refreshInert();
    const opener = modalOpenerMap.get(modalId);
    modalOpenerMap.delete(modalId);
    if (opener && typeof opener.focus === 'function' && opener.isConnected !== false) {
        try { opener.focus(); } catch (_) {}
    }
}

export function showTooltip(element, text) {
    document.querySelectorAll('.mobile-tooltip').forEach(el => el.remove());
    
    let tooltip = document.createElement('div');
    tooltip.className = 'mobile-tooltip';
    tooltip.innerText = text;
    document.body.appendChild(tooltip);
    
    let rect = element.getBoundingClientRect();
    
    tooltip.style.left = (rect.left + (rect.width / 2)) + 'px';
    tooltip.style.top = (rect.top - 10) + 'px'; 
    
    setTimeout(() => tooltip.classList.add('show'), 10);
    
    setTimeout(() => {
        tooltip.classList.remove('show');
        setTimeout(() => tooltip.remove(), 200); 
    }, 2500);
}

// ==========================================
//    NETWORK STATUS ENGINE
// ==========================================
export function initNetworkStatus() {
    if (typeof document === 'undefined' || !document.body) return;

    function updateNetworkStatus() {
        if (typeof document === 'undefined' || !document.body) return;
        const rawTxs = safeStorageGetJson('amolnama_offline_txs', []);
        const rawSessions = safeStorageGetJson('amolnama_offline_sessions', []);
        const offlineTxs = Array.isArray(rawTxs) ? rawTxs : [];
        const offlineSessions = Array.isArray(rawSessions) ? rawSessions : [];
        const count = offlineTxs.length + offlineSessions.length;

        // Hide static index.html red banner since we are using our unified dynamic banner
        const staticRedBanner = document.getElementById('offline-banner');
        if (staticRedBanner) staticRedBanner.style.display = 'none';

        let banner = document.getElementById('offline-sync-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'offline-sync-banner';
            banner.setAttribute('role', 'status');
            banner.setAttribute('aria-live', 'polite');
            banner.setAttribute('aria-atomic', 'true');
            banner.style.cssText = `
                position: fixed; top: 0; left: 0; right: 0; z-index: 100000;
                color: #fff; padding: 10px 16px;
                font-weight: 600; font-size: 0.85rem; text-align: center;
                display: flex; justify-content: space-between; align-items: center;
                transition: all 0.3s ease;
                padding-top: calc(10px + env(safe-area-inset-top));
            `;
            document.body.appendChild(banner);
        }

        if (!navigator.onLine) {
            banner.style.background = count > 0 ? '#b45309' : '#dc2626';
            banner.style.boxShadow = count > 0 ? '0 4px 12px rgba(180, 83, 9, 0.3)' : '0 4px 12px rgba(220, 38, 38, 0.3)';
            
            banner.innerHTML = count > 0 
                ? `<span style="display: inline-flex; align-items: center; gap: 6px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>Offline: ${count} pending sales queued</span> <span style="font-size: 0.72rem; opacity: 0.9; font-weight: 700;">Reconnect to sync</span>`
                : `<div style="display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m2 2 20 20"/><path d="M8.53 8.53a9 9 0 0 1 11.23 3.86"/><path d="M4.68 4.68a13 13 0 0 0-2.6 1.74"/><path d="M2.08 9.5A13 13 0 0 1 4.5 7.1"/></svg>
                    OFFLINE - Changes Queued Locally
                   </div>`;
            
            banner.style.display = 'flex';
            document.body.style.paddingTop = '44px';
        } else if (count > 0) {
            banner.style.background = '#0369a1';
            banner.style.boxShadow = '0 4px 12px rgba(3, 105, 161, 0.3)';
            banner.innerHTML = `
                <span style="display: flex; align-items: center; gap: 6px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" style="animation: spin 1s linear infinite;"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
                    Syncing Queue: ${count} pending sales...
                </span>
                <button onclick="if(window.syncOfflineTransactions) window.syncOfflineTransactions()" 
                        style="background: #fff; color: #0369a1; border: none; padding: 10px 14px; min-height: 44px; border-radius: 8px; font-weight: 800; cursor: pointer; text-transform: uppercase; font-size: 0.75rem;">
                    SYNC NOW
                </button>
            `;
            banner.style.display = 'flex';
            document.body.style.paddingTop = '44px';

            // Auto-trigger sync on reconnection
            if (window.syncOfflineTransactions) {
                window.syncOfflineTransactions();
            }
        } else {
            banner.style.display = 'none';
            document.body.style.paddingTop = '';
        }
    }

    window.updateNetworkStatus = updateNetworkStatus;

    // Listen for network changes in real-time
    window.addEventListener('online', () => {
        showFlashMessage("Back Online! Syncing...");
        updateNetworkStatus();
    });
    window.addEventListener('offline', updateNetworkStatus);

    // Run a check immediately when the app loads
    updateNetworkStatus();
}

// ==========================================
//   NATIVE BOTTOM SHEET DRAG PHYSICS
// ==========================================
export function setupBottomSheetDrag() {
    document.querySelectorAll('.bottom-sheet, .modal-content').forEach(sheet => {
        // Exclude full-screen modals and popups that shouldn't be swipe-closed
        if (sheet.closest('#modal-app-alert, #modal-auth, #modal-settings, #modal-desk-select, #modal-close-desk, #modal-nicknames, #modal-trash, #modal-audit, #modal-recycle-tracker, #modal-call-rates, #modal-manage-rates, #modal-package-form')) return; 
        if (sheet.dataset && sheet.dataset.dragBound) return;
        if (sheet.dataset) sheet.dataset.dragBound = '1';

        let startY = 0;
        let currentY = 0;
        let isDragging = false;
        let activeScrollEl = null;

        sheet.addEventListener('touchstart', (e) => {
            startY = e.touches[0].clientY;
            currentY = startY; 
            isDragging = true;
            
            // Dynamically find the innermost scrollable container the user touched
            activeScrollEl = null;
            let el = e.target;
            while (el && el !== sheet && el !== document.body) {
                const style = window.getComputedStyle(el);
                if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight) {
                    activeScrollEl = el;
                    break;
                }
                el = el.parentElement;
            }

            // Remove CSS animation transitions so the sheet sticks to the thumb perfectly 1:1
            sheet.style.transition = 'none';
        }, { passive: true });

        sheet.addEventListener('touchmove', (e) => {
            if (!isDragging) return;
            
            currentY = e.touches[0].clientY;
            let delta = currentY - startY;

            // If we're interacting with a scrollable element
            if (activeScrollEl) {
                // If the element is scrolled down, let the native scroll handle everything
                if (activeScrollEl.scrollTop > 0) {
                    isDragging = false;
                    return;
                }
                
                // If it's at the top, but the user is pulling UP (scrolling down the list), let native scroll handle it
                if (delta < 0) {
                    isDragging = false;
                    return;
                }
            } else {
                // No scrollable element. If user pulls UP, just abort dragging (can't drag sheet up past the top)
                if (delta < 0) {
                    isDragging = false;
                    return;
                }
            }

            // At this point: 
            // - The user is pulling DOWN (delta > 0)
            // - They are either touching a non-scrollable area, OR a scrollable area that is pinned to the very top.
            // We intercept this to drag the sheet.
            if (delta > 0) {
                e.preventDefault();
                sheet.style.transform = `translateY(${delta}px)`;
            }
        }, { passive: false });

        sheet.addEventListener('touchend', (e) => {
            if (!isDragging) return;
            isDragging = false;
            
            let delta = currentY - startY;
            let threshold = sheetDismissThreshold(sheet.offsetHeight);
            
            // Re-apply the smooth bezier transition for the snap-back or close animation
            sheet.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)';

            if (delta > threshold) {
                // User dragged far enough -> Slide it completely off screen
                sheet.style.transform = `translateY(100%)`;
                
                // Wait for the animation to finish, then safely remove it from the DOM
                setTimeout(() => {
                    let modal = sheet.closest('.modal-overlay');
                    if (modal && !requestCloseModal(modal.id)) {
                        // Dirty form: staff chose to keep typing, snap back.
                        sheet.style.transform = 'translateY(0)';
                        setTimeout(() => { sheet.style.transform = ''; sheet.style.transition = ''; }, 250);
                        return;
                    }
                    
                    // Reset the inline styles so it works normally the next time it's opened
                    setTimeout(() => { sheet.style.transform = ''; sheet.style.transition = ''; }, 50);
                }, 250);
            } else {
                // User didn't drag far enough -> Snap it smoothly back into place
                sheet.style.transform = 'translateY(0)';
                setTimeout(() => { sheet.style.transform = ''; sheet.style.transition = ''; }, 250);
            }
        });
    });
}

// ==========================================
//   CUSTOM UI DROPDOWN GENERATOR
// ==========================================
export function initCustomDropdowns() {
    const selects = document.querySelectorAll('select.settings-input');

    selects.forEach(select => {
        // Skip if already converted
        if (select.closest('.custom-select-wrapper')) return;

        // Hide original select completely
        select.style.display = 'none';

        // Create the wrapper architecture
        const wrapper = document.createElement('div');
        wrapper.className = 'custom-select-wrapper';
        select.parentNode.insertBefore(wrapper, select);
        wrapper.appendChild(select);

        const trigger = document.createElement('div');
        trigger.className = 'custom-select-trigger';
        trigger.setAttribute('tabindex', '0');
        trigger.setAttribute('role', 'combobox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-haspopup', 'listbox');
        // Label from the native <label for> / aria-label so the combobox is named (P2-16)
        const labelEl = select.id && typeof document.querySelector === 'function'
            ? document.querySelector(`label[for="${select.id}"]`) : null;
        const labelText = (labelEl && (labelEl.innerText || labelEl.textContent) || select.getAttribute('aria-label') || '')
            .replace(/\*\s*$/, '').trim();
        if (labelText) trigger.setAttribute('aria-label', labelText);
        if (select.required || select.getAttribute('aria-required') === 'true') {
            trigger.setAttribute('aria-required', 'true');
        }
        if (select.id) trigger.id = `${select.id}-trigger`;

        const optionsContainer = document.createElement('div');
        optionsContainer.className = 'custom-options';
        optionsContainer.setAttribute('role', 'listbox');
        if (labelText) optionsContainer.setAttribute('aria-label', labelText);
        if (select.id) {
            optionsContainer.id = `${select.id}-options`;
            trigger.setAttribute('aria-controls', optionsContainer.id);
        }

        wrapper.appendChild(trigger);
        wrapper.appendChild(optionsContainer);

        let highlightIndex = -1;
        let typeaheadBuffer = '';
        let typeaheadTimer = null;

        const getSelectableOptions = () => Array.from(optionsContainer.querySelectorAll('.custom-option:not(.disabled)'));

        const clearHighlight = () => {
            optionsContainer.querySelectorAll('.custom-option.highlighted').forEach(o => o.classList.remove('highlighted'));
            highlightIndex = -1;
            trigger.removeAttribute('aria-activedescendant');
        };

        const updateHighlight = () => {
            const opts = getSelectableOptions();
            opts.forEach((o, i) => {
                if (i === highlightIndex) {
                    o.classList.add('highlighted');
                    if (o.id) trigger.setAttribute('aria-activedescendant', o.id);
                    if (typeof o.scrollIntoView === 'function') {
                        o.scrollIntoView({ block: 'nearest' });
                    }
                } else {
                    o.classList.remove('highlighted');
                }
            });
            if (highlightIndex < 0) trigger.removeAttribute('aria-activedescendant');
        };

        const openDropdown = () => {
            if (typeof select._refreshCustomDropdown === 'function') {
                select._refreshCustomDropdown();
            }
            // Close any other open dropdowns first
            document.querySelectorAll('.custom-options.open').forEach(el => {
                if (el !== optionsContainer) {
                    el.classList.remove('open', 'open-up');
                    const prev = el.previousElementSibling;
                    if (prev) {
                        prev.classList.remove('open', 'open-up');
                        prev.setAttribute('aria-expanded', 'false');
                    }
                }
            });
            optionsContainer.classList.remove('open-up');
            trigger.classList.remove('open-up');
            if (typeof trigger.getBoundingClientRect === 'function' && typeof window !== 'undefined' && typeof window.innerHeight === 'number') {
                const rect = trigger.getBoundingClientRect();
                const spaceBelow = window.innerHeight - rect.bottom;
                const spaceAbove = rect.top;
                if (spaceBelow < 220 && spaceAbove > spaceBelow) {
                    optionsContainer.classList.add('open-up');
                    trigger.classList.add('open-up');
                }
            }
            optionsContainer.classList.add('open');
            trigger.classList.add('open');
            trigger.setAttribute('aria-expanded', 'true');
            const opts = getSelectableOptions();
            const selIdx = opts.findIndex(o => o.classList.contains('selected'));
            highlightIndex = selIdx >= 0 ? selIdx : (opts.length > 0 ? 0 : -1);
            updateHighlight();
        };

        const closeDropdown = () => {
            optionsContainer.classList.remove('open', 'open-up');
            trigger.classList.remove('open', 'open-up');
            trigger.setAttribute('aria-expanded', 'false');
            clearHighlight();
        };

        const toggleDropdown = () => {
            if (optionsContainer.classList.contains('open')) {
                closeDropdown();
            } else {
                openDropdown();
            }
        };

        // Core rendering logic
        let optionCounter = 0;
        const renderOptions = () => {
            optionsContainer.innerHTML = '';
            optionCounter = 0;
            
            let selectedText = select.options[select.selectedIndex]?.text || 'Select...';
            // Render HTML structure safely without the variable
            trigger.innerHTML = `<span class="custom-trigger-text" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-right: 12px;"></span> 
                                 <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><polyline points="6 9 12 15 18 9"/></svg>`;
            // Inject text safely via innerText
            const triggerTextSpan = trigger.querySelector('.custom-trigger-text');
            if (triggerTextSpan) triggerTextSpan.innerText = selectedText;

            Array.from(select.children).forEach(child => {
                if (child.tagName === 'OPTGROUP') {
                    const groupLabel = document.createElement('div');
                    groupLabel.className = 'custom-optgroup';
                    groupLabel.innerText = child.label;
                    optionsContainer.appendChild(groupLabel);
                    Array.from(child.children).forEach(opt => createOptionEl(opt));
                } else if (child.tagName === 'OPTION') {
                    createOptionEl(child);
                }
            });
        };

        const createOptionEl = (opt) => {
            const optEl = document.createElement('div');
            optEl.className = 'custom-option';
            if (select.id) optEl.id = `${select.id}-option-${optionCounter++}`;
            optEl.setAttribute('role', 'option');
            optEl.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
            if (opt.selected) optEl.classList.add('selected');
            if (opt.disabled) {
                optEl.classList.add('disabled');
                optEl.setAttribute('aria-disabled', 'true');
            }
            optEl.innerText = opt.text;
            
            if (!opt.disabled) {
                optEl.addEventListener('click', (e) => {
                    e.stopPropagation();
                    select.value = opt.value; 
                    select.dispatchEvent(new Event('change')); // Tell the app it changed!
                    renderOptions(); 
                    closeDropdown();
                });
            }
            optionsContainer.appendChild(optEl);
        };

        select._refreshCustomDropdown = renderOptions;
        renderOptions();

        // Magic: Auto-rebuild if the app adds new items to the original hidden select
        const observer = new MutationObserver(renderOptions);
        observer.observe(select, { childList: true });
        select._customDropdownObserver = observer;

        // Click to toggle logic
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleDropdown();
        });

        // Accessible Keyboard navigation
        trigger.addEventListener('keydown', (e) => {
            const isOpen = optionsContainer.classList.contains('open');

            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (!isOpen) {
                    openDropdown();
                } else {
                    const opts = getSelectableOptions();
                    if (highlightIndex >= 0 && highlightIndex < opts.length) {
                        opts[highlightIndex].click();
                    } else {
                        closeDropdown();
                    }
                }
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (!isOpen) {
                    openDropdown();
                } else {
                    const opts = getSelectableOptions();
                    if (opts.length > 0) {
                        highlightIndex = (highlightIndex + 1) % opts.length;
                        updateHighlight();
                    }
                }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (!isOpen) {
                    openDropdown();
                } else {
                    const opts = getSelectableOptions();
                    if (opts.length > 0) {
                        highlightIndex = (highlightIndex - 1 + opts.length) % opts.length;
                        updateHighlight();
                    }
                }
            } else if (e.key === 'Escape') {
                if (isOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeDropdown();
                }
            } else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                if (!isOpen) openDropdown();
                const opts = getSelectableOptions();
                if (opts.length > 0) {
                    highlightIndex = e.key === 'Home' ? 0 : opts.length - 1;
                    updateHighlight();
                }
            } else if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                // Type-ahead: jump to first option starting with typed text
                typeaheadBuffer += e.key.toLowerCase();
                clearTimeout(typeaheadTimer);
                typeaheadTimer = setTimeout(() => { typeaheadBuffer = ''; }, 700);
                if (!isOpen) openDropdown();
                const opts = getSelectableOptions();
                const match = opts.findIndex(o => (o.innerText || o.textContent || '').trim().toLowerCase().startsWith(typeaheadBuffer));
                if (match >= 0) {
                    highlightIndex = match;
                    updateHighlight();
                }
            }
        });
    });

    // Close dropdowns if tapping outside (bind once per document/listener target to avoid memory leaks)
    if (document._amolnamaDropdownCloseBoundFor !== document.addEventListener) {
        document._amolnamaDropdownCloseBoundFor = document.addEventListener;
        document.addEventListener('click', () => {
            document.querySelectorAll('.custom-options.open').forEach(el => {
                el.classList.remove('open', 'open-up');
                const prev = el.previousElementSibling;
                if (prev) {
                    prev.classList.remove('open', 'open-up');
                    prev.setAttribute('aria-expanded', 'false');
                }
            });
        });
    }
}

export function refreshCustomDropdowns(selectOrIds) {
    const targets = selectOrIds
        ? (Array.isArray(selectOrIds) ? selectOrIds : [selectOrIds])
        : Array.from(document.querySelectorAll('select.settings-input'));

    targets.forEach(target => {
        const el = typeof target === 'string' ? document.getElementById(target) : target;
        if (el && typeof el._refreshCustomDropdown === 'function') {
            el._refreshCustomDropdown();
        }
    });
}
if (typeof window !== 'undefined') window.refreshCustomDropdowns = refreshCustomDropdowns;

export function disconnectCustomDropdownObservers() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('select.settings-input').forEach(select => {
        if (select._customDropdownObserver) {
            select._customDropdownObserver.disconnect();
            delete select._customDropdownObserver;
        }
    });
}

// Give every date input an accessible name (P2-16): explicit label wins,
// otherwise aria-label from id/placeholder context.
export function initDatePickerLabels() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    document.querySelectorAll('input[type="date"], input[type="datetime-local"]').forEach(input => {
        if (input.getAttribute('aria-label') || input.getAttribute('aria-labelledby')) return;
        const labelEl = input.id && typeof document.querySelector === 'function'
            ? document.querySelector(`label[for="${input.id}"]`) : null;
        const text = labelEl && (labelEl.innerText || labelEl.textContent);
        input.setAttribute('aria-label', text ? text.replace(/\*\s*$/, '').trim() : 'Select date');
    });
}
