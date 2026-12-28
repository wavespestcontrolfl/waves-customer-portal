/**
 * Referral Engine — unified referral program logic
 * Bridges the 007 referrals table with 054 referral_promoters table.
 */
const db = require('../models/db');
const logger = require('./logger');
const crypto = require('crypto');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { renderRequiredSmsTemplate } = require('./sms-template-renderer');
const { postCreditMovement, round2 } = require('./customer-credit');
const { toE164, isLikelyE164, phoneMatchDigits } = require('../utils/phone');
const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');
const { promoterPhoneInUseError } = require('./referral-errors');
const { isEnabled, referralCreditNoticesLive } = require('../config/feature-gates');
const step2 = require('./referral-step2');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const PHONE_DIGITS_SQL = (col) => `regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g')`;

function normalizePhone(phone) {
  const normalized = toE164(phone);
  return isLikelyE164(normalized) ? normalized : null;
}

function generateCode(len = 8) {
  // Crypto-strong, unambiguous alphabet (no I/O/0/1).
  // 32^8 ≈ 1.1 trillion — infeasible to brute-force.
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = crypto.randomBytes(len);
  let code = '';
  for (let i = 0; i < len; i++) code += chars[buf[i] % chars.length];
  return code;
}

const FALLBACK_REFERRAL_BASE_URL = 'https://portal.wavespestcontrol.com/r/';
const FALLBACK_PORTAL_HOME_URL = 'https://portal.wavespestcontrol.com';
const DEFAULT_REFERRAL_BASE_URL = process.env.REFERRAL_BASE_URL
  || process.env.PORTAL_REFERRAL_BASE_URL
  || FALLBACK_REFERRAL_BASE_URL;

function normalizeReferralBaseUrl(baseUrl) {
  const raw = String(baseUrl || '').trim() || DEFAULT_REFERRAL_BASE_URL;
  try {
    const url = new URL(raw.endsWith('/') ? raw : `${raw}/`);
    if (url.hostname === 'wavespestcontrol.com' || url.hostname === 'www.wavespestcontrol.com') {
      url.hostname = 'portal.wavespestcontrol.com';
      url.protocol = 'https:';
    }
    if (!url.pathname.startsWith('/r/')) url.pathname = '/r/';
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return FALLBACK_REFERRAL_BASE_URL;
  }
}

function referralLinkForCode(code, baseUrl) {
  return `${normalizeReferralBaseUrl(baseUrl)}${code}`;
}

function centsToDollars(cents) {
  const n = Number(cents || 0) / 100;
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

// Friend-facing referee offer line for the email referral invite
// (referral.friend_invite). Composed from LIVE settings so the discount
// amount is never baked into template copy; drops cleanly to a warm,
// no-amount line when no referee discount is configured. Kept pure +
// exported so the copy is unit-testable without a DB.
function buildRefereeOfferLine(settings = {}) {
  const refereeCents = Number(settings.referee_discount_cents || 0);
  // GATE_REFERRAL_STEP2: the friend gets an account credit after the first plan service (owner 2026-11-21).
  if (refereeCents > 0 && isEnabled('referralStep2')) return step2.friendInviteOfferLine(refereeCents);
  return refereeCents > 0
    ? `Book your first service through their referral link and you’ll get ${centsToDollars(refereeCents)} off — our way of saying welcome.`
    : 'Book your first service through their referral link and you’ll be in great hands from your very first visit.';
}

function referralCodeFromLink(link) {
  try {
    const url = new URL(String(link || '').trim());
    const match = url.pathname.match(/^\/r\/([^/]+)/);
    return match?.[1] ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

function linkUsesReferralRoute(link) {
  try {
    const url = new URL(String(link || '').trim());
    return url.pathname === '/r' || url.pathname.startsWith('/r/');
  } catch {
    return false;
  }
}

function getPromoterReferralLink(promoter, settings = {}) {
  const current = String(promoter?.referral_link || '').trim();
  const currentCode = referralCodeFromLink(current);
  const code = String(promoter?.referral_code || currentCode || '').trim();
  if (!code) return FALLBACK_PORTAL_HOME_URL;
  if (current && !/^https?:\/\/(www\.)?wavespestcontrol\.com\/r\//i.test(current)) {
    if (currentCode && currentCode !== code) return referralLinkForCode(code, settings.base_url);
    if (currentCode) return current;
    if (!linkUsesReferralRoute(current)) return current;
  }
  return referralLinkForCode(code, settings.base_url);
}

// conn: callers inside a transaction MUST pass their trx (pre-push P1
// round 2) — collision-checking through the global pool while holding a
// transaction connection needs a SECOND connection per enrollment, and
// enough concurrent enrollments occupy the pool with transactions all
// waiting on one another (acquisition-timeout starvation).
async function generateUniqueCode(conn = db) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `WAVES-${generateCode(8)}`;
    const exists = await conn('referral_promoters').where({ referral_code: code }).first();
    if (!exists) return code;
  }
  // Fall through with a longer code if (extremely unlikely) we collided 5x
  return `WAVES-${generateCode(12)}`;
}

function templateReplace(template, vars) {
  if (!template) return '';
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] || '');
}

async function renderReferralSms(templateKey, vars, legacyTemplate, context = {}) {
  if (legacyTemplate) return templateReplace(legacyTemplate, vars);
  return renderRequiredSmsTemplate(templateKey, vars, context);
}

