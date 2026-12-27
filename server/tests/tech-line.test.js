/**
 * services/tech-line.js — the one reader of registry line ↔ technicians.twilio_number.
 */
// The one-card-per-customer write is covered on real Postgres (visit-tech-relay-postgres.test.js).
jest.mock('../services/tech-text-card', () => ({
  ...jest.requireActual('../services/tech-text-card'),
  writeTextCard: async (conn, { technicianId, maxBody: _max, payload, ...row }) => conn('tech_notifications').insert({ ...row, technician_id: technicianId, type: 'tech_line_sms', payload: JSON.stringify(payload) }),
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/technician-eligibility', () => {
  const actual = jest.requireActual('../services/technician-eligibility');
  return { ...actual, absentTechDays: jest.fn(async () => new Set()) };
});
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(async () => ({ sent: 1 })) }));

const db = require('../models/db');
const PushService = require('../services/push-notifications');
const eligibility = require('../services/technician-eligibility');
const techLine = require('../services/tech-line');
const { etDateString } = require('../utils/datetime-et');

const LINE = '+19413529161';
const HOLDER = { id: 'tech-1', name: 'Tech One', phone: '941-555-0101', employment_status: 'active', field_dispatchable: true };

function chain({ first = undefined, inserted = [] } = {}) {
  const c = {};
  for (const m of ['where', 'whereNot', 'whereNotIn', 'orderByRaw', 'select']) c[m] = jest.fn(() => c);
  c.first = jest.fn(async () => first);
  c.insert = jest.fn(async (row) => { inserted.push(row); return [1]; });
  return c;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_TECH_ALERTS = 'true'; // the alerts as a technician gets them
  delete process.env.GATE_TECH_LINES;
  eligibility.absentTechDays.mockImplementation(async () => new Set());
});

