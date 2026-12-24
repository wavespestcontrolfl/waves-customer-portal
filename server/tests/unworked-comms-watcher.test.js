describe('who counts as waiting (source contracts)', () => {
  test('applicant replies (job_%) never appear in the unworked-SMS digest (source contract, #4623 r14)', () => {
    // Recruiting threads are owner-only and answered through the recruiting
    // rail (job_owner_reply, not a HUMAN_REPLY_TYPES type) — the inbound
    // worklist must exclude them or a handled reply lingers forever.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../services/sms-pending-conversations.js'), 'utf8',
    );
    expect(src).toMatch(/s\.message_type NOT LIKE 'job\\\\_%'/);
  });

  test('a zero-delivery click-to-estimate mint never fulfills a send_estimate task (source contract, #3391)', () => {
    // Those mints stamp sent_at without delivering anything — they must not
    // clear a send obligation owed from a call.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../services/unworked-comms-watcher.js'), 'utf8',
    );
    const block = src.split('fe.customer_id = t.customer_id')[1].slice(0, 900);
    // plan_restart joined the publish-without-delivery set (C4, #3671 r8).
    expect(block).toMatch(/COALESCE\(fe\.source, ''\) NOT IN \('service_report_cta', 'plan_restart', 'plan_start'\)/);
    // …but a mint an operator LATER actually delivered fulfills the task
    // (GitHub #3391 round P2). The witness is deliveryState.firstDeliveredAt
    // — stamped only for REAL deliveries, durable across resends, merged
    // even when a concurrent accept wins the send claim.
    // lastDeliveredAt compared against the task boundary itself (audit on
    // 573ee332e) — never mere existence paired with mutable sent_at.
    // Read through the guarded reader: a malformed stamp leaves the task open
    // and never aborts the whole query (codex pre-push P1).
    expect(block).toMatch(/\$\{deliveryInstantSql\('fe', 'lastDeliveredAt'\)\} > t\.created_at/);
    expect(block).not.toMatch(/lastDeliveredAt\}'\)::timestamptz/);
    expect(block).not.toMatch(/sentChannels/);
    expect(block).not.toMatch(/channels,email,ok/);
  });
});

