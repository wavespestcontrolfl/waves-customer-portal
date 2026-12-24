/**
 * procurement/siteone-branches.js — the SiteOne branches an order can be picked up at (owner 2026-12-23).
 *
 * SITEONE_BRANCHES, one entry per branch, the usual one first: `store number|name|pickup words`, entries separated by `;`.
 * Example: 238|Lakewood Ranch;9|Sarasota|#9,Sarasota
 * The Mac's own branch (SITEONE_APPROVED_STORE_ID) needs only its number and name. One SiteOne login buys at all of them:
 * it has one branch and one cart at a time, so the adapter changes the branch before each order (tested 2026-12-23).
 *
 * Fewer than two branches, or a value that cannot be read: no choice is offered and every order goes to the Mac's own branch.
 */
function siteoneBranches(env = process.env) {
  const entries = String(env.SITEONE_BRANCHES || '').split(';').map((entry) => entry.trim()).filter(Boolean);
  const branches = entries.map((entry) => {
    const [id, name, pickup = ''] = entry.split('|').map((part) => part.trim());
    return { id, name, pickup };
  });
  const readable = branches.every(({ id, name }) => /^\d{1,6}$/.test(id) && name) && new Set(branches.map(({ id }) => id)).size === branches.length;
  return readable && branches.length > 1 ? branches : [];
}

const branchName = (id, env) => siteoneBranches(env).find((branch) => branch.id === String(id || ''))?.name || null;
// Where an order will be picked up, said even when there is no list of branches to name it from.
const branchLabel = (id, env) => branchName(id, env) || (id ? `branch #${id}` : null);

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
 * take only orders sent to that branch. A branch with no pickup words is left out, so its orders wait
 * and then go to the office; they are never ordered from another branch.
 */
function branchEnvs(env) {
  const others = siteoneBranches(env).filter((branch) => branch.id !== String(env.SITEONE_APPROVED_STORE_ID || '').trim() && branch.pickup);
  return [env, ...others.map((branch) => ({ ...env, SITEONE_APPROVED_STORE_ID: branch.id, SITEONE_APPROVED_PICKUP: branch.pickup, SITEONE_BRANCH_PICKED: 'true' }))];
}

/** An order for another branch than the one `env` buys from. */
function isOtherBranch(branchStoreId, env) {
  return branchStoreId ? String(branchStoreId) !== String(env.SITEONE_APPROVED_STORE_ID || '').trim() : env.SITEONE_BRANCH_PICKED === 'true';
}

module.exports = { siteoneBranches, branchName, branchLabel, usualBranch, branchEnvs, isOtherBranch };
