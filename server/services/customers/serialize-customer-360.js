/**
 * Pure response serializer for GET /api/admin/customers/:id (Customer 360).
 * Keeps route handler concise and preserves exact field names and coercions.
 */

const { resolveBillingLane } = require('../billing-lane');

const COLLECTIBLE_STATUSES = new Set(['sent', 'viewed', 'overdue', 'paid']);

function mapInvoiceFor360(inv, invoiceAmountDue) {
  const amountDue = invoiceAmountDue(inv);
  const isPaid = inv.status === 'paid' || inv.status === 'prepaid';
  const isCollectible = COLLECTIBLE_STATUSES.has(inv.status);
  return {
    ...inv,
    amount_due: isCollectible ? amountDue : 0,
    amount_paid: isPaid ? invoiceAmountDue({ ...inv, amount_paid: 0 }) : Number(inv.amount_paid) || 0,
  };
}

function mapCustomerCoreFor360(c, { lastContactDate, lifetimeRevenue, etDateString, countyHomes }) {
  return {
    id: c.id, firstName: c.first_name, lastName: c.last_name,
    accountId: c.account_id,
    payerId: c.payer_id || null,
    profileLabel: c.profile_label,
    isPrimaryProfile: !!c.is_primary_profile,
    email: c.email, phone: c.phone, secondaryPhone: c.secondary_phone,
    secondaryPhoneSavedByStaff: require('../call-second-phone').secondPhoneSavedByStaff(c),
    secondaryContact: c.secondary_contact_name, companyName: c.company_name,
    contactRole: c.contact_role || null,
    serviceContactName: c.service_contact_name, serviceContactRole: c.service_contact_role,
    serviceContactPhone: c.service_contact_phone,
    serviceContactEmail: c.service_contact_email,
    serviceContact2Name: c.service_contact2_name, serviceContact2Role: c.service_contact2_role,
    serviceContact2Phone: c.service_contact2_phone,
    serviceContact2Email: c.service_contact2_email,
    serviceContact3Name: c.service_contact3_name, serviceContact3Role: c.service_contact3_role,
    serviceContact3Phone: c.service_contact3_phone,
    serviceContact3Email: c.service_contact3_email,
    address: { line1: c.address_line1, line2: c.address_line2, city: c.city, state: c.state, zip: c.zip },
    property: { type: c.property_type, lawnType: c.lawn_type, sqft: c.property_sqft, lotSqft: c.lot_sqft, palmCount: c.palm_count, countyHomes },
    tier: c.waveguard_tier, monthlyRate: parseFloat(c.monthly_rate || 0),
    billingMode: c.billing_mode || null,
    billingLane: resolveBillingLane(c).mode,
    servicePausedAt: c.service_paused_at || null,
    servicePausedOn: c.service_paused_at ? etDateString(new Date(c.service_paused_at)) : null,
    servicePauseReason: c.service_pause_reason || null,
    memberSince: c.member_since, active: c.active,
    pipelineStage: c.pipeline_stage, leadScore: c.lead_score,
    churnReasonCode: c.churn_reason_code,
    leadSource: c.lead_source, leadSourceDetail: c.lead_source_detail,
    landingPageUrl: c.landing_page_url,
    assignedTo: c.assigned_to, lastContactDate,
    nextFollowUp: c.next_follow_up_date, followUpNotes: c.follow_up_notes,
    lifetimeRevenue,
    annualValue: parseFloat(c.monthly_rate || 0) * 12,
    totalServices: c.total_services,
    referralCode: c.referral_code, crmNotes: c.crm_notes,
    hasLeftGoogleReview: !!c.has_left_google_review,
    reviewMarkedAt: c.review_marked_at,
    smsPrimaryForSharedPhone: !!c.sms_primary_for_shared_phone,
  };
}

function mapPaymentConsentFor360(consent) {
  return {
    id: consent.id,
    paymentMethodId: consent.payment_method_id,
    stripePaymentMethodId: consent.stripe_payment_method_id,
    source: consent.source,
    consentTextVersion: consent.consent_text_version,
    consentTextSnapshot: consent.consent_text_snapshot,
    ip: consent.ip,
    userAgent: consent.user_agent,
    createdAt: consent.created_at,
    methodType: consent.method_type,
    cardBrand: consent.card_brand,
    lastFour: consent.last_four || consent.bank_last_four,
    expMonth: consent.exp_month,
    expYear: consent.exp_year,
    bankName: consent.bank_name,
    isDefault: !!consent.is_default,
    autopayEnabled: !!consent.autopay_enabled,
  };
}

