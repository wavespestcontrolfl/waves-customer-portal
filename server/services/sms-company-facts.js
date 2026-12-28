'use strict';
// Owner-approved company facts for the texting agent (owner rulings
// 2026-09-29/30; service knowledge added 2026-10-03; aftercare added 2026-10-09; answer-book rulings 2026-10-22). Rendered as one COMPANY FACTS section in the per-draft
// facts block by sms-shadow-drafter.buildFactsBlock, ONLY while
// GATE_SMS_REAL_ANSWERS is on (gate off: the facts block is byte-identical
// to before). Because the verifier grounds a draft against that same block,
// a reply that restates one of these lines is grounded by construction.
//
// Wording notes: no line may trip the drafter's own compliance screens
// (hasBannedCustomerCopy: "safe" claims, fixed dry/re-entry times, EPA) —
// sms-company-facts.test.js asserts that for every line, so an edit that
// would make a plain restatement unpublishable fails in CI.

const { WAVES_BRAND_NAME, WAVES_ADDRESS_LINE } = require('../constants/business');

const COMPANY_FACTS_HEADER = 'COMPANY FACTS (owner-approved; state these plainly):';

// The holidays the closed-days line (COMPANY_FACTS[6]) names, as scheduling/holidays.js keys (owner 2026-11-24). The line is static on
// purpose: the voice agent renders this section when its module loads and the sealed exam pins the render by hash, so it cannot follow
// the editable `schedule_holiday_closures` setting. PUT /admin/schedule/blackout-dates/holidays raises one admin alert when a saved
// closed set differs from this list, and sms-company-facts.test.js checks that the line names exactly these.
const FACT_CLOSED_HOLIDAY_KEYS = Object.freeze(['new_years_day', 'memorial_day', 'independence_day', 'labor_day', 'thanksgiving', 'christmas']);
/**
 * True when Settings still says what the closed-days line says: the closed holidays are exactly the six AND no weekday is a weekly
 * day off. The line says "We work Sundays and all other holidays", and any weekly day off closes holidays that fall on it (a Friday
 * off closes Good Friday and Black Friday), so ANY weekly day off is a mismatch. `weeklyDaysOff`: any iterable of 0 to 6. Pure.
 */
function factsLineMatchesSettings({ closedHolidays, weeklyDaysOff } = {}) {
  return closedHolidaysMatchFactsLine(closedHolidays) && new Set(weeklyDaysOff || []).size === 0;
}
/** True when `closedKeys` (any iterable of holiday keys) is exactly the set the facts line names. Pure. */
function closedHolidaysMatchFactsLine(closedKeys) {
  const closed = new Set(closedKeys || []);
  return closed.size === FACT_CLOSED_HOLIDAY_KEYS.length && FACT_CLOSED_HOLIDAY_KEYS.every((key) => closed.has(key));
}

