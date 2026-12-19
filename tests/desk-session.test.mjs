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

const { selectTodaysOpenSessions, resolveDrawerDisplay } = await import('../src/utils/desk-session.js');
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

    await t.test('floor-visible drawer is a transfer target (except own desk); ghost hidden on both', () => {
        const cases = [
            // personal drawer, zero activity: visible on floor + transferable
            { session: { deskId: 'personal_agent1' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 0, floor: true, transfer: true },
            // shared desk with cash: visible on both
            { session: { deskId: 'desk_2' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 500, floor: true, transfer: true },
            // ghost shared desk: hidden on both
            { session: { deskId: 'desk_3' }, hasSalesActivity: false, totalStockQty: 0, liveCash: 0, floor: false, transfer: false }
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
