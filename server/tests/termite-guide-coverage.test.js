// The termite bait "Service Details" guide must not promise coverage that the
// signed termite agreements do not give (owner 2026-10-26, decision D4-A).
// Bait agreement v2 and Annual Protection v3 exclude drywood termites,
// powderpost beetles and old house borers, and repair no damage. Only the termite
// bond repairs, up to $1,000,000 in total (owner 2026-12-30).

jest.mock('../models/db', () => jest.fn(() => {
  throw new Error('db must not be used by the static guide copy');
}));
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));

const { SERVICE_DETAILS_COPY } = require('../services/estimate-service-details');

const guide = SERVICE_DETAILS_COPY.termite_bait;
const allText = JSON.stringify(guide);
const rowLabels = guide.systemBox.rows.map((r) => r[0]);
const faqQuestions = guide.faq.map((f) => f.q);

describe('termite bait guide matches the signed agreements', () => {
  test('system box states the agreement covers subterranean and Formosan termites only', () => {
    const row = guide.systemBox.rows.find((r) => r[0] === 'Agreement covers');
    expect(row).toBeDefined();
    expect(row[1]).toBe('Subterranean and Formosan termites');
  });

  test('system box has no guarantee, warranty-type or repair-amount rows', () => {
    expect(rowLabels).not.toContain('Repair coverage');
    expect(rowLabels).not.toContain('Guarantee covers');
    expect(rowLabels).not.toContain('Warranty type');
    expect(rowLabels).not.toContain('Required for guarantee');
  });

  test('only a termite bond repairs damage, and each $1,000,000 names the bond', () => {
    const row = guide.systemBox.rows.find((r) => r[0] === 'Retreatment and repair');
    expect(row[1]).toMatch(/termite bond, if you add one, .* up to \$1,000,000 in total\. Without a bond there is no damage repair$/);
    const quarterly = JSON.stringify({ ...guide, annualMonitoring: undefined });
    for (const sentence of quarterly.split(/\. /).filter((s) => s.includes('1,000,000'))) expect(sentence).toMatch(/termite bond, if you add one/);
  });

  test('the yearly guide, which offers no bond, promises no repair', () => {
    const yearly = JSON.stringify(guide.annualMonitoring);
    expect(yearly).not.toContain('1,000,000');
    expect(yearly).toContain('New agreements cover retreatment only, with no damage repair');
  });

  test('no text promises the WDO guarantee', () => {
    expect(allText).not.toContain('WDO Guarantee');
    expect(allText).not.toContain('How can it cover drywood');
  });

  test('the layered-coverage FAQ is gone and the cover/not-cover FAQs name the agreement', () => {
    expect(faqQuestions).not.toContain('What exactly does the WaveGuard guarantee cover?');
    expect(faqQuestions).not.toContain('What does the guarantee NOT cover?');
    const covers = guide.faq.find((f) => f.q === 'What exactly does the agreement cover?');
    const notCovers = guide.faq.find((f) => f.q === 'What does the agreement NOT cover?');
    expect(covers.a).toMatch(/does not cover drywood termites, powderpost beetles or old house borers/);
    expect(notCovers.a).toMatch(/Drywood termites, powderpost beetles, old house borers/);
    expect(notCovers.a).toMatch(/repair of termite damage unless you have a termite bond that includes it \(a bond signed earlier follows its own terms\);/);
    expect(notCovers.a).not.toMatch(/signed repair bond/);
  });

  test('transfer answer says agreement, not guarantee', () => {
    const faq = guide.faq.find((f) => f.q.startsWith('What are the term options'));
    expect(faq.a).toContain('Your agreement is transferable to a new homeowner');
    expect(faq.a).not.toContain('The guarantee is transferable');
  });

  // Owner 2026-12-26: "drop the 250". The program agreements ask for an
  // inspection and the new owner's signature; none of them states a fee.
  test('neither the quarterly nor the yearly guide names a transfer fee', () => {
    expect(allText).not.toMatch(/\$250|transfer fee/i);
    for (const copy of [guide, guide.annualMonitoring]) {
      const row = copy.systemBox.rows.find((r) => r[0] === 'Transferable');
      expect(row[1]).toMatch(/transfer inspection and a new signed agreement/);
      const faq = copy.faq.find((f) => f.q.startsWith('What are the term options'));
      expect(faq.a).toMatch(/transfer inspection and their signature on our current agreement/);
    }
  });

  test('no claim about what our technicians use at home', () => {
    expect(allText).not.toMatch(/their own homes/);
  });
});
