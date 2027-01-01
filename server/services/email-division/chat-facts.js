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
  // Moles and armadillos (owner 2027-01-01: "We should have these in the company brain as a reference for text and stuff").
  {
    slug: 'fact-moles-what-works',
    title: 'Moles in a lawn: trapping works best, and killing their food is discouraged',
    tags: ['moles', 'wildlife', 'lawn'],
    sourceUrls: ['https://gardeningsolutions.ifas.ufl.edu/care/pests-and-diseases/animals/moles'],
    quote: '"Trapping is the most effective way to end mole tunneling in your landscape." "Using insecticides in this way is both inefficient and harmful to the environment." "be sure you aren’t overwatering your lawn." "simply press down the disturbed soil and go about your business."',
    content: 'UF/IFAS says trapping is the most effective way to end mole tunneling. It strongly discourages treating a lawn to kill the insects moles eat, and calls it inefficient. Moles prefer damp soil, so do not overwater. The simple answer is to press the raised soil back down. Moles also eat mole crickets and grubs.',
    verifiedOn: '2027-01-01',
  },
  {
    slug: 'fact-moles-castor-oil-repellent',
    title: 'Castor oil mole repellent: one university trial, about a month',
    tags: ['moles', 'wildlife', 'repellents', 'lawn'],
    sourceUrls: ['https://digitalcommons.unl.edu/ewdcc7/10'],
    quote: '"A new product containing 65% castor oil with the trade name Mole-Med was evaluated for its effectiveness in repelling eastern moles." "Mole activity as indicated by raised ridges ceased on eleven treated sites but continued on 5 of 6 control sites." "continued for 65 days on one treatment site and for 30 days on the remaining treatment sites."',
    content: 'In a small Michigan State University trial from 1995, a 65% castor oil repellent stopped mole ridges on 11 treated lawns, while moles stayed active on 5 of 6 untreated ones. It lasted 30 days on all but one lawn, and 65 days there. The trial was in Michigan, not in Florida sand and rain, so do not promise it will work.',
    verifiedOn: '2027-01-01',
  },
  {
    slug: 'fact-moles-florida-trapping-permit',
    title: 'Who may trap moles in Florida',
    tags: ['moles', 'wildlife', 'law'],
    sourceUrls: ['https://blogs.ifas.ufl.edu/nassauco/2017/07/06/q-moles-told-will-destroy-grass-dont-get-rid/'],
    quote: '"moles may be captured and removed without a permit by homeowners, renters, or employees of the property owner." "that person must have a Nuisance Wildlife Permit issued by the Florida Fish and Wildlife Conservation Commission" "No poison (bait or fumigant) may be used on native wildlife without a Poison Permit"',
    content: 'UF/IFAS says a Florida homeowner or renter may trap moles without a permit. A lawn or pest control technician hired to do it needs a Nuisance Wildlife Permit from the state wildlife agency. Poison for moles needs its own permit. Check the current rule before you act on this.',
    verifiedOn: '2027-01-01',
    expiresOn: '2028-01-01',
    newsletter: false,
  },
  {
    slug: 'fact-armadillos-what-works',
    title: 'Armadillos digging in a yard: what the state wildlife agency says to do',
    tags: ['armadillos', 'wildlife', 'lawn'],
    sourceUrls: ['https://myfwc.com/wildlifehabitats/profiles/mammals/land/armadillo/'],
    quote: '"To reduce armadillo damage to your lawn, keep watering and fertilization to a minimum." "using fencing at least 2 feet high and with an apron buried at least 18 inches deep." "Illuminate burrows with a bright spotlight or flashlight and/or put a radio in or near the hole," "without blocking the animal from exiting."',
    content: 'Florida Fish and Wildlife says to water and fertilize as little as possible. A small area can be fenced: at least 2 feet high, with the bottom buried at least 18 inches. A bright light or a radio at the burrow can make an armadillo leave by itself. Never block its way out.',
    verifiedOn: '2027-01-01',
  },
  {
    slug: 'fact-armadillos-trapping-rule',
    title: 'Trapping and releasing armadillos in Florida',
    tags: ['armadillos', 'wildlife', 'law'],
    sourceUrls: ['https://myfwc.com/wildlifehabitats/profiles/mammals/land/armadillo/'],
    quote: '"It is lawful for a landowner to live-trap or humanely destroy nuisance armadillos," "although they are difficult to capture with live traps." "must be euthanized, released on-site, or released on a property within the same county of capture" "that is 40 acres or larger with written permission from the landowner."',
    content: 'Florida Fish and Wildlife says a landowner may live-trap an armadillo, but they are hard to catch that way. A trapped one may be let go only on the same property, or on 40 acres or more in the same county with the landowner\'s written permission. Otherwise it must be put down humanely. Check the current rule before you act on this.',
    verifiedOn: '2027-01-01',
    expiresOn: '2028-01-01',
    newsletter: false,
  },
];

module.exports = { CHAT_FACTS };
