// In-app update notices (Eric rule, 2026-12-31): any system update that
// changes sales/entry behaviour must be announced to all staff in-app —
// short, clear, English or Bangla, never Banglish. Add one entry here per
// such change; each user sees it once per device (localStorage ack).
// No Firestore reads/writes (Spark free tier).
export const UPDATE_NOTICES = [
    {
        id: '2027-01-02-month-optional-share',
        date: '2027-01-02',
        lines: [
            'Month sheet sharing is optional and Admin only.',
            'Nothing is shared automatically when a sheet is created or activated.'
        ]
    },
    {
        id: '2027-01-02-month-rollback-protection',
        date: '2027-01-02',
        lines: [
            'Month Setup now always shows Rollback for the active month.',
            'Daily Sheet tabs are visible and locked except input cells.'
        ]
    },
    {
        id: '2027-01-02-central-endpoint',
        date: '2027-01-02',
        lines: [
            'One central Sheet connection now works for every month.',
            'Create and activate the month sheet from the app. No new setup each month.'
        ]
    },
    {
        id: '2027-01-02-month-recovery',
        date: '2027-01-02',
        lines: [
            'Month Setup can create the current month sheet from the previous month.',
            'Duplicate check and opening verification still apply.'
        ]
    },
    {
        id: '2027-01-02-day-close-month-on',
        date: '2027-01-02',
        lines: [
            'Manager Tools now shows Day Close, Stock In and Month Setup.',
            'Agents do not see Manager Tools.'
        ]
    },
    {
        id: '2027-01-02-roles-handover',
        date: '2027-01-02',
        lines: [
            'Approved Cash Handover cannot be changed by the agent.',
            'Manager can correct it with a reason.'
        ]
    },
    {
        id: '2027-01-02-center-v15',
        date: '2027-01-02',
        lines: [
            'Center top card now shows sync status clearly.',
            'A faint lock in the background shows the day state.'
        ]
    },
    {
        id: '2027-01-02-center-v13',
        date: '2027-01-02',
        lines: [
            'Center top card is cleaner: Expected Cash shows once.',
            'MFS and ERS Today are below. Tap Expected Cash for detail.'
        ]
    },
    {
        id: '2027-01-02-center-v11',
        date: '2027-01-02',
        lines: [
            'Transaction Filter is compact and easier to use.',
            'Filter shows the active count. Use Reset or Show results.'
        ]
    },
    {
        id: '2027-01-02-center-v10',
        date: '2027-01-02',
        lines: [
            'Stock table is cleaner and easier to read.',
            'Low stock is marked in amber.'
        ]
    },
    {
        id: '2027-01-02-center-v9',
        date: '2027-01-02',
        lines: [
            'Center cards are cleaner and easier to read.',
            'Items, Stock and Transactions stay open in order.'
        ]
    },
    {
        id: '2027-01-02-center-v8',
        date: '2027-01-02',
        lines: [
            'Center: Items, Stock and Transactions are open cards.',
            'Stock is a table. In/Out shows + and − in one column.'
        ]
    },
    {
        id: '2027-01-02-center-v5',
        date: '2027-01-02',
        lines: [
            'Report now has Items, Stock and Transactions tabs.',
            'Tap Filter for category, payment, agent and sort.'
        ]
    },
    {
        id: '2027-01-02-center-v4',
        date: '2027-01-02',
        lines: [
            'Center is simpler: Cash Handover first, Report second.',
            'Report opens Items, Stock and Transactions. Manager Tools is last.'
        ]
    },
    {
        id: '2027-01-02-center-v3',
        date: '2027-01-02',
        lines: [
            'Center top card: Expected Cash, Cash, MFS and ERS.',
            'Cash Handover and Manager Tools open on tap.'
        ]
    },
    {
        id: '2027-01-02-center-v1',
        date: '2027-01-02',
        lines: [
            'Center is simpler: Cash Handover, Manager Tools, Today first.',
            'Items, Floor Stock and Month Setup open on tap. Search is last.'
        ]
    },
    {
        id: '2027-01-02-cash-actions',
        date: '2027-01-02',
        lines: [
            'Cash Actions: Device Sale, Cash Drop, Receive Cash.',
            'Cash Handover is in Center. Cash Drop is separate.'
        ]
    },
    {
        id: '2027-01-02-device-model-search',
        date: '2027-01-02',
        lines: [
            'Item / Model: type to search, tap the exact model.',
            'New model? Type it in Stock In — saving adds it.'
        ]
    },
    {
        id: '2027-01-01-center-menu',
        date: '2027-01-01',
        lines: [
            'Cash Handover is now at the top of Center.',
            'Day Close and Stock In are under Manager Tools.'
        ]
    },
    {
        id: '2027-01-01-opening-cash-removed',
        date: '2027-01-01',
        lines: [
            "Opening Cash removed. Drawer cash now counts today's entries only."
        ]
    },
    {
        id: '2027-01-01-amounts-labels',
        date: '2027-01-01',
        lines: [
            'Amounts now show ৳.',
            'Labels are shorter. Entry steps are unchanged.'
        ]
    },
    {
        id: '2026-12-31-gp-shield-51',
        date: '2026-12-31',
        lines: [
            'GP Shield is now ৳51 ERS.',
            'Enter GP Shield only — do not add a separate ৳51 ERS entry.'
        ]
    },
    {
        id: '2026-12-31-device-handover',
        date: '2026-12-31',
        lines: [
            'Device Sale: select the model, quantity, selling price, and Cash or MFS.',
            'Use Cash Handover or MFS Handover. There is no Expense option.'
        ]
    }
    ,
    {
        id: '2026-12-31-standard-management',
        date: '2026-12-31',
        lines: [
            'Cash Handover: enter the actual Cash and MFS amount. Blank is not accepted.',
            'Close Desk variance is now shown in English.'
        ]
    },
    {
        id: '2026-12-31-offline-cash-stock',
        date: '2026-12-31',
        lines: [
            'Cash actions, stock transfer and Stock In need internet.',
            'Offline, they will not save. Connect and try again.'
        ]
    },
    {
        id: '2026-12-31-cash-handover',
        date: '2026-12-31',
        lines: [
            'Cash Handover is now in the Center tab.',
            'Enter the actual Cash and MFS you give the manager. Stock In is also in Center.'
        ]
    }
];

