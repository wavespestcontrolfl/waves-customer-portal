'use strict';

/**
 * Owner 2026-12-30: "For the termite bond, I want to include repair." Then "immediately", with a $1 million limit and
 * "mirror what they do". This replaces his 2026-11-25 rule (retreatment only until insurance confirms a cap) for the
 * bond only. The bait program, annual protection, trenching and new-construction agreements stay retreatment only.
 *
 * Terms follow what other Florida companies publish (read 2026-12-30): repair and retreatment up to $1,000,000 with no
 * deductible, subterranean and Formosan termites (Turner); up to $1 million for qualified homes (Truly Nolen); one total
 * limit for the life of the plan, renewals included (Terminix). The form follows Florida: s. 482.227 (first page in bold:
 * repair and retreatment, and that limits apply; bold headings) and Rule 5E-14.105 (species, structures, the price of
 * repairs, inspect in 30 days, treat in 90, and when a limit may be used to refuse a claim).
 *
 * The new text is published as a new version only over the exact text it replaces. An edited bond is left alone and
 * logged. Signed and open copies froze their own text.
 *
 * down(): documented no-op (owner rule 2026-08-09): version rows are history and the active pointer is an
 * admin-editable value. Publish the earlier version from the document library.
 */

const crypto = require('crypto');

const TAG = '20261231150000';
const BOND_KEY = 'service_agreement.termite_bond_retreatment';
// sha256 of the retreatment-only text 20261226040000 left live, white space collapsed.
const REPLACES = '9ad0aab9cd55489c6ca890fd1f0d44cff2980167e925c43fefdb81e3688aa45a';

const NAME = 'Termite Repair & Retreatment Bond Agreement';
const DESCRIPTION = 'Signable termite bond covering retreatment and repair of new subterranean termite damage, up to $1,000,000 in total. 1-, 5- or 10-year term billed with each quarterly station check, renewable at the end of the term; transferable with re-inspection.';
const TAGS = ['agreement', 'termite', 'bond', 'repair', 'retreatment', 'warranty'];

