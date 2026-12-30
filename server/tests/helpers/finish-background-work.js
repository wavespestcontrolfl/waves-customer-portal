/**
 * Lets work a suite started and did not wait for finish before Jest takes the suite's modules away.
 *
 * A route that answers first and works on, or a client that looks up its login when it is made, needs a few more turns
 * of the event loop. Loading a file after the suite has ended makes Jest exit 1 with every test green.
 */
const { setImmediate: realSetImmediate } = global;

afterAll(async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { realSetImmediate(resolve); });
});
