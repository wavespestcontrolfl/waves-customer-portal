/**
 * Lets work a suite started and did not wait for finish before Jest takes the suite's modules away.
 *
 * A route that answers first and works on, or a client that looks up its login when it is made, needs a few more turns
 * of the event loop, and real time when it waits on a real database. A finished visit's cost is waited for by name: on a
 * busy machine it outlasts any fixed wait. So is the phone banner of an alert, which went out during the next test, or after
 * the file. Loading a file after the suite has ended makes Jest exit 1 with every test green.
 */
const { setImmediate: realSetImmediate, setTimeout: realSetTimeout } = global;
const DATABASE_WAIT_MS = 150;
const mockRunningCosts = new Set();
const mockRunningBanners = new Set();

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

// The same for the phone banner an alert sends after its row is saved (bell-banners.js).
jest.mock('../../services/bell-banners', () => {
  const real = jest.requireActual('../../services/bell-banners');
  return {
    ...real,
    bannerAfterWrite: (...args) => {
      const banner = real.bannerAfterWrite(...args);
      if (!banner) return banner;
      mockRunningBanners.add(banner);
      const ended = () => { mockRunningBanners.delete(banner); };
      banner.then(ended, ended);
      return banner;
    },
  };
});

async function costsEnded() {
  while (mockRunningCosts.size) await Promise.allSettled(mockRunningCosts);
}

// For a test that counts phone alerts: an earlier alert's banner must be out first.
async function bannersEnded() {
  while (mockRunningBanners.size) await Promise.allSettled(mockRunningBanners);
}

afterAll(async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { realSetImmediate(resolve); });
  await costsEnded();
  await bannersEnded();
  if (process.env.DATABASE_URL) await new Promise((resolve) => { realSetTimeout(resolve, DATABASE_WAIT_MS); });
  await costsEnded();
  await bannersEnded();
});

module.exports = { bannersEnded };
