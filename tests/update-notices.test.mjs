import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { UPDATE_NOTICES, unseenNotices, ackNotices, noticeAckKey } from '../src/utils/update-notices.js';

const memStorage = () => {
    const m = new Map();
    return {
        getItem: k => (m.has(k) ? m.get(k) : null),
        setItem: (k, v) => m.set(k, String(v)),
        map: m
    };
};

test('update notices: GP Shield notice is short clear English', () => {
    const n = UPDATE_NOTICES.find(x => x.id === '2026-12-31-gp-shield-51');
    assert.ok(n);
    assert.deepEqual(n.lines, [
        'GP Shield is now ৳51 ERS.',
        'Enter GP Shield only — do not add a separate ৳51 ERS entry.'
    ]);
    const removed = UPDATE_NOTICES.find(x => x.id === '2027-01-01-opening-cash-removed');
    assert.ok(removed);
    assert.deepEqual(removed.lines, [
        "Opening Cash removed. Drawer cash now counts today's entries only."
    ]);
    for (const notice of UPDATE_NOTICES) {
        assert.ok(notice.id && notice.date, 'id+date required');
        assert.ok(notice.lines.length >= 1 && notice.lines.length <= 2, '1-2 lines only');
    }
});

test('update notices: shown once per user/device, ack persists', () => {
    const s = memStorage();
    assert.equal(unseenNotices('uid-a', s).length, UPDATE_NOTICES.length);
    ackNotices('uid-a', s, UPDATE_NOTICES);
    assert.equal(unseenNotices('uid-a', s).length, 0, 'acked user never sees again');
    assert.equal(unseenNotices('uid-b', s).length, UPDATE_NOTICES.length, 'other user on same device still sees');
    assert.ok(s.map.has(noticeAckKey('uid-a')));
    // Corrupt ack value must not crash or hide notices forever.
    s.setItem(noticeAckKey('uid-c'), 'not-json');
    assert.equal(unseenNotices('uid-c', s).length, UPDATE_NOTICES.length);
});

test('update notices: wired on app open, approved only, no Firestore', () => {
    const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
    assert.match(main, /showUpdateNotices\(\(AppState\.realUser \|\| user\)\.uid\)/);
    assert.match(main, /AppState\.isApproved !== false/);
    const mod = fs.readFileSync(new URL('../src/utils/update-notices.js', import.meta.url), 'utf8');
    assert.doesNotMatch(mod, /from\s+['"][^'"]*(firebase|firestore)/i, 'free tier: localStorage only');
    assert.match(mod, /doc\.body\.appendChild\(overlay\)/, 'sheet on body, not transformed tab');
    assert.match(mod, /What's New/);
});
