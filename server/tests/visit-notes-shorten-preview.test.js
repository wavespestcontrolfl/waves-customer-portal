// The saved-note preview: what never reaches the AI, when the original is kept, and the spending cap.
const {
  noteBody, skipReason, shortenNote, sortNotes, preview, parseArgs, assertReadOnly, SPEND_CAP_USD,
} = require('../../ops/agents/visit-notes-shorten-preview');
const { redactFreeTextAccessCodes } = require('../services/technician-visit-scope');

const redact = (codes = []) => (text) => redactFreeTextAccessCodes(text, codes);
const NOTE = 'Unit B is behind the house. From the front, use the walkway on the left-hand side. Coordinate access with tenant Sam.';
const FACTS = ['Unit B: Behind house, left walkway', 'Access: Tenant Sam'];
const usage = { input_tokens: 600, output_tokens: 200 };
const answers = (...jsons) => {
  const ask = jest.fn();
  jsons.forEach((json) => ask.mockResolvedValueOnce({ ok: true, json, usage }));
  return ask;
};

describe('what never reaches the AI', () => {
  test.each([
    ['a labeled gate code', 'Please use the side entrance by the pool, the gate code is 4545 and it sticks a bit'],
    ['a bare number', 'Go around the back of the building and enter 731 on the panel next to the blue door there'],
    ['a spaced number', 'Go around the back of the building and press 4 5 4 5 on the panel next to the blue door'],
    ['a worded code', 'The keypad is by the garage and the password is the name of our dog, please ask me for it'],
    ['a phone number', 'Please call my daughter before you arrive at the house, her number is 941-555-0100 thanks'],
  ])('%s', (_name, body) => expect(skipReason(body, redact())).toBe('code'));

  test('a code stored on the profile, even as a plain word', () => {
    const body = 'Tell the guard at the front entrance the word bluebird and then drive to the second building';
    expect(skipReason(body, redact())).toBeNull();
    expect(skipReason(body, redact(['bluebird']))).toBe('code');
  });

  test.each([
    'Please do not spray near the koi pond or the vegetable garden along the back fence of the yard',
    'My daughter has asthma so please let us know well before you start treating inside of the house',
    'There are two toddlers who nap in the front bedroom in the afternoon so keep that door closed please',
  ])('a safety note: %s', (body) => expect(skipReason(body, redact())).toBe('safety'));
});

test('sorts every note field, dropping the call date, and never lists a skipped one', () => {
  const out = sortNotes([{
    customer_id: 'c1', access_notes: `[call Wed Aug 12] ${NOTE}`, pet_details: 'Two cats',
    special_instructions: '[call 2026-11-02] Do not spray: koi pond, vegetable garden and the fruit trees by the back fence',
    chemical_sensitivity_details: NOTE,
  }], () => redact());
  expect(out).toEqual({ eligible: [{ customerId: 'c1', field: 'access_notes', body: NOTE }], short: 1, safety: 1, code: 0 });
  expect(noteBody('[call 2026-12-01] A\n\n[call 2026-12-02] B')).toBe('A\nB');
});

describe('when the original is kept', () => {
  test('a short version that passes both checks is used', async () => {
    const ask = answers({ facts: FACTS }, { dropped: [], added: [] });
    expect(await shortenNote(NOTE, ask)).toMatchObject({ facts: FACTS, kept: null });
    expect(ask).toHaveBeenCalledTimes(2);
  });
  test.each([
    ['a dropped fact', { dropped: ['left-hand side'], added: [] }, /dropped: left-hand side/],
    ['an added step', { dropped: [], added: ['call ahead'] }, /added: call ahead/],
    ['a malformed check', {}, /did not finish/],
  ])('%s', async (_name, check, why) => {
    expect((await shortenNote(NOTE, answers({ facts: FACTS }, check))).kept).toMatch(why);
  });
  test.each([
    ['no label', ['Behind house, left walkway'], /labeled/],
    ['an invented number', ['Unit B: Behind house, door 2'], /number/],
    ['nothing back', [], /no usable/],
    ['no shorter', Array(5).fill('Unit B: Behind house, left walkway'), /not shorter/],
  ])('%s, without paying for the check', async (_name, facts, why) => {
    const ask = answers({ facts });
    expect((await shortenNote(NOTE, ask)).kept).toMatch(why);
    expect(ask).toHaveBeenCalledTimes(1);
  });
  test('a failed AI call', async () => {
    const ask = jest.fn().mockResolvedValue({ ok: false, reason: 'anthropic_529' });
    expect(await shortenNote(NOTE, ask)).toEqual({ facts: null, kept: 'AI call failed (anthropic_529)', usd: 0 });
  });
});

test('starts no further note once the spending cap is reached', async () => {
  const ask = jest.fn().mockResolvedValue({ ok: false, reason: 'x', usage: { output_tokens: (SPEND_CAP_USD / 2) * 1e5 } });
  const tally = await preview(Array(20).fill({ customerId: 'c1', field: 'access_notes', body: NOTE }), ask, () => {});
  expect(tally.tried).toBe(2);
});

test('takes at most 20 notes and refuses unknown options', () => {
  expect(parseArgs([])).toEqual({ count: false, limit: 20 });
  expect(() => parseArgs(['--limit=21'])).toThrow(/1 to 20/);
  expect(() => parseArgs(['--execute'])).toThrow(/unknown option/);
});

test('stops unless the database connection is read-only', async () => {
  const db = (value) => ({ raw: async () => ({ rows: [{ transaction_read_only: value }] }) });
  await expect(assertReadOnly(db('on'))).resolves.toBeUndefined();
  await expect(assertReadOnly(db('off'))).rejects.toThrow(/not read-only/);
});
