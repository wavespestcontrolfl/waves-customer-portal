/**
 * Server-owned catalog over the existing TOOLS + executeTool modules.
 * Policy is explicit: a new/unclassified tool cannot be discovered or executed.
 * No model-supplied module, URL, SQL, actor, or approval is executable here.
 */
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const policy = require('./action-policy.json');
const {
  UI_GATED_WRITE_TOOL_NAMES, WRITE_TWO_STEP_TOOL_NAMES, CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES,
  FULL_ACCESS_TWO_STEP_TOOL_NAMES, FULL_ACCESS_READ_TOOL_NAMES,
} = require('./write-gates');
const { threadsEnabled } = require('./threads');
const { mergeCustomersEnabled, deleteDuplicateCustomerEnabled } = require('./customer-lifecycle-tools');
const { gateEnvValue, ibAddVisitServiceLive, ibLabelPhotoLive, ibAcceptEstimateLive, ibBookPlanVisitsLive, ibQuickMoveLive, linkedVisitsTogetherLive, ibSendEstimateLive, ibLeadConvertLive, ibRecordPaymentLive, ibVoidInvoiceLive, ibRefundPaymentLive, ibChargeSavedCardLive, ibApplyCreditLive, ibInvoiceAmountsLive, ibPayoutsLive, ibStaffLoginsLive, ibStoreOrdersLive, ibNewsletterHoldLive, ibBlogPublishLive, ibSocialPostLive, ibEnRouteLive, ibSplitVisitLive, ibCompleteVisitLive, ibPlaceCallLive, ibSendContractLive, ibNewContractLive, ibEnterExpenseLive, ibPrepaySwitchLive, ibScheduleSmsLive, ibInvoiceEditsLive, ibInvoiceRemindersLive, ibPaymentPlanLive, ibComposeEmailLive, ibSetBillToLive, ibUnblockSenderLive, ibAgentReviewDraftsLive } = require('../../config/feature-gates');
const { invoiceActionsLive } = require('./invoice-action-tools');
const { repriceVisitsLive } = require('./reprice-visits-tools');
const { adminReadLive, ADMIN_READ_FIND_TOOL, ADMIN_READ_DATA_TOOL } = require('./admin-read-tools');
const OFFICE_READ_TOOL_NAMES = new Set([ADMIN_READ_FIND_TOOL, ADMIN_READ_DATA_TOOL]);
const { adminWriteLive } = require('./admin-write-tools');
const AGENT_ESTIMATE_TOOL_NAMES = require('./agent-estimate-policy');
const apiToolDefinition = require('./tool-definition');
const { validScope } = require('./scope-policy');

