// Bid drafting: what is kept from the model's reply, and how the Bid kit answers it. Pure; synthetic values only.
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
const { PDFDocument } = require('pdf-lib');
const { dispatchWithFallback } = require('../services/llm/call');
const { normalize, readDocuments } = require('../services/bid-desk/draft-reader');
const { buildDraftView, acceptsAnswer } = require('../services/bid-desk/draft-view');
const { TOPICS } = require('../services/bid-desk/apartment-wording');

const FILES = [{ name: 'rfq.pdf', pages: 14, attachment_ids: ['a1'] }, { name: 'addendum.pdf', pages: 1 }];
const ask = (over) => ({ kind: 'fact', kit_key: 'none', label: 'Line', detail: '', count: 1, limits: [], draft: '', document: 1, page: 8, quote: 'words', ...over });
const rule = (over) => ({ kind: 'due', label: 'Due', value: 'Jan 22', required: true, document: 1, page: 2, quote: 'words', ...over });
const reqs = (...list) => normalize({ requirements: list.map(ask), rules: [] }, FILES);
const kitRow = (over) => ({ id: `row-${over.item_key}`, kind: 'fact', value: 'x', attested_at: '2026-12-01T00:00:00Z', ...over });
const view = (result, over = {}) => buildDraftView({ result, kitRows: [], today: '2026-12-30', ...over });

