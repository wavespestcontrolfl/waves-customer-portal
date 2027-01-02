/**
 * Reviewed "Why <product>" wording for the re-service report (owner 2026-12-24:
 * say why we used it, from the label, for the pest the customer named, and how
 * it works). Keyed by the first name of the product's entry in
 * report-product-copy.js, which holds the label evidence; each line here says
 * only what that entry's reviewed text and label say. A product with no entry
 * here gets no "why" (fail closed).
 *
 * `works({ many, one })` takes the pest in the customer's terms ("spiders",
 * "a spider"), or "pests" / "a pest" when the ask names none.
 * `madeFor` is the one pest group the product is made for.
 * `onlyFor` is the groups the wording describes; another pest gets no "why".
 */
'use strict';

const barrier = ({ many, one }) => `It dries on the surfaces we treated and keeps working there. ${one} that crosses or rests on one picks up a dose, so it reaches ${many} that were hidden while we were here.`;

const RESERVICE_WHY_COPY = Object.freeze({
  'onslaught fastcap': {
    name: 'Onslaught FastCap',
    madeFor: 'spiders',
    works: ({ many, one }) => `It does two jobs. It acts fast on the ${many} it reaches. Then tiny capsules keep releasing it slowly on the surfaces we treated, so ${one} that crosses one days later still gets a dose.`,
  },
  'demand cs': {
    works: ({ one }) => `It’s held in microscopic capsules that stay on the surfaces we treated for weeks. ${one} that walks across picks them up, even if it was hidden while we were here.`,
  },
  // Owner 2027-01-02, for spiders. No "for weeks": Cyzmic's label does not say it.
  'cyzmic cs': {
    onlyFor: ['spiders'],
    works: ({ one }) => `It’s held in tiny capsules that stay on the surfaces we treated. ${one} that walks across picks them up, even if it was hidden while we were here.`,
  },
  'atticus talak': { works: barrier },
  'lesco crosscheck plus': { works: barrier },
  'taurus sc': {
    onlyFor: ['ants'],
    works: () => 'Ants can’t detect it, so they walk right through it and carry it back to the nest. That reaches ants you never see.',
  },
  'atticus antapex wsg': {
    works: ({ many }) => `It’s a non-repellent: ${many} don’t notice it, so they don’t steer around it. They cross the spots we treated and pick it up.`,
  },
  'advion evolution cockroach gel bait': {
    onlyFor: ['cockroaches'],
    works: () => 'Roaches eat the gel and share it back where they hide, so it reaches roaches we never see. The placements keep drawing them in for weeks.',
  },
  'advion ant bait gel': {
    onlyFor: ['ants'],
    works: () => 'Worker ants carry the gel home and feed it to the queen and young. That’s how whole colonies go down, not just the ants you see.',
  },
  'advion wdg granular': {
    onlyFor: ['ants', 'crickets'],
    works: ({ many }) => `It’s a granular bait. The ${many} eat it and carry it back to where they live.`,
  },
  'gentrol igr': {
    onlyFor: ['cockroaches'],
    works: () => 'It’s a growth regulator: young roaches can’t mature or reproduce, so it breaks the breeding cycle. Results build over the following weeks.',
  },
  'tekko pro igr': {
    works: () => 'It’s two growth regulators in one: eggs don’t hatch, and young insects can’t grow into breeding adults.',
  },
  'delta dust': {
    works: ({ many }) => `It’s a dust that doesn’t clump or absorb moisture. We use it in the hidden gaps where ${many} travel, and it keeps working there for months.`,
  },
});

// What the customer will see, by how the product works (the classes of pest-report-expectations.js). `soon` is the
// next few days; `later` is by two weeks, the point the re-service copy already asks them to contact us.
const TAPER = 'Sightings should taper off.';
const RESERVICE_STEP_COPY = Object.freeze({
  pyrethroid: {
    soon: ({ few }) => `You may still see ${few}. One that was hidden when we sprayed has to touch a treated surface first.`,
    later: ({ noun }) => `${TAPER} A slow ${noun}, or one that’s no longer moving, means the treatment is working.`,
  },
  non_repellent: {
    soon: ({ few }) => `You may still see ${few}. They have to cross a treated spot first, and it works slowly on purpose.`,
    later: () => TAPER,
  },
  ant_bait: {
    soon: () => 'You may see more ants around the bait. Leave them alone: they’re carrying it back to the nest.',
    later: () => TAPER,
  },
  roach_gel_bait: {
    soon: () => 'You may see roaches out in the daytime, moving slowly. That means the bait is working. Please don’t use store-bought sprays near it.',
    later: () => TAPER,
  },
  igr: {
    soon: ({ few }) => `You may still see ${few}. This one works on the young, so results build over weeks.`,
    later: () => 'Results keep building over the following weeks.',
  },
  other: {
    soon: ({ few }) => `You may still see ${few}. The treatment can take several days to work fully.`,
    later: () => TAPER,
  },
});

module.exports = { RESERVICE_WHY_COPY, RESERVICE_STEP_COPY };
