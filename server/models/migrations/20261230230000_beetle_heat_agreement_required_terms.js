'use strict';

/**
 * Powderpost beetle heat agreement: the terms Florida requires in a wood-destroying organism contract that the first draft
 * left out (owner 2026-12-30: "Fix some missing items").
 *
 * Rule 5E-14.105(2), F.A.C.: the building, our business address, the dates and period, control of an existing infestation,
 * reinspections, the total maximum price and renewal, and a signature for Waves. (5): a signed statement that we take no
 * responsibility for retreatment. Section 482.227(2)-(3), F.S.: on the first page in bold, that no warranty or guarantee is
 * offered and that there are limits, with those sections under bold headings.
 *
 * It stays a DRAFT. The unpublished version 1 from 20261228235800 is reworded in place, only while nobody has edited,
 * published or added a version. issuer.name and issuer.date are filled by the server from the staff member who sends it.
 */

const { AGREEMENT_KEY, AGREEMENT_BODY: FIRST_BODY } = require('./20261228235800_beetle_document_drafts').__private;

const FIRST_VARIABLES = ['customer.name', 'customer.address', 'service.date', 'treatment.areas', 'treatment.price'];
const VARIABLES = [...FIRST_VARIABLES, 'treatment.building', 'issuer.name', 'issuer.date'];

const BODY = [
  'Powderpost Beetle Heat Treatment Agreement',
  'Waves Pest Control, LLC · 13649 Luxe Ave #110, Bradenton, FL 34211 · (941) 297-5749 · FDACS License JB351547',
  '**NO WARRANTY OR GUARANTEE IS OFFERED.**\n**THERE ARE LIMITS, CONDITIONS AND EXCLUSIONS. READ EACH SECTION BELOW.**',
  'Customer (property owner or authorized agent): {{customer.name}}\nService address: {{customer.address}}\nTreatment date: {{service.date}}',
  '**Pest**\nPowderpost beetles. This treatment is to control beetles already in the wood. It is not a preventive treatment.',
  '**Building and areas treated**\nBuilding: {{treatment.building}}\nAreas: Only the room and wood listed on the estimate: {{treatment.areas}}. This is a spot treatment. It is not a treatment of the whole building.',
  '**What we do**\nWaves Pest Control, LLC will heat the listed area and measure the temperature inside the wood with probes. We aim for at least 133°F, held for one hour, at the coldest probe. No pesticide is applied as part of the heat treatment.',
  '**Dates**\nThis agreement starts on the day the customer signs it. It covers one treatment and ends when that treatment is finished. It does not renew.',
  '**Price**\n{{treatment.price}}. This is the total maximum price for the treatment. This is a one-time service. There is no renewal fee.',
  '**No guarantee and no retreatment**\nThis treatment carries no guarantee, warranty, retreatment or service plan. Waves takes no responsibility for treating the listed area again. Heat leaves no lasting protection, so beetles can return. Wood outside the listed area, or wood we cannot reach, may still be infested.',
  '**No reinspections**\nNo reinspections are included in this agreement.',
  '**No repairs**\nThe price does not include repair or replacement of wood, finishes, or damage beetles have already caused. This is not a structural inspection.',
  '**Heat can affect wood and finishes**\nWood can dry, shrink, crack, cup or warp. Finishes, glue, paint, veneer and caulk can soften, lift or change color. The customer accepts these risks for the listed area.',
  '**Customer responsibilities**\nFollow the prep guide, remove heat-sensitive items, tell us about fire sprinklers and other hazards, and keep people and pets out until the technician clears the room. If the room is not ready, we may need to reschedule.',
  '**If the wood cannot reach temperature**\nWe stop, tell you, and agree on next steps before doing any more work.',
  '**Service documentation**\nYour technician may take photographs, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.',
  '**Signatures**\nSigned electronically for Waves Pest Control, LLC by {{issuer.name}}, authorized representative, on {{issuer.date}}.\nBy signing below, the customer confirms they read this agreement, including the no-guarantee and heat-risk sections, and intend to sign it electronically.',
].join('\n\n');

/** Swap the draft's words, only while it is exactly `from`: one version, never published, never edited. */
async function reword(knex, from, to) {
  if (!(await knex.schema.hasTable('document_templates'))) return;
  const template = await knex('document_templates').where({ template_key: AGREEMENT_KEY }).forUpdate().first();
  if (!template) return;
  const versions = await knex('document_template_versions').where({ template_id: template.id });
  const [version] = versions;
  if (template.status !== 'draft' || versions.length !== 1 || version.published_at || version.body !== from.body) {
    console.warn(`[beetle-heat-agreement] ${AGREEMENT_KEY}: the draft was edited or published, left as it is`);
    return;
  }
  const variables = JSON.stringify(to.variables);
  await knex('document_template_versions').where({ id: version.id }).update({ body: to.body, variables });
  await knex('document_templates').where({ id: template.id }).update({ variables });
}

const FIRST = { body: FIRST_BODY, variables: FIRST_VARIABLES };
const REQUIRED_TERMS = { body: BODY, variables: VARIABLES };

exports.up = (knex) => reword(knex, FIRST, REQUIRED_TERMS);
exports.down = (knex) => reword(knex, REQUIRED_TERMS, FIRST);

exports.BODY = BODY;
