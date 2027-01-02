/**
 * Intelligence Bar — Tech Field Tools
 * server/services/intelligence-bar/tech-tools.js
 *
 * Read-only tools for field technicians. No bulk updates, no cancellations,
 * no pricing changes. Just the data a tech needs mid-route.
 * Prices, bills and texts are in tech-account-reads.js.
 */

const db = require('../../models/db');
const { matchingTotals } = require('./matching-totals');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { arrivalWindowRange } = require('../../utils/sms-time-format');
const { dateOnlyString } = require('../../utils/date-only');
const { effectiveServiceAddress, stampedDivergesSql } = require('../stamped-address');
const { TERMINAL_APPOINTMENT_STATUSES } = require('./proposal-pins');
const { formatAddress } = require('../../utils/address-normalizer');
const { fetchPropertyForecast, toCoordinate, SERVICE_AREA_DEFAULT_LOCATION } = require('../service-report/application-conditions');
const { getProtocol: readProtocol, deepStripPriceTokens, stripOwnerOnlyProtocolCostFields } = require('../protocol-reader');
const { technicianCurrentVisitFilter } = require('../technician-visit-scope');
const { applyTechnicianKbScope, technicianText, technicianKnowledgeRow } = require('../knowledge/technician-categories');
const { openInvoiceFacts } = require('../visit-context/balance');
const { baseQuantityUnit, normalizeInventoryUnit } = require('../inventory-units');
const { loadActiveAliasRows, activeProductsForAlias } = require('../purchase-receipts/product-matcher');
const { loadServiceRecordFacts, SERVICE_RECORD_COLUMNS } = require('./service-record-facts');
const { searchApprovedSpecies } = require('../species-staff-search');
const { productRateCard, closeProductNames } = require('./product-rate-card');
const { PRODUCT_LABEL_COLUMNS, productLabelText } = require('../knowledge-index/connectors');
const { isEnabled } = require('../../config/feature-gates');
const { accountReads } = require('./tech-account-reads');
const { hoursAhead, forecastDay, SPRAY_WIND_MPH, SPRAY_RAIN_PCT } = require('./field-forecast');

const TECH_TOOLS = [
  {
    name: 'get_my_route',
    description: `Get the tech's route for today or a specific date. Shows stops in order with customer names, addresses, service types, time windows, and status.
Use for: "what's my route today?", "how many stops do I have left?", "what's next?"`,
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD (default today)' },
      },
    },
  },
  {
    name: 'get_stop_details',
    description: `Get full details for a specific stop: customer info, property details, service history at this property, special notes, products used last time, gate codes, pet warnings. upcoming_visits has the next visits after today with their own address and visit notes; gate codes and pet notes come up on the day of the visit.
If it returns choices, ask which customer, naming each address.
Use for: "tell me about my next stop", "what are the notes for tomorrow's Smith visit?", "any notes for the Henderson property?", "what did we do there last time?"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string', description: 'Customer name (partial match OK)' },
        customer_id: { type: 'string' },
        service_id: { type: 'string', description: 'Scheduled service ID' },
      },
    },
  },
  {
    name: 'get_service_history',
    description: `Get service history for a customer. Shows past services with dates, types, technician notes, products used. [redacted] in a note is an access code: the current one comes up on the stop on the day of the visit.
Use for: "what products did we use on the Henderson property last time?", "service history for this customer", "when was their last pest treatment?"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string' },
        customer_id: { type: 'string' },
        service_type: { type: 'string', description: 'Filter by type (pest, lawn, mosquito, etc.)' },
        limit: { type: 'number', description: 'How many records (default 5)' },
      },
    },
  },
  {
    name: 'get_product_info',
    description: `Look up any product we carry: our rate for each use, how much to put in a tank, the water, the yearly limit, active ingredient, MOA group, safety notes, and how much is on hand.
Use for: "how much Arena in half a gallon?", "what's the rate for Demand CS?", "how much Talak do we have left?", "what MOA group is Celsius?"
Pass water_gal or area_sqft when one is named and read back amount as written; never work an amount out yourself. Give the rate marked start_here first, and yearly_limit, conditions and every warning with it.
If it returns candidates or close_names, ask which product is meant and give no rate. If it returns rate_note or not_used, give no rate.`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'The product as the person said it, even when it is not on the open visit' },
        water_gal: { type: 'number', description: 'Gallons of water in the sprayer, when named (half a gallon is 0.5)' },
        area_sqft: { type: 'number', description: 'Square feet to treat, when named and no gallons are' },
      },
      required: ['product_name'],
    },
  },
  {
    name: 'get_protocol',
    description: `Get the treatment protocol for a service type. Shows which products to use, application rates, order of operations, and seasonal adjustments.
Use for: "what's the protocol for quarterly pest?", "lawn care protocol for St. Augustine?", "mosquito barrier treatment steps"`,
    input_schema: {
      type: 'object',
      properties: {
        service_type: { type: 'string', description: 'pest, lawn, mosquito, mosquito_misting (automatic misting system), termite, tree_shrub, rodent, palm_injection, cockroach, bed_bug, flea, bee_wasp, area_addon (one-time add-on treatment), bed_weeds (bed weed control plan), field_nonchemical (work with no product), specialty_pest (pests with no service: powderpost beetles, bird mites, drain flies, pantry pests, scorpions), or assessment' },
        lawn_track: { type: 'string', description: 'For lawn: st_augustine, bermuda, zoysia, or bahia (legacy A/B, C1, C2, D are accepted).' },
      },
      required: ['service_type'],
    },
  },
  {
    name: 'get_mix_sheet',
    description: `The saved mix sheet of one stop, as its Job tab has it: each product, its stored amount or rate, its limits and its warnings. With no input it reads the stop the technician is at, else the next one.
Read every amount, limit and warning word for word. Never add up, convert, round or fill in a number. Tank amounts for the home are on the Job tab.
If it returns choices, ask which visit.
Use for: "what do I mix here?", "read me the mix sheet", "what goes down at the next stop?"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string', description: 'Customer name (partial match OK)' },
        customer_id: { type: 'string', format: 'uuid' },
        service_id: { type: 'string', format: 'uuid', description: 'Scheduled service ID' },
      },
    },
  },
  {
    name: 'check_customer_status',
    description: `Quick status check on a customer: plan tier, whether the account is active, last service, customer since. Bills and what is owed are in get_customer_billing.
Use for: "what tier is Henderson?", "is this account active?"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string' },
        customer_id: { type: 'string' },
      },
    },
  },
  {
    name: 'get_my_cart',
    description: `What is in the technician's own cart and where each product stands: not sent yet, asked, being ordered, ordered, ready to pick up or picked up. No prices.
Use for: "what's in my cart?", "did my order go in?", "is my order ready?"`,
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'search_knowledge_base',
    description: `Search the approved Pest ID entries and the pest/lawn knowledge base for treatment advice, pest identification, or SWFL-specific guidance. A pest_id result wins when another result disagrees about a species.
Use for: "how do I treat chinch bugs in St. Augustine?", "what causes brown patch in Bermuda?", "fire ant mound treatment protocol"`,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_staff_documents',
    description: `Search the company's staff documents: policies, step-by-step procedures (SOPs) and forms, as issued and in force now. It holds only the ones this person can open.
Use for: "what does the handbook say about overtime?", "what's the policy on time off?", "what do I do after a spill?", "can I take the truck home?", "what are the paid holidays?"
Say which document and section the answer is from. If results do not answer it, pick the closest title in documents and call again with document set to it. If nothing covers it, say the staff documents do not cover it and to ask the office; never fill in a rule yourself. It cannot sign or fill in anything.`,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for' },
        document: { type: 'string', description: 'Exact title from an earlier result, to read that whole document' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_my_truck_kit',
    description: `What rides on the tech's own truck: every item, any open missing/damaged alert, when the last truck check was and whether one is due, and today's tool gaps ("Not on your truck").
Use for: "what's on my truck?", "is my truck check due?", "am I missing anything for today?"`,
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_weather_conditions',
    description: `Get the weather at the tech's current stop, else their next stop that day, else the Lakewood Ranch service-area point (location_source says which). Shows temp, wind, wind direction, rain probability — relevant for spray decisions.
when: now is the weather right now; today is each work hour left today; tomorrow is each work hour tomorrow at the first stop.
Use for: "what's the wind like?" (now), "will it rain at 3?" and "should I spray today?" (today), "how's tomorrow?" (tomorrow). A product label's own wind or rain limit comes first.`,
    input_schema: {
      type: 'object',
      properties: { when: { type: 'string', enum: ['now', 'today', 'tomorrow'], description: 'Default now' } },
    },
  },
  {
    name: 'get_lawn_stop_context',
    description: `Get lawn turf profile, irrigation numbers on file, county fertilizer blackout status, and recent lawn/tree-shrub chemical applications for a customer. Pass product_query (e.g. "Celsius") to find the last time that product was applied.
Use for: "when was Celsius last applied to this lawn?", "do they have their irrigation numbers in the portal?", "why does this lawn look bad?", "what grass type and irrigation schedule do they have?"`,
    input_schema: {
      type: 'object',
      properties: {
        customer_name: { type: 'string', description: 'Customer name (partial match OK)' },
        customer_id: { type: 'string' },
        service_id: { type: 'string', description: 'Scheduled service ID' },
        product_query: { type: 'string', description: 'Optional product name to check last application date (e.g. "Celsius", "Barricade")' },
      },
    },
  },
  {
    name: 'get_mix_coach',
    description: `Deterministic chemical mix, tank top-off, spreader, palm canopy, bed granular, soil drench, and morning route load calculator backed by Waves' verified label tables (ZERO AI math).
Always read the server-computed \`speak\` summary verbatim and NEVER compute, round, or adjust mix quantities in your head — run get_mix_coach again for any changed gallons, sq ft, DBH, height, or rate.
Use for: "what's my morning tank mix plan?", "I have 35 gallons left in Tank 1, top off to 80 gallons at 0.085 oz per 1,000", "LESCO spreader setting for 7,500 sq ft", "palm fertilizer for a 14-foot canopy", "Merit 2F drench for an 18-inch oak", "what is the WALES mixing order?", or "can I mix in the 65-gallon tank?".`,
    input_schema: {
      type: 'object',
      properties: {
        calc: {
          type: 'string',
          enum: ['route_plan', 'top_off', 'spreader', 'palm_canopy', 'bed_granular', 'soil_drench', 'rigs_and_order'],
          description: 'Which deterministic mix lookup to run (default route_plan)',
        },
        date: { type: 'string', description: 'YYYY-MM-DD route date for route_plan (default today)' },
        technician_id: { type: 'string', description: 'Optional technician UUID for admin route_plan lookups (ignored for technician logins, which always scope to their own route)' },
        product_ids: { type: 'array', items: { type: 'string' }, description: 'Optional catalog product IDs for mix compatibility warning check in route_plan' },
        rig_id: { type: 'string', description: 'Active rig id (tank_110_1, tank_110_2, flowzone_4_gal, bg_1_gal) for top_off and route_plan sprayer compatibility warnings' },
        current_gal: { type: 'number', description: 'Current gallons in tank for top_off' },
        target_gal: { type: 'number', description: 'Target total gallons for top_off' },
        rate_per_1000: { type: 'number', description: 'Label product rate per 1,000 sq ft for top_off' },
        rate_unit: { type: 'string', description: 'Rate unit (default fl oz) for top_off' },
        carrier_gal_per_1000: { type: 'number', description: 'Carrier gallons per 1,000 sq ft (default 2.0 lawn / 1.0 pest FlowZone). Tree and shrub or palm: always pass one, whatever the sprayer: the product\'s own label volume or the sprayer\'s tested one if known, else 4.0' },
        tank_capacity_gal: { type: 'number', description: 'Tank capacity in gallons (never 50: that tank is fresh water only)' },
        old_concentration_factor: { type: 'number', description: 'Existing tank concentration multiplier (0 = clean water, 1.0 = full target strength)' },
        total_sqft: { type: 'number', description: 'Total lawn sq ft for spreader' },
        product_name: { type: 'string', description: 'Granular or palm product name' },
        rate_lb_per_1000: { type: 'number', description: 'Pounds per 1,000 sq ft for spreader' },
        bag_weight_lb: { type: 'number', description: 'Bag weight in lb (default 50)' },
        canopy_width_ft: { type: 'number', description: 'Palm canopy width in feet for palm_canopy' },
        season: { type: 'string', description: 'Season for palm_canopy (e.g. summer)' },
        bed_sqft: { type: 'number', description: 'Ornamental bed sq ft for bed_granular, or for Sequestar or Safari soil_drench' },
        product_key: { type: 'string', description: 'Product key: 13-0-13, 8-0-12, snapshot_2_5tg (bed_granular) or merit_2f, zylam, safari, sequestar (soil_drench)' },
        tree_dbh_in: { type: 'number', description: 'Tree trunk diameter at breast height (inches) for soil_drench' },
        shrub_height_ft: { type: 'number', description: 'Single shrub or sago height (feet) for soil_drench' },
      },
      required: ['calc'],
    },
  },
  ...accountReads.tools,
];


