// Static contract tests for firestore.rules (emulator unavailable: no Java).
// These assert the security invariants exist; they do NOT replace emulator
// rules-unit-tests, which must run before rules deploy (see upgrade report).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');

test('approval gate grandfathers existing users (P0-1)', () => {
  assert.match(rules, /u\.get\('approved', true\) == true/); // grandfathered: missing approved = approved
  assert.match(rules, /request\.resource\.data\.approved == false/);
  assert.doesNotMatch(rules, /allow read: if isAuthenticated\(\)/);
});

test('transaction validation invariants (P0-2/P0-3)', () => {
  assert.match(rules, /function validTx\(d\)/);
  assert.match(rules, /isNum\(d\.amount, 0, 999999\)/);
  assert.match(rules, /isIntIn\(d\.qty, -10000, 10000\)/);
  assert.match(rules, /math\.abs\(\(d\.cashAmt \+ d\.mfsAmt\) - d\.amount\) < 0\.011/);
  assert.match(rules, /d\.agentId == uid\(\) && d\.type != 'transfer_in'/);
  assert.match(rules, /actedByAdminUid/);
  assert.match(rules, /!keys\.hasAny\(\['agentId'\]\) \|\| admin/);
});

test('privileged collections are not login-only (P0-2/P1-4/P1-5)', () => {
  assert.match(rules, /docId == 'settings' && isAdminOrOwner\(\)/);
  assert.match(rules, /docId == 'rates'/);
  assert.match(rules, /rolloverClaimDate/);
  assert.match(rules, /match \/audit_logs/);
  assert.match(rules, /allow read, write: if false/);
});

test('personal desk bound to owner uid (P0-2)', () => {
  assert.match(rules, /deskId == 'personal_' \+ uid\(\)/);
});

test('old role/permission gates restored (owner decision 2026-12-16)', () => {
  // Cash actions: open-desk agents yes, manager needs permission, owner no.
  assert.match(rules, /let cash = role != 'owner'/);
  assert.match(rules, /role != 'manager' \|\| u\.get\('canPerformCashActions', false\) == true/);
  assert.doesNotMatch(rules, /payment != 'Received from Main Stock' \|\| manager/);
  assert.match(rules, /d\.payment == 'Received from Main Stock'/);
  // Recycle delete Admin/Owner only, not manager+.
  assert.doesNotMatch(rules, /recycle_sims[\s\S]*?allow delete: if isManagerOrHigher/);
  // User management Center Admin only; no owner-mint ban.
  assert.match(rules, /function isAdmin\(\)/);
  assert.doesNotMatch(rules, /role', 'user'\) != 'owner'/);
  // Trash restore by any approved staff, restore keys only.
  assert.match(rules, /'historicalRestoreReason'/);
});