describe('what is kept from the reply', () => {
  test('a page the file does not have is dropped, never shown', () => {
    const { requirements, rules } = normalize({ requirements: [ask({ page: 15 })], rules: [rule({ document: 2, page: 2 }), rule({ document: 9, page: 1 })] }, FILES);
    expect([requirements[0].page, rules[0].page, rules[1].page]).toEqual([null, null, null]);
  });
  test('a drafted answer with a number the documents were not quoted on is thrown away', () => {
    const draft = (text) => reqs({ kind: 'narrative', label: 'Plan', draft: text, quote: 'treat 14 parks monthly' }).requirements[0].draft;
    expect(draft('We treat all 14 parks.')).toBe('We treat all 14 parks.');
    expect(draft('We have 20 trucks for 14 parks.')).toBe('');
  });
  test('every site is kept with its own sizes and services, and one-time work by its name, without a tax ID', () => {
    const place = (over) => ({ name: 'North office', address: '1 Sample Way', homes: null, buildings: null, turf_sqft: null, building_sqft: 4200, lot_sqft: null, services: [{ service: 'pest', visits_per_year: null }], ...over });
    const scope = {
      client_name: 'Sample Pines', sites: [place(), place({ name: 'South office', address: 'FEIN 12-3456789', building_sqft: null })],
      one_time: [{ family: 'termite', work: 'Termite pre-treatment', site: 'North office' }, { family: 'pest', work: ' ', site: '' }], other_work: ['Bee relocation', ' '], not_our_work: [],
    };
    const kept = normalize({ requirements: [], rules: [], scope }, FILES).scope;
    expect(kept).toEqual({ ...scope, sites: [place(), place({ name: 'South office', address: '', building_sqft: null })], one_time: [scope.one_time[0]], price_form: [], other_work: ['Bee relocation'] });
  });
  test('the agency\u2019s own price lines keep their unit and amount, and an amount not written stays blank', () => {
    const line = (over) => ({ family: 'lawn', label: 'Product cost', unit: 'lb', quantity: 4200, ...over });
    const scope = { client_name: '', sites: [], one_time: [], other_work: [], not_our_work: [], price_form: [line(), line({ label: 'Application cost', unit: 'acre', quantity: null }), line({ label: 'Freight', unit: 'none', quantity: null }), line({ label: ' ' })] };
    expect(normalize({ requirements: [], rules: [], scope }, FILES).scope.price_form).toEqual([
      line(), line({ label: 'Application cost', unit: 'acre', quantity: null }), line({ label: 'Freight', unit: '', quantity: 1 }),
    ]);
  });
  test('a due date is kept only when it is a real Eastern time that its quote shows', () => {
    const due = (at, quote) => normalize({ requirements: [], rules: [], due: { at, document: 1, page: 2, quote } }, FILES).due;
    expect(due('2027-01-22T14:00', 'Friday, January 22, 2027, AT 2:00 P.M.')).toEqual({ at: '2027-01-22T14:00', document: 1, page: 2, quote: 'Friday, January 22, 2027, AT 2:00 P.M.' });
    for (const quote of ['01/22/27 by 2 PM', 'Jan. 22, 2027 at 1400 hours', '2:00 p.m. on 22 January 2027', 'January 22nd, 2027, 2:00 PM (14:00)']) expect(due('2027-01-22T14:00', quote)).toMatchObject({ at: '2027-01-22T14:00' });
    expect(due('2027-01-22T12:00', 'January 22, 2027 at 12:00 noon')).toMatchObject({ at: '2027-01-22T12:00' });
    for (const [at, quote] of [
      ['', 'January 22, 2027'], ['2027-01-22T14:00', 'January 22 at 2:00 PM'], ['2027-01-22T14:00', 'February 22, 2027 at 2:00 PM'], ['2027-01-22T14:00', 'January 22, 2027'],
      ['2027-01-22T14:59', 'January 22, 2027 at 2:00 PM'], ['2027-01-22T02:00', 'January 22, 2027 at 2:00 PM'], ['2027-01-22T14:00', 'January 22, 2027 at 2:00'],
      ['2027-01-22T14:00', 'Questions January 10, 2027, 5 PM. Bids January 22, 2027, 2 PM'], ['2027-01-22T12:00', 'January 22, 2027 at 12:00 midnight'],
      ['2027-02-30T14:00', 'February 30, 2027 at 2:00 PM'], ['2027-03-14T02:30', 'March 14, 2027 at 2:30 AM'],
    ]) expect(due(at, quote)).toBeNull();
    expect(normalize({ requirements: [], rules: [] }, FILES).due).toBeNull();
  });
  test('a day written with no time is due at 5 PM, and with no year it is the next one after the email', () => {
    const sent = new Date('2026-07-15T18:00:00Z');
    const due = (at, quote, from = sent) => normalize({ requirements: [], rules: [], due: { at, document: 1, page: 2, quote } }, [{ ...FILES[0], sent: from }]).due;
    for (const [at, quote] of [
      ['2026-07-20T17:00', 'close of business on Monday, July 20'], ['2026-07-20T17:00', 'Proposals are due July 20, 2026'], ['2026-07-20T17:00', 'by 7/20'],
      ['2026-07-20T14:00', 'July 20th at 2 PM'], ['2026-07-20T14:00', 'July 20, 2 PM (7/20/26, 14:00)'], ['2026-07-20T12:00', 'July 20 - 12 noon'], ['2026-07-20T17:00', 'COB Mon., July 20'], ['2026-07-23T17:00', 'Thurs July 23, 2026'], ['2026-07-20T17:00', 'due on 20 July 2026'],
    ]) expect(due(at, quote)).toMatchObject({ at, quote });
    expect(due('2027-07-20T17:00', 'close of business on Monday, July 20')).toMatchObject({ at: '2026-07-20T17:00' });
    expect(due('2026-01-08T17:00', 'due January 8', new Date('2026-12-20T18:00:00Z'))).toMatchObject({ at: '2027-01-08T17:00' });
    for (const [at, quote, from] of [
      ['2026-07-20T17:00', 'close of business on Tuesday, July 20'], ['2026-07-20T17:00', 'close of business on Monday, July 20', null], ['2026-07-21T17:00', 'close of business on July 20'],
      ['2026-07-20T14:00', 'July 20, 2026'], ['2026-07-20T17:00', 'July 20, 2026 at midnight'], ['2026-07-20T17:00', "July 20, 2026 at 2 o'clock"], ['2026-07-20T17:00', 'July 20, 2026 at two p.m.'],
      ['2026-07-20T17:00', 'before July 20, 2026'], ['2026-07-20T17:00', 'the morning of July 20, 2026'], ['2026-07-20T17:00', 'Questions July 17, bids July 20'], ['2026-07-20T17:00', 'July 20 to 22'], 
      ['2026-07-20T17:00', 'Monday, July 20 or July 21'], ['2026-07-20T17:00', 'Questions July 17, bids July 20, 2026'], ['2026-07-20T14:00', 'July 20 or 21 at 2 PM'],
      ['2026-07-20T14:00', 'July 20, 2026 or 7/21 at 2 PM'], ['2026-07-20T17:00', 'July 20, 2026 at four in the afternoon'], ['2026-07-20T17:00', 'July 20, 2026 at four'],
      ['2026-07-20T17:00', 'July 20, 2026 by mid-day'], ['2026-07-20T17:00', 'opening of business July 20, 2026'],
      ['2026-07-21T17:00', 'Mon, July 21'], ['2026-07-21T17:00', 'Mon. July 21, 2026'], ['2026-07-21T14:00', 'Monday, July 21, 2026 at 2 PM'], ['2026-07-20T17:00', 'Mon or Tues, July 20'], ['2026-07-20T17:00', 'before Mon, July 20'],
      ['', 'July 20, 2026'],
    ]) expect(due(at, quote, from)).toBeNull();
  });
  test('a tax ID in the reply is never kept, and a repeat is listed once', () => {
    const { requirements } = reqs({ label: 'Plan', detail: 'FEIN 12-3456789' }, { label: 'plan' });
    expect(requirements).toHaveLength(1);
    expect(requirements[0].detail).toBe('');
  });
  test('insurance asked for in two places keeps every limit, the highest of each, with its own page', () => {
    const paper = { kind: 'document', kit_key: 'insurance_certificate', label: 'Insurance' };
    const asked = reqs({ ...paper, page: 5, limits: [{ key: 'glAggregate', dollars: 1000000 }] }, { ...paper, page: 6, limits: [{ key: 'autoCombinedSingle', dollars: 2000000 }, { key: 'glAggregate', dollars: 500000 }] });
    expect(asked.requirements).toHaveLength(1);
    expect(asked.requirements[0].limits.map((limit) => [limit.key, limit.dollars, limit.page])).toEqual([['glAggregate', 1000000, 5], ['autoCombinedSingle', 2000000, 6]]);
    const kitRows = [kitRow({ item_key: 'insurance_certificate', kind: 'document', has_file: true, expires_on: '2027-12-01', limits: { glAggregate: 1000000, autoCombinedSingle: 1000000 } })];
    expect(view(asked, { kitRows }).missing[0]).toMatchObject({ alert: true, page: 6, fact: 'They ask for $2,000,000. Ours says $1,000,000.' });
  });
  test('workers’ comp that must be statutory is missing when ours is exempt, and Done cannot hide it', () => {
    const paper = reqs({ kind: 'document', kit_key: 'insurance_certificate', label: 'Insurance', limits: [{ key: 'workersComp', dollars: 0 }, { key: 'umbrella', dollars: 0 }] });
    expect(paper.requirements[0].limits.map((limit) => limit.key)).toEqual(['workersComp']);
    const ours = (limits) => view(paper, {
      kitRows: [kitRow({ item_key: 'insurance_certificate', kind: 'document', has_file: true, expires_on: '2027-12-01', limits })],
      answers: { [paper.requirements[0].id]: { value: 'Done', label: 'Insurance' } },
    });
    expect(ours({ workersComp: 'exempt' }).missing[0]).toMatchObject({ alert: true, fact: 'They ask for workers’ comp. Ours says exempt.' });
    expect(ours({}).missing[0].fact).toBe('They ask for workers’ comp. Ours says nothing.');
    expect(ours({ workersComp: 'statutory' }).missing).toEqual([]);
  });
  test('two prices with one label are two lines, and a typed price stays with its own terms in any order', () => {
    const [north, south] = ['North park', 'South park'].map((detail) => ({ kind: 'price', label: 'Per visit', detail }));
    const first = reqs(north, south, south);
    expect(first.requirements).toHaveLength(2);
    const answers = { [first.requirements[0].id]: { value: '$90', label: 'Per visit, North park' } };
    const again = view(reqs(south, north), { answers });
    expect(again.answers).toMatchObject([{ name: 'Per visit, North park', value: '$90' }]);
    expect(again.missing).toMatchObject([{ fact: 'South park', step: 'price' }]);
    // The addendum drops North park: its price is kept under its own name and South park still needs one.
    const changed = view(reqs(south), { answers });
    expect([changed.answers[0].name, changed.missing[0].fact]).toEqual(['Per visit, North park', 'South park']);
  });
  test('the most references asked for wins', () => {
    expect(reqs({ kind: 'reference', count: 3 }, { kind: 'reference', count: 5 }).requirements).toMatchObject([{ count: 5 }]);
  });
});

