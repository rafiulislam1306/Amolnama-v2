// Role normalization: live profiles carry label variants
// ('Super Admin', 'super-admin', 'Floor Agent'). Every gate must
// compare the normalized slug, never the raw stored string —
// Rafi's super_admin role was missing from handover/EOD lists,
// so loadHandovers skipped the roster and Sumon vanished.
// super_admin is a Center Admin for every old admin gate (user
// management, impersonation, admin tools, trash/recycle delete);
// it does not gain owner/manager-only surfaces beyond that.
const ROLE_ALIASES = {
    superadmin: 'super_admin',
    center_admin: 'admin',
    centre_admin: 'admin',
    floor_manager: 'manager',
    shop_manager: 'manager',
    centre_manager: 'center_manager',
    system_owner: 'owner',
    center_owner: 'owner',
    centre_owner: 'owner',
    shop_owner: 'owner',
    floor_agent: 'user',
    agent: 'user',
    staff: 'user'
};
export const normalizeRole = (role) => {
    const slug = String(role || '').trim().toLowerCase()
        .replace(/[\s-]+/g, '_');
    return ROLE_ALIASES[slug] || slug || 'user';
};
export const MANAGER_ROLES = ['admin', 'super_admin', 'manager', 'owner', 'center_manager'];
export const isManagerRole = (role) => MANAGER_ROLES.includes(normalizeRole(role));
export const ADMIN_ROLES = ['admin', 'super_admin'];
export const isAdminRole = (role) => ADMIN_ROLES.includes(normalizeRole(role));
export const isAdminOrOwnerRole = (role) =>
    ['admin', 'super_admin', 'owner'].includes(normalizeRole(role));
/**
 * Gate check against a role list, normalized on both sides.
 * A list containing 'admin' also admits 'super_admin' (and label
 * variants of either), so old admin-only lists keep working.
 */
export const roleIn = (role, roles = []) => {
    const mine = normalizeRole(role);
    const allowed = (Array.isArray(roles) ? roles : [roles]).map(normalizeRole);
    if (allowed.includes(mine)) return true;
    return mine === 'super_admin' && allowed.includes('admin');
};