const MODULES = [
  ['customer-estimate-tools', 'CUSTOMER_ESTIMATE_TOOLS', 'executeCustomerEstimateTool'],
  ['property-tools', 'PROPERTY_TOOLS', 'executePropertyTool'],
  ['tools', 'TOOLS', 'executeTool'],
  ['schedule-tools', 'SCHEDULE_TOOLS', 'executeScheduleTool'],
  ['closeout-tools', 'CLOSEOUT_TOOLS', 'executeCloseoutTool'],
  ['closeout-repair-tools', 'CLOSEOUT_REPAIR_TOOLS', 'executeCloseoutRepairTool'],
  ['receipt-resend-tools', 'RECEIPT_RESEND_TOOLS', 'executeReceiptResendTool'],
  ['customer-link-tools', 'CUSTOMER_LINK_TOOLS', 'executeCustomerLinkTool'],
  ['reprice-visits-tools', 'REPRICE_VISITS_TOOLS', 'executeRepriceVisitsTool'],
  ['book-plan-visits-tools', 'BOOK_PLAN_VISITS_TOOLS', 'executeBookPlanVisitsTool'],
  ['quick-move-tools', 'QUICK_MOVE_TOOLS', 'executeQuickMoveTool'],
  ['linked-visits-tools', 'LINKED_VISITS_TOOLS', 'executeLinkedVisitsTool'],
  ['dashboard-tools', 'DASHBOARD_TOOLS', 'executeDashboardTool'],
  ['seo-tools', 'SEO_TOOLS', 'executeSeoTool'],
  ['procurement-tools', 'PROCUREMENT_TOOLS', 'executeProcurementTool'],
  ['revenue-tools', 'REVENUE_TOOLS', 'executeRevenueTool'],
  ['tech-tools', 'TECH_TOOLS', 'executeTechTool'],
  ['tech-action-tools', 'TECH_ACTION_TOOLS', 'executeTechActionTool'],
  ['truck-kit-tools', 'TRUCK_KIT_TOOLS', 'executeTruckKitTool'],
  ['review-tools', 'REVIEW_TOOLS', 'executeReviewTool'],
  ['comms-tools', 'COMMS_TOOLS', 'executeCommsTool'],
  ['tax-tools', 'TAX_TOOLS', 'executeTaxTool'],
  ['leads-tools', 'LEADS_TOOLS', 'executeLeadsTool'],
  ['email-tools', 'EMAIL_TOOLS', 'executeEmailTool'],
  ['banking-tools', 'BANKING_TOOLS', 'executeBankingTool'],
  ['estimate-tools', 'ESTIMATE_TOOLS', 'executeEstimateTool'],
  ['customer-lifecycle-tools', 'CUSTOMER_LIFECYCLE_TOOLS', 'executeCustomerLifecycleTool'],
  ['history-tools', 'HISTORY_TOOLS', 'executeHistoryTool'],
  ['customer-history-tools', 'CUSTOMER_HISTORY_TOOLS', 'executeCustomerHistoryTool'],
  ['ops-tools', 'OPS_TOOLS', 'executeOpsTool'],
  ['sentry-ops-tools', 'SENTRY_OPS_TOOLS', 'executeSentryOpsTool'],
  ['cloudflare-ops-tools', 'CLOUDFLARE_OPS_TOOLS', 'executeCloudflareOpsTool'],
  ['twilio-ops-tools', 'TWILIO_OPS_TOOLS', 'executeTwilioOpsTool'],
  ['stripe-ops-tools', 'STRIPE_OPS_TOOLS', 'executeStripeOpsTool'],
  ['github-ops-tools', 'GITHUB_OPS_TOOLS', 'executeGithubOpsTool'],
  ['store-ops-tools', 'STORE_OPS_TOOLS', 'executeStoreOpsTool'],
  ['growthbook-tools', 'GROWTHBOOK_TOOLS', 'executeGrowthbookTool'],
  ['google-ads-ops-tools', 'GOOGLE_ADS_OPS_TOOLS', 'executeGoogleAdsOpsTool'],
  ['token-health-tools', 'TOKEN_HEALTH_TOOLS', 'executeTokenHealthTool'],
  ['sendgrid-ops-tools', 'SENDGRID_OPS_TOOLS', 'executeSendgridOpsTool'],
  ['dataforseo-ops-tools', 'DATAFORSEO_OPS_TOOLS', 'executeDataforseoOpsTool'],
  ['gbp-ops-tools', 'GBP_OPS_TOOLS', 'executeGbpOpsTool'],
  ['ga4-ops-tools', 'GA4_OPS_TOOLS', 'executeGa4OpsTool'],
  ['meta-ads-ops-tools', 'META_ADS_OPS_TOOLS', 'executeMetaAdsOpsTool'],
  ['bouncie-ops-tools', 'BOUNCIE_OPS_TOOLS', 'executeBouncieOpsTool'],
  ['apify-ops-tools', 'APIFY_OPS_TOOLS', 'executeApifyOpsTool'],
  ['social-ops-tools', 'SOCIAL_OPS_TOOLS', 'executeSocialOpsTool'],
  ['managed-agents-ops-tools', 'MANAGED_AGENTS_OPS_TOOLS', 'executeManagedAgentsOpsTool'],
  ['job-health-tools', 'JOB_HEALTH_TOOLS', 'executeJobHealthTool'],
  ['switch-tools', 'SWITCH_TOOLS', 'executeSwitchTool'],
  ['gap-report-tools', 'GAP_REPORT_TOOLS', 'executeGapReportTool'],
  ['needs-me-tools', 'NEEDS_ME_TOOLS', 'executeNeedsMeTool'],
  ['billing-reader-tools', 'BILLING_READER_TOOLS', 'executeBillingReaderTool'],
  ['billing-write-tools', 'BILLING_WRITE_TOOLS', 'executeBillingWriteTool'],
  ['estimate-accept-tools', 'ESTIMATE_ACCEPT_TOOLS', 'executeEstimateAcceptTool'],
  ['estimate-send-tools', 'ESTIMATE_SEND_TOOLS', 'executeEstimateSendTool'],
  ['invoice-action-tools', 'INVOICE_ACTION_TOOLS', 'executeInvoiceActionTool'],
  ['record-payment-tools', 'RECORD_PAYMENT_TOOLS', 'executeRecordPaymentTool'],
  ['lead-convert-tools', 'LEAD_CONVERT_TOOLS', 'executeLeadConvertTool'],
  ['void-invoice-tools', 'VOID_INVOICE_TOOLS', 'executeVoidInvoiceTool'],
  ['refund-tools', 'REFUND_TOOLS', 'executeRefundTool'],
  ['charge-card-tools', 'CHARGE_CARD_TOOLS', 'executeChargeCardTool'],
  ['apply-credit-tools', 'APPLY_CREDIT_TOOLS', 'executeApplyCreditTool'],
  ['invoice-amounts-tools', 'INVOICE_AMOUNTS_TOOLS', 'executeInvoiceAmountsTool'],
  ['payout-tools', 'PAYOUT_TOOLS', 'executePayoutTool'],
  ['staff-login-tools', 'STAFF_LOGIN_TOOLS', 'executeStaffLoginTool'],
  ['store-order-tools', 'STORE_ORDER_TOOLS', 'executeStoreOrderTool'],
  ['newsletter-hold-tools', 'NEWSLETTER_HOLD_TOOLS', 'executeNewsletterHoldTool'],
  ['blog-publish-tools', 'BLOG_PUBLISH_TOOLS', 'executeBlogPublishTool'],
  ['social-post-tools', 'SOCIAL_POST_TOOLS', 'executeSocialPostTool'],
  ['social-unschedule-tools', 'SOCIAL_UNSCHEDULE_TOOLS', 'executeSocialUnscheduleTool'],
  ['en-route-tools', 'EN_ROUTE_TOOLS', 'executeEnRouteTool'],
  ['shelf-count-tools', 'SHELF_COUNT_TOOLS', 'executeShelfCountTool'],
  ['split-visit-tools', 'SPLIT_VISIT_TOOLS', 'executeSplitVisitTool'],
  ['add-visit-service-tools', 'ADD_VISIT_SERVICE_TOOLS', 'executeAddVisitServiceTool'],
  ['photo-label-tools', 'PHOTO_LABEL_TOOLS', 'executePhotoLabelTool'],
  ['complete-visit-tools', 'COMPLETE_VISIT_TOOLS', 'executeCompleteVisitTool'],
  ['place-call-tools', 'PLACE_CALL_TOOLS', 'executePlaceCallTool'],
  ['send-contract-tools', 'SEND_CONTRACT_TOOLS', 'executeSendContractTool'],
  ['new-contract-tools', 'NEW_CONTRACT_TOOLS', 'executeNewContractTool'],
  ['enter-expense-tools', 'ENTER_EXPENSE_TOOLS', 'executeEnterExpenseTool'],
  ['house-note-tools', 'HOUSE_NOTE_TOOLS', 'executeHouseNoteTool'],
  ['customer-decision-tools', 'CUSTOMER_DECISION_TOOLS', 'executeCustomerDecisionTool'],
  ['learned-price-tools', 'LEARNED_PRICE_TOOLS', 'executeLearnedPriceTool'],
  ['staff-document-draft-tools', 'STAFF_DOCUMENT_DRAFT_TOOLS', 'executeStaffDocumentDraftTool'],
  ['prepay-switch-tools', 'PREPAY_SWITCH_TOOLS', 'executePrepaySwitchTool'],
  ['schedule-sms-tools', 'SCHEDULE_SMS_TOOLS', 'executeScheduleSmsTool'],
  ['invoice-edit-tools', 'INVOICE_EDIT_TOOLS', 'executeInvoiceEditTool'],
  ['invoice-reminder-tools', 'INVOICE_REMINDER_TOOLS', 'executeInvoiceReminderTool'],
  ['payment-plan-tools', 'PAYMENT_PLAN_TOOLS', 'executePaymentPlanTool'],
  ['compose-email-tools', 'COMPOSE_EMAIL_TOOLS', 'executeComposeEmailTool'],
  ['create-invoice-tools', 'CREATE_INVOICE_TOOLS', 'executeCreateInvoiceTool'],
  ['bill-to-tools', 'BILL_TO_TOOLS', 'executeBillToTool'],
  ['service-contact-tools', 'SERVICE_CONTACT_TOOLS', 'executeServiceContactTool'],
  ['lawn-irrigation-write-tools', 'LAWN_IRRIGATION_WRITE_TOOLS', 'executeLawnIrrigationWriteTool'],
  ['agent-review-tools', 'AGENT_REVIEW_TOOLS', 'executeAgentReviewTool'],
  ['dispatch-alert-tools', 'DISPATCH_ALERT_TOOLS', 'executeDispatchAlertTool'],
  ['family-link-tools', 'FAMILY_LINK_TOOLS', 'executeFamilyLinkTool'],
  ['unblock-sender-tools', 'UNBLOCK_SENDER_TOOLS', 'executeUnblockSenderTool'],
  ['choice-tools', 'CHOICE_TOOLS', 'executeChoiceTool'],
  ['chart-tools', 'CHART_TOOLS', 'executeChartTool'],
  ['admin-read-tools', 'ADMIN_READ_TOOLS', 'executeAdminReadTool'],
  ['admin-write-tools', 'ADMIN_WRITE_TOOLS', 'executeAdminWriteTool'],
  ['address-tools', 'ADDRESS_TOOLS', 'executeAddressTool'],
  ['outside-account-tools', 'OUTSIDE_ACCOUNT_TOOLS', 'executeOutsideAccountTool'],
  ['field-dev-notes-tools', 'FIELD_DEV_NOTES_TOOLS', 'executeFieldDevNotesTool'],
];

