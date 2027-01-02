// src/utils/user-management.js
// Pure helpers for User & Role Management (Center Admin only; old role
// permissions unchanged). Kept side-effect free so delete guards, nickname
// validation, sorting and counts are unit-testable without Firestore.
import { isAdminRole, normalizeRole } from './roles.js';

export const ROLE_LABELS = {
    user: 'Floor Agent',
    manager: 'Floor Manager',
    center_manager: 'Center Manager',
    admin: 'Center Admin',
    super_admin: 'Super Admin',
    owner: 'System Owner'
};

export function roleLabel(role) {
    return ROLE_LABELS[normalizeRole(role)] || ROLE_LABELS.user;
}

/** 'pending' | 'disabled' | 'approved'. Missing approved = grandfathered. */
export function userStatus(user) {
    if (!user || typeof user !== 'object') return 'pending';
    if (user.disabled === true) return 'disabled';
    if (user.approved === false) return 'pending';
    return 'approved';
}

export function userDisplayTitle(user, identifier = '') {
    const nick = String(user?.nickname || '').trim();
    if (nick) return nick;
    const name = String(user?.displayName || '').trim();
    if (name) return name;
    return identifier || 'Unknown user';
}

/**
 * Nickname drives Floor/transfer drawer names, so it must be unambiguous:
 * trimmed, max 60 chars, and not already used by another staff member.
 * Empty is allowed (clears the nickname; card then warns it is not set),
 * but whitespace-only input is rejected instead of silently clearing.
 */
export function validateNickname(rawValue, { uid = '', users = [], currentNickname = '' } = {}) {
    const raw = String(rawValue ?? '');
    const nickname = raw.trim().replace(/\s+/g, ' ').slice(0, 60);
    if (raw.length > 0 && nickname.length === 0) {
        return { ok: false, nickname: '', reason: 'Nickname blank.' };
    }
    if (nickname && nickname.toLowerCase() !== String(currentNickname || '').trim().toLowerCase()) {
        const clash = (Array.isArray(users) ? users : []).find(u => u && u.id !== uid
            && [u.nickname, u.displayName].some(v => normalizeIdentity(v) === normalizeIdentity(nickname)));
        if (clash) {
            return { ok: false, nickname, reason: `"${nickname}" already used. Choose a unique nickname.` };
        }
    }
    return { ok: true, nickname, reason: '' };
}

function sortName(user) {
    return String(user?.nickname || user?.displayName || user?.email || user?.id || '').toLowerCase();
}

/** Pending approvals first (they block a person working), then approved, disabled last; A–Z inside each group. */
export function sortUsersForManagement(users) {
    const rank = { pending: 0, approved: 1, disabled: 2 };
    return [...(Array.isArray(users) ? users : [])].sort((a, b) => {
        const byStatus = rank[userStatus(a)] - rank[userStatus(b)];
        if (byStatus !== 0) return byStatus;
        return sortName(a).localeCompare(sortName(b));
    });
}

export function matchesUserRoleFilter(role, filterKey) {
    const slug = normalizeRole(role);
    if (!filterKey || filterKey === 'all') return true;
    if (filterKey === 'user') return slug === 'user';
    if (filterKey === 'managers') return slug === 'manager' || slug === 'center_manager';
    if (filterKey === 'admin') return isAdminRole(slug) || slug === 'owner';
    if (filterKey === 'pending') return false; // status filter handled by caller via userStatus
    return slug === normalizeRole(filterKey);
}

export function countUsersByFilter(users) {
    const list = Array.isArray(users) ? users : [];
    const counts = { all: list.length, user: 0, managers: 0, admin: 0, pending: 0 };
    list.forEach(u => {
        const role = u?.role || 'user';
        if (matchesUserRoleFilter(role, 'user')) counts.user += 1;
        if (matchesUserRoleFilter(role, 'managers')) counts.managers += 1;
        if (matchesUserRoleFilter(role, 'admin')) counts.admin += 1;
        if (userStatus(u) === 'pending') counts.pending += 1;
    });
    return counts;
}

/**
 * Delete guards. Only a Center Admin deletes (old permission rule), never
 * themselves, and never the last approved Center Admin — otherwise nobody
 * could manage users/approve accounts afterwards.
 */
export function validateUserDelete({ actorUid, actorRole, targetUid, target = null, users = [] } = {}) {
    const fail = (reason) => ({ ok: false, reason });
    if (!isAdminRole(actorRole)) return fail('Center Admin only.');
    if (!targetUid) return fail('User not found.');
    if (actorUid && actorUid === targetUid) return fail('Cannot delete yourself.');
    const list = Array.isArray(users) ? users : [];
    const targetUser = target || list.find(u => u && u.id === targetUid) || null;
    if (!targetUser) return fail('User not found. Refresh.');
    // A regular Center Admin cannot delete a Super Admin account.
    if (normalizeRole(targetUser.role) === 'super_admin'
        && normalizeRole(actorRole) !== 'super_admin') {
        return fail('Super Admin only.');
    }
    if (isAdminRole(targetUser.role) && userStatus(targetUser) === 'approved') {
        const otherAdmins = list.filter(u => u && u.id !== targetUid
            && isAdminRole(u.role) && userStatus(u) === 'approved').length;
        if (otherAdmins === 0) {
            return fail('Last Center Admin. Promote someone first.');
        }
    }
    return { ok: true, reason: '' };
}

