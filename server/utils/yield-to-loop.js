/**
 * Lets waiting requests run before a long calculation goes on. The server does one thing at a time, so work of more than
 * about 0.05 seconds without a real wait inside must await this between its steps, or every open screen stands still.
 */
const yieldToLoop = () => new Promise((resolve) => { setImmediate(resolve); });

module.exports = { yieldToLoop };
