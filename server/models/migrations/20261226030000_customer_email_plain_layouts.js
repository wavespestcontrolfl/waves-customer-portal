'use strict';

/**
 * Customer email wording and order (owner 2026-12-25): each fact once, the action before the background, one sign-off.
 * Two parts. LAYOUTS replaces a whole template, only while its live version is still the wording this repo published
 * (matched by fingerprint). sweepBlocks applies the shared words (greeting, sign-off, spelling) to every other
 * transactional template, including one the office has edited, and leaves the rest of its text alone.
 * down() puts back each version this migration replaced, unless someone has published over it since.
 */
const crypto = require('node:crypto');

const MARKER = 'migration:20261226030000';
const YARD_KEY = 'estimate.yard_finding_delivery';
// A letter signed by the owner, and the newsletter, keep their own words.
const UNTOUCHED = new Set(['billing.rate_review_notice', 'marketing.newsletter_issue']);

const SIGN_OFF = 'Thank you,\nThe Waves Team';
const p = (content) => ({ type: 'paragraph', content });
const h = (content) => ({ type: 'heading', content });
const note = (content) => ({ type: 'small_note', content });
const callout = (content) => ({ type: 'callout', content });
const button = (label, url_variable) => ({ type: 'cta', label, url_variable });
const link = (label, url_variable, url) => ({ type: 'cta', variant: 'link', label, url_variable: url_variable || '', ...(url ? { url } : {}) });
const rows = (pairs) => pairs.map(([label, value]) => ({ label, value }));
const table = (...pairs) => ({ type: 'details', rows: rows(pairs) });
// Label over text; a row whose text is empty prints nothing, label included.
const labeled = (...pairs) => ({ type: 'details', variant: 'faq', rows: rows(pairs) });
const sign = { type: 'signature', content: SIGN_OFF };

const HI = p('Hi {{first_name}},');
const ASK = note('Questions? Reply to this email.');
const ASK_OR_CALL = note('Questions? Reply to this email or call {{company_phone}}.');

const DAY_AND_DATE = ['Date', '{{appointment_day}}, {{appointment_date}}'];
const PROPERTY = ['Property', '{{property_label}}'];
const START = ['Scheduled start', '{{appointment_time}}'];
const WINDOW = 'Your technician will arrive within a two-hour window of the scheduled start.';
const DAY_BEFORE = p('We will send your arrival window the day before.');
const RESCHEDULE = button('Reschedule appointment', 'reschedule_url');
const VIEW_VISIT = button('View appointment', 'customer_portal_url');
const CARD_HOLD = callout('{{card_hold_policy_note}}');

const APPOINTMENTS = {
  'appointment.confirmation': { blocks: [HI, p('Your {{service_type}} visit is confirmed.'), table(['Day', '{{appointment_day}}'], ['Date', '{{appointment_date}}'], START, PROPERTY), p(WINDOW), RESCHEDULE, VIEW_VISIT, ASK, sign] },
  'appointment.confirmation_day': { blocks: [HI, p('Your {{service_type}} visit is booked.'), table(DAY_AND_DATE, PROPERTY), DAY_BEFORE, VIEW_VISIT, note('Need a different day or a set time? Reply to this email.'), sign] },
  'appointment.reminder_24h': { blocks: [HI, p('Your {{service_type}} visit is tomorrow.'), table(['Date', '{{appointment_date}}'], START, PROPERTY, ['Technician', '{{technician_name}}']), p(`${WINDOW} We will send a live tracking link when your technician is on the way.`), CARD_HOLD, callout('{{lawn_prep_line}}'), RESCHEDULE, VIEW_VISIT, ASK, sign] },
  'appointment.reminder_72h': { blocks: [HI, p('Your {{service_type}} visit is coming up.'), table(['Day', '{{appointment_day}}'], ['Date', '{{appointment_date}}'], START, PROPERTY), p(WINDOW), CARD_HOLD, RESCHEDULE, VIEW_VISIT, ASK, sign] },
  'appointment.reminder_72h_day': { blocks: [HI, p('Your {{service_type}} visit is coming up.'), table(DAY_AND_DATE, PROPERTY), DAY_BEFORE, CARD_HOLD, VIEW_VISIT, note('Need a different day or a set time? Reply to this email, or sign in to your customer portal.'), sign] },
  'appointment.rescheduled': { blocks: [HI, p('Your {{service_type}} visit has a new time.'), table(DAY_AND_DATE, ['Arrival', '{{arrival_window}}'], PROPERTY), VIEW_VISIT, note('Need a different time? Reply to this email or call {{company_phone}}.'), sign] },
  'appointment.rescheduled_day': { blocks: [HI, p('Your {{service_type}} visit has a new day.'), table(DAY_AND_DATE, PROPERTY), DAY_BEFORE, VIEW_VISIT, note('Need a different day or a set time? Reply to this email or call {{company_phone}}.'), sign] },
  'appointment.cancelled': { subject: 'Your Waves appointment is canceled', preview: 'Your Waves service appointment is canceled.', blocks: [HI, p('Your {{service_type}} visit is canceled.'), table(DAY_AND_DATE, PROPERTY), button('View your visits', 'customer_portal_url'), note('Want a new time? Reply to this email or call {{company_phone}}.'), sign] },
};

