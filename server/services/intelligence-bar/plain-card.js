'use strict';

/**
 * Plain words for a confirmation card (ask bar step 1, item 2; owner 2026-12-23, "ok build steps").
 *
 * plainCard() turns a proposal the server already built into what the operator reads first: a question, the few facts
 * that matter, what the button does, and what to say after. Code makes it from the same preview and contract as the
 * full card, never a model. It adds nothing to what is approved: the contract, its hash and the commit checks do not
 * change, and the full contract stays under "Show details". `who` drops that fold: set it only where these words
 * already say everything in the contract. It names the person again once the card shows a result.
 *
 * WARNINGS NEVER FOLD. A customer message, money, something that cannot be undone and a double booking always show
 * above the button. A tool's own words list in `says` what this card really said; whatever is not there is added here
 * from the contract, so new or changed words cannot lose one. The contract's other sentences show too, unless COVERED
 * says this tool's words already carry them. Two rules for anyone adding words: promise "no text" only
 * when the contract contacts nobody, and claim 'undo' unsaid only where the button plainly sends or books something.
 */

const { bookingWords } = require('./booking-technician');

const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const DAY_YEAR = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const DOUBLE_BOOKED = /overlap|another visit is at this time|booked window|⚠️/i;
const NO_ONE = /^((?:Nothing is sent|Confirming sends nothing)): no text, email or call goes to [^.]*\.?/i;
const CONTACTED = /^customer (will|may) be contacted/i;

const ymdOf = (value) => (value instanceof Date ? value.toISOString() : String(value || '')).slice(0, 10);

/** '2027-01-20' -> 'Wed, Jan 20', with the year only when the date is more than 300 days away. */
function plainDay(value) {
  const at = new Date(`${ymdOf(value)}T12:00:00Z`);
  if (Number.isNaN(at.getTime())) return null;
  return (Math.abs(at.getTime() - Date.now()) > 300 * 86400000 ? DAY_YEAR : DAY).format(at);
}

/**
 * The time a visit starts: '14:30-15:30' -> '2:30 PM', '09:00 AM - 11:00 AM' -> '9 AM'. What an operator may ask for
 * ('morning', '9 AM', '14') is read by the scheduler's own parser, so the card shows the time that will be booked.
 */
function plainTime(value) {
  const found = String(require('./tools').parseTimeWindowStart(value).start || value || '').match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
  if (!found) return null;
  const hour = Number(found[1]);
  const half = found[3] ? found[3].toUpperCase() : (hour < 12 ? 'AM' : 'PM');
  return `${hour % 12 || 12}${found[2] === '00' ? '' : `:${found[2]}`} ${half}`;
}