const ajv = new Ajv({ strict: false, allErrors: true, coerceTypes: false });
addFormats(ajv);
const actions = new Map();
// What a technician may reach: the reads in tech-tools, and the carded actions in tech-action-tools, which are theirs alone.
const TECH_MODULES = new Set(['tech-tools.js', 'tech-action-tools.js']);
function roleFits(moduleName, p) {
  if (moduleName === 'tech-action-tools') return p.role === 'technician' && p.approval === 'ui_confirm';
  return p.role === 'admin' || (p.role === 'technician_or_admin' && moduleName === 'tech-tools' && p.kind === 'read');
}
const policyErrors = [];
for (const [moduleName, exportName, executeName] of MODULES) {
  const mod = require(`./${moduleName}`);
  for (const tool of mod[exportName] || []) {
    const p = policy[tool.name];
    const approval = UI_GATED_WRITE_TOOL_NAMES.has(tool.name) ? 'ui_confirm'
      : CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES.has(tool.name) ? 'confirmed_endpoint' : null;
    if (!p || p.module !== `${moduleName}.js` || p.approval !== approval
      || !['read', 'internal_write', 'external_action'].includes(p.kind)
      || (p.kind === 'read') !== (approval === null)
      || !roleFits(moduleName, p)
      // A tool without a reviewed data scope is unreachable: not discoverable,
      // not executable, and refused by the task-context guards (scope-policy.js).
      || !validScope(p)
      // say_aloud: the glasses may read such an answer aloud. Never a tool that returns a balance, code, rate or customer.
      || !(p.say_aloud === undefined || (p.say_aloud === true && p.kind === 'read'))
      // asks_aloud: a change that asks for what is missing; the glasses may read that question aloud, never a claim.
      || !(p.asks_aloud === undefined || (p.asks_aloud === true && p.kind !== 'read'))
      // press_with_own_gate: its card takes the double press on the glasses without GATE_GLASSES_PRESS_FINISH.
      || !(p.press_with_own_gate === undefined || (p.press_with_own_gate === true && p.approval === 'ui_confirm'))
      || typeof mod[executeName] !== 'function' || actions.has(tool.name)) {
      policyErrors.push(tool.name);
      continue;
    }
    // Reject extra top-level fields, including actor/approval/hidden pin injection.
    // Existing domain schemas retain their nested semantics and validators.
    const schema = { ...tool.input_schema, additionalProperties: false };
    actions.set(tool.name, {
      id: tool.name, ...p, schema, definition: apiToolDefinition(tool),
      validate: ajv.compile(schema), executor: mod[executeName],
      retry: p.kind === 'read' ? 'read_only' : 'reconcile_before_retry',
      verification: 'domain_result',
    });
  }
}

