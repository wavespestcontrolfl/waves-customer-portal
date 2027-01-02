'use strict';

/**
 * The sites that agencies and builders in Manatee, Sarasota and Charlotte counties post bids on (Bids > Sites).
 * Whether we are signed up is read, never typed: a site emails its members, so mail from it means we are. SAM.gov is
 * read by its own job, so there the key and its last bid answer. Read only; no AI.
 */
const db = require('../../models/db');
const { NOT_SPAM_SQL } = require('./index');

// `from`: the sender domains, as the end of a PostgreSQL pattern. `office`: the domain also sends other mail, so only its
// purchasing mail counts.
const SITES = [
  { key: 'opengov', name: 'OpenGov', covers: 'Sarasota County, City of Bradenton', url: 'https://procurement.opengov.com', logo: 'opengov.png', from: 'opengov\\.com' },
  { key: 'openbids', name: 'Euna OpenBids', covers: 'Manatee County, airport, water district', url: 'https://www.demandstar.com', logo: 'euna.jpg', from: 'demandstar\\.com' },
  { key: 'bonfire', name: 'Bonfire', covers: 'Sarasota County schools', url: 'https://www.sarasotacountyschools.net/page/vendors-bidder-list', logo: 'bonfire.png', from: '(bonfirehub\\.com|procurement@eunasolutions\\.com)' },
  { key: 'vendorlink', name: 'VendorLink', covers: 'Manatee County schools, State College of Florida', url: 'https://www.myvendorlink.com', logo: 'vendorlink.png', from: 'myvendorlink\\.com' },
  { key: 'beacon', name: 'Beacon Bid', covers: 'Charlotte County schools', url: 'https://www.yourcharlotteschools.net/bids', logo: 'beacon-bid.png', from: 'beaconbid\\.com' },
  { key: 'housing', name: 'Housing Agency Marketplace', covers: 'Sarasota Housing Authority', url: 'https://www.housingagencymarketplace.com', logo: 'housing-agency-marketplace.png', from: '(internationaleprocurement|housingagencymarketplace)\\.com' },
  { key: 'charlotte', name: 'Charlotte County', covers: '', url: 'https://purchasingbids.charlottecountyfl.gov/VendorApplications/Create', logo: 'charlotte-county.png', from: 'charlottecountyfl\\.gov', office: true },
  { key: 'punta_gorda', name: 'City of Punta Gorda', covers: '', url: 'https://punta-gorda.ionwave.net', logo: 'city-of-punta-gorda.png', from: '(ionwave\\.net|cityofpuntagordafl\\.com|ci\\.punta-gorda\\.fl\\.us)', office: true },
  { key: 'mfmp', name: 'MyFloridaMarketPlace', covers: 'State of Florida', url: 'https://vendor.myfloridamarketplace.com', logo: 'myfloridamarketplace.png', from: '(dms\\.myflorida|myfloridamarketplace)\\.com' },
  { key: 'sam', name: 'SAM.gov', covers: 'Federal', url: 'https://sam.gov', logo: 'sam-gov.png' },
  { key: 'buildingconnected', name: 'BuildingConnected', covers: 'Private builders', url: 'https://www.buildingconnected.com', logo: 'buildingconnected.png', from: 'buildingconnected\\.com' },
  { key: 'procore', name: 'Procore', covers: 'Private builders', url: 'https://www.procore.com', logo: 'procore.png', from: '(procoretech|procore)\\.com' },
  { key: 'bluebook', name: 'Blue Book', covers: 'Private builders', url: 'https://www.thebluebook.com', logo: 'blue-book.png', from: 'thebluebook\\.com' },
];
const PURCHASING = '(ionwave|purchas|procure|vendor|solicit|addend|\\mbids?\\M)';
// A signed-up site that has sent nothing for this long may have stopped.
const QUIET_MS = 90 * 24 * 60 * 60 * 1000;

const wordsOf = ({ from, office }) => ({ sender: `[@.]${from}>{0,1}\\s*$`, about: office ? PURCHASING : '' });

/**
 * One read of the mailbox: { key: when that site last wrote }. The patterns are tried once on each sender, not on each
 * email, and only the matching senders' mail is opened.
 */
async function lastMail() {
  const mailed = SITES.filter((site) => site.from);
  const columns = mailed.map((site) => {
    const { sender, about } = wordsOf(site);
    return db.raw("MAX(received_at) FILTER (WHERE from_address ~* ? AND CONCAT(subject, ' ', from_address) ~* ?) AS ??", [sender, about, site.key]);
  });
  return db('emails').withMaterialized('senders', db('emails').distinct('from_address'))
    .whereIn('from_address', db('senders').select('from_address').whereRaw('from_address ~* ?', [`[@.](${mailed.map((site) => site.from).join('|')})>{0,1}\\s*$`]))
    .whereRaw(NOT_SPAM_SQL).select(columns).first();
}

async function listSites({ now = new Date() } = {}) {
  const [mail, sam] = await Promise.all([lastMail(), db('bid_opportunities').where({ source: 'sam_gov' }).max({ at: 'created_at' }).first()]);
  return SITES.map(({ key, name, covers, url, logo }) => {
    const last = (key === 'sam' ? sam.at : mail[key]) || null;
    const signedUp = key === 'sam' ? Boolean(process.env.SAM_GOV_API_KEY) : Boolean(last);
    // SAM.gov is asked every day, so a quiet spell there is only a spell with no bid for us.
    return { key, name, covers, url, logo: `/brands/${logo}`, signedUp, last, quiet: key !== 'sam' && Boolean(last) && now - new Date(last) > QUIET_MS };
  });
}

module.exports = { listSites, SITES };