const COMPANY_FACTS = Object.freeze([
  'On a residential general pest plan that includes inside service (not mosquito service), the first visit includes an inside spray. After that, the inside is up to the customer: we treat it whenever they ask. A customer who chose exterior-only service can ask the office to add inside service back. Commercial accounts follow their sold service scope.',
  'The customer does not need to be home for the exterior treatment. For the inside spray, someone needs to be home, or the customer leaves us access.',
  'Regular pest visits include the lanai and the pool cage.',
  'Wasps, mud daubers and hornet nests on the house are included on regular pest visits.',
  'We treat honeybees. Offer the soonest available time.',
  'Wildlife: we do rodent trapping only. Snakes, raccoons, squirrels and other wildlife are referred to a wildlife company.',
  // Owner 2026-11-24: Waves is closed on the Big 6 holidays (scheduling/holidays.js keys new_years_day,
  // memorial_day, independence_day, labor_day, thanksgiving, christmas); every other day works.
  // Owner 2026-12-15 ("actual only"): Waves closes on the holiday's actual calendar date only, never an observed weekday.
  'We are closed on New Year\'s Day, Memorial Day, the 4th of July, Labor Day, Thanksgiving and Christmas. We close on the actual holiday date only, not on an observed weekday when a holiday falls on a weekend. We work Sundays and all other holidays. For a given date, the open times we offer are the final word.',
  'Rain: a treatment needs to dry and bond to surfaces; after that it holds up to weather.',
  'Lawn program: fertilizer, weed control and insect control only. No mowing. Treatments follow a seasonal rotation. Never name product brands.',
  'Watering advice you may give: follow the county\'s watering days, water early in the morning, and water deeply and less often.',
  `Paying: the technician can take a card, check or cash at the visit. Customers can also pay by the card or bank account on file, or by check or cash through the office. Checks are mailed to ${WAVES_BRAND_NAME}, ${WAVES_ADDRESS_LINE}.`,
  // Service knowledge (owner-approved 2026-10-03; each line restates an earlier ruling).
  // Scoped to what holds for EVERY customer the line could reach (Codex #5723 r1): the
  // home German roach cleanout is two visits too (owner 2026-12-26); pay-after-first-visit is the
  // recurring card rail only (invoice / commercial / one-time differ); 6x lawn plans
  // still exist for older customers; only qualifying services count toward a tier.
  'A standalone cockroach treatment for a home (one that is not part of a recurring plan) is two visits for one price, German roaches included. The second visit is included.',
  // Two termite lines the owner also approved are NOT here yet (Codex #5723 r3): the
  // member's free annual termite inspection is not bookable (termite_inspection is
  // inactive in the catalog, 20260928190000) and "free inspection" trips the
  // re-service guard; and a pre-slab treatment includes a basic one-year warranty,
  // so "a warranty is a separate purchase" would deny an included benefit.
  'There is no deposit. New recurring customers who pay by card save the card when they book and are charged after the first visit.',
  'New residential lawn plans run 9 or 12 applications a year.',
  'Arrival windows are two hours and start on the hour.',
  'WaveGuard tiers (Bronze, Silver, Gold, Platinum) depend on how many qualifying recurring services a customer has.',
  // Aftercare and common pest answers (owner delegated the wording 2026-10-09, text agent
  // fix plan). Each line restates guidance the repo already carries, never a new claim
  // (Codex #6197 r2): recap-visit-context LINE_EXPECTATIONS.pest (some activity for up to two
  // weeks, pest only), the species catalog (drain fly traits and its fungus-gnat look-alike)
  // and the lawn guide (chinch treatment only after the technician confirms it). Each holds
  // for every customer it can reach and promises no visit: a return visit is the FREE
  // RE-SERVICE fact's job, never a COMPANY FACTS line.
  // NOT here: cleaning after a treatment. The prep guides tie it to dry surfaces and to the
  // treatment type, which a static line cannot carry; the agent hands that question off.
  'After a pest treatment it is normal to see some activity for up to two weeks as the treatment flushes pests out, and it fades as the products keep working. This is true of pest treatments only, not of other services. If it has not slowed down after two weeks, tell us.',
  'Drain flies are small, fuzzy, moth-shaped flies that rest on walls near sinks, tubs and showers. Their larvae live in the film inside the drain: scrubbing the drain and an enzyme drain cleaner fix that, a spray does not. Small flies hovering around houseplants are usually fungus gnats, a different insect. A photo tells them apart.',
  'On a lawn plan, insect control is part of the program. When a customer reports chinch bugs or other lawn insects, the technician checks at the next visit and treats where the technician confirms them and the product label allows.',
  // Owner rulings 2026-10-21/22 (Waves AI answer book). Plain customer wording, no prices, no
  // product brands. NOT here: the German roach cleanout re-treat after visit two (owner R1) - it promises a return visit, which is the
  // FREE RE-SERVICE fact's job (Codex #6447 r2: its restatements read as a re-service offer); the agent hands it to the office.
  // Also NOT here (Codex #6447 r3): when to mow (some lawn visit cards carry no mow timing). Paying (owner 2026-10-22 "add it"):
  // the technician takes card, check or cash at the visit, as the technician checkout does.
  // Scoped to what holds for every customer: no contract = residential; rodent checks past the first = the office (pre-2026-09-27
  // jobs keep them included); WDO report = after the signature, normally same day (a payment hold can delay it). Codex r4: the
  // inside line keeps the exterior-only exception; the refund line states the 90-day refund only (the cancel flow can still
  // refund later, so a cancel after 90 days goes to the office); products applied = the office (some reports carry no product rows).
  // Rain that washes off a treatment before it dries is deliberately NOT here:
  // the owner ruled it earns no free return visit, and a return visit is the FREE RE-SERVICE
  // fact's job, so no line promises one.
  'Rodent trapping includes the setup visit and at least one trap check. For more trap checks, the office confirms what the job includes.',
  'Residential pest and lawn plans have no long-term contract, and those customers can cancel any time. Termite plans and commercial accounts follow their signed agreement.',
  'A customer who prepays a year of pest or lawn service and cancels within 90 days gets a refund for the visits not yet done.',
  'We serve Manatee and Sarasota counties (as far north as Palmetto, Parrish and Duette; Riverview Boulevard in Bradenton is served) and Charlotte County except Punta Gorda. Existing customers in North Port and Rotonda West keep their visits, reschedules and re-service on our Friday southern route. For new addresses in Rotonda West (33947), Placida (33946), Cape Haze, Gulf Cove and far North Port, Friday route availability requires office confirmation. We do not serve Hillsborough County (including Riverview, Ruskin, Apollo Beach, Sun City Center, Wimauma and Gibsonton), Punta Gorda, DeSoto County, Tampa, St. Petersburg or Lee County.',
  'A WDO (termite) inspection report is emailed after the licensed inspector signs it, normally the same business day as the inspection. The office can check on a late report.',
  'We do not tent for termites. For drywood termites in wood we can reach, we treat the infested wood directly with spot treatment, a borate wood treatment or injected foam. When the activity is widespread or in wood we cannot reach, we refer the customer to a fumigation company.',
  'Product labels: the office can tell a customer which products were applied at a visit and can email a product label or Safety Data Sheet on request.',
  // Standing answers the owner approved (2026-11-23 "yes we do" and the ant-label answer; 2026-11-25 "all rec" for the tube line,
  // reworded 2026-12-18 "ok clean up" after Fable 5.2 + Codex review to drop the "fix the moisture problems" / "without spraying inside"
  // phrasing and state the proprietary-key and idle-tubes policy plainly), appended in this order, each with no dollar amount, fixed
  // dry time or "safe" claim. The sms-label-facts reply guard reads these lines too, so each one is worded to stay clear of its timing
  // patterns (a vague time word such as "overnight", "stay out").
  // NOT here, on purpose: (1) "we text you when the technician is on the way": the text does not go out on every visit (the customer's own
  // text switch, one text for several same-day visits); (2) "you can go in after an inside treatment" and the flea "keep people and pets
  // out" answer: they are re-entry claims, which only a LABEL FACTS sentence may make (the facts block carries no "keep people and pets"
  // text when no label is on file, sms-label-facts.test.js r18), so the texting agent hands those questions to the office.
  'Yes, we offer emergency service day or night.',
  'The ant products we use inside are labeled for indoor ant treatment, including kitchens and pantries.',
  'We don\'t service in-wall tube systems. On the common builder-installed system, only the installing company holds the key to the ports, and the tubes can sit unused. Our service doesn\'t rely on them: we treat the outside of the home and treat inside where needed.',
  // Owner rulings 2026-11-25 (texting AI fix, step 2: feed the facts staff know), appended in this order. Each line follows the company
  // facts bank's own text rules (company-facts-bank checkFactText: at most three sentences, no digit or number word, no product name, no
  // "safe" claim), which sms-company-facts.test.js runs over these lines. The width of the perimeter band is left out on purpose: a
  // number word is banned, so the line says "a band around the home" and no other line carries the width. NOT here: a return-visit offer
  // (a pest report before a visit moves that visit; the FREE RE-SERVICE fact owns return visits, so no line uses its words).
  'The perimeter treatment is applied as a band around the home.',
  'Lawn insect control is part of the lawn care plan, not the pest plan. The pest plan still treats the shrubs, ornamentals and bed areas around the home.',
  'When a customer on a recurring plan reports pests before their next scheduled visit, we can move that visit earlier, and the later visits in the plan move up with it.',
  'When rain forces a move and the customer is notified, we send our standard moved-visit text with the new day or a link to choose a day.',
  'New sod and plugs get the same watering instructions as any other lawn: follow the water district\'s watering days and times.',
  'For a wasp nest, we can explain how the nest is removed, and we suggest turning the outdoor lights off.',
  'We never tell a customer that ants may stay. The ant products we use are non-repellents: ants carry them back to the colony, so results build over time.',
  // Owner ruling 2026-12-15 ("fix both", Company Brain audit + Fable 5.2 review): remote estimates from property details and
  // satellite imagery are free; real-estate WDO termite inspections have a fee (split into two sentences and phrased without
  // "paid" so verbatim replies stay clear of the payment-status and free-re-service guards).
  'Estimates built from your property details and satellite imagery are free. Real-estate WDO termite inspections have a fee.',
  // Owner ruling 2026-12-15 ("ok make sure this bug is fixed", Fable 5.2 advised): manual ACH bank entry fallback on the payment
  // page (Stripe PaymentElement verification_method='automatic' with descriptor_code SM code or micro-deposit amounts; payment
  // begins only after verification). Follows checkFactText rules (<=3 sentences, <=400 chars, zero digits/number words).
  'Bank account (ACH) payments: if bank sign-in does not work on the payment page, choose Bank account, tap Enter bank details manually, enter your routing and account number, and press Pay. Stripe sends a small test deposit or small deposits in a few business days. Open Stripe\'s verification email to enter the SM code or amounts from your bank statement; payment starts only after that step.',
]);