function mapContractFor360(contract, documentRequiresSignature) {
  return {
    id: contract.id, customerId: contract.customer_id,
    paymentMethodId: contract.payment_method_id, createdBy: contract.created_by,
    contractType: contract.contract_type, title: contract.title, status: contract.status,
    recipientType: contract.recipient_type || 'customer', recipientRole: contract.recipient_role || null,
    recipientName: contract.recipient_name, recipientEmail: contract.recipient_email, recipientPhone: contract.recipient_phone,
    signingAuthorityAttested: Boolean(contract.signing_authority_attested),
    signingAuthorityAttestedAt: contract.signing_authority_attested_at || null,
    serviceName: contract.service_name, renewalDate: contract.renewal_date, cancellationDeadline: contract.cancellation_deadline,
    autoRenewalNoticeRequired: !!contract.auto_renewal_notice_required, autoRenewalNoticeSentAt: contract.auto_renewal_notice_sent_at,
    consentTextVersion: contract.consent_text_version, consentTextSnapshot: contract.consent_text_snapshot,
    contractTextSnapshot: contract.contract_text_snapshot, esignDisclosureSnapshot: contract.esign_disclosure_snapshot,
    documentTemplateId: contract.document_template_id, documentTemplateVersionId: contract.document_template_version_id,
    documentTemplateKey: contract.document_template_key, documentTemplateCategory: contract.document_template_category,
    documentTemplateDocumentType: contract.document_template_document_type,
    requiresSignature: contract.contract_type === 'document_template' ? documentRequiresSignature(contract) : true,
    documentVariablesSnapshot: contract.document_variables_snapshot || {},
    documentRenderSummary: contract.document_render_summary || {},
    shareTokenExpiresAt: contract.share_token_expires_at, sharedAt: contract.shared_at,
    viewedAt: contract.viewed_at, signedAt: contract.signed_at, signedName: contract.signed_name,
    recipientInitials: contract.recipient_initials, signerIp: contract.signer_ip, signerUserAgent: contract.signer_user_agent,
    cancelledAt: contract.cancelled_at, cancelledReason: contract.cancelled_reason,
    createdAt: contract.created_at, updatedAt: contract.updated_at,
    methodType: contract.method_type, cardBrand: contract.card_brand,
    lastFour: contract.last_four || contract.bank_last_four, bankName: contract.bank_name,
  };
}

function mapBillingSummaryFor360(balanceSummary) {
  if (!balanceSummary) return null;
  return {
    openBalance: balanceSummary.complete ? balanceSummary.total : null,
    overdueBalance: balanceSummary.complete ? balanceSummary.overdueTotal : null,
    overdueCount: balanceSummary.complete ? balanceSummary.overdueCount : null,
    complete: balanceSummary.complete,
    asOf: balanceSummary.asOf,
  };
}

function mapNutrientLedgerFor360(currentYear, nutrientLedgerSummary, nutrientLedgerRows) {
  const n = Number(Number(nutrientLedgerSummary?.nApplied || 0).toFixed(3));
  const p = Number(Number(nutrientLedgerSummary?.pApplied || 0).toFixed(3));
  const k = Number(Number(nutrientLedgerSummary?.kApplied || 0).toFixed(3));
  return {
    year: currentYear,
    summary: {
      year: currentYear,
      nApplied: n, pApplied: p, kApplied: k,
      totalN: n, totalP: p, totalK: k,
      entries: Number(nutrientLedgerSummary?.entries || 0),
      source: 'property_nutrient_ledger',
    },
    rows: nutrientLedgerRows || [],
  };
}

function mapEstimateFor360(estimate, { scheduleLinesFromEstimate, indexServicesForSchedule }) {
  return {
    ...estimate,
    priceReferences: scheduleLinesFromEstimate(estimate, indexServicesForSchedule([]), { includeSourceLines: true })
      .filter((line) => line.source === 'recurring')
      .map(({ estimateLabel, perApplicationPrice, monthlyPrice }) => ({
        name: estimateLabel, perApplicationPrice: perApplicationPrice ?? null, monthlyPrice: monthlyPrice ?? null,
      })),
  };
}

