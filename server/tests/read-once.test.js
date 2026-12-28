const { readOnce, onceFor } = require('../utils/read-once');

test('visits asking together share one read, and each gets its own copy', async () => {
  const read = jest.fn(async () => [{ id: 'a', tags: ['x'] }]);
  const once = readOnce();
  const [first, second] = await Promise.all([once('products', read), once('products', read)]);
  expect(read).toHaveBeenCalledTimes(1);
  first[0].tags.push('changed by the first visit');
  expect(second).toEqual([{ id: 'a', tags: ['x'] }]);
  await once('rigs', read);
  expect(read).toHaveBeenCalledTimes(2);
});

test('a failed read reaches everyone who waited on it and is tried again by the next visit', async () => {
  const read = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([1]);
  const once = readOnce();
  const waited = await Promise.allSettled([once('products', read), once('products', read)]);
  expect(waited.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(await once('products', read)).toEqual([1]);
});

test('outside a batch every read is made', async () => {
  const read = jest.fn(async () => 1);
  await onceFor({})('products', read); await onceFor({})('products', read);
  expect(read).toHaveBeenCalledTimes(2);
});