// The fixed money policy lines (paying, ACH manual entry, prepay refund): the payment-status contract treats a verbatim copy of one of their
// sentences as policy, not an account status (payment-status-contract.withoutCompanyPolicyCopies). An explicit list, never
// "every line that mentions money" (Codex #6447 r9).
const MONEY_POLICY_FACT_PREFIXES = Object.freeze(['Paying:', 'Bank account (ACH) payments:', 'A customer who prepays']);
const moneyPolicyFacts = () => COMPANY_FACTS.filter((f) => MONEY_POLICY_FACT_PREFIXES.some((p) => f.startsWith(p)));

// Lines retired by a wording change, keyed by their index in COMPANY_FACTS (0 and 10: owner 2026-10-22;
// 22, the service area: owner 2026-11-23 held places until a second technician was hired, in two wordings (six places,
// then seven the same day); the blanket Charlotte County wording then ran 2026-11-24 to 2026-12-15 until owner 2026-12-15
// added the Friday southern-route availability check for new far-south leads while keeping existing North Port and Rotonda West
// customers on the Friday route;
// 6, holidays: owner 2026-11-24 closed Waves on six holidays (+ observed weekdays, ending "we work Sundays and holidays,
// same as any other day"), then owner 2026-12-15 ("actual only") removed observed-weekday closures. So the 2026-11-24
// observed-weekday wording is here and the original pre-2026-11-24 wording is in OLDER_RETIRED_COMPANY_FACT_LINES.
// A stored facts_block keeps the render it was drafted with, so the text each retired line had
// is kept here, verbatim, to rebuild those earlier renders (PRIOR_COMPANY_FACTS_RENDERS below).
const DEC_15_FRIDAY_ROUTE_LINE_22 = 'We serve Manatee and Sarasota counties and Charlotte County except Punta Gorda, plus Ruskin, Apollo Beach, Sun City Center, Wimauma, Gibsonton and Riverview. Existing customers in North Port and Rotonda West keep their visits, reschedules and re-service on our Friday southern route. For new addresses in Rotonda West (33947), Placida (33946), Cape Haze, Gulf Cove and far North Port, Friday route availability requires office confirmation. We do not serve Punta Gorda, DeSoto County, Tampa, St. Petersburg or Lee County.';
const SEVEN_PLACE_HOLD_LINE_22 = 'We serve Manatee and Sarasota counties, plus Englewood, Port Charlotte, Ruskin, Apollo Beach, Sun City Center, Wimauma, Gibsonton and Riverview. We are not taking new customers in Rotonda, Placida, Boca Grande, Babcock Ranch, Gulf Cove, Charlotte Harbor or Deep Creek yet; we plan to start there once we add a second technician. Existing customers there keep their visits, reschedules and re-service. We do not serve Punta Gorda, DeSoto County, Tampa, St. Petersburg or Lee County.';
const RETIRED_COMPANY_FACT_LINES = Object.freeze({
  0: 'Recurring, one-time and re-service pest visits include an interior spray as well as the exterior. The only exception is a customer who does not want the inside done.',
  6: 'We are closed on New Year\'s Day, Memorial Day, the 4th of July, Labor Day, Thanksgiving and Christmas. When New Year\'s Day, the 4th of July or Christmas falls on a Saturday, we are also closed the Friday before. When one falls on a Sunday, we are also closed the Monday after. We work Sundays and all other holidays. For a given date, the open times we offer are the final word.',
  10: `Paying: technicians accept cards at the visit, never cash. Checks are mailed to ${WAVES_BRAND_NAME}, ${WAVES_ADDRESS_LINE}.`,
  // owner 2026-12-26 ("Yes, change them both"): a new home German roach quote is two visits, so the "can take more visits" sentence is gone.
  11: 'A standalone cockroach treatment (one that is not part of a recurring plan) is two visits for one price. The second visit is included. A German roach cleanout can take more visits, depending on how heavy it is.',
  22: 'We serve Manatee and Sarasota counties and Charlotte County except Punta Gorda, plus Ruskin, Apollo Beach, Sun City Center, Wimauma, Gibsonton and Riverview. We do not serve Punta Gorda, DeSoto County, Tampa, St. Petersburg or Lee County.',
  28: 'We don\'t service in-wall tube systems, and that\'s on purpose. They push spray into the walls inside your home. We\'d rather treat the outside of the house thoroughly and fix the moisture problems that draw pests in, without spraying inside your walls.',
});
// A line reworded more than once keeps its earlier retired wordings here (renders name them with `olderRetired` or `overrides`).
// 6: the original wording before 2026-11-24 ("we work Sundays and holidays, same as any other day").
// 22: the first hold wording (2026-11-23): six places not taking new customers (Port Charlotte, Englewood, Rotonda, Placida,
// Boca Grande, Babcock Ranch).
const OLDER_RETIRED_COMPANY_FACT_LINES = Object.freeze({
  6: 'We work Sundays and holidays, same as any other day.',
  22: 'We serve Manatee and Sarasota counties, plus Ruskin, Apollo Beach, Sun City Center, Wimauma, Gibsonton and Riverview. We are not taking new customers in Port Charlotte, Englewood, Rotonda, Placida, Boca Grande or Babcock Ranch yet; we plan to start there once we add a second technician. Existing customers there keep their visits, reschedules and re-service. We do not serve Punta Gorda, DeSoto County, Tampa, St. Petersburg or Lee County.',
});

// The static section: fixed owner-approved policy, identical on every draft
// (the judge's sanitizer exempts exactly this text from its size budget).
function renderCompanyFactsSection() {
  return renderCompanyFactsLines(COMPANY_FACTS.length);
}

