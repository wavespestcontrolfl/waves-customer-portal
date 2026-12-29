'use strict';

/**
 * What a NEW home tree & shrub quote offers: 4 and 6 visits a year together, and the customer
 * picks (owner 2026-12-28 for the office, 2026-12-29 for every new quote).
 *
 * The staff estimate tool asks for both itself (treeShrubOfferFourAndSix). Every other path that
 * prices a new quote (website, Ask Waves, calls, texts, field flags) puts it on the request here,
 * and saves both programs with bothShrubProgramsSaved. A lead's shrub draft waits for the office,
 * who finish it in that tool. A saved request without it was sent with one program and keeps one:
 * never add it when re-pricing a saved quote.
 */

// Commercial shrubs are a different service and stay one program.
function withBothShrubPrograms(services, { isCommercial = false } = {}) {
  if (isCommercial === true || !services?.treeShrub) return services;
  return { ...services, treeShrub: { ...Object(services.treeShrub), offerFourAndSix: true } };
}

// The two programs and their plan, in the shape a staff save stores: the page, the accept, the
// time slots and the bill read the choice from `result`. Empty when the quote has no choice, or
// when a line still needs the office (a lawn sized by a guess): `result` would let the customer
// accept it unchecked. The office finishes that quote in the estimate tool, which offers both.
function bothShrubProgramsSaved(engineResult) {
  const lines = engineResult?.lineItems || [];
  const held = lines.some((line) => line?.quoteRequired === true || line?.requiresCustomQuote === true);
  const offered = !held && lines.some((line) => line?.service === 'tree_shrub' && line.offerFourAndSix === true);
  if (!offered) return {};
  const result = require('./v1-legacy-mapper').mapV1ToLegacyShape(engineResult);
  // `netYear`: these quotes have always charged a member adding shrubs alone the member price at 6
  // visits. A staff quote charges the list price there, and its rows do not say this.
  result.results.ts = result.results.ts.map((row) => ({ ...row, netYear: true }));
  return { result };
}

module.exports = { withBothShrubPrograms, bothShrubProgramsSaved };
