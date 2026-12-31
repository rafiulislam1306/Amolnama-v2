// Role normalization: live profiles carry label variants
// ('Super Admin', 'super-admin', 'Floor Agent'). Every gate must
// compare the normalized slug, never the raw stored string —
// Rafi's super_admin role was missing from handover/EOD lists,
// so loadHandovers skipped the roster and Sumon vanished.
const ROLE_ALIASES = {
    superadmin: 'super_admin',
    center_admin: 'admin',
    centre_admin: 'admin',
    floor_manager: 'manager',
    shop_manager: 'manager',
    system_owner: 'owner',
    center_owner: 'owner',
    centre_owner: 'owner'
};
export const normalizeRole = (role) => {
    const slug = String(role || '').trim().toLowerCase()
        .replace(/[\s-]+/g, '_');
    return ROLE_ALIASES[slug] || slug;
};
export const MANAGER_ROLES = ['admin', 'super_admin', 'manager', 'owner', 'center_manager'];
export const isManagerRole = (role) => MANAGER_ROLES.includes(normalizeRole(role));
export const isAdminRole = (role) => ['admin', 'super_admin'].includes(normalizeRole(role));
