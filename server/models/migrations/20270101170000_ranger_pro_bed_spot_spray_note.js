'use strict';

// Ranger Pro is now the spot spray of the bed weed services (owner 2027-01-01). Its note said "Hard surfaces / bare ground only"; its
// label (EPA 524-517, 8.6) also allows a directed spray at weeds in established shrub beds, off leaves and green bark.
const NAME = 'Ranger Pro Herbicide';
const OLD = 'NON-SELECTIVE (glyphosate 41%, EPA 524-517) — kills all lawn grass. Hard surfaces / bare ground only; verify label when stocked.';
const NEW = 'NON-SELECTIVE (glyphosate 41%, EPA 524-517): kills lawn grass and any green plant it touches. Spot spray only, on weeds in beds and on hard surfaces. Keep it off leaves, green bark, palm trunks and turf.';
const swap = (from, to) => (knex) => knex('products_catalog').where({ name: NAME, burn_or_site_warning: from }).update({ burn_or_site_warning: to, updated_at: knex.fn.now() });

exports.up = swap(OLD, NEW);
exports.down = swap(NEW, OLD);
