// tests/desk-session.test.mjs
// Regression tests for the 2026-12-19 floor/transfer drawer bug: a drawer
// visible on Floor was missing from Desk Transfer, and a personal drawer
// showed no agent/nickname. Floor and transfer must share session
// selection, inclusion, and name resolution (src/utils/desk-session.js).
import test from 'node:test';
import assert from 'node:assert/strict';

const dummyElement = {
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    style: {}, innerText: '', value: '', dataset: {}, scrollTop: 0,
    addEventListener: () => {}, focus: () => {}
};
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = { Amolnama: {}, addEventListener: () => {}, removeEventListener: () => {} };
globalThis.document = {
    querySelectorAll: () => [], querySelector: () => dummyElement,
    getElementById: () => dummyElement, createElement: () => ({ ...dummyElement }),
    addEventListener: () => {}, removeEventListener: () => {}
};
globalThis.requestAnimationFrame = (callback) => callback();

const { selectTodaysOpenSessions, resolveDrawerDisplay, isSessionForToday, dhakaDateStr, isAgentLessSession } = await import('../src/utils/desk-session.js');
const { createReadCache } = await import('../src/utils/read-cache.js');
const { shouldIncludeDeskOnFloor } = await import('../src/features/desk.js');
const { shouldIncludeTransferTarget } = await import('../src/features/transfers.js');

const TODAY = '19/12/2026';
const YESTERDAY = '18/12/2026';
const ts = (seconds) => ({ seconds });