const BODY = `**WAVES PEST CONTROL, LLC — TERMITE REPAIR & RETREATMENT BOND AGREEMENT**
Waves Pest Control, LLC · 13649 Luxe Ave #110, Bradenton, FL 34211 · (941) 297-5749

**THIS BOND IS FOR REPAIR AND RETREATMENT.**
**REPAIRS ARE LIMITED TO $1,000,000 IN TOTAL FOR THE LIFE OF THIS BOND, RENEWALS INCLUDED.**
**THIS BOND HAS CONDITIONS, LIMITATIONS AND EXCLUSIONS. SEE THE BOLD HEADINGS BELOW.**
**COVERS: SUBTERRANEAN TERMITES, INCLUDING FORMOSAN AND ASIAN SUBTERRANEAN TERMITES. DOES NOT COVER DRYWOOD TERMITES OR OTHER WOOD-DESTROYING ORGANISMS.**

Customer: {{customer.name}}
Property address: {{customer.address}}
Structure covered: the main building at the property address. Detached structures are not covered.
Bond term: {{bond.term}}
Effective date: {{bond.start_date}}
Treatment type: {{treatment.type}}

**Prices**
Initial bond price: {{bond.price}}
Quarterly station check charge: {{bond.quarterly_price}}
Renewal amount (next term): {{bond.renewal_price}}
Most you pay for repairs covered by this bond: $0. There is no deductible.

**What we do if termites appear**
Tell us in writing (text, email or mail) if you see termites or new damage. We inspect within 30 calendar days of your notice. If covered termites are active in the covered structure during the bond term, we will:
1. Re-treat the affected areas at no charge, within 90 days of finding them.
2. Repair the new damage they caused, at no charge to you, up to the limit below. We arrange and pay a licensed contractor to repair or replace the damaged material with material of similar kind and quality.
If the bond ends before we can re-treat, we will offer in writing to do it within 90 days at no cost.

**What counts as new damage**
New damage is damage to the covered structure that covered termites cause after the effective date and while this bond is active. We inspect before the bond starts and give you a signed report of any termites or damage we can see.

**LIMITATIONS**
- Repairs are limited to $1,000,000 in total. The limit covers all claims for the life of the bond, renewals included. It does not start again at a renewal or a sale.
- Let us inspect the damage before it is repaired. You may make emergency repairs needed for safety. Take photos first.
- This is a promise by Waves. It is not an insurance policy, and no insurance or bonding company guarantees it.

**CONDITIONS**
- The quarterly charges must be paid when due. If one is not paid by its due date, the bond lapses and coverage ends. Starting it again needs a new inspection and may need a new treatment at current pricing.
- Give us safe access to inspect, re-treat and repair.
- Tell us promptly if you suspect termites.
- Correct leaks, moisture, wood touching the ground, and debris or mulch against the structure when we tell you about them.
- Do not disturb the treated soil or the stations, and do not let anyone else treat the structure for termites.

**EXCLUSIONS**
- Damage that was there before the effective date, or that is noted on the first inspection.
- Drywood termites, wood borers, carpenter ants, fungi and any organism other than subterranean termites.
- Furniture, belongings, landscaping, lost rent and other costs that are not repair of the structure.
- Additions, alterations or new construction made after the treatment, unless we inspect them and add them in writing.
- Damage mainly caused by water, a construction defect, or a condition above that you did not correct.

**When we may use a condition or exclusion**
We may refuse to re-treat or repair because of a condition or exclusion only if it mainly caused the termites or the damage. If we knew about the condition, we must have told you in writing within 60 days of finding it, and you must have had 60 days to correct it.

**Term and renewal**
Coverage runs for the bond term shown ({{bond.term}}). The bond is billed with each quarterly station check, at the quarterly amount shown. The stations are checked about every 3 months, and you get a signed report after each check. At the end of the term you may renew for a new term at the renewal amount shown.

**New owner**
This bond may be transferred if the property is sold, after an inspection by Waves and any transfer or inspection fee that applies. Coverage for the new owner begins once the inspection is done.

**Service documentation**
Your technician may take photographs, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.

**Electronic signature**
By signing, you confirm that you reviewed this agreement, understand that it covers repair and retreatment with the limits, conditions and exclusions above, and intend to sign it electronically.`;

const fingerprint = (body) => crypto.createHash('sha256').update(String(body).replace(/\s+/g, ' ').trim()).digest('hex');
const json = (value, fallback) => (typeof value === 'string' ? value : JSON.stringify(value ?? fallback));

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('document_templates')) || !(await knex.schema.hasTable('document_template_versions'))) return;
  const template = await knex('document_templates').where({ template_key: BOND_KEY }).forUpdate().first();
  const live = template?.active_version_id && await knex('document_template_versions').where({ id: template.active_version_id }).first();
  if (!live || live.body === BODY) return;
  if (fingerprint(live.body) !== REPLACES) {
    console.warn(`[${TAG}] ${BOND_KEY} was edited; it still covers retreatment only. Publish the repair wording from the document library.`);
    return;
  }
  const { max } = await knex('document_template_versions').where({ template_id: template.id }).max('version_number as max').first();
  const [next] = await knex('document_template_versions').insert({
    template_id: template.id,
    version_number: Number(max) + 1,
    title: NAME,
    body: BODY,
    signer_disclosure: live.signer_disclosure,
    variables: json(live.variables, []),
    required_fields: json(live.required_fields, ['initials', 'signedName']),
    created_by: null,
    published_at: knex.fn.now(),
  }).returning('*');
  await knex('document_templates').where({ id: template.id }).update({
    active_version_id: next.id, name: NAME, description: DESCRIPTION, tags: JSON.stringify(TAGS), updated_at: knex.fn.now(),
  });
};

exports.down = async function down() {
  // Documented no-op: see the header.
};

exports._copy = { BOND_KEY, NAME, BODY, REPLACES, fingerprint };