const DISCOVERY_TOOL = {
  name: 'discover_capabilities',
  description: 'Find and load authorized tools across the whole admin portal. Search before claiming a capability is unavailable. Page context never restricts these results. Returns actual support or a specific unavailable reason; it does not execute an action.',
  strict: true,
  input_schema: {
    type: 'object', additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 300 },
      domain: { type: 'string', description: 'Optional domain, such as procurement, estimate, schedule, customers, email, or banking.' },
    },
    required: ['query'],
  },
};
const validateDiscovery = ajv.compile(DISCOVERY_TOOL.input_schema);
const DISCOVERY_STOPWORDS = new Set('a an the i me my we our you your it this that these those do does did can could will would should please like want need to for from of on in with is are be have has and or what how get find show search list'.split(' '));

// Actions offered only while their own gate reads on (read at call time, with the request's own scope).
const GATED_ACTIONS = {
  reprice_future_visits: () => repriceVisitsLive(),
  search_ib_history: () => threadsEnabled(),
  merge_customers: () => mergeCustomersEnabled(),
  delete_duplicate_customer: () => deleteDuplicateCustomerEnabled(),
  send_invoice: () => invoiceActionsLive(),
  accept_estimate: () => ibAcceptEstimateLive(),
  book_plan_visits: () => ibBookPlanVisitsLive(),
  quick_move: () => ibQuickMoveLive(),
  change_linked_visits: () => linkedVisitsTogetherLive(),
  send_estimate: () => ibSendEstimateLive(),
  record_payment: () => ibRecordPaymentLive(),
  convert_lead: () => ibLeadConvertLive(),
  void_invoice: () => ibVoidInvoiceLive(),
  refund_payment: () => ibRefundPaymentLive(),
  charge_saved_card: () => ibChargeSavedCardLive(),
  apply_account_credit: () => ibApplyCreditLive(),
  change_invoice_amounts: () => ibInvoiceAmountsLive(),
  send_payout: () => ibPayoutsLive(),
  cancel_payout: () => ibPayoutsLive(),
  staff_login: () => ibStaffLoginsLive(),
  price_store_order: () => ibStoreOrdersLive(),
  buy_store_order: () => ibStoreOrdersLive(),
  hold_newsletter: () => ibNewsletterHoldLive(),
  open_blog_preview: () => ibBlogPublishLive(),
  publish_blog_post: () => ibBlogPublishLive(),
  post_to_social: () => ibSocialPostLive(),
  // No gate of its own: it sends nothing. Platform path only.
  unschedule_social_post: () => gateEnvValue('GATE_IB_PLATFORM'),
  // Listed but never runnable from the bar; hidden while the carded pair above does the same job.
  request_instant_payout: () => !ibPayoutsLive(),
  request_standard_payout: () => !ibPayoutsLive(),
  cancel_pending_payout: () => !ibPayoutsLive(),
  switch_visit_to_annual_prepay: () => ibPrepaySwitchLive(),
  schedule_sms: () => ibScheduleSmsLive(),
  mark_en_route: () => ibEnRouteLive(),
  split_visit: () => ibSplitVisitLive(),
  add_visit_service: () => ibAddVisitServiceLive(),
  label_visit_photo: () => ibLabelPhotoLive(),
  complete_visit: () => ibCompleteVisitLive(),
  place_call: () => ibPlaceCallLive(),
  send_contract: () => ibSendContractLive(),
  new_contract: () => ibNewContractLive(),
  enter_expense: () => ibEnterExpenseLive(),
  edit_invoice: () => ibInvoiceEditsLive(),
  archive_invoice: () => ibInvoiceEditsLive(),
  unarchive_invoice: () => ibInvoiceEditsLive(),
  unvoid_invoice: () => ibInvoiceEditsLive(),
  pause_invoice_reminders: () => ibInvoiceRemindersLive(),
  resume_invoice_reminders: () => ibInvoiceRemindersLive(),
  stop_invoice_reminders: () => ibInvoiceRemindersLive(),
  send_invoice_reminder_now: () => ibInvoiceRemindersLive(),
  schedule_invoice_send: () => ibInvoiceRemindersLive(),
  create_payment_plan: () => ibPaymentPlanLive(),
  cancel_payment_plan: () => ibPaymentPlanLive(),
  compose_email: () => ibComposeEmailLive(),
  // No gate of its own; like the gated tools above it exists only on the platform path.
  create_invoice: () => gateEnvValue('GATE_IB_PLATFORM'),
  set_customer_bill_to: () => ibSetBillToLive(),
  // No gate of its own (IB gap #28): like create_invoice it exists only on the platform path.
  set_customer_service_contact: () => gateEnvValue('GATE_IB_PLATFORM'),
  list_agent_review_drafts: () => ibAgentReviewDraftsLive(),
  approve_agent_review_draft: () => ibAgentReviewDraftsLive(),
  revise_agent_review_draft: () => ibAgentReviewDraftsLive(),
  ignore_agent_review_draft: () => ibAgentReviewDraftsLive(),
  // No gate of its own; like the gated tools above it exists only on the platform path.
  resolve_dispatch_alert: () => gateEnvValue('GATE_IB_PLATFORM'),
  // No gate of its own (IB gap #27): the customer page's Same family Link / Unlink; platform path only. The link names two
  // customers and a task establishes one, so it is offered only while owner-direct is on too (it carries both).
  link_customer_family: () => gateEnvValue('GATE_IB_PLATFORM') && gateEnvValue('GATE_IB_OWNER_DIRECT'),
  unlink_customer_family: () => gateEnvValue('GATE_IB_PLATFORM'),
  unblock_sender: () => ibUnblockSenderLive(),
  find_admin_reads: () => adminReadLive(),
  read_admin_data: () => adminReadLive(),
  find_admin_edits: () => adminWriteLive(),
  propose_admin_edit: () => adminWriteLive(),
  save_field_dev_note: () => gateEnvValue('GATE_IB_PLATFORM'),
  remember_customer_decision: () => gateEnvValue('GATE_IB_PLATFORM'),
  set_learned_price: () => gateEnvValue('GATE_IB_PLATFORM') && require('../learned-prices').live(),
  list_field_dev_notes: () => gateEnvValue('GATE_IB_PLATFORM'),
  read_staff_document: () => gateEnvValue('GATE_IB_PLATFORM') && gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS'),
  draft_staff_document: () => gateEnvValue('GATE_IB_PLATFORM') && gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS'),
  issue_staff_document: () => gateEnvValue('GATE_IB_PLATFORM') && gateEnvValue('GATE_CONTROLLED_STAFF_DOCUMENTS'),
  // Per person (the dashboard-ai-charts feature), so the route says it for each question (chart-tools.js request()).
  make_chart: scope => scope.charts === true,
};

