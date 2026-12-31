// src/features/pwa.js
import { showAppAlert, showFlashMessage } from '../utils/ui-helpers.js';

let deferredPrompt = null;
let waitingWorker = null;
let updateAccepted = false;
let updateRepromptTimer = null;

const UPDATE_CHECK_MS = 60 * 60 * 1000; // hourly (POS stays open all day)

function isIos() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent || '')
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalone() {
    return window.matchMedia?.('(display-mode: standalone)').matches
        || navigator.standalone === true;
}

function setInstallButtonsVisible(visible) {
    document.querySelectorAll('[data-install-app]').forEach(btn => {
        // Hub row is a flex menu row; auth button is a flex CTA.
        btn.style.display = visible ? 'flex' : 'none';
    });
}

function showIosInstallGuidance() {
    const guidance = document.getElementById('ios-install-guidance');
    if (guidance) guidance.style.display = 'block';
    const hubBtn = document.getElementById('install-app-btn-hub');
    const hubDesc = document.getElementById('install-app-desc-hub');
    if (hubBtn) hubBtn.style.display = 'flex';
    if (hubDesc) hubDesc.textContent = 'Tap Share, then "Add to Home Screen"';
}

// Dirty = typed ERS amount or a half-filled modal form. Reloading then
// would silently destroy in-progress work (P2-14), so warn first.
function hasDirtyInput() {
    const ers = document.getElementById('ers-display');
    const ersDigits = ers ? String(ers.textContent || '').replace(/[^0-9]/g, '') : '';
    if (ersDigits !== '' && ersDigits !== '0') return true;
    const activeModals = document.querySelectorAll('.modal-overlay.active');
    for (const modal of activeModals) {
        if (['modal-auth', 'splash-screen', 'modal-app-alert'].includes(modal.id)) continue;
        const fields = modal.querySelectorAll('input, textarea, select');
        for (const field of fields) {
            if (field.type === 'hidden' || field.type === 'checkbox' || field.type === 'radio') continue;
            if (field.value && String(field.value).trim() !== '' && String(field.value) !== '0') return true;
        }
    }
    return false;
}

function applyUpdate() {
    updateAccepted = true;
    hideUpdateBanner();
    if (waitingWorker) {
        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
        // controllerchange reloads; fallback if it never fires.
        setTimeout(() => { if (updateAccepted) window.location.reload(); }, 2500);
    } else {
        window.location.reload();
    }
}

function hideUpdateBanner() {
    document.getElementById('pwa-update-banner')?.remove();
}

// Non-blocking update pill (P2-14): staff can finish the current sale first.
// "Later" re-prompts in an hour while the worker is still waiting.
function showUpdateBanner() {
    if (!waitingWorker || document.getElementById('pwa-update-banner')) return;
    const banner = document.createElement('div');
    banner.id = 'pwa-update-banner';
    banner.className = 'pwa-update-banner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');

    const text = document.createElement('span');
    text.textContent = 'New version ready. Tap Refresh.';
    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'pwa-update-reload';
    reloadBtn.textContent = 'Refresh';
    reloadBtn.addEventListener('click', () => {
        if (hasDirtyInput()) {
            showAppAlert(
                'Unsaved Work',
                'You have an amount or form in progress. Reloading now will discard it. Reload anyway?',
                true,
                applyUpdate,
                'Reload Anyway'
            );
        } else {
            applyUpdate();
        }
    });
    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'pwa-update-later';
    laterBtn.textContent = 'Later';
    laterBtn.addEventListener('click', () => {
        hideUpdateBanner();
        clearTimeout(updateRepromptTimer);
        updateRepromptTimer = setTimeout(showUpdateBanner, UPDATE_CHECK_MS);
    });

    banner.append(text, reloadBtn, laterBtn);
    document.body.appendChild(banner);
}

function trackWaitingWorker(worker) {
    if (!worker) return;
    waitingWorker = worker;
    // Auto-apply when nothing is in progress: a stale session hid a
    // deployed fix live. Dirty input still gets the banner choice.
    if (!hasDirtyInput()) { applyUpdate(); return; }
    // Don't cover the splash/auth flow; the pill is non-blocking anyway.
    const splash = document.getElementById('splash-screen');
    if (splash && splash.classList.contains('active')) {
        setTimeout(showUpdateBanner, 1500);
    } else {
        showUpdateBanner();
    }
}

export function initPWA() {
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            const baseUrl = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
            navigator.serviceWorker.register(`${baseUrl}sw.js`, { scope: baseUrl, updateViaCache: 'none' })
              .then(reg => {
                  if (!reg || typeof reg.update !== 'function') return;
                  // Update downloaded in a previous session (P2-14)
                  if (reg.waiting && navigator.serviceWorker.controller) {
                      trackWaitingWorker(reg.waiting);
                  }
                  reg.update().catch(() => {});
                  // POS open all day: re-check hourly, and whenever staff
                  // bring the app back to the front (throttled) so a new
                  // version is noticed the same day, not next restart.
                  setInterval(() => { reg.update().catch(() => {}); }, UPDATE_CHECK_MS);
                  let lastUpdateCheck = Date.now();
                  document.addEventListener('visibilitychange', () => {
                      if (document.visibilityState !== 'visible') return;
                      if (Date.now() - lastUpdateCheck < 60 * 1000) return;
                      lastUpdateCheck = Date.now();
                      reg.update().catch(() => {});
                      if (reg.waiting && navigator.serviceWorker.controller) {
                          trackWaitingWorker(reg.waiting);
                      }
                  });
                  reg.addEventListener('updatefound', () => {
                      const newWorker = reg.installing;
                      if (!newWorker) return;
                      newWorker.addEventListener('statechange', () => {
                          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                              trackWaitingWorker(newWorker);
                          }
                      });
                  });
              })
              .catch(err => console.error('Service Worker registration failed:', err));
        });

        let refreshing = false;
        const hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            // Reload on accepted/auto update — never yank the page away
            // from in-progress work (dirty input keeps the banner).
            if (hadController && (updateAccepted || !hasDirtyInput()) && !refreshing) {
                refreshing = true;
                window.location.reload();
            }
        });
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        if (!isStandalone()) setInstallButtonsVisible(true);
    });

    window.addEventListener('appinstalled', () => {
        setInstallButtonsVisible(false);
        const guidance = document.getElementById('ios-install-guidance');
        if (guidance) guidance.style.display = 'none';
        deferredPrompt = null;
    });

    // iOS never fires beforeinstallprompt: show Share-sheet guidance instead.
    if (isIos() && !isStandalone()) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', showIosInstallGuidance);
        } else {
            showIosInstallGuidance();
        }
    }
}

export async function installPWA() {
    if (!deferredPrompt) {
        if (isIos() && !isStandalone()) {
            showIosInstallGuidance();
            showFlashMessage('Tap Share, then "Add to Home Screen" to install.');
        } else if (isStandalone()) {
            showFlashMessage('Amolnama is already installed.');
        } else {
            showFlashMessage('Install is not available in this browser yet.');
        }
        return;
    }
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') setInstallButtonsVisible(false);
    deferredPrompt = null;
}