describe('the order the agency set', () => {
  const part = (over) => ({ title: 'Licenses', asks: 'Copies of every license', points: '20', signed: false, document: 1, page: 9, quote: 'words', ...over });
  const read = (packet, ...list) => normalize({ requirements: list.map(ask), rules: [], packet }, FILES);
  test('a part nothing was listed for is asked for by its own name, so it cannot go out blank', () => {
    const { requirements, packet } = read({ sections: [part(), part({ title: 'Training' })], separate_price: true }, { label: 'License number', section: 1 }, { label: 'Fax', section: 0 }, { label: 'Pager', section: 7 });
    expect(packet).toMatchObject({ separate_price: true, sections: [{ number: 1, title: 'Licenses', points: '20', page: 9 }, { number: 2, title: 'Training' }] });
    expect(requirements.map((req) => [req.label, req.section])).toEqual([['License number', 1], ['Fax', undefined], ['Pager', undefined], ['Training', 2]]);
    expect(view({ requirements, rules: [] }).missing.find((gap) => gap.name === 'Training')).toMatchObject({ step: 'write', fact: 'Copies of every license' });
  });
  test('a bid that sets no order keeps nothing about one', () => {
    expect(read({ sections: [], separate_price: false }, { label: 'Fax', section: 0 })).not.toHaveProperty('packet');
    expect(read({ sections: [], separate_price: true }, { label: 'Fax', section: 0 }).packet).toEqual({ sections: [], separate_price: true });
  });
});

