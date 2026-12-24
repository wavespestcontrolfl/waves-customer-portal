/**
 * procurement/siteone-branches.js — the SiteOne branches an order can be picked up at (owner 2026-12-23).
 *
 * SITEONE_BRANCHES, one entry per branch, the usual one first: `store number|name|pickup words|Chrome address`, entries
 * separated by `;`. Example: 238|Lakewood Ranch;9|Sarasota|Sarasota,9|http://127.0.0.1:9223
 * The Mac's own branch (SITEONE_APPROVED_STORE_ID) needs only its number and name. Any other branch needs its own SiteOne
 * web user signed in to its own Chrome, because SiteOne keeps one branch and one cart per user.
 *
 * Fewer than two branches, or a value that cannot be read: no choice is offered and every order goes to the Mac's own branch.
 */
function siteoneBranches(env = process.env) {
  const entries = String(env.SITEONE_BRANCHES || '').split(';').map((entry) => entry.trim()).filter(Boolean);
  const branches = entries.map((entry) => {
    const [id, name, pickup = '', cdpUrl = ''] = entry.split('|').map((part) => part.trim());
    return { id, name, pickup, cdpUrl };
  });
  const readable = branches.every(({ id, name }) => /^\d{1,6}$/.test(id) && name) && new Set(branches.map(({ id }) => id)).size === branches.length;
  return readable && branches.length > 1 ? branches : [];
}

const branchName = (id, env) => siteoneBranches(env).find((branch) => branch.id === String(id || ''))?.name || null;

/** The branch a technician's own supply store names ("SiteOne Sarasota", "#9"), else the usual one. */
function usualBranch(supplyStore, env) {
  const { extractStoreNumbersFromText, normalizeBranchPhrase, branchPhrasesMatch } = require('../purchase-receipts/siteone-tech-attribution');
  const branches = siteoneBranches(env);
  const numbers = extractStoreNumbersFromText(supplyStore);
  const named = numbers.size
    ? branches.filter((branch) => numbers.has(branch.id))
    : branches.filter((branch) => branchPhrasesMatch(normalizeBranchPhrase(branch.name), normalizeBranchPhrase(supplyStore)));
  return (named.length === 1 ? named[0] : branches[0])?.id || null;
}

/**
 * The environments the Mac's order run goes through, its own branch first. SITEONE_BRANCH_PICKED marks the others: they
 * take only orders sent to that branch. A branch with no pickup words or Chrome of its own is left out, so its orders wait
 * and then go to the office; they are never ordered from another branch.
 */
function branchEnvs(env) {
  const others = siteoneBranches(env).filter((branch) => branch.id !== String(env.SITEONE_APPROVED_STORE_ID || '').trim() && branch.pickup && branch.cdpUrl && branch.cdpUrl !== env.SITEONE_CDP_URL);
  return [env, ...others.map((branch) => ({ ...env, SITEONE_APPROVED_STORE_ID: branch.id, SITEONE_APPROVED_PICKUP: branch.pickup, SITEONE_CDP_URL: branch.cdpUrl, SITEONE_BRANCH_PICKED: 'true' }))];
}

/** An order for another branch than the one `env` buys from. */
function isOtherBranch(branchStoreId, env) {
  return branchStoreId ? String(branchStoreId) !== String(env.SITEONE_APPROVED_STORE_ID || '').trim() : env.SITEONE_BRANCH_PICKED === 'true';
}

module.exports = { siteoneBranches, branchName, usualBranch, branchEnvs, isOtherBranch };
