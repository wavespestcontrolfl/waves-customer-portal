/**
 * Termite Trenching is sold again, under that one name; Termite Liquid Treatment stays off the list (owner 2026-12-28).
 * Undoes the two data changes made when it left, with the guards they were written with: the estimate engine's `trenching`
 * line books as Termite Trenching again (20261228100000), and the technician article names liquid trench-and-rod for active
 * subterranean termites again (20261228180000). An office edit made since is left alone. Prices, quotes and visits are not touched.
 */
const engineLink = require('./20261228100000_trenching_books_as_liquid_treatment');
const article = require('./20261228180000_kb_liquid_termite_no_longer_sold');

exports.up = async function up(knex) {
  await engineLink.down(knex);
  await article.down(knex);
};

exports.down = async function down(knex) {
  await article.up(knex);
  await engineLink.up(knex);
};