// Live payment policy (owner 2026-12-19, Card #3): surcharge rate derived from
// stripe-pricing.CONFIGURED_COST_BPS (never hardcoded) and Zelle lines gated on
// live ZELLE_RECIPIENT (manualPayOptionsFromEnv). Rendered outside static
// COMPANY_FACTS so sealed-eval/PRIOR_COMPANY_FACTS_RENDERS hashes stay untouched
// and runtime env toggles take effect immediately across SMS, email, voice, and portal chat.
const LIVE_PAYMENT_POLICY_HEADER = 'PAYMENT POLICY (live; state these verbatim when asked about card fees or switching from a saved card to Zelle; for invoice-specific Zelle instructions or eligibility, still follow BILLING only):';
function creditCardSurchargePercentText() {
  const { CONFIGURED_COST_BPS } = require('./stripe-pricing');
  const pct = Number(CONFIGURED_COST_BPS) / 100;
  return Number.isInteger(pct) ? String(pct) : String(Number(pct.toFixed(2)));
}
function livePaymentPolicyLines({ env = process.env } = {}) {
  const { manualPayOptionsFromEnv } = require('../routes/pay-v2-helpers');
  const zelleConfigured = Boolean(manualPayOptionsFromEnv(env)?.zelle?.recipient);
  const pct = creditCardSurchargePercentText();
  const lines = [
    `Card fees: Credit cards carry a surcharge of up to ${pct}% (the exact amount shows before you confirm). One-time Apple Pay and Google Pay payments on the payment page, debit cards, prepaid cards, bank transfers (ACH), ${zelleConfigured ? 'Zelle, ' : ''}checks, and cash have no added fee.`,
  ];
  if (zelleConfigured) {
    lines.push(
      'Paying by Zelle with a card on file: If you have a card on file and would rather pay by Zelle, tell us and our team will turn off automatic card charges and send an invoice instead.',
    );
  }
  return lines;
}
function renderLivePaymentPolicySection({ env = process.env, enabled = true } = {}) {
  if (!enabled) return '';
  const lines = livePaymentPolicyLines({ env });
  return lines.length ? `${LIVE_PAYMENT_POLICY_HEADER}\n${lines.map((l) => `- ${l}`).join('\n')}\n` : '';
}
// `retired` says which lines of an earlier render still had the wording RETIRED_COMPANY_FACT_LINES keeps:
// true = lines 0, 6, 10 and 11 (the renders before 2026-10-22), or a list of indexes.
// `olderRetired` lists indexes that still had OLDER_RETIRED_COMPANY_FACT_LINES; `overrides` supplies an explicit historical wording.
// Every other line is the first `count` of today's list.
const LEGACY_RETIRED_INDEXES = Object.freeze([0, 10, 6, 11]);
function renderCompanyFactsLines(count, { retired = false, olderRetired = [], overrides = null } = {}) {
  const put = retired === true ? LEGACY_RETIRED_INDEXES : (Array.isArray(retired) ? retired : []);
  const older = Array.isArray(olderRetired) ? olderRetired : [];
  const lines = COMPANY_FACTS.slice(0, count).map((f, i) => (overrides && overrides[i])
    || (older.includes(i) && OLDER_RETIRED_COMPANY_FACT_LINES[i])
    || (put.includes(i) && RETIRED_COMPANY_FACT_LINES[i]) || f);
  return `${COMPANY_FACTS_HEADER}\n${lines.map((f) => `- ${f}`).join('\n')}\n`;
}

// ---- Earlier renders still stored in message_drafts.facts_block -----------
//
// Lines are APPENDED to COMPANY_FACTS. A line whose wording changes is the one exception
// (owner 2026-10-22): its old text moves to RETIRED_COMPANY_FACT_LINES and every earlier
// render that carried it is listed with `retired: true`; those renders are the first N lines
// of today's list with the retired wording put back. A stored block keeps the render it was drafted with, and the READERS
// of stored blocks (the nightly judge's size exemption, the label-facts reader behind
// grounding and send-time rechecks) must still recognize it (Codex #6197 r1 P0): otherwise a
// block drafted the day before a facts change loses the exemption, the company section eats
// the judge's prefix budget, and the calls/thread evidence falls off the end.
// Each entry is pinned by the sha256 of its render (sms-company-facts.test.js),
// so editing one of the first N lines fails CI instead of silently orphaning
// stored blocks. The sealed-eval CONTRACT stays exact-current on purpose
// (hasExactCompanyFacts): an old item must never grade the new identity. Any change to the
// render also moves both prompt version numbers in sms-shadow-drafter.
const PRIOR_COMPANY_FACTS_RENDERS = Object.freeze([
  // 2026-12-26 owner ruling (home German roach cleanout is two visits): line 11 reworded. The 38-line render live 2026-12-18 to
  // 2026-12-26 (prompts 113n to 124o, PR #9573) carried RETIRED_COMPANY_FACT_LINES[11]. So did every render before it.
  { lines: 38, retired: [11], sha256: 'ae2ccb4ad05852d28af833a6b340bdb9fafe84555dab8413a1605460cc43c4d6' },
  // 2026-12-18 owner ruling ("ok clean up", TAEXX 3-fact cleanup): line 28 reworded (in-wall tube systems).
  // The 38-line render live 2026-12-17 to 2026-12-18 (prompts 109n to 112n, PR #9559) carried RETIRED_COMPANY_FACT_LINES[28].
  { lines: 38, retired: [28, 11], sha256: '28f76fde2883e0ebf1eedfd9fe59c503f9541324c070f2e45b0cee39296452e3' },
  // 2026-12-17 owner ruling (furthest north is Palmetto, Parrish and Duette): line 22 removed the 6 South Hillsborough towns.
  // The 38-line render live 2026-12-15 to 2026-12-17 (prompts 105n to 108n, PR #9465) carried DEC_15_FRIDAY_ROUTE_LINE_22 and RETIRED_COMPANY_FACT_LINES[28].
  { lines: 38, retired: [28, 11], overrides: { 22: DEC_15_FRIDAY_ROUTE_LINE_22 }, sha256: '9c3016c6c819de906cf6b3e53a8bcac0fab87d82ea2e8aa73dcf386d9e7c42c3' },
  // 2026-12-15 owner ruling (ACH manual bank entry): line 37 appended (manual ACH entry + micro-deposit verification).
  // The 37-line render live 2026-12-15 (prompts 101n to 104n, PR #9455) carried DEC_15_FRIDAY_ROUTE_LINE_22 and RETIRED_COMPANY_FACT_LINES[28].
  { lines: 37, retired: [28, 11], overrides: { 22: DEC_15_FRIDAY_ROUTE_LINE_22 }, sha256: 'ddad33f66b72b5a2eeff608a74bfb6817724ff46bde549d32a6065fcd9ff86eb' },
  // 2026-12-15 actual-holiday-dates-only ruling (owner "actual only"): line 6 dropped observed-weekday closures.
  // The 37-line render live briefly on 2026-12-15 (prompts 97n to 100n, PR #9451) carried DEC_15_FRIDAY_ROUTE_LINE_22
  // with RETIRED_COMPANY_FACT_LINES[6] (observed-weekday wording) and RETIRED_COMPANY_FACT_LINES[28].
  { lines: 37, retired: [6, 28, 11], overrides: { 22: DEC_15_FRIDAY_ROUTE_LINE_22 }, sha256: '53854117fc2282df92b80e1bf4e1a18fa750209ef39ffbab590da9951dcc5af7' },
  // 2026-12-15 owner ruling ("fix both"): service-area line 22 reworded (Friday southern-route check for new far-south leads)
  // and line 36 appended (free remote estimates, paid WDO inspections). The 36-line render live 2026-11-25 to 2026-12-15
  // (prompts 53 to 96) carried RETIRED_COMPANY_FACT_LINES[22], RETIRED_COMPANY_FACT_LINES[6], and RETIRED_COMPANY_FACT_LINES[28].
  { lines: 36, retired: [22, 6, 28, 11], sha256: '10413a434310ee8f98ad10bde3d1b9ff0f0ae4c1e68318795bb3ab829d4983e1' },
  // 2026-11-25 owner rulings (texting AI fix, step 2): seven lines APPENDED. The 29-line render live 2026-11-25 (prompts 45 to 52)
  // carried RETIRED_COMPANY_FACT_LINES[22], RETIRED_COMPANY_FACT_LINES[6], and RETIRED_COMPANY_FACT_LINES[28].
  { lines: 29, retired: [22, 6, 28, 11], sha256: 'f22377899d74db87a65fcd13745316b89ff3e6b672216d88dd236774aaa5baa2' },
  // 2026-11-25 standing answers (owner 2026-11-23 / 2026-11-25 "all rec"): three lines APPENDED. The 26-line render live
  // 2026-11-24 to 2026-11-25 (prompts 41 to 44) carried RETIRED_COMPANY_FACT_LINES[22] and RETIRED_COMPANY_FACT_LINES[6].
  { lines: 26, retired: [22, 6, 11], sha256: 'c1280281fafe73f1447b09f7bc92d3a20d3e7b2150b2b7835d110d5b180d8138' },
  // 2026-11-24 holidays line 6 (owner: closed on six holidays): the 26-line render live 2026-10-22 to 2026-11-23 (prompts 25 to 28)
  // and again until 2026-11-24 (prompts 37 to 40), with RETIRED_COMPANY_FACT_LINES[22] and the pre-2026-11-24 holidays line 6.
  { lines: 26, retired: [22, 11], olderRetired: [6], sha256: 'f58c532ee993a9b46b3af4505b5ab82f000c68e3a3209b0f65c51397804f02f0' },
  // Service area held places (2026-11-23, prompts 33 to 36): the 26-line render of the seven-place hold, with that
  // service-area line 22 override and the pre-2026-11-24 holidays line 6. The render before it (six places, prompts 29 to 32) follows.
  { lines: 26, retired: [11], olderRetired: [6], overrides: { 22: SEVEN_PLACE_HOLD_LINE_22 }, sha256: '73b8adba115c4c1eb3bd8c306a37b8ba3609f39cda15ac6aeb99e64080c9aa69' },
  { lines: 26, retired: [11], olderRetired: [22, 6], sha256: '468057aeb7bdddbca9bb3c796decc7f34f86800e6957c00a0c2e7b435356891e' },
  // 2026-10-09 aftercare lines (#6197): identities 9_m to 14_n, the last render with the old inside-spray and paying wording
  { lines: 19, retired: true, olderRetired: [6], sha256: '3a72b3d4acb47ca8f95cfe6ddb9aedf65c696f6cc3f60efb5999725bf7880577' },
  // 2026-10-03 service knowledge (#5723): identities 6_cflvp, 7_m, 8_m
  { lines: 16, retired: true, olderRetired: [6], sha256: 'abed23421e2f7745d97d48a70e95a496f6636a411764cc02e43360d0d9a2e1e2' },
]);
// Today's render first, then each earlier one, newest first.
function knownCompanyFactsRenders() {
  return [renderCompanyFactsSection(), ...PRIOR_COMPANY_FACTS_RENDERS.map((r) => renderCompanyFactsLines(r.lines, r))];
}

