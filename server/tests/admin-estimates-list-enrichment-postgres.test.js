/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 *
 * Verifies Wave 2 estimates list enrichment (`server/services/estimates/list-enrichment.js`):
 *  - loadEstimateOutlineSummaries uses DISTINCT ON (estimate_id, service_line)
 *    and computes productCardCount in SQL without selecting the content_json blob.
 *  - Newest packet wins per (estimate_id, service_line) AND across multiple
 *    non-program service_line values mapped into the default lawn bucket.
 *  - service_outline_events CTA clicks aggregate only for surviving newest packets.
 */
const executedSql = [];
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { loadEstimateOutlineSummaries } = require('../services/estimates/list-enrichment');

postgres('estimates list outline summaries DISTINCT ON + no content_json blob (PostgreSQL)', () => {
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error("Use disposable CI or this worktree's private QA database");
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    database.on('query', (q) => { if (q?.sql) executedSql.push(q.sql); });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    executedSql.length = 0;
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  test('picks newest packet per program and non-program bucket without selecting bare content_json', async () => {
    const estId = randomUUID();
    await trx('estimates').insert({
      id: estId,
      category: 'RESIDENTIAL',
      status: 'sent',
      customer_name: 'Fixture Outline Owner',
      address: '100 Palm Test Way',
      service_interest: 'Lawn Care + Tree & Shrub',
      monthly_total: 85,
      annual_total: 1020,
      onetime_total: 0,
      token: `tok-${estId}`,
      estimate_data: JSON.stringify({}),
    });

    const olderLawnId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const newerNonProgramId = '00000000-0000-4000-8000-000000000001';
    const olderTsId = randomUUID();
    const newerTsId = randomUUID();

    await trx('service_outline_packets').insert([
      {
        id: olderLawnId,
        estimate_id: estId,
        service_line: 'lawn_care',
        status: 'sent',
        title: 'Older Lawn Outline',
        summary_json: JSON.stringify({}),
        content_json: JSON.stringify({ productCards: [{ name: 'Old' }], hugeBlob: 'x'.repeat(2000) }),
        // Same second (.100Z vs .900Z) with a higher UUID forces millisecond precision to decide.
        created_at: '2026-10-05T12:00:00.100Z',
      },
      {
        id: newerNonProgramId,
        estimate_id: estId,
        service_line: 'legacy_lawn',
        status: 'sent',
        title: 'Newer Non-Program Lawn Outline',
        // Empty summary_json forces fallback to SQL jsonb_array_length(content_json->'productCards').
        summary_json: JSON.stringify({}),
        content_json: JSON.stringify({ productCards: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] }),
        created_at: '2026-10-05T12:00:00.900Z',
      },
      {
        id: olderTsId,
        estimate_id: estId,
        service_line: 'tree_shrub',
        status: 'draft',
        title: 'Older Tree & Shrub',
        summary_json: JSON.stringify({ productCardCount: 1 }),
        content_json: JSON.stringify({ productCards: [{ name: 'OldTS' }] }),
        created_at: '2026-10-02T12:00:00Z',
      },
      {
        id: newerTsId,
        estimate_id: estId,
        service_line: 'tree_shrub',
        status: 'sent',
        title: 'Newer Tree & Shrub',
        summary_json: JSON.stringify({ productCardCount: 4 }),
        content_json: JSON.stringify({ productCards: 'not-an-array' }),
        created_at: '2026-10-06T12:00:00Z',
      },
    ]);

    await trx('service_outline_events').insert([
      { id: randomUUID(), packet_id: olderLawnId, event_type: 'cta_clicked', created_at: '2026-10-02T12:00:00Z' },
      { id: randomUUID(), packet_id: newerNonProgramId, event_type: 'cta_clicked', created_at: '2026-10-06T12:00:00Z' },
      { id: randomUUID(), packet_id: newerNonProgramId, event_type: 'cta_clicked', created_at: '2026-10-07T12:00:00Z' },
      { id: randomUUID(), packet_id: newerTsId, event_type: 'cta_clicked', created_at: '2026-10-08T12:00:00Z' },
    ]);

    const warn = jest.fn();
    executedSql.length = 0;
    const { outlineByEstimateId, programOutlines } = await loadEstimateOutlineSummaries(trx, [estId], { warn });

    expect(warn).not.toHaveBeenCalled();
    const lawn = outlineByEstimateId.get(estId);
    expect(lawn.id).toBe(newerNonProgramId);
    expect(lawn.productCardCount).toBe(3);
    expect(lawn.ctaClickCount).toBe(2);

    const ts = programOutlines.get('tree_shrub').get(estId);
    expect(ts.id).toBe(newerTsId);
    expect(ts.productCardCount).toBe(4);
    expect(ts.ctaClickCount).toBe(1);

    const packetSql = executedSql.find((sql) => sql.includes('service_outline_packets')) || '';
    expect(packetSql.toLowerCase()).toContain('distinct on');
    expect(packetSql).toContain('content_product_card_count');
    // Bare "content_json" column must never be selected over the wire.
    expect(packetSql).not.toMatch(/["\s,]content_json["\s,]/);
  });
});
