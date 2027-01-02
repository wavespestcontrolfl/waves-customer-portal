// One report per stop: the paragraph is made of sentences the reports already print, and none of them is lost.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { asStopReport, sentencesOf, takeLead } = require('../services/service-report/stop-one-report');

const section = (key, text) => ({ key, title: key, paragraphs: [text] });
const PEST = ['We saw ants by the back door.', 'We sprayed a band around the foundation.', 'You may see more ants for a few days.', 'If ants are still there, text or call us.'];
const pest = (over = {}) => ({
  serviceType: 'Quarterly Pest Control Service', summary: PEST.join(' '), summarySource: 'technician_report',
  reportSections: ['whatWeFound', 'whatWeDid', 'whatToExpect', 'whatsNext'].map((key, i) => section(key, PEST[i])),
  pestReportV2: { status: { tone: 'good' }, aiSummary: { headline: null, body: PEST.join(' ') } }, ...over,
});
const LAWN = ['We fed the St. Augustine in front.', 'We spot-sprayed 2 patches of sedge.', 'Water it in tonight.'];
const lawn = () => ({ serviceType: 'Monthly Lawn Care Service', summary: LAWN.join(' '), reportV2: {} });
const words = (leads) => leads.map(({ text }) => text).join(' ');
const listed = (...tokens) => tokens.map((token) => ({ name: `${token} service`, reportPath: `/report/${token}` }));

const reports = { lawn, pest };
const route = (over = {}) => ({
  load: jest.fn(async ({ report_view_token: id }) => ({ id })), build: jest.fn(async (record) => reports[record.id]()),
  held: jest.fn(async () => false), seen: jest.fn(async () => {}), track: true, ...over,
});

