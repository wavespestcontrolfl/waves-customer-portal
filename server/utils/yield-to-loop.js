/**
 * Lets waiting requests run before a long calculation goes on. The server does one thing at a time, so work of more than
 * about 0.05 seconds without a real wait inside must await this between its steps, or every open screen stands still.
 */
const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });

// A map over a long list that lets other requests in after every `size` items, so one big list never freezes the server.
async function mapInTurns(list, fn, size = 25) {
  const out = [];
  for (const item of list) {
    out.push(await fn(item));
    if (out.length % size === 0) await yieldToLoop();
  }
  return out;
}

module.exports = { yieldToLoop, mapInTurns };
