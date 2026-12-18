// PR 1 Robocall Shield Hygiene guard tests (owner 2026-12-08):
//   - silent_voicemail 90-day TTL, voice-only (never drops/hides SMS), customer bypass (fail-open)
//   - atomic upsertSilentVoicemailNumber safety guards (customers, open leads, staff, owned, hard_block SQL precedence)
//   - transactional 1-tap Junk and Save phone bell buttons (never writes primary holder login phone; marks service_contact slots unconsented)
//   - notification-triggers wiring & unlisted customer phone detection
// All fixtures synthetic (555-01xx numbers, fictional names).

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../routes/admin-communications', () => ({ placeCallFromAlert: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
jest.mock('../services/notification-service', () => ({
  markAdminDone: jest.fn(async () => 1),
  _private: { NOTIFICATION_VERSION_SQL: 'md5(content)' },
}));
jest.mock('../services/admin-alert-buttons', () => ({
  closeNoteButtons: (id) => ({ kind: 'close_note', items: [{ id, label: id === 'handled' ? 'Handled' : 'Called back' }] }),
  _private: { closeNoteHandler: { run: jest.fn() } },
}));

const mockState = {
  blockedNumbers: [],
  blockedAttempts: [],
  customers: [],
  leads: [],
  technicians: [],
  callLog: [],
  customerLookupError: null,
  customerUpdates: [],
  callLogUpdates: [],
  rawCalls: [],
  failCallLogLink: false,
};

