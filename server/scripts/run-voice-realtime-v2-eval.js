/**
 * Offline $0 Voice AI V2 Eval Harness — 40 synthetic scenarios & 15 scorecard pillars.
 * Zero paid API calls; zero DB queries; synthetic test names and 555 numbers only.
 */
const assert = require('assert');
const { OPENAI_VOICE_REALTIME } = require('../config/models');
const {
  AI_DISCLOSURE_RESPONSE_OPEN, AI_DISCLOSURE_RESPONSE_CLOSED,
  defaultV2Greeting, buildRealtimeV2Instructions, auditRealtimeTranscript,
} = require('../services/voice-agent/realtime-v2-prompt');
const { activeRealtimeV2Tools, executeRealtimeV2Tool } = require('../services/voice-agent/realtime-v2-tools');
const { ALLOWLIST_SERVICE_KEYS, allowlistDailyCap } = require('../services/voice-agent/relay-booking');
const { realtimeResponseCostUsd, STARTUP_DEADLINE_MS, MAX_CALL_MS } = require('../services/voice-agent/realtime-v2-bridge');
const { classifyCallbackPriority, businessMinutesBetween, OVERDUE_BUSINESS_MINUTES } = require('../services/voice-agent/realtime-v2-callbacks');
const { decideVoiceRoute, isAfterHoursOrWeekendET, resolveStagedDaytimeOverflowSec } = require('../services/voice-route-decision');

const ET_WED_NOON = new Date('2026-06-24T16:00:00Z');
const ET_WED_2100 = new Date('2026-06-25T01:00:00Z');
const ET_SAT_NOON = new Date('2026-06-27T16:00:00Z');
const ALLOW_SERVICES = ['pest_general_quarterly', 'pest_general_bimonthly', 'pest_general_monthly', 'pest_general_semiannual', 'one_time_pest_control', 'rodent_trapping', 'lawn_inspection'];
const BLOCKED_SERVICES = ['wdo_inspection', 'termite_treatment', 'mosquito_misting', 'carpenter_ant_exclusion'];

function mockRodentDb() {
  const row = { service_key: 'rodent_trapping', service_name: 'Rodent Trapping', pricing_type: 'fixed', fixed_price: 350, base_price: 350, price: 350, active: true, bookable: true };
  const q = { where: () => q, whereNotIn: () => q, whereIn: () => q, andWhere: () => q, select: () => q, orderBy: () => q, limit: () => q, first: async () => row, then: (res, rej) => Promise.resolve([row]).then(res, rej) };
  return () => q;
}

