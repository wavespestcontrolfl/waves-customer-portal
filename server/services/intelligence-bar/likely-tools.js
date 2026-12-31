/**
 * Tools a question will probably need, picked from its words before the first model turn (owner 2026-12-24).
 * server/services/intelligence-bar/likely-tools.js
 *
 * discover_capabilities ran in 21 of 32 questions, and each run is one more model turn. This plain word match offers
 * up to MAX_LIKELY of those tools at the start. The route sends them through tool-additions.js, so `tools` and the
 * cached prefix never change. A wrong guess costs a little reading; a missed one is still found by the search.
 *
 * It offers, it never decides: allowed() still judges role, page and gates, and every write keeps its card.
 */
const ActionRegistry = require('./action-registry');

const MAX_LIKELY = 4;
const SHORT_FOLLOW_UP_WORDS = 12;

// Most specific first: the first MAX_LIKELY tools win.
const INTENTS = [
  [/\b(?:finish(?:ed)?|complete|close out)\b.*\b(?:visit|stop|job|service|re-?service)\b/, ['complete_visit']],
  [/\b(?:customer|they|homeowner)\b.*\b(?:declined (?:the )?(?:service|treatment|visit)|(?:turned|sent) (?:me|us) away)\b/, ['complete_visit']],
  [/\badd\b.*\bto\b.*\b(?:visit|stop|appointment|service)\b/, ['add_visit_service']],
  [/\b(?:payers?|bill[- ]?to)\b|\bbills?\b.*\b(?:to|instead)\b/, ['set_customer_bill_to']],
  [/\b(?:stop|pause|cancel|hold)\b.*\b(?:texts?|messages?|reminders?)\b/, ['list_queued_messages', 'cancel_queued_message', 'search_messages']],
  [/\b(?:truck|van|mileage|driven)\b/, ['get_truck_status', 'get_truck_trips']],
  [/\b(?:feature flag|gates?\b(?!\s*(?:codes?|number))|turn(?:ed)?\b.*\b(?:on|off))\b/, ['get_railway_variable_names', 'set_railway_gate']],
  [/\b(?:merges?|merged|pull requests?|prs?|recent build)\b/, ['get_recent_merged_prs', 'get_commit_info']],
  [/\b(?:ach|stripe|declined|payment (?:error|failed|attempt)|bank account)\b/, ['get_stripe_payment_intents', 'get_customer_invoices']],
  [/\b(?:call|ring|dial)\b (?:me|him|her|them|the|my)\b/, ['place_call']],
  [/\b(?:history|last (?:time|visit|call|text|talk|talked|spoke)|ever|did (?:they|he|she|we)|(?:they|he|she|customer) (?:said|told|asked|want(?:ed)?)|(?:which|what|right|correct) (?:email|phone|number))\b/, ['get_customer_history']],
  [/\b(?:where (?:do )?(?:things|we) stand|what did i decide)\b/, ['get_customer_history']],
  [/\b(?:remember|forget) (?:that|this|to|we|not|the|her|his|their|decision)\b/, ['remember_customer_decision', 'get_customer_history']],
  [/\bfamily\b/, ['link_customer_family']],
  [/\b(?:add|create|new)\b.*\b(?:customer|client|directory)\b/, ['create_customer']],
  [/\b(?:primary|secondary|extra|second|another) contact\b/, ['set_customer_service_contact']],
  [/\b(?:accept(?:ed|s)?|per application|annual prepay|said yes)\b/, ['accept_estimate', 'get_closeout_bill_preview']],
  [/\b(?:polic(?:y|ies)|handbook|sops?|procedures?|staff documents?|pto|paid time off|time off|holidays?|dress code|uniforms?)\b/, ['search_staff_documents']],
  [/\bdraft\b.*\b(?:polic(?:y|ies)|handbook|sops?|procedures?|staff documents?)\b/, ['read_staff_document', 'draft_staff_document']],
  [/\b(?:issue|publish)\b.*\b(?:polic(?:y|ies)|handbook|sops?|procedures?|staff documents?)\b/, ['read_staff_document', 'issue_staff_document']],
  [/\b(?:label|mix(?:es|ed|ing)?|fl oz|ounces?|grams?|gallons?|per (?:1,?000|thousand|gallon)|flow ?zone|backpack|sprayer|rates?)\b/, ['get_product_info']],
  [/\b(?:texts?|texted|sms|messages?|messaged)\b/, ['send_sms', 'search_messages']],
  [/\bemails?\b|\binbox\b|\S@\S/, ['search_emails', 'get_email_thread']],
  [/\b(?:prices?|charged?|charges|setup fee|invoices?|billing|billed|owes?|paid)\b/, ['get_customer_invoices', 'get_closeout_bill_preview']],
];

const namesFor = text => INTENTS.filter(([words]) => words.test(text)).flatMap(([, names]) => names);
const lower = text => (typeof text === 'string' ? text.toLowerCase() : '');

// "Can you send them to both?" only makes sense with the question before it.
function previousQuestion(prompt, conversationHistory) {
  if (prompt.split(/\s+/).length > SHORT_FOLLOW_UP_WORDS || !Array.isArray(conversationHistory)) return '';
  return lower(conversationHistory.filter(turn => turn?.role === 'user').at(-1)?.content);
}

/** Definitions to offer, best guess first. `scope` is the request's own { role, context, fullAccess }. A resumed
 *  request already holds its tools. */
function likelyTools({ prompt, conversationHistory, scope, resumed }) {
  if (resumed || ['tech', 'agent_estimate'].includes(scope.context)) return [];
  const asked = lower(prompt);
  const onPage = new Set(ActionRegistry.initialTools(scope.context, scope).map(tool => tool.name));
  return [...new Set([...namesFor(asked), ...namesFor(previousQuestion(asked, conversationHistory))])]
    .filter(name => !onPage.has(name))
    .map(name => ActionRegistry.actions.get(name))
    .filter(action => ActionRegistry.allowed(action, scope) && action.approval !== 'confirmed_endpoint')
    .slice(0, MAX_LIKELY).map(action => action.definition);
}

module.exports = { likelyTools, INTENTS, MAX_LIKELY };
