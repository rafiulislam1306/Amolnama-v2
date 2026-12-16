// tests/read-optimizer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    createReadCache,
    invalidateDeskCaches,
    invalidateUserCaches,
    ACTIVE_RECYCLE_STATUSES,
    ARCHIVE_RECYCLE_STATUSES,
    shouldUseRealtimeTxListener,
    shouldReuseActiveTxListener,
    shouldLoadRecycleArchive,
    resolveCarryOverFromDeskDoc
} from '../src/utils/read-cache.js';

test('createReadCache caches within TTL, expires after TTL, and supports prefix invalidation', () => {
    const cache = createReadCache();

    cache.set('sessions_date:30/11/2026', ['s1'], 1000);
    cache.set('desk_doc:desk_1', { name: 'Desk 1' }, 1000);
    cache.set('user_doc:u1', { nickname: 'Rahim' }, 1000);

    // Within TTL (60s)
    assert.deepEqual(cache.get('sessions_date:30/11/2026', 60_000, 30_000), ['s1']);
    // Past TTL
    assert.equal(cache.get('sessions_date:30/11/2026', 60_000, 62_000), undefined);

    // Prefix invalidation clears desk caches but leaves user_doc intact
    invalidateDeskCaches(cache);
    assert.equal(cache.get('desk_doc:desk_1', 300_000, 2000), undefined);
    assert.deepEqual(cache.get('user_doc:u1', 300_000, 2000), { nickname: 'Rahim' });

    invalidateUserCaches(cache);
    assert.equal(cache.get('user_doc:u1', 300_000, 2000), undefined);
});

test('getOrFetch deduplicates concurrent requests, caches hits, and does not cache rejections', async () => {
    const cache = createReadCache();
    let calls = 0;

    const fetcher = async () => {
        calls += 1;
        await new Promise(r => setTimeout(r, 10));
        return { count: calls };
    };

    // 3 concurrent calls -> only 1 Firestore call executed
    const [r1, r2, r3] = await Promise.all([
        cache.getOrFetch('open_sessions:today', 45_000, fetcher),
        cache.getOrFetch('open_sessions:today', 45_000, fetcher),
        cache.getOrFetch('open_sessions:today', 45_000, fetcher)
    ]);
    assert.equal(calls, 1);
    assert.deepEqual(r1, { count: 1 });
    assert.deepEqual(r2, { count: 1 });
    assert.deepEqual(r3, { count: 1 });

    // Subsequent call within TTL -> 0 new calls
    const r4 = await cache.getOrFetch('open_sessions:today', 45_000, fetcher);
    assert.equal(calls, 1);
    assert.deepEqual(r4, { count: 1 });

    // forceRefresh -> bypasses cache and refreshes
    const r5 = await cache.getOrFetch('open_sessions:today', 45_000, fetcher, { forceRefresh: true });
    assert.equal(calls, 2);
    assert.deepEqual(r5, { count: 2 });

    // Rejected promise is NOT cached
    let failCount = 0;
    await assert.rejects(
        () => cache.getOrFetch('flaky_key', 60_000, async () => {
            failCount += 1;
            throw new Error('offline');
        }),
        /offline/
    );
    const recovered = await cache.getOrFetch('flaky_key', 60_000, async () => {
        failCount += 1;
        return 'ok';
    });
    assert.equal(failCount, 2);
    assert.equal(recovered, 'ok');
});

test('shouldUseRealtimeTxListener & shouldReuseActiveTxListener avoid unnecessary listeners and re-reads', () => {
    assert.equal(shouldUseRealtimeTxListener({ isToday: true }), true);
    assert.equal(shouldUseRealtimeTxListener({ isToday: false }), false);

    // Already listening to today -> reuse!
    assert.equal(shouldReuseActiveTxListener({
        activeDateStr: '30/11/2026',
        targetDateStr: '30/11/2026',
        isToday: true,
        hasUnsubscribe: true,
        forceRefresh: false
    }), true);

    // Date changed, forceRefresh, or no active listener -> do not reuse
    assert.equal(shouldReuseActiveTxListener({
        activeDateStr: '29/11/2026',
        targetDateStr: '30/11/2026',
        isToday: true,
        hasUnsubscribe: true
    }), false);
    assert.equal(shouldReuseActiveTxListener({
        activeDateStr: '30/11/2026',
        targetDateStr: '30/11/2026',
        isToday: true,
        hasUnsubscribe: true,
        forceRefresh: true
    }), false);
    assert.equal(shouldReuseActiveTxListener({
        activeDateStr: '30/11/2026',
        targetDateStr: '30/11/2026',
        isToday: false,
        hasUnsubscribe: true
    }), false);
});