const LATE_ROWS = table(['Invoice', '{{invoice_number}}'], ['Amount due', '{{amount_due}}'], ['Due date', '{{due_date}}']);
const PAY = button('Pay invoice', 'pay_url');
const PAY_ALL = button('Pay all invoices', 'pay_url');
const PAUSE = p('Future service may be paused until the past-due balance is resolved.');
const PAUSE_NO_REPLY = p('If payment is not received or we do not hear from you, future service may be paused until the balance is resolved.');
const PAUSE_AND_COLLECT = p('If we do not hear from you, future service may be paused and the balance may be sent to collections.');
const ALREADY_PAID = note('Already paid? No further action is needed.');
const OPTIONS = note('We can help with questions, a payment you already made, or payment options.');

const late = (opening, after) => ({ blocks: [HI, p(opening), LATE_ROWS, PAY, after, ASK_OR_CALL, sign] });
const followup = (state, ask, after) => ({ blocks: [HI, p(`Your invoice for {{invoice_title}}{{service_date_clause}} ${state} ${ask}`), LATE_ROWS, PAY, after, ASK, sign] });
const combined = (ask, after) => (prior) => ({
  blocks: [HI, p(`You have {{invoice_count}} open invoices totaling {{total_due}}. ${ask}`), ...prior.filter((b) => b.type === 'details'), PAY_ALL, after, ASK, sign],
});

const BILLS = {
  billing_late_payment_7_day: late('This is a reminder that your invoice is 7 days past due.', ALREADY_PAID),
  billing_late_payment_14_day: late('Your invoice is 14 days overdue. Please pay it as soon as possible, or reply if something needs review.', OPTIONS),
  billing_late_payment_30_day: late('Your invoice is 30 days overdue. Please pay it or contact us to keep your account in good standing.', PAUSE),
  billing_late_payment_60_day: late('Your invoice is 60 days overdue. Please pay today, or reply to work out a payment plan.', PAUSE),
  billing_late_payment_90_day: late('This is the final notice. Your invoice is 90 days overdue. Please pay today, or contact us right away if this notice was sent in error.', p('If we don’t receive payment or hear from you, this balance may be sent to collections.')),
  'invoice.followup_3_day': followup('is still open.', 'You can pay it online.', ALREADY_PAID),
  'invoice.followup_7_day': followup('is still open.', 'You can pay it online.', ALREADY_PAID),
  'invoice.followup_14_day': followup('is still open.', 'Please pay it, or reply if something needs review.', OPTIONS),
  'invoice.followup_30_day': followup('is still unpaid.', 'Please pay now, or reply to discuss payment options.', PAUSE_NO_REPLY),
  'invoice.followup_60_day': followup('is still unpaid.', 'Please pay today, or reply to work out a payment plan.', PAUSE_NO_REPLY),
  'invoice.followup_90_day': followup('is still unpaid, and this is our final notice.', 'Please pay today, or reply to work out a plan.', PAUSE_AND_COLLECT),
  'invoice.followup_combined_3_day': combined('You can pay them all online.', note('If something looks off, reply to this email.')),
  'invoice.followup_combined_10_day': combined('You can pay them all online.', ALREADY_PAID),
  'invoice.followup_combined_17_day': combined('Please pay them, or reply if something needs review.', note('We can help with questions, receipt matching, or payment options.')),
  'invoice.followup_combined_30_day': combined('Please pay now, or reply to discuss payment options.', PAUSE_NO_REPLY),
  'invoice.followup_combined_60_day': combined('Please pay today, or reply to work out a payment plan.', PAUSE_NO_REPLY),
  'invoice.followup_combined_90_day': combined('This is our final notice. Please pay today, or reply to work out a plan.', PAUSE_AND_COLLECT),
  'invoice.sent': {
    preview: '{{amount_due}} due. Invoice {{invoice_number}}.',
    blocks: [
      p('Hi {{first_name}}, your invoice is ready.'),
      table(['Amount due', '{{amount_due}}'], ['Due date', '{{due_date}}'], ['Invoice', '{{invoice_number}}'], ['Service', '{{service_label}}'], ['Service date', '{{service_date}}'], ['Property', '{{property_full_address}}'], ['Payment method on file', '{{payment_method}}']),
      button('View and pay invoice', 'invoice_url'),
      labeled(['Note from your visit', '{{invoice_summary}}']),
      p('{{invoice_message}}'),
      note('{{attachment_note}} If you already paid, no action is needed. Questions? Reply to this email.'),
      sign,
    ],
  },
};

