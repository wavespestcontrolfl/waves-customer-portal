/**
 * Bounded-concurrency data loader for GET /api/admin/customers/:id (Customer 360).
 *
 * Keeps response payloads identical to the legacy inline Promise.all while:
 *  - Skipping admin-only queries for technician tokens (techSafe360Payload still
 *    runs as defense-in-depth using the same `isTechnician` predicate).
 *  - Running DB work through a 6-slot thunk limiter instead of firing 28+ queries
 *    at once into the 10-connection Postgres pool (zero barrier waves, single
 *    awaited Promise.all so no started promise can reject unhandled).
 *  - Querying property_nutrient_ledger once per request (keeping compliance
 *    failure isolation: a failed ledger read yields summary=null, not 0 applied).
 *  - Sharing one annual_prepay_terms existence check (cached true per db outside
 *    NODE_ENV=test so production pays 0 information_schema round-trips).
 *  - Overlapping previously sequential tails (servedLastContactDate, S3 photo
 *    presigning outside the DB limiter, and annualPrepayEstimateSuggestion).
 */
const { COMPLETED_RECORD_SQL, VISIT_COUNT_SQL } = require('../customer-visit-history');

const DB_CONCURRENCY_LIMIT = 6;
const confirmedAnnualPrepayTableDbs = new WeakSet();

