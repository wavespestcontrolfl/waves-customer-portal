/**
 * Assessment Analytics Service
 *
 * Computes and caches aggregate intelligence from lawn assessment
 * and treatment outcome data. Powers:
 *   - Product efficacy leaderboard
 *   - Protocol performance scoring
 *   - Assessment completion rate tracking
 *   - ROI calculator (assessment → retention → revenue)
 *   - Tech calibration scoring
 *   - Neighbor comparison benchmarks
 *   - Contradiction detection between Claudeopedia and Wiki
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { loadCustomerGrassContext, normalizeGrassType } = require('./lawn-grass-context');
const { recomputeEntryReviewGate } = require('./agronomic-wiki');
const { coordinatesOf } = require('./property-coordinates');

// Score scale (GATE_LAWN_SCORE_SCALE_V2, owner 2026-10-24): scores on two scales do not
// compare, so per-customer improvements and neighbor benchmarks stay within one scale.
// The column is read only once it exists (before its migration every row is scale 1).
const hasScoreScale = () => db.schema.hasColumn('lawn_assessments', 'score_scale');
const scoreScaleOf = (row) => (Number(row?.score_scale) === 2 ? 2 : 1);
// The neighbor benchmark segment of one zip and grass on one score scale; scale 1 keeps
// the key every earlier benchmark row was written under.
const benchmarkKey = (zip, grass, scale) => `${zip}|${slugify(grass)}${scale === 2 ? '|s2' : ''}`;

function slugify(t) {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').substring(0, 190);
}

// SQL twin of slugify() for dedupe predicates. computeProductEfficacy groups
// name variants under one product_slug but displays whichever product_name an
// UNORDERED outcomes query yields first, so the deterministic claim strings
// built from it can drift in casing/punctuation between runs. Byte-equality
// dedupe would then miss the existing open contradiction and duplicate the
// review gate — compare slug-normalized text instead (codex P2 r4). Column
// names are hardcoded literals at every call site, never user input.
function slugifiedColumnSql(column) {
  return `left(btrim(regexp_replace(lower(${column}), '[^a-z0-9]+', '-', 'g'), '-'), 190)`;
}

function avg(arr) {
  const v = arr.filter(x => x != null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ══════════════════════════════════════════════════════════════
// PRODUCT EFFICACY LEADERBOARD
// ══════════════════════════════════════════════════════════════

async function computeProductEfficacy() {
  const stats = { products: 0, errors: 0 };

  try {
    // Get all treatment outcomes with products
    const outcomes = await db('treatment_outcomes')
      .whereNotNull('products_applied')
      .where('products_applied', '!=', '[]')
      .select('*');

    // Extract unique product names and aggregate
    const productMap = {};

    for (const o of outcomes) {
      let products;
      try { products = typeof o.products_applied === 'string' ? JSON.parse(o.products_applied) : o.products_applied; } catch { continue; }
      if (!Array.isArray(products)) continue;

      for (const p of products) {
        const name = p.name || p.product_name;
        if (!name) continue;

        const slug = slugify(name);
        if (!productMap[slug]) {
          productMap[slug] = {
            product_name: name, product_slug: slug,
            deltas: { turf: [], weed: [], color: [], fungus: [], thatch: [] },
            customers: new Set(), seasons: { peak: [], shoulder: [], dormant: [] },
            tracks: {}, satisfactions: [],
          };
        }

        const pm = productMap[slug];
        pm.customers.add(o.customer_id);

        if (o.delta_turf_density != null) pm.deltas.turf.push(o.delta_turf_density);
        if (o.delta_weed_suppression != null) pm.deltas.weed.push(o.delta_weed_suppression);
        if (o.delta_color_health != null) pm.deltas.color.push(o.delta_color_health);
        if (o.delta_fungus_control != null) pm.deltas.fungus.push(o.delta_fungus_control);
        if (o.delta_thatch_level != null) pm.deltas.thatch.push(o.delta_thatch_level);
        if (o.satisfaction_rating != null) pm.satisfactions.push(o.satisfaction_rating);

        // Compute per-outcome overall delta
        const overallDelta = avg([o.delta_turf_density, o.delta_weed_suppression, o.delta_color_health, o.delta_fungus_control, o.delta_thatch_level]);

        if (o.season && pm.seasons[o.season]) pm.seasons[o.season].push(overallDelta);
        if (o.grass_track) {
          if (!pm.tracks[o.grass_track]) pm.tracks[o.grass_track] = [];
          pm.tracks[o.grass_track].push(overallDelta);
        }
      }
    }

    // Upsert into product_efficacy table
    for (const [slug, pm] of Object.entries(productMap)) {
      const count = pm.deltas.turf.length || pm.deltas.weed.length || 1;
      const avgOverall = avg([avg(pm.deltas.turf), avg(pm.deltas.weed), avg(pm.deltas.color), avg(pm.deltas.fungus), avg(pm.deltas.thatch)]);

      const row = {
        product_name: pm.product_name,
        product_slug: slug,
        application_count: count,
        customer_count: pm.customers.size,
        avg_delta_turf: avg(pm.deltas.turf),
        avg_delta_weed: avg(pm.deltas.weed),
        avg_delta_color: avg(pm.deltas.color),
        avg_delta_fungus: avg(pm.deltas.fungus),
        avg_delta_thatch: avg(pm.deltas.thatch),
        avg_delta_overall: avgOverall,
        peak_stats: JSON.stringify({ count: pm.seasons.peak.length, avgDelta: avg(pm.seasons.peak) }),
        shoulder_stats: JSON.stringify({ count: pm.seasons.shoulder.length, avgDelta: avg(pm.seasons.shoulder) }),
        dormant_stats: JSON.stringify({ count: pm.seasons.dormant.length, avgDelta: avg(pm.seasons.dormant) }),
        track_stats: JSON.stringify(Object.fromEntries(
          Object.entries(pm.tracks).map(([k, v]) => [k, { count: v.length, avgDelta: avg(v) }])
        )),
        avg_satisfaction: avg(pm.satisfactions),
        satisfaction_count: pm.satisfactions.length,
        efficacy_score: Math.max(0, Math.min(100, 50 + (avgOverall || 0) * 2)),
        last_computed: new Date(),
      };

      const existing = await db('product_efficacy').where({ product_slug: slug }).first();
      if (existing) {
        await db('product_efficacy').where({ id: existing.id }).update({ ...row, updated_at: new Date() });
      } else {
        await db('product_efficacy').insert(row);
      }
      stats.products++;
    }

    // Compute rankings
    const ranked = await db('product_efficacy').orderBy('efficacy_score', 'desc');
    for (let i = 0; i < ranked.length; i++) {
      await db('product_efficacy').where({ id: ranked[i].id }).update({ efficacy_rank: i + 1 });
    }

    logger.info(`[assessment-analytics] Product efficacy computed: ${stats.products} products`);
    return stats;
  } catch (err) {
    logger.error(`[assessment-analytics] computeProductEfficacy failed: ${err.message}`);
    return { ...stats, error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// PROTOCOL PERFORMANCE SCORING
// ══════════════════════════════════════════════════════════════

async function computeProtocolPerformance() {
  const stats = { tracks: 0 };

  try {
    const outcomes = await db('treatment_outcomes')
      .whereNotNull('grass_track')
      .select('*');

    const trackMap = {};

    for (const o of outcomes) {
      const track = o.grass_track;
      if (!trackMap[track]) {
        trackMap[track] = {
          customers: new Set(), outcomes: [],
          visits: {}, products: {},
          satisfactions: [],
        };
      }

      const tm = trackMap[track];
      tm.customers.add(o.customer_id);
      tm.outcomes.push(o);

      if (o.satisfaction_rating != null) tm.satisfactions.push(o.satisfaction_rating);

      // Per-visit aggregation
      const vn = o.visit_number || 0;
      if (!tm.visits[vn]) tm.visits[vn] = [];
      const delta = avg([o.delta_turf_density, o.delta_weed_suppression, o.delta_color_health, o.delta_fungus_control, o.delta_thatch_level]);
      tm.visits[vn].push(delta);

      // Product aggregation within track
      let products;
      try { products = typeof o.products_applied === 'string' ? JSON.parse(o.products_applied) : o.products_applied; } catch { products = []; }
      for (const p of (products || [])) {
        const name = p.name || p.product_name;
        if (!name) continue;
        if (!tm.products[name]) tm.products[name] = [];
        tm.products[name].push(delta);
      }
    }

    for (const [track, tm] of Object.entries(trackMap)) {
      const deltas = {
        turf: tm.outcomes.map(o => o.delta_turf_density).filter(x => x != null),
        weed: tm.outcomes.map(o => o.delta_weed_suppression).filter(x => x != null),
        color: tm.outcomes.map(o => o.delta_color_health).filter(x => x != null),
        fungus: tm.outcomes.map(o => o.delta_fungus_control).filter(x => x != null),
        thatch: tm.outcomes.map(o => o.delta_thatch_level).filter(x => x != null),
      };

      const avgOverall = avg([avg(deltas.turf), avg(deltas.weed), avg(deltas.color), avg(deltas.fungus), avg(deltas.thatch)]);

      // Sort products by performance
      const productEntries = Object.entries(tm.products)
        .map(([name, vals]) => ({ name, avgDelta: avg(vals), count: vals.length }))
        .sort((a, b) => (b.avgDelta || 0) - (a.avgDelta || 0));

      const row = {
        grass_track: track,
        customer_count: tm.customers.size,
        outcome_count: tm.outcomes.length,
        avg_delta_turf: avg(deltas.turf),
        avg_delta_weed: avg(deltas.weed),
        avg_delta_color: avg(deltas.color),
        avg_delta_fungus: avg(deltas.fungus),
        avg_delta_thatch: avg(deltas.thatch),
        avg_delta_overall: avgOverall,
        visit_performance: JSON.stringify(
          Object.fromEntries(Object.entries(tm.visits).map(([v, vals]) => [v, { count: vals.length, avgDelta: avg(vals) }]))
        ),
        top_products: JSON.stringify(productEntries.slice(0, 5)),
        bottom_products: JSON.stringify(productEntries.slice(-5).reverse()),
        avg_satisfaction: avg(tm.satisfactions),
        protocol_score: Math.max(0, Math.min(100, 50 + (avgOverall || 0) * 2)),
        last_computed: new Date(),
      };

      const existing = await db('protocol_performance').where({ grass_track: track }).first();
      if (existing) {
        await db('protocol_performance').where({ id: existing.id }).update({ ...row, updated_at: new Date() });
      } else {
        await db('protocol_performance').insert(row);
      }
      stats.tracks++;
    }

    logger.info(`[assessment-analytics] Protocol performance computed: ${stats.tracks} tracks`);
    return stats;
  } catch (err) {
    logger.error(`[assessment-analytics] computeProtocolPerformance failed: ${err.message}`);
    return { ...stats, error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// ASSESSMENT COMPLETION RATE TRACKING
// ══════════════════════════════════════════════════════════════

async function computeCompletionRates(dateFrom, dateTo) {
  try {
    const from = dateFrom || etDateString(addETDays(new Date(), -30));
    const to = dateTo || etDateString();

    // Get all lawn services in date range
    const services = await db('scheduled_services')
      .where('scheduled_date', '>=', from)
      .where('scheduled_date', '<=', to)
      .where(function () {
        this.where('service_type', 'ilike', '%lawn%')
          .orWhere('service_type', 'ilike', '%fertiliz%')
          .orWhere('service_type', 'ilike', '%turf%');
      })
      .select('scheduled_date', 'technician_id');

    // Get all assessments in date range
    const assessments = await db('lawn_assessments')
      .where('service_date', '>=', from)
      .where('service_date', '<=', to)
      .select('service_date', 'technician_id', 'confirmed_by_tech');

    // Aggregate by date + tech
    const byKey = {};
    for (const s of services) {
      const key = `${s.scheduled_date}|${s.technician_id || 'unknown'}`;
      if (!byKey[key]) byKey[key] = { date: s.scheduled_date, techId: s.technician_id, scheduled: 0, started: 0, confirmed: 0 };
      byKey[key].scheduled++;
    }

    for (const a of assessments) {
      const key = `${a.service_date}|${a.technician_id || 'unknown'}`;
      if (!byKey[key]) byKey[key] = { date: a.service_date, techId: a.technician_id, scheduled: 0, started: 0, confirmed: 0 };
      byKey[key].started++;
      if (a.confirmed_by_tech) byKey[key].confirmed++;
    }

    // Upsert
    const results = [];
    for (const entry of Object.values(byKey)) {
      if (!entry.scheduled && !entry.started) continue;

      // Look up tech name
      let techName = null;
      if (entry.techId) {
        const tech = await db('technicians').where({ id: entry.techId }).select('name').first();
        techName = tech?.name || null;
      }

      const rate = entry.scheduled > 0 ? entry.confirmed / entry.scheduled : 0;

      const row = {
        service_date: entry.date,
        technician_id: entry.techId || null,
        technician_name: techName,
        lawn_services_scheduled: entry.scheduled,
        assessments_started: entry.started,
        assessments_confirmed: entry.confirmed,
        completion_rate: Math.round(rate * 10000) / 10000,
        last_computed: new Date(),
      };

      await db('assessment_completion_tracking')
        .insert(row)
        .onConflict(['service_date', 'technician_id'])
        .merge();

      results.push(row);
    }

    return { rows: results.length, dateRange: { from, to } };
  } catch (err) {
    logger.error(`[assessment-analytics] computeCompletionRates failed: ${err.message}`);
    return { error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// ROI CALCULATOR
// ══════════════════════════════════════════════════════════════

async function computeROI() {
  try {
    // Customers with assessments
    const assessed = await db('lawn_assessments')
      .distinct('customer_id')
      .where({ confirmed_by_tech: true })
      .pluck('customer_id');

    // All lawn customers
    const allLawn = await db('service_records')
      .distinct('customer_id')
      .where(function () {
        this.where('service_type', 'ilike', '%lawn%')
          .orWhere('service_type', 'ilike', '%fertiliz%')
          // "turf": commercial lawn persists as "Commercial Turf Treatment
          // Program" (mirrors computeCompletionRates so ROI includes turf accounts).
          .orWhere('service_type', 'ilike', '%turf%');
      })
      .pluck('customer_id');

    const nonAssessed = allLawn.filter(id => !assessed.includes(id));

    // Retention: active in last 90 days
    const ninetyDaysAgo = etDateString(addETDays(new Date(), -90));

    const assessedActive = assessed.length ? await db('service_records')
      .whereIn('customer_id', assessed)
      .where('service_date', '>=', ninetyDaysAgo)
      .where({ status: 'completed' })
      .distinct('customer_id')
      .pluck('customer_id') : [];

    const nonAssessedActive = nonAssessed.length ? await db('service_records')
      .whereIn('customer_id', nonAssessed)
      .where('service_date', '>=', ninetyDaysAgo)
      .where({ status: 'completed' })
      .distinct('customer_id')
      .pluck('customer_id') : [];

    // Revenue
    const assessedRevenue = assessed.length ? await db('payments')
      .whereIn('customer_id', assessed)
      .where({ status: 'paid' })
      .sum('amount as total')
      .first() : { total: 0 };

    const nonAssessedRevenue = nonAssessed.length ? await db('payments')
      .whereIn('customer_id', nonAssessed)
      .where({ status: 'paid' })
      .sum('amount as total')
      .first() : { total: 0 };

    // Improvement correlation
    const improvements = await db('lawn_assessments')
      .where({ confirmed_by_tech: true })
      .select('customer_id', 'overall_score', 'is_baseline', 'service_date', ...((await hasScoreScale()) ? ['score_scale'] : []))
      .orderBy('service_date', 'asc');

    const customerImprovements = {};
    // Visits since 2026-12-22 carry no score.
    for (const a of improvements.filter((row) => row.overall_score != null)) {
      if (!customerImprovements[a.customer_id]) customerImprovements[a.customer_id] = [];
      customerImprovements[a.customer_id].push(a);
    }

    let bigImprovers = 0, smallImprovers = 0, decliners = 0;
    for (const rows of Object.values(customerImprovements)) {
      // First and last on the customer's latest score scale only.
      const latestScale = scoreScaleOf(rows[rows.length - 1]);
      const scores = rows.filter((a) => scoreScaleOf(a) === latestScale).map((a) => a.overall_score);
      if (scores.length < 2) continue;
      const delta = scores[scores.length - 1] - scores[0];
      if (delta >= 20) bigImprovers++;
      else if (delta >= 0) smallImprovers++;
      else decliners++;
    }

    return {
      assessedCustomers: assessed.length,
      nonAssessedCustomers: nonAssessed.length,
      assessedRetention: assessed.length ? Math.round((assessedActive.length / assessed.length) * 10000) / 100 : 0,
      nonAssessedRetention: nonAssessed.length ? Math.round((nonAssessedActive.length / nonAssessed.length) * 10000) / 100 : 0,
      assessedAvgRevenue: assessed.length ? Math.round((parseFloat(assessedRevenue.total) || 0) / assessed.length) : 0,
      nonAssessedAvgRevenue: nonAssessed.length ? Math.round((parseFloat(nonAssessedRevenue.total) || 0) / nonAssessed.length) : 0,
      improvementBuckets: { bigImprovers, smallImprovers, decliners },
      retentionDelta: null, // computed in response
    };
  } catch (err) {
    logger.error(`[assessment-analytics] computeROI failed: ${err.message}`);
    return { error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// TECH CALIBRATION
// ══════════════════════════════════════════════════════════════

async function recordCalibration(assessmentId, aiScores, techScores) {
  try {
    const assessment = await db('lawn_assessments').where({ id: assessmentId }).first();
    if (!assessment) return null;

    const delta = (field) => {
      const ai = aiScores[field];
      const tech = techScores[field];
      return (ai != null && tech != null) ? tech - ai : null;
    };

    const deltas = {
      delta_turf: delta('turf_density'),
      delta_weed: delta('weed_suppression'),
      delta_color: delta('color_health'),
      delta_fungus: delta('fungus_control'),
      delta_thatch: delta('thatch_level'),
    };

    const allDeltas = Object.values(deltas).filter(d => d != null);
    const avgDelta = allDeltas.length ? Math.round((allDeltas.reduce((a, b) => a + b, 0) / allDeltas.length) * 100) / 100 : 0;

    // Only record if there was a meaningful override (>5 pts difference somewhere)
    if (Math.abs(avgDelta) < 1 && allDeltas.every(d => Math.abs(d || 0) <= 5)) {
      return null; // No meaningful override
    }

    const [record] = await db('tech_calibration').insert({
      assessment_id: assessmentId,
      technician_id: assessment.technician_id,
      ai_turf_density: aiScores.turf_density,
      ai_weed_suppression: aiScores.weed_suppression,
      ai_color_health: aiScores.color_health,
      ai_fungus_control: aiScores.fungus_control,
      ai_thatch_level: aiScores.thatch_level,
      tech_turf_density: techScores.turf_density,
      tech_weed_suppression: techScores.weed_suppression,
      tech_color_health: techScores.color_health,
      tech_fungus_control: techScores.fungus_control,
      tech_thatch_level: techScores.thatch_level,
      ...deltas,
      avg_delta: avgDelta,
    }).returning('*');

    return record;
  } catch (err) {
    logger.error(`[assessment-analytics] recordCalibration failed: ${err.message}`);
    return null;
  }
}

async function getTechCalibrationSummary(technicianId) {
  try {
    const records = await db('tech_calibration')
      .where(technicianId ? { technician_id: technicianId } : {})
      .orderBy('created_at', 'desc')
      .limit(200);

    if (!records.length) return { records: 0, avgBias: 0, byMetric: {} };

    const byMetric = {
      turf: records.map(r => r.delta_turf).filter(x => x != null),
      weed: records.map(r => r.delta_weed).filter(x => x != null),
      color: records.map(r => r.delta_color).filter(x => x != null),
      fungus: records.map(r => r.delta_fungus).filter(x => x != null),
      thatch: records.map(r => r.delta_thatch).filter(x => x != null),
    };

    return {
      records: records.length,
      avgBias: avg(records.map(r => r.avg_delta)),
      byMetric: Object.fromEntries(
        Object.entries(byMetric).map(([k, v]) => [k, { avg: avg(v), count: v.length }])
      ),
      trend: records.slice(0, 20).map(r => ({
        date: r.created_at,
        avgDelta: r.avg_delta,
        assessmentId: r.assessment_id,
      })),
    };
  } catch (err) {
    logger.error(`[assessment-analytics] getTechCalibrationSummary failed: ${err.message}`);
    return { records: 0, avgBias: 0, byMetric: {}, error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// NEIGHBOR COMPARISON BENCHMARKS
// ══════════════════════════════════════════════════════════════

async function computeNeighborhoodBenchmarks() {
  const stats = { segments: 0 };

  try {
    // Get all assessed customers with address info. Grass type lives on
    // customer_turf_profiles, so left-join it rather than reading a
    // non-existent customers.grass_type column.
    const customers = await db('customers as c')
      .join('lawn_assessments as la', 'c.id', 'la.customer_id')
      .leftJoin('customer_turf_profiles as tp', function () {
        this.on('tp.customer_id', '=', 'c.id').andOnVal('tp.active', '=', true);
      })
      .where({ 'la.confirmed_by_tech': true })
      .select('c.id', 'c.zip', 'c.city', 'tp.grass_type', 'c.lawn_type', 'la.overall_score', 'la.is_baseline', 'la.service_date',
        ...((await hasScoreScale()) ? ['la.score_scale'] : []))
      .orderBy('la.service_date', 'asc');

    // Segment by zip + grass_type. Mirror loadCustomerGrassContext's fallback
    // (profile grass_type → customers.lawn_type) so the segment key written
    // here matches the one getCustomerBenchmark() builds on the read path —
    // otherwise legacy profile-less customers can't retrieve their benchmark.
    const segments = {};
    // Visits since 2026-12-22 carry no score: nothing to rank, and no customer toward the minimum of 3.
    for (const c of customers.filter((row) => row.overall_score != null)) {
      const zip = c.zip || 'unknown';
      const grass = c.grass_type || normalizeGrassType(c.lawn_type) || 'unknown';
      // One segment per score scale: a scale-2 overall never ranks in a scale-1 pool.
      const key = benchmarkKey(zip, grass, scoreScaleOf(c));

      if (!segments[key]) {
        segments[key] = {
          segment_key: key, segment_type: 'zip', segment_name: zip,
          grass_type: grass, customers: new Set(), scores: [],
          improvements: {}, startingScores: [],
        };
      }

      segments[key].customers.add(c.id);
      segments[key].scores.push(c.overall_score);

      // Track per-customer first/last for improvement calc
      if (!segments[key].improvements[c.id]) segments[key].improvements[c.id] = { first: null, last: null };
      if (!segments[key].improvements[c.id].first) {
        segments[key].improvements[c.id].first = c.overall_score;
        segments[key].startingScores.push(c.overall_score);
      }
      segments[key].improvements[c.id].last = c.overall_score;
    }

    for (const seg of Object.values(segments)) {
      if (seg.customers.size < 3) continue; // Need minimum 3 customers for meaningful benchmarks

      const sorted = [...seg.scores].sort((a, b) => a - b);

      // Compute improvements for customers with >1 assessment
      const improvementVals = [];
      for (const imp of Object.values(seg.improvements)) {
        if (imp.first != null && imp.last != null && imp.first !== imp.last) {
          improvementVals.push(imp.last - imp.first);
        }
      }

      const row = {
        segment_key: seg.segment_key,
        segment_type: 'zip',
        segment_name: seg.segment_name,
        grass_type: seg.grass_type,
        customer_count: seg.customers.size,
        assessment_count: seg.scores.length,
        p25_overall: percentile(sorted, 25),
        p50_overall: percentile(sorted, 50),
        p75_overall: percentile(sorted, 75),
        avg_overall: Math.round(avg(seg.scores)),
        avg_improvement: avg(improvementVals),
        improvement_count: improvementVals.length,
        avg_starting_score: Math.round(avg(seg.startingScores) || 0),
        last_computed: new Date(),
      };

      await db('neighborhood_benchmarks')
        .insert(row)
        .onConflict('segment_key')
        .merge();

      stats.segments++;
    }

    logger.info(`[assessment-analytics] Neighborhood benchmarks computed: ${stats.segments} segments`);
    return stats;
  } catch (err) {
    logger.error(`[assessment-analytics] computeNeighborhoodBenchmarks failed: ${err.message}`);
    return { ...stats, error: err.message };
  }
}

async function getCustomerBenchmark(customerId) {
  try {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) return null;

    const grassContext = await loadCustomerGrassContext(customerId);
    const zip = customer.zip || 'unknown';
    const grass = grassContext.grassType || 'unknown';

    // Get customer's latest score
    const latest = await db('lawn_assessments')
      .where({ customer_id: customerId, confirmed_by_tech: true })
      .orderBy('service_date', 'desc')
      .first();

    if (!latest?.overall_score) return null;

    // The benchmark on the latest score's own scale (none until 3 neighbors have one).
    const benchmark = await db('neighborhood_benchmarks').where({ segment_key: benchmarkKey(zip, grass, scoreScaleOf(latest)) }).first();
    if (!benchmark || benchmark.customer_count < 3) return null;

    const score = latest.overall_score;
    let percentileLabel;
    if (score >= benchmark.p75_overall) percentileLabel = 'top 25%';
    else if (score >= benchmark.p50_overall) percentileLabel = 'top 50%';
    else if (score >= benchmark.p25_overall) percentileLabel = 'top 75%';
    else percentileLabel = 'below average';

    return {
      customerScore: score,
      percentile: percentileLabel,
      neighborhoodAvg: benchmark.avg_overall,
      p25: benchmark.p25_overall,
      p50: benchmark.p50_overall,
      p75: benchmark.p75_overall,
      avgImprovement: benchmark.avg_improvement,
      customerCount: benchmark.customer_count,
      segmentName: benchmark.segment_name,
      grassType: benchmark.grass_type,
    };
  } catch (err) {
    logger.error(`[assessment-analytics] getCustomerBenchmark failed: ${err.message}`);
    return null;
  }
}

// ══════════════════════════════════════════════════════════════
// CONTRADICTION DETECTION
// ══════════════════════════════════════════════════════════════

// An open contradiction row that predates bridge attribution can carry
// wiki_entry_id = null — the dedupe then skips re-insertion forever, so the
// page it should gate stays agent-trusted. When the current run CAN resolve
// the wiki entry, attribute the existing row and gate the page now. On gate
// failure the attribution is reverted so the next weekly run retries.
async function backfillContradictionAttribution(existing, wikiEntryId) {
  if (!existing || !wikiEntryId) return false;
  if (existing.wiki_entry_id === wikiEntryId) return false;
  // MISMATCHED legacy attribution (the former unordered fuzzy .first()
  // could pick an arbitrary variant page): move the row to the exact
  // resolution — gate the correct page first, conditionally re-point the
  // row, then recompute the wrongly-gated former page so it clears.
  if (existing.wiki_entry_id) {
    await recomputeEntryReviewGate(wikiEntryId, { assumeOpenIds: [existing.id] });
    const moved = await db('knowledge_contradictions')
      .where({ id: existing.id, status: 'open', wiki_entry_id: existing.wiki_entry_id })
      .update({ wiki_entry_id: wikiEntryId });
    const recomputeOrThrow = async (entryId, label) => {
      try {
        await recomputeEntryReviewGate(entryId);
      } catch (err) {
        try {
          await recomputeEntryReviewGate(entryId);
          logger.warn(`[assessment-analytics] ${label} recompute for ${entryId} succeeded on retry`);
        } catch (retryErr) {
          logger.error(`[assessment-analytics] ${label} recompute failed for ${entryId}: ${retryErr.message}`);
          throw retryErr;
        }
      }
    };
    if (!moved) {
      // Admin resolved/re-pointed the row between read and write — clear
      // the gate this call just forced on the exact page.
      await recomputeOrThrow(wikiEntryId, 'corrective gate');
      return false;
    }
    await recomputeOrThrow(existing.wiki_entry_id, 'former-page gate');
    return true;
  }
  // Gate FIRST, persist second: attribution written before a successful gate
  // would make this function's null-check skip the row on every later run
  // while the page stayed trusted (a crash between the two writes used to
  // strand exactly that state). The reverse crash window — gated page,
  // attribution not yet persisted — self-heals: the row is still
  // unattributed, so the next weekly run re-gates and persists.
  await recomputeEntryReviewGate(wikiEntryId, { assumeOpenIds: [existing.id] });
  // Conditional persist: an admin may have resolved/dismissed the row between
  // the detector's read and this write. If the claim misses, the row is no
  // longer open — recompute WITHOUT assumeOpenIds so the gate this function
  // just forced doesn't linger on a page whose contradiction was resolved
  // (later detector runs select status:'open' only and would never clear it).
  const claimed = await db('knowledge_contradictions')
    .where({ id: existing.id, status: 'open' })
    .whereNull('wiki_entry_id')
    .update({ wiki_entry_id: wikiEntryId });
  if (!claimed) {
    try {
      await recomputeEntryReviewGate(wikiEntryId);
    } catch (err) {
      // One immediate retry, then PROPAGATE (same retry-then-throw idiom as
      // syncKbCopyTrust's gating update). A swallowed failure here leaves
      // the gate this function just forced on a page whose contradiction is
      // no longer open — the resolved row has no wiki_entry_id, so the admin
      // resolve route can't recompute its page, and later detector runs
      // select status:'open' only: nothing would ever clear it. Throwing
      // surfaces the run as errored (weekly job_health) instead of silently
      // recording success over an indefinitely blocked page/mirror.
      try {
        await recomputeEntryReviewGate(wikiEntryId);
        logger.warn(`[assessment-analytics] corrective gate recompute for ${wikiEntryId} succeeded on retry`);
      } catch (retryErr) {
        logger.error(`[assessment-analytics] corrective gate recompute failed for ${wikiEntryId}: ${retryErr.message}`);
        throw retryErr;
      }
    }
    return false;
  }
  return true;
}

async function detectContradictions() {
  const found = [];

  try {
    // Get all product efficacy data
    const efficacy = await db('product_efficacy').select('*');

    // Get all Claudeopedia product entries
    const kbProducts = await db('knowledge_base')
      .where({ category: 'product', status: 'active' })
      .select('id', 'title', 'content', 'slug');

    for (const kbEntry of kbProducts) {
      const kbName = kbEntry.title.replace(/^Product:\s*/i, '').toLowerCase();
      const content = (kbEntry.content || '').toLowerCase();

      // Prefer the curated KB↔wiki pairs (populated by KnowledgeBridge.autoLink
      // in this same weekly run) for wiki attribution — the slug-ilike lookup
      // below stays only as a fallback, since free-text product names make it
      // fragmentation-prone (the alias-matching lesson). One KB entry can
      // bridge to several wiki product pages (substring matches: Bifen I/T vs
      // Bifen XTS), so the pair is resolved per efficacy product, never once
      // per KB entry: exact wiki-slug match first, a single unambiguous pair
      // second, otherwise no bridge attribution.
      const bridgePairs = await db('knowledge_bridge')
        .where({ kb_entry_id: kbEntry.id })
        .whereNotNull('wiki_entry_id')
        .orderBy('relevance_score', 'desc')
        .select('wiki_entry_id', 'wiki_slug');
      // Exact-slug match ONLY: a lone pair is not identity — autoLink's
      // substring matching can bridge a broad KB entry ("Bifen") to a single
      // wiki page ("Bifen I/T") that is the wrong page for a different
      // efficacy product ("Bifen XTS"). Anything short of an exact match
      // falls back to the slug lookup below.
      const bridgeFor = (productName) =>
        bridgePairs.find((b) => b.wiki_slug === `product/${slugify(productName)}`) || null;

      for (const eff of efficacy) {
        if (!eff.product_name.toLowerCase().includes(kbName) && !kbName.includes(eff.product_name.toLowerCase())) continue;

        const bridged = bridgeFor(eff.product_name);
        // One wiki resolution per efficacy row, shared by BOTH rules (the
        // seasonal rule previously skipped the slug fallback and stayed
        // unattributed whenever no exact bridge existed). Memoized so the
        // fallback query runs at most once per row.
        let resolvedWikiEntryId;
        const resolveWikiEntryId = async () => {
          if (resolvedWikiEntryId !== undefined) return resolvedWikiEntryId;
          if (bridged) {
            resolvedWikiEntryId = bridged.wiki_entry_id;
          } else {
            // Exact slug first — the fuzzy fallback's unordered .first()
            // could attach a broad name ("Bifen") to an arbitrary variant
            // page and permanently gate the wrong page. Fuzzy is accepted
            // only when the candidate set is uniquely identifiable;
            // ambiguity leaves attribution null.
            const productSlug = slugify(eff.product_name);
            const exact = await db('knowledge_entries')
              .where({ slug: `product/${productSlug}` })
              .first('id');
            if (exact) {
              resolvedWikiEntryId = exact.id;
            } else {
              const { escapeLike } = require('./agronomic-wiki');
              // Product namespace ONLY — an unrestricted slug scan could
              // "uniquely" match a condition/track/seasonal page and gate
              // the wrong page permanently.
              const candidates = await db('knowledge_entries')
                .where('slug', 'like', 'product/%')
                .whereRaw("slug ILIKE ? ESCAPE '\\'", [`%${escapeLike(productSlug)}%`])
                .select('id')
                .limit(2);
              resolvedWikiEntryId = candidates.length === 1 ? candidates[0].id : null;
            }
          }
          return resolvedWikiEntryId;
        };

        // Check: KB claims "best for" or "effective" but data shows negative delta
        if (eff.avg_delta_overall != null && eff.avg_delta_overall < -5 && eff.application_count >= 5) {
          if (content.includes('effective') || content.includes('recommend') || content.includes('best')) {
            const contradiction = {
              kb_entry_id: kbEntry.id,
              contradiction_type: 'claim_vs_data',
              kb_claim: `Claudeopedia describes ${eff.product_name} as effective/recommended`,
              wiki_evidence: `Outcome data shows avg ${eff.avg_delta_overall} overall delta across ${eff.application_count} applications`,
              description: `${eff.product_name}: KB claims effectiveness but outcome data shows negative results`,
              severity: Math.min(1.0, Math.abs(eff.avg_delta_overall) / 20),
            };

            // Find linked wiki entry — bridge pair first, slug fallback
            contradiction.wiki_entry_id = await resolveWikiEntryId();

            // Check if already flagged
            // Slug-normalized equality on the deterministic claim string —
            // substring predicates are not product-exact ("Bifen" matches an
            // existing "Bifen XTS" claim) and the backfill below would
            // reattribute another product's row to the wrong wiki page, while
            // byte equality misses when the display name's casing/punctuation
            // drifts between runs (see slugifiedColumnSql).
            const existing = await db('knowledge_contradictions')
              .where({ kb_entry_id: kbEntry.id, contradiction_type: 'claim_vs_data' })
              .whereRaw(`${slugifiedColumnSql('kb_claim')} = ?`, [slugify(contradiction.kb_claim)])
              .where({ status: 'open' })
              .first();

            if (!existing) {
              const [inserted] = await db('knowledge_contradictions').insert(contradiction).returning('id');
              const insertedId = inserted?.id ?? inserted;
              // Trusted reads gate on the page's cached review_status — flip
              // the page and its KB mirror now, not at the next regeneration.
              // Passing the just-inserted id keeps the gate closed even if
              // the recompute's own contradiction lookup transiently fails.
              try {
                await recomputeEntryReviewGate(contradiction.wiki_entry_id, {
                  assumeOpenIds: [insertedId],
                });
              } catch (gateErr) {
                // Roll the insert back: the existing-row dedupe would
                // otherwise skip this contradiction on every later run,
                // leaving the page trusted with no retry path.
                try { await db('knowledge_contradictions').where({ id: insertedId }).del(); } catch { /* rollback best-effort */ }
                throw gateErr;
              }
              found.push(contradiction);
            } else {
              await backfillContradictionAttribution(existing, contradiction.wiki_entry_id);
            }
          }
        }

        // Check: KB claims seasonal specificity but data disagrees
        let peakStats, shoulderStats, dormantStats;
        try { peakStats = typeof eff.peak_stats === 'string' ? JSON.parse(eff.peak_stats) : eff.peak_stats; } catch { peakStats = {}; }
        try { shoulderStats = typeof eff.shoulder_stats === 'string' ? JSON.parse(eff.shoulder_stats) : eff.shoulder_stats; } catch { shoulderStats = {}; }
        try { dormantStats = typeof eff.dormant_stats === 'string' ? JSON.parse(eff.dormant_stats) : eff.dormant_stats; } catch { dormantStats = {}; }

        if (content.includes('summer') || content.includes('peak season')) {
          if (peakStats?.count >= 5 && peakStats?.avgDelta != null && peakStats.avgDelta < -3) {
            if (shoulderStats?.avgDelta != null && shoulderStats.avgDelta > peakStats.avgDelta + 10) {
              const contradiction = {
                kb_entry_id: kbEntry.id,
                // Same resolution as the rule above (bridge → slug fallback)
                // so the wiki page re-gates and the Field Intelligence queue
                // surfaces it — a null wiki_entry_id row is invisible to the
                // review-tier machinery.
                wiki_entry_id: await resolveWikiEntryId(),
                contradiction_type: 'claim_vs_data',
                kb_claim: `Claudeopedia associates ${eff.product_name} with summer/peak season`,
                wiki_evidence: `Peak season avg delta: ${peakStats.avgDelta} (${peakStats.count} apps) vs shoulder: ${shoulderStats.avgDelta}`,
                description: `${eff.product_name} performs worse in peak season than shoulder — contradicts KB seasonal guidance`,
                severity: 0.6,
              };

              // Slug-normalized equality on the deterministic description —
              // product-scoped (a broad KB entry can match several products),
              // immune to LIKE metacharacters in catalog names
              // ("Prodiamine 65%") and to substring collisions
              // ("Bifen" vs "Bifen XTS"), and stable across display-name
              // casing/punctuation drift (see slugifiedColumnSql).
              const existing = await db('knowledge_contradictions')
                .where({ kb_entry_id: kbEntry.id, contradiction_type: 'claim_vs_data' })
                .whereRaw(`${slugifiedColumnSql('description')} = ?`, [slugify(contradiction.description)])
                .where({ status: 'open' })
                .first();

              if (!existing) {
                const [inserted] = await db('knowledge_contradictions').insert(contradiction).returning('id');
                const insertedId = inserted?.id ?? inserted;
                if (contradiction.wiki_entry_id) {
                  // Same gate-now + roll-back-on-failure pattern as the
                  // claim_vs_data insert above: the dedupe would otherwise
                  // skip this row forever, leaving the page trusted.
                  try {
                    await recomputeEntryReviewGate(contradiction.wiki_entry_id, {
                      assumeOpenIds: [insertedId],
                    });
                  } catch (gateErr) {
                    try { await db('knowledge_contradictions').where({ id: insertedId }).del(); } catch { /* rollback best-effort */ }
                    throw gateErr;
                  }
                }
                found.push(contradiction);
              } else {
                await backfillContradictionAttribution(existing, contradiction.wiki_entry_id);
              }
            }
          }
        }
      }
    }

    // Self-heal stranded gates: a crash between re-pointing a
    // contradiction row and recomputing its FORMER page — or any
    // historical gate-write failure — leaves a page carrying
    // 'open_contradiction' flags with no open row owning it, and nothing
    // else ever revisits it (later runs select open rows only). Recompute
    // clears it (getOpenContradictionIdsFor returns []); a failure here
    // propagates into this leg's error so the run records unhealthy.
    const flagged = await db('knowledge_entries')
      .whereRaw("risk_flags::text LIKE ?", ['%open_contradiction%'])
      .select('id');
    for (const row of flagged) {
      const open = await db('knowledge_contradictions')
        .where({ wiki_entry_id: row.id })
        .whereNotIn('status', ['resolved', 'dismissed'])
        .first('id');
      if (!open) await recomputeEntryReviewGate(row.id);
    }

    logger.info(`[assessment-analytics] Contradiction detection: ${found.length} new contradictions found`);
    return { contradictions: found.length, details: found };
  } catch (err) {
    logger.error(`[assessment-analytics] detectContradictions failed: ${err.message}`);
    return { contradictions: 0, error: err.message };
  }
}