test('shouldLoadRecycleArchive defers completed/cancelled SIM reads until explicitly needed', () => {
    assert.deepEqual(ACTIVE_RECYCLE_STATUSES, ['applied', 'arrived', 'scheduled']);
    assert.deepEqual(ARCHIVE_RECYCLE_STATUSES, ['completed', 'cancelled']);

    // Default / active filters never trigger archive reads
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'all', searchQuery: '', archiveLoaded: false }), false);
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'arrived', searchQuery: '', archiveLoaded: false }), false);
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'needs_call', searchQuery: '', archiveLoaded: false }), false);
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'all', searchQuery: '01', archiveLoaded: false }), false);

    // Completed, cancelled, or 3+ char search triggers lazy load once
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'completed', searchQuery: '', archiveLoaded: false }), true);
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'cancelled', searchQuery: '', archiveLoaded: false }), true);
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'all', searchQuery: '017', archiveLoaded: false }), true);

    // Once loaded, never re-triggers
    assert.equal(shouldLoadRecycleArchive({ activeFilterStatus: 'completed', searchQuery: '017', archiveLoaded: true }), false);
});

test('resolveCarryOverFromDeskDoc avoids full session history scans using closing snapshots and pointers', () => {
    // 1. Closed desk with saved closing inventory from yesterday -> 0 extra reads!
    const fast = resolveCarryOverFromDeskDoc({
        status: 'closed',
        lastSessionId: 'sess_desk_1_29_11_2026',
        lastSessionDate: '29/11/2026',
        lastClosingInventory: { 'GP SIM': 12, 'Skitto SIM': 4 }
    }, '30/11/2026');
    assert.equal(fast.canSkipHistoryScan, true);
    assert.deepEqual(fast.carryOverInv, { 'GP SIM': 12, 'Skitto SIM': 4 });

    // 2. Same-day closed desk does not treat today's snapshot as yesterday's carry-over
    const sameDay = resolveCarryOverFromDeskDoc({
        status: 'closed',
        lastSessionId: 'sess_desk_1_30_11_2026',
        lastSessionDate: '30/11/2026',
        lastClosingInventory: { 'GP SIM': 5 }
    }, '30/11/2026');
    assert.equal(sameDay.canSkipHistoryScan, false);
    assert.equal(sameDay.pointerSessionId, 'sess_desk_1_30_11_2026');

    // 3. Open desk without closing snapshot -> returns 1-read pointerSessionId
    const ptr = resolveCarryOverFromDeskDoc({
        status: 'open',
        currentSessionId: 'sess_desk_1_29_11_2026'
    }, '30/11/2026');
    assert.equal(ptr.canSkipHistoryScan, false);
    assert.equal(ptr.pointerSessionId, 'sess_desk_1_29_11_2026');

    // 4. Legacy desk with no pointers -> falls back cleanly
    const legacy = resolveCarryOverFromDeskDoc({ status: 'closed' }, '30/11/2026');
    assert.equal(legacy.canSkipHistoryScan, false);
    assert.equal(legacy.pointerSessionId, null);
});

test('Static contracts: core modules use ReadCache, active-only recycle stream, and one-shot historical reads', () => {
    const reportsSrc = fs.readFileSync(path.resolve('src/features/reports.js'), 'utf8');
    const deskSrc = fs.readFileSync(path.resolve('src/features/desk.js'), 'utf8');
    const transfersSrc = fs.readFileSync(path.resolve('src/features/transfers.js'), 'utf8');
    const recycleSrc = fs.readFileSync(path.resolve('src/features/recycle.js'), 'utf8');
    const appInitSrc = fs.readFileSync(path.resolve('src/core/app-init.js'), 'utf8');

    // reports.js
    assert.ok(reportsSrc.includes('sessions_date:'), 'reports.js must cache sessions by date');
    assert.ok(reportsSrc.includes('desk_agents:'), 'reports.js must cache desk assigned agents');
    assert.ok(reportsSrc.includes('historical_txs:'), 'reports.js must cache historical date transactions');
    assert.ok(reportsSrc.includes('shouldUseRealtimeTxListener'), 'reports.js must avoid live listeners on past dates');
    assert.ok(reportsSrc.includes('shouldReuseActiveTxListener'), 'reports.js must reuse active listener for same date');

    // desk.js
    assert.ok(deskSrc.includes('ROLLOVER_DATE_STORAGE_KEY'), 'desk.js must cache confirmed rollover date locally');
    assert.ok(deskSrc.includes('resolveCarryOverFromDeskDoc'), 'desk.js must use desk doc carry-over pointers');
    assert.ok(deskSrc.includes('lastClosingInventory'), 'desk.js must persist closing inventory snapshots on desk docs');
    assert.ok(deskSrc.includes('open_sessions:'), 'desk.js must cache open sessions on Live Floor Map');

    // transfers.js
    assert.ok(transfersSrc.includes('open_sessions:'), 'transfers.js must share cached open sessions');
    assert.ok(transfersSrc.includes('user_doc:'), 'transfers.js must cache user doc lookups');

    // recycle.js
    assert.ok(!recycleSrc.includes("query(collection(db, 'recycle_sims'))"), 'recycle.js must not stream the entire unbounded recycle_sims collection');
    assert.ok(recycleSrc.includes("where('status', 'in', ACTIVE_RECYCLE_STATUSES)"), 'recycle.js must stream only active statuses on login');
    assert.ok(recycleSrc.includes('limit(101)'), 'recycle.js must cap lazy archive fetches (101 detects truncation, audit P2-11)');

    // app-init.js
    assert.ok(appInitSrc.includes("'global_settings'"), 'app-init.js must cache global/settings across switches');
});