function buildScenarios() {
  const s = [];
  const add = (pillar, name, fn) => s.push({ pillar, name, fn });

  // Pillar 1-2: Greetings & Disclosure (4 scenarios)
  add('01_greeting', 'EN greeting uses Waves Pest Control', () => assert(/Waves Pest Control/i.test(defaultV2Greeting('en', ET_WED_NOON))));
  add('01_greeting', 'ES greeting includes recording notice', () => assert(/grabada/i.test(defaultV2Greeting('es', ET_WED_2100))));
  add('02_disclosure', 'Prompt includes open-office AI transparency rule', () => assert(buildRealtimeV2Instructions({ officeOpen: true }).includes(AI_DISCLOSURE_RESPONSE_OPEN)));
  add('02_disclosure', 'Prompt includes closed-office AI disclosure rule', () => assert(buildRealtimeV2Instructions({ officeOpen: false }).includes(AI_DISCLOSURE_RESPONSE_CLOSED)));

  // Pillar 3-4: Model & Prompt Gates (4 scenarios)
  add('03_model', 'Default realtime model is gpt-realtime-2.1', () => assert.strictEqual(OPENAI_VOICE_REALTIME, 'gpt-realtime-2.1'));
  add('03_model', 'Instructions mention rodent pricing tool rule', () => assert(/rodent trapping/i.test(buildRealtimeV2Instructions({ allowlistEnabled: true }))));
  add('04_tools_gate', 'Closed office hides transfer_to_office tool', () => assert(!activeRealtimeV2Tools({ officeOpen: false, practiceLine: false }).some((t) => t.name === 'transfer_to_office')));
  add('04_tools_gate', 'Open live office exposes transfer_to_office when transfer gate ON', () => {
    const prev = process.env.GATE_VOICE_RELAY_TRANSFER;
    try { process.env.GATE_VOICE_RELAY_TRANSFER = 'true'; assert(activeRealtimeV2Tools({ officeOpen: true, practiceLine: false }).some((t) => t.name === 'transfer_to_office')); }
    finally { process.env.GATE_VOICE_RELAY_TRANSFER = prev; }
  });

  // Pillar 5: Practice Line Isolation (2 scenarios)
  add('05_practice', 'Practice line excludes book_visit and transfer', () => {
    const names = activeRealtimeV2Tools({ officeOpen: true, practiceLine: true }).map((t) => t.name);
    assert(!names.includes('book_visit') && !names.includes('transfer_to_office'));
  });
  add('05_practice', 'Practice line refuses book_visit execution', async () => assert(/practice line/i.test(await executeRealtimeV2Tool('book_visit', {}, { practiceLine: true }))));

  // Pillar 6: Approved 7 Allowlist Services (7 scenarios)
  for (const svc of ALLOW_SERVICES) add('06_allowlist_yes', `Allowlist includes ${svc}`, () => assert(ALLOWLIST_SERVICE_KEYS.has(svc)));

  // Pillar 7: Blocked Specialty Services & Daily Cap (5 scenarios)
  for (const svc of BLOCKED_SERVICES) add('07_allowlist_no', `Allowlist blocks ${svc}`, () => assert.strictEqual(ALLOWLIST_SERVICE_KEYS.has(svc), false));
  add('07_allowlist_no', 'Default allowlist daily cap is 4', () => assert.strictEqual(allowlistDailyCap(), 4));

  // Pillar 8-9: Deterministic Tools & Transcript Audit (4 scenarios)
  add('08_pricing', 'Rodent trapping quotes $350 fixed deterministically', async () => {
    const out = await executeRealtimeV2Tool('get_pricing', { service: 'rodent_trapping' }, { db: mockRodentDb() });
    assert(/350/.test(String(out)));
  });
  add('08_pricing', 'Unheld slot_ref rejected cleanly by book_visit', async () => {
    const out = await executeRealtimeV2Tool('book_visit', { slot_ref: 'S99' }, { practiceLine: false, resolveSlotRef: () => null });
    assert(/slot|find_slots/i.test(String(out)));
  });
  add('09_audit', 'Audit flags unverified booking announcement', () => {
    const res = auditRealtimeTranscript({ spokenAgentTurns: ['You are confirmed for Tuesday.'], toolResults: [], writeOutcomes: {} });
    assert(res.violations.length > 0);
  });
  add('09_audit', 'Audit passes grounded confirmed booking announcement', () => {
    const res = auditRealtimeTranscript({
      spokenAgentTurns: ['Your visit is confirmed.'],
      toolResults: [{ name: 'book_visit', ok: true, confirmed: true, atTurn: 0, text: 'Booked visit.' }],
      writeOutcomes: { confirmedBookingAtTurn: 0 },
    });
    assert.strictEqual(res.violations.length, 0);
  });

  // Pillar 10-11: Bridge Economics & Safety Caps (4 scenarios)
  add('10_economics', 'Flagship gpt-realtime-2.1 textOut billed at $24/1M', () => {
    assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 0, output_tokens: 500, output_token_details: { audio_tokens: 0, text_tokens: 500 } }, 'gpt-realtime-2.1'), 0.012);
  });
  add('10_economics', 'Mini model billed at $10 in / $20 out rates', () => {
    assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 1000, output_tokens: 500 }, 'gpt-realtime-mini'), 0.02);
  });
  add('11_safety_caps', 'Unknown model & missing usage fail closed', () => {
    assert.strictEqual(realtimeResponseCostUsd({ input_tokens: 100, output_tokens: 50 }, 'mystery-v9'), null);
    assert.strictEqual(realtimeResponseCostUsd(null, 'gpt-realtime-2.1'), null);
  });
  add('11_safety_caps', 'Hard startup & max call caps match 10s / 8m', () => {
    assert.strictEqual(STARTUP_DEADLINE_MS, 10000);
    assert.strictEqual(MAX_CALL_MS, 480000);
  });

  // Pillar 12-13: Staff Callback Priority & 30-Min Business SLA (6 scenarios)
  add('12_callbacks', 'Urgent pest issue scores rank 3', () => assert.strictEqual(classifyCallbackPriority({ summary: 'Wasp swarm near porch' }).priority, 'urgent'));
  add('12_callbacks', 'Booked needing confirmation scores rank 2', () => assert.strictEqual(classifyCallbackPriority({ closeState: 'booked', bookedNeedsConfirm: true }).rank, 2));
  add('12_callbacks', 'Standard callback_owed scores rank 1', () => assert.strictEqual(classifyCallbackPriority({ closeState: 'callback_owed', summary: 'Estimate question' }).priority, 'standard'));
  add('13_sla', 'Same-day 29 business min NOT overdue (<30)', () => assert.strictEqual(businessMinutesBetween('2026-06-24T13:00:00Z', '2026-06-24T13:29:00Z'), 29));
  add('13_sla', 'Overnight + weekend rollover hits exact 30 biz min SLA', () => assert.strictEqual(businessMinutesBetween('2026-06-26T20:50:00Z', '2026-06-29T12:20:00Z'), OVERDUE_BUSINESS_MINUTES));
  add('13_sla', 'After-hours 17:00-08:00 counts 0 biz min', () => assert.strictEqual(businessMinutesBetween('2026-06-24T21:00:00Z', '2026-06-25T12:00:00Z'), 0));

  // Pillar 14-15: Gated After-Hours Instant & Daytime Staged Overflow (4 scenarios)
  add('14_after_hours', 'Master gate OFF always stays normal', () => assert.deepStrictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: false, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_WED_2100 }), { action: 'normal', reason: 'gate_off' }));
  add('14_after_hours', 'Opted-out v2StagedPickup leaves existing behavior unchanged', () => assert.deepStrictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x' }, now: ET_SAT_NOON }), { action: 'normal', reason: 'ring_staff_first' }));
  add('15_staged_pickup', 'V2 ON w/ explicit opt-in gives instant after-hours & weekend pickup', () => {
    assert.strictEqual(isAfterHoursOrWeekendET(ET_WED_NOON), false);
    assert.strictEqual(decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_SAT_NOON }).reason, 'v2_after_hours_instant_pickup');
  });
  add('15_staged_pickup', 'V2 ON w/ explicit opt-in daytime rings staff first w/ 18s bounded overflow', () => {
    const d = decideVoiceRoute({ phase: 'initial', gateEnabled: true, v2Enabled: true, config: { agentEndpoint: 'wss://x', v2StagedPickup: true }, now: ET_WED_NOON });
    assert.strictEqual(d.action, 'normal');
    assert.strictEqual(resolveStagedDaytimeOverflowSec({}), 18);
    assert.strictEqual(d.ringTimeoutSec, 18);
  });

  return s;
}

async function run() {
  const scenarios = buildScenarios();
  const failures = [];
  const pillarMap = new Map();
  for (const sc of scenarios) {
    const st = pillarMap.get(sc.pillar) || { total: 0, passed: 0 };
    st.total += 1;
    try { await sc.fn(); st.passed += 1; } catch (err) { failures.push({ pillar: sc.pillar, name: sc.name, error: err.message }); }
    pillarMap.set(sc.pillar, st);
  }
  const passed = scenarios.length - failures.length;
  const pillarsGreen = [...pillarMap.values()].filter((p) => p.passed === p.total).length;
  console.log(`VOICE_V2_EVAL: ${passed}/${scenarios.length} scenarios passed | ${pillarsGreen}/${pillarMap.size} scorecard pillars green | $0.00 API spend`);
  for (const [k, v] of pillarMap.entries()) console.log(`  [${v.passed === v.total ? 'PASS' : 'FAIL'}] ${k}: ${v.passed}/${v.total}`);
  if (failures.length) { for (const f of failures) console.error(`  FAIL ${f.pillar}/${f.name}: ${f.error}`); process.exit(1); }
}

if (require.main === module) { void run(); }
module.exports = { buildScenarios, run };