describe('lane SQL binding integrity', () => {
  // The unanswered-texts lane shipped a regex whose bare ? quantifiers knex
  // consumed as positional bindings ($2..$5, "could not determine data type
  // of parameter $2") — the lane failed every run until escaped. Compile
  // every lane's real SQL through knex's pg dialect and require each emitted
  // $n placeholder to have a bound value.
  test('every lane compiles with fully-resolved bindings — no bare ? swallowed by knex', async () => {
    const captured = [];
    jest.resetModules();
    jest.doMock('../models/db', () => {
      const qb = () => { throw new Error('unexpected query-builder use'); };
      qb.raw = (sql, bindings) => { captured.push({ sql, bindings }); return Promise.resolve({ rows: [] }); };
      return qb;
    });
    let loaders;
    jest.isolateModules(() => {
      ({ _private: loaders } = require('../services/unworked-comms-watcher'));
    });
    jest.dontMock('../models/db');
    await loaders.loadCallbackCalls(new Date('2026-08-08T00:00:00Z'));
    await loaders.loadDroppedFollowUps(new Date('2026-08-08T00:00:00Z'));
    await loaders.loadUnansweredThreads(new Date('2026-08-08T00:00:00Z'));
    await loaders.loadOpenServiceRequests(new Date('2026-08-08T00:00:00Z'));
    await loaders.loadCallbackCalls(new Date('2026-08-08T00:00:00Z'), { includeExpired: true });
    await loaders.loadDroppedFollowUps(new Date('2026-08-08T00:00:00Z'), { includeExpired: true });
    await loaders.loadUnansweredThreads(new Date('2026-08-08T00:00:00Z'), { includeExpired: true });
    expect(captured.length).toBe(7);
    expect(captured.slice(4).every(({ bindings }) => bindings.includeExpired === true)).toBe(true);

    const knexPg = require('knex')({ client: 'pg' });
    for (const { sql, bindings } of captured) {
      const native = knexPg.raw(sql, bindings).toSQL().toNative();
      const maxPlaceholder = (native.sql.match(/\$\d+/g) || [])
        .reduce((max, p) => Math.max(max, Number(p.slice(1))), 0);
      expect(maxPlaceholder).toBe(native.bindings.length);
      for (const value of native.bindings) expect(value).toBeDefined();
    }
  });

  test('loadUnworkedDigitalLeads pages through all candidates, requires proven human estimate sends, preserves manual reopens, and scrubs PII bindings', async () => {
    const t0 = '2026-11-27T10:00:00Z';
    const t1 = '2026-11-27T11:00:00Z';
    const t1Ms = Date.parse(t1);
    const page1 = Array.from({ length: 200 }, (_, i) => ({
      id: `lead-p1-${i}`, lead_type: 'form_submission', first_name: 'Contacted', last_name: `User${i}`,
      phone: `+1941555${String(1000 + i).slice(-4)}`, email: `u${i}@example.com`,
      first_contact_at: t0, cursor_at: t0, customer_id: `cust-p1-${i}`, estimate_id: null,
    }));
    const page2 = [
      // Cleared by proven human staff estimate send (not automated)
      { id: 'lead-staff-est', lead_type: 'quote_wizard', first_name: 'Ben', last_name: 'Jones', phone: '+19415550102', email: 'ben@example.com', first_contact_at: t0, cursor_at: t0, customer_id: 'cust-1', estimate_id: 'est-staff' },
      // Automated-only quote delivery (autoSend): MUST NOT clear the lead!
      { id: 'lead-auto-est', lead_type: 'form_submission', first_name: 'Cara', last_name: 'Lee', phone: '+19415550103', email: 'cara@example.com', first_contact_at: t0, cursor_at: t0, customer_id: 'cust-2', estimate_id: 'est-auto' },
      // Manually reopened by staff (no timestamp): MUST stay visible even if it had an earlier estimate send!
      { id: 'lead-reopened', lead_type: 'email_inquiry', first_name: 'Eve', last_name: 'Ray', phone: '+19415550105', email: 'eve@example.com', first_contact_at: t0, cursor_at: t0, customer_id: 'cust-3', estimate_id: 'est-reopened' },
      // Manually reopened at t1, then sent a human staff estimate AFTER t1: MUST clear!
      { id: 'lead-reopened-cleared', lead_type: 'form_submission', first_name: 'Fay', last_name: 'Kim', phone: '+19415550106', email: 'fay@example.com', first_contact_at: t0, cursor_at: t0, customer_id: 'cust-5', estimate_id: 'est-reopened-cleared' },
      // Same person submitting a second form on Dan's phone: grouped as 1 waiting person, both IDs kept in all_ids.
      { id: 'lead-unworked-dup', lead_type: 'form_submission', first_name: 'Dan', last_name: 'Ng', phone: '(941) 555-0104', email: 'dan@example.com', first_contact_at: t1, cursor_at: t1, customer_id: 'cust-4', estimate_id: null },
      // Truly unworked lead past the 200-row first page (proves keyset paging!)
      { id: 'lead-unworked', lead_type: 'voicemail', first_name: 'Dan', last_name: 'Ng', phone: '+19415550104', email: 'dan@example.com', first_contact_at: t0, cursor_at: t0, customer_id: 'cust-4', estimate_id: null },
    ];
    let leadPageCall = 0;
    jest.doMock('../models/db', () => {
      const makeChain = () => {
        const chain = {
          whereNull: () => chain,
          whereNotNull: () => chain,
          where: () => chain,
          whereIn: () => chain,
          whereNotIn: () => chain,
          whereRaw: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          select: () => {
            leadPageCall += 1;
            return Promise.resolve(leadPageCall === 1 ? page1 : page2);
          },
        };
        return chain;
      };
      const dbMock = () => makeChain();
      dbMock.raw = (sql, bindings) => ({ sql, bindings });
      return dbMock;
    });
    const t2Ms = Date.parse('2026-11-27T11:30:00Z');
    const judgeLeads = jest.fn(async (_db, batch, opts) => {
      expect(opts).toEqual({ humanOnlyCalls: true, allowPostReopenContact: true });
      const m = new Map();
      for (const l of batch) {
        if (l.id.startsWith('lead-p1-')) m.set(l.id, { evidenceType: 'staff_text', evidenceId: `sms-${l.id}`, at: new Date(t1) });
        else if (l.id === 'lead-reopened') m.set(l.id, { skip: 'reopened_by_person' });
        else if (l.id === 'lead-reopened-cleared') m.set(l.id, { skip: 'reopened_by_person', reopenedAt: t1Ms });
        else m.set(l.id, { skip: 'no_contact_evidence' });
      }
      return m;
    });
    const { estimateItems: realEstimateItems } = require('../services/lead-reach-stats');
    const estimateSends = jest.fn(async (_db, eligibleLeads) => {
      // Reopened leads without a reopen timestamp must never be passed into estimateSends.
      expect(eligibleLeads.map((l) => l.id)).not.toContain('lead-reopened');
      return [
        { leadId: 'lead-staff-est', at: t1Ms, lastAt: t1Ms, automated: false, groupAutomated: false, autoUnresolved: false, deliveries: 1, autoDeliveries: 0, personSends: [] },
        { leadId: 'lead-auto-est', at: t1Ms, lastAt: t1Ms, automated: true, groupAutomated: false, autoUnresolved: false, deliveries: 1, autoDeliveries: 1, personSends: [] },
        { leadId: 'lead-reopened-cleared', at: t2Ms, lastAt: t2Ms, automated: false, groupAutomated: false, autoUnresolved: false, deliveries: 1, autoDeliveries: 0, personSends: [] },
      ];
    });
    jest.doMock('../services/lead-contact-sync', () => ({ judgeLeads }));
    jest.doMock('../services/lead-reach-stats', () => ({
      estimateSends,
      estimateItems: realEstimateItems,
    }));

    let loaders;
    jest.isolateModules(() => {
      ({ _private: loaders } = require('../services/unworked-comms-watcher'));
    });

    const rows = await loaders.loadUnworkedDigitalLeads(new Date('2026-11-27T12:00:00Z'));
    expect(leadPageCall).toBe(2);
    expect(judgeLeads).toHaveBeenCalledTimes(2);
    expect(estimateSends).toHaveBeenCalledTimes(1);
    // Dan's two leads share a phone -> grouped to 1 waiting person (3 distinct people, 4 underlying lead IDs).
    expect(rows.map((r) => r.id)).toEqual(['lead-auto-est', 'lead-reopened', 'lead-unworked-dup']);
    expect(rows[0].total_count).toBe(3);
    expect(rows[0].all_ids).toEqual(['lead-auto-est', 'lead-reopened', 'lead-unworked-dup', 'lead-unworked']);

    // PII binding scrub: a Knex error carrying phone/email bindings must never surface in err.message.
    judgeLeads.mockRejectedValueOnce(Object.assign(
      new Error('select * from sms_log where to_phone = ANY({9415550199}) — secret@example.com'),
      { code: '57014' },
    ));
    leadPageCall = 0;
    await expect(loaders.loadUnworkedDigitalLeads(new Date('2026-11-27T12:00:00Z')))
      .rejects.toThrow('digital leads query failed (57014)');

    jest.dontMock('../models/db');
    jest.dontMock('../services/lead-contact-sync');
    jest.dontMock('../services/lead-reach-stats');
  });
});