// ══════════════════════════════════════════════════════════════
// LAWN HEALTH → CUSTOMER HEALTH BRIDGE
// ══════════════════════════════════════════════════════════════

async function getLawnHealthSignal(customerId) {
  try {
    const assessments = await db('lawn_assessments')
      .where({ customer_id: customerId, confirmed_by_tech: true })
      .orderBy('service_date', 'desc')
      .limit(5)
      .select('overall_score', 'service_date');

    // Lawns are no longer scored (owner 2026-12-22): a latest visit without a score
    // says nothing, and older scores must not stand in for it.
    if (assessments.length < 2 || assessments.some((a) => a.overall_score == null)) return { signal: 'neutral', score: 0, reason: 'insufficient_data' };

    // Check trajectory
    const scores = assessments.map(a => a.overall_score).reverse(); // oldest first
    const recentDelta = scores[scores.length - 1] - scores[scores.length - 2];
    const overallDelta = scores[scores.length - 1] - scores[0];

    // Declining 3+ visits = churn risk
    let consecutive_declines = 0;
    for (let i = 1; i < scores.length; i++) {
      if (scores[i] < scores[i - 1]) consecutive_declines++;
      else consecutive_declines = 0;
    }

    if (consecutive_declines >= 3) {
      return { signal: 'churn_risk', score: -15, reason: `Lawn score declined ${consecutive_declines} consecutive visits` };
    }

    if (overallDelta >= 20) {
      return { signal: 'promoter', score: 10, reason: `Lawn improved ${overallDelta} pts — referral candidate` };
    }

    if (recentDelta < -10) {
      return { signal: 'at_risk', score: -5, reason: `Recent decline of ${Math.abs(recentDelta)} pts` };
    }

    if (overallDelta >= 5) {
      return { signal: 'healthy', score: 5, reason: `Steady improvement of ${overallDelta} pts` };
    }

    return { signal: 'neutral', score: 0, reason: 'Stable scores' };
  } catch (err) {
    logger.error(`[assessment-analytics] getLawnHealthSignal failed: ${err.message}`);
    return { signal: 'neutral', score: 0, reason: 'error' };
  }
}

