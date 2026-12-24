/**
 * The two texting-consent alert classes against live Postgres, through the real sweep (owner 2026-12-24): the customer's
 * own START closes the opt-out alert, a suppression closes the wrong-number check, and nothing else does.
 */
jest.mock('../services/new-lead-reminder', () => ({ runNewLeadReminder: jest.fn(async () => ({ skipped: true, reason: 'not_this_suite' })) }));
const { randomUUID } = require('node:crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('texting-consent alerts close by themselves (live Postgres)', () => {
  let db;
  let sweep;
  let suppression;
  let applyInboundOptout;
  const made = { alerts: [], phones: [], sids: [] };

  beforeAll(() => {
    db = require('../models/db');
    sweep = require('../services/admin-alert-relevance').runAdminAlertRelevanceSweep;
    suppression = require('../services/messaging/validators/suppression');
    ({ applyInboundOptout } = require('../services/messaging/inbound-optout'));
  });
  afterAll(async () => {
    await db('audit_log').where({ resource_type: 'notification' }).whereIn('resource_id', made.alerts).del();
    await db('notifications').whereIn('id', made.alerts).del();
    await db('sms_log').whereIn('twilio_sid', made.sids).del();
    await db('inbound_sms_optout_receipts').whereIn('message_sid', made.sids).del();
    await db('messaging_suppression').whereIn('phone', made.phones).del();
    await db.destroy();
  }, 120000);

  const newText = () => {
    const sid = `SM${randomUUID().replace(/-/g, '')}`;
    const phone = `+1555555${String(6000 + made.phones.length)}`;
    made.sids.push(sid);
    made.phones.push(phone);
    return { sid, phone };
  };
  const alert = async (prefix, sid, doneWhen) => {
    const [row] = await db('notifications').insert({
      recipient_type: 'admin', category: 'inbound_sms', title: 'Fixture alert',
      metadata: JSON.stringify({ dedupeKey: `${prefix}${sid}`, messageSid: sid, doneWhen }),
    }).returning('id');
    made.alerts.push(row.id);
    return row.id;
  };
  const optedOut = async () => {
    const text = newText();
    await applyInboundOptout({ messageSid: text.sid, phone: text.phone, customerId: null, reason: 'opt_out_keyword', source: 'synthetic-test', capturedBody: 'STOP' });
    return { ...text, id: await alert('sms-opt-out:', text.sid, 'opt_out_reviewed') };
  };
  const state = (id) => db('notifications').where({ id }).first('done_at', 'done_by', 'resolution');

  test('START closes the opt-out alert; a plain STOP and an office clear leave theirs open', async () => {
    const [started, stopped, cleared] = [await optedOut(), await optedOut(), await optedOut()];
    await suppression.clearSuppression({ phone: started.phone, source: 'twilio_webhook_exact_keyword' });
    await suppression.clearSuppression({ phone: cleared.phone, source: 'admin' });

    await sweep({ now: new Date() });

    expect(await state(started.id)).toMatchObject({ done_by: 'relevance', resolution: 'They texted START, so texts are back on' });
    expect((await state(stopped.id)).done_at).toBeNull();
    expect((await state(cleared.id)).done_at).toBeNull();
  });

  test('a START older than the opt-out closes nothing', async () => {
    const text = newText();
    await suppression.clearSuppression({ phone: text.phone, source: 'twilio_webhook_exact_keyword' });
    await db('inbound_sms_optout_receipts').insert({ message_sid: text.sid, phone: text.phone, applied_at: new Date(Date.now() + 60000) });
    const id = await alert('sms-opt-out:', text.sid, 'opt_out_reviewed');
    await sweep({ now: new Date() });
    expect((await state(id)).done_at).toBeNull();
  });

  test('the same text delivered twice raises one alert, even after a person closed it', async () => {
    const { sid } = newText();
    const { raiseWrongNumberCheck } = require('../services/messaging/unclear-wrong-number');
    const customer = { id: randomUUID(), first_name: 'Casey', last_name: 'Fixture' };
    const text = { unclearWrongNumber: customer, customer, body: 'Sorry wrong number', messageSid: sid };
    const rows = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`sms-wrong-number:${sid}`]).select('id', 'body');

    expect((await raiseWrongNumberCheck(text)).alreadyAlerted).toBe(true);
    const [row] = await rows();
    made.alerts.push(row.id);
    expect(row.body).toContain('Sorry wrong number');
    await db('notifications').where({ id: row.id }).update({ done_at: new Date(), done_by: randomUUID() });

    expect((await raiseWrongNumberCheck(text)).alreadyAlerted).toBe(true);
    expect((await rows()).map((r) => r.id)).toEqual([row.id]);
  });

  test('the wrong-number check stays open until that number is suppressed', async () => {
    const text = newText();
    await db('sms_log').insert({ direction: 'inbound', from_phone: text.phone, to_phone: '+15555550100', message_body: 'Sorry wrong number', twilio_sid: text.sid, status: 'received', message_type: 'inbound' });
    const id = await alert('sms-wrong-number:', text.sid, 'wrong_number_checked');
    // A cleared suppression row is not a standing one.
    await suppression.clearSuppression({ phone: text.phone, source: 'admin' });
    // An answer by text closes ordinary text alerts, never this one.
    await db('sms_log').insert({ direction: 'outbound', from_phone: '+15555550100', to_phone: text.phone, message_body: 'No problem', twilio_sid: text.sid, status: 'delivered', message_type: 'manual' });
    await sweep({ now: new Date() });
    expect((await state(id)).done_at).toBeNull();

    await suppression.recordSuppression({ phone: text.phone, reason: 'wrong_number', source: 'synthetic-test' });
    await sweep({ now: new Date() });
    expect(await state(id)).toMatchObject({ done_by: 'relevance', resolution: 'Texts to this number are off' });
  });
});
