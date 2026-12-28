/**
 * Intelligence Bar — Quoting Agent Tools
 * server/services/intelligence-bar/estimate-tools.js
 *
 * Lets the operator delegate edge-case quoting to Claude. Agent enriches the
 * address, calls the v1 pricing engine, gathers calibration context, then
 * writes a draft estimate for operator review. Agent Estimate drafts keep all
 * reasoning in estimate_data (estimates.notes is customer-visible), never
 * send, and can only be committed by the server-backed confirmation flow.
 */

const db = require('../../models/db');
const { endOfETDayAfterDays } = require('../../utils/datetime-et');
const logger = require('../logger');
const crypto = require('crypto');
const {
  generateEstimate,
  needsSync,
  syncConstantsFromDB,
} = require('../pricing-engine');
const { deriveTotals } = require('../estimator-engine/draft-builder');
const { sameStreetAddress } = require('../estimator-engine/address-compare');
const { firstExternalPhone } = require('../external-phone');
const { normalizeGrassType, grassTypeLabel } = require('../lawn-grass-context');
const { shortenOrPassthrough } = require('../short-url');
const { validateEstimateDeliveryOptions } = require('../estimate-delivery-options');
const { resetDraftBaseline } = require('../estimate-learning');
const {
  blockIfAutomatedEstimateDuplicate,
  withAutomatedEstimatePhoneLock,
  OPEN_ESTIMATE_STATUSES,
} = require('../estimate-automation-duplicates');
const { performPropertyLookup } = require('../../routes/property-lookup-v2');
const { buildAgentEstimateContext } = require('../agent-estimate-context');
const { toQualifyingKey } = require('../waveguard-existing-services');
const { computeMembershipContext, loadCurrentServiceSpendContext } = require('../estimate-membership-context');
const {
  getProtocol,
  normalizeLawnTrack,
  normalizeProtocolKey,
} = require('../protocol-reader');
const { isSellableTreeShrubTier } = require('../pricing-engine/retired-sale-catalog');
const { normalizeRoachType } = require('../pricing-engine/service-pricing');
const { withNewTermiteBaitOffer, soldQuarterlyBait } = require('../pricing-engine/new-termite-bait-offer');
const { agentEstimatePreviewFingerprint, agentEngineResultDigest } = require('../agent-estimate-preview');
const { clearEstimatePricingCache } = require('../estimate-pricing-cache');
const { executeProcurementTool } = require('./procurement-tools');
const { cardBackups } = require('../../utils/protocol-backup-product');
const { storedKeyOrder } = require('./pending-actions');
const { GET_ESTIMATE_DETAIL_TOOL, getEstimateDetail } = require('./estimate-detail');
const { readSyncedPricingLaborRate, resolveConfiguredLaborRate } = require('../labor-rate');

const PROPERTY_FACT_TOKEN_TTL_MS = 15 * 60 * 1000;
const PROPERTY_FACT_FALLBACK_SECRET = crypto.randomBytes(32);

// Shared schema for the one sanctioned discount channel (owner decision
// 2026-07-23). Rides as its own tool param — NEVER inside engineInputs.
const OPERATOR_PRICE_ADJUSTMENT_SCHEMA = {
  type: 'object',
  description: `Operator-stated price adjustment. ONLY populate this when the operator explicitly asked to change the price in this conversation ("give them 5% off", "knock it from $117 to $110", "waive the $99 setup fee") — never volunteer a discount or waiver yourself, and never guess the reason. Applied server-side through the engine's manual-discount machinery after WaveGuard: PERCENT cuts each bucket by the percentage; FIXED spreads one dollar amount proportionally across recurring-annual + one-time work (for "take monthly from X to Y" on a recurring-only quote, FIXED value = (X−Y)×12; verify the resulting totals in the response and iterate if needed). Lawn floors cap the discount unless the operator EXPLICITLY authorizes going below floor — only then set floorBreachAcknowledged and tell the operator the quote will be below the protected floor. waiveSetupFee removes the $99 WaveGuard setup fee from the estimate AND the first invoice entirely — a true waiver, usable alone or alongside a discount.`,
  properties: {
    type: { type: 'string', enum: ['PERCENT', 'FIXED'], description: 'PERCENT of each discountable bucket, or FIXED total dollars spread across the estimate. Omit for a fee-waiver-only adjustment.' },
    value: { type: 'number', description: 'Percent (0-100] or dollar amount, as the operator stated it. Omit for a fee-waiver-only adjustment.' },
    label: { type: 'string', description: 'Customer-facing discount label shown on the estimate (≤80 chars), e.g. "Multi-service discount". Required with a discount; not used for a fee-waiver-only adjustment.' },
    internalReason: { type: 'string', description: "The operator's stated reason, verbatim or near-verbatim (≤300 chars). Audit-only, never customer-visible. Always required." },
    floorBreachAcknowledged: { type: 'boolean', description: 'true ONLY when the operator explicitly authorized pricing below the lawn program/margin floor after being told the floor would cap the discount' },
    waiveSetupFee: { type: 'boolean', description: 'true ONLY when the operator explicitly said to waive the WaveGuard setup fee. Removes it from the customer estimate and the first invoice.' },
  },
  required: ['internalReason'],
};

const ESTIMATE_TOOLS = [
  {
    name: 'lookup_property',
    description: `Enrich an address with property data (sqft, lot size, year built, beds/baths) via AI property search plus Google satellite imagery. Always call this before compute_estimate when sqft/lot are not user-provided.
Use for: any address-driven quote where the operator only gave a street address.`,
    input_schema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Full street address (e.g. "1234 Main St, Bradenton FL 34203")' },
      },
      required: ['address'],
    },
  },
  {
    name: 'compute_estimate',
    description: `Run inputs through the v1 pricing engine (generateEstimate). Returns the full summary including before/after-discount monthly + annual recurring, one-time totals, WaveGuard tier, and per-service breakdown. NEVER quote a price without calling this first. If the engine produces zero or fails, that is a signal the scenario is outside scope — flag uncertainty, do not invent a price.
Use for: every standard residential quote (pest, lawn, mosquito, tree & shrub, termite, rodent).`,
    input_schema: {
      type: 'object',
      properties: {
        leadId: { type: 'string', description: 'Selected lead UUID. Required on Agent Estimate so existing-customer services and membership pricing are loaded server-side.' },
        address: { type: 'string', description: 'Full service address being quoted. Scopes existing-customer duplicate checks to this property — a multi-property customer can be quoted the same service at a DIFFERENT property.' },
        homeSqFt: { type: 'number', description: 'Home interior square footage' },
        lotSqFt: { type: 'number', description: 'Lot size in square feet (defaults to ~4× homeSqFt if unknown)' },
        buildingSqFt: { type: 'number', description: 'Verified commercial building/treatment footprint square footage.' },
        buildingSizeMeasured: { type: 'boolean', description: 'True only when buildingSqFt is supported by a record, measurement, or operator confirmation.' },
        measuredTurfSf: { type: 'number', description: 'Verified treatable lawn/turf area. This is not the parcel area.' },
        estimatedTurfSf: { type: 'number', description: 'Estimated treatable turf when no verified measurement exists; requires a review flag.' },
        turfSource: { type: 'string', description: 'Source for turf area, such as measured, satellite_vision, county_prior, or operator_confirmed.' },
        stories: { type: 'number', description: 'Number of stories (1, 2, or 3). Default 1.' },
        propertyType: { type: 'string', description: 'Property type (e.g. "Single Family", "Townhouse", "Condo"). Default "Single Family".' },
        isCommercial: { type: 'boolean' },
        commercialSubtype: { type: 'string' },
        commercialRiskType: { type: 'string' },
        commercialInteriorService: { type: 'string', description: 'Commercial pest interior-service selection: "excluded" prices the exterior-only base; omit or "included" keeps interior in the program (default).' },
        footprintSqFt: { type: 'number', description: 'Optional termite bait footprint sqft override' },
        perimeterLF: { type: 'number', description: 'Optional trenching/termite perimeter linear-foot override' },
        atticSqFt: { type: 'number', description: 'Optional Bora-Care attic/raw wood sqft override' },
        slabSqFt: { type: 'number', description: 'Optional Pre-Slab Termiticide slab sqft override' },
        buildingSlabSqFt: { type: 'number', description: 'Verified commercial/new-construction slab area.' },
        estimatedBedAreaSf: { type: 'number', description: 'Estimated ornamental bed area for services that use it.' },
        imperviousSurfacePercent: { type: 'number', description: 'Verified or satellite-estimated non-turf share of the lot, 0-100.' },
        palmCount: { type: 'number', description: 'Operator-confirmed treated palm count; an image count remains an observation until confirmed.' },
        yearBuilt: { type: 'number' },
        pool: { type: 'boolean' },
        poolCage: { type: 'boolean' },
        operatorPriceAdjustment: OPERATOR_PRICE_ADJUSTMENT_SCHEMA,
        services: {
          type: 'object',
              description: 'Only services requested in this quote. The server selects the approved React presentation from priced line items. Recurring keys: pest, lawn, mosquito, treeShrub, termiteBait, rodentBait. One-time/specialty keys: oneTimePest, oneTimeLawn, lawnPestControl, oneTimeMosquito, germanRoach (multi-visit cleanout), pestInitialRoach (standalone cockroach treatment), vehicleRoach (cockroach treatment for a car, truck or van), flea, bedBug, stinging, rodentTrapping, trenching, boraCare, preSlabTermiticide. Never substitute generic pest for a specifically requested one-time or cockroach program.',
          properties: {
            pest: { type: 'object' },
            lawn: { type: 'object' },
            mosquito: { type: 'object' },
            treeShrub: { type: 'object' },
            termite: { type: 'object' },
            termiteBait: { type: 'object' },
            trenching: { type: 'object' },
            boraCare: { type: 'object' },
            preSlabTermiticide: { type: 'object' },
            preSlabTermidor: { type: 'object' },
            rodentBait: { type: 'object' },
            oneTimePest: { type: 'object' },
            oneTimeLawn: { type: 'object' },
            lawnPestControl: { type: 'object' },
            oneTimeMosquito: { type: 'object' },
            germanRoach: { type: 'object' },
            pestInitialRoach: { type: 'object' },
            vehicleRoach: { type: 'object' },
            flea: { type: 'object' },
            bedBug: { type: 'object' },
            stinging: { type: 'object' },
            rodentTrapping: { type: 'object' },
            palm: { type: 'object' },
          },
        },
      },
      required: ['services'],
    },
  },
  {
    name: 'read_pricing_config',
    description: `Read current pricing engine constants from the pricing_config table. Useful for answering "what's the current bedroom multiplier?" or "what does the engine think a quarterly pest visit costs?"
Use for: explaining where a number came from, or sanity-checking the engine output.`,
    input_schema: {
      type: 'object',
      properties: {
        config_key: { type: 'string', description: 'Specific config key to fetch (exact match)' },
        category: { type: 'string', description: 'Filter by category (e.g. "pest", "lawn", "waveguard", "labor")' },
      },
    },
  },
  {
    name: 'recent_pricing_changes',
    description: `Get the last N entries from pricing_changelog. Useful when the operator asks "did pricing change recently?" or when calibrating a quote that feels off.
Use for: change-of-pricing context before drafting an estimate.`,
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many recent entries (default 10)' },
        category: { type: 'string', description: 'Filter by category (bug|leak|rule|cost|architecture|documentation|infrastructure)' },
      },
    },
  },
  GET_ESTIMATE_DETAIL_TOOL,
  {
    name: 'list_commercial_proposals',
    // Kept to words only this tool needs: discover_capabilities loads the 12 best keyword matches with ties broken by
    // name, so field names such as customer_id or estimate_id pushed save_customer_estimate out of a "customer
    // estimate" search (CI on #7367). The row fields are in the result and in the MCP allow-list (mcp-admin.js).
    description: `List live commercial proposals with their online signing and picker readiness, as ids, codes, dates and flags. Use for: which commercial proposals a change would hit, and which can sign online.`,
    input_schema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['open', 'all'], description: 'open (default): status not accepted, declined or expired. all: every status.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Proposals per page (default 25, max 50)' },
        offset: { type: 'integer', minimum: 0, description: 'Continue from next_offset' },
      },
    },
  },
  {
    name: 'find_similar_estimates',
    description: `Find recent estimates with similar monthly_total and/or service interest. Pulls calibration anchors so the agent can sanity-check ("we quoted a similar property last month at $X"). Returns up to 10 estimates.
Use for: any quote where you want to compare your draft against historical comps.`,
    input_schema: {
      type: 'object',
      properties: {
        monthly_total: { type: 'number', description: 'Target monthly total — returns estimates within ±25% of this value' },
        service_interest: { type: 'string', description: 'Service interest substring to match (e.g. "Pest", "Lawn", "Mosquito")' },
        days: { type: 'number', description: 'How far back to look (default 90)' },
      },
    },
  },
  {
    name: 'match_existing_customer',
    description: `Search for an existing customer by phone, address, or name. Returns active recurring services and current per-application spend so an expansion quote preserves current service and prices only additions. Ambiguous matches are not pricing authority.
Use for: every quote when the selected lead is not already linked to a customer.`,
    input_schema: {
      type: 'object',
      properties: {
        phone: { type: 'string', description: 'Phone (any format)' },
        address: { type: 'string', description: 'Address substring' },
        name: { type: 'string', description: 'Name substring (matches first or last)' },
      },
    },
  },
  {
    name: 'get_waveguard_tiers',
    description: `Read WaveGuard loyalty tier definitions (Bronze, Silver, Gold, Platinum) from pricing_config — service-count thresholds and discount percentages.
Use for: explaining the discount applied, or telling the operator what tier the quote will land in.`,
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_neighborhood_grass_profile',
    description: `Return an aggregate, privacy-safe grass-type distribution for active customer turf profiles in one ZIP code. This is only a neighborhood prior, never property truth: use a close turf photo, a verified profile, or operator confirmation for the estimate. A small or mixed sample must be described as weak evidence.
Use for: "what grass is typical in this neighborhood?" before asking the operator to verify the actual lawn.`,
    input_schema: {
      type: 'object',
      properties: {
        postal_code: { type: 'string', description: 'Five-digit service-address ZIP code.' },
      },
      required: ['postal_code'],
    },
  },
  {
    name: 'create_pending_estimate',
    description: `Write a draft estimate to the database. status='draft', source='ai_agent'. The server RE-RUNS compute_estimate from engineInputs (with leadId account context) and persists ITS totals — your engineResult is only a cross-check, and a mismatch refuses the write. reasoning/assumptions/uncertainty are stored as operator-only review material on the draft (never customer-visible). Returns the new estimate's id and admin URL. ALWAYS confirm with the operator ("Draft this estimate? y/n") before calling.
NEVER call this without first calling compute_estimate. If compute_estimate errored or returned zero, report back that manual quoting is required instead of calling this.`,
    input_schema: {
      type: 'object',
      properties: {
        leadId: { type: 'string', description: 'Lead UUID when this quote is for a loaded lead. REQUIRED whenever the customer already has services — the server reprice loads their account services and membership tier from it; omitting it prices standalone and the totals cross-check will refuse the write. Pass the SAME leadId you gave compute_estimate.' },
        customerName: { type: 'string', description: 'Full name (first + last)' },
        customerPhone: { type: 'string', description: 'Phone (any format — server normalizes)' },
        customerEmail: { type: 'string' },
        address: { type: 'string', description: 'Full street address with city + zip if known' },
        engineInputs: { type: 'object', description: 'Exact inputs passed to compute_estimate (homeSqFt, lotSqFt, services, propertyType, etc.) — the server reprices from these' },
        engineResult: {
          type: 'object',
          description: 'The totals compute_estimate returned, UNCHANGED — either its snake_case fields (monthly_total, annual_total, onetime_total) or camelCase equivalents. Cross-checked cents-exact against the server reprice; a mismatch (stale numbers, different leadId context) refuses the write',
          properties: {
            monthlyTotal: { type: 'number' },
            annualTotal: { type: 'number' },
            oneTimeTotal: { type: 'number' },
            waveguardTier: { type: 'string' },
          },
        },
        sqftSource: { type: 'string', enum: ['property_lookup', 'user_input'], description: 'Where the sqft came from' },
        operatorPriceAdjustment: {
          ...OPERATOR_PRICE_ADJUSTMENT_SCHEMA,
          description: `${OPERATOR_PRICE_ADJUSTMENT_SCHEMA.description} Pass the SAME adjustment you gave compute_estimate — the server reprices with it and the totals cross-check refuses a mismatch.`,
        },
        reasoning: { type: 'string', description: '1-3 sentences explaining why this estimate fits the situation (operator review only — never shown to the customer)' },
        assumptions: { type: 'array', items: { type: 'string' }, description: 'Things you inferred but did not confirm (empty array if none)' },
        uncertainty: { type: 'array', items: { type: 'string' }, description: 'Things you flagged as unsure (empty array if none)' },
      },
      required: ['customerName', 'address', 'engineInputs', 'engineResult', 'sqftSource', 'reasoning'],
    },
  },
  {
    name: 'create_agent_estimate_draft',
    description: `Preview a new Agent Estimate draft or a revision to the current Agent Estimate draft. The server re-runs generateEstimate from engineInputs; never pass or invent prices. The first call only creates a confirmation card. Only the operator's Confirm click writes. If estimateId points to an existing draft created by this tool, confirmation revises that same row/token in place. Never sends.
Use for: the final step on the Agent Estimate page, after lookup_property, protocol/stock checks, and compute_estimate. Use it again after the operator asks for a change, passing the revised engineInputs and current estimateId.`,
    input_schema: {
      type: 'object',
      properties: {
        leadId: { type: 'string', description: 'Selected lead UUID. Keeps the draft linked to the lead.' },
        estimateId: { type: 'string', description: 'Existing Agent Estimate draft UUID when revising in place.' },
        customerName: { type: 'string' },
        customerPhone: { type: 'string' },
        customerEmail: { type: 'string' },
        address: { type: 'string', description: 'Full service address.' },
        engineInputs: { type: 'object', description: 'Exact engine_input returned by the latest compute_estimate call.' },
        operatorPriceAdjustment: {
          ...OPERATOR_PRICE_ADJUSTMENT_SCHEMA,
          description: `${OPERATOR_PRICE_ADJUSTMENT_SCHEMA.description} The confirmation card shows the engine anchor vs the adjusted totals; on revision, re-state the adjustment (or omit it to remove the discount).`,
        },
        reasoning: { type: 'string', description: 'Short operator-facing basis for service selections; stored internally, never in customer notes.' },
        assumptions: { type: 'array', items: { type: 'string' } },
        uncertainty: { type: 'array', items: { type: 'string' } },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string' },
              quote: { type: 'string' },
              decision: { type: 'string' },
            },
          },
        },
        propertyFacts: { type: 'object', description: 'Per-field selected values, sources, confidence, and conflicts, including categorical service price drivers such as lawn track, treatment method/severity, cadence, urgency, and access. Lawn drafts must include the verified treatable-turf area; commercial drafts must include the verified treated building/unit area.' },
        propertyFactVerificationToken: { type: 'string', description: 'Opaque token returned by lookup_property. Pass it unchanged when propertyFacts use lookup-derived measurements; caller/operator facts instead require an exact quote from loaded lead evidence.' },
        protocolReview: {
          type: 'array',
          description: 'One row per selected service after reading the complete protocol.',
          items: {
            type: 'object',
            properties: {
              serviceKey: { type: 'string' },
              programKey: { type: 'string' },
              lawnTrack: { type: 'string', description: 'Selected lawn protocol track when serviceKey belongs to lawn.' },
              visitCount: { type: 'number' },
              warning: { type: 'string' },
            },
          },
        },
        inventoryReview: {
          type: 'array',
          description: 'Live stock review covering at least one catalog product from every required treatment group named by each selected protocol. A null count must be reported as untracked, never in stock.',
          items: {
            type: 'object',
            properties: {
              serviceKey: { type: 'string' },
              productId: { type: 'string' },
              productName: { type: 'string' },
              status: { type: 'string' },
              onHand: { type: ['number', 'null'] },
            },
          },
        },
      },
      required: ['leadId', 'customerName', 'address', 'engineInputs', 'reasoning'],
    },
  },
  {
    name: 'toggle_estimate_v2_view',
    description: `Flip the estimates.use_v2_view flag on a single estimate. When true, the customer opening /estimate/{token} sees the React redesign (PR B.2); false serves the legacy server-rendered HTML. Use when the operator says "enable v2 view for the Smith estimate", "flip the new estimate view on for estimate abc-123", or "turn off v2 for Sarah's quote". Accept UUID, token, or customer phone (last-matched estimate). When enabled is omitted, toggles the current value.
Use for: per-estimate v2 rollout during Virginia's UAT. Reversible — flipping off restores the legacy HTML view with no state loss.`,
    input_schema: {
      type: 'object',
      properties: {
        estimate_identifier: { type: 'string', description: 'Estimate UUID, token, or customer phone (phone resolves to their most recent estimate)' },
        enabled: { type: 'boolean', description: 'Optional. If omitted, toggle current value. Pass true/false to set explicitly.' },
      },
      required: ['estimate_identifier'],
    },
  },
  {
    name: 'set_estimate_presentation',
    description: `Fix how a service is DISPLAYED on an existing estimate's customer-facing page without re-pricing: override the customer-visible service name (e.g. the operator says "that line should read German Roach Cleanout, not Bed Bug Treatment"). Display-layer only — the priced service key, dollars, scheduling, and conversion are untouched.
IMPORTANT: if the estimate is rendering the WRONG SERVICE SECTION because the wrong service was priced (bed bug priced when the job is a roach cleanout), do NOT use this — revise the draft with the correct service key instead (Agent Estimate revision or a new draft) so price, section, and scheduling agree. Use this tool only for wording/label corrections the operator explicitly asked for. Accepts UUID, token, or customer phone. Works on draft/sent/viewed estimates; accepted estimates are frozen.`,
    input_schema: {
      type: 'object',
      properties: {
        estimate_identifier: { type: 'string', description: 'Estimate UUID, token, or customer phone (phone resolves to their most recent estimate)' },
        service: { type: 'string', description: 'The priced service to relabel — its engine key (e.g. "pest_control", "bed_bug") or its current displayed name' },
        display_name: { type: 'string', description: 'New customer-facing name for the service section (≤80 chars)' },
        reason: { type: 'string', description: "The operator's stated reason for the relabel (audit-only, ≤300 chars)" },
      },
      required: ['estimate_identifier', 'service', 'display_name', 'reason'],
    },
  },
  {
    name: 'toggle_show_one_time_option',
    description: `Flip the estimates.show_one_time_option flag on a single estimate. When true, the customer sees a segmented toggle above the price card that lets them switch between recurring pricing and one-time pricing. Default off — most customers see recurring-only. Use when the operator says "enable one-time option for [estimate]", "show one-time pricing to Adam", or "let them pick one-time or recurring". Accept UUID, token, or phone. When enabled is omitted, toggles the current value.
Use for: customers who explicitly want to weigh both recurring and one-time. Reversible — flipping off hides the toggle without losing state.`,
    input_schema: {
      type: 'object',
      properties: {
        estimate_identifier: { type: 'string', description: 'Estimate UUID, token, or customer phone (phone resolves to their most recent estimate)' },
        enabled: { type: 'boolean', description: 'Optional. If omitted, toggle current value. Pass true/false to set explicitly.' },
      },
      required: ['estimate_identifier'],
    },
  },
];

// ─── EXECUTION ──────────────────────────────────────────────────

