/** Offline $0 Voice AI V2 Eval Harness — 40 synthetic scenarios & 15 scorecard pillars. Zero paid calls/DB. */
const assert = require('assert');
const { OPENAI_VOICE_REALTIME } = require('../config/models');
const { AI_DISCLOSURE_RESPONSE_OPEN, AI_DISCLOSURE_RESPONSE_CLOSED, defaultV2Greeting, buildRealtimeV2Instructions, auditRealtimeTranscript } = require('../services/voice-agent/realtime-v2-prompt');
const { activeRealtimeV2Tools, executeRealtimeV2Tool } = require('../services/voice-agent/realtime-v2-tools');
const { ALLOWLIST_SERVICE_KEYS, allowlistDailyCap } = require('../services/voice-agent/relay-booking');
const { realtimeResponseCostUsd, STARTUP_DEADLINE_MS, MAX_CALL_MS } = require('../services/voice-agent/realtime-v2-bridge');
const { classifyCallbackPriority, businessMinutesBetween, isCallbackEligible, isPhoneCallbackSuppressed, OVERDUE_BUSINESS_MINUTES } = require('../services/voice-agent/realtime-v2-callbacks');
const { decideVoiceRoute, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../services/voice-route-decision');

const ET_WED_NOON = new Date('2026-06-24T16:00:00Z'), ET_WED_2100 = new Date('2026-06-25T01:00:00Z'), ET_SAT_NOON = new Date('2026-06-27T16:00:00Z');
const ALLOW_SERVICES = ['pest_general_quarterly', 'pest_general_bimonthly', 'pest_general_monthly', 'pest_general_semiannual', 'one_time_pest_control', 'rodent_trapping', 'lawn_inspection'];
const BLOCKED_SERVICES = ['wdo_inspection', 'termite_treatment', 'mosquito_misting', 'carpenter_ant_exclusion'];

function mockRodentDb() {
  const row = { service_key: 'rodent_trapping', service_name: 'Rodent Trapping', pricing_type: 'fixed', fixed_price: 350, base_price: 350, price: 350, active: true, bookable: true };
  const q = { where: () => q, whereNotIn: () => q, whereIn: () => q, andWhere: () => q, select: () => q, orderBy: () => q, limit: () => q, first: async () => row, then: (res, rej) => Promise.resolve([row]).then(res, rej) };
  return () => q;
}

function buildScenarios() {
  const s = [], add = (pillar, name, fn) => s.push({ pillar, name, fn });
  const cases = [
    ['01_greeting', 'EN greeting uses Waves Pest Control', () => assert(/Waves Pest Control/i.test(defaultV2Greeting('en', ET_WED_NOON)))],
    ['01_greeting', 'ES greeting includes recording notice', () => assert(/grabada/i.test(defaultV2Greeting('es', ET_WED_2100)))],
    ['02_disclosure', 'Open-office AI transparency rule', () => assert(buildRealtimeV2Instructions({ officeOpen: true }).includes(AI_DISCLOSURE_RESPONSE_OPEN))],
    ['02_disclosure', 'Closed-office AI disclosure rule', () => assert(buildRealtimeV2Instructions({ officeOpen: false }).includes(AI_DISCLOSURE_RESPONSE_CLOSED))],
    ['03_model', 'Default realtime model is gpt-realtime-2.1', () => assert.strictEqual(OPENAI_VOICE_REALTIME, 'gpt-realtime-2.1')],
    ['03_model', 'Instructions include rodent pricing rule', () => assert(/rodent trapping/i.test(buildRealtimeV2Instructions({ allowlistEnabled: true })))],
    ['04_tools_gate', 'Closed office hides transfer_to_office tool', () => assert(!activeRealtimeV2Tools({ officeOpen: false, practiceLine: false }).some((t) => t.name === 'transfer_to_office'))],
    ['04_tools_gate', 'Open live office exposes transfer_to_office', () => { const p = process.env.GATE_VOICE_RELAY_TRANSFER; try { process.env.GATE_VOICE_RELAY_TRANSFER = 'true'; assert(activeRealtimeV2Tools({ officeOpen: true, practiceLine: false }).some((t) => t.name === 'transfer_to_office')); } finally { process.env.GATE_VOICE_RELAY_TRANSFER = p; } }],
    ['05_practice', 'Practice line excludes book_visit & transfer', () => { const n = activeRealtimeV2Tools({ officeOpen: true, practiceLine: true }).map((t) => t.name); assert(!n.includes('book_visit') && !n.includes('transfer_to_office')); }],
    ['05_practice', 'Practice line refuses book_visit execution', async () => assert(/practice line/i.test(await executeRealtimeV2Tool('book_visit', {}, { practiceLine: true })))],
    ...ALLOW_SERVICES.map((svc) => ['06_allowlist_yes', `Allowlist includes ${svc}`, () => assert(ALLOWLIST_SERVICE_KEYS.has(svc))]),
    ...BLOCKED_SERVICES.map((svc) => ['07_allowlist_no', `Allowlist blocks ${svc}`, () => assert.strictEqual(ALLOWLIST_SERVICE_KEYS.has(svc), false)]),
    ['07_allowlist_no', 'Default allowlist daily cap is 4', () => assert.strictEqual(allowlistDailyCap(), 4)],
    ['08_pricing', 'Rodent trapping quotes $350 fixed', async () => assert(/350/.test(String(await executeRealtimeV2Tool('get_pricing', { service: 'rodent_trapping' }, { db: mockRodentDb() }))))],
    ['08_pricing', 'Unheld slot_ref rejected cleanly', async () => assert(/slot|find_slots/i.test(String(await executeRealtimeV2Tool('book_visit', { slot_ref: 'S99' }, { practiceLine: false, resolveSlotRef: () => null }))))],
    ['09_audit', 'Audit flags unverified booking claim', () => assert(auditRealtimeTranscript({ spokenAgentTurns: ['You are confirmed for Tuesday.'], toolResults: [], writeOutcomes: {} }).violations.length > 0)],
    ['09_audit', 'Audit passes grounded booking announcement', () => assert.strictEqual(auditRealtimeTranscript({ spokenAgentTurns: ['Your visit is confirmed.'], toolResults: [{ name: 'book_visit', ok: true, confirmed: true, atTurn: 0, text: 'Booked visit.' }], writeOutcomes: { confirmedBookingAtTurn: 0 } }).violations.length, 0)],
    ['10_economics', 'Flagship textOut billed at $24/1M', () => assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 0, output_tokens: 500, output_token_details: { audio_tokens: 0, text_tokens: 500 } }, 'gpt-realtime-2.1'), 0.012)],
    ['10_economics', 'Mini billed at $10 in / $20 out', () => assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 1000, output_tokens: 500 }, 'gpt-realtime-mini'), 0.02)],
    ['11_safety_caps', 'Unknown model & missing usage fail closed', () => { assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 100, output_tokens: 50 }, 'mystery-v9'), null); assert.strictEqual(realtimeResponseCostUsd(null, 'gpt-realtime-2.1'), null); }],
    ['11_safety_caps', 'Hard startup & max call caps (10s / 8m)', () => { assert.strictEqual(STARTUP_DEADLINE_MS, 10000); assert.strictEqual(MAX_CALL_MS, 480000); }],
    ['12_callbacks', 'Urgent pest issue scores rank 3', () => assert.strictEqual(classifyCallbackPriority({ summary: 'Wasp swarm near porch' }).priority, 'urgent')],
    ['12_callbacks', 'Booked needing confirmation scores rank 2', () => assert.strictEqual(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true }).rank, 2)],
    ['12_callbacks', 'Channel opt-out vs phone callback gate', () => { assert(isCallbackEligible({ closeState: 'callback_owed', liveMeta: { mode: 'production', engine: 'realtime_v2', callback_eligible: true }, fromPhone: '+19415550100' })); assert(!isCallbackEligible({ closeState: 'no_action', liveMeta: { mode: 'production', engine: 'realtime_v2', callback_eligible: true, turns: 1 } })); assert(!isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'Stop texting me; call me instead', preferred_contact_method: 'phone' })); assert(isPhoneCallbackSuppressed({ do_not_contact_request: true, contact_preference: 'no me llames' })); }],
    ['13_sla', '29 biz min NOT overdue (<30)', () => assert.strictEqual(businessMinutesBetween('2026-06-24T13:00:00Z', '2026-06-24T13:29:00Z'), 29)],
    ['13_sla', 'Fri 5-6 PM & weekend rollover hit 30 biz min', () => { assert.strictEqual(businessMinutesBetween('2026-06-26T21:00:00Z', '2026-06-26T21:30:00Z'), OVERDUE_BUSINESS_MINUTES); assert.strictEqual(businessMinutesBetween('2026-06-26T21:50:00Z', '2026-06-29T12:20:00Z'), OVERDUE_BUSINESS_MINUTES); }],
    ['13_sla', 'After-hours counts 0 biz min', () => assert.strictEqual(businessMinutesBetween('2026-06-24T22:00:00Z', '2026-06-25T12:00:00Z'), 0)],
    ['14_after_hours', 'Master gate OFF stays normal', () => assert.deepStrictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: false, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_WED_2100 }), { action: 'normal', reason: 'gate_off' })],
    ['14_after_hours', 'Unopted v2StagedPickup stays normal', () => assert.deepStrictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x' }, now: ET_SAT_NOON }), { action: 'normal', reason: 'ring_staff_first' })],
    ['15_staged_pickup', 'V2 ON + opt-in gives after-hours pickup', () => { assert.strictEqual(isAfterHoursOrWeekendET(ET_WED_NOON), false); assert.strictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_SAT_NOON }).reason, 'v2_after_hours_instant_pickup'); }],
    ['15_staged_pickup', 'V2 ON + opt-in daytime rings 18s overflow', () => { const d = decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_WED_NOON }); assert.strictEqual(d.action, 'normal'); assert.strictEqual(resolveStagedDaytimeOverflowSec({}), 18); assert.strictEqual(d.ringTimeoutSec, 18); }],
  ];
  cases.forEach(([p, n, fn]) => add(p, n, fn));
  return s;
}

async function run() {
  const scenarios = buildScenarios(), failures = [], pillarMap = new Map();
  for (const sc of scenarios) {
    const st = pillarMap.get(sc.pillar) || { total: 0, passed: 0 }; st.total += 1;
    try { await sc.fn(); st.passed += 1; } catch (err) { failures.push({ pillar: sc.pillar, name: sc.name, error: err.message }); }
    pillarMap.set(sc.pillar, st);
  }
  const passed = scenarios.length - failures.length, pillarsGreen = [...pillarMap.values()].filter((p) => p.passed === p.total).length;
  console.log(`VOICE_V2_EVAL: ${passed}/${scenarios.length} scenarios passed | ${pillarsGreen}/${pillarMap.size} scorecard pillars green | $0.00 API spend`);
  for (const [k, v] of pillarMap.entries()) console.log(`  [${v.passed === v.total ? 'PASS' : 'FAIL'}] ${k}: ${v.passed}/${v.total}`);
  if (failures.length) { for (const f of failures) console.error(`  FAIL ${f.pillar}/${f.name}: ${f.error}`); process.exit(1); }
}

if (require.main === module) { void run(); }
module.exports = { buildScenarios, run };