async function sendSMS(to, body, options = {}) {
  try {
    const result = await sendCustomerMessage({
      to,
      body,
      channel: 'sms',
      audience: options.customerId ? 'customer' : 'lead',
      purpose: 'referral',
      customerId: options.customerId || undefined,
      identityTrustLevel: options.customerId ? 'phone_matches_customer' : 'phone_provided_unverified',
      consentBasis: options.consentBasis,
      entryPoint: options.entryPoint || 'referral_engine',
      metadata: {
        original_message_type: options.messageType || 'referral',
        referral_id: options.referralId,
        promoter_id: options.promoterId,
      },
    });
    if (!result.sent) {
      // Send-window hold: reward/milestone legs fire from payment and
      // first-service events at any hour and stay fenced — none of the
      // callers have a retry, so a held text (e.g. "you earned $X") would
      // be silently lost while the money moved. Persist it on the
      // scheduled-SMS rail for 8:00 AM; report true — the obligation is
      // durably owned. (The invite leg never reaches this branch:
      // referral_engine_invite is a customer-action entry point, exempt
      // from the window since the 2026-08-29 owner ruling.)
      if (result.code === 'QUIET_HOURS_HOLD' && result.deferred && result.nextAllowedAt) {
        try {
          const TWILIO_NUMBERS = require('../config/twilio-numbers');
          await db('sms_log').insert({
            customer_id: options.customerId || null,
            direction: 'outbound',
            from_phone: TWILIO_NUMBERS.getOutboundNumber(),
            to_phone: to,
            message_body: body,
            status: 'scheduled',
            scheduled_for: new Date(result.nextAllowedAt),
            message_type: options.messageType || 'referral',
            metadata: JSON.stringify({
              entry_point: `${options.entryPoint || 'referral_engine'}_deferred`,
              referral_id: options.referralId,
              promoter_id: options.promoterId,
              original_block_code: result.code,
              replay_purpose: 'referral',
              ...(options.customerId
                ? { refresh_customer_phone: true, resolve_from_by_customer: true }
                : (options.consentBasis ? { consent_basis: options.consentBasis } : {})),
            }),
          });
          logger.info(`[ReferralEngine] SMS held outside the 8AM-8PM ET send window — queued for ${result.nextAllowedAt} (${options.entryPoint || 'referral_engine'})`);
          return true;
        } catch (queueErr) {
          logger.error(`[ReferralEngine] Held SMS requeue failed: ${queueErr.message}`);
        }
      }
      logger.warn(`[ReferralEngine] SMS blocked/failed (code=${result.code || 'UNKNOWN'} auditLogId=${result.auditLogId || 'n/a'})`);
      return false;
    }
    return true;
  } catch (err) {
    logger.error(`[ReferralEngine] SMS failed: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. enrollPromoter
// ---------------------------------------------------------------------------
// conn: a caller already holding a transaction (the estimate referral tap
// re-verifies the call-side linkage on a locked estimate row and enrolls
// under that same lock — GH codex P1 on #3710) passes its trx so the whole
// enroll rides it; otherwise the enroll opens its own transaction exactly as
// before.
async function enrollPromoter(customerId, { conn = null, settings: presetSettings = null } = {}) {
  // settings: a caller that already read the live settings on its own
  // transaction passes them so the enroll performs no second pool read.
  const settings = presetSettings || await getSettings();
  // The whole enroll runs in ONE transaction opened by a customer-row lock
  // (codex #3379 r1 P1): the public report's referral tap made concurrent
  // first-enrollments reachable (double-tap, two devices, 5/min limiter),
  // and the unlocked path let both requests generate codes — one insert
  // lost to the unique customer_phone constraint AFTER the loser had
  // already written ITS code onto customers.referral_code, splitting the
  // customer's card link from the surviving promoter's tracking code. The
  // FOR UPDATE serializes per customer: the second request waits, then
  // takes the already-enrolled path against the winner's row. All callers
  // (portal Refer tab included) inherit the same atomicity.
  const enrollWork = async (trx) => {
    const customer = await trx('customers').where({ id: customerId }).forUpdate().first();
    if (!customer) throw new Error('Customer not found');

    // Check if already enrolled — STRICTLY by profile id. Promoter identity
    // stays per-customer here on purpose (codex #3379 r5): every existing
    // consumer (referrals-v2, customer-card, wallet passes) resolves by
    // customer_id, and teaching only this helper a household identity would
    // desynchronize them. Multi-property siblings sharing a phone are the
    // CALLER's concern — the report referral endpoint resolves the
    // household promoter read-only when this insert hits the unique
    // customer_phone constraint. The promoter row is locked FOR UPDATE so
    // concurrent legacy code/link repairs serialize.
    const existing = await trx('referral_promoters').where({ customer_id: customerId }).forUpdate().first();
    if (existing) {
      let code = String(existing.referral_code || customer.referral_code || referralCodeFromLink(existing.referral_link) || '').trim();
      if (!code) {
        code = await generateUniqueCode(trx);
      } else {
        const conflict = await trx('referral_promoters')
          .where({ referral_code: code })
          .where('id', '!=', existing.id)
          .first();
        if (conflict) code = await generateUniqueCode(trx);
      }

      const referralLink = getPromoterReferralLink({ ...existing, referral_code: code }, settings);
      const updates = {};
      if (!existing.referral_code || existing.referral_code !== code) updates.referral_code = code;
      if (existing.referral_link !== referralLink) updates.referral_link = referralLink;
      if (Object.keys(updates).length) {
        updates.updated_at = new Date();
        await trx('referral_promoters').where({ id: existing.id }).update(updates);
      }
      if (!customer.referral_code) {
        await trx('customers').where({ id: customerId }).update({ referral_code: code });
      }

      return { promoter: { ...existing, ...updates, referral_code: code, referral_link: referralLink }, alreadyEnrolled: true };
    }

    // customer_phone is unique as raw text, but stored phones mix E.164 and
    // domestic spellings, so '(941) 555-0100' and '+19415550100' would both
    // insert and split one household into two promoters (referrals audit
    // 10-29, F7). Store the canonical form, and treat the same number in any
    // other spelling as the unique collision: resolvePromoter's household
    // fallback (same account) or its 409 path (another account) then runs
    // exactly as for an exact-text 23505. The advisory lock closes the gap
    // between this check and the insert for two profiles enrolling at once.
    const customerPhone = normalizePhone(customer.phone) || customer.phone || '';
    const phoneVariants = phoneMatchDigits(customerPhone);
    if (phoneVariants.length) {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`referral-promoter-phone:${phoneVariants[phoneVariants.length - 1]}`]);
      const sameNumber = await trx('referral_promoters')
        .whereRaw(`${PHONE_DIGITS_SQL('customer_phone')} IN (${phoneVariants.map(() => '?').join(', ')})`, phoneVariants)
        .first('id');
      if (sameNumber) throw promoterPhoneInUseError();
    }

    const code = customer.referral_code || (await generateUniqueCode(trx));
    const link = referralLinkForCode(code, settings.base_url);

    // Ensure customer has a referral_code — inside the same transaction as
    // the insert, so a failed enroll can no longer strand a code on the
    // customer that no promoter row carries.
    if (!customer.referral_code) {
      await trx('customers').where({ id: customerId }).update({ referral_code: code });
    }

    const [promoter] = await trx('referral_promoters').insert({
      customer_phone: customerPhone,
      customer_email: customer.email || '',
      first_name: customer.first_name || '',
      last_name: customer.last_name || '',
      customer_id: customerId,
      referral_code: code,
      referral_link: link,
      campaign: 'customer',
      status: 'active',
    }).returning('*');

    logger.info(`[ReferralEngine] Enrolled promoter ${promoter.id} for customer ${customerId}`);
    return { promoter, alreadyEnrolled: false };
  };
  const runEnroll = () => (conn ? enrollWork(conn) : db.transaction(enrollWork));
  return runEnroll();
}

/**
 * Enroll — or resolve — the promoter a customer profile shares from. The
 * ONE path for every caller that needs a promoter for a customerId
 * (portal Refer tab, report/estimate share taps, composer links).
 *
 * enrollPromoter stays strictly per-customer (codex #3379 r5). Multi-
 * property siblings share a phone while referral_promoters.customer_phone
 * stays unique, so a sibling profile's first enroll loses the insert to
 * that constraint (23505) — resolve the HOUSEHOLD promoter read-only
 * instead, scoped to the same account_id (phone alone is not identity:
 * recycled/shared numbers cross unrelated customers, and handing over a
 * foreign code would credit rewards to the wrong account). No account-
 * scoped match = a genuine cross-account collision → rethrow for manual
 * resolution, never a guessed attribution. Callers log err.code only — PG
 * constraint violations quote the conflicting phone number.
 *
 * conn: an outer transaction. The enroll runs in a SAVEPOINT on it (knex
 * nests transactions as savepoints) so a 23505 rolls back only the
 * savepoint and the fallback can still read the outer transaction — a
 * unique violation otherwise aborts the whole Postgres transaction (25P02).
 * settings: live settings the caller already read on that connection.
 */
async function resolvePromoter(customerId, { conn = null, settings = null, database = db } = {}) {
  const dbx = conn || database;
  try {
    return await (conn
      ? conn.transaction((sp) => enrollPromoter(customerId, { conn: sp, settings }))
      : enrollPromoter(customerId));
  } catch (err) {
    if (err?.code !== '23505') throw err;
    const household = await findHouseholdPromoter(customerId, dbx);
    if (!household) throw err;
    // Hand back the OWNER's enrollment rather than the raw row: enrollPromoter's
    // existing-row branch repairs a legacy promoter's missing code/link (the
    // unification backfill left nullable ones) under the same lock discipline
    // (GH codex #3850 r1 P2) — the sibling shares whatever the owner shares.
    const { promoter } = await (conn
      ? conn.transaction((sp) => enrollPromoter(household.customer_id, { conn: sp, settings }))
      : enrollPromoter(household.customer_id));
    return { promoter, alreadyEnrolled: true, household: true };
  }
}

/**
 * Read-only household resolution: the promoter another profile on the SAME
 * account enrolled with this customer's phone. What resolvePromoter hands
 * a sibling on 23505 — and what read paths that never enroll (the portal's
 * /stats card) show, so every portal surface agrees on the sibling's
 * promoter. null when the customer has no phone or account, or no
 * same-account promoter shares the phone (a cross-account collision is
 * never resolved here).
 */
async function findHouseholdPromoter(customerId, dbx = db) {
  const profile = await dbx('customers')
    .where({ id: customerId })
    .first('id', 'phone', 'account_id');
  if (!profile?.phone || !profile?.account_id) return null;
  // By digits, not exact text: an older promoter snapshot can keep a
  // domestic spelling after the profile's phone became E.164 (F7). The
  // account scope is what makes the match safe; it stays.
  const phoneVariants = phoneMatchDigits(profile.phone);
  const promoter = await dbx('referral_promoters as rp')
    .join('customers as c', 'rp.customer_id', 'c.id')
    .where('c.account_id', profile.account_id)
    .where(function () {
      this.where('rp.customer_phone', profile.phone);
      if (phoneVariants.length) {
        this.orWhereRaw(`${PHONE_DIGITS_SQL('rp.customer_phone')} IN (${phoneVariants.map(() => '?').join(', ')})`, phoneVariants);
      }
    })
    .orderBy('rp.id')
    .first('rp.*');
  return promoter || null;
}

// ---------------------------------------------------------------------------
// 2. submitReferral
// ---------------------------------------------------------------------------
// referrerName: the person who actually submitted — a multi-property sibling
// shares the household promoter (resolvePromoter) but the friend should hear
// from the sibling, not the promoter's owner (GH codex #3850 r3 P2).
// Attribution (promoter, code, link) stays the promoter's.
// The lead_sources row a referral-program lead attributes to: the seeded
// 'Customer Referral' row (source_type 'referral'), matched the same way the
// call pipeline matches a caller who names a referrer (utils/call-lead-source.js).
// Fail-soft: a missing row or a lookup error leaves the lead unattributed,
// never uncreated.
async function findReferralLeadSourceId(conn = db) {
  try {
    const row = await conn('lead_sources').where({ source_type: 'referral', is_active: true }).orderBy('created_at').first('id');
    return row?.id || null;
  } catch (err) {
    logger.warn(`[ReferralEngine] referral lead source lookup failed; lead stays unattributed: ${err.message}`);
    return null;
  }
}

async function submitReferral(promoterId, { name, phone, email, address, notes, source = 'portal', referrerName = null }) {
  if (!name || !phone) throw new Error('Name and phone are required');

  // Strip control chars + HTML angle brackets so referral data can never carry
  // injected markup into admin views or future SMS/email templates.
  const sanitize = (s, max = 200) => String(s || '').replace(/[<>\u0000-\u001F\u007F]/g, '').trim().slice(0, max);
  name = sanitize(name, 100);
  phone = sanitize(phone, 32);
  email = email ? sanitize(email, 254) : null;
  address = address ? sanitize(address, 300) : null;
  notes = notes ? sanitize(notes, 500) : null;
  referrerName = referrerName ? sanitize(referrerName, 100) : null;

  if (!name) throw new Error('Name is required');

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) throw new Error('Enter a valid phone number');

  const settings = await getSettings();

  const nameParts = name.trim().split(/\s+/);
  const firstName = nameParts[0];
  const lastName = nameParts.slice(1).join(' ');

  // The checks below read before the insert writes, so two overlapping
  // submits could both pass the monthly cap and the duplicate-phone check
  // (referrals audit 10-29, F6). Locking the promoter row makes check + insert
  // one step per promoter: a second submit waits, then sees the first row.
  // Lock order is customer, then promoter, the same as enrollPromoter: the
  // referral insert's foreign key takes a key-share lock on the referrer's
  // customer row, so taking it after the promoter lock could deadlock with
  // an enroll that holds the customer and waits on the promoter.
  const { promoter, referral } = await db.transaction(async (trx) => {
    const unlocked = await trx('referral_promoters').where({ id: promoterId }).first('customer_id');
    if (!unlocked) throw new Error('Promoter not found');
    if (unlocked.customer_id) {
      await trx('customers').where({ id: unlocked.customer_id }).forKeyShare().first('id');
    }
    const promoter = await trx('referral_promoters').where({ id: promoterId }).forUpdate().first();
    if (!promoter) throw new Error('Promoter not found');

    // --- Fraud checks ---

    // Monthly cap
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const monthCount = await trx('referrals')
      .where({ promoter_id: promoterId })
      .where('created_at', '>=', monthStart)
      .count('* as c')
      .first();
    if (parseInt(monthCount.c) >= settings.max_referrals_per_month) {
      throw new Error(`Monthly referral limit reached (${settings.max_referrals_per_month})`);
    }

    // Duplicate phone (same promoter)
    const dupCheck = await trx('referrals')
      .where({ promoter_id: promoterId })
      .where(function () {
        this.where('referee_phone', normalizedPhone)
          .orWhere('referee_phone', phone.trim());
      })
      .first();
    if (dupCheck) throw new Error('You have already referred this phone number');

    // Self-referral — check phone (any format), email, AND existing customer link
    const promoterCustomer = promoter.customer_id
      ? await trx('customers').where({ id: promoter.customer_id }).first()
      : null;
    const promoterPhone = normalizePhone(promoter.customer_phone || promoterCustomer?.phone);
    const promoterEmail = (promoter.customer_email || promoterCustomer?.email || '').toLowerCase().trim();
    const refEmailLc = (email || '').toLowerCase().trim();
    if (promoterPhone && promoterPhone === normalizedPhone) {
      throw new Error('Cannot refer yourself');
    }
    if (promoterEmail && refEmailLc && promoterEmail === refEmailLc) {
      throw new Error('Cannot refer yourself');
    }

    // Already a customer (lookup by phone OR email — either disqualifies).
    // Match phone by digits, not exact string: customers.phone mixes stored
    // E.164 / domestic-formatted / bare-digit shapes (same reasoning as
    // admin-customers.js's cross-account phone check and creditReferralOnFirstService
    // below), so a legacy '(941) 555-1234' row must still match a typed
    // '941-555-1234' that normalizes to the same E.164 number.
    const phoneDigitVariants = phoneMatchDigits(normalizedPhone);
    const existingCustomer = await trx('customers')
      .where(function () {
        if (phoneDigitVariants.length) {
          this.whereRaw(
            `regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (${phoneDigitVariants.map(() => '?').join(',')})`,
            phoneDigitVariants,
          ).orWhere('phone', normalizedPhone).orWhere('phone', phone.trim());
        } else {
          this.where('phone', normalizedPhone).orWhere('phone', phone.trim());
        }
        if (refEmailLc) this.orWhereRaw('LOWER(email) = ?', [refEmailLc]);
      })
      .first();
    if (existingCustomer) {
      // Block self-referral via second account (same person, different phone+email)
      if (promoter.customer_id && existingCustomer.id === promoter.customer_id) {
        throw new Error('Cannot refer yourself');
      }
      throw new Error('This person is already a Waves customer');
    }

    // --- Create referral in the 007 referrals table ---
    const [referral] = await trx('referrals').insert({
      referrer_customer_id: promoter.customer_id,
      referee_name: name.trim(),
      referee_phone: normalizedPhone || phone.trim(),
      referee_email: email?.trim() || null,
      referral_code: promoter.referral_code,
      status: 'pending',
      source: source,
      promoter_id: promoterId,
      referrer_reward_amount: settings.referrer_reward_cents / 100,
      referrer_reward_status: 'pending',
    }).returning('*');

    // --- Update promoter stats ---
    await trx('referral_promoters').where({ id: promoterId }).increment({
      total_referrals_sent: 1,
    }).update({
      last_referral_at: new Date(),
      updated_at: new Date(),
    });

    return { promoter, referral };
  });
  const referralLink = getPromoterReferralLink(promoter, settings);

  // --- Create lead via lead-attribution ---
  let leadId = null;
  try {
    const referralLeadSourceId = await findReferralLeadSourceId();
    const [lead] = await db('leads').insert({
      first_name: firstName,
      last_name: lastName || null,
      phone: normalizedPhone || phone.trim(),
      email: email?.trim() || null,
      address: address?.trim() || null,
      lead_type: 'referral',
      service_interest: null,
      first_contact_at: new Date(),
      first_contact_channel: 'referral',
      // Attribution: without it the lead reads as unattributed in the source
      // filter, the ROI table and the unattributed-leads alert.
      ...(referralLeadSourceId ? { lead_source_id: referralLeadSourceId } : {}),
      status: 'new',
    }).returning('*');
    leadId = lead.id;

    await db('referrals').where({ id: referral.id }).update({ lead_id: leadId });

    // Log lead activity
    await db('lead_activities').insert({
      lead_id: leadId,
      activity_type: 'created',
      description: `Referral lead from promoter ${promoter.first_name} ${promoter.last_name}`,
      performed_by: 'system',
    });
  } catch (err) {
    logger.warn(`[ReferralEngine] Lead creation failed: ${err.message}`);
  }

  // --- Send invite SMS ---
  // GATE_REFERRAL_STEP2: the seeded sentence becomes the approved Step 2 words, or neutral words when there is no
  // friend credit to state (referral-step2.js); gate off, no read and the text is exactly as stored.
  const smsBody = step2.inviteSmsWithOffer(await renderReferralSms('referral_invite', {
    referee_name: firstName,
    referrer_name: referrerName || promoter.first_name || 'your neighbor',
    referral_link: referralLink,
  }, settings.invite_sms_template, {
    workflow: 'referral_invite',
    entity_type: 'referral',
    entity_id: referral.id,
  }), { step2On: isEnabled('referralStep2'), refereeCents: await step2FriendCreditCents(), link: referralLink });
  const smsSent = await sendSMS(normalizedPhone || phone.trim(), smsBody, {
    messageType: 'referral_invite',
    referralId: referral.id,
    promoterId,
    consentBasis: {
      status: 'transactional_allowed',
      source: 'referral_submission',
      capturedAt: new Date().toISOString(),
    },
    entryPoint: 'referral_engine_invite',
  });

  if (smsSent) {
    await db('referrals').where({ id: referral.id }).update({ status: 'contacted' });
  } else {
    // Don't silently leave as "pending" — surface the failure so admin can retry.
    await db('referrals').where({ id: referral.id }).update({ status: 'sms_failed' }).catch(() => {});
  }

  logger.info(`[ReferralEngine] Referral ${referral.id} submitted by promoter ${promoterId}`);
  return { ...referral, lead_id: leadId, status: smsSent ? 'contacted' : 'sms_failed', sms_sent: smsSent };
}

// The referrer's reward email (referral.reward_earned template). Sent
// immediately at conversion, beside the reward SMS, when
// require_service_completion is off (sendDueReferralRewardEmails sends one that
// never went out); when it is on, sent alone by sendDueReferralRewardEmails at
// the next 9:00 AM ET after the first-service credit (owner 2026-10-29).
// Best-effort and idempotent per referral, so the call sites can never
// double-send. Promoters aren't always customers, so
// the send goes straight to promoter.customer_email.
// The credited member's account, read when the credit email goes out (the morning after the credit). The billing tab
// shows the automatic-credit switch only on an active account with a credit balance or the switch already on
// (PortalPage: (totalCredits > 0 || autoApplyCredit) && !cancelledAccount). True only for a member who can see the
// switch and still has it off. Unknown or unreadable = false: the email then gives no switch instruction.
const customerCanTurnOnAutomaticCredit = (customer) => customer?.active === true
  && customer.auto_apply_account_credit !== true
  && Number(customer.account_credits) > 0;

async function memberCanTurnOnAutomaticCredit(referral, promoter) {
  const memberId = referral?.referrer_customer_id || promoter?.customer_id;
  if (!memberId) return false;
  const member = await db('customers').where({ id: memberId }).whereNull('deleted_at')
    .first('active', 'account_credits', 'auto_apply_account_credit').catch(() => null);
  return customerCanTurnOnAutomaticCredit(member);
}

// Non-billing email opt-out check (owner 2026-09-26 ruling): honor notification_prefs.email_enabled.
// Fail closed if the preference lookup fails so an opted-out customer is never emailed.
async function customerEmailEnabled(customerId) {
  try {
    const prefs = await db('notification_prefs').where({ customer_id: customerId }).first('email_enabled');
    return !(prefs && prefs.email_enabled === false);
  } catch (err) {
    logger.warn(`[ReferralEngine] email preference lookup failed for customer ${customerId}: ${err.code || err.message}`);
    return false;
  }
}

async function sendMemberCreditPush(referral, rewardDollars) {
  const memberId = referral?.referrer_customer_id;
  if (!memberId || !(rewardDollars > 0)) return false;
  try {
    const member = await db('customers').where({ id: memberId }).whereNull('deleted_at').first('id', 'active');
    if (!member || member.active !== true) return false;
    const NotificationService = require('./notification-service');
    const res = await NotificationService.notifyCustomer(
      member.id,
      'referral_credit',
      step2.CREDIT_PUSH_TITLE,
      step2.memberCreditPushBody(rewardDollars),
      {
        link: '/?tab=billing',
        dedupeKey: `referral.member_credit_push:${referral.id}`,
        metadata: { referralId: referral.id },
      },
    );
    return Boolean(res && !res.deduped && !res.suppressed);
  } catch (err) {
    logger.warn(`[ReferralEngine] member credit push failed for referral ${referral?.id}: ${err.code || err.message}`);
    return false;
  }
}

async function sendRefereeCreditEmail(friend, referral, creditLine) {
  const email = String(friend?.email || '').trim();
  if (!email || !email.includes('@')) return false;
  try {
    const EmailTemplateLibrary = require('./email-template-library');
    await EmailTemplateLibrary.sendTemplate({
      templateKey: 'referral.referee_credit_earned',
      to: email,
      payload: {
        first_name: String(friend.first_name || '').trim() || 'there',
        credit_line: creditLine,
        customer_portal_url: `${FALLBACK_PORTAL_HOME_URL}/?tab=billing`,
      },
      recipientType: 'customer',
      recipientId: friend.id,
      idempotencyKey: `referral.referee_credit_earned:${referral.id}`,
      triggerEventId: `referral.referee_credit_earned:${referral.id}`,
      categories: ['referral_reward'],
      suppressProviderErrorLog: true,
    });
    return true;
  } catch (err) {
    const reason = err.status
      ? `SendGrid ${err.status}`
      : require('./email-template-library').redactEmailAddresses(err.message);
    logger.warn(`[ReferralEngine] referee credit email failed for referral ${referral?.id}: ${reason}`);
    return false;
  }
}

async function sendRefereeCreditPush(friend, referral, creditLine) {
  try {
    const NotificationService = require('./notification-service');
    const res = await NotificationService.notifyCustomer(
      friend.id,
      'referral_credit',
      step2.CREDIT_PUSH_TITLE,
      creditLine,
      {
        link: '/?tab=billing',
        dedupeKey: `referral.referee_credit_push:${referral.id}`,
        metadata: { referralId: referral.id },
      },
    );
    return Boolean(res && !res.deduped && !res.suppressed);
  } catch (err) {
    logger.warn(`[ReferralEngine] referee credit push failed for referral ${referral?.id}: ${err.code || err.message}`);
    return false;
  }
}

async function sendRewardEarnedEmail(promoter, referral, rewardDollars, destination = 'referral_balance') {
  try {
    const email = String(promoter?.customer_email || '').trim();
    if (!email || !email.includes('@')) return;
    const EmailTemplateLibrary = require('./email-template-library');
    await EmailTemplateLibrary.sendTemplate({
      templateKey: 'referral.reward_earned',
      to: email,
      payload: {
        first_name: String(promoter.first_name || '').trim() || 'there',
        referred_first_name: referral.referee_name || referral.referral_first_name || 'your friend',
        // The deferred first-service path issues the reward as an ACCOUNT
        // credit (postCreditMovement), not referral balance — the email must
        // point the promoter at the right ledger.
        reward_line: destination === 'account_credit'
          ? step2.memberCreditEmailLine(rewardDollars, { canTurnOnAutomaticCredit: await memberCanTurnOnAutomaticCredit(referral, promoter) })
          : `Your ${step2.formatDollars(rewardDollars)} referral reward has been added to your referral balance.`,
        // CTA points at the ledger the reward actually landed in: account
        // credits live on the billing tab, referral balance on the refer tab.
        cta_label: destination === 'account_credit' ? 'View my account credit' : 'View my referral balance',
        customer_portal_url: destination === 'account_credit'
          ? `${FALLBACK_PORTAL_HOME_URL}/?tab=billing`
          : `${FALLBACK_PORTAL_HOME_URL}/?tab=refer`,
      },
      recipientType: 'referral_promoter',
      recipientId: promoter.id,
      idempotencyKey: `referral.reward_earned:${referral.id}`,
      triggerEventId: `referral.reward_earned:${referral.id}`,
      categories: ['referral_reward'],
      // SendGrid 4xx bodies can echo the recipient address — keep provider
      // errors out of the logs and log a redacted reason below.
      suppressProviderErrorLog: true,
    });
  } catch (err) {
    const reason = err.status
      ? `SendGrid ${err.status}`
      : require('./email-template-library').redactEmailAddresses(err.message);
    logger.warn(`[ReferralEngine] reward email failed for referral ${referral?.id}: ${reason}`);
  }
}

// Owner 2026-10-29, "we just do the email moving forward": a referral credit
// sends the referrer ONE thank-you email at the next 9:00 AM ET after it posts
// (a credit before 9:00 AM sends that morning), and no reward text. This covers
// every path that posts the credit (creditReferralOnFirstService): the first
// visit's completion, the quiet issued-invoice closeout and the office's late
// confirm. The email's idempotency key (referral.reward_earned:<id>) is the sent
// marker, so a credit is emailed once across runs and replicas.
const REWARD_EMAIL_AT_ET = '09:00';
const REWARD_EMAIL_LOOKBACK_DAYS = 7;

function nextRewardEmailAt(at) {
  const when = at instanceof Date ? at : new Date(at);
  const sameDay = parseETDateTime(`${etDateString(when)}T${REWARD_EMAIL_AT_ET}`);
  return when <= sameDay ? sameDay : parseETDateTime(`${etDateString(addETDays(when, 1))}T${REWARD_EMAIL_AT_ET}`);
}

// The referrer's credit rows (one per credited referral) posted in the last
// REWARD_EMAIL_LOOKBACK_DAYS.
function recentRewardCreditsQuery(conn, now) {
  return conn('customer_credit_ledger as l')
    .join('referrals as r', 'r.id', 'l.referral_id')
    .where('l.source', 'referral')
    .where('l.delta', '>', 0)
    .whereRaw('l.customer_id = r.referrer_customer_id')
    .where('r.status', 'credited')
    .whereNotNull('r.promoter_id')
    .where('l.created_at', '>=', new Date(now.getTime() - REWARD_EMAIL_LOOKBACK_DAYS * 86400000))
    .orderBy('l.created_at', 'asc')
    .select('r.*', 'l.delta as credit_dollars', 'l.created_at as credited_at');
}

// The amount the credit email states. A Step 2 row records what the member was paid (referrer_credit_cents, 0 at the
// yearly limit), and that is the amount: after the member's and the friend's profiles are merged, the friend's
// credit row carries the member's customer id too, and it must not set the amount. Any other row: its own amount.
function rewardCreditEmailDollars(row) {
  const recorded = row.referrer_credit_cents;
  return recorded === null || recorded === undefined ? Number(row.credit_dollars) : Number(recorded) / 100;
}

// Conversions paid at once (require_service_completion off) put the reward on
// the promoter balance inside convertReferral's transaction and email after it
// commits. A failure before that email exists is only logged, and a retried
// conversion is refused, so the converted referral row is the pending notice:
// one the conversion's own email never reached is sent here, once (same key).
function recentImmediateRewardsQuery(conn, now) {
  return conn('referrals')
    .where('status', 'signed_up')
    .where('referrer_reward_status', 'earned')
    .where('first_service_completed', false)
    .whereNotNull('promoter_id')
    .where('converted_at', '>=', new Date(now.getTime() - REWARD_EMAIL_LOOKBACK_DAYS * 86400000))
    .orderBy('converted_at', 'asc')
    .select('*');
}

// The referred friend's credit rows posted in the last REWARD_EMAIL_LOOKBACK_DAYS
// (GATE_REFERRAL_CREDIT_NOTICES). Matches the ledger welcome-credit row directly so
// both Step 1 (referee_customer_id null) and Step 2 work identically, while skipping
// a row whose customer merged into the referrer's own record.
function recentRefereeCreditsQuery(conn, now) {
  return conn('customer_credit_ledger as l')
    .join('referrals as r', 'r.id', 'l.referral_id')
    .where('l.source', 'referral')
    .where('l.delta', '>', 0)
    .where('r.status', 'credited')
    .where('l.note', 'like', 'Referral welcome credit%')
    .where(function notReferrer() {
      this.whereNull('r.referrer_customer_id').orWhereRaw('l.customer_id <> r.referrer_customer_id');
    })
    .where('l.created_at', '>=', new Date(now.getTime() - REWARD_EMAIL_LOOKBACK_DAYS * 86400000))
    .orderBy('l.created_at', 'asc')
    .select('r.*', 'l.customer_id as credit_customer_id', 'l.delta as credit_dollars', 'l.created_at as credited_at');
}

async function processDueRefereeCreditNotice(row, now, shouldRetryExistingMessage) {
  const dollars = Number(row.credit_dollars);
  if (!(dollars > 0) || nextRewardEmailAt(row.credited_at) > now) return { emailed: false, pushed: false };
  const friend = await db('customers')
    .where({ id: row.credit_customer_id })
    .whereNull('deleted_at')
    .first('id', 'first_name', 'email', 'active', 'account_credits', 'auto_apply_account_credit');
  if (!friend || friend.active !== true) return { emailed: false, pushed: false };

  const creditLine = step2.friendCreditNoticeLine(dollars, {
    canTurnOnAutomaticCredit: customerCanTurnOnAutomaticCredit(friend),
  });
  let emailed = false;
  const email = String(friend.email || '').trim();
  if (email && email.includes('@')) {
    const earlier = await db('email_messages')
      .where({ idempotency_key: `referral.referee_credit_earned:${row.id}` })
      .first('status');
    if ((!earlier || shouldRetryExistingMessage(earlier)) && await customerEmailEnabled(friend.id)) {
      emailed = await sendRefereeCreditEmail(friend, row, creditLine);
    }
  }
  const pushed = await sendRefereeCreditPush(friend, row, creditLine);
  return { emailed, pushed };
}

async function sendDueRefereeCreditNotices(now, shouldRetryExistingMessage) {
  const rows = await recentRefereeCreditsQuery(db, now);
  let refereeEmailed = 0;
  let refereePushed = 0;
  for (const row of rows) {
    try {
      const outcome = await processDueRefereeCreditNotice(row, now, shouldRetryExistingMessage);
      if (outcome.emailed) refereeEmailed += 1;
      if (outcome.pushed) refereePushed += 1;
    } catch (err) {
      logger.warn(`[ReferralEngine] referee credit notice failed for referral ${row?.id}: ${err.code || err.message}`);
    }
  }
  return { refereeCredits: rows.length, refereeEmailed, refereePushed };
}

// Run by scheduler.js (every 15 minutes, 9:00-11:45 AM ET). A credit whose
// morning was missed goes out the next morning; one older than
// REWARD_EMAIL_LOOKBACK_DAYS is left alone. The email library decides whether
// an earlier attempt counts as sent (a final provider answer) or is retried
// (failed, still queued), the same rule a repeat sendTemplate call applies.
// Under GATE_REFERRAL_CREDIT_NOTICES, also sends the member's free Waves app
// alert alongside their credit email and the referred friend's 9:00 AM ET
// credit email + Waves app alert.
async function sendDueReferralRewardEmails({ now = new Date() } = {}) {
  const { shouldRetryExistingMessage } = require('./email-template-library');
  const credits = await recentRewardCreditsQuery(db, now);
  const immediate = await recentImmediateRewardsQuery(db, now);
  const due = [
    ...credits.map((row) => ({ row, at: row.credited_at, dollars: rewardCreditEmailDollars(row), destination: 'account_credit' }))
      // A member who was paid nothing (the yearly limit) has no credit to announce.
      .filter(({ dollars }) => dollars > 0),
    ...immediate.map((row) => ({ row, at: row.converted_at, dollars: Number(row.referrer_reward_amount), destination: 'referral_balance' })),
  ];
  const noticesOn = referralCreditNoticesLive();
  let attempted = 0;
  let memberPushes = 0;
  for (const { row, at, dollars, destination } of due) {
    if (nextRewardEmailAt(at) > now) continue;
    if (noticesOn && destination === 'account_credit') {
      if (await sendMemberCreditPush(row, dollars)) memberPushes += 1;
    }
    const earlier = await db('email_messages')
      .where({ idempotency_key: `referral.reward_earned:${row.id}` })
      .first('status');
    if (earlier && !shouldRetryExistingMessage(earlier)) continue;
    const promoter = await db('referral_promoters').where({ id: row.promoter_id }).first();
    if (!promoter) continue;
    // A member who turned email off gets none; a promoter who is not a customer has no such setting.
    const memberId = row.referrer_customer_id || promoter.customer_id;
    if (memberId && !(await customerEmailEnabled(memberId))) continue;
    // Best-effort, as before: sendRewardEarnedEmail logs a send error, and the
    // next run tries again while the credit is inside the lookback.
    await sendRewardEarnedEmail(promoter, row, dollars, destination);
    attempted += 1;
  }
  if (!noticesOn) return { credits: credits.length, immediate: immediate.length, attempted };
  const referee = await sendDueRefereeCreditNotices(now, shouldRetryExistingMessage);
  return { credits: credits.length, immediate: immediate.length, attempted, memberPushes, ...referee };
}

// ---------------------------------------------------------------------------
// 3. convertReferral
// ---------------------------------------------------------------------------
function referralError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

// The settings convertReferral runs on. Gate off: getSettings(), as before. GATE_REFERRAL_STEP2: Step 2 governs the
// member's reward, so conversion is deferred to the friend's first paid service whatever require_service_completion says
// (the immediate promoter-balance payout would skip the yearly cap; creditReferralOnFirstService never selects an
// already-earned referral), and the amount staged on the promoter's pending earnings is the Step 2 standard member
// credit (the settlement moves total earned by actual minus staged, so a capped credit shows truly). Under the gate
// the live row is required before anything is staged or paid (milestone bonuses included): getSettings() would stand
// in defaults for a failed read.
async function conversionSettings(conn) {
  if (!isEnabled('referralStep2')) return getSettings();
  const live = await liveSettingsOrThrow(conn || db);
  // `stagedMark`: written on the referral so its settlement takes the Step 2 bookkeeping even if the gate has been
  // switched off by then; the settlement replaces it with the final reason. thank_you_note_due_at: the member is
  // owed a handwritten thank-you note for this conversion (referral-thank-you-notes.js). It is written here and
  // nowhere else, so the note follows the conversion under the gate and never the settlement.
  return {
    ...live, require_service_completion: true, referrer_reward_cents: step2.step2Settings(live).step2_referrer_reward_cents,
    stagedMark: { referrer_reward_reason: 'staged', thank_you_note_due_at: new Date() },
  };
}

// A reward has been staged/credited for this referral iff conversion already
// ran against it — regardless of what `status` says now.
const STAGED_REWARD_STATUSES = ['pending_service', 'earned', 'paid', 'superseded'];
const CONVERTIBLE_STATUSES = ['pending', 'contacted', 'sms_failed', 'estimated'];
function referralRewardAlreadyStaged(referral) {
  return Boolean(referral.converted_at)
    || Boolean(referral.first_service_completed)
    || STAGED_REWARD_STATUSES.includes(referral.referrer_reward_status);
}

// deferredOnly (the new-referral bell's Confirm, referral-inbound-bell.js): this conversion may neither send
// nor pay anything now. It is refused inside the money-critical section below, under the promoter row lock,
// when the program pays rewards at once or the conversion earns a milestone (a bonus and a text). `trx`: run
// that section on the caller's transaction (only with deferredOnly, so no post-commit leg can run before the
// caller commits), so a refusal also undoes what the caller wrote.
async function convertReferral(referralId, { customerId, tier, monthlyValue, trx: callerTrx = null, deferredOnly = false } = {}) {
  if (callerTrx && !deferredOnly) throw new Error('convertReferral joins a caller transaction only when deferredOnly');
  const settings = await conversionSettings(callerTrx);

  // Calculate reward (base + tier bonus)
  let rewardCents = settings.referrer_reward_cents;
  if (tier) {
    const tierKey = `bonus_${tier.toLowerCase()}_cents`;
    if (settings[tierKey]) rewardCents += settings[tierKey];
  }
  const rewardDollars = rewardCents / 100;

  // Money-critical section. Lock the referral row and only credit when it is still in a
  // pre-conversion state, so a double-click / retry that hits convert twice can no longer
  // credit the promoter balance twice. The referral flip + balance increment commit together.
  const convert = async (trx) => {
    const referral = await trx('referrals').where({ id: referralId }).forUpdate().first();
    if (!referral) throw new Error('Referral not found');

    // Hard guard, independent of `status`: once a reward has been staged or
    // credited for this referral (converted_at set, reward status past
    // 'pending', or first service already credited) it can NEVER convert again —
    // even if the status column was later moved back to a convertible value.
    // A second conversion would increment the promoter balance a second time.
    if (referralRewardAlreadyStaged(referral)) {
      throw referralError(409, 'ALREADY_CONVERTED', 'Referral was already converted; refusing to credit the promoter again');
    }

    // Idempotency guard: anything already converted/rejected/lost is a no-op (no re-credit).
    if (!CONVERTIBLE_STATUSES.includes(referral.status)) {
      return { referral, alreadyConverted: true };
    }

    if (deferredOnly) {
      if (!settings.require_service_completion) {
        throw referralError(409, 'REWARD_NOT_DEFERRED', 'Referral rewards are paid at once now. Confirm it in Referrals → Queue.');
      }
      const promoter = referral.promoter_id
        ? await trx('referral_promoters').where({ id: referral.promoter_id }).forUpdate().first('total_referrals_converted', 'milestone_level')
        : null;
      if (promoter && milestoneLevelEarned(Number(promoter.total_referrals_converted || 0) + 1, promoter.milestone_level)) {
        throw referralError(409, 'MILESTONE_DUE', 'This referral earns a milestone bonus. Confirm it in Referrals → Queue.');
      }
    }

    const updates = {
      status: 'signed_up',
      converted_at: new Date(),
      referrer_reward_amount: rewardDollars,
      converted_tier: tier || null,
      converted_monthly_value: monthlyValue || null,
      referrer_reward_status: settings.require_service_completion ? 'pending_service' : 'earned',
      ...settings.stagedMark,
      updated_at: new Date(),
    };
    await trx('referrals').where({ id: referralId }).update(updates);

    let milestoneAward = null;
    if (referral.promoter_id) {
      const promoterUpdates = { total_referrals_converted: 1 };
      if (settings.require_service_completion) {
        // Goes to pending earnings until first service
        await trx('referral_promoters').where({ id: referral.promoter_id })
          .increment({ ...promoterUpdates, pending_earnings_cents: rewardCents, total_earned_cents: rewardCents });
      } else {
        // Credit immediately
        await trx('referral_promoters').where({ id: referral.promoter_id })
          .increment({ ...promoterUpdates, available_balance_cents: rewardCents, total_earned_cents: rewardCents, referral_balance_cents: rewardCents });
      }
      // Award any milestone bonus inside the SAME transaction, serialized by the
      // promoter row lock — atomic with the conversion, so it can't be double-paid
      // by a concurrent conversion and can't be skipped by a post-commit retry.
      milestoneAward = await applyMilestone(trx, referral.promoter_id, settings);
    }

    return { referral, alreadyConverted: false, milestoneAward };
  };
  const outcome = callerTrx ? await convert(callerTrx) : await db.transaction(convert);

  if (outcome.alreadyConverted) {
    logger.info(`[ReferralEngine] Referral ${referralId} already converted (status=${outcome.referral.status}); skipping re-credit.`);
    return {
      referralId,
      alreadyConverted: true,
      status: outcome.referral.status,
      rewardCents: 0,
      rewardDollars: 0,
      tier,
      requiresServiceCompletion: settings.require_service_completion,
    };
  }

  const referral = outcome.referral;

  // Post-commit side effects — NON money-critical (the milestone award already
  // committed in the transaction above). Wrapped so a transient failure here can't
  // bubble a 500: on retry the admin would hit the alreadyConverted no-op. The
  // reward email is the one leg sent later if it never went out here
  // (sendDueReferralRewardEmails); the texts stay best-effort.
  //
  // Reward SMS routing depends on WHEN the reward is earned:
  //  - require_service_completion ON  → deferred: the real money is issued when
  //    the referee completes their first recurring service
  //    (creditReferralOnFirstService), and the referrer's thank-you email follows
  //    at the next 9:00 AM ET (sendDueReferralRewardEmails). No reward text.
  //  - require_service_completion OFF → immediate: the promoter was already
  //    credited in the transaction above and never reaches that helper, so the
  //    reward SMS must be sent here or the immediate-earned referrer is paid silently.
  if (referral.promoter_id && (outcome.milestoneAward || !settings.require_service_completion)) {
    try {
      const promoter = await db('referral_promoters').where({ id: referral.promoter_id }).first();
      if (promoter) {
        if (!settings.require_service_completion && promoter.customer_phone) {
          // Own try: the reward is already committed — an SMS render/send
          // failure must not jump to the outer catch and skip the email leg.
          try {
            const rewardSms = await renderReferralSms('referral_reward', {
              referrer_name: promoter.first_name,
              referee_name: referral.referee_name || referral.referral_first_name || 'your friend',
              reward_amount: `${step2.formatDollars(rewardDollars)}`,
            }, settings.reward_sms_template, {
              workflow: 'referral_reward',
              entity_type: 'referral',
              entity_id: referral.id,
            });
            await sendSMS(promoter.customer_phone, rewardSms, {
              customerId: promoter.customer_id,
              messageType: 'referral_reward',
              referralId: referral.id,
              promoterId: promoter.id,
              entryPoint: 'referral_engine_convert',
            });
          } catch (smsErr) {
            logger.warn(`[ReferralEngine] reward SMS leg failed for referral ${referral.id}: ${smsErr.message}`);
          }
        }
        if (!settings.require_service_completion) {
          // Email leg mirrors the immediate-earned SMS above — but sends
          // even when the promoter has no usable phone. Own try: an SMS
          // render/send failure above must not swallow the reward email
          // (the reward is already committed at this point).
          try {
            await sendRewardEarnedEmail(promoter, referral, rewardDollars);
          } catch (emailErr) {
            logger.warn(`[ReferralEngine] reward email leg failed for referral ${referral.id}: ${emailErr.message}`);
          }
        }
        if (outcome.milestoneAward) {
          await sendMilestoneSms(promoter, outcome.milestoneAward, settings);
        }
      }
    } catch (sideErr) {
      logger.warn(`[ReferralEngine] convert post-commit notify failed for referral ${referral.id}: ${sideErr.message}`);
    }
  }

  // Mark lead as converted if lead_id exists (best-effort; idempotent).
  if (referral.lead_id) {
    try {
      const leadAttribution = require('./lead-attribution');
      await leadAttribution.markConverted(referral.lead_id, {
        customerId,
        monthlyValue,
        waveguardTier: tier,
      });
    } catch (err) {
      logger.warn(`[ReferralEngine] Lead conversion update failed: ${err.message}`);
    }
  }

  logger.info(`[ReferralEngine] Referral ${referralId} converted. Reward: $${rewardDollars}`);
  return { referralId, rewardCents, rewardDollars, tier, requiresServiceCompletion: settings.require_service_completion };
}

// Retire (mark 'superseded') every still-uncredited pending_service referral for
// a referee phone and unwind the promoter pending+earned cents staged at
// conversion — so a same-phone duplicate (referred by another promoter) can never
// pay a second time and never leaves stale pending/earned on its promoter. Used
// both when a referral earns (excludeId = the winner) and when the referee
// already earned earlier and a duplicate converted late (no excludeId). Idempotent.
async function supersedeAndUnwindSiblings(trx, { matchesPhone, excludeId = null }) {
  let q = trx('referrals')
    .where('status', 'signed_up')
    .where('first_service_completed', false)
    .where('referrer_reward_status', 'pending_service')
    .where(matchesPhone);
  if (excludeId) q = q.whereNot('id', excludeId);
  // forUpdate: serialize concurrent cleanup runs for the same phone so a second
  // run blocks, then re-evaluates the pending_service predicate (now false for
  // rows this run superseded) and can't drain the same promoter cents twice.
  const siblings = await q.forUpdate().select('id', 'promoter_id', 'referrer_reward_amount');
  if (!siblings.length) return;
  await supersedeAndUnwindRows(trx, siblings);
}

// Mark the given pending_service referral rows 'superseded' and drain the
// promoter cents staged for them at conversion. Shared by the same-phone
// sibling sweep above and the admin reject path (updateReferralStatus).
async function supersedeAndUnwindRows(trx, siblings, extraUpdates = {}) {
  await trx('referrals')
    .whereIn('id', siblings.map((s) => s.id))
    .update({
      first_service_completed: true,
      referrer_reward_status: 'superseded',
      updated_at: new Date(),
      ...extraUpdates,
    });

  // Each sibling's promoter had pending_earnings_cents AND total_earned_cents
  // staged at conversion (convertReferral, require_service_completion path). A
  // superseded reward can never pay, so unwind BOTH. submitReferral dedupes per
  // promoter, so siblings have distinct promoters; group defensively anyway.
  const drainByPromoter = new Map();
  for (const s of siblings) {
    if (!s.promoter_id) continue;
    const cents = Math.round((Number(s.referrer_reward_amount) || 0) * 100);
    if (cents <= 0) continue;
    drainByPromoter.set(s.promoter_id, (drainByPromoter.get(s.promoter_id) || 0) + cents);
  }
  for (const [promoterId, cents] of drainByPromoter) {
    await trx('referral_promoters').where({ id: promoterId }).update({
      pending_earnings_cents: db.raw('GREATEST(pending_earnings_cents - ?, 0)', [cents]),
      total_earned_cents: db.raw('GREATEST(total_earned_cents - ?, 0)', [cents]),
      updated_at: new Date(),
    });
  }
}

// ---------------------------------------------------------------------------
// 4a. updateReferralStatus — admin status change, fail closed
// ---------------------------------------------------------------------------
// Only a fixed set of admin targets is accepted, and a referral that already
// has a reward staged/credited can never be moved back to a convertible status
// (that would let /convert credit the promoter a second time). The ONE
// transition allowed out of that state is rejecting a signed_up referral whose
// reward is still pending_service: its staged promoter cents are unwound via
// the supersede machinery in the same transaction. Anything already earned/paid
// stays locked (409) — unwinding a paid balance could overdraw.
const ADMIN_STATUS_TARGETS = ['contacted', 'estimated', 'rejected', 'lost'];

// Reverse the promoter-side effects convertReferral applied for ONE conversion
// that is now being rejected. The total_referrals_converted increment is safely
// reversible (GREATEST floor). The milestone bonus is NOT: it was paid straight
// into the payable balance from a mutable settings value and may already have
// been paid out, so reversing it here would mean guessing the original amount
// and silently forgiving paid money. When the promoter's current milestone
// level was minted exactly at this conversion's count, we therefore REFUSE the
// rejection (409 MILESTONE_LOCKED, fail closed) — the milestone bonus has to be
// handled deliberately by the owner, never auto-unwound. A milestone earned by
// EARLIER conversions (count past its threshold) does not block. Caller must
// run this inside the same transaction as the referral unwind; the promoter
// row is locked here so the check and the decrement are atomic.
const MILESTONE_THRESHOLDS = { advocate: 3, ambassador: 5, champion: 10 };
async function unwindConversionPromoterEffects(trx, promoterId) {
  if (!promoterId) return;
  const promoter = await trx('referral_promoters').where({ id: promoterId }).forUpdate().first();
  if (!promoter) return;

  const converted = Number(promoter.total_referrals_converted) || 0;
  if (MILESTONE_THRESHOLDS[promoter.milestone_level] === converted) {
    throw referralError(409, 'MILESTONE_LOCKED',
      'Rejecting this referral would unwind the conversion that earned the promoter\'s '
      + `'${promoter.milestone_level}' milestone bonus; that bonus may already be paid out. `
      + 'Resolve the milestone manually before rejecting.');
  }

  await trx('referral_promoters').where({ id: promoterId }).update({
    total_referrals_converted: db.raw('GREATEST(total_referrals_converted - 1, 0)'),
    updated_at: new Date(),
  });
}

async function updateReferralStatus(referralId, { status, adminNotes, lostReason } = {}) {
  if (!ADMIN_STATUS_TARGETS.includes(status)) {
    throw referralError(400, 'INVALID_STATUS', `Status must be one of: ${ADMIN_STATUS_TARGETS.join(', ')}`);
  }
  return db.transaction(async (trx) => {
    const referral = await trx('referrals').where({ id: referralId }).forUpdate().first();
    if (!referral) throw referralError(404, 'NOT_FOUND', 'Referral not found');

    const upd = { status, updated_at: new Date() };
    if (adminNotes) upd.admin_notes = adminNotes;
    if (status === 'rejected' || lostReason) upd.lost_reason = lostReason || 'Rejected by admin';

    if (referralRewardAlreadyStaged(referral) || !CONVERTIBLE_STATUSES.includes(referral.status)) {
      const rejectableSignup = status === 'rejected'
        && referral.status === 'signed_up'
        && referral.referrer_reward_status === 'pending_service'
        && !referral.first_service_completed;
      if (!rejectableSignup) {
        throw referralError(409, 'REFERRAL_LOCKED', `Referral in status '${referral.status}' cannot be changed to '${status}'`);
      }
      // Promoter-effects check runs FIRST: it can refuse (MILESTONE_LOCKED) and
      // must do so before any referral-row write, though the transaction would
      // roll both back either way.
      await unwindConversionPromoterEffects(trx, referral.promoter_id);
      // first_service_completed stays FALSE (override the helper's default):
      // that flag is the phone-wide "this referee already earned a reward"
      // witness in creditReferralOnFirstService. A rejected duplicate earned
      // nothing — stamping it would permanently disqualify the legitimate
      // sibling referral for the same phone. The rejected row is still inert
      // everywhere: status 'rejected' + reward status 'superseded' exclude it
      // from the credit candidate query, the sibling sweep, and reconversion.
      await supersedeAndUnwindRows(trx, [referral], { ...upd, first_service_completed: false });
      return { referralId, status, unwound: true };
    }

    await trx('referrals').where({ id: referralId }).update(upd);
    return { referralId, status, unwound: false };
  });
}

// The member's reward as the dashboards show it: the amount a settled Step 2 referral actually paid
// (referrer_credit_cents, $0 at the yearly cap included), else the amount staged at conversion.
function referralRewardAmount(r) {
  if (r.referrer_credit_cents !== null && r.referrer_credit_cents !== undefined) return Number(r.referrer_credit_cents) / 100;
  return parseFloat(r.referrer_reward_amount || r.credit_amount || 0);
}

// ---------------------------------------------------------------------------
// 4b. creditReferralOnFirstService — issue the real $25-each account credits
// ---------------------------------------------------------------------------
// Called from the service-completion flow. When a referred customer who signed
// up for a RECURRING plan completes their first service, BOTH the referrer and
// the referee get a $25 account credit via the customer-credit ledger (the real
// reward — the promoter balance / payout columns are tracking only). A one-time
// service never qualifies. Idempotent: the referral's first_service_completed
// flag is the single-use guard, re-checked under a row lock.
// Sends nothing: the referrer's thank-you is one email at the next 9:00 AM ET
// (sendDueReferralRewardEmails, owner 2026-10-29 "we just do the email moving
// forward"), on every path that posts the credit, the quiet issued-invoice
// closeout and the office's late confirm included. No reward text.
async function creditReferralOnFirstService({ customerId, serviceId }) {
  if (!customerId || !serviceId) return null;

  const customer = await db('customers').where({ id: customerId }).first('id', 'phone', 'first_name');
  if (!customer || !customer.phone) return null;

  // Qualify on the EXACT visit that just completed — not customer-level
  // membership. The reward is for completing a *recurring* service, so a
  // one-time visit (or a customer who merely also holds a recurring plan) must
  // never earn it or burn the single-use guard. Callers only invoke this for a
  // genuinely performed completion (not an inspection/decline/incomplete), so
  // here we only need to confirm THIS visit belongs to the customer + recurs.
  const visit = await db('scheduled_services')
    .where({ id: serviceId, customer_id: customerId })
    .first('id', 'is_recurring', 'recurring_pattern');
  if (!visit || !(visit.is_recurring || visit.recurring_pattern)) return null;

  const normalizedPhone = normalizePhone(customer.phone);
  // Phone predicate reused for the guard, the match, and the dedupe sweep. By
  // digits too, not exact text only: an older referral can keep a domestic
  // spelling ('(941) 555-1234') after the customer's phone became E.164 (same
  // rule as findHouseholdPromoter). One predicate for all three keeps the
  // once-only guard and the sibling sweep as wide as the match.
  const phoneVariants = phoneMatchDigits(normalizedPhone || customer.phone);
  const matchesPhone = function () {
    this.where('referee_phone', customer.phone).orWhere('referee_phone', normalizedPhone);
    if (phoneVariants.length) {
      this.orWhereRaw(`${PHONE_DIGITS_SQL('referee_phone')} IN (${phoneVariants.map(() => '?').join(', ')})`, phoneVariants);
    }
  };

  // Reward at most once per referee phone, EVER. submitReferral dedupes only per
  // promoter, so one referee can carry several referrals. The sibling sweep below
  // only retires duplicates that are already 'signed_up'/'pending_service' at the
  // moment of the first credit — a duplicate still in an earlier state (pending/
  // contacted) survives, can convert later, and would otherwise match + pay a
  // second referee/referrer credit on a subsequent recurring visit. Once ANY
  // referral for this phone has earned its first-service reward, refuse.
  const alreadyRewarded = await db('referrals')
    .where('first_service_completed', true)
    .where(matchesPhone)
    .first('id');
  if (alreadyRewarded) {
    // A duplicate for this phone may have converted AFTER the first credit (so the
    // sibling sweep below didn't catch it). Retire + unwind it now instead of
    // leaving it stuck as pending_service with stale promoter pending/earned.
    await db.transaction((trx) => supersedeAndUnwindSiblings(trx, { matchesPhone }));
    return null;
  }

  // Map the completing customer back to the referral that brought them in (by
  // phone — the referee's customer_id is not persisted on the referral row).
  // Only referrals still awaiting service completion ('pending_service') qualify:
  // immediately-earned referrals (require_service_completion=off) were already
  // paid to the promoter balance at conversion and must not double-pay here.
  const candidate = await db('referrals')
    .where('status', 'signed_up')
    .where('first_service_completed', false)
    .where('referrer_reward_status', 'pending_service')
    .where(matchesPhone)
    .orderBy('created_at', 'asc')
    .first('id');
  if (!candidate) return null;

  const settings = await getSettings();
  const refereeCents = Number(settings.referee_discount_cents) || 0;
  const refereeDollars = round2(refereeCents / 100);
  // GATE_REFERRAL_STEP2: the member is paid at the same moment and call site as the live program today, the friend's
  // first performed recurring plan visit (the caller contract already excludes an inspection, a decline and an
  // incomplete visit); only the amount changes ($25, nothing at the yearly cap). Payment settlement is
  // deliberately not checked: an account credit has no cash value and only reduces the member's own invoices, and
  // detecting settlement across ACH, prepay, dues, packet and payer-billed lanes is out of scope.
  const step2On = isEnabled('referralStep2');

  const outcome = await db.transaction(async (trx) => {
    // Re-read under lock; these guards are the single-use protection.
    const referral = await trx('referrals').where({ id: candidate.id }).forUpdate().first();
    if (!referral
      || referral.first_service_completed
      || referral.status !== 'signed_up'
      || referral.referrer_reward_status !== 'pending_service') {
      return { skipped: true };
    }
    const { memberCredit, step2Row, referrerDollars, referrerCents, postedCents, refereeDollarsNow } = await settlementAmounts(trx, {
      referral, step2On, settings, refereeDollars,
    });

    // Referee — the customer who just completed their first recurring service.
    if (refereeDollarsNow > 0) {
      await postCreditMovement({
        customerId,
        delta: refereeDollarsNow,
        source: 'referral',
        referralId: referral.id,
        note: 'Referral welcome credit — first recurring service completed',
        createdBy: 'referral_engine',
      }, trx);
    }

    // Referrer — the customer whose share link brought them in.
    if (referrerDollars > 0 && referral.referrer_customer_id) {
      await postCreditMovement({
        customerId: referral.referrer_customer_id,
        delta: referrerDollars,
        source: 'referral',
        referralId: referral.id,
        note: `Referral reward — ${customer.first_name || 'your referral'} completed their first service`,
        createdBy: 'referral_engine',
      }, trx);
    }

    // Mark the matched referral rewarded (single-use) + legacy credited flags.
    await trx('referrals').where({ id: referral.id }).update({
      first_service_completed: true,
      referrer_reward_status: 'earned',
      referee_credited: true,
      referrer_credited: !memberCredit || memberCredit.dollars > 0,
      ...(step2Row ? {
        referrer_credit_cents: postedCents,
        referrer_reward_reason: memberCredit ? memberCredit.reason : 'standard',
        // The friend's customer row, for the finance views (no phone matching).
        referee_customer_id: customerId,
      } : {}),
      status: 'credited',
      updated_at: new Date(),
    });

    // De-dupe: a referee phone can carry multiple signed_up/pending_service
    // referrals (submitReferral only dedupes per promoter). Reward exactly once —
    // retire the other uncredited pending_service referrals for this phone (and
    // unwind their promoters' staged pending/earned) so a later completion can't
    // pay the referee or a second referrer again. Scoped to pending_service so an
    // immediately-earned referral (already paid at conversion) is never clobbered.
    await supersedeAndUnwindSiblings(trx, { matchesPhone, excludeId: referral.id });

    // Promoter bookkeeping: drain the exact pending amount staged at conversion. The member's real credit can differ
    // from the amount staged ($0 at the cap, or a different rule after a gate flip), so total earned moves
    // by the difference and the promoter dashboard shows what was truly earned.
    if (referral.promoter_id) {
      // Posted minus staged for a Step 2 row (see step2Row); a legacy row adjusts by nothing, as before.
      const earnedAdjust = step2Row ? postedCents - referrerCents : 0;
      await trx('referral_promoters').where({ id: referral.promoter_id }).update({
        pending_earnings_cents: db.raw('GREATEST(pending_earnings_cents - ?, 0)', [referrerCents]),
        ...(earnedAdjust ? { total_earned_cents: db.raw('GREATEST(total_earned_cents + ?, 0)', [earnedAdjust]) } : {}),
        updated_at: new Date(),
      });
    }

    return { skipped: false, referral, referrerDollars, memberCredit, refereeDollars: refereeDollarsNow };
  });

  if (outcome.skipped) return null;

  logger.info(`[ReferralEngine] First recurring service for customer ${customerId} → credited referral ${outcome.referral.id}: referrer $${outcome.referrerDollars}, referee $${outcome.refereeDollars}`);
  return {
    referralId: outcome.referral.id,
    referrerDollars: outcome.referrerDollars,
    refereeDollars: outcome.refereeDollars,
    ...(outcome.memberCredit ? { referrerReason: outcome.memberCredit.reason } : {}),
  };
}

// What one settlement pays, decided once (inside the settlement transaction, the referral row locked).
// GATE_REFERRAL_STEP2: the money rules (amount, yearly limit, the friend's credit) come from the live row read INSIDE
// this transaction, never from getSettings(), whose defaults stand in for a failed read. That holds for a referral
// staged under Step 2 (marked 'staged') after the gate has been switched off too. A read that fails or finds no row
// ends the transaction here: nothing posts and no guard is consumed, so the referral stays pending for the next
// completion. An unmarked referral with the gate off keeps getSettings(), as before (its legacy path, adjusted by
// nothing). `step2Row`: the Step 2 bookkeeping applies (amount posted and reason recorded, total earned reconciled).
// Real account credit = the FLAT reward; WaveGuard tier bonuses live only in the promoter ledger and never inflate it.
// The pending DRAIN uses the exact amount staged at conversion (base + any tier bonus, FROZEN on the referral).
async function settlementAmounts(trx, { referral, step2On, settings, refereeDollars }) {
  const step2Row = step2On || referral.referrer_reward_reason === 'staged';
  const rules = step2Row ? await liveSettingsOrThrow(trx) : settings;
  const memberCredit = step2On ? await step2MemberCredit(trx, { referral, settings: rules }) : null;
  const referrerDollars = memberCredit ? memberCredit.dollars : round2((Number(rules.referrer_reward_cents) / 100) || 0);
  const frozenStaked = Number(referral.referrer_reward_amount);
  return {
    memberCredit,
    step2Row,
    referrerDollars,
    referrerCents: Math.round((Number.isFinite(frozenStaked) ? frozenStaked : referrerDollars) * 100),
    postedCents: referral.referrer_customer_id ? Math.round(referrerDollars * 100) : 0,
    refereeDollarsNow: step2Row ? round2((Number(rules.referee_discount_cents) || 0) / 100) : refereeDollars,
  };
}

// The live settings row, read on `conn` (the posting transaction), or an error: the Step 2 money path never runs on
// the defaults getSettings() falls back to.
async function liveSettingsOrThrow(conn) {
  const row = await getLiveSettings(conn);
  if (!row) throw referralError(503, 'SETTINGS_UNAVAILABLE', 'Referral program settings could not be read; nothing was credited');
  return row;
}

// What staff are told before confirming a referral, under the gate: the rule from the live settings and whether the
// member is at the yearly limit (null when the settings cannot be read; the prompts then say credits follow the
// program settings). referral-inbound attaches it to each Queue card.
// The customer a confirm for `memberId` would pay: the referral's referrer_customer_id is the promoter's customer, and a
// household's profiles share one promoter (resolvePromoter hands back the owner's), so a secondary profile's confirm
// pays the household promoter's customer. Read-only mirror of that rule: the member's own promoter, else the
// household's, else the member (who would be enrolled).
async function creditedMemberFor(conn, memberId) {
  const own = await conn('referral_promoters').where({ customer_id: memberId }).first('customer_id');
  if (own) return own.customer_id;
  const household = await findHouseholdPromoter(memberId, conn);
  return household?.customer_id || memberId;
}

async function step2TermsFor(conn, memberId) {
  const live = await getLiveSettings(conn);
  if (!live) return null;
  const atCap = memberId ? step2.capReached(await memberCreditsThisYear(conn, await creditedMemberFor(conn, memberId)), live) : false;
  return { ...step2.ruleTerms(live, atCap), forCustomerId: memberId ? String(memberId) : null };
}

// What the referrals that became customers cost in credits, both sides, the ones still waiting included. Waiting for the first
// service: the reward the member was promised and the friend credit in the settings. Settled: every credit posted for the
// referral, whichever customer holds it now (a merge can put both on one). Nothing posted (paid at conversion, when the friend
// gets no credit, or settled at $0): the member's amount alone. The same referrals as the "converted" count.
async function convertedReferralCost(conn) {
  const { referee_discount_cents: friendCents } = await getSettings();
  const row = await conn('referrals as r')
    .whereIn('r.status', ['signed_up', 'credited'])
    .whereRaw("r.referrer_reward_status IS DISTINCT FROM 'superseded'")
    .select(conn.raw(`COALESCE(SUM(CASE WHEN r.referrer_reward_status = 'pending_service' THEN COALESCE(r.referrer_reward_amount, 0) + ?::numeric
      ELSE COALESCE((SELECT SUM(l.delta) FROM customer_credit_ledger l WHERE l.referral_id = r.id AND l.source = 'referral' AND l.delta > 0),
        r.referrer_credit_cents / 100.0, r.referrer_reward_amount, 0) END), 0) as cost`, [(Number(friendCents) || 0) / 100]))
    .first();
  return round2(row.cost);
}

// What a set of referred customers cost in referral credits: the posted amounts for a settled Step 2 referral (the
// member's referrer_credit_cents plus the credit the friend actually got), the flat `perConversionDollars` for any
// other (legacy, or still waiting). Gate off: the flat amount for all, as before. Returns dollars.
async function referralAcquisitionCost(conn, customerIds, perConversionDollars) {
  const flat = customerIds.length * perConversionDollars;
  if (!customerIds.length) return flat;
  // The friend is found from the credit the settlement itself posted to them: a referral-sourced ledger row that
  // names the referral (referral_id) on a customer other than its referrer. No phone matching, so formatting and
  // shared household phones cannot misattribute a referral. A settled referral whose friend credit was $0 posted no
  // such row and is not found, so it keeps the flat amount. The member's side is the referral's own
  // referrer_credit_cents. Recorded amounts count whatever the gate says now (a Step 2 settlement stays what it was).
  // The friend's customer row on the referral (referee_customer_id, stamped at the Step 2 settlement) comes first; it
  // needs no friend credit row, so a $0 friend credit costs the member amount alone. The friend's ledger row is the
  // fallback for a referral settled before that column.
  const referrals = new Map();
  const settledFor = async (column) => conn('referrals as r')
    .whereIn(`r.${column}`, customerIds)
    .whereNotNull('r.referrer_credit_cents')
    .select('r.id', `r.${column} as customer_id`, 'r.referrer_credit_cents', 'r.referrer_customer_id');
  const merged = [];
  for (const row of await settledFor('referee_customer_id')) {
    referrals.set(row.id, { customerId: row.customer_id, member: Number(row.referrer_credit_cents) / 100, friend: 0 });
    // The friend's and the member's profiles were merged (the dedupe repoints both customer ids and both ledger rows
    // to the survivor): the friend's current customer is the member's, so no ledger row can be told apart by customer.
    if (row.referrer_customer_id && row.referrer_customer_id === row.customer_id) merged.push(row.id);
  }
  if (merged.length) {
    // The combined ledger for that referral (the member's credit and the friend's together) is what it cost.
    const combined = await conn('customer_credit_ledger').whereIn('referral_id', merged)
      .where('source', 'referral').where('delta', '>', 0).groupBy('referral_id').select('referral_id').sum({ total: 'delta' });
    for (const row of combined) {
      const entry = referrals.get(row.referral_id);
      entry.member = 0;
      entry.friend = Number(row.total);
    }
  }
  const linked = await conn('customer_credit_ledger as l')
    .join('referrals as r', 'r.id', 'l.referral_id')
    .whereIn('l.customer_id', customerIds)
    .where('l.source', 'referral')
    .where('l.delta', '>', 0)
    .whereNotNull('r.referrer_credit_cents')
    .whereRaw('l.customer_id <> r.referrer_customer_id')
    .select('l.customer_id', 'r.id as referral_id', 'r.referrer_credit_cents', 'l.delta', 'r.referee_customer_id');
  for (const row of linked) {
    const entry = referrals.get(row.referral_id)
      || { customerId: row.customer_id, member: Number(row.referrer_credit_cents) / 100, friend: 0 };
    entry.friend += Number(row.delta);
    referrals.set(row.referral_id, entry);
  }
  if (!referrals.size) return flat;
  const actualByCustomer = new Map();
  for (const { customerId, member, friend } of referrals.values()) {
    actualByCustomer.set(customerId, (actualByCustomer.get(customerId) || 0) + member + friend);
  }
  let total = flat;
  for (const actual of actualByCustomer.values()) total += actual - perConversionDollars;
  return round2(total);
}

// How many member credits this member holds in the current America/New_York calendar year. The year is read from
// the DATABASE's transaction timestamp, the same clock that stamps the ledger row's created_at (its column default),
// not the application clock: a transaction that began before ET midnight on January 1 stamps its credit in the old
// year and must count the old year, whenever it gets its locks. Only the member's own credits count: a ledger row
// whose referral names the member as referrer, so a credit the member once got as a friend is not one of the ten.
async function memberCreditsThisYear(conn, memberId) {
  const { rows: [{ now }] } = await conn.raw('SELECT transaction_timestamp() AS now');
  const { start, end } = step2.etYearBounds(new Date(now));
  const earned = await conn('customer_credit_ledger as l')
    .join('referrals as r', 'r.id', 'l.referral_id')
    .where('l.customer_id', memberId)
    .where('l.source', 'referral')
    .where('l.delta', '>', 0)
    .whereRaw('r.referrer_customer_id = l.customer_id')
    // A referral counts once, and only when it paid the member: a Step 2 row's own referrer_credit_cents says so, so
    // after a customer merge (member and friend on one profile, both credits on one customer) a friend-only credit or
    // the friend's second ledger row cannot take a cap slot. A row with no such record is a flat-credit row: it counts.
    .where((q) => q.whereNull('r.referrer_credit_cents').orWhere('r.referrer_credit_cents', '>', 0))
    .where('l.created_at', '>=', start)
    .where('l.created_at', '<', end)
    .countDistinct({ n: 'r.id' })
    .first();
  return Number(earned?.n || 0);
}

// The Step 2 offer as the member's own referral screen will state it (PR 2 renders it; nothing customer-facing
// changes in this PR): the member's amount, the yearly limit and where the member stands.
async function step2OfferFor(conn, memberId, settings) {
  const s = step2.step2Settings(settings);
  // The count is for the customer the credit is paid to (a household shares its promoter's customer).
  // No member (the Automations preview page, which shows what a member gets): nothing earned yet, never at the limit.
  const creditsThisYear = memberId ? await memberCreditsThisYear(conn, await creditedMemberFor(conn, memberId)) : 0;
  const capReached = step2.capReached(creditsThisYear, settings);
  return {
    // The existing field: nothing is promised to a member at the yearly limit (a cached portal build reads this field
    // alone); the configured standard amount is exposed as standardReward.
    rewardPerReferral: capReached ? 0 : s.step2_referrer_reward_cents / 100,
    standardReward: s.step2_referrer_reward_cents / 100,
    annualCap: s.step2_annual_credit_cap,
    creditsThisYear,
    capReached,
  };
}

// The offer for a member-facing promise, from the LIVE settings row (never getSettings()' defaults): null when the row
// cannot be read, and the caller then promises nothing.
async function step2OfferStrict(conn, memberId) {
  try {
    const live = await getLiveSettings(conn);
    if (!live) return null;
    const offer = {
      ...(await step2OfferFor(conn, memberId, live)),
      // The friend's credit from the same live row, so an invitation states both amounts from one read.
      friendReward: (Number(live.referee_discount_cents) || 0) / 100,
    };
    // A paused program promises nothing, as the rest of the engine treats it: only an affirmative active value counts
    // (a cleared column is not active).
    return live.program_active
      ? offer
      : { ...offer, rewardPerReferral: 0, standardReward: 0, friendReward: 0, programPaused: true };
  } catch (err) {
    logger.warn(`[ReferralEngine] Step 2 offer unavailable: ${err.code || err.message}`);
    return null;
  }
}

// ONE decision for every member-facing referral promise (the invitation email, the referral_nudge enrollment and the
// nudge's delivery check), so the gate, the offer's availability and the amounts are read in one place.
//   gateOn     GATE_REFERRAL_STEP2 is on. Off, nothing here applies: { gateOn: false, skip: false, atLimit: false }, plus the
//              flat legacy amounts when the caller asks for them (legacyAmounts), exactly today's behavior.
//   skip       no promise can be made (the live settings row cannot be read, or the program is paused); `reason` says which
//   atLimit    the member holds the yearly limit: the member part of a promise is dropped (or the nudge is cancelled)
//   reason     set whenever the full promise is withheld (skip, or atLimit): the words for the log line
//   memberCents / refereeCents   the amounts, from the same live row
async function referralOfferDecision(conn, customerId, { legacyAmounts = false } = {}) {
  if (!isEnabled('referralStep2')) {
    if (!legacyAmounts) return { gateOn: false, skip: false, atLimit: false };
    const legacy = await getSettings();
    return { gateOn: false, skip: false, atLimit: false, memberCents: legacy.referrer_reward_cents, refereeCents: Number(legacy.referee_discount_cents || 0) };
  }
  const offer = await step2OfferStrict(conn, customerId);
  if (!offer || offer.programPaused) {
    return { gateOn: true, skip: true, atLimit: false, reason: offer ? 'program paused' : 'settings unavailable' };
  }
  return {
    gateOn: true, skip: false, atLimit: offer.capReached, ...(offer.capReached ? { reason: 'at the yearly limit' } : {}),
    memberCents: Math.round(offer.standardReward * 100), refereeCents: Math.round(offer.friendReward * 100),
  };
}

// Step 2's member credit for the friend's first performed recurring service, inside creditReferralOnFirstService's
// transaction with the referral row locked. { dollars, reason }: 'standard' (step2_referrer_reward_cents, $25) or
// 'cap_reached' (dollars 0: the member already has step2_annual_credit_cap credits this America/New_York calendar
// year). The member's customer row is locked first, so two friends' first services for one member count one after the
// other, and the credit posted next (postCreditMovement locks the same row) is inside that count for the next one.
async function step2MemberCredit(trx, { referral, settings }) {
  const memberId = referral.referrer_customer_id;
  if (!memberId) return { dollars: 0, reason: null };
  await trx('customers').where({ id: memberId }).forUpdate().first('id');

  if (step2.capReached(await memberCreditsThisYear(trx, memberId), settings)) return { dollars: 0, reason: 'cap_reached' };

  const { cents, reason } = step2.memberCredit(settings);
  return { dollars: round2(cents / 100), reason };
}

// ---------------------------------------------------------------------------
// 5. checkMilestones
// ---------------------------------------------------------------------------
// The milestone level a promoter with `converted` conversions has earned past
// `currentLevel`, or null. Pure: the one rule applyMilestone awards by, which
// the new-referral bell also reads so it never offers a Confirm that would
// award one (a bonus and a text at the tap; referral-inbound-bell.js).
const MILESTONE_BONUS_SETTING = { champion: 'milestone_10_bonus_cents', ambassador: 'milestone_5_bonus_cents', advocate: 'milestone_3_bonus_cents' };
function milestoneLevelEarned(converted, currentLevel) {
  const level = currentLevel || 'none';
  if (converted >= 10 && level !== 'champion') return 'champion';
  if (converted >= 5 && !['champion', 'ambassador'].includes(level)) return 'ambassador';
  if (converted >= 3 && !['champion', 'ambassador', 'advocate'].includes(level)) return 'advocate';
  return null;
}

// Award a milestone bonus inside an EXISTING transaction. Locks the promoter
// row with forUpdate() and re-reads the level under the lock, so concurrent
// conversions for the same promoter serialize and a threshold can't be crossed
// (and paid) twice. Money-critical — never run this outside a transaction.
// Returns the award { promoter, newLevel, bonusCents, converted } or null. No SMS.
async function applyMilestone(trx, promoterId, settings) {
  const promoter = await trx('referral_promoters').where({ id: promoterId }).forUpdate().first();
  if (!promoter) return null;

  const converted = promoter.total_referrals_converted;
  const newLevel = milestoneLevelEarned(converted, promoter.milestone_level);
  if (!newLevel) return null;
  const bonusCents = settings[MILESTONE_BONUS_SETTING[newLevel]];

  await trx('referral_promoters').where({ id: promoterId }).update({
    milestone_level: newLevel,
    milestone_earned_at: new Date(),
    available_balance_cents: trx.raw('available_balance_cents + ?', [bonusCents]),
    total_earned_cents: trx.raw('total_earned_cents + ?', [bonusCents]),
    referral_balance_cents: trx.raw('referral_balance_cents + ?', [bonusCents]),
    updated_at: new Date(),
  });

  return { promoter, newLevel, bonusCents, converted };
}

// Best-effort milestone SMS (post-commit; never throws into a caller).
async function sendMilestoneSms(promoter, award, settings) {
  const milestoneSms = await renderReferralSms('referral_milestone', {
    referrer_name: promoter.first_name,
    milestone_level: award.newLevel,
    count: String(award.converted),
    bonus_amount: 'a bonus reward',
  }, settings.milestone_sms_template, {
    workflow: 'referral_milestone',
    entity_type: 'referral_promoter',
    entity_id: promoter.id,
  });
  await sendSMS(promoter.customer_phone, milestoneSms, {
    customerId: promoter.customer_id,
    messageType: 'referral_milestone',
    promoterId: promoter.id,
    entryPoint: 'referral_engine_milestone',
  });
}

async function checkMilestones(promoterId) {
  const settings = await getSettings();
  const award = await db.transaction((trx) => applyMilestone(trx, promoterId, settings));
  if (!award) return null;

  try {
    await sendMilestoneSms(award.promoter, award, settings);
  } catch (smsErr) {
    logger.warn(`[ReferralEngine] milestone SMS failed for promoter ${promoterId}: ${smsErr.message}`);
  }

  logger.info(`[ReferralEngine] Promoter ${promoterId} reached ${award.newLevel} milestone. Bonus: $${(award.bonusCents / 100).toFixed(2)}`);
  return { promoterId, newLevel: award.newLevel, bonusCents: award.bonusCents };
}

// ---------------------------------------------------------------------------
// 6. getSettings
// ---------------------------------------------------------------------------
// Strict variant for surfaces that must FAIL CLOSED (the public report
// referral card): returns the LIVE settings row or null — never the
// defaults below, which advertise an active $25/$25 program that a failed
// lookup or an unconfigured environment cannot honor. Errors propagate to
// the caller's catch.
// conn: a caller holding a transaction passes it so this read rides that
// connection instead of acquiring a second one from the pool (GH codex P2 on
// #3710 — concurrent taps each holding a transaction could starve each other).
async function getLiveSettings(conn = db) {
  const row = await conn('referral_program_settings').where({ id: 1 }).first();
  return row ? { ...row, base_url: normalizeReferralBaseUrl(row.base_url) } : null;
}

// GATE_REFERRAL_STEP2: the friend's credit in cents that a line may state, from ONE live settings row the caller read
// (getLiveSettings). A text that also follows the program's state (the Waves Pest Insider's referral line) decides
// both from the same row, so the two cannot disagree. 0 = say nothing new: gate off, program paused, no amount, no row.
function step2FriendCreditCentsOf(live) {
  if (!isEnabled('referralStep2') || !live?.program_active) return 0;
  return Math.max(0, Math.trunc(Number(live.referee_discount_cents) || 0));
}

// GATE_REFERRAL_STEP2: the friend's credit in cents, from the live settings row only, for a line that must never state
// a code default (the invitation email). 0 = say nothing new: gate off, program paused, no amount, or the live row
// unreadable.
async function step2FriendCreditCents() {
  if (!isEnabled('referralStep2')) return 0;
  try {
    return step2FriendCreditCentsOf(await getLiveSettings());
  } catch {
    return 0;
  }
}

async function getSettings() {
  try {
    const row = await getLiveSettings();
    if (row) return row;
  } catch { /* table may not exist yet */ }

  // Defaults. referrer_reward_cents matches the agreed flat $25 (the prod row +
  // migration 20260529000006 are 2500); the historical 5000 seed would credit a
  // referrer $50 if this fallback were ever hit, so keep it symmetric at 2500.
  return {
    program_active: true,
    base_url: normalizeReferralBaseUrl(DEFAULT_REFERRAL_BASE_URL),
    referrer_reward_cents: 2500,
    referee_discount_cents: 2500,
    ...step2.STEP2_DEFAULTS,
    // Tier bonuses only ever inflated the promoter ledger, never the real
    // account credit (flat referrer reward); 0 since 20261120090000.
    bonus_silver_cents: 0,
    bonus_gold_cents: 0,
    bonus_platinum_cents: 0,
    milestone_3_bonus_cents: 2500,
    milestone_5_bonus_cents: 5000,
    milestone_10_bonus_cents: 10000,
    min_payout_cents: 1000,
    auto_credit_enabled: true,
    require_service_completion: true,
    max_referrals_per_month: 20,
    cooldown_days: 30,
    invite_sms_template: null,
    reward_sms_template: null,
    milestone_sms_template: null,
  };
}

// ---------------------------------------------------------------------------
// 7. updateSettings
// ---------------------------------------------------------------------------
const SETTING_BOOLEAN_KEYS = ['program_active', 'auto_credit_enabled', 'require_service_completion'];
const SETTING_TEMPLATE_KEYS = ['invite_sms_template', 'reward_sms_template', 'milestone_sms_template'];
const SETTING_COUNT_KEYS = ['max_referrals_per_month', 'cooldown_days', 'step2_annual_credit_cap'];

// Money and count settings feed promoter balances and fraud limits, so a
// negative, fractional or non-numeric value must never reach the table. No
// upper bound on purpose: that is a business decision. Every column is
// nullable and the form posts the whole row back, so a stored null passes
// through unchanged rather than blocking an unrelated save.
function validateSettingValue(key, value) {
  if (value === null) return null;
  if (key.endsWith('_cents') || SETTING_COUNT_KEYS.includes(key)) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    // The yearly credit limit is at least 1: a limit of 0 would pay no member anything.
    const min = key === 'step2_annual_credit_cap' ? 1 : 0;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min) {
      throw referralError(400, 'INVALID_SETTING', `${key} must be a whole number that is ${min} or more`);
    }
    return n;
  }
  if (SETTING_BOOLEAN_KEYS.includes(key)) {
    if (typeof value !== 'boolean') throw referralError(400, 'INVALID_SETTING', `${key} must be true or false`);
    return value;
  }
  if (SETTING_TEMPLATE_KEYS.includes(key)) {
    if (value !== null && typeof value !== 'string') throw referralError(400, 'INVALID_SETTING', `${key} must be text`);
    return value;
  }
  if (key === 'base_url' && typeof value !== 'string') {
    throw referralError(400, 'INVALID_SETTING', 'base_url must be text');
  }
  return value;
}

async function updateSettings(updates) {
  const allowed = [
    'program_active', 'base_url', 'referrer_reward_cents', 'referee_discount_cents',
    'bonus_silver_cents', 'bonus_gold_cents', 'bonus_platinum_cents',
    'milestone_3_bonus_cents', 'milestone_5_bonus_cents', 'milestone_10_bonus_cents',
    'min_payout_cents', 'auto_credit_enabled', 'require_service_completion',
    'max_referrals_per_month', 'cooldown_days',
    'step2_referrer_reward_cents', 'step2_annual_credit_cap',
    'invite_sms_template', 'reward_sms_template', 'milestone_sms_template',
  ];

  const filtered = {};
  for (const key of allowed) {
    if (updates[key] !== undefined) filtered[key] = validateSettingValue(key, updates[key]);
  }
  filtered.updated_at = new Date();

  await db('referral_program_settings').where({ id: 1 }).update(filtered);
  logger.info(`[ReferralEngine] Settings updated: ${Object.keys(filtered).join(', ')}`);
  return getSettings();
}

// ---------------------------------------------------------------------------
// 8. getPromoterStats
// ---------------------------------------------------------------------------
async function getPromoterStats(promoterId) {
  const promoter = await db('referral_promoters').where({ id: promoterId }).first();
  if (!promoter) throw new Error('Promoter not found');

  const referrals = await db('referrals')
    .where({ promoter_id: promoterId })
    .orderBy('created_at', 'desc');

  const clicks = await db('referral_clicks')
    .where({ promoter_id: promoterId })
    .count('* as total')
    .first();

  const thisMonth = new Date();
  thisMonth.setDate(1);
  thisMonth.setHours(0, 0, 0, 0);

  const monthlyReferrals = referrals.filter(r => new Date(r.created_at) >= thisMonth).length;
  const conversionRate = promoter.total_referrals_sent > 0
    ? Math.round((promoter.total_referrals_converted / promoter.total_referrals_sent) * 100)
    : 0;

  return {
    promoter,
    referrals: referrals.map(r => ({
      id: r.id,
      name: r.referee_name || `${r.referral_first_name || ''} ${r.referral_last_name || ''}`.trim(),
      status: r.status,
      rewardAmount: referralRewardAmount(r),
      rewardStatus: r.referrer_reward_status || (r.referrer_credited ? 'earned' : 'pending'),
      createdAt: r.created_at,
      convertedAt: r.converted_at,
    })),
    stats: {
      totalClicks: parseInt(clicks?.total || 0),
      totalReferrals: promoter.total_referrals_sent,
      totalConverted: promoter.total_referrals_converted,
      conversionRate,
      monthlyReferrals,
      totalEarned: promoter.total_earned_cents,
      availableBalance: promoter.available_balance_cents || 0,
      pendingEarnings: promoter.pending_earnings_cents || 0,
      totalPaidOut: promoter.total_paid_out_cents,
      milestoneLevel: promoter.milestone_level || 'none',
    },
  };
}

// ---------------------------------------------------------------------------
// 9. getProgramAnalytics
// ---------------------------------------------------------------------------
async function getProgramAnalytics(startDate, endDate) {
  const start = startDate || new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const end = endDate || new Date();

  const [promoterStats, referralStats, clickStats, payoutStats, topPromoters] = await Promise.all([
    db('referral_promoters')
      .select(
        db.raw("COUNT(*) as total"),
        db.raw("COUNT(*) FILTER (WHERE status = 'active') as active"),
      ).first(),
    db('referrals')
      .where('created_at', '>=', start)
      .where('created_at', '<=', end)
      .select(
        db.raw("COUNT(*) as total"),
        db.raw("COUNT(*) FILTER (WHERE status IN ('pending','contacted','estimated','sms_failed')) as pending"),
        db.raw("COUNT(*) FILTER (WHERE (status = 'signed_up' OR status = 'credited') AND referrer_reward_status IS DISTINCT FROM 'superseded') as converted"),
        db.raw("COUNT(*) FILTER (WHERE status = 'rejected' OR lost_reason IS NOT NULL) as lost"),
        db.raw("COALESCE(SUM(CASE WHEN status IN ('signed_up','credited') AND referrer_reward_status IS DISTINCT FROM 'superseded' THEN COALESCE(referrer_credit_cents / 100.0, referrer_reward_amount) ELSE 0 END), 0) as total_rewards_dollars"),
        db.raw("COALESCE(SUM(CASE WHEN status IN ('signed_up','credited') AND referrer_reward_status IS DISTINCT FROM 'superseded' THEN converted_monthly_value ELSE 0 END), 0) as total_monthly_value"),
      ).first(),
    db('referral_clicks')
      .where('created_at', '>=', start)
      .where('created_at', '<=', end)
      .select(
        db.raw("COUNT(*) as total"),
        db.raw("COUNT(*) FILTER (WHERE is_unique = true) as unique_clicks"),
        db.raw("COUNT(*) FILTER (WHERE converted_to_lead = true) as converted_to_lead"),
      ).first(),
    db('referral_payouts')
      .select(
        db.raw("COUNT(*) FILTER (WHERE status = 'pending') as pending"),
        db.raw("COALESCE(SUM(CASE WHEN status = 'applied' THEN amount_cents ELSE 0 END), 0) as total_paid_cents"),
      ).first(),
    db('referral_promoters')
      .where('total_referrals_converted', '>', 0)
      .orderBy('total_referrals_converted', 'desc')
      .limit(10)
      .select('id', 'first_name', 'last_name', 'total_referrals_sent', 'total_referrals_converted', 'total_earned_cents', 'milestone_level'),
  ]);

  const totalReferrals = parseInt(referralStats.total) || 0;
  const converted = parseInt(referralStats.converted) || 0;
  const totalClicks = parseInt(clickStats.total) || 0;
  const uniqueClicks = parseInt(clickStats.unique_clicks) || 0;
  const conversionRate = totalReferrals > 0 ? Math.round((converted / totalReferrals) * 100) : 0;
  const clickToReferral = uniqueClicks > 0 ? Math.round((totalReferrals / uniqueClicks) * 100) : 0;

  const totalRewardsDollars = parseFloat(referralStats.total_rewards_dollars) || 0;
  const totalMonthlyValue = parseFloat(referralStats.total_monthly_value) || 0;
  const estimatedAnnualRevenue = totalMonthlyValue * 12;
  const roi = totalRewardsDollars > 0
    ? Math.round(((estimatedAnnualRevenue - totalRewardsDollars) / totalRewardsDollars) * 100)
    : 0;

  return {
    period: { start, end },
    promoters: {
      total: parseInt(promoterStats.total),
      active: parseInt(promoterStats.active),
    },
    funnel: {
      clicks: totalClicks,
      uniqueClicks,
      referrals: totalReferrals,
      pending: parseInt(referralStats.pending) || 0,
      converted,
      lost: parseInt(referralStats.lost) || 0,
      conversionRate,
      clickToReferralRate: clickToReferral,
    },
    financial: {
      totalRewardsDollars,
      totalPaidOutCents: parseInt(payoutStats.total_paid_cents) || 0,
      pendingPayouts: parseInt(payoutStats.pending) || 0,
      totalMonthlyValue,
      estimatedAnnualRevenue,
      roi,
    },
    topPromoters: topPromoters.map(p => ({
      id: p.id,
      name: `${p.first_name} ${p.last_name}`,
      referrals: p.total_referrals_sent,
      conversions: p.total_referrals_converted,
      earned: p.total_earned_cents,
      milestone: p.milestone_level,
    })),
  };
}

module.exports = {
  enrollPromoter,
  resolvePromoter,
  findHouseholdPromoter,
  submitReferral,
  convertReferral,
  updateReferralStatus,
  creditReferralOnFirstService,
  step2OfferFor,
  memberCreditsThisYear,
  step2OfferStrict,
  referralOfferDecision,
  step2TermsFor,
  referralAcquisitionCost,
  sendDueReferralRewardEmails,
  nextRewardEmailAt,
  recentRewardCreditsQuery,
  recentRefereeCreditsQuery,
  checkMilestones,
  milestoneLevelEarned,
  CONVERTIBLE_STATUSES,
  getSettings,
  convertedReferralCost,
  getLiveSettings,
  step2FriendCreditCents,
  step2FriendCreditCentsOf,
  updateSettings,
  getPromoterStats,
  getProgramAnalytics,
  getPromoterReferralLink,
  buildRefereeOfferLine,
  findReferralLeadSourceId,
  _internals: {
    normalizePhone,
    normalizeReferralBaseUrl,
    referralLinkForCode,
    centsToDollars,
  },
};