async function executeEstimateTool(toolName, input, actionContext = {}) {
  try {
    switch (toolName) {
      case 'lookup_property': return await lookupProperty(input);
      case 'compute_estimate': return await computeEstimate(input);
      case 'read_pricing_config': return await readPricingConfig(input);
      case 'recent_pricing_changes': return await recentPricingChanges(input);
      case 'find_similar_estimates': return await findSimilarEstimates(input);
      case 'get_estimate_detail': return await getEstimateDetail(input);
      case 'list_commercial_proposals': return await listCommercialProposals(input);
      case 'match_existing_customer': return await matchExistingCustomer(input, actionContext.readCustomerIds);
      case 'get_waveguard_tiers': return await getWaveGuardTiers();
      case 'get_neighborhood_grass_profile': return await getNeighborhoodGrassProfile(input);
      case 'create_pending_estimate': return await createPendingEstimate(input);
      case 'create_agent_estimate_draft': return await createAgentEstimateDraft(storedKeyOrder(input), actionContext);
      case 'set_estimate_presentation': return await setEstimatePresentation(input, actionContext);
      case 'toggle_estimate_v2_view': return await toggleEstimateV2View(input);
      case 'toggle_show_one_time_option': return await toggleShowOneTimeOption(input);
      default: return { error: `Unknown estimate tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:estimates] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}

// ─── IMPLEMENTATIONS ────────────────────────────────────────────

// ─── list_commercial_proposals ──────────────────────────────────
// Read-only. One row per estimate with an AUTHORED proposal (enabled, not the synthesized fallback), as ids, codes,
// dates and flags only: the owner's read-only MCP forbids free text. The signing and first-visit verdicts come from
// the same functions GET /api/admin/estimates/:id/proposal calls for the builder's Readiness card.
const PROPOSAL_LIST_DEFAULT_LIMIT = 25;
const PROPOSAL_LIST_MAX_LIMIT = 50;
const PROPOSAL_SCAN_CHUNK = 100;
const PROPOSAL_CLOSED_STATUSES = ['accepted', 'declined', 'expired'];
// What the proposal route's readers touch on the row: the status and expiry for estimateClosedOnline, estimate_data for
// the proposal and the off-surface check, and the name, address and slug the signed-quote fingerprint is built from.
const PROPOSAL_LIST_COLUMNS = [
  'id', 'estimate_slug', 'status', 'customer_id', 'customer_name', 'address', 'created_at', 'sent_at', 'viewed_at',
  'expires_at', 'archived_at', 'bill_by_invoice', 'estimate_data',
];

function authoredProposal(row) {
  try {
    const proposal = require('../estimate-proposal').normalizeProposal(row);
    return proposal.enabled === true && proposal.synthesized !== true ? proposal : null;
  } catch (_) {
    return null;
  }
}

function proposalClosedOnline(row) {
  // A failed read reads as closed, as the builder's route does.
  try { return require('../../routes/estimate-public').estimateClosedOnline(row) === true; } catch (_) { return true; }
}

async function proposalSigning(row, closed) {
  if (!require('../../config/feature-gates').commercialProposalSignLive()) return null;
  try {
    const status = await require('../commercial-proposal-agreement').agreementAdminStatus(row, db, { closed });
    return { state: status.state || 'unknown', blocked: status.signingBlocked || null };
  } catch (_) {
    return { state: 'unknown', blocked: null };
  }
}

async function proposalFirstVisit(row, closed) {
  try {
    const found = await require('../commercial-first-visit').firstVisitReadiness(row, { conn: db, closed });
    return {
      state: found.state || 'unknown',
      reason: found.reason || null,
      ...(found.state === 'booked' ? { visit_date: found.visit?.date || null } : {}),
    };
  } catch (_) {
    return { state: 'unknown', reason: null };
  }
}

async function proposalListItem(row, proposal) {
  const closed = proposalClosedOnline(row);
  return {
    estimate_id: row.id,
    estimate_number: row.estimate_slug || null,
    status: row.status,
    customer_id: row.customer_id || null,
    created_at: row.created_at,
    sent_at: row.sent_at || null,
    viewed_at: row.viewed_at || null,
    expires_at: row.expires_at || null,
    bill_by_invoice: row.bill_by_invoice === true,
    payment_terms: proposal.commercialTerms?.paymentTerms || null,
    building_use: proposal.buildingUse || null,
    closed_online: closed,
    signing: await proposalSigning(row, closed),
    first_visit: await proposalFirstVisit(row, closed),
  };
}

// Scans the stored-proposal rows newest first and keeps the authored ones, so the offset counts proposals, not rows.
async function scanAuthoredProposals(scope, wanted) {
  const found = [];
  for (let at = 0; found.length < wanted; at += PROPOSAL_SCAN_CHUNK) {
    let query = db('estimates')
      .select(PROPOSAL_LIST_COLUMNS)
      .whereNull('archived_at')
      .whereRaw("estimate_data->'proposal'->>'enabled' = 'true'");
    if (scope === 'open') query = query.whereNotIn('status', PROPOSAL_CLOSED_STATUSES);
    const rows = await query.orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
      .limit(PROPOSAL_SCAN_CHUNK).offset(at);
    for (const row of rows) {
      const proposal = authoredProposal(row);
      if (proposal) found.push({ row, proposal });
    }
    if (rows.length < PROPOSAL_SCAN_CHUNK) break;
  }
  return found;
}

async function listCommercialProposals(input = {}) {
  const scope = input.scope === 'all' ? 'all' : 'open';
  const rawLimit = Math.trunc(Number(input.limit));
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : PROPOSAL_LIST_DEFAULT_LIMIT, 1), PROPOSAL_LIST_MAX_LIMIT);
  const offset = Math.max(0, Math.trunc(Number(input.offset)) || 0);

  const found = await scanAuthoredProposals(scope, offset + limit + 1);
  const page = found.slice(offset, offset + limit);
  const hasMore = found.length > offset + limit;
  const proposals = [];
  for (const { row, proposal } of page) proposals.push(await proposalListItem(row, proposal));
  return {
    scope,
    proposals,
    returned_count: proposals.length,
    has_more: hasMore,
    next_offset: hasMore ? offset + limit : null,
  };
}


function normalizeFactName(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

function factFamily(value) {
  const key = normalizeFactName(value);
  if (/buildingslab/.test(key)) return 'building_slab';
  if (/bed.*area|treatablebed/.test(key)) return 'bed_area';
  if (/attic/.test(key)) return 'attic';
  if (/footprint/.test(key)) return 'footprint';
  if (/slab/.test(key)) return 'slab';
  if (/lawn|turf/.test(key)) return 'turf';
  if (/lot|outdoor/.test(key)) return 'lot';
  if (/home|building|squarefootage/.test(key)) return 'structure';
  if (/stor|floorcount/.test(key)) return 'stories';
  if (/bedroom/.test(key)) return 'bedrooms';
  if (/unit|apartment/.test(key)) return 'units';
  if (/palm/.test(key)) return 'palms';
  if (/perimeter|linear/.test(key)) return 'perimeter';
  return null;
}

function factNamesCompatible(left, right) {
  const a = normalizeFactName(String(left || '').split('.').pop());
  const b = normalizeFactName(String(right || '').split('.').pop());
  if (!a || !b) return false;
  if (a === b) return true;
  const aFamily = factFamily(left);
  // Estimated turf must never authenticate one of the engine's confirmed-
  // measurement inputs. Those paths deliberately carry different confidence
  // and field-verification behavior in property-calculator.
  if (aFamily === 'turf' && factFamily(right) === 'turf') {
    const turfProvenance = (value) => {
      const normalized = normalizeFactName(value);
      if (/estimated/.test(normalized)) return 'estimated';
      if (/measured|lawnsqft/.test(normalized)) return 'confirmed';
      return null;
    };
    const aProvenance = turfProvenance(left);
    const bProvenance = turfProvenance(right);
    return !!aProvenance && aProvenance === bProvenance;
  }
  if ((a.length >= 5 && b.includes(a)) || (b.length >= 5 && a.includes(b))) return true;
  return !!aFamily && aFamily === factFamily(right);
}

function finiteNumericFactValue(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function collectNumericFacts(value, path = [], out = []) {
  if (!value || typeof value !== 'object') return out;
  for (const [name, nested] of Object.entries(value)) {
    const nextPath = [...path, name];
    if (nested && typeof nested === 'object') collectNumericFacts(nested, nextPath, out);
    else {
      const numeric = finiteNumericFactValue(nested);
      if (numeric !== null) out.push({ key: nextPath.join('.'), value: numeric });
    }
  }
  return out;
}

function isMeasurementFactName(value) {
  return /sqft|squarefoot|sf$|area|size|count|bedroom|units?|linear|perimeter|stor(y|ies)|floor|palm/i
    .test(normalizeFactName(value));
}

function propertyLookupCredentialFacts(property, enriched) {
  const facts = [];
  const add = (key, value, source = 'property_record', confidence = 'high') => {
    const numeric = finiteNumericFactValue(value);
    if (numeric !== null) facts.push({ key, value: numeric, source, confidence });
  };
  add('homeSqFt', property?.home_sqft);
  add('buildingSqFt', property?.home_sqft);
  add('lotSqFt', property?.lot_sqft);
  add('bedrooms', property?.bedrooms);
  add('stories', property?.stories);
  add('yearBuilt', property?.year_built);
  // buildEnrichedProfile deliberately contains defaults and operator-prefill
  // estimates (stories: 1, estimated attic/slab/perimeter, etc.). Signing the
  // whole object would upgrade those derived values into authoritative facts.
  // Only explicit turf inputs retain a credential, and their original key
  // carries the estimated-vs-confirmed provenance through verification.
  const allowedEnrichedFacts = new Set(['estimatedturfsf', 'measuredturfsf', 'lawnsqft']);
  for (const fact of collectNumericFacts(enriched).filter((row) => (
    isMeasurementFactName(row.key)
      && allowedEnrichedFacts.has(normalizeFactName(String(row.key).split('.').pop()))
  ))) {
    const estimated = /estimated/i.test(fact.key);
    facts.push({
      ...fact,
      source: estimated ? 'property_lookup_estimate' : 'property_lookup_measurement',
      confidence: estimated ? 'moderate' : 'high',
    });
  }
  return facts;
}

const FACT_FAMILY_PATTERNS = Object.freeze({
  building_slab: /building.{0,20}slab|slab.{0,20}building/gi,
  bed_area: /bed.{0,20}(?:area|square|sq\s*ft|sqft)|treatable.{0,20}bed/gi,
  attic: /attic/gi,
  footprint: /footprint/gi,
  slab: /slab/gi,
  turf: /lawn|turf/gi,
  lot: /lot|outdoor/gi,
  structure: /\b(?:home|house|building|residence)\b|living\s+area/gi,
  stories: /stor(?:y|ies)|floor/gi,
  bedrooms: /bedroom/gi,
  units: /unit|apartment/gi,
  palms: /palm/gi,
  perimeter: /perimeter|linear/gi,
});

function distanceBetweenSpans(leftStart, leftLength, rightStart, rightLength) {
  const leftEnd = leftStart + leftLength;
  const rightEnd = rightStart + rightLength;
  if (leftEnd < rightStart) return rightStart - leftEnd;
  if (rightEnd < leftStart) return leftStart - rightEnd;
  return 0;
}

function globalPattern(pattern) {
  return new RegExp(pattern.source, `${pattern.flags.replace(/g/g, '')}g`);
}

function quotePhraseAt(text, index, valueLength) {
  const source = String(text || '');
  const separators = [...source.matchAll(/(?:;|\n+|[.!?](?:\s+|$)|,\s*|\b(?:but|however|while|whereas|although)\b)/gi)];
  let start = 0;
  let end = source.length;
  for (const separator of separators) {
    const separatorStart = Number(separator.index);
    const separatorEnd = separatorStart + separator[0].length;
    if (separatorEnd <= index) start = separatorEnd;
    else if (separatorStart >= index + valueLength) {
      end = separatorStart;
      break;
    }
  }
  return { text: source.slice(start, end), start };
}

function quoteMatchIsNegated(text, index, valueLength) {
  const phrase = quotePhraseAt(text, index, valueLength);
  const relativeStart = index - phrase.start;
  const before = phrase.text.slice(0, relativeStart);
  const matched = phrase.text.slice(relativeStart, relativeStart + valueLength);
  const after = phrase.text.slice(relativeStart + valueLength);
  return /\b(?:no|not|without|never|isn['’]?t|wasn['’]?t|aren['’]?t|weren['’]?t)\b/i.test(matched)
    || /(?:\bno|\bnot|\bwithout|\bnever|\bisn['’]?t|\bwasn['’]?t|\baren['’]?t|\bweren['’]?t)\s+(?:(?:a|an|the|any)\s+)?(?:[a-z'-]+\s+){0,2}$/i.test(before)
    || /(?:doesn['’]?t|does\s+not|do\s+not|hasn['’]?t|has\s+not)\s+(?:have|include)\s+(?:(?:a|an|the|any)\s+)?$/i.test(before)
    || /^\s*(?::|=|-)?\s*(?:is\s+)?(?:no|not|false|absent|none)\b/i.test(after);
}

// English function words that occur constantly in ordinary prose. A
// categorical value made only of these — or a 1-2 character code such as
// the legacy lawn tracks A/B/C1/C2/D — must never match as a bare word:
// "I need a lawn service" would otherwise ground grass track "A".
const WEAK_CATEGORICAL_TOKENS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'so', 'as', 'at', 'by', 'for',
  'from', 'in', 'into', 'of', 'off', 'on', 'onto', 'out', 'over', 'to', 'up',
  'with', 'without', 'be', 'am', 'is', 'are', 'was', 'were', 'been', 'do',
  'does', 'did', 'has', 'have', 'had', 'can', 'could', 'will', 'would',
  'shall', 'should', 'may', 'might', 'must', 'i', 'me', 'my', 'we', 'our',
  'us', 'you', 'your', 'he', 'she', 'it', 'its', 'they', 'them', 'their',
  'this', 'that', 'these', 'those', 'there', 'here', 'no', 'not', 'any',
  'all', 'some', 'such', 'than', 'then', 'too', 'very', 'what', 'when',
  'where', 'which', 'who', 'how',
]);

function isWeakCategoricalValue(tokens) {
  return tokens.join(' ').length <= 2
    || tokens.every((token) => WEAK_CATEGORICAL_TOKENS.has(token.toLowerCase()));
}

// A weak value only grounds through canonical domain vocabulary: a labeled
// code ("track A", "zone A") or an alias the domain already maps to the same
// value — normalizeLawnTrack ties legacy track letters to their grass
// species (A -> st_augustine), so naming the species also names the track.
function weakCategoricalValuePatterns(escapedTokens, value) {
  const code = escapedTokens.join('[\\s_-]+');
  const label = '(?:track|zone|type|tier|plan|program|option)';
  const patterns = [
    new RegExp(`\\b${label}[\\s:_-]+${code}\\b`, 'gi'),
    new RegExp(`\\b${code}[\\s:_-]+${label}\\b`, 'gi'),
  ];
  const lawnTrack = normalizeLawnTrack(value);
  const aliasSources = new Set([lawnTrack, grassTypeLabel(lawnTrack)]
    .filter(Boolean)
    .map((alias) => String(alias)
      .split(/[^a-z0-9]+/i)
      .filter(Boolean)
      .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\s._-]+'))
    .filter(Boolean));
  for (const source of aliasSources) patterns.push(new RegExp(`\\b${source}\\b`, 'gi'));
  return patterns;
}

function quoteCategoricalMatchesFact(text, value, semanticPattern) {
  const tokens = String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);
  if (!tokens.length) return false;
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const valuePatterns = isWeakCategoricalValue(tokens)
    ? weakCategoricalValuePatterns(escaped, value)
    : [new RegExp(`\\b${escaped.join('[\\s_-]+')}\\b`, 'gi')];
  return valuePatterns.some((valuePattern) => (
    [...String(text || '').matchAll(valuePattern)].some((match) => {
      const phrase = quotePhraseAt(text, Number(match.index), match[0].length);
      const semantic = new RegExp(semanticPattern.source, semanticPattern.flags.replace(/g/g, ''));
      return semantic.test(phrase.text)
        && !quoteMatchIsNegated(text, Number(match.index), match[0].length);
    })
  ));
}

// Bind a quoted number to the closest dimension label, not merely any label
// in the same sentence. This handles constructions such as "the home is
// 2,000 square feet with an 8,000 square foot lot" without letting the lot
// value authenticate homeSqFt.
function quoteNumberMatchesFact(text, match, key, semanticPattern) {
  const numberStart = Number(match.index);
  const numberLength = match[0].length;
  const numberMatches = [...String(text || '').matchAll(/-?\d[\d,]*(?:\.\d+)?/g)];
  const numberHint = (candidate) => {
    const suffix = String(text || '').slice(
      Number(candidate.index) + candidate[0].length,
      Number(candidate.index) + candidate[0].length + 28,
    );
    if (/^\s*-?\s*(?:stor(?:y|ies)|floors?)\b/i.test(suffix)) return 'stories';
    if (/^\s*-?\s*(?:square\s*(?:feet|foot)|sq\.?\s*ft|sqft|sf)\b/i.test(suffix)) return 'area';
    if (/^\s*-?\s*bedrooms?\b/i.test(suffix)) return 'bedrooms';
    if (/^\s*-?\s*(?:units?|apartments?)\b/i.test(suffix)) return 'units';
    if (/^\s*-?\s*palms?\b/i.test(suffix)) return 'palms';
    return null;
  };
  const numberCompatibleWithFamily = (candidate, family) => {
    const hint = numberHint(candidate);
    if (!hint) return true;
    if (family === 'stories') return hint === 'stories';
    if (family === 'bedrooms') return hint === 'bedrooms';
    if (family === 'units') return hint === 'units';
    if (family === 'palms') return hint === 'palms';
    return !['stories', 'bedrooms', 'units', 'palms'].includes(hint);
  };
  const labelBelongsToNumber = (label, family) => {
    const currentDistance = distanceBetweenSpans(
      numberStart,
      numberLength,
      Number(label.index),
      label[0].length,
    );
    const compatibleNumbers = numberMatches.filter((candidate) => numberCompatibleWithFamily(candidate, family));
    if (!numberCompatibleWithFamily(match, family) || !compatibleNumbers.length) return null;
    const nearestDistance = compatibleNumbers.reduce((nearest, candidate) => Math.min(
      nearest,
      distanceBetweenSpans(
        Number(candidate.index),
        candidate[0].length,
        Number(label.index),
        label[0].length,
      ),
    ), Number.POSITIVE_INFINITY);
    return currentDistance === nearestDistance ? currentDistance : null;
  };
  const requestedFamily = factFamily(key);
  if (!requestedFamily) {
    return [...String(text || '').matchAll(globalPattern(semanticPattern))].some((label) => {
      const distance = labelBelongsToNumber(label, null);
      return distance != null && distance <= 60;
    });
  }
  const distances = [];
  for (const [family, pattern] of Object.entries(FACT_FAMILY_PATTERNS)) {
    pattern.lastIndex = 0;
    for (const label of String(text || '').matchAll(pattern)) {
      const distance = labelBelongsToNumber(label, family);
      if (distance != null) distances.push({ family, distance });
    }
  }
  const requestedDistance = distances
    .filter((entry) => entry.family === requestedFamily)
    .reduce((min, entry) => Math.min(min, entry.distance), Number.POSITIVE_INFINITY);
  if (!Number.isFinite(requestedDistance) || requestedDistance > 60) return false;
  const competingDistance = distances
    .filter((entry) => entry.family !== requestedFamily)
    .reduce((min, entry) => Math.min(min, entry.distance), Number.POSITIVE_INFINITY);
  // A compound label may overlap its component words ("building slab"
  // matches building_slab, structure, and slab). The compound family wins a
  // tie; a generic structure/slab fact must not borrow that same number.
  return ['building_slab', 'bed_area'].includes(requestedFamily)
    ? requestedDistance <= competingDistance
    : requestedDistance < competingDistance;
}

function canonicalProductName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function protocolContainsProduct(serviceKey, lawnTrack, productName) {
  const result = getProtocol({ service_type: serviceKey, lawn_track: lawnTrack });
  if (!result?.protocol) return null;
  const protocolText = canonicalProductName(JSON.stringify(result.protocol));
  const requested = canonicalProductName(productName);
  if (!requested) return false;
  const tokens = requested.split(' ').filter(Boolean);
  const aliases = [requested];
  if (tokens.length > 2) aliases.push(tokens.slice(0, 2).join(' '));
  return aliases.some((alias) => alias.length >= 5 && protocolText.includes(alias));
}

// Structured protocol treatment metadata names catalog alternatives for each
// required application step. Inventory review must cover at least one product
// in EVERY step; one valid row for the service is not a complete protocol
// review. Identical groups recur across visits, so dedupe them annually.
function protocolProductGroups(serviceKey, lawnTrack) {
  const protocol = getProtocol({ service_type: serviceKey, lawn_track: lawnTrack })?.protocol;
  if (!protocol) return [];
  const groups = [];
  const addGroup = (products) => {
    const names = [...new Set((Array.isArray(products) ? products : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean))];
    if (names.length) groups.push(names);
  };
  addGroup(protocol.requiredProducts);
  // A re-service card is not part of the plan being quoted, and a backup product covers its first choice's step.
  for (const visit of (Array.isArray(protocol.visits) ? protocol.visits : []).filter((item) => !item?.reserviceCard)) {
    const backups = cardBackups(visit);
    for (const treatment of Object.values(visit?.lineMeta || {})) {
      if (treatment?.treatmentApplied === false || treatment?.backupFor) continue;
      const hints = treatment?.catalogProductHints || [];
      addGroup([...hints, ...backups.filter((backup) => hints.includes(backup.backupFor)).map((backup) => backup.name)]);
    }
  }
  const seen = new Set();
  return groups.filter((group) => {
    const key = group.map(canonicalProductName).sort().join('|');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function inventoryProtocolCoverageReasons(protocolReview = [], validatedRows = [], authoritativeLawnTrack = null) {
  const reasons = [];
  for (const review of protocolReview) {
    const serviceKey = String(review?.serviceKey || '').trim();
    if (!serviceKey) continue;
    const lawnTrack = normalizeProtocolKey(serviceKey) === 'lawn'
      ? authoritativeLawnTrack
      : review?.lawnTrack;
    const reviewedNames = validatedRows
      .filter((row) => normalizeProtocolKey(row?.serviceKey) === normalizeProtocolKey(serviceKey)
        && row?.protocolMatched === true)
      .map((row) => canonicalProductName(row.productName));
    for (const group of protocolProductGroups(serviceKey, lawnTrack)) {
      const covered = group.some((name) => reviewedNames.includes(canonicalProductName(name)));
      if (!covered) {
        reasons.push(`inventory review for ${serviceKey} is missing protocol product: ${group.join(' or ')}`);
      }
    }
  }
  return reasons;
}

async function validateInventoryReviewRows(rows = [], protocolReview = [], authoritativeLawnTrack = null) {
  const validatedRows = [];
  const reasons = [];
  for (const row of rows) {
    const requestedName = String(row?.productName || row?.product || '').trim();
    if (!requestedName) {
      reasons.push(`${row?.serviceKey || 'inventory'}: product name missing`);
      validatedRows.push({ ...row, productName: null, onHand: null, status: 'unverified' });
      continue;
    }
    const lookup = await executeProcurementTool('query_stock', { search: requestedName, limit: 10 });
    if (lookup?.error) {
      reasons.push(`${requestedName}: live stock lookup failed`);
      validatedRows.push({ ...row, productName: requestedName, onHand: null, status: 'unverified' });
      continue;
    }
    const products = Array.isArray(lookup?.products) ? lookup.products : [];
    const exact = products.filter((product) => (
      canonicalProductName(product?.name) === canonicalProductName(requestedName)
    ));
    if (exact.length !== 1) {
      reasons.push(`${requestedName}: live catalog product was not uniquely resolved`);
      validatedRows.push({ ...row, productName: requestedName, onHand: null, status: 'unverified' });
      continue;
    }
    const product = exact[0];
    const onHand = finiteNumericFactValue(product.on_hand);
    const status = onHand == null ? 'untracked' : (onHand > 0 ? 'in_stock' : 'unavailable');
    const verified = {
      serviceKey: row?.serviceKey || null,
      productId: product.id || null,
      productName: product.name,
      onHand,
      status,
      inventoryUnit: product.unit || null,
      verifiedLive: true,
    };
    const review = protocolReview.find((candidate) => (
      String(candidate?.serviceKey || '').toLowerCase() === String(row?.serviceKey || '').toLowerCase()
    ));
    const protocolTrack = normalizeProtocolKey(row?.serviceKey) === 'lawn'
      ? authoritativeLawnTrack
      : review?.lawnTrack;
    const protocolMatch = protocolContainsProduct(row?.serviceKey, protocolTrack, product.name);
    verified.protocolMatched = protocolMatch === true;
    validatedRows.push(verified);
    if (protocolMatch === false) {
      reasons.push(`${product.name}: product is not named in the ${row?.serviceKey || 'selected service'} protocol`);
    }
    if (onHand == null) reasons.push(`${product.name}: count untracked`);
    else if (onHand <= 0) reasons.push(`${product.name}: unavailable (${onHand} on hand)`);
  }
  return { rows: validatedRows, reasons };
}

function propertyFactSecret() {
  return process.env.JWT_SECRET || PROPERTY_FACT_FALLBACK_SECRET;
}

function signPropertyFactCredential(address, property, enriched) {
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    expiresAt: Date.now() + PROPERTY_FACT_TOKEN_TTL_MS,
    address: property?.formatted_address || address,
    facts: propertyLookupCredentialFacts(property, enriched),
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', propertyFactSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyPropertyFactCredential(token, quoteAddress) {
  try {
    const [payload, suppliedSignature] = String(token || '').split('.');
    if (!payload || !suppliedSignature) return null;
    const expectedSignature = crypto.createHmac('sha256', propertyFactSecret()).update(payload).digest('base64url');
    const supplied = Buffer.from(suppliedSignature);
    const expected = Buffer.from(expectedSignature);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (decoded.version !== 1 || Number(decoded.expiresAt) < Date.now()) return null;
    if (quoteAddress && decoded.address
      && !sameStreetAddress(decoded.address, quoteAddress, { requireExactUnit: true })) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function lookupProperty({ address }) {
  if (!address) return { error: 'address required' };

  try {
    // Scope decision: lookup-callers.js (intelligence_bar_lookup: no answer surface).
    const { lookupOptionsFor } = require('../property-lookup/lookup-callers');
    const lookup = await performPropertyLookup(address, lookupOptionsFor('intelligence_bar_lookup'));
    const raw = lookup.propertyRecord || lookup.rentcast || null;
    const property = raw ? {
      formatted_address: raw.formattedAddress || raw.addressLine1 || address,
      home_sqft: raw.squareFootage || null,
      lot_sqft: raw.lotSize || null,
      year_built: raw.yearBuilt || null,
      bedrooms: raw.bedrooms || null,
      bathrooms: raw.bathrooms || null,
      property_type: raw.propertyType || null,
      stories: raw.stories || null,
      source: raw._source || 'ai',
      provider: raw._provider || null,
    } : null;
    const satellite = lookup.satellite ? {
      lat: lookup.satellite.lat,
      lng: lookup.satellite.lng,
      imageAvailable: !!(lookup.satellite.superCloseUrl || lookup.satellite.closeUrl || lookup.satellite.microCloseUrl),
      inServiceArea: lookup.satellite.inServiceArea,
      aiSources: lookup.aiAnalysis?._sources || [],
    } : null;

    if (satellite && satellite.inServiceArea === false) {
      return { error: 'Address is outside Waves service area (SW Florida).', property, satellite: null };
    }
    const enriched = lookup.enriched || null;
    return {
      property,
      satellite,
      enriched,
      property_fact_verification_token: signPropertyFactCredential(address, property, enriched),
      errors: lookup.errors || [],
    };
  } catch (e) {
    logger.error('[estimate-tools] AI property lookup failed', {
      errorName: e?.name || 'Error',
      errorCode: e?.code || null,
      status: extractStatusCode(e),
    });
    return { error: 'AI property lookup failed' };
  }
}

function extractStatusCode(err) {
  const message = err?.message || '';
  return message.match(/\b(\d{3})\b/)?.[1] || null;
}

const { CLIENT_IDENTITY_FIELDS } = require('../estimate-client-identity-fields');

const normalizeAgentPricingInputKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');

const AGENT_FORBIDDEN_PRICING_INPUT_KEYS = new Set([
  'allowingredientaliases',
  'allowwarrantyoverride',
  'customcontaineroz',
  'customdiscount',
  'custommanageroverride',
  'customprice',
  'custompriceoverride',
  'customproductcost',
  'customproductozperfinishedgallon',
  'discountoverride',
  'fixedprice',
  'lawnlaborminutesbase',
  'lawnlaborminutesperk',
  'lawnmaterialcostperk',
  'legacypayload',
  'manageroverride',
  'manualdiscount',
  'margindivisor',
  // The sanctioned adjustment is a dedicated TOOL param — nested inside
  // engineInputs it would ride the echoed/stored inputs (or, on the pending
  // path, be silently promoted by the reprice spread) and desync the
  // persisted estimate from what was priced (codex P2 on #2947).
  'operatorpriceadjustment',
  'priceoverride',
  'pricingconfig',
  // Recurring-customer identity + stored-estimate replay stamps
  // (termitePricingKnobs, treeShrubPricingKnobs, …): the SAME list the
  // persistence save path strips, read from its one home so a model-supplied
  // replay stamp can never price a gated program (annual termite plan) past
  // its gate, and a key added there is refused here without a second edit.
  ...CLIENT_IDENTITY_FIELDS.map(normalizeAgentPricingInputKey),
  'routedriveminutes',
  'servicespecificcredits',
  'servicespecificdiscounts',
  'targetlawngrossmargin',
  'targetmargin',
  'uselawncostfloor',
  // services.pest.version selects the pricing VERSION (frequency multipliers)
  // — server-derived only.
  'version',
]);

// The engine's per-service options are open objects, so an exact-key list can
// never stay complete against its price levers (customPricePerPalm,
// customContainerCost, volumeDiscount, subcontractCost, ...). Deny the whole
// custom*, *override*, *discount*, and *subcontract* families by pattern —
// no legitimate agent-suppliable input uses any of these shapes, and a false
// positive just tells the model to drop the key and let DB-authoritative
// pricing rule.
const AGENT_FORBIDDEN_PRICING_INPUT_PATTERN = /^custom|override|discount|subcontract/;

function findForbiddenAgentPricingInputs(value, path = [], found = []) {
  if (!value || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    value.forEach((item, index) => findForbiddenAgentPricingInputs(item, [...path, index], found));
    return found;
  }
  for (const [key, nested] of Object.entries(value)) {
    const normalized = normalizeAgentPricingInputKey(key);
    if (AGENT_FORBIDDEN_PRICING_INPUT_KEYS.has(normalized)
      || AGENT_FORBIDDEN_PRICING_INPUT_PATTERN.test(normalized)) {
      found.push([...path, key].join('.'));
    } else {
      findForbiddenAgentPricingInputs(nested, [...path, key], found);
    }
  }
  return found;
}

function forbiddenPricingInputError(input) {
  const forbidden = [...new Set(findForbiddenAgentPricingInputs(input))];
  if (!forbidden.length) return null;
  return `Agent Estimate cannot set price, cost, discount, margin, or manager-override inputs (${forbidden.slice(0, 8).join(', ')}). Remove them and let generateEstimate use DB-authoritative pricing.`;
}

// ─── Operator price adjustment (owner decision 2026-07-23) ─────────────────
// The ONE sanctioned way a discount reaches agent pricing. It is a dedicated
// tool param — never an engineInputs key, so the forbidden-input wall above
// stays airtight — and it must carry the operator's own stated intent: the
// model may populate it only from an explicit operator instruction, and every
// path that persists it runs through the UI-confirm card, which shows the
// engine anchor vs the adjusted totals (+ any floor breach) before anything
// is written. The server maps it onto the engine's manualDiscount at reprice
// time; it is never merged into echoed/stored engineInputs (same round-trip
// rule as priorQualifyingServices).
const OPERATOR_ADJUSTMENT_MAX_FIXED = 100000;

function validateOperatorPriceAdjustment(raw) {
  if (raw === undefined || raw === null) return { adjustment: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'operatorPriceAdjustment must be an object' };
  }
  const waiveSetupFee = raw.waiveSetupFee === true;
  // Idempotent on its own output (codex P2 on #2947): a waiver-only spec
  // normalizes to { type: null, value: 0, ... } and createPendingEstimate
  // feeds the NORMALIZED object back through computeEstimate's validation at
  // confirm time — present-but-empty discount fields must read as "no
  // discount", not as a malformed one, or the confirmed write fails after a
  // successful preview.
  const hasDiscountFields = raw.type != null || (raw.value !== undefined && Number(raw.value) > 0);
  if (!hasDiscountFields && !waiveSetupFee) {
    return { error: 'operatorPriceAdjustment requires a discount (type + value + label) and/or waiveSetupFee: true' };
  }
  let type = null;
  let value = 0;
  let label = '';
  if (hasDiscountFields) {
    type = raw.type === 'PERCENT' ? 'PERCENT' : (raw.type === 'FIXED' ? 'FIXED' : null);
    if (!type) return { error: 'operatorPriceAdjustment.type must be PERCENT or FIXED' };
    value = Number(raw.value);
    if (!Number.isFinite(value) || value <= 0) {
      return { error: 'operatorPriceAdjustment.value must be a positive number' };
    }
    if (type === 'PERCENT' && value > 100) {
      return { error: 'operatorPriceAdjustment.value cannot exceed 100 percent' };
    }
    if (type === 'FIXED' && value > OPERATOR_ADJUSTMENT_MAX_FIXED) {
      return { error: `operatorPriceAdjustment.value cannot exceed $${OPERATOR_ADJUSTMENT_MAX_FIXED}` };
    }
    label = String(raw.label || '').trim();
    if (!label || label.length > 80) {
      return { error: 'operatorPriceAdjustment.label (customer-facing, ≤80 chars) is required with a discount' };
    }
  }
  const internalReason = String(raw.internalReason || '').trim();
  if (!internalReason || internalReason.length > 300) {
    return { error: 'operatorPriceAdjustment.internalReason (the operator\'s stated reason, ≤300 chars) is required' };
  }
  return {
    adjustment: {
      type,
      value: Math.round(value * 100) / 100,
      label: label || null,
      internalReason,
      floorBreachAcknowledged: raw.floorBreachAcknowledged === true,
      waiveSetupFee,
    },
  };
}

function operatorAdjustmentToManualDiscount(adjustment) {
  if (!adjustment || !adjustment.type || !(adjustment.value > 0)) return null;
  return {
    source: 'agent_operator',
    type: adjustment.type,
    value: adjustment.value,
    label: adjustment.label,
    internalReason: adjustment.internalReason,
    eligibility: null,
    // The eligibility sign-off is the operator's Confirm click on the card
    // that displayed this exact adjustment — free-form operator discounts
    // carry no preset eligibility requirements to confirm beyond that.
    eligibilityConfirmed: true,
    floorBreachAcknowledged: adjustment.floorBreachAcknowledged === true,
  };
}

// Operator-facing disclosure for previews/results: what was asked, what the
// engine actually applied, the pre-adjustment anchor, and any floor outcome.
function describeOperatorAdjustment(adjustment, summary = {}, totals = {}) {
  if (!adjustment) return null;
  const applied = summary.manualDiscount || {};
  const recurringAmount = Number(applied.recurringAmount || 0);
  const oneTimeAmount = Number(applied.oneTimeAmount || 0);
  const monthly = Number(totals.monthly || 0);
  const oneTime = Number(totals.oneTime || 0);
  const floorBreach = applied.floorBreach || null;
  return {
    requested: {
      type: adjustment.type,
      value: adjustment.value,
      label: adjustment.label,
      internal_reason: adjustment.internalReason,
      floor_breach_acknowledged: adjustment.floorBreachAcknowledged === true,
      waive_setup_fee: adjustment.waiveSetupFee === true,
    },
    setup_fee_waived: adjustment.waiveSetupFee === true,
    applied_recurring_annual: Math.round(recurringAmount * 100) / 100,
    applied_one_time: Math.round(oneTimeAmount * 100) / 100,
    anchor_monthly_total: Math.round((monthly + recurringAmount / 12) * 100) / 100,
    anchor_onetime_total: Math.round((oneTime + oneTimeAmount) * 100) / 100,
    adjusted_monthly_total: Math.round(monthly * 100) / 100,
    adjusted_onetime_total: Math.round(oneTime * 100) / 100,
    capped: applied.capped === true,
    cap_reason: applied.capReason || null,
    floor_breach: floorBreach
      ? {
        bypassed_cap: floorBreach.bypassedCapReason,
        below_floor_annual: Number(floorBreach.breachedRecurringAnnual || 0),
        lawn_floor_protected_annual: Number(floorBreach.lawnFloorProtectedAnnual || 0),
      }
      : null,
  };
}

const APPROVED_REACT_SERVICE_TEMPLATES = Object.freeze({
  pest: 'pest_control',
  pest_control: 'pest_control',
  lawn: 'lawn_care',
  lawn_care: 'lawn_care',
  treeShrub: 'tree_shrub',
  tree_shrub: 'tree_shrub',
  mosquito: 'mosquito',
  termite: 'termite_bait',
  termiteBait: 'termite_bait',
  termite_bait: 'termite_bait',
  oneTimePest: 'one_time_pest',
  one_time_pest: 'one_time_pest',
  oneTimeLawn: 'one_time_lawn',
  one_time_lawn: 'one_time_lawn',
  lawnPestControl: 'lawn_pest_knockdown',
  oneTimeMosquito: 'one_time_mosquito',
  one_time_mosquito: 'one_time_mosquito',
  germanRoach: 'cockroach_control',
  german_roach: 'german_roach_cleanout',
  pestInitialRoach: 'cockroach_control',
  vehicleRoach: 'vehicle_german_roach',
  vehicle_german_roach: 'vehicle_german_roach',
  pest_initial_roach: 'cockroach_control',
  flea: 'flea_control',
  flea_package: 'flea_control',
  bedBug: 'bed_bug',
  bed_bug: 'bed_bug',
  bed_bug_chemical: 'bed_bug',
  bed_bug_heat: 'bed_bug',
  stinging: 'stinging_insect',
  stinging_v2: 'stinging_insect',
  rodentTrapping: 'rodent',
  rodent_trapping: 'rodent',
  rodentBait: 'rodent_bait',
  palm: 'palm_injection',
  palm_injection: 'palm_injection',
  trenching: 'termite_trenching',
  boraCare: 'bora_care',
  bora_care: 'bora_care',
  preSlabTermiticide: 'pre_slab_termiticide',
  preSlabTermidor: 'pre_slab_termiticide',
  pre_slab_termiticide: 'pre_slab_termiticide',
});

const ONE_TIME_REACT_TEMPLATES = new Set([
  'one_time_pest', 'one_time_lawn', 'lawn_pest_knockdown', 'one_time_mosquito',
  'german_roach_cleanout', 'cockroach_control',
  'flea_control', 'bed_bug', 'stinging_insect', 'rodent', 'palm_injection',
  'termite_trenching', 'bora_care', 'pre_slab_termiticide',
]);

function serviceTemplateKey(rawKey) {
  if (APPROVED_REACT_SERVICE_TEMPLATES[rawKey]) return APPROVED_REACT_SERVICE_TEMPLATES[rawKey];
  const qualifying = toQualifyingKey(rawKey);
  if (qualifying) return qualifying;
  return String(rawKey || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function agentCoverageServiceKey(rawKey) {
  const key = serviceTemplateKey(rawKey);
  return ({
    commercial_pest: 'pest_control',
    commercial_lawn: 'lawn_care',
    commercial_tree_shrub: 'tree_shrub',
    commercial_mosquito: 'mosquito',
    commercial_termite_bait: 'termite_bait',
    commercial_rodent_bait: 'rodent_bait',
    // A saved or restaurant cleanout still prices on its own row.
    german_roach_cleanout: 'cockroach_control',
  })[key] || key;
}

function pricedLawnTrack(services = {}) {
  const options = services.lawn || services.oneTimeLawn || services.lawnPestControl;
  if (!options) return null;
  return normalizeLawnTrack(options?.track || services.lawn?.track || 'st_augustine');
}

function presentationForServices(services = {}, engineResult = null) {
  const requestedKeys = Object.keys(services).map(serviceTemplateKey).filter(Boolean);
  const requestedSet = new Set(requestedKeys);
  // The engine prices lawnPestControl under the generic one_time_lawn service
  // key (only the display name says Lawn Pest Knockdown), so taking priced
  // keys verbatim would demote the approved lawn-pest template whenever the
  // engine prices successfully. Restore the requested specific template when
  // the generic key was not itself requested.
  const pricedKeys = (engineResult?.lineItems || [])
    .map((line) => serviceTemplateKey(line?.service))
    .filter(Boolean)
    .map((key) => (
      key === 'one_time_lawn' && !requestedSet.has('one_time_lawn') && requestedSet.has('lawn_pest_knockdown')
        ? 'lawn_pest_knockdown'
        : key
    ));
  const serviceTemplateKeys = [...new Set(pricedKeys.length ? pricedKeys : requestedKeys)];
  const hasOneTime = serviceTemplateKeys.some((key) => ONE_TIME_REACT_TEMPLATES.has(key));
  const hasRecurring = serviceTemplateKeys.some((key) => !ONE_TIME_REACT_TEMPLATES.has(key));
  return {
    template: serviceTemplateKeys.length > 1 ? 'multi_service_bundle' : (serviceTemplateKeys[0] || 'manual_review'),
    serviceTemplateKeys,
    reactPage: 'estimate_v2',
    mode: hasOneTime && hasRecurring ? 'mixed' : (hasOneTime ? 'one_time' : 'recurring'),
    selectionAuthority: pricedKeys.length ? 'priced_line_items' : 'requested_services',
  };
}

function accountPricingFromContext(context = {}) {
  const account = context.customer_account || {};
  const priorQualifyingServices = Array.isArray(account.existing_service_keys)
    ? [...new Set(account.existing_service_keys.filter(Boolean))]
    : [];
  // Duplicate checks must cover EVERY active recurring service, not just the
  // WaveGuard-qualifying set — palm_injection (and, pre-2026-08-29,
  // rodent_bait) lives only in current_services (loaded for spend
  // recognition) and would otherwise be quotable again as a duplicate
  // draft. Pricing still uses the qualifying set only. Each entry carries the property addresses the service is
  // active at, and commercial_* programs also match their base key so a
  // requested `pest` collides with an active "Commercial Pest Control".
  const activeServices = activeRecurringServices(account.current_services);
  const coveredKeys = new Set(activeServices.map((entry) => entry.key));
  for (const key of priorQualifyingServices) {
    // Qualifying keys normally also appear in current_services with address
    // detail; a bare leftover stays an account-wide (address-less) block.
    if (!coveredKeys.has(key)) activeServices.push({ key, addresses: [] });
  }
  return {
    customerId: account.recognized ? account.customer_id : null,
    recognized: account.recognized === true,
    leadCustomerId: context?.lead?.customer_id || null,
    leadCustomerIdKnown: Object.prototype.hasOwnProperty.call(context?.lead || {}, 'customer_id'),
    phoneDerivedMatch: account.match_method === 'unambiguous_phone',
    phoneDerivedMatchPhone: account.match_method === 'unambiguous_phone'
      ? normalizeContactPhone(context?.lead?.phone)
      : null,
    serviceContextUnavailable: account.service_context_unavailable === true,
    priorQualifyingServices,
    activeServices,
    customerAccount: account,
    evidenceContext: context,
  };
}

// Every active recurring service as { key, addresses }: the property
// addresses it is active at, trusted for scoping only when every row of that
// service carries one; commercial_* programs also match their base key.
function activeRecurringServices(currentServices) {
  return (Array.isArray(currentServices) ? currentServices : [])
    .flatMap((row) => {
      if (!row?.key) return [];
      // Addresses are trusted for property scoping only when EVERY active row
      // of this service carries one — a mixed known/unknown set could hide a
      // row that covers the quoted street, so it stays account-wide.
      const rowKeys = Array.isArray(row.keys) && row.keys.length ? row.keys : [row.key];
      const entries = rowKeys.map((key) => {
        const hasComponentAddressState = Object.prototype.hasOwnProperty.call(
          row.componentServiceAddressesComplete || {}, key,
        );
        const addressesComplete = hasComponentAddressState
          ? row.componentServiceAddressesComplete[key] === true
          : row.serviceAddressesComplete === true;
        const candidateAddresses = hasComponentAddressState
          ? row.componentServiceAddresses?.[key]
          : row.serviceAddresses;
        return {
          key,
          addresses: addressesComplete && Array.isArray(candidateAddresses)
            ? candidateAddresses.filter(Boolean)
            : [],
        };
      });
      for (const key of rowKeys) {
        if (key.startsWith('commercial_')) {
          const source = entries.find((entry) => entry.key === key);
          entries.push({ key: key.slice('commercial_'.length), addresses: source?.addresses || [] });
        }
      }
      return entries;
    });
}

// A recognized customer whose existing-service lookup failed has NO reliable
// tier or duplicate-service basis — pricing must refuse, not silently treat
// the account as service-free (which drops the membership discount and can
// quote an active service a second time).
function serviceContextUnavailableError(accountPricing) {
  if (!accountPricing.recognized || !accountPricing.serviceContextUnavailable) return null;
  return 'This recognized customer\'s existing-service context could not be loaded. Retry shortly — pricing without their current services could misapply the membership tier or re-quote an active service.';
}

function duplicateCurrentServices(services = {}, activeServices = [], quoteAddress = null) {
  const requestedKeys = [...new Set(Object.keys(services).map(serviceTemplateKey).filter(Boolean))];
  return requestedKeys.filter((key) => activeServices.some((service) => {
    if (service.key !== key) return false;
    // Property scoping: when the quoted address and every one of this
    // service's stamped addresses are known and street-differ, this is a
    // multi-property expansion, not a duplicate. An unknown address on
    // either side keeps the conservative account-wide block.
    if (quoteAddress && service.addresses?.length
      && service.addresses.every((address) => !sameStreetAddress(address, quoteAddress))) {
      return false;
    }
    return true;
  }));
}

// Transient input for generateEstimate only. The forbidden-input guard rejects
// model-supplied recurring-customer flags, so recurring status comes from the
// server-loaded account (the engine's own definition: prior qualifying
// services make a recurring customer). Never merge this into the
// echoed/stored engineInputs — a persisted copy would be rejected by the
// guard on the next revision round-trip.
// A home is sold one cockroach treatment for any roach (owner 2026-12-27). Asked for by German type, the stand-alone line would
// price as the one-visit fee of a pest plan. A draft already quoted that fee ('german') or the old cleanout ('cleanout') stays
// on it, whichever of the two names the request uses. null: settled before.
const asksForGermanRoach = (services) => normalizeRoachType(services?.pestInitialRoach?.roachType).roachType === 'german';
function withRoachTreatment(services, soldRoach) {
  const { germanRoach, pestInitialRoach, ...rest } = services || {};
  if (soldRoach === null || !(germanRoach || pestInitialRoach)) return services;
  if (soldRoach === 'cleanout') return { ...rest, germanRoach: germanRoach || {} };
  if (soldRoach === 'german') return { ...rest, pestInitialRoach: { ...pestInitialRoach, roachType: 'german' } };
  return asksForGermanRoach(services) ? { ...services, pestInitialRoach: { roachType: 'regular' } } : services;
}

// compute_estimate builds engine_input from a fixed field list that never carries livingAreaSqFt, so a draft that carries one
// holds an area nothing verified. Both entry points drop it through this one function (pricing and the persisted inputs),
// so the two cannot price the same measurements differently. Home termite bait with no plan named gets today's plan in
// the same place; a plan the office asked for by name stays, and `termitePlan` holds a revised draft to the one it sold.
function normalizeAgentEngineInputs(engineInputs, { termitePlan = null, quotedRules, soldRoach } = {}) {
  if (!engineInputs || typeof engineInputs !== 'object' || Array.isArray(engineInputs)) return engineInputs;
  const { livingAreaSqFt: _unverified, ...rest } = engineInputs;
  return { ...rest, ...quotedRules, services: withNewTermiteBaitOffer(withRoachTreatment(rest.services, soldRoach), { keepPlan: true, isCommercial: rest.isCommercial, plan: termitePlan }) };
}

// A draft keeps the mosquito and sealing prices it was quoted on. One sold on the quarterly program stays on it through every revision; a new quote sells the yearly plan.
// compute_estimate may already have put today's plan on the inputs, so the saved draft decides, not the request. An archived
// draft is replaced by a new quote, never revised. A server-priced German roach cleanout stays as sold too; its terms go to the
// pricer apart from the inputs, which may never carry a price.
async function termsSoldOnDraft(input, lead) {
  const estimateId = input.estimateId || lead.estimate_id;
  const draft = estimateId ? await db('estimates').where({ id: estimateId }).first() : null;
  if (draft?.status !== 'draft' || draft.archived_at) return {};
  const saved = parseStoredJson(draft.estimate_data);
  const replay = require('../estimate-floor-signal-replay');
  const trusted = require('../estimate-tree-shrub-knob-replay').storedRowTrustedForRevisionReuse(draft);
  const cleanoutTerms = trusted ? require('../estimate-german-roach-replay').germanRoachReplayOverrides(saved) : {};
  return {
    termitePlan: soldQuarterlyBait(saved) ? 'quarterly' : null,
    soldRoach: cleanoutTerms.germanRoachReplay ? 'cleanout' : (asksForGermanRoach(saved.engineInputs?.services) && 'german') || undefined,
    quotedRules: { ...replay.quotedMosquitoRule(saved), ...replay.quotedSealRule(saved), ...replay.quotedOneTimeMinimums(saved) },
    cleanoutTerms,
  };
}

async function resolveAgentActivePlanMembership(accountPricing) {
  if (!accountPricing || accountPricing.isActivePlanMember === true) return;
  if (Array.isArray(accountPricing.priorQualifyingServices) && accountPricing.priorQualifyingServices.length > 0) {
    accountPricing.isActivePlanMember = true;
    return;
  }
  const customerId = accountPricing.customerId || accountPricing.leadCustomerId || null;
  if (!customerId) return;
  try {
    const { isActivePlanCustomer } = require('../waveguard-existing-services');
    accountPricing.isActivePlanMember = await isActivePlanCustomer(db, customerId) === true;
  } catch { /* fail-closed to false */ }
}

function buildAgentPricingInput(rawEngineInput, accountPricing) {
  // The roach treatment was settled when these inputs were first normalized.
  const engineInput = { ...normalizeAgentEngineInputs(rawEngineInput, { soldRoach: null }) };
  const priorQualifyingServices = accountPricing.priorQualifyingServices || [];
  if (priorQualifyingServices.length) engineInput.priorQualifyingServices = priorQualifyingServices;
  const isMember = priorQualifyingServices.length > 0
    || accountPricing.isActivePlanMember === true
    || accountPricing.membershipSnapshot?.isExistingCustomer === true;
  require('../estimate-client-identity-fields').applyAuthoritativeRecurringCustomer(engineInput, {
    recurringCustomer: isMember,
    priorQualifyingServices,
  });
  return engineInput;
}

// Every service key generateEstimate actually consumes. The engine silently
// ignores unrecognized keys, so a requested-but-unpriced service (e.g. a bare
// "rodent") would pass the zero-total check, appear in service_interest and
// the confirmation card, and never show up or charge on the customer estimate.
const AGENT_ALLOWED_SERVICE_KEYS = new Set([
  'pest', 'lawn', 'mosquito', 'treeShrub', 'termite', 'termiteBait', 'trenching',
  'boraCare', 'preSlabTermiticide', 'preSlabTermidor', 'rodentBait', 'oneTimePest',
  'oneTimeLawn', 'lawnPestControl', 'oneTimeMosquito', 'germanRoach',
  'pestInitialRoach', 'vehicleRoach', 'flea', 'bedBug', 'stinging',
  'rodentTrapping', 'palm',
]);

function unknownServiceKeysError(services = {}) {
  // Retired (owner 2026-10-25): the legacy $100 three-visit German roach
  // initial series. Name the live program so the model re-quotes.
  if (Object.keys(services).includes('germanRoachInitial')) {
    return 'germanRoachInitial is retired and cannot be quoted. Quote pestInitialRoach (Cockroach Treatment, one price for two visits) instead.';
  }
  // The quote form holds one place, so a reopened quote with both would lose one of the two prices.
  if (services.vehicleRoach && (services.pestInitialRoach || services.germanRoach)) {
    return 'A home and a vehicle cockroach treatment go on separate quotes. Make one quote for the home and one for the vehicle.';
  }
  const unknown = Object.keys(services).filter((key) => !AGENT_ALLOWED_SERVICE_KEYS.has(key));
  if (!unknown.length) return null;
  return `Unknown service key(s): ${unknown.join(', ')}. The pricing engine ignores unrecognized services, which would list a service the customer is never charged for. Use the documented service keys only (rodent control is rodentBait or rodentTrapping).`;
}

// codex P1 round 2 pre-push (2026-09-24): `treeShrub` is an unconstrained
// object in both compute_estimate and create_pending_estimate's schema, and
// priceTreeShrub intentionally keeps pricing an explicit tier:'light' for
// legacy stored-plan replay elsewhere in the app — so nothing upstream of
// generateEstimate stopped an operator/model input like
// `{ services: { treeShrub: { tier: 'light' } } }` from pricing AND
// persisting a brand-new four-visit draft. This is unambiguously a NEW-draft
// boundary (every Agent Estimate draft is `source='ai_agent'`, never a
// replay of the one grandfathered customer's real plan, which lives outside
// this tool entirely), so reject outright rather than carve out a replay
// exception. Shared chokepoint: isSellableTreeShrubTier
// (pricing-engine/retired-sale-catalog.js) — never a local copy. Uses the
// POSITIVE (allowlist) predicate, same as the other two new-sale boundaries
// property-lookup-v2.js and public-quote.js (codex P1 round 3 pre-push):
// the negative isRetiredTreeShrubTier only flags the two retired
// keys ('light'/'enhanced'/'premium') and would silently pass a malformed/hallucinated
// tier value (a typo, or an LLM-invented tier) straight through to pricing.
function retiredTreeShrubTierError(services = {}) {
  if (services?.treeShrub?.offerFourAndSix !== undefined) {
    return 'Tree & Shrub offerFourAndSix is set by the staff estimate tool, not here. Leave it out.';
  }
  const tier = services?.treeShrub?.tier;
  if (tier === undefined || tier === null || tier === '') return null;
  if (isSellableTreeShrubTier(tier)) return null;
  return `Tree & Shrub tier '${tier}' is not a currently sold program and cannot be quoted on a new draft. Use 'standard' (6x) or omit tier for the same default.`;
}

function optionalBoundedNumber(value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return number;
}

// Every price reads the home or building except a vehicle's cockroach treatment, which is one flat price.
function homeSizeMissing(homeSqFt, services) {
  return !homeSqFt && Object.keys(services || {}).join() !== 'vehicleRoach';
}

// A lot nobody supplied is taken as 4 times the home; with no home size there is no lot either.
const assumedLotSqFt = (homeSqFt) => (homeSqFt ? Math.min(10000000, homeSqFt * 4) : undefined);

function validateAgentEngineInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'engineInputs must be an object';
  if (!input.services || typeof input.services !== 'object' || Array.isArray(input.services)
    || !Object.keys(input.services).length) {
    return 'engineInputs.services must contain at least one service';
  }
  const unknownServices = unknownServiceKeysError(input.services);
  if (unknownServices) return unknownServices;
  const treeShrubTierError = retiredTreeShrubTierError(input.services);
  if (treeShrubTierError) return treeShrubTierError;
  const home = optionalBoundedNumber(input.homeSqFt, { min: 500, max: 10000000 });
  const building = optionalBoundedNumber(input.buildingSqFt, { min: 500, max: 10000000 });
  if (home === null || building === null || homeSizeMissing(home ?? building, input.services)) {
    return 'engineInputs requires homeSqFt or buildingSqFt between 500 and 10000000';
  }
  const lot = optionalBoundedNumber(input.lotSqFt, { min: 500, max: 10000000 });
  if (lot === null) return 'engineInputs.lotSqFt must be 500-10000000 when provided';
  const turf = optionalBoundedNumber(input.measuredTurfSf ?? input.lawnSqFt, { min: 0, max: 10000000 });
  if (turf === null) return 'engineInputs measured turf must be 0-10000000 when provided';
  const stories = optionalBoundedNumber(input.stories, { min: 1, max: 20 });
  if (stories === null) return 'engineInputs.stories must be 1-20 when provided';
  return null;
}

function normalizeEvidenceText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function evidenceSourceKey(source) {
  const normalized = String(source || '').trim().toLowerCase();
  if (/summary/.test(normalized)) return 'transcript_summary';
  if (/(?:quote|form|submission).*(?:extraction|structured)|(?:extraction|structured).*(?:quote|form|submission)/.test(normalized)) {
    return 'quote_form_extraction';
  }
  if (/extraction|structured.*call/.test(normalized)) return 'call_extraction';
  if (/quote|form|submission/.test(normalized)) return 'quote_form';
  if (/call|transcript|recording/.test(normalized)) return 'call_transcript';
  if (/sms|text|message/.test(normalized)) return 'sms';
  if (/activity|note/.test(normalized)) return 'activity';
  return null;
}

function verifyAgentEvidenceQuotes(evidence, context) {
  const structuredText = (value) => {
    try {
      return JSON.stringify(value || {});
    } catch (_err) {
      return '';
    }
  };
  // Keep every source record separate. Concatenating adjacent SMS/calls lets a
  // model fabricate a "verbatim" quote across record boundaries and then use
  // it as high-confidence grounding for a price-driving fact.
  const sourceRecords = {
    quote_form: [
      ...(context?.quote_form?.message_fields || []).map((row) => row.text).filter(Boolean),
      structuredText(context?.quote_form?.extracted_data),
    ],
    quote_form_extraction: [structuredText(context?.quote_form?.extracted_data)],
    call_transcript: (context?.calls || []).map((call) => call.transcript).filter(Boolean),
    transcript_summary: (context?.calls || []).map((call) => call.transcript_summary).filter(Boolean),
    call_extraction: (context?.calls || []).map((call) => structuredText(call.extraction)).filter(Boolean),
    sms: (context?.sms_thread || []).map((message) => message.body).filter(Boolean),
    activity: (context?.activities || []).map((activity) => activity.description).filter(Boolean),
  };
  const sourceHaystacks = Object.fromEntries(Object.entries(sourceRecords).map(([key, records]) => [
    key,
    records.map(normalizeEvidenceText).filter(Boolean),
  ]));
  const quotedRows = (Array.isArray(evidence) ? evidence : [])
    .map((row, index) => ({ index, quote: row?.quote, source: row?.source }))
    .filter((row) => String(row.quote || '').trim());
  const unverifiedIndexes = quotedRows.filter(({ quote, source }) => {
    const needle = normalizeEvidenceText(quote);
    const sourceKey = evidenceSourceKey(source);
    const haystacks = sourceKey ? sourceHaystacks[sourceKey] : [];
    return needle.length < 8 || !haystacks.some((haystack) => haystack.includes(needle));
  }).map(({ index }) => index);
  return {
    quoted: quotedRows.length,
    verified: quotedRows.length - unverifiedIndexes.length,
    unverified: unverifiedIndexes.length,
    unverifiedIndexes,
  };
}

// `includeRawEngineResult` is an internal-caller option (createPendingEstimate
// needs the raw engine lines for the membership snapshot) — it rides the
// second ARGUMENT, never the model-visible input, so the model can't request
// the raw payload.
// B-41: returning-customer $99 setup fee waiver parity for Intelligence Bar quote tools
// (GATE_RETURNING_SETUP_FEE_GAP). Evaluates on the server-priced engine result for the
// linked customer & quoted property; a staff waiver already waives the fee, and an active
// plan at the quoted property defers to the existing-member rule. Fail-soft on lookup error.
async function applyAgentReturningSetupWaiver(engineResult, { accountPricing, operatorAdjustment, address }) {
  if (!engineResult || operatorAdjustment?.waiveSetupFee === true) return null;
  const Returning = require('../returning-setup-fee-waiver');
  if (!Returning.returningSetupFeeGapLive()) return null;
  const customerId = accountPricing?.customerId || accountPricing?.leadCustomerId || null;
  if (!customerId) return null;
  let history = null;
  try {
    history = await Returning.loadReturningVisitHistory(db, {
      customerId,
      address: address || accountPricing?.evidenceContext?.lead?.address || null,
    });
  } catch (err) {
    logger.warn(`[intelligence-bar:estimate-tools] returning setup fee lookup skipped: ${err.message}`);
    return null;
  }
  if (!history) return null;
  const { mapV1ToLegacyShape } = require('../pricing-engine/v1-legacy-mapper');
  const { waiver } = Returning.mapWithReturningWaiver(engineResult, mapV1ToLegacyShape, { history });
  return waiver || null;
}

function mergePersistedOperatorAdjustment(operatorAdjustment, returningWaiver) {
  if (!returningWaiver) return operatorAdjustment || null;
  return require('../returning-setup-fee-waiver').withReturningSetupWaiver(operatorAdjustment, returningWaiver);
}

function optionalReturningWaiverField(returningWaiver) {
  return returningWaiver ? { returning_setup_fee_waiver: returningWaiver } : {};
}

function optionalOperatorAdjustmentField(adjustment) {
  return adjustment ? { operatorPriceAdjustment: adjustment } : {};
}

// The engine input that gets SAVED carries the pest curve it was priced with: public/accept replays treat an UNSTAMPED
// saved input as legacy v1, so its bi-monthly/monthly pest tiers would silently reprice on the retired curve (codex #2966
// r3 P1). The compute_estimate answer carries no stamp: it is passed back unchanged to the draft, whose forbidden-key wall
// refuses `version`.
function withPestCurve(engineInput, estimate) {
  const pest = engineInput?.services?.pest;
  const version = (estimate.lineItems || []).find((line) => line?.service === 'pest_control')?.pricingVersion;
  if (!version || !pest || typeof pest !== 'object' || pest.version) return engineInput;
  return { ...engineInput, services: { ...engineInput.services, pest: { ...pest, version } } };
}

async function computeEstimate(rawInput, { includeRawEngineResult = false } = {}) {
  // The sanctioned operator adjustment rides its own param — pull it out
  // BEFORE the forbidden-input scan so the discount wall on engine inputs
  // stays absolute, then validate it against its own strict shape.
  const { operatorPriceAdjustment: rawAdjustment, ...input } = rawInput || {};
  const adjustmentCheck = validateOperatorPriceAdjustment(rawAdjustment);
  if (adjustmentCheck.error) return { error: adjustmentCheck.error };
  const operatorAdjustment = adjustmentCheck.adjustment;
  const forbiddenError = forbiddenPricingInputError(input);
  if (forbiddenError) return { error: forbiddenError };

  const rawBuildingSqFt = optionalBoundedNumber(input.buildingSqFt, { min: 500, max: 10000000 });
  if (rawBuildingSqFt === null) return { error: 'buildingSqFt must be 500-10000000 when provided' };
  const rawHomeSqFt = optionalBoundedNumber(input.homeSqFt, { min: 500, max: 10000000 });
  if (rawHomeSqFt === null) return { error: 'homeSqFt must be 500-10000000 when provided' };
  const homeSqFt = rawHomeSqFt ?? rawBuildingSqFt;
  if (homeSizeMissing(homeSqFt, input.services)) return { error: 'homeSqFt or buildingSqFt is required and must be at least 500' };

  const suppliedLotSqFt = optionalBoundedNumber(input.lotSqFt, { min: 500, max: 10000000 });
  if (suppliedLotSqFt === null) return { error: 'lotSqFt must be 500-10000000 when provided' };
  const lotSqFt = suppliedLotSqFt ?? assumedLotSqFt(homeSqFt);
  // Assert lot provenance: true only when a REAL lot was supplied, false when we
  // synthesized homeSqFt*4. Commercial mosquito reads this and stays a manual
  // quote rather than auto-pricing off the synthetic default.
  // An explicit lotSizeMeasured:false survives replay: compute_estimate's own
  // normalized engine_input carries the SYNTHESIZED lot with provenance false,
  // and re-running it (the create_pending_estimate reprice) must not launder
  // that synthetic lot into a measured one — commercial mosquito prices off
  // this flag. An explicit true carries no forging surface (it only ever
  // accompanies a supplied lot, which derives true anyway).
  const lotSizeMeasured = input.lotSizeMeasured === false ? false : suppliedLotSqFt !== undefined;
  const suppliedStories = optionalBoundedNumber(input.stories, { min: 1, max: 20 });
  if (suppliedStories === null) return { error: 'stories must be 1-20 when provided' };
  const stories = suppliedStories || 1;
  const propertyType = input.propertyType || 'Single Family';
  const services = input.services || {};

  if (Object.keys(services).length === 0) {
    return { error: 'At least one service is required in services object' };
  }
  const inactiveServices = Object.entries(services).filter(([, value]) => value === false || value == null);
  if (inactiveServices.length) {
    return { error: `Remove inactive services from the pricing request: ${inactiveServices.map(([key]) => key).join(', ')}` };
  }
  const unknownServices = unknownServiceKeysError(services);
  if (unknownServices) return { error: unknownServices };
  const treeShrubTierError = retiredTreeShrubTierError(services);
  if (treeShrubTierError) return { error: treeShrubTierError };

  const measuredTurfSf = optionalBoundedNumber(input.measuredTurfSf ?? input.lawnSqFt, { min: 0, max: 10000000 });
  if (measuredTurfSf === null) return { error: 'measuredTurfSf must be 0-10000000 when provided' };
  const estimatedTurfSf = optionalBoundedNumber(input.estimatedTurfSf, { min: 0, max: 10000000 });
  if (estimatedTurfSf === null) return { error: 'estimatedTurfSf must be 0-10000000 when provided' };

  const engineInput = normalizeAgentEngineInputs(Object.fromEntries(Object.entries({
    homeSqFt,
    lotSqFt,
    lotSizeMeasured,
    stories,
    propertyType,
    isCommercial: input.isCommercial,
    commercialSubtype: input.commercialSubtype,
    commercialRiskType: input.commercialRiskType,
    commercialInteriorService: input.commercialInteriorService,
    buildingSqFt: rawBuildingSqFt,
    buildingSizeMeasured: input.buildingSizeMeasured === true,
    measuredTurfSf,
    estimatedTurfSf,
    turfSource: input.turfSource,
    services,
    footprintSqFt: input.footprintSqFt,
    perimeterLF: input.perimeterLF,
    atticSqFt: input.atticSqFt,
    slabSqFt: input.slabSqFt,
    buildingSlabSqFt: input.buildingSlabSqFt,
    estimatedBedAreaSf: input.estimatedBedAreaSf,
    palmCount: input.palmCount,
    imperviousSurfacePercent: input.imperviousSurfacePercent,
    yearBuilt: input.yearBuilt,
    pool: input.pool,
    poolCage: input.poolCage,
  }).filter(([, value]) => value !== undefined)));

  let accountPricing = accountPricingFromContext();
  if (input.leadId) {
    const context = await buildAgentEstimateContext(input.leadId);
    if (context?.error) return { error: 'Selected lead could not be loaded for customer recognition' };
    accountPricing = accountPricingFromContext(context);
  }
  const spendUnavailableError = serviceContextUnavailableError(accountPricing);
  if (spendUnavailableError) return { error: spendUnavailableError };
  const duplicateServices = duplicateCurrentServices(services, accountPricing.activeServices, input.address || null);
  if (duplicateServices.length) {
    return {
      error: `The customer already has active ${duplicateServices.join(', ')} service. Keep current services as account context and quote only requested additions.`,
      customer_account: accountPricing.customerAccount,
    };
  }
  await resolveAgentActivePlanMembership(accountPricing);
  let pricingEngineInput = buildAgentPricingInput(engineInput, accountPricing);
  // Transient injection only — the echoed engine_input below never carries
  // the discount, so revision round-trips stay clean of forbidden keys.
  if (operatorAdjustment) {
    pricingEngineInput = {
      ...pricingEngineInput,
      manualDiscount: operatorAdjustmentToManualDiscount(operatorAdjustment),
    };
  }
  if (needsSync()) await syncConstantsFromDB(db);
  pricingEngineInput = await require('../pricing-engine/trusted-catalog-pricing')
    .withTrustedCatalogPricing(pricingEngineInput, { database: db });
  const estimate = generateEstimate(pricingEngineInput);
  const returningWaiver = await applyAgentReturningSetupWaiver(estimate, {
    accountPricing, operatorAdjustment, address: input.address,
  });

  const summary = estimate?.summary || {};
  const monthlyTotal = Number(summary.recurringMonthlyAfterDiscount || 0);
  const annualTotal = Number(summary.recurringAnnualAfterDiscount || 0);
  // Specialty (german roach cleanout, flea, bed bug) and installation charges
  // are upfront money the engine reports outside summary.oneTimeTotal — a
  // standalone cleanout would otherwise read as a zero-price/manual scenario
  // and a mixed quote would underreport onetime_total. Mirrors deriveTotals.
  const oneTimeTotal = Number(summary.oneTimeTotal || 0)
    + Number(summary.specialtyTotal || 0)
    + Number(summary.installationTotal || 0);
  const waveguardTier = summary.waveGuardTier || estimate?.waveGuardTier || null;
  const waveguardSavings = Number(summary.waveGuardSavings || 0);

  if (!monthlyTotal && !oneTimeTotal) {
    return {
      error: 'Engine returned zero price — scenario likely outside engine scope',
      engine_input: engineInput,
      raw_summary: summary,
    };
  }

  const compactLines = (estimate.lineItems || []).map(compactAgentLine);
  const pricedLines = compactLines.filter((line) => line.annual != null || line.one_time != null);
  const verifiedMarginLines = pricedLines.filter((line) => line.collected_margin != null);
  const belowTargetLines = verifiedMarginLines.filter((line) => line.margin_floor_ok === false);

  // Capture the synced engine rate that generateEstimate actually priced with.
  const loadedLaborRate = readSyncedPricingLaborRate()
    ?? await resolveConfiguredLaborRate(db, { preferPricingConfig: true });

  return {
    engine_input: includeRawEngineResult ? withPestCurve(engineInput, estimate) : engineInput,
    monthly_total: Math.round(monthlyTotal * 100) / 100,
    annual_total: Math.round(annualTotal * 100) / 100,
    onetime_total: Math.round(oneTimeTotal * 100) / 100,
    waveguard_tier: waveguardTier,
    waveguard_savings: Math.round(waveguardSavings * 100) / 100,
    annual_before_discount: Number(summary.recurringAnnualBeforeDiscount || 0),
    year1_total: Number(summary.year1Total || 0),
    line_items: compactLines,
    customer_account: accountPricing.customerAccount,
    presentation: presentationForServices(services, estimate),
    ...(operatorAdjustment
      ? {
        operator_price_adjustment: describeOperatorAdjustment(operatorAdjustment, summary, {
          monthly: monthlyTotal,
          oneTime: oneTimeTotal,
        }),
      }
      : {}),
    margin_check: {
      loaded_labor_rate_per_hour: loadedLaborRate,
      target_collected_margin: 0.35,
      all_recurring_lines_at_or_above_target: compactLines
        .filter((line) => line.annual != null && line.collected_margin != null)
        .every((line) => line.margin_floor_ok),
      all_priced_lines_verified_and_at_or_above_target:
        pricedLines.length > 0 && verifiedMarginLines.length === pricedLines.length && belowTargetLines.length === 0,
      verified_line_count: verifiedMarginLines.length,
      unverified_line_count: pricedLines.length - verifiedMarginLines.length,
      below_target_services: belowTargetLines.map((line) => line.service),
    },
    full_summary: summary,
    ...optionalReturningWaiverField(returningWaiver),
    ...(includeRawEngineResult ? { raw_engine_result: estimate, verified_active_plan_member: accountPricing.isActivePlanMember === true } : {}),
  };
}

async function readPricingConfig({ config_key, category }) {
  let q = db('pricing_config').select('config_key', 'name', 'category', 'data', 'description');
  if (config_key) q = q.where('config_key', config_key);
  if (category) q = q.where('category', category);
  const rows = await q.orderBy('sort_order', 'asc').limit(50);
  return { count: rows.length, configs: rows };
}

async function recentPricingChanges({ limit = 10, category }) {
  let q = db('pricing_changelog')
    .select('id', 'version_from', 'version_to', 'changed_at', 'changed_by', 'category', 'summary', 'rationale')
    .orderBy('changed_at', 'desc')
    .limit(Math.min(Number(limit) || 10, 25));
  if (category) q = q.where('category', category);
  const rows = await q;
  return { count: rows.length, changes: rows };
}

async function findSimilarEstimates({ monthly_total, service_interest, days = 90 }) {
  const since = new Date(Date.now() - Number(days) * 86400000).toISOString();
  let q = db('estimates')
    .select('id', 'customer_name', 'address', 'monthly_total', 'annual_total', 'service_interest', 'category', 'waveguard_tier', 'status', 'source', 'created_at')
    .where('created_at', '>=', since)
    .orderBy('created_at', 'desc')
    .limit(10);

  if (monthly_total) {
    const target = Number(monthly_total);
    const lo = target * 0.75;
    const hi = target * 1.25;
    q = q.whereBetween('monthly_total', [lo, hi]);
  }
  if (service_interest) {
    q = q.whereILike('service_interest', `%${service_interest}%`);
  }

  const rows = await q;
  return {
    count: rows.length,
    period_days: days,
    estimates: rows.map(r => ({
      id: r.id,
      customer: r.customer_name,
      address: r.address,
      monthly: r.monthly_total ? parseFloat(r.monthly_total) : null,
      annual: r.annual_total ? parseFloat(r.annual_total) : null,
      services: r.service_interest,
      category: r.category,
      tier: r.waveguard_tier,
      status: r.status,
      source: r.source,
      created_at: r.created_at,
    })),
  };
}

async function matchExistingCustomer({ phone, address, name }, readCustomerIds = []) {
  if (!phone && !address && !name) {
    return { error: 'Provide at least one of: phone, address, name' };
  }

  let q = db('customers')
    .select('id', 'first_name', 'last_name', 'phone', 'email', 'address_line1', 'city', 'zip', 'waveguard_tier')
    .limit(10);
  // Inside a customer-scoped task only the resolved customer may match: another
  // account's contact, service and spend context never reaches the model.
  if (readCustomerIds.length) q = q.whereIn('id', readCustomerIds);

  q = q.where(function () {
    if (phone) {
      const digits = String(phone).replace(/\D/g, '').slice(-10);
      if (digits) this.orWhere(db.raw("regexp_replace(phone, '\\D', '', 'g')"), 'LIKE', `%${digits}%`);
    }
    if (address) {
      this.orWhereILike('address_line1', `%${address}%`);
    }
    if (name) {
      this.orWhereILike('first_name', `%${name}%`).orWhereILike('last_name', `%${name}%`);
    }
  });

  const rows = await q;
  const accounts = await Promise.all(rows.map(async (row) => {
    try {
      return await loadCurrentServiceSpendContext(db, row.id);
    } catch {
      return { existingServiceKeys: [], currentServices: [], currentSpendPerVisitTotal: 0 };
    }
  }));
  return {
    count: rows.length,
    ambiguous: rows.length !== 1,
    pricing_authority: rows.length === 1 ? 'unambiguous_match' : 'none',
    matches: rows.map((r, index) => ({
      id: r.id,
      name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
      phone: r.phone,
      email: r.email,
      address: [r.address_line1, r.city, r.zip].filter(Boolean).join(', '),
      tier: r.waveguard_tier,
      existing_service_keys: accounts[index].existingServiceKeys,
      current_services: accounts[index].currentServices,
      current_spend_per_visit_total: accounts[index].currentSpendPerVisitTotal,
    })),
  };
}

async function getWaveGuardTiers() {
  const rows = await db('pricing_config')
    .where(function () {
      this.where('category', 'waveguard').orWhere('config_key', 'ILIKE', 'waveguard%');
    })
    .select('config_key', 'name', 'data', 'description')
    .orderBy('sort_order', 'asc');
  return { count: rows.length, tiers: rows };
}

async function getNeighborhoodGrassProfile({ postal_code: postalCode }) {
  const zip = String(postalCode || '').match(/\b\d{5}\b/)?.[0] || null;
  if (!zip) return { error: 'A five-digit postal_code is required' };

  const rows = await db('customers as c')
    .leftJoin('customer_turf_profiles as tp', function activeProfileJoin() {
      this.on('tp.customer_id', '=', 'c.id').andOnVal('tp.active', '=', true);
    })
    .where('c.zip', zip)
    .whereNull('c.deleted_at')
    .select('tp.grass_type', 'c.lawn_type')
    .limit(250);

  const counts = {};
  for (const row of rows) {
    const key = normalizeGrassType(row.grass_type) || normalizeGrassType(row.lawn_type);
    if (key && key !== 'unknown') counts[key] = (counts[key] || 0) + 1;
  }
  const distribution = Object.entries(counts)
    .map(([grass, count]) => ({ grass, label: grassTypeLabel(grass), count }))
    .sort((a, b) => b.count - a.count);
  const knownSamples = distribution.reduce((sum, row) => sum + row.count, 0);
  const dominantShare = knownSamples ? (distribution[0]?.count || 0) / knownSamples : 0;
  const confidence = knownSamples >= 20 && dominantShare >= 0.75
    ? 'strong_prior'
    : knownSamples >= 8 && dominantShare >= 0.6
      ? 'moderate_prior'
      : 'weak_prior';

  return {
    postal_code: zip,
    sample_size: rows.length,
    known_grass_samples: knownSamples,
    distribution: distribution.map((row) => ({
      ...row,
      share: knownSamples ? Math.round((row.count / knownSamples) * 1000) / 1000 : 0,
    })),
    typical_grass: distribution[0]?.grass || null,
    confidence,
    warning: 'Neighborhood aggregate only. Verify this property from a close turf photo, a verified profile, or the operator before pricing lawn care.',
  };
}

async function createPendingEstimate(input) {
  const {
    leadId, customerName, customerPhone, customerEmail, address,
    engineInputs, engineResult: claimedResult, sqftSource, reasoning, assumptions = [], uncertainty = [],
  } = input;

  if (!customerName || !address || !engineInputs || typeof engineInputs !== 'object') {
    return { error: 'Missing required fields: customerName, address, engineInputs' };
  }
  const adjustmentCheck = validateOperatorPriceAdjustment(input.operatorPriceAdjustment);
  if (adjustmentCheck.error) return { error: adjustmentCheck.error };
  const operatorAdjustment = adjustmentCheck.adjustment;
  // Nested placement would be PROMOTED to a real adjustment by the reprice
  // spread below while persistence records none — the customer link would
  // then recompute without the discount/waiver the confirmed draft used
  // (codex P2 on #2947). Reject it outright.
  if (engineInputs.operatorPriceAdjustment !== undefined) {
    return { error: 'operatorPriceAdjustment must be its own parameter, never a key inside engineInputs. Move it to the top level and retry.' };
  }

  // Bind the draft identity to the selected lead. leadId selects another
  // account's services and membership tier for pricing, so the contact this
  // draft is stored (and later sent) under must come from that SAME lead —
  // a stale/mismatched leadId must not apply one customer's membership
  // pricing to another customer's draft. The shared anchor rejects
  // phone/email mismatches and makes the lead the recipient authority.
  let contact = { customerName, customerPhone, customerEmail };
  let leadAddressMismatch = false;
  let pricedLeadCustomerId = null;
  if (leadId) {
    const leadResult = await loadAgentEstimateLead(leadId);
    if (leadResult.error) return leadResult;
    pricedLeadCustomerId = leadResult.lead.customer_id || null;
    const anchored = anchorAgentEstimateContact({ customerName, customerPhone, customerEmail, address }, leadResult.lead);
    if (anchored.error) return anchored;
    contact = {
      customerName: anchored.input.customerName,
      customerPhone: anchored.input.customerPhone,
      customerEmail: anchored.input.customerEmail,
    };
    leadAddressMismatch = anchored.input.contactVerification?.addressMismatch === true;
  }

  // SERVER REPRICE (estimator audit P1-8): never persist model-claimed
  // dollars. The exact compute_estimate pipeline re-runs here — forbidden
  // pricing-input guard, bounds validation, account-context reload from
  // leadId (an EXISTING customer's services/tier must reprice at the
  // combined account context, or expansion drafts overcharge), duplicate
  // -service block, generateEstimate — and ITS totals are what get written.
  const priced = await computeEstimate({
    ...engineInputs,
    leadId,
    address,
    // The reprice must run with the SAME operator adjustment the totals were
    // quoted with, or the cents-exact cross-check below refuses the write.
    ...(operatorAdjustment ? { operatorPriceAdjustment: operatorAdjustment } : {}),
  }, { includeRawEngineResult: true });
  if (priced.error) {
    return {
      error: `Draft not written — server reprice failed: ${priced.error}`,
      ...(priced.customer_account ? { customer_account: priced.customer_account } : {}),
    };
  }

  // A line the engine could not price must not ride in as $0 — the customer
  // page would show/charge a total that silently omits it. Manual quote lane.
  const unpricedLines = (Array.isArray(priced.line_items) ? priced.line_items : [])
    .filter((line) => line.annual == null && line.one_time == null);
  if (unpricedLines.length) {
    return {
      error: `Draft not written — the engine returned no price for: ${unpricedLines.map((line) => line.service).join(', ')}. These need manual quoting.`,
    };
  }

  const monthly = Number(priced.monthly_total || 0);
  const annual = Number(priced.annual_total || 0) || monthly * 12;
  const onetime = Number(priced.onetime_total || 0);
  const tier = priced.waveguard_tier || null;

  // Cross-check EVERY claimed total against the server reprice, to the cent.
  // A mismatch means stale/forged numbers OR a compute_estimate run with
  // different account context (e.g. leadId omitted here after computing with
  // it) — either way the operator conversation showed a price this draft
  // would not hold, so refuse rather than silently write a different one.
  // compute_estimate returns snake_case totals; accept either spelling so
  // "pass the returned totals unchanged" works verbatim.
  const claimedMonthly = Number(claimedResult?.monthlyTotal ?? claimedResult?.monthly_total);
  const claimedAnnual = Number(claimedResult?.annualTotal ?? claimedResult?.annual_total);
  const claimedOneTime = Number(claimedResult?.oneTimeTotal ?? claimedResult?.onetime_total ?? 0);
  if (![claimedMonthly, claimedAnnual, claimedOneTime].every(Number.isFinite)) {
    return { error: 'engineResult monthly/annual/one-time totals must be the exact numbers returned by compute_estimate' };
  }
  // Compare against the values that actually PERSIST (annual includes the
  // monthly*12 fallback) — comparing to priced.annual_total alone would let a
  // claimed 0 pass while the row silently stores the fallback amount.
  const cents = (value) => Math.round(Number(value || 0) * 100);
  if (cents(claimedMonthly) !== cents(monthly)
    || cents(claimedAnnual) !== cents(annual)
    || cents(claimedOneTime) !== cents(onetime)) {
    return {
      error: `Draft not written — your engineResult ($${claimedMonthly}/mo, $${claimedAnnual}/yr, $${claimedOneTime} one-time) does not match the server reprice ($${monthly}/mo, $${annual}/yr, $${onetime} one-time). Re-run compute_estimate with the SAME leadId you pass here and use its returned totals unchanged.`,
    };
  }

  // Persist the pricing context the reprice actually used (mirrors
  // create_agent_estimate_draft). Without it the public page replays
  // generateEstimate from the identity-free engineInputs and re-derives
  // membership only from estimate_data.priorQualifyingServices — an
  // expansion draft would display/accept standalone totals that differ from
  // the server-verified row.
  const account = priced.customer_account || {};
  const priorQualifyingServices = account.recognized
    ? [...new Set((account.existing_service_keys || []).filter(Boolean))]
    : [];
  const recognizedCustomerId = account.recognized ? (account.customer_id || null) : null;
  let membershipSnapshot = null;
  if (recognizedCustomerId) {
    try {
      membershipSnapshot = await computeMembershipContext(db, {
        customerId: recognizedCustomerId,
        estData: {
          lineItems: priced.raw_engine_result?.lineItems || [],
          recurring: {
            annualBeforeDiscount: Number(priced.full_summary?.recurringAnnualBeforeDiscount || 0),
            annualAfterDiscount: Number(priced.full_summary?.recurringAnnualAfterDiscount || 0),
          },
        },
      });
    } catch (err) {
      membershipSnapshot = null;
    }
    // A proven member persisted without their snapshot would show/charge
    // new-customer terms ($99 setup + annual prepay) after a transient
    // lookup failure — refuse instead (same posture as the agent-draft
    // confirmed write).
    if (!membershipSnapshot && priorQualifyingServices.length) {
      return { error: 'Existing-member account context could not be loaded. Retry shortly — the draft was not written.' };
    }
  }

  // Same token shape as POST /api/admin/estimates: 16 random bytes hex.
  // Old `name-slug-${4 bytes}` format was guessable.
  const crypto = require('crypto');
  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = endOfETDayAfterDays(new Date(), 7);

  const serviceInterest = priced.engine_input?.services
    ? Object.keys(priced.engine_input.services)
        .map(s => s.charAt(0).toUpperCase() + s.slice(1))
        .join(' + ')
    : null;

  const estimateData = {
    // The server-validated engine input (bounded, forbidden keys rejected,
    // identity-free except for server-verified active membership without
    // qualifying keys) — the public replay reprices from this.
    engineInputs: storedAgentEngineInputs(priced.engine_input, {
      isActivePlanMember: priced.verified_active_plan_member === true,
      membershipSnapshot,
      priorQualifyingServices,
    }),
    // The SERVER-computed RAW engine result (never the model's claim), with
    // its priced line items — acceptance/conversion reads the recurring
    // lines from here (withSupplementedRecurringServices treats a present
    // engineResult as authoritative and skips replay), so a totals-only
    // object would convert with no services/schedule. Mirrors
    // create_agent_estimate_draft's persisted shape.
    engineResult: priced.raw_engine_result,
    agentDraft: true,
    noInCartRecurringPerk: true,
    ...(leadId ? { lead_id: leadId } : {}),
    // Operator-stated adjustment spec (and any returning-customer waiver) — the
    // public replay re-injects it as manualDiscount (extractEngineInputs), same
    // pattern as priorQualifyingServices; deliberately NOT inside engineInputs.
    ...optionalOperatorAdjustmentField(mergePersistedOperatorAdjustment(operatorAdjustment, priced.returning_setup_fee_waiver)),
    // The account context the reprice used: extractEngineInputs re-injects
    // priorQualifyingServices on every public recompute, and the membership
    // snapshot drives existing-customer treatment (waived setup fee, no
    // annual prepay) — so display/accept match the server-verified totals.
    ...(membershipSnapshot ? { membershipSnapshot } : {}),
    ...(priorQualifyingServices.length ? { priorQualifyingServices } : {}),
    // Operator review material. NEVER the notes column — notes is
    // customer-visible via the public /:token/data payload; this field is
    // surfaced only to the admin pipeline (EstimatesPageV2 review modal).
    agentDraftReview: {
      createdAt: new Date().toISOString(),
      sqftSource: sqftSource || null,
      reasoning: reasoning || null,
      assumptions: Array.isArray(assumptions) ? assumptions.filter(Boolean) : [],
      uncertainty: [
        ...(Array.isArray(uncertainty) ? uncertainty.filter(Boolean) : []),
        ...(leadAddressMismatch
          ? ['Quoted address does not match the selected lead’s address on file.']
          : []),
      ],
      marginCheck: priced.margin_check || null,
      pricingAuthority: 'SERVER',
      ...(priced.operator_price_adjustment
        ? { operatorPriceAdjustment: priced.operator_price_adjustment }
        : {}),
    },
  };

  const persist = async (trx) => {
    let insertContact = contact;
    if (leadId) {
      // Lock + reload the lead INSIDE the persistence transaction (both
      // paths — the phone advisory lock does not cover the lead row): the
      // lead can close, move, or change customer linkage between pricing and
      // this write, and two email-only calls would otherwise both insert
      // because neither observes the other's link.
      await trx('leads').where({ id: leadId }).forUpdate().select('id');
      const locked = await loadAgentEstimateLead(leadId, trx);
      if (locked.error) return locked;
      if (String(locked.lead.customer_id || '') !== String(pricedLeadCustomerId || '')) {
        return { error: 'The selected lead customer link changed after pricing. Refresh the lead and try again.' };
      }
      const reanchored = anchorAgentEstimateContact({ customerName, customerPhone, customerEmail, address }, locked.lead);
      if (reanchored.error) return reanchored;
      // The advisory lock (or the decision to run without one) was keyed on
      // the pre-transaction phone — a changed phone means this sequence holds
      // no lock for the number the row would store.
      if (String(reanchored.input.customerPhone || '').replace(/\D/g, '')
        !== String(contact.customerPhone || '').replace(/\D/g, '')) {
        return { error: 'The selected lead phone changed after pricing. Refresh the lead and try again.' };
      }
      // A lead that NEWLY disagrees with the priced address moved properties
      // after pricing — the engine result belongs to the old property, so a
      // fresh reprice is required. A pre-existing mismatch already carries
      // its review-material warning and keeps the write.
      if (reanchored.input.contactVerification?.addressMismatch === true && !leadAddressMismatch) {
        return { error: 'The selected lead address changed after pricing. Refresh the lead and try again.' };
      }
      insertContact = {
        customerName: reanchored.input.customerName,
        customerPhone: reanchored.input.customerPhone,
        customerEmail: reanchored.input.customerEmail,
      };
      if (locked.lead.estimate_id) {
        const existing = await trx('estimates').where({ id: locked.lead.estimate_id }).first();
        if (existing && !existing.archived_at) {
          return { error: 'This lead is already linked to an active estimate; it was not overwritten.' };
        }
      }
    }

    const duplicateBlock = await blockIfAutomatedEstimateDuplicate(insertContact.customerPhone, { database: trx });
    if (duplicateBlock) return { duplicateBlock };

    const [estimate] = await trx('estimates').insert({
      estimate_data: JSON.stringify(estimateData),
      address,
      customer_name: insertContact.customerName,
      customer_phone: insertContact.customerPhone || null,
      customer_email: insertContact.customerEmail || null,
      // ONLY the recognition this reprice actually priced with — mirrors
      // create_agent_estimate_draft (a lead.customer_id fallback could adopt
      // an account the quote never accounted for).
      customer_id: recognizedCustomerId,
      monthly_total: monthly,
      annual_total: annual,
      onetime_total: onetime,
      // Priced by the server reprice (generateEstimate) — the explicit
      // SERVER stamp the send gate requires (pre-push codex P1 on #3750).
      pricing_authority: 'SERVER',
      waveguard_tier: tier,
      token,
      expires_at: expiresAt,
      // Reasoning/assumptions live in estimate_data.agentDraftReview — the
      // notes COLUMN is customer-visible via the public endpoint.
      notes: null,
      status: 'draft',
      source: 'ai_agent',
      service_interest: serviceInterest,
      category: 'RESIDENTIAL',
    }).returning(['id', 'token']);

    // Link atomically with the insert so a concurrent serialized call
    // observes the link and refuses instead of double-drafting.
    if (leadId) {
      await trx('leads').where({ id: leadId }).update({ estimate_id: estimate.id });
    }

    return { estimate };
  };

  // withAutomatedEstimatePhoneLock runs the callback WITHOUT a transaction or
  // advisory lock when there is no 10-digit phone key. The lead is now the
  // recipient authority, so a phone-less lead must still serialize the
  // duplicate-check-then-insert: open our own transaction — persist() takes
  // the lead row lock as the duplicate key (mirrors the agent-draft writer).
  // A walk-in with neither phone nor lead at least keeps the transaction wrap.
  const phoneDigits = String(contact.customerPhone || '').replace(/\D/g, '');
  const creationResult = phoneDigits.length >= 10
    ? await withAutomatedEstimatePhoneLock(contact.customerPhone, persist)
    : await db.transaction(persist);

  // In-transaction lead revalidation can refuse (closed lead, changed
  // linkage/phone, existing active estimate link) — surface that verbatim.
  if (creationResult.error) return creationResult;

  if (creationResult.duplicateBlock) {
    const { duplicateBlock } = creationResult;
    logger.info(`[intelligence-bar:estimates] Agent draft blocked by duplicate estimate ${duplicateBlock.existingEstimateId}`);
    return {
      success: false,
      blocked: true,
      reason: duplicateBlock.reason,
      existing_estimate_id: duplicateBlock.existingEstimateId,
      existing_status: duplicateBlock.existingStatus,
      existing_source: duplicateBlock.existingSource,
      note_for_admin: duplicateBlock.message,
    };
  }

  const { estimate } = creationResult;

  // ID-only (AGENTS.md PII-in-logs): the customer's full name stays out of
  // the log stream; the draft row itself carries the identity.
  logger.info(`[intelligence-bar:estimates] Agent created draft ${estimate.id}`);

  const customerViewUrl = await shortenOrPassthrough(
    `https://portal.wavespestcontrol.com/estimate/${estimate.token}`,
    { kind: 'estimate', entityType: 'estimates', entityId: estimate.id }
  );

  return {
    success: true,
    estimate_id: estimate.id,
    token: estimate.token,
    admin_url: `https://portal.wavespestcontrol.com/admin/estimates`,
    customer_view_url: customerViewUrl,
    // Staff preview link — bare /estimate/<token> serves the legacy
    // server-HTML renderer while the row is still a draft; ?adminPreview=1
    // routes staff to the real React page. Kept separate from
    // customer_view_url, which doubles as the customer's link after send.
    admin_preview_url: `https://portal.wavespestcontrol.com/estimate/${estimate.token}?adminPreview=1`,
    monthly_total: monthly,
    annual_total: annual,
    onetime_total: onetime,
    pricing_authority: 'SERVER',
    note_for_admin: 'Draft created with server-verified pricing. Open admin/estimates → the AI Draft badge to review the reasoning before sending. To preview it yourself, use admin_preview_url (the customer link shows the draft in the old layout).',
  };
}

function parseStoredJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function titleWaveGuardTier(value) {
  const labels = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold', platinum: 'Platinum' };
  return labels[String(value || '').toLowerCase()] || null;
}

function compactAgentLine(line) {
  // When an operator adjustment touched this line the engine stamps
  // manualFinalAnnual/manualFinalMargin as the post-manual-discount truth;
  // annualAfterDiscount still holds the pre-manual (WaveGuard-only) anchor,
  // so grading it would overstate annual and collected margin on every
  // operator-discounted quote.
  const manualFinalAnnual = Number(line.manualFinalAnnual);
  const hasManualFinalAnnual = Number.isFinite(manualFinalAnnual) && manualFinalAnnual >= 0;
  const annual = hasManualFinalAnnual
    ? manualFinalAnnual
    : Number(line.annualAfterDiscount ?? line.finalAnnual ?? line.annual ?? 0);
  // Same rule for the one-time slice: the engine stamps manualFinalOneTime
  // on discounted one-time/specialty lines (summary-level pooling leaves the
  // line's gross price untouched).
  const manualFinalOneTime = Number(line.manualFinalOneTime);
  const hasManualFinalOneTime = Number.isFinite(manualFinalOneTime) && manualFinalOneTime >= 0;
  const oneTime = hasManualFinalOneTime
    ? manualFinalOneTime
    : Number(line.priceAfterDiscount ?? line.price ?? line.total ?? 0);
  const priceBasis = annual > 0 ? annual : oneTime;
  // Recurring lawn lines expose their annual cost as costs.total; without it
  // the margin falls back to line.margin, which was computed from the PRE-
  // discount price and overstates the collected margin whenever the WaveGuard
  // margin-floor guard caps annualAfterDiscount.
  const rawCost = annual > 0
    ? (line.costs?.annualCost ?? line.annualCost ?? line.costs?.total)
    : (line.costs?.oneTimeCost ?? line.costs?.total ?? line.oneTimeCost ?? line.estimatedCost);
  const cost = Number(rawCost);
  const hasCostBasis = Number.isFinite(cost) && cost >= 0;
  const manualFinalMargin = Number(line.manualFinalMargin);
  const collectedMargin = Number.isFinite(manualFinalMargin)
    ? manualFinalMargin
    : (priceBasis > 0 && hasCostBasis
      ? Math.round(((priceBasis - cost) / priceBasis) * 1000) / 1000
      : (Number.isFinite(Number(line.finalMargin ?? line.margin))
        ? Number(line.finalMargin ?? line.margin)
        : null));
  // Recurring monthly is annual / 12 cent-rounded everywhere in the engine
  // (pricePestControl et al) — derive the manual-final monthly the same way
  // so a discounted line never shows the anchor monthly beside its
  // discounted annual.
  const monthly = hasManualFinalAnnual
    ? (annual > 0 ? Math.round((annual / 12) * 100) / 100 : 0)
    : Number(line.monthlyAfterDiscount ?? line.finalMonthly ?? line.monthly ?? 0);
  return {
    service: line.service || line.name || 'unknown',
    monthly: monthly || null,
    annual: annual || null,
    one_time: oneTime || null,
    estimated_cost: hasCostBasis ? cost : null,
    estimated_annual_cost: annual > 0 && hasCostBasis ? cost : null,
    collected_margin: collectedMargin,
    margin_floor_ok: collectedMargin == null ? null : collectedMargin >= 0.35,
    pricing_confidence: line.pricingConfidence || null,
    review_reasons: line.manualReviewReasons || [],
  };
}

async function computeAgentDraftPreview(input, accountPricing = accountPricingFromContext(), cleanoutTerms) {
  if (!input?.engineInputs || typeof input.engineInputs !== 'object' || Array.isArray(input.engineInputs)) {
    return { error: 'engineInputs must be the exact engine_input returned by compute_estimate' };
  }
  const forbiddenError = forbiddenPricingInputError(input.engineInputs);
  if (forbiddenError) return { error: forbiddenError };
  const validationError = validateAgentEngineInput(input.engineInputs);
  if (validationError) return { error: validationError };
  if (!input.leadId || !input.customerName || !input.address) {
    return { error: 'leadId, customerName, and address are required' };
  }
  if (!input.engineInputs.services || !Object.keys(input.engineInputs.services).length) {
    return { error: 'engineInputs.services must contain at least one service' };
  }

  const spendUnavailableError = serviceContextUnavailableError(accountPricing);
  if (spendUnavailableError) return { error: spendUnavailableError };
  const duplicateServices = duplicateCurrentServices(
    input.engineInputs.services,
    accountPricing.activeServices,
    input.address || null,
  );
  if (duplicateServices.length) {
    return { error: `The customer already has active ${duplicateServices.join(', ')} service. Quote only requested additions.` };
  }
  const adjustmentCheck = validateOperatorPriceAdjustment(input.operatorPriceAdjustment);
  if (adjustmentCheck.error) return { error: adjustmentCheck.error };
  const operatorAdjustment = adjustmentCheck.adjustment;

  if (needsSync()) await syncConstantsFromDB(db);
  await resolveAgentActivePlanMembership(accountPricing);
  let pricingEngineInputs = { ...buildAgentPricingInput(input.engineInputs, accountPricing), ...cleanoutTerms };
  // Transient — never merged into echoed/stored engineInputs (round-trip rule).
  if (operatorAdjustment) {
    pricingEngineInputs = {
      ...pricingEngineInputs,
      manualDiscount: operatorAdjustmentToManualDiscount(operatorAdjustment),
    };
  }
  pricingEngineInputs = await require('../pricing-engine/trusted-catalog-pricing')
    .withTrustedCatalogPricing(pricingEngineInputs, { database: db });
  const engineResult = generateEstimate(pricingEngineInputs);
  const returningWaiver = await applyAgentReturningSetupWaiver(engineResult, {
    accountPricing, operatorAdjustment, address: input.address,
  });
  const totals = deriveTotals(engineResult);
  if (!totals.monthly && !totals.annual && !totals.oneTime) {
    return { error: 'Pricing engine returned zero — keep this as a manual quote instead of drafting' };
  }

  const lines = (engineResult.lineItems || []).map(compactAgentLine);
  const emittedServiceKeys = new Set((engineResult.lineItems || []).map((line) => agentCoverageServiceKey(line?.service)));
  const missingRequestedServices = Object.keys(input.engineInputs.services || {}).filter((rawKey) => {
    const requestedKey = agentCoverageServiceKey(rawKey);
    if (emittedServiceKeys.has(requestedKey)) return false;
    return !(requestedKey === 'lawn_pest_knockdown' && emittedServiceKeys.has('one_time_lawn'));
  });
  if (missingRequestedServices.length) {
    return {
      error: `The pricing engine emitted no line for: ${missingRequestedServices.join(', ')}. Remove it or quote it manually.`,
    };
  }
  // The aggregate check above passes as long as ANY line priced, which would
  // let a mixed quote ship with an unpriced (quote-required/manual) service
  // still listed in service_interest and never charged. Every line must
  // carry a price or the whole draft is refused.
  const unpricedLines = lines.filter((line) => line.monthly == null && line.annual == null && line.one_time == null);
  if (unpricedLines.length) {
    return {
      error: `The engine returned no price for: ${unpricedLines.map((line) => line.service).join(', ')}. `
        + 'That service needs a manual quote — remove it from this draft or quote it manually.',
    };
  }
  const laneReasons = [];
  const serviceKeys = Object.keys(input.engineInputs.services || {});
  const propertyFacts = input.propertyFacts && typeof input.propertyFacts === 'object'
    ? input.propertyFacts
    : {};
  const propertyFactEntries = Object.entries(propertyFacts);
  const protocolReview = Array.isArray(input.protocolReview) ? input.protocolReview : [];
  const inventoryReview = Array.isArray(input.inventoryReview) ? input.inventoryReview : [];
  const authoritativeLawnTrack = pricedLawnTrack(input.engineInputs.services || {});
  const inventoryValidation = inventoryReview.length
    ? await validateInventoryReviewRows(inventoryReview, protocolReview, authoritativeLawnTrack)
    : { rows: [], reasons: [] };
  inventoryValidation.reasons.push(...inventoryProtocolCoverageReasons(
    protocolReview,
    inventoryValidation.rows,
    authoritativeLawnTrack,
  ));

  if (accountPricing.recognized) {
    laneReasons.push('existing-customer expansion: verify current services, spend, and added-service scope before sending');
  }

  if (!input.evidenceVerification || Number(input.evidenceVerification.verified || 0) <= 0) {
    laneReasons.push('source evidence did not contain a quote verified against the selected lead and declared source');
  }
  if (input.evidenceVerification?.unverified > 0) {
    laneReasons.push(`${input.evidenceVerification.unverified} evidence quote(s) could not be verified against the selected lead`);
  }
  // A fact counts as VERIFIED only when it carries a usable value, a source,
  // and an affirmative confidence — an empty `{ address: {} }` placeholder
  // must not satisfy the key-presence checks below and green a draft whose
  // price-driving measurements were never verified.
  const evidenceContext = accountPricing.evidenceContext || {};
  const propertyCredential = verifyPropertyFactCredential(
    input.propertyFactVerificationToken,
    input.address,
  );
  const numericValuesMatch = (left, right) => Number.isFinite(Number(left))
    && Number.isFinite(Number(right))
    && Math.abs(Number(left) - Number(right)) <= Math.max(1, Math.abs(Number(right)) * 0.01);
  const credentialGrounding = (key, fact) => {
    if (!propertyCredential) return null;
    if (/address/i.test(key)) {
      return sameStreetAddress(String(fact.value), propertyCredential.address)
        ? { source: 'property_lookup', confidence: 'high' }
        : null;
    }
    if (!Number.isFinite(Number(fact.value))) return null;
    const candidate = (propertyCredential.facts || []).find((row) => (
      factNamesCompatible(key, row.key) && numericValuesMatch(fact.value, row.value)
    ));
    return candidate ? {
      source: candidate.source || 'property_lookup',
      confidence: candidate.confidence || 'high',
    } : null;
  };
  const structuredFacts = [
    ...collectNumericFacts(evidenceContext?.quote_form?.extracted_data, ['quote_form_extraction'])
      .map((fact) => ({ ...fact, source: 'quote_form_extraction', confidence: 'low' })),
    ...(evidenceContext?.calls || []).flatMap((call) => (
      collectNumericFacts(call?.extraction, ['call_extraction'])
        .map((fact) => ({ ...fact, source: 'call_extraction', confidence: 'low' }))
    )),
  ].filter((fact) => isMeasurementFactName(fact.key));
  if (sameStreetAddress(evidenceContext?.customer_profile?.address, input.address)) {
    structuredFacts.push(...collectNumericFacts(evidenceContext.customer_profile, ['customer_profile'])
      .filter((fact) => isMeasurementFactName(fact.key))
      .map((fact) => ({ ...fact, source: 'customer_profile', confidence: 'high' })));
  }
  const structuredEvidenceGrounding = (key, fact) => {
    if (!Number.isFinite(Number(fact.value))) return null;
    const candidate = structuredFacts.find((row) => factNamesCompatible(key, row.key)
      && numericValuesMatch(fact.value, row.value));
    return candidate ? { source: candidate.source, confidence: candidate.confidence } : null;
  };
  const semanticPatternForFact = (key) => {
    const familyPatterns = {
      building_slab: /building.{0,20}slab|slab.{0,20}building/i,
      bed_area: /bed.{0,20}(area|square|sq\s*ft|sqft)|treatable.{0,20}bed/i,
      attic: /attic/i,
      footprint: /footprint/i,
      slab: /slab/i,
      turf: /lawn|turf/i,
      lot: /lot|outdoor/i,
      structure: /\b(?:home|house|building|residence)\b|living\s+area/i,
      stories: /stor(y|ies)|floor/i,
      bedrooms: /bedroom/i,
      units: /unit|apartment/i,
      palms: /palm/i,
      perimeter: /perimeter|linear/i,
      year_built: /year.{0,12}built|built.{0,12}(?:in|year)|construction.{0,12}year/i,
      impervious: /impervious|hardscape|non[-\s]?turf/i,
      pool_cage: /pool.{0,12}(?:cage|enclosure)|(?:cage|enclosure).{0,12}pool/i,
      pool: /\bpool\b(?!\s*(?:cage|enclosure))/i,
    };
    const family = factFamily(key);
    if (familyPatterns[family]) return familyPatterns[family];
    if (/year.*built|built.*year/i.test(key)) return familyPatterns.year_built;
    if (/impervious/i.test(key)) return familyPatterns.impervious;
    if (/pool.*cage|cage.*pool/i.test(key)) return familyPatterns.pool_cage;
    if (/pool/i.test(key)) return familyPatterns.pool;
    if (/commercial.*(?:subtype|risk)|(?:subtype|risk).*commercial/i.test(key)) return /commercial|property|risk|occupancy|business/i;
    if (/property.*type|iscommercial/i.test(key)) return /property|commercial|residential|home|business/i;
    const optionName = String(key || '').split('.').pop().replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    if (/track|grass type|turf type/i.test(optionName)) return /lawn|turf|grass|track/i;
    if (/method/i.test(optionName)) return /method|treatment|bed\s*bugs?|heat|chemical/i;
    if (/severity/i.test(optionName)) return /severity|infestation|activity|pressure|bed\s*bugs?|roach/i;
    if (/urgency/i.test(optionName)) return /urgency|urgent|emergency|routine|soon|service/i;
    if (/height/i.test(optionName)) return /height|ground|eave|roof|ladder|nest/i;
    if (/frequency|cadence|lawn freq/i.test(optionName)) return /frequency|cadence|visits?|applications?|monthly|quarterly|bimonthly/i;
    if (/tier|program/i.test(optionName)) return /tier|program|plan|service|lawn|mosquito/i;
    if (/after hours/i.test(optionName)) return /after\s*hours|evening|weekend|emergency/i;
    if (/roach type/i.test(optionName)) return /roach|cockroach|german/i;
    if (/species/i.test(optionName)) return /species|wasp|bee|hornet|yellow\s*jacket/i;
    if (/access/i.test(optionName)) return /access|accessible|difficult|easy/i;
    if (/removal|aggressive|confined/i.test(optionName)) return /removal|aggressive|confined|void|nest/i;
    if (/product|chemical/i.test(optionName)) return /product|chemical|termiticide|termidor|treatment/i;
    if (/roof type/i.test(optionName)) return /roof/i;
    if (/construction type/i.test(optionName)) return /construction|building|structure/i;
    const meaningfulToken = optionName
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[^a-z0-9]+/i)
      .find((token) => token.length >= 4 && !/^(count|area|size|feet|sqft|services)$/i.test(token));
    return meaningfulToken ? new RegExp(meaningfulToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  };
  const verifiedQuoteGrounding = (key, fact) => {
    const semanticPattern = semanticPatternForFact(key);
    if (!semanticPattern) return null;
    const matchedRow = (Array.isArray(input.evidence) ? input.evidence : []).find((row) => {
      const quote = String(row?.quote || '');
      let groundedValue = false;
      if (typeof fact.value === 'boolean') {
        const semanticMatches = [...quote.matchAll(globalPattern(semanticPattern))];
        groundedValue = semanticMatches.some((semanticMatch) => (
          fact.value !== quoteMatchIsNegated(
            quote,
            Number(semanticMatch.index),
            semanticMatch[0].length,
          )
        ));
      } else if (Number.isFinite(Number(fact.value))) {
        const quoteValues = [...quote.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)];
        // Negation binds per numeric span, mirroring the nearest-label
        // binding: "not 2,000 square feet" rejects only that expression, so
        // an explicitly denied measurement can never verify the fact while
        // other affirmative numbers in the same quote still can.
        groundedValue = quoteValues.some((match) => (
          numericValuesMatch(match[0].replace(/,/g, ''), fact.value)
          && !quoteMatchIsNegated(quote, Number(match.index), match[0].length)
          && quoteNumberMatchesFact(quote, match, key, semanticPattern)
        ));
      } else {
        groundedValue = quoteCategoricalMatchesFact(quote, fact.value, semanticPattern);
      }
      if (!groundedValue) return false;
      return verifyAgentEvidenceQuotes([row], evidenceContext).verified === 1;
    });
    if (!matchedRow) return null;
    const sourceKey = evidenceSourceKey(matchedRow.source);
    let confidence = ['call_extraction', 'quote_form_extraction', 'transcript_summary'].includes(sourceKey) ? 'low' : 'high';
    if (sourceKey === 'quote_form') {
      const needle = normalizeEvidenceText(matchedRow.quote);
      const freeText = normalizeEvidenceText((evidenceContext?.quote_form?.message_fields || [])
        .map((row) => row.text).filter(Boolean).join(' '));
      if (!needle || !freeText.includes(needle)) confidence = 'low';
    }
    return {
      source: confidence === 'high' ? 'operator_confirmation' : sourceKey,
      confidence,
      evidenceSource: String(matchedRow.source || ''),
    };
  };
  const serverEvidenceGrounding = (key, fact) => {
    const credential = credentialGrounding(key, fact);
    if (credential) return credential;
    if (/address/i.test(key)) {
      if (evidenceContext?.lead?.address
        && sameStreetAddress(String(fact.value), evidenceContext.lead.address)) {
        return { source: 'lead', confidence: 'high' };
      }
      if (evidenceContext?.customer_profile?.address
        && sameStreetAddress(String(fact.value), evidenceContext.customer_profile.address)) {
        return { source: 'customer_profile', confidence: 'high' };
      }
      return null;
    }
    return verifiedQuoteGrounding(key, fact) || structuredEvidenceGrounding(key, fact);
  };
  const groundingByKey = new Map(propertyFactEntries.map(([key, fact]) => [
    key,
    serverEvidenceGrounding(key, fact),
  ]));
  const isVerifiedFact = (key, fact) => {
    if (!fact || typeof fact !== 'object') return false;
    const hasValue = fact.value !== undefined && fact.value !== null && String(fact.value).trim() !== '';
    const claimedConfidence = String(fact.confidence || '').trim().toLowerCase();
    const grounding = groundingByKey.get(key);
    const verifiedConfidence = String(grounding?.confidence || '').toLowerCase();
    return hasValue && !!fact.source && !!claimedConfidence
      && !['low', 'weak', 'unknown', 'unverified'].includes(claimedConfidence)
      && !!grounding
      && !['low', 'weak', 'unknown', 'unverified'].includes(verifiedConfidence);
  };
  const verifiedPropertyFacts = Object.fromEntries(propertyFactEntries.map(([key, fact]) => {
    const grounding = groundingByKey.get(key);
    return [key, {
      ...fact,
      claimedSource: fact?.source || null,
      claimedConfidence: fact?.confidence || null,
      source: grounding?.source || null,
      confidence: grounding?.confidence || 'unverified',
      ...(grounding?.evidenceSource ? { evidenceSource: grounding.evidenceSource } : {}),
    }];
  }));
  const getPath = (object, path) => path.split('.').reduce((value, part) => value?.[part], object);
  const normalizedMeasurementName = (value) => String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
  const numericEngineMeasurements = [];
  const collectNumericEngineMeasurements = (value, path = []) => {
    if (!value || typeof value !== 'object') return;
    for (const [name, nested] of Object.entries(value)) {
      const nextPath = [...path, name];
      if (nested && typeof nested === 'object') {
        collectNumericEngineMeasurements(nested, nextPath);
      } else if (Number.isFinite(Number(nested))
        && (path[0] === 'services'
          || /(?:sqft|sq_ft|sf|area|count|bedrooms?|rooms?|units?|linear|perimeter|feet|lf)$/i.test(name))) {
        numericEngineMeasurements.push({ path: nextPath.join('.'), name, value: Number(nested) });
      }
    }
  };
  collectNumericEngineMeasurements(input.engineInputs);
  const factMatchesPricingInput = (key, fact) => {
    if (!isVerifiedFact(key, fact)) return false;
    if (/address/i.test(key)) return sameStreetAddress(String(fact.value), input.address);
    let candidateKeys = [];
    if (/building.*slab|slab.*building/i.test(key)) candidateKeys = ['buildingSlabSqFt'];
    else if (/attic/i.test(key)) candidateKeys = ['atticSqFt'];
    else if (/footprint/i.test(key)) candidateKeys = ['footprintSqFt'];
    else if (/bed.*area|treatable.*bed/i.test(key)) candidateKeys = ['estimatedBedAreaSf'];
    else if (/slab/i.test(key)) candidateKeys = ['slabSqFt'];
    else if (/stor(y|ies)|floor.*count/i.test(key)) candidateKeys = ['stories'];
    else if (/palm/i.test(key)) candidateKeys = ['palmCount', 'services.palm.palmCount', 'services.palm.count'];
    else if (/bedroom/i.test(key)) candidateKeys = ['bedrooms', 'services.bedBug.bedrooms', 'services.bed_bug.bedrooms'];
    else if (/unit|apartment/i.test(key)) candidateKeys = ['unitCount', 'commercialUnitCount', 'services.pest.unitCount', 'services.lawn.unitCount'];
    else if (/lawn|turf|treatable/i.test(key)) {
      if (/estimated/i.test(key)) candidateKeys = ['estimatedTurfSf'];
      else if (/measured/i.test(key)) candidateKeys = ['measuredTurfSf'];
      else if (normalizeFactName(key) === 'lawnsqft') candidateKeys = ['lawnSqFt'];
      else candidateKeys = ['measuredTurfSf', 'lawnSqFt', 'estimatedTurfSf'];
    }
    else if (/building|home/i.test(key)) candidateKeys = ['buildingSqFt', 'homeSqFt'];
    else if (/lot|outdoor/i.test(key)) candidateKeys = ['lotSqFt'];
    else if (/perimeter|linear/i.test(key)) candidateKeys = ['perimeterLF'];
    if (!candidateKeys.length) {
      const factName = normalizedMeasurementName(String(key).split('.').pop());
      candidateKeys = numericEngineMeasurements
        .filter((measurement) => {
          const measurementName = normalizedMeasurementName(measurement.name);
          return measurementName === factName
            || (measurementName.length >= 5 && factName.includes(measurementName))
            || (factName.length >= 5 && measurementName.includes(factName));
        })
        .map((measurement) => measurement.path);
    }
    if (!candidateKeys.length) {
      return !(/count|sq\s*ft|sqft|\bsf\b|area|size|feet|\bft\b|linear/i.test(key)
        && Number.isFinite(Number(fact.value)));
    }
    const expected = candidateKeys.map((name) => Number(getPath(input.engineInputs, name)))
      .find((value) => Number.isFinite(value));
    const observed = Number(fact.value);
    return Number.isFinite(expected) && Number.isFinite(observed)
      && Math.abs(expected - observed) <= Math.max(1, expected * 0.01);
  };
  const verifiedFactKeys = propertyFactEntries
    .filter(([key, fact]) => factMatchesPricingInput(key, fact))
    .map(([key]) => key);
  const hasVerifiedMatchingFact = (pattern) => propertyFactEntries
    .some(([key, fact]) => pattern.test(key) && factMatchesPricingInput(key, fact));
  const valuesMatch = (observed, expected) => {
    if (typeof expected === 'boolean') return typeof observed === 'boolean' && observed === expected;
    if (typeof expected === 'string') return String(observed).trim().toLowerCase() === expected.trim().toLowerCase();
    return Number.isFinite(Number(observed))
      && Number.isFinite(Number(expected))
      && Math.abs(Number(expected) - Number(observed)) <= Math.max(1, Math.abs(Number(expected)) * 0.01);
  };
  const requirePricingFact = (active, pattern, label, expected = undefined) => {
    const hasMatch = expected === undefined
      ? hasVerifiedMatchingFact(pattern)
      : propertyFactEntries.some(([key, fact]) => pattern.test(key)
        && isVerifiedFact(key, fact) && valuesMatch(fact.value, expected));
    if (active && !hasMatch) {
      laneReasons.push(`${label} was used for pricing without a matching verified property fact`);
    }
  };
  const effectiveBuildingSqFt = Number.isFinite(Number(input.engineInputs.homeSqFt))
    ? input.engineInputs.homeSqFt
    : input.engineInputs.buildingSqFt;
  requirePricingFact(Number.isFinite(Number(effectiveBuildingSqFt)), /home|building.*(sq|area|size)/i, 'home/building square footage', effectiveBuildingSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.stories)), /stor(y|ies)|floor.*count/i, 'story count', input.engineInputs.stories);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.lotSqFt)), /lot|outdoor.*(sq|area|size)/i, 'lot square footage', input.engineInputs.lotSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.palmCount)), /palm.*count|treated.*palm/i, 'treated palm count', input.engineInputs.palmCount);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.perimeterLF)), /perimeter|linear/i, 'perimeter length', input.engineInputs.perimeterLF);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.atticSqFt)), /attic.*(sq|area|size)/i, 'attic square footage', input.engineInputs.atticSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.slabSqFt)), /slab.*(sq|area|size)/i, 'slab square footage', input.engineInputs.slabSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.buildingSlabSqFt)), /building.*slab|slab.*building/i, 'building slab square footage', input.engineInputs.buildingSlabSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.footprintSqFt)), /footprint.*(sq|area|size)/i, 'building footprint', input.engineInputs.footprintSqFt);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.estimatedBedAreaSf)), /bed.*area|treatable.*bed/i, 'treated bed area', input.engineInputs.estimatedBedAreaSf);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.imperviousSurfacePercent)), /impervious|hardscape|non[-\s]?turf/i, 'impervious surface percent', input.engineInputs.imperviousSurfacePercent);
  requirePricingFact(Number.isFinite(Number(input.engineInputs.yearBuilt)), /year.*built|built.*year|construction.*year/i, 'year built', input.engineInputs.yearBuilt);
  requirePricingFact(Object.prototype.hasOwnProperty.call(input.engineInputs, 'pool'), /^(?:has)?pool$|pool(?!.*cage)/i, 'pool presence', input.engineInputs.pool);
  requirePricingFact(Object.prototype.hasOwnProperty.call(input.engineInputs, 'poolCage'), /pool.*cage|cage.*pool/i, 'pool cage presence', input.engineInputs.poolCage);
  const normalizedPropertyType = String(input.engineInputs.propertyType || '').trim().toLowerCase();
  requirePricingFact(!!normalizedPropertyType && !['single family', 'single_family', 'residential'].includes(normalizedPropertyType), /property.*type|residential|commercial/i, 'property type', input.engineInputs.propertyType);
  requirePricingFact(input.engineInputs.isCommercial === true, /is.*commercial|commercial.*property/i, 'commercial status', true);
  requirePricingFact(!!String(input.engineInputs.commercialSubtype || '').trim(), /commercial.*subtype|property.*type/i, 'commercial subtype', input.engineInputs.commercialSubtype);
  requirePricingFact(!!String(input.engineInputs.commercialRiskType || '').trim(), /commercial.*risk|risk.*type|occupancy.*risk/i, 'commercial risk type', input.engineInputs.commercialRiskType);
  const nestedMeasurements = [];
  const nestedCategories = [];
  const collectMeasurements = (value, path = []) => {
    if (!value || typeof value !== 'object') return;
    for (const [name, nested] of Object.entries(value)) {
      const nextPath = [...path, name];
      if (nested && typeof nested === 'object') collectMeasurements(nested, nextPath);
      else if (typeof nested !== 'boolean' && Number.isFinite(Number(nested))) {
        nestedMeasurements.push({ path: nextPath.join('.'), name, value: Number(nested) });
      } else if ((typeof nested === 'string' && nested.trim()) || typeof nested === 'boolean') {
        nestedCategories.push({ path: nextPath.join('.'), name, value: nested });
      }
    }
  };
  collectMeasurements(input.engineInputs.services, ['services']);
  for (const measurement of nestedMeasurements) {
    const tokens = measurement.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').trim();
    const pattern = new RegExp(tokens.split(/\s+/).filter(Boolean).map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*'), 'i');
    requirePricingFact(true, pattern, measurement.path, measurement.value);
  }
  for (const category of nestedCategories) {
    const tokens = category.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ').trim();
    const pattern = new RegExp(tokens.split(/\s+/).filter(Boolean).map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*'), 'i');
    requirePricingFact(true, pattern, category.path, category.value);
  }
  if (!propertyFactEntries.length) {
    laneReasons.push('property facts were not verified');
  }
  if (!verifiedFactKeys.some((key) => /address/i.test(key))) {
    laneReasons.push('service address was not recorded as a verified property fact');
  }
  if (input.contactVerification?.addressMismatch) {
    laneReasons.push('draft service address differs from the selected lead address');
  }
  for (const [key, fact] of propertyFactEntries) {
    if (!isVerifiedFact(key, fact)) {
      laneReasons.push(`${key} lacks a server-verified value, source, confidence, or evidence binding`);
    } else if (!factMatchesPricingInput(key, fact)) {
      laneReasons.push(`${key} does not match the price-driving estimate input`);
    }
    const confidence = String(fact?.confidence || '').toLowerCase();
    if (['low', 'weak', 'unknown', 'unverified'].includes(confidence)) {
      laneReasons.push(`${key} has ${confidence} confidence`);
    }
    if (fact?.conflict === true || (Array.isArray(fact?.conflicts) && fact.conflicts.length)) {
      laneReasons.push(`${key} has conflicting source values`);
    }
  }
  const hasLawnService = serviceKeys.some((key) => /lawn|turf/i.test(key));
  if (hasLawnService && !verifiedFactKeys.some((key) => (
    /(?:lawn|turf|treatable).*(?:sq|sf|area|size)|(?:sq|sf|area|size).*(?:lawn|turf|treatable)/i.test(key)
  ))) {
    laneReasons.push('treatable lawn area was not recorded as a verified property fact');
  }
  const isCommercial = input.engineInputs.isCommercial === true
    || String(input.engineInputs.propertyType || '').toLowerCase().includes('commercial');
  if (isCommercial && !verifiedFactKeys.some((key) => /commercial|building|unit/i.test(key))) {
    laneReasons.push('commercial treated building or unit area was not verified');
  }
  if (serviceKeys.some((key) => /mosquito/i.test(key))
    && !verifiedFactKeys.some((key) => /lot|outdoor|treatable|lawn|turf/i.test(key))) {
    laneReasons.push('mosquito treatable outdoor area was not verified');
  }
  if (serviceKeys.some((key) => /trench/i.test(key))
    && !verifiedFactKeys.some((key) => /perimeter|concrete|dirt|linear/i.test(key))) {
    laneReasons.push('trenching perimeter and concrete/dirt measurements were not verified');
  }
  if (serviceKeys.some((key) => /termite|bait/i.test(key))
    && !verifiedFactKeys.some((key) => /perimeter|footprint|building/i.test(key))) {
    laneReasons.push('termite footprint or perimeter measurement was not verified');
  }
  if (serviceKeys.some((key) => /palm/i.test(key))
    && !verifiedFactKeys.some((key) => /palm.*count|treated.*palm/i.test(key))) {
    laneReasons.push('treated palm count was not operator-confirmed');
  }
  if (!protocolReview.length) {
    laneReasons.push('complete protocols were not checked for the selected services');
  } else {
    const covered = new Set(protocolReview.map((row) => String(row?.serviceKey || '').toLowerCase()));
    for (const serviceKey of serviceKeys) {
      if (!covered.has(serviceKey.toLowerCase())) {
        laneReasons.push(`protocol review does not cover ${serviceKey}`);
      }
    }
    for (const row of protocolReview) {
      const protocol = getProtocol({
        service_type: row?.serviceKey,
        lawn_track: row?.lawnTrack,
      });
      const expectedProgram = normalizeProtocolKey(row?.serviceKey);
      const suppliedProgram = normalizeProtocolKey(row?.programKey);
      const reviewedLawnTrack = expectedProgram === 'lawn' ? normalizeLawnTrack(row?.lawnTrack) : null;
      const expectedVisitCount = Array.isArray(protocol?.protocol?.visits)
        ? protocol.protocol.visits.length
        : null;
      if (!protocol?.protocol) {
        laneReasons.push(`protocol review for ${row?.serviceKey || 'a selected service'} did not resolve to a server protocol`);
      } else if (!suppliedProgram || suppliedProgram !== expectedProgram) {
        laneReasons.push(`protocol review for ${row?.serviceKey || 'a selected service'} names the wrong program`);
      } else if (expectedProgram === 'lawn'
        && authoritativeLawnTrack
        && reviewedLawnTrack !== authoritativeLawnTrack) {
        laneReasons.push(`protocol review for ${row?.serviceKey || 'lawn'} uses ${reviewedLawnTrack || 'an invalid track'} instead of priced ${authoritativeLawnTrack}`);
      } else if (!Number.isFinite(Number(row?.visitCount))
        || Number(row.visitCount) <= 0
        || (expectedVisitCount != null && Number(row.visitCount) !== expectedVisitCount)) {
        laneReasons.push(`protocol review for ${row?.serviceKey || 'a selected service'} lacks program/cadence metadata`);
      }
    }
  }
  if (!inventoryReview.length) {
    laneReasons.push('protocol product inventory was not checked');
  } else {
    const covered = new Set(inventoryReview.map((row) => String(row?.serviceKey || '').toLowerCase()));
    for (const serviceKey of serviceKeys) {
      if (!covered.has(serviceKey.toLowerCase())) {
        laneReasons.push(`inventory review does not cover ${serviceKey}`);
      }
    }
  }
  for (const text of input.assumptions || []) laneReasons.push(`assumption: ${text}`);
  for (const text of input.uncertainty || []) laneReasons.push(`open question: ${text}`);
  laneReasons.push(...inventoryValidation.reasons);
  // Pricing/margin failures are collected separately and placed FIRST in the
  // stored/displayed list — a draft with 30+ evidence/protocol reasons must
  // not truncate "collected margin is below 35%" out of the operator-visible
  // approval summary.
  const pricingLaneReasons = [];
  for (const line of lines) {
    if (line.margin_floor_ok === false) pricingLaneReasons.push(`${line.service} collected margin is below 35%`);
    if (line.margin_floor_ok == null) pricingLaneReasons.push(`${line.service} collected margin could not be independently verified`);
    if (line.pricing_confidence && String(line.pricing_confidence).toLowerCase() !== 'high') {
      pricingLaneReasons.push(`${line.service} pricing confidence is ${line.pricing_confidence}`);
    }
    for (const reason of line.review_reasons || []) pricingLaneReasons.push(`${line.service}: ${reason}`);
  }
  for (const row of protocolReview) {
    if (row?.warning) laneReasons.push(`protocol: ${row.warning}`);
  }

  const operatorAdjustmentDisclosure = describeOperatorAdjustment(
    operatorAdjustment,
    engineResult?.summary || {},
    totals,
  );
  if (operatorAdjustmentDisclosure?.floor_breach) {
    // An authorized sub-floor price is a yellow-lane condition FIRST in the
    // list: the confirm card and the first send both make the operator face
    // the breach explicitly (the send path's acknowledgeEngineReview 409).
    pricingLaneReasons.unshift(
      `operator-authorized BELOW-FLOOR pricing: lawn floor breached by $${operatorAdjustmentDisclosure.floor_breach.below_floor_annual.toFixed(2)}/yr (${operatorAdjustmentDisclosure.requested.label})`,
    );
  }

  const allLaneReasons = [...new Set([...pricingLaneReasons, ...laneReasons])];
  // Capture the synced engine rate that generateEstimate actually priced with.
  const loadedLaborRate = readSyncedPricingLaborRate()
    ?? await resolveConfiguredLaborRate(db, { preferPricingConfig: true });
  return {
    preview: true,
    action: input.estimateId ? 'revise_agent_draft' : 'create_or_update_lead_agent_draft',
    totals,
    lines,
    lane: allLaneReasons.length ? 'yellow' : 'green',
    lane_reasons: allLaneReasons.slice(0, 30),
    loadedLaborRate,
    engineResult,
    // The raw engineResult never leaves the server (the unconfirmed return
    // strips it), so the fingerprint binds the persisted prices through this
    // digest — it must be attached here, where every stage's preview is built.
    engine_result_digest: agentEngineResultDigest(engineResult),
    propertyFacts: verifiedPropertyFacts,
    inventoryReview: inventoryValidation.rows,
    customer_account: accountPricing.customerAccount,
    presentation: presentationForServices(input.engineInputs.services, engineResult),
    operator_price_adjustment: operatorAdjustmentDisclosure,
    ...optionalReturningWaiverField(returningWaiver),
  };
}

function storedAgentEngineInputs(engineInputs, accountPricing) {
  const persistMember = (accountPricing.isActivePlanMember === true || accountPricing.membershipSnapshot?.isExistingCustomer === true)
    && !accountPricing.priorQualifyingServices.length;
  return persistMember && engineInputs && typeof engineInputs === 'object'
    ? { ...engineInputs, recurringCustomer: true }
    : engineInputs;
}

function agentEstimatePayload(input, preview, existingData = {}, accountPricing = accountPricingFromContext()) {
  const previousEngine = existingData.estimatorEngine || {};
  const priorRevisions = Array.isArray(previousEngine.revisions)
    ? previousEngine.revisions
    : [];
  const previousSnapshot = existingData.engineInputs ? {
    revised_at: new Date().toISOString(),
    engine_inputs: existingData.engineInputs,
    totals: existingData.engineResult ? deriveTotals(existingData.engineResult) : null,
    reasoning: previousEngine.reasoning || null,
  } : null;
  const revisions = previousSnapshot
    ? [...priorRevisions, previousSnapshot].slice(-5)
    : priorRevisions.slice(-5);
  const serviceKeys = Object.keys(input.engineInputs.services || {});
  const isCommercial = String(input.engineInputs.propertyType || '').toLowerCase() === 'commercial'
    || (preview.engineResult?.lineItems || []).some((line) => String(line.service || '').startsWith('commercial_'));

  // Persist the NORMALIZED adjustment spec (not the raw model input) — the
  // public replay re-injects it as manualDiscount, and it lives outside
  // engineInputs so revision round-trips never trip the forbidden-input wall.
  const persistedAdjustment = mergePersistedOperatorAdjustment(
    validateOperatorPriceAdjustment(input.operatorPriceAdjustment).adjustment || null,
    preview.returning_setup_fee_waiver,
  );

  // Same replay-stamp contract as the compact builder: unstamped saved pest
  // inputs read as legacy v1 on replay (codex #2966 r3 P1).
  const previewPestVersion = (preview.engineResult?.lineItems || [])
    .find((line) => line?.service === 'pest_control')?.pricingVersion || null;
  if (previewPestVersion && input.engineInputs?.services?.pest
    && typeof input.engineInputs.services.pest === 'object'
    && !input.engineInputs.services.pest.version) {
    input.engineInputs.services.pest.version = previewPestVersion;
  }

  return {
    data: {
      engineInputs: storedAgentEngineInputs(input.engineInputs, accountPricing),
      engineResult: preview.engineResult,
      agentDraft: true,
      noInCartRecurringPerk: true,
      lead_id: input.leadId,
      ...(accountPricing.membershipSnapshot ? { membershipSnapshot: accountPricing.membershipSnapshot } : {}),
      ...(accountPricing.priorQualifyingServices.length
        ? { priorQualifyingServices: accountPricing.priorQualifyingServices }
        : {}),
      ...optionalOperatorAdjustmentField(persistedAdjustment),
      estimatorEngine: {
        version: 3,
        origin: 'manual_agent',
        origins: ['lead', 'manual_agent'],
        lane: preview.lane,
        laneReasons: preview.lane_reasons,
        evidence: Array.isArray(input.evidence) ? input.evidence.slice(0, 30) : [],
        evidenceVerification: input.evidenceVerification || null,
        propertyFacts: preview.propertyFacts || {},
        contactVerification: input.contactVerification || null,
        protocolReview: Array.isArray(input.protocolReview) ? input.protocolReview.slice(0, 30) : [],
        inventoryReview: Array.isArray(preview.inventoryReview) ? preview.inventoryReview.slice(0, 50) : [],
        reasoning: String(input.reasoning || '').slice(0, 5000),
        assumptions: Array.isArray(input.assumptions) ? input.assumptions.slice(0, 30) : [],
        uncertainty: Array.isArray(input.uncertainty) ? input.uncertainty.slice(0, 30) : [],
        pricingAuthority: 'generateEstimate',
        loadedLaborRate: preview.loadedLaborRate,
        targetCollectedMargin: 0.35,
        existingCustomerExpansion: accountPricing.recognized,
        ...(preview.operator_price_adjustment
          ? { operatorPriceAdjustment: preview.operator_price_adjustment }
          : {}),
        presentationTemplate: preview.presentation?.template || 'manual_review',
        serviceTemplateKeys: preview.presentation?.serviceTemplateKeys || [],
        reactEstimatePage: preview.presentation?.reactPage || 'estimate_v2',
        presentationMode: preview.presentation?.mode || 'recurring',
        presentationSelectionAuthority: preview.presentation?.selectionAuthority || 'requested_services',
        revisions,
      },
    },
    fields: {
      // Every Agent Estimate row (fresh draft and agent-owned revision) is
      // priced by the server reprice — the explicit SERVER stamp the send gate
      // requires (pre-push codex P1 on #3750).
      pricing_authority: 'SERVER',
      address: input.address,
      customer_name: input.customerName,
      customer_phone: input.customerPhone || null,
      customer_email: input.customerEmail || null,
      monthly_total: preview.totals.monthly,
      annual_total: preview.totals.annual,
      onetime_total: preview.totals.oneTime,
      waveguard_tier: titleWaveGuardTier(preview.engineResult?.waveGuard?.tier),
      service_interest: serviceKeys.map((key) => key.replace(/([A-Z])/g, ' $1').trim())
        .map((key) => key.charAt(0).toUpperCase() + key.slice(1)).join(' + '),
      category: isCommercial ? 'COMMERCIAL' : 'RESIDENTIAL',
    },
  };
}

// Mirrors the client's open-lead statuses (LeadsTabs OPEN_FILTER_STATUSES).
// Agent Estimate is an open-lead workflow, and the check must hold at
// CONFIRMED-write time — the lead can be closed by another operator or an
// automation while a confirmation card is outstanding, so a render-time
// client check alone is not enough.
const OPEN_LEAD_STATUSES = new Set(['new', 'contacted', 'estimate_sent', 'estimate_viewed']);

async function loadAgentEstimateLead(leadId, database = db) {
  const lead = await database('leads').where({ id: leadId }).whereNull('deleted_at').first();
  if (!lead) return { error: 'Lead not found' };
  const status = String(lead.status || 'new').toLowerCase();
  if (!OPEN_LEAD_STATUSES.has(status)) {
    return { error: `This lead is ${status.replace(/_/g, ' ')} — Agent Estimate drafts open leads only. Reopen the lead before drafting.` };
  }
  return { lead };
}

function normalizeContactPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function addressIdentity(value) {
  const text = String(value || '').trim();
  return {
    streetNumber: text.match(/\b\d{1,7}\b/)?.[0] || null,
    zip: text.match(/\b\d{5}(?:-\d{4})?\b/)?.[0]?.slice(0, 5) || null,
    normalizedStreet: text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
  };
}

function anchorAgentEstimateContact(input, lead) {
  // Suppressed caller-ID sentinels and Waves-owned tracking/forwarding lines
  // are context-routing values, never customer recipients. Apply the same
  // shared external-number filter used by estimator context assembly.
  const leadPhone = firstExternalPhone(lead.phone);
  const inputPhone = firstExternalPhone(input.customerPhone);
  if (leadPhone && inputPhone && normalizeContactPhone(leadPhone) !== normalizeContactPhone(inputPhone)) {
    return { error: 'Draft phone does not match the selected lead. Refresh the lead evidence before drafting.' };
  }
  const leadEmail = String(lead.email || '').trim();
  const inputEmail = String(input.customerEmail || '').trim();
  if (leadEmail && inputEmail && leadEmail.toLowerCase() !== inputEmail.toLowerCase()) {
    return { error: 'Draft email does not match the selected lead. Refresh the lead evidence before drafting.' };
  }
  const leadName = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim();
  const leadAddress = [lead.address, lead.city, lead.zip].filter(Boolean).join(', ');
  const inputAddress = String(input.address || '').trim();
  const leadAddressIdentity = addressIdentity(leadAddress);
  const inputAddressIdentity = addressIdentity(input.address);
  // Compare the FULL normalized street line when the lead has one — a
  // number+ZIP-only identity lets "123 Main St" draft as "123 Oak St" without
  // the yellow-lane address flag. Number+ZIP stays as the fallback when the
  // lead carries no street line. A false positive only flags review; a false
  // negative persists a quote against the wrong property.
  const addressMismatch = !!(
    (lead.address && inputAddress && !sameStreetAddress(leadAddress, inputAddress))
    || (leadAddressIdentity.streetNumber && inputAddressIdentity.streetNumber
      && leadAddressIdentity.streetNumber !== inputAddressIdentity.streetNumber)
    || (leadAddressIdentity.zip && inputAddressIdentity.zip
      && leadAddressIdentity.zip !== inputAddressIdentity.zip)
  );
  return {
    input: {
      ...input,
      customerName: leadName || input.customerName,
      // The LEAD is the only recipient authority. When a lead field is blank
      // a model-supplied phone/email must NOT become the stored recipient —
      // the send path delivers the bearer estimate link to these columns, and
      // the confirmation card does not display them, so a hallucinated
      // contact would be undetectable until it was already sent.
      customerPhone: leadPhone || null,
      customerEmail: leadEmail || null,
      contactVerification: {
        addressMismatch,
        selectedLeadHasAddress: !!leadAddress,
      },
    },
  };
}

// Shared duplicate guard for BOTH Agent Estimate write paths. The phone
// helper alone returns only the newest open estimate, so this checks EVERY
// open estimate on the phone: a same-street open estimate blocks (pointing
// at that row), the different-property bypass applies only when every open
// estimate has a known, street-different address, and any unknown address
// keeps the conservative block.
async function agentEstimateDuplicateBlock(trx, phone, address, { excludeEstimateId = null } = {}) {
  let duplicateBlock = await blockIfAutomatedEstimateDuplicate(phone, { database: trx, excludeEstimateId });
  if (duplicateBlock?.existingEstimateId && address) {
    try {
      const phoneLast10 = String(phone || '').replace(/\D/g, '').slice(-10);
      let query = trx('estimates')
        .select('id', 'address')
        .whereRaw("right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
        .whereIn('status', OPEN_ESTIMATE_STATUSES)
        .whereNull('archived_at');
      if (excludeEstimateId) query = query.whereNot('id', excludeEstimateId);
      const openRows = await query;
      const sameProperty = openRows.find((row) => row.address && sameStreetAddress(row.address, address));
      if (sameProperty) {
        duplicateBlock = { ...duplicateBlock, existingEstimateId: sameProperty.id };
      } else if (openRows.length && openRows.every((row) => row.address)) {
        logger.info('[intelligence-bar:agent-estimate] duplicate guard bypassed — every open estimate on this phone is a different property');
        duplicateBlock = null;
      }
    } catch (dupErr) {
      logger.warn(`[intelligence-bar:agent-estimate] duplicate address compare failed (keeping block): ${dupErr.message}`);
    }
  }
  return duplicateBlock;
}

function duplicateBlockResult(duplicateBlock) {
  return {
    error: duplicateBlock.message || 'An automated estimate is already open for this phone number',
    blocked: true,
    existing_estimate_id: duplicateBlock.existingEstimateId,
  };
}

async function reviseOwnedAgentDraft(estimateId, input, preview, accountPricing = accountPricingFromContext()) {
  const phone = input.customerPhone || null;
  const revise = async (trx) => {
    // Lock the lead row and revalidate its open status INSIDE the revision
    // transaction — the pre-transaction check goes stale while context
    // loading, repricing, and membership queries run, and another operator
    // can close the lead in that window (mirrors persistNewAgentDraft).
    await trx('leads').where({ id: input.leadId }).forUpdate().select('id');
    const leadCheck = await loadAgentEstimateLead(input.leadId, trx);
    if (leadCheck.error) return leadCheck;
    if (accountPricing.leadCustomerIdKnown
      && String(leadCheck.lead.customer_id || '') !== String(accountPricing.leadCustomerId || '')) {
      return { error: 'The selected lead customer link changed after pricing. Refresh and rebuild the confirmation.' };
    }
    if (accountPricing.phoneDerivedMatch
      && normalizeContactPhone(leadCheck.lead.phone) !== accountPricing.phoneDerivedMatchPhone) {
      return { error: 'The selected lead phone changed after customer recognition. Refresh and rebuild the confirmation.' };
    }
    if (leadCheck.lead.estimate_id && String(leadCheck.lead.estimate_id) !== String(estimateId)) {
      return { error: 'The selected lead is now linked to a different estimate. Refresh before revising.' };
    }
    // Re-anchor recipients from the LOCKED lead row: a contact correction
    // that landed between the pre-transaction anchor and this lock must win,
    // or the draft persists (and later sends to) the stale phone/email.
    const reanchored = anchorAgentEstimateContact(input, leadCheck.lead);
    if (reanchored.error) return reanchored;
    const lockedInput = reanchored.input;
    // Same rule as persistNewAgentDraft: the advisory lock (or the decision
    // to run without one) was keyed on the pre-transaction phone, so if the
    // re-anchored phone differs, the duplicate recheck below would run
    // against a number this revision holds no lock for.
    if (String(lockedInput.customerPhone || '').replace(/\D/g, '')
      !== String(phone || '').replace(/\D/g, '')) {
      return { error: 'The selected lead phone changed after the confirmation card was built. Refresh and rebuild the confirmation.' };
    }
    // Same rule as persistNewAgentDraft: a lead address that agreed at
    // pricing time but disagrees under the lock means the property changed
    // after the preview — the revision would keep the old property's engine
    // result without a lane flag.
    if (reanchored.input.contactVerification?.addressMismatch
      && !input.contactVerification?.addressMismatch) {
      return { error: 'The selected lead address changed after the confirmation card was built. Refresh and rebuild the confirmation.' };
    }
    const estimate = await trx('estimates').where({ id: estimateId }).forUpdate().first();
    if (!estimate) return { error: 'Agent Estimate draft not found' };
    if (estimate.status !== 'draft' || estimate.source !== 'estimator_engine') {
      return { error: 'Only an unsent estimator_engine draft can be revised from Agent Estimate' };
    }
    // An archived draft is hidden and unsendable: a revision would save
    // into it unseen.
    if (estimate.archived_at) {
      return { error: 'This draft was archived and cannot be revised. Start a new Agent Estimate.' };
    }
    const currentData = parseStoredJson(estimate.estimate_data);
    if (currentData?.estimatorEngine?.origin !== 'manual_agent') {
      return { error: 'This draft was created by another estimator flow and will not be overwritten' };
    }
    if (currentData.lead_id && String(currentData.lead_id) !== String(input.leadId)) {
      return { error: 'This Agent Estimate draft belongs to a different lead and will not be overwritten' };
    }
    // A revision rewrites the stored address and recipient — recheck the
    // phone/property duplicate guard (excluding this row) so a correction to
    // another property can't leave two open estimates on the same
    // phone/street.
    const duplicateBlock = await agentEstimateDuplicateBlock(
      trx,
      lockedInput.customerPhone || null,
      lockedInput.address,
      { excludeEstimateId: estimate.id },
    );
    if (duplicateBlock) return duplicateBlockResult(duplicateBlock);
    const payload = agentEstimatePayload(lockedInput, preview, currentData, accountPricing);
    // Merge over the existing JSON instead of replacing it: an operator can
    // author a commercial proposal on a draft (estimate_data.proposal), and a
    // full overwrite would silently delete it. Agent-owned OPTIONAL keys are
    // explicitly cleared when the new payload no longer carries them, so a
    // lapsed membership or prior-services set can't survive the merge.
    const mergedData = { ...currentData, ...payload.data };
    if (!payload.data.membershipSnapshot) delete mergedData.membershipSnapshot;
    if (!payload.data.priorQualifyingServices) delete mergedData.priorQualifyingServices;
    // Omitting operatorPriceAdjustment on a revision is the documented way to
    // REMOVE the discount/fee waiver — a surviving stale key would be
    // re-injected as manualDiscount by the public replay even though the
    // confirmed totals exclude it (codex P1 on #2947).
    if (!payload.data.operatorPriceAdjustment) delete mergedData.operatorPriceAdjustment;
    if (currentData.proposal?.enabled) {
      delete mergedData.proposal;
      delete mergedData.proposalDelivery;
      // The private cost sheet was costed against THAT proposal; served
      // beside the repriced synthesized totals it would read as current
      // margin (GH codex P2 r2 on #4270).
      delete mergedData.proposalCosting;
      mergedData.proposalInvalidated = {
        at: new Date().toISOString(),
        reason: 'Agent Estimate pricing was revised; re-author the proposal before delivery.',
      };
    }
    const [updated] = await trx('estimates').where({ id: estimate.id, status: 'draft', source: 'estimator_engine' })
      .update({
        estimate_data: JSON.stringify(mergedData),
        ...payload.fields,
        // Recognition is reloaded for every confirmation — use ONLY the
        // current result. Falling back to the row's old customer_id would
        // keep a stale link after the lead was unlinked or its phone became
        // ambiguous, and acceptance would apply the quote to the wrong
        // account.
        customer_id: accountPricing.customerId || null,
        notes: null,
        updated_at: trx.fn.now(),
      })
      .returning(['id', 'token']);
    if (!updated) return { error: 'Draft changed while revising; refresh and try again' };
    await trx('leads').where({ id: input.leadId }).update({ estimate_id: updated.id });
    // The agent just re-composed this draft wholesale, so any captured
    // draft baseline describes the replaced composition. The reset rides
    // this same transaction: atomic with the composition swap (no window
    // where a send could diff against the obsolete baseline) and a
    // rollback preserves a still-valid baseline automatically.
    await resetDraftBaseline({ estimateId: estimate.id, trx });
    return { estimate: updated, revised: true };
  };

  // A revision rewrites the stored phone and address, so its duplicate
  // recheck must serialize with concurrent confirmations on the same
  // 10-digit key exactly like persistNewAgentDraft; email-only drafts fall
  // back to the lead-row lock inside our own transaction.
  if (String(phone || '').replace(/\D/g, '').length >= 10) {
    return withAutomatedEstimatePhoneLock(phone, revise);
  }
  return db.transaction(revise);
}

async function persistNewAgentDraft(input, preview, actionContext, accountPricing = accountPricingFromContext()) {
  const phone = input.customerPhone || null;
  const persist = async (trx) => {
    // Lock the lead row for the whole read-check-insert-update sequence —
    // on the email-only path there is no phone advisory lock, so two
    // confirmation cards for the same lead could otherwise both see no
    // estimate and create duplicate drafts.
    await trx('leads').where({ id: input.leadId }).forUpdate().select('id');
    const leadResult = await loadAgentEstimateLead(input.leadId, trx);
    if (leadResult.error) return leadResult;
    const lead = leadResult.lead;
    if (accountPricing.leadCustomerIdKnown
      && String(lead.customer_id || '') !== String(accountPricing.leadCustomerId || '')) {
      return { error: 'The selected lead customer link changed after pricing. Refresh and rebuild the confirmation.' };
    }
    if (accountPricing.phoneDerivedMatch
      && normalizeContactPhone(lead.phone) !== accountPricing.phoneDerivedMatchPhone) {
      return { error: 'The selected lead phone changed after customer recognition. Refresh and rebuild the confirmation.' };
    }
    // Re-anchor recipients from the LOCKED lead row: a contact correction
    // that landed between the pre-transaction anchor and this lock must win,
    // or the draft persists (and later sends to) the stale phone/email.
    const reanchored = anchorAgentEstimateContact(input, lead);
    if (reanchored.error) return reanchored;
    const lockedInput = reanchored.input;
    // The advisory lock (or the decision to run without one) was keyed on the
    // pre-transaction phone. If the re-anchored phone differs, the duplicate
    // check and insert below would run against a number this sequence holds
    // no lock for, so a concurrent confirmation on that number could pass the
    // same check and create a second open estimate. The preview fingerprint
    // cannot catch this — recipients are not part of the priced preview — so
    // fail closed and make the operator rebuild the card against the
    // corrected contact.
    if (String(lockedInput.customerPhone || '').replace(/\D/g, '')
      !== String(phone || '').replace(/\D/g, '')) {
      return { error: 'The selected lead phone changed after the confirmation card was built. Refresh and rebuild the confirmation.' };
    }
    // The preview priced input.address after the pre-transaction anchor
    // agreed with the lead. If the LOCKED lead now disagrees where it
    // previously agreed, the lead moved properties after pricing — the draft
    // would persist the old property's engine result with no mismatch in the
    // already-computed lane reasons, so require a fresh confirmation. A
    // pre-existing mismatch (evidence-backed correction) already carries its
    // yellow lane and keeps today's behavior.
    if (reanchored.input.contactVerification?.addressMismatch
      && !input.contactVerification?.addressMismatch) {
      return { error: 'The selected lead address changed after the confirmation card was built. Refresh and rebuild the confirmation.' };
    }

    if (lead.estimate_id) {
      const existing = await trx('estimates').where({ id: lead.estimate_id }).first();
      // An archived draft is never reused (the revise path refuses it): the
      // creation path below replaces the stale link.
      if (existing?.status === 'draft' && existing?.source === 'estimator_engine' && !existing.archived_at) {
        const existingData = parseStoredJson(existing.estimate_data);
        if (existingData?.estimatorEngine?.origin === 'manual_agent') {
          // Leave the phone-lock transaction before revising the row in its
          // own transaction; nesting a second transaction here can wait on
          // the lead/estimate locks held by this one.
          return { useExistingEstimateId: existing.id };
        }
      }
      if (existing && !existing.archived_at) {
        return { error: 'This lead is already linked to another active estimate; it was not overwritten.' };
      }
    }

    const duplicateBlock = await agentEstimateDuplicateBlock(trx, lockedInput.customerPhone || null, lockedInput.address);
    if (duplicateBlock) return duplicateBlockResult(duplicateBlock);

    const payload = agentEstimatePayload(lockedInput, preview, {}, accountPricing);
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = endOfETDayAfterDays(new Date(), 7);
    const [estimate] = await trx('estimates').insert({
      estimate_data: JSON.stringify(payload.data),
      ...payload.fields,
      // ONLY the recognition this confirmation priced with. A lead.customer_id
      // fallback could adopt a customer linked AFTER pricing ran, attaching an
      // account whose services and tier the quote never accounted for.
      customer_id: accountPricing.customerId || null,
      notes: null,
      token,
      expires_at: expiresAt,
      status: 'draft',
      source: 'estimator_engine',
      created_by_technician_id: actionContext.technicianId || null,
    }).returning(['id', 'token']);
    await trx('leads').where({ id: lead.id }).update({ estimate_id: estimate.id });
    return { estimate, revised: false };
  };

  // withAutomatedEstimatePhoneLock runs the callback WITHOUT a transaction or
  // advisory lock when there is no 10-digit phone key — an email-only lead
  // still needs the sequence serialized, so open our own transaction (the
  // lead-row lock above is the duplicate key in that case).
  if (String(phone || '').replace(/\D/g, '').length >= 10) {
    return withAutomatedEstimatePhoneLock(phone, persist);
  }
  return db.transaction(persist);
}

// `input` arrives through storedKeyOrder (executeEstimateTool): the review reasons are listed in the order of its keys
// and are part of the approved fingerprint, while Confirm reads the input back from jsonb in another key order.
async function createAgentEstimateDraft(input, actionContext = {}) {
  const leadResult = await loadAgentEstimateLead(input?.leadId);
  if (leadResult.error) return leadResult;
  const anchored = anchorAgentEstimateContact(input, leadResult.lead);
  if (anchored.error) return anchored;
  const leadContext = await buildAgentEstimateContext(input.leadId);
  if (leadContext?.error) return { error: 'Selected lead evidence could not be loaded' };
  const accountPricing = accountPricingFromContext(leadContext), soldTerms = await termsSoldOnDraft(input, leadResult.lead);
  const anchoredInput = {
    ...anchored.input,
    engineInputs: normalizeAgentEngineInputs(anchored.input.engineInputs, soldTerms),
    evidenceVerification: verifyAgentEvidenceQuotes(anchored.input.evidence, leadContext),
  };
  const preview = await computeAgentDraftPreview(anchoredInput, accountPricing, soldTerms.cleanoutTerms);
  if (preview.error) return preview;

  if (actionContext.confirmed === true
    && actionContext.approvedPreviewFingerprint
    && actionContext.approvedPreviewFingerprint !== agentEstimatePreviewFingerprint(preview)) {
    return {
      error: 'Agent Estimate pricing or customer context changed after preview. Build a new confirmation card before saving.',
      preview_changed: true,
    };
  }

  if (accountPricing.customerId) {
    accountPricing.membershipSnapshot = await computeMembershipContext(db, {
      customerId: accountPricing.customerId,
      estData: {
        lineItems: preview.engineResult?.lineItems || [],
        // appliedRecurringRate reads this aggregate to detect margin-floor-
        // capped WaveGuard discounts; with lineItems alone it falls back to
        // the full tier rate and the public card can advertise a discount the
        // stored total doesn't include.
        recurring: {
          annualBeforeDiscount: Number(preview.engineResult?.summary?.recurringAnnualBeforeDiscount || 0),
          annualAfterDiscount: Number(preview.engineResult?.summary?.recurringAnnualAfterDiscount || 0),
        },
      },
    });
    // computeMembershipContext returns null when its snapshot queries fail.
    // The converter adds the WaveGuard setup fee when the stored snapshot is
    // absent and the public page can offer annual prepay, so persisting a
    // proven member's expansion without it would show or charge new-customer
    // terms after a transient failure — refuse the persistence (the
    // unconfirmed preview writes nothing and prices from accountPricing, so
    // it may proceed; the confirmed run recomputes and lands here again).
    if (actionContext.confirmed === true
      && !accountPricing.membershipSnapshot
      && (accountPricing.priorQualifyingServices || []).length) {
      return { error: 'Existing-member account context could not be loaded. Refresh and rebuild the confirmation.' };
    }
  }

  if (actionContext.confirmed !== true) {
    const { engineResult: _engineResult, ...safePreview } = preview;
    return {
      ...safePreview,
      pending_confirmation: true,
      note: 'No draft has been written. Confirm the action card to create or revise it.',
    };
  }

  let persisted = input.estimateId
    ? await reviseOwnedAgentDraft(input.estimateId, anchoredInput, preview, accountPricing)
    : await persistNewAgentDraft(anchoredInput, preview, actionContext, accountPricing);
  if (persisted.useExistingEstimateId) {
    persisted = await reviseOwnedAgentDraft(
      persisted.useExistingEstimateId,
      { ...anchoredInput, estimateId: persisted.useExistingEstimateId },
      preview,
      accountPricing,
    );
  }
  if (persisted.error) return persisted;

  const { estimate, revised } = persisted;
  logger.info('[intelligence-bar:agent-estimate] draft persisted', {
    estimateId: estimate.id,
    revised,
    lane: preview.lane,
  });
  return {
    success: true,
    revised,
    estimate_id: estimate.id,
    token: estimate.token,
    lane: preview.lane,
    lane_reasons: preview.lane_reasons,
    monthly_total: preview.totals.monthly,
    annual_total: preview.totals.annual,
    onetime_total: preview.totals.oneTime,
    customer_account: preview.customer_account,
    presentation_template: preview.presentation?.template || null,
    service_template_keys: preview.presentation?.serviceTemplateKeys || [],
    admin_preview_url: `/estimate/${estimate.token}?adminPreview=1`,
    note_for_admin: revised
      ? 'Draft revised in place. Preview it before sending.'
      : 'Draft created. Preview it before sending.',
  };
}

// ─── toggle_estimate_v2_view ───────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveEstimateByIdentifier(identifier) {
  const id = String(identifier || '').trim();
  if (!id) return null;

  // UUID → direct lookup
  if (UUID_RE.test(id)) {
    return db('estimates').where({ id }).first();
  }

  // Treat as token first (most common when Virginia says "estimate abc-123")
  const byToken = await db('estimates').where({ token: id }).first();
  if (byToken) return byToken;

  // Fall back to phone → most recent non-terminal estimate
  const digits = id.replace(/\D/g, '');
  if (digits.length >= 10) {
    const normalized = digits.length === 11 && digits.startsWith('1') ? `+${digits}` : `+1${digits.slice(-10)}`;
    const byPhone = await db('estimates')
      .where((q) => q.where('customer_phone', normalized).orWhere('customer_phone', digits).orWhere('customer_phone', `+${digits}`))
      .orderBy('created_at', 'desc')
      .first();
    if (byPhone) return byPhone;
  }

  return null;
}

// ─── set_estimate_presentation ─────────────────────────────────
// Display-layer relabel of a priced service on the customer-facing page.
// Accepted/converted estimates are frozen: their displayed names already ride
// invoices and scheduling records.
const PRESENTATION_EDITABLE_STATUSES = new Set(['draft', 'sent', 'viewed']);

function normalizeServiceMatchText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function presentationRowMatches(row, wanted) {
  if (!row || typeof row !== 'object') return false;
  return [row.service, row.key, row.serviceKey, row.name, row.label, row.displayName]
    .some((candidate) => candidate && normalizeServiceMatchText(candidate) === wanted);
}

// Every stored shape the public payload builders read display names from —
// recurring rows, engine line items, AND the nested one-time/specialty
// shapes v1/admin estimates persist (result.oneTime.items / specItems and
// their results.* nesting), which the public accept/view path reads
// (codex P2 on #2947). displayName wins the fallback chain at every
// assembly site, so setting displayName alone re-labels the rendered
// section without touching the priced service key OR the label some legacy
// rows are classified by (pricing, scheduling, and conversion stay
// unchanged).
function presentationRowArrays(estData = {}) {
  return [
    estData.engineResult?.lineItems,
    estData.result?.lineItems,
    estData.recurring?.services,
    estData.result?.recurring?.services,
    estData.result?.results?.recurring?.services,
    estData.oneTimeServices,
    estData.result?.oneTimeServices,
    estData.oneTime?.items,
    estData.oneTime?.specItems,
    estData.result?.oneTime?.items,
    estData.result?.oneTime?.specItems,
    estData.result?.results?.oneTime?.items,
    estData.result?.results?.oneTime?.specItems,
    estData.result?.specItems,
    estData.specItems,
  ].filter(Array.isArray);
}

function matchPresentationRows(estData, wanted) {
  const matched = [];
  for (const rows of presentationRowArrays(estData)) {
    for (const row of rows) {
      if (presentationRowMatches(row, wanted)) matched.push(row);
    }
  }
  return matched;
}

function parseEstimateDataBlob(raw) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// Two-step write (write-gates WRITE_TWO_STEP): the no-confirmed call is
// mutation-free and returns the rich preview (current name → new name); only
// the operator's Confirm (or the legacy conversational confirmed:true when
// the UI gate is off) commits.
async function setEstimatePresentation(input, actionContext = {}) {
  const { estimate_identifier, service, display_name, reason } = input || {};
  if (!estimate_identifier) return { error: 'estimate_identifier required (UUID, token, or phone)' };
  const displayName = String(display_name || '').trim();
  if (!displayName || displayName.length > 80) return { error: 'display_name (customer-facing, ≤80 chars) is required' };
  const auditReason = String(reason || '').trim();
  if (!auditReason || auditReason.length > 300) return { error: 'reason (≤300 chars) is required' };
  const wanted = normalizeServiceMatchText(service);
  if (!wanted) return { error: 'service is required (engine key or current displayed name)' };

  const estimate = await resolveEstimateByIdentifier(estimate_identifier);
  if (!estimate) return { error: `No estimate found matching "${estimate_identifier}" (try a token, UUID, or phone)` };
  const status = String(estimate.status || '').toLowerCase();
  if (!PRESENTATION_EDITABLE_STATUSES.has(status)) {
    return { error: `Estimate is ${status || 'in an unknown state'} — presentation can only be corrected on draft, sent, or viewed estimates.` };
  }

  const estData = parseEstimateDataBlob(estimate.estimate_data);
  if (!estData) {
    return { error: 'Estimate data could not be parsed — correct this estimate in the editor instead.' };
  }

  const matchedRows = matchPresentationRows(estData, wanted);
  if (!matchedRows.length) {
    return { error: `No priced service on this estimate matches "${service}". Use the engine key or the name currently displayed.` };
  }
  const previousNames = [...new Set(matchedRows.map((row) => String(row.displayName || row.label || row.name || row.service || 'service')))];

  const confirmed = input?.confirmed === true || actionContext.confirmed === true;
  if (!confirmed) {
    return {
      preview: true,
      action: 'relabel_service_presentation',
      estimate_id: estimate.id,
      customer_name: estimate.customer_name,
      status,
      service: String(service),
      previous_names: previousNames,
      new_display_name: displayName,
      rows_matched: matchedRows.length,
      reason: auditReason,
      customer_link_updates_immediately: status !== 'draft',
      note: 'No change written. Confirm to relabel the customer-facing section.',
    };
  }

  // Commit under a row lock (codex P2 on #2947): a customer can accept
  // between the preview SELECT and this write, and the freeze rule must hold
  // at COMMIT time — re-read and re-match on the FRESH blob so an accept's
  // estimate_data stamps are never overwritten by the stale pre-accept copy,
  // and make the UPDATE itself conditional on an editable status.
  const commit = await db.transaction(async (trx) => {
    const locked = await trx('estimates').where({ id: estimate.id }).forUpdate().first();
    if (!locked) return { error: 'Estimate disappeared before the relabel was written.' };
    const lockedStatus = String(locked.status || '').toLowerCase();
    if (!PRESENTATION_EDITABLE_STATUSES.has(lockedStatus)) {
      return { error: `Estimate is now ${lockedStatus || 'in an unknown state'} — presentation is frozen once accepted. Nothing was changed.` };
    }
    const lockedData = parseEstimateDataBlob(locked.estimate_data);
    if (!lockedData) {
      return { error: 'Estimate data could not be parsed — correct this estimate in the editor instead.' };
    }
    const lockedRows = matchPresentationRows(lockedData, wanted);
    if (!lockedRows.length) {
      return { error: `No priced service on this estimate matches "${service}" anymore — it changed after the preview. Nothing was changed.` };
    }
    const lockedPrevious = [...new Set(lockedRows.map((row) => String(row.displayName || row.label || row.name || row.service || 'service')))];
    // The card approved a specific previous_names → new_display_name
    // transition (GH r10 P2): re-assert that approved snapshot on the FRESH
    // rows under this lock. The stable engine key still matches a row a
    // concurrent editor relabeled after the confirm-time preview, and
    // committing would silently overwrite wording the operator never saw.
    const approvedPrevious = Array.isArray(input?._verified_previous_names)
      ? input._verified_previous_names.map(String) : null;
    if (approvedPrevious && (lockedPrevious.length !== approvedPrevious.length
      || lockedPrevious.some((n) => !approvedPrevious.includes(n)))) {
      return {
        error: 'The displayed name(s) on this estimate changed after the card was shown — nothing was relabeled. Ask again for a fresh confirmation card.',
        preview_changed: true,
      };
    }
    // Row COUNT binds too (GH r11 P2): a row ADDED with the same displayed
    // name after the confirm-time preview keeps the unique-name set
    // identical while widening what this relabel touches beyond the
    // approved rows_matched.
    const approvedRowCount = Number(input?._verified_rows_matched);
    if (Number.isFinite(approvedRowCount) && lockedRows.length !== approvedRowCount) {
      return {
        error: 'The set of matching service rows on this estimate changed after the card was shown — nothing was relabeled. Ask again for a fresh confirmation card.',
        preview_changed: true,
      };
    }
    for (const row of lockedRows) {
      // displayName ONLY — never label: legacy rows without a stable
      // service/key are CLASSIFIED by label (recurringServiceKey and
      // serviceCategoryForOneTimeItem fall back to it), so writing operator
      // wording into label could re-categorize the row at accept/convert
      // time. displayName wins every render fallback chain, and
      // applyPresentationOverridesToBundle renames anything still derived
      // from the untouched label.
      row.displayName = displayName;
    }
    // Send-time frozen pricing bundles fast-path the customer payload as
    // long as totals match — a relabel doesn't change totals, so the frozen
    // bundle would keep serving the OLD name (codex P2 on #2947). Drop it;
    // the payload rebuilds from the relabeled rows on next view.
    if (lockedData.sendSnapshot && typeof lockedData.sendSnapshot === 'object'
      && lockedData.sendSnapshot.pricingBundle) {
      // The bundle may be the only record of what the quote sold for: freeze the rule stamps it was priced under first.
      require('../estimate-floor-signal-replay').freezeSnapshotRuleStamps(lockedData);
      lockedData.sendSnapshot = { ...lockedData.sendSnapshot };
      delete lockedData.sendSnapshot.pricingBundle;
    }
    lockedData.presentationOverrides = [
      ...(Array.isArray(lockedData.presentationOverrides) ? lockedData.presentationOverrides : []),
      {
        at: new Date().toISOString(),
        service: String(service),
        previous_names: lockedPrevious,
        display_name: displayName,
        reason: auditReason,
        matched_rows: lockedRows.length,
      },
    ].slice(-20);
    const updated = await trx('estimates')
      .where({ id: estimate.id })
      .whereIn('status', [...PRESENTATION_EDITABLE_STATUSES])
      // updated_at is part of the pricing-cache KEY — bumping it in the same
      // write invalidates cached bundles on EVERY web process, not just the
      // one whose in-memory cache we clear below (codex P2 on #2947).
      .update({ estimate_data: JSON.stringify(lockedData), updated_at: trx.fn.now() });
    if (!updated) {
      return { error: 'Estimate status changed mid-write — presentation is frozen once accepted. Nothing was changed.' };
    }
    return { previousNames: lockedPrevious, rowsUpdated: lockedRows.length, status: lockedStatus };
  });
  if (commit.error) return commit;
  // The runtime pricing cache also serves pre-relabel names — clear it so
  // the next customer view rebuilds from the updated rows.
  clearEstimatePricingCache(estimate.id);
  // Operator-typed relabel text can carry customer names/addresses — log
  // IDs and counts only (AGENTS.md: PII in logs). The full wording is
  // already audited in estimate_data.presentationOverrides.
  logger.info(`[estimate-presentation] Relabeled ${commit.rowsUpdated} row(s) on estimate ${estimate.id}`);

  return {
    success: true,
    estimate_id: estimate.id,
    customer_name: estimate.customer_name,
    status: commit.status,
    previous_names: commit.previousNames,
    new_display_name: displayName,
    rows_updated: commit.rowsUpdated,
    note: commit.status === 'draft'
      ? 'Draft presentation updated. Preview before sending.'
      : 'Live estimate updated — the customer link now shows the corrected name.',
  };
}

// A toggle lands only while the row is still in the archive state it was
// read in: one that waited behind an archive (staff, or the draft-retire
// sweep) must not change the now-hidden row and report success.
const sameArchiveState = (estimate) => (q) => (estimate.archived_at ? q.whereNotNull('archived_at') : q.whereNull('archived_at'));

async function toggleEstimateV2View({ estimate_identifier, enabled, _expected_flag_value }) {
  if (!estimate_identifier) {
    return { error: 'estimate_identifier required (UUID, token, or phone)' };
  }

  const estimate = await resolveEstimateByIdentifier(estimate_identifier);
  if (!estimate) {
    return { error: `No estimate found matching "${estimate_identifier}" (try a token, UUID, or phone)` };
  }

  const next = typeof enabled === 'boolean' ? enabled : !estimate.use_v2_view;
  // Card confirms carry the approved CURRENT value (pre-push r11 P1): the
  // UPDATE is conditional on it, so a concurrent toggle between the confirm
  // preflight and this write refuses instead of silently inverting or
  // overwriting newer state. COALESCE covers a NULL flag.
  const expected = typeof _expected_flag_value === 'boolean' ? _expected_flag_value : undefined;
  const updated = await db('estimates')
    .where({ id: estimate.id })
    .modify((q) => { if (expected !== undefined) q.whereRaw('COALESCE(use_v2_view, false) = ?', [expected]); })
    .modify(sameArchiveState(estimate))
    // updated_at marks the staff edit (the draft-retire sweep keeps a draft touched after a newer delivery).
    .update({ use_v2_view: next, updated_at: db.fn.now() });
  if (!updated) {
    return { error: 'This estimate\'s view flag changed after the card was shown — nothing was toggled. Ask again for a fresh confirmation card.', preview_changed: true };
  }

  logger.info(`[estimate-v2] Toggled use_v2_view for estimate ${estimate.id} → ${next}`);

  return {
    success: true,
    estimateId: estimate.id,
    customerName: estimate.customer_name,
    token: estimate.token,
    useV2View: next,
    previewUrl: `https://portal.wavespestcontrol.com/estimate/${estimate.token}`,
  };
}

async function toggleShowOneTimeOption({ estimate_identifier, enabled, _expected_flag_value }) {
  if (!estimate_identifier) {
    return { error: 'estimate_identifier required (UUID, token, or phone)' };
  }

  const estimate = await resolveEstimateByIdentifier(estimate_identifier);
  if (!estimate) {
    return { error: `No estimate found matching "${estimate_identifier}" (try a token, UUID, or phone)` };
  }

  // A customer's own mint takes no staff one-time option change in either direction (the admin PATCH /:id refuses it
  // too): turning it back OFF would make a quote the page already refused acceptable again.
  const mintRefusal = require('../admin-estimate-persistence').selfServeMintEditRefusal(estimate);
  if (mintRefusal) return { error: mintRefusal };
  const next = typeof enabled === 'boolean' ? enabled : !estimate.show_one_time_option;
  if (next) {
    const deliveryError = validateEstimateDeliveryOptions({
      showOneTimeOption: true,
      billByInvoice: false,
      onetimeTotal: estimate.onetime_total,
      monthlyTotal: estimate.monthly_total,
      annualTotal: estimate.annual_total,
      estimateData: estimate.estimate_data,
    });
    if (deliveryError) return { error: deliveryError };
  }
  // Conditional on the approved current value — same contract as
  // toggleEstimateV2View (pre-push r11 P1).
  const expected = typeof _expected_flag_value === 'boolean' ? _expected_flag_value : undefined;
  const updated = await db('estimates')
    .where({ id: estimate.id })
    .modify((q) => { if (expected !== undefined) q.whereRaw('COALESCE(show_one_time_option, false) = ?', [expected]); })
    .modify(sameArchiveState(estimate))
    .update({ show_one_time_option: next, updated_at: db.fn.now() });
  if (!updated) {
    return { error: 'This estimate\'s one-time-option flag changed after the card was shown — nothing was toggled. Ask again for a fresh confirmation card.', preview_changed: true };
  }

  logger.info(`[estimate-v2] Toggled show_one_time_option for estimate ${estimate.id} → ${next}`);

  return {
    success: true,
    estimateId: estimate.id,
    customerName: estimate.customer_name,
    token: estimate.token,
    showOneTimeOption: next,
    previewUrl: `https://portal.wavespestcontrol.com/estimate/${estimate.token}`,
  };
}

module.exports = {
  ESTIMATE_TOOLS,
  executeEstimateTool,
  activeRecurringServices,
  duplicateCurrentServices,
  // Route-side proposal pin (W0B): resolve the toggle target ONCE at proposal
  // so the card names the estimate and Confirm acts on that immutable id.
  resolveEstimateByIdentifier,
  _private: {
    agentEstimatePayload,
    compactAgentLine,
    computeAgentDraftPreview,
    getNeighborhoodGrassProfile,
    anchorAgentEstimateContact,
    presentationForServices,
    validateAgentEngineInput,
    verifyAgentEvidenceQuotes,
  },
};
