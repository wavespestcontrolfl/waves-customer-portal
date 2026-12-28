'use strict';

// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('node:crypto');
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/apns', () => ({ STAFF_APP_BUNDLE_ID: 'com.wavespestcontrol.wavespay' }));
jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn(), staffMfaPushFilter: (q) => q }));
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
const { LADDER_TIERS, SERVICE_RATE_CAPS_BPS } = require('../services/dynamic-sales-ladder');
const { readWinSources } = require('../services/tech-win-sources');
const { dispatchTechWins, filterWinCards } = require('../services/tech-win-alerts');
const { etDateString } = require('../utils/datetime-et');
const log = require('../services/logger');

(SKIP ? describe.skip : describe)('private win delivery with real PostgreSQL and synthetic staff', () => {
  let db, conn, push, banners;
  const device = { id: randomUUID(), role: 'technician', platform: 'ios', device_token: 'sample-token',
    subscription_data: { topic: 'com.wavespestcontrol.wavespay', session_exp: 4102444800, session_jti: randomUUID(), session_sid: randomUUID() } };
  const deliver = async (tech, content, options) => {
    if (!(await options.beforeHandoff(device))) return { superseded: true };
    banners.push(typeof content === 'function' ? content(tech, device) : content);
    return { sent: 1 };
  };
  const id = randomUUID(), other = randomUUID(), customer = randomUUID();
  const now = new Date('2027-01-11T16:00:00Z'), yesterday = new Date('2027-01-10T16:00:00Z');
  const old = new Date('2026-12-01T16:00:00Z');
  const gate = process.env.GATE_TECH_REWARDS_SCOREBOARD;
  const sweep = (at = now) => dispatchTechWins({ conn, clock: () => at, push });
  const cards = () => conn('tech_notifications').whereNull('dismissed_at');
  const sources = () => readWinSources(conn, id, yesterday, now);
  const estimate = (patch = {}) => ({
    id: randomUUID(), status: 'accepted', sold_by_technician_id: id, sold_by_set_at: yesterday,
    accepted_at: now, customer_id: customer, ...patch,
  });
  const addSale = async (patch = {}) => {
    const sale = estimate(patch);
    await conn('estimates').insert(sale);
    return sale.id;
  };

  beforeAll(() => { db = knex({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(async () => {
    if (gate === undefined) delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    else process.env.GATE_TECH_REWARDS_SCOREBOARD = gate;
    await db.destroy();
  });
  beforeEach(async () => {
    delete process.env.GATE_TECH_REWARDS_SCOREBOARD;
    jest.clearAllMocks();
    banners = [];
    push = { sendToAdminUser: jest.fn(deliver) };
    conn = await db.transaction();
    await conn.raw(`
      create temp table staff_revoked_tokens(jti text);
      create temp table push_subscriptions(id uuid, role text, device_token text, subscription_data jsonb, platform text, admin_user_id uuid, active boolean, customer_id uuid, staff_token_version int);
      create temp table technicians(id uuid, bouncie_imei text, bouncie_imei_changed_at timestamptz, active boolean default true, auth_token_version int default 1, role text, employment_type text, employment_status text, field_dispatchable boolean);
      create temp table vehicle_locations(bouncie_imei text, speed_mph numeric, ignition boolean, reported_at timestamptz, updated_at timestamptz);
      create temp table tech_status(tech_id uuid, status text, location_updated_at timestamptz);
      create temp table time_entries(id serial, technician_id uuid, entry_type text, status text);
      create temp table scheduled_services(id uuid default gen_random_uuid(), scheduled_date date, customer_pick_by date, window_start time, en_route_at timestamptz, arrived_at timestamptz, updated_at timestamptz default '2027-01-11T16:00:00Z', source_estimate_id uuid, created_at timestamptz, technician_id uuid, status text, track_state text);
      create temp table notification_preferences(admin_user_id uuid, trigger_key text, push_enabled boolean, sound_enabled boolean, bell_enabled boolean, level text);
      create temp table tech_notifications(id uuid default gen_random_uuid(), read boolean default false, technician_id uuid, type text, payload jsonb, message text, dedupe_key varchar(160) unique, created_at timestamptz default '2027-01-11T16:00:00Z', dismissed_at timestamptz);
      create temp table estimates(id uuid, source text, customer_id uuid, sold_by_technician_id uuid, sold_by_set_at timestamptz, status text, accepted_at timestamptz, archived_at timestamptz);
      create temp table commission_plan_events(accepted_on date, estimate_id uuid, technician_id uuid, customer_id uuid, quality_floor_applied boolean, is_recurring boolean, cancelled_on date, service_category text, locked_rate_bps int, ladder_tier text, created_at timestamptz);
      create temp table system_settings(key text, value jsonb);
      create temp table review_incentive_payouts(id uuid default gen_random_uuid(), attribution_snapshot jsonb, technician_id uuid, customer_id uuid, google_review_id uuid, source text, amount_cents int, status text, earned_at timestamptz, created_at timestamptz);
      create temp table google_reviews(id uuid, customer_id uuid, missing_since timestamptz, link_source text, star_rating int);
      create temp table payroll_pay_lines(technician_id uuid, source_type text, kind text, check_id uuid, amount_cents int, status text);
      create temp table payroll_checks(id uuid, run_id uuid, technician_id uuid, commission_cents int, status text, pay_date date);
      create temp table payroll_runs(id uuid, status text, finalized_at timestamptz);
    `);
    await conn('push_subscriptions').insert({ ...device, admin_user_id: id, active: true, staff_token_version: 1 });
    await conn('technicians').insert({ id, role: 'technician', employment_type: 'w2', employment_status: 'active', field_dispatchable: true });
    await conn('time_entries').insert({ technician_id: id, entry_type: 'shift', status: 'active' });
  });
  afterEach(async () => { await conn?.rollback(); });

  test('an estimate must belong to this seller before acceptance, independent of route assignment', async () => {
    const good = await addSale();
    await conn('estimates').insert([
      estimate({ sold_by_technician_id: other }), estimate({ sold_by_technician_id: null }),
      estimate({ sold_by_set_at: now, accepted_at: yesterday }), estimate({ archived_at: now }),
      estimate({ status: 'declined' }), estimate({ accepted_at: old }), estimate({ sold_by_set_at: null }),
    ]);
    expect(await sources()).toEqual([{ kind: 'estimate', sourceId: good, at: now }]);
    await sweep();
    await sweep();
    expect(log.warn).not.toHaveBeenCalled();
    expect(await cards()).toHaveLength(1);
    expect(push.sendToAdminUser).toHaveBeenCalledTimes(1);
    const [to, , { beforeHandoff }] = push.sendToAdminUser.mock.calls[0];
    const [banner] = banners;
    expect(to).toBe(id);
    expect(banner).toMatchObject({ title: 'Estimate accepted', url: '/admin/dispatch?tab=schedule&notices=1', ephemeral: true });
    expect(JSON.stringify(banner)).not.toMatch(new RegExp(`[$%]|${customer}|${id}|${good}`));
    const view = await filterWinCards(conn, id, await cards(), now);
    expect(view[0].payload.scoreboard).toBe(false);
    expect(JSON.stringify(view)).not.toContain(good);
    expect(await beforeHandoff()).toBe(true);
    await conn('estimates').where({ id: good }).update({ sold_by_technician_id: other });
    expect(await beforeHandoff()).toBe(false);
    expect(await filterWinCards(conn, id, await cards(), now)).toEqual([]);
  });

  test('reassigned phones receive nothing, even after a verified device', async () => {
    await addSale();
    await sweep();
    expect(banners[0].title).toBe('Estimate accepted');
    const [tech, content, options] = push.sendToAdminUser.mock.calls[0];
    await conn('push_subscriptions').update({ admin_user_id: other });
    await deliver(tech, content, options);
    expect(banners).toHaveLength(1);
  });

  test.each(['session_jti', 'session_sid'])('logout revocation stops a private banner via %s', async (key) => {
    await addSale();
    push.sendToAdminUser.mockImplementationOnce(async (tech, content, options) => {
      await conn('staff_revoked_tokens').insert({ jti: device.subscription_data[key] });
      return deliver(tech, content, options);
    });
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
  });

  test('a session that expires inside the transaction loses its private banner', async () => {
    await addSale();
    await sweep();
    const { rows: [{ expired }] } = await conn.raw('SELECT extract(epoch FROM now())::float8 + 0.001 AS expired');
    await conn.raw('SELECT pg_sleep(0.004)');
    const subscription_data = { ...device.subscription_data, session_exp: expired };
    await conn('push_subscriptions').update({ subscription_data });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff({ ...device, subscription_data })).toBe(false);
  });

  test('handoff protects the source from a concurrent reversal until the claim commits', async () => {
    await addSale();
    const queries = [];
    const record = ({ sql }) => queries.push(sql);
    conn.on('query', record);
    try { await sweep(); } finally { conn.removeListener('query', record); }
    expect(banners).toHaveLength(1);
    expect(queries.filter((q) => q.includes('from "estimates"')).pop()).toMatch(/for share.*nowait/i);
  });

  test('a phone reassigned at the banner claim loses its private title', async () => {
    await addSale();
    await conn.raw(`
      CREATE FUNCTION pg_temp.swap_win_device() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE pg_temp.push_subscriptions SET admin_user_id = '${other}';
        RETURN NEW;
      END $$;
      CREATE TRIGGER swap_win_device AFTER UPDATE ON pg_temp.tech_notifications
      FOR EACH ROW EXECUTE FUNCTION pg_temp.swap_win_device();
    `);
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
  });

  test('revoking a sale at reservation rolls back the banner and its daily slot', async () => {
    await addSale();
    await conn.raw(`
      CREATE FUNCTION pg_temp.reverse_win_sale() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE pg_temp.estimates SET status = 'void';
        RETURN NEW;
      END $$;
      CREATE TRIGGER reverse_win_sale AFTER UPDATE ON pg_temp.tech_notifications
      FOR EACH ROW EXECUTE FUNCTION pg_temp.reverse_win_sale();
    `);
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
  });

  test('two sweeps preparing the same event cannot both claim the first handoff', async () => {
    await addSale();
    push.sendToAdminUser.mockResolvedValueOnce({ sent: 0 }).mockResolvedValueOnce({ sent: 0 });
    await sweep();
    await sweep();
    const [first, second] = push.sendToAdminUser.mock.calls;
    expect(await first[2].beforeHandoff()).toBe(true);
    expect(await second[2].beforeHandoff()).toBe(false);
    expect(await cards()).toHaveLength(1);
  });

  test('a dismissed pending alert never takes the slot of a fresh milestone', async () => {
    await addSale();
    push.sendToAdminUser.mockResolvedValueOnce({ sent: 0 });
    await sweep();
    await conn('tech_notifications').update({ dismissed_at: now });
    await addSale();
    await sweep();
    expect(banners).toHaveLength(1);
    expect(await cards()).toHaveLength(1);
  });

  test.each([true, false])('changing in-app cards from %s retires incompatible pending pushes', async (bell) => {
    await conn('notification_preferences').insert({ admin_user_id: id, trigger_key: 'tech_wins', push_enabled: true, bell_enabled: bell });
    await addSale();
    push.sendToAdminUser.mockResolvedValueOnce({ sent: 0 });
    await sweep();
    const first = await conn('tech_notifications').first();
    await conn('notification_preferences').update({ bell_enabled: !bell });
    await addSale();
    await sweep();
    expect(banners).toHaveLength(1);
    expect(banners[0].tag).not.toBe('tech-win-' + first.id);
    expect((await conn('tech_notifications').where({ id: first.id }).first()).payload.pushPending).toBe(false);
    await conn('notification_preferences').update({ bell_enabled: bell });
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('dismissing on one phone stops delivery to the next phone', async () => {
    await addSale();
    await sweep();
    expect(banners).toHaveLength(1);
    await conn('tech_notifications').update({ dismissed_at: now });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff(device)).toBe(false);
  });

  test('browser session must still belong to this technician at handoff', async () => {
    const web = { id: randomUUID(), role: 'technician', platform: 'web', active: true, admin_user_id: id,
      staff_token_version: 1, subscription_data: { endpoint: 'https://push.example.test/a' } };
    await conn('push_subscriptions').insert(web);
    await addSale();
    push.sendToAdminUser.mockImplementationOnce(async (tech, content, options) => {
      if (await options.beforeHandoff(web)) banners.push(content(tech, web));
    });
    await sweep();
    expect(banners[0].title).toBe('New activity');
    const { beforeHandoff } = push.sendToAdminUser.mock.calls[0][2];
    for (const override of [{ active: false }, { admin_user_id: other }, { staff_token_version: 0 },
      { role: 'customer' }, { customer_id: customer }, { subscription_data: { endpoint: 'https://push.example.test/b' } }]) {
      await conn('push_subscriptions').where({ id: web.id }).update({ ...web, customer_id: null, ...override });
      expect(await beforeHandoff(web)).toBe(false);
    }
  });

  test('twenty reversed wins cannot crowd out a valid alert', async () => {
    await addSale();
    await sweep();
    const feed = cards().where({ technician_id: id, read: false }).orderBy('created_at', 'desc').limit(20);
    await conn('tech_notifications').insert(Array.from({ length: 20 }, (_, i) => ({
      technician_id: id, type: 'tech_win', dedupe_key: 'void' + i, created_at: new Date(now.getTime() + 1000),
    })));
    const visible = await filterWinCards(conn, id, await feed, now, feed);
    expect(visible.map((r) => r.payload.kind)).toEqual(['estimate']);
  });

  test('push-only settings do not open a generic alert with no card', async () => {
    await conn('notification_preferences').insert({ admin_user_id: id, trigger_key: 'tech_wins', push_enabled: true, bell_enabled: false });
    await addSale();
    push.sendToAdminUser.mockImplementationOnce(async (tech, content, options) => {
      const web = { id: randomUUID(), platform: 'web', subscription_data: {} };
      if (await options.beforeHandoff(web)) banners.push(content(tech, web));
    });
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await cards()).toHaveLength(0);
    await sweep();
    expect(banners[0].title).toBe('Estimate accepted');
  });

  test('fresh movement on the assigned truck holds wins even if the technician GPS update failed', async () => {
    await conn('technicians').where({ id }).update({ bouncie_imei: 'truck-1', bouncie_imei_changed_at: yesterday });
    await conn('vehicle_locations').insert({ bouncie_imei: 'truck-1', speed_mph: 26, ignition: true, reported_at: now, updated_at: now });
    await addSale();
    await sweep();
    expect(await cards()).toHaveLength(0);
    expect(banners).toHaveLength(0);
    await conn('vehicle_locations').update({ updated_at: yesterday });
    await sweep();
    expect(banners).toHaveLength(1);
    await conn('vehicle_locations').update({ updated_at: now });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff(device)).toBe(false);
    await conn('technicians').where({ id }).update({ bouncie_imei: 'truck-2' });
    expect(await filterWinCards(conn, id, await cards(), now)).toHaveLength(1);
  });

  test('losing the shift during the claim rolls back the banner and its daily slot', async () => {
    await addSale();
    await conn.raw(`
      CREATE FUNCTION pg_temp.end_shift_on_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE pg_temp.time_entries SET status = 'closed';
        RETURN NEW;
      END $$;
      CREATE TRIGGER end_shift_on_claim AFTER UPDATE ON pg_temp.tech_notifications
      FOR EACH ROW EXECUTE FUNCTION pg_temp.end_shift_on_claim();
    `);
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
    await conn.raw('DROP TRIGGER end_shift_on_claim ON pg_temp.tech_notifications');
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('GPS movement between stops holds cards and pushes through every device handoff', async () => {
    await addSale();
    await conn('tech_status').insert({ tech_id: id, status: 'driving', location_updated_at: now });
    await sweep();
    expect(await cards()).toHaveLength(0);
    expect(banners).toHaveLength(0);
    await conn('tech_status').update({ location_updated_at: yesterday });
    await sweep();
    expect(banners).toHaveLength(1);
    await conn('tech_status').update({ location_updated_at: now });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff(device)).toBe(false);
    expect(await filterWinCards(conn, id, await cards(), now)).toEqual([]);
  });

  test('a pre-handoff drive defers the banner and frees the budget without duplicating the card', async () => {
    await addSale();
    push.sendToAdminUser.mockImplementationOnce(async (...args) => {
      await conn('time_entries').insert({ technician_id: id, status: 'active', entry_type: 'drive' });
      return deliver(...args);
    });
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await cards()).toHaveLength(1);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
    await conn('time_entries').where({ entry_type: 'drive' }).update({ status: 'closed' });
    await sweep();
    await sweep();
    expect(banners).toHaveLength(1);
    expect(await cards()).toHaveLength(1);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(1);
  });

  test('clocking out during source verification stops the device handoff', async () => {
    await addSale();
    await sweep();
    const { beforeHandoff } = push.sendToAdminUser.mock.calls[0][2];
    let closed;
    const leave = (query) => {
      if (closed || !query.sql.includes('from "estimates"')) return;
      closed = conn('time_entries').where({ technician_id: id }).update({ status: 'closed' }).then((n) => n);
    };
    conn.on('query', leave);
    try {
      const allowed = await beforeHandoff();
      expect(await closed).toBe(1);
      expect(allowed).toBe(false);
    } finally { conn.removeListener('query', leave); }
  });

  test('positive review credit stays matched, no five-star assumption, missing and revoked reviews disappear', async () => {
    const reviewId = randomUUID();
    await conn('google_reviews').insert({ id: reviewId, customer_id: customer, link_source: 'manual', star_rating: 4 });
    expect(await sources()).toEqual([]);
    const credit = { technician_id: id, google_review_id: reviewId, customer_id: customer, source: 'google_review', amount_cents: 1500, status: 'earned', earned_at: now, created_at: now };
    await conn('review_incentive_payouts').insert([credit, credit]);
    const queries = [];
    const track = ({ sql }) => queries.push(sql);
    conn.on('query', track);
    try { await sweep(); } finally { conn.removeListener('query', track); }
    expect(queries.some((q) => q.includes('pg_advisory_xact_lock_shared'))).toBe(true);
    expect(await cards()).toHaveLength(1);
    expect(banners[0].title).toBe('Google review credited');
    await conn('google_reviews').update({ missing_since: now });
    expect(await filterWinCards(conn, id, await cards(), now)).toEqual([]);
    await conn('google_reviews').update({ missing_since: null, link_source: 'click_auto' });
    expect(await sources()).toEqual([]);
    await conn('google_reviews').update({ link_source: 'manual' });
    await conn('review_incentive_payouts').update({ status: 'voided' });
    expect(await sources()).toEqual([]);
  });

  test('a reassigned old review follows its new owner once, independent of payout date', async () => {
    const review = randomUUID();
    await conn('google_reviews').insert({ id: review, customer_id: customer, link_source: 'manual', star_rating: 5 });
    await conn('review_incentive_payouts').insert({ technician_id: other, customer_id: customer,
      google_review_id: review, source: 'google_review', status: 'earned', amount_cents: 1500, created_at: old, earned_at: old });
    await sweep();
    expect(await cards()).toHaveLength(0);
    await conn('review_incentive_payouts').update({ technician_id: id, attribution_snapshot: { technicianAssignedAtMs: now.getTime() } });
    await sweep();
    expect(await cards()).toHaveLength(1);
    await conn('review_incentive_payouts').update({ status: 'paid' });
    await sweep();
    expect(push.sendToAdminUser).toHaveBeenCalledTimes(1);
    await conn('review_incentive_payouts').update({ technician_id: other });
    expect(await filterWinCards(conn, id, await cards(), now)).toEqual([]);
  });

  test('a live rescheduled visit holds wins until tracking ends, stale terminal visits do not', async () => {
    await addSale();
    await conn('scheduled_services').insert({ technician_id: id, status: 'rescheduled', track_state: 'en_route' });
    await sweep();
    expect(await cards()).toHaveLength(0);
    await conn('scheduled_services').update({ track_state: 'on_property' });
    await sweep();
    expect(await cards()).toHaveLength(0);
    await conn('scheduled_services').update({ status: 'skipped' });
    await sweep();
    expect(await cards()).toHaveLength(1);
    await conn('scheduled_services').update({ status: 'no_show' });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff()).toBe(true);
  });

  test('a stop nobody closed stops holding wins four hours after it started, whatever its date', async () => {
    const hoursAgo = (hours) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    await addSale();
    await conn('scheduled_services').insert({ technician_id: id, status: 'on_site', track_state: 'on_property',
      scheduled_date: '2026-12-01', en_route_at: hoursAgo(5), arrived_at: hoursAgo(3), updated_at: hoursAgo(3) });
    await sweep();
    expect(await cards()).toHaveLength(0);
    // A late office edit to the old stop is not field work.
    await conn('scheduled_services').update({ arrived_at: hoursAgo(5), updated_at: now });
    await sweep();
    expect(await cards()).toHaveLength(1);
  });

  test('the twentieth higher-priority notice defers the push until a feed slot opens', async () => {
    await addSale();
    const storm = { technician_id: id, type: 'storm_watch_alert', created_at: conn.fn.now() };
    await conn('tech_notifications').insert(Array(20).fill(storm));
    await sweep();
    expect(banners).toHaveLength(0);
    expect(await conn('tech_notifications').where({ type: 'scoreboard_win' })).toHaveLength(0);
    const first = await conn('tech_notifications').where({ type: storm.type }).first();
    await conn('tech_notifications').where({ id: first.id }).update({ created_at: conn.raw("now() - interval '7 hours'") });
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('expired watering notes and previously read texts leave room for the milestone', async () => {
    await addSale();
    const note = { technician_id: id, type: 'lawn_watering_tech_note', created_at: yesterday };
    const read = { technician_id: id, type: 'tech_line_sms', read: true };
    await conn('tech_notifications').insert([note, note, read, read]);
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('two persistent texts stay ahead of milestones regardless of age', async () => {
    await addSale();
    const text = { technician_id: id, type: 'tech_line_sms', created_at: old };
    await conn('tech_notifications').insert([text, text]);
    await sweep();
    expect(banners).toHaveLength(0);
    const first = await conn('tech_notifications').where({ type: 'tech_line_sms' }).first();
    await conn('tech_notifications').where({ id: first.id }).update({ dismissed_at: now });
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('a live schedule change delays the banner until the card can be seen on Today', async () => {
    await addSale();
    await conn('tech_notifications').insert({ technician_id: id, type: 'visit_assigned',
      payload: { visit_id: randomUUID(), date: etDateString(now) } });
    await sweep();
    expect(banners).toHaveLength(0);
    await conn('tech_notifications').where({ type: 'visit_assigned' }).update({ payload: { date: etDateString(yesterday) } });
    await sweep();
    expect(banners).toHaveLength(1);
    await conn('tech_notifications').insert({ technician_id: id, type: 'visit_rescheduled',
      payload: { visit_id: randomUUID(), date: etDateString(now) } });
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff(device)).toBe(false);
  });

  test('a schedule card the technician turned off holds nothing back', async () => {
    await addSale();
    await conn('tech_notifications').insert({ technician_id: id, type: 'visit_assigned',
      payload: { visit_id: randomUUID(), date: etDateString(now) } });
    await conn('notification_preferences').insert({ admin_user_id: id, trigger_key: 'tech_visit_assigned', level: 'off' });
    await sweep();
    expect(banners).toHaveLength(1);
  });

  test('a temporarily hidden review cannot replay after a newer win supersedes it', async () => {
    const review = randomUUID();
    await conn('google_reviews').insert({ id: review, customer_id: customer, link_source: 'manual', star_rating: 5 });
    await conn('review_incentive_payouts').insert({ technician_id: id, customer_id: customer,
      google_review_id: review, source: 'google_review', status: 'earned', amount_cents: 1500, created_at: now, earned_at: now });
    push.sendToAdminUser.mockResolvedValueOnce({ sent: 0 });
    await sweep();
    await conn('system_settings').insert({ key: 'review_incentives.policy', value: { minRating: 8 } });
    await addSale();
    await sweep();
    expect(banners[0].title).toBe('Estimate accepted');
    await conn('system_settings').update({ value: { minRating: 5 } });
    await sweep();
    expect(banners).toHaveLength(1);
    expect(await cards()).toHaveLength(2);
  });

  test('a malformed review policy suppresses only review wins, including at the provider check', async () => {
    const review = randomUUID();
    await conn('google_reviews').insert({ id: review, customer_id: customer, link_source: 'manual', star_rating: 5 });
    await conn('review_incentive_payouts').insert({ technician_id: id, customer_id: customer,
      google_review_id: review, source: 'google_review', status: 'earned', amount_cents: 1500, created_at: now, earned_at: now });
    await addSale();
    await conn('system_settings').insert({ key: 'review_incentives.policy', value: { minRating: 8 } });
    expect((await sources()).map((e) => e.kind)).toEqual(['estimate']);
    await sweep();
    expect(await push.sendToAdminUser.mock.calls[0][2].beforeHandoff()).toBe(true);
    expect(await filterWinCards(conn, id, await cards(), now)).toHaveLength(1);
    await conn('system_settings').update({ value: { minRating: 5 } });
    await sweep();
    expect(await cards()).toHaveLength(2);
  });

  test('review policy enforces the rating and full monthly cap beyond the alert window', async () => {
    await conn('system_settings').insert({ key: 'review_incentives.policy', value: { monthlyCapCount: 1, minRating: 5 } });
    const reviewId = randomUUID();
    const credit = { technician_id: id, google_review_id: reviewId, customer_id: customer, source: 'google_review', amount_cents: 1500, status: 'earned', earned_at: now, created_at: now };
    await conn('google_reviews').insert({ id: reviewId, customer_id: customer, link_source: 'manual', star_rating: 4 });
    await conn('review_incentive_payouts').insert(credit);
    expect(await sources()).toEqual([]);
    await conn('google_reviews').update({ star_rating: 5 });
    expect(await sources()).toHaveLength(1);
    const first = randomUUID(), earlier = new Date('2027-01-02T15:00:00Z');
    await conn('google_reviews').insert({ id: first, customer_id: customer, link_source: 'manual', star_rating: 5 });
    await conn('review_incentive_payouts').insert({ ...credit, google_review_id: first, status: 'paid', earned_at: earlier, created_at: earlier });
    expect(await sources()).toEqual([]);
  });

  test('verified self-booking requires the first non-cancelled booking and matching sale day', async () => {
    const sale = await addSale({ source: 'quote_wizard', status: 'sent', accepted_at: null });
    const tier = LADDER_TIERS[1];
    await conn('commission_plan_events').insert({
      accepted_on: etDateString(now), estimate_id: sale, technician_id: id, customer_id: customer,
      is_recurring: true, service_category: 'pest', quality_floor_applied: false,
      locked_rate_bps: tier.rateBps, ladder_tier: tier.key, created_at: now,
    });
    await conn('scheduled_services').insert({ source_estimate_id: sale, created_at: yesterday, status: 'cancelled' });
    expect(await sources()).toEqual([]);
    await conn('scheduled_services').insert({ source_estimate_id: sale, created_at: now, status: 'scheduled' });
    expect((await sources()).map((e) => e.kind)).toEqual(['tier']);
    const queries = [];
    const track = ({ sql }) => queries.push(sql);
    conn.on('query', track);
    try { await sweep(); } finally { conn.removeListener('query', track); }
    expect(banners[0]?.title).toBe('New commission tier');
    expect(queries.some((q) => /ss.status <> 'cancelled'[^)]*for share nowait/i.test(q))).toBe(true);
    await conn('estimates').update({ status: 'draft', archived_at: now });
    expect((await sources()).map((e) => e.kind)).toEqual(['tier']);
    await conn('estimates').update({ source: 'office' });
    expect(await sources()).toEqual([]);
    await conn('estimates').update({ source: 'quote_wizard' });
    await conn('scheduled_services').update({ status: 'scheduled' });
    expect(await sources()).toEqual([]);
    await conn('scheduled_services').update({ status: 'cancelled' });
    expect(await sources()).toEqual([]);
  });

  test('only first genuine higher recurring tier, never a quality cap, cancellation or flat plan', async () => {
    const tier = LADDER_TIERS[1];
    const plan = { accepted_on: etDateString(now), estimate_id: await addSale(), technician_id: id, customer_id: customer, is_recurring: true, service_category: 'pest', quality_floor_applied: false, locked_rate_bps: tier.rateBps, ladder_tier: tier.key, created_at: now };
    await conn('commission_plan_events').insert(plan);
    await sweep();
    expect(banners[0]?.title).toBe('New commission tier');
    expect((await sources()).map((e) => e.kind)).toEqual(['tier', 'estimate']);
    await conn('commission_plan_events').update({ service_category: 'lawn' });
    expect((await sources()).map((e) => e.kind)).toEqual(
      tier.rateBps <= SERVICE_RATE_CAPS_BPS.lawn ? ['tier', 'estimate'] : ['estimate']);
    await conn('commission_plan_events').update({ service_category: 'unknown' });
    expect((await sources()).map((e) => e.kind)).toEqual(['estimate']);
    for (const change of [{ is_recurring: false }, { quality_floor_applied: true }, { cancelled_on: '2027-01-11' }, { service_category: 'commercial' }, { locked_rate_bps: 1 }]) {
      await conn('commission_plan_events').update({ ...plan, cancelled_on: null, ...change });
      expect((await sources()).map((e) => e.kind)).toEqual(['estimate']);
    }
    await conn('commission_plan_events').update(plan);
    await conn('commission_plan_events').insert({ ...plan, estimate_id: randomUUID(), created_at: old });
    expect((await sources()).map((e) => e.kind)).toEqual(['estimate']);
  });

  test('one notice per finalized check, only on payday, no drafts, voids or manual lines', async () => {
    const check = randomUUID(), run = randomUUID();
    await conn('payroll_runs').insert({ id: run, finalized_at: yesterday, status: 'finalized' });
    await conn('payroll_checks').insert({ id: check, run_id: run, technician_id: id, status: 'finalized', commission_cents: 3500, pay_date: '2027-01-12' });
    const line = { technician_id: id, kind: 'commission', check_id: check, status: 'paid', amount_cents: 1750, source_type: 'commission_payment' };
    await conn('payroll_pay_lines').insert([line, line]);
    expect(await sources()).toEqual([]);
    await conn('payroll_checks').update({ pay_date: etDateString(now) });
    expect((await sources()).map((e) => e.kind)).toEqual(['commission']);
    await sweep();
    expect(banners[0]?.title).toBe('Commission on your paycheck');
    await conn('payroll_pay_lines').update({ source_type: null });
    expect(await sources()).toEqual([]);
    await conn('payroll_pay_lines').update(line);
    for (const status of ['voided', 'draft']) {
      await conn('payroll_runs').update({ status });
      expect(await sources()).toEqual([]);
    }
  });

  test('defer while busy, driving, off duty, at night or on break, then recheck before provider handoff', async () => {
    await addSale();
    await sweep(new Date('2027-01-12T01:00:00Z'));
    await conn('time_entries').update({ status: 'closed' });
    await sweep();
    await conn('time_entries').update({ status: 'active' });
    for (const entry_type of ['drive', 'break', 'job']) {
      await conn('time_entries').insert({ technician_id: id, entry_type, status: 'active' });
      await sweep();
      await conn('time_entries').where({ entry_type }).del();
    }
    await conn('scheduled_services').insert({ technician_id: id, status: 'en_route' });
    await sweep();
    await conn('scheduled_services').update({ status: 'scheduled', track_state: 'en_route' });
    await sweep();
    expect(await cards()).toHaveLength(0);
    await conn('scheduled_services').update({ status: 'completed', track_state: 'complete' });
    process.env.GATE_TECH_REWARDS_SCOREBOARD = 'true';
    await sweep();
    expect(push.sendToAdminUser).toHaveBeenCalledTimes(1);
    const [banner] = banners;
    const [, , { beforeHandoff }] = push.sendToAdminUser.mock.calls[0];
    expect(banner.url).toBe('/admin/dispatch?tab=scoreboard');
    await conn('time_entries').update({ status: 'closed' });
    expect(await beforeHandoff()).toBe(false);
    await conn('time_entries').update({ status: 'active' });
    await conn('technicians').update({ employment_status: 'inactive' });
    expect(await beforeHandoff()).toBe(false);
  });

  test('a failed verification drops wins without hiding safety or customer messages', async () => {
    const otherCards = [{ type: 'tech_line_sms' }, { type: 'weather_safety_advisory' }];
    const broken = () => { throw new Error('temporary outage'); };
    expect(await filterWinCards(broken, id, [{ type: 'tech_win' }, ...otherCards], now)).toEqual(otherCards);
  });

  test('shared cap, grouped pushes and durable additional cards', async () => {
    await conn('tech_notifications').insert({ technician_id: id, type: 'scoreboard_thu_recap' });
    await addSale();
    await addSale();
    await sweep();
    await addSale();
    await sweep();
    expect(await cards()).toHaveLength(4);
    expect(push.sendToAdminUser).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('honor mute and sound, never retry a failed banner or fall back to SMS', async () => {
    await conn('notification_preferences').insert({ admin_user_id: id, trigger_key: 'tech_wins', push_enabled: false, sound_enabled: false, bell_enabled: true });
    await addSale();
    await sweep();
    expect(await cards()).toHaveLength(1);
    expect(push.sendToAdminUser).not.toHaveBeenCalled();
    await conn('notification_preferences').update({ push_enabled: true, bell_enabled: false });
    await addSale();
    push.sendToAdminUser.mockImplementationOnce(async (...args) => {
      await deliver(...args);
      throw new Error('offline');
    });
    await sweep();
    await sweep();
    expect(push.sendToAdminUser).toHaveBeenCalledTimes(1);
    expect(banners[0].silent).toBe(true);
    expect(await filterWinCards(conn, id, await cards(), now)).toEqual([]);
  });
});