// ══════════════════════════════════════════════════════════════
// TECH FIELD KNOWLEDGE SURFACING
// ══════════════════════════════════════════════════════════════

async function getTechFieldContext(customerId) {
  try {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) return null;

    const grassContext = await loadCustomerGrassContext(customerId);

    // Recent assessments for this customer
    const recentAssessments = await db('lawn_assessments')
      .where({ customer_id: customerId, confirmed_by_tech: true })
      .orderBy('service_date', 'desc')
      .limit(3)
      .select('service_date', 'overall_score', 'turf_density', 'weed_suppression', 'color_health',
        'fungus_control', 'thatch_level', 'observations', 'ai_summary', 'season');

    // Protocol context from wiki. track_key is the protocol track id; may be
    // null when the customer has no turf profile.
    const track = grassContext.trackKey || null;
    const protocol = track
      ? await db('protocol_performance').where({ grass_track: track }).first()
      : null;

    // Relevant product efficacy for products likely to be used
    const topProducts = await db('product_efficacy')
      .where('application_count', '>=', 3)
      .orderBy('efficacy_score', 'desc')
      .limit(5)
      .select('product_name', 'efficacy_score', 'avg_delta_overall', 'application_count');

    // Neighborhood benchmark
    const benchmark = await getCustomerBenchmark(customerId);

    // Any needs_baseline_photos flag
    const needsBaseline = await db('lawn_assessments')
      .where({ customer_id: customerId, needs_baseline_photos: true })
      .first();

    // FAWN weather
    let weather = null;
    try {
      const FawnWeather = require('./fawn-weather');
      const coordinates = coordinatesOf(customer);
      if (coordinates) weather = await FawnWeather.getCurrent(coordinates);
    } catch { /* ignore */ }

    return {
      customer: { name: `${customer.first_name} ${customer.last_name}`, grassTrack: track, grassType: grassContext.grassTypeLabel },
      recentAssessments: recentAssessments.map(a => ({
        date: a.service_date, overallScore: a.overall_score, summary: a.ai_summary,
        observations: a.observations, season: a.season,
      })),
      protocolContext: protocol ? {
        track, score: protocol.protocol_score,
        avgDelta: protocol.avg_delta_overall,
        visitPerformance: typeof protocol.visit_performance === 'string' ? JSON.parse(protocol.visit_performance) : protocol.visit_performance,
      } : null,
      topProducts,
      benchmark,
      needsBaselinePhotos: !!needsBaseline,
      weather,
      pressureSignals: require('./fawn-weather').getPressureSignals(),
    };
  } catch (err) {
    logger.error(`[assessment-analytics] getTechFieldContext failed: ${err.message}`);
    return null;
  }
}

// ══════════════════════════════════════════════════════════════
// RUN ALL COMPUTATIONS (weekly cron)
// ══════════════════════════════════════════════════════════════

async function runAll() {
  logger.info('[assessment-analytics] Starting full computation run');

  const results = {};
  results.efficacy = await computeProductEfficacy();
  results.protocol = await computeProtocolPerformance();
  results.completion = await computeCompletionRates();
  results.benchmarks = await computeNeighborhoodBenchmarks();
  results.contradictions = await detectContradictions();

  logger.info(`[assessment-analytics] Full run complete: ${JSON.stringify(results)}`);
  return results;
}

module.exports = {
  computeProductEfficacy,
  computeProtocolPerformance,
  computeCompletionRates,
  computeROI,
  recordCalibration,
  getTechCalibrationSummary,
  computeNeighborhoodBenchmarks,
  getCustomerBenchmark,
  detectContradictions,
  getLawnHealthSignal,
  getTechFieldContext,
  runAll,
};
