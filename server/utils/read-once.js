/**
 * One read of a company-wide table for a batch of visits checked together (the Schedule readiness batch): the first visit to
 * ask reads it, the others wait for that read. Every caller gets its own copy, so what one visit does to its rows never
 * reaches another. A failed read is not kept. Make one per request; never keep one between requests, and never use it for
 * anything that belongs to a customer or a visit.
 */
function readOnce() {
  const reads = new Map();
  return async (key, read) => {
    if (!reads.has(key)) {
      const pending = Promise.resolve().then(read);
      reads.set(key, pending);
      pending.catch(() => reads.delete(key));
    }
    return structuredClone(await reads.get(key));
  };
}

/** The batch's reader when the caller was given one; otherwise every read is made as asked. */
const onceFor = ({ once }) => once || ((_key, read) => read());

module.exports = { readOnce, onceFor };
