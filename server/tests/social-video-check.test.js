/** What holds a social video back from posting. The models are fakes; every way they can fail must hold it. */
const mockAsk = jest.fn();
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: mockAsk }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { checkVideo } = require('../services/social-videos/check');

const frames = Array.from({ length: 30 }, (_, i) => ({ number: i + 1, at: i / 2, data: 'x' }));
const words = (text) => text.split(' ').map((word, i) => ({ text: word, start: i, end: i + 0.5 }));
const customer = { first_name: 'Dana', last_name: 'Okafor', address_line1: '1204 Test Ln' };
const COPY = { headline: 'Wasps by the door', caption: 'A nest came down today. #swfl', said: [] };
const hit = (frame, over) => ({ frame, kind: 'license_plate', left: 0.4, top: 0.5, right: 0.6, bottom: 0.6, ...over });

// Answers as the real dispatcher does: an answer the caller's own check refuses is no answer.
let pictures;
let copy;
const check = (text = 'We took a wasp nest down', kept = undefined) => checkVideo({ frames, words: words(text), customer, copy: kept });
const texts = async (text) => (await check(text)).said.map((problem) => problem.text);

beforeEach(() => {
  pictures = () => ({ found: [] });
  copy = () => COPY;
  mockAsk.mockReset().mockImplementation(async (_policy, payload, { validate }) => {
    const json = payload.laneId === 'social_video_pictures' ? pictures(payload) : copy(payload);
    return json && !validate({ json }) ? { ok: true, json } : { ok: false };
  });
});

it('passes a clean video with its headline and caption, having sent every frame', async () => {
  expect(await check()).toEqual({ headline: COPY.headline, caption: COPY.caption, said: [], seen: [] });
  const sent = mockAsk.mock.calls.filter(([, payload]) => payload.images).flatMap(([, payload]) => payload.images.map((image) => image.label));
  expect(sent).toEqual(frames.map((frame) => `Frame ${frame.number}`));
});

it('makes one problem of a thing seen in a row, with a box around all of it, and another when it comes back', async () => {
  pictures = ({ images }) => ({ found: images.length === 24 ? [hit(3), hit(4, { left: 0.3 }), hit(20)] : [] });
  const { seen: problems } = await check();
  expect(problems.map(({ text, at, until }) => [text, at, until])).toEqual([['License plate', 1, 1.5], ['License plate', 9.5, 9.5]]);
  expect(problems[0].box.x).toBe(0.3);
  expect(problems[0].box.w).toBeCloseTo(0.3);
});

it('covers the whole frame when the edges make no sense', async () => {
  pictures = ({ images }) => ({ found: images.length === 24 ? [hit(1, { left: 412, right: 630 })] : [] });
  expect((await check()).seen[0].box).toEqual({ x: 0, y: 0, w: 1, h: 1 });
});

it('has no answer when any picture read fails or answers about a frame it was not sent', async () => {
  pictures = ({ images }) => (images.length === 24 ? { found: [] } : null);
  expect(await check()).toBeNull();
  pictures = () => ({ found: [hit(99)] });
  expect(await check()).toBeNull();
});

it('has no answer when the word check fails, points at words that were not said, or writes a claim', async () => {
  for (const answer of [null, { ...COPY, said: [{ kind: 'name', first_word: 2, last_word: 40 }] }, { ...COPY, caption: 'Guaranteed 100% effective.' }, { ...COPY, headline: 'Guaranteed 100% effective' }]) {
    copy = () => answer;
    expect(await check()).toBeNull();
  }
});

it('keeps what the word check answered before, asking only about the pictures', async () => {
  const kept = { headline: 'Wasps', caption: 'A nest.', said: [{ text: 'Name said', at: 1, until: 2 }] };
  expect(await check('Hello Bob', kept)).toEqual({ ...kept, seen: [] });
  expect(mockAsk.mock.calls.every(([, payload]) => payload.images)).toBe(true);
});

it("finds the customer's name and house number itself, and sends neither", async () => {
  expect(await texts("Here at Dana's place 1204 today")).toEqual(["Customer's name", 'Address']);
  await check();
  const sent = JSON.stringify(mockAsk.mock.calls.slice(-3).map(([, payload]) => payload));
  expect(sent).not.toMatch(/Dana|Okafor|1204/);
});

it('says what was said and when, quoting a claim', async () => {
  copy = () => ({ ...COPY, said: [{ kind: 'code', first_word: 1, last_word: 2 }, { kind: 'claim', first_word: 3, last_word: 5 }] });
  const { said: problems } = await check('Gate 4471 this always works');
  expect(problems).toEqual([{ text: 'Code said', at: 0, until: 1.5 }, { text: '“this always works”', at: 2, until: 4.5 }]);
});

it('finds a promise the model missed', async () => {
  expect(await texts('This is guaranteed 100% effective')).toEqual(['Price or promise said']);
});