function timestampToDate(value) {
    if (!value) return null;
    if (typeof value.toDate === 'function') {
        const d = value.toDate();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
    }
    if (typeof value.seconds === 'number') return new Date(value.seconds * 1000);
    if (typeof value === 'number' && value > 0) return new Date(value);
    return null;
}

/**
 * Honest activity line from data that actually exists: today's assigned
 * desk, else the profile's updatedAt. Returns '' when nothing is known —
 * never invents a "last seen".
 */
export function userActivityLine(user, todayStr = '') {
    if (!user || typeof user !== 'object') return '';
    if (user.assignedDeskId) {
        const desk = String(user.assignedDeskId).startsWith('personal_')
            ? 'Personal Drawer'
            : String(user.assignedDeskId).replace(/_/g, ' ').toUpperCase();
        const when = user.assignedDate
            ? (todayStr && user.assignedDate === todayStr ? 'today' : user.assignedDate)
            : '';
        return `Desk: ${desk}${when ? ` · ${when}` : ''}`;
    }
    const updated = timestampToDate(user.updatedAt);
    if (updated) {
        const dd = String(updated.getDate()).padStart(2, '0');
        const mm = String(updated.getMonth() + 1).padStart(2, '0');
        return `Profile updated: ${dd}/${mm}/${updated.getFullYear()}`;
    }
    return '';
}

/** Normalized identity key: case/space/punctuation-insensitive. */
export function normalizeIdentity(value) {
    return String(value || '').trim().toLowerCase().replace(/[^a-z0-9\u0980-\u09FF]+/g, ' ').trim();
}

/**
 * Duplicate account detection (e.g. two "Sumon"): same normalized
 * nickname/displayName, email, or linked phone across different UIDs.
 * Detection only — never auto-merge/delete; admin decides which account
 * to keep, then disables/deletes or renames the other.
 */
export function findDuplicateGroups(users) {
    const list = (Array.isArray(users) ? users : []).filter(u => u && u.id);
    const groups = [];
    const seen = new Set();
    const keysOf = (u) => [
        // Both names: nickname "Sumon" vs displayName "Sumon" on another
        // account is the same duplicate (root of double Sumon/Shovon).
        ['name', normalizeIdentity(u.nickname)],
        ['name', normalizeIdentity(u.displayName)],
        ['email', String(u.email || '').trim().toLowerCase()],
        ['phone', normalizePhone(u.linkedPhone)]
    ].filter(([, v]) => v && v.length >= 3);
    for (const [kind] of [['name'], ['email'], ['phone']]) {
        const byKey = new Map();
        list.forEach(u => keysOf(u).filter(([k]) => k === kind)
            .forEach(([, v]) => byKey.set(v, [...(byKey.get(v) || []), u])));
        byKey.forEach((raw, key) => {
            const members = [...new Map(raw.map(m => [m.id, m])).values()];
            if (members.length < 2) return;
            const sig = members.map(m => m.id).sort().join('|');
            if (seen.has(sig)) return;
            seen.add(sig);
            groups.push({ kind, key, users: members,
                label: userDisplayTitle(members[0], key) });
        });
    }
    return groups;
}

export function duplicateUids(users) {
    const set = new Set();
    findDuplicateGroups(users).forEach(g => g.users.forEach(u => set.add(u.id)));
    return set;
}

/** BD phone identity: +8801..., 8801... and 01... are one person. */
export function normalizePhone(value) {
    let d = String(value || '').replace(/\D/g, '');
    if (d.startsWith('880')) d = d.slice(3);
    if (d.length === 10 && d.startsWith('1')) d = '0' + d;
    return d;
}

/**
 * Approval identity guard: never approve an account whose nickname or
 * displayName already belongs to an approved staff member — that is how
 * double Sumon/Shovon split sales and handover. Admin sets a unique
 * nickname first, then approves. Disabled duplicates do not block.
 */
export function validateApprovalIdentity(user, users = []) {
    if (!user || !user.id) return { ok: false, reason: 'User not found.' };
    // Nickname is the working identity once set; displayName only counts
    // when no nickname exists (admin cannot edit displayName).
    const names = [user.nickname || user.displayName].map(normalizeIdentity).filter(Boolean);
    if (!names.length) return { ok: true, reason: '' };
    const clash = (Array.isArray(users) ? users : []).find(u => u && u.id !== user.id
        && userStatus(u) === 'approved'
        && [u.nickname, u.displayName].some(v => names.includes(normalizeIdentity(v))));
    if (clash) {
        return { ok: false, reason: `"${userDisplayTitle(user)}" already Approved. Set unique nickname, then approve. Same person? Disable or Delete this duplicate.` };
    }
    return { ok: true, reason: '' };
}