// ---- Trusted presence check (sealed-eval compatibility) -----------------
//
// A header substring is NOT proof a block carried the section: a customer's
// multi-line SMS in the thread can contain the header text. The real section
// sits directly before the FIRST "BILLING:" line (buildFactsBlock's spot), so
// a block "has" COMPANY FACTS only when the text before that first BILLING:
// line ends with the exact static render. Any edit to COMPANY_FACTS text
// therefore needs a new version suffix (old items no longer match).
const BILLING_DELIMITER = '\nBILLING:\n';
function exactSectionSuffix() {
  return `\n${renderCompanyFactsSection().replace(/\n$/, '')}`;
}
// The exact structure ahead of the first BILLING: line, as ONE regex source
// (JS and Postgres ARE compatible, so the SQL twin in sms-sealed-eval runs the
// very same pattern): the static COMPANY FACTS render, then the LABEL FACTS
// section (sms-label-facts: the exact "none on file" section or an exact-shape filled one).
// `label`: 'optional' (a pre-LABEL-FACTS block ends at the company section),
// 'required' (a `_cfl` block), so each is an exact-structure test, never a
// substring one (Codex: a header typed into an SMS proves nothing).
// `anyRender` (readers of STORED blocks only, never the sealed contract): the
// company part matches today's render or any earlier one.
function exactStructureRegexSource(label, { anyRender = false } = {}) {
  const { LABEL_SECTION_REGEX_SRC, escapeRegex } = require('./sms-label-facts');
  const company = anyRender
    ? `(?:${knownCompanyFactsRenders().map((r) => escapeRegex(`\n${r.replace(/\n$/, '')}`)).join('|')})`
    : escapeRegex(exactSectionSuffix());
  // 'capture' = 'required' with the label section as capture group 1 (JS only).
  const tail = label === 'capture' ? `\n(${LABEL_SECTION_REGEX_SRC})`
    : (label === 'required' ? `\n${LABEL_SECTION_REGEX_SRC}` : `(?:\n${LABEL_SECTION_REGEX_SRC})?`);
  return `${company}${tail}$`;
}
function textBeforeFirstBilling(factsBlock) {
  const facts = String(factsBlock || '');
  const at = facts.indexOf(BILLING_DELIMITER);
  return at < 0 ? null : facts.slice(0, at);
}
function hasExactCompanyFacts(factsBlock) {
  const before = textBeforeFirstBilling(factsBlock);
  return before !== null && new RegExp(exactStructureRegexSource('optional')).test(before);
}
// The LABEL FACTS section text, located ONLY by the exact structure (static
// COMPANY FACTS -> LABEL FACTS -> first
// BILLING:). '' when the block has no such section: a header (and a fake time)
// typed into an SMS line, before or after the real BILLING:, is never found,
// so it can ground nothing. Every reader of LABEL FACTS figures (compliance
// grounding, frozen replays, the sealed contract) goes through this.
function exactLabelFactsSection(factsBlock) {
  const before = textBeforeFirstBilling(factsBlock);
  if (before === null) return '';
  // a stored block keeps the company render it was drafted with (anyRender)
  const m = new RegExp(exactStructureRegexSource('capture', { anyRender: true })).exec(before);
  return m ? m[1] : '';
}
// The sealed CONTRACT's test: today's exact render only (see hasExactCompanyFacts).
function hasExactLabelFacts(factsBlock) {
  const before = textBeforeFirstBilling(factsBlock);
  return before !== null && new RegExp(exactStructureRegexSource('required')).test(before);
}