const PLAN_ROWS = [['Plan', '{{plan_name}}'], ['Effective date', '{{plan_effective_date}}'], ['Rate', '{{plan_rate}}'], ['Billing', '{{plan_billing}}'], ['Included services', '{{plan_services}}']];
// Empty without a plan, so the whole section drops.
const PLAN = [h('{{plan_heading}}'), table(...PLAN_ROWS)];
const ACCEPTED = labeled(['What you accepted', '{{acceptance_note}}']);
const MY_ACCOUNT = button('View my account', 'customer_portal_url');
const WELCOME = {
  preview: 'Your {{service_type}} plan is confirmed.',
  blocks: [
    p('Hi {{first_name}}, your {{service_type}} plan is confirmed.'),
    p('{{appointment_line}}'),
    table(['Property', '{{property_address}}']),
    ...PLAN,
    MY_ACCOUNT,
    h('Before your first visit'),
    p('We will send a confirmation with your arrival window, a reminder the day before, and a live tracking link when your technician is on the way. For most exterior services, you don’t need to be home.'),
    p('[Get the Waves app](https://www.wavespestcontrol.com/app/) and sign in with the mobile number on your account, then enter your texted code. [Sign-in guide](https://www.wavespestcontrol.com/pest-control/waves-app-guide/?utm_source=estimate_accepted&utm_medium=email&utm_campaign=app_onboarding#start-here-sign-in)'),
    h('After every visit'),
    p('You’ll get a report by email and in your portal: what we treated, what we found, and photos.'),
    ACCEPTED,
    ASK_OR_CALL,
    sign,
  ],
};
const CUSTOMERS = {
  'estimate.accepted_signup': WELCOME,
  'estimate.accepted_onboarding': WELCOME,
  'estimate.accepted_additional_property': { blocks: [p('Hi {{first_name}}, your {{service_type}} is confirmed at {{property_address}}.'), p('{{appointment_line}}'), ...PLAN, MY_ACCOUNT, ACCEPTED, ASK_OR_CALL, sign] },
  'membership.started': {
    blocks: [
      p('Hi {{first_name}}, your {{membership_name}} plan is active.'),
      table(['Effective date', '{{effective_date}}'], ['Rate', '{{monthly_rate}}'], ['Billing', '{{billing_cadence}}'], ['Included services', '{{included_services}}']),
      p('In your customer portal you can:'),
      { type: 'list', items: ['See and reschedule visits', 'Pay invoices and turn on Auto Pay', 'Request a re-service or add a service', 'Add someone to your appointment texts', 'Find service reports and agreements', 'Refer friends and earn $25'] },
      button('Open customer portal', 'customer_portal_url'),
      note('Questions about what is included? Reply to this email.'),
      sign,
    ],
  },
  review_request_email: { blocks: [p('Hi {{first_name}}, thank you for choosing Waves.'), p('{{intro_paragraph}}'), button('Leave a Google review', 'review_url'), sign] },
  [YARD_KEY]: { blocks: [HI, p('During your visit {{visit_day_phrase}}, our technician noticed {{yard_finding_summary}}. Here is an estimate for it.'), p('{{yard_finding_photo_note}}'), table(['Service', '{{service_summary}}'], ['Property', '{{property_address}}']), button('View estimate', 'estimate_url'), p('{{next_step_summary}}'), note('{{estimate_pdf_note}}'), ASK, sign] },
};

