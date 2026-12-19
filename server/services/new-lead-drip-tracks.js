'use strict';

/**
 * 3-track, click-driven email builder for new_lead drip Steps 1-4 (Days 2, 5, 10, 21)
 * plus the +24h hot-click smart follow-up (owner 2026-11-29 /grill-me Decisions 3, 6-8).
 *
 * Tracks after Step 0:
 *   - 'pest'        General Pest & Unknown (Tech #2 priority; live quarterly pest range)
 *   - 'lawn_ts'     Lawn / Tree & Shrub (no pest price; yard care + exact quote / assessment)
 *   - 'specialty'   Mosquito / Rodent / Bed Bug / Roach / Flea / Tick / Stinging / Fire Ant (no quarterly pest price)
 *   - 'termite_wdo' Termite & WDO — stopped after Step 0 (manual office handling, matching Estimate Follow-Up 2.0)
 *
 * Security invariants:
 *   - Bearer links (quote prefill, consultation booking, close-my-file) are minted ONLY when
 *     recipientIsLead(recipientEmail, lead) holds AND always wrapped through createShortCode
 *     (fail closed — raw HMAC tokens never enter an email body).
 *   - No promotional discounts anywhere (owner 2026-11-29 rulings).
 *   - Live quarterly pest price range is derived from pricing-engine/service-pricing.js
 *     (synced from DB pricing_config via db-bridge), never hardcoded.
 */

const { pricePestControl } = require('./pricing-engine/service-pricing');
const { createShortCode } = require('./short-url');
const { ctaButton, blockPalette } = require('./email-template');
const { mintLeadPrefillToken } = require('../utils/lead-prefill-token');
const { mintLeadDripCloseToken, TTL_SECONDS: CLOSE_TTL_SECONDS } = require('../utils/lead-drip-close-token');
const { TTL_SECONDS: CONSULT_TTL_SECONDS } = require('../utils/lead-consultation-token');
const { leadInspectionLinkLive } = require('../config/feature-gates');
const { leadLinkRefusal, consultationUrlForLead } = require('./lead-consultation-link');
const { recipientIsLead } = require('./lead-consultation-email-block');
const db = require('../models/db');
const { shouldSuppressGeneralPestConsultationWithNotes } = require('./lead-recurring-intent');
const { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } = require('../constants/business');
const logger = require('./logger');

