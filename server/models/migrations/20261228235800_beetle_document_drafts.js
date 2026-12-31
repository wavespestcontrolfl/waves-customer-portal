'use strict';

/**
 * Powderpost beetle paperwork, as DRAFTS for the owner to approve (owner 2026-12-28). Nothing a customer can be sent changes.
 *
 *  1. service_agreement.powderpost_beetle_heat: a new agreement the customer signs. Status 'draft', which every issuer
 *     refuses (the contracts route, the bulk send, and lockActiveVersionForIssue at the insert). It points at its version 1
 *     the way the editor's own create route does, and that version has no published_at.
 *  2. service_agreement.bora_care and treatment_outline.bora_care: an UNPUBLISHED new version of each, the row
 *     POST /:key/versions writes with publish:false. Bora-Care is now also sold for a bare floor or an open wall, and the live
 *     words name only attic framing. The live version stays the active one until someone publishes the new version.
 *
 * Each Bora-Care draft is the live text with only the sentences below swapped, by exact match. A document whose live text no
 * longer has those sentences was edited by the office: it is left alone, with a warning.
 *
 * Insert-only and safe to run twice. down() removes only what is still exactly as seeded: never published, never edited,
 * never used for a contract.
 */

const AGREEMENT_KEY = 'service_agreement.powderpost_beetle_heat';

const AGREEMENT = {
  template_key: AGREEMENT_KEY,
  name: 'Powderpost Beetle Heat Treatment Agreement',
  category: 'service_agreement',
  document_type: 'service_agreement',
  status: 'draft',
  description: 'Signable agreement for a powderpost beetle heat treatment. No guarantee, no repair. Draft: waiting for the owner to approve the wording.',
  requires_signature: true,
  tags: ['agreement', 'powderpost_beetle', 'heat', 'draft'],
  variables: ['customer.name', 'customer.address', 'service.date', 'treatment.areas', 'treatment.price'],
};

const AGREEMENT_TITLE = 'Powderpost Beetle Heat Treatment Agreement';
const AGREEMENT_BODY = [
  AGREEMENT_TITLE,
  'Customer: {{customer.name}}\nService address: {{customer.address}}\nTreatment date: {{service.date}}',
  'Pest: Powderpost beetles.',
  'Areas treated: Only the room and wood listed on the estimate: {{treatment.areas}}. This is a spot treatment. It is not a treatment of the whole building.',
  'What we do: Waves Pest Control, LLC will heat the listed area and measure the temperature inside the wood with probes. We aim for at least 133°F, held for one hour, at the coldest probe. No pesticide is applied as part of the heat treatment.',
  'Price: {{treatment.price}}. This is a one-time service.',
  'No guarantee: This treatment carries no guarantee, warranty, retreatment or service plan. Heat leaves no lasting protection, so beetles can return. Wood outside the listed area, or wood we cannot reach, may still be infested.',
  'Heat can affect wood and finishes: Wood can dry, shrink, crack, cup or warp. Finishes, glue, paint, veneer and caulk can soften, lift or change color. The customer accepts these risks for the listed area.',
  'No repairs: The price does not include repair or replacement of wood, finishes, or damage beetles have already caused. This is not a structural inspection.',
  'Customer responsibilities: Follow the prep guide, remove heat-sensitive items, tell us about fire sprinklers and other hazards, and keep people and pets out until the technician clears the room. If the room is not ready, we may need to reschedule.',
  // The line every customer service agreement carries (owner 2026-12-18, 20261219024000).
  'Service documentation: Your technician may take photographs, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.',
  'If the wood cannot reach temperature: We stop, tell you, and agree on next steps before doing any more work.',
  'Electronic signature: By signing, the customer confirms they read this agreement, including the no-guarantee and heat-risk sections, and intend to sign it electronically.',
].join('\n\n');

// [live sentence, proposed sentence] per document.
const BORA_CARE_SWAPS = {
  'service_agreement.bora_care': [[
    'Scope of service: Waves Pest Control, LLC will apply Bora-Care borate wood treatment to the measured attic framing and accessible bare-wood surface areas associated with the attic remediation described in the customer’s estimate or written scope.',
    'Scope of service: Waves Pest Control, LLC will apply Bora-Care borate wood treatment to the accessible bare-wood areas listed on the customer’s estimate or written scope. These can include attic framing, a bare wood floor or open wall framing. Wood that is not listed is not part of this service.',
  ]],
  'treatment_outline.bora_care': [[
    'Where it is applied: Waves Pest Control applies Bora-Care to the measured attic framing and accessible bare-wood surface areas (such as exposed framing and block) identified during the attic remediation. Only bare wood that is accessible at the time of service can be treated.',
    'Where it is applied: Waves Pest Control applies Bora-Care to the accessible bare-wood areas listed on the estimate. These can include attic framing, a bare wood floor or open wall framing. Only bare wood that is accessible at the time of service can be treated.',
  ], [
    'Customer preparation: Provide unobstructed access to the attic and any surface areas to be treated, clear stored items where needed,',
    'Customer preparation: Provide unobstructed access to every area to be treated, clear stored items where needed,',
  ]],
};

