// The sentences Waves says in the glasses, and the push that carries them.
const { composeMessage, countLine } = require('../services/spoken-alert-words');
const { buildApnsPayload } = require('../services/apns');

const text = (n, code, body = 'Words', who = 'Jane') => ({ id: `text:SM${n}`, code, customer: who, who, body });
const say = (...items) => composeMessage(items).sentences.map((sentence) => sentence.say);

test.each([
  [[text(1, 'way_in', 'The gate is open')], 'Jane texted about the gate.'],
  [[text(1, 'way_in', 'We are locked out')], 'Jane texted about getting in.'],
  [[text(1, 'bill')], 'Jane texted about a bill or a price.'],
  [[text(1, 'photo')], 'Jane sent a photo.'],
  [[text(1, 'about_photo', 'Can you send a photo?')], 'Jane texted about a photo.'],
  [[text(1, 'none')], 'Jane texted. Press twice to hear it.'],
  [[text(1, 'pet'), text(2, 'time')], 'Jane sent 2 texts. The last is about the time.'],
  [[text(1, 'pet'), text(2, 'photo')], 'Jane sent 2 texts. The last is a photo.'],
  [[text(1, 'pet'), text(2, 'none')], 'Jane sent 2 texts. Press twice to hear them.'],
  [[{ id: 'call:1', code: 'missed', customer: 'c', who: 'Jane' }], 'You missed a call from Jane.'],
  [[{ id: 'call:1', code: 'missed', customer: 'c', who: 'Jane' }, { id: 'call:2', code: 'missed', customer: 'c', who: 'Jane' }], 'You missed 2 calls from Jane.'],
  [[{ id: 'report:1', code: 'open', customer: 'c', who: 'Jane' }], 'The report for Jane is not sent yet.'],
  [[{ id: 'house:pet:c', code: 'pet', customer: 'c', say: 'Pets: two dogs.' }], 'Pets: two dogs.'],
])('%j', (items, sentence) => expect(say(...items)).toEqual([sentence]));

test('the texts of one person share a place; a second person keeps their own', () => {
  const { sentences, items, dropped } = composeMessage([text(1, 'pet'), text(2, 'work', 'Ants', 'Tom'), text(3, 'time')]);
  expect(sentences.map((sentence) => sentence.ids)).toEqual([['text:SM1', 'text:SM3'], ['text:SM2']]);
  expect(items.map((item) => item.id)).toEqual(['text:SM1', 'text:SM3', 'text:SM2']);
  expect(dropped).toBe(0);
});

test('a photo without words has nothing to read out', () => {
  expect(composeMessage([text(1, 'photo', '')]).sentences[0]).not.toHaveProperty('more');
});

test('whatever customers send, the push stays under the 4 KB Apple takes', () => {
  const items = Array.from({ length: 12 }, (_, n) => text(n, 'none', '"🏠\n é '.repeat(300), `Person${n}`));
  const { sentences, items: kept, dropped } = composeMessage(items);
  expect(kept.length + dropped).toBe(12);
  for (const sentence of sentences) {
    expect(sentence.say.length).toBeLessThanOrEqual(120);
    expect(sentence.more.length).toBeLessThanOrEqual(600);
    expect(sentence.more).toMatch(/The rest is on your phone\.$/);
  }
  const payload = buildApnsPayload({ title: 'Waves', body: countLine(kept), silent: true, speak: { v: 1, items: sentences } });
  expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(4096);
});

test('a later text that pressing twice could not read out in full is not in the group, and stays for later when it does not fit', () => {
  const { sentences } = composeMessage([text(1, 'pet', 'long words '.repeat(50)), text(2, 'time', 'Sorry, come at 3 instead of 2, please and thank you so much for that')]);
  expect(sentences.map((sentence) => sentence.ids)).toEqual([['text:SM1'], ['text:SM2']]);
  expect(sentences[1].more).toContain('come at 3 instead of 2');
});

test('a private text: its topic only, on its own, and its words nowhere', () => {
  const secret = { id: 'text:SM2', code: 'bill', customer: 'Jane', who: 'Jane', private: true };
  const { sentences } = composeMessage([text(1, 'none', 'Hello'), secret, { ...secret, id: 'text:SM3', code: 'none' }]);
  expect(sentences).toEqual([
    { ids: ['text:SM1'], say: 'Jane texted. Press twice to hear it.', more: 'Jane wrote: Hello' },
    { ids: ['text:SM2', 'text:SM3'], say: 'Jane sent 2 texts. Read them on your phone.' },
  ]);
});

test('a correction is never read before what it corrects', () => {
  const { sentences } = composeMessage([text(1, 'pet', 'a '.repeat(250)), text(2, 'time', 'b '.repeat(70)), text(3, 'time', 'No, at 4')]);
  expect(sentences.map((sentence) => sentence.ids)).toEqual([['text:SM1'], ['text:SM2', 'text:SM3']]);
  const secret = { id: 'text:SM2', code: 'way_in', customer: 'Jane', who: 'Jane', private: true };
  expect(composeMessage([text(1, 'none', 'Hello'), secret, text(3, 'none', 'Bye')]).sentences.map((sentence) => sentence.ids))
    .toEqual([['text:SM1'], ['text:SM2'], ['text:SM3']]);
});

test('a hundred texts from one person: the push stays small, and what did not fit stays unheard', () => {
  const items = Array.from({ length: 100 }, (_, n) => text(`${n}`.padStart(32, 'a'), 'pet', 'Hi'));
  const { sentences, items: kept, dropped } = composeMessage(items);
  expect(kept.length + dropped).toBe(100);
  expect(dropped).toBeGreaterThan(0);
  expect(sentences.flatMap((sentence) => sentence.ids)).toEqual(kept.map((item) => item.id));
  expect(Math.max(...sentences.map((sentence) => sentence.ids.length))).toBe(10);
  expect(Buffer.byteLength(JSON.stringify(sentences))).toBeLessThanOrEqual(3000);
});

test('the push: a quiet alert that wakes the app, with counts only where the screen shows them', () => {
  const items = [text(1, 'way_in', 'The gate code is 4821'), text(2, 'pet'), { id: 'house:pet:c', code: 'pet', say: 'Pets: two dogs' }, { id: 'report:1', code: 'open', who: 'Jane' }];
  const { aps, speak } = buildApnsPayload({ title: 'Waves', body: countLine(items), silent: true, speak: { v: 1, items: composeMessage(items).sentences } });
  expect(aps).toEqual({ alert: { title: 'Waves', body: '2 texts, 1 house note, 1 open report' }, 'interruption-level': 'passive', 'content-available': 1 });
  expect(speak.items[0].say).toContain('Jane');
});

test('every other alert is as it was', () => {
  expect(buildApnsPayload({ title: 'A', body: 'B' })).toEqual({ aps: { alert: { title: 'A', body: 'B' }, sound: 'default' } });
});