// ---- MORE COMPANY FACTS: the owner-approved bank (company-facts-bank), texting reader ----
//
// The bank's lines are NOT part of the exact static region above (PRIOR_COMPANY_FACTS_RENDERS is a code constant pinned by tests; a
// runtime list cannot live in it). The section sits in the part of the block that already varies per draft: right after the UPCOMING
// SERVICES lines and directly before the VISIT STATUS & OPEN LOOPS section, never between COMPANY FACTS and BILLING:. A stored block keeps
// its own bank section, so a retired line cannot rewrite history, and the readers below parse that stored section, never the live bank.
// An empty (or stale) bank renders nothing: the facts block is byte-identical to a block built before the bank existed.
//
// Trust: only the drafter-built spot counts. The section is found by exact structure (the header on its own line, one to
// BANK_SECTION_MAX_LINES "- " lines of at most BANK_LINE_MAX characters with no digit, then the VISIT STATUS header, in a block whose text
// before the first BILLING: line ends with an exact company render), and the LAST such place wins. A header typed into an SMS sits in
// the thread after BILLING and never counts, the same defense LABEL FACTS has. Structure is not enough (the lines above the section carry
// free text: names, notes, windows), so a parsed line also grounds only when the owner ever approved exactly that wording
// (company-facts-bank getEverApprovedHashes, fail closed when stale): a forged section can only repeat owner-approved text.
const SMS_BANK_FACTS_HEADER = 'MORE COMPANY FACTS (owner-approved; state these plainly, same as COMPANY FACTS):';
const BANK_SECTION_MAX_LINES = 20; // the bank's own cap (company-facts-bank MAX_ACTIVE_FACTS); a test pins them equal
const BANK_LINE_MAX = 400; // company-facts-bank MAX_FACT_CHARS
// The section that always follows the bank section (it renders gate-on, "- none" when empty); a test pins it to the drafter's header.
const BANK_SECTION_FOLLOWER = 'VISIT STATUS & OPEN LOOPS:';
// One line past the cap would make the judge's exemption clip a line, so the cap is the exact size of a full section.
const BANK_SECTION_MAX_CHARS = SMS_BANK_FACTS_HEADER.length + 1 + BANK_SECTION_MAX_LINES * (BANK_LINE_MAX + 3) - 1;

// A line a stored section may carry: bounded, and no digit of any script (the bank states no amount, so a forged line cannot smuggle one).
const isBankLine = (line) => typeof line === 'string' && line.startsWith('- ') && line.length > 2 && line.length <= BANK_LINE_MAX + 2 && !/\p{N}/u.test(line);

/**
 * The section the drafter puts in the facts block: header + `- line` per approved bank fact + a newline. `facts` defaults to the
 * in-process snapshot of approved lines (company-facts-bank.getApprovedBankFacts: sync, empty when stale or on any read fault).
 * '' for an empty bank. Pure given `facts`.
 */
function renderSmsBankFactsSection(facts) {
  let list = facts;
  if (list === undefined) {
    try { list = require('./company-facts-bank').getApprovedBankFacts(); } catch { list = []; }
  }
  const lines = (Array.isArray(list) ? list : [])
    .map((f) => (f && typeof f.text === 'string' ? f.text.trim() : ''))
    .filter(Boolean)
    .slice(0, BANK_SECTION_MAX_LINES);
  return lines.length ? `${SMS_BANK_FACTS_HEADER}\n${lines.map((l) => `- ${l}`).join('\n')}\n` : '';
}

/**
 * The bank section in an array of facts-block lines: { start, end } (lines start..end-1: the header and its "- " lines; end is the
 * line of the VISIT STATUS header), or null. Only places before `limit` count. The LAST valid place wins.
 */
function bankFactsRangeInLines(lines, limit = lines.length) {
  for (let i = Math.min(limit, lines.length) - 1; i >= 0; i -= 1) {
    if (lines[i] !== SMS_BANK_FACTS_HEADER) continue;
    let end = i + 1;
    while (end < lines.length && end - i - 1 < BANK_SECTION_MAX_LINES && isBankLine(lines[end])) end += 1;
    if (end > i + 1 && lines[end] === BANK_SECTION_FOLLOWER && end < limit) return { start: i, end };
  }
  return null;
}

/**
 * The bank section of a stored facts block ('' when absent): found only by exact structure, in a block whose text before the first
 * BILLING: line ends with the exact static COMPANY FACTS render (today's or an earlier one) and the optional LABEL FACTS section.
 * Returns the section text, header first, one "- " line per fact, no trailing newline.
 */
function exactBankFactsSection(factsBlock) {
  const found = locateBankSection(factsBlock);
  return found ? found.lines.slice(found.range.start, found.range.end).join('\n') : '';
}
// The bank section of a stored block by exact structure: { before, lines, range } (the text before the first BILLING:, its lines, and the
// section's line range) or null.
function locateBankSection(factsBlock) {
  const before = textBeforeFirstBilling(factsBlock);
  if (before === null || !before.includes(SMS_BANK_FACTS_HEADER)) return null;
  if (!new RegExp(exactStructureRegexSource('optional', { anyRender: true })).test(before)) return null;
  const lines = before.split('\n');
  const range = bankFactsRangeInLines(lines);
  return range ? { before, lines, range } : null;
}

/**
 * The block as the models may read it: the owner-approved bank heading appears only on a bank section that verifies (every line exact owner
 * wording the bank knew at `opts.at`, the time of the draft; omitted = now). Free text (a visit window, a note, a typed text) can reproduce
 * the heading with any shape of lines under it, so:
 *   - a structural section that does not verify is removed whole (its heading and its lines);
 *   - every OTHER line that is exactly the heading, before or after the first BILLING:, parsed as a section or not (a lone or malformed
 *     heading, an earlier forged one beside a genuine section), is removed alone: the lines under it stay as plain text of the field that
 *     carried them, no longer under the owner-approved heading.
 * Nothing else changes: a block with no heading, or only a verified section, is returned unchanged.
 */
function withoutUnverifiedBankSection(factsBlock, opts = {}) {
  if (typeof factsBlock !== 'string' || !factsBlock.includes(SMS_BANK_FACTS_HEADER)) return factsBlock;
  const found = locateBankSection(factsBlock);
  const verified = found && found.lines.slice(found.range.start + 1, found.range.end).every((l) => isOwnerBankLine(l.slice(2), opts));
  const lines = factsBlock.split('\n');
  const drop = (line, i) => {
    if (found && i >= found.range.start && i < found.range.end) return !verified;
    return line === SMS_BANK_FACTS_HEADER;
  };
  const kept = lines.filter((line, i) => !drop(line, i));
  return kept.length === lines.length ? factsBlock : kept.join('\n');
}

const bankLineHash = (text) => require('crypto').createHash('sha256').update(String(text).trim()).digest('hex');