function createConcurrencyLimiter(limit) {
  let active = 0;
  const queue = [];

  const pump = () => {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      active += 1;
      Promise.resolve()
        .then(next.fn)
        .then(next.resolve, next.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };

  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

function getHasAnnualPrepayTerms(db, limitDb) {
  const canCache = process.env.NODE_ENV !== 'test' && db && (typeof db === 'object' || typeof db === 'function');
  if (canCache && confirmedAnnualPrepayTableDbs.has(db)) {
    return Promise.resolve(true);
  }
  return limitDb(() => Promise.resolve(db.schema.hasTable('annual_prepay_terms'))).then((exists) => {
    if (exists && canCache) confirmedAnnualPrepayTableDbs.add(db);
    return Boolean(exists);
  });
}

// A customer's prepaid years with what a renewal starts from: the office's page and a technician's Billing tab.
async function annualPrepayTermRows(db, customerId, annualPrepayTermSetupFeeFallback) {
  const rows = await db('annual_prepay_terms as apt')
    .leftJoin('invoices as inv', 'apt.prepay_invoice_id', 'inv.id')
    // The immutable one-time setup share riding the prepay invoice
    // (codex #3591 r72 P1): renewals default from the pre-tax
    // subtotal, and the $99 setup inside it is NOT renewal coverage.
    .leftJoin('setup_fee_claims as sfc', 'apt.prepay_invoice_id', 'sfc.invoice_id')
    .leftJoin('scheduled_services as ss', 'apt.last_scheduled_service_id', 'ss.id')
    .where('apt.customer_id', customerId)
    .select(
      'apt.*',
      'inv.invoice_number as prepay_invoice_number',
      'inv.status as prepay_invoice_status',
      'inv.total as prepay_invoice_total',
      'inv.subtotal as prepay_invoice_subtotal',
      'sfc.amount as prepay_setup_fee_amount',
      'inv.line_items as prepay_invoice_line_items',
      'ss.service_type as last_scheduled_service_type',
    )
    .orderBy('apt.term_end', 'desc')
    .limit(5);
  return Array.isArray(rows)
    ? rows.map((row) => {
      annualPrepayTermSetupFeeFallback(row);
      delete row.prepay_invoice_line_items;
      return row;
    })
    : rows;
}

function loadAnnualPrepayTerms(db, c, hasTablePromise, limitDb, { annualPrepayTermSetupFeeFallback, logger }) {
  return hasTablePromise
    .then((exists) => (exists ? limitDb(() => annualPrepayTermRows(db, c.id, annualPrepayTermSetupFeeFallback)) : []))
    .catch((e) => {
      logger.warn(`[customers:${c.id}] annual_prepay_terms: ${e.message}`);
      return [];
    });
}

function loadConsumedEstimateIds(db, c, hasTablePromise, limitDb, { logger }) {
  // Complete consumed-estimate set for prefill exclusion; read failure poisons
  // the set (null) so suggestion skips rather than using an incomplete list.
  return hasTablePromise
    .then((exists) => (exists
      ? limitDb(() => Promise.resolve(
        db('annual_prepay_terms')
          .where({ customer_id: c.id })
          .whereNotNull('source_estimate_id')
          .pluck('source_estimate_id'),
      ))
      : []))
    .catch((e) => {
      logger.warn(`[customers:${c.id}] annual_prepay_consumed_estimates: ${e.message}`);
      return null;
    });
}

function signPhotos(photos, customerId, { PhotoService, logger }) {
  return Promise.all((photos || []).map(async (p) => {
    if (!p.s3_key) return { ...p, url: null, s3_url: null };
    try {
      return { ...p, url: await PhotoService.getViewUrl(p.s3_key, 300), s3_url: null };
    } catch (err) {
      logger.warn(`[customers:${customerId}] service photo presign failed: ${err.message}`);
      return { ...p, url: null, s3_url: null };
    }
  }));
}

function loadNutrientLedger(db, customerId, currentYear, limitDb, { summarizeLedgerRows, logger }) {
  // Single ledger query drives both the 25-row display list and full-year
  // compliance summary. A ledger read failure sets ok=false so summary stays
  // null (never summarized as 0 applied).
  const ledgerStatePromise = limitDb(() => Promise.resolve(
    db('property_nutrient_ledger')
      .where({ customer_id: customerId, application_year: currentYear })
      .orderBy('application_date', 'desc')
      .orderBy('created_at', 'desc'),
  ).then((rows) => ({ ok: true, rows: Array.isArray(rows) ? rows : [] }))
    .catch((e) => {
      logger.warn(`[customers:${customerId}] property_nutrient_ledger: ${e.message}`);
      return { ok: false, rows: [] };
    }));

  const turfPromise = limitDb(() => Promise.resolve(
    db('customer_turf_profiles').where({ customer_id: customerId, active: true }).first('lawn_sqft'),
  ));

  const nutrientLedgerSummaryPromise = Promise.all([ledgerStatePromise, turfPromise])
    .then(([ledgerState, turf]) => (ledgerState.ok
      ? summarizeLedgerRows(ledgerState.rows.slice(), currentYear, { lawnSqft: turf?.lawn_sqft })
      : null))
    .catch((e) => {
      logger.warn(`[customers:${customerId}] property_nutrient_ledger_summary: ${e.message}`);
      return null;
    });

  return {
    nutrientLedgerRowsPromise: ledgerStatePromise.then((state) => state.rows.slice(0, 25)),
    nutrientLedgerSummaryPromise,
  };
}

function loadSignedPhotos(db, customerId, limitDb, { PhotoService, logger }) {
  const photosPromise = limitDb(() => Promise.resolve(
    db('service_photos')
      .join('service_records', 'service_photos.service_record_id', 'service_records.id')
      .where('service_records.customer_id', customerId)
      .select(
        'service_photos.id', 'service_photos.s3_key', 'service_photos.s3_url',
        'service_photos.caption', 'service_photos.service_record_id', 'service_photos.created_at',
      )
      .orderBy('service_photos.created_at', 'desc')
      .limit(12),
  ).catch((e) => { logger.warn(`[customers:${customerId}] service_photos: ${e.message}`); return []; }));

  // Local S3 HMAC presigning uses no DB connections; run outside the DB limiter.
  return photosPromise.then((photos) => signPhotos(photos, customerId, { PhotoService, logger }));
}

// What was diagnosed on each visit, with its photos (owner 2026-12-28).
async function withDiagnoses(records, db) {
  const byVisit = await require('../diagnose-reads').diagnosesByVisit(records.map((record) => record.scheduled_service_id), db);
  return records.map((record) => ({ ...record, diagnoses: byVisit.get(record.scheduled_service_id) || [] }));
}

function loadSharedCustomer360Sources({ db, c, req, isTechnician, currentYear, focusServiceId, limitDb, deps }) {
  const { etDateString, customerScheduledHistory, summarizeLedgerRows, PhotoService, logger } = deps;
  const ledger = loadNutrientLedger(db, c.id, currentYear, limitDb, { summarizeLedgerRows, logger });

  return {
    countyHomesPromise: limitDb(() => require('../property-county-facts').customerHomeFacts(c.id, db))
      .catch((e) => { logger.warn(`[customers:${c.id}] county_facts: ${e.code || e.name}`); return []; }),
    prefsPromise: limitDb(() => Promise.resolve(db('property_preferences').where({ customer_id: c.id }).first())),
    servicesPromise: limitDb(() => Promise.resolve(
      db('service_records')
        .where({ 'service_records.customer_id': c.id })
        .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
        .select('service_records.*', 'technicians.name as technician_name')
        .orderBy('service_records.service_date', 'desc')
        .limit(20),
    ).then((rows) => withDiagnoses(rows, db))),
    scheduledPromise: limitDb(() => Promise.resolve(customerScheduledHistory(db, c.id, { focusServiceId, req }))),
    upcomingScheduledPromise: limitDb(() => Promise.resolve(
      db('scheduled_services as ss')
        .leftJoin('technicians as tech', 'ss.technician_id', 'tech.id')
        .select('ss.*', 'tech.name as technician_name')
        .where('ss.customer_id', c.id)
        .modify((q) => { if (isTechnician && req.technicianId) q.where('ss.technician_id', req.technicianId); })
        .where('ss.scheduled_date', '>=', etDateString())
        .whereNotIn('ss.status', ['cancelled', 'canceled', 'completed', 'rescheduled', 'skipped', 'no_show'])
        .orderBy('ss.scheduled_date')
        .orderBy('ss.window_start')
        .limit(20),
    )),
    signedPhotosPromise: loadSignedPhotos(db, c.id, limitDb, { PhotoService, logger }),
    complianceRecordsPromise: limitDb(() => Promise.resolve(
      db('property_application_history')
        .leftJoin('products_catalog', 'property_application_history.product_id', 'products_catalog.id')
        .leftJoin('technicians', 'property_application_history.technician_id', 'technicians.id')
        .where({ 'property_application_history.customer_id': c.id })
        .whereNull('property_application_history.retracted_at')
        .select('property_application_history.*', 'products_catalog.name as product_name', 'technicians.name as technician_name')
        .orderBy('property_application_history.application_date', 'desc')
        .limit(10),
    ).catch((e) => { logger.warn(`[customers:${c.id}] property_application_history: ${e.message}`); return []; })),
    ...ledger,
    visitStatsPromise: limitDb(() => Promise.resolve(
      db('service_records')
        .where({ customer_id: c.id })
        .whereRaw(COMPLETED_RECORD_SQL)
        .whereNotNull('service_date')
        .first(
          db.raw(`${VISIT_COUNT_SQL} AS count`),
          db.raw('MIN(service_date) AS first_date'),
          db.raw('MAX(service_date) AS last_date'),
        ),
    ).catch((e) => { logger.warn(`[customers:${c.id}] visit_stats: ${e.message}`); return null; })),
  };
}

function emptyAdminCustomer360Sources() {
  return {
    tagsPromise: Promise.resolve([]),
    interactionsPromise: Promise.resolve([]),
    estimatesPromise: Promise.resolve([]),
    paymentsPromise: Promise.resolve([]),
    paymentsTotalPromise: Promise.resolve({ net: 0 }),
    smsLogPromise: Promise.resolve([]),
    healthScorePromise: Promise.resolve(null),
    invoicesPromise: Promise.resolve([]),
    cardsPromise: Promise.resolve([]),
    paymentMethodConsentsPromise: Promise.resolve([]),
    contractsPromise: Promise.resolve([]),
    notificationPrefsPromise: Promise.resolve(null),
    referralInfoPromise: Promise.resolve(null),
    customerDiscountsPromise: Promise.resolve([]),
    accountPropertiesPromise: Promise.resolve([]),
    annualPrepayTermsPromise: Promise.resolve([]),
    prepaidPlansPromise: Promise.resolve([]),
    addressNeighborRowsPromise: Promise.resolve([]),
    balanceSummaryPromise: Promise.resolve(null),
    lastContactDatePromise: Promise.resolve(null),
    annualPrepayEstimateSuggestionPromise: Promise.resolve(null),
  };
}

function loadBillingAdminSources({ db, c, limitDb, deps }) {
  const {
    lifetimeRevenueFor, annualPrepayTermSetupFeeFallback, listCustomerPrepaidPlans,
    openBalanceSummary, whereEstimateOnCustomerRecord, buildAnnualPrepayEstimateSuggestion,
    cadenceFromEstimateLine, logger,
  } = deps;
  const hasAnnualPrepayTermsPromise = getHasAnnualPrepayTerms(db, limitDb);
  const annualPrepayTermsPromise = loadAnnualPrepayTerms(db, c, hasAnnualPrepayTermsPromise, limitDb, { annualPrepayTermSetupFeeFallback, logger });
  const consumedEstimateIdsPromise = loadConsumedEstimateIds(db, c, hasAnnualPrepayTermsPromise, limitDb, { logger });
  const estimatesPromise = limitDb(() => Promise.resolve(
    whereEstimateOnCustomerRecord(db('estimates'), c).orderBy('created_at', 'desc'),
  ));
  const annualPrepayEstimateSuggestionPromise = Promise.all([estimatesPromise, consumedEstimateIdsPromise])
    .then(([estimates, consumedEstimateIds]) => (consumedEstimateIds === null
      ? null
      : limitDb(() => Promise.resolve(
        buildAnnualPrepayEstimateSuggestion(estimates, {
          excludeEstimateIds: consumedEstimateIds, resolveLineCadence: cadenceFromEstimateLine, db,
        }),
      ))))
    .catch((e) => { logger.warn(`[customers:${c.id}] annual_prepay_estimate_suggestion: ${e.message}`); return null; });

  return {
    estimatesPromise,
    paymentsPromise: limitDb(() => Promise.resolve(
      db('payments')
        .where({ 'payments.customer_id': c.id })
        .leftJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id')
        .select(
          'payments.*',
          db.raw('COALESCE(payments.card_brand, payment_methods.card_brand) as card_brand'),
          db.raw('COALESCE(payments.card_last_four, payment_methods.last_four) as last_four'),
        )
        .orderBy('payment_date', 'desc')
        .limit(20),
    )),
    paymentsTotalPromise: limitDb(() => Promise.resolve(lifetimeRevenueFor(db, c.id))
      .then((net) => ({ net }))
      .catch((e) => { logger.warn(`[customers:${c.id}] payments_sum: ${e.message}`); return { net: 0 }; })),
    invoicesPromise: limitDb(() => Promise.resolve(
      db('invoices').where({ customer_id: c.id }).orderBy('created_at', 'desc').limit(10),
    ).catch((e) => { logger.warn(`[customers:${c.id}] invoices: ${e.message}`); return []; })),
    cardsPromise: limitDb(() => Promise.resolve(
      db('payment_methods').where({ customer_id: c.id }),
    ).catch((e) => { logger.warn(`[customers:${c.id}] payment_methods: ${e.message}`); return []; })),
    paymentMethodConsentsPromise: limitDb(() => Promise.resolve(
      db('payment_method_consents as pmc')
        .leftJoin('payment_methods as pm', 'pmc.payment_method_id', 'pm.id')
        .where('pmc.customer_id', c.id)
        .select(
          'pmc.id', 'pmc.payment_method_id', 'pmc.stripe_payment_method_id', 'pmc.source',
          'pmc.consent_text_version', 'pmc.consent_text_snapshot', 'pmc.ip', 'pmc.user_agent', 'pmc.created_at',
          'pm.method_type', 'pm.card_brand', 'pm.last_four', 'pm.exp_month', 'pm.exp_year',
          'pm.bank_name', 'pm.bank_last_four', 'pm.is_default', 'pm.autopay_enabled',
        )
        .orderBy('pmc.created_at', 'desc')
        .limit(20),
    ).catch((e) => { logger.warn(`[customers:${c.id}] payment_method_consents: ${e.message}`); return []; })),
    annualPrepayTermsPromise,
    prepaidPlansPromise: limitDb(() => Promise.resolve(listCustomerPrepaidPlans(db, c.id))
      .catch((e) => { logger.warn(`[customers:${c.id}] prepaid_plans: ${e.message}`); return []; })),
    balanceSummaryPromise: limitDb(() => Promise.resolve(openBalanceSummary(c.id, { displayLimit: 0 }))
      .catch((e) => { logger.warn(`[customers:${c.id}] balance_summary: ${e.message}`); return null; })),
    annualPrepayEstimateSuggestionPromise,
  };
}

function loadCrmAdminSources({ db, c, limitDb, deps }) {
  const {
    excludeUnresolvedSendReservations, latestHealthScoreForCustomer,
    accountPropertySummary, findCustomersAtAddress, servedLastContactDate, logger,
  } = deps;

  return {
    tagsPromise: limitDb(() => Promise.resolve(db('customer_tags').where({ customer_id: c.id }).select('tag'))),
    interactionsPromise: limitDb(() => Promise.resolve(
      db('customer_interactions').where({ customer_id: c.id }).orderBy('created_at', 'desc').limit(30),
    )),
    smsLogPromise: limitDb(() => Promise.resolve(
      excludeUnresolvedSendReservations(db('sms_log').where({ customer_id: c.id }))
        .orderBy('created_at', 'desc')
        .limit(20),
    )),
    healthScorePromise: limitDb(() => Promise.resolve(latestHealthScoreForCustomer(c.id))),
    contractsPromise: limitDb(() => Promise.resolve(
      db('customer_contracts as cc')
        .leftJoin('payment_methods as pm', 'cc.payment_method_id', 'pm.id')
        .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
        .where('cc.customer_id', c.id)
        .select(
          'cc.*', 'pm.method_type', 'pm.card_brand', 'pm.last_four', 'pm.bank_name', 'pm.bank_last_four',
          'dt.requires_signature as document_template_requires_signature',
          'dt.category as document_template_category', 'dt.document_type as document_template_document_type',
        )
        .orderBy('cc.created_at', 'desc')
        .limit(20),
    ).catch((e) => { logger.warn(`[customers:${c.id}] customer_contracts: ${e.message}`); return []; })),
    notificationPrefsPromise: limitDb(() => Promise.resolve(
      db('notification_prefs').where({ customer_id: c.id }).first(),
    ).catch((e) => { logger.warn(`[customers:${c.id}] notification_prefs: ${e.message}`); return null; })),
    referralInfoPromise: limitDb(() => Promise.resolve(
      db('referral_promoters').where({ customer_id: c.id }).first(),
    ).catch((e) => { logger.warn(`[customers:${c.id}] referral_promoters: ${e.message}`); return null; })),
    customerDiscountsPromise: limitDb(() => Promise.resolve(
      db('customer_discounts')
        .where({ 'customer_discounts.customer_id': c.id })
        .leftJoin('discounts', 'customer_discounts.discount_id', 'discounts.id')
        .select('customer_discounts.*', 'discounts.name as discount_name', 'discounts.discount_type', 'discounts.amount as discount_value'),
    ).catch((e) => { logger.warn(`[customers:${c.id}] customer_discounts: ${e.message}`); return []; })),
    accountPropertiesPromise: limitDb(() => Promise.resolve(accountPropertySummary(c.account_id, c.id))
      .catch((e) => { logger.warn(`[customers:${c.id}] account_properties: ${e.message}`); return []; })),
    addressNeighborRowsPromise: limitDb(() => Promise.resolve(
      findCustomersAtAddress(db, [c.address_line1, c.address_line2, c.city, c.zip].filter(Boolean).join(', '), { excludeCustomerId: c.id }),
    ).then((rows) => rows.filter((r) => !(c.account_id && r.account_id === c.account_id)))
      .catch((e) => { logger.warn(`[customers:${c.id}] address_neighbors: ${e.message}`); return []; })),
    lastContactDatePromise: limitDb(() => Promise.resolve(servedLastContactDate(c))),
  };
}

async function loadCustomer360Sources({
  db, c, req, isTechnician, currentYear, focusServiceId,
  concurrencyLimit = DB_CONCURRENCY_LIMIT, deps,
}) {
  const limitDb = createConcurrencyLimiter(concurrencyLimit);
  const shared = loadSharedCustomer360Sources({
    db, c, req, isTechnician, currentYear, focusServiceId, limitDb, deps,
  });
  const admin = isTechnician
    ? emptyAdminCustomer360Sources()
    : {
      ...loadBillingAdminSources({ db, c, limitDb, deps }),
      ...loadCrmAdminSources({ db, c, limitDb, deps }),
    };

  const keys = [
    ['countyHomes', shared.countyHomesPromise],
    ['prefs', shared.prefsPromise],
    ['services', shared.servicesPromise],
    ['scheduled', shared.scheduledPromise],
    ['upcomingScheduled', shared.upcomingScheduledPromise],
    ['signedPhotos', shared.signedPhotosPromise],
    ['complianceRecords', shared.complianceRecordsPromise],
    ['nutrientLedgerRows', shared.nutrientLedgerRowsPromise],
    ['nutrientLedgerSummary', shared.nutrientLedgerSummaryPromise],
    ['visitStatsRow', shared.visitStatsPromise],
    ['tags', admin.tagsPromise],
    ['interactions', admin.interactionsPromise],
    ['estimates', admin.estimatesPromise],
    ['payments', admin.paymentsPromise],
    ['paymentsTotal', admin.paymentsTotalPromise],
    ['smsLog', admin.smsLogPromise],
    ['healthScore', admin.healthScorePromise],
    ['invoices', admin.invoicesPromise],
    ['cards', admin.cardsPromise],
    ['paymentMethodConsents', admin.paymentMethodConsentsPromise],
    ['contracts', admin.contractsPromise],
    ['notificationPrefs', admin.notificationPrefsPromise],
    ['referralInfo', admin.referralInfoPromise],
    ['customerDiscounts', admin.customerDiscountsPromise],
    ['accountProperties', admin.accountPropertiesPromise],
    ['annualPrepayTerms', admin.annualPrepayTermsPromise],
    ['prepaidPlans', admin.prepaidPlansPromise],
    ['addressNeighborRows', admin.addressNeighborRowsPromise],
    ['balanceSummary', admin.balanceSummaryPromise],
    ['lastContactDate', admin.lastContactDatePromise],
    ['annualPrepayEstimateSuggestion', admin.annualPrepayEstimateSuggestionPromise],
  ];

  const resolved = await Promise.all(keys.map(([, promise]) => promise));
  return Object.fromEntries(keys.map(([name], index) => [name, resolved[index]]));
}

module.exports = {
  DB_CONCURRENCY_LIMIT,
  createConcurrencyLimiter,
  loadCustomer360Sources,
  annualPrepayTermRows,
};