test('Suite: shared floor/transfer session selection', async (t) => {
    await t.test('old-date duplicate session does not hide today\'s session', () => {
        // Yesterday's session left open with a NEWER openedAt than today's:
        // dedupe-before-date-filter (old transfer code) kept yesterday's,
        // then dropped it as not-today, hiding the drawer entirely.
        const list = [
            { id: 'sess_today', data: { deskId: 'personal_agent1', dateStr: TODAY, openedAt: ts(1000) } },
            { id: 'sess_yesterday', data: { deskId: 'personal_agent1', dateStr: YESTERDAY, openedAt: ts(9999) } }
        ];
        const selected = selectTodaysOpenSessions(list, TODAY);
        assert.equal(selected.length, 1);
        assert.equal(selected[0].id, 'sess_today');
    });

    await t.test('newest of today\'s duplicate sessions wins; other-day-only desks excluded', () => {
        const list = [
            { id: 'sess_old_today', data: { deskId: 'desk_1', dateStr: TODAY, openedAt: ts(1000) } },
            { id: 'sess_new_today', data: { deskId: 'desk_1', dateStr: TODAY, openedAt: ts(2000) } },
            { id: 'sess_stale', data: { deskId: 'desk_2', dateStr: YESTERDAY, openedAt: ts(3000) } },
            { id: 'sess_no_desk', data: { dateStr: TODAY, openedAt: ts(4000) } }
        ];
        const selected = selectTodaysOpenSessions(list, TODAY);
        assert.deepEqual(selected.map(e => e.id), ['sess_new_today']);
    });

    await t.test('every open desk is a transfer destination; ghost hidden only on Floor', () => {
        const cases = [
            // personal drawer, zero activity: visible on floor + transferable
            { session: { deskId: 'personal_agent1' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 0, floor: true, transfer: true },
            // shared desk with cash: visible on both
            { session: { deskId: 'desk_2' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 500, floor: true, transfer: true },
            // just-opened shared desk, no sales/stock/cash yet: hidden on
            // Floor, but MUST be a transfer destination — the transfer is
            // how that agent receives their first stock (2026-12-19 report)
            { session: { deskId: 'desk_3' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 0, floor: false, transfer: true }
        ];
        for (const c of cases) {
            assert.equal(
                shouldIncludeDeskOnFloor({ session: c.session, isMyDesk: false, hasSalesActivity: c.hasSalesActivity, totalStockQty: c.totalStockQty, liveCash: c.liveCash }),
                c.floor, `floor inclusion for ${c.session.deskId}`);
            assert.equal(
                shouldIncludeTransferTarget({ deskData: c.session, currentDeskId: 'personal_me', hasSalesActivity: c.hasSalesActivity, totalStockQty: c.totalStockQty, liveCash: c.liveCash }),
                c.transfer, `transfer inclusion for ${c.session.deskId}`);
        }
        // Own desk: shown on floor, never a transfer target.
        assert.equal(shouldIncludeDeskOnFloor({ session: { deskId: 'personal_me' }, isMyDesk: true, hasSalesActivity: false, totalStockQty: 0, liveCash: 0 }), true);
        assert.equal(shouldIncludeTransferTarget({ deskData: { deskId: 'personal_me' }, currentDeskId: 'personal_me', hasSalesActivity: false, totalStockQty: 0, liveCash: 0 }), false);
    });
    await t.test('legacy/missing dateStr but opened today (Dhaka) counts as today', () => {
        // 2026-12-19 10:00 Dhaka = 04:00 UTC
        const openedToday = Math.floor(Date.UTC(2026, 11, 19, 4, 0) / 1000);
        assert.equal(dhakaDateStr(openedToday * 1000), TODAY);
        assert.equal(isSessionForToday({ deskId: 'desk_1', openedAt: ts(openedToday) }, TODAY), true);
        assert.equal(isSessionForToday({ deskId: 'desk_1', dateStr: '2026-12-19', openedAt: ts(openedToday) }, TODAY), true);
        const selected = selectTodaysOpenSessions([
            { id: 'sess_legacy', data: { deskId: 'desk_1', openedAt: ts(openedToday) } }
        ], TODAY);
        assert.deepEqual(selected.map(e => e.id), ['sess_legacy']);
    });

    await t.test('previous-day session left open stays excluded', () => {
        // 2026-12-18 10:00 Dhaka = 04:00 UTC; also late-evening Dhaka boundary:
        // 2026-12-18 23:30 Dhaka = 17:30 UTC is still yesterday in Dhaka.
        const openedYesterday = Math.floor(Date.UTC(2026, 11, 18, 17, 30) / 1000);
        assert.equal(isSessionForToday({ deskId: 'desk_1', openedAt: ts(openedYesterday) }, TODAY), false);
        assert.equal(isSessionForToday({ deskId: 'desk_1', dateStr: YESTERDAY, openedAt: ts(openedYesterday) }, TODAY), false);
        // 2026-12-19 00:30 Dhaka = 2026-12-18 18:30 UTC is today in Dhaka.
        const openedAfterMidnightDhaka = Math.floor(Date.UTC(2026, 11, 18, 18, 30) / 1000);
        assert.equal(isSessionForToday({ deskId: 'desk_1', openedAt: ts(openedAfterMidnightDhaka) }, TODAY), true);
    });

    await t.test('own-desk exclusion is by desk/session, not agent uid', () => {
        // Sender sits at desk_1; their own personal drawer is also open and
        // must appear as a destination.
        assert.equal(shouldIncludeTransferTarget({
            deskData: { deskId: 'personal_me', openedByUid: 'me' },
            sessionId: 'sess_personal', currentDeskId: 'desk_1', currentSessionId: 'sess_desk1'
        }), true);
        assert.equal(shouldIncludeTransferTarget({
            deskData: { deskId: 'desk_1', openedByUid: 'me' },
            sessionId: 'sess_desk1', currentDeskId: 'desk_1', currentSessionId: 'sess_desk1'
        }), false);
        assert.equal(shouldIncludeTransferTarget({
            deskData: { deskId: 'desk_2', openedByUid: 'me' },
            sessionId: 'sess_desk1', currentDeskId: 'desk_9', currentSessionId: 'sess_desk1'
        }), false);
    });

    await t.test('forceRefresh bypasses a stale open_sessions cache entry', async () => {
        const cache = createReadCache();
        cache.set('open_sessions:' + TODAY, [{ id: 'old', data: { deskId: 'desk_1', dateStr: TODAY } }]);
        let fetches = 0;
        const fresh = await cache.getOrFetch('open_sessions:' + TODAY, 45000, async () => {
            fetches += 1;
            return [{ id: 'new', data: { deskId: 'desk_2', dateStr: TODAY } }];
        }, { forceRefresh: true });
        assert.equal(fetches, 1);
        assert.equal(fresh[0].id, 'new');
    });
});

test('Suite: drawer name resolution', async (t) => {
    await t.test('generic deskName + nickname set -> nickname drawer and agent', () => {
        const resolved = resolveDrawerDisplay({
            session: { deskId: 'personal_agent1', deskName: 'Personal Drawer', openedBy: 'System' },
            userData: { nickname: 'Rahim', displayName: 'Rahim Uddin' }
        });
        assert.equal(resolved.displayDeskName, "Rahim's Drawer");
        assert.equal(resolved.agentName, 'Rahim');
    });

    await t.test('stale deskName is overridden by current nickname', () => {
        const resolved = resolveDrawerDisplay({
            session: { deskId: 'personal_agent1', deskName: "Old Name's Drawer", openedBy: 'Old Name' },
            userData: { nickname: 'Rahim' }
        });
        assert.equal(resolved.displayDeskName, "Rahim's Drawer");
        assert.equal(resolved.agentName, 'Rahim');
    });

    await t.test('no nickname -> displayName first name', () => {
        const resolved = resolveDrawerDisplay({
            session: { deskId: 'personal_agent1', deskName: 'Personal Drawer', openedBy: 'System Auto-Rollover' },
            userData: { displayName: 'Karim Uddin' }
        });
        assert.equal(resolved.displayDeskName, "Karim's Drawer");
        assert.equal(resolved.agentName, 'Karim');
    });

    await t.test('no user doc -> openedBy, never System/Agent', () => {
        const fromOpenedBy = resolveDrawerDisplay({
            session: { deskId: 'personal_agent1', deskName: 'Personal Drawer', openedBy: 'Karim Uddin' },
            userData: null
        });
        assert.equal(fromOpenedBy.displayDeskName, "Karim's Drawer");
        assert.equal(fromOpenedBy.agentName, 'Karim');

        const unknown = resolveDrawerDisplay({
            session: { deskId: 'personal_agent1', deskName: 'Personal Drawer', openedBy: 'System' },
            userData: {}
        });
        assert.equal(unknown.displayDeskName, 'Personal Drawer');
        assert.equal(unknown.agentName, 'Agent');
    });

    await t.test('shared desk keeps desk name and openedBy agent', () => {
        const resolved = resolveDrawerDisplay({
            session: { deskId: 'desk_1', deskName: 'Desk 1', openedBy: 'Sakib Hasan' },
            userData: { nickname: 'ShouldNotWin' },
            deskDocData: { name: 'Counter 1' }
        });
        assert.equal(resolved.displayDeskName, 'Counter 1');
        assert.equal(resolved.agentName, 'Sakib');
        assert.equal(resolved.isPersonalDrawer, false);
    });
});

test('Suite: agent-less ghost drawer (Rangpur, 2026-12-19)', async (t) => {
    const ghost = { deskId: 'personal_ghostuid', deskName: "Rangpur's Drawer", openedBy: 'Rangpur' };

    await t.test('personal drawer with no users doc is agent-less; unchecked/real user is not', () => {
        assert.equal(isAgentLessSession({ session: ghost, userData: null }), true);
        assert.equal(isAgentLessSession({ session: ghost, userData: undefined }), false);
        assert.equal(isAgentLessSession({ session: ghost, userData: { nickname: 'Rangpur' } }), false);
        // Shared desk: System/None/empty openedBy with no user = agent-less;
        // a real openedBy name or a user doc means an agent is there.
        assert.equal(isAgentLessSession({ session: { deskId: 'desk_9', openedBy: 'System' }, userData: undefined }), true);
        assert.equal(isAgentLessSession({ session: { deskId: 'desk_9', openedBy: 'None' }, userData: null }), true);
        assert.equal(isAgentLessSession({ session: { deskId: 'desk_9', openedBy: 'Sakib' }, userData: null }), false);
        assert.equal(isAgentLessSession({ session: { deskId: 'desk_9', openedBy: 'System', openedByUid: 'u1' }, userData: { nickname: 'Sakib' } }), false);
    });

    await t.test('empty ghost hidden on Floor and in transfer destinations', () => {
        const empty = { hasSalesActivity: false, totalStockQty: 0, liveCash: 0, txCount: 0 };
        assert.equal(shouldIncludeDeskOnFloor({ session: ghost, isMyDesk: false, isAgentLess: true, ...empty }), false);
        assert.equal(shouldIncludeTransferTarget({ deskData: ghost, currentDeskId: 'personal_me', isAgentLess: true, ...empty }), false);
        const sharedGhost = { deskId: 'desk_9', deskName: 'Rangpur', openedBy: 'System' };
        assert.equal(shouldIncludeDeskOnFloor({ session: sharedGhost, isMyDesk: false, isAgentLess: true, ...empty }), false);
        assert.equal(shouldIncludeTransferTarget({ deskData: sharedGhost, currentDeskId: 'personal_me', isAgentLess: true, ...empty }), false);
    });

    await t.test('ghost with stock/cash/txs stays visible with honest no-agent label', () => {
        assert.equal(shouldIncludeDeskOnFloor({ session: ghost, isMyDesk: false, isAgentLess: true, hasSalesActivity: false, totalStockQty: 5, liveCash: 0, txCount: 0 }), true);
        assert.equal(shouldIncludeTransferTarget({ deskData: ghost, currentDeskId: 'personal_me', isAgentLess: true, hasSalesActivity: false, totalStockQty: 0, liveCash: 100, txCount: 0 }), true);
        assert.equal(shouldIncludeDeskOnFloor({ session: ghost, isMyDesk: false, isAgentLess: true, hasSalesActivity: false, totalStockQty: 0, liveCash: 0, txCount: 2 }), true);
        const resolved = resolveDrawerDisplay({ session: ghost, userData: null, isAgentLess: true });
        assert.equal(resolved.displayDeskName, "Rangpur's Drawer");
        assert.equal(resolved.agentName, 'None');
    });

    await t.test('real agent empty drawer still Floor-visible and transfer destination', () => {
        const real = { deskId: 'personal_agent1', deskName: "Sakib's Drawer", openedBy: 'Sakib' };
        const empty = { hasSalesActivity: false, totalStockQty: 0, liveCash: 0, txCount: 0 };
        assert.equal(shouldIncludeDeskOnFloor({ session: real, isMyDesk: false, isAgentLess: false, ...empty }), true);
        assert.equal(shouldIncludeTransferTarget({ deskData: real, currentDeskId: 'personal_me', isAgentLess: false, ...empty }), true);
        const resolved = resolveDrawerDisplay({ session: real, userData: { nickname: 'Sakib' }, isAgentLess: false });
        assert.equal(resolved.agentName, 'Sakib');
    });
});