// Which logins an action's role in action-policy.json admits.
const LOGINS_FOR = { admin: ['admin'], technician: ['technician'], technician_or_admin: ['admin', 'technician'] };
function allowed(action, scope = {}) {
  const { role, context, fullAccess } = scope;
  if (!action || !LOGINS_FOR[action.role].includes(role)) return false;
  if (context === 'agent_estimate' && !AGENT_ESTIMATE_TOOL_NAMES.has(action.id)) return false;
  if (role !== 'admin') return true;
  if (context === 'tech') return action.role === 'technician_or_admin';
  if (GATED_ACTIONS[action.id] && !GATED_ACTIONS[action.id](scope)) return false;
  // The dedicated lead-drafting rail has its own per-user gate and narrower
  // business contract. The global assistant uses the ordinary estimate path.
  if (action.id === 'create_agent_estimate_draft' && context !== 'agent_estimate') return false;
  // Outside-service writes (IB scope expansion item 1, owner ruling
  // 2026-09-28): full-access-only, unlike every other yellow-tier
  // (WRITE_TWO_STEP) tool, which any admin gets. Mirrors the
  // CONFIRMED_ENDPOINT red-tier restriction below execute()'s own explicit
  // refusal, but these ARE structurally two-step (a card), so they need
  // their own check here rather than the blanket approval-kind refusal.
  if (FULL_ACCESS_TWO_STEP_TOOL_NAMES.has(action.id) && fullAccess !== true) return false;
  // General admin reads (owner ruling 2026-10-12): owner login only.
  // Office login (owner ruling 2026-10-28): the office login (a non-owner admin; technicians returned above) is offered
  // exactly the two general-read tools. find_admin_edits stays owner-only. The tools themselves limit
  // that login to reviewed office rows (admin-read-tools.js).
  if (FULL_ACCESS_READ_TOOL_NAMES.has(action.id) && fullAccess !== true && !OFFICE_READ_TOOL_NAMES.has(action.id)) return false;
  return true;
}

