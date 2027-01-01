/**
 * Lets work a suite started and did not wait for finish before Jest takes the suite's modules away.
 *
 * A route that answers first and works on, or a client that looks up its login when it is made, needs a few more turns
 * of the event loop. A finished visit's cost, still waiting on a real database, needs real time. Loading a file after the
 * suite has ended makes Jest exit 1 with every test green.
 */
const { setImmediate: realSetImmediate, setTimeout: realSetTimeout } = global;
const DATABASE_WAIT_MS = 150;

afterAll(async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { realSetImmediate(resolve); });
  if (process.env.DATABASE_URL) await new Promise((resolve) => { realSetTimeout(resolve, DATABASE_WAIT_MS); });
});