describe('technicianForLine / ringTargetForLine', () => {
  test('an assignable holder with a cell rings first, cell normalized to E.164', async () => {
    db.mockImplementation(() => chain({ first: HOLDER }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBe('+19415550101');
  });

  test('a prospective / office-only holder does not ring (office list rings as today)', async () => {
    db.mockImplementation(() => chain({ first: { ...HOLDER, employment_status: 'prospective' } }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
    db.mockImplementation(() => chain({ first: { ...HOLDER, field_dispatchable: false } }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
  });

  test('no holder, no cell, or a non-registry number → null', async () => {
    db.mockImplementation(() => chain({ first: undefined }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
    db.mockImplementation(() => chain({ first: { ...HOLDER, phone: null } }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
    db.mockImplementation(() => { throw new Error('must not query'); });
    await expect(techLine.ringTargetForLine('+19413187612')).resolves.toBeNull();
  });

  test("a holder whose phone is one of OUR Twilio lines never rings (no second inbound into /voice)", async () => {
    db.mockImplementation(() => chain({ first: { ...HOLDER, phone: '+19413187612' } }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
    db.mockImplementation(() => chain({ first: { ...HOLDER, phone: '(941) 352-9161' } }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
  });

  test('a DB failure fails soft to null', async () => {
    db.mockImplementation(() => ({ where: () => ({ first: async () => { throw new Error('pg down'); } }) }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
  });
});

describe('a day the holder does not work', () => {
  const offToday = async () => new Set([`tech-1:${etDateString()}`]);

  test('off today: their cell does not ring, so the office list answers', async () => {
    eligibility.absentTechDays.mockImplementation(offToday);
    db.mockImplementation(() => chain({ first: HOLDER }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
    const today = etDateString();
    expect(eligibility.absentTechDays).toHaveBeenCalledWith(db, { dateFrom: today, dateTo: today, technicianIds: ['tech-1'] });
  });

  test('another technician off today does not silence this line', async () => {
    eligibility.absentTechDays.mockImplementation(async () => new Set([`tech-2:${etDateString()}`]));
    db.mockImplementation(() => chain({ first: HOLDER }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBe('+19415550101');
  });

  test('a failed work-day read rings the office list', async () => {
    eligibility.absentTechDays.mockRejectedValue(new Error('pg down'));
    db.mockImplementation(() => chain({ first: HOLDER }));
    await expect(techLine.ringTargetForLine(LINE)).resolves.toBeNull();
  });

  test('a text on an off day keeps the card and sends no push', async () => {
    eligibility.absentTechDays.mockImplementation(offToday);
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
    await expect(techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'Hello' })).resolves.toBe(true);
    expect(inserted).toHaveLength(1);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
  });

  test('a failed work-day read never loses the push for a text', async () => {
    eligibility.absentTechDays.mockRejectedValue(new Error('pg down'));
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
    await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'Hello' });
    expect(inserted).toHaveLength(1);
    expect(PushService.sendToAdminUser).toHaveBeenCalledTimes(1);
  });
});

describe('lineForTechnician (customer card)', () => {
  test('gate off → null without touching the DB', async () => {
    db.mockImplementation(() => { throw new Error('must not query'); });
    await expect(techLine.lineForTechnician('tech-1')).resolves.toBeNull();
  });

  test('gate on → the registry entry for an assignable holder, null otherwise', async () => {
    process.env.GATE_TECH_LINES = 'true';
    db.mockImplementation(() => chain({ first: { ...HOLDER, twilio_number: LINE } }));
    await expect(techLine.lineForTechnician('tech-1')).resolves.toMatchObject({ number: LINE, formatted: '(941) 352-9161' });
    db.mockImplementation(() => chain({ first: { ...HOLDER, twilio_number: null } }));
    await expect(techLine.lineForTechnician('tech-1')).resolves.toBeNull();
    db.mockImplementation(() => chain({ first: { ...HOLDER, twilio_number: LINE, employment_status: 'inactive' } }));
    await expect(techLine.lineForTechnician('tech-1')).resolves.toBeNull();
  });

  test('a DB failure fails soft to null by default; strict (the tech portal) rethrows so an outage never reads as "no line"', async () => {
    process.env.GATE_TECH_LINES = 'true';
    db.mockImplementation(() => ({ where: () => ({ first: async () => { throw new Error('pg down'); } }) }));
    await expect(techLine.lineForTechnician('tech-1')).resolves.toBeNull();
    await expect(techLine.lineForTechnician('tech-1', { strict: true })).rejects.toThrow('pg down');
    await expect(techLine.techLineContext('tech-1', { strict: true })).rejects.toThrow('pg down');
  });
});

describe('notifyTechLineText', () => {
  test('writes one kept card for the holder and pushes a one-line summary', async () => {
    const inserted = [];
    const noOtherTexts = { select: async () => [] };
    for (const m of ['where', 'whereIn', 'whereBetween']) noOtherTexts[m] = () => noOtherTexts;
    db.mockImplementation((table) => {
      if (table === 'sms_log') return noOtherTexts;
      return table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER });
    });
    const ok = await techLine.notifyTechLineText({
      lineNumber: LINE, from: '+19415550199', body: 'Gate code is 4412, dog is friendly',
      customer: { id: 'c1', first_name: 'Maria', last_name: 'Ruiz' }, mediaCount: 0, messageSid: 'SM-1',
    });
    expect(ok).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ technician_id: 'tech-1', type: 'tech_line_sms' });
    expect(inserted[0].message).toBe('Text from Maria Ruiz: Gate code is 4412, dog is friendly');
    expect(JSON.parse(inserted[0].payload)).toMatchObject({
      headline: 'Text on your line', line: LINE, from: '+19415550199', customer_id: 'c1',
      customer_name: 'Maria Ruiz', body: 'Gate code is 4412, dog is friendly', media_count: 0,
    });
    expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'Text from Maria Ruiz', body: 'Gate code is 4412, dog is friendly', url: '/admin/dispatch?tab=schedule&notices=1', tag: 'waves-sms_reply-SM-1',
    }));
  });

  test.each(['My card is 4242 4242 4242 4242', 'CVV 482 exp 09/28'])('card details stay with the office: %s', async (body) => {
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
    await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body });
    expect(JSON.stringify(inserted)).not.toContain(body);
    expect(JSON.stringify(PushService.sendToAdminUser.mock.calls)).not.toContain(body);
    expect(JSON.parse(inserted[0].payload).body).toBe('A message with card or account details. The office has it.');
  });

  describe('a card number sent in parts', () => {
    const cardFor = async (body, { earlier = [], role, fails = false } = {}) => {
      const inserted = [];
      const read = { select: async () => { if (fails) throw new Error('pg down'); return earlier.map((message_body, i) => ({ message_body, from_phone: '+19415550199', created_at: new Date(), twilio_sid: `SM-old-${i}` })); } };
      for (const m of ['where', 'whereIn', 'whereBetween', 'whereRaw']) read[m] = () => read;
      db.mockImplementation((table) => {
        if (table === 'sms_log') return read;
        return table === 'tech_notifications' ? chain({ inserted }) : chain({ first: { ...HOLDER, ...(role ? { role } : {}) } });
      });
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body, messageSid: 'SM-2' });
      return [JSON.parse(inserted[0].payload).body, PushService.sendToAdminUser.mock.calls.at(-1)[1].body];
    };
    const NOTE = 'A message with card or account details. The office has it.';

    test('a numbers-only text after another one is hidden on the card and the banner', async () => {
      expect(await cardFor('4242', { earlier: ['4242'] })).toEqual([NOTE, NOTE]);
      expect(await cardFor('4242', { earlier: ['hello', '4242-4242'] })).toEqual([NOTE, NOTE]);
    });
    test('one gate code alone, or after a plain text, shows', async () => {
      expect(await cardFor('4521')).toEqual(['4521', '4521']);
      expect(await cardFor('4521', { earlier: ['Here is the gate code'] })).toEqual(['4521', '4521']);
    });
    test('a failed read hides it; an admin on the line still reads it', async () => {
      expect(await cardFor('4242', { fails: true })).toEqual([NOTE, NOTE]);
      expect(await cardFor('4242', { earlier: ['4242'], role: 'admin' })).toEqual(['4242', '4242']);
    });
  });

  test('an admin who holds a line reads the card details themselves, on the card and the banner', async () => {
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: { ...HOLDER, role: 'admin' } })));
    await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'My card is 4242 4242 4242 4242' });
    expect(JSON.parse(inserted[0].payload).body).toBe('My card is 4242 4242 4242 4242');
    expect(PushService.sendToAdminUser.mock.calls[0][1].body).toBe('My card is 4242 4242 4242 4242');
  });

  // The service worker replaces a banner with the same tag without a sound.
  test("technician alerts off: a text from a number on no customer account is one admin notification; a customer's already rang", async () => {
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(true);
    db.mockImplementation(() => chain({ first: HOLDER }));
    const text = (customer, messageSid) => techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550188', body: 'Is anyone coming today?', customer, messageSid });
    await expect(text(null, 'SM1')).resolves.toBe(true);
    await expect(text({ id: 'cust-1', first_name: 'Fixture', last_name: 'Alpha' }, 'SM2')).resolves.toBe(true);
    const calls = tell.mock.calls.map(([told]) => told);
    tell.mockRestore();
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ technicianId: 'tech-1', key: 'tech-line-text:SM1', customer: '(941) 555-0188', detail: 'Is anyone coming today?', link: '/admin/communications?message=SM1' });
    expect(calls[0].say('(941) 555-0188', 'Tech')).toBe("text from (941) 555-0188 on Tech's number");
  });

  test('two texts from one sender are two banners', async () => {
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted: [] }) : chain({ first: HOLDER })));
    for (const messageSid of ['SM-1', 'SM-2']) {
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hello', messageSid });
    }
    expect(PushService.sendToAdminUser.mock.calls.map(([, push]) => push.tag)).toEqual(['waves-sms_reply-SM-1', 'waves-sms_reply-SM-2']);
  });

  test('unknown sender shows a formatted number; photos-only text names the media', async () => {
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
    await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: '', customer: null, mediaCount: 2 });
    expect(inserted[0].message).toBe('Text from (941) 555-0199: 2 photos');
    expect(JSON.parse(inserted[0].payload).customer_name).toBe('(941) 555-0199');
  });

  describe('GATE_TECH_LOGIN_PRIVACY: a matched customer is named only when on the holder\'s route', () => {
    const scope = require('../services/technician-visit-scope');
    const OFF_ROUTE = { id: 'c-off', first_name: 'Test', last_name: 'Caller' };

    beforeEach(() => { jest.spyOn(scope, 'technicianServicesCustomer'); });
    afterEach(() => { jest.restoreAllMocks(); delete process.env.GATE_TECH_LOGIN_PRIVACY; });

    test('gate on, customer off the route: the card and the push show the formatted number, not the name', async () => {
      process.env.GATE_TECH_LOGIN_PRIVACY = 'true';
      scope.technicianServicesCustomer.mockResolvedValue(false);
      const inserted = [];
      db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'Is anyone coming?', customer: OFF_ROUTE });
      expect(scope.technicianServicesCustomer).toHaveBeenCalledWith({ techRole: 'technician', technicianId: 'tech-1' }, 'c-off');
      expect(inserted[0].message).toBe('Text from (941) 555-0199: Is anyone coming?');
      expect(JSON.parse(inserted[0].payload)).toMatchObject({ customer_id: null, customer_name: '(941) 555-0199' });
      expect(PushService.sendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({ title: 'Text from (941) 555-0199' }));
    });

    test('gate on, customer on the route: the name stays', async () => {
      process.env.GATE_TECH_LOGIN_PRIVACY = 'true';
      scope.technicianServicesCustomer.mockResolvedValue(true);
      const inserted = [];
      db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'On my way out', customer: OFF_ROUTE });
      expect(inserted[0].message).toBe('Text from Test Caller: On my way out');
    });

    test('gate on, route check fails: counts as off the route (fail closed)', async () => {
      process.env.GATE_TECH_LOGIN_PRIVACY = 'true';
      scope.technicianServicesCustomer.mockRejectedValue(new Error('db down'));
      const inserted = [];
      db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hello', customer: OFF_ROUTE });
      expect(inserted[0].message).toBe('Text from (941) 555-0199: hello');
    });

    test('gate off: the name shows with no route lookup, as before', async () => {
      const inserted = [];
      db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hello', customer: OFF_ROUTE });
      expect(inserted[0].message).toBe('Text from Test Caller: hello');
      expect(scope.technicianServicesCustomer).not.toHaveBeenCalled();
    });
  });

  // The card's Reply (TechNoticeFeed) texts the visit's customer at the phone on file
  // (POST /api/tech/line/sms), so the card names a visit only when that phone texted.
  describe('reply_visit_id', () => {
    const ON_FILE = { id: 'c1', first_name: 'Pat', last_name: 'Example', phone: '941-555-0199' };
    function mockTables({ visit = { id: 'svc-1' }, visitError = null } = {}) {
      const inserted = [];
      const visitChain = chain({ first: visit });
      if (visitError) visitChain.first = jest.fn(async () => { throw visitError; });
      db.mockImplementation((table) => {
        if (table === 'tech_notifications') return chain({ inserted });
        if (table === 'scheduled_services') return visitChain;
        return chain({ first: HOLDER });
      });
      return { inserted, visitChain };
    }

    test('a text from the phone on file names the holder\'s own visit of that customer', async () => {
      const { inserted, visitChain } = mockTables();
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'Running late?', customer: ON_FILE });
      expect(JSON.parse(inserted[0].payload).reply_visit_id).toBe('svc-1');
      expect(visitChain.where).toHaveBeenCalledWith({ customer_id: 'c1' });
      expect(visitChain.where).toHaveBeenCalledWith('scheduled_services.technician_id', 'tech-1');
    });

    test.each([
      ['another phone texted (a service contact or a shared number)', { ...ON_FILE, phone: '941-555-0123' }],
      ['no customer matched', null],
    ])('%s: no Reply, and no visit lookup', async (_label, customer) => {
      const { inserted } = mockTables();
      await techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hello', customer });
      expect(JSON.parse(inserted[0].payload).reply_visit_id).toBeNull();
      expect(db).not.toHaveBeenCalledWith('scheduled_services');
    });

    test.each([
      ['no own visit of that customer in scope', { visit: null }],
      ['the visit lookup fails', { visitError: new Error('db down') }],
    ])('%s: no Reply; the card is still written', async (_label, opts) => {
      const { inserted } = mockTables(opts);
      await expect(techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hello', customer: ON_FILE })).resolves.toBe(true);
      expect(JSON.parse(inserted[0].payload).reply_visit_id).toBeNull();
    });
  });

  test('no assignable holder → nothing written, nothing pushed', async () => {
    db.mockImplementation(() => chain({ first: undefined }));
    await expect(techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hi' })).resolves.toBe(false);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
  });

  test('a failed push never undoes the card', async () => {
    const inserted = [];
    db.mockImplementation((table) => (table === 'tech_notifications' ? chain({ inserted }) : chain({ first: HOLDER })));
    PushService.sendToAdminUser.mockRejectedValueOnce(new Error('vapid'));
    await expect(techLine.notifyTechLineText({ lineNumber: LINE, from: '+19415550199', body: 'hi' })).resolves.toBe(true);
    expect(inserted).toHaveLength(1);
  });
});
