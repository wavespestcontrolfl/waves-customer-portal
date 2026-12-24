const { createListener, commandFrom } = require('../scripts/siteone-mac-listener');

const MIN = 60 * 1000;
function setup(results = []) {
  const state = { ids: [], clock: 0, runs: 0 };
  // Each run answers with the next result: `true` buys everything waiting, `'stuck'` succeeds and buys nothing, `false` fails.
  const runOnce = jest.fn(async () => { state.runs += 1; const r = results.length ? results.shift() : true; if (r === true) state.ids = []; return r !== false; });
  const listener = createListener({ waiting: async () => [...state.ids], runOnce, now: () => state.clock });
  return { state, listener, at: async (minutes) => { state.clock = minutes * MIN; await listener.check(); return state.runs; } };
}

test('nothing waiting starts nothing; a tap is ordered at once', async () => {
  const { state, at } = setup();
  expect(await at(0)).toBe(0);
  state.ids = ['a'];
  expect(await at(1)).toBe(1);
  expect(await at(2)).toBe(1);
});

test('a run that cannot order is tried again after 1, 5, 15, then 60 minutes, and a new tap does not hurry it', async () => {
  const { state, listener, at } = setup([false, false, false, false, false]);
  state.ids = ['a'];
  expect(await at(0)).toBe(1);
  expect(listener.ok()).toBe(false);
  state.ids = ['a', 'b'];
  expect(await at(0.5)).toBe(1);
  expect(await at(1)).toBe(2);
  expect(await at(5)).toBe(2);
  expect(await at(6)).toBe(3);
  expect(await at(21)).toBe(4);
  expect(await at(80)).toBe(4);
  expect(await at(81)).toBe(5);
  expect(await at(141)).toBe(6); // this one buys both
  expect(listener.ok()).toBe(true);
});

test('a line held back by another order waits its turn, but a new tap beside it goes at once', async () => {
  const { state, at } = setup(['stuck', 'stuck']);
  state.ids = ['held'];
  expect(await at(0)).toBe(1);
  expect(await at(0.5)).toBe(1);
  state.ids = ['held', 'new'];
  expect(await at(0.6)).toBe(2);
});

test('a tap during a run is looked at when it ends, never in a second run beside it', async () => {
  let ids = ['a'];
  let finish;
  const runOnce = jest.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = () => { ids = ['b']; resolve(true); }; })).mockImplementationOnce(async () => { ids = []; return true; });
  const listener = createListener({ waiting: async () => ids, runOnce, now: () => 0 });
  const first = listener.check();
  await new Promise(setImmediate);
  const second = listener.check();
  expect(runOnce).toHaveBeenCalledTimes(1);
  finish();
  await Promise.all([first, second]);
  expect(runOnce).toHaveBeenCalledTimes(2);
});

test('it needs the order command', () => {
  expect(commandFrom(['--', '/bin/run', 'x'])).toEqual(['/bin/run', 'x']);
  expect(() => commandFrom([])).toThrow(/order command/);
});
