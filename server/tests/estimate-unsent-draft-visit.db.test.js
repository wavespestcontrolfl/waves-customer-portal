/**
 * The unsent-draft check against live Postgres: a draft tied to an open visit is left out, one tied to a closed visit or to
 * no real visit is listed, and the visit is found by its key (not by comparing every visit as text). Fixtures only.
 */
const maybeDescribe = process.env.DATABASE_URL ? describe : describe.skip;
const { randomUUID } = require('crypto');

maybeDescribe('unsent drafts tied to a visit (live Postgres)', () => {
  let trx;
  beforeAll(async () => { trx = await require('../models/db').transaction(); });
  afterAll(async () => { await trx.rollback(); await require('../models/db').destroy(); });

  test('lists a draft unless the visit it is tied to is still open', async () => {
    const { loadActionableUnsentDrafts } = require('../services/estimate-stuck-alert');
    const tag = randomUUID().slice(0, 8);
    const [customer] = await trx('customers').insert({ first_name: 'Made', last_name: `Up ${tag}`, phone: '+19415550111' }).returning('id');
    const visit = async (status) => (await trx('scheduled_services')
      .insert({ customer_id: customer.id, scheduled_date: '2027-01-20', service_type: 'Pest Control', status }).returning('id'))[0].id;
    const open = await visit('confirmed');
    const ties = {
      none: {},
      notAnId: { scheduled_service_id: 'not-an-id' },
      gone: { scheduled_service_id: randomUUID() },
      cancelled: { scheduled_service_id: await visit('cancelled') },
      open: { scheduled_service_id: open },
      openNested: { assessment_exception: { scheduled_service_id: open } },
    };
    let n = 0;
    for (const [name, estimateData] of Object.entries(ties)) {
      n += 1;
      await trx('estimates').insert({
        customer_name: `${name} ${tag}`, customer_phone: `+1941555020${n}`, address: `${n} Made Up St, Parrish, FL 34219`, status: 'draft',
        source: 'admin', service_interest: 'Pest Control', estimate_data: JSON.stringify(estimateData), created_at: new Date(Date.now() - 30 * 3600 * 1000),
      });
    }
    const reads = [];
    const note = (q) => { if (/assessment_visit_status/.test(q.sql)) reads.push(q.sql); };
    trx.on('query', note);
    const listed = (await loadActionableUnsentDrafts({ conn: trx })).map((d) => d.customerName).filter((name) => name.endsWith(tag));
    expect(listed.map((name) => name.split(' ')[0]).sort()).toEqual(['cancelled', 'gone', 'none', 'notAnId']);
    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toMatch(/ss\.id::text/);
  });
});