const RAIN = ['Rain at your home last week', '{{rain_last_week}}"'];
const TARGET = ['Weekly target for your {{grass_label}}', '{{target_inches}}"'];
const WATER = table(RAIN, ['Your weekly irrigation setting', '{{irrigation_inches}}"'], ['Total water your lawn received', '{{total_inches}}"'], TARGET);
const MOWING = [p('{{mowing_ask}}'), link('Add my mowing days', 'mowing_ask_url')];
const UPDATE = button('Update my irrigation info', 'customer_portal_url');
const FORECAST = p('{{forecast_line}}');
const WATER_GUIDE = '[Overwatering vs. underwatering](https://www.wavespestcontrol.com/lawn-care/overwatering-lawn-vs-underwatering/)';
const TIMER_GUIDE = '[Find your sprinkler timer and its guide](https://www.wavespestcontrol.com/sprinkler-timers/)';
const guide = (line) => [h('This week’s guide'), p(line)];
const OPT_OUT = '{{rain_source_note}} To stop these emails, reply and we will turn them off.';
const waterFoot = (basis) => [note('{{restriction_footer_note}}'), note(`${basis} ${OPT_OUT}`), sign];
const FROM_SCHEDULE = waterFoot('Based on the schedule in your portal, weather near your home and University of Florida turf guidance.');
const FROM_WEATHER = waterFoot('Based on weather near your home and University of Florida turf guidance.');
const RAIN_VERDICT = [
  p('{{verdict_callout}}'),
  p('{{rain_sentence}} This time of year your {{grass_label}} needs about {{target_inches}}" of water a week, rain and watering together.'),
];
const WE_CAN_TELL = 'We can tell you each week to water more, less, or the same.';

const WATERING = {
  'irrigation.weekly_on_track': { blocks: [h('No watering changes this week, {{first_name}}'), p('Keep your current sprinkler schedule.'), WATER, FORECAST, UPDATE, ...MOWING, ...guide(WATER_GUIDE), ...FROM_SCHEDULE] },
  'irrigation.weekly_add_water': { blocks: [h('Add a little water this week, {{first_name}}'), p('Add a few minutes per zone on your watering days. Longer runs reach the roots better than short ones. Water in the early morning, because evening watering invites fungus.'), WATER, p('{{summary_line}}'), FORECAST, UPDATE, ...MOWING, ...guide(WATER_GUIDE), ...FROM_SCHEDULE] },
  'irrigation.weekly_cut_back': { blocks: [h('Skip a watering day this week, {{first_name}}'), p('Your lawn got about {{difference_inches}}" more water than it needs. Don’t shorten the runs on your other days, because longer runs reach the roots better. Overwatering is a common cause of fungus, mushrooms and weeds.'), WATER, FORECAST, UPDATE, ...MOWING, ...guide(WATER_GUIDE), ...FROM_SCHEDULE] },
  'irrigation.weekly_plan': { blocks: [h('{{plan_heading}}'), p('{{week_plan}}'), p('{{plan_note}}'), table(RAIN, ['Your weekly irrigation setting', '{{irrigation_inches}}'], ['Total water your lawn received', '{{total_inches}}'], TARGET), p('{{summary_line}}'), FORECAST, note('{{restriction_note}}'), UPDATE, ...MOWING, ...guide(WATER_GUIDE), ...FROM_SCHEDULE.slice(1)] },
  'irrigation.weekly_confirm_schedule': { blocks: [h('Is your watering schedule still right, {{first_name}}?'), table(RAIN, ['Watering schedule on file', '{{schedule_inches}}"'], ['Total water your lawn received', '{{total_inches}}"'], TARGET), p('{{schedule_note}}'), p('{{summary_line}}'), FORECAST, button('Confirm my watering schedule', 'customer_portal_url'), ...MOWING, ...guide(TIMER_GUIDE), ...FROM_WEATHER] },
  'irrigation.weekly_rain_report': { blocks: [h('Your lawn’s water last week, {{first_name}}'), ...RAIN_VERDICT, FORECAST, ...MOWING, ...guide(WATER_GUIDE), ...FROM_WEATHER] },
  'irrigation.weekly_setup_schedule': { blocks: [h('Your lawn’s water last week, {{first_name}}'), ...RAIN_VERDICT, FORECAST, p(WE_CAN_TELL), callout('{{schedule_ask}}'), p('Easier by email? Reply with the details above and we will enter them for you.'), p('Not sure how much your sprinklers put down? Set a few empty tuna cans in one zone, run it for 15 minutes, and measure the water in the cans with a ruler. Reply with that number and how long you run each zone.'), ...MOWING, ...guide(WATER_GUIDE), ...FROM_WEATHER] },
  'irrigation.weekly_setup_system': { blocks: [h('Your lawn’s water last week, {{first_name}}'), ...RAIN_VERDICT, FORECAST, p(`${WE_CAN_TELL} We just need to know how you water. With sprinklers, that is your head type (spray or rotor), your watering days and minutes per zone, or your weekly inches if you know them.`), p('Water by hand, have no sprinklers, or rather do this by email? Reply and tell us how you water, and we will set it up for you.'), ...MOWING, ...guide(WATER_GUIDE), ...FROM_WEATHER] },
};

