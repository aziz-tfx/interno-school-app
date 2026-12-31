// Extra branches a branch's sales staff may also work with. Keys and values
// are canonical branch slugs (see branchSlug.js).
// Tashkent managers sell to and take доплаты from Samarkand clients.
//
// Used by the site (utils/studentAccess.js) and by the CRM access rules on
// the server (src/crm/access.js).
export const EXTRA_BRANCH_ACCESS = {
  tashkent: ['samarkand'],
}
export const EXTRA_BRANCH_ROLES = ['sales', 'rop', 'branch_director']
