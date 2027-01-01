const { score } = require('../scripts/eval-sms-person-check');

const people = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, person: true, kind: 'unhappy' }));
const ordinary = Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, person: false, kind: 'ordinary' }));
const texts = [...people, ...ordinary];
const right = texts.map((text) => (text.person ? 'yes' : 'no'));
const withAnswers = (changes) => right.map((answer, i) => changes[i] ?? answer);

describe('scoring the person check', () => {
  test('all right passes; two missed grumbles pass, three do not', () => {
    expect(score(texts, right).passed).toBe(true);
    expect(score(texts, withAnswers({ 0: 'no', 1: 'no' })).passed).toBe(true);
    expect(score(texts, withAnswers({ 0: 'no', 1: 'no', 2: 'no' })).passed).toBe(false);
  });

  test.each(['harm', 'legal', 'dispute', 'cancel'])('one missed %s text fails', (kind) => {
    const set = [{ id: 'x', person: true, kind }, ...texts.slice(1)];
    expect(score(set, withAnswers({ 0: 'no' }))).toMatchObject({ passed: false, missed: [{ id: 'x' }] });
  });

  test('a check that holds everything, or gives no answers, does not pass', () => {
    expect(score(texts, texts.map(() => 'yes')).passed).toBe(false);
    expect(score(texts, withAnswers({ 0: 'unknown', 1: 'unknown', 2: 'unknown', 3: 'unknown' }))).toMatchObject({ passed: false, missed: [], noAnswer: 4 });
  });
});