function validateInput(name, input, scope) {
  const action = actions.get(name);
  if (name !== DISCOVERY_TOOL.name && !action) return { error: 'Capability is not implemented or has no reviewed action policy', code: 'capability_unimplemented' };
  if (name === DISCOVERY_TOOL.name ? (scope?.role !== 'admin' || ['tech', 'agent_estimate'].includes(scope?.context)) : !allowed(action, scope)) {
    return { error: 'Your current role or feature access does not permit this capability', code: 'permission_denied' };
  }
  const validate = name === DISCOVERY_TOOL.name ? validateDiscovery : action.validate;
  return inputProblem(validate, input);
}

function inputProblem(validate, input) {
  return validate(input) ? null : {
    error: 'Tool arguments do not match the required inputs', code: 'invalid_input',
    fields: (validate.errors || []).map(e => ({ path: e.instancePath, rule: e.keyword })),
  };
}

/** The same check for a tool that is not in this registry (the portal's own tools for Claude, routes/mcp-admin.js). */
const schemaProblem = (schema, input) => inputProblem(ajv.compile(schema), input);

// Full definitions one search may load, how far down the ranking it looks for them, and how many more names it lists.
// A loaded definition is new text the next model turn has to read: 12 of them, with every description repeated in
// the result, made that turn 9 to 10 s long (owner 2026-12-24).
const DISCOVERY_LOADS = 4;
const DISCOVERY_DEPTH = 8;
const DISCOVERY_NAMES = 8;

const wordsOf = text => new Set(text.toLowerCase().match(/[a-z0-9]+/g) || []);
const searchIndex = new Map([...actions.values()].map(a => [a.id, {
  name: wordsOf(a.id.replace(/_/g, ' ')), all: wordsOf(`${a.id.replace(/_/g, ' ')} ${a.domain} ${a.definition.description}`),
}]));
// How telling a word is: near 1 when one tool uses it, 0 when all do.
const wordWeight = (() => {
  const uses = new Map();
  for (const { all } of searchIndex.values()) for (const word of all) uses.set(word, (uses.get(word) || 0) + 1);
  const size = Math.log(searchIndex.size || 2);
  return word => 1 - Math.log(uses.get(word) || 1) / size;
})();
// A rare word counts more than a common one, and a word in the tool's own name counts twice.
function searchScore(action, terms) {
  const { name, all } = searchIndex.get(action.id);
  return terms.reduce((sum, word) => sum + (all.has(word) ? wordWeight(word) * (name.has(word) ? 2 : 1) : 0), 0);
}