// ─── EXECUTION ──────────────────────────────────────────────────

// A technician may only read customers on their OWN CURRENT route. Admin/
// unscoped callers (no techId) are unrestricted. Customer-reading tech tools
// take a customer_id/name straight from the caller, so without this a
// technician could enumerate any customer's address, CRM notes, and gate/
// lockbox codes. This is the canonical current-assignment policy from
// admin-customers.js (PR #2847): a real assignment must be non-terminal and
// dated within the ET access window — a cancelled visit or a years-old
// completion never authorizes access.
const TECH_ACCESS_DEAD_STATUSES = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
const TECH_ACCESS_WINDOW_DAYS = 7;

// The customer_ids currently on this technician's route: a non-terminal
// scheduled visit dated within the ET access window. Bounded by the tech's
// route (~dozens), so it is safe to constrain the customer lookup with it.
async function assignedCustomerIds(techId) {
  const cutoff = etDateString(addETDays(new Date(), -TECH_ACCESS_WINDOW_DAYS));
  const rows = await db('scheduled_services')
    .distinct('customer_id')
    .where('technician_id', techId)
    .whereNotIn('status', TECH_ACCESS_DEAD_STATUSES)
    .where('scheduled_date', '>=', cutoff);
  return rows.map((r) => r.customer_id);
}

// Resolve the customer a tech tool is asking about, returning one only if the
// caller is authorized to read it. The assignment constraint is applied IN SQL
// (whereIn the technician's assigned ids) with a LIMIT-1 .first(), so a caller-
// controlled name wildcard can't load the whole customers table and a name that
// matches several customers still resolves to the technician's own. Admin/
// unscoped callers (no techId) are unrestricted. Returns null → generic
// "not found".
async function resolveAuthorizedCustomer(input, techId) {
  let ids = null;
  if (techId) {
    ids = await assignedCustomerIds(techId);
    if (ids.length === 0) return null;
  }
  const scoped = (q) => (techId ? q.whereIn('id', ids) : q);

  if (input.customer_id) {
    return (await scoped(db('customers').where('id', input.customer_id)).first()) || null;
  }
  if (input.customer_name) return customerByName(String(input.customer_name).trim(), scoped);
  if (input.service_id) {
    const svc = await db('scheduled_services').where('id', input.service_id).first();
    if (!svc) return null;
    return (await scoped(db('customers').where('id', svc.customer_id)).first()) || null;
  }
  return null;
}

// The answer when a name fits several customers. Thrown, so no caller of resolveAuthorizedCustomer can go on with a guess.
class WhichCustomer extends Error {
  constructor(rows) {
    super('More than one customer matches.');
    this.answer = {
      choices: rows.map((row) => ({ customer_id: row.id, name: `${row.first_name} ${row.last_name || ''}`.trim(), address: formatAddress(effectiveServiceAddress({}, row)) })),
      message: 'More than one customer matches. Ask which one, naming each address, then call again with that customer_id.',
    };
  }
}

const NAME_CHOICES = 8;
const FULL_NAME_SQL = "TRIM(first_name || ' ' || COALESCE(last_name, ''))";

