/**
 * Second listen practice mode through a whole call on PostgreSQL: the real pass runs with the switch off and on, and
 * the only difference is the note beside Google's verdict. The model and Google are made up; every write is rolled back.
 */
const SKIP = !process.env.DATABASE_URL;

jest.setTimeout(60000);
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  ['fn', 'schema'].forEach((key) => Object.defineProperty(proxy, key, { get: () => mockConn[key] }));
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({
  ...jest.requireActual('../services/llm/call'),
  dispatchWithFallback: jest.fn(async (_route, payload) => (payload.laneId === 'call_extraction'
    ? { ok: true, text: 'read', json: mockReading, model: 'fixture' } : { ok: false, reason: 'fixture', failures: [] })),
}));

const mockReading = {
  meta: {
    is_voicemail: false,
    is_spam: false,
    transcript_word_count: 342,
    transcript_duration_seconds: 185,
    call_summary: 'Wants a quote.',
  },
  caller: {
    name_full: 'Casey Rivera',
    first_name: 'Casey',
    last_name: 'Rivera',
    organization_name: null,
    name_confidence: 0.9,
    phone_e164: '+12395550171',
    phone_raw_spoken: 'nine four one, five five five, one two three four',
    phone_source: 'spoken',
    email: null,
    relationship_to_property: 'owner',
    on_site_authorization: true,
    decision_maker_present: true,
    preferred_contact_method: 'phone',
  },
  consent: {
    sms_consent_given: true,
    sms_consent_quote: 'Yes, you can text me at this number.',
    call_recording_disclosed: true,
    do_not_contact_request: false,
    sms_declined: false,
  },
  property: {
    service_address: {
      raw_text: '26 Twin Pelican Bay Lane, Sarasota, 34237',
      street_line_1: '26 Twin Pelican Bay Lane',
      street_line_2: null,
      city: 'Sarasota',
      state: 'FL',
      postal_code: '34237',
      county: 'Sarasota',
      subdivision_or_community: null,
      normalization_status: 'not_attempted',
    },
    property_type: 'single_family',
    hoa_community_flag: false,
    hoa_common_area_service: false,
    commercial_subtype: null,
    approximate_lot_size_acres: null,
    approximate_living_sqft: null,
    pets_on_property: { present: true, species_notes: 'two dogs in yard' },
    access_notes: 'side gate',
  },
  service_request: {
    primary_service_category: 'pest_general',
    secondary_categories: [],
    pests_observed_status: 'observed',
    pests_observed: [
      {
        pest_type: 'roaches_german',
        location_on_property: 'kitchen',
        severity_signal: 'sighting_multiple',
        first_observed: 'last week',
        prior_treatment_attempts: 'store-bought spray',
      },
    ],
    service_intent: 'active_infestation_treatment',
    urgency: 'within_48_hours',
    waveguard_tier_mentioned: null,
  },
  customer_history: {
    status: 'new_customer',
    competitor_name: null,
    referral_source: 'Google',
    prior_complaint_mentioned: false,
  },
  scheduling: {
    status: 'requested',
    confirmed_start_at: null,
    requested_date_range_start: null,
    requested_date_range_end: null,
    preferred_time_of_day: 'morning',
    callback_window_start: null,
    callback_window_end: null,
    blackout_dates: [],
    scheduling_notes_raw: null,
  },
  sentiment_and_lead: {
    sentiment: 'frustrated',
    lead_quality: 'hot',
    objections_raised: [],
    buying_signals: ['how soon can someone come out'],
  },
  evidence: [
    {
      field_path: '/property/service_address',
      quote: 'My address is 26 Twin Pelican Bay Lane, Sarasota, 34237.',
      speaker: 'caller',
      transcript_offset_ms: 12000,
    },
    {
      field_path: '/consent/sms_consent_given',
      quote: 'Yes, you can text me at this number.',
      speaker: 'caller',
      transcript_offset_ms: 45000,
    },
  ],
  confidence: {
    caller_identity: 0.9,
    service_address: 0.95,
    property_type: 0.8,
    primary_service_category: 0.95,
    urgency: 0.85,
    scheduling_window: 0.9,
    consent_capture: 0.92,
    overall: 0.91,
  },
  triage_flags: [],
};

// Read when the processor loads, so set before the requires below.
const ENV = { CALL_EXTRACTION_V2_ENABLED: 'true', ADDRESS_VALIDATION_ENABLED: 'true', ADDRESS_RECOVERY_ENABLED: 'false', GOOGLE_API_KEY: 'fixture-only', GEMINI_API_KEY: 'fixture-only', OPENAI_API_KEY: 'fixture-only' };
const saved = Object.fromEntries(Object.keys(ENV).map((name) => [name, process.env[name]]));
Object.assign(process.env, ENV);
afterAll(() => Object.entries(saved).forEach(([name, value]) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; }));

