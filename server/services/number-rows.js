'use strict';

/** The records behind one part of an off line in number-checks.js: [{ kind, table, id }]. `list` holds rows with an id, or ids. */
const behind = (kind, table, list) => list.map((row) => ({ kind, table, id: String(row?.id ?? row) }));

module.exports = { behind };