// The full name as said beats a first or last name, which beats part of one ("Ann" is not Hannah while there is an Ann).
async function customerByName(name, scoped) {
  const part = `%${name}%`;
  const rows = await scoped(db('customers').whereNull('deleted_at').where(function () {
    this.whereILike('first_name', part).orWhereILike('last_name', part).orWhereRaw(`${FULL_NAME_SQL} ILIKE ?`, [part]);
  })).orderByRaw(`(LOWER(${FULL_NAME_SQL}) = LOWER(?)) DESC, (LOWER(?) IN (LOWER(TRIM(first_name)), LOWER(TRIM(last_name)))) DESC NULLS LAST, last_name, first_name`, [name, name])
    .limit(NAME_CHOICES);
  const same = (value) => String(value || '').trim().toLowerCase() === name.toLowerCase();
  const full = rows.filter((row) => same(`${row.first_name} ${row.last_name || ''}`));
  const oneName = rows.filter((row) => same(row.first_name) || same(row.last_name));
  const found = [full, oneName, rows].find((matches) => matches.length) || [];
  if (found.length > 1) throw new WhichCustomer(found);
  return found[0] || null;
}

const TECH_TOOL_HANDLERS = {
  get_my_route: (input, { techContext, technician }) => getMyRoute(techContext.techId, techContext.techName, input.date, { technician }),
  get_stop_details: (input, { techId, technician, forTech }) => getStopDetails(input, techId, technician, forTech),
  get_service_history: (input, { techId, technician, forTech }) => getServiceHistory(input, techId, technician, forTech),
  get_product_info: (input, { forTech, technician, techId }) => getProductInfo(input.product_name, { forTech, truckOf: technician ? techId : null, gallons: input.water_gal, sqft: input.area_sqft }),
  get_protocol: (input, { technician }) => getProtocol(input, { technician }),
  get_mix_sheet: (input, { techId, technician }) => getMixSheet(input, { techId, technician }),
  check_customer_status: (input, { techId, technician }) => checkCustomerStatus(input, techId, { technician }),
  get_my_cart: (_input, { techId }) => require('./tech-cart-action').readMyCart(techId),
  search_knowledge_base: (input, { forTech, technician }) => searchKnowledgeBase(input.query, { forTech, technician }),
  search_staff_documents: (input, { technician }) => require('./staff-document-search').searchStaffDocuments(input, { technician }),
  get_weather_conditions: async ({ when }, { techId }) => (when === 'today' || when === 'tomorrow'
    ? hoursAhead(when, await weatherStopPoint(techId, forecastDay(when)), SERVICE_AREA_DEFAULT_LOCATION) : getWeatherConditions(techId)),
  get_my_truck_kit: (_input, { techContext }) => getMyTruckKit(techContext),
  get_lawn_stop_context: (input, { techId, technician, forTech }) => require('./lawn-field-tools').getLawnStopContext(input, {
    techId, technician, forTech, resolveAuthorizedCustomer, isMlUnit,
  }),
  ...Object.fromEntries(Object.entries(accountReads.handlers).map(([name, run]) => [
    name, (input, { techId, technician }) => run(input, { techId, technician, resolveAuthorizedCustomer }),
  ])),
  get_mix_coach: (input, { techId, technician }) => require('./mix-coach-tools').getMixCoach(input, {
    techId, technician,
  }),
};

