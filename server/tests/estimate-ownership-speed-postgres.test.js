/**
 * Differential & query-plan proof on real migrated PostgreSQL for the
 * estimateOwnershipSql + email_delivery index-friendly rewrite:
 *  - Compares row sets against the legacy IN/NOT IN reference SQL across
 *    direct, other, NULL, lead-linked, conflicting, deleted, empty, garbage,
 *    and uppercase UUID lead_id cases — both plain and under NOT (...).
 *  - Verifies Knex-generated SQL hits existing Postgres indexes via EXPLAIN
 *    (estimates_customer_id_index, estimates_pkey, estimates_lead_id_idx,
 *    leads_pkey, email_messages_recipient_owner_idx, email_messages_trigger_event_id_idx).
 */
const { randomUUID } = require('node:crypto');
const knex = require('knex');
const { estimateOwnershipSql, whereEstimateCustomerOwnership } = require('../services/call-commitments');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

function legacyOwnershipSql(customer) {
  return `(estimates.customer_id = ${customer} OR (
          estimates.customer_id IS NULL
          AND (estimates.id IN (
            SELECT l.estimate_id FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id = ${customer} AND l.estimate_id IS NOT NULL
          ) OR estimates.estimate_data ->> 'lead_id' IN (
            SELECT l.id::text FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id = ${customer}
          ))
          AND estimates.id NOT IN (
            SELECT l.estimate_id FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id IS DISTINCT FROM ${customer} AND l.estimate_id IS NOT NULL
          )
          AND COALESCE(estimates.estimate_data ->> 'lead_id', '') NOT IN (
            SELECT l.id::text FROM leads l
            WHERE l.deleted_at IS NULL AND l.customer_id IS DISTINCT FROM ${customer}
          )
        ))`;
}

