'use strict';

// What the small model is asked about a spoken Intelligence Bar command (voice-fast.js), and in what shape it answers.
// It gets the words, a calendar and what kind of record is open on screen: never a customer record.

const { etDateString, addETDays } = require('../../utils/datetime-et');

const UNITS = {
  fl_oz: 'fl(?:uid)? (?:oz|ounces?)', oz: '(?:oz|ounces?)', gal: '(?:gal|gallons?)', qt: '(?:qt|quarts?)', pt: '(?:pt|pints?)',
  ml: '(?:ml|milliliters?)', l: '(?:l|liters?)', lb: '(?:lbs?|pounds?)', g: '(?:g|grams?)', kg: '(?:kg|kilos?|kilograms?)',
};

const ACTIONS = {
  move_visit: 'move one booked visit to another day or time (reschedule, push, bump)',
  book_visit: 'book one new visit for a customer who exists (not a repeating plan)',
  assign_technician: 'put a technician on one booked visit',
  save_access: 'save a gate, garage or lockbox code, the pets, or a way-in note for a customer',
  stock_add: 'stock came in: add an amount of a product to what we have',
  stock_lost: 'stock was spilled, damaged or lost: take an amount off',
  stock_count: 'a count: we now have exactly this amount of a product',
  restock_request: 'ask for a product to be ordered',
  visit_price: "change the price of a customer's coming visits, or of the one visit that is open",
  text_customer: 'send one text message with the given words to one customer (text, tell, let know)',
  cancel_visit: 'cancel one booked visit',
  house_note: "add words to a customer's house note (only when the words say house note or home note)",
  next_stop: "the question which stop is next on the speaker's own route",
  my_schedule: "the question what is on the speaker's own schedule on one day",
  next_visit: 'the question when one customer is booked next',
  full_bar: 'anything else',
};

const text = (description) => ({ type: 'string', description });
const FIELDS = {
  action: { type: 'string', enum: Object.keys(ACTIONS) },
  person: text("The customer's name exactly as said, without 's. Empty for \"this customer\", her, him."),
  street: text("The customer's street address, only if said."),
  open_record: { type: 'boolean', description: 'True when the words point at the record on screen: this customer, this visit, this house, her, him, them, it.' },
  service: text('The words that name the kind of service or visit (pest, lawn, mosquito treatment).'),
  current_day: text('move_visit, assign_technician, cancel_visit: the day the visit is on NOW, only if said. YYYY-MM-DD.'),
  current_time: text('move_visit, assign_technician, cancel_visit: the time the visit is at NOW, only if said. HH:MM, 24-hour.'),
  day: text('The day the words ask for: the new day of a move, the day of a booking, the day an order is needed by, the day my_schedule asks about. YYYY-MM-DD.'),
  time: text('The time the words ask for. HH:MM, 24-hour, or morning, or afternoon.'),
  technician: text("The technician's name exactly as said."),
  product: text('The product exactly as said.'),
  amount: { type: 'number', description: 'The number of units of stock, or the price in dollars. 0 when none was said.' },
  unit: { type: 'string', enum: ['', ...Object.keys(UNITS), 'other'], description: 'The unit of a stock amount: gal gallons, qt quarts, pt pints, fl_oz fluid ounces, oz ounces, lb pounds, g grams, kg kilograms, ml milliliters, l liters. other: jugs, bags, cases, bottles.' },
  gate_code: text("The code of the customer's own gate, digits only."),
  community_gate_code: text('The code of the neighborhood or community gate, digits only.'),
  garage_code: text('Digits only.'),
  lockbox_code: text('Digits only.'),
  pets: text('What was said about pets, in the words that were said.'),
  access_note: text('What was said about how to get in or where to park, in the words that were said.'),
  message: text('text_customer: the words for the customer, copied exactly as said, with nothing added, left out or corrected. house_note: the words of the note, copied the same way.'),
  left_over: text('The exact words of a request the other fields do not hold: a second request, a condition, a reason, a message to send. Never a remark of your own.'),
};
const SCHEMA = { type: 'object', additionalProperties: false, required: Object.keys(FIELDS), properties: FIELDS };

const SYSTEM = `You turn one spoken command from the owner of a pest control and lawn care company into fields. Speech to text wrote the words, so there may be small mistakes, filler words and noise.
Pick the one action the words ask for:
${Object.entries(ACTIONS).map(([name, line]) => `- ${name}: ${line}`).join('\n')}
Rules:
- Use full_bar for a question other than the three above, two requests in one, more than one customer or visit, a repeating plan, ending a customer's plan or service, a call or email, a text to write or to send later, an invoice or payment, a discount or percent, a monthly price, and words that point back to an earlier message ("make it Friday instead").
- A field nobody said is an empty string (or 0, or false). Never guess, never fill a field from another field, and never correct a name.
- When the speaker changes their mind ("Tuesday, no, Wednesday"), use the last value.
- visit_price is one price for all of a customer's coming visits ("from now on", "future visits", "starting this visit") or for the open one. That is not a repeating plan.
- book_visit needs words that book something new (book, schedule, set up, add, new, get on the schedule). "Can we do his pest service Wednesday" about a visit is move_visit.
- Words without a verb can still be the command: "January 12th for Alice's lawn service please" and "Friday at 3 is when Tom wants it" are move_visit, "Luis for this one" is assign_technician, "get her a callback Thursday at 8" is book_visit.
- "Order", "request" or "we are almost out, get" a product is restock_request, never stock_add. unit is only for stock: empty with a price.
- access_note never repeats a code or says which gate a code is for.
- "Put" one person "on" a day, with nobody else named, moves that customer's visit: the person is not a technician.
- A person with a day or time and no service to book ("Friday at 2 works for", "needs to go to", "make it") is move_visit, not book_visit.
- "The 3 o'clock" and "the Tuesday visit" say where a visit is now. "To Friday at 10" says where it goes.
- left_over is empty for greetings, filler, thanks, an old price ("from 40 to 45" is amount 45), "same time", and every word about a day or time, even an unclear one. Code checks days and times after you. For stock, how it happened, where it is or where it came from is not left over either.`;

const LONG_DAY = { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' };
const longDay = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', LONG_DAY);

/** What the model is sent: the calendar, what is open on screen, the words. */
function modelInput(words, { screen = '', now = new Date() } = {}) {
  const calendar = Array.from({ length: 15 }, (_, i) => etDateString(addETDays(now, i)))
    .map((date, i) => `${date} ${longDay(date).split(',')[0]}${i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : ''}`).join('\n');
  return `Calendar:\n${calendar}\n"Next Thursday" is the first Thursday after today.\n\nOpen on screen: ${screen || 'nothing'}\n\nWords: ${words}`;
}

module.exports = { ACTIONS, SCHEMA, SYSTEM, UNITS, modelInput, longDay };