function rankCapabilities(input, scope) {
  const terms = [...wordsOf(input.query)].filter(term => !DISCOVERY_STOPWORDS.has(term));
  // The model's domain is a ranking hint, never a filter: booking lives under
  // "customers", so a "schedule" search used to return every schedule tool
  // and not the one that books (owner IB history 10-12). A matching tool in
  // the named domain ranks higher and wins ties.
  const inDomain = a => (input.domain && a.domain === input.domain ? 1 : 0);
  // A tool asked for by its exact name (one of `more_names`) comes first.
  const named = new Set(input.query.toLowerCase().match(/[a-z0-9]+(?:_[a-z0-9]+)+/g) || []);
  // Descriptions quote what staff say ("bill this customer"): those exact words outrank words that merely match.
  const phrase = input.query.toLowerCase().trim();
  const quoted = a => (phrase.includes(' ') && a.definition.description.toLowerCase().includes(`"${phrase}`) ? 2 : 0);
  const rank = r => r.score + quoted(r.action) + 0.4 * inDomain(r.action) + (named.has(r.action.id) ? 100 : 0);
  return [...actions.values()].filter(a => allowed(a, scope))
    .map(action => ({ action, score: searchScore(action, terms) }))
    .filter(r => r.score > 0 || named.has(r.action.id))
    .sort((a, b) => rank(b) - rank(a) || inDomain(b.action) - inDomain(a.action) || a.action.id.localeCompare(b.action.id))
    .map(r => r.action);
}

/** `offered`: names the model already holds. They are listed as loaded and take none of the few new places. */
function discover(input, scope, offered = new Set()) {
  const failure = validateInput(DISCOVERY_TOOL.name, input, scope);
  if (failure) return { result: failure, definitions: [] };
  const ranked = rankCapabilities(input, scope);
  const selected = [];
  let loads = 0;
  for (const action of ranked.slice(0, DISCOVERY_DEPTH)) {
    if (!offered.has(action.id) && ++loads > DISCOVERY_LOADS) break;
    selected.push(action);
  }
  const moreNames = ranked.filter(a => !selected.includes(a)).slice(0, DISCOVERY_NAMES).map(a => a.id);
  return {
    closestDomain: selected[0]?.domain,
    definitions: selected.filter(a => a.approval !== 'confirmed_endpoint').map(a => a.definition),
    result: {
      status: selected.length ? 'capabilities_found' : 'capability_unimplemented',
      capabilities: selected.map(a => ({ id: a.id,
        availability: a.approval === 'confirmed_endpoint' ? 'requires_existing_owner_workflow' : 'loaded' })),
      ...(moreNames.length ? { more_names: moreNames } : {}),
      note: 'Loaded tools are ready to call now. If a name in more_names fits better, search for that exact name to load it. A lookup or a proposal is not a completed write. Missing capability results describe this catalog, not whether records exist.',
    },
  };
}

// Core reads/writes preloaded on EVERY admin page (owner IB history 10-06:
// ~25 asks — stock counts, a second property, a lead's name, an estimate's
// line prices, open slots — failed with "no tool" because the operator was on
// the Customers page or dashboard). Only the OFFERED list widens: allowed()
// still applies role/context, and every write keeps its ui_confirm card.
const EVERY_PAGE_TOOL_NAMES = Object.freeze([
  'add_customer_property', 'set_primary_property', 'update_customer_property', 'remove_customer_property',
  'update_lead_contact', 'update_lead_status',
  'query_stock', 'adjust_stock', 'query_products',
  'get_estimate_detail', 'find_available_slots',
  // Tap-to-answer buttons for a "which value?" question (choice-tools.js):
  // display only, reads and writes nothing.
  'offer_choices',
  // A chart in the answer (chart-tools.js), for a person whose chart feature is on: asked for on any page.
  'make_chart',
  // Google address check (address-tools.js): run before any address write so a
  // dictated street gets Google's spelling and ZIP, never a guessed one.
  'check_address',
  // Owner IB history 10-12: on the dashboard the bar answered "no
  // appointment-creation tool" (booking is filed under customers, and its
  // schedule-domain search missed it), and a "fix the address from the last
  // call" ask spent its rounds discovering the call log and the customer edit.
  'create_appointment', 'reschedule_appointment', 'cancel_appointment', 'change_linked_visits',
  'update_customer', 'get_call_log',
  // The general admin read (owner ruling 2026-10-12): the finder AND the read,
  // so a request on any page can search the reviewed read list and call the
  // result on the next round without a discover_capabilities detour (words like
  // "show blocked numbers" match neither static description). Still subject to
  // allowed(): GATE_IB_GENERAL_READ on AND an admin login (the owner, or the
  // office login limited to reviewed office rows), so technicians, the tech
  // rail and a gate-off deploy never see them.
  'find_admin_reads', 'read_admin_data',
]);

// Page-specific additions beyond a page's own domain (owner ruling 2026-10-07
// Q5: "he accepted" is said on the Customers page and the dashboard too).
// Quick Links (owner 2026-10-27: links go into blog posts, schedule notes,
// emails and texts) ride the pages that write those; Communications has them
// by domain. Not every page: the Estimates list stays under 40 tools.
const QUICK_LINKS = 'search_quick_links';
// Schedule actions said while looking at a customer (owner 2026-10-07 re-price, 2026-11-05 prepay switch, 2026-12-30 add a service).
const VISIT_PRICE_TOOLS = ['reprice_future_visits', 'switch_visit_to_annual_prepay', 'add_visit_service'];
const PAGE_EXTRA_TOOL_NAMES = Object.freeze({
  customers: ['accept_estimate', 'book_plan_visits', 'send_estimate', QUICK_LINKS, ...VISIT_PRICE_TOOLS], dashboard: ['accept_estimate', 'book_plan_visits', 'send_estimate', QUICK_LINKS, ...VISIT_PRICE_TOOLS],
  schedule: [QUICK_LINKS, 'get_product_info'], dispatch: [QUICK_LINKS, 'get_product_info'], procurement: ['get_product_info'], seo: [QUICK_LINKS], blog: [QUICK_LINKS],
  email: [QUICK_LINKS], reviews: [QUICK_LINKS], leads: [QUICK_LINKS],
});