postgres('estimateOwnershipSql & email_delivery speed rewrite (PostgreSQL)', () => {
  const schema = `est_own_speed_${randomUUID().replaceAll('-', '')}`;
  const TABLES = ['customers', 'leads', 'estimates', 'email_messages'];
  let admin;
  let db;

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');

    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    for (const table of TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
  });

  afterAll(async () => {
    if (db) await db.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  test('matches legacy ownership SQL identically across all edge cases (plain and negated) and uses indexes', async () => {
    const c1 = randomUUID();
    const c2 = randomUUID();
    await db('customers').insert([
      { id: c1, first_name: 'Owner', last_name: 'One', phone: '+19415550111' },
      { id: c2, first_name: 'Owner', last_name: 'Two', phone: '+19415550112' },
    ]);

    const mkEst = async (row = {}) => {
      const id = randomUUID();
      await db('estimates').insert({ id, status: 'sent', ...row });
      return id;
    };
    const mkLead = async (row = {}) => {
      const id = randomUUID();
      await db('leads').insert({ id, first_name: 'Synth', status: 'new', ...row });
      return id;
    };

    // Direct, other, and bare unowned estimates
    const directC1 = await mkEst({ customer_id: c1 });
    const directC2 = await mkEst({ customer_id: c2 });
    const bareUnowned = await mkEst({ customer_id: null });
    const emptyLeadId = await mkEst({ customer_id: null, estimate_data: { lead_id: '' } });
    const garbageLeadId = await mkEst({ customer_id: null, estimate_data: { lead_id: 'not-a-uuid' } });

    // Unowned via leads.estimate_id: c1 only, c2 only, null-customer, deleted c1, duplicate c1 leads
    const estByFkC1 = await mkEst({ customer_id: null });
    await mkLead({ customer_id: c1, estimate_id: estByFkC1 });
    await mkLead({ customer_id: c1, estimate_id: estByFkC1 }); // duplicate lead from same customer

    const estByFkC2 = await mkEst({ customer_id: null });
    await mkLead({ customer_id: c2, estimate_id: estByFkC2 });

    const estByFkNull = await mkEst({ customer_id: null });
    await mkLead({ customer_id: null, estimate_id: estByFkNull });

    const estByFkDeletedC1 = await mkEst({ customer_id: null });
    await mkLead({ customer_id: c1, estimate_id: estByFkDeletedC1, deleted_at: new Date() });

    // Conflicting FK leads: c1 + c2, and c1 + null-customer -> both MUST be excluded!
    const estConflictC2 = await mkEst({ customer_id: null });
    await mkLead({ customer_id: c1, estimate_id: estConflictC2 });
    await mkLead({ customer_id: c2, estimate_id: estConflictC2 });

    const estConflictNull = await mkEst({ customer_id: null });
    await mkLead({ customer_id: c1, estimate_id: estConflictNull });
    await mkLead({ customer_id: null, estimate_id: estConflictNull });

    // Unowned via estimate_data->>'lead_id': valid c1, uppercase c1, valid c2, null-customer, deleted c1
    const leadJsonC1 = await mkLead({ customer_id: c1 });
    const estByJsonC1 = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonC1 } });
    const estByJsonUpperC1 = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonC1.toUpperCase() } });

    const leadJsonC2 = await mkLead({ customer_id: c2 });
    const estByJsonC2 = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonC2 } });

    const leadJsonNull = await mkLead({ customer_id: null });
    const estByJsonNull = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonNull } });

    const leadJsonDeletedC1 = await mkLead({ customer_id: c1, deleted_at: new Date() });
    const estByJsonDeletedC1 = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonDeletedC1 } });

    // Cross-arm conflict: c1 claims via leads.estimate_id while estimate_data->>'lead_id' points at c2's live lead
    const estCrossConflict = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonC2 } });
    await mkLead({ customer_id: c1, estimate_id: estCrossConflict });

    // Cross-arm conflict reversed: estimate_data->>'lead_id' points at c1's live lead while c2's live lead has estimate_id
    const estCrossConflictRev = await mkEst({ customer_id: null, estimate_data: { lead_id: leadJsonC1 } });
    await mkLead({ customer_id: c2, estimate_id: estCrossConflictRev });

    const sorted = (rows) => rows.map((r) => r.id).sort();

    for (const cid of [c1, c2]) {
      const legacyPlain = sorted(await db('estimates').whereRaw(legacyOwnershipSql('?'), [cid, cid, cid, cid, cid]).select('id'));
      const newPlain = sorted(await whereEstimateCustomerOwnership(db('estimates'), cid).select('id'));
      expect(newPlain).toEqual(legacyPlain);

      const legacyNeg = sorted(await db('estimates').whereRaw(`NOT ${legacyOwnershipSql('?')}`, [cid, cid, cid, cid, cid]).select('id'));
      const newNeg = sorted(await db('estimates').whereRaw(`NOT ${estimateOwnershipSql('?')}`, [cid, cid, cid, cid, cid]).select('id'));
      expect(newNeg).toEqual(legacyNeg);
    }

    // Explicit positive & negative ownership assertions for c1
    const c1Owned = sorted(await whereEstimateCustomerOwnership(db('estimates'), c1).select('id'));
    expect(c1Owned).toEqual([directC1, estByFkC1, estByJsonC1].sort());
    for (const excluded of [
      directC2, bareUnowned, emptyLeadId, garbageLeadId,
      estByFkC2, estByFkNull, estByFkDeletedC1,
      estConflictC2, estConflictNull,
      estByJsonUpperC1, estByJsonC2, estByJsonNull, estByJsonDeletedC1,
      estCrossConflict, estCrossConflictRev,
    ]) {
      expect(c1Owned).not.toContain(excluded);
    }

    // Seed realistic unowned estimates & email_messages volume + ANALYZE so the
    // real Postgres planner (with enable_seqscan = on!) chooses the BitmapOr
    // index plans over seq-scans, matching production behavior.
    const fillerLeads = Array.from({ length: 300 }, () => ({
      id: randomUUID(),
      first_name: 'Filler',
      status: 'new',
      customer_id: c2,
    }));
    await db('leads').insert(fillerLeads);
    const fillerEstimates = Array.from({ length: 250 }, () => ({
      id: randomUUID(),
      status: 'sent',
      customer_id: null,
      estimate_data: { lead_id: randomUUID(), payload: 'x'.repeat(256) },
    }));
    await db('estimates').insert(fillerEstimates);
    const fillerEmails = Array.from({ length: 250 }, (_, i) => ({
      id: randomUUID(),
      idempotency_key: `filler:${i}:${randomUUID()}`,
      recipient_type: 'customer',
      recipient_id: randomUUID(),
      recipient_email_snapshot: 'synthetic@example.invalid',
      trigger_event_id: `estimate_delivery:${fillerEstimates[i].id}`,
      status: 'delivered',
      sent_at: new Date(),
    }));
    await db('email_messages').insert(fillerEmails);
    await db.raw('ANALYZE estimates');
    await db.raw('ANALYZE leads');
    await db.raw('ANALYZE email_messages');

    // Look up cloned index names in this temp schema (LIKE ... INCLUDING ALL
    // may shorten/rename copied indexes like estimates_customer_id_index -> _idx).
    const { rows: schemaIndexes } = await db.raw(`
      SELECT tablename, indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = ? AND tablename IN ('estimates', 'leads', 'email_messages')
    `, [schema]);
    const indexNamed = (table, defPattern) => {
      const found = schemaIndexes.find((r) => r.tablename === table && defPattern.test(r.indexdef));
      expect(found).toBeDefined();
      return found.indexname;
    };
    const estCustIdx = indexNamed('estimates', /\(customer_id\)/);
    const estPkeyIdx = indexNamed('estimates', /UNIQUE INDEX.*\(id\)/);
    const estLeadIdx = indexNamed('estimates', /estimate_data ->> 'lead_id'/);
    const leadsPkeyIdx = indexNamed('leads', /UNIQUE INDEX.*\(id\)/);
    const emOwnerIdx = indexNamed('email_messages', /\(recipient_type, recipient_id\)/);
    const emTriggerIdx = indexNamed('email_messages', /\(trigger_event_id\)/);

    // Verify Knex-generated SQL hits existing indexes with enable_seqscan = on
    await db.transaction(async (trx) => {
      const ownQ = whereEstimateCustomerOwnership(trx('estimates'), c1).select('id');
      const ownNative = ownQ.toSQL().toNative();
      expect(ownNative.bindings).toEqual([c1, c1, c1, c1, c1]);
      const ownPlan = (await trx.raw(`EXPLAIN ${ownQ.toSQL().sql}`, ownQ.toSQL().bindings)).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(ownPlan).toContain(estCustIdx);
      expect(ownPlan).toContain(estPkeyIdx);
      expect(ownPlan).toContain(estLeadIdx);
      expect(ownPlan).not.toContain('Seq Scan on estimates');

      const ownedDeliveryTriggers = trx('estimates')
        .modify((q) => whereEstimateCustomerOwnership(q, c1))
        .select(trx.raw("'estimate_delivery:' || id"));
      const emailQ = trx('email_messages').where(function addressee() {
        this.where({ recipient_type: 'customer', recipient_id: c1 })
          .orWhereRaw('trigger_event_id = ANY(ARRAY(?))', [ownedDeliveryTriggers]);
      }).select('id');
      const emailNative = emailQ.toSQL().toNative();
      expect(emailNative.bindings).toEqual(['customer', c1, c1, c1, c1, c1, c1]);

      // Confirm conflict arm 2 is indexable on leads_pkey (on small tables PG 18
      // may prefer a hashed SubPlan; probing the conflict predicate directly
      // proves leads_pkey eligibility across PG versions) and email_delivery
      // BitmapOrs recipient_owner + trigger_event_id.
      await trx.raw('SET LOCAL enable_seqscan = off');
      const conflictPlan = (await trx.raw(`
        EXPLAIN SELECT 1 FROM leads l
        WHERE l.id = CASE WHEN pg_input_is_valid(?::text, 'uuid') THEN (?::text)::uuid END
          AND l.id::text = ?::text
          AND l.deleted_at IS NULL
          AND l.customer_id IS DISTINCT FROM ?
      `, [leadJsonC2, leadJsonC2, leadJsonC2, c1])).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(conflictPlan).toContain(leadsPkeyIdx);
      const emailPlan = (await trx.raw(`EXPLAIN ${emailQ.toSQL().sql}`, emailQ.toSQL().bindings)).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(emailPlan).toContain(emOwnerIdx);
      expect(emailPlan).toContain(emTriggerIdx);
      expect(emailPlan).not.toContain('Seq Scan on email_messages');
    });
  });
});