describe('our approved words for apartment buildings', () => {
  const plan = (over, apartments = true) => normalize({ requirements: [ask({ kind: 'narrative', label: 'Pest methods', quote: 'answer calls within 24 hours', ...over })], rules: [], scope: { client_name: '', apartments, sites: [], one_time: [], other_work: [], not_our_work: [] } }, FILES);
  const topics = ['roaches', 'bed_bugs', 'made_up'];
  test('what they require comes first, then our words exactly, one topic after the other', () => {
    const [answer] = view(plan({ topics, draft: 'We answer calls within 24 hours.' })).answers;
    expect(answer.value).toBe(`We answer calls within 24 hours.\n\n${TOPICS.bed_bugs.words}\n\n${TOPICS.roaches.words}`);
    expect(view(plan({ topics })).answers[0].value).toBe(`${TOPICS.bed_bugs.words}\n\n${TOPICS.roaches.words}`);
  });
  test('a bid for anything else, or a line that is not a written answer, never gets them', () => {
    expect(view(plan({ topics }, false)).missing[0]).toMatchObject({ name: 'Pest methods', step: 'write' });
    expect(view(plan({ topics, kind: 'price' })).missing[0]).toMatchObject({ step: 'price' });
  });
  test('when what they require could not be drafted, our words wait in the box and the line stays missing', () => {
    const { missing, answers } = view(plan({ topics: ['rodents'], draft: 'We answer calls within 9 hours.' }));
    expect(answers).toEqual([]);
    expect(missing[0]).toMatchObject({ step: 'write', start: TOPICS.rodents.words });
  });
  test('typing replaces them', () => {
    const result = plan({ topics });
    expect(view(result, { answers: { [result.requirements[0].id]: { value: 'Ours', label: 'x' } } }).answers[0].value).toBe('Ours');
  });
  test('the owner’s three rules are in the words', () => {
    expect(TOPICS.bed_bugs.words).toContain('This visit is always a treatment.');
    expect(TOPICS.roaches.words).toContain('never on or near bait');
    expect(TOPICS.rodents.words).toContain('at each scheduled visit, and when anyone reports');
  });
});