const PORTAL_BASE_URL = (process.env.PUBLIC_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');
const QUOTE_LINK_TTL_MS = 30 * 24 * 3600 * 1000;

const DRIP_CTA_KIND = 'new_lead_drip_cta';
const DRIP_QUOTE_PURPOSE = 'new_lead_drip_quote';
const DRIP_ASSESSMENT_PURPOSE = 'new_lead_drip_assessment';
const DRIP_CLOSE_KIND = 'lead_drip_close';
const DRIP_CLOSE_PURPOSE = 'new_lead_drip_close';

// Typical middle-50% SW Florida home footprints (25th / 50th / 75th percentiles
// from public-ranges.js) across light & moderate landscaping with/without pool cage.
const TYPICAL_QUARTERLY_FOOTPRINTS = Object.freeze([1475, 1865, 2425]);
const TYPICAL_QUARTERLY_LANDSCAPES = Object.freeze([
  { shrubs: 'light', trees: 'light', complexity: 'simple' },
  { shrubs: 'moderate', trees: 'moderate', complexity: 'moderate' },
]);

const TERMITE_WDO_RE = /\b(?:termite|termites|wdo|wood[\s-]*destroying|pre[\s-]*slab|preslab|trench(?:ing)?|bora[\s-]*care|boracare|sentricon|trelona|tent(?:ing)?|fumigat\w*|drywood|subterranean)\b/i;
const LAWN_TS_RE = /\b(?:lawns?|turf|weeds?|fertili[sz]\w*|sod|grass|st\.?\s*augustine|zoysia|bermuda|bahia|chinch|fungus|brown\s*patch|trees?\s*(?:&|and)?\s*shrubs?|shrubs?|ornamentals?|palms?\s*injection|arborjet)\b/i;
const SPECIALTY_RE = /\b(?:mosquito(?:es|s)?|misting|rodents?|rats?|mice|mouse|exclusion|attic\s*sanit\w*|bed\s*bugs?|bedbugs?|(?:cock)?roach(?:es)?|german\s*roach(?:es)?|fleas?|ticks?|stinging(?:\s*insects?)?|bees?|wasps?|hornets?|yellow\s*jackets?|fire\s*ants?|wildlife)\b/i;

function leadServiceText(lead) {
  if (!lead) return '';
  const extra = lead.extracted_data && typeof lead.extracted_data === 'object' ? lead.extracted_data : {};
  return [
    lead.service_interest,
    lead.service_key,
    extra.service_interest,
    extra.service_key,
    extra.service,
  ].filter(Boolean).join(' ').replace(/[_-]+/g, ' ');
}

function classifyLeadDripTrack(lead) {
  const text = leadServiceText(lead);
  if (!text) return 'pest';
  if (TERMITE_WDO_RE.test(text)) return 'termite_wdo';
  if (LAWN_TS_RE.test(text)) return 'lawn_ts';
  if (SPECIALTY_RE.test(text)) return 'specialty';
  return 'pest';
}

function getLiveQuarterlyPestRange() {
  const values = [];
  for (const footprint of TYPICAL_QUARTERLY_FOOTPRINTS) {
    for (const base of TYPICAL_QUARTERLY_LANDSCAPES) {
      for (const poolCage of [false, true]) {
        const res = pricePestControl(
          { footprint, propertyType: 'single_family', features: { ...base, poolCage } },
          { frequency: 'quarterly' },
        );
        if (Number.isFinite(res?.perApp) && res.perApp > 0) values.push(res.perApp);
      }
    }
  }
  if (!values.length) return null;
  return {
    low: Math.floor(Math.min(...values)),
    high: Math.ceil(Math.max(...values)),
  };
}

function secondaryButton(url, label) {
  const P = blockPalette();
  return `<a href="${url}" style="display:inline-block;padding:12px 22px;border-radius:999px;border:2px solid ${P.heading};color:${P.heading};background:#FFFFFF;font-family:${P.font};font-size:15px;font-weight:700;line-height:1.2;text-decoration:none;">${label}</a>`;
}

function renderButtonsHtml({ track, quoteUrl, assessmentUrl }) {
  const primaryQuote = track === 'pest' || !assessmentUrl;
  const parts = [];
  if (primaryQuote) {
    if (quoteUrl) parts.push(ctaButton(quoteUrl, 'Get My Exact Price'));
    if (assessmentUrl) parts.push(secondaryButton(assessmentUrl, 'Book Free Waves Assessment'));
  } else {
    parts.push(ctaButton(assessmentUrl, 'Book Free Waves Assessment'));
    if (quoteUrl) parts.push(secondaryButton(quoteUrl, 'Get My Exact Price'));
  }
  if (!parts.length) return '';
  return `<div style="margin:20px 0;">${parts.join('<div style="height:10px;"></div>')}</div>`;
}

function renderButtonsText({ track, quoteUrl, assessmentUrl }) {
  const lines = [];
  const primaryQuote = track === 'pest' || !assessmentUrl;
  if (primaryQuote) {
    if (quoteUrl) lines.push(`Get your exact price: ${quoteUrl}`);
    if (assessmentUrl) lines.push(`Book a free Waves Assessment: ${assessmentUrl}`);
  } else {
    lines.push(`Book a free Waves Assessment: ${assessmentUrl}`);
    if (quoteUrl) lines.push(`Get your exact price: ${quoteUrl}`);
  }
  return lines.join('\n');
}

function renderCloseFooterHtml(closeUrl) {
  if (!closeUrl) return '';
  const P = blockPalette();
  return `<p style="color:${P.muted || '#64748B'};font-size:13px;margin-top:16px;">Already taken care of, or went another direction? <a href="${closeUrl}" style="color:${P.footerLink};text-decoration:underline;">Close my file</a> and we will stop emailing.</p>`;
}

function renderCloseFooterText(closeUrl) {
  if (!closeUrl) return '';
  return `\nAlready taken care of, or went another direction? Close your file here so we stop emailing: ${closeUrl}`;
}

function shortCodeMeta({ kind, purpose, sendId, lead, enrollment, expiresAt }) {
  return {
    kind,
    purpose,
    entityType: sendId ? 'automation_step_sends' : 'leads',
    entityId: sendId || (lead ? lead.id : null),
    leadId: lead ? lead.id : null,
    customerId: (lead && lead.customer_id) || (enrollment && enrollment.customer_id) || null,
    channel: 'email',
    messageRef: enrollment ? enrollment.id : null,
    expiresAt,
  };
}

async function tryShortWrap(targetUrl, opts, label) {
  try {
    const { shortUrl } = await createShortCode(targetUrl, opts);
    return shortUrl && shortUrl !== targetUrl ? shortUrl : null;
  } catch (err) {
    logger.warn(`[new-lead-drip-tracks] ${label} short-link failed: ${(err && (err.code || err.name)) || 'error'}`);
    return null;
  }
}

async function mintQuoteUrl({ lead, enrollment, sendId, recipientEmail, trackClicks }) {
  const publicFallback = `${PORTAL_BASE_URL}/quote`;
  const ownerMatch = Boolean(lead && lead.id && recipientIsLead(recipientEmail, lead));
  const token = ownerMatch ? mintLeadPrefillToken(lead.id) : null;
  const targetUrl = token
    ? `${PORTAL_BASE_URL}/quote#vlead=${encodeURIComponent(lead.id)}&vt=${encodeURIComponent(token)}`
    : publicFallback;
  if (!trackClicks) return token ? publicFallback : targetUrl;
  const wrapped = await tryShortWrap(
    targetUrl,
    shortCodeMeta({
      kind: DRIP_CTA_KIND,
      purpose: DRIP_QUOTE_PURPOSE,
      sendId,
      lead,
      enrollment,
      expiresAt: new Date(Date.now() + QUOTE_LINK_TTL_MS),
    }),
    'quote',
  );
  // Fail closed on bearer token: never leak raw token URL into email body.
  return wrapped || (token ? publicFallback : targetUrl);
}

async function mintAssessmentUrl({ lead, enrollment, sendId, recipientEmail, trackClicks, suppressAssessment = false }) {
  if (suppressAssessment) return null;
  if (!trackClicks || !leadInspectionLinkLive() || !lead || !lead.id) return null;
  if (!recipientIsLead(recipientEmail, lead)) return null;
  try {
    if (await leadLinkRefusal(lead)) return null;
  } catch (err) {
    logger.warn(`[new-lead-drip-tracks] assessment refusal check failed: ${(err && (err.code || err.name)) || 'error'}`);
    return null;
  }
  const longUrl = consultationUrlForLead(lead.id, 'email');
  if (!longUrl) return null;
  return tryShortWrap(
    longUrl,
    shortCodeMeta({
      kind: DRIP_CTA_KIND,
      purpose: DRIP_ASSESSMENT_PURPOSE,
      sendId,
      lead,
      enrollment,
      expiresAt: new Date(Date.now() + CONSULT_TTL_SECONDS * 1000),
    }),
    'assessment',
  );
}

async function mintCloseFileUrl({ lead, enrollment, sendId, recipientEmail, stepOrder, trackClicks }) {
  if (!trackClicks || Number(stepOrder) < 2 || !lead || !lead.id || !enrollment || !enrollment.id) return null;
  if (!recipientIsLead(recipientEmail, lead)) return null;
  const token = mintLeadDripCloseToken(lead.id, enrollment.id);
  if (!token) return null;
  const longUrl = `${PORTAL_BASE_URL}/api/public/lead-drip/close/${encodeURIComponent(token)}`;
  return tryShortWrap(
    longUrl,
    shortCodeMeta({
      kind: DRIP_CLOSE_KIND,
      purpose: DRIP_CLOSE_PURPOSE,
      sendId,
      lead,
      enrollment,
      expiresAt: new Date(Date.now() + CLOSE_TTL_SECONDS * 1000),
    }),
    'close-file',
  );
}

function pestStep1Copy(range, suppressAssessment = false) {
  const priceLine = range
    ? `Most homes we treat for quarterly pest control pay about $${range.low} to $${range.high} per application, every 3 months.`
    : 'Your quarterly pest control price depends on your home size and yard layout — most homes take less than two minutes to price online.';
  const preview = range
    ? `Most homes pay about $${range.low} to $${range.high} per application. Here is what every visit covers.`
    : 'Here is what every Waves quarterly pest visit covers — no long contract.';
  const ctaHtml = suppressAssessment
    ? '<p>Tap below for your exact property price.</p>'
    : '<p>Tap below for your exact property price, or pick a time for a free Waves Assessment.</p>';
  const ctaText = suppressAssessment
    ? 'Use the link below for your exact property price.'
    : 'Use the links below for your exact property price, or pick a time for a free Waves Assessment.';
  return {
    subject: 'What pest control costs at a home like yours',
    previewText: preview,
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>Most people ask about price first, so here it is. ${priceLine}</p>
<ul>
  <li>Outside treatment at every visit, plus an inside spray on your first visit and whenever you ask</li>
  <li>Free return visits if pests come back between stops on a recurring plan</li>
  <li>No long contract — pause or cancel any time</li>
  <li>Setup fee waived when you bundle 2+ recurring services or prepay the year</li>
</ul>
${ctaHtml}`,
    bodyText: `Hi {{first_name}},

Most people ask about price first, so here it is. ${priceLine}

- Outside treatment at every visit, plus an inside spray on your first visit and whenever you ask
- Free return visits if pests come back between stops on a recurring plan
- No long contract — pause or cancel any time
- Setup fee waived when you bundle 2+ recurring services or prepay the year

${ctaText}`,
  };
}

function lawnStep1Copy() {
  return {
    subject: 'How Waves prices Florida lawn and yard care',
    previewText: 'Exact price by your yard size, 9- or 12-visit Florida programs, no long contract.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>Every Florida yard is different, so we price lawn and shrub care by your actual turf area rather than a flat guess.</p>
<ul>
  <li>Custom 9- or 12-visit seasonal nutrition, weed, and lawn pest programs built for Southwest Florida grass</li>
  <li>Free return visits between stops on recurring plans if an issue flares up</li>
  <li>No long contract — stop any time</li>
  <li>Automatic WaveGuard bundle savings when you pair lawn care with pest or shrub care</li>
</ul>
<p>Book a free Waves Assessment so we can measure your yard and walk it with you, or get your exact price online below.</p>`,
    bodyText: `Hi {{first_name}},

Every Florida yard is different, so we price lawn and shrub care by your actual turf area rather than a flat guess.

- Custom 9- or 12-visit seasonal nutrition, weed, and lawn pest programs built for Southwest Florida grass
- Free return visits between stops on recurring plans if an issue flares up
- No long contract — stop any time
- Automatic WaveGuard bundle savings when you pair lawn care with pest or shrub care

Book a free Waves Assessment so we can measure your yard and walk it with you, or get your exact price online below.`,
  };
}

function specialtyStep1Copy() {
  return {
    subject: 'Next steps for your property — Waves Pest Control',
    previewText: 'Exact pricing depends on what you are seeing. Book a free Waves Assessment or price online.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>Specialty pest problems depend on where the activity is and how heavy it is, so we size the treatment to your home instead of guessing.</p>
<ul>
  <li>Clear, written pricing before any work starts</li>
  <li>Local Southwest Florida technicians from our Lakewood Ranch, Parrish, Sarasota, and Venice offices</li>
  <li>No long-term lock-in on residential plans</li>
</ul>
<p>Book a free Waves Assessment below, or reply with your address and what you are seeing and we will put your exact quote together.</p>`,
    bodyText: `Hi {{first_name}},

Specialty pest problems depend on where the activity is and how heavy it is, so we size the treatment to your home instead of guessing.

- Clear, written pricing before any work starts
- Local Southwest Florida technicians from our Lakewood Ranch, Parrish, Sarasota, and Venice offices
- No long-term lock-in on residential plans

Book a free Waves Assessment below, or reply with your address and what you are seeing and we will put your exact quote together.`,
  };
}

function step2Copy(track) {
  if (track === 'lawn_ts') {
    return {
      subject: 'One quick question about your yard',
      previewText: 'Weeds, brown spots, thinning grass, or shrubs? A one-word reply is enough.',
      bodyHtml: `<p>Hi {{first_name}},</p>
<p>One quick question: what are you noticing in your yard right now — weeds, brown spots, thinning turf, or shrubs?</p>
<p>Reply with a word or two and we will tell you what usually causes it here in Southwest Florida and what fixes it. Or pick a time below for a free Waves Assessment.</p>`,
      bodyText: `Hi {{first_name}},

One quick question: what are you noticing in your yard right now — weeds, brown spots, thinning turf, or shrubs?

Reply with a word or two and we will tell you what usually causes it here in Southwest Florida and what fixes it. Or pick a time below for a free Waves Assessment.`,
    };
  }
  if (track === 'specialty') {
    return {
      subject: 'One quick question about your request',
      previewText: 'Still seeing activity around the home? Reply with a quick note and we will map out the fix.',
      bodyHtml: `<p>Hi {{first_name}},</p>
<p>One quick question: are you still seeing activity around the house or yard?</p>
<p>Reply with a quick note on where you are spotting it and we will tell you the exact steps to clear it up — no sales pressure. Or pick a time below.</p>`,
      bodyText: `Hi {{first_name}},

One quick question: are you still seeing activity around the house or yard?

Reply with a quick note on where you are spotting it and we will tell you the exact steps to clear it up — no sales pressure. Or pick a time below.`,
    };
  }
  return {
    subject: 'One quick question about your home',
    previewText: 'What are you seeing at home? A one-word reply is enough.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>One question: what are you seeing at home right now — ants, roaches, spiders, or something else?</p>
<p>Reply with one word and we will tell you what usually causes it and what fixes it. No sales call unless you ask for one, or tap below to see your exact price.</p>`,
    bodyText: `Hi {{first_name}},

One question: what are you seeing at home right now — ants, roaches, spiders, or something else?

Reply with one word and we will tell you what usually causes it and what fixes it. No sales call unless you ask for one, or tap below to see your exact price.`,
  };
}

function step3Copy(track, suppressAssessment = false) {
  if (track === 'lawn_ts') {
    return {
      subject: 'Still looking for lawn care help?',
      previewText: 'Local family-owned team across Manatee, Sarasota, and Charlotte counties — no long contract.',
      bodyHtml: `<p>Hi {{first_name}},</p>
<p>Checking in once more in case you are still looking for reliable local lawn or shrub care.</p>
<p>We are a family-owned Southwest Florida team with offices in Lakewood Ranch, Parrish, Sarasota, and Venice — no long contracts and free return visits between stops on recurring plans.</p>
<p>Tap below to book a free Waves Assessment or get your exact price.</p>`,
      bodyText: `Hi {{first_name}},

Checking in once more in case you are still looking for reliable local lawn or shrub care.

We are a family-owned Southwest Florida team with offices in Lakewood Ranch, Parrish, Sarasota, and Venice — no long contracts and free return visits between stops on recurring plans.

Use the links below to book a free Waves Assessment or get your exact price.`,
    };
  }
  if (track === 'specialty') {
    return {
      subject: 'Still need a hand with your property?',
      previewText: 'Clear written pricing before work starts — local Southwest Florida team, no long-term lock-in.',
      bodyHtml: `<p>Hi {{first_name}},</p>
<p>Checking in once more in case you are still dealing with activity around your home or yard.</p>
<p>We are a local family-owned Southwest Florida team with offices in Lakewood Ranch, Parrish, Sarasota, and Venice — clear written pricing before any work starts and no long-term lock-in on residential plans.</p>
<p>Tap below to book a free Waves Assessment or get your exact price.</p>`,
      bodyText: `Hi {{first_name}},

Checking in once more in case you are still dealing with activity around your home or yard.

We are a local family-owned Southwest Florida team with offices in Lakewood Ranch, Parrish, Sarasota, and Venice — clear written pricing before any work starts and no long-term lock-in on residential plans.

Use the links below to book a free Waves Assessment or get your exact price.`,
    };
  }
  const ctaHtml = suppressAssessment
    ? '<p>Tap below for your exact price.</p>'
    : '<p>Tap below for your exact price or to book a free Waves Assessment.</p>';
  const ctaText = suppressAssessment
    ? 'Use the link below for your exact price.'
    : 'Use the links below for your exact price or to book a free Waves Assessment.';
  return {
    subject: 'Still seeing pests around the house?',
    previewText: 'Local family-owned team across Manatee, Sarasota, and Charlotte counties — no long contract.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>Checking in once more in case pests are still popping up around your home.</p>
<p>With Waves Pest Control, every quarterly pest visit covers the outside, plus an inside spray on your first visit and whenever you ask — with free return visits between stops and no long contract.</p>
${ctaHtml}`,
    bodyText: `Hi {{first_name}},

Checking in once more in case pests are still popping up around your home.

With Waves Pest Control, every quarterly pest visit covers the outside, plus an inside spray on your first visit and whenever you ask — with free return visits between stops and no long contract.

${ctaText}`,
  };
}

function step4Copy(suppressAssessment = false) {
  const offerHtml = suppressAssessment
    ? 'If you still want a quote for your home or yard, tap below or reply with your address. Otherwise you can close your file in one tap below.'
    : 'If you still want a quote or free Waves Assessment for your home or yard, tap below or reply with your address. Otherwise you can close your file in one tap below.';
  const offerText = suppressAssessment
    ? 'If you still want a quote for your home or yard, use the link below or reply with your address. Otherwise you can close your file below.'
    : 'If you still want a quote or free Waves Assessment for your home or yard, use the links below or reply with your address. Otherwise you can close your file below.';
  return {
    subject: 'Should we close your Waves file?',
    previewText: 'Quick check so we do not clutter your inbox.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>We have not heard back, so we do not want to keep filling up your inbox.</p>
<p>${offerHtml}</p>`,
    bodyText: `Hi {{first_name}},

We have not heard back, so we do not want to keep filling up your inbox.

${offerText}`,
  };
}

function hotClickNudgeCopy(track, ctaKind, suppressAssessment = false) {
  const checkedAssessment = !suppressAssessment && ctaKind === 'assessment';
  const subject = checkedAssessment
    ? 'Want us to hold a Waves Assessment time for you?'
    : 'Need a hand finishing your Waves quote?';
  const intro = checkedAssessment
    ? 'If you were looking at times for a free Waves Assessment and did not see the exact slot you wanted, just reply with a day that works and we will fit you in.'
    : (track === 'lawn_ts'
      ? 'If you were checking lawn care pricing and ran into a question about your yard or schedule, just reply with your address and we will send your exact quote straight over.'
      : 'If you were checking pricing for your home and ran into a question or wanted a specific day, just reply with your address and we will send your exact quote right over.');
  return {
    subject,
    previewText: 'Happy to grab your exact quote or hold a spot — just reply or tap below.',
    bodyHtml: `<p>Hi {{first_name}},</p>
<p>${intro}</p>
<p>You can also pick right back up below.</p>`,
    bodyText: `Hi {{first_name}},

${intro}

You can also pick right back up below.`,
  };
}

function selectStepCopy({ stepOrder, track, isHotClickNudge, hotClickCtaKind, pestRange, suppressAssessment = false }) {
  if (isHotClickNudge) return hotClickNudgeCopy(track, hotClickCtaKind, suppressAssessment);
  const order = Number(stepOrder);
  if (order === 1) {
    if (track === 'lawn_ts') return lawnStep1Copy();
    if (track === 'specialty') return specialtyStep1Copy();
    return pestStep1Copy(pestRange, suppressAssessment);
  }
  if (order === 2) return step2Copy(track);
  if (order === 3) return step3Copy(track, suppressAssessment);
  return step4Copy(suppressAssessment);
}

const shouldSuppressTrackedAssessment = async (track, lead) => track === 'pest'
  && await shouldSuppressGeneralPestConsultationWithNotes(db, { lead });

async function renderTrackedNewLeadStep({
  step,
  lead = null,
  enrollment = null,
  sendId = null,
  recipientEmail = '',
  isHotClickNudge = false,
  hotClickCtaKind = 'quote',
  trackClicks = true,
} = {}) {
  const track = classifyLeadDripTrack(lead);
  const suppressAssessment = await shouldSuppressTrackedAssessment(track, lead);
  const pestRange = track === 'pest' && Number(step?.step_order) === 1 && !isHotClickNudge
    ? getLiveQuarterlyPestRange()
    : null;
  const copy = selectStepCopy({
    stepOrder: step?.step_order,
    track,
    isHotClickNudge,
    hotClickCtaKind,
    pestRange,
    suppressAssessment,
  });

  const [quoteUrl, assessmentUrl, closeUrl] = await Promise.all([
    mintQuoteUrl({ lead, enrollment, sendId, recipientEmail, track, trackClicks }),
    mintAssessmentUrl({ lead, enrollment, sendId, recipientEmail, trackClicks, suppressAssessment }),
    mintCloseFileUrl({ lead, enrollment, sendId, recipientEmail, stepOrder: isHotClickNudge ? 2 : step?.step_order, trackClicks }),
  ]);

  const buttonsHtml = renderButtonsHtml({ track, quoteUrl, assessmentUrl });
  const buttonsText = renderButtonsText({ track, quoteUrl, assessmentUrl });
  const closeHtml = renderCloseFooterHtml(closeUrl);
  const closeText = renderCloseFooterText(closeUrl);
  const P = blockPalette();

  const htmlBody = `${copy.bodyHtml}
${buttonsHtml}
<p style="color:${P.muted || '#64748B'};font-size:13px;margin-top:16px;">Rather talk? Call <a href="${WAVES_SUPPORT_PHONE_TEL}" style="color:${P.footerLink};">${WAVES_SUPPORT_PHONE_DISPLAY}</a>, or reply to this email anytime.</p>
${closeHtml}
<p>— The Waves Pest Control team</p>`;

  const textBody = `${copy.bodyText}

${buttonsText}

Rather talk? Call ${WAVES_SUPPORT_PHONE_DISPLAY}, or reply to this email anytime.${closeText}

— The Waves Pest Control team`;

  return {
    track,
    isHotClickNudge,
    subject: copy.subject,
    previewText: copy.previewText,
    htmlBody,
    textBody,
    links: { quoteUrl, assessmentUrl, closeUrl },
  };
}

module.exports = {
  DRIP_CTA_KIND,
  DRIP_QUOTE_PURPOSE,
  DRIP_ASSESSMENT_PURPOSE,
  DRIP_CLOSE_KIND,
  DRIP_CLOSE_PURPOSE,
  classifyLeadDripTrack,
  getLiveQuarterlyPestRange,
  renderTrackedNewLeadStep,
};