const slot = (day, time) => [plainDay(day), plainTime(time)].filter(Boolean).join(', ') || null;
const first = (name) => String(name || '').trim().split(/\s+/)[0] || 'the customer';
const whose = (name) => (name ? `${name}'s` : 'this');
const noIds = (text) => String(text).replace(/( (at|for) property)? ?\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '').replace(/ ?\b[0-9a-f]{32}\b/gi, '');
const MOMENT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const plainDates = (text) => text.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[\d:.]*Z/g, (at) => MOMENT.format(new Date(at))).replace(/\b(\d{4}-\d{2}-\d{2})(?: \((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\))?/g, (all, day) => plainDay(day) || all);
/** A contract line in plain punctuation and dates, without record numbers. */
const sentence = (text) => plainDates(noIds(text)).replace(/\s+—\s+/g, ', ').replace(/\s*(→|->)\s*/g, ' to ');
/** 'Quarterly Pest Control Service' -> 'quarterly pest control visit'. */
const visitName = (service) => `${String(service || '').replace(/\b(service|visit|appointment)\b/gi, '').replace(/\s+/g, ' ').trim().toLowerCase()} visit`.trim();

function laterVisits(plan) {
  const [next, ...rest] = (plan?.occurrences || []).filter((o) => String(o.id) !== String(plan.anchor_id))
    .sort((a, b) => String(a.to_date).localeCompare(String(b.to_date)));
  if (!next) return null;
  const n = rest.length + 1;
  return `${n} later visit${n === 1 ? ' moves' : 's move'} too, starting ${plainDay(next.to_date)} (was ${plainDay(next.from_date)}).`;
}

// The contract sentences a tool's own words already say, and record keeping that changes nothing for the operator.
const COVERED = {
  reschedule_appointment: /^(Move |Visit \d{4}|No customer text|Recurring plan:|Ends the active)/,
  move_stops_to_day: /^Ends the active/,
  quick_move: /^Visit \d{4}|^Technician: .*\(unchanged\)|: .+ → /,
  create_appointment: /^(When:|Booked for:|Service:|Technician:|Driving:|Closer:)/,
  update_customer: /^Customer:/,
  update_lead_status: /^(Lead .*: status |If the lead has a linked)/,
  cancel_appointment: /^(Cancel .* on |Runs the Dispatch cancel|Also cancels the linked)/,
  create_invoice: /^(It is not linked|Creates? a draft invoice|Line: |Subtotal |Due: |No card is charged|The Invoices page)/i,
  send_invoice: /^(Invoice |No |Not |Amount due: |Line \d|All \d+ invoice lines)/,
  schedule_sms: /^(It stays in|Queued for)/,
  enter_expense: /^Records |^(For|Category|Paid with): |^Counts in |This adds another$/,
  label_visit_photo: /^(Labels the photo|Replaces the label|The customer reads this label)/,
  complete_visit: /^Completes |\. Comes out of stock$/,
  remember_customer_decision: /^(Remembers for|Forgets for|About: |Replaces: |Holds through|Only saves)/,
  draft_staff_document: /^(Saves a draft of|Now: |Draft: |Takes the place of the draft|Nobody works from it)/,
  issue_staff_document: /^(Issues version|Old title: |Taken out of |New in |It has never been|Its sections are|Only the spacing|Its review date|Anyone who signed|It is in force)/,
  set_learned_price: /^(New AI drafts, |Now: |Your edits: |Drafts with a learned)/,
  add_house_note: /^(Adds to the house note|Technicians read it)/,
  message_office: /^(Sends the office|About the stop|Only the office)/,
  add_customer: /^(Adds |Phone |Email |Address |Note: |The office is told)/,
  book_visit: /^(Books |At |Starts |Repeats |Price per visit|Visit note|The customer gets|Check: )/,
  change_my_cart: /^(Puts |Changes |Takes |Nothing is ordered yet)/,
  change_linked_visits: /^(For |Cancels |Moves |Only these visits|One message|No text)|The move still saves/,
  cancel_my_visit: /^(Cancels |For |Skips |On |A late-cancel|The late-cancel|\$[\d,.]+ late-cancel|Next visit|Note: |No text goes|The customer|The admins)/,
  change_visit_price: /^(Changes |On |Price: |Reason: |Only this visit|The admins)/,
  take_visit_payment: /^(Charges |Records |Paid with|Bill: |Card fee|Account credit used|The customer gets|No receipt|The admins)/,
  order_my_cart: /^(Orders |Asks for |Product: |Pick up at |It is ordered without|The office is asked)/,
};
const RECORD_KEEPING = /\baudit (entry|row)\b|activity history|^Clears stale tracker|^Closes any open running-late/;
const LIVE = ['en_route', 'on_site'];

// One builder per most-used card. Each reads only what the server resolved for this proposal.
const WORDS = {
  move_stops_to_day({ preview, contract }) {
    if (!Array.isArray(preview.stops) || !preview.stops.length) return null;
    const silent = !preview.will_text_customers && !contract.notifies_customer;
    const many = `${preview.stops.length} visit${preview.stops.length === 1 ? '' : 's'}`;
    return {
      title: `Move ${many} to ${plainDay(preview.would_move_to)}?`,
      rows: preview.stops.map((stop) => ({ label: [stop.customer, stop.city].filter(Boolean).join(', '), value: plainDay(stop.old_date) && `from ${plainDay(stop.old_date)}` })),
      lines: [silent && `No text goes to ${preview.stops.length === 1 ? 'the customer' : 'the customers'}.`],
      warnings: [preview.stops.some((stop) => LIVE.includes(stop.status)) && `The technician is on the way to or at ${preview.stops.filter((stop) => LIVE.includes(stop.status)).map((stop) => stop.customer).join(', ')} now. Moving ends that work.`],
      button: `Move ${many}`, done: `${many} moved.`, not_done: 'Not moved.', says: silent ? ['contact'] : [],
    };
  },
  reschedule_appointment({ params, preview, contract, place }) {
    const visit = preview.pinned_appointment;
    const plan = preview.series_move;
    const who = first(visit.customer_name);
    const booked = plan?.conflict_dates || [];
    const now = visit.window_start || visit.time_window;
    const live = { en_route: 'The technician is on the way to this visit now. Moving it ends that trip.', on_site: 'The technician is at this visit now. Moving it ends the job in progress.' }[visit.status];
    return {
      title: `Move ${whose(visit.customer_name)} ${visitName(visit.service_type)}?`,
      place: [place?.city, place?.technician && `with ${first(place.technician)}`].filter(Boolean).join(', ') || null,
      from: slot(visit.scheduled_date, now),
      to: slot(params.new_date || visit.scheduled_date, params.new_time_window || now),
      lines: [laterVisits(plan), `${contract.notifies_customer ? '' : `No text goes to ${who} now. `}Reminders follow the new date.`],
      warnings: [live, booked.length && `Another visit is already booked at the new time on ${booked.map(plainDay).join(', ')}. Both stay on the calendar.`],
      button: booked.length || live ? 'Move anyway' : 'Move visit',
      done: `${whose(who)} visit is moved.`, not_done: 'Not moved.', says: booked.length ? ['overlap'] : [],
    };
  },
  quick_move({ preview, contract }) {
    if (preview.quick_move !== true) return null;
    const who = first(preview.customer_name);
    const silent = !preview.notify_customer && !contract.notifies_customer;
    const texted = preview.notify_customer && preview.customer_text;
    const overlaps = preview.overlaps || [];
    return {
      title: `Move ${whose(preview.customer_name)} ${visitName(preview.service)}?`,
      place: [preview.address, preview.technician && `with ${first(preview.technician)}`].filter(Boolean).join(', ') || null,
      from: preview.old_slot, to: preview.new_slot,
      lines: [laterVisits(preview.series_move), preview.reason && `Reason: ${preview.reason}`, texted && `${who} gets this text.`, silent && `No text goes to ${who}.`],
      quote: texted || null,
      warnings: [...overlaps.map((o) => `${o}. The move still saves.`), preview.shift_warning],
      button: overlaps.length ? 'Move anyway' : 'Move visit',
      done: `${whose(who)} visit is moved.`, not_done: 'Not moved.', says: [overlaps.length && 'overlap', (texted || silent) && 'contact'],
    };
  },
  create_appointment({ params, preview, contract }) {
    const name = preview.pinned_customer?.name;
    const price = contract.effects.find((e) => e.kind === 'billing' && /^price/i.test(e.label));
    const busy = preview.slot_overlap?.already_overlaps;
    const other = preview.slot_overlap?.with?.[0];
    const drive = bookingWords(preview);
    const silent = contract.notifies_customer ? null : 'No time is set yet, so no confirmation goes out.';
    const notice = params.time_window ? `${first(name)} gets a booking confirmation by text or email, if they take them.` : silent;
    const told = [notice, ...contract.effects.filter((e) => /prep guide/.test(e.label)).map(() => `If this is a first visit for this pest, ${first(name)} also gets the prep guide.`)].filter(Boolean);
    return {
      title: `Book ${name ? `a visit for ${name}` : 'this visit'}?`,
      place: preview.pinned_property?.address,
      rows: [{ label: 'When', value: slot(params.scheduled_date, params.time_window) }, { label: 'Service', value: params.service_type }, ...drive.rows],
      lines: [...drive.lines, price && sentence(price.label), ...told],
      warnings: [drive.warning, busy && (other ? `${[other.customer, other.service, other.window].filter(Boolean).join(', ')} is already booked at this time. Both stay on the calendar.` : 'Another visit is already booked at this time. Both stay on the calendar.')],
      button: busy ? 'Book anyway' : 'Book visit',
      done: 'The visit is booked.', not_done: 'Not booked.', says: ['undo', busy && 'overlap', told.length && 'contact', 'price'],
    };
  },
  cancel_appointment({ preview, contract }) {
    const plan = preview.cancellation;
    const visit = plan?.appointment;
    if (!visit) return null;
    const who = first(visit.customer_name);
    // One text is quoted here. Several texts, or a "may", are left to the contract's own message lines.
    const silent = contract.notifies_customer !== true && plan.customer_notice === 'none';
    const texts = plan.notify_customer && plan.customer_text?.would_send ? plan.customer_text.recipients : [];
    const only = !silent && plan.customer_notice === 'none' && texts.length === 1 ? texts[0].body : null;
    return {
      title: `Cancel ${whose(visit.customer_name)} ${visitName(visit.service_type)}?`,
      place: visit.address,
      rows: [{ label: 'When', value: slot(visit.scheduled_date, visit.window) }],
      quote: only,
      lines: [silent && `No text goes to ${who}.`, only && `${who} gets this text, if they can receive texts.`, 'Only this visit is canceled. Later visits stay.',
        ...(plan.linked_visits || []).map((v) => `Its follow-up visit on ${plainDay(v.scheduled_date) || 'a later day'} is canceled too.`)],
      button: 'Cancel visit', done: `${whose(who)} visit is canceled.`, not_done: 'Not canceled.', says: silent || only ? ['contact'] : [],
    };
  },
  cancel_plan({ preview, contract }) {
    if (preview.preview !== true || !preview.customer_name) return null;
    const who = first(preview.customer_name);
    const tells = preview.send_confirmation === true;
    return {
      title: `Cancel ${whose(preview.customer_name)} plan?`,
      rows: [['Covers', 'scope'], ['Ends', 'effective'], ['Visits taken off', 'visits to pull'], ['First one off', 'next visit cancelled'], ['Plan level', 'tier'], ['Prepaid year', 'prepay'], ['Termite stations', 'termite stations'], ['Still owed', 'open balance']]
        .map(([name, key]) => ({ label: name, value: factOf(contract, key) })).filter((row) => row.value && row.value !== '0'),
      lines: [!tells && `No message goes to ${who}.`, factOf(contract, 'waive late fee') === 'true' && 'Any late-cancel fee is waived.'],
      warnings: [tells && `${who} gets a message saying the plan is canceled (${factOf(contract, 'send confirmation') || 'text or email'}).`],
      button: 'Cancel plan', done: `${whose(preview.customer_name)} plan is canceled.`, not_done: 'Not canceled.', says: ['contact'],
    };
  },
  merge_customers({ preview }) {
    if (!preview.winner_name || !preview.loser_name) return null;
    const who = (name, phone) => (phone ? `${name}, phone ending ${String(phone).slice(-4)}` : name);
    return {
      title: `Merge two records for ${preview.winner_name}?`,
      rows: [{ label: 'Stays', value: who(preview.winner_name, preview.winner_phone) }, { label: 'Goes away', value: who(preview.loser_name, preview.loser_phone) }],
      warnings: ['One of the two records goes away.'],
      button: 'Merge records', done: 'The two records are one now.', not_done: 'Not merged.', says: [],
    };
  },
  complete_visit({ preview, contract }) {
    if (preview.preview !== true || !Array.isArray(preview.products)) return null;
    const visit = `${whose(preview.customer_name)} ${visitName(preview.service)}`;
    return {
      title: preview.closed ? `Close ${visit} as ${preview.closed}?` : `Complete ${visit}?`,
      // Every product: never cut to a readable length.
      rows: preview.products.map((product) => ({ label: product.name, value: `${product.amount}, ${product.method}` })),
      quote: preview.report,
      lines: [preview.report && 'The customer reads this report.', ...contract.effects.filter((e) => e.kind === 'comms' && !CONTACTED.test(e.label) && !e.label.startsWith('Report the customer reads')).map((e) => e.label)],
      ...(preview.closed ? { button: 'Close visit', done: 'The visit is closed.', not_done: 'Not closed.' } : { button: 'Complete visit', done: 'The visit is completed.', not_done: 'Not completed.' }),
      ...(preview.held ? { done: 'It goes out in one minute. Open the visit to stop it.' } : {}),
      says: ['contact'],
      // Only a card with these words may be confirmed by pressing twice on the glasses (glasses-commands.js). So have mark_en_route and label_visit_photo below.
      aloud: require('./complete-visit-tools').cardAloud(preview),
    };
  },
  // The common words, and the ones for the glasses.
  mark_en_route(about) {
    return about.preview.preview === true ? { ...commonWords(about), aloud: require('./en-route-tools').cardAloud(about.preview) } : null;
  },
  label_visit_photo({ preview }) {
    if (preview.preview !== true || !preview.label) return null;
    return {
      title: `Label the ${preview.taken_at} photo for ${preview.customer_name}?`,
      quote: preview.label,
      lines: [preview.replaces && `Replaces: ${preview.replaces}`, 'The customer reads this on the visit report. Nothing is sent now.'],
      button: 'Save label', done: 'The label is saved.', not_done: 'Not saved.', says: ['contact'],
      aloud: require('./photo-label-tools').cardAloud(preview),
    };
  },
  charge_saved_card({ preview }) {
    if (preview.preview !== true || !preview.charge_total) return null;
    if (preview.covered_by_credit) {
      return {
        title: `Pay ${preview.customer_name}'s bill with account credit?`,
        rows: [{ label: 'Bill', value: preview.invoice_number }, { label: 'Credit used', value: preview.credit_used }],
        button: 'Use credit', done: 'Account credit paid the bill. No card was charged.', not_done: 'The bill is not paid.', says: [],
      };
    }
    return {
      title: `Charge ${preview.customer_name} ${preview.charge_total}?`,
      rows: [{ label: preview.is_bank ? 'Bank account' : 'Card', value: preview.method }],
      button: `Charge ${preview.charge_total}`, done: `${preview.charge_total} is charged.`, not_done: 'Not charged.', says: [],
    };
  },
  update_customer({ params, preview }) {
    const name = preview.pinned_customer?.name;
    const fields = Object.entries(params.updates || {});
    const shown = (value) => (value === null || value === '' ? 'cleared' : typeof value === 'object' ? JSON.stringify(value) : value === true ? 'yes' : value === false ? 'no' : String(value));
    return {
      title: `Change ${name ? `${name}'s record` : 'this customer record'}?`,
      rows: fields.filter(([key]) => key !== 'notes').map(([key, value]) => ({ label: label(key), value: shown(value) })),
      quote: params.updates?.notes ? `Notes: ${params.updates.notes}` : null,
      lines: [preview.phone_replaced?.before && `The phone number on file now is ${preview.phone_replaced.before}.`, params.updates?.notes === null && 'The notes are cleared.'],
      warnings: [preview.notes_replaced?.before && `This deletes the notes there now: "${preview.notes_replaced.before}"`],
      button: 'Save change', done: `${name ? `${name}'s` : 'The'} record is updated.`, not_done: 'Not saved.', says: [],
    };
  },
  create_invoice({ preview }) {
    if (preview.preview !== true || !Array.isArray(preview.lines)) return null;
    const rows = preview.lines.map((line) => {
      const [, what, total] = String(line).match(/^(.*?)(?::\s.*=\s|\s)(\$[\d,.]+)$/) || [];
      return what ? { label: what, value: total } : { label: String(line), value: '' };
    });
    return {
      title: `Make a ${preview.total} bill for ${preview.customer_name}?`,
      rows: [...rows, Number(String(preview.tax).replace(/[^\d.]/g, '')) > 0 && { label: 'Tax', value: preview.tax }],
      lines: [preview.due_date && `Due ${plainDay(preview.due_date)}.`, 'It is a draft. Nothing is sent and no card is charged.'],
      button: 'Make draft bill', done: 'The draft bill is made. Nothing was sent.', not_done: 'No bill was made.', says: ['contact'],
    };
  },
  send_invoice({ preview, contract }) {
    if (preview.preview !== true) return null;
    return {
      title: `Send ${preview.customer_name} the ${preview.amount_due} bill?`,
      rows: [{ label: 'Bill', value: preview.invoice_number }],
      lines: [preview.text, preview.email, ...contract.effects.filter((e) => e.kind === 'comms' && /reminder/i.test(e.label)).map((e) => sentence(e.label)),
        // What the send also does: closes a visit, asks for a review, uses credit.
        ...(preview.effects || []).filter((e) => !COVERED.send_invoice.test(e.text)).map((e) => sentence(e.text))],
      button: 'Send bill', done: 'The bill is sent.', not_done: 'Not sent.', says: ['contact', 'undo'],
      more: contract.effects.some((e) => /^(Line \d|All \d+ invoice lines)/.test(e.label)),
    };
  },
};
WORDS.send_sms = ({ params, preview }) => {
  const to = preview.pinned_recipient;
  const words = params.message ?? params.body;
  return to && words && {
    title: `Text ${to.name}?`, quote: words, lines: [`Goes to the number ending ${to.phone_last4 || 'unknown'}.`],
    button: 'Send text', done: 'The text is on its way.', not_done: 'Not sent.', who: `${to.name}, number ending ${to.phone_last4 || 'unknown'}`, says: ['contact', 'undo'],
  };
};
WORDS.reply_via_sms = WORDS.send_sms;
WORDS.place_call = ({ preview, contract }) => preview.preview === true && {
  title: `Call ${preview.contact || preview.name}?`, place: preview.contact ? `A contact for ${preview.name}` : null,
  lines: contract.effects.filter((e) => ['comms', 'operational'].includes(e.kind) && !CONTACTED.test(e.label)).map((e) => e.label),
  button: 'Call', done: 'The call is starting. Answer the phone and press 1.', not_done: 'Nobody was called.', says: ['contact', 'undo'],
};
WORDS.send_contract = ({ preview, contract }) => preview.preview === true && {
  title: preview.action === 'remind' ? `Remind ${preview.name} about this document?` : `Send ${preview.name} this document?`,
  rows: [{ label: 'Document', value: preview.title }, { label: preview.channel === 'sms' ? 'Text to' : 'Email to', value: preview.recipient }, { label: 'Subject', value: preview.subject || null }],
  quote: preview.message,
  lines: contract.effects.filter((e) => e.kind === 'operational').map((e) => e.label),
  button: preview.action === 'remind' ? 'Send reminder' : 'Send', done: 'It went to the customer.', not_done: 'Nothing was sent.', says: ['contact', 'undo'],
};
WORDS.new_contract = ({ preview, contract }) => preview.preview === true && {
  title: `Send ${preview.name} a new document?`,
  rows: [{ label: 'Document', value: preview.title }, ...preview.filled_in.map((row) => ({ label: row.label, value: row.value })), { label: preview.channel === 'sms' ? 'Text to' : 'Email to', value: preview.recipient }],
  quote: preview.document_text,
  lines: contract.effects.filter((e) => e.kind === 'operational' && !/^(Filled in|The whole document)/.test(e.label)).map((e) => e.label),
  warnings: contract.effects.filter((e) => /^They already have/.test(e.label)).map((e) => e.label),
  button: 'Make and send', done: 'The document went to the customer.', not_done: 'Not sent.', says: ['contact', 'undo'],
};
WORDS.enter_expense = ({ preview, contract }) => preview.preview === true && {
  title: `Record a ${preview.amount_text} expense?`,
  rows: [{ label: 'For', value: preview.description }, { label: 'Paid to', value: preview.vendor || null }, { label: 'Date', value: plainDay(preview.expense_date) },
    { label: 'Category', value: preview.category }],
  lines: contract.effects.filter((e) => /^(Paid with|Only |Counts in)/.test(e.label)).map((e) => e.label),
  warnings: contract.effects.filter((e) => /This adds another$/.test(e.label)).map((e) => plainDates(e.label)),
  button: 'Record expense', done: 'The expense is in the books.', not_done: 'Nothing was saved.', says: [],
};
WORDS.add_house_note = ({ preview }) => preview.preview === true && {
  title: `Add to the house note of ${preview.customer_name}?`, quote: preview.adds,
  lines: ['Technicians read it at the top of every visit to this customer, at every address. What is in the note stays.'],
  button: 'Add to note', done: 'It is in the house note.', not_done: 'Not saved.', says: [],
};
WORDS.message_office = ({ preview }) => preview.preview === true && {
  title: 'Send this to the office?', quote: preview.message, rows: [{ label: 'About', value: preview.about }],
  button: 'Send', done: 'The office has it.', not_done: 'Not sent.', says: [],
};
WORDS.add_customer = ({ preview }) => {
  if (preview.preview !== true) return false;
  const { nameOf, addressOf } = require('./tech-action-tools');
  const { customer } = preview;
  return {
    title: `Add ${nameOf(customer)}?`,
    rows: [{ label: 'Phone', value: customer.phone }, { label: 'Email', value: customer.email }, { label: 'Address', value: addressOf(customer) }, { label: 'Note', value: customer.notes }],
    button: 'Add', done: `${nameOf(customer)} is added.`, not_done: 'Nobody was added.', says: [],
  };
};
WORDS.book_visit = ({ preview: card }) => {
  if (card.preview !== true) return false;
  const { booking } = require('./tech-book-action');
  return {
    title: `Book ${first(card.name)}'s ${visitName(card.service)}?`,
    rows: [{ label: 'When', value: slot(card.date, card.start) }, { label: 'Where', value: card.address }, { label: 'Repeats', value: card.repeat }, { label: 'Price', value: booking.priceOf(card) }, { label: 'Note', value: card.visit_note }],
    lines: [`${booking.messageOf(card)}.`], warnings: card.warnings,
    button: 'Book', done: `Booked for ${slot(card.date, card.start)}.`, not_done: 'Nothing was booked.', says: ['contact', 'price', 'overlap', 'undo'],
  };
};
WORDS.change_my_cart = ({ preview: card }) => card.preview === true && {
  title: `${require('./tech-cart-action').cartActions.changeWords(card)}?`, lines: ['Nothing is ordered yet.'],
  button: card.count ? 'Save' : 'Remove', done: 'Your cart is changed.', not_done: 'Your cart did not change.', says: [],
};
WORDS.order_my_cart = ({ preview: card }) => card.preview === true && {
  title: card.buys ? `Order from ${card.store}?` : `Ask the office to buy from ${card.store}?`,
  rows: [...card.products.map((product, i) => ({ label: `Product ${i + 1}`, value: product })), { label: 'Pick up at', value: card.branch }],
  lines: [`${require('./tech-cart-action').cartActions.whoBuys(card)}.`],
  button: card.buys ? 'Order' : 'Ask', done: card.buys ? 'It is on its way to the store.' : 'The office has it.', not_done: 'Nothing was sent.', says: card.buys ? ['undo'] : [],
};
WORDS.change_linked_visits = ({ preview: card }) => {
  if (card.linked_visits !== true) return null;
  const { howMany } = require('./linked-visits-tools');
  const cancel = card.action === 'cancel';
  const all = howMany(card.jobs);
  const where = (job) => (cancel ? [slot(card.day, job.start), job.place].filter(Boolean).join(', ') : `${slot(card.day, job.start)} to ${slot(card.new_day, job.new_start)}`);
  return {
    title: `${cancel ? 'Cancel' : 'Move'} ${all} for ${card.customer_name}?`,
    rows: card.jobs.map((job) => ({ label: job.service, value: where(job) })),
    lines: [card.texts ? `${first(card.customer_name)} gets a message about ${all}. A job that tells someone else gets its own.` : `No text goes to ${first(card.customer_name)}.`, !cancel && card.plan && 'Only these visits move. Later visits of the plan stay.'],
    warnings: (card.overlaps || []).map((text) => `${text}. The move still saves.`),
    button: `${cancel ? 'Cancel' : 'Move'} ${all}`, done: cancel ? 'The visits are canceled.' : 'The visits are moved.',
    not_done: cancel ? 'Nothing was canceled.' : 'Nothing moved.', says: ['contact', (card.overlaps || []).length && 'overlap'],
  };
};
// Linked visits canceled together: every job is a row.
const cancelMine = (card) => {
  const all = require('./linked-visits-tools').howMany(card.jobs);
  return {
    title: `Cancel ${all} for ${card.name}?`,
    rows: [...card.jobs.map((job) => ({ label: job.service, value: [slot(card.date, job.start), job.place].filter(Boolean).join(', ') })), ...card.fees.map((fee) => ({ label: 'Fee', value: fee })), { label: 'Note', value: card.visit_note }],
    lines: [`${require('./tech-visit-actions').visitActions.contactOf(card)}.`],
    button: `Cancel ${all}`, done: 'The visits are canceled.', not_done: 'Nothing was canceled.', says: ['contact', 'price'],
  };
};
const cancelOne = (card) => ({
  title: `${card.skip ? 'Skip' : 'Cancel'} ${first(card.name)}'s ${visitName(card.service)}?`,
  rows: [{ label: 'When', value: slot(card.date, card.start) }, { label: 'Fee', value: card.fee }, { label: 'Next visit', value: card.next_visit && plainDay(card.next_visit) }, { label: 'Note', value: card.visit_note }],
  lines: [`${require('./tech-visit-actions').visitActions.contactOf(card)}.`],
  button: card.skip ? 'Skip visit' : 'Cancel visit', done: card.skip ? 'The visit is skipped.' : 'The visit is canceled.', not_done: 'The visit is still on.', says: ['contact', 'price'],
});
WORDS.cancel_my_visit = ({ preview: card }) => card.preview === true && (card.jobs ? cancelMine : cancelOne)(card);
WORDS.change_visit_price = ({ preview: card }) => {
  if (card.preview !== true) return false;
  const { money } = require('./tech-visit-actions').visitActions;
  return {
    title: `Change ${first(card.name)}'s ${visitName(card.service)} to ${money(card.price)}?`,
    rows: [{ label: 'When', value: slot(card.date, card.start) }, { label: 'Now', value: card.was == null ? 'No price' : money(card.was) }, { label: 'New', value: money(card.price) }, { label: 'Reason', value: card.reason }],
    lines: [card.plan && 'Only this visit changes, not the rest of the plan.'],
    button: 'Change', done: `The price is now ${money(card.price)}.`, not_done: 'The price did not change.', says: ['price'],
  };
};
WORDS.take_visit_payment = ({ preview: card }) => {
  if (card.preview !== true) return false;
  const { money, paidWith, receiptOf, byCredit } = require('./tech-visit-actions').visitActions;
  const charge = card.how === 'saved_card';
  return {
    title: byCredit(card) ? `Use account credit for ${first(card.name)}'s bill?` : `${charge ? 'Charge' : 'Record'} ${money(card.total)} from ${first(card.name)}?`,
    rows: [{ label: 'Paid with', value: byCredit(card) ? 'Account credit' : paidWith(card) }, { label: 'Bill', value: card.number }, { label: 'Owed', value: money(card.owed) },
      { label: 'Card fee', value: card.card_fee > 0 ? money(card.card_fee) : null }, { label: 'Credit used', value: card.credit > 0 ? money(card.credit) : null }],
    lines: [`${receiptOf(card)}.`],
    button: charge && !byCredit(card) ? 'Charge' : 'Record', done: byCredit(card) ? 'Account credit paid the bill.' : `${money(card.total)} is ${charge ? 'charged' : 'recorded'}.`,
    not_done: 'No payment was taken.', says: ['contact', 'price'],
  };
};
WORDS.remember_customer_decision = ({ preview }) => preview.preview === true && {
  title: preview.prior_words ? `Forget this decision for ${preview.customer_name}?` : `Remember this for ${preview.customer_name}?`, quote: preview.prior_words || preview.words,
  rows: [{ label: 'Decision', value: preview.means || null }, { label: 'About', value: preview.about.join('; ') }, { label: 'Replaces', value: preview.replaced_words?.length ? preview.replaced_words.map((words) => `"${words}"`).join('; ') : null }, { label: 'Holds through', value: preview.ends_on ? plainDay(preview.ends_on) : null }],
  lines: ['Agents read it before they tell you what to do. No charge, reminder, text or visit changes.'],
  button: preview.prior_words ? 'Forget it' : 'Remember it', done: preview.prior_words ? 'Forgotten.' : 'Remembered.', not_done: 'Nothing was saved.', says: [],
};
WORDS.set_learned_price = ({ preview }) => preview.preview === true && {
  title: preview.raise_new > 0 ? `Start ${preview.service_name} ${require('../learned-prices').dollars(preview.raise_new)} higher on AI drafts?` : `Stop raising ${preview.service_name} on AI drafts?`,
  rows: [{ label: 'Your edits', value: preview.edits }, { label: 'Now', value: preview.now }, { label: 'New', value: preview.new }],
  lines: ['Drafts with a learned price wait for you. Estimates already made stay the same.'],
  button: preview.raise_new > 0 ? 'Start there' : 'Stop', done: 'New AI drafts use this.', not_done: 'Nothing changed.', says: ['price'],
};
WORDS.draft_staff_document = ({ preview }) => preview.preview === true && {
  title: `Save a draft of ${preview.document}?`, document_id: preview._version?.document || null,
  rows: preview.edits.flatMap(({ old_text: before, new_text: after }) => [{ label: 'Now', value: before }, { label: 'Draft', value: after || 'Takes those words out' }]),
  lines: [preview.replaces_draft && 'Takes the place of the draft that is waiting.', 'Nobody works from it until you issue it.'],
  button: 'Save draft', done: 'Draft saved.', not_done: 'No draft was saved.', says: [],
};
// One row for each changed line, as someone reads it: the label once, no list or heading marks.
const lineRows = ({ label, lines }) => lines.map((line, i) => ({ label: i ? '' : label, value: line.replace(/^(?:[-*]|#+)\s+/, '') }));
WORDS.issue_staff_document = ({ preview }) => preview.preview === true && {
  title: `Issue ${preview.document}?`,
  rows: [{ label: 'Old title', value: preview.old_title }, ...require('./staff-document-draft-tools').changeRows(preview).flatMap(lineRows)],
  lines: require('./staff-document-draft-tools').issueNotes(preview),
  button: 'Issue', done: 'It is in force now.', not_done: 'Nothing was issued.', says: [],
};
// The stages in the words the Quotes page uses.
const LEAD_STAGE = { new: 'New', contacted: 'Contacted', estimate_sent: 'Quote sent', estimate_viewed: 'Quote opened', won: 'Won', lost: 'Lost',
  unresponsive: 'No response', disqualified: 'Not a fit', duplicate: 'Duplicate', handled: 'Handled' };
WORDS.update_lead_status = ({ params, preview: { pinned_lead: lead } }) => {
  const [from, to] = [LEAD_STAGE[lead?.current_status], LEAD_STAGE[params.new_status]];
  return from && to && {
    title: `Change ${lead.name || 'this lead'}'s lead status?`, from, to,
    rows: [{ label: 'Reason', value: params.lost_reason || null }, { label: 'Note', value: params.notes || null }],
    button: 'Change', done: `The status is now ${to}.`, not_done: 'The status did not change.', says: [],
  };
};
WORDS.schedule_sms = ({ preview }) => preview.preview === true && {
  title: `Text ${preview.customer_name} later?`, quote: preview.message,
  lines: [`Goes ${preview.send_time_et} to the number ending ${preview.to_last4}.`, 'You can cancel it before it goes.'],
  button: 'Schedule text', done: 'The text is scheduled.', not_done: 'Not scheduled.', says: ['contact'],
};

function label(key) {
  const words = String(key).replace(/^loser/i, 'record that goes away').replace(/^winner/i, 'record that stays').replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/address line ?1$/, 'address');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Any other card: its label as a question, then every line of the contract except record numbers and repeats.
const isSentence = (text) => /^[A-Z\d$“"]/.test(text);
const PLUMBING = /\b(hash|version|ids?|fingerprint)$|^(would (create|update|merge)|sends to customer|notif(y|ies) customers?|will text customers|status|lines|eligible)$/i;
const WRITTEN = /\b(body|message|subject|text|reply)$|^notes?$/i; // words someone will read: shown exactly as they are
const SENT = /\b(body|message|subject|reply|post)$/i; // these go to someone: "No" is then a message, not a missing value
const EMPTY = /^(none|no|nothing|false|unset|—|)( (→|->) (none|unset|—))?$/i;
const MANY = 12;

/** What the request itself switches off or clears, by name: those are changes, not missing facts. */
function turnedOff(params) {
  const asked = Object.entries({ ...params, ...params.updates }).filter(([, value]) => value === false || value === '' || value === null);
  return new Map(asked.map(([key, value]) => [label(key), value === false ? 'no' : 'cleared']));
}

/** The contract's 'key: value' lines, without record numbers, repeats, or anything already said. */
function factsOf(contract, alreadySaid, off = new Map()) {
  const spoken = [...alreadySaid, ...contract.effects.filter((e) => isSentence(e.label)).map((e) => e.label)].join('\n');
  return contract.effects.filter((e) => !isSentence(e.label) && e.label.includes(': '))
    .map((e) => ({ kind: e.kind, key: e.label.slice(0, e.label.indexOf(': ')), value: e.label.slice(e.label.indexOf(': ') + 2).trim() }))
    .map((fact) => (WRITTEN.test(fact.key) ? fact : { ...fact, value: noIds(fact.value).trim() }))
    .map((fact) => (off.has(label(fact.key)) ? { ...fact, value: off.get(label(fact.key)), off: true } : fact))
    .filter(({ key, value, off: changed }) => !PLUMBING.test(key) && (changed || ((!EMPTY.test(value) || (SENT.test(key) && value)) && !/[{}]/.test(value) && !(value.length > 3 && !SENT.test(key) && (spoken.includes(value) || spoken.includes(sentence(value)))))))
    // The same words twice (a cut copy ends in an ellipsis) are said once. A message whose words its subject has too is not that.
    .filter((fact, n, all) => fact.value.length < 8 || !all.some((other, m) => m !== n && (!SENT.test(fact.key) || other.key === fact.key || fact.value.endsWith('…')) && other.value.includes(fact.value.replace(/…$/, '')) && (other.value.length > fact.value.length || m < n)));
}
/** Which visits the card changes: a list, or a list for each technician. Never cut, so two approvals never read the same. */
function stopRows(preview) {
  // A route card's `stops` is only a count; the list is `ordered_stops`.
  const stops = [preview.ordered_stops, preview.stops].find((list) => list && typeof list === 'object') || [];
  const pairs = Array.isArray(stops) ? stops.map((stop) => [null, stop]) : Object.entries(stops).flatMap(([tech, list]) => [].concat(list).map((stop) => [tech, stop]));
  return pairs.filter(([, stop]) => stop && typeof stop === 'object').map(([tech, stop]) => {
    return {
      label: stop.customer || stop.customer_name || tech || 'Visit',
      value: [stop.service_type || stop.service, plainDay(stop.scheduled_date || stop.date), stop.time_window, stop.current_address].filter(Boolean).map(sentence).join(', '),
    };
  });
}
const asRow = (fact) => ({ label: label(fact.key), value: WRITTEN.test(fact.key) ? fact.value : sentence(fact.value) });

/** One 'key: value' line of the contract in plain dates, or null. */
function factOf(contract, key) {
  const found = contract.effects.find((e) => e.label.startsWith(`${key}: `));
  return found ? sentence(found.label.slice(key.length + 2)) : null;
}

function commonWords({ params, preview, contract }) {
  const name = String(contract.action_label || 'Make this change').replace(/\s*\(.*\)\s*$/, '');
  const title = name.charAt(0).toUpperCase() + name.slice(1);
  const place = preview.customer_name || preview.pinned_customer?.name || null;
  const rest = contract.effects.filter((e) => !['comms', 'billing'].includes(e.kind) && !/^\(\+\d+ more/.test(e.label));
  const lines = rest.filter((e) => isSentence(e.label) && !DOUBLE_BOOKED.test(e.label)).map((e) => sentence(e.label));
  const facts = factsOf(contract, [title, place], turnedOff(params));
  // Money and message facts come first and are never cut. The rest stop at a readable length.
  const always = facts.filter((f) => f.kind === 'billing' || f.kind === 'comms');
  const others = facts.filter((f) => !always.includes(f)).slice(0, Math.max(MANY - always.length, 0));
  const kept = lines.slice(0, Math.max(MANY - always.length - others.length, 3));
  const stops = stopRows(preview);
  // A fact with parts that no row above spells out is still named as being there.
  const unread = contract.effects.some((e) => !isSentence(e.label) && /^[^:]+: .*[{}]/.test(e.label) && !(stops.length && /^(ordered )?stops: /i.test(e.label)));
  const more = unread || kept.length < lines.length || always.length + others.length < facts.length;
  return {
    title: `${title}?`, place,
    rows: [...always.map(asRow), ...stops, ...others.map(asRow)],
    lines: [...kept, more && MORE],
    button: title.length <= 28 ? title : 'Confirm', done: 'The change went through.', not_done: 'That did not go through.', says: [],
  };
}

// Cards whose common words left out who or what: those words with a real question, its button and what to say after.
const named = (words) => (about) => {
  const own = words(about);
  return own && { ...commonWords(about), ...own };
};
const reminderWords = (question, over) => named(({ preview }) => preview.preview === true && {
  title: `${question(preview.customer_name || 'this bill')}?`, place: preview.invoice_number ? `Bill ${preview.invoice_number}` : null, ...over,
});
WORDS.pause_invoice_reminders = reminderWords((who) => `Pause reminders for ${who}`, { button: 'Pause', done: 'The reminders are paused.', not_done: 'The reminders did not change.' });
// A resume can also land on an Auto Pay hold or at the end of the reminders: the common words say what happens then.
const turnOn = reminderWords((who) => `Turn reminders back on for ${who}`, { button: 'Turn on', done: 'The reminders are on.', not_done: 'The reminders did not change.' });
WORDS.resume_invoice_reminders = (about) => about.preview.resumes_to === 'active' && turnOn(about);
WORDS.stop_invoice_reminders = reminderWords((who) => `Stop reminders for ${who} for good`, { button: 'Stop', done: 'The reminders are stopped.', not_done: 'The reminders were not stopped.' });
WORDS.unschedule_social_post = named(({ preview }) => preview.preview === true && {
  title: `Stop the post “${preview.post}”?`, due: preview._version?.at || null, post_id: preview._version?.post || null, lines: (preview.lines || []).filter((line) => !line.startsWith('The post: ')),
  button: 'Stop post', done: 'The post does not go out.', not_done: 'The post was not stopped.',
});
WORDS.create_customer = named(({ preview: { would_create: person } }) => person && {
  title: `Add ${[person.first_name, person.last_name].filter(Boolean).join(' ')} as a customer?`, place: [person.address_line1, person.city].filter(Boolean).join(', ') || null,
  button: 'Add customer', done: 'The customer is added.', not_done: 'Nobody was added.',
});
const STOCK = {
  correction: { ask: (amount, product) => `Set ${product} to ${amount}`, button: 'Save count' },
  restock: { ask: (amount, product) => `Add ${amount} of ${product}`, button: 'Add stock' },
  damaged_lost: { ask: (amount, product) => `Take ${amount} of ${product} off the count`, button: 'Take off' },
};
WORDS.adjust_stock = named(({ params, preview }) => {
  // A signed correction changes the count by an amount: only a count sets it.
  if (!preview.product?.name || !STOCK[preview.movement_type] || (preview.movement_type === 'correction' && params.set_total == null)) return null;
  const { ask, button } = STOCK[preview.movement_type];
  return { title: `${ask(`${preview.entered_quantity} ${preview.entered_unit}`, preview.product.name)}?`, button, done: 'The count is saved.', not_done: 'The count did not change.' };
});
WORDS.compose_email = named(({ preview }) => preview.preview === true && {
  title: `Email ${preview.pinned_recipient?.name || preview.pinned_recipient?.email}?`, button: 'Send email', done: 'The email is sent.', not_done: 'Not sent.',
});

/** A message line with its record numbers cut, but never inside the quoted message itself. */
const messageLine = (text) => text.replace(/^[^"“]*/, noIds);

/** Contract sentences that a tool's own words did not cover. */
function uncovered(contract, toolName) {
  return contract.effects.filter((e) => ['operational', 'customer'].includes(e.kind) && isSentence(e.label) && !DOUBLE_BOOKED.test(e.label)
    && !RECORD_KEEPING.test(e.label) && !COVERED[toolName]?.test(e.label)).map((e) => sentence(e.label));
}

// The warnings the words above did not say, from the contract itself. A message's own words are never reworded.
function unsaid(contract, says, toolName) {
  const spoken = (kind) => contract.effects.filter((e) => e.kind === kind && isSentence(e.label) && !DOUBLE_BOOKED.test(e.label));
  const lines = [];
  const warnings = [];
  if (!says.includes('contact')) {
    if (contract.notifies_customer) {
      warnings.push(contract.effects.some((e) => e.kind === 'comms' && /\bmay be (contacted|texted|emailed)\b/i.test(e.label)) ? 'The customer may get a message.' : 'The customer gets a message.');
    }
    lines.push(...spoken('comms').filter((e) => !CONTACTED.test(e.label)).map((e) => messageLine(e.label).replace(NO_ONE, '$1.')));
  }
  lines.push(...spoken('billing').filter((e) => !COVERED[toolName]?.test(e.label) && !(says.includes('price') && /^price/i.test(e.label))).map((e) => sentence(e.label)));
  if (!says.includes('overlap')) warnings.push(...contract.effects.filter((e) => DOUBLE_BOOKED.test(e.label)).map((e) => sentence(e.label)));
  if (!says.includes('undo') && contract.irreversible) warnings.push("This can't be undone.");
  return { lines, warnings };
}

const tidy = (list) => [...new Set((list || []).filter(Boolean).map(String))];

/** The plain words for one proposal: always an object, because a card with no words of its own gets the common layout. */
const MORE = 'There is more under Show details.';
/** Does the contract say something these words do not: text kept in full, such as a whole email, or a message its words
 * leave out or do not show letter for letter? A card with no fold then shows the contract as well. */
function saysMore(contract, card, toolName) {
  if (contract.more_effects?.length || card.lines.includes(MORE)) return true;
  const shown = JSON.stringify(card);
  // Words that go to someone, long text and links are on the card letter for letter, or the contract shows them.
  const cut = ({ label: line }) => {
    const value = line.slice(line.indexOf(': ') + 2).trim();
    const exact = SENT.test(line.split(': ')[0]) || line.includes('://') || (!isSentence(line) && value.length >= 30 && /\s/.test(value));
    return exact && !shown.includes(JSON.stringify(value).slice(1, -1));
  };
  return contract.effects.some(cut) || contract.effects.some((e) => e.kind === 'comms' && isSentence(e.label) && !CONTACTED.test(e.label) && !NO_ONE.test(e.label)
    && !COVERED[toolName]?.test(e.label) && !shown.includes(JSON.stringify(e.label).slice(1, -1)));
}

function plainCard({ toolName, params, preview, contract, place = null }) {
  const about = { params: params || {}, preview: preview || {}, contract, place };
  let words = null;
  try { words = WORDS[toolName]?.(about); } catch { /* a preview of another shape gets the common words */ }
  const { says, ...said } = words || commonWords(about);
  const rest = unsaid(contract, says, toolName);
  // A tool's own words get the contract's money facts they left out as well.
  const money = words ? factsOf(contract, [JSON.stringify(said)]).filter((f) => (f.kind === 'billing' || /\$\d/.test(f.value)) && !(says.includes('price') && /^price/i.test(f.key))) : [];
  const card = {
    ...said,
    rows: [...(said.rows || []).filter((row) => row && row.value != null), ...money.map(asRow)],
    lines: tidy([...(said.lines || []), ...rest.lines, ...(words ? uncovered(contract, toolName) : [])]),
    warnings: tidy([...(said.warnings || []), ...rest.warnings]),
  };
  if (!said.who && saysMore(contract, card, toolName)) card.more = true;
  return Object.fromEntries(Object.entries(card).filter(([, value]) => value != null && value !== false && !(Array.isArray(value) && !value.length)));
}

module.exports = { plainCard, LEAD_STAGE };
