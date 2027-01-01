const { mapInTurns } = require('../utils/yield-to-loop');

describe('mapInTurns', () => {
  test('keeps the order and waits for async work', async () => {
    expect(await mapInTurns([3, 1, 2], async (n) => n * 2)).toEqual([6, 2, 4]);
    expect(await mapInTurns([], (n) => n)).toEqual([]);
  });

  test('a waiting request runs before a long list is done', async () => {
    const order = [];
    setImmediate(() => order.push('request'));
    await mapInTurns(Array.from({ length: 60 }, (_, i) => i), (i) => { order.push(i); });
    expect(order.indexOf('request')).toBe(25);
  });
});