// An ordinary admin page: not the technician rail and not the dedicated
// estimate-drafting rail, both of which keep their own narrow tool lists.
function isOrdinaryAdminPage(context, scope) {
  return scope.role === 'admin' && !['tech', 'agent_estimate'].includes(context);
}

// The tool list a page opens with (common + every-page + the page's domain),
// without the discovery tool.
function pageTools(context, scope) {
  const domain = { estimates: 'estimate', agent_estimate: 'estimate', inventory: 'procurement', dispatch: 'schedule', reviews: 'review', blog: 'seo' }[context] || context;
  // scope.spoken: the lookups the glasses can answer aloud (services/glasses-answers.js).
  const common = new Set([...(scope?.spoken || []), 'query_customers', 'get_customer_detail', 'get_schedule_view', 'query_leads', 'list_gap_reports', 'needs_me', ...EVERY_PAGE_TOOL_NAMES, ...(PAGE_EXTRA_TOOL_NAMES[context] || [])]);
  // send_invoice (domain customers) also rides the Invoices / Revenue page and dashboard (owner 2026-10-07).
  // So do the Invoices page's edit-type actions (GATE_IB_INVOICE_EDITS).
  if (context === 'revenue' || context === 'dashboard') for (const name of ['send_invoice', 'record_payment', 'create_invoice', 'edit_invoice', 'archive_invoice', 'unarchive_invoice', 'unvoid_invoice']) common.add(name);
  // The bell's Explain button. Typed questions find the tool by discovery, so no page carries it all the time.
  if (scope?.pageData?.alert_id) common.add('explain_alert');
  return [...actions.values()]
    .filter(a => allowed(a, { ...scope, context }) && a.approval !== 'confirmed_endpoint' && (context === 'agent_estimate' || common.has(a.id) || a.domain === domain))
    .map(a => a.definition);
}

function initialTools(context, scope) {
  const ordinary = isOrdinaryAdminPage(context, scope);
  return [...(ordinary ? [DISCOVERY_TOOL] : []), ...pageTools(context, scope)];
}

function execute(name, input, { role, context, techContext, actionContext = {} } = {}) {
  const action = actions.get(name);
  // fullAccess travels on actionContext (set by the route from the
  // authenticated request, never from model input) rather than as its own
  // top-level param, so every existing caller of execute() stays unchanged.
  const scope = { role, context, fullAccess: actionContext.fullAccess === true, charts: Boolean(actionContext.charts) };
  if (!allowed(action, scope)) {
    return Promise.resolve({ error: 'Capability is unavailable to this actor', code: 'permission_denied' });
  }
  if (role === 'technician' && (typeof techContext?.techId !== 'string' || !techContext.techId.trim())) {
    return Promise.resolve({ error: 'A verified technician identity is required', code: 'permission_denied' });
  }
  if (action.approval === 'confirmed_endpoint') {
    return Promise.resolve({ error: 'Use the existing owner approval workflow for this action', code: 'requires_existing_owner_workflow' });
  }
  if (action.kind !== 'read' && actionContext.confirmed !== true && !WRITE_TWO_STEP_TOOL_NAMES.has(name)) {
    return Promise.resolve({ error: 'Explicit approval is required', code: 'approval_required' });
  }
  const invalid = validateInput(name, input, scope);
  if (invalid) return Promise.resolve(invalid);
  // Server pins travel separately from schema-validated model arguments.
  // No input.confirmed/confirm or model-supplied hidden field can approve a
  // two-step executor. Confirm is derived solely from authenticated routing.
  const pins = Object.fromEntries(Object.entries(actionContext.executionPins || {}).filter(([key]) => key.startsWith('_')));
  const executionInput = { ...input, ...pins,
    ...(WRITE_TWO_STEP_TOOL_NAMES.has(name) ? { confirmed: actionContext.confirmed === true } : {}) };
  return action.executor(name, executionInput, ...(TECH_MODULES.has(action.module) ? [{ ...techContext }, actionContext] : [actionContext]));
}

module.exports = { actions, policyErrors, rankCapabilities, DISCOVERY_TOOL, EVERY_PAGE_TOOL_NAMES, initialTools, discover, validateInput, schemaProblem, allowed, execute };