describe('how the kit answers', () => {
  const name = reqs({ kit_key: 'legal_name', label: 'Legal name' });
  test('only a signed-off item answers; an unsigned one is missing and says why', () => {
    expect(view(name, { kitRows: [kitRow({ item_key: 'legal_name', value: 'Sample LLC' })] }).answers[0]).toMatchObject({ value: 'Sample LLC', source: 'kit', page: 8 });
    const open = view(name, { kitRows: [kitRow({ item_key: 'legal_name', value: 'Sample LLC', attested_at: null })] });
    expect(open.answers).toEqual([]);
    expect(open.missing[0]).toMatchObject({ fact: 'Not signed off', step: 'kit', kit_item: 'row-legal_name' });
    expect(view(name).missing[0]).toMatchObject({ fact: 'Not in the kit', kit_item: 'legal_name' });
  });
  test('an insurance limit we fall short of is missing in red, and Done cannot hide it', () => {
    const paper = reqs({ kind: 'document', kit_key: 'insurance_certificate', label: 'Insurance', limits: [{ key: 'glAggregate', dollars: 2000000 }] });
    const kitRows = [kitRow({ item_key: 'insurance_certificate', kind: 'document', has_file: true, expires_on: '2027-12-01', limits: { glAggregate: 1000000 } })];
    const answers = { [paper.requirements[0].id]: { value: 'Done', label: 'Insurance' } };
    expect(view(paper, { kitRows, answers }).missing[0]).toMatchObject({ alert: true, fact: 'They ask for $2,000,000. Ours says $1,000,000.' });
    kitRows[0].limits.glAggregate = 2000000;
    expect(view(paper, { kitRows }).missing[0]).toMatchObject({ step: 'done', fact: 'Get a new one for this bid' });
    expect(view(paper, { kitRows, answers }).answers[0]).toMatchObject({ source: 'done' });
  });
  test('a paper that runs out before the due date is missing', () => {
    const paper = reqs({ kind: 'document', kit_key: 'business_license_copy', label: 'License' });
    const kitRows = [kitRow({ item_key: 'business_license_copy', kind: 'document', has_file: true, expires_on: '2027-01-10' })];
    expect(view(paper, { kitRows, dueDay: '2027-01-22' }).missing[0].fact).toBe('Expires before the due date');
  });
  test('references count only when ready, against the number asked for', () => {
    const refs = reqs({ kind: 'reference', label: 'References', count: 3 });
    const ref = (n, over = {}) => ({ ...kitRow({ item_key: 'reference', kind: 'reference', permission_on: '2026-12-01' }), id: `ref-${n}`, ...over });
    expect(view(refs, { kitRows: [ref(1), ref(2), ref(3, { permission_on: null })] }).missing[0]).toMatchObject({ fact: '2 of 3 ready', kit_item: 'ref-3' });
    expect(view(refs, { kitRows: [ref(1), ref(2), ref(3)] }).answers).toHaveLength(1);
  });
  test('a price is never filled in, and a tax ID blank is left to the pen', () => {
    const result = reqs({ kind: 'price', label: 'Price per visit', draft: '$900' }, { kind: 'tax_id', label: 'FEIN' });
    expect(view(result)).toMatchObject({ missing: [{ name: 'Price per visit', step: 'price' }], answers: [], rules: [{ label: 'FEIN', value: 'Write it on the form by hand' }] });
    expect(acceptsAnswer(result.requirements[1], '1')).toBe(false);
  });
  test('typing for a line the new read words differently is kept', () => {
    expect(view(name, { answers: { 'price:old': { value: '$5', label: 'Old price' } } }).answers).toEqual([expect.objectContaining({ name: 'Old price', value: '$5' })]);
  });
});

