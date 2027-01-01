/**
 * Runs look-ups that do not need each other at the same time, and answers in the order given. On a transaction they run one
 * after another, as they always did: a transaction has one connection, and overlapping savepoints undo each other.
 * `width`: how many at once (each takes a database connection of its own).
 */
const { withConcurrency } = require('./lawn-photo-merge');

const readsTogether = (database, reads, width = reads.length) => withConcurrency(reads, database.isTransaction ? 1 : width, (read) => read());

module.exports = { readsTogether };
