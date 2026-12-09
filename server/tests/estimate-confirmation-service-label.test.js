const { confirmationServiceLabel, bookingServiceFor } = require('../routes/estimate-public');

describe('post-booking confirmation SMS service label', () => {
  test('names the specific one-time service the customer scheduled', () => {
    // Unkeyed specialty labels collapse into the generic Pest Control bucket so
    // 1-visit add-ons never auto-map to 2-visit follow-up packages; a verified
    // catalog key routes German Roach to its dedicated funnel key.
    expect(bookingServiceFor('Pantry Moth Cleanout — 3 Visit Program').label).toBe('Pest Control');
    expect(bookingServiceFor('German Roach Cleanout — 3 Visit Program').label).toBe('Pest Control');
    expect(bookingServiceFor('German Roach Cleanout', { catalogServiceKey: 'german_roach' })).toEqual({ id: 'german_roach', label: 'German Roach Cleanout Service' });

    const oneTimeList = [{ service: 'german_roach', name: 'German Roach Cleanout', price: 450 }];
    expect(confirmationServiceLabel(oneTimeList, { service_interest: 'German Roach Cleanout' }, 'Pest Control'))
      .toBe('German Roach Cleanout');
  });

  test('falls back to estimate service_interest when the one-time row has no name', () => {
    expect(confirmationServiceLabel([{ service: 'pest_initial_roach' }], { service_interest: 'Standalone Cockroach Treatment' }, 'Pest Control'))
      .toBe('Standalone Cockroach Treatment');
  });

  test('falls back to the bucket label when nothing specific is available', () => {
    expect(confirmationServiceLabel([], {}, 'Pest Control')).toBe('Pest Control');
    expect(confirmationServiceLabel(undefined, null, 'Lawn Care')).toBe('Lawn Care');
  });

  test('normalizes whitespace in the chosen label', () => {
    expect(confirmationServiceLabel([{ name: '  German   Roach\tCleanout ' }], {}, 'Pest Control'))
      .toBe('German Roach Cleanout');
  });
});

describe('multi-section itemized jobs confirm as the JOB, not the first section (codex #3521 r13 P2)', () => {
  const { buildOneTimeInvoiceServiceLabel } = require('../routes/estimate-public');
  const sections = [
    { service: 'rodent_exclusion', name: 'Rodent Exclusion — Wire Mesh Points', price: 300 },
    { service: 'rodent_exclusion', name: 'Rodent Exclusion — Bird Boxes', price: 150 },
    { service: 'rodent_exclusion', name: 'Rodent Exclusion — Linear Mesh', price: 140 },
  ];

  test('confirmation copy names the job', () => {
    expect(confirmationServiceLabel(sections, { service_interest: 'Rodent Services' }, 'Rodent Control')).toBe('Rodent Exclusion');
  });

  test('the invoice/acceptance service label names the job', () => {
    expect(buildOneTimeInvoiceServiceLabel({ estimate: {}, estData: {}, pricingBundle: null, oneTimeList: sections })).toBe('Rodent Exclusion');
  });

  test('a lone section-labelled row keeps its full label', () => {
    expect(confirmationServiceLabel([sections[0]], {}, 'Rodent Control')).toBe('Rodent Exclusion — Wire Mesh Points');
  });
});