async function executeTechTool(toolName, input, techContext) {
  try {
    const techId = techContext?.techId || null;
    // A technician's request carries a tech context (techId, even when null);
    // an admin workflow that borrows these reads (Agent Estimate) passes an
    // empty one and keeps the catalog's exact label rates.
    const forTech = Boolean(techContext) && 'techId' in techContext;
    // A technician login, as against the owner reading through the tech rail
    // (the route stamps techRole 'admin' on that context). A tech context with
    // no role counts as a technician: this fails closed.
    const technician = forTech && techContext.techRole !== 'admin';
    const handler = Object.hasOwn(TECH_TOOL_HANDLERS, toolName) ? TECH_TOOL_HANDLERS[toolName] : null;
    return handler ? await handler(input, { techContext, techId, technician, forTech }) : { error: `Unknown tech tool: ${toolName}` };
  } catch (err) {
    if (err instanceof WhichCustomer) return err.answer;
    logger.error(`[intelligence-bar:tech] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

// A technician reads a visit's notes with its access codes only inside the shared window (yesterday through tomorrow).
function visitNotes(visit, day, { technician, techId }) {
  const { technicianMayReadVisitAccessCodes, redactFreeTextAccessCodes } = require('../technician-visit-scope');
  if (!technician || !techId || technicianMayReadVisitAccessCodes(
    { techRole: 'technician', technicianId: techId },
    { technician_id: techId, status: visit.status, scheduled_date: day },
  )) return visit.notes;
  return redactFreeTextAccessCodes(visit.notes);
}

async function getMyRoute(techId, techName, date, { technician = false } = {}) {
  const d = date || etDateString();

  let query = db('scheduled_services')
    .where({ 'scheduled_services.scheduled_date': d })
    .whereNotIn('scheduled_services.status', ['cancelled'])
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select(
      'scheduled_services.id', 'scheduled_services.service_type', 'scheduled_services.status',
      'scheduled_services.window_start', 'scheduled_services.window_end',
      'scheduled_services.route_order', 'scheduled_services.notes',
      'customers.id as customer_id', 'customers.first_name', 'customers.last_name',
      'customers.address_line1', 'customers.address_line2', 'customers.city', 'customers.state', 'customers.zip',
      'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city', 'scheduled_services.service_address_state', 'scheduled_services.service_address_zip',
      'customers.phone', 'customers.waveguard_tier', 'customers.lawn_type',
    )
    .orderByRaw('COALESCE(route_order, 999), window_start');

  // Filter to this tech if we have their ID
  if (techId) {
    query = query.where('scheduled_services.technician_id', techId);
    // A technician reads the same current/recent window the schedule route
    // applies: no dead rows (rescheduled, skipped, no-show) and nothing older
    // than the access window.
    if (technician) technicianCurrentVisitFilter({ techRole: 'technician', technicianId: techId }, query);
  } else if (techName) {
    query = query.leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
      .whereILike('technicians.name', `%${techName}%`);
  }

  const stops = await query;
  const routeStopNotes = (s) => visitNotes(s, d, { technician, techId });
  const completed = stops.filter(s => s.status === 'completed').length;
  const remainingStops = stops.filter(s => !TERMINAL_APPOINTMENT_STATUSES.includes(s.status));
  const nextStop = remainingStops[0];
  // A stop moved later after its customer was told: the window that customer still has.
  const told = await require('../scheduling/told-window').toldStarts(db, stops.map(s => ({ ...s, scheduled_date: d })));
  const toldWindow = (s) => (told.has(String(s.id)) ? { customer_told_window: arrivalWindowRange(told.get(String(s.id))) } : {});

  return {
    date: d,
    total_stops: stops.length,
    completed,
    remaining: remainingStops.length,
    next_stop: nextStop ? {
      id: nextStop.id,
      customer: `${nextStop.first_name} ${nextStop.last_name}`,
      address: formatAddress(effectiveServiceAddress(nextStop, nextStop)),
      service_type: nextStop.service_type,
      time_window: nextStop.window_start || null,
      ...toldWindow(nextStop),
      notes: routeStopNotes(nextStop),
      tier: nextStop.waveguard_tier,
      phone: nextStop.phone,
    } : null,
    stops: stops.map((s, i) => ({
      order: s.route_order || i + 1,
      id: s.id,
      customer_id: s.customer_id,
      customer: `${s.first_name} ${s.last_name}`,
      address: formatAddress(effectiveServiceAddress(s, s)),
      service_type: s.service_type,
      status: s.status,
      time_window: s.window_start || null,
      ...toldWindow(s),
      tier: s.waveguard_tier,
      notes: routeStopNotes(s),
    })),
  };
}


// CRM notes can hold call-derived lines (a second contact named on a call, the
// caller-ID line quoting the caller); the customer page withholds them from a technician.
const crmNotesField = (customer, technician) => (technician ? {} : { notes: customer.crm_notes });

function shapeRawPrefsForStop(prefs) {
  if (!prefs) return null;
  return {
    neighborhood_gate_code: prefs.neighborhood_gate_code ?? null,
    property_gate_code: prefs.property_gate_code ?? null,
    garage_code: prefs.garage_code ?? null,
    lockbox_code: prefs.lockbox_code ?? null,
    parking_notes: prefs.parking_notes ?? null,
    side_gate_access: prefs.side_gate_access ?? null,
    access_notes: prefs.access_notes ?? null,
    pet_count: prefs.pet_count,
    pet_details: prefs.pet_details,
    pets_secured_plan: prefs.pets_secured_plan,
    special_instructions: prefs.special_instructions,
  };
}

async function resolveStopPropertyAccess({ customer, todayService, techId, today }) {
  const {
    TECH_ACCESS_CODE_ENDED_STATUSES,
    isVisitLiveForTechAccess,
    sameHomeForTechVisitPrefs,
    stripAccessCodePrefs,
    stripAccessCodesFromBriefBlock,
  } = require('../technician-visit-scope');
  const PrevisitBrief = require('../previsit-brief');
  const visitLive = !!todayService
    && !TECH_ACCESS_CODE_ENDED_STATUSES.includes(String(todayService.status || 'pending').toLowerCase());
  const recheckLiveAndHome = async () => {
    if (!techId) return { ok: true, sameHome: true };
    const stillLive = await isVisitLiveForTechAccess(db, {
      visitId: todayService.id, techId, customerId: customer.id, today, visit: todayService,
    });
    if (!stillLive) return { ok: false, sameHome: false };
    const sameHome = await sameHomeForTechVisitPrefs(db, techId, customer.id, todayService, customer);
    return { ok: true, sameHome };
  };
  if (PrevisitBrief.visitFactsGateEnabled()) {
    if (!todayService || (techId && !visitLive)) return { lostOwnership: false, property: null };
    const facts = await PrevisitBrief.deterministicVisitFacts(todayService).catch(() => null);
    const recheck = await recheckLiveAndHome();
    if (!recheck.ok) return { lostOwnership: true, property: null };
    const access = facts?.access || null;
    return { lostOwnership: false, property: recheck.sameHome ? access : stripAccessCodesFromBriefBlock(access) };
  }
  if (techId && !visitLive) return { lostOwnership: false, property: null };
  const prefs = await require('../call-notes-by-house').loadPrefsForVisit(db, await db('property_preferences').where({ customer_id: customer.id }).first());
  const recheck = techId ? await recheckLiveAndHome() : { ok: true, sameHome: true };
  if (!recheck.ok) return { lostOwnership: true, property: null };
  return { lostOwnership: false, property: shapeRawPrefsForStop(recheck.sameHome ? prefs : stripAccessCodePrefs(prefs)) };
}

// The next visits after today, the caller's own when it is a technician's request; one named by id comes alone.
async function upcomingVisits(customer, { serviceId, todayService }, { techId, technician }) {
  const named = serviceId && !todayService ? { id: serviceId } : {};
  const query = db('scheduled_services').where({ customer_id: customer.id, ...(techId ? { technician_id: techId } : {}), ...named })
    .where('scheduled_date', '>', etDateString())
    .whereNotIn('status', [...new Set([...TERMINAL_APPOINTMENT_STATUSES, ...TECH_ACCESS_DEAD_STATUSES])]);
  const rows = await query.orderBy([{ column: 'scheduled_date' }, { column: 'window_start' }]).limit(3).select('*');
  return rows.map((visit) => ({
    id: visit.id, date: dateOnlyString(visit.scheduled_date), service_type: visit.service_type, time_window: visit.window_start || null,
    address: formatAddress(effectiveServiceAddress(visit, customer)), notes: visitNotes(visit, visit.scheduled_date, { technician, techId }),
  }));
}

async function getStopDetails(input, techId = null, technician = false, forTech = false) {
  // Resolves only a customer this technician is authorized to read; an
  // unauthorized or missing match both return the generic not-found below so a
  // technician can't probe for customers assigned to someone else.
  const customer = await resolveAuthorizedCustomer(input, techId);
  if (!customer) return { error: 'Customer not found' };

  // Last 3 services
  const history = await db('service_records')
    .where({ customer_id: customer.id, status: 'completed' })
    .orderBy('service_date', 'desc').limit(3)
    .select(SERVICE_RECORD_COLUMNS);
  const historyFacts = await loadServiceRecordFacts(history, { hideUnit: forTech ? isMlUnit : null, technician, customerId: customer.id });

  // Today's scheduled service — tech callers see only THEIR visit for this
  // customer (the same-day row can belong to another technician); admin/
  // unscoped callers (no techId) stay unrestricted.
  const today = etDateString();
  // Dead rows (rescheduled/skipped/no-show/canceled) are not a live visit —
  // they must neither display as today's service nor release access codes.
  const todayQuery = db('scheduled_services')
    .where({ customer_id: customer.id, scheduled_date: today })
    .whereNotIn('status', TECH_ACCESS_DEAD_STATUSES);
  if (techId) todayQuery.where('technician_id', techId);
  // A caller asking about a SPECIFIC stop gets that stop — with several
  // live services today an unordered .first() could ground the answer
  // (facts, notes, alerts) in a sibling service.
  if (input.service_id) todayQuery.where('id', input.service_id);
  const todayService = await todayQuery.first();
  let addressService = todayService;
  if (input.service_id && !addressService) {
    const requested = db('scheduled_services').where({ id: input.service_id, customer_id: customer.id })
      .whereNotIn('status', TECH_ACCESS_DEAD_STATUSES);
    if (techId) requested.where('technician_id', techId);
    addressService = await requested.first();
    if (!addressService) return { error: 'Customer not found' };
  }


  const accessResult = await resolveStopPropertyAccess({ customer, todayService, techId, today });
  if (accessResult.lostOwnership) return { error: 'Customer not found' };
  const { property } = accessResult;
  const { TECH_ACCESS_CODE_ENDED_STATUSES, redactFreeTextAccessCodes } = require('../technician-visit-scope');
  const todayServiceLive = !!todayService
    && !TECH_ACCESS_CODE_ENDED_STATUSES.includes(String(todayService.status || 'pending').toLowerCase());

  return {
    customer: {
      name: `${customer.first_name} ${customer.last_name}`,
      phone: customer.phone,
      address: formatAddress(effectiveServiceAddress(addressService || {}, customer)),
      tier: customer.waveguard_tier,
      lawn_type: customer.lawn_type,
      property_sqft: customer.property_sqft,
      lot_sqft: customer.lot_sqft,
      ...crmNotesField(customer, technician),
    },
    property,
    todays_service: todayService ? {
      id: todayService.id,
      service_type: todayService.service_type,
      notes: (techId && !todayServiceLive) ? redactFreeTextAccessCodes(todayService.notes) : todayService.notes,
      time_window: todayService.window_start,
    } : null,
    upcoming_visits: await upcomingVisits(customer, { serviceId: input.service_id, todayService }, { techId, technician }),
    recent_history: history.map(h => ({
      date: h.service_date,
      type: h.service_type,
      notes: historyFacts.notesFor(h),
      products: historyFacts.productsFor(h),
      tech: historyFacts.technicianFor(h),
    })),
  };
}


async function getServiceHistory(input, techId = null, technician = false, forTech = false) {
  const { service_type, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 5, 20);

  const customer = await resolveAuthorizedCustomer(input, techId);
  if (!customer) return { error: 'Customer not found' };

  let query = db('service_records').where({ customer_id: customer.id, status: 'completed' })
    .orderBy('service_date', 'desc').limit(limit);

  if (service_type) query = query.whereILike('service_type', `%${service_type}%`);

  const records = await query.select(SERVICE_RECORD_COLUMNS);
  const totals = await matchingTotals(query, { returned: records.length, limit });
  const facts = await loadServiceRecordFacts(records, { hideUnit: forTech ? isMlUnit : null, technician, customerId: customer.id });

  return {
    customer: `${customer.first_name} ${customer.last_name}`,
    services: records.map(r => ({
      date: r.service_date,
      type: r.service_type,
      tech: facts.technicianFor(r),
      notes: facts.notesFor(r),
      products: facts.productsFor(r),
      duration: r.labor_hours ? `${(parseFloat(r.labor_hours) * 60).toFixed(0)} min` : null,
    })),
    total_records: totals.total,
    has_more: totals.has_more,
  };
}


// A unit whose base is mL ("ml", "ml/gal", "ml/inch dbh").
const isMlUnit = (unit) => normalizeInventoryUnit(baseQuantityUnit(unit)) === 'ml';

// Several catalog rows can share a name fragment ("Alpine", "Advion"), and
// retired rows stay in the table, so the first ILIKE hit could be the wrong
// product or a retired one with no rate. An exact name wins; one active match
// is used; several come back as candidates for the model to ask about, never
// a guess.
const MAX_PRODUCT_CANDIDATES = 8;

function pickProduct(rows, productName, aliasProducts = []) {
  const target = String(productName || '').trim().toLowerCase();
  const active = rows.filter((row) => row.active !== false);
  const exact = active.find((row) => String(row.name || '').trim().toLowerCase() === target);
  if (exact) return { product: exact };
  // A retired name kept as an alias ("Demand CS Insecticide") resolves to
  // its active keeper before any name-fragment guess or retired fallback.
  if (aliasProducts.length === 1) return { product: aliasProducts[0] };
  const pool = aliasProducts.length > 1 ? aliasProducts : active;
  if (pool.length === 1) return { product: pool[0] };
  if (pool.length > 1) {
    return {
      result: {
        ambiguous: true,
        message: `Several products match "${productName}". Ask which one before giving any rate or mix.`,
        candidates: pool.slice(0, MAX_PRODUCT_CANDIDATES).map((row) => row.name),
        more_matches: pool.length > MAX_PRODUCT_CANDIDATES ? pool.length - MAX_PRODUCT_CANDIDATES : undefined,
      },
    };
  }
  if (rows.length) {
    return {
      result: {
        error: `"${productName}" is not in the active product catalog. Check the current label before applying.`,
        retired_matches: rows.slice(0, MAX_PRODUCT_CANDIDATES).map((row) => row.name),
      },
    };
  }
  return { result: { error: `Product "${productName}" not found` } };
}

const isPresent = (value) => value != null && value !== '';

// The visit the mix sheet is for: the one asked for when it is this technician's, else the stop they are at or go to next.
async function mixSheetStop(input, { techId, technician }) {
  const columns = ['scheduled_services.id', 'scheduled_services.service_type', 'scheduled_services.scheduled_date', 'scheduled_services.window_start'];
  const mine = () => technicianCurrentVisitFilter({ techRole: technician ? 'technician' : 'admin', technicianId: techId }, db('scheduled_services'));
  if (input.service_id) return { stop: await mine().where('scheduled_services.id', input.service_id).first(columns) };
  if (!input.customer_id && !input.customer_name) return { stop: await require('../tech-instant-answers').pickStop(db, techId) };
  const customer = await resolveAuthorizedCustomer(input, techId);
  if (!customer) return { stop: null };
  const open = await mine().where('scheduled_services.customer_id', customer.id)
    .where('scheduled_services.scheduled_date', '>=', etDateString())
    .whereNotIn('scheduled_services.status', TERMINAL_APPOINTMENT_STATUSES)
    .orderBy(['scheduled_services.scheduled_date', 'scheduled_services.window_start']).limit(10).select(columns);
  const sameDay = open.filter((visit) => dateOnlyString(visit.scheduled_date) === dateOnlyString(open[0].scheduled_date));
  return sameDay.length > 1 ? { choices: sameDay } : { stop: open[0] };
}

const mixSheetVisit = (visit) => ({ service_id: visit.id, service: visit.service_type, date: dateOnlyString(visit.scheduled_date) });

async function getMixSheet(input, scope) {
  const { stop, choices } = await mixSheetStop(input, scope);
  if (choices) return { choices: choices.map(mixSheetVisit), message: 'More than one visit that day. Ask which one.' };
  if (!stop) return { error: 'No open stop on your route matches that.' };
  const sheet = await require('../stop-mix-sheet').stopMixSheet(stop.id, { productWarnings: false });
  return sheet ? { stop: mixSheetVisit(stop), ...sheet } : { error: 'The mix sheet could not be read. Open the stop\'s Job tab.' };
}

// What the office counted, as the stock record has it, for a technician. Never a price.
function onHandText(product, forTech) {
  if (!forTech) return undefined;
  const amount = product.inventory_on_hand;
  if (!isPresent(amount) || !product.inventory_unit) return 'Not counted yet. Ask the office.';
  if (Number(amount) < 0) return 'The count is wrong on file. Ask the office.';
  if (isMlUnit(product.inventory_unit)) return 'The count is kept in another unit. Ask the office.';
  return `${Number(amount)} ${String(product.inventory_unit).replace(/_/g, ' ')}`;
}

// A product hidden from technicians (one Florida does not list, or office-only) is never named or described on a tech screen.
const catalogFor = (forTech) => ({ active: true, ...(forTech && { tech_selectable: true }) });
// The product this reader's words name, or what to say instead.
function pickFor(forTech, rows, productName, aliasProducts) {
  const { product, result } = pickProduct(rows, productName, aliasProducts);
  if (!forTech) return { product, result };
  if (product?.tech_selectable === false) return { result: { error: `"${productName}" is not a product technicians use. Do not apply it. Ask the office.`, hidden: true } };
  const hidden = new Set([...rows, ...aliasProducts].filter((row) => row.tech_selectable === false).map((row) => row.name));
  const lists = ['candidates', 'retired_matches'].filter((key) => result?.[key]).map((key) => [key, result[key].filter((name) => !hidden.has(name))]);
  return { product, result: result && { ...result, ...Object.fromEntries(lists) } };
}

// Nothing has that name: the close spellings to ask about, never a rate for one of them.
async function closeNamesResult(productName, result, forTech) {
  if (result.ambiguous || result.hidden) return result;
  const rows = await db('products_catalog').where(catalogFor(forTech)).select('name');
  const close = closeProductNames(productName, rows.map((row) => row.name));
  return close.length ? { ...result, close_names: close } : result;
}

// Label/SDS-derived safety fields so the model states grounded PPE / re-entry
// instead of recalling them from training memory. Null fields are omitted so
// the model doesn't read a blank as "none required".
function productSafety(product) {
  return {
    signal_word: product.signal_word || undefined,
    ppe: product.ppe_text || undefined,
    reentry: product.reentry_text || product.reentry_summary || undefined,
    // Only surface a positive REI as a number. rei_hours = 0 is the residential
    // "until sprays have dried" value, NOT "0 hours" — exposing the bare 0 to the
    // model would read as an immediate re-entry. The until-dry meaning is carried
    // by `reentry` text instead.
    rei_hours: product.rei_hours > 0 ? product.rei_hours : undefined,
    rainfast_minutes: product.rainfast_minutes != null ? product.rainfast_minutes : undefined,
    // irrigation_required records only whether watering-in is REQUIRED. A false
    // value means "not required" — NOT "prohibited" (many liquid fertilizers are
    // seeded false yet benefit from watering in). Never turn it into a do-not-
    // water instruction the label doesn't back; the customer report path makes
    // the same call. irrigation_notes carries any real label nuance.
    watering_in: product.irrigation_required === true
      ? 'Water in after application'
      : (product.irrigation_notes
          ? String(product.irrigation_notes)
          : (product.irrigation_required === false
              ? 'Watering-in not required per the label'
              : undefined)),
    epa_reg_number: product.epa_reg_number || product.epa_registration_number || undefined,
    label_url: product.label_url || undefined,
    sds_url: product.sds_url || undefined,
  };
}

async function getProductInfo(productName, { forTech = false, truckOf = null, gallons, sqft } = {}) {
  // Every match is read: an exact name or a second active match beyond a
  // row cap would otherwise be missed. Only the candidate list is capped.
  const rows = await db('products_catalog')
    .whereILike('name', `%${productName}%`)
    .orderBy('name');
  // Aliases resolve through the purchase matcher's own rule.
  const aliasProducts = activeProductsForAlias(productName, await loadActiveAliasRows(db));
  const { product, result } = pickFor(forTech, rows || [], productName, aliasProducts);
  if (!product) return closeNamesResult(productName, result, forTech);
  const [onTruck] = await require('../truck-limits').withOwnStock(truckOf, [product]);
  const rateCard = productRateCard(product, { gallons, sqft, forTech });

  // For a technician, a label rate is left out when the catalog keeps it in
  // mL (owner ruling: nothing a tech reads is in mL; the completion forms
  // leave the same rates blank) or when the label is not verified (the job
  // card's contract), so the tech is sent to the label. Every rate for an
  // admin workflow reads as stored.
  const withheldRate = forTech && (isMlUnit(product.default_unit) || !product.label_verified_at);

  return {
    name: product.name,
    category: product.category,
    active_ingredient: product.active_ingredient,
    moa_group: product.moa_group,
    formulation: product.formulation,
    container_size: product.container_size,
    default_rate: withheldRate ? null : product.default_rate,
    default_unit: withheldRate ? null : product.default_unit,
    // A blank rate must never invite a number from memory.
    rate_note: withheldRate || !isPresent(product.default_rate)
      ? 'No rate available here. Check the current label before mixing.'
      : undefined,
    ...rateCard,
    sku: product.sku,
    on_hand: onHandText(onTruck, forTech),
    safety: productSafety(product),
  };
}


async function getProtocol(input, { technician = false } = {}) {
  try {
    const protocol = readProtocol(input);
    // Same projection as the Protocols page: owner-only job costs and priced lines go.
    return technician ? deepStripPriceTokens(stripOwnerOnlyProtocolCostFields(protocol)) : protocol;
  } catch {
    return { error: 'Protocols config not available' };
  }
}


async function checkCustomerStatus(input, techId = null, { technician = false } = {}) {
  const customer = await resolveAuthorizedCustomer(input, techId);
  if (!customer) return { error: 'Customer not found' };

  const lastService = await db('service_records')
    .where({ customer_id: customer.id, status: 'completed' })
    .orderBy('service_date', 'desc').first();
  const lastServiceFact = lastService ? { date: lastService.service_date, type: lastService.service_type } : null;

  // The customer page gives a technician no balance, health score, churn risk
  // or CRM notes; this tool matches it.
  if (technician) {
    return {
      name: `${customer.first_name} ${customer.last_name}`,
      tier: customer.waveguard_tier || 'None',
      active: customer.active,
      last_service: lastServiceFact,
      member_since: customer.member_since,
    };
  }

  // Shared feed-grade balance (visit-context/balance.js). The previous inline
  // query omitted the payer_id exclusion, so third-party-billed AR showed up
  // here as the homeowner's balance.
  const openInvoices = await openInvoiceFacts(customer.id, { db });

  const health = await db('customer_health_scores')
    .where({ customer_id: customer.id })
    .orderByRaw('scored_at DESC NULLS LAST, created_at DESC').first();

  return {
    name: `${customer.first_name} ${customer.last_name}`,
    tier: customer.waveguard_tier || 'None',
    active: customer.active,
    balance_owed: openInvoices.balance,
    health_score: health?.overall_score || null,
    churn_risk: health?.churn_risk || null,
    last_service: lastServiceFact,
    member_since: customer.member_since,
    notes: customer.crm_notes,
  };
}


// Every reader of a product page gets its label rate exactly as the catalog
// states it ("Default Rate: 5-10 ml/gal", knowledge-base.js autoSync); a
// technician's search leaves out one in mL (owner ruling: nothing a tech
// reads is in mL), the same rate get_product_info leaves out for a tech.
function withoutMlLabelRate(content) {
  return String(content).split('\n').filter((line) => !(
    line.startsWith('Default Rate: ') && line.slice('Default Rate: '.length).trim().split(/\s+/).some(isMlUnit)
  )).join('\n');
}

// Long enough to carry every non-lawn program page whole (the longest,
// termite, renders about 2,000 characters).
const PROTOCOL_SNIPPET_CHARS = 2500;
const PROTOCOL_DETAIL_CHARS = 1000; // of the same 2,500
const ARTICLE_SNIPPET_CHARS = 1500;

const PROTOCOL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'what', 'how', 'when', 'can', 'are', 'our',
  'does', 'from', 'that', 'this', 'about', 'into', 'have', 'your', 'should',
]);

function extractQueryTokens(query) {
  const rawTokens = String(query || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const filtered = [...new Set(rawTokens.filter((t) => t.length >= 3 && !PROTOCOL_STOP_WORDS.has(t)))];
  if (filtered.length > 0) return filtered;
  return [...new Set(rawTokens.filter((t) => t.length >= 2))];
}

function tokenVariants(token) {
  const variants = [token];
  if (token.length >= 5 && token.endsWith('s')) variants.push(token.slice(0, -1));
  if (token.length >= 6 && token.endsWith('ing')) variants.push(token.slice(0, -3));
  return variants;
}

function findTokenIndex(lowerText, token) {
  let best = -1;
  for (const v of tokenVariants(token)) {
    const idx = lowerText.indexOf(v);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

function countTokenMatches(lowerText, token) {
  let best = 0;
  for (const v of tokenVariants(token)) {
    const parts = lowerText.split(v).length - 1;
    if (parts > best) best = parts;
  }
  return best;
}

function scoreSection(section, tokens) {
  const lower = section.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    const hits = countTokenMatches(lower, token);
    if (hits > 0) score += 10 + Math.min(hits, 5);
  }
  return score;
}

function windowAroundMatch(text, tokens, maxChars) {
  const str = String(text);
  const lower = str.toLowerCase();
  let earliest = -1;
  for (const token of tokens) {
    const idx = findTokenIndex(lower, token);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) earliest = idx;
  }
  if (earliest === -1) return Array.from(str).slice(0, maxChars).join('');
  const minStart = Math.max(0, earliest - Math.floor(maxChars / 3));
  const nlStart = minStart > 0 ? str.lastIndexOf('\n', minStart) : -1;
  const start = nlStart !== -1 && (earliest - nlStart) <= Math.floor(maxChars / 2) ? nlStart + 1 : minStart;
  return Array.from(str.slice(start)).slice(0, maxChars).join('');
}

function fitsWithinChars(sections, chosenSet, maxChars) {
  const text = sections.filter((_, i) => chosenSet.has(i)).join('\n');
  return Array.from(text).length <= maxChars;
}

function extractProtocolSnippet(text, query, maxChars = PROTOCOL_SNIPPET_CHARS) {
  if (text == null) return null;
  const str = String(text);
  if (Array.from(str).length <= maxChars) return str;

  const tokens = extractQueryTokens(query);
  const sections = str.split(/\n(?=#{2,3}\s+)/);
  if (sections.length <= 1 || tokens.length === 0) {
    return windowAroundMatch(str, tokens, maxChars);
  }

  const scored = sections
    .map((section, idx) => ({ idx, score: scoreSection(section, tokens) }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  if (scored[0].score === 0) return Array.from(str).slice(0, maxChars).join('');
  if (Array.from(sections[scored[0].idx]).length > maxChars) {
    return windowAroundMatch(sections[scored[0].idx], tokens, maxChars);
  }

  const chosen = new Set();
  for (const entry of scored) {
    if (entry.score <= 0) break;
    chosen.add(entry.idx);
    if (!fitsWithinChars(sections, chosen, maxChars)) chosen.delete(entry.idx);
  }
  for (let i = 0; i < sections.length; i += 1) {
    if (chosen.has(i)) continue;
    chosen.add(i);
    if (!fitsWithinChars(sections, chosen, maxChars)) chosen.delete(i);
  }

  const joined = sections.filter((_, i) => chosen.has(i)).join('\n');
  return Array.from(joined).slice(0, maxChars).join('');
}

function selectLinesWithinBudget(lines, tokens, maxChars) {
  if (!lines.length || maxChars <= 0) return '';
  const all = lines.join('\n');
  if (Array.from(all).length <= maxChars) return all;
  const scored = lines
    .map((line, idx) => ({ idx, score: scoreSection(line, tokens) }))
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const chosen = new Set();
  for (const entry of scored) {
    if (entry.score <= 0) break;
    chosen.add(entry.idx);
    if (!fitsWithinChars(lines, chosen, maxChars)) chosen.delete(entry.idx);
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (chosen.has(i)) continue;
    chosen.add(i);
    if (!fitsWithinChars(lines, chosen, maxChars)) chosen.delete(i);
  }
  if (chosen.size === 0) return windowAroundMatch(lines[scored[0].idx], tokens, maxChars);
  return lines.filter((_, i) => chosen.has(i)).join('\n');
}

function formatLiveProtocolSnippet(safe, fullKey, query, { forTech, maxChars = PROTOCOL_SNIPPET_CHARS }) {
  const clean = (s) => (forTech ? withoutMlLabelRate(s) : s);
  const header = clean(`**${safe.name || fullKey}**`);
  const notes = (Array.isArray(safe.notes) ? safe.notes : []).map(clean).filter(Boolean);
  const visits = safe.visits
    .map((v) => clean(`Visit ${v.visit}${v.month ? ` (${v.month})` : ''}: ${v.primary || ''}`))
    .filter(Boolean);
  const full = [header, ...notes, ...visits].join('\n');
  if (Array.from(full).length <= maxChars) return full;

  const tokens = extractQueryTokens(query);
  const remainingAfterHeader = Math.max(0, maxChars - Array.from(header).length - 1);
  const visitBudget = notes.length ? Math.floor(remainingAfterHeader * 0.45) : remainingAfterHeader;
  const chosenVisits = selectLinesWithinBudget(visits, tokens, visitBudget);
  const noteBudget = Math.max(
    0,
    remainingAfterHeader - (chosenVisits ? Array.from(chosenVisits).length + 1 : 0),
  );
  const chosenNotes = selectLinesWithinBudget(notes, tokens, noteBudget);
  const joined = [header, chosenVisits, chosenNotes].filter(Boolean).join('\n');
  return Array.from(joined).slice(0, maxChars).join('');
}

// The words to pick a part by: the question's, or the matched passage's when the text has none of the question's.
const wordsToFind = (text, query, passage) => (passage && !scoreSection(text, extractQueryTokens(query)) ? passage : query);

// Safety rules, then each visit's second steps and notes: the lines the question matches first, then as many as fit.
function protocolDetail(safe, query, found) {
  const lines = [
    ...(Array.isArray(safe.safety_rules) ? safe.safety_rules : []).map((rule) => `Safety: ${rule}`),
    ...safe.visits.flatMap((v) => [v.secondary, v.notes].filter(Boolean)
      .flatMap((text) => String(text).split('\n')).map((line) => `Visit ${v.visit}: ${line}`)),
  ];
  return `\n${selectLinesWithinBudget(lines, extractQueryTokens(wordsToFind(lines.join('\n'), query, found.snippet)), PROTOCOL_DETAIL_CHARS)}`;
}

function formatLiveProductSnippet(product, { forTech, technician }) {
  const withheldRate = forTech && (isMlUnit(product.default_unit) || !product.label_verified_at);
  const lines = [
    `**${product.name}**`,
    product.active_ingredient ? `Active Ingredient: ${product.active_ingredient}` : null,
    product.moa_group ? `MOA Group: ${product.moa_group}` : null,
    product.formulation ? `Formulation: ${product.formulation}` : null,
    !withheldRate && product.default_rate ? `Default Rate: ${product.default_rate}${product.default_unit ? ` ${product.default_unit}` : ''}` : null,
    product.signal_word ? `Signal Word: ${product.signal_word}` : null,
    product.rei_hours > 0 ? `REI: ${product.rei_hours} hours` : null,
    product.pollinator_precautions ? `Pollinator Precautions: ${product.pollinator_precautions}` : null,
  ].filter(Boolean);
  const raw = lines.join('\n');
  const cleaned = technician ? technicianText(raw) : raw;
  return Array.from(forTech ? withoutMlLabelRate(cleaned) : cleaned).slice(0, 300).join('');
}

const PRODUCT_COLUMNS = [
  'id', 'name', 'category', 'active_ingredient', 'moa_group', 'formulation',
  'default_rate', 'default_unit', 'signal_word', 'rei_hours',
  'pollinator_precautions', 'label_verified_at', ...PRODUCT_LABEL_COLUMNS,
];

function productResult(row, query, { forTech, technician }) {
  const label = extractProtocolSnippet(technician ? technicianText(productLabelText(row)) : productLabelText(row), query, ARTICLE_SNIPPET_CHARS);
  return {
    title: technician ? technicianText(row.name) : row.name,
    category: row.category || 'chemicals',
    snippet: [formatLiveProductSnippet(row, { forTech, technician }), label].filter(Boolean).join('\n'),
  };
}

async function searchLiveProducts(query, { forTech, technician }) {
  const needle = String(query || '').trim();
  if (needle.length < 3) return [];
  try {
    const q = db('products_catalog');
    if (typeof q.where !== 'function' || typeof q.whereILike !== 'function') return [];
    const rows = await q
      .where(catalogFor(forTech))
      .whereILike('name', `%${needle}%`)
      .orderBy('name')
      .limit(3)
      .select(...PRODUCT_COLUMNS);
    return (rows || []).map((row) => productResult(row, query, { forTech, technician }));
  } catch {
    return [];
  }
}

// `found`: the one protocol the meaning search found, read by its key and not by its name.
function searchLiveProtocols(query, { forTech, technician }, found = null) {
  const needle = String(query || '').trim().toLowerCase();
  if (needle.length < 3) return [];
  try {
    const protocols = {
      ...require('../../config/protocols.json'),
      lawn: require('../lawn-program').lawnProtocols(),
    };
    const hits = [];
    const walk = (node, keyPath) => {
      for (const [key, value] of Object.entries(node || {})) {
        if (!value || typeof value !== 'object') continue;
        const fullKey = keyPath ? `${keyPath}.${key}` : key;
        if (!Array.isArray(value.visits)) { walk(value, fullKey); continue; }
        const label = String(value.name || fullKey);
        if (found ? fullKey !== found.sourceId : ![label, fullKey].some((text) => text.toLowerCase().includes(needle))) continue;
        const safe = technician ? deepStripPriceTokens(stripOwnerOnlyProtocolCostFields(value)) : value;
        const detail = found ? protocolDetail(safe, query, found) : ''; // by its own name, nothing more was asked
        hits.push({
          title: technician ? technicianText(label) : label,
          category: 'protocols',
          snippet: `${formatLiveProtocolSnippet(safe, fullKey, query, { forTech, maxChars: PROTOCOL_SNIPPET_CHARS - detail.length })}${detail}`,
        });
      }
    };
    walk(protocols, '');
    return hits.slice(0, 2);
  } catch {
    return [];
  }
}

// What an article says about the question, for this reader. Null for a technician when it is not marked for them.
function articleResult(row, query, { forTech, technician }, passage = null) {
  if (technician && !technicianKnowledgeRow(row)) return null;
  const clean = (text) => (technician ? technicianText(text) : text);
  const content = row.content == null ? null : clean(forTech ? withoutMlLabelRate(row.content) : row.content);
  const room = row.category === 'protocols' ? PROTOCOL_SNIPPET_CHARS : ARTICLE_SNIPPET_CHARS;
  return { title: clean(row.title), category: row.category, snippet: content && extractProtocolSnippet(content, wordsToFind(content, query, passage), room) };
}

const MEANING_SOURCES = ['kb', 'protocol', 'product_label'];
// A slow embedding call gives way to the word search, well inside the bar's 60 seconds for a question.
const MEANING_WAIT_MS = 5000;

function articlesFor({ technician }) {
  const active = db('knowledge_base').where({ status: 'active' }).whereRaw('active IS NOT FALSE');
  return technician ? applyTechnicianKbScope(active) : active;
}

function productsFor({ forTech }) {
  return db('products_catalog').where({ active: true }).whereRaw(forTech ? 'tech_selectable IS NOT FALSE' : 'TRUE');
}

// The office's meaning search, over only what this tool already reads. It finds the record; the words always come from
// the live row or protocol, so who may see it, mL and price rules hold whatever the index stored overnight.
async function searchByMeaning(query, reader) {
  if (!isEnabled('hybridKnowledge')) return [];
  try {
    const found = await require('../knowledge-index/hybrid-search').hybridKnowledgeSearch(query, {
      limit: 8, sources: MEANING_SOURCES, embedTimeoutMs: MEANING_WAIT_MS, visibleToTechsOnly: reader.technician,
      eligible: { kb: () => articlesFor(reader).select('slug'), product_label: () => productsFor(reader).select(db.raw('id::text')) },
    });
    const hits = found?.results || [];
    const ids = (source) => hits.filter((hit) => hit.source === source).map((hit) => hit.sourceId);
    const [articles, products] = await Promise.all([
      articlesFor(reader).whereIn('slug', ids('kb')).select('slug', 'title', 'category', 'path', 'content', 'visible_to_techs', 'status', 'active'),
      productsFor(reader).whereIn('id', ids('product_label')).select(...PRODUCT_COLUMNS),
    ]);
    const read = {
      kb: (hit) => articles.filter((row) => row.slug === hit.sourceId).map((row) => articleResult(row, query, reader, hit.snippet)),
      product_label: (hit) => products.filter((row) => String(row.id) === hit.sourceId).map((row) => productResult(row, query, reader)),
      protocol: (hit) => searchLiveProtocols(query, reader, hit),
    };
    return hits.flatMap((hit) => read[hit.source](hit)).filter(Boolean);
  } catch (err) {
    logger.warn(`[intelligence-bar:tech] meaning search unavailable: ${err.message}`);
    return [];
  }
}

const RESULTS_BY_WORD = 5;
const RESULTS_WITH_MEANING = 8;

function firstOfEachTitle(rows) {
  const seen = new Set();
  return rows.filter(({ title }) => {
    const key = String(title || '').toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
}

async function searchArticles(query, reader) {
  const KnowledgeBridge = require('../knowledge-bridge');
  // A technician's search reads explicitly tech-visible articles only (owner ruling 2026-11-29).
  const { claudeopedia = [] } = await KnowledgeBridge.unifiedSearch(query, {
    limit: 5, trustedOnly: true,
    ...(reader.technician ? { visibleToTechsOnly: true } : {}),
  });
  const ids = claudeopedia.map((r) => r.id).filter(Boolean);
  const rows = ids.length
    ? await db('knowledge_base').whereIn('id', ids).select('id', 'path', 'content', 'visible_to_techs', 'status', 'active')
    : [];
  return claudeopedia.map((r) => {
    const row = rows.find(({ id }) => id === r.id);
    if (!row && reader.technician) return null;
    return articleResult({ ...row, title: r.title, category: r.category }, query, reader);
  }).filter(Boolean);
}

async function searchKnowledgeBase(query, reader = {}) {
  // Vendor price lines and dollar tokens never reach a technician's title or snippet.
  const clean = (text) => (reader.technician ? technicianText(text) : text);
  const species = searchApprovedSpecies(query).map((r) => ({ ...r, title: clean(r.title), snippet: clean(r.snippet) }));
  try {
    const [byWord, byMeaning] = await Promise.all([searchArticles(query, reader), searchByMeaning(query, reader)]);
    const named = byWord.length < RESULTS_BY_WORD || byMeaning.length
      ? [...(await searchLiveProducts(query, reader)), ...searchLiveProtocols(query, reader)]
      : [];
    // A product or protocol the question names outright leads; then the best by meaning, then by word.
    const found = byMeaning.length
      ? firstOfEachTitle([...named, ...byMeaning, ...byWord]).slice(0, RESULTS_WITH_MEANING)
      : firstOfEachTitle([...byWord, ...named]).slice(0, RESULTS_BY_WORD);
    return { results: [...species, ...found] };
  } catch {
    return { results: species, note: 'Knowledge base search unavailable' };
  }
}


// The tech's own truck (resolved from the login, never from input); an admin
// borrowing the tech reads has no truck.
async function getMyTruckKit(techContext) {
  const truckKit = require('../truck-kit');
  const techId = techContext?.techId || null;
  if (!techId) return { error: 'This read needs a technician login' };
  try {
    const status = await truckKit.truckKitStatus(techId);
    if (!status.truck) return { truck: null, note: 'No truck is assigned to you. Ask the office.' };
    return {
      truck: status.truck, due: status.due, interval_days: status.intervalDays,
      last_check: status.lastCheck ? { at: status.lastCheck.checked_at, missing: status.lastCheck.missing_count, damaged: status.lastCheck.damaged_count } : null,
      items: status.kit.map((k) => ({ name: k.name, category: k.category, kit_key: k.kit_key || null, open_issue: k.open_issue || null })),
      today_gaps: status.gaps,
    };
  } catch (err) {
    if (err instanceof truckKit.TruckCheckError) return { error: err.message, code: err.code };
    throw err;
  }
}

// Total budget for the whole weather tool (stop lookup + forecast).
const WEATHER_BUDGET_MS = 6000;
// The stop lookup gets a slice of it; a slow or failing query falls back to
// the named service-area point and never breaks the tool.
const WEATHER_STOP_LOOKUP_MS = 1500;

// The tech's current stop (checked in, not completed), else the next
// not-completed stop today in route/window order, as { latitude, longitude,
// source }. Same property pin the job card uses (job-card.js visitPinSql: the
// visit's own lat/lng when both are stored, else the customer's pair unless
// the stamped address diverges), skipping missing and 0,0 points. Null on no
// usable stop, no tech, a DB error or a slow query (fail open).
async function weatherStopPoint(techId, day = etDateString()) {
  if (!techId) return null;
  let timer;
  try {
    const pin = (v, c) => `CASE WHEN ss.lat IS NOT NULL AND ss.lng IS NOT NULL THEN ss.${v} WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.${c} END`;
    const query = db('scheduled_services as ss')
      .join('customers as c', 'ss.customer_id', 'c.id')
      .where({ 'ss.scheduled_date': day, 'ss.technician_id': techId })
      .whereNotIn('ss.status', TERMINAL_APPOINTMENT_STATUSES)
      .orderByRaw("(ss.status = 'on_site') DESC, COALESCE(ss.route_order, 999), ss.window_start")
      .limit(20)
      .select('ss.status', db.raw(`${pin('lat', 'latitude')} as latitude`), db.raw(`${pin('lng', 'longitude')} as longitude`))
      .timeout(WEATHER_STOP_LOOKUP_MS);
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('stop lookup timed out')), WEATHER_STOP_LOOKUP_MS); });
    const rows = await Promise.race([query, deadline]);
    for (const r of rows) {
      const lat = toCoordinate(r.latitude);
      const lon = toCoordinate(r.longitude);
      const usable = lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
      if (usable) return { latitude: lat, longitude: lon, source: r.status === 'on_site' ? 'current_stop' : 'next_stop' };
    }
    return null;
  } catch (err) {
    logger.warn(`[intelligence-bar:tech] weather stop lookup failed, using the service-area point: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Wording for wind >= 15 mph: the job card's wind action, copied from
// cautionAction (server/services/job-card.js, kind 'wind'; not exported).
const WIND_ACTION = 'Check the wind at the nozzle. Do not spray if it drifts onto beds.';

async function getWeatherConditions(techId) {
  try {
    // Hard 6s budget for the whole tool: a hanging weather API must degrade to
    // the error shape, not dangle the tool — in the field that hang is a tech
    // staring at a spinner, and in CI it blows the contract smoke's 10s budget
    // and reds the whole server check (2026-08-01). The stop lookup spends part
    // of it and the forecast gets the rest. Location: the tech's current or
    // next stop, else the named service-area point.
    const started = Date.now();
    const stop = await weatherStopPoint(techId);
    const point = stop || SERVICE_AREA_DEFAULT_LOCATION;
    const forecast = await fetchPropertyForecast({
      latitude: point.latitude,
      longitude: point.longitude,
      timeoutMs: Math.max(1000, WEATHER_BUDGET_MS - (Date.now() - started)),
    });
    if (forecast.status !== 'ok') {
      return { error: forecast.reason === 'http_error' ? 'Weather API unavailable' : 'Could not fetch weather' };
    }
    const c = forecast.current;
    if (!c) return { error: 'Weather API unavailable' };

    const windOk = (c.wind_mph || 0) < SPRAY_WIND_MPH;
    const rainOk = (c.precipitation_probability_pct || 0) < SPRAY_RAIN_PCT;

    return {
      location_source: stop ? stop.source : 'service_area_default',
      temperature: Math.round(c.temperature_f || 0),
      wind_speed: Math.round(c.wind_mph || 0),
      wind_gusts: Math.round(c.wind_gust_mph || 0),
      // The forecast module's ready 16-point label (the direction the wind blows FROM); null when absent.
      wind_direction: c.wind_dir || null,
      rain_probability: c.precipitation_probability_pct || 0,
      spray_conditions: windOk && rainOk ? 'good' : !windOk ? 'too_windy' : 'rain_likely',
      recommendation: windOk && rainOk
        ? 'Good spray conditions. Proceed normally.'
        : !windOk
          ? WIND_ACTION
          : `${c.precipitation_probability_pct}% rain chance — check timing. Avoid spraying if rain expected within 2 hours.`,
    };
  } catch {
    return { error: 'Could not fetch weather' };
  }
}


module.exports = {
  TECH_TOOLS,
  executeTechTool,
  extractProtocolSnippet,
  searchLiveProtocols,
  customerByName,
};