const AT = table(['Property', '{{property_full_address}}']);
const HOOK = p('{{category_hook}}');
const QUESTION = p('{{category_question}}');
const VIEW_ESTIMATE = button('View my estimate', 'estimate_url');
const ACCEPT_ESTIMATE = button('Accept my estimate', 'estimate_accept_url');
const COVERS = [h('What your plan covers'), { type: 'list', items: ['{{category_included}}', 'A report after every visit with treated areas, products and photos.'] }];
const HOW = [h('How it works'), p('{{category_process}}')];
const FAQ = [h('Common questions'), labeled(['When can I start?', '{{faq_start}}'], ['Am I locked in?', '{{faq_terms}}'], ['What if I see activity between visits?', '{{faq_between_visits}}'], ['Can the price change?', '{{faq_price}}'])];
const BENEFIT = p('{{category_benefit}}');
const ESTIMATE_FOOT = [link('Products and safety', '', 'https://www.wavespestcontrol.com/products-and-safety'), note('{{estimate_pdf_note}}'), ASK_OR_CALL, sign];
const LOOK_FIRST = link('Have us look first: book a Waves Assessment', 'consultation_url');
const MORE_TIME = p('Need more time? Reply and we will extend it.');
const EXPIRES = 'Hi {{first_name}}, your {{service_label}} estimate expires on {{expires_date}}.';

const ESTIMATES = {
  'estimate.engage_unopened': { subject: 'Your {{service_label}} estimate is ready', preview: 'See your price and what is included.', blocks: [p('Hi {{first_name}}, your {{service_label}} estimate is ready.'), AT, HOOK, VIEW_ESTIMATE, ...COVERS, ...FAQ, BENEFIT, LOOK_FIRST, ...ESTIMATE_FOOT] },
  'estimate.engage_expiring_unseen': { subject: 'Your {{service_label}} estimate expires on {{expires_date}}', preview: 'See your price and what is included.', blocks: [p(EXPIRES), AT, HOOK, VIEW_ESTIMATE, MORE_TIME, ...COVERS, ...FAQ, BENEFIT, ...ESTIMATE_FOOT] },
  'estimate.engage_expiring': { subject: 'Your {{service_label}} estimate expires on {{expires_date}}', preview: 'Accept it online, or reply for more time.', blocks: [p(EXPIRES), AT, ACCEPT_ESTIMATE, MORE_TIME, link('Need a change?', 'estimate_not_ready_url'), ...COVERS, BENEFIT, ...ESTIMATE_FOOT] },
  'estimate.engage_gone_quiet': { preview: 'Reply to this email with any question.', blocks: [p('Hi {{first_name}}, do you have a question about your {{service_label}} estimate?'), AT, QUESTION, VIEW_ESTIMATE, link('Need a change or still deciding?', 'estimate_not_ready_url'), LOOK_FIRST, p('Chose someone else? Reply and let us know.'), ...COVERS, ...FAQ, BENEFIT, ...ESTIMATE_FOOT] },
  'estimate.engage_high_intent': { subject: 'Your {{service_label}} estimate is saved', preview: 'Accepting takes about a minute.', blocks: [p('Hi {{first_name}}, your {{service_label}} estimate is saved. Accepting it takes about a minute.'), AT, HOOK, ACCEPT_ESTIMATE, ...HOW, BENEFIT, ...ESTIMATE_FOOT] },
  'estimate.engage_return_after_dark': { subject: 'Your {{service_label}} estimate is saved', preview: 'The plan and price have not changed.', blocks: [p('Hi {{first_name}}, your {{service_label}} estimate is saved. The plan and price have not changed.'), AT, HOOK, ACCEPT_ESTIMATE, ...COVERS, BENEFIT, ...ESTIMATE_FOOT] },
  'estimate.engage_return_visit': { subject: 'Questions about your {{service_label}} estimate?', preview: 'Reply to this email with any question.', blocks: [p('Hi {{first_name}}, thank you for taking another look at your {{service_label}} estimate.'), AT, QUESTION, ACCEPT_ESTIMATE, ...HOW, BENEFIT, ...ESTIMATE_FOOT] },
};

