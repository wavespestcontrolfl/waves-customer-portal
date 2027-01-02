'use strict';
/* global localStorage */
const crypto = require('node:crypto');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { mainLine } = require('../../../server/config/twilio-numbers');

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(message);
}

// Staff open the thread on the Messages screen, read the question and send the reply from there.
async function replyOnMessagesScreen(ctx, question, reply) {
  const { page, fixture: f, baseUrl } = ctx;
  await page.goto(`${baseUrl}/admin/login`);
  await page.evaluate(({ token, id }) => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', token);
    localStorage.setItem('waves_admin_user', JSON.stringify({ id, name: 'QA Admin', role: 'admin' }));
  }, { token: ctx.adminToken, id: f.adminId });
  await page.goto(`${baseUrl}/admin/communications`);
  await page.getByText(question).first().click();
  await page.getByLabel('Text message', { exact: true }).fill(reply);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

// A customer texts the main line. The signed webhook files it once under that customer, staff see it as unread and
// unanswered, and a reply from the Messages screen reaches the customer once and closes it.
module.exports = {
  name: 'inbound-customer-text-reaches-staff-and-closes',
  async run(ctx) {
    const { page, db, fixture: f, baseUrl, json } = ctx;
    const api = `${baseUrl}/api/admin/communications`;
    const headers = { Authorization: `Bearer ${ctx.adminToken}` };
    const texts = () => fs.readFileSync(ctx.captureFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'sms');
    const before = texts().length;
    const url = `${baseUrl}/api/webhooks/twilio/sms`;
    const question = 'Can you tell me what time you are coming on Friday?';
    const form = { From: f.planPhone, To: mainLine.number, Body: question, MessageSid: `SM${crypto.randomUUID().replaceAll('-', '')}`, NumMedia: '0' };
    const signed = { 'X-Twilio-Signature': require('twilio').getExpectedTwilioSignature('qa-fixture-auth-token', url, form) };
    const rows = async () => [(await db('messages').where({ twilio_sid: form.MessageSid })).length, (await db('sms_log').where({ twilio_sid: form.MessageSid })).length];
    const unread = async () => json(await page.request.get(`${api}/unread-count?customerId=${f.planCustomerId}`, { headers }));
    const unanswered = async () => (await json(await page.request.get(`${api}/log?customerId=${f.planCustomerId}&needsResponse=true`, { headers })))
      .messages.filter((message) => message.responseNeedsResponse).map((message) => message.twilioSid);

    // 1. A text without Twilio's signature, or changed after signing, is refused and leaves nothing behind.
    assert.equal((await page.request.post(url, { form })).status(), 403);
    assert.equal((await page.request.post(url, { headers: signed, form: { ...form, Body: 'Changed after signing' } })).status(), 403);
    assert.deepEqual(await rows(), [0, 0]);

    // 2. The signed text, delivered twice at once and again later as Twilio retries do, is filed once.
    const deliver = () => page.request.post(url, { headers: signed, form });
    const statuses = (await Promise.all([deliver(), deliver()])).map((response) => response.status());
    assert.deepEqual(statuses, [200, 200]);
    assert.equal((await deliver()).status(), 200);
    assert.deepEqual(await rows(), [1, 1], 'One message and one log row');
    assert.equal((await db('sms_log').where({ twilio_sid: form.MessageSid }).first()).customer_id, f.planCustomerId);
    const message = await db('messages').where({ twilio_sid: form.MessageSid }).first();
    assert.equal(message.body, question);
    assert.equal((await db('conversations').where({ id: message.conversation_id }).first()).customer_id, f.planCustomerId);

    // 3. Staff see one unread, unanswered text. A technician is not shown it.
    assert.deepEqual(await unread(), { conversations: 1, messages: 1 });
    assert.deepEqual(await unanswered(), [form.MessageSid]);
    // The alert is written after Twilio has its answer.
    const alertsOf = () => db('notifications').where({ recipient_type: 'admin', category: 'inbound_sms' }).where('link', 'like', `%message=${form.MessageSid}`);
    await waitFor(async () => (await alertsOf()).length > 0, 'Staff get an alert');
    const alerts = await alertsOf();
    assert.deepEqual(alerts.map((alert) => alert.body), [question], 'Staff get one alert carrying the question');
    const asTech = await page.request.get(`${api}/log?customerId=${f.planCustomerId}`, { headers: { Authorization: `Bearer ${ctx.techToken}` } });
    assert.ok([403, 404].includes(asTech.status()), `A technician is refused the thread (${asTech.status()})`);
    assert.equal(texts().length, before, 'Receiving a text sends nothing by itself');

    // 4. The reply reaches this customer once, from the line they texted, and closes the question.
    const reply = 'Hi, we will be there Friday between 8 and 10 AM.';
    await replyOnMessagesScreen(ctx, question, reply);
    await waitFor(async () => texts().length > before, 'The reply is sent');
    await waitFor(async () => (await unanswered()).length === 0, 'The answered text leaves the unanswered list');
    assert.deepEqual(await unread(), { conversations: 0, messages: 0 });
    const sent = texts().slice(before);
    assert.equal(sent.length, 1, 'One reply goes out');
    assert.ok(sent[0].to === f.planPhone && sent[0].body === reply, 'The customer gets the words staff typed');
    const logged = await db('sms_log').where({ twilio_sid: sent[0].sid });
    assert.equal(logged.length, 1);
    assert.deepEqual([logged[0].customer_id, logged[0].admin_user_id, logged[0].from_phone], [f.planCustomerId, f.adminId, mainLine.number]);
    return { deliveryStatuses: statuses, rows: await rows(), replies: sent.length };
  },
};
