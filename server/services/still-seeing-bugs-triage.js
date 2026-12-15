'use strict';

/**
 * Deterministic "I Still See Bugs" Post-Treatment Triage Table.
 *
 * Maps `(pestFamily, productCategory, daysSinceService)` to a deterministic
 * triage verdict (`normal` | `watch` | `reservice_now`) and owner-compliant
 * plain-English customer explanation.
 *
 * Brand & compliance invariants:
 * - Honors `sms-company-facts.js`:
 *   - Ants: NEVER says "ants may stay" — explains non-repellent colony transfer.
 *   - General pest: up to 14 days of flush-out activity is normal for pest only.
 *   - German roaches & specialty pests: never auto-promises a free return visit
 *     via re-service link; routes office follow-up instead.
 *   - Drain flies: biofilm in the drain requires scrubbing/enzyme drain cleaner.
 * - Uses product CATEGORIES only (never restricted brand names, mix rates,
 *   re-entry/drying minutes, or "safe"/"pet-safe"/"EPA-approved" claims).
 */

const CATEGORY_NOTES = Object.freeze({
  non_repellent: 'non-repellent products work by transferring back to the nest over several days',
  bait: 'bait treatments take several days as pests feed and carry bait back to the colony',
  growth_regulator: 'growth-regulator treatments stop the next life cycle while existing insects clear out',
  residual_barrier: 'barrier treatments flush hidden pests out as they cross treated areas',
});

const PEST_ALIASES = Object.freeze({
  ant: 'ants',
  ants: 'ants',
  ghost_ant: 'ants',
  ghost_ants: 'ants',
  sugar_ant: 'ants',
  sugar_ants: 'ants',
  carpenter_ant: 'ants',
  carpenter_ants: 'ants',
  fire_ant: 'ants',
  fire_ants: 'ants',
  general_pest: 'general_pest',
  pest: 'general_pest',
  roach: 'general_pest',
  roaches: 'general_pest',
  american_roach: 'general_pest',
  palmetto_bug: 'general_pest',
  spider: 'general_pest',
  spiders: 'general_pest',
  silverfish: 'general_pest',
  earwig: 'general_pest',
  earwigs: 'general_pest',
  german_roach: 'german_roaches',
  german_roaches: 'german_roaches',
  drain_fly: 'drain_flies',
  drain_flies: 'drain_flies',
  phorid_fly: 'drain_flies',
  phorid_flies: 'drain_flies',
  flea: 'fleas',
  fleas: 'fleas',
  tick: 'ticks',
  ticks: 'ticks',
  bed_bug: 'bed_bugs',
  bed_bugs: 'bed_bugs',
});

function normalizeKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function triageAnts(days, categoryNote) {
  if (days <= 10) {
    return {
      verdict: 'normal',
      includeReserviceLink: false,
      explanation: 'The ant products we use are non-repellents: ants carry them back to the colony, so results build over time. Seeing activity in the first week or two while the colony transfers the treatment is expected.',
      categoryNote,
    };
  }
  if (days <= 14) {
    return {
      verdict: 'watch',
      includeReserviceLink: false,
      explanation: 'The ant products we use are non-repellents: ants carry them back to the colony, so results build over time. If activity has not slowed down after two weeks, let us know so we can schedule a follow-up.',
      categoryNote,
    };
  }
  return {
    verdict: 'reservice_now',
    includeReserviceLink: true,
    explanation: 'Because it has been over two weeks since your ant treatment and activity is still continuing, we should get a technician back out to inspect and re-treat.',
    categoryNote,
  };
}

function triageGeneralPest(days, categoryNote) {
  if (days <= 10) {
    return {
      verdict: 'normal',
      includeReserviceLink: false,
      explanation: 'After a pest treatment it is normal to see some activity for up to two weeks as the treatment flushes pests out, and it fades as the products keep working.',
      categoryNote,
    };
  }
  if (days <= 14) {
    return {
      verdict: 'watch',
      includeReserviceLink: false,
      explanation: 'After a pest treatment it is normal to see some activity for up to two weeks as the treatment flushes pests out. If it has not slowed down after two weeks, tell us so we can take care of it.',
      categoryNote,
    };
  }
  return {
    verdict: 'reservice_now',
    includeReserviceLink: true,
    explanation: 'Since it has been more than two weeks since your pest treatment and you are still seeing activity, let us get a technician back out for a follow-up visit.',
    categoryNote,
  };
}

function triageGermanRoaches(days, categoryNote) {
  if (days <= 14) {
    return {
      verdict: 'normal',
      includeReserviceLink: false,
      explanation: 'German roach treatments work in stages as bait and growth regulators break the egg cycle. Seeing activity during the first two weeks between visits is expected.',
      categoryNote,
    };
  }
  return {
    verdict: days <= 21 ? 'watch' : 'reservice_now',
    includeReserviceLink: false,
    explanation: 'German roach cleanouts follow a multi-visit cycle. Let our office know what rooms you are still seeing them in so we can coordinate your next follow-up visit.',
    categoryNote,
  };
}

function triageSpecialty(days, categoryNote) {
  return {
    verdict: days <= 14 ? 'watch' : 'reservice_now',
    includeReserviceLink: false,
    explanation: days <= 14
      ? 'Emerging stages can continue hatching for up to two weeks after treatment. Keep us updated if activity does not drop off so our office can arrange the next step.'
      : 'Since activity is still continuing more than two weeks after treatment, our office should review your account and coordinate a follow-up visit.',
    categoryNote,
  };
}

function triageStillSeeingBugs({ pestFamily, productCategory = null, daysSinceService } = {}) {
  const canonicalPest = PEST_ALIASES[normalizeKey(pestFamily)] || null;
  const blankDays = daysSinceService == null
    || (typeof daysSinceService === 'string' && !daysSinceService.trim());
  const days = blankDays ? NaN : Number(daysSinceService);
  const categoryKey = normalizeKey(productCategory);
  const categoryNote = CATEGORY_NOTES[categoryKey] || null;

  if (!canonicalPest || !Number.isFinite(days) || days < 0) {
    return {
      verdict: 'watch',
      includeReserviceLink: false,
      explanation: 'Tell us what you are seeing and where around the home so our office can check your last visit and help with the right next step.',
      categoryNote,
    };
  }
  if (canonicalPest === 'drain_flies') {
    return {
      verdict: 'watch',
      includeReserviceLink: false,
      explanation: 'Drain flies breed in the film inside drains: scrubbing the drain and using an enzyme drain cleaner fix that, while a spray does not. A quick photo helps confirm whether they are drain flies or fungus gnats.',
      categoryNote: null,
    };
  }
  if (canonicalPest === 'ants') return triageAnts(days, categoryNote);
  if (canonicalPest === 'general_pest') return triageGeneralPest(days, categoryNote);
  if (canonicalPest === 'german_roaches') return triageGermanRoaches(days, categoryNote);
  return triageSpecialty(days, categoryNote);
}

module.exports = {
  CATEGORY_NOTES,
  PEST_ALIASES,
  triageStillSeeingBugs,
};