describe('one report per stop', () => {
  beforeEach(() => { process.env.GATE_ONE_REPORT_PER_STOP = 'true'; });
  afterEach(() => { delete process.env.GATE_ONE_REPORT_PER_STOP; });

  test('two services: one paragraph of what was found and done, and the rest stays with its service, without titles', async () => {
    const deps = route();
    const out = await asStopReport({ ...pest(), sameStopServices: listed('lawn') }, deps);
    expect(words(out.stopReport.paragraph)).toBe([PEST[0], PEST[1], LAWN[0], LAWN[1]].join(' '));
    expect(out.pestReportV2.aiSummary).toMatchObject({ body: `${PEST[2]} ${PEST[3]}`, plain: true });
    expect(out.summary).toBe(`${PEST[2]} ${PEST[3]}`);
    // Still marked as the written report, so the page prints no second "What to expect" card.
    expect(out.reportSections).toEqual([{ key: 'whatsNext', title: null, paragraphs: [`${PEST[2]} ${PEST[3]}`] }]);
    expect(out.sameStopServices).toBeUndefined();
    const [part] = out.stopReport.parts;
    expect(part).toMatchObject({ token: 'lawn', name: 'lawn service', data: { stopPart: true, reviewRequestEligible: false, summary: LAWN[2] } });
    expect(deps.seen).toHaveBeenCalledWith({ id: 'lawn' });
    // The offers and plan cards belong to the opened report only.
    expect(deps.build.mock.calls[0][2]).not.toHaveProperty('composeOffers');
  });

  test('the technician and visit-count cards print once, with the opened report', async () => {
    const cards = { techCareCard: { name: 'Sam' }, protectionStreak: { completedVisits: 3 } };
    const withCards = () => { const data = pest(); return { ...data, pestReportV2: { ...data.pestReportV2, ...cards } }; };
    const out = await asStopReport({ ...withCards(), sameStopServices: listed('other') }, route({ build: async () => withCards() }));
    expect(out.pestReportV2).toMatchObject(cards);
    expect(out.stopReport.parts[0].data.pestReportV2).toMatchObject({ techCareCard: null, protectionStreak: null });
  });

  test('a staff view marks nothing as viewed', async () => {
    const deps = route({ track: false });
    expect((await asStopReport({ ...pest(), sameStopServices: listed('lawn') }, deps)).stopReport.parts).toHaveLength(1);
    expect(deps.seen).not.toHaveBeenCalled();
  });

  test('one service: its whole text as one paragraph, no titles, no stop header', async () => {
    const out = await asStopReport(pest(), route());
    expect(out.stopReport).toBeUndefined();
    expect(out.pestReportV2.aiSummary).toMatchObject({ body: PEST.join(' '), plain: true });
    expect(out.reportSections).toEqual([{ key: 'whatsNext', title: null, paragraphs: [PEST.join(' ')] }]);
  });

  test('a bait station visit on the pest report is in the paragraph; one kept from the customer is not', async () => {
    const card = (body, internalOnly) => ({ type: 'rodent_bait_station', internalOnly, todaysResult: { headline: 'Stations checked', body } });
    const out = await asStopReport(pest({ companionReports: [card('We checked 4 bait stations. We refilled one. Two were eaten.'), card('Staff only.', true)] }), route());
    expect(words(out.stopReport.paragraph)).toBe(`${PEST[0]} ${PEST[1]} We checked 4 bait stations. We refilled one.`);
    expect(out.companionReports[0].todaysResult.body).toBe('Two were eaten.');
    expect(out.companionReports[1].todaysResult.body).toBe('Staff only.');
  });

  test.each([
    ['cannot be read', { build: async () => { throw new Error('down'); } }],
    ['is held', { held: async () => true }],
    ['is staff only', { build: async () => ({ ...lawn(), internalOnly: true }) }],
  ])('a service that %s stays in the list with its link, and is not counted as seen', async (_label, over) => {
    const deps = route(over);
    const out = await asStopReport({ ...pest(), sameStopServices: listed('lawn') }, deps);
    expect(out.stopReport).toBeUndefined();
    expect(out.sameStopServices).toEqual(listed('lawn'));
    expect(deps.seen).not.toHaveBeenCalled();
  });

  test.each(['customer_declined', 'inspection_only'])('a visit that was %s keeps its own page, with links to the rest', async (visitOutcome) => {
    const out = await asStopReport({ ...pest({ visitOutcome }), sameStopServices: listed('lawn') }, route());
    expect(out.stopReport).toBeUndefined();
    expect(out.sameStopServices).toEqual(listed('lawn'));
  });

  test('a service still in progress stays listed beside the finished ones', async () => {
    const busy = { name: 'Mosquito', reportPath: null };
    const out = await asStopReport({ ...pest(), sameStopServices: [...listed('lawn'), busy] }, route());
    expect(out.stopReport.parts).toHaveLength(1);
    expect(out.sameStopServices).toEqual([busy]);
  });

  test("a technician's own note goes up whole, without the name signed under it", () => {
    const note = 'Ants at the door. Sprayed the band. Swept webs.';
    const { lead, report } = takeLead({ summary: `${note} — Adam`, summaryIsOwnNote: true });
    expect(lead).toEqual([{ text: note, ownNote: true }]);
    expect(report).toMatchObject({ summary: null, summaryIsOwnNote: false });
  });

  test.each([['the gate off', {}, 'false'], ['a staff-only report', { internalOnly: true }, 'true'], ['a commercial packet', { commercialPartner: {} }, 'true']])('%s: nothing changes', async (_label, over, gate) => {
    process.env.GATE_ONE_REPORT_PER_STOP = gate;
    const data = { ...pest(over), sameStopServices: listed('lawn') };
    expect(await asStopReport(data, route())).toBe(data);
  });

  test('a street or grass name does not end a sentence', () => {
    expect(sentencesOf('We fed the St. Augustine by Dr. Hill at 0.5 lb. It looked green.')).toEqual(['We fed the St. Augustine by Dr. Hill at 0.5 lb.', 'It looked green.']);
  });
});