describe('before the paid read', () => {
  const pdf = async (pages) => { const doc = await PDFDocument.create(); for (let i = 0; i < pages; i += 1) doc.addPage(); return Buffer.from(await doc.save()); };
  beforeEach(() => dispatchWithFallback.mockReset());
  test('too many pages, or a file that will not open, is refused without paying', async () => {
    await expect(readDocuments([{ name: 'big.pdf', data: await pdf(121) }])).rejects.toThrow('121 pages. The limit is 120');
    await expect(readDocuments([{ name: 'bad.pdf', data: Buffer.from('%PDF-nope') }])).rejects.toThrow('bad.pdf could not be opened');
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });
  test('the model gets the files and nothing from the kit; a miss says so in plain words', async () => {
    dispatchWithFallback.mockResolvedValue({ ok: false });
    await expect(readDocuments([{ name: 'rfq.pdf', data: await pdf(2) }])).rejects.toThrow('Try again');
    const [, payload] = dispatchWithFallback.mock.calls[0];
    expect(payload.text).toBe('The files, in order:\n1. rfq.pdf (2 pages)');
    expect(payload.documents).toHaveLength(1);
  });
  test('the same bytes are read once; a revision with the same name is read too; a tax ID in a name goes nowhere', async () => {
    const [first, revised] = [await pdf(2), await pdf(3)];
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { requirements: [], rules: [rule()] } });
    const { documents } = await readDocuments([
      { name: 'rfq.pdf', data: first, attachment_id: 'a1' }, { name: 'rfq.pdf', data: revised, attachment_id: 'a2' },
      { name: 'rfq.pdf', data: first, attachment_id: 'a3' }, { name: 'W9_12-3456789.pdf', data: await pdf(1) },
    ]);
    expect(documents).toEqual([
      { name: 'rfq.pdf', pages: 2, attachment_ids: ['a1', 'a3'] }, { name: 'rfq.pdf', pages: 3, attachment_ids: ['a2'] }, { name: 'File 3.pdf', pages: 1, attachment_ids: [] },
    ]);
    expect(JSON.stringify(dispatchWithFallback.mock.calls[0][1])).not.toContain('3456789');
    await expect(readDocuments([{ name: 'W9_12-3456789.pdf', data: Buffer.from('nope') }])).rejects.toThrow('File 1.pdf could not be opened');
  });
});

test('the kit, not the model, says whether an item is a fact, a paper or a reference', () => {
  const kinds = reqs(
    { kind: 'document', kit_key: 'legal_name', label: 'Legal name' }, { kind: 'fact', kit_key: 'w9', label: 'W-9' },
    { kind: 'document', kit_key: 'reference', label: 'References', count: 3 }, { kind: 'narrative', kit_key: 'ipm_plan', label: 'Plan' },
  ).requirements.map(({ kind, kit_key: key }) => [kind, key]);
  expect(kinds).toEqual([['fact', 'legal_name'], ['document', 'w9'], ['reference', null], ['narrative', null]]);
});
