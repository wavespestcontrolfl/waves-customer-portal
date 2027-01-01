// Google Shopping names anybody who sells a product: a store we know, a marketplace, a pet shop, a reseller abroad. A seller we
// do not know is to be checked before anyone buys there (owner 2027-01-01). One we know is an active store on our vendor list.
const GOOGLE = 'Google Shopping';
const ON_GOOGLE = ` on ${GOOGLE}`;

const plain = (name) => String(name || '').toLowerCase().replace(/^the\s+/, '').replace(/\.(?:com|net|org|store)$/, '').replace(/[^a-z0-9]+/g, '');
const siteOf = (website) => String(website || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#:].*$/, '');

/** PURE: whether a name Google gives is one of these stores, by its name or its web address. "Walmart - Somebody" is not Walmart. */
function knownIn(stores) {
  const known = new Set(stores.filter(({ name }) => name !== GOOGLE).flatMap(({ name, website }) => [plain(name), plain(siteOf(website))]).filter(Boolean));
  return (seller) => known.has(plain(seller));
}

/** The test for a seller's name, from today's vendor list. */
async function loadKnownSellers(conn) {
  return knownIn(await conn('vendors').whereRaw('active IS NOT FALSE').select('name', 'website'));
}

module.exports = { GOOGLE, ON_GOOGLE, knownIn, loadKnownSellers };
