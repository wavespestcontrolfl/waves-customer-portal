/**
 * Two reads behind "what needs me" and the dashboard counts, against live Postgres: open leads with an unsent draft, and the
 * estimates sent to a group of leads. Each finds an estimate by its link to the lead or the lead id stamped on it, and
 * neither unpacks an estimate's whole document over and over. Made-up rows, rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const { randomBytes } = require('crypto');

(SKIP ? describe.skip : describe)('reads of leads and their estimates (live Postgres)', () => {
  let trx;
  let n = 0;
  const DAY_MS = 86400000;
  const asked = new Date(Date.now() - 5 * DAY_MS);
  const big = () => randomBytes(12000).toString('hex'); // kept out of line, so unpacking it reads pages

  const lead = async (fields = {}) => {
    n += 1;
    const [row] = await trx('leads').insert({
      first_name: 'Made', last_name: `Up ${n}`, phone: `+1941555${String(1000 + n)}`, status: 'new', first_contact_at: asked, created_at: asked, ...fields,
    }).returning('*');
    return row;
  };
  const estimate = async (data, fields = {}) => {
    n += 1;
    const [row] = await trx('estimates').insert({
      customer_name: `Made Up ${n}`, customer_phone: `+1941555${String(1000 + n)}`, address: `${n} Made Up St, Parrish, FL 34219`, status: 'draft',
      source: 'admin', service_interest: 'Pest Control', estimate_data: JSON.stringify({ blob: big(), ...data }), created_at: new Date(Date.now() - 3 * DAY_MS - n * 1000), ...fields,
    }).returning('id');
    return row.id;
  };
  // Pages read by the query `match` names, as Postgres counts them, without what scans of other tables cost: rows other files
  // left behind, even rolled back, made the bills alone cost over 1,000. A join that unpacks an estimate counts in full.
  const pagesRead = async (match, run) => {
    let seen;
    const note = (q) => { if (match.test(q.sql)) seen = q; };
    trx.on('query', note);
    await run();
    trx.removeListener('query', note);
    const { rows } = await trx.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${seen.sql.replace(/\$\d+/g, '?').replace(/\\\?/g, '?')}`, seen.bindings);
    const pagesIn = (node) => node['Shared Hit Blocks'] + node['Shared Read Blocks'];
    const pagesOf = (node) => {
      const below = node.Plans || [];
      const own = pagesIn(node) - below.reduce((sum, child) => sum + pagesIn(child), 0);
      return ([undefined, 'estimates'].includes(node['Relation Name']) ? own : 0) + below.reduce((sum, child) => sum + pagesOf(child), 0);
    };
    return pagesOf(rows[0]['QUERY PLAN'][0].Plan);
  };

  beforeEach(async () => { trx = await require('../models/db').transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await require('../models/db').destroy(); });

  test('an open lead is listed with each draft linked to it or stamped with its id, once', async () => {
    const { loadStaleDraftsBucket } = require('../services/lead-followup-queue');
    const stamped = await lead();
    const stampedDraft = await estimate({ lead_id: stamped.id });
    const linkedDraft = await estimate({});
    const linked = await lead({ estimate_id: linkedDraft });
    const both = await lead();
    const bothDraft = await estimate({ lead_id: both.id });
    await trx('leads').where({ id: both.id }).update({ estimate_id: bothDraft });
    const answered = await lead();
    await estimate({ lead_id: answered.id });
    await estimate({ lead_id: answered.id }, { status: 'sent', sent_at: new Date() });
    const nothing = await lead();
    await estimate({ lead_id: 'not-an-id' });
    const mine = new Set([stamped, linked, both, answered, nothing].map((row) => row.id));
    const listed = (await loadStaleDraftsBucket(trx, new Date())).filter((row) => mine.has(row.leadId)).map((row) => [row.leadId, row.estimateId]);
    expect(listed.sort()).toEqual([[stamped.id, stampedDraft], [linked.id, linkedDraft], [both.id, bothDraft]].sort());
  });

  test('a draft is not unpacked once for every open lead', async () => {
    const { loadStaleDraftsBucket } = require('../services/lead-followup-queue');
    // As many other estimates and waiting leads as it takes for Postgres to plan the read as it does on the real tables.
    await trx.raw(`INSERT INTO estimates (customer_name, customer_phone, address, status, source, service_interest, estimate_data, sent_at)
      SELECT 'Made Up', '+19415550000', i || ' Made Up St', 'sent', 'admin', 'Pest Control', jsonb_build_object('note', repeat('x', 400)), now() FROM generate_series(1, 1000) i`);
    await trx.raw(`INSERT INTO leads (first_name, last_name, phone, status, first_contact_at, created_at)
      SELECT 'Made', 'Up', '+1941556' || (1000 + i), 'new', ?::timestamptz, ?::timestamptz FROM generate_series(1, 200) i`, [asked, asked]);
    for (let i = 0; i < 40; i += 1) await estimate({ lead_id: (await lead()).id });
    await trx.raw('ANALYZE leads');
    await trx.raw('ANALYZE estimates');
    // Without this plan an OR between the two keys reads the whole table for every lead, as Postgres sometimes chose by itself.
    await trx.raw('SET LOCAL enable_bitmapscan = off');
    // 240 leads by 40 drafts was 9,600 unpackings, several pages each; the whole table per lead is 4,000 to 21,000 pages.
    expect(await pagesRead(/draft_created_at/, () => loadStaleDraftsBucket(trx, new Date()))).toBeLessThan(2000);
  });

  test('the estimates sent to these leads, whatever shape their saved data has, each unpacked once', async () => {
    const { estimateSends } = require('../services/lead-reach-stats');
    const sentAt = new Date(asked.getTime() + 3600000).toISOString();
    const sent = (extra = {}) => ({ deliveryState: { firstDeliveredAt: sentAt, deliveredAt: [sentAt] }, ...extra });
    const linkedEstimate = await estimate(sent());
    const linked = await lead({ estimate_id: linkedEstimate });
    const automated = await lead();
    await trx('leads').where({ id: automated.id }).update({ estimate_id: await estimate(sent({ automation: { autoSend: { result: 'sent' } } })) });
    const unsent = await lead();
    await trx('leads').where({ id: unsent.id }).update({ estimate_id: await estimate({ deliveryState: 'odd', automation: [1], manualSendAttempts: 'odd' }) });
    const bare = await lead();
    await trx('leads').where({ id: bare.id }).update({ estimate_id: await estimate({}, { estimate_data: null }) });
    const other = await lead({ estimate_id: await estimate(sent()) });
    const cohort = [linked, automated, unsent, bare].map((row) => ({ ...row }));
    const sends = await estimateSends(trx, cohort);
    expect(JSON.stringify(sends)).toContain(linked.id);
    expect(JSON.stringify(sends)).toContain(automated.id);
    expect(sends).toHaveLength(2);
    expect(JSON.stringify(sends)).not.toContain(other.id);

    const many = [];
    for (let i = 0; i < 40; i += 1) many.push(await lead({ estimate_id: await estimate(sent()) }));
    await trx.raw('ANALYZE leads');
    await trx.raw('ANALYZE estimates');
    // Each was unpacked about 20 times: 40 estimates were over 5,000 pages.
    expect(await pagesRead(/linked_lead_id/, () => estimateSends(trx, many))).toBeLessThan(2000);
  });

  test('an email to a lead counts as contact unless the link outreach job sent it, and pitches are not gone through for each email', async () => {
    const { loadLeadReachStats } = require('../services/lead-reach-stats');
    const mail = (to, fields = {}) => trx('emails').insert({
      gmail_id: randomBytes(8).toString('hex'), gmail_thread_id: randomBytes(8).toString('hex'), from_address: 'office@example.invalid',
      to_address: `Made Up <${to.email.toUpperCase()}>`, cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), received_at: new Date(asked.getTime() + 300000), ...fields,
    });
    const pitch = (ref) => trx('seo_link_prospects').insert({ target_domain: `${ref}.example.invalid`, target_page: '/', outreach_thread_ref: ref });
    const cohort = [];
    for (let i = 0; i < 4; i += 1) cohort.push(await lead({ email: `made.up.${i}@example.invalid` }));
    await mail(cohort[0]);
    await mail(cohort[1], { gmail_thread_id: 'made-up-thread' });
    await pitch('made-up-thread');
    await mail(cohort[2], { gmail_id: 'made-up-message' });
    await pitch('made-up-message');
    expect(await loadLeadReachStats(cohort, { conn: trx })).toMatchObject({ cohort: 4, reachedWithin: 1, neverReached: 3 });

    for (let i = 0; i < 100; i += 1) await mail(cohort[0]);
    await trx.raw("INSERT INTO seo_link_prospects (target_domain, target_page) SELECT i || '.example.invalid', '/' FROM generate_series(1, 500) i");
    await trx.raw('ANALYZE emails');
    await trx.raw('ANALYZE seo_link_prospects');
    let seen;
    trx.on('query', (q) => { if (/outreach_thread_ref/.test(q.sql)) seen = q; });
    await loadLeadReachStats(cohort, { conn: trx });
    const { rows } = await trx.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${seen.sql.replace(/\$\d+/g, '?')}`, seen.bindings);
    const thrownAway = (node) => (node['Rows Removed by Join Filter'] || 0) + (node.Plans || []).reduce((sum, child) => sum + thrownAway(child), 0);
    // 100 emails by 500 pitches was 50,000 comparisons.
    expect(thrownAway(rows[0]['QUERY PLAN'][0].Plan)).toBeLessThan(5000);
  });
});
