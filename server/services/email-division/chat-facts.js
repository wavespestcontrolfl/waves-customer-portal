/**
 * Facts a chat found while working for Adam, saved so every later blog, post, Brief, protocol and reply can use them
 * (owner 2027-01-01). Same shape and rules as fact-register-data.js, which lists them. How to add one:
 * docs/company-brain.md.
 *
 * The map counts come from the University of Florida map's own data (the map page links to it), sorted into counties
 * by the Census Bureau's 2026 county lines. They expire so that an old count is never quoted: count again, then move
 * verifiedOn and expiresOn.
 */
const TERMITE_MAP_URLS = [
  'https://flrec.ifas.ufl.edu/termites-in-florida/termite-distribution/',
  'https://www.google.com/maps/d/viewer?mid=z4pwv-WCYvok.kylgjZa9lNbA',
];
const TERMITE_MAP_QUOTE = '"Termite distribution in Florida (updated 9-22-2026)" "Each point indicates an approximate location where a species was collected at some point in time." "This map is incomplete."';

const CHAT_FACTS = [
  {
    slug: 'fact-swfl-invasive-termite-records',
    title: 'Formosan and Asian termites recorded in Sarasota, Manatee and Charlotte counties',
    tags: ['termites', 'subterranean-termites', 'invasive-species', 'local'],
    sourceUrls: TERMITE_MAP_URLS,
    quote: TERMITE_MAP_QUOTE,
    content: "Formosan and Asian subterranean termites have both been collected in Sarasota, Manatee and Charlotte counties. Waves counted the points on the University of Florida's public map, updated September 22, 2026: 18 Formosan (6, 2 and 10) and 4 Asian (2, 1 and 1), the Asian ones all since 2024. A point is one past find, not proof of termites there now. Copy must not use these counts to say how common a termite is.",
    verifiedOn: '2027-01-01',
    expiresOn: '2027-10-01',
  },
  {
    slug: 'fact-swfl-formosan-termite-spring-records',
    title: 'Formosan termites near us are mostly found in spring',
    tags: ['termites', 'subterranean-termites', 'swarm-season', 'local'],
    sourceUrls: TERMITE_MAP_URLS,
    quote: `${TERMITE_MAP_QUOTE} Each point gives its "Date Collection".`,
    content: "Of the 18 Formosan termite finds in Sarasota, Manatee and Charlotte counties on the University of Florida's public map, updated September 22, 2026, Waves counted 15 collected in April, May or June. That fits the spring swarming season. The map does not state how the termites were found.",
    verifiedOn: '2027-01-01',
    expiresOn: '2027-10-01',
  },
  {
    slug: 'fact-florida-termites-that-infest-homes',
    title: 'Which Florida termites infest buildings, and which rarely do',
    tags: ['termites', 'subterranean-termites', 'drywood-termites', 'identification'],
    sourceUrls: ['https://ask.ifas.ufl.edu/publication/IN1360'],
    quote: 'Table 1, columns "Infests Structures" and "Pest Status": "West Indian drywood termite" Exclusively, Major; "Western drywood termite" Exclusively, Moderate; "Formosan subterranean termite", "Asian subterranean termite", "Eastern subterranean termite" and "Dark southern subterranean termite" Often, Major; "Light southeastern drywood termite", "Florida dampwood termite" and "Florida darkwinged subterranean termite" Rarely, Minor; Cryptotermes cavifrons Never, None.',
    content: 'UF/IFAS rates five Florida termites as major pests of buildings: the West Indian drywood, and the Eastern, dark southern, Formosan and Asian subterranean termites. The western drywood is a moderate pest found only in buildings. The light southeastern drywood, Florida dampwood and Florida darkwinged subterranean termites rarely infest buildings.',
    verifiedOn: '2027-01-01',
  },
  {
    slug: 'fact-waves-termite-bond-no-drywood',
    title: 'The Waves termite bond does not cover drywood termites',
    tags: ['termites', 'drywood-termites', 'termite-bond', 'waves-service'],
    sourceUrls: ['https://www.wavespestcontrol.com/termite/termite-bond/'],
    quote: '"The warranty covers subterranean termites, including Formosan, at the covered structure. It does not cover drywood termites." "Your signed agreement is the full statement of your coverage."',
    content: 'A Waves termite bond covers subterranean termites, including Formosan, at the covered structure. It does not cover drywood termites. The signed agreement is the full statement of coverage.',
    verifiedOn: '2027-01-01',
    newsletter: false,
  },
  {
    // Waves is not in the Sentricon program (owner 2027-01-01), so a home with Sentricon is a new install.
    slug: 'fact-sentricon-certified-specialists-only',
    title: 'Sentricon stations: Waves cannot take over servicing them',
    tags: ['termites', 'bait-stations', 'waves-service'],
    sourceUrls: ['https://www.sentricon.com/en-us/faq.html'],
    quote: '"The Sentricon® system is registered for professional use only according to federal and state regulations and may only be sold and serviced by a Certified Sentricon Specialist® according to manufacturer requirements."',
    content: 'Sentricon says its stations may only be sold and serviced by a Certified Sentricon Specialist. Waves is not one, so Waves cannot take over Sentricon stations that are already in the ground. Waves can quote its own termite stations instead.',
    verifiedOn: '2027-01-01',
    newsletter: false,
  },
];

module.exports = { CHAT_FACTS };