const LAYOUTS = { ...APPOINTMENTS, ...BILLS, ...CUSTOMERS, ...WATERING, ...ESTIMATES };

// sha1 (first 12) of the live blocks each layout was written against.
const FINGERPRINTS = {
  'appointment.confirmation': '6c163194a63f',
  'appointment.confirmation_day': '3644f251ed3b',
  'appointment.reminder_24h': '0e50fd088010',
  'appointment.reminder_72h': '9f7501b3eca7',
  'appointment.reminder_72h_day': 'c3879573e514',
  'appointment.rescheduled': 'aa9838c2d0c0',
  'appointment.rescheduled_day': 'b44d8e4620bb',
  'appointment.cancelled': '16a0b49d6584',
  billing_late_payment_7_day: 'a0e857151294',
  billing_late_payment_14_day: 'db6fb5ea6600',
  billing_late_payment_30_day: '949afa721341',
  billing_late_payment_60_day: '2185d97a0fe6',
  billing_late_payment_90_day: 'bdb6a019d86f',
  'invoice.followup_3_day': '36b27dfdf79a',
  'invoice.followup_7_day': '249212340d23',
  'invoice.followup_14_day': '95b510253de4',
  'invoice.followup_30_day': '17a9babe1503',
  'invoice.followup_60_day': '460acb72f4b8',
  'invoice.followup_90_day': '050975aa9cb6',
  'invoice.followup_combined_3_day': '8d7d7edd7b90',
  'invoice.followup_combined_10_day': '1b475709a88d',
  'invoice.followup_combined_17_day': 'cfc2639a009c',
  'invoice.followup_combined_30_day': '4dc26bb3bee6',
  'invoice.followup_combined_60_day': '18ba4078f993',
  'invoice.followup_combined_90_day': 'd3cb6d924c37',
  'invoice.sent': '3e51c2ab9bbc',
  'estimate.accepted_signup': '3c8a4504749b',
  'estimate.accepted_onboarding': '3c8a4504749b',
  'estimate.accepted_additional_property': 'ab6d47bfd176',
  'membership.started': 'c008add5ba75',
  review_request_email: '5d77745e282b',
  'estimate.yard_finding_delivery': '239531e91e74',
  'irrigation.weekly_on_track': '5beebfddb443',
  'irrigation.weekly_add_water': '5f7048c87068',
  'irrigation.weekly_cut_back': '41a69694d517',
  'irrigation.weekly_plan': '3ef08be5f24b',
  'irrigation.weekly_confirm_schedule': 'a932143fdf13',
  'irrigation.weekly_rain_report': '799769bc54f7',
  'irrigation.weekly_setup_schedule': '09929eae38e1',
  'irrigation.weekly_setup_system': 'e20083c765d4',
  'estimate.engage_unopened': 'd8f74b1b7d1c',
  'estimate.engage_expiring_unseen': '21346d15f4d0',
  'estimate.engage_expiring': '5df5744d7f7b',
  'estimate.engage_gone_quiet': '28a72c9f648a',
  'estimate.engage_high_intent': '54fe74e7a8fb',
  'estimate.engage_return_after_dark': '010ccfda8baa',
  'estimate.engage_return_visit': '6dbc6788e375',
};