/**
 * True when `text` is exact owner-approved wording the bank snapshot knows (company-facts-bank wasApprovedAt: sha256 of the trimmed text).
 * `at`: when the draft that carries the line was built (a Date or epoch ms; omitted = now, so only a line live now counts), `'any'` = no
 * time test. `approved` (tests): a Set of hashes used instead of the bank's, with no time test. Fails closed (false) on any read fault.
 */
function isOwnerBankLine(text, { approved, at } = {}) {
  const sha = bankLineHash(text);
  if (approved) return approved.has(sha);
  try { return require('./company-facts-bank').wasApprovedAt(sha, at === undefined ? Date.now() : at); } catch { return false; }
}

/**
 * The fact lines (text only) of a stored block's bank section that GROUND anything: [] when it has none, and a line only when the owner
 * approved exactly that wording at or before `at`, the time of the draft that carries the block (isOwnerBankLine; a line retired more than
 * five minutes before the draft was built does not count, so a copy forged into profile or visit text of a NEWER draft cannot revive it).
 * The structure alone is not trust: the lines above the section (customer summary, notes, windows) are free text, so a forged section
 * passes the shape test but can only repeat wording the owner had approved by then. An empty or stale bank snapshot recognizes nothing.
 */
function bankFactLinesFrom(factsBlock, opts = {}) {
  const section = exactBankFactsSection(factsBlock);
  if (!section) return [];
  return section.split('\n').slice(1).map((l) => l.slice(2)).filter((line) => isOwnerBankLine(line, opts));
}

// ---- Rebasing a stored block onto today's static section (sealed-eval freezer) ----
//
// The COMPANY FACTS section is STATIC: byte-identical on every draft of one identity, so it carries
// nothing about the customer or the day. A block drafted under an EARLIER render (a known one in
// PRIOR_COMPANY_FACTS_RENDERS) therefore differs from today's block for the same inbound and the same
// day-of facts ONLY in that section. Without this, every wording edit (three in three weeks) emptied the
// sealed exam's candidate pool for the 7-day age window and left it with a handful of items.
// Returns the block with the earlier render swapped for today's, or null when the block does not end its
// pre-BILLING text with one known earlier render (+ the optional LABEL FACTS section) - already current,
// no company section, or typed text. Only the exact structure counts, same as hasExactCompanyFacts.
// The caller still owns the topic question: the human reply of an old draft may restate a policy
// whose line was reworded (RETIRED_COMPANY_FACT_TOPIC_RE).
function rebaseCompanyFactsToCurrent(factsBlock) {
  const facts = String(factsBlock || '');
  const before = textBeforeFirstBilling(facts);
  if (before === null) return null;
  const { LABEL_SECTION_REGEX_SRC } = require('./sms-label-facts');
  const tailOk = new RegExp(`^(?:\\n${LABEL_SECTION_REGEX_SRC})?$`);
  for (const prior of knownCompanyFactsRenders().slice(1)) {
    const needle = `\n${prior.replace(/\n$/, '')}`;
    const at = before.lastIndexOf(needle);
    if (at < 0) continue;
    const tail = before.slice(at + needle.length);
    if (!tailOk.test(tail)) continue;
    return `${before.slice(0, at)}${exactSectionSuffix()}${tail}${facts.slice(before.length)}`;
  }
  return null;
}
// Words around the topics of the lines in RETIRED_COMPANY_FACT_LINES (inside spray; paying; service area). A reply
// written under the old wording may state the old policy, so a rebased item whose inbound or human reply
// touches these topics is not sealed. Extend this when a line is added to RETIRED_COMPANY_FACT_LINES.
// The service-area topic (line 22, owner ruling 2026-11-23, ended when the second technician was hired): every place either retired
// hold wording of the line named (six places, then seven the same day), the names their ZIPs also go by, and their ZIPs, written
// out here on purpose (this file stays free of the booking code's list). A question about a ZIP ("do you cover 33948?") or an
// alias ("Deep Creek") touches the topic as much as the town name does. None of these places is held today but they stay on this
// list: an exchange drafted under a hold line told a customer there "we are not taking new customers", so it is stale and must
// not be sealed as a reference answer.
const HELD_PLACE_TOPIC_WORDS = 'serve|serves|serving|service area|punta gorda|charlotte|charlotte harbor|englewood|rotonda|rotunda|placida|cape haze|boca grande|babcock|gulf cove|el jobean|deep creek|hillsborough|ruskin|apollo beach|sun city center|wimauma|gibsonton|riverview';
const HELD_PLACE_TOPIC_ZIPS = '33947|34223|34224|34295|33946|33927|33921|33938|33948|33949|33952|33953|33954|33981|33980|33983|33982|33534|33569|33570|33572|33573|33578|33579|33598';
const PAYMENT_AND_INSIDE_TOPIC_WORDS = 'inside|interior|indoors?|cash|checks?|cards?|zelle|paid|pay(?:s|ing|ment|ments)?';
const IN_WALL_TOPIC_WORDS = 'taexx|in[-\\s]?wall|wall\\s+tubes?|tube\\s+systems?|pest\\s+tubes?|wall\\s+ports?|hometeam|home\\s+team|moisture|spray(?:ing)?\\s+inside\\s+(?:your\\s+|the\\s+)?walls?';
const ROACH_TOPIC_WORDS = '(?:cock)?roach(?:es)?|clean[-\\s]?outs?';
const HELD_PLACE_TOPIC = `${HELD_PLACE_TOPIC_WORDS}|(?:${HELD_PLACE_TOPIC_ZIPS})(?:-\\d{4})?`;
const topicRe = (...topics) => new RegExp(`\\b(?:${topics.join('|')})\\b`, 'i');
const SERVICE_AREA_TOPIC_RE = topicRe(HELD_PLACE_TOPIC);
const PAYMENT_AND_INSIDE_TOPIC_RE = topicRe(PAYMENT_AND_INSIDE_TOPIC_WORDS);
const IN_WALL_TOPIC_RE = topicRe(IN_WALL_TOPIC_WORDS);
// Every retired topic at once (the render before 2026-10-22 had all the lines reworded since).
const RETIRED_COMPANY_FACT_TOPIC_RE = topicRe(PAYMENT_AND_INSIDE_TOPIC_WORDS, HELD_PLACE_TOPIC, ROACH_TOPIC_WORDS);
// The topics a block's OWN earlier render had reworded since: the 26-line renders live until 2026-11-23 already carried today's
// payment and inside-spray lines, so only the service area counts for it; the older renders had all of them. null = no earlier render.
// The prior-render entry a stored block carries (PRIOR_COMPANY_FACTS_RENDERS), or null: the block's own recorded render, not its text.
function priorRenderForBlock(factsBlock) {
  const before = textBeforeFirstBilling(factsBlock);
  if (before === null) return null;
  const renders = knownCompanyFactsRenders().slice(1);
  // A render whose lines are all still today's lines is a PREFIX of today's render, so a plain substring test would also match a
  // block drafted under today's render. The block's own render ends where the LABEL FACTS section (or the end of the text) starts.
  const { LABEL_SECTION_REGEX_SRC } = require('./sms-label-facts');
  const tailOk = new RegExp(`^(?:\\n${LABEL_SECTION_REGEX_SRC})?$`);
  for (let i = 0; i < renders.length; i += 1) {
    const needle = `\n${renders[i].replace(/\n$/, '')}`;
    const at = before.lastIndexOf(needle);
    if (at >= 0 && tailOk.test(before.slice(at + needle.length))) return PRIOR_COMPANY_FACTS_RENDERS[i];
  }
  return null;
}
// `retired: true` (the renders before 2026-10-22) had every reworded line of the time; a list names its lines.
const renderHadRetiredLine = ({ retired, olderRetired, overrides }, index) => retired === true
  || (Array.isArray(retired) && retired.includes(index))
  || (Array.isArray(olderRetired) && olderRetired.includes(index))
  || Boolean(overrides && Object.prototype.hasOwnProperty.call(overrides, index));