function mapVisitStatsFor360(visitStatsRow, dateOnlyForApi) {
  if (!visitStatsRow) return null;
  return {
    count: Number(visitStatsRow.count || 0),
    firstDate: dateOnlyForApi(visitStatsRow.first_date),
    lastDate: dateOnlyForApi(visitStatsRow.last_date),
  };
}

function mapPrepaidPlanFor360(plan, dateOnlyForApi) {
  return {
    ...plan,
    paidAt: plan.paidAt instanceof Date ? plan.paidAt.toISOString() : plan.paidAt,
    nextVisitDate: dateOnlyForApi(plan.nextVisitDate),
  };
}

function buildCustomer360Payload({ c, currentYear, sources, deps }) {
  const {
    etDateString, invoiceAmountDue, AwayWatch, dateOnlyForApi,
    scheduleLinesFromEstimate, indexServicesForSchedule,
    documentRequiresSignature, mapAnnualPrepayTerm, cancelFlowV2Enabled,
  } = deps;
  const lifetimeRevenue = parseFloat(sources.paymentsTotal?.net || 0);
  const mappedInvoices = (sources.invoices || []).map((inv) => mapInvoiceFor360(inv, invoiceAmountDue));

  return {
    billingSummary: mapBillingSummaryFor360(sources.balanceSummary),
    customer: mapCustomerCoreFor360(c, { lastContactDate: sources.lastContactDate, lifetimeRevenue, etDateString, countyHomes: sources.countyHomes }),
    accountProperties: sources.accountProperties.map((p) => ({
      id: p.id, profileLabel: p.profile_label,
      address: { line1: p.address_line1, line2: p.address_line2, city: p.city, state: p.state, zip: p.zip },
      pipelineStage: p.pipeline_stage, monthlyRate: parseFloat(p.monthly_rate || 0), isPrimaryProfile: !!p.is_primary_profile,
    })),
    addressNeighbors: sources.addressNeighborRows.map((n) => ({
      id: n.id, firstName: n.first_name, lastName: n.last_name, phone: n.phone,
      pipelineStage: n.pipeline_stage, matchedVia: n.matchedVia,
      address: { line1: n.address_line1, line2: n.address_line2, city: n.city, state: n.state, zip: n.zip },
    })),
    tags: sources.tags.map((t) => t.tag),
    ...(AwayWatch.awayWatchOpenFor(c) ? { awayWatchEnabled: true } : {}),
    interactions: sources.interactions,
    preferences: AwayWatch.awayWatchFieldsFor(c, sources.prefs),
    services: sources.services,
    payments: sources.payments,
    scheduled: sources.scheduled,
    upcomingScheduled: sources.upcomingScheduled,
    smsLog: sources.smsLog,
    visitStats: mapVisitStatsFor360(sources.visitStatsRow, dateOnlyForApi),
    estimates: sources.estimates.map((est) => mapEstimateFor360(est, { scheduleLinesFromEstimate, indexServicesForSchedule })),
    healthScore: sources.healthScore || null,
    invoices: mappedInvoices,
    cards: sources.cards || [],
    paymentMethodConsents: (sources.paymentMethodConsents || []).map(mapPaymentConsentFor360),
    contracts: (sources.contracts || []).map((contract) => mapContractFor360(contract, documentRequiresSignature)),
    annualPrepayTerms: (sources.annualPrepayTerms || []).map(mapAnnualPrepayTerm),
    cancelPlanEnabled: cancelFlowV2Enabled(),
    annualPrepayEstimateSuggestion: sources.annualPrepayEstimateSuggestion,
    prepaidPlans: (sources.prepaidPlans || []).map((plan) => mapPrepaidPlanFor360(plan, dateOnlyForApi)),
    photos: sources.signedPhotos,
    notificationPrefs: sources.notificationPrefs || null,
    referralInfo: sources.referralInfo || null,
    complianceRecords: sources.complianceRecords || [],
    nutrientLedger: mapNutrientLedgerFor360(currentYear, sources.nutrientLedgerSummary, sources.nutrientLedgerRows),
    customerDiscounts: sources.customerDiscounts || [],
  };
}

module.exports = { buildCustomer360Payload, mapContractFor360, mapEstimateFor360, mapInvoiceFor360, mapBillingSummaryFor360, mapPrepaidPlanFor360 };
