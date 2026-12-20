'use strict';

// Words the office types in the Customers search that name a state, not a person ("owes", "gold", "at risk"),
// and the sections above the list. Each one runs the directory's own filter, so a word finds the rows its old
// filter found. Office only: who owes money is never an answer to a technician's search.

const { customerSearchTerms } = require('./customer-list-search');
const { CUSTOMER_STAGES, FORMER_CUSTOMER_STAGES, ALL_PIPELINE_STAGES, whereLiveCustomer } = require('./customer-stages');

const PAST_STAGES = [...FORMER_CUSTOMER_STAGES, 'lost'];
const LEAD_STAGES = ALL_PIPELINE_STAGES.filter((stage) => ![...CUSTOMER_STAGES, ...PAST_STAGES].includes(stage));

// A rule narrows `query`. `list(query, filters)` is the directory's own filter function.
const filter = (filters) => (query, list) => list(query, filters);
const liveFilter = (filters) => (query, list) => list(whereLiveCustomer(query), filters);
const inStages = (stages) => (query) => query.whereIn('customers.pipeline_stage', stages);
const anyOf = (...rules) => (query, list) => rules.forEach((rule) => query.orWhere((part) => { rule(part, list); }));

const CUSTOMER_SECTIONS = {
  active: inStages(CUSTOMER_STAGES),
  leads: inStages(LEAD_STAGES),
  owes: filter({ hasBalance: true }),
  // The same customers as the dashboard's "at churn risk" alert, which links here.
  at_risk: liveFilter({ healthRisk: 'at_risk' }),
  no_house_note: liveFilter({ homeNotes: 'missing' }),
  past: inStages(PAST_STAGES),
};

// Stages, plans and states as the list prints them, plus the everyday words.
const STATUS_WORDS = new Map(Object.entries({
  active: CUSTOMER_SECTIONS.active,
  'active customer': filter({ stage: 'active_customer' }),
  lead: CUSTOMER_SECTIONS.leads,
  leads: CUSTOMER_SECTIONS.leads,
  past: CUSTOMER_SECTIONS.past,
  'new lead': filter({ stage: 'new_lead' }),
  contacted: filter({ stage: 'contacted' }),
  'est sent': filter({ stage: 'estimate_sent' }),
  'estimate sent': filter({ stage: 'estimate_sent' }),
  'est viewed': filter({ stage: 'estimate_viewed' }),
  'estimate viewed': filter({ stage: 'estimate_viewed' }),
  'follow up': filter({ stage: 'follow_up' }),
  negotiating: filter({ stage: 'negotiating' }),
  won: filter({ stage: 'won' }),
  'at risk': anyOf(filter({ healthRisk: 'at_risk' }), filter({ stage: 'at_risk' })),
  churned: filter({ stage: 'churned' }),
  'past customer': filter({ stage: 'past_customer' }),
  lost: filter({ stage: 'lost' }),
  dormant: filter({ stage: 'dormant' }),
  bronze: filter({ tier: 'Bronze' }),
  silver: filter({ tier: 'Silver' }),
  gold: filter({ tier: 'Gold' }),
  platinum: filter({ tier: 'Platinum' }),
  'one time': filter({ tier: 'One-Time' }),
  'no tier': filter({ tier: 'none' }),
  'no plan': filter({ tier: 'none' }),
  owes: CUSTOMER_SECTIONS.owes,
  balance: CUSTOMER_SECTIONS.owes,
  'has balance': CUSTOMER_SECTIONS.owes,
  'has card': filter({ cards: 'has' }),
  'card on file': filter({ cards: 'has' }),
  'no card': filter({ cards: 'none' }),
  'has note': filter({ homeNotes: 'has' }),
  'house note': filter({ homeNotes: 'has' }),
  'missing note': filter({ homeNotes: 'missing' }),
  'no house note': filter({ homeNotes: 'missing' }),
  'never visited': filter({ lastVisited: 'never' }),
  'visited 30 days': filter({ lastVisited: '30' }),
  'visited 90 days': filter({ lastVisited: '90' }),
  'visited 180 days': filter({ lastVisited: '180' }),
  'grade a': filter({ healthGrade: 'A' }),
  'grade b': filter({ healthGrade: 'B' }),
  'grade c': filter({ healthGrade: 'C' }),
  'grade d': filter({ healthGrade: 'D' }),
  'grade f': filter({ healthGrade: 'F' }),
  'no grade': filter({ healthGrade: 'ungraded' }),
  'low risk': filter({ healthRisk: 'low' }),
  'moderate risk': filter({ healthRisk: 'moderate' }),
  'high risk': filter({ healthRisk: 'high' }),
  'critical risk': filter({ healthRisk: 'critical' }),
}));
const LONGEST = Math.max(...[...STATUS_WORDS.keys()].map((phrase) => phrase.split(' ').length));

// Splits a search into the status words it holds and the text that is left. A search with a digit or an "@" is
// an address, a phone number or an email ("12 Silver Oak Ct"), unless all of it is one known phrase. A ZIP code
// is no such sign: "owes 34209".
function readStatusWords(search) {
  const terms = customerSearchTerms(search).map((term) => term.toLowerCase());
  if (/[\d@]/.test(search.replace(/\b\d{5}\b/g, '')) && !STATUS_WORDS.has(terms.join(' '))) return { words: [], text: search };
  const words = [];
  const text = [];
  while (terms.length) {
    let size = Math.min(LONGEST, terms.length);
    while (size > 1 && !STATUS_WORDS.has(terms.slice(0, size).join(' '))) size -= 1;
    const phrase = terms.splice(0, size).join(' ');
    (STATUS_WORDS.has(phrase) ? words : text).push(phrase);
  }
  return { words, text: text.join(' ') };
}

// The office directory: its section, then the search. A customer matches when the whole text is found the usual
// way, or when every status word is found (as text or as a state) and the rest of the text is found.
function applyCustomerDirectoryFilters(query, { section, searchStatus, search, ...filters }, list) {
  list(query, filters);
  const rule = Object.hasOwn(CUSTOMER_SECTIONS, section || '') && CUSTOMER_SECTIONS[section];
  if (rule) query.where((part) => { rule(part, list); });
  const { searchHomes, searchContacts } = filters;
  const find = (text) => (part) => { list(part, { search: text, searchHomes, searchContacts }); };
  const { words, text } = searchStatus ? readStatusWords(String(search || '')) : { words: [], text: search };
  if (!words.length) return search ? query.where(find(search)) : query;
  return query.where((match) => {
    match.where(find(search)).orWhere((all) => {
      words.forEach((word) => all.where((part) => {
        part.where(find(word)).orWhere((state) => { STATUS_WORDS.get(word)(state, list); });
      }));
      if (text) all.where(find(text));
    });
  });
}

module.exports = { CUSTOMER_SECTIONS, STATUS_WORDS, readStatusWords, applyCustomerDirectoryFilters };
