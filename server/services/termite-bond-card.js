'use strict';

// The technician's termite bond and renewal card: how to talk with the customer about it, as Explain, Offer, Renew and Terms (owner
// 2026-12-30), on the stop, on the visit's SOP and in the library. One card for the 1, 5 and 10 year bonds and the yearly renewal. Its
// words are in the client's TermiteBondCard.jsx; this gives it the home's bond. READ ONLY.
const isTermiteBond = (of) => of?.programKey === 'termite' && String(of.visitNumber) === '6';

const termiteBondCard = async (conn, visitId = null) => ({
  // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
  parts: ['Explain', 'Offer', 'Renew', 'Terms'],
  // Null when none is on record: a first bond visit has none until it is completed, and a renewal has none at all.
  coverage: visitId ? await require('./termite-bait-card').visitCoverage(conn, visitId) : null,
});

async function attachTermiteBondCards(procedures, visitId, conn) {
  const mine = procedures.filter(isTermiteBond);
  if (!mine.length) return;
  const card = await termiteBondCard(conn, visitId);
  mine.forEach((procedure) => { procedure.termiteBond = card; });
}

const withTermiteBondCard = async (sop, conn, visitId) => (sop?.available && isTermiteBond(sop.service) ? { ...sop, termiteBond: await termiteBondCard(conn, visitId) } : sop);

module.exports = { attachTermiteBondCards, withTermiteBondCard };