const knex = require('knex');
const { randomUUID } = require('crypto');
const processor = require('../services/call-recording-processor');

const PHONE = '+12395550171';
const component = (componentType, text) => ({ componentType, componentName: { text } });
const google = (accepted) => ({ result: {
  verdict: accepted ? { validationGranularity: 'PREMISE', addressComplete: true } : { validationGranularity: 'ROUTE' },
  address: { addressComponents: accepted ? [component('street_number', '2610'), component('route', 'Pelican Bay Ln'), component('locality', 'Sarasota'), component('postal_code', '34237')] : [] },
  geocode: { location: { latitude: 27.3, longitude: -82.5 } },
} });
const county = { status: 'OK', results: [{ address_components: [{ long_name: 'Sarasota County', types: ['administrative_area_level_2'] }] }] };

const mockV1 = { first_name: 'Casey', last_name: 'Rivera', phone: PHONE, address_line1: '26 Twin Pelican Bay Lane', city: 'Sarasota', state: 'FL', zip: '34237', requested_service: 'Pest Control', is_lead: true, is_spam: false, is_voicemail: false, call_type: 'new_inquiry', call_summary: 'Wants a quote.' };

(SKIP ? describe.skip : describe)('second listen practice mode, whole call (PostgreSQL)', () => {
  let database; let trx; let fetchSpy; let asked;

  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } }); });
  afterAll(() => database.destroy());
  afterEach(() => { fetchSpy.mockRestore(); delete process.env.GATE_CALL_SECOND_LISTEN_ADDRESS; });

  async function pass(gate) {
    if (gate) process.env.GATE_CALL_SECOND_LISTEN_ADDRESS = gate; else delete process.env.GATE_CALL_SECOND_LISTEN_ADDRESS;
    asked = [];
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      let body = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(mockV1) }] } }] };
      if (String(url).includes('addressvalidation')) {
        asked.push(JSON.parse(options.body).address.addressLines[0]);
        body = google(asked.at(-1).startsWith('2610 '));
      } else if (String(url).includes('geocode')) body = county;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    trx = await database.transaction();
    mockConn = trx;
    try {
      const call = {
        id: randomUUID(), twilio_call_sid: `CA${randomUUID().replace(/-/g, '')}`, direction: 'inbound', from_phone: PHONE, to_phone: '+12395550100',
        duration_seconds: 120, recording_duration_seconds: 120, transcription_provider: 'twilio_builtin', answered_by: 'human',
        transcription: 'Caller: I need pest control. My address is 26 Twin Pelican Bay Lane, Sarasota, 34237.\nAgent: Okay, we will send a quote.',
        transcript_structured: JSON.stringify({ contact_pass_transcript: 'I need pest control. My address is 2610 Pelican Bay Lane, Sarasota, 34237.\nOkay, we will send a quote.' }),
      };
      await trx('call_log').insert(call);
      const result = await processor.processRecording(call.twilio_call_sid);
      const row = await trx('call_log').where({ id: call.id }).first();
      const { second_listen_practice: practice, ...verdict } = row.ai_address_validation;
      return {
        practice, verdict, error: result.error, status: row.processing_status,
        cards: (await trx('triage_items').where({ call_log_id: call.id }).orderBy('reason_code')).map((card) => [card.reason_code, card.status]),
        leads: (await trx('leads').where({ twilio_call_sid: call.twilio_call_sid })).map((lead) => [lead.address, lead.city, lead.zip, lead.status]),
        customers: (await trx('customers').where({ phone: PHONE })).map((row) => [row.address_line1, row.city, row.zip]),
        visits: (await trx('scheduled_services').where({ source_call_log_id: call.id })).length,
      };
    } finally { await trx.rollback(); }
  }
  test('the second version is written down and nothing else about the call changes', async () => {
    const off = await pass(null);
    fetchSpy.mockRestore();
    expect(off).toMatchObject({ status: 'processed', verdict: { status: 'missing_component' } });
    expect(off.practice).toBeUndefined();
    expect(asked.some((line) => line.startsWith('2610'))).toBe(false);

    const { practice, ...on } = await pass('shadow');
    expect(asked.filter((line) => line.startsWith('2610'))).toHaveLength(1);
    expect(practice).toMatchObject({ outcome: 'would_use', street: '2610 Pelican Bay Lane', google: { status: 'validated_accept' } });
    const { practice: none, ...same } = off;
    expect(none).toBeUndefined();
    expect(on).toEqual(same);
  });
});