// True when the block's own render carries the retired holidays line (RETIRED_COMPANY_FACT_LINES[6], "we work Sundays and holidays,
// same as any other day", owner 2026-11-24): every earlier render does, so the model drafting under it was told Waves works every
// holiday. The sealed exam never takes such an exchange as a reference answer. Keyed on the recorded render, never on message text.
function carriesRetiredHolidayLine(factsBlock) {
  const prior = priorRenderForBlock(factsBlock);
  return !!prior && renderHadRetiredLine(prior, 6);
}
// True when the block's own render carries a retired service-area wording (line 22, or the older renders that predate it): the
// held-place checks of the sealed exam apply to these only (the render live until 2026-11-24 carried today's service-area line).
function carriesRetiredServiceAreaLine(factsBlock) {
  const prior = priorRenderForBlock(factsBlock);
  return !!prior && renderHadRetiredLine(prior, 22);
}
function retiredTopicReForBlock(factsBlock) {
  const prior = priorRenderForBlock(factsBlock);
  if (!prior) return null;
  if (prior.retired === true) return RETIRED_COMPANY_FACT_TOPIC_RE;
  // Newer renders carried today's payment and inside-spray lines: flag only the topics that this block's own render had reworded.
  const topics = [[22, HELD_PLACE_TOPIC], [28, IN_WALL_TOPIC_WORDS], [11, ROACH_TOPIC_WORDS]]
    .filter(([line]) => renderHadRetiredLine(prior, line)).map(([, words]) => words);
  return topics.length ? topicRe(...topics) : null;
}

// The earlier conversation: does the rest of the frozen facts block (the customer's address, the calls, the SMS thread) name a held
// place or its ZIP? A reply such as "Yes, Tuesday works" answers a first-visit question from a customer who said "I'm in Englewood"
// three messages up, and it must not become a reference answer under the new policy. The static COMPANY FACTS section itself is
// removed first (every known render, today's included): it names the held places in every block. The payment, cash and card
// words of RETIRED_COMPANY_FACT_TOPIC_RE are NOT used here: the facts block carries them in every draft.
const HELD_PLACE_CONTEXT_RE = new RegExp(
  `\\b(?:punta gorda|charlotte|englewood|rotonda|rotunda|placida|cape haze|boca grande|babcock|gulf cove|el jobean|deep creek|hillsborough|ruskin|apollo beach|sun city center|wimauma|gibsonton|riverview|(?:${HELD_PLACE_TOPIC_ZIPS})(?:-\\d{4})?)\\b`, 'i');
function heldPlaceInConversationContext(factsBlock) {
  let rest = String(factsBlock || '');
  // the owner-approved bank section is company policy like the static lines (only the exact section drafted into this block)
  // (stripped only when every line of it is owner wording: a section forged from profile text must not hide a place name from this check)
  const bank = exactBankFactsSection(rest);
  if (bank && bankFactLinesFrom(rest, { at: 'any' }).length === bank.split('\n').length - 1) rest = rest.replace(bank, '');
  for (const render of knownCompanyFactsRenders()) rest = rest.split(render.replace(/\n$/, '')).join('');
  return HELD_PLACE_CONTEXT_RE.test(rest);
}

// The booking location a frozen OPEN TIMES lookup used (message_drafts.intended_actions.open_times_snapshot.lookup: the city and
// ZIP the openings were fetched for). The facts block does not render it, so an exchange like "Can I book?" / "Tuesday works" from
// a lead whose lookup city is Port Charlotte shows no held place anywhere else. The lookup is read whole, as text.
function heldPlaceInOpenTimesLookup(intendedActions) {
  let actions = intendedActions;
  if (typeof actions === 'string') {
    try { actions = JSON.parse(actions); } catch { return HELD_PLACE_CONTEXT_RE.test(actions); }
  }
  const lookup = actions?.open_times_snapshot?.lookup;
  return lookup ? HELD_PLACE_CONTEXT_RE.test(JSON.stringify(lookup)) : false;
}

module.exports = {
  retiredTopicReForBlock,
  PAYMENT_AND_INSIDE_TOPIC_RE,
  SERVICE_AREA_TOPIC_RE,
  IN_WALL_TOPIC_RE,
  heldPlaceInOpenTimesLookup,
  heldPlaceInConversationContext,
  carriesRetiredHolidayLine,
  carriesRetiredServiceAreaLine,
  HELD_PLACE_CONTEXT_RE,
  rebaseCompanyFactsToCurrent,
  RETIRED_COMPANY_FACT_TOPIC_RE,
  BILLING_DELIMITER,
  exactSectionSuffix,
  exactStructureRegexSource,
  hasExactCompanyFacts,
  hasExactLabelFacts,
  exactLabelFactsSection,
  SMS_BANK_FACTS_HEADER,
  BANK_SECTION_MAX_LINES,
  BANK_LINE_MAX,
  BANK_SECTION_FOLLOWER,
  BANK_SECTION_MAX_CHARS,
  renderSmsBankFactsSection,
  bankFactsRangeInLines,
  exactBankFactsSection,
  bankFactLinesFrom,
  isOwnerBankLine,
  withoutUnverifiedBankSection,
  COMPANY_FACTS,
  FACT_CLOSED_HOLIDAY_KEYS,
  closedHolidaysMatchFactsLine,
  factsLineMatchesSettings,
  RETIRED_COMPANY_FACT_LINES, OLDER_RETIRED_COMPANY_FACT_LINES,
  moneyPolicyFacts,
  COMPANY_FACTS_HEADER,
  renderCompanyFactsSection,
  LIVE_PAYMENT_POLICY_HEADER,
  creditCardSurchargePercentText,
  livePaymentPolicyLines,
  renderLivePaymentPolicySection,
  PRIOR_COMPANY_FACTS_RENDERS,
  knownCompanyFactsRenders,
};
