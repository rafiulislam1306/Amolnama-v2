// src/utils/ui-helpers.js
import { safeStorageGetJson } from './helpers.js';

let alertConfirmCallback = null;
const modalOpenerMap = new Map();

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
        const activeModals = Array.from(document.querySelectorAll('.modal-overlay.active'));
        if (activeModals.length === 0) return;

        const topModal = activeModals[activeModals.length - 1];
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
            e.preventDefault();
            executeAlertConfirm();
        }
    });
}

export function markInputError(elOrId) {
    if (typeof document === 'undefined') return null;
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId;
    if (!el) return null;
    if (el.classList && typeof el.classList.add === 'function') {
        el.classList.add('input-error');
    }
    const wrapper = typeof el.closest === 'function' ? el.closest('.custom-select-wrapper') : null;
    const customTrigger = wrapper && typeof wrapper.querySelector === 'function'
        ? wrapper.querySelector('.custom-select-trigger')
        : null;
    if (customTrigger && customTrigger.classList && typeof customTrigger.classList.add === 'function') {
        customTrigger.classList.add('input-error');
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
    if (el && el.classList && typeof el.classList.remove === 'function') {
        el.classList.remove('input-error');
    }
    const wrapper = el && typeof el.closest === 'function' ? el.closest('.custom-select-wrapper') : null;
    const customTrigger = wrapper && typeof wrapper.querySelector === 'function'
        ? wrapper.querySelector('.custom-select-trigger')
        : null;
    if (customTrigger && customTrigger.classList && typeof customTrigger.classList.remove === 'function') {
        customTrigger.classList.remove('input-error');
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
    // Use innerText to completely prevent Cross-Site Scripting (XSS)
    msg.innerText = text;
    
    // Inject smooth, native-feeling slide and scale spring animation directly
    msg.style.cssText = `
        position: fixed; top: calc(24px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%) translateY(-20px) scale(0.9);
        background: rgba(18, 12, 38, 0.85); color: #ffffff; padding: 12px 24px; border-radius: 99px;
        font-weight: 700; font-size: 0.9rem; box-shadow: 0 12px 32px rgba(124, 58, 237, 0.25);
        border: 1px solid rgba(167, 139, 250, 0.2); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
        z-index: 100000; opacity: 0; transition: all 0.4s cubic-bezier(0.34, 1.56, 0.64, 1);
        white-space: nowrap; pointer-events: none; text-align: center;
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

export function openModal(modalId) { 
    if (typeof document === 'undefined') return;
    ensureModalFocusTrap();
    const modalEl = document.getElementById(modalId);
    if (!modalEl) return;

    const currentActive = document.activeElement;
    if (currentActive && typeof modalEl.contains === 'function' && !modalEl.contains(currentActive)) {
        modalOpenerMap.set(modalId, currentActive);
    } else if (currentActive && !modalOpenerMap.has(modalId)) {
        modalOpenerMap.set(modalId, currentActive);
    }

    modalEl.classList.add('active');

    const scheduleFocus = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    scheduleFocus(() => {
        if (!modalEl.classList.contains('active')) return;
        const preferred = modalId === 'modal-app-alert'
            ? document.getElementById('app-alert-confirm')
            : getFocusableInModal(modalEl)[0];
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
    const overlay = document.getElementById(modalId);
    if (!overlay) return;
    overlay.classList.remove('active');
    // Reset any inline transform/opacity left behind by drag physics or animation forwards-fill
    const content = overlay.querySelector('.modal-content, .bottom-sheet');
    if (content) {
        content.style.transform = '';
        content.style.transition = '';
        content.style.opacity = '';
    }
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
                        style="background: #fff; color: #0369a1; border: none; padding: 4px 10px; border-radius: 4px; font-weight: 800; cursor: pointer; text-transform: uppercase; font-size: 0.75rem;">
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
            let threshold = sheet.offsetHeight * 0.25; // 25% threshold to trigger a close
            
            // Re-apply the smooth bezier transition for the snap-back or close animation
            sheet.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1)';

            if (delta > threshold) {
                // User dragged far enough -> Slide it completely off screen
                sheet.style.transform = `translateY(100%)`;
                
                // Wait for the animation to finish, then safely remove it from the DOM
                setTimeout(() => {
                    let modal = sheet.closest('.modal-overlay');
                    if (modal) closeModal(modal.id);
                    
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
        
        const optionsContainer = document.createElement('div');
        optionsContainer.className = 'custom-options';
        optionsContainer.setAttribute('role', 'listbox');

        wrapper.appendChild(trigger);
        wrapper.appendChild(optionsContainer);

        let highlightIndex = -1;

        const getSelectableOptions = () => Array.from(optionsContainer.querySelectorAll('.custom-option:not(.disabled)'));

        const clearHighlight = () => {
            optionsContainer.querySelectorAll('.custom-option.highlighted').forEach(o => o.classList.remove('highlighted'));
            highlightIndex = -1;
        };

        const updateHighlight = () => {
            const opts = getSelectableOptions();
            opts.forEach((o, i) => {
                if (i === highlightIndex) {
                    o.classList.add('highlighted');
                    if (typeof o.scrollIntoView === 'function') {
                        o.scrollIntoView({ block: 'nearest' });
                    }
                } else {
                    o.classList.remove('highlighted');
                }
            });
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
        const renderOptions = () => {
            optionsContainer.innerHTML = '';
            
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