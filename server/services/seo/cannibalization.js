const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const flagKey = (row) => JSON.stringify([row.domain, row.query]);

// Opens or refreshes the flag of a query when no page has 70% of its impressions. False when one page does.
async function saveOverlap(q, pages) {
  const splitOf = (count) => Object.fromEntries(pages.map((p) => [p.page_url, parseInt(p[count])]));
  const impressionsSplit = splitOf('impressions');
  const totalImpr = Object.values(impressionsSplit).reduce((s, v) => s + v, 0);
  if (Math.max(...Object.values(impressionsSplit)) / totalImpr >= 0.7) return false;

  // Winner = page with most clicks
  const winner = pages.reduce((best, p) => parseInt(p.clicks) > parseInt(best.clicks) ? p : best, pages[0]);
  const urls = pages.map((p) => p.page_url);
  const row = {
    query: q.query,
    urls: JSON.stringify(urls),
    impressions_split: JSON.stringify(impressionsSplit),
    clicks_split: JSON.stringify(splitOf('clicks')),
    recommendation: `Consolidate content — ${urls.length} URLs splitting impressions for "${q.query}". Winner: ${winner.page_url}`,
    winner_url: winner.page_url,
    winner_clicks: parseInt(winner.clicks),
    winner_impressions: parseInt(winner.impressions),
    total_waste_impressions: totalImpr - parseInt(winner.impressions),
    domain: q.domain,
    status: 'open',
  };

  const existing = await db('seo_cannibalization_flags')
    .where('query', q.query)
    .where('status', 'open')
    .where(function () { this.where('domain', q.domain).orWhereNull('domain'); })
    .first();
  if (existing) await db('seo_cannibalization_flags').where('id', existing.id).update(row);
  else await db('seo_cannibalization_flags').insert(row);
  return true;
}

// Closes the open flags this run did not find again. Only for sites with search numbers from the last week: when the
// import stops, every overlap seems to be gone.
async function closeOutdated(found, domain) {
  const reporting = db('gsc_query_page_map').where('date_from', '>=', etDateString(addETDays(new Date(), -7))).select('domain');
  let open = db('seo_cannibalization_flags').where('status', 'open').whereIn('domain', reporting);
  if (domain) open = open.where('domain', domain);
  const outdated = (await open.select('id', 'domain', 'query')).filter((flag) => !found.has(flagKey(flag)));
  return db('seo_cannibalization_flags').whereIn('id', outdated.map((flag) => flag.id)).where('status', 'open')
    .update({ status: 'resolved', updated_at: db.fn.now() });
}

class CannibalizationDetector {
  async detect(domain) {
    logger.info('Cannibalization detection running...');
    const since = etDateString(addETDays(new Date(), -28));

    // Use gsc_query_page_map for real query→page relationships
    let baseQuery = db('gsc_query_page_map')
      .where('date_from', '>=', since);
    if (domain) baseQuery = baseQuery.where('domain', domain);

    // Find queries with multiple pages getting impressions
    const queries = await baseQuery.clone()
      .select('query', 'domain')
      .countDistinct({ page_count: 'page_url' })
      .sum('impressions as total_impressions')
      .groupBy('query', 'domain')
      .having(db.raw('count(distinct page_url) >= 2'))
      .having(db.raw('sum(impressions) > 20'));

    const found = new Set();
    for (const q of queries) {
      // Get all pages for this query
      const pages = await db('gsc_query_page_map')
        .where('query', q.query)
        .where('domain', q.domain)
        .where('date_from', '>=', since)
        .select('page_url')
        .sum('impressions as impressions')
        .sum('clicks as clicks')
        .groupBy('page_url')
        .having(db.raw('sum(impressions) > 10'))
        .orderBy('impressions', 'desc')
        .limit(5);

      if (pages.length < 2) continue;

      if (await saveOverlap(q, pages)) found.add(flagKey(q));
    }

    const resolved = await closeOutdated(found, domain);
    logger.info(`Cannibalization: ${found.size} flagged, ${resolved} resolved`);
    return { flagged: found.size, resolved };
  }

  async getDashboard() {
    const flags = await db('seo_cannibalization_flags').orderBy('created_at', 'desc');
    return {
      total: flags.length,
      open: flags.filter(f => f.status === 'open').length,
      resolved: flags.filter(f => f.status === 'resolved').length,
      flags: flags.map(f => ({
        ...f,
        urls: typeof f.urls === 'string' ? JSON.parse(f.urls) : f.urls,
        impressions_split: typeof f.impressions_split === 'string' ? JSON.parse(f.impressions_split) : f.impressions_split,
      })),
    };
  }
}

module.exports = new CannibalizationDetector();