jest.mock('../models/db', () => {
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const db = jest.fn((table) => {
    const state = {
      whereObj: null,
      whereRawSql: [],
      whereRawBindings: [],
      whereInCols: [],
      whereNulls: [],
      whereNotNulls: [],
    };
    const matchRow = (row) => {
      if (state.whereObj && !Object.entries(state.whereObj).every(([k, v]) => row[k] === v)) return false;
      if (state.whereNulls.some((col) => row[col] != null)) return false;
      if (state.whereNotNulls.some((col) => row[col] == null)) return false;
      for (const { col, values } of state.whereInCols) {
        if (typeof col === 'string') {
          if (!values.includes(row[col])) return false;
        } else if (!values.includes(digits(row.phone))) return false;
      }
      if (table === 'customers' && state.whereRawSql.length) {
        const sqlJoined = state.whereRawSql.join(' ');
        if (sqlJoined.includes('NULLIF(BTRIM')) {
          const m = sqlJoined.match(/COALESCE\((\w+),/);
          if (m && String(row[m[1]] || '').trim()) return false;
        } else if (state.whereRawBindings.length) {
          const { phoneIdentityKey } = require('../utils/phone');
          const keys = new Set(state.whereRawBindings);
          const cols = ['phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone', 'secondary_phone'];
          if (!cols.some((c) => keys.has(digits(row[c])) || keys.has(phoneIdentityKey(String(row[c] || ''))))) return false;
        }
      }
      return true;
    };
    const rowsFor = () => {
      if (table === 'blocked_numbers') return mockState.blockedNumbers;
      if (table === 'customers') return mockState.customers;
      if (table === 'leads') return mockState.leads;
      if (table === 'technicians') return mockState.technicians;
      if (table === 'call_log') return mockState.callLog;
      return [];
    };
    const builder = {
      select: jest.fn(() => builder),
      forUpdate: jest.fn(() => builder),
      where: jest.fn((a, b) => {
        if (typeof a === 'object') state.whereObj = { ...(state.whereObj || {}), ...a };
        else state.whereObj = { ...(state.whereObj || {}), [a]: b };
        return builder;
      }),
      whereNull: jest.fn((c) => { state.whereNulls.push(c); return builder; }),
      whereNotNull: jest.fn((c) => { state.whereNotNulls.push(c); return builder; }),
      whereIn: jest.fn((col, values) => { state.whereInCols.push({ col, values }); return builder; }),
      whereRaw: jest.fn((sql, bindings = []) => {
        state.whereRawSql.push(sql);
        state.whereRawBindings.push(...bindings);
        return builder;
      }),
      timeout: jest.fn(() => builder),
      limit: jest.fn(async (n) => {
        if (table === 'customers' && mockState.customerLookupError) throw mockState.customerLookupError;
        return rowsFor().filter(matchRow).slice(0, n);
      }),
      first: jest.fn(async () => {
        if (table === 'customers' && mockState.customerLookupError) throw mockState.customerLookupError;
        return rowsFor().find(matchRow) || null;
      }),
      insert: jest.fn((row) => {
        if (table === 'blocked_call_attempts') {
          mockState.blockedAttempts.push(row);
          return Promise.resolve([row]);
        }
        return Promise.resolve([row]);
      }),
      update: jest.fn(async (patch) => {
        if (table === 'call_log' && mockState.failCallLogLink) return 0;
        const matched = rowsFor().filter(matchRow);
        for (const r of matched) Object.assign(r, patch);
        if (table === 'customers') mockState.customerUpdates.push({ patch, count: matched.length });
        if (table === 'call_log') mockState.callLogUpdates.push({ patch, count: matched.length });
        return matched.length;
      }),
    };
    return builder;
  });

  db.raw = jest.fn((sql, bindings = []) => {
    mockState.rawCalls.push({ sql, bindings });
    if (String(sql).includes("VALUES (?, 'hard_block'")) {
      const [number, blockedBy, reason, blockedAt] = bindings;
      const existing = mockState.blockedNumbers.find((b) => b.number === number);
      if (!existing) {
        mockState.blockedNumbers.push({ number, block_type: 'hard_block', blocked_by: blockedBy, reason, auto_blocked: false, blocked_at: blockedAt });
        return Promise.resolve({ rows: [{ created: true }] });
      }
      if (existing.block_type === 'hard_block') return Promise.resolve({ rows: [] });
      Object.assign(existing, { block_type: 'hard_block', blocked_by: blockedBy, reason: reason || existing.reason, auto_blocked: false, blocked_at: blockedAt });
      return Promise.resolve({ rows: [{ created: false }] });
    }
    if (String(sql).includes('INSERT INTO blocked_numbers')) {
      const [number, blockedBy, reason, autoBlocked, blockedAt] = bindings;
      const existing = mockState.blockedNumbers.find((b) => b.number === number);
      if (!existing) {
        const row = { number, block_type: 'silent_voicemail', blocked_by: blockedBy, reason, auto_blocked: autoBlocked, blocked_at: blockedAt };
        mockState.blockedNumbers.push(row);
        return Promise.resolve({ rows: [{ block_type: 'silent_voicemail', auto_blocked: autoBlocked }] });
      }
      if (existing.block_type !== 'silent_voicemail') return Promise.resolve({ rows: [] });
      const expired = existing.blocked_at && (Date.now() - new Date(existing.blocked_at).getTime()) > 90 * 86400 * 1000;
      const canAutoOverwrite = existing.auto_blocked || expired;
      if (autoBlocked && !canAutoOverwrite) return Promise.resolve({ rows: [] });
      Object.assign(existing, { block_type: 'silent_voicemail', blocked_by: blockedBy, reason, auto_blocked: autoBlocked, blocked_at: blockedAt });
      return Promise.resolve({ rows: [{ block_type: 'silent_voicemail', auto_blocked: autoBlocked }] });
    }
    return { __raw: sql, bindings };
  });

  db.transaction = jest.fn(async (fn) => {
    // Snapshot state so thrown errors roll back cleanly like PostgreSQL.
    const snapCustomers = mockState.customers.map((c) => ({ ...c }));
    const snapCalls = mockState.callLog.map((c) => ({ ...c }));
    try {
      return await fn(db);
    } catch (err) {
      mockState.customers = snapCustomers;
      mockState.callLog = snapCalls;
      throw err;
    }
  });
  return db;
});

const {
  checkInboundBlock,
  upsertSilentVoicemailNumber,
  upsertHardBlockNumber,
  isSilentVoicemailExpired,
  SILENT_VOICEMAIL_TTL_DAYS,
} = require('../middleware/spam-block');
const { callButtons, buttonHandler } = require('../services/alert-call-button');
const { buttonViolations } = jest.requireActual('../services/admin-alert-compose');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const { recordAuditEvent } = require('../services/audit-log');
const NotificationService = require('../services/notification-service');
const CallRecordingProcessor = require('../services/call-recording-processor');

const CALL_ID = '00000000-0000-4000-8000-0000000000d1';
const CUST_ID = '00000000-0000-4000-8000-0000000000c1';
const OTHER_CUST_ID = '00000000-0000-4000-8000-0000000000c2';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
const SPAM_PHONE = '+19415550199';
const CUST_PHONE = '+19415550188';
const UNLISTED_PHONE = '+19415550177';
const MAIN_LINE = '+19412975749';

beforeEach(() => {
  jest.clearAllMocks();
  mockState.blockedNumbers = [];
  mockState.blockedAttempts = [];
  mockState.customers = [];
  mockState.leads = [];
  mockState.technicians = [];
  mockState.callLog = [];
  mockState.customerLookupError = null;
  mockState.customerUpdates = [];
  mockState.callLogUpdates = [];
  mockState.rawCalls = [];
  mockState.failCallLogLink = false;
});

describe('spam-block silent_voicemail runtime enforcement', () => {
  const CALL = { from: SPAM_PHONE, to: MAIN_LINE, channel: 'voice', twilioSid: 'CA_silent_1' };

  test('active silent_voicemail routes voice to silentVoicemail without blocking/hanging up and records audit row', async () => {
    mockState.blockedNumbers.push({
      number: SPAM_PHONE,
      block_type: 'silent_voicemail',
      blocked_at: new Date(Date.now() - 5 * 86400 * 1000).toISOString(),
    });
    const res = await checkInboundBlock(CALL);
    expect(res).toEqual({ blocked: false, silentVoicemail: true, blockType: 'silent_voicemail' });
    expect(mockState.blockedAttempts).toHaveLength(1);
    expect(mockState.blockedAttempts[0].block_type).toBe('silent_voicemail');
  });

  test('expired silent_voicemail (>90 days) allows call through with no silentVoicemail route', async () => {
    const expiredAt = new Date(Date.now() - (SILENT_VOICEMAIL_TTL_DAYS + 2) * 86400 * 1000).toISOString();
    expect(isSilentVoicemailExpired({ block_type: 'silent_voicemail', blocked_at: expiredAt })).toBe(true);
    mockState.blockedNumbers.push({ number: SPAM_PHONE, block_type: 'silent_voicemail', blocked_at: expiredAt });
    const res = await checkInboundBlock(CALL);
    expect(res).toEqual({ blocked: false });
    expect(mockState.blockedAttempts).toHaveLength(0);
  });

  test('silent_voicemail NEVER blocks SMS channel', async () => {
    mockState.blockedNumbers.push({
      number: SPAM_PHONE,
      block_type: 'silent_voicemail',
      blocked_at: new Date().toISOString(),
    });
    const res = await checkInboundBlock({ ...CALL, channel: 'sms', twilioSid: 'SM_1' });
    expect(res).toEqual({ blocked: false });
    expect(mockState.blockedAttempts).toHaveLength(0);
  });

  test('silent_voicemail NEVER intercepts a known customer (all 5 phone slots)', async () => {
    mockState.blockedNumbers.push({
      number: CUST_PHONE,
      block_type: 'silent_voicemail',
      blocked_at: new Date().toISOString(),
    });
    mockState.customers.push({ id: CUST_ID, phone: '+19415550101', secondary_phone: CUST_PHONE, deleted_at: null });
    const res = await checkInboundBlock({ ...CALL, from: CUST_PHONE });
    expect(res).toEqual({ blocked: false });
    expect(mockState.blockedAttempts).toHaveLength(0);
  });

  test('silent_voicemail fails open when customer check errors', async () => {
    mockState.blockedNumbers.push({
      number: SPAM_PHONE,
      block_type: 'silent_voicemail',
      blocked_at: new Date().toISOString(),
    });
    mockState.customerLookupError = new Error('db hiccup');
    const res = await checkInboundBlock(CALL);
    expect(res).toEqual({ blocked: false });
    expect(mockState.blockedAttempts).toHaveLength(0);
  });
});

describe('upsertSilentVoicemailNumber safety guards & atomic hard_block precedence', () => {
  test('refuses live customers (including secondary/service contact slots), open leads, active staff, and Waves lines', async () => {
    mockState.customers.push({ id: CUST_ID, phone: '+19415550101', service_contact2_phone: '(941) 555-0188', deleted_at: null });
    expect(await upsertSilentVoicemailNumber({ phone: CUST_PHONE, blockedBy: ADMIN_ID })).toMatchObject({ ok: false, code: 'customer_number' });

    mockState.leads.push({ id: 'lead-1', phone: '(941) 555-0199', status: 'new', converted_at: null, deleted_at: null });
    expect(await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, blockedBy: ADMIN_ID })).toMatchObject({ ok: false, code: 'lead_number' });

    mockState.leads = [];
    mockState.technicians.push({ id: 'tech-1', phone: SPAM_PHONE, employment_status: 'active' });
    expect(await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, blockedBy: ADMIN_ID })).toMatchObject({ ok: false, code: 'staff_number' });

    expect(await upsertSilentVoicemailNumber({ phone: MAIN_LINE, blockedBy: ADMIN_ID })).toMatchObject({ ok: false, code: 'internal_number' });
    expect(await upsertSilentVoicemailNumber({ phone: 'anonymous', blockedBy: ADMIN_ID })).toMatchObject({ ok: false, code: 'invalid_number' });
    expect(mockState.blockedNumbers).toHaveLength(0);
  });

  test('preserves hard_block and sms_silent atomically; upgrades silent_voicemail to hard_block; refreshes expired manual entry on auto-flag', async () => {
    mockState.blockedNumbers.push({ number: SPAM_PHONE, block_type: 'hard_block', auto_blocked: false });
    const hardRes = await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, blockedBy: ADMIN_ID, autoBlocked: false });
    expect(hardRes).toMatchObject({ ok: true, blockType: 'hard_block', preservedHardBlock: true });
    expect(mockState.blockedNumbers[0].block_type).toBe('hard_block');

    // Never overwrites an existing sms_silent block (which would un-block SMS)
    mockState.blockedNumbers = [{ number: SPAM_PHONE, block_type: 'sms_silent', auto_blocked: false }];
    const smsRes = await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, blockedBy: ADMIN_ID, autoBlocked: false });
    expect(smsRes).toMatchObject({ ok: true, blockType: 'sms_silent', preservedStronger: true });
    expect(mockState.blockedNumbers[0].block_type).toBe('sms_silent');

    mockState.blockedNumbers = [];
    const created = await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, blockedBy: ADMIN_ID, reason: 'Salesperson', autoBlocked: false });
    expect(created).toMatchObject({ ok: true, blockType: 'silent_voicemail', number: SPAM_PHONE, written: true });
    expect(mockState.blockedNumbers[0]).toMatchObject({ number: SPAM_PHONE, block_type: 'silent_voicemail', auto_blocked: false });

    const activeAuto = await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, reason: 'Auto bot', autoBlocked: true });
    expect(activeAuto).toMatchObject({ ok: true, preservedManual: true });

    mockState.blockedNumbers[0].blocked_at = new Date(Date.now() - 100 * 86400 * 1000).toISOString();
    const refreshed = await upsertSilentVoicemailNumber({ phone: SPAM_PHONE, reason: 'Auto bot', autoBlocked: true });
    expect(refreshed).toMatchObject({ ok: true, written: true });
    expect(mockState.blockedNumbers[0].auto_blocked).toBe(true);

    // Atomic hard_block upgrade from Calls tab / inbox promotes silent_voicemail -> hard_block
    const upgraded = await upsertHardBlockNumber({ number: SPAM_PHONE, blockedBy: ADMIN_ID, reason: 'Manual block' });
    expect(upgraded).toEqual({ created: false, upgraded: true });
    expect(mockState.blockedNumbers[0].block_type).toBe('hard_block');
  });
});

