'use strict';

/**
 * `conn` for one list whose rows each ask the database the same questions (docs/speed-rules.md rule 3): a read that was already
 * made through it gets the same answer again, without asking twice. Make one per list and let it go with the list, so an answer
 * is never older than the list it is in. For reads only, and the rows are shared: nobody may change them.
 */
function sharedReads(conn) {
  const answers = new Map();
  return new Proxy(conn, {
    apply(target, self, args) {
      const query = Reflect.apply(target, self, args);
      const ask = query.then;
      query.then = (resolve, reject) => {
        const question = query.toString();
        if (!answers.has(question)) answers.set(question, new Promise((ok, fail) => { ask.call(query, ok, fail); }));
        return answers.get(question).then(resolve, reject);
      };
      return query;
    },
  });
}

module.exports = { sharedReads };
