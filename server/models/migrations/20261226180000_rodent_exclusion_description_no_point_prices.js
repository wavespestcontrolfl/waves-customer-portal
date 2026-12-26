/**
 * The Rodent Exclusion catalog row still lists retired per-point prices ($50 / $95 / $195). The quote prices the spots, so the
 * description stops naming any. Only that sentence changes, and only while it still reads that way.
 */
const OLD = 'Per-point: simple $50 / moderate $95 / advanced $195 / specialty $275+.';
const NEW = 'Priced by the spots found at the inspection.';

exports.up = async (knex) => {
  await knex('services').where({ service_key: 'rodent_exclusion_only' }).where('description', 'like', `%${OLD}%`)
    .update({ description: knex.raw('replace(description, ?, ?)', [OLD, NEW]) });
};

// The old prices were wrong; there is nothing to put back.
exports.down = async () => {};