describe('1-tap Junk and Save phone bell buttons', () => {
  test('callButtons enforces <=3 buttons, passes composer rules, and never attaches Junk on customer rows', () => {
    const junkBtns = callButtons({ callLogId: CALL_ID, close: 'called_back', junk: true });
    expect(junkBtns.items.map((i) => i.id)).toEqual(['call', 'called_back', 'junk']);
    expect(buttonViolations(junkBtns)).toEqual([]);

    const saveBtns = callButtons({ callLogId: CALL_ID, close: 'called_back', savePhoneCustomerId: CUST_ID, savePhoneCustomerName: 'Jane Doe' });
    expect(saveBtns.items.map((i) => i.id)).toEqual(['call', 'called_back', 'save_phone']);
    expect(saveBtns.items[2].prompt).toBe('Save this number as a contact on Jane Doe?');
    expect(buttonViolations(saveBtns)).toEqual([]);

    const custBtns = callButtons({ callLogId: CALL_ID, customerId: CUST_ID, close: 'called_back', junk: true });
    expect(custBtns.items.map((i) => i.id)).toEqual(['call', 'called_back']);
  });

  test('notification-triggers wires Junk only for unknown callers (not Sandy failures) and Save phone for unlisted customer voicemails', () => {
    const unkMissed = TRIGGER_REGISTRY.customer_missed_call.build({ callLogId: CALL_ID, customerId: null, name: 'unknown caller', phone: SPAM_PHONE });
    expect(unkMissed.alert.buttons.items.map((i) => i.id)).toEqual(['call', 'called_back', 'junk']);

    const custMissed = TRIGGER_REGISTRY.customer_missed_call.build({ callLogId: CALL_ID, customerId: CUST_ID, name: 'Jane Doe', phone: CUST_PHONE });
    expect(custMissed.alert.buttons.items.map((i) => i.id)).toEqual(['call', 'called_back']);

    const unkVm = TRIGGER_REGISTRY.customer_voicemail_callback.build({ callLogId: CALL_ID, customerId: null, phone: SPAM_PHONE });
    expect(unkVm.alert.buttons.items.map((i) => i.id)).toEqual(['call', 'called_back', 'junk']);

    const sandyVm = TRIGGER_REGISTRY.customer_voicemail_callback.build({ callLogId: CALL_ID, customerId: null, phone: SPAM_PHONE, reason: 'sandy_provider_failure' });
    expect(sandyVm.alert.buttons.items.map((i) => i.id)).toEqual(['call', 'called_back']);

    const saveVm = TRIGGER_REGISTRY.customer_voicemail_callback.build({ callLogId: CALL_ID, customerId: CUST_ID, savePhoneCustomerId: CUST_ID, phone: UNLISTED_PHONE });
    expect(saveVm.alert.buttons.items.map((i) => i.id)).toEqual(['call', 'called_back', 'save_phone']);
  });

  test('Junk tap marks unknown inbound caller silent_voicemail, writes zero-PII audit, closes alert; refuses customer calls', async () => {
    mockState.callLog.push({ id: CALL_ID, direction: 'inbound', from_phone: SPAM_PHONE, customer_id: null });
    const res = await buttonHandler.run({
      row: { id: 'n-1' },
      item: { id: 'junk', args: { callLogId: CALL_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-1',
    });
    expect(res).toMatchObject({ ok: true, closed: true });
    expect(mockState.blockedNumbers[0]).toMatchObject({ number: SPAM_PHONE, block_type: 'silent_voicemail', auto_blocked: false });
    expect(NotificationService.markAdminDone).toHaveBeenCalledWith(['n-1'], expect.objectContaining({ expectedVersion: 'ver-1' }));
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'spam.silent_voicemail.set', resource_id: CALL_ID }));

    // If alert changed concurrently (markAdminDone returns 0), keepOpen:true instead of pretending closed
    NotificationService.markAdminDone.mockResolvedValueOnce(0);
    const changed = await buttonHandler.run({
      row: { id: 'n-1b' },
      item: { id: 'junk', args: { callLogId: CALL_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-1b',
    });
    expect(changed).toMatchObject({ ok: true, keepOpen: true });

    mockState.callLog[0].customer_id = CUST_ID;
    const refused = await buttonHandler.run({
      row: { id: 'n-2' },
      item: { id: 'junk', args: { callLogId: CALL_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-2',
    });
    expect(refused).toMatchObject({ ok: false, code: 'customer_number' });
  });

  test('Save phone never writes primary/secondary holder phones, checks whole slot vacancy, marks service_contact unconsented, and rolls back if call_log changes', async () => {
    mockState.callLog.push({ id: CALL_ID, direction: 'inbound', from_phone: UNLISTED_PHONE, customer_id: null });
    // Even if phone & secondary_phone are null and slot 1 has a name without a phone,
    // Save phone MUST skip holder phones AND skip partially populated slot 1 -> write vacant slot 2 with unconsented hold.
    mockState.customers.push({
      id: CUST_ID,
      phone: null,
      secondary_phone: null,
      service_contact_phone: null,
      service_contact_name: 'Existing Spouse',
      service_contact_email: null,
      service_contact_role: null,
      service_contact2_phone: null,
      service_contact2_name: null,
      service_contact2_email: null,
      service_contact2_role: null,
      service_contact3_phone: null,
      service_contact3_name: null,
      service_contact3_email: null,
      service_contact3_role: null,
      service_contacts_consent_at: new Date(),
      deleted_at: null,
    });

    const ok = await buttonHandler.run({
      row: { id: 'n-3' },
      item: { id: 'save_phone', args: { callLogId: CALL_ID, customerId: CUST_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-3',
    });
    expect(ok).toEqual({ ok: true, keepOpen: true, message: 'Saved contact phone on customer profile.' });
    expect(mockState.customers[0].phone).toBeNull();
    expect(mockState.customers[0].secondary_phone).toBeNull();
    expect(mockState.customers[0].service_contact_phone).toBeNull();
    expect(mockState.customers[0].service_contact2_phone).toBe(UNLISTED_PHONE);
    expect(mockState.callLog[0].customer_id).toBe(CUST_ID);
    expect(mockState.customerUpdates[0].patch.service_preferences.__raw).toContain('unconsented_slot_phone_keys');
    expect(mockState.customerUpdates[0].patch.service_preferences.bindings[0]).toBe('9415550177');

    // Concurrent call_log link failure rolls back the customer profile write atomically.
    const SECOND_UNLISTED = '+19415550175';
    mockState.callLog[0] = { id: CALL_ID, direction: 'inbound', from_phone: SECOND_UNLISTED, customer_id: null };
    mockState.failCallLogLink = true;
    const rolledBack = await buttonHandler.run({
      row: { id: 'n-3c' },
      item: { id: 'save_phone', args: { callLogId: CALL_ID, customerId: CUST_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-3c',
    });
    expect(rolledBack).toMatchObject({ ok: false, code: 'changed' });
    expect(mockState.customers[0].service_contact3_phone).toBeNull();
    mockState.failCallLogLink = false;

    // Duplicate customer guard
    mockState.callLog[0] = { id: CALL_ID, direction: 'inbound', from_phone: '+19415550166', customer_id: null };
    mockState.customers.push({ id: OTHER_CUST_ID, phone: '+19415550166', deleted_at: null });
    expect(await buttonHandler.run({
      row: { id: 'n-4' },
      item: { id: 'save_phone', args: { callLogId: CALL_ID, customerId: CUST_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-5',
    })).toMatchObject({ ok: false, code: 'duplicate_customer' });

    // Full slots guard (slot 1 has name, slot 2 has phone, slot 3 has email -> all 3 occupied)
    mockState.callLog[0] = { id: CALL_ID, direction: 'inbound', from_phone: '+19415550155', customer_id: CUST_ID };
    mockState.customers[0].service_contact3_email = 'contact3@example.test';
    expect(await buttonHandler.run({
      row: { id: 'n-5' },
      item: { id: 'save_phone', args: { callLogId: CALL_ID, customerId: CUST_ID } },
      technicianId: ADMIN_ID,
      claimedVersion: 'ver-6',
    })).toMatchObject({ ok: false, code: 'slots_full' });
  });
});

describe('isUnlistedCustomerCallPhone', () => {
  test('returns true only when an inbound NANP caller has a completely vacant service-contact slot', () => {
    const cust = {
      id: CUST_ID,
      phone: CUST_PHONE,
      secondary_phone: null,
      service_contact_phone: null,
      service_contact_name: null,
      service_contact_email: null,
      service_contact_role: null,
      service_contact2_phone: null,
      service_contact3_phone: null,
    };
    expect(CallRecordingProcessor.isUnlistedCustomerCallPhone({ direction: 'inbound', from_phone: UNLISTED_PHONE }, cust)).toBe(true);
    expect(CallRecordingProcessor.isUnlistedCustomerCallPhone({ direction: 'inbound', from_phone: CUST_PHONE }, cust)).toBe(false);
    expect(CallRecordingProcessor.isUnlistedCustomerCallPhone({ direction: 'outbound-api', from_phone: UNLISTED_PHONE }, cust)).toBe(false);
    expect(CallRecordingProcessor.isUnlistedCustomerCallPhone({ direction: 'inbound', from_phone: MAIN_LINE }, cust)).toBe(false);
    expect(CallRecordingProcessor.isUnlistedCustomerCallPhone(
      { direction: 'inbound', from_phone: UNLISTED_PHONE },
      {
        ...cust,
        service_contact_name: 'Spouse',
        service_contact2_email: 'other@example.test',
        service_contact3_phone: '+19415550114',
      },
    )).toBe(false);
  });
});
