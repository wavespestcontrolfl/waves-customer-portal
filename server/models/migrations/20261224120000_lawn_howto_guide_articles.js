/**
 * Two lawn how-to guides technicians read under Field Reference > Guides (owner 2026-12-22, "yes" to the spreader guide, the
 * spraying guide and the six points). One home for the text: these two knowledge_base rows. The paths are the ones the guide
 * reader (services/lawn-guides.js) looks for. That reader shows the live dial and gallon numbers below the steps, so neither
 * list is written here.
 *
 * Idempotent: a row that already exists is left as it is. No prices, vendor names or customer names.
 */
const MIGRATION = '20261224120000_lawn_howto_guide_articles';
const AUDIT_ACTION = 'knowledge_base.seed_lawn_howto_guides';

const ARTICLES = [
  {
    path: 'guides/using-the-spreader',
    slug: 'using-the-spreader',
    title: 'Using the push spreader',
    category: 'equipment',
    summary: 'Weigh, fill, edges first, passes 10 feet apart, one pass at the dial in the app, and what to do when it runs short.',
    tags: ['lawn', 'spreader', 'fertilizer', 'granules', 'how-to'],
    content: `Use the dial numbers below these steps. If a product isn't marked as field tested, do the weigh test with the owner first.

## Before you start

1. **New to this spreader?** Do your own weigh test with the owner first. See "A new product, or a new person" below.
2. **Read the job.** Get the product, pounds and dial number from the app. Never use the dial number printed on the bag.
3. **Check the date and the water.** The county's summer ban may stop fertilizer. If you are not sure today's product is allowed, stop and call. Keep granules at least 10 feet from ponds, canals and seawalls. In North Port, keep them 25 feet from wetlands.
4. **Check the weather.** Skip it if the grass is wet and the product is not meant for wet grass, if heavy rain is close, or if wind moves the granules.
5. **Weigh out what the lawn needs.** Divide the lawn size by 1,000, then multiply by the pounds per 1,000. A 4,200 sq ft lawn at 4.5 lb needs 18.9 lb.
6. **Load half,** on the driveway or a tarp, with the gate shut. Spills on grass burn. Note where half the lawn ends.

## On the lawn

1. **Do the edges first.** Make one pass around the outside, with the edge guard down and aimed away from driveways, beds and water.
2. **Start walking, then open.** Shut the gate when you reach the edge strip. Open it when you leave the strip, already walking. A stopped spreader with an open gate burns a spot.
3. **Keep one pace.** Brisk and even, the same as in your weigh test. Slower puts down more, faster puts down less.
4. **Space passes 10 feet apart,** from the center of one pass to the center of the next. Pick a tree or fence post to walk toward. Granules should reach the wheel tracks of the last pass.
5. **Make one pass at the app's dial.** The dial is for the full rate, so going over the lawn twice doubles the dose. Cross two ways only after a half-rate dial has been weighed.
6. **Check at halfway.** The hopper should run empty where half the lawn ends. If it is empty early, or product is left, stop and call the owner. If it is right, load the other half.
7. **Finish.** Sweep granules off hard surfaces and back onto the lawn, never into a street or drain. Weigh what is left, and record the real pounds used. Tell the customer when and how much to water, from the label.

## A new product, or a new person

Weigh the product before and after on a lawn of at least 4,000 sq ft. If you are more than 5% off, ask the owner before changing the dial. Each person needs their own test, because each person's pace is different.

## If the amount comes out wrong

- **You run short:** stop and call.
- **You have extra:** put it back in its own labeled bag. Never go back over the lawn to use it up.`,
  },
  {
    path: 'guides/spraying-a-lawn-evenly',
    slug: 'spraying-a-lawn-evenly',
    title: 'Spraying a lawn evenly',
    category: 'equipment',
    summary: 'Gallons for each sprayer, the plain-water pace test, edges first, half overlap, and spot spraying weeds.',
    tags: ['lawn', 'spraying', 'lawn gun', 'backpack', 'weeds', 'how-to'],
    content: `Use the gallons below these steps. An estimate has not been tested yet.

A new person does the water test below on each sprayer before putting any product in it. If the gallons are wrong, the dose is wrong.

## Find your pace once, with plain water

1. Spray into a bucket for 30 seconds and measure it. Double that for gallons a minute.
2. Divide the tank's gallons per 1,000 sq ft by gallons a minute. That is how many minutes 1,000 sq ft should take. Example: a tank set for 2 gallons that sprays 4 gallons a minute needs half a minute, 30 seconds.
3. Mark off 20 by 50 feet and practice until you finish on time, overlap included. If you cannot walk that fast evenly, stop. The owner will need to change the nozzle or the gallons.

## On the lawn

1. **Read the label and wear the gear it lists.** Then post the lawn notice where people walk in. Florida law wants it up when you spray, not after.
2. **Check the product's limits:** heat, wind, rain and grass type. Not sure of the grass? Do not spray. Send the owner a photo. If the wind carries spray toward a pool, pond, bed or neighbor, wait.
3. **Mix for the lawn's measured size,** not a full tank out of habit. The mix must match that tank's gallons per 1,000.
4. **Pull the hose to the far end** and work back toward the truck, so you do not drag it over wet spray.
5. **Spray the edges first,** with the gun low and pointed into the lawn.
6. **Walk forward at a steady pace.** Hold the gun at one height, about waist high, and swing side to side at the same speed.
7. **Overlap the last pass by half.** Watch the wet line. A dry gap becomes a weed stripe. Your timed pace already includes the overlap, so do not go back over a finished area.
8. **Release the trigger before you stop or turn.**
9. **At halfway, check the tank.** Half the lawn should have used half the mix. If not, stop and call.
10. **Finish.** Check that the lawn notice is still up. Keep people and pets off until it is dry, or longer if the label says.

## Spot spraying weeds

- Use backpack #1 only. Wet the leaves until they shine, but stop before they drip. Treat the weed, not the whole lawn. Record the gallons you sprayed.
- **Celsius:** 0.085 oz per 1,000 sq ft. Mix the amount the app shows for your backpack. Never use it on bahia. Florida pusley, Virginia buttonweed and young crabgrass can need the label's higher rate, 0.113 oz. Send the owner a photo first, and wait for a yes.
- **SpeedZone:** never on any St. Augustine lawn.

## If the amount comes out wrong

- **You run out early:** stop, note where, and call.
- **Mix is left over:** do not respray the lawn and do not pour it out. Label it and ask the owner.`,
  },
];

const countWords = (text) => text.trim().split(/\s+/).length;

async function seedArticle(trx, article) {
  const existing = await trx('knowledge_base').where((qb) => qb.where('path', article.path).orWhere('slug', article.slug)).forUpdate().first('id');
  if (existing) return;
  const now = new Date();
  const [row] = await trx('knowledge_base').insert({
    ...article, tags: JSON.stringify(article.tags), word_count: countWords(article.content),
    source: 'manual', confidence: 'high', status: 'active', active: true, visible_to_techs: true,
    last_verified_at: now, verified_by: 'owner-approved', metadata: JSON.stringify({ originalSeedMigration: MIGRATION }),
    created_at: now, updated_at: now,
  }).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: AUDIT_ACTION, resource_type: 'knowledge_base', resource_id: String(row.id),
    metadata: { migration: MIGRATION, path: article.path, slug: article.slug }, critical: true, trx,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('knowledge_base'))) return;
  for (const article of ARTICLES) await seedArticle(knex, article);
};

// No-op on purpose: a rollback must not delete an article the office may have edited since.
exports.down = async function down() {};

exports._ARTICLES = ARTICLES;
exports._AUDIT_ACTION = AUDIT_ACTION;