export const NOTICE_ACK_PREFIX = 'amolnama_update_notices_seen_';

export function noticeAckKey(uid) {
    return NOTICE_ACK_PREFIX + (uid || 'device');
}

export function unseenNotices(uid, storage, notices = UPDATE_NOTICES) {
    let seen = [];
    try {
        const raw = storage?.getItem(noticeAckKey(uid));
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) seen = parsed;
    } catch (_) { seen = []; }
    return notices.filter(n => n && n.id && !seen.includes(n.id));
}

export function ackNotices(uid, storage, notices) {
    try {
        const key = noticeAckKey(uid);
        let seen = [];
        try {
            const parsed = JSON.parse(storage?.getItem(key) || '[]');
            if (Array.isArray(parsed)) seen = parsed;
        } catch (_) { seen = []; }
        for (const n of notices) if (n?.id && !seen.includes(n.id)) seen.push(n.id);
        storage?.setItem(key, JSON.stringify(seen.slice(-50)));
        return true;
    } catch (_) { return false; }
}

/**
 * Show unseen notices once, as a bottom sheet on document.body (never
 * inside a transformed tab — see EOD sheet bug). One dismiss tap acks all
 * shown notices. Returns the notices shown (empty when none).
 */
export function showUpdateNotices(uid, {
    storage = (typeof window !== 'undefined' ? window.localStorage : null),
    doc = (typeof document !== 'undefined' ? document : null),
    notices = UPDATE_NOTICES
} = {}) {
    if (!doc?.body) return [];
    const pending = unseenNotices(uid, storage, notices);
    if (!pending.length) return [];
    if (doc.getElementById('modal-update-notice')) return [];

    const overlay = doc.createElement('div');
    overlay.id = 'modal-update-notice';
    overlay.className = 'modal-overlay active';
    overlay.style.zIndex = '9600';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', "What's New");

    const sheet = doc.createElement('div');
    sheet.className = 'modal-content';
    sheet.style.maxWidth = '480px';
    sheet.style.margin = '0 auto';

    const title = doc.createElement('h2');
    title.textContent = "What's New";
    title.style.cssText = 'margin:0 0 12px;font-size:1.25rem;font-weight:800;color:var(--text-primary);';
    sheet.appendChild(title);

    for (const notice of pending) {
        for (const line of (notice.lines || [])) {
            const p = doc.createElement('p');
            p.textContent = line;
            p.style.cssText = 'margin:0 0 8px;font-size:1rem;line-height:1.5;color:var(--text-primary);';
            sheet.appendChild(p);
        }
    }

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Got it';
    btn.style.cssText = 'width:100%;min-height:48px;margin-top:12px;padding:14px;border:none;border-radius:14px;background:var(--accent-color,#0b6fa4);color:#fff;font-weight:800;font-size:1rem;cursor:pointer;';
    const dismiss = () => {
        ackNotices(uid, storage, pending);
        overlay.remove();
    };
    btn.addEventListener('click', dismiss);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) dismiss(); });
    sheet.appendChild(btn);
    overlay.appendChild(sheet);
    doc.body.appendChild(overlay);
    try { btn.focus(); } catch (_) {}
    return pending;
}
