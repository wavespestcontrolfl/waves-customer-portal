const { siteoneBranches, branchName, usualBranch, branchEnvs, isOtherBranch } = require('../services/procurement/siteone-branches');

const SARASOTA = '9|Sarasota|Sarasota,9|http://127.0.0.1:9223';
const env = { SITEONE_BRANCHES: `238|Lakewood Ranch;${SARASOTA}`, SITEONE_APPROVED_STORE_ID: '238', SITEONE_APPROVED_PICKUP: 'Lakewood Ranch,238', SITEONE_CDP_URL: 'http://127.0.0.1:9222' };

test('the list is read in order; one branch, a repeat, or a value that cannot be read offers no choice', () => {
  expect(siteoneBranches(env).map(({ id, name }) => [id, name])).toEqual([['238', 'Lakewood Ranch'], ['9', 'Sarasota']]);
  expect(branchName('9', env)).toBe('Sarasota');
  for (const bad of [undefined, '', '238|Lakewood Ranch', '238|Lakewood Ranch;238|Again', '238|Lakewood Ranch;Sarasota|9', '238|Lakewood Ranch;9']) expect(siteoneBranches({ SITEONE_BRANCHES: bad })).toEqual([]);
});

test("a technician starts on their own store's branch, else the first one", () => {
  expect(['SiteOne Sarasota', '#9', 'SiteOne Lakewood Ranch', 'SiteOne Venice', '#1037', null].map((store) => usualBranch(store, env))).toEqual(['9', '9', '238', '238', '238', '238']);
  expect(usualBranch('SiteOne Sarasota', {})).toBeNull();
});

test('each branch buys with its own store, pickup words and Chrome; one without its own Chrome is left out', () => {
  const [own, other, ...rest] = branchEnvs(env);
  expect(own).toBe(env);
  expect(rest).toEqual([]);
  expect(other).toMatchObject({ SITEONE_APPROVED_STORE_ID: '9', SITEONE_APPROVED_PICKUP: 'Sarasota,9', SITEONE_CDP_URL: 'http://127.0.0.1:9223' });
  for (const missing of ['9|Sarasota', '9|Sarasota|Sarasota', '9|Sarasota|Sarasota|http://127.0.0.1:9222']) expect(branchEnvs({ ...env, SITEONE_BRANCHES: `238|Lakewood Ranch;${missing}` })).toHaveLength(1);
});

test("an order goes only to its own branch; one with no branch only to the Mac's own", () => {
  const [own, other] = branchEnvs(env);
  expect([['238', own], ['238', other], ['9', own], ['9', other], [undefined, own], [undefined, other]].map(([id, at]) => isOtherBranch(id, at))).toEqual([false, true, true, false, false, true]);
});
