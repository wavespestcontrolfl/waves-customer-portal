'use strict';

/**
 * Current customers with a pool permit in the last 12 months (owner 2026-12-30, "build the pool permit list"), newest
 * first, from the weekly county file (pool_permit_records: unincorporated Manatee only). Admin only, read only: it
 * sends nothing, calls no AI and writes nothing. Logs carry counts only.
 *
 * A home and a permit match on the shared address key. The county shortens street types the key does not know
 * ("SAMPLE CV" for Sample Cove), so a home with no exact match also takes a permit whose address is the same but for
 * the last word of the street. "101 Main St" and "101 Main Ave" look alike that way, so those rows say so (sure: false)
 * and carry the county's own address to compare.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { whereLiveCustomer } = require('../customer-stages');

const PERMIT_DAYS = 365;
const VISITS_BACK_DAYS = 120; // a quarterly customer always has a visit in this window

const words = (text) => String(text || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ').filter(Boolean);

// House number, street without its last word, and ZIP. Null for a street of one word, which would match a whole road.
function nearKey(line1, zip) {
  const parts = words(line1);
  const five = (String(zip || '').match(/\d{5}/) || [])[0];
  return five && parts.length >= 3 && /^\d+$/.test(parts[0]) ? `${parts.slice(0, -1).join(' ')}|${five}` : null;
}

function indexBy(permits, keyOf) {
  const map = new Map();
  for (const permit of permits) {
    const key = keyOf(permit);
    if (key && !map.has(key)) map.set(key, permit); // permits arrive newest first
  }
  return map;
}

/** Pure join. One row per home; `permits` newest first. A unit never takes a near match: the county names no units. */
function matchHomes(homes, permits) {
  const exact = indexBy(permits, (permit) => permit.address_key);
  const near = indexBy(permits, (permit) => nearKey(permit.address_line1, permit.zip));
  return homes.map((home) => {
    const same = home.address_key ? exact.get(home.address_key) : null;
    const permit = same || (String(home.address_line2 || '').trim() ? null : near.get(nearKey(home.address_line1, home.zip)));
    return permit ? { home, permit, sure: Boolean(same) } : null;
  }).filter(Boolean);
}

async function servicesByCustomer(customerIds, today) {
  if (!customerIds.length) return new Map();
  const rows = await db('scheduled_services').whereIn('customer_id', customerIds)
    .where('scheduled_date', '>=', etDateString(addETDays(new Date(`${today}T17:00:00Z`), -VISITS_BACK_DAYS)))
    .whereNotIn('status', ['cancelled', 'skipped'])
    .distinct('customer_id', 'service_type').orderBy('service_type');
  const byCustomer = new Map();
  for (const { customer_id: id, service_type: type } of rows) {
    if (type) byCustomer.set(id, [...(byCustomer.get(id) || []), type]);
  }
  return byCustomer;
}

async function listPoolCustomers({ now = new Date() } = {}) {
  const today = etDateString(now);
  const [permits, newest, homes] = await Promise.all([
    db('pool_permit_records')
      .whereBetween('issued_date', [etDateString(addETDays(now, 1 - PERMIT_DAYS)), today])
      .whereRaw("LOWER(COALESCE(record_status, '')) <> 'canceled'")
      .orderBy([{ column: 'issued_date', order: 'desc' }, { column: 'record_id' }])
      .select('record_id', 'record_status', 'issued_date', 'address_line1', 'zip', 'address_key', 'contractor_name'),
    db('pool_permit_records').where('issued_date', '<=', today).max({ day: 'issued_date' }).first(),
    db('customer_properties as p').join(db('customers').modify(whereLiveCustomer).select('id', 'first_name', 'last_name', 'company_name').as('c'), 'c.id', 'p.customer_id')
      .where('p.active', true).whereRaw("BTRIM(COALESCE(p.address_line1, '')) <> ''")
      .select('p.id', 'p.customer_id', 'p.address_line1', 'p.address_line2', 'p.city', 'p.zip', 'p.address_key', 'c.first_name', 'c.last_name', 'c.company_name'),
  ]);
  const matches = matchHomes(homes, permits);
  const services = await servicesByCustomer([...new Set(matches.map(({ home }) => home.customer_id))], today);
  logger.info(`[pool-customers] ${matches.length} of ${homes.length} homes have a pool permit`);
  const customers = matches.map(({ home, permit, sure }) => ({
    id: home.id,
    customerId: home.customer_id,
    name: [home.first_name, home.last_name].filter(Boolean).join(' ') || home.company_name || 'No name',
    address: [home.address_line1, home.address_line2].filter(Boolean).join(' '),
    city: home.city || null,
    issuedDate: dateOnlyString(permit.issued_date),
    status: permit.record_status || null,
    builder: permit.contractor_name || null,
    sure,
    countyAddress: sure ? null : [permit.address_line1, permit.zip].filter(Boolean).join(' '),
    services: services.get(home.customer_id) || [],
  })).sort((a, b) => b.issuedDate.localeCompare(a.issuedDate) || a.name.localeCompare(b.name));
  return { dataThrough: dateOnlyString(newest?.day), customers };
}

module.exports = { listPoolCustomers, matchHomes };
