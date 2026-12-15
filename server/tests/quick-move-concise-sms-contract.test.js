/**
 * Contract guard tests for the concise, percentage-free Quick Move SMS suite
 * and SWFL weather expansion (owner rulings 2026-12-15: "ok go" + "do your
 * picks" + "add swfl").
 *
 * Guards customer-facing SMS invariants end to end:
 *  - Zero rain percentages ("%" or "chance") on any Quick Move path
 *  - Every message names "Waves" with no "Waves Waves" collision
 *  - Exact catalog service casing preserved
 *  - At most one URL (gate_locked uses the Waves app wording)
 *  - No "today" inside day-before weather copy
 *  - No unrendered "{...}" placeholders, GSM-7 clean, <= 2 segments
 *  - previewMovedSms is read-only and masks real reschedule tokens
 *  - Migration 20261215090000 seeds 4 new rows idempotently with <=96-char audit action
 *  - NWS Flood Watch / Flood Advisory classify as flood_watch (moveTrigger: false)
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/rebooker', () => ({
  reschedule: jest.fn().mockResolvedValue({ success: true }),
  rescheduleSeries: jest.fn().mockResolvedValue({ rescheduledOccurrences: [] }),
  findRescheduleOptions: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn().mockResolvedValue({ sent: true, providerMessageId: 'SMguard' }),
  normalizeRecipient: (phone) => phone,
}));
jest.mock('../services/reschedule-link', () => ({
  buildRescheduleLink: jest.fn().mockResolvedValue({
    url: 'https://portal.wavespestcontrol.com/l/k3j9m2x7qp',
    line: '',
  }),
}));
jest.mock('../services/weather-forecast', () => jest.requireActual('../services/weather-forecast'));

const db = require('../models/db');
const RainOut = require('../services/rain-out');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { buildRescheduleLink } = require('../services/reschedule-link');
const { classifyNwsAlertEvent } = require('../services/weather-forecast');
const { detectEncoding, countSegments } = require('../services/messaging/segment-counter');
const { stripSmsUrlScheme } = require('../services/messaging/sms-link-policy');
const { normalizeGsmPunctuation } = require('../services/messaging/gsm-normalize');
const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { NON_HUMAN_REPLY_MESSAGE_TYPES } = require('../services/reply-training-capture');
const { textVerdict } = require('../services/tech-visit-texts');
const migration = require('../models/migrations/20261215090000_quick_move_concise_sms_templates');

const TEMPLATES = Object.fromEntries(migration._test.SMS_TEMPLATES.map((t) => [t.key, t]));
const SWFL_WEATHER_REASONS = [
  'weather_rain',
  'weather_lightning',
  'weather_flood',
  'weather_tropical',
  'weather_hurricane',
  'weather_wind',
  'weather_heat',
];
const EXTRA_REASONS = [
  'running_late',
  'equipment_issue',
  'tech_emergency',
  'tech_sick',
  'tech_injury',
  'customer_noshow',
  'gate_locked',
];
const PRIVATE_HEALTH_RE = /\b(sick|ill|illness|injur\w*|medical|hurt|hospital)\b|tech_(sick|injury)/i;
const ALL_PRESET_REASONS = [...SWFL_WEATHER_REASONS, ...EXTRA_REASONS];
const SHORT_URL = 'https://portal.wavespestcontrol.com/l/k3j9m2x7qp';

async function renderBody(templateKey, vars) {
  db.schema = { hasTable: jest.fn(async () => true) };
  const body = await renderSmsTemplate(templateKey, vars, {}, {
    noVariants: true,
    requiredVars: REQUIRED_TEMPLATE_PLACEHOLDERS[templateKey],
    templateBody: TEMPLATES[templateKey].body,
  });
  expect(body).toEqual(expect.any(String));
  return normalizeGsmPunctuation(stripSmsUrlScheme(body));
}

function assertCleanQuickMoveSms(body, { expectGsm7 = true } = {}) {
  expect(body).not.toMatch(/%/);
  expect(body).not.toMatch(/\bchance\b/i);
  expect(body).toMatch(/\bWaves\b/);
  expect(body).not.toMatch(/\bWaves\s+Waves\b/i);
  expect(body).not.toMatch(/[{}]/);
  const urls = body.match(/wavespestcontrol\.com/gi) || [];
  expect(urls.length).toBeLessThanOrEqual(1);
  const seg = countSegments(body);
  if (expectGsm7) {
    expect(seg.encoding).toBe('GSM_7');
    expect(seg.gsmSlotCount).toBeLessThanOrEqual(306);
  }
  expect(seg.segmentCount).toBeLessThanOrEqual(2);
}

describe('Quick Move concise SMS migration & registry contract', () => {
  test('seeds 4 new GSM-7 rows idempotently without clobbering edits, and keeps audit actions <= 96 chars', async () => {
    const smsRows = [
      { id: 'old-v3', template_key: 'rain_out_moved_v3', category: 'service', sort_order: 11, body: 'old v3 body', is_active: true },
      { id: 'old-day', template_key: 'rain_out_moved_day_v1', category: 'service', sort_order: 12, body: 'old day body', is_active: false },
      { id: 'old-custom', template_key: 'rain_out_moved_custom_v1', category: 'service', sort_order: 13, body: 'old custom body', is_active: true },
      { id: 'old-pick', template_key: 'rain_out_customer_pick_v1', category: 'service', sort_order: 14, body: 'old pick body', is_active: true },
    ];
    const auditRows = [];
    let nextId = 1;

    function makeQuery(table) {
      const filters = {};
      const q = {
        where(obj) { Object.assign(filters, obj); return q; },
        first() {
          const rows = table === 'sms_templates' ? smsRows : auditRows;
          return Promise.resolve(rows.find((r) => Object.entries(filters).every(([k, v]) => r[k] === v)));
        },
        insert(row) {
          const created = { id: `new-${nextId++}`, ...row };
          if (table === 'sms_templates') smsRows.push(created);
          else if (table === 'audit_log') auditRows.push(created);
          return { returning: () => Promise.resolve([created]) };
        },
      };
      return q;
    }

    const knex = (table) => makeQuery(table);
    knex.schema = { hasTable: async (t) => t === 'sms_templates' || t === 'audit_log' };
    knex.transaction = async (fn) => fn(knex);

    await migration.up(knex);

    const seededKeys = ['rain_out_moved_v4', 'rain_out_moved_day_v2', 'rain_out_moved_custom_v2', 'rain_out_customer_pick_v2'];
    const expectedActive = {
      rain_out_moved_v4: true,
      rain_out_moved_day_v2: false,
      rain_out_moved_custom_v2: true,
      rain_out_customer_pick_v2: true,
    };
    for (const key of seededKeys) {
      const row = smsRows.find((r) => r.template_key === key);
      expect(row).toBeDefined();
      expect(row.is_active).toBe(expectedActive[key]);
      expect(detectEncoding(row.body).encoding).toBe('GSM_7');
      expect(row.body).toContain('Waves');
      expect(row.body).not.toMatch(/%|chance/i);
    }
    expect(auditRows).toHaveLength(4);
    for (const a of auditRows) {
      expect(a.action).toBe('sms_template.seeded');
      expect(a.action.length).toBeLessThanOrEqual(96);
      expect(a.metadata.changes.created.after.is_active).toBe(expectedActive[a.metadata.template_key]);
    }

    // Admin edits a newly seeded row; re-running up() must be a clean no-op.
    const v4 = smsRows.find((r) => r.template_key === 'rain_out_moved_v4');
    v4.body = 'Admin custom edit: {new_option}{link_clause}';
    await migration.up(knex);
    expect(smsRows.filter((r) => r.template_key === 'rain_out_moved_v4')).toHaveLength(1);
    expect(v4.body).toBe('Admin custom edit: {new_option}{link_clause}');
    expect(auditRows).toHaveLength(4);
  });

  test('every new template key is registered in placeholder validation, reply-training skip list, and tech visit text allowlist', () => {
    const keys = ['rain_out_moved_v4', 'rain_out_moved_day_v2', 'rain_out_moved_custom_v2', 'rain_out_customer_pick_v2'];
    for (const key of keys) {
      expect(REQUIRED_TEMPLATE_PLACEHOLDERS[key]).toBeDefined();
      expect(NON_HUMAN_REPLY_MESSAGE_TYPES).toContain(key);
      expect(textVerdict({
        direction: 'outbound', message_type: key, status: 'delivered',
        message_body: 'Hi Maria, Waves moved your service.',
      })).toBe('show');
    }
  });
});

describe('Quick Move concise SMS rendered copy invariants', () => {
  const {
    composeReasonClause,
    composeWeatherLead,
    composeBetterDayClause,
    buildMoveLinkClause,
    formatQuickMoveServiceLabel,
    formatCustomLead,
  } = RainOut._test;

  test.each(ALL_PRESET_REASONS)('windowed v4 move (%s) passes every SMS contract rule (linked and no-link)', async (reasonCode) => {
    const reasonClause = composeReasonClause({ reasonCode });
    const serviceLabel = formatQuickMoveServiceLabel('Quarterly Pest Control Service (Monthly)');
    expect(serviceLabel).toBe('Quarterly Pest Control Service');

    for (const url of [SHORT_URL, null]) {
      const body = await renderBody('rain_out_moved_v4', {
        first_name: 'Maria',
        service_type: serviceLabel,
        new_option: 'Fri, Jun 12, 10:00 AM - 12:00 PM',
        reason_clause: reasonClause,
        link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl: url, dayOnly: false }),
      });
      assertCleanQuickMoveSms(body);
      expect(body).toContain('Quarterly Pest Control Service');
      if (url) expect(body).toContain('Change time: portal.wavespestcontrol.com/l/k3j9m2x7qp');
      else expect(body).toContain('Need another time? Reply here.');
      if (reasonCode === 'gate_locked') {
        expect(body).toContain('Add your gate code in the Waves app.');
      }
    }
  });

  test.each(SWFL_WEATHER_REASONS)('day-before batch move (%s) never says "today" and keeps zero percentages', async (reasonCode) => {
    for (const [sourceDate, expectedWord] of [['2026-06-12', 'tomorrow'], ['2026-06-13', 'Saturday']]) {
      const reasonClause = composeReasonClause({ reasonCode, isDayBefore: true, sourceDate, todayStr: '2026-06-11' });
      const body = await renderBody('rain_out_moved_v4', {
        first_name: 'Maria',
        service_type: formatQuickMoveServiceLabel('Quarterly Pest Control Service'),
        new_option: 'Mon, Jun 15, 10:00 AM - 12:00 PM',
        reason_clause: reasonClause,
        link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl: SHORT_URL, dayOnly: false }),
      });
      assertCleanQuickMoveSms(body);
      expect(body).toContain(expectedWord);
      expect(body).not.toMatch(/\btoday\b/i);
    }
  });

  test.each(ALL_PRESET_REASONS)('day-only v2 move (%s) uses Change day / Need another day and stays <= 2 segments', async (reasonCode) => {
    for (const url of [SHORT_URL, null]) {
      const body = await renderBody('rain_out_moved_day_v2', {
        first_name: 'Maria',
        service_type: formatQuickMoveServiceLabel('Quarterly Pest Control Service'),
        new_option: 'Thu, Jun 18',
        reason_clause: composeReasonClause({ reasonCode }),
        link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl: url, dayOnly: true }),
      });
      assertCleanQuickMoveSms(body);
      if (url) expect(body).toContain('Change day: portal.wavespestcontrol.com/l/k3j9m2x7qp');
      else expect(body).toContain('Need another day? Reply here.');
    }
  });

  test.each(ALL_PRESET_REASONS)('pick-a-day v2 hand-off (%s) puts Waves up front and stays <= 2 segments', async (reasonCode) => {
    const body = await renderBody('rain_out_customer_pick_v2', {
      first_name: 'Maria',
      service_type: formatQuickMoveServiceLabel('Quarterly Pest Control Service'),
      reason_clause: composeReasonClause({ reasonCode }),
      pick_by: 'Wed 9 AM',
      pick_url: SHORT_URL,
    });
    assertCleanQuickMoveSms(body);
    expect(body).toContain('Pick a time by Wed 9 AM: portal.wavespestcontrol.com/l/k3j9m2x7qp');
  });

  test('custom v2 handles blank note (no filler), typed note, smart quotes, and Waves Assessment brand dedupe via real renderer', async () => {
    const blank = await renderBody('rain_out_moved_custom_v2', {
      first_name: 'Maria',
      custom_lead: formatCustomLead(''),
      service_type: formatQuickMoveServiceLabel('Waves Assessment'),
      new_option: 'Fri, Jun 12, 1:00 PM - 3:00 PM',
      link_clause: buildMoveLinkClause({ reasonCode: 'custom', rescheduleUrl: SHORT_URL }),
    });
    assertCleanQuickMoveSms(blank);
    // Real production renderer dedupes leading "Waves " in {service_type} when the template already names "Waves".
    expect(blank).toBe('Hi Maria, Waves moved your Assessment to Fri, Jun 12, 1:00 PM - 3:00 PM. Change time: portal.wavespestcontrol.com/l/k3j9m2x7qp');

    const typed = await renderBody('rain_out_moved_custom_v2', {
      first_name: 'Maria',
      custom_lead: formatCustomLead('We’re clearing the driveway — back tomorrow.'),
      service_type: formatQuickMoveServiceLabel('Quarterly Pest Control Service'),
      new_option: 'Fri, Jun 12, 1:00 PM - 3:00 PM',
      link_clause: buildMoveLinkClause({ reasonCode: 'custom', rescheduleUrl: SHORT_URL }),
    });
    assertCleanQuickMoveSms(typed);
    expect(typed).toContain("Hi Maria, We're clearing the driveway - back tomorrow.\n\nWaves moved your");

    const accented = await renderBody('rain_out_moved_v4', {
      first_name: 'José',
      service_type: formatQuickMoveServiceLabel('Quarterly Pest Control Service'),
      new_option: 'Fri, Jun 12, 1:00 PM - 3:00 PM',
      reason_clause: composeReasonClause({ reasonCode: 'weather_flood' }),
      link_clause: buildMoveLinkClause({ reasonCode: 'weather_flood', rescheduleUrl: SHORT_URL }),
    });
    expect(accented).not.toMatch(/%|chance/i);
    expect(accented).toContain('Waves');
    expect(accented).toContain('due to flood risk');
  });

  test('legacy persisted pick_v1 snapshots ({reason_lead}) still render cleanly during batch recovery across deploy', async () => {
    db.schema = { hasTable: jest.fn(async () => true) };
    const { _AFTER: LEGACY_PICK_V1_BODY } = require('../models/migrations/20261102170000_rain_out_customer_pick_concise');
    const rendered = await RainOut.renderPickBody({
      service: { id: 'svc-recover', first_name: 'Maria', service_type: 'Quarterly Pest Control Service' },
      reasonCode: 'weather_flood',
      url: SHORT_URL,
      templateBody: LEGACY_PICK_V1_BODY,
      pickBy: new Date('2026-11-04T14:00:00Z'),
    });
    expect(rendered).toBe(
      'Hi Maria - flood risk is affecting our route today, so we need to move your Quarterly Pest Control Service.\n\nPick a new time by Wed 9 AM: portal.wavespestcontrol.com/l/k3j9m2x7qp\n\nIf you don\'t, we\'ll book one and text you.',
    );
    expect(rendered).not.toMatch(/[{}]|%|chance/i);
  });

  test('preserves customer-facing parentheticals like WDO Inspection (Termite Letter) while stripping admin cadence suffixes', () => {
    expect(formatQuickMoveServiceLabel('WDO Inspection (Termite Letter)')).toBe('WDO Inspection (Termite Letter)');
    expect(formatQuickMoveServiceLabel('Quarterly Pest Control Service (Monthly)')).toBe('Quarterly Pest Control Service');
    expect(formatQuickMoveServiceLabel('Termite Renewal (1-Year Term)')).toBe('Termite Renewal');
  });

  test('legacy v2 fallback helpers emit zero percentages for every weather reason', () => {
    for (const reasonCode of SWFL_WEATHER_REASONS) {
      const lead = composeWeatherLead({ reasonCode, isSameDay: false, todayChance: 90 });
      expect(lead).not.toMatch(/%|chance/i);
      const dayBefore = composeWeatherLead({ reasonCode, isDayBefore: true, sourceDate: '2026-06-12', todayStr: '2026-06-11', todayChance: 90 });
      expect(dayBefore).not.toMatch(/%|chance|today/i);
      expect(composeBetterDayClause({ reasonCode, todayChance: 90, newChance: 10 })).toBe('');
    }
  });
});

describe('previewMovedSms read-only and URL masking contract', () => {
  const SERVICE = {
    id: 'svc-preview',
    customer_id: 'cust-1',
    cust_id: 'cust-1',
    technician_id: 'tech-1',
    service_type: 'Quarterly Pest Control Service',
    status: 'confirmed',
    scheduled_date: '2026-06-11',
    visit_id: null,
    window_start: '09:00',
    window_end: '10:00',
    first_name: 'Maria',
    phone: '+19415550100',
    zip: '34202',
  };

  function wirePreviewDb(templateKey) {
    const body = TEMPLATES[templateKey].body;
    db.schema = { hasTable: jest.fn(async () => true) };
    db.mockImplementation((table) => {
      const q = {
        where() { return q; },
        leftJoin() { return q; },
        select() { return q; },
        orderBy() { return q; },
        first: jest.fn(async () => {
          if (table === 'scheduled_services') return { ...SERVICE };
          if (table === 'sms_templates') return { template_key: templateKey, body, is_active: true };
          return undefined;
        }),
      };
      return q;
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_RAINOUT_MOVE_BANNER = 'true';
    process.env.GATE_QUICKMOVE_CUSTOM_REASON = 'true';
  });

  afterEach(() => {
    delete process.env.GATE_RAINOUT_MOVE_BANNER;
    delete process.env.GATE_QUICKMOVE_CUSTOM_REASON;
  });

  test('masks live shortlinks and long reschedule tokens in previewBody without sending SMS or minting links', async () => {
    wirePreviewDb('rain_out_moved_v4');
    buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });

    const preset = await RainOut.previewMovedSms({
      serviceId: 'svc-preview',
      reasonCode: 'weather_flood',
      customMessage: '',
      target: { date: '2026-06-12', window: { start: '13:00', end: '14:00' } },
    });

    expect(preset.ok).toBe(true);
    expect(preset.previewBody).toBe(
      'Hi Maria, Waves moved your Quarterly Pest Control Service to Fri, Jun 12, 1:00 PM - 3:00 PM due to flood risk. Change time: portal.wavespestcontrol.com/l/xxxxxxxxxx',
    );
    expect(preset.previewBody).not.toContain('k3j9m2x7qp');
    expect(buildRescheduleLink).toHaveBeenCalledWith('svc-preview', expect.objectContaining({ previewOnly: true }));
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    wirePreviewDb('rain_out_moved_custom_v2');
    buildRescheduleLink.mockResolvedValueOnce({ url: 'https://portal.wavespestcontrol.com/reschedule/secretTok999', line: '' });

    const custom = await RainOut.previewMovedSms({
      serviceId: 'svc-preview',
      reasonCode: 'custom',
      customMessage: 'Gate repair today.',
      target: { date: '2026-06-12', window: { start: '13:00', end: '14:00' } },
    });

    expect(custom.ok).toBe(true);
    expect(custom.previewBody).toContain('portal.wavespestcontrol.com/reschedule/xxxxxxxxxxxx');
    expect(custom.previewBody).not.toContain('secretTok999');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('suppresses the link in previewBody when the projected slot lands inside the 24-hour self-serve move notice window (same-day move)', async () => {
    const { etDateString, etParts } = require('../utils/datetime-et');
    const soon = new Date(Date.now() + 2 * 3600 * 1000);
    const soonDate = etDateString(soon);
    const soonHour = String(etParts(soon).hour).padStart(2, '0');
    const endHour = String((etParts(soon).hour + 1) % 24).padStart(2, '0');

    wirePreviewDb('rain_out_moved_v4');
    buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });
    const sameDayPreset = await RainOut.previewMovedSms({
      serviceId: 'svc-preview',
      reasonCode: 'weather_rain',
      customMessage: '',
      target: { date: soonDate, window: { start: `${soonHour}:00`, end: `${endHour}:00` } },
    });
    expect(sameDayPreset.ok).toBe(true);
    expect(sameDayPreset.previewBody).toContain('Need another time? Reply here.');
    expect(sameDayPreset.previewBody).not.toContain('Change time:');
    expect(sameDayPreset.previewBody).not.toContain('portal.wavespestcontrol.com');

    wirePreviewDb('rain_out_moved_custom_v2');
    buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });
    const sameDayCustom = await RainOut.previewMovedSms({
      serviceId: 'svc-preview',
      reasonCode: 'custom',
      customMessage: 'Storm passing soon.',
      target: { date: soonDate, window: { start: `${soonHour}:00`, end: `${endHour}:00` } },
    });
    expect(sameDayCustom.ok).toBe(true);
    expect(sameDayCustom.previewBody).toContain('Need another time? Reply here.');
    expect(sameDayCustom.previewBody).not.toContain('Change time:');
  });

  test('previews eligible day-only notices even when GATE_RAINOUT_MOVE_BANNER is off, and passes projectedStaffMove:true', async () => {
    delete process.env.GATE_RAINOUT_MOVE_BANNER;
    const dayNotice = require('../services/day-only-move-notice');
    const dayOnlySpy = jest.spyOn(dayNotice, 'moveNoticeDayOnly').mockResolvedValueOnce(true);
    try {
      wirePreviewDb('rain_out_moved_day_v2');
      buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });

      const preview = await RainOut.previewMovedSms({
        serviceId: 'svc-preview',
        reasonCode: 'weather_rain',
        customMessage: '',
        target: { date: '2099-06-18', window: { start: '09:00', end: '10:00' } },
      });

      expect(dayOnlySpy).toHaveBeenCalledWith(expect.objectContaining({ projectedStaffMove: true }));
      expect(preview.ok).toBe(true);
      expect(preview.previewBody).toContain("We'll text your arrival window the day before.");
      expect(preview.previewBody).toContain('Change day: portal.wavespestcontrol.com/l/xxxxxxxxxx');
      expect(preview.previewBody).not.toContain('k3j9m2x7qp');
    } finally {
      dayOnlySpy.mockRestore();
    }
  });

  test('returns previewBody:null instead of a fabricated 10 AM window if the final preset preview render fails', async () => {
    wirePreviewDb('rain_out_moved_v4');
    const smsTemplates = require('../routes/admin-sms-templates');
    const realGet = smsTemplates.getTemplate;
    let callCount = 0;
    const spy = jest.spyOn(smsTemplates, 'getTemplate').mockImplementation((...args) => {
      callCount += 1;
      // First 2 calls are measureWorstLinkVariant (linked + no-link at 10 AM); 3rd is the final preview render.
      if (callCount === 3) return Promise.resolve(null);
      return realGet(...args);
    });
    try {
      buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });
      const res = await RainOut.previewMovedSms({
        serviceId: 'svc-preview',
        reasonCode: 'weather_rain',
        customMessage: '',
        target: { date: '2026-06-12', window: { start: '14:00', end: '15:00' } },
      });
      expect(res.ok).toBe(true);
      expect(res.segments).toBeLessThanOrEqual(2);
      expect(res.previewBody).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('normalizes off-hour recurring day moves via bookedTarget() and measures day-only segment math from the day-only body', async () => {
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    const dayNotice = require('../services/day-only-move-notice');
    const dayOnlySpy = jest.spyOn(dayNotice, 'moveNoticeDayOnly').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      db.schema = { hasTable: jest.fn(async () => true) };
      db.mockImplementation((table) => {
        const q = {
          where() { return q; }, leftJoin() { return q; }, select() { return q; }, orderBy() { return q; },
          first: jest.fn(async () => {
            if (table === 'scheduled_services') return { ...SERVICE, is_recurring: true };
            if (table === 'sms_templates') return { body: TEMPLATES.rain_out_moved_v4.body, is_active: true };
            return undefined;
          }),
        };
        return q;
      });
      buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });
      const normalized = await RainOut.previewMovedSms({
        serviceId: 'svc-preview',
        reasonCode: 'weather_rain',
        customMessage: '',
        target: { date: '2026-06-12', window: { start: '13:30', end: '14:30' } },
      });
      expect(normalized.ok).toBe(true);
      expect(normalized.previewBody).toContain('Fri, Jun 12, 1:00 PM - 3:00 PM');
      expect(normalized.previewBody).not.toContain('1:30 PM');

      // Day-only preview calculates remaining/segments directly from the day-only body.
      wirePreviewDb('rain_out_moved_day_v2');
      buildRescheduleLink.mockResolvedValueOnce({ url: SHORT_URL, line: '' });
      const dayRes = await RainOut.previewMovedSms({
        serviceId: 'svc-preview',
        reasonCode: 'weather_rain',
        customMessage: '',
        target: { date: '2099-06-18', window: { start: '09:00', end: '10:00' } },
      });
      const daySeg = countSegments(dayRes.previewBody);
      expect(dayRes.ok).toBe(true);
      expect(dayRes.segments).toBe(daySeg.segmentCount);
      expect(dayRes.remaining).toBe(306 - daySeg.gsmSlotCount);
    } finally {
      dayOnlySpy.mockRestore();
      delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    }
  });
});

describe('SWFL NWS flood watch classification', () => {
  test('surfaces Flood Watch and Flood Advisory without firing automated move triggers', () => {
    expect(classifyNwsAlertEvent('Flood Watch')).toEqual({ category: 'flood_watch', moveTrigger: false });
    expect(classifyNwsAlertEvent('Flood Advisory')).toEqual({ category: 'flood_watch', moveTrigger: false });
    expect(classifyNwsAlertEvent('Coastal Flood Watch')).toEqual({ category: 'flood_watch', moveTrigger: false });
    // Flash Flood Warning remains a severe storm auto-move trigger.
    expect(classifyNwsAlertEvent('Flash Flood Warning')).toEqual({ category: 'severe_storm', moveTrigger: true });
  });
});

describe('Tech sick & Tech injury privacy contract', () => {
  afterEach(() => { delete process.env.GATE_QUICKMOVE_EXTRA_REASONS; });

  test.each(['tech_sick', 'tech_injury'])(
    '%s sends private technician-unavailable copy across window, day-only, pick-a-day, and legacy fallback without health wording',
    async (reasonCode) => {
      const { composeReasonClause, composeWeatherLead, buildMoveLinkClause } = RainOut._test;
      const reasonClause = composeReasonClause({ reasonCode });
      expect(reasonClause).toBe(' because your technician is unavailable today');
      expect(composeWeatherLead({ reasonCode })).toBe('your technician is unavailable today');

      const windowBody = await renderBody('rain_out_moved_v4', {
        first_name: 'Maria',
        service_type: 'Quarterly Pest Control Service',
        new_option: 'Fri, Jun 12 (10 AM - 12 PM)',
        reason_clause: reasonClause,
        link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl: SHORT_URL }),
      });
      const dayBody = await renderBody('rain_out_moved_day_v2', {
        first_name: 'Maria',
        service_type: 'Quarterly Pest Control Service',
        new_option: 'Friday, Jun 12',
        reason_clause: reasonClause,
        link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl: SHORT_URL, dayOnly: true }),
      });
      const pickBody = await renderBody('rain_out_customer_pick_v2', {
        first_name: 'Maria',
        service_type: 'Quarterly Pest Control Service',
        reason_clause: reasonClause,
        pick_by: 'Wed 8 PM',
        pick_url: SHORT_URL,
      });

      for (const body of [windowBody, dayBody, pickBody]) {
        assertCleanQuickMoveSms(body);
        expect(body).toContain('because your technician is unavailable today');
        expect(body).not.toMatch(PRIVATE_HEALTH_RE);
      }
    },
  );

  test('publicMoveReasonCode projects internal health codes (including _series) to tech_emergency and fails closed on unknown codes', () => {
    const { publicMoveReasonCode, PUBLIC_MOVE_REASON_CODES } = RainOut;
    expect(PUBLIC_MOVE_REASON_CODES.has('tech_sick')).toBe(false);
    expect(PUBLIC_MOVE_REASON_CODES.has('tech_injury')).toBe(false);
    expect(PUBLIC_MOVE_REASON_CODES.has('tech_emergency')).toBe(true);

    for (const raw of ['tech_sick', 'tech_sick_series', ' tech_sick ', 'tech_injury', 'tech_injury_series']) {
      const projected = publicMoveReasonCode(raw);
      expect(projected).toBe('tech_emergency');
      expect(PUBLIC_MOVE_REASON_CODES.has(projected)).toBe(true);
      expect(projected).not.toMatch(PRIVATE_HEALTH_RE);
    }

    for (const unknown of ['tech_bereavement', 'hr_leave', 'unknown_code', '', null, undefined]) {
      expect(publicMoveReasonCode(unknown)).toBeNull();
    }
  });
});
