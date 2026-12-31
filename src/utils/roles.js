// Role normalization: live profiles carry label variants
// ('Super Admin', 'super-admin', 'Floor Agent'). Every gate must
// compare the normalized slug, never the raw stored string —
// Rafi's super_admin role was missing from handover/EOD lists,
// so loadHandovers skipped the roster and Sumon vanished.
export const normalizeRole = (role) =>
    String(role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
export const MANAGER_ROLES = ['admin', 'super_admin', 'manager', 'owner', 'center_manager'];
export const isManagerRole = (role) => MANAGER_ROLES.includes(normalizeRole(role));
export const isAdminRole = (role) => ['admin', 'super_admin'].includes(normalizeRole(role));
