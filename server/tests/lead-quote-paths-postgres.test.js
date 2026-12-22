/**
 * Web form vs website price tool, by person (services/lead-quote-paths.js), on
 * real migrated PostgreSQL. Synthetic records only, in one rolled-back
 * transaction; each case reads the change from the counts already there.
 */
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

const DAY = 86400000;
const NOW = new Date();
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY);

describeOrSkip('lead quote paths', () => {
  let db; let trx; let paths; let seq = 0;

  beforeAll(() => {
    db = require('../models/db');
    paths = require('../services/lead-quote-paths');
  });
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await db.destroy(); });

  const contact = () => {
    seq += 1;
    return { phone: `+1941555${String(1000 + seq)}`, email: `synthetic-${randomUUID()}@example.com` };
  };
  const addLead = async (type, askedAt, who, extra = {}) => (await trx('leads').insert({
    lead_type: type, first_name: 'Synthetic', last_name: 'Person', status: 'new', first_contact_at: askedAt, created_at: askedAt, ...who, ...extra,
  }).returning('*'))[0];
  const addCustomer = async (who) => (await trx('customers').insert({ first_name: 'Synthetic', last_name: 'Person', ...who }).returning('*'))[0];
  const addVisit = (customer, createdAt, extra = {}) => trx('scheduled_services').insert({
    customer_id: customer.id, scheduled_date: '2026-12-30', service_type: 'Quarterly Pest Control', status: 'confirmed', created_at: createdAt, ...extra,
  });
  const report = async () => {
    const { rows, existingCustomers } = await paths.quotePathReport({ now: NOW, conn: trx });
    return { existingCustomers, ...Object.fromEntries(rows.map((row) => [row.path, row])) };
  };
  const changeIn = async (path, act) => {
    const before = (await report())[path];
    await act();
    const after = (await report())[path];
    return Object.fromEntries(['people', 'stillOpen', 'priceSeen', 'linkSent', 'booked', 'assessment', 'paid', 'paidOf']
      .map((key) => [key, after[key] - before[key]]).filter(([, change]) => change !== 0));
  };

  test('a form and a wizard run by one person count once, as both, even with a new phone', async () => {
    const who = contact();
    const other = contact();
    let form; let wizard;
    expect(await changeIn('both', async () => {
      form = await addLead('form_submission', daysAgo(40), who);
      wizard = await addLead('quote_wizard', daysAgo(39), { phone: other.phone, email: who.email.toUpperCase() });
    })).toEqual({ people: 1, paidOf: 1 });
    const call = await addLead('inbound_call', daysAgo(5), who);
    const labelled = await paths.withQuotePath([form, wizard, call], trx);
    expect(labelled.map((lead) => lead.quote_path_label)).toEqual(['Quote request + wizard', 'Quote request + wizard', undefined]);
  });

  test.each(['property_lookup_started', 'property_lookup_complete', 'quote_calculated'])('a quiz lead that went on into the wizard (%s) is both, on its one row', async (stage) => {
    let lead;
    expect(await changeIn('both', async () => {
      lead = await addLead('form_submission', daysAgo(40), contact(), { extracted_data: JSON.stringify({ stage }) });
    })).toEqual({ people: 1, paidOf: 1 });
    const form = await addLead('form_submission', daysAgo(40), contact(), { extracted_data: JSON.stringify({ stage: 'lead_webhook_received' }) });
    expect((await paths.withQuotePath([lead, form], trx)).map((row) => row.quote_path)).toEqual(['both', 'form']);
  });

  test('the label never rewrites lead_type', async () => {
    const lead = await addLead('form_submission', daysAgo(2), contact());
    const [labelled] = await paths.withQuotePath([lead], trx);
    expect(labelled).toMatchObject({ lead_type: 'form_submission', quote_path_label: 'Quote request' });
    expect(await trx('leads').where({ id: lead.id }).first('lead_type')).toEqual({ lead_type: 'form_submission' });
  });

  test('a free assessment has its own count and is never booked', async () => {
    const who = contact();
    expect(await changeIn('form', async () => {
      await addLead('form_submission', daysAgo(20), who);
      await addVisit(await addCustomer(who), daysAgo(19), { service_type: 'Waves Assessment' });
    })).toEqual({ people: 1, assessment: 1 });
  });

  test('booked needs a live visit created in the 14 days after the request', async () => {
    const late = contact(); const cancelled = contact(); const good = contact();
    expect(await changeIn('form', async () => {
      for (const who of [late, cancelled, good]) await addLead('form_submission', daysAgo(25), who);
      await addVisit(await addCustomer(late), daysAgo(10));
      await addVisit(await addCustomer(cancelled), daysAgo(24), { status: 'cancelled' });
      await addVisit(await addCustomer(good), daysAgo(24));
    })).toEqual({ people: 3, booked: 1 });
  });

  test.each(['skipped', 'no_show', 'rescheduled'])('a %s visit is neither a booking nor proof of an earlier customer', async (status) => {
    expect(await changeIn('form', async () => {
      const [after, before] = [contact(), contact()];
      await addLead('form_submission', daysAgo(25), after);
      await addLead('form_submission', daysAgo(25), before);
      await addVisit(await addCustomer(after), daysAgo(24), { status });
      await addVisit(await addCustomer(before), daysAgo(200), { status });
    })).toEqual({ people: 2 });
  });

  test('a pending visit with no time yet is neither a booking nor proof of an earlier customer', async () => {
    const pending = (extra) => ({ status: 'pending', ...extra });
    expect(await changeIn('form', async () => {
      const [after, before, timed] = [contact(), contact(), contact()];
      for (const who of [after, before, timed]) await addLead('form_submission', daysAgo(25), who);
      await addVisit(await addCustomer(after), daysAgo(24), pending());
      await addVisit(await addCustomer(before), daysAgo(200), pending());
      await addVisit(await addCustomer(timed), daysAgo(24), pending({ window_start: '09:00' }));
    })).toEqual({ people: 3, booked: 1 });
  });

  test('a customer with the same international phone is matched; one that only shares the last ten digits is not', async () => {
    const digits = `20794600${String(10 + seq)}`;
    expect(await changeIn('form', async () => {
      await addLead('form_submission', daysAgo(25), { phone: `+44${digits}`, email: null });
      await addVisit(await addCustomer({ phone: `+44${digits}` }), daysAgo(24));
      await addLead('form_submission', daysAgo(25), { phone: `+49${digits}`, email: null });
    })).toEqual({ people: 2, booked: 1 });
  });

  test('a person newer than 14 days is still open and out of the rates', async () => {
    const who = contact();
    expect(await changeIn('wizard', async () => {
      await addLead('quote_wizard', daysAgo(5), who);
      await addVisit(await addCustomer(who), daysAgo(4));
    })).toEqual({ stillOpen: 1 });
  });

  test('someone with a visit before the first request is an existing customer, not a new person', async () => {
    const who = contact();
    const before = (await report()).existingCustomers;
    expect(await changeIn('wizard', async () => {
      await addLead('quote_wizard', daysAgo(20), who);
      await addVisit(await addCustomer(who), daysAgo(200), { status: 'completed' });
    })).toEqual({});
    expect((await report()).existingCustomers - before).toBe(1);
  });

  test('a wizard price counts as seen only when one was shown', async () => {
    const snapshot = (quoteRequired) => ({ extracted_data: JSON.stringify({ stage: 'quote_calculated', quoteRequired }) });
    expect(await changeIn('wizard', async () => {
      await addLead('quote_wizard', daysAgo(20), contact(), snapshot(false));
      await addLead('quote_wizard', daysAgo(20), contact(), snapshot(true));
    })).toEqual({ people: 2, priceSeen: 1 });
  });

  test('a price stays seen after the wizard is opened again, by its estimate', async () => {
    const reopened = async (estimateData, total = 432) => {
      const [estimate] = await trx('estimates').insert({
        source: 'quote_wizard', status: 'draft', annual_total: total, estimate_data: JSON.stringify(estimateData), created_at: daysAgo(20),
      }).returning('id');
      await addLead('form_submission', daysAgo(20), contact(), {
        estimate_id: estimate.id, extracted_data: JSON.stringify({ stage: 'property_lookup_complete' }),
      });
    };
    expect(await changeIn('both', async () => {
      await reopened({});
      await reopened({}, 0);
      await reopened({ result: { specItems: [{ service: 'sample', requiresManualReview: true }] } });
    })).toEqual({ people: 3, priceSeen: 1 });
  });

  test('an estimate sent before the request counts as a price seen only when it was opened after, and never as a link sent', async () => {
    const sentEarlier = async (viewedAt) => {
      const [estimate] = await trx('estimates').insert({
        source: 'manual', status: 'sent', annual_total: 432, created_at: daysAgo(30), sent_at: daysAgo(30), viewed_at: viewedAt,
        estimate_data: JSON.stringify({ deliveryState: { firstDeliveredAt: daysAgo(30).toISOString() } }),
      }).returning('id');
      await addLead('form_submission', daysAgo(20), contact(), { estimate_id: estimate.id });
    };
    expect(await changeIn('form', async () => {
      await sentEarlier(daysAgo(19));
      await sentEarlier(daysAgo(29));
      await sentEarlier(null);
    })).toEqual({ people: 3, priceSeen: 1 });
  });

  test('a link counts when the wizard text was sent, not when it was blocked', async () => {
    const text = (leadId, sentAt) => trx('messaging_audit_log').insert({
      to_hash: 'synthetic', to_last4: '0000', lead_id: leadId, audience: 'lead', purpose: 'conversational', channel: 'sms',
      entry_point: 'public_quote_booking_sms', body_hash: 'synthetic', sent_at: sentAt,
    });
    expect(await changeIn('wizard', async () => {
      await text((await addLead('quote_wizard', daysAgo(20), contact())).id, daysAgo(20));
      await text((await addLead('quote_wizard', daysAgo(20), contact())).id, null);
    })).toEqual({ people: 2, priceSeen: 1, linkSent: 1 });
  });

  test('paid is a paid invoice in the 30 days after the request', async () => {
    const pay = async (paidAt) => {
      const who = contact();
      await addLead('form_submission', daysAgo(60), who);
      await trx('invoices').insert({
        customer_id: (await addCustomer(who)).id, invoice_number: `SYN-${randomUUID().slice(0, 12)}`, token: randomUUID(),
        status: 'paid', total: 100, subtotal: 100, line_items: '[]', paid_at: paidAt, created_at: paidAt,
      });
    };
    expect(await changeIn('form', async () => { await pay(daysAgo(45)); await pay(daysAgo(10)); }))
      .toEqual({ people: 2, paidOf: 2, paid: 1 });
  });

  test('a failed label read leaves the leads list as it was', async () => {
    const leads = [{ id: randomUUID(), lead_type: 'quote_wizard' }];
    const broken = () => { throw new Error('down'); };
    expect(await paths.withQuotePath(leads, broken)).toBe(leads);
  });
});