const json = (value) => JSON.stringify(value);

/** The live text with every sentence swapped, or null when one of them is not there exactly once. */
function proposedBody(liveBody, swaps) {
  if (!swaps.every(([live]) => String(liveBody).split(live).length === 2)) return null;
  return swaps.reduce((body, [live, proposed]) => body.replace(live, () => proposed), liveBody);
}

async function seedAgreement(knex) {
  if (await knex('document_templates').where({ template_key: AGREEMENT_KEY }).first('id')) return;
  const [template] = await knex('document_templates')
    .insert({ ...AGREEMENT, tags: json(AGREEMENT.tags), variables: json(AGREEMENT.variables) }).returning('*');
  const [version] = await knex('document_template_versions').insert({
    template_id: template.id,
    version_number: 1,
    title: AGREEMENT_TITLE,
    body: AGREEMENT_BODY,
    signer_disclosure: 'I agree to receive and sign this document electronically.',
    variables: json(AGREEMENT.variables),
    required_fields: json(['initials', 'signedName']),
    published_at: null,
  }).returning('*');
  await knex('document_templates').where({ id: template.id }).update({ active_version_id: version.id });
}

async function draftBoraCareVersion(knex, templateKey, swaps) {
  // The template row first: every writer of its versions takes this lock before it picks the next number.
  const template = await knex('document_templates').where({ template_key: templateKey }).forUpdate().first();
  if (!template?.active_version_id) return;
  const versions = await knex('document_template_versions').where({ template_id: template.id }).orderBy('version_number', 'desc');
  const live = versions.find((version) => version.id === template.active_version_id);
  const body = live && proposedBody(live.body, swaps);
  if (!body) {
    if (!versions.some((version) => version.body.includes(swaps[0][1]))) {
      console.warn(`[beetle-document-drafts] ${templateKey}: the live text was edited, no draft added`);
    }
    return;
  }
  if (versions.some((version) => version.body === body)) return;
  await knex('document_template_versions').insert({
    template_id: template.id,
    version_number: versions[0].version_number + 1,
    title: live.title,
    body,
    signer_disclosure: live.signer_disclosure,
    variables: json(live.variables),
    required_fields: json(live.required_fields),
    published_at: null,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('document_templates'))) return;
  await seedAgreement(knex);
  for (const [templateKey, swaps] of Object.entries(BORA_CARE_SWAPS)) await draftBoraCareVersion(knex, templateKey, swaps);
};

async function removeAgreement(knex) {
  // The editor stamps updated_by, publishing sets the status: either one means a person has used this row.
  const template = await knex('document_templates')
    .where({ template_key: AGREEMENT_KEY, status: 'draft' }).whereNull('updated_by').forUpdate().first();
  if (!template) return;
  const versions = await knex('document_template_versions').where({ template_id: template.id });
  if (versions.length !== 1 || versions[0].body !== AGREEMENT_BODY || versions[0].published_at) return;
  if (await knex('customer_contracts').where({ document_template_id: template.id }).first('id')) return;
  await knex('document_templates').where({ id: template.id }).del(); // its version goes with it (ON DELETE CASCADE)
}

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('document_templates'))) return;
  await removeAgreement(knex);
  for (const [templateKey, swaps] of Object.entries(BORA_CARE_SWAPS)) {
    const template = await knex('document_templates').where({ template_key: templateKey }).forUpdate().first('id', 'active_version_id');
    if (!template) continue;
    // A version a person saved carries created_by; a published one carries published_at.
    const drafts = await knex('document_template_versions')
      .where({ template_id: template.id }).whereNull('published_at').whereNull('created_by').whereNot({ id: template.active_version_id });
    const mine = drafts.filter((version) => version.body.includes(swaps[0][1])).map((version) => version.id);
    await knex('document_template_versions').whereIn('id', mine).del();
  }
};

exports.__private = { AGREEMENT_BODY, AGREEMENT_KEY, BORA_CARE_SWAPS, proposedBody };
