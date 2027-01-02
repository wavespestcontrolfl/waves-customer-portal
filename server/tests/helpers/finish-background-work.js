/**
 * Lets work a suite started and did not wait for finish before Jest takes the suite's modules away.
 *
 * A route that answers first and works on, or a client that looks up its login when it is made, needs a few more turns
 * of the event loop, and real time when it waits on a real database. A finished visit's cost is waited for by name: on a
 * busy machine it outlasts any fixed wait. Loading a file after the suite has ended makes Jest exit 1 with every test green.
 */
const { setImmediate: realSetImmediate, setTimeout: realSetTimeout } = global;
const DATABASE_WAIT_MS = 150;
const mockRunningCosts = new Set();

// The real job costing. It only remembers each calculation until it ends. A suite's own stand-in replaces this one.
jest.mock('../../services/job-costing', () => {
  const real = jest.requireActual('../../services/job-costing');
  return {
    ...real,
    calculateJobCost: (...args) => {
      const cost = real.calculateJobCost(...args);
      mockRunningCosts.add(cost);
      const ended = () => { mockRunningCosts.delete(cost); };
      cost.then(ended, ended);
      return cost;
    },
  };
});

async function costsEnded() {
  while (mockRunningCosts.size) await Promise.allSettled(mockRunningCosts);
}

afterAll(async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { realSetImmediate(resolve); });
  await costsEnded();
  if (process.env.DATABASE_URL) await new Promise((resolve) => { realSetTimeout(resolve, DATABASE_WAIT_MS); });
  await costsEnded();
});