// The same for [subject, preview], where a layout changes either: an edited line stays even when the blocks are ours.
const LINE_FINGERPRINTS = {
  'appointment.cancelled': 'f0f0a7a875b4',
  'invoice.sent': '2bc2e2109ff6',
  'estimate.accepted_signup': 'e98c2a7fbf98',
  'estimate.accepted_onboarding': 'e98c2a7fbf98',
  'estimate.engage_unopened': 'efbfabc79c8c',
  'estimate.engage_expiring_unseen': '5678b198c494',
  'estimate.engage_expiring': 'd2a7ab479d20',
  'estimate.engage_gone_quiet': '1c085b2472df',
  'estimate.engage_high_intent': '80dc7a3662d8',
  'estimate.engage_return_after_dark': '1140e712f495',
  'estimate.engage_return_visit': 'd384083820cc',
};

const parse = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
const list = (value) => { const parsed = parse(value); return Array.isArray(parsed) ? parsed : []; };
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
};
const fingerprint = (blocks) => crypto.createHash('sha1').update(JSON.stringify(canonical(blocks))).digest('hex').slice(0, 12);

const WORDS = [
  [/^(?:Hello|Hey) (?=\{\{)/, 'Hi '],
  [/ Reply and ask — a real person answers\./g, ' Reply with your question.'],
  [/(?: — a|\. A) real person answers\./g, '.'],
  [/ — it goes straight to our local team\. No call center, no ticket queue\./g, '.'],
  [/\b([Cc])ancelled\b/g, '$1anceled'],
  [/(?<![\w{])[Aa]uto-?pay\b(?![\w}])/g, 'Auto Pay'],
  [/\s*\p{Extended_Pictographic}\uFE0F?/gu, ''],
];
const words = (text) => (typeof text === 'string' ? WORDS.reduce((out, [from, to]) => out.replace(from, to), text) : text);

function sweepSignature(content) {
  const tech = /\{\{tech_first_name\}\}/.test(content || '');
  return tech ? 'Thank you,\n{{tech_first_name}}, The Waves Team' : SIGN_OFF;
}

function sweepBlock(block) {
  if (block.type === 'signature') return { ...block, content: sweepSignature(block.content) };
  const next = { ...block };
  if (block.content) next.content = words(block.content);
  if (block.label) next.label = words(block.label);
  if (Array.isArray(block.items)) next.items = block.items.map(words);
  if (Array.isArray(block.rows)) next.rows = block.rows.map((row) => ({ ...row, label: words(row.label), value: words(row.value) }));
  return next;
}

/** Shared words on every block. The sign-off closes the email; a prep guide's order is also its web page, so it stays. */
function sweepBlocks(blocks, templateKey = '') {
  const swept = blocks.map(sweepBlock);
  if (templateKey.startsWith('prep.')) return swept;
  return [...swept.filter((b) => b.type !== 'signature'), ...swept.filter((b) => b.type === 'signature')];
}

/** The next version of one template: its new layout when the live wording is ours, else the shared words only. */
function nextVersion(templateKey, prior) {
  const blocks = list(prior.blocks);
  const layout = FINGERPRINTS[templateKey] === fingerprint(blocks) ? LAYOUTS[templateKey] : null;
  const made = typeof layout === 'function' ? layout(blocks) : layout;
  const lines = LINE_FINGERPRINTS[templateKey] === fingerprint([prior.subject, prior.preview_text]) ? made : null;
  return {
    subject: lines?.subject || words(prior.subject),
    preview_text: lines?.preview || words(prior.preview_text),
    blocks: made?.blocks || sweepBlocks(blocks, templateKey),
    laidOut: Boolean(made),
  };
}

const VARIABLE = /\{\{\s*([\w.]+)\s*\}\}/g;
function referencedIn(version) {
  const text = JSON.stringify([version.subject, version.preview_text, version.blocks]);
  const names = new Set([...text.matchAll(VARIABLE)].map((m) => m[1]));
  for (const block of version.blocks) if (block.url_variable) names.add(block.url_variable);
  return names;
}

const unchanged = (prior, next) => prior.subject === next.subject && prior.preview_text === next.preview_text
  && fingerprint(list(prior.blocks)) === fingerprint(next.blocks);

// The yard-finding quote reads as a note from the visit, not a newsletter. It stays a marketing send with its
// unsubscribe link; only the wrapper changes (the referral.invite pin).
const PINNED_WRAPPER = 'service_pinned_v1';

async function publish(knex, template, prior, next) {
  const required = list(template.required_variables);
  const used = referencedIn(next);
  const released = next.laidOut ? required.filter((name) => !used.has(name)) : [];
  const latest = await knex('email_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc').first();
  const now = new Date();
  const [version] = await knex('email_template_versions').insert({
    template_id: template.id,
    version_number: (latest?.version_number || 0) + 1,
    status: 'active',
    subject: next.subject,
    preview_text: next.preview_text,
    blocks: JSON.stringify(next.blocks),
    text_body: prior.text_body ?? null,
    validation_snapshot: JSON.stringify({
      ok: true, source: MARKER, prior_version_id: prior.id, supersedes_version: prior.version_number, released_variables: released, prior_wrapper: template.layout_wrapper_id ?? null,
      referenced_variables: [...used].sort(), disallowed_variables: [], missing_required_in_template: [],
    }),
    published_at: now,
  }).returning('*');
  await knex('email_template_versions').where({ id: prior.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({
    active_version_id: version.id,
    ...(released.length ? { required_variables: JSON.stringify(required.filter((name) => used.has(name))), optional_variables: JSON.stringify([...new Set([...list(template.optional_variables), ...released])]) } : {}),
    ...(template.template_key === YARD_KEY ? { layout_wrapper_id: PINNED_WRAPPER } : {}),
    last_published_at: now,
    updated_at: now,
  });
}

async function restore(knex, template, current) {
  const snapshot = parse(current?.validation_snapshot);
  if (snapshot?.source !== MARKER || !snapshot.prior_version_id) return;
  const now = new Date();
  const released = list(snapshot.released_variables);
  await knex('email_template_versions').where({ id: snapshot.prior_version_id }).update({ status: 'active', updated_at: now });
  await knex('email_template_versions').where({ id: current.id }).update({ status: 'archived', updated_at: now });
  await knex('email_templates').where({ id: template.id }).update({
    active_version_id: snapshot.prior_version_id,
    ...(released.length ? { required_variables: JSON.stringify([...list(template.required_variables), ...released]), optional_variables: JSON.stringify(list(template.optional_variables).filter((name) => !released.includes(name))) } : {}),
    ...(template.template_key === YARD_KEY ? { layout_wrapper_id: snapshot.prior_wrapper } : {}),
    updated_at: now,
  });
}

/** Each live transactional template, locked, with its active version. */
async function eachTemplate(knex, visit) {
  if (!(await knex.schema.hasTable('email_templates')) || !(await knex.schema.hasTable('email_template_versions'))) return;
  const templates = await knex('email_templates').whereNotNull('active_version_id').orderBy('template_key').forUpdate().select('*');
  for (const template of templates.filter((t) => !UNTOUCHED.has(t.template_key))) {
    const version = await knex('email_template_versions').where({ id: template.active_version_id }).first();
    if (version) await visit(template, version);
  }
}

// The timed series emails store whole HTML and text bodies, so they take exact swaps, reversed by down().
const SERIES_SWAPS = [
  ['html_body', '<p>— The Waves Team</p>', '<p>Thank you,<br>The Waves Team</p>'],
  ['text_body', '\n\n— The Waves Team', '\n\nThank you,\nThe Waves Team'],
  ['html_body', 'Just reply to this email and a real person answers.', 'Just reply to this email.'],
  ['text_body', 'Just reply to this email and a real person answers.', 'Just reply to this email.'],
];
async function swapSeries(knex, swaps) {
  if (!(await knex.schema.hasTable('automation_steps'))) return;
  for (const [column, from, to] of swaps) {
    await knex('automation_steps').whereRaw('strpos(??, ?) > 0', [column, from]).update({ [column]: knex.raw('replace(??, ?, ?)', [column, from, to]) });
  }
}

exports.up = async function up(knex) {
  await swapSeries(knex, SERIES_SWAPS);
  await eachTemplate(knex, async (template, prior) => {
    const next = nextVersion(template.template_key, prior);
    if (LAYOUTS[template.template_key] && !next.laidOut) console.warn(`[${MARKER}] ${template.template_key} was edited; only the shared words changed`);
    if (!unchanged(prior, next)) await publish(knex, template, prior, next);
  });
};

exports.down = async function down(knex) {
  await swapSeries(knex, SERIES_SWAPS.map(([column, from, to]) => [column, to, from]));
  await eachTemplate(knex, (template, current) => restore(knex, template, current));
};

exports._copy = { MARKER, LAYOUTS, FINGERPRINTS, LINE_FINGERPRINTS, fingerprint, sweepBlocks, nextVersion, words };
