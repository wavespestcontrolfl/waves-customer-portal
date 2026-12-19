import { useCustomerSms, openEstimateMessages } from "../../components/admin/customer360/CustomerSmsPanel";
import OfflineQuoteNotesBar from "../../components/admin/OfflineQuoteNotesBar";
// Canonical admin estimate builder. Create and revise share service inputs
// and the server pricing path; preview uses the persisted customer renderer.
import React, {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  createContext,
  useContext,
  Component,
} from "react";
import {
  applyServerRodentBaitBracketsPricingConfig,
  applyServerRodentSetupFeePricingConfig,
  applyServerPalmPricingConfig,
  applyServerBoraCarePricingConfig,
  applyServerTermiteAnnualPlanPricingConfig,
  applyServerTermitePricingGates,
  oneTimePestNewRuleChoice,
  applyServerRodentWaveguardPricingConfig,
  collectMarginReviewNotes,
  fmt,
  fmtInt,
  isCommercialEstimateInput,
  applyServerLawnTierConfig,
  isLawnStandardSold,
  resolveLookupPropertyTypeAutofill,
  rodentBaitPolicyNote,
  rodentBaitWaveguardFlags,
  termiteBaitSelectionLabel,
  termiteBaitSystemLabel,
  normalizePreSlabProductKey,
  normalizeTrenchingProductKey,
  normalizeTrenchingRate,
  pickedServiceCanReadTreeDensity,
  recommendClientMosquitoProgram,
} from "../../lib/estimateEngine";
import { useNavigate } from "react-router-dom";
import { useIntelligenceBarActions, usePublishIntelligenceBarPageData } from "../../hooks/useIntelligenceBarPageData";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { ActionFeedback, Button, Badge, Card, Checkbox, Field, Input, Select, Textarea, UiSurface, cn } from "../../components/ui";
import { hasIncludedReentryGuarantee } from "@estimate-purchased-warranty";
import { buildLinePriceOverridesPayload, overridableLines } from "../../lib/linePriceOverrides";
import "../../styles/estimate-workflow.css";
import { addressAskNotice, filterAddressAsks } from "../../lib/addressAsks";
import { useAutoPropertyLookup, useQuoteDraftAutosave } from "../../lib/quoteDraftAutosave";
import { QuickTopPlansBar, RestoredQuoteDraftNotice } from "../../components/estimates/QuotePhoneControls";
import PestProductionDiagnosticsPanel from "../../components/admin/PestProductionDiagnosticsPanel";
import { ExternalLink } from "lucide-react";
import { useEstimateSend } from "../../components/admin/EstimateSendDialog";
import {
  buildManualDiscountPayload,
  buildServiceSpecificDiscountPayloads,
  discountPresetAmountLabel,
  isCustomDiscountTemplate,
  isEstimatorManualDiscount,
  isServiceSpecificCredit,
  manualDiscountTypeForCatalogRow,
} from "../../lib/discountCatalog";
import { humanizeQuoteReason, quoteRequiredReasonNote } from "../../lib/quoteDisplay";
import { EMPTY_PROPERTY_MEASUREMENTS, palmPrefillAllowed, lookupHomeSqFtPrefill, homeSqFtIsUnverifiedPlatMedian, lookupLotIsUnitParcel, scopeUnitParcelProfile, scrubReopenedEstimateForm } from "../../lib/lookupPrefill";
import { COMMERCIAL_SUITE_SOURCE_LABELS, sizedSuite } from "../../lib/commercialSuiteSize";
import PropertyLookupResult from "../../components/admin/PropertyLookupResult";
import AreaAddOnsGroup, { PerApplicationPrice } from "../../components/admin/AreaAddOnsGroup";
import { isFootprintFreeSelection } from "../../lib/estimate-footprint";
import {
  areaAddOnOption,
  pickedGrass,
  areaAddOnRowLabel,
  buildKnownAreas,
  countAreaAddOns,
  readAreaAddOnCatalog,
  savedAreaAddOnVisit,
  recurringDiscountApplies,
  savedAreaAddOns,
} from "../../lib/areaAddOns";
import { formatCalendarDate, moveEstimateForm } from "../../lib/moveEstimateForm";
import { MISTING_FORM_DEFAULTS, NO_MISTING, defaultMistingLabel, mistingOption, readMistingAvailability } from "../../lib/mosquitoMisting";
import MistingLayoutDesigner from "../../components/admin/MistingLayoutDesigner";
import RoofReadPanel, { roofSpotFrom, roofAddressDoubtful } from "../../components/admin/RoofReadPanel";
import ExclusionStudioLauncher, { applyStudioPricingToForm, isStudioSaveCurrent, markStudioDraftsSynced, normalizeStudioState, studioSaveField } from "../../components/admin/exclusion-studio/ExclusionStudioLauncher";
import EstimateWalkthroughPhotosPanel from "../../components/admin/EstimateWalkthroughPhotosPanel";
import FieldFindingPreviewCard, { useFieldFindingPreview } from "../../components/admin/FieldFindingPreviewCard";

// The estimate a roof read belongs to: a draft saved this session, or a reopened estimate only while the form
// still shows that estimate's saved address (an edited address is a different roof). The panel is keyed on the
// same value, so it restarts exactly when the estimate it writes to changes.
export function roofReadEstimateIdFor(savedId, editMode, address) {
  if (savedId) return savedId;
  if (editMode?.id && String(editMode.address || "").trim() === String(address || "").trim()) return editMode.id;
  return null;
}
import ScopeQuestionPrompt, { SCOPE_QUESTION } from "../../components/admin/ScopeQuestionPrompt";

const SCOPE_STALE_NOTICE = "The business type changed. Run Property Lookup again before pricing.";
import { computeProvisionalState, provisionalSummary } from "../../utils/estimateProvisional";
import { leadServiceAddress } from "../../utils/format-address";


const API_BASE = import.meta.env.VITE_API_URL || "/api";

// The grass list the screen offers (the Dethatching select adds "Unknown -
// review"; a grass-bound area add-on row takes this list as it stands).
const GRASS_CHOICES = [
  { value: "st_augustine", label: "St. Augustine / Floratam" },
  { value: "bermuda", label: "Bermuda" },
  { value: "zoysia", label: "Zoysia" },
  { value: "bahia", label: "Bahia" },
];

const TRENCHING_PRODUCT_OPTIONS = [
  { value: "taurus_sc", label: "Taurus SC - Fipronil, standard non-repellent" },
  { value: "termidor_sc", label: "Termidor SC - Fipronil, premium non-repellent" },
  // bifen_it is the same bottle as talstar_p (owner 2026-10-25; LESCO Crosscheck Plus since 2026-11-18), so it is listed once.
  { value: "talstar_p", label: "Crosscheck Plus - Bifenthrin, repellent barrier" },
];


// Termite trenching warranty names (owner 2026-11-25: retreatment only, no damage repair). The tier keys keep
// "repair_retreat" so saved estimates replay; only the label shown to staff changed.
const TRENCHING_WARRANTY_LABELS = {
  one_year_retreat: "1-Year Retreat",
  three_year_repair_retreat: "3-Year Retreat Warranty",
  five_year_repair_retreat: "5-Year Retreat Warranty",
};

const TRENCHING_PRODUCT_META = {
  termidor_sc: {
    warning: "Premium fipronil non-repellent trench treatment. Eligible for longer warranty tiers with product premium surcharge.",
    config: "78 oz @ $174.72 | 0.8 oz / finished gal standard",
  },
  taurus_sc: {
    warning: "Default fipronil non-repellent trench treatment. Existing LF pricing includes Taurus standard-rate chemistry.",
    config: "78 oz @ $95 | 0.8 oz / finished gal standard",
  },
  bifen_it: {
    warning: "Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). 3-year warranty requires review; 5-year retreatment warranty is quote-required by default.",
    config: "128 oz @ $30.90 | 1.0 oz / finished gal standard",
  },
  talstar_p: {
    warning: "Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). 3-year warranty requires review; 5-year retreatment warranty is quote-required by default.",
    config: "128 oz @ $30.90 | 1.0 oz / finished gal standard",
  },
};

const PRE_SLAB_PRODUCT_OPTIONS = [
  { value: "termidor_sc", label: "Termidor SC - Fipronil, premium non-repellent" },
  { value: "taurus_sc", label: "Taurus SC (or Navigator SC) - Fipronil, standard non-repellent" },
  // bifen_it is the same bottle as talstar_p (owner 2026-10-25; LESCO Crosscheck Plus since 2026-11-18), so it is listed once.
  { value: "talstar_p", label: "Crosscheck Plus - Bifenthrin, repellent barrier" },
];

// A saved estimate that still carries bifen_it keeps one matching entry, so the select shows the
// product the estimate prices (Crosscheck Plus) instead of falling back to the first option.
const LEGACY_BIFEN_OPTION = { value: "bifen_it", label: "Crosscheck Plus - Bifenthrin, repellent barrier (saved as Bifen I/T)" };

export function termiticideProductOptions(kind, selectedKey) {
  const options = kind === "trenching" ? TRENCHING_PRODUCT_OPTIONS : PRE_SLAB_PRODUCT_OPTIONS;
  return selectedKey === "bifen_it" ? [...options, LEGACY_BIFEN_OPTION] : options;
}

// The bottle the bifenthrin keys name. Since 2026-11-18 talstar_p and bifen_it are LESCO Crosscheck Plus (was Atticus Talak
// 7.9 F under the same keys), so every form carries this mark and a saved estimate shows which bottle its label checks were
// made for. An estimate saved without the mark predates the swap: its bifenthrin label check was made for the earlier bottle,
// so a reopen clears it and the quote asks for the Crosscheck Plus label again (a saved alias such as "talak" resolves to its key
// first, as the engine resolves it). Choosing another product also clears its label
// check (the form's set()), so on a marked form a check is always for the product selected.
export const BIFENTHRIN_LABEL_BOTTLE = "lesco_crosscheck_plus";
const BIFENTHRIN_OPTION_KEYS = new Set(["talstar_p", "bifen_it"]);
// A pre-slab ingredient name names no product: the server takes it only from a legacy payload and otherwise holds the quote for
// review, so a reopen keeps it as saved (trenching takes ingredient names, and they resolve).
const PRE_SLAB_INGREDIENT_NAMES = new Set(["bifenthrin", "fipronil"]);
const productToken = (value) => String(value).trim().toLowerCase().replace(/[\s/-]+/g, "_").replace(/_+/g, "_");
// Each termiticide product field and the label check made for the product it selects.
const LABEL_CHECKS = [
  { productField: "preslabProductKey", checkField: "preslabLabelConfirmed", serviceField: "svcPreslab", name: "pre-slab", resolve: normalizePreSlabProductKey, keepAsSaved: PRE_SLAB_INGREDIENT_NAMES },
  // The trenching box confirms the label rate and trench depth too ("Label rate and trench depth confirmed").
  { productField: "trenchingProductKey", checkField: "trenchingLabelConfirmed", serviceField: "svcTrenching", name: "trenching", resolve: normalizeTrenchingProductKey, alsoConfirms: ["trenchingApplicationRate", "trenchingDepthFt"] },
];
const LABEL_CHECK_FOR_FIELD = Object.fromEntries(LABEL_CHECKS.flatMap(({ productField, checkField, alsoConfirms = [] }) =>
  [productField, ...alsoConfirms].map((field) => [field, checkField])));

// The saved fields a reopen canonicalizes: each product field, and the trenching rate (pre-push audit 31).
const CANONICAL_FIELDS = [
  ...LABEL_CHECKS.map(({ productField, resolve, keepAsSaved }) => ({ field: productField, resolve, keepAsSaved })),
  { field: "trenchingApplicationRate", resolve: normalizeTrenchingRate },
];

// A saved alias becomes its option value, as the server reads it. A product alias ("talak", "Crosscheck Plus") becomes its option
// key, so the picker shows the product the engine prices and the label panel shows that product's warning. A rate alias
// ("high_rate", "0.125%") becomes "standard" or "high", so the picker and the label box show the rate the server prices. A blank or
// unrecognized value, or a pre-slab ingredient name, is left as saved.
export function canonicalTermiticideFields(form) {
  let next = form;
  for (const { field, resolve, keepAsSaved } of CANONICAL_FIELDS) {
    const value = form[field];
    if (typeof value !== "string" || !value.trim() || keepAsSaved?.has(productToken(value))) continue;
    const key = resolve(value, { fallback: null });
    if (key && key !== value) next = { ...next, [field]: key };
  }
  return next;
}

// savedInputs = the stored form snapshot as saved; form = the form a reopen restores from it. The form it returns always carries
// today's bottle mark, so a check ticked from here on counts for the bottle it is ticked for: a saved null or an earlier bottle's
// mark would otherwise ride along, and the server would not count the operator's new check (pre-push audit 22). A deselected
// service keeps its fields, so its earlier-bottle check is cleared too, but only a selected service's check is named in
// `cleared`, which sends the estimate back to Generate: the saved price does not include a deselected service (pre-push audit 29).
export function clearPriorBottleLabelChecks(savedInputs, form) {
  const marked = form._bifenthrinLabelBottle === BIFENTHRIN_LABEL_BOTTLE ? form : { ...form, _bifenthrinLabelBottle: BIFENTHRIN_LABEL_BOTTLE };
  if (!savedInputs || savedInputs._bifenthrinLabelBottle === BIFENTHRIN_LABEL_BOTTLE) return { form: marked, cleared: [] };
  const stale = LABEL_CHECKS.filter(({ productField, checkField, resolve }) =>
    BIFENTHRIN_OPTION_KEYS.has(resolve(form[productField])) && !!form[checkField]);
  if (stale.length === 0) return { form: marked, cleared: [] };
  const next = { ...marked };
  for (const { checkField } of stale) next[checkField] = false;
  return { form: next, cleared: stale.filter(({ serviceField }) => !!form[serviceField]).map(({ name }) => name) };
}

const PRE_SLAB_WARRANTY_BASE_SQFT = 2500;
const PRE_SLAB_WARRANTY_EXTENDED_BASE_PRICE = 170;
const PRE_SLAB_WARRANTY_EXTRA_PER_1000_SQFT = 50;

export function preSlabExtendedWarrantyOptionLabel(preslabSqft, preSlabLargeRulesActive) {
  if (!preSlabLargeRulesActive) return `Extended 5-yr (+$${PRE_SLAB_WARRANTY_EXTENDED_BASE_PRICE})`;
  const sqFt = Number(preslabSqft);
  if (Number.isFinite(sqFt) && sqFt > PRE_SLAB_WARRANTY_BASE_SQFT) {
    const price = PRE_SLAB_WARRANTY_EXTENDED_BASE_PRICE +
      Math.ceil((sqFt - PRE_SLAB_WARRANTY_BASE_SQFT) / 1000) * PRE_SLAB_WARRANTY_EXTRA_PER_1000_SQFT;
    return `Extended 5-yr (+$${price})`;
  }
  if (Number.isFinite(sqFt) && sqFt > 0) return `Extended 5-yr (+$${PRE_SLAB_WARRANTY_EXTENDED_BASE_PRICE})`;
  return `Extended 5-yr (+$${PRE_SLAB_WARRANTY_EXTENDED_BASE_PRICE}, scales >2,500 sf)`;
}

const PRE_SLAB_JOB_CONTEXT_OPTIONS = [
  { value: "standalone", label: "Standalone one-off job" },
  { value: "builderBatch", label: "Builder batch / same site" },
  { value: "sameTripAddOn", label: "Same-trip add-on" },
];

const PRE_SLAB_PRODUCT_META = {
  termidor_sc: {
    warning: "Premium fipronil non-repellent pre-slab treatment. Confirm label rate and builder documentation requirements.",
    config: "78 oz @ $174.72 | 0.8 oz / 10 sqft | 100 sqft usage steps + contextual minimum",
  },
  taurus_sc: {
    warning: "Value fipronil non-repellent pre-slab treatment (Taurus SC / Navigator SC). Confirm label rate and product configuration.",
    config: "78 oz @ $86.63 (inventory price) | 0.8 oz / 10 sqft | 100 sqft usage steps + contextual minimum",
  },
  bifen_it: {
    warning: "Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Confirm the Crosscheck Plus label supports pre-construction subterranean termite treatment.",
    config: "128 oz @ $30.90 (inventory price) | 1.0 oz / 10 sqft | 100 sqft usage steps + contextual minimum",
  },
  talstar_p: {
    warning: "Bifenthrin repellent barrier (LESCO Crosscheck Plus, EPA 10404-120). Confirm the Crosscheck Plus label supports pre-construction subterranean termite treatment.",
    config: "128 oz @ $30.90 (inventory price) | 1.0 oz / 10 sqft | 100 sqft usage steps + contextual minimum",
  },
};

// Plan status for the existing-customer chip. The hydrated edit-source
// payload carries the server's canonical membership verdict (hasActivePlan:
// sentinel tiers like Commercial are NOT members even with a rate; a
// rate-only member with a null tier IS one — raw tier truthiness gets both
// wrong). Customer-search rows don't carry the boolean, so they keep the
// legacy tier-truthiness reading and their rendering is unchanged.
function matchHasActivePlan(match) {
  if (!match) return false;
  if (typeof match.hasActivePlan === "boolean") return match.hasActivePlan;
  return !!(match.tier && match.tier !== "null");
}

// True when a customer is already linked and the pick is someone else.
function switchedCustomer(linkedId, pickedId) {
  return !!linkedId && String(linkedId) !== String(pickedId || "");
}

// Where a customer's current per-application figure came from. The office
// needs to know whether a number is a real payment or an inference — an
// upgrade conversation built on a guess goes badly. Mirrors the spendSource
// values loadCurrentServiceSpendContext emits.
const SPEND_SOURCE_LABEL = {
  last_paid_invoice: "last paid invoice",
  scheduled_estimate: "scheduled price",
  prepaid_allocation: "prepaid allocation",
  per_application_fee: "billing stamp",
  monthly_rate_derived: "derived from monthly rate",
  mixed_basis: "mixed basis — see properties",
};

// A service active at more than one property is several contracts, each with
// its own per-application price. currentPerVisit sums them — that is the
// account's spend for the family, NOT one visit's charge — so rendering the
// sum beside "per application" would quote two $100 contracts as $200.00 and
// send staff into an upgrade conversation on a basis that doesn't exist.
// Those keys itemize instead.
function spendContractRows(service) {
  const contracts = Array.isArray(service?.contracts) ? service.contracts : [];
  return contracts.length > 1 ? contracts : [];
}

// Cadence + provenance detail, shared by the family row and each per-property
// contract row (both carry the same three fields).
function spendDetailParts(entry) {
  return [
    entry?.cadenceLabel,
    entry?.visitsPerYear ? `${entry.visitsPerYear}/yr` : null,
    SPEND_SOURCE_LABEL[entry?.spendSource] || null,
  ].filter(Boolean);
}

function resolvePreSlabJobContextForForm(form) {
  if (form?._preslabJobContextEdited) return form.preslabJobContext || "standalone";
  const volume = String(form?.preslabVolume || "NONE").trim().toUpperCase();
  return volume === "5" || volume === "10" || volume === "5PLUS" || volume === "10PLUS"
    ? "builderBatch"
    : "standalone";
}

const COMMERCIAL_WARNING_TEXT =
  "Commercial property detected. Residential lawn and pest pricing is not valid. Manual quote required unless small-commercial pilot pricing is enabled.";
const FLEA_EXTERIOR_SOURCE_OPTIONS = [
  { value: "UNKNOWN", label: "Unknown" },
  { value: "AI_ESTIMATE", label: "AI estimate" },
  { value: "CONFIRMED_SQ_FT", label: "Confirmed Sq Ft" },
  { value: "MEASURED_TURF", label: "Measured turf" },
  { value: "MANUAL_OVERRIDE", label: "Manual override" },
];
// Flea is sold ONLY as the two-visit Flea Elimination Package (owner ruling
// 2026-09-03: "flea should be two visits"); the single-visit knockdown is no
// longer selectable here. fleaOfferKey stays pinned to the package.
const FLEA_COMPLEXITY_OPTIONS = [
  { value: "light", label: "Light", detail: "$0" },
  { value: "moderate", label: "Moderate", detail: "+$35 initial / +$15 follow-up" },
  { value: "heavy", label: "Heavy", detail: "+$75 initial / +$35 follow-up" },
];
const FLEA_EXTERIOR_ZONES = [
  { value: "PET_RESTING_AREA", label: "Pet resting area" },
  { value: "KENNEL_DOG_RUN", label: "Kennel / dog run" },
  { value: "UNDER_DECK_PATIO", label: "Under deck / patio" },
  { value: "FOUNDATION_PERIMETER", label: "Foundation perimeter" },
  { value: "SHADED_TURF", label: "Shaded turf" },
  { value: "MULCH_LANDSCAPE_BEDS", label: "Mulch / landscape beds" },
  { value: "CRAWLSPACE_WILDLIFE_ACTIVITY", label: "Crawlspace / wildlife activity area" },
  { value: "OTHER", label: "Other" },
];

const PALM_TREATMENT_OPTIONS = [
  { value: "nutrition", label: "Palm Nutrition Injection" },
  { value: "insecticide", label: "Preventive Palm Insecticide" },
  { value: "fungal", label: "Palm Fungal Treatment" },
  { value: "lethalBronzing", label: "Lethal Bronzing Preventive" },
  { value: "treeAge", label: "Tree-Age Specialty Injection" },
];

// GATE_PALM_PRICING_V2 (owner 2026-12-02): retires trunk nutrition on fresh quotes while
// keeping pre-V2 legacy nutrition estimates editable.
export function palmTreatmentOptions(palmPricingV2, allowLegacyNutrition) {
  if (!palmPricingV2 || allowLegacyNutrition) return PALM_TREATMENT_OPTIONS;
  return PALM_TREATMENT_OPTIONS.filter((o) => o.value !== "nutrition");
}

function savedPalmInjectionType(source, seeded, savedInjection) {
  if (savedInjection && savedInjection.treatmentType) return savedInjection.treatmentType;
  const reqOpts = source && source.engineRequest ? source.engineRequest.options : null;
  if (reqOpts && reqOpts.palmInjection && reqOpts.palmInjection.treatmentType) return reqOpts.palmInjection.treatmentType;
  if (!seeded || !seeded.svcInjection) return null;
  const srcInputs = source && source.inputs ? source.inputs : null;
  return (srcInputs && srcInputs.palmTreatmentType) || seeded.palmTreatmentType || null;
}

function savedPalmV2StampFromEditSource(source, seeded) {
  const result = source && source.result ? source.result : {};
  const savedInjection = result.results ? result.results.injection : null;
  const reqOpts = source && source.engineRequest ? source.engineRequest.options : null;
  const hasSavedPalm = Boolean(savedInjection || (seeded && seeded.svcInjection) || (reqOpts && reqOpts.palmInjection));
  if (!hasSavedPalm) return null;
  if (savedInjection && typeof savedInjection.palmPricingV2 === "boolean") return savedInjection.palmPricingV2;
  if (result.pricingMetadata && typeof result.pricingMetadata.palmPricingV2 === "boolean") return result.pricingMetadata.palmPricingV2;
  return false;
}

function isLegacyPalmNutritionEditSource(source, seeded) {
  const result = source && source.result ? source.result : {};
  const savedInjection = result.results ? result.results.injection : null;
  if (result.pricingMetadata && result.pricingMetadata.palmPricingV2 === true) return false;
  if (savedInjection && savedInjection.palmPricingV2 === true) return false;
  if (savedPalmInjectionType(source, seeded, savedInjection) === "nutrition") return true;
  const savedLabel = String((savedInjection && savedInjection.treatmentLabel) || "");
  return /nutrition/i.test(savedLabel) && !/insecticide/i.test(savedLabel);
}

const PALM_SIZE_OPTIONS = [
  { value: "small", label: "Small" },
  { value: "medium", label: "Medium" },
  { value: "large", label: "Large" },
];

const PALM_STATUS_OPTIONS = [
  { value: "healthy_preventive", label: "Healthy preventive" },
  { value: "near_infected", label: "Near infected" },
  { value: "tested_negative_preventive", label: "Tested negative preventive" },
  { value: "symptomatic", label: "Symptomatic" },
  { value: "tested_positive", label: "Tested positive" },
  { value: "infected", label: "Infected" },
];

const PALM_LAB_TEST_OPTIONS = [
  { value: "none", label: "None (no UF lab test)" },
  { value: "pool", label: "Pooled sample (UF IFAS pass-through)" },
  { value: "individual", label: "Individual palm samples (per-palm UF IFAS pass-through)" },
];

function hydratedPalmLabTestMode(d) {
  const inp = d && d.inputs ? d.inputs.palmLabTestMode : null;
  const reqOpts = d && d.engineRequest ? d.engineRequest.options : null;
  const reqMode = reqOpts && reqOpts.palmInjection ? reqOpts.palmInjection.labTestMode : null;
  const resInj = d && d.result && d.result.results ? d.result.results.injection : null;
  const mode = inp || reqMode || (resInj ? resInj.labTestMode : null);
  return mode === "pool" || mode === "individual" || mode === "none" ? mode : "none";
}

function palmTreatmentSpecificFields(form, treatmentType, palmPricingV2Available) {
  if (treatmentType === "nutrition") {
    return { appsPerYear: parsePositiveInteger(form.palmAppsPerYear) || 1 };
  }
  if (treatmentType === "fungal") {
    return {
      diagnosisConfirmed: !!form.palmDiagnosisConfirmed,
      selectedProduct: form.palmSelectedProduct || "PHOSPHO-Jet",
      intervalMonths: parsePositiveNumber(form.palmIntervalMonths),
    };
  }
  if (treatmentType === "lethalBronzing") {
    const hasLab = palmPricingV2Available || (form.palmLabTestMode && form.palmLabTestMode !== "none");
    return {
      palmStatus: form.palmStatus || "healthy_preventive",
      ...(hasLab ? { labTestMode: form.palmLabTestMode || "none" } : {}),
    };
  }
  if (treatmentType === "treeAge") {
    return {
      dbhInches: parsePositiveNumber(form.palmDbhInches),
      product: form.palmProduct || "Tree-Age G-4",
      licensedApplicator: !!form.palmLicensedApplicator,
    };
  }
  if (treatmentType === "insecticide") {
    return {
      highDose: !!form.palmHighDose,
      largeDiameter: !!form.palmLargeDiameter,
      nonstandardProduct: !!form.palmNonstandardProduct,
    };
  }
  return {};
}

function buildPalmInjectionRequestOption(form, palmTreatmentCount, palmPricingV2Available) {
  const treatmentType = form.palmTreatmentType || "insecticide";
  const customPrice = parsePositiveNumber(form.palmCustomPricePerPalm);
  return {
    selected: true,
    treatmentType,
    // Keep property-derived palmCount separate until staff confirms how many palms need treatment.
    ...(palmTreatmentCount
      ? { palmCount: palmTreatmentCount, measurements: { palmCount: palmTreatmentCount } }
      : {}),
    palmSize: form.palmSize || "medium",
    ...palmTreatmentSpecificFields(form, treatmentType, palmPricingV2Available),
    ...(customPrice ? { customPricePerPalm: customPrice } : {}),
  };
}

function LethalBronzingFields({ palmPricingV2Available, palmLabTestMode }) {
  const showLabSelector = palmPricingV2Available || (palmLabTestMode && palmLabTestMode !== "none");
  return (
    <div className={showLabSelector ? "grid grid-cols-1 sm:grid-cols-2 gap-3" : undefined}>
      <Field label="Palm status" id="estimate-palmStatus" className="mb-4">
        <SelectV2 k="palmStatus" options={PALM_STATUS_OPTIONS} />
      </Field>
      {showLabSelector && (
        <Field label="UF Lethal Bronzing Lab Test" id="estimate-palmLabTestMode" className="mb-4">
          <SelectV2 k="palmLabTestMode" options={PALM_LAB_TEST_OPTIONS} />
        </Field>
      )}
    </div>
  );
}

function fleaExteriorSourceLabel(source) {
  return FLEA_EXTERIOR_SOURCE_OPTIONS.find((option) => option.value === source)?.label || "Unknown";
}

function getFleaExteriorPreview(areaSqFt, source, fleaPricingConfig) {
  const area = Math.max(0, Math.round(Number(areaSqFt) || 0));
  const normalizedSource = FLEA_EXTERIOR_SOURCE_OPTIONS.some((option) => option.value === source)
    ? source
    : "UNKNOWN";
  const exteriorConfig = fleaPricingConfig?.exterior || {};
  const maxSqFt = Number(exteriorConfig.maxSqFt ?? exteriorConfig.max_sqft);
  const tiers = Array.isArray(exteriorConfig.tiers) ? exteriorConfig.tiers : [];
  const customQuoteWarning = Number.isFinite(maxSqFt)
    ? `Properties above ${maxSqFt.toLocaleString()} sq ft require a custom quote due to product volume and treatment time.`
    : "Properties above the configured exterior flea limit require a custom quote due to product volume and treatment time.";

  if (exteriorConfig.enabled === false || !Number.isFinite(maxSqFt) || !tiers.length) {
    return {
      priceable: false,
      configUnavailable: true,
      warning: "Exterior flea pricing config is unavailable. Generate the estimate for authoritative pricing.",
    };
  }

  if (area <= 0) {
    return {
      priceable: false,
      warning: "Treatable lawn area must be confirmed before exterior flea pricing.",
    };
  }

  if (area > maxSqFt) {
    return {
      priceable: false,
      customQuote: true,
      maxSqFt,
      warning: customQuoteWarning,
    };
  }

  if (normalizedSource === "UNKNOWN") {
    return {
      priceable: false,
      warning: "Exterior flea pricing needs a confirmed treatable lawn area.",
    };
  }

  const tier = tiers.find((item) => area >= Number(item.min) && area <= Number(item.max));
  if (!tier) {
    return {
      priceable: false,
      customQuote: true,
      maxSqFt,
      warning: customQuoteWarning,
    };
  }

  return {
    priceable: true,
    initial: Math.round(Number(tier.initial) || 0),
    followUp: Math.round(Number(tier.followUp ?? tier.followup) || 0),
    total: Math.round(Number(tier.initial) || 0) + Math.round(Number(tier.followUp ?? tier.followup) || 0),
    reviewRequired: normalizedSource === "AI_ESTIMATE",
    warning:
      normalizedSource === "AI_ESTIMATE"
        ? "AI estimate detected. Please confirm before finalizing the quote."
        : null,
  };
}

const AI_SOURCE_LABELS = {
  claude: "Claude",
  openai: "ChatGPT",
  gemini: "Gemini",
};

function normalizeAiSources(sources) {
  const raw = Array.isArray(sources)
    ? sources
    : typeof sources === "string"
      ? sources.split(/[+,]/)
      : [];
  return raw
    .map((source) => String(source || "").trim().toLowerCase())
    .filter(Boolean);
}

function formatAiSources(sources) {
  return normalizeAiSources(sources)
    .map((source) => AI_SOURCE_LABELS[source] || source)
    .join(" + ");
}

function isExpectedAiTimeout(message) {
  return /timed out after \d+ms/i.test(String(message || ""));
}

function buildAiProviderWarnings({ sources, errors = [], providerStatus = {} } = {}) {
  const normalizedSources = normalizeAiSources(sources);
  const warnings = [];
  if (!normalizedSources.includes("openai")) {
    const openaiError = errors.find((error) => error?.source === "openai");
    const openaiStatus = providerStatus.openai;
    if (openaiError?.message) {
      if (!isExpectedAiTimeout(openaiError.message)) {
        warnings.push(`ChatGPT skipped: ${openaiError.message}`);
      }
    } else if (openaiStatus === false || openaiStatus?.configured === false) {
      warnings.push("ChatGPT skipped: OPENAI_API_KEY is not configured");
    } else if (openaiStatus?.available === false) {
      warnings.push("ChatGPT skipped: OpenAI returned no usable analysis");
    }
  }
  return warnings;
}

// A dwelling unit designator anywhere in a typed address (the server's
// unit-scope model reads the same forms; "#" alone counts).

// Commercial suite sizing (owner ruling 2026-09-25,
// server/services/commercial-suite-size/): one-line operator note for the
// Home Sq Ft field when the lookup sized a suite instead of the whole
// building — where the number came from, and the building total for
// context. Returns null when the lookup carries no suite-size result.
// The source labels live in lib/commercialSuiteSize.js, shared with the
// property card.
function commercialSuiteSizeNote(enrichedProfile) {
  const suite = sizedSuite(enrichedProfile);
  if (!suite) return null;
  const sourceLabel = COMMERCIAL_SUITE_SOURCE_LABELS[suite.source] || suite.source;
  const seatsNote = suite.source === "license_seats" && suite.seats != null ? ` (${suite.seats} seats)` : "";
  const buildingNote = Number(enrichedProfile?.suiteBuildingTotalSqFt) > 0
    ? ` Building total ${Number(enrichedProfile.suiteBuildingTotalSqFt).toLocaleString()} sq ft.`
    : "";
  const nameNote = suite.businessName ? ` — ${suite.businessName}` : "";
  const linkNote = suite.source === "listing_verified_text" && suite.url ? ` Listing: ${suite.url} — confirm on site.` : "";
  return `Suite size ${Number(suite.value).toLocaleString()} sq ft — from ${sourceLabel}${seatsNote}.${buildingNote}${nameNote}${linkNote}`;
}

// Read-only roof evidence line (owner 2026-11-19): the county's own roof words
// and the photo's tile-style read, beside the collapsed "TILE roof" above.
// Nothing here is priced yet. Returns null when the lookup carries neither.
// Reads the lookup profile the estimate was built from (engineRequest.profile):
// the engine's echoed E.property does not carry these fields.
function roofEvidenceLine(property) {
  const raw = property?.countyRoofRaw;
  const county = [raw?.material, raw?.structure].filter(Boolean).join(" ");
  const style = ["BARREL", "FLAT"].includes(property?.roofTileStyle)
    ? property.roofTileStyle.toLowerCase()
    : "";
  const parts = [county && `Roof: ${county}`, style && `photo: ${style}`].filter(Boolean);
  return parts.length ? parts.join(" \u00b7 ") : null;
}

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
}

// The turf-relevant slice of the request-profile build, SHARED between
// doGenerate and the stale-imagery /turf-preview effect so the previewed
// number can never drift from the priced one (pre-push P1 #3098 — the
// preview once kept the lookup-time footprint while doGenerate recomputed
// it). Every transform here reaches computeTurfArea through
// translateV2CallToV1Input: dims + bed area (blank field → explicit 0),
// the footprintUnknown clear + footprint recompute, pool/cage (hardscape),
// densities/complexity (turf-factor score), and propertyType (hardscape
// brackets). Service-specific fields (palms, trenching, Bora-Care, slab,
// commercial) stay in doGenerate — they don't feed turf.
// Bait-station footprint prefill from the home sqft. A suite-sized lookup's
// homeSqFt is the suite's own single-story area while the stories box still
// reads the BUILDING, so it is never divided by the building's floors.
// A suite's Stories box is confirmed once the operator typed a count, or it
// still holds a count verified on this address; until then the suite is one
// floor of its own (the lookup's 1 is a default nobody observed).
function suiteStoriesAreConfirmed(form) {
  const stories = Number(form?.stories);
  if (!(stories >= 1)) return false;
  if (form._storiesEdited) return true;
  return Number(form._suiteStoriesVerified) === stories;
}

export function termiteFootprintFromHome(homeSqFt, stories, suiteSized) {
  const sqft = Number(homeSqFt) || 0;
  if (sqft <= 0) return 0;
  const st = suiteSized ? 1 : Math.max(1, Number(stories) || 1);
  return Math.round(sqft / st);
}

// The dimensions the form prices — a blank box is 0 sq ft / 1 story. One
// definition for the priced profile and every reader that must agree with it.
function formDimensions(form) {
  const n = (value, blank) => {
    const v = parseInt(value, 10);
    return Number.isFinite(v) ? v : blank;
  };
  return { homeSqFt: n(form?.homeSqFt, 0), lotSqFt: n(form?.lotSqFt, 0), stories: n(form?.stories, 1) };
}

// Which of the lookup's own dimensions the boxes no longer hold (cleared or
// corrected): the lot, or the building (home sq ft / stories).
function lookupDimsChanged(lookupProfile, dims) {
  const lookup = (key, blank) => Number(lookupProfile?.[key]) || blank;
  return {
    lot: dims.lotSqFt !== lookup("lotSqFt", 0),
    building: dims.homeSqFt !== lookup("homeSqFt", 0) || dims.stories !== lookup("stories", 1),
  };
}

// Turf DERIVED from the lookup's geometry is only as good as that geometry:
// the county-prior seed came from the lot, the building footprint and its
// stories; a vision read clamped to the parcel, from the lot alone. Once the
// boxes no longer hold those values it neither prices nor displays (codex
// r1+r2 P1 #4871); a measured turf entry is separate.
function lookupTurfIsStale(lookupProfile, dims) {
  const changed = lookupDimsChanged(lookupProfile, dims);
  if (lookupProfile?.turfSource === "county_prior") return changed.lot || changed.building;
  if (lookupProfile?.turfCappedToParcel === true || lookupProfile?.turfMethod === "manatee_aerial_pixel") return changed.lot;
  return false;
}

function buildTurfRequestProfile(baseProfile, form) {
  const manualNumber = (value, fallback = 0) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  };
  // The dimension boxes are the operator's answer. The lookup prefills
  // them, so a lookup value reaches pricing THROUGH its box — and a box the
  // operator cleared prices as cleared (0 sq ft; 1 story, the form's own
  // default). Falling back to the lookup here re-priced a number the form
  // no longer showed.
  const dims = formDimensions(form);
  const manualFields = Array.isArray(form._manualFields) ? form._manualFields : [];
  const profile = {
    ...baseProfile,
    homeSqFt: dims.homeSqFt,
    lotSqFt: dims.lotSqFt,
    stories: dims.stories,
    estimatedBedAreaSf: manualNumber(
      form.bedArea,
      Number(baseProfile.estimatedBedAreaSf) || 0,
    ),
    bedAreaSource: manualFields.includes("bedArea") && parseNonNegativeNumber(form.bedArea) !== undefined
      ? "manual" : baseProfile.bedAreaSource,
    // Provenance for the server's footprintSizeEstimated flag (primary
    // review of PR #4840 r7 P2) — an operator who typed into the Home Sq Ft
    // box has entered or CONFIRMED the size, even when the number they
    // typed happens to equal the suite's business-type default. The old
    // server-side check compared the priced value to the default NUMBER,
    // which stayed "estimated" for a confirmed-equal value; this flag
    // survives that case because it tracks the EDIT, not the number.
    _homeSqFtManuallyEdited: !!form._homeSqFtEdited,
  };
  // The translator reads `homeSqFt || squareFootage`: a legacy profile's
  // alias must not re-price a cleared Home Sq Ft box (codex r1 P1 #4871).
  delete profile.squareFootage;
  // Nothing derived from Google Places rides into pricing or the saved
  // estimate: the listed business and its suggestion are shown on this
  // screen only, and flags the lookup took from Places stay behind. Staff's
  // own answer (occupancyAnswer) and the scope fields the server's guard
  // reads stay.
  delete profile.businessIdentity;
  delete profile.serviceScopeSuggestion;
  if (Array.isArray(profile.fieldVerifyFlags)) {
    profile.fieldVerifyFlags = profile.fieldVerifyFlags.filter((flag) => flag?.source !== "google_places");
  }
  // Turf DERIVED from the lookup's lot — the county-prior seed, or a vision
  // read clamped to that parcel — is only as good as that lot. Once the Lot
  // box no longer holds it (cleared or corrected), it must not price
  // (codex r1 P1 #4871); a measured turf entry is separate and unaffected.
  if (lookupTurfIsStale(baseProfile, dims)) {
    delete profile.estimatedTurfSf;
    delete profile.turfSource;
    delete profile.turfCappedToParcel;
    delete profile.countyTurfPriorSf;
  }
  // footprintUnknown (association aggregate, story count unknown): the
  // summed living area over a defaulted story count is NOT a ground-floor
  // footprint — deriving one here would hand pricing the exact fake slab
  // the lookup suppressed (codex P1 #2721). A story count the operator
  // MANUALLY entered supplies exactly the missing datum, so the flag
  // clears and derivation (and footprint-driven pricing) resumes off the
  // corrected value (codex P2 r7 #2721). The edit flag alone is not
  // enough — a cleared/invalid Stories box would fall back to the
  // default and re-derive the fake slab (codex P2 r8 #2721).
  if (
    profile.footprintUnknown === true &&
    form._storiesEdited &&
    Number(form.stories) >= 1
  )
    profile.footprintUnknown = false;
  // Commercial classification follows the FORM, exactly like the pricing
  // request — a lookup-classified commercial corrected to residential (or
  // vice versa) must preview through the same branch it will price through
  // (commercial changes the hardscape model; pre-push P1 #3098). Computed
  // here (before the suite-footprint rule below) rather than only at the
  // bottom of this function, since the footprint rule needs it too.
  const formIsCommercial = isCommercialEstimateInput(form);
  // A suite-sized profile (server/services/commercial-suite-size/): the
  // suite's own footprint is homeSqFt AS-IS — dividing by the BUILDING's
  // story count (profile.stories still reads the building, since a suite
  // has none of its own) would price a 1,400 sq ft suite in a 2-story plaza
  // as a 700 sq ft footprint. Gated on the form STILL being commercial
  // (primary review of PR #4840 r7 P1) — an operator who corrects a
  // false-positive suite lookup to residential must get the ordinary
  // homeSqFt/stories derivation, not the single-story suite rule frozen
  // from the original (wrong) classification.
  // Only while Stories is the untouched lookup default: a confirmed story
  // count divides like any building (Codex #4840 r11 P1).
  // A count verified on this suite address (and still in the box) is
  // confirmed too (Codex #4840 r14 P1).
  const suiteStoriesConfirmed = suiteStoriesAreConfirmed(form);
  if (baseProfile.suiteSize && formIsCommercial && !suiteStoriesConfirmed) {
    profile.footprint = profile.homeSqFt;
  } else if (profile.footprintUnknown !== true) {
    // The footprint follows the Home Sq Ft box too: a cleared box must not
    // leave the lookup's own footprint (spread in above) pricing pest.
    profile.footprint = profile.homeSqFt
      ? Math.round(profile.homeSqFt / (profile.stories || 1))
      : 0;
  }
  profile.pool = form.hasPool === "YES" ? "YES" : "NO";
  profile.poolCage = form.hasPoolCage === "YES" ? "YES" : "NO";
  profile.poolCageSize =
    form.hasPoolCage === "YES" ? form.poolCageSize || "MEDIUM" : "NONE";
  profile.poolCageSizeInferred =
    !!baseProfile.poolCageSizeInferred &&
    !form._poolCageSizeEdited &&
    profile.poolCage === "YES" &&
    profile.poolCageSize === "MEDIUM";
  // A blank Stories box prices the 1-story DEFAULT — stamped as such, never
  // as a staff-entered value, so the engine keeps its stories review
  // (codex r1 P1 #4871).
  profile.storiesSource = !Number.isFinite(parseInt(form.stories, 10))
    ? "default"
    : form._storiesEdited
      ? "manual"
      : baseProfile.storiesSource;
  profile.shrubDensity = form.shrubDensity || profile.shrubDensity;
  profile.treeDensity = form.treeDensity || profile.treeDensity;
  profile.landscapeComplexity =
    form.landscapeComplexity || profile.landscapeComplexity;
  profile.nearWater = form.nearWater === "YES" ? "YES" : "NO";
  profile.nearWaterManualOverride = manualFields.includes("nearWater");
  profile.propertyType = form.propertyType || profile.propertyType;
  // formIsCommercial computed earlier, above the suite-footprint rule.
  profile.isCommercial = formIsCommercial;
  profile.commercialSubtype = formIsCommercial ? form.commercialSubtype || null : null;
  profile.commercialRiskType = formIsCommercial ? form.commercialRiskType || null : null;
  profile.commercialPestCadence = formIsCommercial ? form.commercialPestCadence || null : null;
  profile.commercialInteriorService = formIsCommercial ? form.commercialInteriorService || null : null;
  profile.commercialLawnCadence = formIsCommercial ? form.commercialLawnCadence || null : null;
  profile.treeShrubDensity = formIsCommercial ? form.treeShrubDensity || null : null;
  profile.mosquitoPressure = formIsCommercial ? form.mosquitoPressure || null : null;
  return profile;
}

// Named export purely for direct unit testing (see
// EstimateToolViewV2.commercial-suite-size.test.jsx) — the component's
// default export is unaffected and every other consumer keeps importing it
// the same way.
export { buildTurfRequestProfile };

// Services sized off the home (pest, cockroach, one-time pest, bed bug,
// flea) fall back to a 2,000 sq ft house when no home size reaches the
// engine, and mark that line footprintWasDefaulted. A PRICED line carrying
// the mark is a guess at the customer's price. Two lines carrying it are
// not: a quote-required line (no price at all) and an operator fee override
// (priceOverridden — the typed amount prices, the defaulted bracket is
// unused, codex r1 P2). Bed bug and flea land in specItems (codex r1 P1).
function linesPricedOnGuessedHomeSize(result) {
  return [
    ...(result?.recurring?.services || []),
    ...(result?.oneTime?.items || []),
    ...(result?.oneTime?.specItems || []),
  ].filter((line) => line?.footprintWasDefaulted === true && !line.quoteRequired && line.priceOverridden !== true);
}

// One unit inside a building (a unit-address lookup), for as long as the
// form still types it a condo — staff correcting the type to a whole
// structure takes it out of unit scope (codex r5 P2 #4862).
function isUnitScopedForm(form) {
  return !!form?._unitLookup && /^condo/i.test(String(form?.propertyType || ""));
}

// The server refuses to price a business-identified address whose scope
// question is still open (409 COMMERCIAL_SCOPE_UNRESOLVED, carrying the
// question in metadata). Returns the question, or null for any other failure.
async function scopeUnresolvedQuestion(response) {
  if (response?.status !== 409) return null;
  try {
    const data = await response.clone().json();
    return data?.code === "COMMERCIAL_SCOPE_UNRESOLVED"
      ? (data.metadata?.question || SCOPE_QUESTION) : null;
  } catch {
    return null;
  }
}

async function summarizeEstimateResponseFailure(response, fallbackLabel) {
  try {
    const data = await response.clone().json();
    if (data?.error) return data.error;
    if (data?.message) return data.message;
  } catch {
    try {
      const text = await response.text();
      if (text) return text;
    } catch {
      /* ignore */
    }
  }
  return `${fallbackLabel}: ${response.status}`;
}

function estimatePreviewUrlFromSave(data) {
  if (data?.token) {
    return `${window.location.origin}/estimate/${encodeURIComponent(data.token)}`;
  }
  return data?.viewUrl || null;
}

// The server recomputes the authoritative price on save (pricing-constant
// changes, existing-customer combined-tier fold). A difference from the
// client preview needs the operator's eyes: banner after a draft save,
// blocking confirm before an edit-mode publish or a send.
function serverRecomputeNotice(saveResponse, clientMonthly, clientOnetime) {
  const serverMonthly = Number(saveResponse.monthlyTotal);
  const serverOnetime = Number(saveResponse.onetimeTotal);
  const monthlyDiffers =
    Number.isFinite(serverMonthly) &&
    Math.abs(serverMonthly - (clientMonthly || 0)) >= 0.5;
  const onetimeDiffers =
    Number.isFinite(serverOnetime) &&
    Math.abs(serverOnetime - (clientOnetime || 0)) >= 0.5;
  if (!(monthlyDiffers || onetimeDiffers) || saveResponse.pricingAuthority !== "SERVER") {
    return null;
  }
  return {
    serverMonthly: monthlyDiffers ? serverMonthly : null,
    clientMonthly: monthlyDiffers ? clientMonthly || 0 : null,
    serverOnetime: onetimeDiffers ? serverOnetime : null,
    clientOnetime: onetimeDiffers ? clientOnetime || 0 : null,
  };
}

function describeRecomputeNotice(notice) {
  const parts = [];
  if (notice.serverMonthly != null) {
    parts.push(
      `$${notice.serverMonthly.toFixed(2)}/mo (preview showed $${Number(notice.clientMonthly || 0).toFixed(2)}/mo)`,
    );
  }
  if (notice.serverOnetime != null) {
    parts.push(
      `$${notice.serverOnetime.toFixed(2)} one-time (preview showed $${Number(notice.clientOnetime || 0).toFixed(2)})`,
    );
  }
  return parts.join(", ");
}

// ── Error Boundary ──────────────────────────────────────────────
class EstimateErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error("[EstimateToolViewV2 crash]", error, info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <Card className="p-10 text-center border-alert-fg">
          {" "}
          <div className="text-18 font-medium text-alert-fg mb-3">
            Estimate render error
          </div>{" "}
          <pre className="text-14 text-ink-secondary mb-4 whitespace-pre-wrap text-left max-h-48 overflow-auto">
            {this.state.error.message}
            {"\n"}
            {this.state.error.stack}
          </pre>{" "}
          <Button onClick={() => this.setState({ error: null })}>
            Try Again
          </Button>{" "}
        </Card>
      );
    }
    return this.props.children;
  }
}

// Domain bindings keep the estimate draft in one owner; shared primitives
// provide field associations, focus treatment and control density.
const FormCtx = createContext({});

const CONTACT_FIELDS = new Set([
  "leadId",
  "customerId",
  "customerName",
  "customerPhone",
  "customerEmail",
]);
// Measurements and property facts cannot follow a draft to another address.
// Cadence and service selections remain available for the new property.
const PROPERTY_FORM_FIELDS = [
  "homeSqFt", "lotSqFt", "stories", "unitCount", "propertyType", "isCommercial",
  "commercialSubtype", "commercialRiskType", "hasPool", "hasPoolCage", "poolCageSize",
  "shrubDensity", "treeDensity", "landscapeComplexity", "nearWater", "bedArea", "hedgeLinearFt",
  "palmCount", "largePalmCount", "palmTreatmentCount", "palmDbhInches", "treeCount", "measuredTurfSf",
  "termiteFootprintSqFt", "termitePerimeterLF", "trenchingPerimeterLF",
  "trenchingConcreteLF", "trenchingDirtLF", "boracareSqft", "boracareSurfaceLinearFt",
  "trenchingConcretePct", "trenchingEstimateFromFootprint", "trenchingLabelConfirmed",
  "boracareSurfaceHeightFt", "boracareTreatmentType", "boracareAtticHeight", "boracareAtticDifficulty",
  "preslabSqft", "preslabLabelConfirmed", "plugArea",
  "topDressArea", "fleaExteriorAreaSqFt", "fleaExteriorAreaSource", "fleaExteriorZones",
  "fireAntAreaSqFt", "tickAreaSqFt",
  // Area add-on tiers follow the property's measurements, so they clear with it,
  // and so does the one visit choice for the group.
  "areaAddOns", "areaAddOnVisit",
  "palmDiagnosisConfirmed", "palmLicensedApplicator", "palmHighDose", "palmLargeDiameter",
  "palmNonstandardProduct", "_termiteFootprintAuto", "_suiteSizedLookup", "_suiteStoriesVerified", "_trenchingPerimeterAuto",
  "_boracareSqftAuto", "_preslabSqftAuto", "_palmCountAuto",
  "stingSpecies", "stingTier", "stingRemoval", "stingAggressive", "stingHeight", "stingConfined",
];
const SEND_FIELDS = new Set(["scheduleSend", "scheduledAt"]);
const DELIVERY_OPTION_FIELDS = new Set(["showOneTimeOption", "billByInvoice"]);

// Good / Better / Best (GATE_ESTIMATE_OFFER_TIERS). The calculate result carries
// offerTiersAvailable: true when the office may offer tiers on this estimate
// (a pest + lawn residential recurring program). The box turns on by default
// then; a manual uncheck sets _offerTiersDeclined so a regenerate never
// re-checks it, and a result that is no longer eligible turns it back off.
// Pure: returns the SAME object when nothing changes.
export function nextFormForOfferTiers(form, estimate) {
  const available = estimate?.offerTiersAvailable === true;
  if (available && !form.offerTiers && !form._offerTiersDeclined) {
    return { ...form, offerTiers: true };
  }
  if (!available && form.offerTiers) {
    return { ...form, offerTiers: false };
  }
  return form;
}

const SILVER_BUNDLE_COMPANION_EXCLUSIONS = [
  "svcTs",
  "svcMosquito",
  "svcTermiteBait",
  "svcRodentBait",
  "svcMisting",
  "svcInjection",
];

// 1-tap Silver (10% off) companion offer for residential single-service quotes
// (owner 2026-12-01, pest <-> lawn ladder only; authoritative pricing runs server-side).
export function silverBundleCompanion(
  form = {},
  opts = {},
) {
  const ineligible = !opts.isAdmin
    || opts.moveMode
    || opts.editMoveEstimate
    || (opts.editEstimateId && !opts.editMode)
    || isCommercialEstimateInput(form)
    || SILVER_BUNDLE_COMPANION_EXCLUSIONS.some((k) => Boolean(form[k]));
  if (ineligible) return null;
  if (form.svcPest && !form.svcLawn) {
    return { addKey: "svcLawn", addLabel: "Lawn Care", buttonLabel: "Add Lawn Care (Silver 10% Bundle)" };
  }
  if (form.svcLawn && !form.svcPest) {
    return { addKey: "svcPest", addLabel: "Pest Control", buttonLabel: "Add Pest Control (Silver 10% Bundle)" };
  }
  return null;
}

export function applySilverBundleOption(form = {}, companion = null) {
  if (!companion?.addKey) return form;
  return {
    ...form,
    [companion.addKey]: true,
    showOneTimeOption: false,
    _autoOneTimeOwned: false,
    _offerTiersDeclined: false,
  };
}
// The linked member's current services this quote moves up a tier (owner
// 2026-10-30 option B). The pick keeps the
// latest list (`offered`) and every service staff unticked for this customer
// (`unticked`); a service is ticked when it is offered and not unticked. An
// untick holds until staff tick it again — through a regenerate, a result
// without the list (nothing to offer, or the lookup failed) and a list that
// briefly leaves the service out — so a save can never reprice a service staff
// declined. Another customer's pick never carries. The pick lives in the form
// so a reopened draft saves the same choice.
export function nextFormForTierExtension(form, estimate, customerId) {
  const offered = (estimate?.currentServiceTierOffer?.services || []).map((svc) => svc.key);
  const prior = customerId && form.tierExtensionPick?.customerId === customerId ? form.tierExtensionPick : null;
  if (!offered.length) return (form.tierExtensionPick || null) === prior ? form : { ...form, tierExtensionPick: prior };
  return { ...form, tierExtensionPick: { customerId, offered, unticked: prior ? prior.unticked : [] } };
}
// The one-time pest choice beside a plan (new quotes, owner 2026-11-26): the engine's code-constant mirror (no setting).
// Dead Rodent Removal & Odor Treatment access choices. The values are the engine's tiers
// (reachable | attic | in_wall); the empty value is the placeholder, never a default tier.
const DEAD_ANIMAL_ACCESS_OPTIONS = [
  { value: "", label: "Choose access" },
  { value: "reachable", label: "Easy reach (garage, crawl-space opening, under a cabinet, attic floor near the hatch)" },
  { value: "attic", label: "Attic search (found by smell, insulation moved as needed)" },
  { value: "in_wall", label: "Inside a wall or ceiling (needs an opening) - custom quote" },
];
const DEAD_ANIMAL_ACCESS_VALUES = DEAD_ANIMAL_ACCESS_OPTIONS.map((o) => o.value).filter(Boolean);
// The three rodent-guarantee eligibility confirmations (sanitation is not required, owner 2026-11-23). They are per-job
// affirmations (work actually completed for THIS property), so they must reset
// on a fresh estimate / customer-or-address change / when the guarantee toggle
// is turned off — and any change must invalidate a generated estimate, since
// all three gate whether RODENT_GUARANTEE prices at all.
const RODENT_GUARANTEE_ELIGIBILITY_KEYS = [
  "rgTrappingCompleted",
  "rgExclusionCompleted",
  "rgNoActivityAfterFinalCheck",
];

// Per-job eligibility confirmations that must never survive a property/
// customer identity change or a "next estimate" reset: the rodent-guarantee
// flags plus the bermuda-suppression add-on (its cultivar / season / turf-
// stress / %-infestation eligibility is verified per lawn, never carried to
// another property).
const PER_JOB_ELIGIBILITY_KEYS = [
  ...RODENT_GUARANTEE_ELIGIBILITY_KEYS,
  "bermudaSuppression",
];

const MOSQUITO_PROTOCOL_STEPS = [
  "Inspect shaded foliage, fence lines, lanai perimeter, pool cage edges, drains, planters, and any standing-water source before treatment.",
  "Use a gas-powered backpack sprayer for a directed barrier application to mosquito resting zones. Keep applications off blooms and avoid pollinator activity windows.",
  "Recurring mosquito uses a seasonal 9-visit program or a monthly 12-visit program with pressure-adjusted recurring pricing.",
  "Recommend stations or Bti dunk tablets when breeding sources cannot be fully dumped, drained, or eliminated during the visit.",
  "Document inaccessible water, wind/rain constraints, customer source-reduction notes, and any reinspection trigger on the service record.",
];

function parsePositiveCount(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function oneTimeMosquitoAddonCount(form, field) {
  return form.svcOnetimeMosquito ? parsePositiveCount(form[field]) : 0;
}

function buildMosquitoGenerateOptions(form, isRevising = false) {
  const preserveLegacyRecurring = isRevising && !!form.svcMosquito;
  return {
    mosquitoProgram: form.mosquitoProgram || "monthly12",
    mosquitoStationCount: preserveLegacyRecurring ? parsePositiveCount(form._legacyRecurringMosquitoStationCount) : 0,
    mosquitoDunkCount: preserveLegacyRecurring ? parsePositiveCount(form._legacyRecurringMosquitoDunkCount) : 0,
    oneTimeMosquitoStationCount: oneTimeMosquitoAddonCount(form, "mosquitoStationCount"),
    oneTimeMosquitoDunkCount: oneTimeMosquitoAddonCount(form, "mosquitoDunkCount"),
  };
}

function normalizeRecommendedMosquitoProgram(raw) {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "monthly12" || val === "monthly") return "monthly12";
  if (val === "seasonal9" || val === "seasonal") return "seasonal9";
  return null;
}

function mosquitoMonthlyRecommendationDetail(reasons = []) {
  const labels = [
    [reasons.includes("heavy_trees"), "heavy tree cover"],
    [reasons.includes("pressure_at_or_above_1_30"), "elevated mosquito pressure (1.3x+)"],
    [reasons.includes("water_multiplier_at_or_above_1_20"), "water adjacency pressure"],
  ].filter(([on]) => on).map(([, text]) => text);
  if (labels.length > 0) return `Recommended for ${labels.join(" and ")}.`;
  return "Recommended by the mosquito pricer for this property.";
}

function confirmedOutdoorMosquitoArea(profile, form) {
  if (!profile || profile.turfObservation !== "unobservable") return 0;
  const raw = form && form.measuredTurfSf !== undefined && String(form.measuredTurfSf).trim() !== ""
    ? form.measuredTurfSf
    : profile.measuredTurfSf;
  const turfRaw = raw !== undefined && raw !== null && String(raw).trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(turfRaw) || turfRaw < 0) return 0;
  const bedRaw = Number(profile.estimatedBedAreaSf);
  return turfRaw + (Number.isFinite(bedRaw) && bedRaw > 0 ? bedRaw : 0);
}

function resolveMosquitoPricerRecommendation(form, estimate, enrichedProfile) {
  const serverMeta = estimate?.results?.mqMeta;
  const serverRecommended = normalizeRecommendedMosquitoProgram(serverMeta?.recommendedProgram);
  if (serverRecommended) {
    return {
      recommendedProgram: serverRecommended,
      reasons: Array.isArray(serverMeta?.recommendationReasons) ? serverMeta.recommendationReasons : [],
    };
  }
  const reqProfile = buildTurfRequestProfile(enrichedProfile || {}, form);
  const confirmedArea = confirmedOutdoorMosquitoArea(reqProfile, form);
  return recommendClientMosquitoProgram({
    lotSqFt: Number(reqProfile.lotSqFt) || 0,
    homeSqFt: Number(reqProfile.homeSqFt) || 0,
    stories: Number(reqProfile.stories) || 1,
    footprint: Number(reqProfile.footprint) || 0,
    mosquitoTreatableSqFt: confirmedArea > 0 ? confirmedArea : undefined,
    propertyType: reqProfile.propertyType,
    treeDensity: reqProfile.treeDensity || "MODERATE",
    landscapeComplexity: reqProfile.landscapeComplexity || "MODERATE",
    hasPool: reqProfile.pool === "YES",
    hasPoolCage: reqProfile.poolCage === "YES",
    nearWater: reqProfile.nearWater === "YES",
    nearWaterManualOverride: reqProfile.nearWaterManualOverride === true,
    hasDock: reqProfile.hasDock === true,
    waterDistance: reqProfile.waterDistance,
    waterProximity: reqProfile.waterProximity,
  });
}

function buildMosquitoRecommendations(form, estimate = null, enrichedProfile = null) {
  const isMosquitoSelected = !!form.svcMosquito || !!form.svcOnetimeMosquito;
  if (!isMosquitoSelected) return [];

  const waterPressure = form.nearWater === "YES";
  const poolPressure = form.hasPool === "YES" || form.hasPoolCage === "YES";
  const recommendations = [];

  if (
    form.svcMosquito &&
    form.mosquitoProgram !== "monthly12" &&
    !isCommercialEstimateInput(form)
  ) {
    const pricerRec = resolveMosquitoPricerRecommendation(form, estimate, enrichedProfile);
    if (pricerRec.recommendedProgram === "monthly12") {
      recommendations.push({
        key: "monthly12",
        label: "Use monthly mosquito program",
        detail: mosquitoMonthlyRecommendationDetail(pricerRec.reasons),
        apply: { mosquitoProgram: "monthly12" },
      });
    }
  }

  if (form.svcOnetimeMosquito) {
    if ((waterPressure || poolPressure) && Number(form.mosquitoStationCount || 0) < 2) {
      recommendations.push({
        key: "stations",
        label: "Add 2 mosquito stations",
        detail: "Use when breeding sources cannot be fully removed or accessed.",
        apply: { mosquitoStationCount: "2" },
      });
    }
    if (waterPressure && Number(form.mosquitoDunkCount || 0) < 4) {
      recommendations.push({
        key: "dunks",
        label: "Add 4 Bti dunk tablets",
        detail:
          "Use for drains, planters, or non-potable standing water where labeled.",
        apply: { mosquitoDunkCount: "4" },
      });
    }
  }

  return recommendations;
}

export { buildMosquitoRecommendations, buildMosquitoGenerateOptions, hydratedRecurringMosquitoAddonFields };

// deferInvoiceTotals: the commercial-proposal handoff saves a manual-quote
// draft whose totals are zero until the proposal line items are authored —
// the proposal PUT recomputes the billable totals immediately after, so the
// zero-total bill-by-invoice guard below would block that flow at the save.
function validateDeliveryOptions(form, estimate, { deferInvoiceTotals = false } = {}) {
  const oneTimeAmount = oneTimePestChoiceAmountForPreview(estimate?.results, form)
    || Number(estimate?.oneTime?.total || 0);
  const recurringAmount = Math.max(
    Number(estimate?.recurring?.grandTotal || 0),
    Number(estimate?.recurring?.monthlyTotal || 0),
    Number(estimate?.recurring?.annualAfterDiscount || 0),
  );
  if (form.showOneTimeOption) {
    const nonPestRecurring = nonPestRecurringServicesForDelivery(estimate);
    if (nonPestRecurring.length > 0) {
      return `Offer one-time option is only supported for pest-only recurring estimates. Remove ${nonPestRecurring.join(", ")} or turn off the one-time choice.`;
    }
    if (!hasPestRecurringServiceForDelivery(estimate)) {
      return "Offer one-time option requires recurring pest pricing on the generated estimate.";
    }
    if (oneTimeAmount <= 0) {
      return "Offer one-time option requires a one-time total on the generated estimate.";
    }
  }
  if (form.billByInvoice && !deferInvoiceTotals && oneTimeAmount <= 0 && recurringAmount <= 0) {
    return "Bill by invoice requires a billable recurring or one-time total.";
  }
  return null;
}

function estimateRequiresQuote(value, depth = 0) {
  if (!value || depth > 12) return false;
  if (Array.isArray(value)) {
    return value.some((item) => estimateRequiresQuote(item, depth + 1));
  }
  if (typeof value !== "object") return false;
  if (value.quoteRequired === true || value.requiresCustomQuote === true) {
    return true;
  }
  return Object.values(value).some((item) => estimateRequiresQuote(item, depth + 1));
}

function nonPestRecurringServicesForDelivery(estimate) {
  const rows = Array.isArray(estimate?.recurring?.services)
    ? estimate.recurring.services
    : [];
  const seen = new Set();
  return rows
    .filter((service) => {
      const label = String(
        service?.displayName || service?.name || service?.label || service?.service || "",
      );
      const key = String(service?.service || "").toLowerCase();
      return label && !label.toLowerCase().includes("pest") && !key.includes("pest");
    })
    .map((service) => service.displayName || service.name || service.label || service.service)
    .filter((label) => {
      const key = String(label || "").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function firstPositivePreviewNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function hasPestRecurringServiceForDelivery(estimate) {
  const rows = Array.isArray(estimate?.recurring?.services)
    ? estimate.recurring.services
    : [];
  const rowHasPestPrice = rows.some((service) => {
    const label = String(
      service?.displayName || service?.name || service?.label || service?.service || "",
    ).toLowerCase();
    const key = String(service?.service || "").toLowerCase();
    if (!label.includes("pest") && !key.includes("pest")) return false;
    return firstPositivePreviewNumber(
      service.mo,
      service.monthly,
      service.monthlyTotal,
      service.ann,
      service.annual,
      service.annualTotal,
      service.perTreatment,
      service.perApp,
      service.perVisit,
      service.pa,
      service.price,
      service.amount,
    ) > 0;
  });
  if (rowHasPestPrice) return true;
  const tiers = Array.isArray(estimate?.results?.pestTiers)
    ? estimate.results.pestTiers
    : [];
  return tiers.some((tier) => firstPositivePreviewNumber(
    tier.pa,
    tier.perApp,
    tier.perVisit,
    tier.perTreatment,
    tier.mo,
    tier.monthly,
    tier.ann,
    tier.annual,
  ) > 0);
}

function rowLooksQuarterlyPestTier(tier = {}) {
  const label = String(tier.label || tier.name || tier.frequency || "").toLowerCase();
  const apps = Number(tier.apps || tier.v || tier.visitsPerYear || tier.frequency);
  return label.includes("quarter") || (Number.isFinite(apps) && apps > 0 && apps <= 4);
}

function pestTierPerAppForOneTimeChoice(tier = {}) {
  if (!tier || typeof tier !== "object") return null;
  const explicit = firstPositivePreviewNumber(
    tier.pa,
    tier.perApp,
    tier.perVisit,
    tier.perTreatment,
  );
  if (explicit) return explicit;
  const apps = firstPositivePreviewNumber(tier.apps, tier.v, tier.visitsPerYear);
  const monthly = firstPositivePreviewNumber(tier.mo, tier.monthly);
  if (apps && monthly) return Math.round(((monthly * 12) / apps) * 100) / 100;
  const annual = firstPositivePreviewNumber(tier.ann, tier.annual);
  if (apps && annual) return Math.round((annual / apps) * 100) / 100;
  return null;
}

function oneTimePestChoiceAmountFromTier(tier = {}) {
  if (!tier || typeof tier !== "object") return null;
  const perApp = pestTierPerAppForOneTimeChoice(tier);
  if (!perApp) return null;
  return oneTimePestNewRuleChoice(perApp);
}

function oneTimePestChoiceAmountForPreview(R = {}, form = {}) {
  const tiers = Array.isArray(R?.pestTiers) ? R.pestTiers : [];
  const selected = selectedPestTierForPreview(R, form);
  const tier = tiers.find(rowLooksQuarterlyPestTier) || selected;
  return oneTimePestChoiceAmountFromTier(tier);
}

function parseNonNegativeInteger(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parsePositiveInteger(value) {
  if (value === undefined || value === null || String(value).trim() === "") return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function hasInvalidPositiveInteger(value) {
  return value !== undefined && value !== null && String(value).trim() !== "" && parsePositiveInteger(value) === undefined;
}

function parsePositiveNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseNonNegativeNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const parsed = parsePositiveNumber(value);
    if (parsed) return parsed;
  }
  return undefined;
}

// The satellite analyzer emits SPARSE for low vegetation density; the form
// dropdowns and pricing engine only know LIGHT/MODERATE/HEAVY.
function normalizeDensityValue(value) {
  const v = String(value || "").toUpperCase();
  if (v === "SPARSE") return "LIGHT";
  return ["LIGHT", "MODERATE", "HEAVY"].includes(v) ? v : undefined;
}

function lookupTermiteFootprintSqFt(data = {}) {
  // Association aggregates with unknown stories publish footprintUnknown —
  // deriving homeSqFt/stories here would prefill a summed-living-area
  // "slab" the lookup explicitly refused to claim (codex P1 #2721).
  if (data.footprintUnknown === true) return undefined;
  // One unit inside a building: its living area is interior floor space,
  // never a slab/attic/perimeter to price termite work from (codex r2 P1
  // #4862).
  if (data.residentialUnitLookup) return undefined;
  const explicitFootprint = firstPositiveNumber(
    data.footprint,
    data.footprintSqFt,
    data.footprint_sqft,
    data.buildingFootprintSqFt,
    data.building_footprint_sqft,
    data.structureFootprintSqFt,
    data.structure_footprint_sqft,
  );
  if (explicitFootprint) return explicitFootprint;

  const stories = firstPositiveNumber(data.stories, data.storyCount, data.story_count);
  const livingArea = firstPositiveNumber(
    data.livingAreaSqFt,
    data.living_area_sqft,
    data.homeSqFt,
    data.home_sqft,
  );
  return stories && livingArea
    ? Math.round(livingArea / Math.max(1, stories))
    : undefined;
}

function formatSqFt(value) {
  const n = parseNonNegativeInteger(value);
  return n === null ? "unknown" : `${n.toLocaleString()} sf`;
}

function serviceDetailText(item = {}) {
  const baseParts = [
    item.detail || item.det || item.note || "",
    item.exteriorDetail || "",
    item.warning || "",
    ...(Array.isArray(item.warnings) ? item.warnings : []),
  ].filter(Boolean);
  const quoteDetail = item.quoteRequired || item.requiresCustomQuote
    ? quoteRequiredReasonNote(item, baseParts.join(" · "))
    : "";
  const parts = [...baseParts, quoteDetail].filter(Boolean);
  const unique = [];
  for (const part of parts) {
    if (unique.includes(part)) continue;
    if (unique.some((existing) => existing.includes(part))) continue;
    unique.push(part);
  }
  return unique.join(" · ");
}

// A misting row that priced on a fallback (a blank or invalid layout input) carries its
// reasons without being a manual quote; the rep must see them to correct the input.
function mistingReasonNotes(item = {}) {
  if (item.service !== "mosquito_misting" || item.quoteRequired) return [];
  return (Array.isArray(item.manualReviewReasons) ? item.manualReviewReasons : []).map(humanizeQuoteReason).filter(Boolean);
}

// The misting Nozzles field, with the "Design on map" button under it when GATE_MISTING_LAYOUT_DESIGNER is on.
// Off, it returns the field untouched, so the screen is unchanged.
function MistingNozzlesCell({ withDesigner, onDesign, children }) {
  if (!withDesigner) return children;
  return (
    <div>
      {children}
      <Button variant="secondary" data-testid="misting-design-on-map" onClick={onDesign}>Design on map</Button>
    </div>
  );
}

function InputV2({ k, id = `estimate-${k}`, ...rest }) {
  const { form, set } = useContext(FormCtx);
  return <Input id={id} value={form[k] ?? ""} onChange={(e) => set(k, e.target.value)} {...rest} />;
}

const POOL_CAGE_SIZE_OPTIONS = [
  { value: "SMALL", label: "Small (+$5)" },
  { value: "MEDIUM", label: "Medium (+$8)" },
  { value: "LARGE", label: "Large (+$12)" },
  { value: "OVERSIZED", label: "Oversized (+$18)" },
];

// GATE_CAGE_TWO_SIZES: with two sizes the box offers Medium and Large. A Small or Oversized
// that was LOADED from an existing estimate stays listed (even after the operator moves away,
// so they can return to the saved value); a fresh pick of either is coerced by the tool.
// Gate off or unknown = all four, as before.
function poolCageSizeOptions(twoSizes, loadedSize) {
  if (!twoSizes) return POOL_CAGE_SIZE_OPTIONS;
  return POOL_CAGE_SIZE_OPTIONS.filter((o) => o.value === "MEDIUM" || o.value === "LARGE" || o.value === loadedSize);
}

// A Small or Oversized read as two sizes. Medium and Large are also two-size words, so a size whose
// source is not a four-size lookup keeps them.
const POOL_CAGE_TWO_SIZE_OF = { SMALL: "MEDIUM", OVERSIZED: "LARGE" };

// The two-size reading of a FOUR-size lookup's cage (a profile without poolCageLegacySize, from a lookup
// made while the gate was off): the county area first (Medium up to 1,000 sq ft, Large above), else its
// four-size answer (Small, Medium and Large read Medium, Oversized reads Large). Null for a two-size
// lookup (it carries the key; the caller also skips a lookup whose own meta said two sizes), which is
// already two sizes, and for no cage answer. Mirrors twoSizeOf in
// server/services/property-lookup/cage-sizes.js; the client cannot import it.
const POOL_CAGE_TWO_SIZES_MEDIUM_MAX_SQFT = 1000;
function lookupTwoSizeCage(lookupProfile) {
  if (!lookupProfile || Object.prototype.hasOwnProperty.call(lookupProfile, "poolCageLegacySize")) return null;
  const area = Number(lookupProfile.poolCageSqft);
  if (Number.isFinite(area) && area > 0) return area <= POOL_CAGE_TWO_SIZES_MEDIUM_MAX_SQFT ? "MEDIUM" : "LARGE";
  const four = String(lookupProfile.poolCageSize || "").toUpperCase();
  if (four === "OVERSIZED") return "LARGE";
  return ["SMALL", "MEDIUM", "LARGE"].includes(four) ? "MEDIUM" : null;
}

function SelectV2({ k, options, id = `estimate-${k}`, ...rest }) {
  const { form, set } = useContext(FormCtx);
  return <Select id={id} value={form[k] ?? ""} onChange={(e) => set(k, e.target.value)} {...rest}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </Select>;
}

// Whole-home rodent seal (GATE_EXCLUSION_WHOLE_HOME): the point types the tech looks at.
// The keys are saved on the estimate as exclusionChecklist; the counts stay in the count fields.
const EXCLUSION_CHECKLIST_POINTS = [
  { key: "roof_returns_joints", label: "Roof returns and joints" },
  { key: "plumbing_vent_stacks", label: "Plumbing vent stacks" },
  { key: "ac_line_set_wall_penetrations", label: "AC line set and wall penetrations" },
  { key: "dryer_bath_kitchen_exhaust_j_vents", label: "Dryer, bath and kitchen exhaust vents and J-vents" },
  { key: "soffit_gaps_soffit_fascia_joints", label: "Soffit gaps and soffit-to-fascia joints" },
  { key: "gable_ridge_vents", label: "Gable and ridge vents" },
  { key: "eave_gaps", label: "Eave gaps" },
  { key: "garage_door_corners_weather_seal", label: "Garage door corners and weather seal" },
  { key: "chimney_flue", label: "Chimney or flue" },
  { key: "other_utility_penetrations", label: "Other utility penetrations" },
];

// A new estimate never inherits the last customer's seal scope or checked points.
export function exclusionScopeReset() {
  return { exclSealScope: "spot", exclusionChecklist: [] };
}

// A saved Whole home pick cannot be regenerated while the server has not confirmed the gate is on
// (the read is pending or failed, or the gate is off): the request would silently price a spot seal
// and drop the included guarantee. Returns the reason shown to staff, or "" when generating is fine.
export function wholeHomeRegenerateBlock(form, available) {
  if (!form?.svcExclusion || form.exclSealScope !== "whole_home" || available === true) return "";
  return "Whole home seal is not confirmed available yet, so this estimate would price as a spot seal. Wait for it to load, or change Seal scope to Spot seal.";
}

// Roof style (GATE_EXCLUSION_ROOF_STYLE_PRICING): the technician's one-tap answer on site. Nothing tapped = today's price.
// A new estimate, and a new property or customer, never inherits the last one's pick or eave feet.
export const ROOF_STYLE_OPTIONS = [
  { value: "", label: "Not confirmed" },
  { value: "shingle", label: "Shingle" },
  { value: "flat_tile", label: "Flat tile" },
  { value: "barrel_tile", label: "Barrel tile" },
  { value: "metal", label: "Metal" },
  { value: "other", label: "Other" },
];
export function roofStyleReset() {
  return { exclRoofStyle: "", exclBarrelEaveFt: "" };
}

// The Roof/High points label. A home of two or more stories adds 30% to these points (rodent exclusion, owner 2026-11-26);
// the label names the base rate and the rise so it never shows a rate the engine will not charge.
export function exclusionRoofHighLabel(form, exclusionPricingV2 = false) {
  const tile = ["flat_tile", "barrel_tile"].includes(form?.exclRoofStyle);
  const twoStory = Number(form?.stories) >= 2;
  const storyText = exclusionPricingV2 ? "+50% two-story" : "+30% two-story";
  const tileText = exclusionPricingV2 ? "1.5x tile rate applies" : "tile rate applies";
  if (tile) return twoStory ? `Roof/High — ${tileText}, ${storyText}` : `Roof/High — ${tileText}`;
  return twoStory ? `Roof/High — $150/pt, ${storyText}` : "Roof/High — $150/pt";
}

// A saved roof style pick cannot be regenerated while the server has not confirmed the gate is on: the request would
// drop the pick and price as if nothing was tapped. Returns the reason shown to staff, or "" when generating is fine.
export function roofStyleRegenerateBlock(form, available) {
  if (!form?.svcExclusion || !form.exclRoofStyle || available === true) return "";
  return "Roof style pricing is not confirmed available yet, so this estimate would price without the roof style. Wait for it to load, or set Roof style to Not confirmed.";
}

// The Roof style choice. The county roof words and the photo read show as a suggestion only; they never set a price.
// Barrel tile also asks for the eave feet; with none entered the closure line is not priced.
function ExclusionRoofStyle({ evidence = null, blockedReason = "" }) {
  const { form } = useContext(FormCtx);
  const barrel = form.exclRoofStyle === "barrel_tile";
  const needsFeet = barrel && !(Number(form.exclBarrelEaveFt) > 0);
  return (
    <>
      <Field label="Roof style (confirm on site)" id="estimate-exclRoofStyle" className="mb-4">
        <SelectV2 k="exclRoofStyle" options={ROOF_STYLE_OPTIONS} />
      </Field>
      {evidence && <div className="text-14 text-zinc-600" data-testid="exclusion-roof-suggestion">Suggestion only, not used for the price. {evidence}</div>}
      {blockedReason && <div className="text-14 text-zinc-600" data-testid="exclusion-roof-style-blocked">{blockedReason}</div>}
      {form.exclRoofStyle === "flat_tile" || barrel ? (
        <div className="text-14 text-zinc-600" data-testid="exclusion-tile-note">Tile roofs raise roof/high points by the Settings tile rate.</div>
      ) : null}
      {barrel && (
        <Field label="Eave to close — ft ($12/ft, $395 minimum)" id="estimate-exclBarrelEaveFt" className="mb-4">
          <InputV2 k="exclBarrelEaveFt" type="number" min="0" />
        </Field>
      )}
      {needsFeet && <div className="text-14 text-zinc-600" data-testid="exclusion-barrel-needs-measurement">The barrel closure needs a measurement. Enter the feet of eave, or no closure line is priced.</div>}
    </>
  );
}

// The included re-entry guarantee a generated whole-home quote carries: its yearly renewal price.
function wholeHomeGuaranteeRenewal(estimate) {
  const rows = [...(estimate?.oneTime?.items || []), ...(estimate?.oneTime?.specItems || [])];
  const row = rows.find((r) => hasIncludedReentryGuarantee(r));
  return row ? { renewal: Number(row.guaranteeRenewalPrice) || null } : null;
}

// The Seal scope choice and, for Whole home, the point checklist and the included guarantee note.
function useExclusionPricingV2(wholeHomeOn, editMode, form, setForm) {
  const [available, setAvailable] = useState(false);
  const touchedRef = useRef(false);
  const contextKey = `${form.address || ""}|${form.customerId || ""}|${form.leadId || ""}|${form.propertyId || ""}`;
  const prevContextRef = useRef(contextKey);
  useEffect(() => {
    if (prevContextRef.current !== contextKey) {
      prevContextRef.current = contextKey;
      touchedRef.current = false;
    }
    if (!form.svcExclusion) { touchedRef.current = false; return; }
    if (available && wholeHomeOn && !editMode && !isCommercialEstimateInput(form) && form.exclSealScope === "spot" && !touchedRef.current) {
      setForm((f) => (f.svcExclusion && f.exclSealScope === "spot" ? { ...f, exclSealScope: "whole_home" } : f));
    }
  }, [available, wholeHomeOn, editMode, contextKey, form, setForm]);
  return { available, setAvailable, markTouched: () => { touchedRef.current = true; } };
}

function ExclusionSealScope({ estimate, blockedReason = "", commercial = false, exclusionPricingV2 = false }) {
  const { form, set } = useContext(FormCtx);
  const picked = Array.isArray(form.exclusionChecklist) ? form.exclusionChecklist : [];
  const guarantee = form.exclSealScope === "whole_home" ? wholeHomeGuaranteeRenewal(estimate) : null;
  return (
    <>
      <Field label="Seal scope" id="estimate-exclSealScope" className="mb-4">
        <SelectV2
          k="exclSealScope"
          options={[
            { value: "spot", label: "Spot seal — the active points" },
            { value: "whole_home", label: commercial ? "Whole home" : "Whole home — every point, 1-year re-entry guarantee included" },
          ]}
        />
      </Field>
      {blockedReason && <div className="text-14 text-zinc-600" data-testid="exclusion-whole-home-blocked">{blockedReason}</div>}
      {form.exclSealScope === "whole_home" && (
        <div data-testid="exclusion-whole-home" className="space-y-2">
          <p className="text-14 text-zinc-400 font-medium">Check these points (enter the counts below)</p>
          {EXCLUSION_CHECKLIST_POINTS.map(({ key, label }) => (
            <Checkbox
              key={key}
              id={`estimate-exclusionChecklist-${key}`}
              label={label}
              checked={picked.includes(key)}
              onChange={() => set("exclusionChecklist", picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key])}
            />
          ))}
          {commercial ? (
            // The engine sends commercial exclusion to a manual quote: no whole-home price or guarantee to promise.
            <div className="text-14 text-zinc-600" data-testid="exclusion-commercial-note">Commercial: manual quote</div>
          ) : (
            <div className="text-14 text-zinc-600" data-testid="exclusion-guarantee-note">
              1-year re-entry guarantee included
              {guarantee?.renewal ? ` — renews at $${guarantee.renewal} a year.` : " — the renewal price shows once the estimate is generated."}
              {exclusionPricingV2 ? " $75 rodent inspection credited same day." : ""}
            </div>
          )}
        </div>
      )}
    </>
  );
}

function CheckboxV2({ k, label }) {
  const { form, toggle } = useContext(FormCtx);
  return <div className="mb-1"><Checkbox id={`estimate-${k}`} label={label} checked={!!form[k]} onChange={() => toggle(k)} /></div>;
}

// Section header within the Create Estimate form.
function PanelTitle({ children, description }) {
  return (
    <>
      {" "}
      <h3
        className="text-18 font-medium text-zinc-900 mt-0 mb-3"
      >
        {children}
      </h3>
      {description && (
        <p className="text-14 text-zinc-600 mb-5 leading-snug">{description}</p>
      )}
    </>
  );
}

// Sub-group header inside the Services panel (Recurring / One-Time /
// Lawn / Termite / Pest / Rodent). Matches PanelTitle so the whole
// Create Estimate form reads as one visual family.
function SubGroupLabel({ children, className }) {
  return (
    <h4
      className={cn("text-16 font-medium text-zinc-900 mt-4 mb-2", className)}
    >
      {children}
    </h4>
  );
}

function StatusLine({ status }) {
  if (!status?.type) return null;
  const isErr = status.type === "err";
  return (
    <ActionFeedback error={isErr}
      className={cn(
        " text-14 px-3 py-2 rounded-xs mb-3 whitespace-pre-line border-hairline",
        isErr
          ? "bg-alert-bg text-alert-fg border-alert-fg"
          : "bg-zinc-50 text-ink-secondary border-zinc-200",
      )}
    >
      {status.msg}
    </ActionFeedback>
  );
}

// Tier grid + row (monochrome).
function TierGridV2({ children }) {
  return <div className="grid gap-2">{children}</div>;
}

function TierRowV2({
  name,
  detail,
  price,
  recommended,
  dimmed,
  onSelect,
  selected,
}) {
  const clickable = !!onSelect;
  return (
    <div
      onClick={onSelect}
      title={clickable ? "Click to select this frequency" : undefined}
      className={cn(
        "grid items-center rounded-sm transition-colors px-4 py-3 border-hairline",
        "grid-cols-[120px_1fr_110px] gap-3",
        selected
          ? "bg-zinc-50 border-zinc-900 ring-2 ring-zinc-900"
          : "bg-white border-zinc-200",
        clickable ? "cursor-pointer hover:bg-zinc-50" : "cursor-default",
        dimmed && !selected ? "opacity-50" : "",
      )}
    >
      {" "}
      <div className="text-14 font-medium text-zinc-900 flex items-center gap-1.5">
        {name}
        {selected && <span className="text-14 u-nums"></span>}
        {!selected && recommended && (
          <span
            className="inline-block w-1.5 h-1.5 rounded-full bg-zinc-900"
            title="Recommended"
          />
        )}
      </div>{" "}
      <div className="text-14 text-ink-secondary break-words">{detail}</div>{" "}
      <div className="text-14 font-medium text-zinc-900 text-right u-nums">
        {price}
      </div>{" "}
    </div>
  );
}

function Tag({ children }) {
  return (
    <span className="inline-block text-14 font-medium px-2 py-0.5 rounded-xs bg-zinc-100 text-ink-secondary ml-2 align-middle">
      {children}
    </span>
  );
}

function FieldVerifyTag({ children }) {
  return (
    <span className="inline-block text-14 font-medium px-2 py-0.5 rounded-xs bg-alert-bg text-alert-fg ml-2 align-middle">
      {children}
    </span>
  );
}

function DiscBadge({ children }) {
  return (
    <span className="inline-block text-14 font-medium px-2 py-0.5 rounded-xs bg-zinc-900 text-white ml-2 align-middle u-nums">
      {children}
    </span>
  );
}

function GroupHeader({ children }) {
  return (
    <div className="text-22 font-bold tracking-tight text-zinc-900 mt-7 mb-3 md:text-14 md:font-medium md:mb-4 md:pb-2 md:border-b-hairline md:border-zinc-300">
      {children}
    </div>
  );
}

function SectionTitle({ children, className }) {
  return (
    <div
      className={cn(
        "text-14 font-medium uppercase tracking-label text-zinc-900 mb-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

function selectedPestTierForPreview(R, form) {
  const tiers = Array.isArray(R?.pestTiers) ? R.pestTiers : [];
  if (!tiers.length) return null;
  return (
    tiers.find((t) => String(t.apps) === String(form.pestFreq)) ||
    tiers.find((t) => t.recommended) ||
    tiers[0]
  );
}

function mosquitoTierSelectionFlags(R, tier, index) {
  const tiers = Array.isArray(R?.mq) ? R.mq : [];
  const hasSelectionFields = tiers.some((t) => t.selected !== undefined || t.isSelected !== undefined);
  const ri = Number(R?.mqMeta?.ri);
  const selected = hasSelectionFields
    ? !!(tier.selected || tier.isSelected)
    : Number.isInteger(ri)
      ? index === ri
      : !!tier.recommended;
  const recommended = hasSelectionFields
    ? !!(tier.recommended || tier.isRecommended || tier.pressureRecommended)
    : false;
  return { selected, recommended, dimmed: !selected };
}

// Per-line price override card (owner ask 2026-10-09). Lists every priced
// one-time / specialty line of the generated estimate with an amount + reason
// input; Apply regenerates through the engine, which replaces the line price
// with the typed amount (see lib/linePriceOverrides.js + estimate-engine
// applyLinePriceOverrides). Applied entries live on the form so a saved
// estimate's inputs reopen with them and the persisted engineRequest replays
// them. Typed entries stay local until Apply: every form edit clears the
// generated estimate (so Save never persists inputs the shown price did not
// come from), which would unmount this card on the first keystroke.
// Closed until opened, or while an override is applied or typed, so a
// regular estimate shows one button, not a second copy of every line.
// Rendered in Pricing & terms beside the manual discount (both operator price
// levers), not inside the collapsed "Estimator engine details".
function LinePriceOverridesCard({ estimate, generating, onApply }) {
  const { form } = useContext(FormCtx);
  const lines = overridableLines(estimate);
  const [drafts, setDrafts] = useState(() => form.linePriceOverrides || {});
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState(null);
  // Another estimate opened in place (grouped estimates' Edit) swaps the form
  // and the result while this card stays mounted: start again from that
  // estimate's applied overrides so typed amounts never carry across.
  useEffect(() => {
    setDrafts(form.linePriceOverrides || {});
    setOpened(false);
    setError(null);
  }, [estimate, form.linePriceOverrides]);
  const inUse = lines.some((line) => line.priceOverridden || String(drafts[line.service]?.price ?? "").trim() !== "");
  if (lines.length === 0) return null;
  if (!opened && !inUse) {
    return (
      <div>
        <PanelTitle>Price Overrides (optional)</PanelTitle>
        <Button variant="secondary" size="sm" onClick={() => setOpened(true)}>
          Override a line price
        </Button>
      </div>
    );
  }
  const update = (line, patch) => {
    setError(null);
    setDrafts((current) => ({
      ...current,
      [line.service]: { price: "", reason: "", ...current[line.service], ...patch, name: line.name },
    }));
  };
  const typed = buildLinePriceOverridesPayload(drafts);
  const hasPending = typed.error !== null
    || JSON.stringify(typed.payload) !== JSON.stringify(buildLinePriceOverridesPayload(form.linePriceOverrides).payload);
  const apply = () => {
    if (typed.error) {
      setError(typed.error);
      return;
    }
    onApply(drafts);
  };
  return (
    <div>
      <PanelTitle>Price Overrides (optional)</PanelTitle>
      <div className="text-14 text-ink-secondary mb-3">
        Replace the engine price of a one-time or specialty line for this estimate only. The typed amount is the line price the customer sees; a manual estimate discount still applies on top.
      </div>
      {lines.map((line) => {
        const entry = drafts[line.service] || {};
        const priceId = `estimate-line-override-${line.service}`;
        const reasonId = `estimate-line-override-reason-${line.service}`;
        return (
          <div key={line.service} className="grid grid-cols-1 sm:grid-cols-[1fr_140px_1fr] gap-3 items-end mb-2">
            <div className="text-14 text-zinc-900">
              <div className="font-medium">{line.name}</div>
              <div className="text-ink-secondary u-nums">
                Engine price {fmtInt(line.enginePrice)}
                {line.priceOverridden ? ` · currently ${fmtInt(line.price)}` : ""}
              </div>
            </div>
            <Field label="Override ($)" id={priceId} className="mb-0">
              <Input
                id={priceId}
                type="number"
                min="0.01"
                step="0.01"
                placeholder="Engine price"
                value={entry.price ?? ""}
                onChange={(e) => update(line, { price: e.target.value })}
              />
            </Field>
            <Field label="Reason (internal)" id={reasonId} className="mb-0">
              <Input
                id={reasonId}
                type="text"
                maxLength={300}
                placeholder="e.g. carpenter ant infestation"
                value={entry.reason ?? ""}
                onChange={(e) => update(line, { reason: e.target.value })}
              />
            </Field>
          </div>
        );
      })}
      {hasPending && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-2"
          disabled={generating}
          onClick={apply}
        >
          Apply overrides & regenerate
        </Button>
      )}
      {error && <div role="alert" className="text-14 text-alert-fg mt-2">{error}</div>}
    </div>
  );
}

function RoachOverrideAppliedNote({ estimate, variant }) {
  const item = (estimate?.oneTime?.items || []).find(
    (it) =>
      it.service === "pest_initial_roach" &&
      (variant === "standalone" ? it.standalone : it.autoFiredFromRecurringPest),
  );
  if (!item || !item.priceOverridden) return null;
  return (
    <div className="text-14 text-ink-secondary mt-1">
      Override applied: {fmtInt(item.price)} on the generated estimate
      {Number.isFinite(Number(item.bracketPrice))
        ? ` (engine bracket price ${fmtInt(item.bracketPrice)})`
        : ""}
      .
    </div>
  );
}

// Admin manual $99 WaveGuard setup-fee waiver helpers (owner 2026-11-29).
// The $99 fee applies only to a solo recurring Pest or solo recurring Mosquito
// residential quote for a non-member (bundles, active members, moves, and
// commercial quotes never carry it).
export function isWaveGuardSetupFeeCandidate(
  form = {},
  { existingCustomerMatch = null, moveMode = false, editMoveEstimate = null } = {},
) {
  if (moveMode || editMoveEstimate) return false;
  if (isCommercialEstimateInput(form)) return false;
  if (form.isRecurringCustomer === "YES" || existingCustomerMatch?.hasActivePlan) return false;
  const hasFeeService = Boolean(form.svcPest) !== Boolean(form.svcMosquito);
  if (!hasFeeService) return false;
  const hasOtherQualifying = Boolean(
    form.svcLawn || form.svcTs || form.svcTermiteBait || form.svcRodentBait,
  );
  return !hasOtherQualifying;
}

function isAdminOperatorSession() {
  try {
    const raw = localStorage.getItem("waves_admin_user");
    if (!raw) return true;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.role === "string" && parsed.role.trim()) {
      return parsed.role.trim().toLowerCase() === "admin";
    }
    return true;
  } catch {
    return true;
  }
}

function resolveManualSetupFeeWaiver(form, ctx, isAdmin) {
  if (!isAdmin || form.waiveWaveGuardSetupFee !== true) return { active: false, reason: "" };
  if (!isWaveGuardSetupFeeCandidate(form, ctx)) return { active: false, reason: "" };
  return { active: true, reason: String(form.waiveWaveGuardSetupFeeReason || "").trim() };
}

function WaveGuardSetupWaiverControl({ checked, reason, applicable, onToggle, onReasonChange }) {
  return (
    <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-3 py-3 space-y-2" data-testid="waveguard-setup-waiver-control">
      <label className="ui-choice-label flex items-start gap-2 cursor-pointer text-14 text-zinc-900 select-none">
        <Checkbox
          type="checkbox"
          checked={checked}
          onChange={(e) => onToggle(e.target.checked)}
          className="shrink-0"
        />
        <span>
          <span className="font-medium">Waive $99 WaveGuard setup fee</span>
          <span className="block text-14 text-ink-secondary">
            Admin only — removes the $99 setup fee from this estimate and the first invoice.
          </span>
        </span>
      </label>
      {checked && !applicable && (
        <div className="text-14 text-ink-secondary pl-6">
          The $99 WaveGuard setup fee does not apply to this service mix — no waiver is sent.
        </div>
      )}
      {checked && applicable && (
        <div className="pl-6">
          <Field label="Internal reason for setup fee waiver" id="estimate-waiveSetupFeeReason" className="mb-0">
            <Input
              id="estimate-waiveSetupFeeReason"
              value={reason}
              onChange={(e) => onReasonChange(e.target.value)}
              placeholder="Required (e.g. Price match, Owner comp)"
            />
          </Field>
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// MAIN COMPONENT — EstimateToolViewV2
// ═══════════════════════════════════════════════════════════════
// The two tree & shrub programs sold today. Anything else a reopened
// estimate carries (light — 4x retired 2026-09-24) is shown as 6x in the
// Program picker and submitted as 6x, never as a tier the builder rejects.
export function sellableTreeShrubTier(tier) {
  return tier === "enhanced" ? "enhanced" : "standard";
}

export function hasAnyRecurringServiceSelected(form = {}) {
  return Boolean(
    form.svcLawn
    || form.svcPest
    || form.svcTs
    || form.svcMosquito
    || form.svcTermiteBait
    || form.svcMisting
    || form.svcRodentBait
    || form.svcFoamRecurring
    || form.svcTrapOnlyRetainer
    || form.svcRodentGuarantee,
  );
}

function resolveOperatorFirstVisitDiscount(form = {}, isAdmin = false) {
  if (!isAdmin) return { active: false, invalid: false, amount: 0, label: "", reason: "" };
  const rawStr = String(form.firstVisitDiscountAmount ?? "").trim();
  if (!rawStr) return { active: false, invalid: false, amount: 0, label: "", reason: "" };
  const amount = Math.round(Number(rawStr) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { active: false, invalid: true, amount: 0, label: "", reason: "" };
  }
  const label = String(form.firstVisitDiscountLabel || "").trim() || "First-visit discount";
  const reason = String(form.firstVisitDiscountReason || "").trim();
  return { active: true, invalid: false, amount, label, reason };
}

function FirstVisitDiscountControl({
  amount,
  recurringSelected,
  onApplyPreset,
  onClear,
}) {
  return (
    <div
      className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-3 py-3 space-y-3"
      data-testid="first-visit-discount-control"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PanelTitle className="mb-0">First-Visit-Only Discount (optional, admin)</PanelTitle>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className="rounded-xs border-hairline border-zinc-300 bg-white px-2 py-1 text-12 text-zinc-900 hover:bg-zinc-100"
            onClick={() => onApplyPreset("50", "$50 off first visit")}
          >
            $50 off first visit
          </button>
          <button
            type="button"
            className="rounded-xs border-hairline border-zinc-300 bg-white px-2 py-1 text-12 text-zinc-900 hover:bg-zinc-100"
            onClick={() => onApplyPreset("50", "$50 off setup")}
          >
            $50 off setup
          </button>
          {String(amount || "").trim() !== "" && (
            <button
              type="button"
              className="rounded-xs border-hairline border-zinc-300 bg-white px-2 py-1 text-12 text-ink-secondary hover:bg-zinc-100"
              onClick={onClear}
            >
              Clear
            </button>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <Field label="Dollar $ off first bill" id="estimate-firstVisitDiscountAmount" className="mb-2">
          <InputV2
            k="firstVisitDiscountAmount"
            type="number"
            min="0"
            step="0.01"
            placeholder="0"
          />
        </Field>
        <Field label="Label (shown on customer bill)" id="estimate-firstVisitDiscountLabel" className="mb-2">
          <InputV2
            k="firstVisitDiscountLabel"
            placeholder="e.g. $50 off first visit"
          />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Internal reason (required when amount > $0)" id="estimate-firstVisitDiscountReason" className="mb-2">
            <InputV2
              k="firstVisitDiscountReason"
              placeholder="Why is this first-visit discount granted?"
            />
          </Field>
        </div>
      </div>
      {!recurringSelected && Number(amount) > 0 && (
        <div className="text-12 text-amber-800">
          Select a recurring service for this first-visit discount to apply. One-time-only estimates use the regular manual discount above.
        </div>
      )}
      <div className="text-12 text-ink-tertiary">
        Reduces ONLY the customer&apos;s first bill (first invoice or Year-1 prepay). Ongoing visit prices and Year 2+ stay unchanged. Re-click Generate Estimate to recalculate.
      </div>
    </div>
  );
}

const DRAFT_ENUM_ALLOWLIST = {
  otLawnType: new Set(["FERT", "WEED", "PEST", "FUNGICIDE"]),
  roachType: new Set(["REGULAR", "GERMAN"]),
  germanRoachSeverity: new Set(["light", "moderate", "heavy"]),
  roachModifier: new Set(["NONE", "REGULAR", "GERMAN"]),
};

function hydratedDraftServicePrefillFields(d) {
  if (!d || d.inputs) return {};
  const out = {};
  if (d.draftRequestedServices && typeof d.draftRequestedServices === "object") {
    for (const [k, v] of Object.entries(d.draftRequestedServices)) {
      if (k.startsWith("svc") && v === true) out[k] = true;
      else if (DRAFT_ENUM_ALLOWLIST[k]?.has(v)) out[k] = v;
    }
  }
  if (d.serviceInterest) out.leadServiceInterest = d.serviceInterest;
  return out;
}

function hydratedTermitePlanFields(d) {
  if (!d?.inputs || d.inputs.termitePlan !== undefined) return {};
  if (!d.inputs.svcTermiteBait && !d.result?.results?.tmBait) return {};
  return { termitePlan: d.result?.results?.tmBait?.plan || "quarterly" };
}

function savedRecurringAddonCount(opts, mqAddOns, inputs, field, flatMetaKey, nestedMetaKey) {
  const fromOpts = opts[field];
  if (fromOpts !== undefined && fromOpts !== null) return parsePositiveCount(fromOpts);
  const fromFlatMeta = mqAddOns[flatMetaKey];
  if (fromFlatMeta !== undefined && fromFlatMeta !== null) return parsePositiveCount(fromFlatMeta);
  const fromNestedMeta = mqAddOns[nestedMetaKey]?.count;
  if (fromNestedMeta !== undefined && fromNestedMeta !== null) return parsePositiveCount(fromNestedMeta);
  return inputs.svcMosquito ? parsePositiveCount(inputs[field]) : 0;
}

function savedQuoteIncludedRecurringMosquito(d) {
  const selected = d && d.engineRequest && d.engineRequest.selectedServices;
  if (Array.isArray(selected)) return selected.includes("MOSQUITO");
  const results = d && d.result && d.result.results;
  if (results && (results.mqMeta || Array.isArray(results.mq))) return true;
  return Boolean(d && d.inputs && d.inputs.svcMosquito);
}

function savedQuoteIncludedOneTimeMosquito(d) {
  const selected = d && d.engineRequest && d.engineRequest.selectedServices;
  if (Array.isArray(selected)) return selected.includes("OT_MOSQUITO");
  return Boolean(d && d.inputs && d.inputs.svcOnetimeMosquito);
}

function hydratedRecurringMosquitoAddonFields(d) {
  const clearOneTime = !savedQuoteIncludedOneTimeMosquito(d)
    ? { mosquitoStationCount: "0", mosquitoDunkCount: "0" }
    : {};
  if (!savedQuoteIncludedRecurringMosquito(d)) {
    return {
      ...clearOneTime,
      _legacyRecurringMosquitoStationCount: 0,
      _legacyRecurringMosquitoDunkCount: 0,
    };
  }
  const opts = (d && d.engineRequest && d.engineRequest.options) || {};
  const mqAddOns = (d && d.result && d.result.results && d.result.results.mqMeta && d.result.results.mqMeta.addOns) || {};
  const inputs = (d && d.inputs) || {};
  return {
    ...clearOneTime,
    _legacyRecurringMosquitoStationCount: savedRecurringAddonCount(opts, mqAddOns, inputs, "mosquitoStationCount", "stationCount", "stations"),
    _legacyRecurringMosquitoDunkCount: savedRecurringAddonCount(opts, mqAddOns, inputs, "mosquitoDunkCount", "dunkCount", "dunks"),
  };
}

function buildTermiteGenerateOptions(form, termiteRentalAvailable) {
  const isComm = isCommercialEstimateInput(form);
  const plan = !isComm ? (form.termitePlan || "annual_monitoring") : undefined;
  return {
    ...(plan ? { termitePlan: plan } : {}),
    termiteBondTerm: plan === "annual_monitoring" ? "none" : (form.termiteBondTerm || "none"),
    termiteOwnership: (plan !== "annual_monitoring" && termiteRentalAvailable && form.termiteOwnership === "rent") ? "rent" : "own",
  };
}

function termiteBaitCardDisplay(tmBait, fmtInt) {
  const tmSys = tmBait.selectedSystem === "advance" ? "advance" : "trelona";
  const isAnnualMon = tmBait.plan === "annual_monitoring";
  const installPrice = isAnnualMon ? (tmBait.setupFee ?? tmBait.ti) : (tmSys === "advance" ? tmBait.ai : tmBait.ti);
  const tmMon = tmBait.monMonthly ?? tmBait.bmo;
  const tmAnnualFee = tmBait.annualFee ?? Math.round((tmMon ?? 0) * 12);
  return {
    installPrice,
    name: tmSys === "advance" ? "Advance (legacy)" : (isAnnualMon ? "Trelona (Annual)" : "Trelona"),
    detail: isAnnualMon
      ? `${fmtInt(installPrice)} setup | ${tmBait.sta} stations | 1 annual check + bundled pest-visit check`
      : `${fmtInt(installPrice)} install | ${tmBait.sta} stations | $${tmMon}/mo station check`,
    price: isAnnualMon ? `${fmtInt(tmAnnualFee)}/yr` : `$${Math.round((tmMon ?? 0) * 3)}/app`,
    footer: isAnnualMon
      ? "Setup fee is one-time (Waves-owned stations); send signed retreatment-only PDF by hand"
      : "Install cost is a one-time setup fee, not a recurring charge",
  };
}

function TermiteResidentialControls({ form, termiteRentalAvailable }) {
  if (isCommercialEstimateInput(form)) return null;
  const showQuarterlyRiders = form.termitePlan !== "annual_monitoring";
  return (
    <>
      <Field label="Plan" id="estimate-termitePlan" className="mb-4">
        <SelectV2
          k="termitePlan"
          options={[
            { value: "annual_monitoring", label: "Annual Protection (recommended)" },
            { value: "quarterly", label: "Quarterly Checks (legacy)" },
          ]}
        />
      </Field>
      {showQuarterlyRiders && (
        <Field label="Bond (warranty)" id="estimate-termiteBondTerm" className="mb-4">
          <SelectV2
            k="termiteBondTerm"
            options={[
              { value: "none", label: "No bond" },
              { value: "1yr", label: "1-Year term" },
              { value: "5yr", label: "5-Year term" },
              { value: "10yr", label: "10-Year term" },
            ]}
          />
        </Field>
      )}
      {showQuarterlyRiders && termiteRentalAvailable && (
        <Field label="Stations" id="estimate-termiteOwnership" className="mb-4">
          <SelectV2
            k="termiteOwnership"
            options={[
              { value: "own", label: "Purchased" },
              { value: "rent", label: "Rented" },
            ]}
          />
        </Field>
      )}
    </>
  );
}

function PreSlabWarrantyField({ form, estimate, preSlabLargeRulesAvailable }) {
  const preSlabItems = estimate?.oneTime?.items || [];
  const preSlabSpecItems = estimate?.oneTime?.specItems || [];
  const preSlabLine = [...preSlabItems, ...preSlabSpecItems]
    .find((item) => item?.service === "pre_slab_termiticide" || item?.service === "pre_slab_termidor");
  const largeRulesActiveForLabel = typeof preSlabLine?.preSlabLargeRules === "boolean"
    ? preSlabLine.preSlabLargeRules
    : preSlabLargeRulesAvailable;
  return (
    <Field label="Warranty" id="estimate-preslabWarranty" className="mb-4">
      <SelectV2
        k="preslabWarranty"
        options={[
          { value: "NONE", label: "No warranty (addition to an existing building only)" },
          { value: "BASIC", label: "Basic 1-yr (included)" },
          {
            value: "EXTENDED",
            label: preSlabExtendedWarrantyOptionLabel(
              parsePositiveNumber(form.preslabSqft),
              largeRulesActiveForLabel,
            ),
          },
        ]}
      />
    </Field>
  );
}

function PreSlabLargeAdvisory({ preslabSqft }) {
  if (!(parsePositiveNumber(preslabSqft) > 5000)) return null;
  return (
    <div className="mb-2 rounded-xs border-hairline border-amber-300 bg-amber-50 px-2.5 py-2 text-14 text-amber-800 leading-snug">
      Large slab (&gt;5,000 sq ft): verify footings, penetrations, pour count, final exterior perimeter, and commercial warranty terms before sending.
    </div>
  );
}

const applyConfigRowIfActive = (active, row, applyFn) => {
  if (active && row?.ok) applyFn(row.data, row.effective, row.boraCareAtticV2);
};

const applyBoraCareRowIfActive = (active, row) => {
  if (!active) return;
  if (row?.ok) applyServerBoraCarePricingConfig(row.data, row.effective, row.boraCareAtticV2);
  else applyServerBoraCarePricingConfig(null, null, false);
};

function trenchingRenewalTierDisplay(item) {
  if (item?.annualRenewalOffer?.annualPrice) {
    return {
      detail: "Optional annual retreatment warranty (not in total)",
      price: `$${item.annualRenewalOffer.annualPrice}/yr`,
    };
  }
  return { detail: "Annual warranty", price: `$${item?.renewal || 325}/yr` };
}

const PLUG_SPACING_LEGACY_OPTIONS = [
  { value: "12", label: '12" Economy' },
  { value: "9", label: '9" Standard' },
  { value: "6", label: '6" Premium' },
];
function pluggingSpacingOptions(turfPricingV2Available, currentSpacing) {
  if (!turfPricingV2Available) return PLUG_SPACING_LEGACY_OPTIONS;
  const current = String(currentSpacing || '');
  return [
    { value: "12", label: '12" Spacing (whole 64-plug trays, max 4 trays)' },
    ...(current === "9" ? [{ value: "9", label: '9" Standard (legacy)' }] : []),
    ...(current === "6" ? [{ value: "6", label: '6" Premium (legacy)' }] : []),
  ];
}

function NewYardServicesFields({ form, estimatorNewServicesV1Available, turfPricingV2Available }) {
  return (
    <>
      {(estimatorNewServicesV1Available || turfPricingV2Available) && (
        <>
          <CheckboxV2 k="svcFireAnt" label="Fire Ant Yard Treatment (Standalone)" />
          {form.svcFireAnt && (
            <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
              <Field label="Treatable Yard Sq Ft" id="estimate-fireAntAreaSqFt" className="mb-0">
                <InputV2 k="fireAntAreaSqFt" type="number" min={1} placeholder="Blank = property lawn sq ft" />
              </Field>
            </div>
          )}
        </>
      )}
      {estimatorNewServicesV1Available && (
        <>
          <CheckboxV2 k="svcTickControl" label="Tick Control Yard Treatment" />
          {form.svcTickControl && (
            <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
              <Field label="Treatable Yard Sq Ft" id="estimate-tickAreaSqFt" className="mb-0">
                <InputV2 k="tickAreaSqFt" type="number" min={1} placeholder="Blank = property lawn sq ft" />
              </Field>
            </div>
          )}
        </>
      )}
    </>
  );
}

function EstimateSections() {
  const jump = (key) => {
    const section = document.getElementById(`estimate-${key}`);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: "start", behavior: "instant" });
  };
  return (
    <nav aria-label="Estimate sections" className="ui-workspace-nav estimate-sections">
      {[
        ["customer", "Customer", " & property"], ["services", "Services", ""],
        ["pricing", "Pricing", " & terms"], ["review", "Review", " & send"],
      ].map(([key, short, extra]) => (
        <Button key={key} variant="ghost" className="ui-workspace-nav-action" onClick={() => jump(key)}>
          <span>{short}<span className="hidden sm:inline">{extra}</span></span>
        </Button>
      ))}
    </nav>
  );
}

export default function EstimateToolViewV2({
  initialLeadId = "",
  initialCustomerId = "",
  initialAddress = "",
  initialCustomerName = "",
  initialCustomerPhone = "",
  initialCustomerEmail = "",
  initialServiceInterest = "",
  // When set, the builder reopens this existing estimate for in-place editing:
  // the form seeds from its saved inputs and Save PUTs a revision instead of
  // creating a new estimate (the customer's link stays the same).
  editEstimateId = "",
  // New-home estimate for a customer move (Moving card): the form seeds from the
  // customer's recurring services and the new address. Ignored while editing.
  moveId = "",
  onDraftSaved,
  onBack,
  onStartNew,
} = {}) {
  const navigate = useNavigate();
  const isAdminOperator = useMemo(() => isAdminOperatorSession(), []);
  // ── Google Maps script (verbatim from V1) ─────────────────────
  const addressRef = useRef(null);
  const autocompleteRef = useRef(null);
  const pendingAutoLookupRef = useRef("");

  useEffect(() => {
    const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || "";
    if (!apiKey) return;

    if (!document.getElementById("pac-dark-style")) {
      const style = document.createElement("style");
      style.id = "pac-dark-style";
      style.textContent = `
        .pac-container { background: #FFFFFF !important; border: 1px solid #E4E4E7 !important; border-radius: 4px !important; margin-top: 4px !important; z-index: 99999 !important; font-family: 'Roboto', Arial, sans-serif !important; box-shadow: 0 8px 24px rgba(0,0,0,0.1) !important; }
        .pac-item { padding: 8px 12px !important; border-top: 1px solid #E4E4E7 !important; color: #3F3F46 !important; cursor: pointer !important; font-size: 14px !important; }
        .pac-item:first-child { border-top: none !important; }
        .pac-item:hover, .pac-item-selected { background: #FAFAFA !important; }
        .pac-item-query { color: #18181B !important; font-weight: 500 !important; }
        .pac-matched { color: #18181B !important; font-weight: 500 !important; }
        .pac-icon { display: none !important; }
        .pac-item span { color: #71717A !important; }
        .pac-item-query span { color: #18181B !important; }
        .pac-logo::after { display: none !important; }
      `;
      document.head.appendChild(style);
    }

    function tryInit() {
      if (
        window.google &&
        window.google.maps &&
        window.google.maps.places &&
        addressRef.current
      ) {
        initAutocomplete();
        return true;
      }
      return false;
    }
    if (tryInit()) return;

    if (
      document.querySelector('script[src*="maps.googleapis.com/maps/api/js"]')
    ) {
      const interval = setInterval(() => {
        if (tryInit()) clearInterval(interval);
      }, 300);
      return () => clearInterval(interval);
    }

    const script = document.createElement("script");
    script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&libraries=places&loading=async`;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      const interval = setInterval(() => {
        if (tryInit()) clearInterval(interval);
      }, 200);
      setTimeout(() => clearInterval(interval), 5000);
    };
    document.head.appendChild(script);
  }, []);

  function initAutocomplete() {
    if (!addressRef.current || !window.google?.maps?.places) return;
    if (autocompleteRef.current) return;
    const ac = new window.google.maps.places.Autocomplete(addressRef.current, {
      types: ["address"],
      componentRestrictions: { country: "us" },
      fields: ["formatted_address", "address_components", "geometry"],
    });
    ac.addListener("place_changed", () => {
      const p = ac.getPlace();
      if (p && p.formatted_address) {
        pendingAutoLookupRef.current = p.formatted_address.trim();
        set("address", p.formatted_address);
        const loc = p.geometry?.location;
        pickedPlaceRef.current = loc && typeof loc.lat === "function"
          ? { address: p.formatted_address, lat: loc.lat(), lng: loc.lng() }
          : null;
      }
    });
    autocompleteRef.current = ac;
  }

  // ── form state (verbatim from V1) ─────────────────────────────
  // Blank builder form. A function (not a literal in useState) so edit mode
  // can re-seed the form from a saved estimate's stored inputs merged over
  // these defaults — fields added to the builder after that estimate was
  // saved still initialize instead of arriving undefined.
  const buildDefaultEstimateForm = ({
    leadId = "",
    customerId = "",
    address = "",
    customerName = "",
    customerPhone = "",
    customerEmail = "",
    serviceInterest = "",
  } = {}) => ({
    leadId,
    customerId,
    address,
    customerName,
    customerPhone,
    customerEmail,
    leadServiceInterest: serviceInterest,
    notes: "",
    homeSqFt: "",
    stories: "1",
    unitCount: "",
    lotSqFt: "",
    propertyType: "Single Family",
    isCommercial: "NO",
    commercialSubtype: "",
    commercialRiskType: "",
    commercialPestCadence: "",
    commercialInteriorService: "",
    commercialLawnCadence: "",
    treeShrubDensity: "",
    mosquitoPressure: "",
    commercialPricingMode: "manual_quote",
    hasPool: "NO",
    hasPoolCage: "NO",
    poolCageSize: "MEDIUM",
    shrubDensity: "MODERATE",
    treeDensity: "MODERATE",
    landscapeComplexity: "MODERATE",
    nearWater: "NO",
    urgency: "ROUTINE",
    isAfterHours: "NO",
    isRecurringCustomer: "NO",
    bedArea: "",
    hedgeLinearFt: "",
    palmCount: "",
    largePalmCount: "",
    palmTreatmentCount: "",
    palmTreatmentType: "insecticide",
    palmSize: "medium",
    palmAppsPerYear: "1",
    palmIntervalMonths: "",
    palmCustomPricePerPalm: "",
    palmHighDose: false,
    palmLargeDiameter: false,
    palmNonstandardProduct: false,
    palmDiagnosisConfirmed: false,
    palmSelectedProduct: "PHOSPHO-Jet",
    palmStatus: "healthy_preventive",
    palmLabTestMode: "none",
    palmDbhInches: "",
    palmProduct: "Tree-Age G-4",
    palmLicensedApplicator: false,
    treeCount: "",
    tsTier: "standard",
    tsAccess: "easy",
    roachModifier: "NONE",
    roachFeeOverride: "",
    standaloneRoachFeeOverride: "",
    // { [service]: { price, reason, name } } — see lib/linePriceOverrides.
    linePriceOverrides: {},
    lawnFreq: "9",
    bermudaSuppression: false,
    measuredTurfSf: "",
    pestFreq: "4",
    plugArea: "",
    plugSpacing: "12",
    topDressArea: "",
    // Area add-on treatments (GATE_AREA_ADDONS): key -> { areaSqFt, larger, grassType? },
    // and the ONE visit for the whole group ("standalone" | "sameTripAddOn").
    areaAddOns: {},
    areaAddOnVisit: "standalone",
    dethatchingCleanupLevel: "none",
    dethatchingDebrisRemovalIncluded: false,
    dethatchingAccess: "easy",
    dethatchingManagerApproved: false,
    dethatchingManagerApprovalReason: "",
    thatchProbe1Inches: "",
    thatchProbe2Inches: "",
    thatchProbe3Inches: "",
    thatchDepthInches: "",
    thatchMeasurementSource: "manual",
    manualDiscountPreset: "",
    manualDiscountType: "NONE",
    manualDiscountValue: "",
    manualDiscountLabel: "",
    manualDiscountInternalReason: "",
    firstVisitDiscountAmount: "",
    firstVisitDiscountLabel: "",
    firstVisitDiscountReason: "",
    waiveWaveGuardSetupFee: false,
    waiveWaveGuardSetupFeeReason: "",
    serviceSpecificDiscountKeys: [],
    grassType: "st_augustine",
    mosquitoProgram: "monthly12",
    mosquitoStationCount: "0",
    mosquitoDunkCount: "0",
    _legacyRecurringMosquitoStationCount: 0,
    _legacyRecurringMosquitoDunkCount: 0,
    otLawnType: "FERT",
    exclStandardWireMesh: "0",
    exclAdvancedWireMesh: "0",
    exclStandardBirdBox: "0",
    exclTileHighBirdBox: "0",
    exclCustomBirdBox: "0",
    exclMeshSoftLF: "0",
    exclMeshConcreteLF: "0",
    exclWaive: "NO",
    exclSealScope: "spot",
    exclusionChecklist: [],
    ...roofStyleReset(),
    rodentTrappingEmergency: false,
    sanitationTier: "standard",
    sanitationArea: "",
    sanitationDebris: "0",
    sanitationAccess: "normal",
    // Dead Rodent Removal & Odor Treatment: no default access tier. An unchosen
    // tier goes to the server as a custom-quote line.
    deadAnimalAccess: "",
    bedbugRooms: "1",
    bedbugMethod: "CHEMICAL",
    bedbugSeverity: "light",
    germanRoachSeverity: "",
    bedbugPrepStatus: "ready",
    bedbugOccupancyType: "singleFamily",
    bedbugEquipment: "INHOUSE",
    bedbugHeatScope: "ROOMS_ONLY",
    bedbugSubcontractCost: "",
    boracareSqft: "",
    boracareSurfaceLinearFt: "",
    boracareSurfaceHeightFt: "",
    boracareTreatmentType: "curative",
    boracareAtticHeight: "standard",
    boracareAtticDifficulty: "standard",
    preslabSqft: "",
    preslabProductKey: "termidor_sc",
    preslabLabelConfirmed: false,
    preslabWarranty: "BASIC",
    preslabVolume: "NONE",
    preslabJobContext: "standalone",
    _preslabJobContextEdited: false,
    termiteFootprintSqFt: "",
    termitePerimeterLF: "",
    termiteBaitComplexity: "",
    // Trelona-only menu (owner 2026-07-28); tier is a retired concept the
    // API still accepts.
    termiteBaitSystem: "trelona",
    termiteMonitoringTier: "basic",
    termitePlan: "annual_monitoring",
    termiteBondTerm: "none",
    termiteOwnership: "own",
    termiteScope: "bait_monitoring_no_warranty",
    trenchingPerimeterLF: "",
    trenchingConcreteLF: "",
    trenchingDirtLF: "",
    trenchingConcretePct: "",
    trenchingEstimateFromFootprint: false,
    trenchingProductKey: "taurus_sc",
    trenchingApplicationRate: "standard",
    trenchingDepthFt: "0.5",
    trenchingWarrantyTier: "one_year_retreat",
    trenchingLabelConfirmed: false,
    // The bottle the two label checks above are made for when the key is bifenthrin (clearPriorBottleLabelChecks).
    _bifenthrinLabelBottle: BIFENTHRIN_LABEL_BOTTLE,
    foamPoints: "5",
    foamRecurringPoints: "5",
    foamRecurringFreq: "quarterly",
    roachType: "REGULAR",
    svcLawn: false,
    svcPest: false,
    svcTs: false,
    svcInjection: false,
    svcMosquito: false,
    svcTermiteBait: false,
    ...MISTING_FORM_DEFAULTS,
    svcWdo: false,
    svcRodentBait: false,
    svcOnetimePest: false,
    svcOnetimeLawn: false,
    svcOnetimeMosquito: false,
    svcPlugging: false,
    svcTopdress: false,
    svcDethatch: false,
    svcTrenching: false,
    svcBoracare: false,
    svcPreslab: false,
    svcFoam: false,
    svcFoamRecurring: false,
    svcRodentTrap: false,
    svcTrapOnlyRetainer: false,
    trapOnlyRetainerPlan: "standard",
    trapOnlyRetainerBilling: "annual",
    trapOnlyResponseCallbacksUsed: "0",
    trapOnlyExtraCallbackCount: "0",
    trapOnlyAttachedToCompletedTrappingJob: false,
    meshLinearFeet: "",
    meshSubstrate: "wood_soft",
    meshMeasuredOrEstimated: "estimated",
    birdBoxType: "standard_bird_box",
    birdBoxQuantity: "1",
    svcRodentSanitation: false,
    svcRodentDeadAnimal: false,
    svcFlea: false,
    svcFireAnt: false,
    fireAntAreaSqFt: "",
    svcTickControl: false,
    tickAreaSqFt: "",
    fleaOfferKey: "flea_elimination_two_visit",
    fleaComplexity: "light",
    fleaExteriorSourceSuspected: false,
    svcFleaExterior: false,
    fleaExteriorAreaSqFt: "0",
    fleaExteriorAreaSource: "UNKNOWN",
    fleaExteriorZones: [],
    svcWasp: false,
    stingSpecies: "PAPER_WASP",
    stingTier: "2",
    stingRemoval: "NONE",
    stingAggressive: "NO",
    stingHeight: "GROUND",
    stingConfined: "NO",
    svcRoach: false,
    svcBedbug: false,
    svcExclusion: false,
    svcRodentGuarantee: false,
    rgTrappingCompleted: false,
    rgExclusionCompleted: false,
    rgNoActivityAfterFinalCheck: false,
    showOneTimeOption: false,
    billByInvoice: false,
    offerTiers: false,
    _offerTiersDeclined: false,
    tierExtensionPick: null,
  });

  function clearedPropertyFields() {
    const defaults = buildDefaultEstimateForm();
    return {
      ...EMPTY_PROPERTY_MEASUREMENTS,
      ...Object.fromEntries(PROPERTY_FORM_FIELDS.map((field) => [field, defaults[field] ?? ""])),
      propertyId: "", _manualFields: [], _unitCountEdited: false,
      _legacyRecurringMosquitoStationCount: 0,
      _legacyRecurringMosquitoDunkCount: 0,
      // The seal scope and checked points belong to the property they were picked for.
      ...exclusionScopeReset(),
      ...roofStyleReset(),
    };
  }

  const [form, setForm] = useState(() =>
    buildDefaultEstimateForm({
      leadId: initialLeadId,
      customerId: initialCustomerId,
      address: initialAddress,
      customerName: initialCustomerName,
      customerPhone: initialCustomerPhone,
      customerEmail: initialCustomerEmail,
      serviceInterest: initialServiceInterest,
    }),
  );

  useEffect(() => {
    const incoming = {
      leadId: initialLeadId,
      customerId: initialCustomerId,
      address: initialAddress,
      customerName: initialCustomerName,
      customerPhone: initialCustomerPhone,
      customerEmail: initialCustomerEmail,
      leadServiceInterest: initialServiceInterest,
    };
    if (!Object.values(incoming).some(Boolean)) return;
    setForm((f) => {
      const next = { ...f };
      let prefillIdentityChanged = false;
      for (const [key, value] of Object.entries(incoming)) {
        if (value) {
          if (f[key] !== value && key !== "leadServiceInterest") {
            prefillIdentityChanged = true;
          }
          next[key] = value;
        }
      }
      if (initialAddress && initialAddress !== f.address) Object.assign(next, clearedPropertyFields());
      else if (prefillIdentityChanged) {
        // A contact-only change (name, phone, email) keeps the roof style; a different linked customer or lead is a different home.
        const linkChanged = (initialLeadId && f.leadId !== initialLeadId) || (initialCustomerId && f.customerId !== initialCustomerId);
        Object.assign(next, { measuredTurfSf: "", ...(linkChanged ? roofStyleReset() : {}) });
      }
      return next;
    });
  }, [
    initialAddress,
    initialCustomerEmail,
    initialCustomerId,
    initialCustomerName,
    initialCustomerPhone,
    initialLeadId,
    initialServiceInterest,
  ]);

  // Per-job eligibility confirmations (rodent-guarantee flags + the bermuda-
  // suppression add-on) never survive an identity change. A rep can change the
  // property/customer identity through many paths (prefill props, address
  // autocomplete, property lookup, customer search, manual edits) that each call
  // setForm directly, so enforce the reset centrally: whenever the address or
  // customer identity changes, drop the flags so neither the guarantee nor the
  // cultivar/season-gated suppression program can be re-priced for a new
  // property without fresh confirmation. (toggle() still clears the rg* flags
  // when the guarantee is switched off; nextEstimate resets everything.)
  const rgIdentityKey = `${form.address || ""}|${form.customerId || ""}|${form.customerName || ""}|${form.customerEmail || ""}`;
  const rgIdentityRef = useRef(rgIdentityKey);
  useEffect(() => {
    if (rgIdentityRef.current === rgIdentityKey) return;
    rgIdentityRef.current = rgIdentityKey;
    // Only act when confirmations were actually set, so a plain address/contact
    // edit on a non-guarantee estimate never needlessly wipes a valid quote.
    if (!PER_JOB_ELIGIBILITY_KEYS.some((k) => form[k])) return;
    setForm((f) => {
      const next = { ...f };
      for (const k of PER_JOB_ELIGIBILITY_KEYS) next[k] = false;
      return next;
    });
    // The generated estimate baked the (now-reset) flags into its engineRequest;
    // invalidate it so a stale guarantee line can't be saved or sent.
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, [rgIdentityKey, form]);

  // Leaving the St. Augustine track clears the suppression confirmation too —
  // hiding the checkbox alone would let a track round-trip restore it checked
  // and price the add-on without fresh cultivar/season verification (same
  // per-job rule as the lawn-deselect / identity / next-estimate resets).
  useEffect(() => {
    if (form.grassType !== "st_augustine" && form.bermudaSuppression) {
      setForm((f) => ({ ...f, bermudaSuppression: false }));
    }
  }, [form.grassType, form.bermudaSuppression]);

  // Live rodent WaveGuard posture (codex #3591 r34 P1): module state the
  // rodent pricing-config loader effect below mutates; mirrored here so the
  // preview memo re-runs once the live rows land (the bracket helper reads
  // the same freshly-applied module state on that re-run).
  const [rodentWaveguardPosture, setRodentWaveguardPosture] = useState(() => rodentBaitWaveguardFlags());
  // Misting system availability + labels (GATE_MOSQUITO_MISTING), read from the
  // mosquito_misting_pricing row. Declared here because the preview counts it.
  const [mistingAvailability, setMistingAvailability] = useState(NO_MISTING);
  // Layout designer (GATE_MISTING_LAYOUT_DESIGNER): open flag, and the coordinates Places gave for the typed address.
  const [mistingDesignerOpen, setMistingDesignerOpen] = useState(false);
  const pickedPlaceRef = useRef(null);
  // ── live preview (verbatim from V1) ───────────────────────────
  const livePreview = useMemo(() => {
    const commercialDetected = isCommercialEstimateInput(form);
    const qualifyingRecurringKeys = [
      "svcLawn",
      "svcPest",
      "svcTs",
      "svcMosquito",
      "svcTermiteBait",
      // Rodent bait counts toward the tier ONLY while the live
      // rodent_waveguard.tier_qualifier flag says so (codex #3591 r33 P1) —
      // the same mechanism calculateEstimate and the server engine read, so
      // the preview never advertises a Silver a Bronze estimate won't give.
      // Read from the mirrored posture state, which the loader effect
      // refreshes after the live row applies (codex #3591 r34 P1).
      ...(rodentWaveguardPosture.tierQualifier !== false ? ["svcRodentBait"] : []),
    ];
    // The misting system is a flat plan outside the WaveGuard tiers, so it counts like palm injection.
    // It counts whenever the toggle is on, gate or not: a reopened estimate that carries it must
    // not read as "no service selected" while the gate is down (pre-push P1, PR 2b).
    const separateRecurringKeys = ["svcInjection", "svcFoamRecurring", "svcMisting"];
    // ALL commercial pest-family services now auto-price as recurring lines
    // (lawn, pest, tree/shrub, mosquito, termite-bait, rodent-bait). None collapse
    // to a manual commercial quote.
    const commercialAutoKeys = ["svcLawn", "svcPest", "svcTs", "svcMosquito", "svcTermiteBait", "svcRodentBait"];
    // Mirror the server commercial pricers' real-size gates so the preview's
    // auto-priced vs manual buckets match what Generate Estimate produces:
    //   • lawn / tree → lot-derivable turf/bed, always auto-price.
    //   • pest / rodent-bait → need a real BUILDING footprint (home size). The
    //     server derives their footprint from homeSqFt only — the termite-specific
    //     measurements do NOT feed them.
    //   • termite-bait → a home size OR an admin-entered termite footprint/perimeter
    //     measurement (priceCommercialTermiteBait consumes those).
    //   • mosquito → needs a real LOT (treatable outdoor area).
    // Without this the sidebar would call a selection "ready as recurring" when
    // Generate Estimate will actually produce a manual quote.
    const hasCommercialHomeSize = Number(form.homeSqFt) > 0;
    const hasCommercialTermiteSize =
      hasCommercialHomeSize ||
      Number(form.termiteFootprintSqFt) > 0 ||
      Number(form.termitePerimeterLF) > 0;
    const hasCommercialLotSize = Number(form.lotSqFt) > 0;
    // Mirror of the server termiteScope gate: auto-price ONLY a recognized auto
    // scope — bond / warranty / initial-install AND any unrecognized value fail
    // closed to a manual quote regardless of building size.
    const COMMERCIAL_TERMITE_AUTO_SCOPES = new Set(["inspection_only", "monitoring_only", "bait_monitoring_no_warranty"]);
    const commercialKeyFallsToManual = (k) => {
      if (k === "svcMosquito") return !hasCommercialLotSize;
      if (k === "svcTermiteBait") return !hasCommercialTermiteSize || !COMMERCIAL_TERMITE_AUTO_SCOPES.has(form.termiteScope || "bait_monitoring_no_warranty");
      if (k === "svcPest" || k === "svcRodentBait") return !hasCommercialHomeSize;
      return false; // lawn / tree are lot-derivable and always auto-price
    };
    const commercialAutoPricedCount = commercialDetected
      ? commercialAutoKeys.filter((k) => form[k] && !commercialKeyFallsToManual(k)).length
      : 0;
    const commercialManualQuoteCount = commercialDetected
      ? commercialAutoKeys.filter((k) => form[k] && commercialKeyFallsToManual(k)).length
      : 0;
    // Commercial lines are FLAT / non-WaveGuard (excludeFromPctDiscount) — they
    // NEVER count toward the WaveGuard bundle tier or its % discount. So for a
    // commercial estimate the WaveGuard recurringCount is 0 and the preview shows
    // a commercial non-member state, not a fake multi-service bundle discount.
    const recurringCount = commercialDetected
      ? 0
      : qualifyingRecurringKeys.filter((k) => form[k]).length;
    // For commercial, palm/foam separate-recurring keys are counted here; a commercial
    // auto-priced line counted above — don't double-count it here.
    const separateRecurringCount = separateRecurringKeys
      .filter((k) => form[k] && !(commercialDetected && commercialAutoKeys.includes(k)))
      .length;

    const tierMap = {
      0: { name: "No recurring bundle", discount: 0 },
      1: { name: "1-service bundle", discount: 0 },
      2: { name: "2-service bundle", discount: 0.1 },
      3: { name: "3-service bundle", discount: 0.15 },
    };
    const tier = commercialDetected
      ? { name: "Commercial — flat pricing (non-member)", discount: 0 }
      : recurringCount >= 4
        ? { name: "4-service bundle", discount: 0.2 }
        : tierMap[recurringCount] || tierMap[0];

    const onetimeKeys = [
      "svcOnetimePest",
      "svcOnetimeLawn",
      "svcOnetimeMosquito",
      "svcPlugging",
      "svcTopdress",
      "svcDethatch",
      "svcTrenching",
      "svcBoracare",
      "svcPreslab",
      "svcFoam",
      "svcRodentTrap",
      "svcRodentSanitation",
      "svcRodentDeadAnimal",
      "svcFlea",
      "svcWasp",
      "svcRoach",
      "svcFireAnt",
      "svcTickControl",
      "svcBedbug",
      "svcExclusion",
      "svcRodentGuarantee",
    ];
    const onetimeCount = onetimeKeys.filter((k) => form[k]).length;
    // The host a same-visit add-on rides is a priced ONE-TIME service (the one-time accept books the add-ons; a recurring plan
    // cannot host them yet). The rodent guarantee is a payment rider, not a visit.
    const hasOneTimeHost = onetimeKeys.some((k) => k !== "svcRodentGuarantee" && form[k]);
    const hasBaseService = recurringCount > 0 || commercialAutoPricedCount > 0 || separateRecurringCount > 0 || commercialManualQuoteCount > 0 || onetimeCount > 0;
    const addOnCount = countAreaAddOns(form.areaAddOns);
    const anySelected = hasBaseService || addOnCount > 0;

    return {
      recurringCount,
      // totalRecurringCount includes services like Palm Injection /
      // Rodent Bait (and commercial auto-priced lines) that don't count toward
      // the WaveGuard tier but are still recurring selections — display surfaces
      // use this to avoid claiming "0 recurring selected" when only a
      // non-qualifying service is chosen. Tier-discount math still keys off
      // recurringCount alone.
      totalRecurringCount: recurringCount + commercialAutoPricedCount + separateRecurringCount + commercialManualQuoteCount,
      commercialManualQuoteCount,
      onetimeCount: onetimeCount + addOnCount,
      tier,
      anySelected,
      // Any selection other than an add-on.
      hasBaseService,
      // A one-time service: the only host a same-visit add-on can ride.
      hasOneTimeHost,
    };
  }, [form, rodentWaveguardPosture]);

  const [estimate, setEstimateState] = useState(null);
  // Monotonic invalidation version for the generated estimate. Every
  // setEstimate(null) bumps it; doGenerate snapshots it at start and discards
  // its result if an invalidation landed while /calculate-estimate was in
  // flight — otherwise the resolving generate re-mounts a price computed from
  // pre-edit inputs, and Save would persist that stale engineRequest (which
  // the server replays verbatim, so the recompute agrees with the stale price
  // and no drift notice fires).
  const estimateVersionRef = useRef(0);
  const setEstimate = useCallback((value) => {
    if (value === null) estimateVersionRef.current += 1;
    setEstimateState(value);
  }, []);
  // Address-lookup guards (same seq+abort pattern as the send-phone lookup
  // below): a slow property/customer response for a PREVIOUS address must
  // never autofill — or stamp its customer match onto — a newer one.
  const lookupSeqRef = useRef(0);
  const lookupAbortRef = useRef(null);
  // The address a unit-scoped lookup was run for — the satellite guard
  // below keys on it, not on the (possibly stale) profile alone, so editing
  // the address after a unit lookup re-enables the standalone analysis
  // (codex r2 P2).
  const unitLookupAddressRef = useRef("");
  // Live mirror of form.address for the in-flight lookup's apply gate: the
  // seq only advances when ANOTHER lookup starts, so an address
  // edit/select/clear during a lookup needs its own invalidation — the
  // response is compared against the address the form holds NOW before
  // anything (property autofill, customer match) applies.
  const formAddressRef = useRef("");
  const [savedId, setSavedId] = useState(null); const [exclusionStudio, setExclusionStudio] = useState(null); const fieldFinding = useFieldFindingPreview(); const exclusionStudioRevRef = useRef(0); const handleExclusionStudioChange = useCallback((s) => { exclusionStudioRevRef.current += 1; setExclusionStudio(s); setSavedId(null); setSavedViewUrl(null); }, []); const applyExclusionStudio = useCallback((p) => { setForm((prev) => applyStudioPricingToForm(prev, p)); setEstimate(null); setSavedId(null); setSavedViewUrl(null); }, []);
  const [savedViewUrl, setSavedViewUrl] = useState(null);
  useEffect(() => {
    formAddressRef.current = String(form.address || "");
  }, [form.address]);
  // Set when the server-authoritative price (Decision #2) differs from the
  // client preview at save time, so the operator isn't left quoting a stale number.
  const [priceRecomputeNotice, setPriceRecomputeNotice] = useState(null);
  const [reopenNotice, setReopenNotice] = useState("");
  // Server-detected unlinked-member save (2026-08-10): the typed address
  // matches an active member but no customer was linked, so the combined
  // WaveGuard tier was NOT applied — surfaced beside the saved totals so the
  // operator links and re-saves before sending.
  const [memberLinkageWarning, setMemberLinkageWarning] = useState(null);
  // The quote intake's county-roll verdict on an opened draft (edit-source
  // `addressUnverified`): the customer link stays off and the send guard
  // refuses until staff correct the premise or confirm the address here —
  // the confirmation rides on the revise as `confirmAddress: true`.
  const [addressUnverified, setAddressUnverified] = useState(null);
  const [confirmAddress, setConfirmAddress] = useState(false);
  const [lookupStatus, setLookupStatus] = useState({ type: "", msg: "" });
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerSearchStatus, setCustomerSearchStatus] = useState("idle");
  const [customers, setCustomers] = useState([]);
  // Open leads with no customer record that match the same search. A lead
  // (a call, an email inquiry, a held or hand-entered request) is not in the
  // customers list, so without this the operator could not find the person.
  const [leadMatches, setLeadMatches] = useState([]);
  // The lead request has its own status: a failed lead search must not read
  // as "no leads match".
  const [leadSearchStatus, setLeadSearchStatus] = useState("idle");
  // The lead picked from that list, for the "Linked to lead" line.
  const [linkedLead, setLinkedLead] = useState(null);
  // The three contact boxes stay closed until asked for (owner 2026-10-04).
  const [contactOpen, setContactOpen] = useState(false);
  const contactSummary = [form.customerName, form.customerPhone, form.customerEmail]
    .map((value) => String(value || "").trim()).filter(Boolean).join(" · ");
  // Contact provenance: the phone and email the LAST search pick (customer or
  // lead) put in the form. A field still holding that value belongs to that
  // person, not to the operator's typing, and it outlives an unlink: the next
  // pick must clear it, never inherit it. The server links an estimate when
  // either contact matches, so a mixed contact can reach the wrong person.
  const pickedContactRef = useRef({ customerPhone: "", customerEmail: "" });
  // Every draft/context reset (next estimate, leaving edit mode, a loaded
  // estimate) starts with no pick: a stale one would make the next pick
  // treat freshly typed contact as another person's.
  const resetSearchPick = () => {
    pickedContactRef.current = { customerPhone: "", customerEmail: "" };
    setLinkedLead(null);
    // Each estimate starts with the contact boxes closed again.
    setContactOpen(false);
  };
  // `picked` is read BEFORE the new pick overwrites the ref: setForm runs its
  // updater later, when the ref already holds the new person's values.
  const typedContact = (f, key, picked) => (f[key] && f[key] !== picked[key] ? f[key] : "");
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const openSend = useEstimateSend();
  const token = localStorage.getItem("waves_admin_token");
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };

  function formFromEditSource(d) {
    return {
          ...buildDefaultEstimateForm(),
          // Automated drafts (lead_webhook / quote_wizard / agent) have no saved builder
          // inputs, so pre-check requested services and seed the Lead interest banner.
          ...hydratedDraftServicePrefillFields(d),
          ...(d.inputs || {}),
          // Preserve legacy quarterly cadence on saved drafts that predate termitePlan.
          ...hydratedTermitePlanFields(d),
          // Preserve legacy recurring mosquito add-on counts when reopening an older quote.
          ...hydratedRecurringMosquitoAddonFields(d),
          palmLabTestMode: hydratedPalmLabTestMode(d),
          // A saved retired T&S program (4x light) is seeded as 6x so the
          // Program picker shows exactly what will be submitted.
          ...(d.inputs && d.inputs.tsTier !== undefined
            ? { tsTier: sellableTreeShrubTier(d.inputs.tsTier) }
            : {}),
          // Live contact columns win over the stored form snapshot, and a
          // revise never re-links a lead — the row keeps its own linkage
          // server-side, so the form's leadId must stay blank here.
          leadId: "",
          customerId: d.customerId || "",
          propertyId: d.propertyId || "",
          address: d.address || "",
          customerName: d.customerName || "",
          customerPhone: d.customerPhone || "",
          customerEmail: d.customerEmail || "",
          // Delivery flags too: the pipeline's 1×-option / invoice-mode
          // toggles PATCH the row columns after the original save, so the
          // stored inputs snapshot can be stale — saving it back would
          // silently flip the row's settings.
          showOneTimeOption: !!d.showOneTimeOption,
          billByInvoice: !!d.billByInvoice,
          // Good / Better / Best: the row's own saved mark (edit-source
          // offerTiersRequested); an older server answer without the field
          // falls back to the saved form snapshot.
          offerTiers: d.offerTiersRequested === true || (d.offerTiersRequested === undefined && !!d.inputs?.offerTiers),
          _offerTiersDeclined: !!d.inputs?._offerTiersDeclined,
          // Row notes win over the inputs snapshot for the same reason —
          // lead/webhook/automation rows carry notes the builder never wrote,
          // and the revise PUT sends form.notes back verbatim; seeding ""
          // would erase them on a service-only edit.
          notes: d.notes || "",
          // The saved form snapshot, else the add-on list the stored request carried.
          areaAddOns: savedAreaAddOns(d),
          areaAddOnVisit: savedAreaAddOnVisit(d),
          firstVisitDiscountAmount: d.operatorFirstVisitDiscount?.amount > 0
            ? String(d.operatorFirstVisitDiscount.amount)
            : "",
          firstVisitDiscountLabel: d.operatorFirstVisitDiscount?.label || "",
          firstVisitDiscountReason: d.operatorFirstVisitDiscount?.internalReason || "",
          // Authoritative admin manual setup-fee waiver (distinct from move & returning waivers).
          waiveWaveGuardSetupFee: d.operatorSetupFeeWaiver?.waived === true,
          waiveWaveGuardSetupFeeReason: d.operatorSetupFeeWaiver?.internalReason || "",
        };
  }

  // An estimate saved before today's lookup guards reopens with values they
  // now refuse (lib/lookupPrefill.js scrubReopenedEstimateForm) or with a
  // price the engine guessed at a 2,000 sq ft house. Its stored price is
  // then not restored as current: no result, no saved id — Review and send
  // stays off until the operator regenerates and saves (the server replays
  // the saved engineRequest verbatim, so the old price would otherwise go
  // out unchanged).
  function reopenEditSource(d) {
    const restored = formFromEditSource(d);
    const { form: scrubbed, cleared } = scrubReopenedEstimateForm(restored, d.engineProfile);
    const { form: seeded, cleared: labelChecks } = clearPriorBottleLabelChecks(d.inputs, canonicalTermiticideFields(scrubbed));
    const guessedHomeSize = linesPricedOnGuessedHomeSize(d.result).length > 0;
    const notice = [
      cleared.length > 0
        ? `This estimate was saved before a pricing fix. Removed values the lookup filled in: ${cleared.join(", ")}.`
        : null,
      labelChecks.length > 0
        ? `Its ${labelChecks.join(" and ")} label check was for the earlier bifenthrin bottle. The bottle is now LESCO Crosscheck Plus: confirm its label again.`
        : null,
      // An association aggregate's missing input is the story count, as in
      // the Generate guard (codex r1 P2).
      guessedHomeSize && d.engineProfile?.footprintUnknown === true
        ? "Its saved price was a guess at the home's footprint — enter the number of stories."
        : guessedHomeSize ? "Its saved price was a guess at a 2,000 sq ft house — enter home sq ft." : null,
    ].filter(Boolean);
    if (notice.length > 0) notice.push("Generate the estimate again before saving or sending.");
    return { restored, seeded, stale: notice.length > 0, notice: notice.join(" ") };
  }

  // ── Edit mode: reopen an existing estimate for in-place revision ──
  // Loaded from GET /:id/edit-source. `hasInputs` is false for estimates
  // created outside the builder (lead auto-send / agent drafts) — those seed
  // contact fields only and the operator rebuilds the quote before saving.
  const [editMode, setEditMode] = useState(null);
  const [editLoadError, setEditLoadError] = useState(null);
  const [editLoadAttempt, setEditLoadAttempt] = useState(0);
  // The saved estimate is a new-home estimate for a move (edit-source moveEstimate).
  // Keyed by estimate id so it never applies to another estimate on screen.
  const [moveEstimate, setMoveEstimate] = useState(null);
  useEffect(() => {
    if (!editMode || !/^#estimate-(customer|services|pricing|review)$/.test(window.location.hash)) return;
    requestAnimationFrame(() => document.querySelector(window.location.hash)?.scrollIntoView({ block: "start" }));
  }, [editMode?.id]);
  const [saveError, setSaveError] = useState("");
  const saveInFlightRef = useRef(false);
  const draftIdRef = useRef(null);
  const savedFormRef = useRef(JSON.stringify(form));
  const formRef = useRef(form);
  formRef.current = form;
  const dirty = JSON.stringify(form) !== savedFormRef.current;
  const skipNextEstimateConfirmRef = useRef(false);
  const resetBlankEstimate = (overrides) => {
    const base = buildDefaultEstimateForm();
    const nextForm = Object.assign({}, base, overrides);
    skipNextEstimateConfirmRef.current = true;
    nextEstimate();
    setForm(nextForm);
    savedFormRef.current = JSON.stringify(base);
  };
  const { restoredAt, clearSavedDraft, discardSavedDraft } = useQuoteDraftAutosave({
    editEstimateId,
    editMode,
    moveId,
    prefills: [
      initialLeadId,
      initialCustomerId,
      initialAddress,
      initialCustomerName,
      initialCustomerPhone,
      initialCustomerEmail,
      initialServiceInterest,
    ],
    form,
    setForm,
    linkedLead,
    setLinkedLead,
    pickedContactRef,
    pendingAutoLookupRef,
    resetBlankForm: () => resetBlankEstimate(),
  });
  const { lastMutation } = useIntelligenceBarActions();
  // PostgreSQL returns canonical lowercase UUIDs; the route may carry uppercase.
  const sameEstimateId = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
  const [latestEstimateMutation, setLatestEstimateMutation] = useState(null);
  useEffect(() => {
    if (lastMutation?.domain === "estimate" && sameEstimateId(lastMutation.estimate_id, editEstimateId)) setLatestEstimateMutation(lastMutation);
  }, [lastMutation, editEstimateId]);
  const estimateRefresh = sameEstimateId(latestEstimateMutation?.estimate_id, editEstimateId) ? latestEstimateMutation?.id : null;
  const loadedEstimateRefresh = useRef(null);
  const viewedEstimateReady = !editEstimateId || sameEstimateId(editMode?.id, editEstimateId);
  usePublishIntelligenceBarPageData({ customer_id: viewedEstimateReady ? form.customerId || null : null,
    property_id: viewedEstimateReady ? form.propertyId || null : null,
    estimate_id: viewedEstimateReady ? savedId || editMode?.id || editEstimateId || null : null });
  const openMessages = useCustomerSms();
  useUnsavedLeaveGuard(dirty, "Leave this estimate with unsaved changes?");

  // Multi-property group: anchor id set when the operator chains "Add another
  // property" off a saved estimate (the next save joins the anchor's group via
  // groupWithEstimateId), plus the sibling list the group strip renders.
  const [groupAnchorId, setGroupAnchorId] = useState(null);
  const [groupEstimates, setGroupEstimates] = useState([]);
  const groupSourceId = savedId || editMode?.id || groupAnchorId;
  useEffect(() => {
    if (!groupSourceId) {
      setGroupEstimates([]);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/admin/estimates/${groupSourceId}/group`, {
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
        });
        if (!r.ok) return;
        const d = await r.json().catch(() => ({}));
        if (!cancelled) {
          setGroupEstimates(Array.isArray(d.estimates) ? d.estimates : []);
        }
      } catch {
        /* the group strip is informational — never block the builder */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupSourceId]);

  // Call-intake tie-in: when this estimate is being built from a lead whose
  // call extraction captured ADDITIONAL properties ("my home and my rental"),
  // surface them so the operator can chain grouped estimates instead of the
  // extra addresses dying in leads.extracted_data.
  const [leadAdditionalProperties, setLeadAdditionalProperties] = useState([]);
  const activeLeadId = form.leadId || initialLeadId || "";
  useEffect(() => {
    if (!activeLeadId) {
      // Mid-group chaining drops form.leadId (the sibling draft must not
      // re-link the lead), but the extracted address list must survive so a
      // 3+ property call can keep chaining (codex #3244 r3). Only a true
      // context reset (no group in progress) clears it.
      if (!groupAnchorId) setLeadAdditionalProperties([]); fieldFinding.clearLead(); return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/admin/leads/${activeLeadId}`, {
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
        });
        if (!r.ok) return;
        const d = await r.json().catch(() => ({}));
        let extracted = d?.lead?.extracted_data;
        if (typeof extracted === "string") {
          try {
            extracted = JSON.parse(extracted);
          } catch {
            extracted = null;
          }
        }
        const list = Array.isArray(extracted?.additional_properties)
          ? extracted.additional_properties.filter(
            (p) => p && String(p.address_line1 || "").trim(),
          )
          : [];
        if (!cancelled) { setLeadAdditionalProperties(list); fieldFinding.setFromLead(d?.fieldFinding); }
      } catch {
        /* informational only — never block the builder */
      }
    })();
    return () => {
      cancelled = true;
    };
    // groupAnchorId is a dependency so a group RESET (anchor cleared with no
    // lead active) reruns the empty-ID branch and clears the extracted list —
    // otherwise a previous lead's addresses could chain onto the next
    // customer's group (codex #3244 r4).
  }, [activeLeadId, groupAnchorId]);

  useEffect(() => {
    if (!editEstimateId || (sameEstimateId(editEstimateId, editMode?.id) && (!estimateRefresh || loadedEstimateRefresh.current === estimateRefresh))) return undefined;
    const refreshing = sameEstimateId(editEstimateId, editMode?.id);
    if (refreshing && dirty) {
      loadedEstimateRefresh.current = estimateRefresh;
      setEditLoadError(null);
      setSaveError("This estimate changed in the Intelligence Bar. Your unsaved edits are still here. Reload this page to review the saved version.");
      return undefined;
    }
    const observedForm = JSON.stringify(formRef.current);
    let cancelled = false;
    (async () => {
      setEditLoadError(null);
      try {
        const r = await fetch(
          `/api/admin/estimates/${editEstimateId}/edit-source`,
          {
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
            },
          },
        );
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        if (cancelled) return;
        if (refreshing && JSON.stringify(formRef.current) !== observedForm) {
          loadedEstimateRefresh.current = estimateRefresh;
          setSaveError("This estimate changed in the Intelligence Bar. Your unsaved edits are still here. Reload this page to review the saved version.");
          return;
        }
        if (!d.editable) {
          setEditMode(null); fieldFinding.clearEdit();
          setAddressUnverified(null);
          setConfirmAddress(false);
          setEditLoadError(
            d.blockReason || "This estimate can no longer be edited.",
          );
          return;
        }
        const { restored, seeded, stale, notice } = reopenEditSource(d);
        loadedEstimateRefresh.current = estimateRefresh;
        // Reopening the SAME job must not trip the per-job rodent-guarantee
        // confirmation reset (it fires on identity change vs this ref).
        rgIdentityRef.current = `${seeded.address || ""}|${seeded.customerId || ""}|${seeded.customerName || ""}|${seeded.customerEmail || ""}`;
        previousAddressRef.current = seeded.address;
        // Against the SAVED form when the scrub refused the stored price (it
        // reads as unsaved edits); otherwise the seeded form, so a bare
        // _unitLookup seed never leaves a clean reopen dirty (pre-push P1).
        savedFormRef.current = JSON.stringify(stale ? restored : seeded);
        setForm(seeded);
        setEnrichedProfile(scopeUnitParcelProfile(d.engineProfile) || null);
        forgetScopeAnswer();
        setLookupMeta(null);
        setSatelliteData(null); setExclusionStudio(null); fieldFinding.clearEdit();
        // The stored result does not carry the server's tier-availability flag
        // (it is stamped on fresh calculate responses): restore it from the
        // edit source so the Good / Better / Best checkbox shows on a reopen.
        // The edit source's LIVE gate value for the Pool Cage Size box (never the stored result's).
        setCageTwoSizes(d.poolCageTwoSizes === true);
        setLoadedCageSize(String(seeded.poolCageSize || "").toUpperCase());
        setPalmPricingV2Available(d.palmPricingV2 === true);
        setLoadedSavedPalmV2(savedPalmV2StampFromEditSource(d, seeded));
        setLoadedLegacyPalmNutrition(isLegacyPalmNutritionEditSource(d, seeded));
        setEstimate(d.result && !stale
          ? {
            ...d.result,
            engineRequest: d.engineRequest,
            ...(d.offerTiersAvailable === true ? { offerTiersAvailable: true } : {}),
            ...(d.operatorSetupFeeWaiver?.waived === true ? { operatorSetupFeeWaived: true } : {}),
          }
          : null);
        setSavedId(stale ? null : d.id); setExclusionStudio(normalizeStudioState(d.exclusionStudio)); fieldFinding.setFromEdit(d.fieldFinding);
        setReopenNotice(notice);
        setSavedViewUrl(estimatePreviewUrlFromSave(d));
        setPriceRecomputeNotice(null);
        setEditMode({
          id: d.id,
          status: d.status,
          editVersion: d.editVersion,
          customerName: d.customerName || "",
          // The address the estimate was saved with, for the roof read's estimate link.
          address: seeded.address || "",
          hasInputs: !!d.inputs,
        });
        setMoveEstimate(d.moveEstimate ? { ...d.moveEstimate, estimateId: d.id } : null);
        setAddressUnverified(d.addressUnverified && d.addressUnverified.reason ? d.addressUnverified : null);
        setConfirmAddress(false);
        // The Customer Lookup panel's only linked-customer visual is this
        // chip — without seeding it here, an opened estimate always shows
        // the empty search state even though the row IS linked (and
        // form.customerId was seeded above). Display-only: pricing inputs
        // like isRecurringCustomer stay exactly as the estimate saved them.
        setExistingCustomerMatch(d.customer || null);
      } catch (e) {
        if (!cancelled) {
          if (!refreshing) { setEditMode(null); setAddressUnverified(null); setConfirmAddress(false); }
          setEditLoadError(e.message);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editEstimateId, estimateRefresh, editLoadAttempt]);

  // ── Move mode: a new-home estimate started from the Moving card ──
  // Seeds the form once from GET /customers/:id/moves/:moveId/estimate-source.
  // Never routed through addAnotherProperty: a move is not a multi-property
  // group (no groupAnchorId, no Multi-Home discount).
  const [moveSeed, setMoveSeed] = useState({ moveId: "", status: "idle", data: null, droppedDiscountLabel: "", error: "", estimateId: null });
  const [moveSeedAttempt, setMoveSeedAttempt] = useState(0);
  useEffect(() => {
    if (!moveId || editEstimateId) return undefined;
    const customerId = initialCustomerId;
    let cancelled = false;
    if (!customerId) {
      setMoveSeed({ moveId, status: "error", data: null, droppedDiscountLabel: "", error: "The link has no customer. Open the estimate from the customer's Moving card.", estimateId: null });
      return undefined;
    }
    setMoveSeed({ moveId, status: "loading", data: null, droppedDiscountLabel: "", error: "", estimateId: null });
    (async () => {
      try {
        const r = await fetch(
          `/api/admin/customers/${encodeURIComponent(customerId)}/moves/${encodeURIComponent(moveId)}/estimate-source`,
          {
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
            },
          },
        );
        const d = await r.json().catch(() => ({}));
        if (cancelled) return;
        if (!r.ok) {
          setMoveSeed({ moveId, status: "error", data: null, droppedDiscountLabel: "", error: d.error || `HTTP ${r.status}`, estimateId: d.code === "estimate_exists" ? d.estimateId || null : null });
          return;
        }
        const { form: seeded, droppedDiscountLabel } = moveEstimateForm(d, {
          base: buildDefaultEstimateForm(),
          clearedProperty: clearedPropertyFields(),
        });
        savedFormRef.current = JSON.stringify(seeded);
        setForm(seeded);
        setEstimate(null);
        setSavedId(null);
        setSavedViewUrl(null);
        setEnrichedProfile(null);
        forgetScopeAnswer();
        setSatelliteData(null); setExclusionStudio(null); fieldFinding.clearEdit();
        setGroupAnchorId(null);
        setMoveSeed({ moveId, status: "ready", data: d, droppedDiscountLabel, error: "", estimateId: null });
      } catch (e) {
        if (!cancelled) setMoveSeed({ moveId, status: "error", data: null, droppedDiscountLabel: "", error: e.message || "Could not load the move.", estimateId: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [moveId, editEstimateId, initialCustomerId, moveSeedAttempt]);
  const editMoveEstimate = editMode?.id && moveEstimate?.estimateId === editMode.id ? moveEstimate : null;
  const moveMode = !!moveId && !editEstimateId && !editMode?.id && moveSeed.moveId === moveId;
  // Until this move's data has seeded the form (loading, failed, or the first
  // render before the fetch starts), Generate and Save stay off.
  const moveSeedPending = !!moveId && !editEstimateId && !editMode?.id && !(moveSeed.moveId === moveId && moveSeed.status === "ready");
  // Sent with calculate and create only after the move's data seeded the form.
  const moveRequestId = moveMode && moveSeed.status === "ready" ? moveId : "";

  function exitEditMode() {
    if (dirty && !window.confirm("Start a new estimate with unsaved changes?")) return;
    onStartNew?.();
    setEditMode(null); fieldFinding.clearEdit();
    // The county-roll warning is scoped to the draft it was loaded for (codex r21 P2).
    setAddressUnverified(null);
    setConfirmAddress(false);
    draftIdRef.current = null;
    setEditLoadError(null);
    setForm(buildDefaultEstimateForm());
    setLoadedCageSize("");
    setLoadedSavedPalmV2(null);
    setLoadedLegacyPalmNutrition(false);
    setEnrichedProfile(null);
    forgetScopeAnswer();
    setSatelliteData(null); setExclusionStudio(null);
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    setPriceRecomputeNotice(null);
    setReopenNotice("");
    setGroupAnchorId(null);
    // Hydration now seeds the linked-customer chip — clear it with the rest
    // of the edit state or it lingers over the next blank form.
    setExistingCustomerMatch(null);
    setAddressMatches([]);
    preLinkContactRef.current = null;
    resetSearchPick();
  }

  const previousAddressRef = useRef(form.address);
  useEffect(() => {
    if (previousAddressRef.current === form.address) return;
    previousAddressRef.current = form.address;
    unitLookupAddressRef.current = "";
    setLookupMeta(null);
    lookupSeqRef.current += 1;
    lookupAbortRef.current?.abort();
    setEnrichedProfile(null);
    forgetScopeAnswer();
    setSatelliteData(null); setExclusionStudio(null);
    setLookupStatus({ type: "", msg: "" });
    setSatelliteStatus({ type: "", msg: "" });
  }, [form.address]);

  const set = useCallback((key, val) => {
    if (key === "exclSealScope") exclusionPricingV2.markTouched();
    setForm((f) => {
      const next = {
        ...f,
        [key]: val,
        ...(key === "preslabJobContext" ? { _preslabJobContextEdited: true } : {}),
        ...(key === "preslabVolume" && !f._preslabJobContextEdited
          ? { preslabJobContext: String(val || "NONE").toUpperCase() === "NONE" ? "standalone" : "builderBatch" }
          : {}),
        // Typing a NEW address immediately invalidates the previous
        // address's unit count — the save-before-lookup path could
        // otherwise permanently verify A's count against B (codex P1 r7).
        ...(key === "address" ? {
          ...clearedPropertyFields(),
        } : { _manualFields: [...new Set([...(f._manualFields || []), key])] }),
        ...(key === "poolCageSize" ? { _poolCageSizeEdited: true } : {}),
        ...(key === "stories" ? { _storiesEdited: true } : {}),
        ...(key === "homeSqFt" ? { _homeSqFtEdited: true } : {}),
        ...(key === "lotSqFt" ? { _lotSqFtEdited: true } : {}),
        // The edit is BOUND to the address it was typed for — every
        // address-replacement path (typed, autocomplete, customer select,
        // incoming prefill) then disarms the save without each needing its
        // own reset (pre-push codex P1 r7).
        ...(key === "unitCount" ? { _unitCountEdited: true, _unitCountAddress: f.address } : {}),
        ...(key === "termiteFootprintSqFt" ? { _termiteFootprintAuto: false } : {}),
        ...(key === "trenchingPerimeterLF" ? { _trenchingPerimeterAuto: false } : {}),
        ...(key === "boracareSqft" ? { _boracareSqftAuto: false } : {}),
        ...(key === "preslabSqft" ? { _preslabSqftAuto: false } : {}),
        // A label check is for what its box confirmed when it was ticked (the product; for trenching also the rate and depth):
        // changing one clears it.
        ...(LABEL_CHECK_FOR_FIELD[key] ? { [LABEL_CHECK_FOR_FIELD[key]]: false } : {}),
        // palmCount ONLY: the auto flag tracks the PROPERTY count's
          // provenance — a treatment-count edit says nothing about it, and
          // flipping the flag there would leave a stale property prefill
          // uncleared on the next lookup.
          ...(key === "palmCount" ? { _palmCountAuto: false } : {}),
      };
      // Entering a Bora-Care surface run while the attic box still holds an
      // untouched lookup estimate signals a surface-only job — drop the auto
      // attic value so priceBoraCare takes its surface-only path instead of
      // silently quoting attic + surface. A manually entered attic survives.
      if (key === "boracareSurfaceLinearFt" && f._boracareSqftAuto && String(val || "").trim() !== "") {
        next.boracareSqft = "";
        next._boracareSqftAuto = false;
      }
      return next;
    });
    if (SEND_FIELDS.has(key)) return;
    if (CONTACT_FIELDS.has(key) || DELIVERY_OPTION_FIELDS.has(key)) {
      setSavedId(null);
      setSavedViewUrl(null);
      return;
    }
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);
  const toggle = useCallback((key) => {
    setForm((f) => {
      const next = { ...f, [key]: !f[key] };
      if (key === "svcFlea" && f.svcFlea) {
        next.svcFleaExterior = false;
      }
      // Turning the guarantee off drops the per-job eligibility confirmations so
      // they can't be silently reused if it's re-enabled for a different scope.
      if (key === "svcRodentGuarantee" && f.svcRodentGuarantee) {
        for (const k of RODENT_GUARANTEE_ELIGIBILITY_KEYS) next[k] = false;
      }
      // Same per-job rule for the bermuda-suppression confirmation: deselecting
      // Lawn Care clears it, so reselecting never restores a checked add-on
      // without fresh verification.
      if (key === "svcLawn" && f.svcLawn) {
        next.bermudaSuppression = false;
      }
      // Auto-enable "Offer one-time option" only when the bundle is pest-only
      // (svcPest + svcOnetimePest with no other recurring service selected) —
      // that's the single flow the public estimate + accept handler actually
      // support without dropping other recurring services from the persisted
      // total (server/routes/estimate-public.js treats show_one_time_option
      // as a pest-only choice path).
      const OTHER_RECURRING_KEYS = [
        "svcLawn", "svcTs", "svcInjection", "svcMosquito",
        "svcTermiteBait", "svcRodentBait", "svcMisting",
      ];
      const pestBoth = next.svcPest && next.svcOnetimePest;
      const onlyPestRecurring = OTHER_RECURRING_KEYS.every((k) => !next[k]);
      // _autoOneTimeOwned marks the flag as "owned by the auto-enable
      // path" so we can safely flip it back when the bundle stops being
      // pest-only — without clobbering a manual customer-options check
      // (which clears _autoOneTimeOwned in setCustomerChoiceOption).
      if (pestBoth && onlyPestRecurring) {
        next.showOneTimeOption = true;
        next._autoOneTimeOwned = true;
      } else if (f._autoOneTimeOwned) {
        next.showOneTimeOption = false;
        next._autoOneTimeOwned = false;
      }
      return next;
    });
    // Every CheckboxV2 key is a pricing input or pricing gate (service
    // selections, palm/trenching/pre-slab flags, rodent surcharges, rg
    // eligibility, dethatching approvals…), so any flip invalidates a
    // generated estimate. An allowlist here previously let flags like
    // rodentTrappingEmergency slip through: the preview kept the pre-flip
    // price, Save persisted the pre-flip engineRequest, and the server's
    // authoritative replay agreed with the stale number — no drift notice.
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);
  const setCustomerChoiceOption = useCallback((enabled) => {
    setForm((f) => {
      // Manual customer-options checkbox — own the flag, don't let
      // toggle()'s auto-clear wipe it on the next service toggle.
      // The one-time option and Good / Better / Best are never both on:
      // checking this one unchecks the tiers (and marks them declined so the
      // regenerate this triggers does not re-check them).
      return {
        ...f,
        showOneTimeOption: enabled,
        _autoOneTimeOwned: false,
        ...(enabled && f.offerTiers ? { offerTiers: false, _offerTiersDeclined: true } : {}),
      };
    });
    setSavedId(null);
    setSavedViewUrl(null);
    setEstimate(null);
  }, []);
  // Manual "Offer Good / Better / Best" checkbox. Tiers never change a price,
  // so the generated estimate stays (the checkbox lives on it); only the saved
  // state is invalidated, like the other delivery options.
  const setOfferTiersOption = useCallback((enabled) => {
    setForm((f) => ({
      ...f,
      offerTiers: enabled,
      _offerTiersDeclined: !enabled,
      ...(enabled && f.showOneTimeOption ? { showOneTimeOption: false, _autoOneTimeOwned: false } : {}),
    }));
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);

  // A tick on the current-services list (owner 2026-10-30 option B) changes
  // what an accept reprices, never this quote's price: the generated estimate
  // stays, and the saved state is invalidated like the other delivery options
  // so Review and send cannot go out with the previously saved choice.
  const toggleTierExtension = useCallback((key) => {
    setForm((f) => (f.tierExtensionPick ? {
      ...f,
      tierExtensionPick: {
        ...f.tierExtensionPick,
        unticked: f.tierExtensionPick.unticked.includes(key)
          ? f.tierExtensionPick.unticked.filter((k) => k !== key)
          : [...f.tierExtensionPick.unticked, key],
      },
    } : f));
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);

  const applyMosquitoRecommendation = useCallback((recommendation) => {
    setForm((f) => ({ ...f, ...(recommendation?.apply || {}) }));
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);

  // Prefill bait-station footprint from house sqft, but keep BoraCare and
  // Pre-Slab manual because those measurements often are not property-record values.
  useEffect(() => {
    // Reopening a persisted offer must not add today's inferred measurements
    // or dirty fields for an unselected service. Explicit measurement/service
    // edits clear savedId before this effect runs.
    if (!form.svcTermiteBait || savedId) return;
    const sqft = Number(form.homeSqFt) || 0;
    if (sqft > 0) {
      // Gated on the form STILL being commercial (primary review of PR
      // #4840 r7 P1) — an operator who corrects a false-positive suite
      // lookup to residential must get the ordinary per-story derivation,
      // not the single-story suite rule frozen from the original (wrong)
      // classification.
      const suiteSized = form._suiteSizedLookup && isCommercialEstimateInput(form)
        && !suiteStoriesAreConfirmed(form);
      const fp = termiteFootprintFromHome(sqft, form.stories, suiteSized);
      setForm((f) => {
        // footprintUnknown lookup (association aggregate, story count
        // unknown): homeSqFt is the summed living area and stories a
        // default — deriving a "footprint" here re-arms the fake-slab
        // autofill the lookup suppressed (codex P1 #2721). Manual entry
        // stays possible; the box just never self-fills. A MANUALLY entered
        // POSITIVE story count supplies the missing datum, so derivation
        // resumes — an edited-then-cleared box does not (codex P2 r7+r8
        // #2721).
        if (
          f._footprintUnknownLookup &&
          !(f._storiesEdited && Number(f.stories) >= 1)
        )
          return f;
        // A unit lookup has no footprint to derive at all — no Stories
        // edit supplies one (pre-push codex P1 #4862).
        if (isUnitScopedForm(f)) return f;
        const upd = {};
        if (!f.termiteFootprintSqFt || f._termiteFootprintAuto)
          upd.termiteFootprintSqFt = String(fp);
        if (Object.keys(upd).length === 0) return f;
        return { ...f, ...upd, _termiteFootprintAuto: true };
      });
    }
  }, [form.homeSqFt, form.stories, form._storiesEdited, form.svcTermiteBait, form._suiteSizedLookup, form.isCommercial, form.propertyType, form._suiteStoriesVerified]);

  // Read through a ref so a flag change does not refire a search. Same rule
  // as canChangeLeadLink below.
  const canChangeLeadLinkRef = useRef(true);
  canChangeLeadLinkRef.current = !editMode?.id && !groupAnchorId && !savedId;

  useEffect(() => {
    const q = customerSearch.trim();
    setCustomers([]);
    setLeadMatches([]);
    if (q.length < 2) {
      setCustomerSearchStatus("idle");
      setLeadSearchStatus("idle");
      return;
    }
    let active = true;
    const controller = new AbortController();
    setCustomerSearchStatus("loading");
    // Leads are asked for only where a pick can be saved (a new, unsaved draft).
    const askLeads = canChangeLeadLinkRef.current;
    setLeadSearchStatus(askLeads ? "loading" : "idle");
    const timer = setTimeout(() => {
      // Two independent requests: the customer results never wait for the
      // lead request, and each reports its own failure.
      (async () => {
        try {
          const response = await fetch(
            `/api/admin/customers?search=${encodeURIComponent(q)}`,
            { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal },
          );
          if (!response.ok) throw new Error("Customer search failed");
          const data = await response.json();
          if (active) {
            setCustomers(data.customers || data || []);
            setCustomerSearchStatus("done");
          }
        } catch {
          if (active) setCustomerSearchStatus("error");
        }
      })();
      if (!askLeads) return;
      (async () => {
        try {
          // Only leads a new estimate can attach to: no customer record (that
          // person is found through the customer), no estimate yet, and a
          // phone or an email (estimate_attachable=1, applied server-side
          // before the limit).
          const response = await fetch(
            `/api/admin/leads?status=open&estimate_attachable=1&limit=8&search=${encodeURIComponent(q)}`,
            { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal },
          );
          if (!response.ok) throw new Error("Lead search failed");
          const data = await response.json();
          if (active) {
            setLeadMatches((data.leads || []).filter((lead) => lead && lead.id && !lead.customer_id));
            setLeadSearchStatus("done");
          }
        } catch {
          if (active) setLeadSearchStatus("error");
        }
      })();
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [customerSearch, token]);

  const [enrichedProfile, setEnrichedProfile] = useState(null);
  const mosquitoRecommendations = useMemo(
    () => buildMosquitoRecommendations(form, estimate, enrichedProfile),
    [form, estimate, enrichedProfile],
  );
  useAutoPropertyLookup({
    editMode,
    address: form.address,
    enrichedProfile,
    pendingAddressRef: pendingAutoLookupRef,
    onLookup: doLookup,
  });
  const [existingCustomerMatch, setExistingCustomerMatch] = useState(null);
  // Customers whose street line matches the looked-up address. Surfaced as a
  // suggestion the operator links explicitly — never auto-applied. Two adults
  // at one address (spouses quoting separately) each need their own estimate;
  // the old silent first-hit link put the second person's quote on the first
  // person's profile.
  const [addressMatches, setAddressMatches] = useState([]);
  // The address + typed contact those matches were found and ranked for.
  // Suggestions render only while the form still matches — an edited
  // address must not keep a stale Link actionable for the previous
  // property, and an edited phone/email must not keep a stale
  // "phone matches" label (codex #3782 r1).
  const [addressMatchesFor, setAddressMatchesFor] = useState("");
  const addressMatchKey = (address, phone, email) =>
    `${String(address || "").trim()}|${phone || ""}|${email || ""}`;
  // Contact fields as typed before a link, so Unlink restores them instead
  // of leaving the unlinked customer's name/phone/email on the estimate.
  const preLinkContactRef = useRef(null);

  // The ONE way a customer row becomes the linked customer — shared by the
  // Customer Lookup list and the address-match suggestion. The lookup list
  // adopts the customer's address (the operator searched by person); the
  // suggestion keeps the address the operator just looked up.
  function applyCustomerLink(c, { adoptAddress }) {
    if (customerSwitchLocked) return;
    const name = `${c.firstName || ""} ${c.lastName || ""}`.trim();
    const previousPick = pickedContactRef.current;
    if (!preLinkContactRef.current) {
      // What an unlink restores. After a search-picked lead the fields hold
      // that lead's contact, not something the operator typed, so the
      // snapshot is blank: unlinking this customer must not bring it back.
      preLinkContactRef.current = linkedLead
        ? { customerName: "", customerPhone: "", customerEmail: "", isRecurringCustomer: form.isRecurringCustomer }
        : {
          customerName: form.customerName || "",
          // Only what the operator typed: a phone or email an earlier pick
          // left behind (its link since removed) is not restored either.
          customerPhone: typedContact(form, "customerPhone", previousPick),
          customerEmail: typedContact(form, "customerEmail", previousPick),
          isRecurringCustomer: form.isRecurringCustomer,
        };
    }
    // The server's membership verdict (hasActivePlan on the search and
    // address-match rows) is the one rule: a tier, or a positive monthly rate
    // with no tier; Commercial and the sentinel tiers are not members. The
    // preview must not copy a stricter predicate of its own.
    const hasActivePlan = matchHasActivePlan(c);
    // A lead picked from this search belongs to someone else than the
    // customer now chosen: drop that link and its service hint, or the save
    // would post this customer's contact with the other person's lead id. A
    // lead that came with the page (Leads → Create Estimate) is kept, as before.
    const dropSearchLead = !!linkedLead && form.leadId === linkedLead.id;
    if (dropSearchLead) setLinkedLead(null);
    setForm((f) => ({
      ...f,
      ...(dropSearchLead && f.leadId === linkedLead.id ? { leadId: "", leadServiceInterest: "" } : {}),
      customerId: c.id || "",
      propertyId: "",
      // A different link is a different home: the roof style and eave feet were confirmed for the old one, address or not.
      // Picking the SAME customer again keeps them.
      ...((c.id || "") !== f.customerId ? roofStyleReset() : {}),
      ...(adoptAddress
        ? { ...(c.address && c.address !== f.address ? clearedPropertyFields() : {}), address: c.address || f.address }
        : {}),
      customerName: name,
      // A value this customer lacks keeps what the operator TYPED, never a
      // phone or email an earlier pick (a lead or another customer) put there.
      customerPhone: c.phone || (dropSearchLead ? "" : typedContact(f, "customerPhone", previousPick)),
      customerEmail: c.email || (dropSearchLead ? "" : typedContact(f, "customerEmail", previousPick)),
      // No plan: the address suggestion resets the loyalty flag (it may have
      // been set for whoever was linked before); the lookup list keeps the
      // operator's own answer, as it always has.
      // A different customer than the one already linked never inherits the
      // previous customer's loyalty flag.
      isRecurringCustomer: hasActivePlan
        ? "YES"
        : adoptAddress && !switchedCustomer(f.customerId, c.id) ? f.isRecurringCustomer : "NO",
    }));
    pickedContactRef.current = { customerPhone: c.phone || "", customerEmail: c.email || "" };
    setExistingCustomerMatch(c);
    setAddressMatches([]);
    setCustomerSearch("");
    setCustomers([]);
    setLeadMatches([]);
    // isRecurringCustomer is a pricing input — a preview or saved row priced
    // before the link is stale.
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }

  // Picking a lead from the search fills the same fields the Leads page's
  // Create Estimate button passes (leadEstimateParams in LeadsTabs.jsx) and
  // ties the estimate to that lead. No customer is linked: a lead has none.
  function applyLeadLink(lead) {
    if (!canChangeLeadLink) return;
    const name = [lead.first_name, lead.last_name].filter(Boolean).join(" ").trim();
    const hadSelection = !!(form.customerId || form.leadId || linkedLead || existingCustomerMatch);
    const previousPick = pickedContactRef.current;
    const leadAddress = leadServiceAddress(lead);
    setForm((f) => ({
      ...f,
      leadId: lead.id,
      customerId: "",
      propertyId: "",
      // The same lead picked again keeps the pick; a different lead, or a lead replacing a customer, is a different home.
      ...(lead.id !== f.leadId || f.customerId ? roofStyleReset() : {}),
      ...(leadAddress && leadAddress !== f.address ? clearedPropertyFields() : {}),
      address: leadAddress || f.address,
      customerName: name || f.customerName || "",
      // A value the lead does not have keeps what the operator TYPED, and
      // nothing else: not while another person is selected (hadSelection),
      // and not a value an earlier pick left behind after its link was
      // removed (typedContact / pickedContactRef).
      customerPhone: lead.phone || (hadSelection ? "" : typedContact(f, "customerPhone", previousPick)),
      customerEmail: lead.email || (hadSelection ? "" : typedContact(f, "customerEmail", previousPick)),
      leadServiceInterest: lead.service_interest || "",
      // A lead is not a recurring customer; the loyalty flag may have been set
      // for whoever was linked before.
      isRecurringCustomer: "NO",
    }));
    preLinkContactRef.current = null;
    pickedContactRef.current = { customerPhone: lead.phone || "", customerEmail: lead.email || "" };
    setExistingCustomerMatch(null);
    setLinkedLead({ id: lead.id, name: name || "(no name)" });
    setAddressMatches([]);
    setCustomerSearch("");
    setCustomers([]);
    setLeadMatches([]);
    // isRecurringCustomer is a pricing input — a preview priced before the
    // link is stale.
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }

  // Drops the link and keeps the fields. pickedContactRef is NOT reset: the
  // phone and email are still that lead's, and the next pick clears them.
  function unlinkLead() {
    if (!canChangeLeadLink) return;
    setLinkedLead(null);
    setForm((f) => ({ ...f, leadId: "" }));
  }

  // Unlink is offered only where a save can actually honor it: the revise
  // PUT keeps the row's customer_id (codex #3768 r1), and a grouped sibling
  // must share the anchor's customer or the save 400s (codex #3768 r3).
  const canUnlink = !editMode?.id && !groupAnchorId;
  // A revision keeps the row's customer: the revise endpoint answers 409 to a
  // different customer (the customer's link is a bearer link into this quote).
  // So the lookup is switched off while a linked estimate is being revised.
  const customerSwitchLocked = !!editMode?.id && !!form.customerId;
  // A lead can be linked or unlinked only where a save will honor it: a NEW,
  // ungrouped draft that has not been saved yet. A revise sends leadId null
  // and keeps the row's own linkage, so on a saved or revised estimate the
  // lead list is not offered and the link line is read-only.
  const canChangeLeadLink = canUnlink && !savedId;

  // The contact boxes close whenever the tool turns to another estimate, by
  // any path: a loaded or saved estimate (editMode id), a multi-property
  // group's Edit or "Add another property" (group anchor), next estimate.
  // Keyed on the identity, not on each handler, so a new path cannot miss it.
  const contactIdentityKey = `${editMode?.id || ""}|${groupAnchorId || ""}`;
  useEffect(() => {
    setContactOpen(false);
  }, [contactIdentityKey]);

  // Drops the linked customer but keeps the typed contact fields, so a wrong
  // link (address suggestion, deep link, or a mis-click) is one tap to undo.
  function unlinkCustomer() {
    setExistingCustomerMatch(null);
    // No snapshot (edit hydration, deep link): keep the contact fields as
    // they are — only the linkage and its pricing flag go.
    const restore = preLinkContactRef.current || { isRecurringCustomer: "NO" };
    preLinkContactRef.current = null;
    setForm((f) => ({ ...f, customerId: "", propertyId: "", ...restore }));
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }
  // What the linked customer already buys and pays PER APPLICATION today —
  // the office prices an upgrade against this. Read-only context: it never
  // feeds the quote, so a failed/absent load just renders no panel (the
  // behavior before this existed) rather than blocking the builder.
  const [customerSpend, setCustomerSpend] = useState(null);
  useEffect(() => {
    // Clear FIRST, on every relink. The chip above switches to the newly
    // linked customer the instant staff clicks them, so carrying the
    // previous customer's figures until this fetch resolves would caption
    // one customer's per-application prices with another customer's name —
    // and these are numbers the office reads out loud. The cancelled guard
    // below stops a slow response for an earlier selection from landing on
    // top of the current one; this stops the stale render before it.
    setCustomerSpend(null);
    // The EFFECTIVE linked customer, not just a search-and-click match
    // (codex #3353 r3): opening the builder through the existing-customer
    // deep link (?tab=new&customerId=…) seeds form.customerId but
    // deliberately leaves existingCustomerMatch null, so keying only off the
    // match left the panel absent on exactly the entry path where staff
    // already told us which customer they mean.
    const customerId = existingCustomerMatch?.id || form.customerId;
    if (!customerId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(
          `/api/admin/estimates/customer-spend/${encodeURIComponent(customerId)}`,
          { headers: authHeaders },
        );
        if (!r.ok) {
          if (!cancelled) setCustomerSpend(null);
          return;
        }
        const d = await r.json();
        if (!cancelled) setCustomerSpend(d);
      } catch {
        if (!cancelled) setCustomerSpend(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [existingCustomerMatch?.id, form.customerId]);
  const [customerProperties, setCustomerProperties] = useState([]);
  const [propertiesError, setPropertiesError] = useState("");
  useEffect(() => {
    setCustomerProperties([]);
    setPropertiesError("");
    if (!form.customerId) return undefined;
    const controller = new AbortController();
    void adminFetch(`/admin/customers/${encodeURIComponent(form.customerId)}/properties`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load service properties. Retry before choosing an address.");
        const data = await response.json();
        if (!controller.signal.aborted) setCustomerProperties(data.properties || []);
      }).catch((error) => { if (!controller.signal.aborted) setPropertiesError(error.message); });
    return () => controller.abort();
  }, [form.customerId]);

  function selectServiceProperty(propertyId) {
    const property = customerProperties.find((item) => item.id === propertyId);
    if (!property) { set("propertyId", ""); return; }
    const address = [[property.address_line1, property.address_line2].filter(Boolean).join(" "), property.city,
      [property.state, property.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    set("address", address);
    setForm((current) => ({ ...current, propertyId }));
  }

  // The linked customer's OPEN address-review cards (an owed unit number,
  // an unverified address) from the call that created the lead. Without
  // this the property panel prices whatever address the lead carries and
  // nothing on this page says the office still owes a callback for it —
  // the Triage Inbox knew, the estimate tool didn't (2026-09-02: a tenant's
  // bare complex address quoted as a 358-unit commercial property).
  // Read-only context, same fail-open contract as customerSpend.
  const [openAddressAsks, setOpenAddressAsks] = useState([]);
  const openAddressNotice = addressAskNotice(openAddressAsks);
  useEffect(() => {
    setOpenAddressAsks([]);
    const customerId = existingCustomerMatch?.id || form.customerId;
    if (!customerId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const r = await adminFetch(
          // active = open OR in_progress: a card the office already claimed
          // is still an owed callback (pre-push codex P1).
          `/admin/triage?address_confirmation=true&status=active&customer_id=${encodeURIComponent(customerId)}`,
        );
        if (!r.ok) return;
        const d = await r.json();
        if (cancelled) return;
        // Validation-ask cards only: the address_review lane also files
        // multi-property / second-address / property-role / dropped-call
        // cards, which are not "this address may be wrong" (codex r1 P2).
        setOpenAddressAsks(filterAddressAsks(d.items));
      } catch {
        if (!cancelled) setOpenAddressAsks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [existingCustomerMatch?.id, form.customerId]);
  const [satelliteStatus, setSatelliteStatus] = useState({ type: "", msg: "" });
  const [satelliteData, setSatelliteData] = useState(null);
  const [lookupMeta, setLookupMeta] = useState(null);
  // GATE_CAGE_TWO_SIZES is global, not per property: the Pool Cage Size box offers two
  // sizes once ANY server response says so (lookup, calculate, reopen) and the latest
  // response replaces it. Never cleared with the estimate, the lookup or an address change.
  const [cageTwoSizes, setCageTwoSizes] = useState(false);
  // The cage size an existing estimate was opened with (SMALL or OVERSIZED stays listed, see
  // poolCageSizeOptions). Set at the reopen sites, reset when a new estimate starts.
  const [loadedCageSize, setLoadedCageSize] = useState("");
  // Business-identity scope question (GATE_LOOKUP_BUSINESS_IDENTITY): the
  // CSR's answer for ONE address, re-sent on every lookup of it; a server 409
  // can raise the question on its own.
  const occupancyRef = useRef({ address: "", answer: "" });
  const [scopeConflict, setScopeConflict] = useState("");
  // The remembered answer belongs to ONE lookup profile. Whenever that profile
  // is dropped or replaced by a saved estimate's (Clear All, a new or another
  // estimate, a prefill, an address change) the answer goes with it: a loaded
  // estimate's own saved answer rides its profile and is re-sent from there.
  function forgetScopeAnswer() {
    occupancyRef.current = { address: "", answer: "" };
    setScopePending(null);
    setScopeConflict("");
  }
  const scopeUnresolved = enrichedProfile?.serviceScopeDecision === "scope_unresolved"
    && !enrichedProfile?.occupancyAnswer;
  // An answer just clicked is not applied until the lookup it started comes
  // back carrying it. Until then (in flight, or failed) the profile on screen
  // is still sized for the OLD scope, so pricing stays blocked.
  const [scopePending, setScopePending] = useState(null);
  // A profile with no business verdict at all (a whole-property lookup skips
  // the business check) has no scope to wait for, so nothing is pending.
  // "Not this business" leaves no scope decision, so any answer is applied
  // once the profile carries it back as occupancyAnswer.
  const hasScopeVerdict = !!(
    enrichedProfile?.businessIdentity
    || enrichedProfile?.serviceScopeDecision
    || enrichedProfile?.occupancyAnswer
  );
  const scopeAnswerPending = !!scopePending
    && scopePending.address === form.address.trim()
    && hasScopeVerdict
    && enrichedProfile.occupancyAnswer !== scopePending.answer;
  // The last lookup ran as a whole-property (HOA / multifamily) job, which
  // skips the business check, and the business type has since changed to
  // something else: that profile was never asked suite vs building, so a
  // fresh lookup is required before pricing.
  const formIsWholeProperty = ["hoa_common_area", "multifamily"].includes(form.commercialRiskType)
    || /^(?:hoa|multifamily)/.test(String(form.commercialSubtype || ""));
  const scopeLookupStale = !!enrichedProfile && !formIsWholeProperty
    && (lookupMeta?.businessIdentityBypassed === true || enrichedProfile.businessIdentityBypassed === true);
  const scopeQuestion = scopeUnresolved
    ? (enrichedProfile.serviceScopeQuestion || SCOPE_QUESTION)
    : (scopeAnswerPending ? SCOPE_QUESTION : (scopeLookupStale ? SCOPE_STALE_NOTICE : scopeConflict));
  // A server-raised question belongs to the lookup it came from: a cleared
  // or re-addressed lookup (no profile) drops it.
  useEffect(() => {
    if (!enrichedProfile) setScopeConflict("");
  }, [enrichedProfile]);
  const [verifySaveState, setVerifySaveState] = useState({});
  const verificationVersionRef = useRef(0);


  // A "saved" badge only describes the values it was clicked for — moving to
  // another address or editing sqft/lot/stories re-arms the action.
  useEffect(() => {
    ++verificationVersionRef.current;
    setVerifySaveState({});
  }, [form.address, form.homeSqFt, form.lotSqFt, form.stories]);

  // Live engine preview for the treatable-turf "Lot estimate" fallback.
  // Originally stale-imagery only (codex P1 r2 + pre-push P1 r3 #3098);
  // widened 2026-08-28 to EVERY profile: the local lot × (1 − impervious%)
  // − beds heuristic below skipped the building footprint, hardscape and
  // the engine's plausible-max cap, so a 2026 new build (AI turf 0 sf,
  // impervious 0%) showed "Lot est. 4,920 sf" — the whole parcel, house
  // included — while /calculate-estimate priced 2,368 and the customer's
  // estimate said so. When the rep edits the fields that feed pricing,
  // re-ask /turf-preview so the displayed number keeps tracking what
  // /calculate-estimate will price. The payload is the SAME profile shape
  // doGenerate builds (spread profile + the identical form overrides,
  // parseInt semantics and the blank-bed-area→0 default included) so the
  // server can run it through the real translate/engine boundary.
  // Debounced; a sequence counter drops out-of-order responses. Null while
  // no fresh answer — the render falls back to the profile's lookup-time
  // value (stale-imagery path) or the local heuristic (fail-open).
  const [enginePreviewSf, setEnginePreviewSf] = useState(null);
  const enginePreviewSeq = useRef(0);
  const turfUnobservable = enrichedProfile?.turfObservation === "unobservable";
  // The Lot box governs, exactly as in the priced profile.
  const previewLotSqFt = parseNonNegativeInteger(form.lotSqFt) ?? 0;
  useEffect(() => {
    setEnginePreviewSf(null);
    // Bump the sequence BEFORE any early return so an in-flight answer for
    // the previous profile can never land after the lot clears (pre-push
    // P1: switching to a lot-less address would otherwise re-display the
    // prior property's turf area).
    const seq = ++enginePreviewSeq.current;
    // Without a lot the engine has nothing to derive from — the local
    // heuristic returns null there too, so skip the round-trip.
    if (previewLotSqFt <= 0) return undefined;
    const timer = setTimeout(async () => {
      try {
        // The SAME builder doGenerate uses — preview and priced request
        // share one profile construction by design.
        const previewProfile = buildTurfRequestProfile(enrichedProfile || {}, form);
        // Preview only renders while Confirmed Sq Ft is blank.
        delete previewProfile.measuredTurfSf;
        const r = await fetch("/api/admin/estimator/turf-preview", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
          body: JSON.stringify({ profile: previewProfile }),
        });
        if (!r.ok) return;
        const data = await r.json();
        if (seq !== enginePreviewSeq.current) return;
        const sf = Number(data?.turfSf);
        // Zero is a REAL engine answer (footprint + hardscape can consume
        // the lot) — coercing it to null would fall back to a stale
        // positive number (codex P2 r4 #3098). Null only for no-answer.
        setEnginePreviewSf(Number.isFinite(sf) && sf >= 0 ? Math.round(sf) : null);
      } catch {
        // Fall back to the lookup-time profile value / local heuristic.
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [
    previewLotSqFt,
    enrichedProfile,
    form.lotSqFt,
    form.homeSqFt,
    form.stories,
    form.bedArea,
    form.propertyType,
    form.isCommercial,
    form.commercialSubtype,
    form.commercialRiskType,
    form.commercialPestCadence,
    form.commercialInteriorService,
    form.commercialLawnCadence,
    form.treeShrubDensity,
    form.mosquitoPressure,
    form.hasPool,
    form.hasPoolCage,
    form.poolCageSize,
    form._poolCageSizeEdited,
    form._storiesEdited,
    form.shrubDensity,
    form.treeDensity,
    form.landscapeComplexity,
    form.nearWater,
  ]);

  const saveVerifiedValues = useCallback(async (field) => {
    const key = { squareFootage: "homeSqFt", lotSize: "lotSqFt", stories: "stories" }[field];
    const value = Number(form[key]);
    const address = form.address.trim();
    if (!key || !address || !Number.isFinite(value) || value <= 0) return;
    if (field === "stories" && !form._storiesEdited && enrichedProfile?.storiesSource === "default") return;
    if (field === "squareFootage" && homeSqFtIsUnverifiedPlatMedian(form, enrichedProfile)) return;
    const fields = { [field]: value };
    const version = verificationVersionRef.current;
    setVerifySaveState((s) => ({ ...s, [field]: "saving" }));
    try {
      const r = await fetch("/api/admin/estimator/property-lookup/verify", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ address, fields }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (formAddressRef.current.trim() !== address || verificationVersionRef.current !== version) return;
      setVerifySaveState((s) => ({ ...s, [field]: "saved" }));
      // A verified size or story count is the operator's measurement, same
      // as typing it: the next Generate prices it as measured, not as the
      // lookup's estimate (Codex #4840 r12 P2).
      const editedFlag = { squareFootage: "_homeSqFtEdited", stories: "_storiesEdited" }[field];
      if (editedFlag) {
        setForm((f) => (Number(f[key]) === value ? { ...f, [editedFlag]: true } : f));
      }
    } catch {
      if (formAddressRef.current.trim() !== address || verificationVersionRef.current !== version) return;
      setVerifySaveState((s) => ({ ...s, [field]: "error" }));
    }
  }, [form.address, form.homeSqFt, form.lotSqFt, form.stories, form._storiesEdited, enrichedProfile]);

  // Unit-count corrections have their OWN save action (pre-push codex P0
  // r5): the shared sqft/lot/stories save would also bless every populated
  // lookup dimension as tech-verified — correcting a wrong count must not
  // permanently verify whole-building sqft it rode in with. It also needs
  // to exist when NO fieldVerify flag rendered the shared button (a
  // confident-but-wrong listing count produces no flag).
  const [unitSaveState, setUnitSaveState] = useState("");
  useEffect(() => {
    setUnitSaveState("");
  }, [form.address, form.unitCount, form._unitCountAddress]);
  const unitCountNumber = Number(form.unitCount);
  const unitCountSavable =
    form._unitCountEdited &&
    form._unitCountAddress === form.address &&
    String(form.unitCount || "").trim() !== "" &&
    Number.isInteger(unitCountNumber) &&
    unitCountNumber >= 1;
  const saveVerifiedUnitCount = useCallback(async () => {
    const n = Number(form.unitCount);
    if (!form.address || form._unitCountAddress !== form.address || !Number.isInteger(n) || n < 1) return;
    setUnitSaveState("saving");
    try {
      const r = await fetch("/api/admin/estimator/property-lookup/verify", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ address: form.address, fields: { unitCount: n } }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setUnitSaveState("saved");
      // The current quote must not keep pricing off the OLD count's
      // classification/dimensions (pre-push codex P1 r6) — re-run the
      // lookup so the rebuilt profile (verified count folded in
      // server-side) replaces the stale one. doLookup is a hoisted
      // component-scope function; a refresh failure leaves the saved
      // override intact and the operator can re-run Lookup manually.
      try { await doLookup(); } catch { /* override saved; manual re-lookup */ }
    } catch {
      setUnitSaveState("error");
    }
  }, [form.address, form.unitCount, form._unitCountAddress]);

  const resolveFleaExteriorDefault = useCallback((currentForm = form) => {
    const currentArea = parseNonNegativeInteger(currentForm.fleaExteriorAreaSqFt);
    const currentSource = currentForm.fleaExteriorAreaSource || "UNKNOWN";
    if (currentArea !== null && currentArea > 0 && currentSource !== "UNKNOWN") {
      return { area: currentArea, source: currentSource };
    }

    const confirmedExterior =
      parseNonNegativeInteger(enrichedProfile?.confirmedExteriorFleaAreaSqFt) ??
      parseNonNegativeInteger(satelliteData?.confirmedExteriorFleaAreaSqFt);
    if (confirmedExterior !== null && confirmedExterior > 0) {
      return { area: confirmedExterior, source: "CONFIRMED_SQ_FT" };
    }

    const manual = currentSource === "MANUAL_OVERRIDE" ? currentArea : null;
    if (manual !== null && manual > 0) {
      return { area: manual, source: "MANUAL_OVERRIDE" };
    }

    const measured =
      parseNonNegativeInteger(currentForm.measuredTurfSf) ??
      parseNonNegativeInteger(enrichedProfile?.measuredTurfSf);
    if (measured !== null && measured > 0) {
      return { area: measured, source: "MEASURED_TURF" };
    }

    const ai = lookupTurfIsStale(enrichedProfile, formDimensions(currentForm))
      ? null
      : parseNonNegativeInteger(enrichedProfile?.estimatedTurfSf) ??
        parseNonNegativeInteger(satelliteData?.estimatedTurfSf);
    if (ai !== null && ai > 0) {
      return { area: ai, source: "AI_ESTIMATE" };
    }

    return { area: 0, source: "UNKNOWN" };
  }, [enrichedProfile, form, satelliteData]);

  const setFleaExteriorEnabled = useCallback((enabled) => {
    setForm((f) => {
      const next = {
        ...f,
        svcFlea: enabled ? true : f.svcFlea,
        svcFleaExterior: enabled,
      };
      if (enabled) {
        const resolved = resolveFleaExteriorDefault(f);
        next.fleaExteriorAreaSqFt = String(resolved.area);
        next.fleaExteriorAreaSource = resolved.source;
      }
      return next;
    });
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, [resolveFleaExteriorDefault]);

  // An AI_ESTIMATE flea area is a COPY of the lookup turf. When a dimension
  // edit makes that turf stale, the copy is re-resolved (a measured or
  // confirmed area is the operator's and stays) — otherwise it kept pricing
  // after pricing itself dropped the turf (codex r2 P1 #4871).
  useEffect(() => {
    setForm((f) => {
      if (f.fleaExteriorAreaSource !== "AI_ESTIMATE") return f;
      if (!lookupTurfIsStale(enrichedProfile, formDimensions(f))) return f;
      const resolved = resolveFleaExteriorDefault({ ...f, fleaExteriorAreaSqFt: "0", fleaExteriorAreaSource: "UNKNOWN" });
      return { ...f, fleaExteriorAreaSqFt: String(resolved.area), fleaExteriorAreaSource: resolved.source };
    });
  }, [form.lotSqFt, form.homeSqFt, form.stories, enrichedProfile]);

  const setFleaExteriorZone = useCallback((zone, checked) => {
    setForm((f) => {
      const zones = new Set(Array.isArray(f.fleaExteriorZones) ? f.fleaExteriorZones : []);
      if (checked) zones.add(zone);
      else zones.delete(zone);
      return { ...f, fleaExteriorZones: Array.from(zones) };
    });
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
  }, []);

  useEffect(() => {
    const incoming = {
      leadId: initialLeadId,
      customerId: initialCustomerId,
      address: initialAddress,
      customerName: initialCustomerName,
      customerPhone: initialCustomerPhone,
      customerEmail: initialCustomerEmail,
      leadServiceInterest: initialServiceInterest,
    };
    if (!Object.values(incoming).some(Boolean)) return;
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    setLookupStatus({ type: "", msg: "" });
    setEnrichedProfile(null);
    forgetScopeAnswer();
    setExistingCustomerMatch(null);
    setAddressMatches([]);
    preLinkContactRef.current = null;
    resetSearchPick();
    setSatelliteStatus({ type: "", msg: "" });
    setSatelliteData(null); setExclusionStudio(null);
    // A fresh lead/customer prefill is a new job — never chain it into a
    // previous customer's multi-property group.
    setGroupAnchorId(null);
  }, [
    initialAddress,
    initialCustomerEmail,
    initialCustomerId,
    initialCustomerName,
    initialCustomerPhone,
    initialLeadId,
    initialServiceInterest,
  ]);

  const [discountPresets, setDiscountPresets] = useState([]);
  const [serviceCreditPresets, setServiceCreditPresets] = useState([]);
  const [fleaPricingConfig, setFleaPricingConfig] = useState(null);
  // Whether the SERVER will actually honor a rented-stations selection.
  // GATE_TERMITE_STATION_RENTAL defaults off and the engine silently reprices
  // a dark 'rent' to outright purchase — so offering the control while the
  // gate is down lets an operator pick "Rented" and send a purchase quote
  // carrying the install charge. The first server calculation already ignored
  // the choice, so the save-time recompute check sees no drift to warn about
  // (codex P1). Fail closed: null/false hides the control entirely.
  const [termiteRentalAvailable, setTermiteRentalAvailable] = useState(false);
  // Bermuda-suppression add-on availability (GATE_BERMUDA_SUPPRESSION, read
  // at request time server-side). Explicit true only — 404 / transport
  // failure / older server all keep the option hidden rather than offering
  // a control the engine would reject with a 400.
  const [bermudaSuppressionAvailable, setBermudaSuppressionAvailable] = useState(false);
  // Bora-Care attic v2 availability (GATE_BORACARE_ATTIC_V2, owner 2026-11-28).
  // Read from the same lawn_pricing_v2 startup fetch; explicit true only.
  const [boraCareAtticV2Available, setBoraCareAtticV2Available] = useState(false);
  // Pre-slab large-slab accuracy rules (GATE_PRESLAB_LARGE_RULES, owner 2026-12-02).
  // Read from the same lawn_pricing_v2 startup fetch and updated from /calculate-estimate.
  const [preSlabLargeRulesAvailable, setPreSlabLargeRulesAvailable] = useState(false);
  const [estimatorNewServicesV1Available, setEstimatorNewServicesV1Available] = useState(false);
  const [turfPricingV2Available, setTurfPricingV2Available] = useState(false);
  // GATE_PALM_PRICING_V2 (owner 2026-12-02): hides retired trunk nutrition on fresh quotes
  // while preserving pre-V2 legacy nutrition estimates when reopened for editing.
  const [palmPricingV2Available, setPalmPricingV2Available] = useState(false);
  const [loadedSavedPalmV2, setLoadedSavedPalmV2] = useState(null);
  const [loadedLegacyPalmNutrition, setLoadedLegacyPalmNutrition] = useState(false);
  const effectivePalmPricingV2 = typeof loadedSavedPalmV2 === "boolean" ? loadedSavedPalmV2 : palmPricingV2Available;
  // Area add-on catalog + availability, read from the same lawn_pricing_v2 row.
  // Fail closed: enabled false (or a missing field) hides the whole group.
  const [areaAddOnCatalog, setAreaAddOnCatalog] = useState({ enabled: false, items: [] });
  // Dead Rodent Removal & Odor Treatment (GATE_DEAD_ANIMAL_REMOVAL, new quotes only).
  // Explicit true only: a 404, a transport failure or an older server keeps the choice
  // hidden rather than offering a service the engine would refuse with a 400.
  const [deadAnimalAvailable, setDeadAnimalAvailable] = useState(false);
  const [exclusionWholeHomeAvailable, setExclusionWholeHomeAvailable] = useState(false);
  const [roofReadAvailable, setRoofReadAvailable] = useState(false); const [roofReadEpoch, setRoofReadEpoch] = useState(0);
  const [exclusionRoofStyleAvailable, setExclusionRoofStyleAvailable] = useState(false); const exclusionPricingV2 = useExclusionPricingV2(exclusionWholeHomeAvailable, editMode, form, setForm);
  // Bahia as a NEW lawn plan (GATE_LAWN_V13 has no bahia program, so the server parks it for review).
  // Only an explicit false hides the option; an older server or a failed read keeps it, and a
  // reopened estimate that already carries bahia still shows it.
  const [bahiaOffered, setBahiaOffered] = useState(true);
  const [lawnStandardSold, setLawnStandardSold] = useState(() => isLawnStandardSold());
  useEffect(() => {
    let active = true;
    applyServerTermitePricingGates(null);
    (async () => {
      try {
        const r = await adminFetch("/admin/pricing-config/lawn_pricing_v2");
        if (!r.ok) {
          if (active) applyServerTermitePricingGates(null);
          return;
        }
        const row = await r.json();
        if (active) {
          // The same row carries the pest cage gate (GATE_CAGE_TWO_SIZES): only ever sets true here;
          // the lookup, calculate and reopen responses keep setting the exact value.
          if (row?.poolCageTwoSizes === true) setCageTwoSizes(true);
          setBoraCareAtticV2Available(row?.boraCareAtticV2 === true);
          applyServerTermitePricingGates(row);
          if (row?.preSlabLargeRules === true) setPreSlabLargeRulesAvailable(true);
          if (row?.estimatorNewServicesV1 === true) setEstimatorNewServicesV1Available(true);
          setTurfPricingV2Available(row?.turfPricingV2 === true);
          if (row?.palmPricingV2 === true) setPalmPricingV2Available(true);
          setBermudaSuppressionAvailable(row?.subFeaturesAvailable?.bermudaSuppression === true);
          setAreaAddOnCatalog(readAreaAddOnCatalog(row));
          setBahiaOffered(row?.subFeaturesAvailable?.bahiaOffered !== false);
          // Same row carries tier sellability (6x hidden 2026-09-24); a DB
          // re-enable must reach this estimator on a direct load too.
          setLawnStandardSold(applyServerLawnTierConfig(row?.data));
        }
      } catch {
        if (active) applyServerTermitePricingGates(null);
      }
    })();
    return () => {
      active = false;
    };
  }, []);
  // GATE_PALM_PRICING_V2: if the gate becomes active on a fresh quote after the operator
  // picked retired nutrition (before the startup read finished), switch off nutrition so submit never fails.
  useEffect(() => {
    if (effectivePalmPricingV2 && !loadedLegacyPalmNutrition && form.palmTreatmentType === "nutrition") {
      setForm((f) => (f.palmTreatmentType === "nutrition" ? { ...f, palmTreatmentType: "insecticide" } : f));
    }
  }, [effectivePalmPricingV2, loadedLegacyPalmNutrition, form.palmTreatmentType]);

  // GATE_CAGE_TWO_SIZES: once the gate is known, a size that was not loaded from an existing estimate
  // moves to its two-size reading, visibly. A size the lookup filled (not an operator pick) reads from
  // that lookup when it was a four-size lookup: a 750 sq ft Large and a 950 sq ft Oversized both read
  // Medium. Any other Small or Oversized (a pick made before the gate was known, or a stale draft) moves
  // to Medium or Large; an operator's Medium or Large stays.
  useEffect(() => {
    if (!cageTwoSizes) return;
    const size = String(form.poolCageSize || "").toUpperCase();
    if (!size || size === loadedCageSize) return;
    const operatorPick = !!form._poolCageSizeEdited || (form._manualFields || []).includes("poolCageSize");
    const fromLookup = !operatorPick && lookupMeta?.poolCageTwoSizes !== true ? lookupTwoSizeCage(enrichedProfile) : null;
    const reading = fromLookup || POOL_CAGE_TWO_SIZE_OF[size];
    if (reading && reading !== size) {
      // Not set(): an automatic conversion is not an operator pick. It must not join _manualFields or
      // _poolCageSizeEdited, so it keeps its provenance (a later lookup may still replace it). It does the
      // same estimate invalidation a size change normally causes.
      setForm((f) => ({ ...f, poolCageSize: reading }));
      setEstimate(null);
      setSavedId(null);
      setSavedViewUrl(null);
    }
  }, [cageTwoSizes, form.poolCageSize, form._poolCageSizeEdited, form._manualFields, loadedCageSize, enrichedProfile, lookupMeta]);
  useEffect(() => {
    (async () => {
      try {
        const r = await adminFetch("/admin/discounts");
        if (!r.ok) return;
        const rows = await r.json();
        const manual = (rows || [])
          .filter(isEstimatorManualDiscount)
          .sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999));
        const serviceCredits = (rows || [])
          .filter(isServiceSpecificCredit)
          .sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999));
        setDiscountPresets(manual);
        setServiceCreditPresets(serviceCredits);
      } catch {
        /* ignore */
      }
    })();
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await adminFetch("/admin/pricing-config/onetime_flea");
        if (!r.ok) return;
        const row = await r.json();
        if (active) setFleaPricingConfig(row?.data || null);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Live rodent bait pricing rows (codex #3591 r34 P1): the sidebar's tier
  // count reads rodentBaitWaveguardFlags() and the bracket helper reads the
  // ladder, both module state the LEGACY estimator's loader mutates through
  // these same appliers — this view never loaded them, so it advertised the
  // in-code default (Silver) while the server priced from the live row
  // (Bronze). Same semantics as EstimatePage.refreshPricingConfig: a 404 is
  // AUTHORITATIVE (row removed ⇒ reset to the in-code default via `null`),
  // any other failure leaves the last applied state. The posture state
  // (declared beside the preview memo) is refreshed AFTER all three rows
  // apply, so the memo re-runs once against the live ladder + flags.
  useEffect(() => {
    let active = true;
    const fetchRow = async (key) => {
      try {
        const r = await adminFetch(`/admin/pricing-config/${key}`);
        if (r.status === 404) return { ok: true, data: null };
        if (!r.ok) return { ok: false, data: null };
        const body = await r.json();
        return { ok: true, data: body?.data ?? null, effective: body?.effective ?? null, boraCareAtticV2: body?.boraCareAtticV2 === true, wholeHome: body?.exclusionWholeHome === true, roofRead: body?.roofEntryRead === true, roofStyle: body?.exclusionRoofStyle === true, exclusionPricingV2: body?.exclusionPricingV2 === true };
      } catch {
        return { ok: false, data: null };
      }
    };
    (async () => {
      const [bracketsRow, setupRow, waveguardRow] = await Promise.all([
        fetchRow("rodent_bait_brackets"),
        fetchRow("rodent_setup_fee"),
        fetchRow("rodent_waveguard"),
      ]);
      if (!active) return;
      // The palm minimum is independent of the rodent rows: a failed load keeps the $75 default.
      fetchRow("palm_pricing").then((palmRow) => applyConfigRowIfActive(active, palmRow, applyServerPalmPricingConfig));
      fetchRow("onetime_boracare").then((bcRow) => applyBoraCareRowIfActive(active, bcRow));
      fetchRow("termite_annual_plan").then((annualRow) => applyConfigRowIfActive(active, annualRow, applyServerTermiteAnnualPlanPricingConfig));
      setExclusionWholeHomeAvailable(waveguardRow.wholeHome === true);
      setRoofReadAvailable(waveguardRow.roofRead === true);
      setExclusionRoofStyleAvailable(waveguardRow.roofStyle === true); exclusionPricingV2.setAvailable(waveguardRow.exclusionPricingV2 === true);
      // ALL THREE rows or nothing (codex #3591 r55 local P1): applying a
      // partial set leaves module defaults beside live values — the sidebar
      // could advertise a Silver/discounted posture the server's disabled
      // policy won't give. A failed load keeps the fail-closed posture
      // (tierQualifier false ⇒ rodent stays out of the member-key preview).
      if (bracketsRow.ok && setupRow.ok && waveguardRow.ok) {
        applyServerRodentBaitBracketsPricingConfig(bracketsRow.data);
        applyServerRodentSetupFeePricingConfig(setupRow.data);
        applyServerRodentWaveguardPricingConfig(waveguardRow.data);
        setRodentWaveguardPosture(rodentBaitWaveguardFlags());
      } else {
        setRodentWaveguardPosture({ tierQualifier: false, excludeFromPctDiscount: true, unavailable: true });
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await adminFetch("/admin/pricing-config/termite_rental");
        if (!r.ok) return;
        const row = await r.json();
        // Explicit true only — a 404 (row not seeded), a transport failure,
        // or an older server that does not send the field all keep the
        // rental choice hidden rather than offering an option the engine
        // would silently discard.
        if (active) setTermiteRentalAvailable(row?.featureAvailable === true);
      } catch {
        /* ignore — stays unavailable */
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await adminFetch("/admin/pricing-config/rodent_dead_animal_removal");
        if (!r.ok) return;
        const row = await r.json();
        if (active) setDeadAnimalAvailable(row?.featureAvailable === true);
      } catch {
        /* ignore — stays unavailable */
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await adminFetch("/admin/pricing-config/mosquito_misting_pricing");
        if (!r.ok) return;
        const row = await r.json();
        if (active) setMistingAvailability(readMistingAvailability(row));
      } catch {
        /* ignore — stays hidden */
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  function applyDiscountPreset(key) {
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    if (!key) {
      setForm((f) => ({
        ...f,
        manualDiscountPreset: "",
        manualDiscountType: "NONE",
        manualDiscountValue: "",
        manualDiscountLabel: "",
        manualDiscountInternalReason: "",
      }));
      return;
    }
    if (key === "__custom__") {
      // "Custom…" is a hardcoded sentinel, not a catalog row, so there is no
      // discount_type to source the manual type from the way the preset
      // branch below does. Leaving the type alone meant a fresh form kept
      // its "NONE" default, buildManualDiscountPayload returned null, and
      // the operator's amount was dropped with no warning at all. Seed
      // PERCENT (the common custom case) while preserving a type the
      // operator already chose, so switching presets never clobbers it.
      setForm((f) => ({
        ...f,
        manualDiscountPreset: key,
        manualDiscountType:
          f.manualDiscountType && f.manualDiscountType !== "NONE"
            ? f.manualDiscountType
            : "PERCENT",
      }));
      return;
    }
    const d = discountPresets.find((x) => x.discount_key === key);
    if (!d) return;
    const manualType = manualDiscountTypeForCatalogRow(d);
    setForm((f) => ({
      ...f,
      manualDiscountPreset: key,
      manualDiscountType: manualType,
      manualDiscountValue: isCustomDiscountTemplate(d) ? "" : String(d.amount || 0),
      manualDiscountLabel: d.name,
    }));
  }

  // "Add another property": chain a sibling estimate for the same customer —
  // keeps the contact identity, clears the property/services/quote, and links
  // the next save into the anchor's group (groupWithEstimateId). The catalog
  // Multi-Home Discount is pre-selected on the new draft (owner decision
  // 2026-08-06: the 10% applies to EVERY property in a multi-property group —
  // add it to the first estimate too via Edit if it was saved without one).
  // The lead link is NOT carried over: a lead attaches to one estimate.
  function addAnotherProperty(prefill = {}) {
    if (dirty && !window.confirm("Start another property and discard unsaved changes?")) return;
    const anchorId = savedId || editMode?.id;
    if (!anchorId) return;
    setGroupAnchorId(anchorId);
    lookupAbortRef.current?.abort();
    lookupSeqRef.current += 1;
    onStartNew?.();
    setEditMode(null); fieldFinding.clearEdit();
    // The county-roll warning is scoped to the draft it was loaded for (codex r21 P2).
    setAddressUnverified(null);
    setConfirmAddress(false);
    draftIdRef.current = null;
    setEditLoadError(null);
    // The previous estimate's saved cage size no longer applies to this new property.
    setLoadedCageSize("");
    setLoadedSavedPalmV2(null);
    setLoadedLegacyPalmNutrition(false);
    const multiHome = discountPresets.find((x) => x.discount_key === "multi_home");
    setForm((f) => ({
      ...buildDefaultEstimateForm({
        customerId: f.customerId,
        customerName: f.customerName,
        customerPhone: f.customerPhone,
        customerEmail: f.customerEmail,
        address: prefill.address || "",
      }),
      // Account-level facts survive the property reset (codex #3244 r7):
      // the recurring-customer 15% one-time perk belongs to the PERSON —
      // resetting it silently overcharges a member's second property, and
      // the new address's lookup can't rediscover membership keyed to the
      // primary address.
      isRecurringCustomer: f.isRecurringCustomer,
      ...(multiHome
        ? {
          manualDiscountPreset: "multi_home",
          manualDiscountType: manualDiscountTypeForCatalogRow(multiHome),
          manualDiscountValue: String(multiHome.amount || 0),
          manualDiscountLabel: multiHome.name,
        }
        : {}),
    }));
    setEnrichedProfile(null);
    forgetScopeAnswer();
    setSatelliteData(null); setExclusionStudio(null);
    setSatelliteStatus({ type: "", msg: "" });
    setLookupStatus({ type: "", msg: "" });
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    setPriceRecomputeNotice(null);
    // The reopen alert belongs to the previous estimate (codex r4 P2).
    setReopenNotice("");
  }

  function toggleServiceSpecificDiscount(key) {
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    setForm((f) => {
      const current = new Set(Array.isArray(f.serviceSpecificDiscountKeys) ? f.serviceSpecificDiscountKeys : []);
      if (current.has(key)) current.delete(key);
      else current.add(key);
      return { ...f, serviceSpecificDiscountKeys: Array.from(current) };
    });
  }

  // The CSR's answer to the scope question: remembered for this address and
  // sent with the re-run lookup, which returns the decided scope.
  function answerScope(answer) {
    // The answer already applied, clicked again: nothing changes, and sizes
    // staff typed for this scope stay.
    if (!scopeQuestion && enrichedProfile?.occupancyAnswer === answer) return;
    occupancyRef.current = { address: form.address.trim(), answer };
    setScopePending({ address: form.address.trim(), answer });
    // A different scope is a different property to measure and classify: a
    // suite's sizes, termite measurements and commercial typing are not the
    // building's, nor a rejected business's the base property's. The form
    // gets the same reset a replaced property gets (clearedPropertyFields),
    // and the re-run lookup fills it for the new scope.
    setForm((f) => ({
      ...f,
      ...clearedPropertyFields(),
      // Same address, same service property: the link and the seal scope stay.
      propertyId: f.propertyId,
      exclSealScope: f.exclSealScope,
      exclusionChecklist: f.exclusionChecklist,
      // The roof style stays; the eave feet were measured for the old scope and must be measured again
      // (clearedPropertyFields above already emptied them).
      exclRoofStyle: f.exclRoofStyle,
      _homeSqFtEdited: false,
      _lotSqFtEdited: false,
      _storiesEdited: false,
    }));
    void doLookup({ occupancy: answer });
  }

  async function doLookup({ refresh = false, occupancy } = {}) {
    const address = form.address.trim();
    if (occupancy) occupancyRef.current = { address, answer: occupancy };
    // A reopened estimate has the saved answer on its profile and nothing in
    // the ref: the profile always belongs to the address in the box (an
    // address change drops it), so its answer is re-sent and not re-asked.
    const occupancyAnswer = occupancyRef.current.address === address
      ? occupancyRef.current.answer
      : (enrichedProfile?.occupancyAnswer || "");
    // Read at click time: a deep link seeds form.customerId with no chip.
    const customerAlreadyLinked = !!(existingCustomerMatch || form.customerId);
    if (!address) {
      setLookupStatus({ type: "err", msg: "Enter an address" });
      return;
    }
    setLookupStatus({
      type: "loading",
      msg: refresh ? "Refreshing property records and satellite analysis…" : "Checking property records and satellite analysis…",
    });
    setSatelliteStatus({ type: "", msg: "" });
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    // Every lookup supersedes any in-flight one: bump the sequence and abort
    // the old fetch so a slow response for a previous address can never
    // autofill this one.
    const lookupSeq = ++lookupSeqRef.current;
    if (lookupAbortRef.current) lookupAbortRef.current.abort();
    const lookupController = new AbortController();
    lookupAbortRef.current = lookupController;
    // Supersession gate for everything this lookup applies. A NEWER lookup
    // owns the status UI (plain return); an address edit with NO new lookup
    // leaves nobody to clear the "loading" status this lookup set — clear it
    // here or the page shows the AI/property lookup running forever.
    const lookupSuperseded = () => {
      if (lookupSeq !== lookupSeqRef.current) return true;
      if (formAddressRef.current.trim() !== address) {
        setLookupStatus({ type: "", msg: "" });
        setSatelliteStatus({ type: "", msg: "" });
        return true;
      }
      return false;
    };
    try {
      const r = await fetch("/api/admin/estimator/property-lookup", {
        method: "POST",
        headers: authHeaders,
        // An association's common-area job is priced on the whole property,
        // never one suite of it, even at an office "Suite" address (Codex
        // #4840 r13 P1) — the server then skips suite sizing.
        body: JSON.stringify({
          address,
          refresh,
          // Mirrors the server's isAssociationCommercialJob: the business
          // type OR the subtype (Codex #4840 r14 P1).
          ...((["hoa_common_area", "multifamily"].includes(form.commercialRiskType)
            || /^(?:hoa|multifamily)/.test(String(form.commercialSubtype || "")))
            ? { wholeProperty: true } : {}),
          // The scope answer (server field `occupancy`), only once given.
          ...(occupancyAnswer ? { occupancy: occupancyAnswer } : {}),
        }),
        signal: lookupController.signal,
      });
      if (!r.ok) throw new Error("API " + r.status);
      const data = await r.json();
      if (lookupSuperseded()) return;

      if (data.errors?.length > 0 && !data.enriched) {
        setLookupStatus({
          type: "err",
          msg: data.errors.map((e) => e.message).join(", "),
        });
        setSatelliteStatus({ type: "", msg: "" });
        return;
      }

      // Scoped once here: a condo record carrying the development's lot
      // loses the parcel-scope area reads before anything reads them.
      const ep = scopeUnitParcelProfile(data.enriched);
      if (!ep) throw new Error("Property details were not returned. Try refreshing the records.");
      setEnrichedProfile(ep);
      setScopeConflict("");
      setLookupMeta({
        address,
        matchedAddress: (data.propertyRecord || data.rentcast)?.formattedAddress || null,
        checkedAt: data.meta?.cachedAt || data.meta?.timestamp || new Date().toISOString(),
        cache: data.meta?.cache,
        errors: data.errors || [],
        businessIdentityBypassed: data.meta?.businessIdentityBypassed === true,
        addressStatus: data.meta?.addressStatus || null,
        campusParcel: data.meta?.campusParcel || null,
        // This lookup's own cage era: a two-size lookup's size is never reclassified.
        poolCageTwoSizes: data.meta?.poolCageTwoSizes === true,
        // The home's map point and county, for the staff roof read.
        roofSpot: roofSpotFrom(data),
        roofAddressDoubt: roofAddressDoubtful(data),
      });
      setCageTwoSizes(data.meta?.poolCageTwoSizes === true);
      setVerifySaveState({});
      unitLookupAddressRef.current = ep.unitScopedLookup ? address : "";

      const upd = {};
      if (ep.stories) upd.stories = String(ep.stories);
      if (ep.propertyType || ep.category) {
        Object.assign(upd, resolveLookupPropertyTypeAutofill(ep.propertyType, ep.category));
      }
      if (ep.commercialSubtype) upd.commercialSubtype = ep.commercialSubtype;
      if (ep.unitScopedLookup) {
        // One unit/suite inside a building: the server already blanked the
        // parcel's dims and dropped its parcel-wide reads (residential unit
        // OR commercial suite — primary review of PR #4840 r5 P1, same flag
        // for both), but the copies above only land TRUTHY values — so a
        // bare-building lookup run a moment earlier (the usual sequence:
        // address first, then "which apartment/suite?") would keep the
        // complex's sqft / lot / stories / pool / landscape in the form
        // through the spread below and price the whole property anyway
        // (codex r1 P1). Reset those to the form defaults; the operator
        // supplies the unit's own figures (a suite's homeSqFt is restored
        // right after by ep.homeSqFt below, once the resolver has run).
        Object.assign(upd, {
          homeSqFt: ep.homeSqFt ? String(ep.homeSqFt) : "",
          lotSqFt: "",
          stories: ep.stories ? String(ep.stories) : "1",
          hasPool: "NO",
          hasPoolCage: "NO",
          poolCageSize: "MEDIUM",
          shrubDensity: "MODERATE",
          treeDensity: "MODERATE",
          landscapeComplexity: "MODERATE",
          nearWater: "NO",
          bedArea: "",
          // Parcel-wide canopy count from the earlier bare-building lookup
          // (pre-push codex P1 r4); palms clear through palmPrefillAllowed.
          treeCount: "",
          // The whole building's hedge line would otherwise persist as the
          // unit's manual measurement (Codex #6398 r5).
          hedgeLinearFt: "",
        });
      }
      // Only a DECIDED pool prefills. POSSIBLE is satellite seeing a pool
      // the records don't (the lookup's own flag says "may be neighbor") —
      // the call-draft builder, customer pricing, and the website quote all
      // leave it unpriced, and the verify flag asks the operator to check.
      // The lookup states its pool verdict on EVERY lookup, so a refresh
      // that downgrades a pool to POSSIBLE clears the earlier YES (codex r2
      // P1); an operator-set value is restored after the merge below
      // (_manualFields). A cage counts only with a decided pool: pricing
      // treats any cage as a pool, and a cage seen in the same satellite read
      // as a POSSIBLE pool carries the same "may be neighbor" doubt (r1 P1).
      upd.hasPool = ep.pool === "YES" ? "YES" : "NO";
      upd.hasPoolCage = ep.poolCage === "YES" && ep.pool === "YES" ? "YES" : "NO";
      // GATE_CAGE_START_MEDIUM: while the gate is on the lookup names the
      // office starting size for a county cage of 601-2,000 sq ft
      // (meta.poolCageStartSize). Absent = the lookup's own size, as before.
      // The other sizes stay in the list, and a hand-set size is restored
      // after the merge below (_manualFields).
      const cageStartSize = data.meta?.poolCageStartSize || ep.poolCageSize;
      if (cageStartSize && cageStartSize !== "NONE")
        upd.poolCageSize = cageStartSize;
      if (ep.shrubDensity) upd.shrubDensity = ep.shrubDensity;
      if (ep.treeDensity) upd.treeDensity = ep.treeDensity;
      if (ep.landscapeComplexity)
        upd.landscapeComplexity = ep.landscapeComplexity;
      if (ep.nearWater && ep.nearWater !== "NONE") upd.nearWater = "YES";
      if (ep.estimatedBedAreaSf) upd.bedArea = String(ep.estimatedBedAreaSf);
      // Palm prefill rides the server-stamped trust verdict — a distrusted
      // AI count leaves the field empty for the operator to count
      // (lib/lookupPrefill.js; owner ruling 2026-08-10). When THIS lookup
      // supplies no trusted count (distrusted, zero, or absent), the
      // setForm below clears a previous lookup's auto-fill instead of
      // letting the form merge carry it into pricing; operator-typed
      // values (_palmCountAuto false) always stand.
      if (palmPrefillAllowed(ep)) {
        upd.palmCount = String(ep.estimatedPalmCount);
      }
      if (ep.estimatedTreeCount) upd.treeCount = String(ep.estimatedTreeCount);
      const termiteFootprintNumber = lookupTermiteFootprintSqFt(ep);
      if (termiteFootprintNumber) upd.termiteFootprintSqFt = String(Math.round(termiteFootprintNumber));
      const perimeterLF = ep.estimatedPerimeterLF || ep.perimeterLF || ep.perimeterLf || ep.perimeter;
      const perimeterNumber = parsePositiveNumber(perimeterLF);
      const atticSqFt = ep.estimatedAtticSqFt || ep.atticSqFt || ep.atticAreaSqFt || ep.rawWoodSqFt || ep.woodTreatmentSqFt;
      const atticNumber = parsePositiveNumber(atticSqFt);
      const slabSqFt = ep.estimatedSlabSqFt || ep.slabSqFt || ep.foundationSqFt || ep.buildingSlabSqFt || ep.newConstructionSlabSqFt;
      const slabNumber = parsePositiveNumber(slabSqFt);

      setForm((f) => {
        const next = {
          ...f,
          ...upd,
          // Record value, else the plat-median estimate for an unassessed
          // vacant parcel (lib/lookupPrefill.js), else empty.
          homeSqFt: f._homeSqFtEdited ? f.homeSqFt : lookupHomeSqFtPrefill(ep),
          // A lookup that finds the development's parcel withholds its bed
          // estimate; an AUTO-filled bed area from an earlier lookup of this
          // address goes too — a typed one stays (codex r2 P2 #4871).
          ...(lookupLotIsUnitParcel(ep) && !(f._manualFields || []).includes("bedArea") ? { bedArea: "" } : {}),
          // The development's lot (unit_parcel flag) is never prefilled — the
          // flag asks the operator to enter the unit's own area, or the
          // whole property's lot for an association quote.
          lotSqFt: (ep.residentialUnitLookup || ep.unitScopedLookup) ? "" : f._lotSqFtEdited ? f.lotSqFt : (ep.lotSqFt && !lookupLotIsUnitParcel(ep) ? String(ep.lotSqFt) : ""),
          stories: f._storiesEdited ? f.stories : (ep.stories ? String(ep.stories) : "1"),
          ...(termiteFootprintNumber ? { _termiteFootprintAuto: true } : {}),
          // Rides the form so the homeSqFt/stories effect can't re-derive a
          // footprint the lookup refused to claim (codex P1 #2721).
          _footprintUnknownLookup: ep.footprintUnknown === true,
          _suiteSizedLookup: Boolean(ep.suiteSize),
          // A story count verified on this suite address (0 = none).
          _suiteStoriesVerified: ep.suiteSize && ep.storiesSource === "verified" ? Number(ep.stories) || 0 : 0,
          _unitLookup: !!ep.residentialUnitLookup,
          _poolCageSizeEdited: false,
          _storiesEdited: !!f._storiesEdited,
          _unitCountEdited: false,
          // Every lookup re-seeds the count for ITS address — a value typed
          // for the previous address must never linger where an edit could
          // verify it against the wrong parcel (pre-push codex P1 r5).
          // The truthy-1 seed renders blank: it is "no signal", not a fact.
          unitCount: Number(ep.unitCount) > 1 ? String(ep.unitCount) : "",
        };
        // With derivation suppressed nothing would refresh a previous
        // address's auto-derived footprint — clear it (manual entries keep
        // the same never-overwritten contract as the boxes below).
        // A unit lookup has no building footprint to offer either, and the
        // bare-building lookup's auto-derived one must not survive as a
        // "manual" termite measurement (codex r2 P1).
        if ((ep.footprintUnknown === true || ep.residentialUnitLookup) && f._termiteFootprintAuto) {
          next.termiteFootprintSqFt = "";
          next._termiteFootprintAuto = false;
        }
        // Termite measurement pre-fills honor the section contract: a
        // manually entered value is never overwritten by a lookup estimate,
        // and a lookup miss clears a value only if a previous lookup put it
        // there (never a manual one) so it can't leak onto the next address.
        const applyTermiteEstimate = (key, flagKey, estimate) => {
          if (estimate) {
            if (String(f[key] || "").trim() === "" || f[flagKey]) {
              next[key] = String(Math.round(estimate));
              next[flagKey] = true;
            }
          } else if (f[flagKey]) {
            next[key] = "";
            next[flagKey] = false;
          }
        };
        applyTermiteEstimate("trenchingPerimeterLF", "_trenchingPerimeterAuto", perimeterNumber);
        // Attic pre-fill also stands down when a surface run is already
        // entered — that's a surface-only Bora-Care job (see set()).
        applyTermiteEstimate(
          "boracareSqft",
          "_boracareSqftAuto",
          String(f.boracareSurfaceLinearFt || "").trim() === "" ? atticNumber : undefined,
        );
        applyTermiteEstimate("preslabSqft", "_preslabSqftAuto", slabNumber);
        if (upd.palmCount !== undefined) {
          next._palmCountAuto = true;
        } else if (f._palmCountAuto && String(f.palmCount || "").trim() !== "") {
          // This lookup supplied no trusted count — clear the previous
          // lookup's auto-fill (and the treatment count that still mirrors
          // it) so a stale prefill can't ride into T&S reserve or
          // injection pricing. Operator-typed values keep the flag false
          // via the change handler and are never touched.
          next.palmCount = "";
          if (String(f.palmTreatmentCount || "") === String(f.palmCount || "")) {
            next.palmTreatmentCount = "";
          }
          next._palmCountAuto = false;
        }
        for (const key of f._manualFields || []) {
          if (PROPERTY_FORM_FIELDS.includes(key)) next[key] = f[key];
        }
        if (f._manualFields?.includes("palmCount")) next._palmCountAuto = false;
        if (f._manualFields?.includes("termiteFootprintSqFt")) next._termiteFootprintAuto = false;
        if (f._manualFields?.includes("trenchingPerimeterLF")) next._trenchingPerimeterAuto = false;
        if (f._manualFields?.includes("boracareSqft")) next._boracareSqftAuto = false;
        if (f._manualFields?.includes("preslabSqft")) next._preslabSqftAuto = false;
        if (f._manualFields?.includes("stories")) next._storiesEdited = f._storiesEdited;
        if (f._manualFields?.includes("unitCount")) {
          next._unitCountEdited = f._unitCountEdited;
          next._unitCountAddress = f._unitCountAddress;
        }
        return next;
      });
      // Invalidate again at apply time (mirrors doSatelliteAnalysis): a
      // Generate run while the lookup was in flight would otherwise mount a
      // price from pre-lookup inputs — and Save would persist that stale
      // engineRequest, which the server replays verbatim and *confirms*, so
      // no drift notice ever fires.
      setEstimate(null);
      setSavedId(null);
      setSavedViewUrl(null);

      if (data.satellite) {
        const aiSources = normalizeAiSources(
          data.aiAnalysis?.aiSources || data.aiAnalysis?._sources,
        );
        setSatelliteData({
          lat: data.satellite.lat,
          lng: data.satellite.lng,
          imageUrl: data.satellite.closeUrl,
          microCloseUrl: data.satellite.microCloseUrl,
          ultraCloseUrl: data.satellite.ultraCloseUrl,
          superCloseUrl: data.satellite.superCloseUrl,
          closeUrl: data.satellite.closeUrl,
          wideUrl: data.satellite.wideUrl,
          inServiceArea: data.satellite.inServiceArea,
          aiSources,
          aiWarnings: buildAiProviderWarnings({
            sources: aiSources,
            errors: data.errors || [],
            providerStatus: data.meta?.providerStatus?.satelliteVision,
          }),
        });
      }

      const ai = data.aiAnalysis;
      const addressNeedsConfirmation = ep.fieldVerifyFlags?.some((flag) => flag?.field === "address");
      const hasDimensions = Number(ep.homeSqFt) > 0 || Number(ep.lotSqFt) > 0;
      setLookupStatus({
        type: addressNeedsConfirmation || !hasDimensions ? "err" : "ok",
        msg: addressNeedsConfirmation
          ? "Address needs confirmation. Check the address below before building the estimate."
          : !hasDimensions
            ? "Home and lot measurements were not found. Refresh the records or enter measurements you have checked."
            : "Property lookup complete. Review the measurements and sources below.",
      });

      if (ai) {
        const conf =
          ep.aiConfidence >= 70
            ? "HIGH"
            : ep.aiConfidence >= 40
              ? "MEDIUM"
              : "LOW";
        const flags = ep.fieldVerifyFlags?.length || 0;
        setSatelliteStatus({
          type: "ok",
          msg: `AI Analysis complete — Confidence: ${conf} (${ep.aiConfidence}%)${flags > 0 ? ` · ${flags} field(s) flagged` : ""}\nPest pressure: ${ep.overallPestPressure} · Water: ${ep.nearWater} · Turf: ${formatSqFt(ep.estimatedTurfSf)}`,
        });
      } else {
        setSatelliteStatus({
          type: "err",
          msg: "AI satellite analysis unavailable",
        });
      }

      if (data.errors?.length > 0) {
        console.warn("[estimate] Partial errors:", data.errors);
      }

      // Existing customers at this street. A SUGGESTION only: the operator
      // links one explicitly (or keeps what they typed). Skipped when a
      // customer is already linked — a deliberate link is never second-
      // guessed by a re-lookup.
      setAddressMatches([]);
      if (!customerAlreadyLinked) {
        try {
          // Server-side, unit-aware (the canonical street comparator): a
          // typed "Unit 4" excludes "Apt 7" at the same building; a typed
          // address with no unit still lists every unit there.
          const custR = await fetch("/api/admin/customers/at-address", {
            method: "POST",
            headers: authHeaders,
            // Typed/prefilled contact ranks the matching household member
            // first (server tags it contactMatch).
            body: JSON.stringify({
              address,
              phone: form.customerPhone || null,
              email: form.customerEmail || null,
            }),
            signal: lookupController.signal,
          });
          if (!custR.ok) return;
          const custData = await custR.json();
          if (lookupSuperseded()) return;
          setAddressMatches(custData.customers || []);
          setAddressMatchesFor(addressMatchKey(address, form.customerPhone, form.customerEmail));
        } catch {
          /* ignore customer lookup errors */
        }
      }

    } catch (e) {
      // A superseded lookup aborts deliberately — its error must not paint
      // over the newer lookup's status.
      if (e?.name === "AbortError" || lookupSeq !== lookupSeqRef.current) return;
      setLookupStatus({ type: "err", msg: e.message });
      setSatelliteStatus({ type: "", msg: "" });
    }
  }

  async function doGenerate(overrides = {}) {
    const calcForm = overrides.form || form;
    if (editEstimateId && !editMode) return null;
    if (generating) return null;
    // An open scope question blocks pricing (the server refuses it too).
    if (scopeQuestion) return null;
    const wholeHomeBlock = wholeHomeRegenerateBlock(calcForm, exclusionWholeHomeAvailable)
      || roofStyleRegenerateBlock(calcForm, exclusionRoofStyleAvailable);
    if (wholeHomeBlock) {
      alert(wholeHomeBlock);
      return null;
    }
    // Snapshot the invalidation version. Inputs stay editable while the
    // calculate call is in flight, so an edit that lands mid-flight must make
    // this generate discard its result (it was priced from pre-edit inputs).
    const versionAtStart = estimateVersionRef.current;
    setGenerating(true);
    try {
      const selectedServices = [];
      if (calcForm.svcLawn) selectedServices.push("LAWN");
      if (calcForm.svcPest) selectedServices.push("PEST");
      if (form.svcTs) selectedServices.push("TREE_SHRUB");
      if (form.svcInjection) selectedServices.push("PALM_INJECTION");
      if (form.svcMosquito) selectedServices.push("MOSQUITO");
      if (form.svcTermiteBait) selectedServices.push("TERMITE_BAIT");
      // Forwarded whenever the toggle is on, like the area add-ons: a reopened estimate whose
      // gate is now off, or whose availability read failed, is refused loudly by the server
      // (400 MOSQUITO_MISTING_GATED) instead of losing its plan and install here (pre-push P1).
      if (form.svcMisting) selectedServices.push("MOSQUITO_MISTING");
      if (form.svcWdo) selectedServices.push("WDO");
      if (form.svcRodentBait) selectedServices.push("RODENT_BAIT");
      if (form.svcOnetimePest) selectedServices.push("OT_PEST");
      if (form.svcOnetimeLawn) selectedServices.push("OT_LAWN");
      if (form.svcOnetimeMosquito) selectedServices.push("OT_MOSQUITO");
      if (form.svcPlugging) selectedServices.push("PLUGGING");
      if (form.svcTopdress) selectedServices.push("TOPDRESS");
      if (form.svcDethatch) selectedServices.push("DETHATCH");
      if (form.svcTrenching) selectedServices.push("TRENCHING");
      if (form.svcBoracare) selectedServices.push("BORACARE");
      if (form.svcPreslab) selectedServices.push("PRESLAB");
      if (form.svcFoam) selectedServices.push("FOAM");
      if (form.svcFoamRecurring) selectedServices.push("FOAM_RECURRING");
      if (form.svcRodentTrap) selectedServices.push("RODENT_TRAP");
      if (form.svcTrapOnlyRetainer) selectedServices.push("TRAP_ONLY_RETAINER");
      // Legacy RODENT_WIRE_MESH / RODENT_BIRD_BOX — folded into EXCLUSION V2
      if (form.svcRodentSanitation) selectedServices.push("RODENT_SANITATION");
      if (form.svcRodentDeadAnimal) selectedServices.push("RODENT_DEAD_ANIMAL");
      if (form.svcFlea || form.svcFleaExterior) selectedServices.push("FLEA");
      if (form.svcFireAnt) selectedServices.push("FIRE_ANT");
      if (form.svcTickControl) selectedServices.push("TICK_CONTROL");
      if (form.svcWasp) selectedServices.push("STING");
      if (form.svcRoach) selectedServices.push("ROACH");
      if (form.svcBedbug) selectedServices.push("BEDBUG");
      if (form.svcExclusion) selectedServices.push("EXCLUSION");
      if (form.svcRodentGuarantee) selectedServices.push("RODENT_GUARANTEE");

      const manualDiscountType =
        overrides.manualDiscountType ?? form.manualDiscountType;
      const manualDiscountValue =
        Number(overrides.manualDiscountValue ?? form.manualDiscountValue) || 0;
      const selectedManualPreset = discountPresets.find(
        (x) => x.discount_key === form.manualDiscountPreset,
      );
      // An amount with no type is the silent-drop case: every guard below is
      // itself gated on type !== NONE, and buildManualDiscountPayload returns
      // null for a NONE type — so without this the estimate regenerated at
      // full price with no error and the discount vanished. Fail loudly.
      if (manualDiscountType === "NONE" && manualDiscountValue > 0) {
        alert(
          "Pick a discount type (Percent % or Dollar $) — a discount amount with no type is not applied.",
        );
        return null;
      }
      if (manualDiscountType !== "NONE" && (form.manualDiscountPreset || manualDiscountValue > 0) && manualDiscountValue <= 0) {
        alert("Manual discount amount must be greater than zero.");
        return null;
      }
      if (
        manualDiscountType !== "NONE" &&
        manualDiscountValue > 0 &&
        (!selectedManualPreset || isCustomDiscountTemplate(selectedManualPreset)) &&
        !String(form.manualDiscountInternalReason || "").trim()
      ) {
        alert("Enter an internal reason for custom discounts.");
        return null;
      }
      const manualDiscount = buildManualDiscountPayload({
        form: { ...calcForm, manualDiscountType },
        selectedPreset: selectedManualPreset,
        valueOverride: manualDiscountValue,
      });
      const firstVisitDiscountResolved = resolveOperatorFirstVisitDiscount(calcForm, isAdminOperator);
      if (firstVisitDiscountResolved.invalid) {
        alert("First-visit discount amount must be greater than zero.");
        return null;
      }
      if (firstVisitDiscountResolved.active && !firstVisitDiscountResolved.reason) {
        alert("Enter an internal reason for the first-visit discount.");
        return null;
      }
      const operatorFirstVisitDiscount = firstVisitDiscountResolved.active
        && hasAnyRecurringServiceSelected(calcForm)
        ? {
          amount: firstVisitDiscountResolved.amount,
          label: firstVisitDiscountResolved.label,
          internalReason: firstVisitDiscountResolved.reason,
        }
        : undefined;
      const serviceSpecificDiscounts = buildServiceSpecificDiscountPayloads({
        form: calcForm,
        presets: serviceCreditPresets,
      });
      const formIsCommercial = isCommercialEstimateInput(calcForm);
      // A footprint auto-filled from a suite's business-type default is that
      // same guess, not a measurement: sent as one it would price termite
      // past the unmeasured-building manual quote (Codex #4840 r11 P1). A
      // typed footprint, or one from a license/verified size, still counts.
      // Only a positive operator-entered home size makes an auto-filled
      // footprint a measurement; a cleared box leaves the old default-derived
      // value, which must not price either (Codex #4840 r12 P1).
      const termiteFootprintFromSuiteDefault = form._termiteFootprintAuto
        && enrichedProfile?.suiteSize?.source === "suite_type_default"
        && !(form._homeSqFtEdited && Number(form.homeSqFt) > 0);
      const termiteFootprintSqFt = termiteFootprintFromSuiteDefault
        ? undefined
        : parsePositiveNumber(form.termiteFootprintSqFt);
      const termitePerimeterLF = parsePositiveNumber(form.termitePerimeterLF);
      const trenchingPerimeterLF = parsePositiveNumber(form.trenchingPerimeterLF);
      const trenchingConcreteLF = parseNonNegativeNumber(form.trenchingConcreteLF);
      const trenchingDirtLF = parseNonNegativeNumber(form.trenchingDirtLF);
      const trenchingConcretePct = parseNonNegativeNumber(form.trenchingConcretePct);
      const boracareSqft = parsePositiveNumber(form.boracareSqft);
      // Send raw (trimmed) Bora-Care measurements rather than parsed numbers: a
      // present-but-invalid entry (e.g. "-5") must reach the engine so its
      // invalid-measurement review path runs instead of being silently dropped.
      const boracareSqftRaw = String(form.boracareSqft ?? "").trim() || undefined;
      const boracareSurfaceLinearFt = String(form.boracareSurfaceLinearFt ?? "").trim() || undefined;
      const boracareSurfaceHeightFt = String(form.boracareSurfaceHeightFt ?? "").trim() || undefined;
      const preslabSqft = parsePositiveNumber(form.preslabSqft);
      const propertyPalmCount = parsePositiveInteger(form.palmCount);
      const palmTreatmentCountBlank = String(form.palmTreatmentCount || "").trim() === "";
      const explicitPalmTreatmentCount = parsePositiveInteger(form.palmTreatmentCount);
      const palmTreatmentCount = explicitPalmTreatmentCount
        ?? (palmTreatmentCountBlank ? propertyPalmCount : undefined);
      // Tree & Shrub prices the PROPERTY palm count too (routine palm-care
      // reserve). A malformed entry is silently dropped by
      // parsePositiveInteger and an oversized one is clamped to 200 by the
      // pricer — either way the estimate would quote the wrong palm count
      // with no error and no review marker. Checked INDEPENDENTLY of the
      // injection branch: with both services selected the injection line can
      // legitimately use its own treatment count while the recurring line
      // silently clamps. Same 1–200 contract as the public route and the
      // intent schema.
      if (form.svcTs && String(form.palmCount || "").trim() !== ""
        && !(propertyPalmCount && propertyPalmCount <= 200)) {
        alert("Palm count must be a whole number between 1 and 200.");
        return null;
      }
      // Large palms (canopy wider than ~15 ft) are a subset of the palms
      // above; the server rejects a count past them, so say so here.
      const largePalmRaw = String(form.largePalmCount ?? "").trim();
      if (form.svcTs && largePalmRaw !== ""
        && !(/^\d+$/.test(largePalmRaw) && Number(largePalmRaw) <= (propertyPalmCount || 0))) {
        alert("Large palms must be a whole number no greater than the palm count.");
        return null;
      }
      // Tree count: a typed value must be a whole number (0 allowed — an
      // explicit zero is a real answer); the server rejects anything else
      // with a 400, so surface it here before the request.
      if (form.svcTs && String(form.treeCount || "").trim() !== ""
        && !/^\d+$/.test(String(form.treeCount).trim())) {
        alert("Tree count must be a whole number (0 or more).");
        return null;
      }
      if (form.svcInjection) {
        if (hasInvalidPositiveInteger(form.palmCount) || hasInvalidPositiveInteger(form.palmTreatmentCount)) {
          alert("Palm count must be a positive whole number.");
          return null;
        }
        if (!palmTreatmentCount) {
          alert("Palm count is required for palm injection pricing.");
          return null;
        }
      }
      // Plugging is priced only from the area to plug, never the whole lawn
      // (owner 2026-10-31).
      if (form.svcPlugging && !(parseInt(form.plugArea, 10) > 0)) {
        alert("Enter the area to plug (sq ft).");
        return null;
      }

      // Per-estimate overrides for the one-time pest_initial_roach fee.
      // Recurring auto-fire and standalone native carry SEPARATE fields so an
      // estimate with both lines never reprices one from the other's input
      // (codex P2 #3223). A filled-but-invalid entry fails loudly — silently
      // dropping it would regenerate at the bracket price with no notice
      // (same class as the manual-discount silent-drop guard above).
      const roachFeeOverrideRaw = String(form.roachFeeOverride ?? "").trim();
      const roachFeeOverride = parsePositiveNumber(form.roachFeeOverride);
      const roachFeeOverrideRelevant =
        calcForm.svcPest && calcForm.roachModifier && calcForm.roachModifier !== "NONE";
      const standaloneRoachFeeOverrideRaw = String(
        calcForm.standaloneRoachFeeOverride ?? "",
      ).trim();
      const standaloneRoachFeeOverride = parsePositiveNumber(
        calcForm.standaloneRoachFeeOverride,
      );
      // Duplicate state: recurring pest with REGULAR roach activity makes the
      // translator skip the standalone native branch entirely — a standalone
      // override sent then prices NOTHING, so don't send it (the field is
      // also hidden in this state; codex P2 r2 #3223).
      const standaloneRoachDuplicate =
        calcForm.svcPest && calcForm.roachModifier === "REGULAR";
      const standaloneRoachFeeOverrideRelevant =
        form.svcRoach && form.roachType === "REGULAR" && !standaloneRoachDuplicate;
      if (roachFeeOverrideRelevant && roachFeeOverrideRaw && !roachFeeOverride) {
        alert(
          "Roach one-time fee override must be a positive dollar amount — leave it blank to use the engine price.",
        );
        return null;
      }
      if (
        standaloneRoachFeeOverrideRelevant &&
        standaloneRoachFeeOverrideRaw &&
        !standaloneRoachFeeOverride
      ) {
        alert(
          "Standalone roach fee override must be a positive dollar amount — leave it blank to use the engine price.",
        );
        return null;
      }
      // Per-line price overrides (any priced one-time / specialty line).
      const linePriceOverridesBuilt = buildLinePriceOverridesPayload(
        overrides.linePriceOverrides ?? form.linePriceOverrides,
      );
      if (linePriceOverridesBuilt.error) {
        alert(linePriceOverridesBuilt.error);
        return null;
      }
      const linePriceOverrides = linePriceOverridesBuilt.payload;

      const options = {
        grassType: form.grassType || "st_augustine",
        // The matched account — the server derives its canonical qualifying
        // families for tier + rodent setup waiver (codex #3591 r16 P1).
        existingCustomerId: existingCustomerMatch?.id || form.customerId || null,
        // The treated property: the add-ons' yearly limits read this property's history (null = the customer's only property).
        propertyId: form.propertyId || null,
        // The quoted address + group anchor let the server scope the TIER
        // list per property (grouped / non-primary street) while the rodent
        // setup waiver stays account-wide — the same signals the save body
        // carries, so preview and save resolve identically (codex #3591 r34
        // P1). A revise keeps its stored group linkage (not sent here either).
        address: form.address || null,
        ...(!editMode?.id && groupAnchorId ? { groupWithEstimateId: groupAnchorId } : {}),
        ...(moveRequestId ? { moveId: moveRequestId } : {}),
        // A reopened new-home estimate: the server waives the setup fee for the stored link.
        ...(editMoveEstimate ? { moveEstimateId: editMoveEstimate.estimateId } : {}),
        // The estimate being revised: the server previews a retained flea line of a delivered quote the way the save will price it.
        ...(editMode?.id ? { reviseEstimateId: editMode.id } : {}),
        lawnFreq: parseInt(overrides.lawnFreq ?? form.lawnFreq, 10) || 9,
        // Availability gates only the CHECKBOX (new selections); a selection
        // already in the form — e.g. seeded from a saved estimate's inputs
        // while the availability probe is still in flight — is ALWAYS
        // forwarded, and the server's live gate rejects it loudly if off.
        // Silently dropping it here priced an ordinary lawn ladder under a
        // checked box (codex #3272 r2). Commercial estimates are excluded:
        // the engine's commercial branch ignores the option, so forwarding
        // it would stamp a suppression-bearing engineRequest onto an
        // ordinary commercial quote and falsely trip the send/accept gate
        // later (codex #3272 r5).
        ...(calcForm.svcLawn && calcForm.grassType === "st_augustine" && calcForm.bermudaSuppression
          && !isCommercialEstimateInput(calcForm)
          ? { bermudaSuppression: true }
          : {}),
        pestFreq: parseInt(overrides.pestFreq ?? form.pestFreq, 10) || 4,
        manualDiscount,
        serviceSpecificDiscounts,
        roachModifier: form.roachModifier || "NONE",
        recurringRoachType: form.roachModifier || "NONE",
        ...(roachFeeOverrideRelevant && roachFeeOverride
          ? { initialRoachPriceOverride: roachFeeOverride }
          : {}),
        ...(standaloneRoachFeeOverrideRelevant && standaloneRoachFeeOverride
          ? { standaloneRoachPriceOverride: standaloneRoachFeeOverride }
          : {}),
        ...(linePriceOverrides ? { linePriceOverrides } : {}),
        ...buildMosquitoGenerateOptions(form, Boolean(editMode?.id)),
        urgency: form.urgency || "ROUTINE",
        afterHours: form.isAfterHours === "YES",
        recurringCustomer: form.isRecurringCustomer === "YES",
        plugArea: parseInt(form.plugArea, 10) || 0,
        plugSpacing: parseInt(form.plugSpacing, 10) || 12,
        topDressArea: Math.max(0, Math.round(Number(form.topDressArea) || 0)),
        // Area add-ons: omitted when nothing is selected. A selection is always
        // forwarded, like the Bermuda option, so a gate turned off mid-session
        // is refused loudly by the server rather than dropped here.
        ...areaAddOnOption(form.areaAddOns, areaAddOnCatalog, form.areaAddOnVisit),
        ...mistingOption(form, mistingAvailability),
        dethatchingCleanupLevel: form.dethatchingCleanupLevel || "none",
        dethatchingDebrisRemovalIncluded: !!form.dethatchingDebrisRemovalIncluded,
        dethatchingAccess: form.dethatchingAccess || "easy",
        dethatchingManagerApproved: !!form.dethatchingManagerApproved,
        dethatchingManagerApprovalReason: form.dethatchingManagerApprovalReason || "",
        thatchProbe1Inches: form.thatchProbe1Inches,
        thatchProbe2Inches: form.thatchProbe2Inches,
        thatchProbe3Inches: form.thatchProbe3Inches,
        thatchDepthInches: form.thatchDepthInches,
        thatchMeasurementSource: form.thatchMeasurementSource || "manual",
        termiteBaitSystem: form.termiteBaitSystem || "trelona",
        termiteMonitoringTier: form.termiteMonitoringTier || "basic",
        ...buildTermiteGenerateOptions(form, termiteRentalAvailable),
        termiteBaitComplexity: form.termiteBaitComplexity || "",
        termiteScope: form.termiteScope || "bait_monitoring_no_warranty",
        termiteFootprintSqFt,
        termitePerimeterLF,
        trenchingPerimeterLF,
        trenchingConcreteLF,
        trenchingDirtLF,
        trenchingConcretePct,
        trenchingEstimateFromFootprint: !!form.trenchingEstimateFromFootprint && !isUnitScopedForm(form),
        trenchingProductKey: form.trenchingProductKey || "taurus_sc",
        trenchingApplicationRate: form.trenchingApplicationRate || "standard",
        trenchingDepthFt: form.trenchingDepthFt || "0.5",
        trenchingWarrantyTier: form.trenchingWarrantyTier || "one_year_retreat",
        trenchingLabelConfirmed: !!form.trenchingLabelConfirmed,
        boracareSqft: boracareSqftRaw,
        boracareSurfaceLinearFt,
        boracareSurfaceHeightFt,
        boraCareAtticV2: !!boraCareAtticV2Available,
        ...(boraCareAtticV2Available ? {
          boracareTreatmentType: form.boracareTreatmentType || "curative",
          boracareAtticHeight: form.boracareAtticHeight || "standard",
          boracareAtticDifficulty: form.boracareAtticDifficulty || "standard",
        } : {}),
        ...(form.svcFireAnt ? { fireAntAreaSqFt: parsePositiveNumber(form.fireAntAreaSqFt) || undefined } : {}),
        ...(form.svcTickControl ? { tickAreaSqFt: parsePositiveNumber(form.tickAreaSqFt) || undefined } : {}),
        preslabSqft,
        preslabProductKey: form.preslabProductKey || "termidor_sc",
        preslabLabelConfirmed: !!form.preslabLabelConfirmed,
        // The bottle the form's label checks were made for: the server counts a bifenthrin check only with it, so a request saved
        // before the Crosscheck Plus swap reprices with its label review back on.
        bifenthrinLabelBottle: form._bifenthrinLabelBottle,
        preslabWarranty: form.preslabWarranty || "BASIC",
        preslabVolume: form.preslabVolume || "NONE",
        preslabJobContext: resolvePreSlabJobContextForForm(form),
        includePreSlabWarrantyExtended: form.preslabWarranty === "EXTENDED",
        foamPoints: form.foamPoints === undefined ? undefined : form.foamPoints,
        foamRecurringPoints: form.foamRecurringPoints === undefined ? undefined : form.foamRecurringPoints,
        foamRecurringFreq: form.foamRecurringFreq || "quarterly",
        bedbugRooms: parseInt(form.bedbugRooms, 10) || 1,
        bedbugMethod: form.bedbugMethod || "CHEMICAL",
        bedbugSeverity: form.bedbugSeverity || "light",
        bedbugPrepStatus: form.bedbugPrepStatus || "ready",
        bedbugOccupancyType: form.bedbugOccupancyType || "singleFamily",
        bedbugEquipment: form.bedbugEquipment || "INHOUSE",
        bedbugHeatScope: form.bedbugHeatScope || "ROOMS_ONLY",
        bedbugSubcontractCost: form.bedbugSubcontractCost,
        exclStandardWireMesh: parseInt(form.exclStandardWireMesh, 10) || 0,
        exclAdvancedWireMesh: parseInt(form.exclAdvancedWireMesh, 10) || 0,
        exclStandardBirdBox: parseInt(form.exclStandardBirdBox, 10) || 0,
        exclTileHighBirdBox: parseInt(form.exclTileHighBirdBox, 10) || 0,
        exclCustomBirdBox: parseInt(form.exclCustomBirdBox, 10) || 0,
        exclMeshSoftLF: parseInt(form.exclMeshSoftLF, 10) || 0,
        exclMeshConcreteLF: parseInt(form.exclMeshConcreteLF, 10) || 0,
        exclWaiveInspection: form.exclWaive === "YES",
        // Only for a Whole home pick while the gate is on: every other request is byte-for-byte what it was.
        ...(exclusionWholeHomeAvailable && form.exclSealScope === "whole_home"
          ? { exclSealScope: "whole_home", exclusionChecklist: Array.isArray(form.exclusionChecklist) ? form.exclusionChecklist : [] }
          : {}),
        // Only for a tapped roof style while the gate is on; nothing tapped is byte-for-byte what it was. Feet only with Barrel tile.
        ...(exclusionRoofStyleAvailable && form.exclRoofStyle
          ? {
            exclRoofStyle: form.exclRoofStyle,
            ...(form.exclRoofStyle === "barrel_tile" ? { exclBarrelEaveFt: parseFloat(form.exclBarrelEaveFt) || 0 } : {}),
          }
          : {}),
        rgTrappingCompleted: !!form.rgTrappingCompleted,
        rgExclusionCompleted: !!form.rgExclusionCompleted,
        rgNoActivityAfterFinalCheck: !!form.rgNoActivityAfterFinalCheck,
        rodentTrappingPlan: "standard",
        rodentTrappingEmergency: !!form.rodentTrappingEmergency,
        trapOnlyRetainerPlan: form.trapOnlyRetainerPlan || "standard",
        trapOnlyRetainerBilling: form.trapOnlyRetainerBilling || "annual",
        trapOnlyResponseCallbacksUsed: parseInt(form.trapOnlyResponseCallbacksUsed, 10) || 0,
        trapOnlyExtraCallbackCount: parseInt(form.trapOnlyExtraCallbackCount, 10) || 0,
        trapOnlyAttachedToCompletedTrappingJob: !!form.trapOnlyAttachedToCompletedTrappingJob,
        meshLinearFeet: parseInt(form.meshLinearFeet, 10) || 0,
        meshSubstrate: form.meshSubstrate || "wood_soft",
        meshMeasuredOrEstimated: form.meshMeasuredOrEstimated || "estimated",
        birdBoxType: form.birdBoxType || "standard_bird_box",
        birdBoxQuantity: parseInt(form.birdBoxQuantity, 10) || 0,
        sanitationTier: form.sanitationTier || "standard",
        sanitationArea: parseInt(form.sanitationArea, 10) || 0,
        sanitationDebris: parseInt(form.sanitationDebris, 10) || 0,
        sanitationAccess: form.sanitationAccess || "normal",
        // Only when the service is ticked: with it off the request is byte-for-byte what it was before.
        ...(form.svcRodentDeadAnimal
          ? { deadAnimalAccess: DEAD_ANIMAL_ACCESS_VALUES.includes(form.deadAnimalAccess) ? form.deadAnimalAccess : "" }
          : {}),
        roachType: form.roachType || "REGULAR",
        standaloneRoachTreatment: !!form.svcRoach && form.roachType === "REGULAR",
        germanRoachCleanoutSelected: !!form.svcRoach && form.roachType === "GERMAN",
        germanRoachSeverity: form.germanRoachSeverity || "",
        onetimeLawnType: form.otLawnType || "FERT",
        commercialPricingMode: form.commercialPricingMode || "manual_quote",
        commercialSubtype: formIsCommercial ? form.commercialSubtype || "" : "",
        commercialRiskType: formIsCommercial ? form.commercialRiskType || "" : "",
        commercialPestCadence: formIsCommercial ? form.commercialPestCadence || "" : "",
        commercialInteriorService: formIsCommercial ? form.commercialInteriorService || "" : "",
        commercialLawnCadence: formIsCommercial ? form.commercialLawnCadence || "" : "",
        treeShrubDensity: formIsCommercial ? form.treeShrubDensity || "" : "",
        // Tree & shrub program + access ride the service line (server
        // translator builds services.treeShrub from these — audit INP-004).
        // Only the two sold programs are sent. A reopened estimate still
        // holding a retired tsTier (light, 4x — retired 2026-09-24) shows
        // 6x in the Program picker, so it submits 6x too instead of a tier
        // the builder now rejects.
        treeShrubTier: form.svcTs ? sellableTreeShrubTier(form.tsTier) : undefined,
        treeShrubAccess: form.svcTs ? form.tsAccess || "easy" : undefined,
        mosquitoPressure: formIsCommercial ? form.mosquitoPressure || "" : "",
        fleaOfferKey: "flea_elimination_two_visit",
        fleaComplexity: form.fleaComplexity || "light",
        fleaExteriorSourceSuspected: !!form.fleaExteriorSourceSuspected,
        fleaExterior: !!form.svcFleaExterior,
        fleaExteriorAreaSqFt: parseInt(form.fleaExteriorAreaSqFt, 10) || 0,
        fleaExteriorAreaSource: form.fleaExteriorAreaSource || "UNKNOWN",
        fleaExteriorZones: Array.isArray(form.fleaExteriorZones) ? form.fleaExteriorZones : [],
      };
      if (form.svcWasp) {
        Object.assign(options, {
          stingSpecies: form.stingSpecies,
          stingTier: Number(form.stingTier),
          stingRemoval: form.stingRemoval,
          stingAggressive: form.stingAggressive,
          stingHeight: form.stingHeight,
          stingConfined: form.stingConfined,
        });
      }
      if (form.svcInjection) {
        options.palmInjection = buildPalmInjectionRequestOption(form, explicitPalmTreatmentCount, effectivePalmPricingV2);
      }

      const optionalNumber = (value) => {
        const n = parseInt(value, 10);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
      };
      const baseProfile = enrichedProfile || {};
      // Tree count: a typed value (an explicit 0 included) wins; otherwise the
      // lookup's positive estimate; otherwise ABSENT — the translator and the
      // pricer treat absence as "unknown" and fall back to the treeDensity
      // estimate, where the old `|| 0` fabricated a zero that priced the
      // per-tree material away (audit INP-002).
      const typedTreeCount = String(form.treeCount ?? "").trim() === ""
        ? undefined
        : parseInt(form.treeCount, 10);
      const estimatedTreeCount = parseInt(baseProfile.treeCount || baseProfile.estimatedTreeCount, 10);
      const treeCount = typedTreeCount
        ?? (Number.isFinite(estimatedTreeCount) && estimatedTreeCount > 0 ? estimatedTreeCount : undefined);
      const measuredTurfSf = optionalNumber(form.measuredTurfSf);
      // Turf-relevant transforms (dims, bed area, footprint, pool/cage,
      // densities, type) live in buildTurfRequestProfile, SHARED with the
      // stale-imagery /turf-preview effect — edit them there, not here
      // (pre-push P1 #3098).
      const profile = buildTurfRequestProfile(baseProfile, calcForm);
      // Palm pricing requires an explicit positive integer. The property-level
      // count is used only as a prefill/default; the palmInjection service
      // payload below carries the number of palms treated for this line.
      // An operator who CLEARED the palm field said "no palms" — the AI
      // estimate must not resurrect through the fallback (or the server
      // translator's promotion) and reprice the count they rejected.
      const palmManuallyCleared = form._palmCountAuto === false
        && String(form.palmCount || "").trim() === "";
      if (palmManuallyCleared) {
        // The operator said "no palms": EVERY saved/AI leg is void — on an
        // estimate revision the saved engine profile carries
        // palmCount/palmInventory.palmCount too, and any surviving field
        // would show an empty palm box while T&S silently priced the prior
        // count.
        delete profile.palmCount;
        delete profile.estimatedPalmCount;
        if (profile.palmInventory) delete profile.palmInventory.palmCount;
      } else {
        Object.assign(profile, (() => {
          const fallback = parsePositiveInteger(baseProfile.palmCount)
            ?? parsePositiveInteger(baseProfile.palmInventory?.palmCount)
            // The raw vision estimate only backstops when the server-stamped
            // verdict trusts it — a distrusted count must not slip into T&S
            // pricing through this request-profile fallback.
            ?? (palmPrefillAllowed(baseProfile)
              ? parsePositiveInteger(baseProfile.estimatedPalmCount)
              : undefined);
          const value = propertyPalmCount ?? fallback;
          return value
            ? {
                palmCount: value,
                estimatedPalmCount: value,
                palmInventory: { ...(baseProfile.palmInventory || {}), palmCount: value },
              }
            : {};
        })());
        // The profile spread above still carries the RAW baseProfile fields —
        // when the verdict rejected the AI count and nothing explicit
        // replaced it, strip the estimate so the server translator (which
        // promotes estimatedPalmCount into palmInventory.palmCount) can't
        // price it.
        if (!palmPrefillAllowed(baseProfile) && !parsePositiveInteger(profile.palmCount)) {
          delete profile.estimatedPalmCount;
          if (profile.palmInventory && !parsePositiveInteger(profile.palmInventory.palmCount)) {
            delete profile.palmInventory.palmCount;
          }
        }
      }
      // Large palms ride along (the translator ignores them without a T&S
      // palm count); a blank field clears a revision's saved value.
      const largePalmCount = parsePositiveInteger(form.largePalmCount);
      if (largePalmCount) profile.largePalmCount = largePalmCount;
      else delete profile.largePalmCount;
      // Hedge / bed linear feet (owner 2026-10-21): stored on the profile for
      // the spray-volume material model; the pricer does not read it yet. A
      // blank field clears a revision's saved value; the aerial estimate
      // (profile.estimatedHedgeLinearFt) still rides along from the lookup.
      const hedgeRaw = String(form.hedgeLinearFt ?? "").trim();
      const hedgeLinearFt = hedgeRaw === "" ? undefined : Number(hedgeRaw);
      if (hedgeLinearFt !== undefined && Number.isFinite(hedgeLinearFt) && hedgeLinearFt >= 0) profile.hedgeLinearFt = hedgeLinearFt;
      else delete profile.hedgeLinearFt;
      if (treeCount !== undefined) {
        profile.estimatedTreeCount = treeCount;
        profile.treeCount = treeCount;
      } else {
        delete profile.treeCount;
        delete profile.estimatedTreeCount;
      }
      if (measuredTurfSf !== undefined) {
        profile.measuredTurfSf = measuredTurfSf;
      } else {
        delete profile.measuredTurfSf;
      }
      if (trenchingPerimeterLF) profile.perimeterLF = trenchingPerimeterLF;
      if (boracareSqft) {
        profile.atticSqFt = boracareSqft;
      } else if (form.svcBoracare) {
        // Surface-treatment (or attic-cleared) Bora-Care quote: don't inherit a
        // stale lookup attic value, or a surface-only job would be priced as
        // attic+surface. An invalid attic entry is still sent raw via options so
        // the server flags it for review rather than dropping it.
        delete profile.atticSqFt;
        delete profile.atticAreaSqFt;
        delete profile.rawWoodSqFt;
        delete profile.woodTreatmentSqFt;
      }
      if (preslabSqft) profile.slabSqFt = preslabSqft;
      // pool/cage, storiesSource, densities, nearWater, propertyType, and
      // the form-driven commercial classification are all set by
      // buildTurfRequestProfile above.

      if (!profile.homeSqFt) profile.homeSqFt = 0;
      if (!profile.lotSqFt) profile.lotSqFt = 0;
      // Quotes priced without the home/lot footprint need no property data, so an
      // operator can quote them before a property lookup (lib/estimate-footprint.js).
      if (!isFootprintFreeSelection(selectedServices, form.areaAddOns) && profile.homeSqFt <= 0 && profile.lotSqFt <= 0) {
        alert("Enter home sq ft or lot size.");
        return null;
      }
      const hasPricedTurfService =
        !profile.isCommercial &&
        (calcForm.svcLawn ||
          calcForm.svcOnetimeLawn ||
          (calcForm.svcTopdress && !(parseInt(calcForm.topDressArea, 10) > 0)) ||
          calcForm.svcDethatch);
      if (
        hasPricedTurfService &&
        profile.lotSqFt <= 0 &&
        !profile.estimatedTurfSf &&
        !profile.measuredTurfSf
      ) {
        alert("Enter lot size or run Property Lookup for lawn pricing.");
        return null;
      }

      // The save prices a lead-only builder for the lead's own customer (its leadId and typed contact). The
      // preview gets the same three values, outside `options` (those are stored and replayed), so the
      // returning-customer setup fee rule reads the same customer's visits in both. A reopened estimate sends none.
      const lead = !editMode?.id && calcForm.leadId
        ? { leadId: calcForm.leadId, customerPhone: calcForm.customerPhone || "", customerEmail: calcForm.customerEmail || "" }
        : undefined;
      const setupFeeWaiver = resolveManualSetupFeeWaiver(
        calcForm,
        { existingCustomerMatch, moveMode, editMoveEstimate },
        isAdminOperator,
      );
      if (setupFeeWaiver.active && !setupFeeWaiver.reason) {
        alert("Enter an internal reason to waive the $99 WaveGuard setup fee.");
        return null;
      }
      const operatorSetupFeeWaiver = setupFeeWaiver.active
        ? { waiveSetupFee: true, internalReason: setupFeeWaiver.reason }
        : undefined;
      const r = await fetch("/api/admin/estimator/calculate-estimate", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          profile,
          selectedServices,
          options,
          lead,
          ...(operatorSetupFeeWaiver ? { operatorSetupFeeWaiver } : {}),
          ...(operatorFirstVisitDiscount ? { operatorFirstVisitDiscount } : {}),
        }),
      });
      if (!r.ok) {
        const openQuestion = await scopeUnresolvedQuestion(r);
        if (openQuestion) {
          setScopeConflict(openQuestion);
          return null;
        }
        throw new Error(
          await summarizeEstimateResponseFailure(
            r,
            "Estimate calculation failed",
          ),
        );
      }
      const result = await r.json();
      if (result.error) {
        alert(result.error);
        setLookupStatus((s) => ({ ...s, type: "err", msg: result.error }));
        return null;
      }
      // The route stamps poolCageTwoSizes whenever the gate is on, so absence means off.
      setCageTwoSizes(result.poolCageTwoSizes === true);

      // Stale rental gate (codex P1, round 2): the availability probe runs
      // once at mount, so GATE_TERMITE_STATION_RENTAL flipped OFF mid-session
      // (a deploy under an open tab) still sends termiteOwnership='rent' —
      // and the server silently prices a purchase while the form shows
      // "Rented". The calculation RESPONSE is the live truth: a rent request
      // on a selected termite program that comes back with no rental line
      // means the server no longer honors the feature. Reset to purchase,
      // hide the control, and drop this result so the operator regenerates
      // and SEES the purchase quote they would actually send.
      if (
        options.termiteOwnership === "rent"
        && selectedServices.includes("TERMITE_BAIT")
        && !(result?.recurring?.services || []).some((svc) => svc.service === "termite_station_rental")
      ) {
        setTermiteRentalAvailable(false);
        setForm((f) => ({ ...f, termiteOwnership: "own" }));
        setEstimate(null);
        alert("The server did not price this quote as a station rental (the rental option is off or not priceable for this configuration). The form has been reset to purchased stations — generate again to see the purchase quote.");
        return null;
      }

      // Stale Bora-Care v2 gate check: uses the server's live boraCareAtticV2 flag
      // (independent of whether a reopened legacy quote replayed on pre-gate knobs).
      // If the tab loaded with GATE_BORACARE_ATTIC_V2 on and the gate was flipped off
      // mid-session, hide the V2 controls, reset to defaults, and require regeneration.
      const serverBoraCareV2Live = result?.boraCareAtticV2 === true;
      if (boraCareAtticV2Available && !serverBoraCareV2Live && selectedServices.includes("BORACARE")) {
        setBoraCareAtticV2Available(false);
        setForm((f) => ({
          ...f,
          boracareTreatmentType: "curative",
          boracareAtticHeight: "standard",
          boracareAtticDifficulty: "standard",
        }));
        setEstimate(null);
        alert("Bora-Care attic v2 pricing is currently off on the server. The form has been reset to standard Bora-Care — generate again to see the standard quote.");
        return null;
      }
      setBoraCareAtticV2Available(serverBoraCareV2Live);
      setPreSlabLargeRulesAvailable(Boolean(result.preSlabLargeRules));
      applyServerTermitePricingGates(result);
      setPalmPricingV2Available(Boolean(result.palmPricingV2));

      // Stash the exact engine request so the server can replay it on save and
      // be the authority on the persisted price (Decision #2). This is the same
      // payload sent to /calculate-estimate above.
      result.engineRequest = { profile, selectedServices, options };
      if (estimateVersionRef.current !== versionAtStart) {
        // A pricing edit landed while the calculate call was in flight; the
        // invalidation already cleared the preview. Mounting this result would
        // pair stale pricing with the new form state (and Save would persist
        // the stale engineRequest), so drop it and let the operator regenerate.
        return null;
      }

      // Runs AFTER the stale-response check above: a response computed before
      // the operator typed Home Sq Ft is dropped silently, never answered with
      // an alert asking for a value already entered (codex r3 P2).
      // The pre-flight gate above only stops a quote with NO home and NO lot
      // size. A lot alone still prices home-sized services at the engine's
      // 2,000 sq ft default — refuse that result until Home Sq Ft is entered.
      const guessedLines = linesPricedOnGuessedHomeSize(result);
      if (guessedLines.length > 0) {
        setEstimate(null);
        const names = [...new Set(guessedLines.map((line) => line.name || line.service))].join(", ");
        const verb = guessedLines.length === 1 ? "is" : "are";
        // An association aggregate's Home Sq Ft is the summed building
        // total with an unknown story count (footprintUnknown): what is
        // missing is the story count, which is what unlocks the footprint
        // (buildTurfRequestProfile) — ask for that (codex r2 P2).
        alert(profile.footprintUnknown === true
          ? `Enter the number of stories. ${names} ${verb} priced by the home's footprint, and this property's home size is a building total with an unknown story count.`
          : `Enter home sq ft. ${names} ${verb} priced by the home's size, and without it the price is a guess at a 2,000 sq ft house.`);
        return null;
      }
      // The server (translateV2CallToV1Input) recomputes an untouched
      // suite-type-default size off whatever commercialRiskType/
      // commercialSubtype is CURRENTLY selected (codex P2 #4840) — it can
      // now differ from the lookup-time value still sitting in the Home Sq
      // Ft box. Sync the box (and the remembered suite-size note) to what
      // was actually priced so the displayed size and the priced size never
      // disagree. A manually edited/confirmed box (_homeSqFtEdited) is
      // never touched — same provenance gate the server checks.
      if (
        profile.suiteSize?.source === "suite_type_default" &&
        !form._homeSqFtEdited &&
        Number(result.property?.homeSqFt) > 0 &&
        Number(result.property.homeSqFt) !== Number(form.homeSqFt)
      ) {
        const resolvedSuiteSqFt = Number(result.property.homeSqFt);
        setForm((f) => ({ ...f, homeSqFt: String(resolvedSuiteSqFt) }));
        setEnrichedProfile((ep) =>
          ep?.suiteSize ? { ...ep, suiteSize: { ...ep.suiteSize, value: resolvedSuiteSqFt } } : ep
        );
      }
      setEstimate(result);
      setForm((f) => nextFormForTierExtension(nextFormForOfferTiers(f, result), result, options.existingCustomerId));
      setSavedId(null);
      setSavedViewUrl(null);
      setPriceRecomputeNotice(null);
      setReopenNotice("");
      setLookupStatus((s) => ({ ...s, type: "ok" }));
      return result;
    } catch (e) {
      alert("Estimate calculation failed: " + e.message);
      return null;
    } finally {
      setGenerating(false);
    }
  }

  async function handleAddSilverBundleOption() {
    const companion = silverBundleCompanion(form, {
      isAdmin: isAdminOperator,
      moveMode,
      editMoveEstimate,
      editEstimateId,
      editMode,
    });
    if (!companion || generating) return null;
    const nextForm = applySilverBundleOption(form, companion);
    setForm(nextForm);
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    return doGenerate({ form: nextForm });
  }

  // estimateOverride: callers that generate-then-save in one handler pass the
  // freshly returned estimate — the `estimate` state in this closure is still
  // the pre-generate value (React state doesn't update mid-handler).
  async function doSave(estimateOverride = null, { deferInvoiceTotals = false } = {}) {
    if (editEstimateId && !editMode) return null;
    // A new-home estimate saves only once its move seeded the form: without
    // it the save would be an ordinary estimate with no move link or waiver.
    if (moveSeedPending) return null;
    if (saveInFlightRef.current) return null;
    const estimateToSave = estimateOverride || estimate;
    if (!estimateToSave) return null;
    const deliveryError = validateDeliveryOptions(form, estimateToSave, { deferInvoiceTotals });
    if (deliveryError) {
      alert(deliveryError);
      return null;
    }
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveError("");
    // The suite default the server just priced (recomputed off the current
    // business type) is what the inputs record, even when a same-turn save
    // runs before setForm's sync lands (Codex #4840 r12 P1).
    const pricedSuiteSqFt = Number(estimateToSave.property?.homeSqFt);
    const savingInputs = enrichedProfile?.suiteSize?.source === "suite_type_default"
      && !form._homeSqFtEdited && pricedSuiteSqFt > 0 && pricedSuiteSqFt !== Number(form.homeSqFt)
      ? { ...form, homeSqFt: String(pricedSuiteSqFt) }
      : form;
    const savingForm = JSON.stringify(savingInputs); const savingStudioRev = exclusionStudioRevRef.current;
    try {
      const E = estimateToSave;
      const quoteRequired = estimateRequiresQuote(E);
      const monthlyTotal = quoteRequired ? 0 : E.recurring?.grandTotal || 0;
      const onetimeTotal = quoteRequired ? 0 : E.oneTime?.total || 0;
      const estimateSummary = {
        manualDiscount: E.manualDiscount || E.totals?.manualDiscount || null,
        serviceSpecificDiscounts: E.serviceSpecificDiscounts || E.totals?.serviceSpecificDiscounts || [],
      };
      const saveSetupFeeWaiver = resolveManualSetupFeeWaiver(
        savingInputs,
        { existingCustomerMatch, moveMode, editMoveEstimate },
        isAdminOperator,
      );
      if (saveSetupFeeWaiver.active && !saveSetupFeeWaiver.reason) {
        alert("Enter an internal reason to waive the $99 WaveGuard setup fee.");
        return null;
      }
      const estimateDataPayload = {
        inputs: savingInputs,
        result: E,
        summary: estimateSummary,
        engineRequest: E.engineRequest || null,
        ...(saveSetupFeeWaiver.active
          ? { operatorPriceAdjustment: { waiveSetupFee: true, internalReason: saveSetupFeeWaiver.reason } }
          : {}),
      };
      const isEditRevision = !!editMode?.id;
      if (!isEditRevision && !draftIdRef.current) draftIdRef.current = crypto.randomUUID();
      const savedFirstVisitDiscount = !quoteRequired
        && (E.recurring?.services || []).length > 0
        ? resolveOperatorFirstVisitDiscount(savingInputs, isAdminOperator)
        : { active: false };
      const payload = {
        ...(isEditRevision ? { expectedEditVersion: editMode.editVersion } : { clientDraftId: draftIdRef.current }),
        propertyId: form.propertyId || null,
        address: form.address,
        customerName: form.customerName || "",
        customerPhone: form.customerPhone || "",
        customerEmail: form.customerEmail || "",
        leadId: isEditRevision ? null : form.leadId || null,
        customerId: form.customerId || existingCustomerMatch?.id || null,
        estimateData: {
          ...estimateDataPayload, ...studioSaveField(exclusionStudio),
          ...(savedFirstVisitDiscount.active
            ? {
              firstVisitDiscount: {
                amount: savedFirstVisitDiscount.amount,
                label: savedFirstVisitDiscount.label,
                internalReason: savedFirstVisitDiscount.reason,
              },
            }
            : {}),
        },
        monthlyTotal,
        annualTotal: monthlyTotal * 12,
        onetimeTotal,
        waveguardTier: E.recurring?.tier || "Bronze",
        notes: form.notes || "",
        satelliteUrl: satelliteData?.imageUrl || null,
        showOneTimeOption: !!form.showOneTimeOption,
        // Judged on the estimate being saved (not the `estimate` state): the
        // generate-then-save path saves a result this render has not stored
        // yet, and its form has not seen the auto-check either.
        offerTiers: !!nextFormForOfferTiers(form, E).offerTiers && E?.offerTiersAvailable === true,
        // A staff uncheck, as distinct from the availability flag merely
        // missing on a regenerated pest-only result: the server keeps a
        // parked row's mark unless this is true.
        offerTiersDeclined: !!form._offerTiersDeclined,
        billByInvoice: !!form.billByInvoice,
        // The current services staff ticked for the new tier, and the ones
        // they saw and unticked. Absent = the server's automatic plan.
        ...(savingInputs.tierExtensionPick
          && savingInputs.tierExtensionPick.customerId === (form.customerId || existingCustomerMatch?.id)
          ? {
            tierExtensionKeys: savingInputs.tierExtensionPick.offered
              .filter((key) => !savingInputs.tierExtensionPick.unticked.includes(key)),
            tierExtensionKeptKeys: savingInputs.tierExtensionPick.offered
              .filter((key) => savingInputs.tierExtensionPick.unticked.includes(key)),
          }
          : {}),
        // Explicit staff confirmation of a county-roll-flagged address
        // (never inferred from copied data — the server reads only this
        // request field).
        ...(isEditRevision && addressUnverified && confirmAddress ? { confirmAddress: true } : {}),
        // Multi-property chain: a create started via "Add another property"
        // joins (or starts) the anchor estimate's group server-side. Never
        // sent on a revise — the row keeps its stored group linkage.
        ...(!isEditRevision && groupAnchorId
          ? { groupWithEstimateId: groupAnchorId }
          : {}),
        // New-home estimate: the server verifies the move, waives the setup
        // fee and links it. Create only; a revise never sends it.
        ...(!isEditRevision && moveRequestId && !groupAnchorId ? { moveId: moveRequestId } : {}),
      };
      // Edit mode publishes on save (same id + token — the customer's link
      // starts showing the updated quote), so a server-side reprice must be
      // confirmed BEFORE the write: preflight the same payload with dryRun.
      // A create lands as a draft and the send flow gates on the banner, so
      // it needs no preflight.
      if (isEditRevision) {
        const pf = await fetch(`/api/admin/estimates/${editMode.id}`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({ ...payload, dryRun: true }),
        });
        if (!pf.ok) {
          const openQuestion = await scopeUnresolvedQuestion(pf);
          if (openQuestion) setScopeConflict(openQuestion);
          throw new Error(
            await summarizeEstimateResponseFailure(pf, "Save failed"),
          );
        }
        const preflight = await pf.json();
        const preNotice = serverRecomputeNotice(preflight, monthlyTotal, onetimeTotal);
        if (preNotice) {
          const proceed = window.confirm(
            `The server recomputed the final price: ${describeRecomputeNotice(preNotice)}.\n\n` +
              "Saving publishes this recomputed price to the customer's existing link. Save it?",
          );
          if (!proceed) return null;
        }
      }
      // Edit mode revises the existing estimate in place; otherwise a
      // normal create.
      const r = await fetch(
        isEditRevision
          ? `/api/admin/estimates/${editMode.id}`
          : "/api/admin/estimates",
        {
          method: isEditRevision ? "PUT" : "POST",
          headers: authHeaders,
          body: JSON.stringify(payload),
        },
      );
      if (!r.ok) {
        const openQuestion = await scopeUnresolvedQuestion(r);
        if (openQuestion) setScopeConflict(openQuestion);
        throw new Error(
          await summarizeEstimateResponseFailure(r, "Save failed"),
        );
      }
      const d = await r.json();
      const id = d.id || d.estimateId;
      const viewUrl = estimatePreviewUrlFromSave(d);
      // The server recomputes the authoritative price on save. If it differs
      // from the preview, surface it so we don't quote a number the system
      // won't honor.
      const recomputeNotice = serverRecomputeNotice(d, monthlyTotal, onetimeTotal);
      setPriceRecomputeNotice(recomputeNotice);
      setMemberLinkageWarning(d.memberLinkageWarning || null);
      // The server clears the county-roll block on an explicit confirmation
      // or a changed premise; it reports the standing verdict back.
      if (d.addressUnverified === false || (isEditRevision && addressUnverified && confirmAddress)) {
        setAddressUnverified(null);
        setConfirmAddress(false);
      } else if (d.addressUnverified === true && !addressUnverified) {
        // A county lookup flagged this estimate after the editor loaded: the
        // save reports the standing block, so the warning and the
        // confirmation control appear now, not after a failed send (codex
        // #4667 r32 P2).
        setAddressUnverified({ source: 'county_roll', reason: 'County records could not confirm this house number. Correct the address on the estimate (or confirm it) before sending — the customer link stays off until then.' });
        setConfirmAddress(false);
      }
      // The address this save persisted, so the roof read stays linked to this estimate through non-address edits.
      setEditMode({ id, status: d.status || "draft", editVersion: d.editVersion, customerName: form.customerName || "", address: String(form.address || "").trim(), hasInputs: true });
      if (!isEditRevision && moveRequestId) {
        const savedMove = moveSeed.data?.move || {};
        setMoveEstimate({ estimateId: id, moveId: moveRequestId, moveOutDate: savedMove.moveOutDate || null, moveInDate: savedMove.moveInDate || null });
      }
      savedFormRef.current = savingForm;
      // A slow save must not bless fields edited while it was in flight.
      const stillCurrent = isStudioSaveCurrent(formRef.current, savingForm, exclusionStudioRevRef.current, savingStudioRev);
      setSavedId(stillCurrent ? id : null);
      setSavedViewUrl(stillCurrent ? viewUrl : null);
      clearSavedDraft(); void markStudioDraftsSynced(stillCurrent, id, form.address, exclusionStudio);
      onDraftSaved?.(id);
      // recomputeNotice + memberLinkageWarning ride along so saveAndSend can
      // gate the send on them — the banner state set above renders too late
      // to stop an in-flight send (codex #3338 r6).
      return { id, viewUrl, recomputeNotice, memberLinkageWarning: d.memberLinkageWarning || null };
    } catch (e) {
      setSaveError(e.message);
      return null;
    } finally {
      saveInFlightRef.current = false;
      setSaving(false);
    }
  }

  // Commercial hand-off: the estimator can't price a commercial property
  // (manual quote required), so generate if needed, persist the draft —
  // capturing the contact, address, and property specs — and jump straight
  // into the proposal builder where the operator authors the line-item quote.
  async function openProposalBuilder() {
    // Every form/pricing/delivery-option edit clears savedId, so a non-null id
    // is a draft that already matches the current form — reuse it. Re-saving
    // a lead-less estimate inserts a duplicate row and leaves the earlier
    // draft (and its customer link) dangling in the pipeline.
    if (savedId) {
      navigate(`/admin/estimates/${savedId}/proposal`);
      return;
    }
    const generated = estimate || (await doGenerate());
    if (!generated) return;
    // Defer the bill-by-invoice zero-total guard: the manual-quote commercial
    // draft has no billable totals until the proposal lines are authored on
    // the page this navigates to.
    const saved = await doSave(generated, { deferInvoiceTotals: true });
    if (saved?.id) navigate(`/admin/estimates/${saved.id}/proposal`);
  }

  function nextEstimate() {
    const skipConfirm = skipNextEstimateConfirmRef.current;
    skipNextEstimateConfirmRef.current = false;
    if (!skipConfirm && dirty && !window.confirm("Start another estimate with unsaved changes?")) return;
    onStartNew?.();
    // A fresh estimate is OUTSIDE any group build: a stale anchor would make
    // the next unrelated save carry groupWithEstimateId and 400 on the
    // same-customer guard (codex #3244 r5). Clearing it also lets the
    // intake-list effect clear extracted addresses.
    setGroupAnchorId(null);
    // The previous estimate's saved cage size no longer applies to the next estimate.
    setLoadedCageSize("");
    setLoadedSavedPalmV2(null);
    setLoadedLegacyPalmNutrition(false);
    // The last roof read belongs to the last estimate.
    setRoofReadEpoch((n) => n + 1); setExclusionStudio(null); fieldFinding.clearEdit();
    setForm((f) => ({
      ...f,
      ...clearedPropertyFields(),
      address: "",
      homeSqFt: "",
      stories: "1",
      unitCount: "",
      lotSqFt: "",
      propertyType: "Single Family",
      isCommercial: "NO",
      commercialSubtype: "",
      commercialRiskType: "",
      commercialPestCadence: "",
      commercialInteriorService: "",
      commercialLawnCadence: "",
      treeShrubDensity: "",
      mosquitoPressure: "",
      commercialPricingMode: "manual_quote",
      hasPool: "NO",
      hasPoolCage: "NO",
      poolCageSize: "MEDIUM",
      nearWater: "NO",
      shrubDensity: "MODERATE",
      treeDensity: "MODERATE",
      landscapeComplexity: "MODERATE",
      urgency: "ROUTINE",
      isAfterHours: "NO",
      isRecurringCustomer: "NO",
      bedArea: "",
      palmCount: "",
      palmTreatmentCount: "",
      palmTreatmentType: "insecticide",
      palmSize: "medium",
      palmAppsPerYear: "1",
      palmIntervalMonths: "",
      palmCustomPricePerPalm: "",
      palmHighDose: false,
      palmLargeDiameter: false,
      palmNonstandardProduct: false,
      palmDiagnosisConfirmed: false,
      palmSelectedProduct: "PHOSPHO-Jet",
      palmStatus: "healthy_preventive",
      palmLabTestMode: "none",
      palmDbhInches: "",
      palmProduct: "Tree-Age G-4",
      palmLicensedApplicator: false,
      treeCount: "",
      tsTier: "standard",
      tsAccess: "easy",
      measuredTurfSf: "",
      topDressArea: "",
      mosquitoStationCount: "0",
      mosquitoDunkCount: "0",
      _legacyRecurringMosquitoStationCount: 0,
      _legacyRecurringMosquitoDunkCount: 0,
      // Per-estimate dollar overrides never carry into the next customer's
      // quote (codex P2 #3223) — services stay selected, custom fees do not.
      roachFeeOverride: "",
      standaloneRoachFeeOverride: "",
      linePriceOverrides: {},
      fleaOfferKey: "flea_elimination_two_visit",
      fleaComplexity: "light",
      fleaExteriorSourceSuspected: false,
      svcFleaExterior: false,
      fleaExteriorAreaSqFt: "0",
      fleaExteriorAreaSource: "UNKNOWN",
      fleaExteriorZones: [],
      boracareSqft: "",
      boracareSurfaceLinearFt: "",
      boracareSurfaceHeightFt: "",
      boracareTreatmentType: "curative",
      boracareAtticHeight: "standard",
      boracareAtticDifficulty: "standard",
      preslabSqft: "",
      preslabProductKey: "termidor_sc",
      preslabLabelConfirmed: false,
      preslabWarranty: "BASIC",
      preslabVolume: "NONE",
      preslabJobContext: "standalone",
      _preslabJobContextEdited: false,
      termiteFootprintSqFt: "",
      termitePerimeterLF: "",
      termiteBaitComplexity: "",
      termiteBaitSystem: "trelona",
      termiteMonitoringTier: "basic",
      termitePlan: "annual_monitoring",
      termiteBondTerm: "none",
      termiteOwnership: "own",
      termiteScope: "bait_monitoring_no_warranty",
      trenchingPerimeterLF: "",
      trenchingConcreteLF: "",
      trenchingDirtLF: "",
      trenchingConcretePct: "",
      trenchingEstimateFromFootprint: false,
      trenchingProductKey: "taurus_sc",
      trenchingApplicationRate: "standard",
      trenchingDepthFt: "0.5",
      trenchingWarrantyTier: "one_year_retreat",
      trenchingLabelConfirmed: false,
      customerId: "",
      leadId: "",
      customerName: "",
      customerPhone: "",
      customerEmail: "",
      leadServiceInterest: "",
      // Only the selected services carry to the next customer. Notes and
      // negotiated discounts belong to the estimate that was just saved.
      notes: "",
      manualDiscountPreset: "",
      manualDiscountType: "NONE",
      manualDiscountValue: "",
      manualDiscountLabel: "",
      manualDiscountInternalReason: "",
      firstVisitDiscountAmount: "",
      firstVisitDiscountLabel: "",
      firstVisitDiscountReason: "",
      waiveWaveGuardSetupFee: false,
      waiveWaveGuardSetupFeeReason: "",
      serviceSpecificDiscountKeys: [],
      _termiteFootprintAuto: false,
      _footprintUnknownLookup: false,
      _suiteSizedLookup: false,
      _suiteStoriesVerified: 0,
      _unitLookup: false,
      _trenchingPerimeterAuto: false,
      _boracareSqftAuto: false,
      _preslabSqftAuto: false,
      // Guarantee eligibility is per-job; the next property must re-confirm.
      ...Object.fromEntries(PER_JOB_ELIGIBILITY_KEYS.map((k) => [k, false])),
      // Good / Better / Best is decided per estimate, never carried.
      offerTiers: false,
      _offerTiersDeclined: false,
      tierExtensionPick: null,
    }));
    // Starting the next customer's quote ends any in-place edit — otherwise
    // Save changes would still PUT the new quote over the estimate that was
    // being edited.
    setEditMode(null); fieldFinding.clearEdit();
    // The county-roll warning is scoped to the draft it was loaded for (codex r21 P2).
    setAddressUnverified(null);
    setConfirmAddress(false);
    draftIdRef.current = null;
    setEditLoadError(null);
    setEstimate(null);
    setSavedId(null);
    setSavedViewUrl(null);
    setLookupStatus({ type: "", msg: "" });
    setEnrichedProfile(null);
    forgetScopeAnswer();
    setExistingCustomerMatch(null);
    setAddressMatches([]);
    preLinkContactRef.current = null;
    resetSearchPick();
    setSatelliteStatus({ type: "", msg: "" });
    setSatelliteData(null); setExclusionStudio(null);
    setCustomerSearch("");
    setCustomers([]);
    clearSavedDraft();
  }

  async function reviewAndSend() {
    if (generating || saving || sending) return;
    if (!savedId || !editMode?.editVersion) {
      setSaveError("Save this version before reviewing its recipient and sending.");
      return;
    }
    const warnings = [
      priceRecomputeNotice ? `The server recomputed the saved price: ${describeRecomputeNotice(priceRecomputeNotice)}.` : null,
      memberLinkageWarning?.message,
      provisionalState.provisional ? `Property data is provisional: ${provisionalSummary(provisionalState)}. Pricing may change after field verification.` : null,
    ].filter(Boolean).join(" ");
    setSending(true);
    try {
      const outcome = await openSend(savedId, { expectedEditVersion: editMode.editVersion, warning: warnings });
      if (!outcome) return;
      // Sending changes status/timestamps. Refresh our own concurrency token
      // without discarding edits or claiming that a handoff means delivery.
      const response = await fetch(`/api/admin/estimates/${editMode.id}/edit-source`, { headers: authHeaders });
      const source = await response.json();
      if (!response.ok) throw new Error(source.error || "Refresh the estimate before another edit.");
      if (JSON.stringify(formRef.current) !== savedFormRef.current) {
        throw new Error("The saved estimate changed while you were editing. Your fields are retained; reopen the saved version before another save.");
      }
      const { restored, seeded, stale, notice } = reopenEditSource(source);
      previousAddressRef.current = seeded.address;
      rgIdentityRef.current = `${seeded.address || ""}|${seeded.customerId || ""}|${seeded.customerName || ""}|${seeded.customerEmail || ""}`;
      savedFormRef.current = JSON.stringify(stale ? restored : seeded);
      setForm(seeded);
      setEnrichedProfile(scopeUnitParcelProfile(source.engineProfile) || null);
      forgetScopeAnswer();
      setExistingCustomerMatch(source.customer || null);
      if (stale) setSavedId(null);
      setReopenNotice(notice); setExclusionStudio(normalizeStudioState(source.exclusionStudio)); fieldFinding.setFromEdit(source.fieldFinding);
      setEditMode((current) => ({ ...current, status: source.status, editVersion: source.editVersion }));
      if (!source.editable) setEditLoadError(source.blockReason);
      // Same as the edit loader: the stored result carries no tier-availability
      // flag, so the Good / Better / Best checkbox survives the post-send refresh.
      setCageTwoSizes(source.poolCageTwoSizes === true);
      setLoadedCageSize(String(seeded.poolCageSize || "").toUpperCase());
      setPalmPricingV2Available(source.palmPricingV2 === true);
      setLoadedSavedPalmV2(savedPalmV2StampFromEditSource(source, seeded));
      setLoadedLegacyPalmNutrition(isLegacyPalmNutritionEditSource(source, seeded));
      setEstimate(source.result && !stale
        ? { ...source.result, engineRequest: source.engineRequest, ...(source.offerTiersAvailable === true ? { offerTiersAvailable: true } : {}) }
        : null);

    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSending(false);
    }
  }

  function previewCustomerEstimate() {
    if (generating || saving || sending) return;
    if (!savedId || !savedViewUrl) {
      setSaveError("Save this version before opening its customer preview.");
      document.getElementById("estimate-review")?.scrollIntoView({ block: "start" });
      return;
    }
    window.open(`${savedViewUrl}${savedViewUrl.includes("?") ? "&" : "?"}adminPreview=1`, "_blank", "noopener,noreferrer");
  }

  const E = estimate;
  const silverBundleCandidate = E
    ? silverBundleCompanion(form, {
      isAdmin: isAdminOperator,
      moveMode,
      editMoveEstimate,
      editEstimateId,
      editMode,
    })
    : null;
  const commercialDetected = isCommercialEstimateInput(form);
  const R = E?.results || {};
  const lotSqFtForTurf = parseNonNegativeInteger(form.lotSqFt) ?? 0;
  const formDims = formDimensions(form);
  // Same staleness rule as the priced profile — the panel never shows a
  // turf number pricing has dropped.
  const aiTurfSqFt = lookupTurfIsStale(enrichedProfile, formDims)
    ? null
    : parseNonNegativeInteger(enrichedProfile?.estimatedTurfSf) ??
      parseNonNegativeInteger(satelliteData?.estimatedTurfSf) ??
      null;
  const confirmedTurfSqFt = parseNonNegativeInteger(form.measuredTurfSf);
  const lotEstimateTurfSqFt = (() => {
    // Show the number the pricing engine will ACTUALLY use — footprint,
    // hardscape and plausible-max cap included — not the local 20%/15%
    // heuristic below. Live value from /turf-preview tracks form edits;
    // on the stale-imagery path the profile's lookup-time
    // turfFallbackPreviewSf covers the gap until it answers. The heuristic
    // is only the fail-open fallback for a preview miss.
    // The stored stale-imagery preview was computed from the lookup's
    // geometry — shown only while the boxes still hold it (codex r1 P1 #4871).
    const lookupGeometryHeld = !lookupDimsChanged(enrichedProfile, formDims).lot
      && !lookupDimsChanged(enrichedProfile, formDims).building;
    const enginePreview = parseNonNegativeInteger(
      enginePreviewSf ??
        (turfUnobservable && lotSqFtForTurf > 0 && lookupGeometryHeld
          ? enrichedProfile?.turfFallbackPreviewSf
          : null),
    );
    // Zero included: an engine 0 (footprint + hardscape consume the lot) is
    // the authoritative answer, not a miss — falling through to the local
    // heuristic would display a positive area the engine won't price
    // (codex P2 r4 #3098).
    if (enginePreview !== null) return enginePreview;
    if (lotSqFtForTurf <= 0) return null;
    const pct = parseNonNegativeNumber(enrichedProfile?.imperviousSurfacePercent) ?? 20;
    const open = Math.round(lotSqFtForTurf * (1 - Math.min(1, pct / 100)));
    const bedPct = parseNonNegativeNumber(enrichedProfile?.estimatedBedAreaPercent);
    const explicitBed = parseNonNegativeNumber(form.bedArea) ?? parseNonNegativeNumber(enrichedProfile?.estimatedBedAreaSf);
    const beds = bedPct !== undefined
      ? Math.round(open * (bedPct / 100))
      : (explicitBed !== undefined ? explicitBed : Math.round(open * 0.15));
    return Math.max(0, open - beds);
  })();
  const effectiveTurfSqFt =
    confirmedTurfSqFt ?? (aiTurfSqFt > 0 ? aiTurfSqFt : null) ?? lotEstimateTurfSqFt ?? 0;
  const turfDisplaySource =
    confirmedTurfSqFt !== null ? "Confirmed" :
    aiTurfSqFt > 0 ? "Using AI" :
    lotEstimateTurfSqFt > 0 ? "Lot estimate" : "No estimate";
  // What the area add-ons pre-fill from: the Bed Area box, and the same
  // Treatable Lawn Area the lawn services price on.
  const areaAddOnKnownAreas = buildKnownAreas({
    bedSqFt: form.bedArea,
    manualFields: form._manualFields,
    lawnSqFt: effectiveTurfSqFt,
    turfSource: turfDisplaySource,
  });
  // A grass the rep chose on this screen (the form records every field the rep
  // edits); the untouched default grass never starts an add-on row.
  const pickedGrassForAddOns = pickedGrass(form, GRASS_CHOICES);
  const isDethatchingStAugustine = String(form.grassType || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .includes("staugustine");
  const turfSliderMax = Math.max(
    20000,
    Math.ceil(Math.max(lotSqFtForTurf, aiTurfSqFt || 0, confirmedTurfSqFt || 0, lotEstimateTurfSqFt || 0, 5000) / 1000) * 1000,
  );
  const plugAreaSqFt = parseNonNegativeInteger(form.plugArea);
  const topDressAreaSqFt = parseNonNegativeInteger(form.topDressArea);
  const fleaExteriorAreaSqFt = parseNonNegativeInteger(form.fleaExteriorAreaSqFt) ?? 0;
  const fleaExteriorAreaSource = form.fleaExteriorAreaSource || "UNKNOWN";
  const fleaExteriorMaxSqFt =
    parseNonNegativeInteger(fleaPricingConfig?.exterior?.maxSqFt) ??
    parseNonNegativeInteger(fleaPricingConfig?.exterior?.max_sqft) ??
    20000;
  const fleaExteriorSliderMarks = [0, 2500, 5000, 10000, 15000, fleaExteriorMaxSqFt].filter(
    (value, index, marks) => value <= fleaExteriorMaxSqFt && marks.indexOf(value) === index,
  );
  const fleaExteriorPreview = getFleaExteriorPreview(
    fleaExteriorAreaSqFt,
    fleaExteriorAreaSource,
    fleaPricingConfig,
  );
  const fleaExteriorWarning = !form.svcFleaExterior
    ? null
    : fleaExteriorPreview.warning;
  const plugAreaWarning = form.svcPlugging && !(plugAreaSqFt > 0)
    ? "Required: plugging is priced from this area only, never the whole lawn."
    : null;
  const topDressUsesTurfFallback = !!form.svcTopdress && !(topDressAreaSqFt > 0);
  const hasTurfPricedSelection =
    (!commercialDetected && (!!form.svcLawn || !!form.svcOnetimeLawn)) ||
    topDressUsesTurfFallback ||
    !!form.svcDethatch;
  const needsTurfConfirmation =
    hasTurfPricedSelection &&
    confirmedTurfSqFt === null &&
    aiTurfSqFt !== null &&
    aiTurfSqFt > 20000;
  const turfHighLotRatio =
    aiTurfSqFt !== null && lotSqFtForTurf > 0 && aiTurfSqFt / lotSqFtForTurf >= 0.55;
  const turfReviewReasons = [
    turfHighLotRatio
      ? `AI turf is ${Math.round((aiTurfSqFt / lotSqFtForTurf) * 100)}% of lot`
      : null,
    Number(enrichedProfile?.aiConfidence) > 0 && Number(enrichedProfile?.aiConfidence) < 60
      ? `AI confidence ${enrichedProfile.aiConfidence}%`
      : null,
    form.treeDensity === "HEAVY" ? "heavy tree canopy" : null,
    // Qualifier only — mirrors turfRiskReasons() in property-lookup-v2.js.
    turfHighLotRatio && form.nearWater === "YES" ? "water adjacency" : null,
  ].filter(Boolean);
  const showTurfReview =
    hasTurfPricedSelection &&
    confirmedTurfSqFt === null &&
    aiTurfSqFt !== null &&
    turfReviewReasons.length > 0;
  const hasAnyTermiteSelection =
    !!form.svcTermiteBait ||
    !!form.svcWdo ||
    !!form.svcTrenching ||
    !!form.svcBoracare ||
    !!form.svcPreslab;
  const termiteMeasurementWarnings = [
    form.svcTermiteBait &&
      !parsePositiveNumber(form.termiteFootprintSqFt) &&
      !parsePositiveNumber(form.termitePerimeterLF)
      ? "Termite bait needs footprint sqft or a perimeter LF override."
      : null,
    form.svcTrenching &&
      !parsePositiveNumber(form.trenchingPerimeterLF) &&
      !(form.trenchingEstimateFromFootprint && !isUnitScopedForm(form))
      ? "Trenching needs measured perimeter LF before pricing."
      : null,
    form.svcBoracare && !parsePositiveNumber(form.boracareSqft) && !parsePositiveNumber(form.boracareSurfaceLinearFt)
      ? "Bora-Care needs attic/raw wood sqft or surface linear ft."
      : null,
    form.svcPreslab && !parsePositiveNumber(form.preslabSqft)
      ? "Pre-Slab Termiticide Treatment needs slab sqft."
      : null,
  ].filter(Boolean);
  const palmTreatmentCountForDisplay = parsePositiveInteger(form.palmTreatmentCount)
    ?? (String(form.palmTreatmentCount || "").trim() === "" ? parsePositiveInteger(form.palmCount) : undefined);
  const palmMeasurementWarning = form.svcInjection && (
    hasInvalidPositiveInteger(form.palmCount) ||
    hasInvalidPositiveInteger(form.palmTreatmentCount) ||
    !palmTreatmentCountForDisplay
  )
    ? "Palm count is required for palm injection pricing."
    : null;
  const formCtx = { form, set, toggle };
  const provisionalState = computeProvisionalState(
    enrichedProfile?.propertyDataQuality
  );
  // Present-mode trust gates: a custom-quote estimate has no firm price to show,
  // and an unsaved one hasn't been through the server-authoritative recompute.
  const presentQuoteRequired = !!estimate && estimateRequiresQuote(estimate);
  const generateBusy = generating || saving || sending || (!!editEstimateId && !editMode) || moveSeedPending;

  // ═══════════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════════
  return (
    <FormCtx.Provider value={formCtx}>
      <UiSurface density="comfortable" className="estimate-builder">
      <header className="pt-4 pb-3">
        <Button variant="ghost" className="min-h-11 mb-2" onClick={() => {
          if (!dirty || window.confirm("Leave this estimate with unsaved changes?")) onBack?.();
        }}>← Back to Pipeline</Button>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="ui-record-title">{editMode ? "Edit estimate" : "Create estimate"}</h1>
          <span role="status" className="text-14 text-zinc-600">{saving ? "Saving…" : generating ? "Recalculating pricing…" : dirty ? "Unsaved changes" : editMode ? "Saved estimate loaded" : "New estimate"}</span>
        </div>
        {form.customerPhone && <Button variant="secondary" className="mt-3" onClick={(event) => { event.currentTarget.focus(); void openEstimateMessages(form, openMessages); }}>Message contact</Button>}
      </header>
      <EstimateSections />
      {" "}
      <div
        className="max-w-[1440px] mx-auto pb-7"
      >
        {" "}
        {editLoadError && (
          <div className="mb-4 flex items-start justify-between gap-4 border-hairline border-zinc-300 rounded-xs bg-zinc-50 px-4 py-3">
            <div className="text-14 text-zinc-700">
              <span className="font-medium text-zinc-900">
                {editMode ? "Couldn’t refresh the saved estimate. Your current edits are still here." : "Couldn’t open the estimate for editing."}
              </span>{" "}
              {editLoadError}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => setEditLoadAttempt(attempt => attempt + 1)}>
                Retry
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setEditLoadError(null)}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
        {moveMode && (
          <div className="mb-4 border-hairline border-zinc-900 rounded-xs bg-zinc-50 px-4 py-3 text-14 text-zinc-700" data-testid="move-estimate-banner">
            {moveSeed.status === "loading" && <div>Loading the move details…</div>}
            {moveSeed.status === "error" && (
              <div>
                <span className="font-medium text-zinc-900">Could not start the new-home estimate.</span> {moveSeed.error}
                {moveSeed.estimateId && (
                  <> <a className="underline" href={`/admin/estimates?editEstimateId=${encodeURIComponent(moveSeed.estimateId)}`}>Open new-home estimate</a></>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button type="button" variant="secondary" size="sm" onClick={() => setMoveSeedAttempt((n) => n + 1)}>Try again</Button>
                  <Button type="button" variant="secondary" size="sm" onClick={() => onStartNew?.()}>Start a normal estimate instead</Button>
                </div>
              </div>
            )}
            {moveSeed.status === "ready" && (
              <>
                <div className="font-medium text-zinc-900">New-home estimate: {moveSeed.data.move.address}</div>
                <div className="mt-1">
                  Move-out {formatCalendarDate(moveSeed.data.move.moveOutDate) || "not known yet"} · Move-in {formatCalendarDate(moveSeed.data.move.moveInDate) || "not known yet"}
                </div>
                <div className="mt-1">The $99 setup fee is waived for this move.</div>
                {moveSeed.data.planServices?.length > 0 && (
                  <div className="mt-1">
                    Today&apos;s plan: {moveSeed.data.planServices.map((svc) => (svc.frequency ? `${svc.name} (${svc.frequency})` : svc.name)).join(", ")}
                  </div>
                )}
                {moveSeed.data.leftOut?.length > 0 && (
                  <div className="mt-1">
                    Not copied: {moveSeed.data.leftOut.map((svc) => (svc.reason ? `${svc.name} (${svc.reason})` : svc.name)).join("; ")}
                  </div>
                )}
                {moveSeed.droppedDiscountLabel && (
                  <div className="mt-1">
                    The old estimate had a discount ({moveSeed.droppedDiscountLabel}). Add it again if it still applies.
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {editMoveEstimate && (
          <div className="mb-4 border-hairline border-zinc-900 rounded-xs bg-zinc-50 px-4 py-3 text-14 text-zinc-700" data-testid="move-estimate-edit-banner">
            New-home estimate for a move. The $99 setup fee is waived.
            {formatCalendarDate(editMoveEstimate.moveInDate) && <> Move-in {formatCalendarDate(editMoveEstimate.moveInDate)}.</>}
          </div>
        )}
        {E?.returningSetupFeeWaiver && (
          <div className="mb-4 border-hairline border-zinc-900 rounded-xs bg-zinc-50 px-4 py-3 text-14 text-zinc-700" data-testid="returning-setup-fee-banner">
            Returning customer. The $99 setup fee is waived.
            {formatCalendarDate(E.returningSetupFeeWaiver.lastCompletedVisitDate) && (
              <> Last plan visit {formatCalendarDate(E.returningSetupFeeWaiver.lastCompletedVisitDate)}, {E.returningSetupFeeWaiver.gapDays} days ago. The fee comes back after {E.returningSetupFeeWaiver.windowDays} days.</>
            )}
          </div>
        )}
        {E?.operatorSetupFeeWaived && !editMoveEstimate && !moveMode && (
          <div className="mb-4 border-hairline border-zinc-900 rounded-xs bg-zinc-50 px-4 py-3 text-14 text-zinc-700" data-testid="operator-setup-fee-waived-banner">
            Manual waiver: the $99 WaveGuard setup fee is waived on this estimate.
          </div>
        )}
        {editMode && (
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-hairline border-zinc-900 rounded-xs bg-zinc-50 px-4 py-3">
            <div className="text-14 text-zinc-700">
              <div className="font-medium text-zinc-900">
                Editing existing estimate
                {editMode.customerName ? ` for ${editMode.customerName}` : ""} ·
                status {editMode.status}
              </div>
              <div className="mt-1">
                {["sent", "viewed"].includes(editMode.status)
                  ? "Saving publishes changes to the customer's existing link. Resend after saving to notify them."
                  : "Saving keeps this draft under the same estimate. Sending is a separate action."}
              </div>
              {!editMode.hasInputs && (
                <div className="mt-1">
                  This estimate wasn&apos;t authored in the builder, so its
                  original inputs couldn&apos;t be restored. Re-enter the
                  property details and services, then Generate before saving.
                </div>
              )}
            </div>
            <Button variant="secondary" size="sm" onClick={exitEditMode}>
              Exit edit mode
            </Button>
          </div>
        )}
        {(groupEstimates.length > 1 || groupAnchorId) && (
          <Card className="p-4 mb-5">
            <PanelTitle description="One customer, several service addresses. Sending any estimate in the group delivers a single link that shows every property; each is accepted on its own.">
              Multi-Property Group
            </PanelTitle>
            <div className="flex flex-col">
              {groupEstimates.map((g) => (
                <div
                  key={g.id}
                  className="flex items-center gap-3 py-2 border-b-hairline border-zinc-200 last:border-b-0"
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-14 text-zinc-900 truncate">
                      {g.address || "(no address)"}
                    </div>
                    <div className="text-14 text-ink-secondary">
                      {g.monthlyTotal != null && g.monthlyTotal > 0
                        ? `$${Number(g.monthlyTotal).toFixed(2)}/mo`
                        : g.onetimeTotal != null && g.onetimeTotal > 0
                          ? `$${Number(g.onetimeTotal).toFixed(2)} one-time`
                          : "no total yet"}
                    </div>
                  </div>
                  <Badge>{g.status}</Badge>
                  {editMode?.id === g.id || savedId === g.id ? (
                    <span className="text-14 text-ink-secondary">
                      on screen
                    </span>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        if (!dirty || window.confirm("Leave this estimate with unsaved changes?")) navigate(`/admin/estimates?editEstimateId=${g.id}`);
                      }}
                    >
                      Edit
                    </Button>
                  )}
                </div>
              ))}
              {groupAnchorId && !savedId && (
                <div className="flex items-center gap-3 py-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-14 text-zinc-900 truncate">
                      {form.address || "New property — enter address"}
                    </div>
                    <div className="text-14 text-ink-secondary">
                      current draft, not saved yet
                    </div>
                  </div>
                  <Badge>unsaved</Badge>
                </div>
              )}
            </div>
            <div className="text-14 text-ink-secondary mt-2">
              The 10% Multi-Home Discount applies to every qualifying property
              in a multi-home group (owner ruling 2026-08-06) — it is
              pre-selected on each new draft here.
            </div>
          </Card>
        )}
        {leadAdditionalProperties.length > 0 && (
          <Card className="p-4 mb-5">
            <PanelTitle description="The call for this lead mentioned more than one service address. Quote each as its own estimate — chained estimates group under one customer link.">
              Caller Mentioned Additional Properties
            </PanelTitle>
            <div className="flex flex-col">
              {leadAdditionalProperties.map((p, i) => {
                const composedAddress = [
                  [p.address_line1, p.address_line2].filter(Boolean).join(" "),
                  p.city,
                  [p.state || "FL", p.zip].filter(Boolean).join(" "),
                ]
                  .filter(Boolean)
                  .join(", ");
                return (
                  <div
                    key={`${p.address_line1}-${i}`}
                    className="flex items-center gap-3 py-2 border-b-hairline border-zinc-200 last:border-b-0"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="text-14 text-zinc-900 truncate">
                        {composedAddress}
                      </div>
                      <div className="text-14 text-ink-secondary">
                        {[
                          p.is_rental ? "rental" : null,
                          p.property_type || null,
                          p.notes || null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "no extra details from the call"}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={(!savedId && !editMode?.id) || moveMode || !!editMoveEstimate}
                      onClick={() => addAnotherProperty({ address: composedAddress })}
                    >
                      Quote next
                    </Button>
                  </div>
                );
              })}
            </div>
            {!savedId && !editMode?.id && (
              <div className="text-14 text-ink-secondary mt-2">
                Save the current estimate first — then each of these can be
                quoted as the next property in the group.
              </div>
            )}
          </Card>
        )}
        <div className="grid gap-7 grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          {/* ═══ LEFT COLUMN: FORM ═══ */}
          <div className="space-y-6 min-w-0">
            <section tabIndex={-1} id="estimate-customer" className="estimate-workflow-section space-y-4" aria-label="Customer and property">
            <h2 className="text-18 font-bold">Customer & property</h2>
            <RestoredQuoteDraftNotice restoredAt={restoredAt} onDiscard={discardSavedDraft} />
            <OfflineQuoteNotesBar
              editEstimateId={editEstimateId}
              form={form}
              onLoadNote={resetBlankEstimate}
              pendingAutoLookupRef={pendingAutoLookupRef}
            />
            {/* Customer Lookup */}
            <div>
              {" "}
              <PanelTitle>Customer Lookup</PanelTitle>{" "}
              <Field label="Search customers" className="mb-4">
                <Input
                  type="text"
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                  placeholder="Name, phone, email, or address..."
                  aria-label="Search customers by first name, last name, or full name"
                  aria-describedby="customer-search-help"
                  disabled={customerSwitchLocked}
                />
              </Field>
              <p id="customer-search-help" className="text-14 text-ink-secondary mb-3">
                {customerSwitchLocked
                  ? "This estimate stays with its customer. To quote a different customer, start a new estimate."
                  : <>Search by first name, last name, or full name. Phone, email, and address also work.{canChangeLeadLink ? " Leads with no customer record are listed too." : ""}</>}
              </p>
              {customerSearchStatus === "loading" && <p role="status" className="text-14 text-ink-secondary mb-3">Searching customers…</p>}
              {customerSearchStatus === "error" && <p role="alert" className="text-14 text-alert-fg mb-3">Customer search failed. Edit your search to try again.</p>}
              {canChangeLeadLink && leadSearchStatus === "error" && <p role="status" className="text-14 text-ink-secondary mb-3">Lead search failed. Customer results are not affected. Edit your search to try again.</p>}
              {customerSearchStatus === "done" && customers.length === 0 && !(canChangeLeadLink && (leadSearchStatus === "loading" || leadSearchStatus === "error" || leadMatches.length > 0)) && <p role="status" className="text-14 text-ink-secondary mb-3">{canChangeLeadLink ? "No customers or leads found." : "No customers found."} Try a first name, last name, or full name.</p>}
              {customers.length > 0 && !customerSwitchLocked && (
                <div className="mb-3 border-hairline border-zinc-300 rounded-xs bg-white max-h-72 overflow-y-auto">
                  {customers.slice(0, 8).map((c) => {
                    const name =
                      `${c.firstName || ""} ${c.lastName || ""}`.trim() ||
                      "(no name)";
                    return (
                      <button data-ui-text-action
                        key={c.id}
                        type="button"
                        onClick={() => applyCustomerLink(c, { adoptAddress: true })}
                        className="w-full text-left px-3 py-2 border-b-hairline border-zinc-200 last:border-b-0 hover:bg-zinc-50 cursor-pointer"
                      >
                        {" "}
                        <div className="text-14 text-zinc-900 font-medium">
                          {name}
                        </div>{" "}
                        <div className="text-14 text-ink-secondary">
                          {c.address || "no address on file"}
                          {c.phone ? ` · ${c.phone}` : ""}
                        </div>{" "}
                      </button>
                    );
                  })}
                </div>
              )}
              {canChangeLeadLink && leadMatches.length > 0 && (
                <div className="mb-3">
                  <p className="text-14 text-ink-secondary mb-1">Leads with no customer record</p>
                  <div className="border-hairline border-zinc-300 rounded-xs bg-white max-h-72 overflow-y-auto">
                    {leadMatches.slice(0, 8).map((lead) => {
                      const name = [lead.first_name, lead.last_name].filter(Boolean).join(" ").trim() || "(no name)";
                      return (
                        <button data-ui-text-action
                          key={lead.id}
                          type="button"
                          onClick={() => applyLeadLink(lead)}
                          className="w-full text-left px-3 py-2 border-b-hairline border-zinc-200 last:border-b-0 hover:bg-zinc-50 cursor-pointer"
                        >
                          <div className="text-14 text-zinc-900 font-medium">
                            {name} <span className="font-normal text-ink-secondary">· Lead</span>
                          </div>
                          <div className="text-14 text-ink-secondary">
                            {lead.address || "no address on file"}
                            {lead.phone ? ` · ${lead.phone}` : ""}
                            {lead.email ? ` · ${lead.email}` : ""}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
            {/* Contact on the estimate. Owner 2026-10-04: nobody types these to start
                an estimate, the search fills them. They stay closed behind one line
                that says who the estimate goes to, and open on request (a person who
                is in no list yet, or a correction). Kept mounted while closed so a
                pick, a prefill and a saved draft all still write to them. */}
            <div>
              <div className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-[12px] bg-[var(--waves-ice)] p-3 text-14 text-[var(--waves-navy)]">
                <span className="min-w-0 max-w-full [overflow-wrap:anywhere]" data-testid="estimate-contact-summary">
                  {contactSummary
                    ? <>Estimate goes to: <strong>{contactSummary}</strong></>
                    : "No one is selected yet."}
                </span>
                <button data-ui-text-action type="button" aria-expanded={contactOpen} aria-controls="estimate-contact-fields"
                  onClick={() => setContactOpen((open) => !open)} className="u-focus-ring min-h-11 max-w-full cursor-pointer whitespace-normal rounded-[10px] border-0 bg-white px-3 text-left text-14 font-medium text-[var(--waves-ocean)]">
                  {contactOpen ? "Hide contact details" : contactSummary ? "Edit contact details" : "Add a person by hand"}
                </button>
              </div>
              <div id="estimate-contact-fields" hidden={!contactOpen} className={contactOpen ? "grid grid-cols-1 sm:grid-cols-2 gap-x-3" : "hidden"}>
                <Field label="Customer name" id="estimate-customerName" className="mb-4">
                  <InputV2 k="customerName" />
                </Field>
                <Field label="Phone" id="estimate-customerPhone" className="mb-4">
                  <InputV2 k="customerPhone" type="tel" />
                </Field>
                <Field label="Email" className="mb-4 sm:col-span-2" id="estimate-customerEmail">
                  <InputV2 k="customerEmail" type="email" />
                </Field>
              </div>
            </div>
            {/* Property Lookup */}
            <div>
              {" "}
              <PanelTitle>Service property</PanelTitle>
              {propertiesError && <p role="alert" className="text-14 text-alert-fg mb-3">{propertiesError}</p>}
              {customerProperties.length > 0 && <div className="mb-4">
                <label htmlFor="estimate-service-property" className="block text-14 font-medium mb-2">Customer property</label>
                <Select id="estimate-service-property"  value={form.propertyId || ""} onChange={(event) => selectServiceProperty(event.target.value)}>
                  <option value="">Choose a saved service property, or enter an address</option>
                  {customerProperties.map((property) => <option key={property.id} value={property.id}>
                    {[property.label, property.address_line1, property.address_line2, property.city, property.zip].filter(Boolean).join(" · ")}
                  </option>)}
                </Select>
                <p className="text-14 text-zinc-600 mt-2">Changing property clears its measurements. Contact and account records are unchanged.</p>
              </div>}
              <Field label="Service address" className="mb-4">
                <Input
                  ref={addressRef}
                  aria-label="Service address"
                  type="text"
                  value={form.address}
                  onChange={(e) => set("address", e.target.value)}
                  placeholder="Start typing an address..."

                />
              </Field>
              {editMode?.id && addressUnverified && (
                <div role="status" aria-label="County address check" className="mb-3 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                  <strong>County records could not confirm this house number.</strong>{" "}
                  {addressUnverified.reason}
                  {addressUnverified.nearestNumbers?.length ? ` Nearest on the roll: ${addressUnverified.nearestNumbers.join(", ")}.` : ""}
                  {" "}The customer link stays off until the address is corrected or confirmed.
                  <label className="flex items-center gap-2 mt-2">
                    <input
                      type="checkbox"
                      checked={confirmAddress}
                      onChange={(e) => setConfirmAddress(e.target.checked)}
                    />
                    <span>I confirmed this address with the customer — save to clear the block</span>
                  </label>
                </div>
              )}
              {form.leadServiceInterest && (
                <div className="mb-3 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                  Lead interest:{" "}
                  <strong>{form.leadServiceInterest}</strong>{" "}
                </div>
              )}
              <StatusLine status={lookupStatus} />{" "}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-2">
                {" "}
                <Button onClick={() => doLookup()} variant="primary" size="md" disabled={lookupStatus.type === "loading"}>
                  Property Lookup
                </Button>{" "}
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => {
                    setForm((f) => ({
                      ...f,
                      ...clearedPropertyFields(),
                      address: "",
                      homeSqFt: "",
                      lotSqFt: "",
                      stories: "1",
                      unitCount: "",
                      propertyType: "Single Family",
                      isCommercial: "NO",
                      commercialSubtype: "",
                      commercialRiskType: "",
                      commercialPestCadence: "",
                      commercialInteriorService: "",
                      commercialLawnCadence: "",
                      treeShrubDensity: "",
                      mosquitoPressure: "",
                      commercialPricingMode: "manual_quote",
                      hasPool: "NO",
                      hasPoolCage: "NO",
                      poolCageSize: "MEDIUM",
                      shrubDensity: "MODERATE",
                      treeDensity: "MODERATE",
                      landscapeComplexity: "MODERATE",
                      nearWater: "NO",
                      bedArea: "",
                      palmCount: "",
                      palmTreatmentCount: "",
                      palmTreatmentType: "insecticide",
                      palmSize: "medium",
                      palmAppsPerYear: "1",
                      palmIntervalMonths: "",
                      palmCustomPricePerPalm: "",
                      palmHighDose: false,
                      palmLargeDiameter: false,
                      palmNonstandardProduct: false,
                      palmDiagnosisConfirmed: false,
                      palmSelectedProduct: "PHOSPHO-Jet",
                      palmStatus: "healthy_preventive",
                      palmLabTestMode: "none",
                      palmDbhInches: "",
                      palmProduct: "Tree-Age G-4",
                      palmLicensedApplicator: false,
                      treeCount: "",
                      // Billable per-property T&S choices — a 9x / difficult
                      // pick must not ride into the next property's quote
                      // (pre-push r8 P1).
                      tsTier: "standard",
                      tsAccess: "easy",
                      measuredTurfSf: "",
                      // Structure-specific measurements must clear with the
                      // property — leaving them meant house B could be quoted
                      // on house A's attic sqft or trench footage. (Contact/
                      // lead linkage intentionally survives Clear All; product
                      // choices keep their defaults.)
                      termiteFootprintSqFt: "",
                      termitePerimeterLF: "",
                      boracareSqft: "",
                      boracareSurfaceLinearFt: "",
                      boracareSurfaceHeightFt: "",
                      boracareTreatmentType: "curative",
                      boracareAtticHeight: "standard",
                      boracareAtticDifficulty: "standard",
                      preslabSqft: "",
                      trenchingPerimeterLF: "",
                      trenchingConcreteLF: "",
                      trenchingDirtLF: "",
                      trenchingConcretePct: "",
                      // The footprint-derivation choice is a per-property
                      // measurement method — left true, the next property
                      // auto-prices trenching from ITS footprint with the
                      // missing-measurement warning suppressed.
                      trenchingEstimateFromFootprint: false,
                      _termiteFootprintAuto: false,
                      _footprintUnknownLookup: false,
                      _suiteSizedLookup: false,
                      _suiteStoriesVerified: 0,
                      _unitLookup: false,
                      _trenchingPerimeterAuto: false,
                      _boracareSqftAuto: false,
                      _preslabSqftAuto: false,
                    }));
                    setLookupStatus({ type: "", msg: "" });
                    setEnrichedProfile(null);
                    forgetScopeAnswer();
                    setScopeConflict("");
                    setExistingCustomerMatch(null);
                    setAddressMatches([]);
                    // The customer linkage survives Clear All (customerId is
                    // kept above), so the pre-link snapshot must survive with
                    // it — a later Unlink still restores what was typed
                    // (codex #3768 r4).
                    setSatelliteStatus({ type: "", msg: "" });
                    setSatelliteData(null); setExclusionStudio(null); fieldFinding.clearEdit();
                    setEstimate(null);
                    // A saved row priced on the cleared property is stale too.
                    setSavedId(null);
                    setSavedViewUrl(null);
                  }}
                >
                  Clear All
                </Button>{" "}
              </div>{" "}
              <StatusLine status={satelliteStatus} />
              {/* Above the property card: for a business inside a shared
                  parcel the card below is all "Not found" until this is
                  answered, and read alone it looks like a failed lookup
                  (owner report 2026-11-19). */}
              <ScopeQuestionPrompt
                profile={enrichedProfile}
                question={scopeQuestion}
                // Only the answer the server applied reads as chosen; while
                // the question is open none stands.
                answer={!scopeQuestion ? (enrichedProfile?.occupancyAnswer || "") : ""}
                notice={scopeQuestion === SCOPE_STALE_NOTICE ? SCOPE_STALE_NOTICE : ""}
                busy={lookupStatus.type === "loading"}
                onAnswer={answerScope}
              />
              {enrichedProfile && (
                <PropertyLookupResult
                  profile={enrichedProfile}
                  form={form}
                  meta={lookupMeta}
                  refreshing={lookupStatus.type === "loading"}
                  onRefresh={() => doLookup({ refresh: true })}
                  onEditAddress={() => addressRef.current?.focus()}
                  onVerify={saveVerifiedValues}
                  verification={verifySaveState}
                />
              )}
              {enrichedProfile?.fieldVerifyFlags?.length > 0 && (
                <div className="mb-2.5 px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs">
                  {enrichedProfile.fieldVerifyFlags.map((flag, i) => (
                    <div key={i} className="text-14 text-alert-fg">
                      {typeof flag === "string"
                        ? flag.replace(/_/g, " ")
                        : (flag.field || flag.name || "").replace(/_/g, " ")}
                      {flag.reason ? ` — ${flag.reason}` : ""}
                    </div>
                  ))}

                </div>
              )}
              {linkedLead && form.leadId === linkedLead.id && (
                <div role="status" className="mb-2.5 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900 flex items-center gap-2">
                  <span className="flex-1 min-w-0">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-zinc-900 mr-1.5 align-middle" />
                    Linked to lead: <strong>{linkedLead.name}</strong>
                  </span>
                  {canChangeLeadLink && (
                    <button data-ui-text-action type="button" onClick={unlinkLead} className="text-14 underline cursor-pointer">
                      Remove link
                    </button>
                  )}
                </div>
              )}
              <FieldFindingPreviewCard state={fieldFinding} editMode={editMode} leadId={form.leadId} />
              {existingCustomerMatch && (
                <div className="mb-2.5 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900 flex items-center gap-2">
                  <span className="flex-1 min-w-0">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-zinc-900 mr-1.5 align-middle" />
                    Existing customer:{" "}
                    <strong>
                      {existingCustomerMatch.firstName}{" "}
                      {existingCustomerMatch.lastName}
                    </strong>
                    {matchHasActivePlan(existingCustomerMatch)
                      ? " · Recurring plan"
                      : " · No active plan"}
                    {matchHasActivePlan(existingCustomerMatch) &&
                    form.isRecurringCustomer === "YES"
                      ? " · 15% loyalty discount applied"
                      : ""}
                  </span>
                  {canUnlink && (
                    <button data-ui-text-action
                      type="button"
                      onClick={unlinkCustomer}
                      className="bg-transparent border-0 p-0 cursor-pointer text-14 text-zinc-600 underline underline-offset-2 hover:text-zinc-900 shrink-0"
                    >
                      Unlink
                    </button>
                  )}
                </div>
              )}
              {/* ID-only linked state: the customer-record deep link seeds
                  form.customerId with no match object. The estimate IS linked
                  (lookup skips suggestions, save carries the id), so the
                  operator needs the same Unlink here (see canUnlink). */}
              {!existingCustomerMatch && form.customerId && canUnlink && (
                <div className="mb-2.5 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900 flex items-center gap-2">
                  <span className="flex-1 min-w-0">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-zinc-900 mr-1.5 align-middle" />
                    Linked customer:{" "}
                    <strong>{form.customerName || "from the customer record"}</strong>
                  </span>
                  <button data-ui-text-action
                    type="button"
                    onClick={unlinkCustomer}
                    className="bg-transparent border-0 p-0 cursor-pointer text-14 text-zinc-600 underline underline-offset-2 hover:text-zinc-900 shrink-0"
                  >
                    Unlink
                  </button>
                </div>
              )}
              {addressMatches.length > 0 &&
                addressMatchesFor === addressMatchKey(form.address, form.customerPhone, form.customerEmail) &&
                !existingCustomerMatch &&
                !form.customerId && (
                  <div className="mb-2.5 border-hairline border-zinc-300 rounded-xs overflow-hidden">
                    <div className="px-3 py-2 bg-zinc-50 border-b border-zinc-200 text-14 font-medium text-zinc-900">
                      This address matches{" "}
                      {addressMatches.length === 1
                        ? "an existing customer"
                        : `${addressMatches.length} existing customers`}
                    </div>
                    {addressMatches.map((c) => {
                      const name =
                        `${c.firstName || ""} ${c.lastName || ""}`.trim() ||
                        "(no name)";
                      return (
                        <div
                          key={c.id}
                          className="flex items-center gap-3 px-3 py-2 border-b-hairline border-zinc-200"
                        >
                          <div className="flex-1 min-w-0">
                            <div className="text-14 text-zinc-900 font-medium truncate">
                              {name}
                              {c.contactMatch === "phone" && (
                                <span className="font-normal text-zinc-500"> · phone matches</span>
                              )}
                              {c.contactMatch === "email" && (
                                <span className="font-normal text-zinc-500"> · email matches</span>
                              )}
                            </div>
                            <div className="text-14 text-ink-secondary truncate">
                              {[
                                // Street line incl. unit, so two units of one
                                // building are distinguishable before linking.
                                c.streetLine || (c.address ? c.address.split(",")[0].trim() : null),
                                c.phone,
                                c.email,
                                matchHasActivePlan(c) ? c.tier : null,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "no contact on file"}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => applyCustomerLink(c, { adoptAddress: false })}
                          >
                            Link
                          </Button>
                        </div>
                      );
                    })}
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 px-3 py-2 bg-zinc-50">
                      <span className="text-14 text-ink-secondary">
                        Or search above to link someone else.
                      </span>
                      <button data-ui-text-action
                        type="button"
                        onClick={() => setAddressMatches([])}
                        className="bg-transparent border-0 p-0 cursor-pointer text-14 text-zinc-900 underline underline-offset-2 shrink-0 self-start sm:self-auto"
                      >
                        Not this person — keep what I typed
                      </button>
                    </div>
                  </div>
                )}
              {openAddressNotice && (
                <div className="mb-2.5 px-3 py-2 bg-zinc-50 border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-zinc-900 mr-1.5 align-middle" />
                  <strong>Address still being confirmed</strong>
                  {" — "}
                  {openAddressNotice.reason}
                  {openAddressNotice.heard ? ` (heard as "${openAddressNotice.heard}")` : ""}
                  {". "}
                  {openAddressNotice.building ? `Unit needed for: ${openAddressNotice.building}. ` : ""}
                  {openAddressNotice.candidates.length > 0
                    ? `The caller more likely said: ${openAddressNotice.candidates.join("; ")}. `
                    : ""}
                  Callback pending in the Triage Inbox
                  {openAddressNotice.unitOnly ? " — this lookup may be the whole building, not the unit." : "."}
                </div>
              )}
              {/* Gated on the DATA, not on existingCustomerMatch — the
                  deep-link entry path links a customer without setting a
                  match object, and the panel must render there too. */}
              {customerSpend?.currentServices?.length > 0 && (
                  <div className="mb-2.5 border-hairline border-zinc-300 rounded-xs overflow-hidden">
                    <div className="px-3 py-2 border-b border-zinc-200 bg-zinc-50 text-14 font-medium text-zinc-900">
                      Currently pays per application
                      {customerSpend.currentTierLabel ? (
                        <span className="font-normal text-zinc-500">
                          {" "}
                          · {customerSpend.currentTierLabel}
                          {Number(customerSpend.currentDiscountPct) > 0
                            ? ` (${customerSpend.currentDiscountPct}% off)`
                            : ""}
                        </span>
                      ) : null}
                    </div>
                    {customerSpend.currentServices.map((service) => {
                      const perProperty = spendContractRows(service);
                      return (
                        <div
                          key={service.key}
                          className="px-3 py-2 border-b border-zinc-100 last:border-b-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="text-14 text-zinc-900">
                                {service.label}
                              </div>
                              <div className="text-14 text-zinc-500">
                                {[
                                  ...spendDetailParts(service),
                                  service.qualifiesForWaveGuard === false
                                    ? "not a tier service"
                                    : null,
                                  perProperty.length
                                    ? `${perProperty.length} properties`
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            </div>
                            {/* ml-auto keeps the amount right-aligned on
                                phones, where flex-wrap drops it onto its own
                                line and justify-between would otherwise
                                left-align it. */}
                            {perProperty.length ? null : (
                              <div className="text-right ml-auto">
                                <div className="text-16 text-zinc-900 tabular-nums">
                                  {service.currentPerVisit == null
                                    ? "Not available"
                                    : `$${Number(service.currentPerVisit).toFixed(2)}`}
                                </div>
                                <div className="text-14 text-zinc-500">
                                  per application
                                </div>
                              </div>
                            )}
                          </div>
                          {perProperty.map((contract, i) => (
                            <div
                              key={contract.serviceAddress || i}
                              className="flex flex-wrap items-baseline justify-between gap-2 mt-1.5 pl-3 border-l-hairline border-zinc-200"
                            >
                              <div className="text-14 text-zinc-500">
                                {[
                                  contract.serviceAddress || "Property not recorded",
                                  ...spendDetailParts(contract),
                                ].join(" · ")}
                              </div>
                              <div className="ml-auto text-14 text-zinc-900 tabular-nums">
                                {contract.perVisit == null
                                  ? "Not available"
                                  : `$${Number(contract.perVisit).toFixed(2)}`}
                                <span className="text-zinc-500">
                                  {" "}
                                  / application
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              {satelliteData &&
                (satelliteData.imageUrl || satelliteData.closeUrl) && (
                  <div className="mb-3">
                    {" "}
                    <div className="grid grid-cols-5 gap-1 mb-2">
                      {satelliteData.microCloseUrl && (
                        <div>
                          {" "}
                          <img
                            src={satelliteData.microCloseUrl}
                            alt="Micro close"
                            className="w-full rounded-xs border border-zinc-900 aspect-square object-cover"
                          />{" "}
                          <div className="text-14 text-zinc-900 text-center mt-0.5 font-medium">
                            Micro
                          </div>{" "}
                        </div>
                      )}
                      {satelliteData.ultraCloseUrl && (
                        <div>
                          {" "}
                          <img
                            src={satelliteData.ultraCloseUrl}
                            alt="Ultra close"
                            className="w-full rounded-xs border border-zinc-900 aspect-square object-cover"
                          />{" "}
                          <div className="text-14 text-zinc-900 text-center mt-0.5 font-medium">
                            Ultra
                          </div>{" "}
                        </div>
                      )}
                      {satelliteData.superCloseUrl && (
                        <div>
                          {" "}
                          <img
                            src={satelliteData.superCloseUrl}
                            alt="Super close"
                            className="w-full rounded-xs border-hairline border-zinc-300 aspect-square object-cover"
                          />{" "}
                          <div className="text-14 text-ink-tertiary text-center mt-0.5">
                            Detail
                          </div>{" "}
                        </div>
                      )}
                      <div>
                        {" "}
                        <img
                          src={satelliteData.closeUrl || satelliteData.imageUrl}
                          alt="Close view"
                          className="w-full rounded-xs border-hairline border-zinc-300 aspect-square object-cover"
                        />{" "}
                        <div className="text-14 text-ink-tertiary text-center mt-0.5">
                          Property
                        </div>{" "}
                      </div>
                      {satelliteData.wideUrl && (
                        <div>
                          {" "}
                          <img
                            src={satelliteData.wideUrl}
                            alt="Area view"
                            className="w-full rounded-xs border-hairline border-zinc-300 aspect-square object-cover"
                          />{" "}
                          <div className="text-14 text-ink-tertiary text-center mt-0.5">
                            Area
                          </div>{" "}
                        </div>
                      )}
                    </div>
                    {satelliteData.aiSources?.length > 0 && (
                      <div className="text-14 text-ink-secondary mb-1">
                        AI Analysis: {formatAiSources(satelliteData.aiSources)}{" "}
                        {satelliteData.aiSources.length > 1
                          ? "(multi-model)"
                          : ""}
                      </div>
                    )}
                    {satelliteData.aiWarnings?.length > 0 && (
                      <div className="text-14 text-alert-fg mb-1">
                        {satelliteData.aiWarnings.join(" ")}
                      </div>
                    )}
                    {satelliteData.fieldVerify?.length > 0 && (
                      <div className="text-14 text-alert-fg font-medium px-3 py-1.5 bg-alert-bg rounded-xs">
                        Field verify:{" "}
                        {satelliteData.fieldVerify
                          .map((f) =>
                            typeof f === "string"
                              ? f.replace(/_/g, " ")
                              : f.field || "",
                          )
                          .join(", ")}
                      </div>
                    )}
                    {satelliteData.notes && (
                      <div className="text-14 text-ink-tertiary mt-1 italic">
                        {satelliteData.notes}
                      </div>
                    )}
                  </div>
                )}
            </div>
            {/* Property Data */}
            <div>
              {" "}
              <PanelTitle>Property Data</PanelTitle>{" "}
              <Field label="Property Type" id="estimate-propertyType" className="mb-4">
                <SelectV2
                  k="propertyType"
                  options={[
                    { value: "Single Family", label: "Single Family ($0)" },
                    { value: "Townhome", label: "Townhome — End Unit (-$8)" },
                    {
                      value: "Townhome Interior",
                      label: "Townhome — Interior Unit (-$12)",
                    },
                    { value: "Duplex", label: "Duplex (-$10)" },
                    { value: "Condo", label: "Condo — Ground Floor (-$18)" },
                    {
                      value: "Condo Upper",
                      label: "Condo — Upper Floor (-$22)",
                    },
                    { value: "Commercial", label: "Commercial" },
                  ]}
                />
              </Field>{" "}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Commercial" id="estimate-isCommercial" className="mb-4">
                  <SelectV2
                    k="isCommercial"
                    options={[
                      { value: "NO", label: "No" },
                      { value: "YES", label: "Yes" },
                    ]}
                  />
                </Field>
                <Field label="Commercial Pricing" id="estimate-commercialPricingMode" className="mb-4">
                  <SelectV2
                    k="commercialPricingMode"
                    options={[
                      { value: "manual_quote", label: "Manual quote" },
                      { value: "small_commercial_pilot", label: "Small-commercial pilot" },
                    ]}
                  />
                </Field>
              </div>
              {(commercialDetected || form.commercialSubtype) && (
                <Field label="Commercial Subtype" id="estimate-commercialSubtype" className="mb-4">
                  <InputV2 k="commercialSubtype" placeholder="Optional" />
                </Field>
              )}
              {(commercialDetected || form.commercialRiskType) && (
                <Field label="Business type (cadence)" id="estimate-commercialRiskType" className="mb-4">
                  <SelectV2
                    k="commercialRiskType"
                    options={[
                      { value: "", label: "— Select business type —" },
                      { value: "office_low", label: "Office / low-traffic" },
                      { value: "retail_standard", label: "Retail / standard" },
                      { value: "hoa_common_area", label: "HOA / common area" },
                      { value: "warehouse_distribution", label: "Warehouse / distribution" },
                      { value: "restaurant_food", label: "Restaurant / food service" },
                      { value: "healthcare_childcare", label: "Healthcare / childcare" },
                      { value: "hotel_resort", label: "Hotel / resort" },
                      { value: "multifamily", label: "Multifamily" },
                    ]}
                  />
                </Field>
              )}
              {(commercialDetected || form.commercialPestCadence) && (
                <Field label="Pest cadence override" id="estimate-commercialPestCadence" className="mb-4">
                  <SelectV2
                    k="commercialPestCadence"
                    options={[
                      { value: "", label: "Program default (by business type)" },
                      { value: "quarterly", label: "Quarterly (4x/yr)" },
                      { value: "bimonthly", label: "Bi-monthly (6x/yr)" },
                      { value: "monthly", label: "Monthly (12x/yr)" },
                    ]}
                  />
                </Field>
              )}
              {(commercialDetected || form.commercialInteriorService) && (
                <Field label="Pest interior service" id="estimate-commercialInteriorService" className="mb-4">
                  <SelectV2
                    k="commercialInteriorService"
                    options={[
                      { value: "", label: "Included (default)" },
                      { value: "excluded", label: "Exterior-only (interior offered as add-on)" },
                    ]}
                  />
                </Field>
              )}
              {(commercialDetected || form.commercialLawnCadence) && form.svcLawn && (
                <Field label="Lawn cadence override" id="estimate-commercialLawnCadence" className="mb-4">
                  <SelectV2
                    k="commercialLawnCadence"
                    options={[
                      { value: "", label: "Program default (8 apps/yr)" },
                      { value: "4", label: "4 apps/yr (quarterly)" },
                      { value: "6", label: "6 apps/yr (every other month)" },
                      { value: "10", label: "10 apps/yr" },
                      { value: "12", label: "12 apps/yr (monthly)" },
                    ]}
                  />
                </Field>
              )}
              {commercialDetected && form.svcTs && (
                <Field label="Tree & Shrub density" id="estimate-treeShrubDensity" className="mb-4">
                  <SelectV2
                    k="treeShrubDensity"
                    options={[
                      { value: "", label: "Normal (default)" },
                      { value: "low", label: "Low / sparse (0.75×)" },
                      { value: "normal", label: "Normal (1.0×)" },
                      { value: "high", label: "High / dense (1.5×)" },
                      { value: "very_high", label: "Very high — manual quote" },
                    ]}
                  />
                </Field>
              )}
              {commercialDetected && form.svcMosquito && (
                <Field label="Mosquito pressure" id="estimate-mosquitoPressure" className="mb-4">
                  <SelectV2
                    k="mosquitoPressure"
                    options={[
                      { value: "", label: "Normal (default)" },
                      { value: "low", label: "Low (0.85×)" },
                      { value: "normal", label: "Normal (1.0×)" },
                      { value: "high", label: "High (1.35×)" },
                      { value: "severe", label: "Severe — manual quote" },
                    ]}
                  />
                </Field>
              )}
              {commercialDetected && (
                <div className="mb-3 px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs text-14 text-alert-fg">
                  {COMMERCIAL_WARNING_TEXT}
                  <div className="mt-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={saving || generating}
                      title="Generates and saves a draft estimate, then opens the line-item proposal builder"
                      onClick={openProposalBuilder}
                    >
                      {generating
                        ? "Generating…"
                        : saving
                          ? "Saving…"
                          : "Save draft & build commercial proposal"}
                    </Button>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {" "}
                <Field label="Home Sq Ft" id="estimate-homeSqFt" className="mb-4" help={commercialSuiteSizeNote(enrichedProfile)}>
                  <InputV2 k="homeSqFt" type="number" placeholder="2000" />
                </Field>{" "}
                <Field label="Stories" id="estimate-stories" className="mb-4" help={enrichedProfile?.storiesSource === "default" && (
                    <div className="mt-1 text-14 text-alert-fg">
                      Verify stories — no data source confirmed a floor count.
                      Defaulted to 1; a 2-story home priced here would
                      under-charge.
                    </div>
                  )}>
                  <InputV2 k="stories" type="number" min="1" max="4" />
                </Field>{" "}
              </div>{" "}
              <Field label="Lot Sq Ft" id="estimate-lotSqFt" className="mb-4">
                <InputV2 k="lotSqFt" type="number" placeholder="8000" />
              </Field>
              <div className="mb-4">
                <Field label="Units on parcel" id="estimate-unitCount" help={<>
                  Whole-parcel total. Corrects a wrong lookup count (e.g. a
                  single condo unit read as the whole building) when saved as
                  verified.
                </>}>
                  <InputV2 k="unitCount" type="number" min="1" max="2000" placeholder="1" />
                </Field>
                {unitCountSavable && (
                  <button data-ui-text-action
                    type="button"
                    onClick={saveVerifiedUnitCount}
                    disabled={unitSaveState === "saving" || unitSaveState === "saved"}
                    className="mt-1 text-14 underline text-zinc-900 disabled:no-underline disabled:text-zinc-500"
                  >
                    {unitSaveState === "saving"
                      ? "Saving verified count…"
                      : unitSaveState === "saved"
                        ? "Verified count saved — future lookups will use it"
                        : unitSaveState === "error"
                          ? "Save failed — tap to retry"
                          : "Save unit count as field-verified"}
                  </button>
                )}
              </div>
              {(form.svcTs || form.svcInjection) && (
                <>
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {" "}
                    {form.svcTs && (
                      <Field label="Bed Area (sq ft)" id="estimate-bedArea" className="mb-4">
                        <InputV2
                          k="bedArea"
                          type="number"
                          placeholder="Auto-estimate"
                        />
                      </Field>
                    )}{" "}
                    <Field label="Palms on property" id="estimate-palmCount" className="mb-4">
                      <InputV2 k="palmCount" type="number" placeholder="Manual override" />
                    </Field>{" "}
                  </div>{" "}
                  {form.svcTs && !commercialDetected && (
                    <Field label="Large palms (canopy over ~15 ft)" id="estimate-largePalmCount" className="mb-4">
                      <InputV2 k="largePalmCount" type="number" placeholder="None" />
                    </Field>
                  )}{" "}
                  {form.svcTs && (
                    <Field label="Tree Count" id="estimate-treeCount" className="mb-4">
                      <InputV2 k="treeCount" type="number" placeholder="Auto" />
                    </Field>
                  )}{" "}
                  {form.svcTs && !commercialDetected && (
                    <Field label="Shrub / hedge line (linear ft)" id="estimate-hedgeLinearFt" className="mb-4">
                      <InputV2 k="hedgeLinearFt" type="number" placeholder="Aerial estimate" />
                    </Field>
                  )}{" "}
                  {form.svcTs && !commercialDetected && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {/* Residential only: the commercial ornamental pricer
                          has a fixed cadence and no access term, so these
                          would be inert there. Tier names are application
                          counts (owner directive 2026-08-04) and the 9x
                          program is sellable here — the builder used to
                          hardcode standard (audit INP-004). Keys stay
                          light/standard/enhanced (light retained server-side
                          for the one grandfathered quarterly customer), but
                          4x — Light/Quarterly is dropped from this picker
                          (owner directive 2026-09-24: stop offering
                          quarterly tree & shrub care). A reopened estimate
                          that still carries tsTier=light displays 6x here
                          and the payload builder submits 6x to match. */}
                      <Field label="Program" id="estimate-tsTier" className="mb-4">
                        <SelectV2
                          k="tsTier"
                          options={[
                            { value: "standard", label: "6x applications/yr" },
                            { value: "enhanced", label: "9x applications/yr" },
                          ]}
                        />
                      </Field>
                      <Field label="Access" id="estimate-tsAccess" className="mb-4">
                        <SelectV2
                          k="tsAccess"
                          options={[
                            { value: "easy", label: "Easy" },
                            { value: "moderate", label: "Moderate (+8m)" },
                            { value: "difficult", label: "Difficult (+15m)" },
                          ]}
                        />
                      </Field>
                    </div>
                  )}{" "}
                </>
              )}
            </div>
            {/* Property Features */}
            <div>
              {" "}
              <PanelTitle>Property Features</PanelTitle>{" "}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {" "}
                <Field label="Pool" id="estimate-hasPool" className="mb-4">
                  <SelectV2
                    k="hasPool"
                    options={[
                      { value: "NO", label: "No" },
                      { value: "YES", label: "Yes" },
                    ]}
                  />
                </Field>{" "}
                <Field label="Pool Cage" id="estimate-hasPoolCage" className="mb-4">
                  <SelectV2
                    k="hasPoolCage"
                    options={[
                      { value: "NO", label: "No" },
                      { value: "YES", label: "Yes" },
                    ]}
                  />
                </Field>{" "}
              </div>
              {form.hasPoolCage === "YES" && (
                <Field label="Pool Cage Size" id="estimate-poolCageSize" className="mb-4">
                  <SelectV2
                    k="poolCageSize"
                    options={poolCageSizeOptions(cageTwoSizes, loadedCageSize)}
                  />
                </Field>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {" "}
                <Field label="Shrub Density" id="estimate-shrubDensity" className="mb-4">
                  <SelectV2
                    k="shrubDensity"
                    options={[
                      { value: "LIGHT", label: "Light" },
                      { value: "MODERATE", label: "Moderate" },
                      { value: "HEAVY", label: "Heavy" },
                    ]}
                  />
                </Field>{" "}
                {pickedServiceCanReadTreeDensity(form) && (
                  <Field label="Tree Density" id="estimate-treeDensity" className="mb-4">
                    <SelectV2
                      k="treeDensity"
                      options={[
                        { value: "LIGHT", label: "Light" },
                        { value: "MODERATE", label: "Moderate" },
                        { value: "HEAVY", label: "Heavy" },
                      ]}
                    />
                  </Field>
                )}{" "}
                <Field label="Complexity" id="estimate-landscapeComplexity" className="mb-4">
                  <SelectV2
                    k="landscapeComplexity"
                    options={[
                      { value: "SIMPLE", label: "Simple" },
                      { value: "MODERATE", label: "Moderate" },
                      { value: "COMPLEX", label: "Complex" },
                    ]}
                  />
                </Field>{" "}
              </div>{" "}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {" "}
                <Field label="Near Water" id="estimate-nearWater" className="mb-4">
                  <SelectV2
                    k="nearWater"
                    options={[
                      { value: "NO", label: "No" },
                      { value: "YES", label: "Yes" },
                    ]}
                  />
                </Field>{" "}
                <Field label="Urgency" id="estimate-urgency" className="mb-4">
                  <SelectV2
                    k="urgency"
                    options={[
                      { value: "ROUTINE", label: "Routine" },
                      { value: "SOON", label: "Soon (same/next day)" },
                      { value: "URGENT", label: "Urgent (within 12 hrs)" },
                    ]}
                  />
                </Field>{" "}
              </div>{" "}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {" "}
                <Field label="After Hours" id="estimate-isAfterHours" className="mb-4">
                  <SelectV2
                    k="isAfterHours"
                    options={[
                      { value: "NO", label: "No — business hours" },
                      {
                        value: "YES",
                        label: "Yes — evenings/weekends/holidays",
                      },
                    ]}
                  />
                </Field>{" "}
                <Field label="Recurring Customer" id="estimate-isRecurringCustomer" className="mb-4">
                  <SelectV2
                    k="isRecurringCustomer"
                    options={[
                      { value: "NO", label: "No — new customer" },
                      { value: "YES", label: "Yes — 15% off one-time" },
                    ]}
                  />
                </Field>{" "}
              </div>{" "}
            </div>
            </section>
            {/* Services */}
            <section tabIndex={-1} id="estimate-services" className="estimate-workflow-section" aria-label="Services">
              <h2 className="text-18 font-bold mb-4">Services</h2>
              {" "}
              <PanelTitle>Services to Quote</PanelTitle>{" "}
              <QuickTopPlansBar form={form} onToggle={toggle} />
              <SubGroupLabel>Recurring Programs</SubGroupLabel>{" "}
              <CheckboxV2 k="svcLawn" label="Lawn Care" />
              {form.svcLawn && commercialDetected && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200 text-14 text-zinc-600">
                  Commercial turf treatment is auto-priced (estimated — confirmed on site). Residential lawn pricing is suppressed.
                </div>
              )}
              {form.svcLawn && !commercialDetected && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Grass Type / Track" className="mb-0" id="estimate-grassType">
                      <SelectV2
                        k="grassType"
                        options={[
                          { value: "st_augustine", label: "St. Augustine" },
                          { value: "bermuda", label: "Bermuda" },
                          { value: "zoysia", label: "Zoysia" },
                          ...(bahiaOffered || form.grassType === "bahia" ? [{ value: "bahia", label: "Bahia" }] : []),
                        ]}
                      />
                    </Field>
                    <Field label="Applications / year" className="mb-0" id="estimate-lawnFreq">
                      {/* 4 — Quarterly retired for new sales (owner directive
                          2026-07-09); the engine hides the basic tier. 6 —
                          Bi-monthly likewise retired for new sales (owner
                          directive 2026-09-24); the engine hides the standard
                          tier (LAWN_TIERS.standard.hidden) the same way; a DB
                          re-enable shows it again via isLawnStandardSold. A
                          reopened estimate that still carries lawnFreq=4 or 6
                          shows no matching option here, same as basic did —
                          the retired-cadence requote gate handles it on send/
                          accept, not this dropdown. */}
                      <SelectV2
                        k="lawnFreq"
                        options={[
                          ...(lawnStandardSold ? [{ value: "6", label: "6 — Bi-monthly" }] : []),
                          { value: "9", label: "9 — Every 6 weeks" },
                          { value: "12", label: "12 — Monthly" },
                        ]}
                      />
                    </Field>
                  </div>{" "}
                  {/* Bermuda-in-St.-Augustine suppression add-on — dark behind
                      GATE_BERMUDA_SUPPRESSION. The control renders when the
                      server reports the gate on (subFeaturesAvailable) OR the
                      form already carries a saved selection — while gated off
                      the checkbox is the only way to UNCHECK a reopened saved
                      estimate (every regeneration/send 409s until it's
                      removed). The engine additionally fails closed, so a
                      stale client can never produce a silent unchanged price.
                      St. Augustine track only. */}
                  {(bermudaSuppressionAvailable || form.bermudaSuppression) && form.grassType === "st_augustine" && (
                    <div className="mt-3">
                      <CheckboxV2
                        k="bermudaSuppression"
                        label="Bermudagrass suppression add-on (baked into per-application price)"
                      />
                      {form.bermudaSuppression && !bermudaSuppressionAvailable && (
                        <div className="ml-7 mb-1 text-14 text-zinc-600">
                          This add-on is currently disabled (GATE_BERMUDA_SUPPRESSION) — uncheck it
                          to reprice, send, or accept this estimate without it.
                        </div>
                      )}
                      {form.bermudaSuppression && (
                        <div className="ml-7 mb-1 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200 text-14 text-zinc-600">
                          Recognition + Fusilade II tank mix under the FL 2(ee) — max 2 applications
                          per growing season, spring only. Verify before quoting: cultivar
                          (ProVista/Captiva excluded; Seville do-not-treat; CitraBlue or unknown
                          cultivar needs a test area first), lawn is not already mostly bermuda
                          (recommend renovation instead), turf unstressed. Torpedograss is
                          suppression-only — never sell as removal. Pricing is plan-spread by
                          design (owner ruling): the adder raises every application, annualizing
                          a program that includes up to 2 suppression treatments each spring
                          plus the follow-up inspection.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {(hasTurfPricedSelection
                // An unobservable-imagery profile gates mosquito on the same
                // confirmed outdoor area (server needsTurfManualConfirmation),
                // so the control must be reachable on a mosquito-only estimate.
                || (turfUnobservable && (!!form.svcMosquito || !!form.svcOnetimeMosquito))) && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <div className="text-14 font-medium text-zinc-900">
                      Treatable Lawn Area
                    </div>
                    <Badge variant="neutral" className="text-14 u-nums">
                      {aiTurfSqFt > 0 ? `AI ${formatSqFt(aiTurfSqFt)}` : lotEstimateTurfSqFt > 0 ? `Lot est. ${formatSqFt(lotEstimateTurfSqFt)}` : "AI 0 sf"}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
                    <Field label="Confirmed Sq Ft" className="mb-0">
                      <Input
                        type="number"
                        min="0"
                        step="250"
                        value={form.measuredTurfSf || ""}
                        onChange={(e) => set("measuredTurfSf", e.target.value)}
                        placeholder={effectiveTurfSqFt > 0 ? String(effectiveTurfSqFt) : "Measured turf"}

                      />
                    </Field>
                    {confirmedTurfSqFt !== null && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-10 px-3 text-14"
                        onClick={() => set("measuredTurfSf", "")}
                      >
                        Clear
                      </Button>
                    )}
                  </div>
                  <input aria-label="Treatable lawn area"
                    type="range"
                    min="0"
                    max={turfSliderMax}
                    step="250"
                    value={effectiveTurfSqFt}
                    onChange={(e) => set("measuredTurfSf", e.target.value)}
                    className="mt-3 w-full min-h-11 accent-zinc-900 u-focus-ring"
                  />
                  <div className="mt-1 flex items-center justify-between text-14 text-ink-secondary">
                    <span>0 sf</span>
                    <span className="font-medium text-zinc-900 u-nums">
                      {turfDisplaySource}:{" "}
                      {formatSqFt(effectiveTurfSqFt)}
                    </span>
                    <span>{turfSliderMax.toLocaleString()} sf</span>
                  </div>
                  {enrichedProfile?.turfObservation === "unobservable" &&
                    confirmedTurfSqFt === null && (
                      <div className="mt-2 text-14 text-amber-700">
                        Low confidence — satellite imagery appears to predate
                        construction, so this lot-based estimate is unverified.
                        Confirm sq ft before pricing.
                      </div>
                    )}
                  {needsTurfConfirmation && (
                    <div className="mt-3 px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs text-14 text-alert-fg">
                      AI turf is over 20,000 sf. Confirm treatable lawn area
                      before generating lawn pricing.
                    </div>
                  )}
                  {!needsTurfConfirmation && showTurfReview && (
                    <div className="mt-3 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                      Review turf estimate: {turfReviewReasons.join(", ")}.
                    </div>
                  )}
                  {confirmedTurfSqFt !== null && confirmedTurfSqFt > 20000 && (
                    <div className="mt-3 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                      Confirmed turf is over 20,000 sf and will be marked for
                      custom quote review.
                    </div>
                  )}
                </div>
              )}
              <CheckboxV2 k="svcPest" label="Pest Control" />
              {form.svcPest && commercialDetected && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200 text-14 text-zinc-600">
                  Commercial pest is auto-priced (estimated — confirmed on site). Residential pest pricing is suppressed.
                </div>
              )}
              {form.svcPest && !commercialDetected && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {" "}
                    <Field label="Frequency" id="estimate-pestFreq" className="mb-4">
                      <SelectV2
                        k="pestFreq"
                        options={[
                          { value: "4", label: "Quarterly (4x/yr)" },
                          { value: "6", label: "Bi-Monthly (6x/yr)" },
                          { value: "12", label: "Monthly (12x/yr)" },
                        ]}
                      />
                    </Field>{" "}
                    <Field label="Roach Activity" id="estimate-roachModifier" className="mb-4">
                      <SelectV2
                        k="roachModifier"
                        options={[
                          { value: "NONE", label: "None" },
                          {
                            value: "REGULAR",
                            label: "Native / Palmetto / American roaches",
                          },
                          {
                            value: "GERMAN",
                            label: "German roaches",
                          },
                        ]}
                      />
                    </Field>{" "}
                  </div>{" "}
                  {form.roachModifier && form.roachModifier !== "NONE" && (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
                        <Field label="One-Time Fee Override ($)" id="estimate-roachFeeOverride" className="mb-4">
                          <InputV2
                            k="roachFeeOverride"
                            type="number"
                            placeholder="Engine price"
                          />
                        </Field>
                      </div>
                      <RoachOverrideAppliedNote
                        estimate={estimate}
                        variant="recurring"
                      />
                    </>
                  )}
                  <div className="text-14 text-ink-secondary mt-2">
                    Adds a one-time Cockroach Treatment line to recurring pest. This is not a recurring per-visit multiplier.
                    {form.roachModifier && form.roachModifier !== "NONE"
                      ? " Leave the override blank to use the engine's footprint-bracket price."
                      : ""}
                  </div>
                </div>
              )}
              <CheckboxV2 k="svcTs" label="Tree & Shrub" />{" "}
              <CheckboxV2 k="svcInjection" label="Palm Injection Service" />{" "}
              {form.svcInjection && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Treatment Type" id="estimate-palmTreatmentType" className="mb-4">
                      <SelectV2
                        k="palmTreatmentType"
                        options={palmTreatmentOptions(effectivePalmPricingV2, loadedLegacyPalmNutrition)}
                      />
                    </Field>
                    <Field label="Palms to treat" id="estimate-palmTreatmentCount" className="mb-4">
                      <InputV2 k="palmTreatmentCount" type="number" placeholder={form.palmCount || "Required"} />
                    </Field>
                  </div>
                  {form.palmTreatmentType === "insecticide" && (
                    <>
                      <Field label="Palm size for this treatment" id="estimate-palmSize" className="mb-4">
                        <SelectV2 k="palmSize" options={PALM_SIZE_OPTIONS} />
                      </Field>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                        <CheckboxV2 k="palmHighDose" label="High dose" />
                        <CheckboxV2 k="palmLargeDiameter" label="Large diameter" />
                        <CheckboxV2 k="palmNonstandardProduct" label="Nonstandard product" />
                      </div>
                    </>
                  )}
                  {form.palmTreatmentType === "nutrition" && (
                    <Field label="Applications per year" id="estimate-palmAppsPerYear" className="mb-4">
                      <SelectV2
                        k="palmAppsPerYear"
                        options={[
                          { value: "1", label: "1" },
                          { value: "2", label: "2" },
                        ]}
                      />
                    </Field>
                  )}
                  {form.palmTreatmentType === "fungal" && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Field label="Selected product" id="estimate-palmSelectedProduct" className="mb-4">
                        <SelectV2
                          k="palmSelectedProduct"
                          options={[
                            { value: "PHOSPHO-Jet", label: "PHOSPHO-Jet" },
                            { value: "Propizol", label: "Propizol" },
                          ]}
                        />
                      </Field>
                      <Field label="Interval months" id="estimate-palmIntervalMonths" className="mb-4">
                        <InputV2 k="palmIntervalMonths" type="number" placeholder="4" />
                      </Field>
                      <CheckboxV2 k="palmDiagnosisConfirmed" label="Diagnosis confirmed" />
                    </div>
                  )}
                  {form.palmTreatmentType === "lethalBronzing" && (
                    <LethalBronzingFields
                      palmPricingV2Available={effectivePalmPricingV2}
                      palmLabTestMode={form.palmLabTestMode}
                    />
                  )}
                  {form.palmTreatmentType === "treeAge" && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Field label="DBH inches" id="estimate-palmDbhInches" className="mb-4">
                        <InputV2 k="palmDbhInches" type="number" placeholder="12" />
                      </Field>
                      <Field label="Product" id="estimate-palmProduct" className="mb-4">
                        <SelectV2
                          k="palmProduct"
                          options={[
                            { value: "Tree-Age G-4", label: "Tree-Age G-4" },
                            { value: "Tree-Age R10", label: "Tree-Age R10" },
                          ]}
                        />
                      </Field>
                      {form.palmProduct === "Tree-Age R10" && (
                        <CheckboxV2 k="palmLicensedApplicator" label="Licensed applicator" />
                      )}
                    </div>
                  )}
                  <Field label="Custom $/palm" id="estimate-palmCustomPricePerPalm" className="mb-4">
                    <InputV2 k="palmCustomPricePerPalm" type="number" placeholder="Optional" />
                  </Field>
                  {palmMeasurementWarning && (
                    <div className="px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs text-14 text-alert-fg">
                      {palmMeasurementWarning}
                    </div>
                  )}
                </div>
              )}
              <CheckboxV2 k="svcMosquito" label="Mosquito Control" />
              {(form.svcMosquito || form.svcOnetimeMosquito) && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="text-14 font-medium text-zinc-900 mb-2">
                    Mosquito estimate
                  </div>{" "}
                  <div
                    className="grid grid-cols-1 sm:grid-cols-3 gap-3"
                  >
                    {form.svcMosquito && (
                      <Field label="Program" id="estimate-mosquitoProgram" className="mb-4">
                        <SelectV2
                          k="mosquitoProgram"
                          options={[
                            {
                              value: "monthly12",
                              label: "Monthly Program (12 visits)",
                            },
                            {
                              value: "seasonal9",
                              label: "Seasonal Program (9 visits)",
                            },
                          ]}
                        />
                      </Field>
                    )}
                    {form.svcOnetimeMosquito && (
                      <>
                        <Field label="Mosquito Stations" id="estimate-mosquitoStationCount" className="mb-4">
                          <InputV2
                            k="mosquitoStationCount"
                            type="number"
                            min="0"
                            placeholder="0"
                          />
                        </Field>{" "}
                        <Field label="Bti Dunk Tablets" id="estimate-mosquitoDunkCount" className="mb-4">
                          <InputV2
                            k="mosquitoDunkCount"
                            type="number"
                            min="0"
                            placeholder="0"
                          />
                        </Field>{" "}
                      </>
                    )}
                  </div>
                  {form.svcMosquito && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3 text-14 text-ink-secondary">
                      {" "}
                      <div className="bg-white border-hairline border-zinc-200 rounded-xs p-3">
                        {" "}
                        <div className="text-14 font-medium text-zinc-900 mb-1">
                          Seasonal Program
                        </div>
                        9 monthly applications during mosquito season (February–October).
                      </div>{" "}
                      <div className="bg-white border-hairline border-zinc-200 rounded-xs p-3">
                        {" "}
                        <div className="text-14 font-medium text-zinc-900 mb-1">
                          Monthly Program
                        </div>
                        12 applications year-round. Recommended for heavy tree
                        cover, water adjacency, and higher mosquito pressure.
                      </div>{" "}
                    </div>
                  )}
                  {(form.svcMosquito || form.svcOnetimeMosquito) && (
                    <div className="mt-3 bg-white border-hairline border-zinc-200 rounded-xs p-3">
                      {" "}
                      <div className="flex items-center justify-between gap-3 mb-2">
                        {" "}
                        <div className="text-14 font-medium text-zinc-900">
                          Mosquito Protocol
                        </div>{" "}
                        <Badge variant="neutral" className="text-14">
                          Estimate reference
                        </Badge>{" "}
                      </div>{" "}
                      <div className="grid gap-2">
                        {MOSQUITO_PROTOCOL_STEPS.map((step, index) => (
                          <div
                            key={step}
                            className="flex gap-2 text-14 leading-snug text-ink-secondary"
                          >
                            {" "}
                            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-zinc-300 text-14 font-medium text-zinc-700">
                              {index + 1}
                            </span>{" "}
                            <span>{step}</span>{" "}
                          </div>
                        ))}
                      </div>{" "}
                    </div>
                  )}
                  {mosquitoRecommendations.length > 0 && (
                    <div className="mt-3 bg-zinc-50 border-hairline border-zinc-300 rounded-xs p-3">
                      {" "}
                      <div className="text-14 font-medium text-zinc-900 mb-2">
                        Field Recommendations
                      </div>{" "}
                      <div className="grid gap-2">
                        {mosquitoRecommendations.map((recommendation) => (
                          <div
                            key={recommendation.key}
                            className="flex items-start justify-between gap-3 rounded-xs bg-white border-hairline border-zinc-200 p-2.5"
                          >
                            {" "}
                            <div>
                              {" "}
                              <div className="text-14 font-medium text-zinc-900">
                                {recommendation.label}
                              </div>{" "}
                              <div className="text-14 text-ink-secondary leading-snug">
                                {recommendation.detail}
                              </div>{" "}
                            </div>{" "}
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              className="h-7 shrink-0 px-2 text-14"
                              onClick={() =>
                                applyMosquitoRecommendation(recommendation)
                              }
                            >
                              Apply
                            </Button>{" "}
                          </div>
                        ))}
                      </div>{" "}
                    </div>
                  )}
                </div>
              )}
              {/* Hidden until the gate read says yes, except for an estimate that already carries
                  the system: that one keeps its toggle (and its inputs) so the operator sees it and
                  removes it on purpose; regenerating with it on is refused by the server. */}
              {(mistingAvailability.available || form.svcMisting) && (
                <>
                  <CheckboxV2 k="svcMisting" label="Mosquito Misting System" />
                  {form.svcMisting && !mistingAvailability.available && (
                    <div data-testid="misting-unavailable" role="status" className="ml-7 mb-2 text-13 text-amber-800">
                      The mosquito misting system is not enabled on this server. Untick it to drop it from this estimate; regenerating with it on will be refused.
                    </div>
                  )}
                  {form.svcMisting && (
                    <div data-testid="misting-inputs" className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Field label="System" id="estimate-mistingTier" className="mb-4">
                          <SelectV2
                            k="mistingTier"
                            options={[
                              { value: "", label: defaultMistingLabel(mistingAvailability.tiers, mistingAvailability.limits.defaultTier) },
                              ...mistingAvailability.tiers.map((t) => ({ value: t.key, label: t.label })),
                            ]}
                          />
                        </Field>
                        <Field label="Refill solution" id="estimate-mistingSolution" className="mb-4">
                          <SelectV2
                            k="mistingSolution"
                            options={[
                              { value: "", label: defaultMistingLabel(mistingAvailability.solutions, mistingAvailability.limits.defaultSolution) },
                              ...mistingAvailability.solutions.map((x) => ({ value: x.key, label: x.label })),
                            ]}
                          />
                        </Field>
                        <MistingNozzlesCell withDesigner={mistingAvailability.layoutDesigner === true} onDesign={() => setMistingDesignerOpen(true)}>
                        <Field
                          label="Nozzles"
                          id="estimate-mistingNozzles"
                          help={`Whole number, ${mistingAvailability.limits.minNozzles}-${mistingAvailability.limits.maxNozzles}. Blank uses the included count.`}
                          className="mb-4"
                        >
                          <InputV2 k="mistingNozzles" type="number" inputMode="numeric" min={String(mistingAvailability.limits.minNozzles ?? "")} step="1" />
                        </Field>
                        </MistingNozzlesCell>
                        <Field
                          label="Risers"
                          id="estimate-mistingRisers"
                          help={`Whole number, 0-${mistingAvailability.limits.maxRisers}. Blank is none.`}
                          className="mb-4"
                        >
                          <InputV2 k="mistingRisers" type="number" inputMode="numeric" min="0" step="1" />
                        </Field>
                        <Field
                          label="Refills per year"
                          id="estimate-mistingRefillsPerYear"
                          help={`Whole number, up to ${mistingAvailability.limits.maxRefillsPerYear}. Billed per refill application, not in the monthly plan.`}
                          className="mb-4"
                        >
                          <InputV2 k="mistingRefillsPerYear" type="number" inputMode="numeric" min="0" step="1" />
                        </Field>
                      </div>
                    </div>
                  )}
                  {mistingDesignerOpen && mistingAvailability.layoutDesigner === true && form.svcMisting && (
                    <MistingLayoutDesigner
                      address={form.address}
                      lat={(pickedPlaceRef.current?.address === form.address ? pickedPlaceRef.current : satelliteData)?.lat}
                      lng={(pickedPlaceRef.current?.address === form.address ? pickedPlaceRef.current : satelliteData)?.lng}
                      limits={mistingAvailability.limits}
                      estimateId={savedId || editMode?.id || null}
                      onUseCounts={(count, extra) => {
                        set("mistingNozzles", String(count));
                        // Risers only when the designer placed some, so a typed count is not wiped by a layout with none.
                        if (Number(extra?.risers) > 0) set("mistingRisers", String(extra.risers));
                      }}
                      onClose={() => setMistingDesignerOpen(false)}
                    />
                  )}
                </>
              )}
              <CheckboxV2 k="svcTermiteBait" label="Termite Bait Stations" />{" "}
              <CheckboxV2 k="svcRodentBait" label="Rodent Bait Station" />
              {livePreview.recurringCount > 0 && (
                <div className="mt-3 mb-1.5 px-3 py-2 rounded-xs bg-zinc-50 border-hairline border-zinc-300 text-14 text-zinc-900">
                  {livePreview.recurringCount} service
                  {livePreview.recurringCount > 1 ? "s" : ""} selected →{" "}
                  <strong>{livePreview.tier.name}</strong>
                  {livePreview.tier.discount > 0
                    ? ` (${Math.round(livePreview.tier.discount * 100)}% bundle discount)`
                    : " (no bundle discount yet)"}
                </div>
              )}
              {livePreview.commercialManualQuoteCount > 0 && (
                <div className="mt-3 mb-1.5 px-3 py-2 rounded-xs bg-alert-bg border-hairline border-alert-fg text-14 text-alert-fg">
                  {livePreview.commercialManualQuoteCount} commercial selection
                  {livePreview.commercialManualQuoteCount > 1 ? "s" : ""} (mosquito / termite) set to manual quote.
                </div>
              )}
              <SubGroupLabel>One-Time Services</SubGroupLabel>{" "}
              <SubGroupLabel className="mt-3">Lawn</SubGroupLabel>{" "}
              <CheckboxV2 k="svcOnetimeLawn" label="One-Time Lawn Care Service" />
              {form.svcOnetimeLawn && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <Field label="Type" className="mb-0" id="estimate-otLawnType">
                    <SelectV2
                      k="otLawnType"
                      options={[
                        { value: "FERT", label: "Fertilization (base)" },
                        { value: "WEED", label: "Weed Control (+15%)" },
                        { value: "PEST", label: "Lawn Pest (+30%)" },
                        { value: "FUNGICIDE", label: "Fungicide (+45%)" },
                      ]}
                    />
                  </Field>{" "}
                </div>
              )}
              <details
                className="my-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50/60 px-3 py-2"
                open={form.svcPlugging || form.svcTopdress || form.svcDethatch ? true : undefined}
              >
                <summary className="cursor-pointer text-14 font-medium text-zinc-700 select-none">
                  Lawn Renovation (Plugging, Top Dressing, Dethatching)
                </summary>
                <div className="mt-2">
              <CheckboxV2 k="svcPlugging" label="Lawn Plugging Service" />
              {form.svcPlugging && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {" "}
                    <Field label="Area to plug (sq ft)" id="estimate-plugArea" className="mb-4" required error={plugAreaWarning}>
                      <InputV2
                        k="plugArea"
                        type="number"
                        min={1}
                        placeholder="e.g. 400"
                      />
                    </Field>{" "}
                    <Field label="Spacing" id="estimate-plugSpacing" className="mb-4">
                      <SelectV2
                        k="plugSpacing"
                        options={pluggingSpacingOptions(turfPricingV2Available, form.plugSpacing)}
                      />
                    </Field>{" "}
                  </div>{" "}
                </div>
              )}
              <CheckboxV2 k="svcTopdress" label="Lawn Top Dressing Service" />{" "}
              {form.svcTopdress && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <Field label="Area (sq ft)" id="estimate-topDressArea" className="mb-4">
                    <InputV2
                      k="topDressArea"
                      type="number"
                      placeholder="Blank = est. lawn"
                    />
                  </Field>{" "}
                  <div className="mt-1 text-14 text-zinc-500">
                    Optional — enter sq ft for just the front or back yard.
                    Leave blank to auto-estimate from the property's lawn area.
                  </div>{" "}
                </div>
              )}
              <CheckboxV2
                k="svcDethatch"
                label={
                  isDethatchingStAugustine
                    ? "Dethatching - manager approval required for St. Augustine / Floratam"
                    : "Dethatching"
                }
              />{" "}
              {form.svcDethatch && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Lawn Sq Ft Used" className="mb-4">
                      <Input
                        type="text"
                        readOnly
                        value={`${Math.round(effectiveTurfSqFt || 0).toLocaleString()} sf`}

                      />
                    </Field>
                    <Field label="Grass Type / Track" id="estimate-grassType" className="mb-4">
                      <SelectV2
                        k="grassType"
                        options={[...GRASS_CHOICES, { value: "unknown", label: "Unknown - review" }]}
                      />
                    </Field>
                    <Field label="Cleanup Level" id="estimate-dethatchingCleanupLevel" className="mb-4">
                      <SelectV2
                        k="dethatchingCleanupLevel"
                        options={[
                          { value: "none", label: "No debris removal" },
                          { value: "light", label: "Light cleanup" },
                          { value: "moderate", label: "Moderate cleanup" },
                          { value: "heavy", label: "Heavy cleanup / bagging" },
                        ]}
                      />
                    </Field>
                    <Field label="Access" id="estimate-dethatchingAccess" className="mb-4">
                      <SelectV2
                        k="dethatchingAccess"
                        options={[
                          { value: "easy", label: "Easy" },
                          { value: "moderate", label: "Moderate" },
                          { value: "difficult", label: "Difficult - review" },
                        ]}
                      />
                    </Field>
                  </div>
                  <CheckboxV2 k="dethatchingDebrisRemovalIncluded" label="Debris removal included" />
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <Field label="Thatch Probe #1" id="estimate-thatchProbe1Inches" className="mb-4">
                      <InputV2 k="thatchProbe1Inches" type="number" min="0" placeholder="inches" />
                    </Field>
                    <Field label="Thatch Probe #2" id="estimate-thatchProbe2Inches" className="mb-4">
                      <InputV2 k="thatchProbe2Inches" type="number" min="0" placeholder="inches" />
                    </Field>
                    <Field label="Thatch Probe #3" id="estimate-thatchProbe3Inches" className="mb-4">
                      <InputV2 k="thatchProbe3Inches" type="number" min="0" placeholder="inches" />
                    </Field>
                  </div>
                  {form.dethatchingCleanupLevel === "none" && !form.dethatchingDebrisRemovalIncluded && (
                    <div className="mt-2 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                      Base price does not include bagging or debris hauling.
                    </div>
                  )}
                  {(form.dethatchingCleanupLevel === "moderate" || form.dethatchingCleanupLevel === "heavy" || form.dethatchingDebrisRemovalIncluded) && (
                    <div className="mt-2 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                      Cleanup/debris removal included.
                    </div>
                  )}
                  {isDethatchingStAugustine && (
                    <div className="mt-3 px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs text-14 text-alert-fg">
                      Manager approval required. Dethatching St. Augustine / Floratam can damage stolons.
                    </div>
                  )}
                  {isDethatchingStAugustine && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                      <Field label="Manager Approval Reason" id="estimate-dethatchingManagerApprovalReason" className="mb-4">
                        <SelectV2
                          k="dethatchingManagerApprovalReason"
                          options={[
                            { value: "", label: "Select reason" },
                            { value: "verified_thatch_probe", label: "Verified thatch probe" },
                            { value: "customer_requested_after_warning", label: "Customer requested after warning" },
                            { value: "bermuda_or_zoysia_confirmed", label: "Bermuda/Zoysia confirmed" },
                            { value: "manager_override", label: "Manager override" },
                          ]}
                        />
                      </Field>
                      <div className="pt-7">
                        <CheckboxV2 k="dethatchingManagerApproved" label="Manager approval confirmed" />
                      </div>
                    </div>
                  )}
                </div>
              )}
                </div>
              </details>
              <AreaAddOnsGroup
                catalog={areaAddOnCatalog}
                value={form.areaAddOns}
                onChange={(next) => set("areaAddOns", next)}
                visit={form.areaAddOnVisit}
                onVisitChange={(next) => set("areaAddOnVisit", next)}
                knownAreas={areaAddOnKnownAreas}
                grassChoices={GRASS_CHOICES}
                pickedGrass={pickedGrassForAddOns}
                oneTimeHostSelected={livePreview.hasOneTimeHost}
              />
              <SubGroupLabel className="mt-3">Termite</SubGroupLabel>{" "}
              <CheckboxV2 k="svcWdo" label="WDO Inspection Service" />{" "}
              <CheckboxV2 k="svcTrenching" label="Termite Trenching Service" />{" "}
              <CheckboxV2 k="svcBoracare" label="Bora-Care Wood Treatment Service" />
              <CheckboxV2 k="svcPreslab" label="Slab Pre-Treat Termite Service" />
              {hasAnyTermiteSelection && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="text-14 font-medium text-zinc-900 mb-2">
                    Termite Measurements
                  </div>
                  <div className="text-14 text-ink-secondary mb-3">
                    Manual/admin-entered values override property lookup.
                  </div>
                  {termiteMeasurementWarnings.length > 0 && (
                    <div className="mb-3 px-3 py-2 bg-alert-bg border-hairline border-alert-fg rounded-xs text-14 text-alert-fg">
                      {termiteMeasurementWarnings.join(" ")}
                    </div>
                  )}
                  {form.svcTermiteBait && (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Field label="Footprint Sq Ft" id="estimate-termiteFootprintSqFt" className="mb-4">
                          <InputV2
                            k="termiteFootprintSqFt"
                            type="number"
                            placeholder="Admin-entered"
                          />
                        </Field>
                        <Field label="Perimeter LF Override" id="estimate-termitePerimeterLF" className="mb-4">
                          <InputV2
                            k="termitePerimeterLF"
                            type="number"
                            placeholder="Optional"
                          />
                        </Field>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <Field label="Layout" id="estimate-termiteBaitComplexity" className="mb-4">
                          <SelectV2
                            k="termiteBaitComplexity"
                            options={[
                              { value: "", label: "Auto from property" },
                              { value: "standard", label: "Standard" },
                              { value: "moderate", label: "Moderate" },
                              { value: "complex", label: "Complex" },
                            ]}
                          />
                        </Field>
                        <TermiteResidentialControls form={form} termiteRentalAvailable={termiteRentalAvailable} />
                      </div>
                      {/* Scope-split is commercial-only — the residential termite
                          pricer ignores termiteScope, so hide it there to avoid a
                          "Bond — manual quote" label that still auto-prices. */}
                      {isCommercialEstimateInput(form) && (
                        <Field label="Scope (liability)" id="estimate-termiteScope" className="mb-4">
                          <SelectV2
                            k="termiteScope"
                            options={[
                              { value: "inspection_only", label: "Inspection only" },
                              { value: "monitoring_only", label: "Monitoring only" },
                              { value: "bait_monitoring_no_warranty", label: "Bait monitoring (no warranty)" },
                              { value: "bond_manual", label: "Bond — manual quote" },
                              { value: "warranty_manual", label: "Warranty — manual quote" },
                              { value: "initial_install_manual", label: "Initial install — manual quote" },
                            ]}
                          />
                        </Field>
                      )}
                    </>
                  )}
                  {form.svcTrenching && (
                    <>
                      <Field label="Trenching Product" id="estimate-trenchingProductKey" className="mb-4">
                        <SelectV2
                          k="trenchingProductKey"
                          options={termiticideProductOptions("trenching", form.trenchingProductKey)}
                        />
                      </Field>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <Field label="Application Rate" id="estimate-trenchingApplicationRate" className="mb-4">
                          <SelectV2
                            k="trenchingApplicationRate"
                            options={[
                              { value: "standard", label: "Standard 0.06%" },
                              { value: "high", label: "High/problem-soil rate (+12%)" },
                            ]}
                          />
                        </Field>
                        <Field label="Trench Depth" id="estimate-trenchingDepthFt" className="mb-4">
                          <SelectV2
                            k="trenchingDepthFt"
                            options={[
                              { value: "0.5", label: "0.5 ft / 6 in (standard)" },
                              { value: "1", label: "1.0 ft / 12 in (+15%)" },
                              { value: "1.5", label: "1.5 ft / 18 in (+30%)" },
                            ]}
                          />
                        </Field>
                        <Field label="Warranty" id="estimate-trenchingWarrantyTier" className="mb-4">
                          <SelectV2
                            k="trenchingWarrantyTier"
                            options={[
                              { value: "none", label: "None" },
                              ...Object.entries(TRENCHING_WARRANTY_LABELS).map(([value, label]) => ({ value, label })),
                            ]}
                          />
                        </Field>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Field label="Perimeter LF" id="estimate-trenchingPerimeterLF" className="mb-4">
                          <InputV2
                            k="trenchingPerimeterLF"
                            type="number"
                            placeholder="Measured LF"
                          />
                        </Field>
                        <Field label="Concrete / Slab LF" id="estimate-trenchingConcreteLF" className="mb-4">
                          <InputV2
                            k="trenchingConcreteLF"
                            type="number"
                            placeholder="Optional"
                          />
                        </Field>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Field label="Dirt Trench LF" id="estimate-trenchingDirtLF" className="mb-4">
                          <InputV2
                            k="trenchingDirtLF"
                            type="number"
                            placeholder="Optional"
                          />
                        </Field>
                        <Field label="Concrete %" id="estimate-trenchingConcretePct" className="mb-4">
                          <InputV2
                            k="trenchingConcretePct"
                            type="number"
                            placeholder="0.40 or 40"
                          />
                        </Field>
                      </div>
                      {isUnitScopedForm(form) ? (
                        // A unit's area is interior floor space — there is no
                        // footprint to estimate a perimeter from (codex r5 P2).
                        <div className="text-14 text-zinc-600 leading-snug mb-1">
                          One unit in a building: enter the measured perimeter LF.
                        </div>
                      ) : (
                        <CheckboxV2
                          k="trenchingEstimateFromFootprint"
                          label="Estimate trenching perimeter from footprint"
                        />
                      )}
                      {/* The box confirms the label rate and trench depth, never a volume: the server alone knows whether its
                          configured dilution reduces the volume, so its line names the label's conditions and stays in review
                          (pre-push audit at the second push). */}
                      <CheckboxV2
                        k="trenchingLabelConfirmed"
                        label="Label rate and trench depth confirmed"
                      />
                      <div className="text-14 text-zinc-600 leading-snug mb-1">
                        {(TRENCHING_PRODUCT_META[form.trenchingProductKey] || TRENCHING_PRODUCT_META.taurus_sc).warning}
                        {normalizeTrenchingRate(form.trenchingApplicationRate) === "high" ? " High rate requires label confirmation." : ""}
                      </div>
                      <div className="text-14 text-zinc-500 leading-snug">
                        Admin config: {(TRENCHING_PRODUCT_META[form.trenchingProductKey] || TRENCHING_PRODUCT_META.taurus_sc).config}
                      </div>
                    </>
                  )}
                  {form.svcBoracare && (
                    <>
                      {estimatorNewServicesV1Available && (
                        <div className="mb-3">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              estimateVersionRef.current += 1;
                              setEstimate(null);
                              setSavedId(null);
                              setSavedViewUrl(null);
                              setForm((f) => ({
                                ...f,
                                boracareSqft: "",
                                _boracareSqftAuto: false,
                                boracareSurfaceLinearFt: String(f.boracareSurfaceLinearFt || "").trim() || String(f.termitePerimeterLF || "").trim(),
                                boracareSurfaceHeightFt: "2",
                                boracareTreatmentType: "curative",
                              }));
                            }}
                          >
                            Apply New Construction 2-ft Band Preset
                          </Button>
                        </div>
                      )}
                      {boraCareAtticV2Available && (
                        <>
                          <Field label="Treatment Type" id="estimate-boracareTreatmentType" className="mb-4">
                            <SelectV2
                              k="boracareTreatmentType"
                              options={[
                                { value: "curative", label: "Curative Spray" },
                                { value: "preventative", label: "Preventative Spray" },
                              ]}
                            />
                          </Field>
                          {(String(form.boracareSqft || "").trim() !== "" || String(form.boracareSurfaceLinearFt || "").trim() === "") && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <Field label="Attic Peak Height" id="estimate-boracareAtticHeight" className="mb-4">
                                <SelectV2
                                  k="boracareAtticHeight"
                                  options={[
                                    { value: "standard", label: "6 ft or shorter" },
                                    { value: "tall", label: "Taller than 6 ft" },
                                  ]}
                                />
                              </Field>
                              <Field label="Attic Access / Insulation" id="estimate-boracareAtticDifficulty" className="mb-4">
                                <SelectV2
                                  k="boracareAtticDifficulty"
                                  options={[
                                    { value: "standard", label: "Standard" },
                                    { value: "difficult", label: "Tight pitch / heavy insulation" },
                                  ]}
                                />
                              </Field>
                            </div>
                          )}
                        </>
                      )}
                      <Field label={boraCareAtticV2Available ? "Attic Floor Sq Ft" : "Attic / Raw Wood Sq Ft"} id="estimate-boracareSqft" className="mb-4">
                        <InputV2
                          k="boracareSqft"
                          type="number"
                          placeholder={boraCareAtticV2Available ? "Attic floor sq ft" : "Admin-entered"}
                        />
                      </Field>
                      <Field label="Wall / Surface Linear Ft" id="estimate-boracareSurfaceLinearFt" className="mb-4">
                        <InputV2
                          k="boracareSurfaceLinearFt"
                          type="number"
                          placeholder="Linear ft of wall or framing"
                        />
                      </Field>
                      {(String(form.boracareSurfaceLinearFt || "").trim() !== "" || String(form.boracareSurfaceHeightFt || "").trim() !== "") && (
                        <Field label="Wall / Surface Height (ft)" id="estimate-boracareSurfaceHeightFt" className="mb-4">
                          <InputV2
                            k="boracareSurfaceHeightFt"
                            type="number"
                            placeholder="Default 8 (walls only)"
                          />
                        </Field>
                      )}
                    </>
                  )}
                  {form.svcPreslab && (
                    <>
                      <Field label="Product" id="estimate-preslabProductKey" className="mb-4">
                        <SelectV2
                          k="preslabProductKey"
                          options={termiticideProductOptions("preslab", form.preslabProductKey)}
                        />
                      </Field>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {" "}
                        <Field label="Slab Sq Ft" id="estimate-preslabSqft" className="mb-4">
                          <InputV2
                            k="preslabSqft"
                            type="number"
                            placeholder="Admin-entered"
                          />
                        </Field>{" "}
                        <PreSlabWarrantyField
                          form={form}
                          estimate={estimate}
                          preSlabLargeRulesAvailable={preSlabLargeRulesAvailable}
                        />{" "}
                      </div>{" "}
                      <Field label="Builder Volume" id="estimate-preslabVolume" className="mb-4">
                        <SelectV2
                          k="preslabVolume"
                          options={[
                            { value: "NONE", label: "No discount" },
                            { value: "5", label: "5+ homes (-10%)" },
                            { value: "10", label: "10+ homes (-15%)" },
                          ]}
                        />
                      </Field>
                      <Field label="Pre-Slab Job Context" id="estimate-preslabJobContext" className="mb-4">
                        <SelectV2
                          k="preslabJobContext"
                          options={PRE_SLAB_JOB_CONTEXT_OPTIONS}
                        />
                      </Field>
                      <CheckboxV2
                        k="preslabLabelConfirmed"
                        label="Label rate and finished dilution confirmed"
                      />
                      <PreSlabLargeAdvisory preslabSqft={form.preslabSqft} />
                      <div className="text-14 text-zinc-600 leading-snug mb-1">
                        Certificate of Compliance required. {(PRE_SLAB_PRODUCT_META[form.preslabProductKey] || PRE_SLAB_PRODUCT_META.termidor_sc).warning}
                      </div>
                      <div className="text-14 text-zinc-500 leading-snug">
                        Admin config: {(PRE_SLAB_PRODUCT_META[form.preslabProductKey] || PRE_SLAB_PRODUCT_META.termidor_sc).config}
                      </div>
                    </>
                  )}
                </div>
              )}
              <div className="my-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50/50 px-3 py-2">
                <div className="text-12 font-medium uppercase tracking-wide text-zinc-500 mb-1">Termite Foam</div>
              <CheckboxV2 k="svcFoam" label="Termite Foam Service" />
              {form.svcFoam && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <Field label="Drill Points" className="mb-0" id="estimate-foamPoints">
                    <SelectV2
                      k="foamPoints"
                      options={[
                        { value: "5", label: "1-5 Spot" },
                        { value: "10", label: "6-10 Moderate" },
                        { value: "15", label: "11-15 Extensive" },
                        { value: "20", label: "15+ Full Perimeter" },
                      ]}
                    />
                  </Field>{" "}
                </div>
              )}
              <CheckboxV2 k="svcFoamRecurring" label="Recurring Termite Foam Service" />
              {form.svcFoamRecurring && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <Field label="Cadence" className="mb-4 mb-2" id="estimate-foamRecurringFreq">
                    <SelectV2
                      k="foamRecurringFreq"
                      options={[
                        { value: "quarterly", label: "Quarterly (every 3 mo) — 10% off" },
                        { value: "bimonthly", label: "Bimonthly (every 2 mo) — 15% off" },
                        { value: "monthly", label: "Monthly — 20% off" },
                      ]}
                    />
                  </Field>{" "}
                  <Field label="Drill Points" className="mb-0" id="estimate-foamRecurringPoints">
                    <SelectV2
                      k="foamRecurringPoints"
                      options={[
                        { value: "5", label: "1-5 Spot" },
                        { value: "10", label: "6-10 Moderate" },
                        { value: "15", label: "11-15 Extensive" },
                        { value: "20", label: "15+ Full Perimeter" },
                      ]}
                    />
                  </Field>{" "}
                  <div className="text-14 text-zinc-500 leading-snug mt-2">
                    Per-visit rate is discounted off the one-time price by cadence. Standalone — does not count toward WaveGuard tier.
                  </div>
                </div>
              )}
              </div>
              <SubGroupLabel className="mt-3">Pest</SubGroupLabel>{" "}
              <CheckboxV2 k="svcOnetimePest" label="One-Time Pest Control Service" />{" "}
              <NewYardServicesFields
                form={form}
                estimatorNewServicesV1Available={estimatorNewServicesV1Available}
                turfPricingV2Available={turfPricingV2Available}
              />
              <CheckboxV2 k="svcOnetimeMosquito" label="One-Time Mosquito Control Service" />{" "}
              <CheckboxV2 k="svcFlea" label="Flea Control Service" />{" "}
              {form.svcFlea && (
                <div className="ml-7 mb-3 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <div className="mb-3">
                    <div className="text-14 font-medium text-ink-secondary mb-2">
                      Infestation / prep complexity
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {FLEA_COMPLEXITY_OPTIONS.map((option) => {
                        const active = (form.fleaComplexity || "light") === option.value;
                        return (
                          <button data-ui-text-action
                            key={option.value}
                            type="button"
                            onClick={() => set("fleaComplexity", option.value)}
                            className={cn(
                              "h-8 px-2.5 rounded-sm border-hairline text-14 font-medium u-focus-ring",
                              active
                                ? "bg-zinc-900 border-zinc-900 text-white"
                                : "bg-white border-zinc-300 text-zinc-700 hover:bg-zinc-100",
                            )}
                            title={option.detail}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <label className="ui-choice-label flex items-start gap-2.5 mb-3 cursor-pointer text-14 text-zinc-900 select-none">
                    <Checkbox
                      type="checkbox"
                      checked={!!form.fleaExteriorSourceSuspected}
                      onChange={(e) => set("fleaExteriorSourceSuspected", e.target.checked)}
                      className="shrink-0"
                    />
                    <span>Exterior source suspected. If exterior treatment is declined, warranty scope remains interior-only.</span>
                  </label>
                  <label className="ui-choice-label flex items-center gap-2.5 mb-3 cursor-pointer text-14 text-zinc-900 select-none">
                    <Checkbox
                      type="checkbox"
                      checked={!!form.svcFleaExterior}
                      onChange={(e) => setFleaExteriorEnabled(e.target.checked)}
                      className="shrink-0"
                    />
                    Add exterior flea treatment
                  </label>
                  <div className="mb-3 text-14 text-ink-secondary leading-snug">
                    Exterior treatment focuses on likely flea zones such as shaded pet areas, fence lines, under decks, foundation edges, and landscape beds.
                  </div>
                  {form.svcFleaExterior && (
                    <>
                      <div className="flex items-center justify-between gap-3 mb-2">
                        <div>
                          <div className="text-14 font-medium text-zinc-900">
                            Treatable Lawn Area
                          </div>
                          <div className="mt-0.5 text-14 text-ink-secondary leading-snug">
                            Price exterior flea treatment based on treatable turf and yard area, not the full property lot.
                          </div>
                        </div>
                        <Badge variant="neutral" className="text-14 u-nums">
                          Max {fleaExteriorMaxSqFt.toLocaleString()} sf
                        </Badge>
                      </div>
                      <div className="mb-3">
                        <div className="text-14 font-medium text-ink-secondary mb-2">
                          Area source
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {FLEA_EXTERIOR_SOURCE_OPTIONS.map((option) => {
                            const active = fleaExteriorAreaSource === option.value;
                            return (
                              <button data-ui-text-action
                                key={option.value}
                                type="button"
                                onClick={() => set("fleaExteriorAreaSource", option.value)}
                                className={cn(
                                  "h-8 px-2.5 rounded-sm border-hairline text-14 font-medium u-focus-ring",
                                  active
                                    ? "bg-zinc-900 border-zinc-900 text-white"
                                    : "bg-white border-zinc-300 text-zinc-700 hover:bg-zinc-100",
                                )}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3 items-end">
                        <Field label="Area" className="mb-0">
                          <Input
                            type="number"
                            min="0"
                            step="250"
                            value={form.fleaExteriorAreaSqFt || ""}
                            onChange={(e) => set("fleaExteriorAreaSqFt", e.target.value)}
                            placeholder="Treatable sq ft"

                          />
                        </Field>
                        <div className="h-10 px-3 flex items-center rounded-sm border-hairline border-zinc-300 bg-white text-14 text-zinc-900 u-nums">
                          {formatSqFt(fleaExteriorAreaSqFt)}
                        </div>
                      </div>
                      <input aria-label="Exterior flea treatment area"
                        type="range"
                        min="0"
                        max={fleaExteriorMaxSqFt}
                        step="250"
                        value={Math.min(fleaExteriorAreaSqFt, fleaExteriorMaxSqFt)}
                        onChange={(e) => set("fleaExteriorAreaSqFt", e.target.value)}
                        className="mt-3 w-full min-h-11 accent-zinc-900 u-focus-ring"
                      />
                      <div
                        className="mt-1 grid gap-1 text-14 text-ink-secondary"
                        style={{ gridTemplateColumns: `repeat(${fleaExteriorSliderMarks.length}, minmax(0, 1fr))` }}
                      >
                        {fleaExteriorSliderMarks.map((mark, index) => (
                          <span
                            key={mark}
                            className={cn(
                              index === 0 ? "text-left" : "",
                              index === fleaExteriorSliderMarks.length - 1 ? "text-right" : "text-center",
                            )}
                          >
                            {index === 0 || index === fleaExteriorSliderMarks.length - 1
                              ? `${mark.toLocaleString()} sf`
                              : mark.toLocaleString()}
                          </span>
                        ))}
                      </div>
                      <div className="mt-2 text-14 text-zinc-900 u-nums">
                        Using {fleaExteriorSourceLabel(fleaExteriorAreaSource)}:{" "}
                        {formatSqFt(fleaExteriorAreaSqFt)}
                      </div>
                      <div className="mt-3 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs">
                        <div className="text-14 font-medium text-ink-secondary mb-1">
                          Exterior flea add-on
                        </div>
                        {fleaExteriorPreview.priceable ? (
                          <div className="text-14 text-zinc-900 u-nums">
                            ${fleaExteriorPreview.initial} initial + ${fleaExteriorPreview.followUp} follow-up = ${fleaExteriorPreview.total} total
                          </div>
                        ) : fleaExteriorPreview.configUnavailable ? (
                          <div className="text-14 text-zinc-900">
                            Exterior flea pricing config is unavailable.
                          </div>
                        ) : fleaExteriorPreview.customQuote ? (
                          <div className="text-14 text-zinc-900">
                            {(fleaExteriorPreview.maxSqFt || fleaExteriorMaxSqFt).toLocaleString()}+ sf. Custom quote required.
                          </div>
                        ) : (
                          <div className="text-14 text-zinc-900">
                            Pricing needs a confirmed treatable lawn area.
                          </div>
                        )}
                      </div>
                      {fleaExteriorWarning && (
                        <div className="mt-3 px-3 py-2 bg-white border-hairline border-zinc-300 rounded-xs text-14 text-zinc-900">
                          {fleaExteriorWarning}
                        </div>
                      )}
                      <div className="mt-3">
                        <div className="text-14 font-medium text-ink-secondary mb-2">
                          Exterior treatment zones
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {FLEA_EXTERIOR_ZONES.map((zone) => (
                            <label
                              key={zone.value}
                              className="ui-choice-label flex items-center gap-2 text-14 text-zinc-900 cursor-pointer select-none"
                            >
                              <Checkbox
                                type="checkbox"
                                checked={(form.fleaExteriorZones || []).includes(zone.value)}
                                onChange={(e) => setFleaExteriorZone(zone.value, e.target.checked)}
                                className="shrink-0"
                              />
                              {zone.label}
                            </label>
                          ))}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
              <CheckboxV2 k="svcRoach" label="Cockroach Treatment Service" />
              {form.svcRoach && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="text-14 font-medium text-zinc-900 mb-2">
                    Standalone / Specialty Services
                  </div>
                  <Field label="Service Type" className="mb-0" id="estimate-roachType">
                    <SelectV2
                      k="roachType"
                      options={[
                        {
                          value: "REGULAR",
                          label: "Standalone Native Cockroach Treatment",
                        },
                        { value: "GERMAN", label: "German Roach Cleanout" },
                      ]}
                    />
                  </Field>{" "}
                  {form.roachType === "GERMAN" && (
                    <>
                      <Field label="Infestation Severity (required)" className="mb-0 mt-2" id="estimate-germanRoachSeverity">
                        <SelectV2
                          k="germanRoachSeverity"
                          options={[
                            { value: "", label: "Select severity (required)" },
                            { value: "light", label: "Light — 2 Visits ($350)" },
                            { value: "moderate", label: "Medium — 3 Visits ($450)" },
                            { value: "heavy", label: "Heavy — 4 Visits ($550)" },
                          ]}
                        />
                      </Field>
                      {!form.germanRoachSeverity && !(isCommercialEstimateInput(form) && estimatorNewServicesV1Available) && (
                        <div className="text-14 text-zinc-600 mt-2" data-testid="german-roach-severity-note">
                          Pick an infestation severity. Without one, this line is held as a custom quote.
                        </div>
                      )}
                    </>
                  )}
                  {form.roachType === "GERMAN" && (
                    <div className="text-14 text-ink-secondary mt-2">
                      German Roach Cleanout is a separate specialty program, not the German version of native cockroach treatment.
                    </div>
                  )}
                  {form.roachType === "REGULAR" &&
                    (form.svcPest && form.roachModifier === "REGULAR" ? (
                      // Duplicate state: the engine skips this standalone line
                      // (recurring pest already auto-fires the same knockdown),
                      // so an override typed here would price nothing. Point at
                      // the field that does apply instead of showing an inert
                      // input (codex P2 r2 #3223).
                      <div className="text-14 text-ink-secondary mt-2">
                        Covered by the recurring pest roach knockdown — this
                        standalone line is skipped. Use the One-Time Fee
                        Override under Pest Control's Roach Activity instead.
                      </div>
                    ) : (
                      <>
                        <Field label="Fee Override ($)" className="mb-0 mt-2" id="estimate-standaloneRoachFeeOverride">
                          <InputV2
                            k="standaloneRoachFeeOverride"
                            type="number"
                            placeholder="Engine price"
                          />
                        </Field>
                        <div className="text-14 text-ink-secondary mt-2">
                          Leave blank to use the engine's footprint-bracket
                          price.
                        </div>
                        <RoachOverrideAppliedNote
                          estimate={estimate}
                          variant="standalone"
                        />
                      </>
                    ))}
                </div>
              )}
              <CheckboxV2 k="svcWasp" label="Bee / Wasp Nest Removal Service" />
              {form.svcWasp && <div className="ml-7 mb-4 grid grid-cols-1 sm:grid-cols-2 gap-x-3">
                <Field label="Species" id="estimate-stingSpecies" className="mb-4">
                  <SelectV2 k="stingSpecies" options={[
                  { value: "PAPER_WASP", label: "Paper wasps" }, { value: "YJ_AERIAL", label: "Yellow jackets — aerial" },
                  { value: "YJ_GROUND", label: "Yellow jackets — ground" }, { value: "MUD_DAUBER", label: "Mud daubers" },
                  { value: "HONEYBEE_NEW", label: "Honeybees — new colony" }, { value: "HONEYBEE_EST", label: "Honeybees — established" },
                  { value: "CARPENTER", label: "Carpenter bees" }, { value: "BALDFACED", label: "Baldfaced hornets" },
                  { value: "AFRICANIZED", label: "Africanized bees" },
                ]} />
                </Field>
                <Field label="Scope tier" id="estimate-stingTier" className="mb-4">
                  <SelectV2 k="stingTier" options={[1, 2, 3, 4].map((tier) => ({ value: String(tier), label: `Tier ${tier}` }))} />
                </Field>
                <Field label="Nest removal" id="estimate-stingRemoval" className="mb-4">
                  <SelectV2 k="stingRemoval" options={[
                  { value: "NONE", label: "No removal" }, { value: "SMALL", label: "Small nest" },
                  { value: "LARGE", label: "Large comb" }, { value: "HONEYCOMB", label: "Honeycomb extraction" },
                ]} />
                </Field>
                <Field label="Aggressiveness" id="estimate-stingAggressive" className="mb-4">
                  <SelectV2 k="stingAggressive" options={[
                  { value: "NO", label: "None" }, { value: "MILD", label: "Mild" }, { value: "HIGH", label: "High" }, { value: "EXTREME", label: "Extreme" },
                ]} />
                </Field>
                <Field label="Access height" id="estimate-stingHeight" className="mb-4">
                  <SelectV2 k="stingHeight" options={[
                  { value: "GROUND", label: "Ground" }, { value: "MID", label: "Mid-level" }, { value: "HIGH", label: "High" },
                ]} />
                </Field>
                <Field label="Confined space" id="estimate-stingConfined" className="mb-4">
                  <SelectV2 k="stingConfined" options={[
                  { value: "NO", label: "No" }, { value: "YES", label: "Yes" },
                ]} />
                </Field>
              </div>}
              <CheckboxV2 k="svcBedbug" label="Bed Bug Treatment Service" />
              {form.svcBedbug && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {" "}
                    <Field label="Rooms" id="estimate-bedbugRooms" className="mb-4">
                      <InputV2 k="bedbugRooms" type="number" min="1" max="10" />
                    </Field>{" "}
                    <Field label="Method" id="estimate-bedbugMethod" className="mb-4">
                      <SelectV2
                        k="bedbugMethod"
                        options={[
                          { value: "CHEMICAL", label: "Chemical Only" },
                          { value: "HEAT", label: "Heat Only" },
                          { value: "HYBRID", label: "Hybrid" },
                        ]}
                      />
                    </Field>{" "}
                  </div>{" "}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
                    <Field label="Severity" id="estimate-bedbugSeverity" className="mb-4">
                      <SelectV2
                        k="bedbugSeverity"
                        options={[
                          { value: "light", label: "Light" },
                          { value: "moderate", label: "Moderate" },
                          { value: "heavy", label: "Heavy" },
                          { value: "severe", label: "Severe/Quote" },
                        ]}
                      />
                    </Field>
                    <Field label="Prep" id="estimate-bedbugPrepStatus" className="mb-4">
                      <SelectV2
                        k="bedbugPrepStatus"
                        options={[
                          { value: "ready", label: "Ready" },
                          { value: "partial", label: "Partial" },
                          { value: "poor", label: "Poor" },
                          { value: "refused", label: "Refused/Quote" },
                        ]}
                      />
                    </Field>
                    <Field label="Occupancy" id="estimate-bedbugOccupancyType" className="mb-4">
                      <SelectV2
                        k="bedbugOccupancyType"
                        options={[
                          { value: "singleFamily", label: "Single Family" },
                          { value: "apartment", label: "Apartment" },
                          { value: "hotel", label: "Hotel" },
                          { value: "studentHousing", label: "Student Housing" },
                        ]}
                      />
                    </Field>
                  </div>
                  {form.bedbugMethod !== "CHEMICAL" && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-3">
                      <Field label="Equipment" id="estimate-bedbugEquipment" className="mb-4">
                        <SelectV2
                          k="bedbugEquipment"
                          options={[
                            { value: "INHOUSE", label: "In-House" },
                            { value: "SUBCONTRACT", label: "Subcontract" },
                          ]}
                        />
                      </Field>
                      <Field label="Heat Scope" id="estimate-bedbugHeatScope" className="mb-4">
                        <SelectV2
                          k="bedbugHeatScope"
                          options={[
                            { value: "ROOMS_ONLY", label: "Rooms Only" },
                            { value: "WHOLE_HOME", label: "Whole Home" },
                          ]}
                        />
                      </Field>
                      {form.bedbugEquipment === "SUBCONTRACT" && (
                        <Field label="Vendor Cost" id="estimate-bedbugSubcontractCost" className="mb-4">
                          <InputV2 k="bedbugSubcontractCost" type="number" min="1" />
                        </Field>
                      )}
                    </div>
                  )}
                </div>
              )}
              <SubGroupLabel className="mt-3">Rodent</SubGroupLabel>{" "}
              <div className="space-y-2">
              <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50/50 px-3 py-2">
                <div className="text-12 font-medium uppercase tracking-wide text-zinc-500 mb-1">Trapping & Removal</div>
              <CheckboxV2 k="svcRodentTrap" label="Rodent Trapping Service" />{" "}
              {form.svcRodentTrap && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <div className="text-14 text-zinc-600 mb-3">
                    Standard plan — $350 flat, covers the setup visit + 1 trap check. Visit 3+ is booked as Rodent Trap Check - Additional (catalog price).
                  </div>
                  <CheckboxV2 k="rodentTrappingEmergency" label="Emergency surcharge" />
                </div>
              )}
              <CheckboxV2 k="svcTrapOnlyRetainer" label="Customer declined exclusion / trap-only monitoring" />
              {form.svcTrapOnlyRetainer && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Retainer Plan" id="estimate-trapOnlyRetainerPlan" className="mb-4">
                      <SelectV2
                        k="trapOnlyRetainerPlan"
                        options={[
                          { value: "standard", label: "Standard $495/yr or $49/mo" },
                          { value: "plus", label: "Plus $695/yr or $69/mo" },
                          { value: "monthly", label: "Monthly $995/yr or $99/mo" },
                        ]}
                      />
                    </Field>
                    <Field label="Billing" id="estimate-trapOnlyRetainerBilling" className="mb-4">
                      <SelectV2
                        k="trapOnlyRetainerBilling"
                        options={[
                          { value: "annual", label: "Annual prepaid" },
                          { value: "monthly", label: "Monthly, 12-month agreement" },
                        ]}
                      />
                    </Field>
                    <Field label="Response Callbacks Used" id="estimate-trapOnlyResponseCallbacksUsed" className="mb-4">
                      <InputV2 k="trapOnlyResponseCallbacksUsed" type="number" min="0" />
                    </Field>
                    <Field label="Extra Response Callbacks" id="estimate-trapOnlyExtraCallbackCount" className="mb-4">
                      <InputV2 k="trapOnlyExtraCallbackCount" type="number" min="0" />
                    </Field>
                    <div className="sm:col-span-2">
                      <CheckboxV2 k="trapOnlyAttachedToCompletedTrappingJob" label="Attached to completed trapping job (waive setup)" />
                    </div>
                  </div>
                  <div className="text-14 text-zinc-600 mt-2">
                    Trap-only monitoring is not a rodent guarantee because exclusion was declined.
                  </div>
                </div>
              )}
              {/* New quotes only: hidden while the gate is off, unless this estimate already carries it
                  (a reopened draft keeps the box so the rep sees it and the server's refusal, never a silent drop). */}
              {(deadAnimalAvailable || form.svcRodentDeadAnimal) && (
                <>
                  <CheckboxV2 k="svcRodentDeadAnimal" label="Dead Rodent Removal & Odor Treatment" />
                  {form.svcRodentDeadAnimal && (
                    <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                      <Field label="Access (required)" id="estimate-deadAnimalAccess" className="mb-4">
                        <SelectV2 k="deadAnimalAccess" options={DEAD_ANIMAL_ACCESS_OPTIONS} />
                      </Field>
                      <div className="text-14 text-zinc-600" data-testid="dead-animal-note">
                        {form.deadAnimalAccess === "in_wall"
                          ? "Custom quote: the price is set after we look at the opening."
                          : form.deadAnimalAccess
                            ? "Fixed price. It drops when this estimate has other rodent work."
                            : "Pick the access. With no access chosen this line is a custom quote."}
                      </div>
                    </div>
                  )}
                </>
              )}
              {/* Legacy Wire Mesh / Bird Box checkboxes removed — folded into Rodent Exclusion V2 above */}
              </div>
              <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50/50 px-3 py-2">
                <div className="text-12 font-medium uppercase tracking-wide text-zinc-500 mb-1">Attic Sanitation</div>
              <CheckboxV2 k="svcRodentSanitation" label="Rodent Sanitation" />
              {form.svcRodentSanitation && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  {" "}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {" "}
                    <Field label="Tier" id="estimate-sanitationTier" className="mb-4">
                      <SelectV2
                        k="sanitationTier"
                        options={[
                          { value: "light", label: "Light" },
                          { value: "standard", label: "Standard" },
                          { value: "heavy", label: "Heavy" },
                        ]}
                      />
                    </Field>{" "}
                    <Field label="Access" id="estimate-sanitationAccess" className="mb-4">
                      <SelectV2
                        k="sanitationAccess"
                        options={[
                          { value: "normal", label: "Normal" },
                          { value: "crawlspace", label: "Crawlspace" },
                          { value: "tight", label: "Tight" },
                        ]}
                      />
                    </Field>{" "}
                    <Field label="Affected Sq Ft" id="estimate-sanitationArea" className="mb-4">
                      <InputV2
                        k="sanitationArea"
                        type="number"
                        min="0"
                        placeholder="Auto from footprint"
                      />
                    </Field>{" "}
                    <Field label="Insulation / Debris Removal (cu ft)" id="estimate-sanitationDebris" className="mb-4">
                      <InputV2 k="sanitationDebris" type="number" min="0" />
                    </Field>{" "}
                  </div>{" "}
                </div>
              )}
              </div>
              <div className="rounded-xs border-hairline border-zinc-200 bg-zinc-50/50 px-3 py-2">
                <div className="text-12 font-medium uppercase tracking-wide text-zinc-500 mb-1">Exclusion & Guarantee</div>
              <CheckboxV2 k="svcExclusion" label="Rodent Exclusion Service" />
              {form.svcExclusion && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200 space-y-3">
                  {(exclusionWholeHomeAvailable || form.exclSealScope === "whole_home") && (
                    <ExclusionSealScope estimate={estimate} commercial={commercialDetected} exclusionPricingV2={exclusionPricingV2.available} blockedReason={wholeHomeRegenerateBlock(form, exclusionWholeHomeAvailable)} />
                  )}
                  {roofReadAvailable && (
                    <RoofReadPanel
                      // A new estimate id (the draft was saved) also restarts the panel: a read taken before it
                      // belongs to the pre-draft context, so staff tap again and get this estimate's own copy.
                      key={`${roofReadEpoch}|${form.address}|${form.customerId || ""}|${form.leadId || ""}|${form.propertyId || ""}|${roofReadEstimateIdFor(savedId, editMode, form.address) || ""}|${lookupMeta?.roofSpot?.lat ?? ""},${lookupMeta?.roofSpot?.lng ?? ""}`}
                      spot={lookupMeta?.address === String(form.address || "").trim() ? lookupMeta?.roofSpot || null : null}
                      address={lookupMeta?.address === String(form.address || "").trim() ? lookupMeta?.address || "" : ""}
                      addressDoubt={lookupMeta?.address === String(form.address || "").trim() && lookupMeta?.roofAddressDoubt === true}
                      estimateId={roofReadEstimateIdFor(savedId, editMode, form.address)}
                      customerId={form.customerId || null}
                    />
                  )}{<ExclusionStudioLauncher form={form} estimate={estimate} estimateId={roofReadEstimateIdFor(savedId, editMode, form.address)} editMode={editMode} savedViewUrl={savedViewUrl} lookupMeta={lookupMeta} studio={exclusionStudio} onStudioChange={handleExclusionStudioChange} onApplyForm={applyExclusionStudio} />}
                  {(exclusionRoofStyleAvailable || form.exclRoofStyle) && (
                    <ExclusionRoofStyle
                      evidence={roofEvidenceLine(enrichedProfile) || roofEvidenceLine(estimate?.engineRequest?.profile)}
                      blockedReason={roofStyleRegenerateBlock(form, exclusionRoofStyleAvailable)}
                    />
                  )}
                  <p className="text-14 text-zinc-400 font-medium">Wire Mesh Points</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Standard — $75/pt" id="estimate-exclStandardWireMesh" className="mb-4">
                      <InputV2 k="exclStandardWireMesh" type="number" min="0" />
                    </Field>
                    <Field label={exclusionRoofHighLabel(form, exclusionPricingV2.available)} id="estimate-exclAdvancedWireMesh" className="mb-4">
                      <InputV2 k="exclAdvancedWireMesh" type="number" min="0" />
                    </Field>
                  </div>
                  <p className="text-14 text-zinc-400 font-medium">Bird Boxes</p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <Field label="Standard — $150" id="estimate-exclStandardBirdBox" className="mb-4">
                      <InputV2 k="exclStandardBirdBox" type="number" min="0" />
                    </Field>
                    <Field label="Tile/High — $210" id="estimate-exclTileHighBirdBox" className="mb-4">
                      <InputV2 k="exclTileHighBirdBox" type="number" min="0" />
                    </Field>
                    <Field label="Custom — $250+" id="estimate-exclCustomBirdBox" className="mb-4">
                      <InputV2 k="exclCustomBirdBox" type="number" min="0" />
                    </Field>
                  </div>
                  <p className="text-14 text-zinc-400 font-medium">Linear Mesh (LF)</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Soft material — $14/LF" id="estimate-exclMeshSoftLF" className="mb-4">
                      <InputV2 k="exclMeshSoftLF" type="number" min="0" />
                    </Field>
                    <Field label="Hard material — $22/LF" id="estimate-exclMeshConcreteLF" className="mb-4">
                      <InputV2 k="exclMeshConcreteLF" type="number" min="0" />
                    </Field>
                  </div>
                  <Field label="Waive Inspection ($75)?" id="estimate-exclWaive" className="mb-4">
                    <SelectV2
                      k="exclWaive"
                      options={[
                        { value: "NO", label: "No — charge $75 (credits toward treatment)" },
                        { value: "YES", label: "Yes — booking work" },
                      ]}
                    />
                  </Field>
                </div>
              )}
              <CheckboxV2 k="svcRodentGuarantee" label="Rodent Guarantee Service" />
              {form.svcRodentGuarantee && (
                <div className="ml-7 mb-2 p-3 bg-zinc-50 rounded-xs border-hairline border-zinc-200">
                  <p className="text-14 text-zinc-400 font-medium mb-2">
                    Guarantee Eligibility — all three required
                  </p>
                  <CheckboxV2 k="rgTrappingCompleted" label="Trapping completed" />
                  <CheckboxV2 k="rgExclusionCompleted" label="Exclusion completed" />
                  <CheckboxV2 k="rgNoActivityAfterFinalCheck" label="No activity after final trap check" />
                  <div className="text-14 text-zinc-600 mt-2">
                    $199–$299/yr by property tier. 12-month re-entry warranty, renewable annually — free re-service during the term. All three boxes must be confirmed or the guarantee will not be added.
                  </div>
                </div>
              )}
              </div>
              </div>
            </section>
            <section tabIndex={-1} id="estimate-pricing" className="estimate-workflow-section space-y-4" aria-label="Pricing and terms">
            <h2 className="text-18 font-medium">Pricing & terms</h2>
            <Field label="Customer-visible notes" help="These notes appear on the customer estimate. Keep internal instructions in the lead activity record.">
              <Textarea rows={4} value={form.notes || ""} onChange={(event) => set("notes", event.target.value)} />
            </Field>
                <div className="mb-3 p-3 border-hairline border-zinc-300 rounded-xs bg-zinc-50">
                  {" "}
                  <div className="text-14 font-medium text-zinc-900 mb-2">
                    Customer options
                  </div>{" "}
                  <label className="ui-choice-label flex items-start gap-2 cursor-pointer text-14 text-zinc-900 select-none mb-2">
                    {" "}
                    <Checkbox
                      type="checkbox"
                      checked={form.showOneTimeOption || false}
                      onChange={(e) =>
                        setCustomerChoiceOption(e.target.checked)
                      }
                      className="shrink-0"
                    />{" "}
                    <span>
                      {" "}
                      <span className="font-medium">
                        Offer one-time option
                      </span>{" "}
                      <span className="block text-14 text-ink-secondary">
                        Customer sees a Recurring / One-time toggle for
                        pest-only recurring estimates. Mixed service bundles
                        should be sent without this option.
                      </span>{" "}
                    </span>{" "}
                  </label>{" "}
                  {silverBundleCandidate && (
                    <div className="mb-3 p-3 rounded-xs border-hairline border-zinc-300 bg-white">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-14 text-ink-secondary">
                          Recalculates server pricing with WaveGuard Silver (10% off) and unlocks Good / Better / Best options before you send.
                        </div>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={generating}
                          onClick={handleAddSilverBundleOption}
                          className="shrink-0"
                        >
                          {silverBundleCandidate.buttonLabel}
                        </Button>
                      </div>
                    </div>
                  )}
                  {estimate?.offerTiersAvailable === true && (
                    <label className="ui-choice-label flex items-start gap-2 cursor-pointer text-14 text-zinc-900 select-none mb-2">
                      <Checkbox
                        type="checkbox"
                        checked={form.offerTiers || false}
                        onChange={(e) => setOfferTiersOption(e.target.checked)}
                        className="shrink-0"
                      />
                      <span>
                        <span className="font-medium">
                          Offer Good / Better / Best
                        </span>
                        <span className="block text-14 text-ink-secondary">
                          Customer sees three options on this pest + lawn
                          estimate: a one-time visit, the pest plan, or both
                          programs. Picking the pest plan or the one-time visit
                          removes lawn care from the estimate; they can add it
                          back.
                        </span>
                      </span>
                    </label>
                  )}
                  <label className="ui-choice-label flex items-start gap-2 cursor-pointer text-14 text-zinc-900 select-none">
                    {" "}
                    <Checkbox
                      type="checkbox"
                      checked={form.billByInvoice || false}
                      onChange={(e) => set("billByInvoice", e.target.checked)}
                      className="shrink-0"
                    />{" "}
                    <span>
                      {" "}
                      <span className="font-medium">Bill by invoice</span>{" "}
                      <span className="block text-14 text-ink-secondary">
                        Skip onboarding / payment up front — create an invoice
                        due immediately when the customer accepts.
                      </span>{" "}
                    </span>{" "}
                  </label>{" "}
                </div>{" "}
            {E && (
              <LinePriceOverridesCard
                estimate={E}
                generating={generating}
                onApply={(drafts) => {
                  set("linePriceOverrides", drafts);
                  doGenerate({ linePriceOverrides: drafts });
                }}
              />
            )}
            {isAdminOperator
              && !moveMode
              && !editMoveEstimate
              && (isWaveGuardSetupFeeCandidate(form, { existingCustomerMatch, moveMode, editMoveEstimate }) || form.waiveWaveGuardSetupFee) && (
                <WaveGuardSetupWaiverControl
                  checked={!!form.waiveWaveGuardSetupFee}
                  reason={form.waiveWaveGuardSetupFeeReason || ""}
                  applicable={isWaveGuardSetupFeeCandidate(form, { existingCustomerMatch, moveMode, editMoveEstimate })}
                  onToggle={(checked) => {
                    set("waiveWaveGuardSetupFee", checked);
                    if (!checked) set("waiveWaveGuardSetupFeeReason", "");
                  }}
                  onReasonChange={(val) => set("waiveWaveGuardSetupFeeReason", val)}
                />
              )}
            {/* Manual / Custom Discount */}
            <div>
              {" "}
              <PanelTitle>Manual / Custom Discount (optional)</PanelTitle>{" "}
              <Field label="Preset" className="mb-4">
                <Select
                  value={form.manualDiscountPreset || ""}
                  onChange={(e) => applyDiscountPreset(e.target.value)}

                >
                  {" "}
                  <option value="">— None —</option>
                  {discountPresets.map((d) => {
                    const amt = discountPresetAmountLabel(d);
                    return (
                      <option key={d.id} value={d.discount_key}>
                        {d.name} — {amt}
                      </option>
                    );
                  })}
                  <option value="__custom__">Custom…</option>{" "}
                </Select>
              </Field>
              {form.manualDiscountPreset &&
                form.manualDiscountPreset !== "__custom__" &&
                (() => {
                  const d = discountPresets.find(
                    (x) => x.discount_key === form.manualDiscountPreset,
                  );
                  return d?.description ? (
                    <div className="text-14 text-ink-secondary -mt-1 mb-3">
                      {d.description}
                    </div>
                  ) : null;
                })()}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {" "}
                <Field label="Type" id="estimate-manualDiscountType" className="mb-4">
                  <SelectV2
                    k="manualDiscountType"
                    options={[
                      { value: "NONE", label: "None" },
                      { value: "PERCENT", label: "Percent %" },
                      { value: "FIXED", label: "Dollar $" },
                    ]}
                  />
                </Field>{" "}
                <Field label="Amount" id="estimate-manualDiscountValue" className="mb-4">
                  <InputV2
                    k="manualDiscountValue"
                    type="number"
                    min="0"
                    placeholder="0"
                  />
                </Field>{" "}
                <div className="sm:col-span-2">
                  {" "}
                  <Field label="Label (shown on estimate)" id="estimate-manualDiscountLabel" className="mb-4">
                    <InputV2
                      k="manualDiscountLabel"
                      placeholder="e.g. Military, Referral"
                    />
                  </Field>{" "}
                </div>{" "}
                <div className="sm:col-span-2">
                  {" "}
                  <Field label="Internal reason" id="estimate-manualDiscountInternalReason" className="mb-4">
                    <InputV2
                      k="manualDiscountInternalReason"
                      placeholder="Required for custom discounts"
                    />
                  </Field>{" "}
                </div>{" "}
              </div>{" "}
              <div className="text-14 text-ink-tertiary mt-2">
                Applies after bundle/WaveGuard discounts to both recurring and
                one-time services. Re-click Generate Estimate to recalculate.
              </div>{" "}
            </div>
            {isAdminOperator
              && (hasAnyRecurringServiceSelected(form) || String(form.firstVisitDiscountAmount || "").trim() !== "") && (
                <FirstVisitDiscountControl
                  amount={form.firstVisitDiscountAmount}
                  recurringSelected={hasAnyRecurringServiceSelected(form)}
                  onApplyPreset={(presetAmount, presetLabel) => {
                    set("firstVisitDiscountAmount", presetAmount);
                    set("firstVisitDiscountLabel", presetLabel);
                  }}
                  onClear={() => {
                    set("firstVisitDiscountAmount", "");
                    set("firstVisitDiscountLabel", "");
                    set("firstVisitDiscountReason", "");
                  }}
                />
              )}
            {serviceCreditPresets.length > 0 && (
              <div>
                <PanelTitle>Service-Specific Credits</PanelTitle>
                <div className="grid gap-2">
                  {serviceCreditPresets.map((credit) => {
                    const key = credit.discount_key || credit.key;
                    const checked = (form.serviceSpecificDiscountKeys || []).includes(key);
                    return (
                      <label
                        key={credit.id || key}
                        className="ui-choice-label flex items-center justify-between gap-3 rounded-xs border-hairline border-zinc-300 bg-white px-3 py-2 text-14 text-zinc-900"
                      >
                        <span>{credit.name}</span>
                        <Checkbox
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleServiceSpecificDiscount(key)}
                          className="shrink-0"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
            </section>
            <section tabIndex={-1} id="estimate-review" className="estimate-workflow-section space-y-4" aria-label="Review and send">
            <h2 className="text-18 font-medium">Review & send</h2>
            {reopenNotice && <ActionFeedback error>{reopenNotice}</ActionFeedback>}
            {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
            {/* Action buttons */}
            <div className="ui-record-actions">
              {" "}
              <Button
                onClick={() => doGenerate()}
                disabled={generateBusy || !!scopeQuestion}
                title={scopeQuestion || undefined}
                loading={generating}
                variant="primary"
                size="md"
              >
                {estimate ? "Regenerate" : "Generate Estimate"}
              </Button>{" "}
              {estimate && (
                <Button
                  variant="secondary"
                  size="md"
                  loading={saving}
                  disabled={generateBusy || saving || !!scopeQuestion}
                  onClick={() => doSave()}
                  title={scopeQuestion || "Update the existing estimate — the customer's link shows the new quote without a resend"}
                >
                  {editMode?.status === "sent" || editMode?.status === "viewed" ? "Save changes" : "Save draft"}
                </Button>
              )}
              {estimate && (
                <Button
                  variant="secondary"
                  size="md"
                  className="gap-2"
                  disabled={generateBusy || saving || !savedId}
                  onClick={previewCustomerEstimate}
                  title="Open the customer-facing estimate in a new tab"
                >
                  <ExternalLink size={14} strokeWidth={1.8} aria-hidden />
                  Preview
                </Button>
              )}
              <Button
                variant="secondary"
                size="md"
                disabled={generateBusy || !savedId || !!scopeQuestion}
                title={scopeQuestion || undefined}
                onClick={(event) => { event.currentTarget.focus(); void reviewAndSend(); }}
              >
                Review and send
              </Button>{" "}
            </div>

            {savedId && (
              <ActionFeedback>
                {["sent", "viewed"].includes(editMode?.status)
                  ? "Changes saved to the existing customer link. Resend to notify them."
                  : "Draft saved. It has not been sent."}
              </ActionFeedback>
            )}
            {/* A new-home estimate is never part of a multi-property group (moving PR B1). */}
            {(savedId || editMode?.id) && !moveMode && !editMoveEstimate && (
              <Button
                variant="secondary"
                size="md"
                className="mt-2"
                onClick={() => addAnotherProperty()}
              >
                Add another property for this customer
              </Button>
            )}

            {savedId && <Button variant="ghost" onClick={nextEstimate}>Next estimate (keep services)</Button>}
            {memberLinkageWarning && (
              <div className="text-14 text-ink bg-zinc-50 border-hairline border-zinc-300 rounded-sm p-3 mt-2">
                <span className="font-medium">Member pricing not applied.</span>{" "}
                {memberLinkageWarning.message}
              </div>
            )}
            {priceRecomputeNotice && (
              <div className="text-14 text-ink-secondary bg-zinc-50 border-hairline border-zinc-200 rounded-sm p-3 mt-2">
                Final price recomputed on save (server-authoritative):
                {priceRecomputeNotice.serverMonthly != null && (
                  <> {" "}${priceRecomputeNotice.serverMonthly.toFixed(2)}/mo (preview showed ${priceRecomputeNotice.clientMonthly.toFixed(2)})</>
                )}
                {priceRecomputeNotice.serverOnetime != null && (
                  <> {priceRecomputeNotice.serverMonthly != null ? "·" : ""} ${priceRecomputeNotice.serverOnetime.toFixed(2)} one-time (preview showed ${priceRecomputeNotice.clientOnetime.toFixed(2)})</>
                )}
                . The saved/billed price is the server value.
              </div>
            )}
            <EstimateWalkthroughPhotosPanel savedId={savedId} editMode={editMode} savedViewUrl={savedViewUrl} /></section>
          </div>
          {/* Saved/working price summary and optional internal diagnostics. */}
          <aside className="min-w-0 lg:sticky lg:top-6 self-start">
            {!estimate ? (
              <Card className="p-10 text-center">
                {" "}
                <div className="text-16 font-medium text-zinc-900 mb-3">
                  {!livePreview.anySelected
                    ? "Select Services to Get Started"
                    : "Estimate preview"}
                </div>{" "}
                <div className="text-14 text-ink-secondary mb-4">
                  {!livePreview.anySelected
                    ? "Select at least one service to see pricing"
                    : `${livePreview.totalRecurringCount} recurring/manual + ${livePreview.onetimeCount} one-time selected — click Generate Estimate`}
                </div>
                {enrichedProfile && (
                  <div className="text-left px-4 py-3 bg-zinc-50 rounded-sm border-hairline border-zinc-200 mt-3 text-14 text-ink-secondary leading-relaxed">
                    {" "}
                    <div className="text-14 font-medium text-zinc-900 mb-1.5">
                      Current property inputs
                    </div>{" "}
                    <div>{form.address}</div>{" "}
                    <div>
                      {form.homeSqFt ? `${Number(form.homeSqFt).toLocaleString("en-US")} sq ft home` : "Home area not entered"} ·{" "}
                      {form.lotSqFt ? `${Number(form.lotSqFt).toLocaleString("en-US")} sq ft lot` : "Lot area not entered"} ·{" "}
                      {form.stories || 1} story
                    </div>
                    {form.hasPool === "YES" && (
                      <div>
                        Pool: Yes{form.hasPoolCage === "YES" ? " (caged)" : ""}
                      </div>
                    )}
                    <div>
                      Shrubs: {form.shrubDensity} · Trees: {form.treeDensity} ·
                      Complexity: {form.landscapeComplexity}
                    </div>{" "}
                  </div>
                )}
              </Card>
            ) : (
              <EstimateErrorBoundary
                key={JSON.stringify(estimate).slice(0, 100)}
              >
                {" "}
                <Card className="p-5">
                  {" "}
                  <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <h2 className="text-18 font-medium">Pricing summary</h2>
                    <Button variant="secondary" onClick={previewCustomerEstimate} disabled={generateBusy || !savedId}>
                      <ExternalLink size={16} aria-hidden /> Preview saved estimate
                    </Button>
                  </div>
                  <p className="text-14 text-zinc-600 mb-4">{savedId ? "Saved pricing. Preview shows the customer document." : "Working pricing. Save this version before previewing or sending."}</p>
                  {presentQuoteRequired ? <p role="status" className="text-14 mb-4">This scope requires a quote review before a firm price can be sent.</p> : (
                    <dl className="grid grid-cols-2 gap-3 mb-4 text-14">
                      <div><dt className="text-zinc-600">Recurring monthly equivalent</dt><dd className="text-22 font-medium u-nums">{fmt(E.recurring?.grandTotal || 0)}</dd></div>
                      <div><dt className="text-zinc-600">One-time and setup charges</dt><dd className="text-22 font-medium u-nums">{fmt(E.oneTime?.total || 0)}</dd></div>
                    </dl>
                  )}
                  {!presentQuoteRequired && Number(E.recurring?.discount) > 0 && Number(E.recurring?.savings) > 0 && (
                    <p className="text-14 text-zinc-900 mb-4">
                      WaveGuard {E.recurring.waveGuardTier || E.recurring.tier} discount: {Math.round(E.recurring.discount * 100)}% off, saving{" "}
                      <span className="u-nums">{fmt(Math.round((E.recurring.savings / 12) * 100) / 100)}</span>/mo
                    </p>
                  )}
                  {E.currentServiceTierOffer?.services?.length > 0 && form.tierExtensionPick && (
                    <fieldset className="mb-4 border-hairline border-zinc-300 rounded-sm p-3">
                      <legend className="px-1 text-14 font-medium text-zinc-900">
                        Also give {E.currentServiceTierOffer.tierLabel} to current services
                      </legend>
                      <p className="text-14 text-zinc-600 mb-2">
                        Ticked services show on the estimate at the {E.currentServiceTierOffer.tierLabel} price and change when the customer accepts.
                      </p>
                      {E.currentServiceTierOffer.services.map((svc) => (
                        <div key={svc.key} className="mb-1">
                          <Checkbox
                            id={`estimate-tier-extension-${svc.key}`}
                            checked={!form.tierExtensionPick.unticked.includes(svc.key)}
                            onChange={() => toggleTierExtension(svc.key)}
                            label={`${svc.label}: ${fmt(svc.currentPerVisit)} → ${fmt(svc.newPerVisit)} / application${svc.marginPct != null ? ` · est. margin ${svc.marginPct}%` : ""}`}
                          />
                        </div>
                      ))}
                    </fieldset>
                  )}
                  <p className="text-14 text-zinc-600 mb-4">Service cadence, per-application amounts and payment choices appear in the saved customer preview.</p>
                  <div>
                    <details className="border-hairline border-zinc-300 rounded-sm bg-white mb-2">
                      <summary className="cursor-pointer px-4 py-3 text-14 font-medium text-zinc-900 list-none border-b-hairline border-zinc-200">
                        Estimator engine details
                        <span className="block text-14 font-normal text-ink-secondary mt-1">
                          Property summary, pricing modifiers, production diagnostics, and raw program tiers.
                        </span>
                      </summary>
                      <div className="p-4">
                    {/* Summary Card */}
                    {(E.recurring.serviceCount > 0 ||
                      Number(E.recurring.monthlyTotal) > 0 ||
                      E.oneTime.total > 0 ||
                      E.recurring.palmInjectionMo > 0 ||
                      E.recurring.rodentBaitMo > 0) && (
                      <>
                        {" "}
                        <div className="bg-zinc-50 border-hairline border-zinc-900 rounded-sm p-6 mb-6 text-center">
                          {" "}
                          <div className="text-28 font-medium text-zinc-900 u-nums">
                            {fmt(
                              E.recurring.grandTotal ||
                                E.recurring.monthlyTotal +
                                  (E.recurring.rodentBaitMo || 0) +
                                  (E.recurring.palmInjectionMo || 0),
                            )}
                            /mo
                          </div>{" "}
                          <div className="text-14 text-ink-secondary mt-1">
                            Recurring monthly
                            {E.recurring.savings > 0 ? " (bundle pricing)" : ""}
                            {E.manualDiscount &&
                            (E.manualDiscount.recurringAmount ??
                              E.manualDiscount.amount) > 0
                              ? " + manual discount"
                              : ""}
                          </div>{" "}
                          <div className="flex justify-center gap-10 mt-3 flex-wrap">
                            {E.oneTime.total > 0 && (
                              <div className="text-center">
                                {" "}
                                <div className="text-18 font-medium text-zinc-900 u-nums">
                                  {fmtInt(E.oneTime.total)}
                                </div>{" "}
                                <div className="text-14 text-ink-secondary">
                                  {E.oneTime.tmInstall > 0
                                    ? `One-Time (incl ${fmtInt(E.oneTime.tmInstall)} install)`
                                    : (E.oneTime.items || []).some((item) => item.service === "mosquito_misting_installation")
                                      ? "One-Time (misting install)"
                                      : "Recurring Membership"}
                                </div>{" "}
                              </div>
                            )}
                            <div className="text-center">
                              {" "}
                              <div className="text-18 font-medium text-zinc-900 u-nums">
                                {fmt(E.totals.year1)}
                              </div>{" "}
                              <div className="text-14 text-ink-secondary">
                                Year 1 Total
                              </div>{" "}
                            </div>
                            {E.recurring.savings > 0 && (
                              <div className="text-center">
                                {" "}
                                <div className="text-18 font-medium text-zinc-900 u-nums">
                                  -{fmt(E.recurring.savings)}
                                </div>{" "}
                                <div className="text-14 text-ink-secondary">
                                  Bundle Savings/yr
                                </div>{" "}
                              </div>
                            )}
                          </div>{" "}
                        </div>
                        {/* Recommendation */}
                        {E.recurring.serviceCount >= 2 &&
                          (() => {
                            const parts = [];
                            if (R.lawn) parts.push("Lawn Care");
                            if (R.pest) parts.push(R.pest.label + " Pest");
                            if (R.mq) {
                              const ri = E.results.mqMeta?.ri ?? 1;
                              parts.push(R.mq[ri].n + " Mosquito");
                            }
                            if (R.tmBait && !R.tmBait.quoteRequired && !R.tmBait.requiresMeasurement) {
                              parts.push(termiteBaitSelectionLabel(R.tmBait, form));
                            }
                            if (parts.length < 2) return null;
                            return (
                              <div className="bg-zinc-50 border-hairline border-zinc-300 rounded-sm px-4 py-3 mb-5 text-14 text-ink-secondary">
                                {" "}
                                <strong className="text-zinc-900">
                                  Recommended:
                                </strong>{" "}
                                {parts.join(" + ")} for comprehensive coverage
                                at {fmt(E.recurring.monthlyTotal)}/mo recurring.
                              </div>
                            );
                          })()}
                        {E.fieldVerify?.length > 0 && (
                          <div className="bg-alert-bg border-hairline border-alert-fg rounded-sm px-4 py-3 mb-5 text-14 text-alert-fg">
                            {" "}
                            <strong>Field Verify:</strong>{" "}
                            {E.fieldVerify
                              .map((f) =>
                                humanizeQuoteReason(
                                  typeof f === "string"
                                    ? f
                                    : f.field || f.name || JSON.stringify(f),
                                ),
                              )
                              .join(", ")}{" "}
                            — estimated from satellite data, tech should confirm
                            on-site.
                          </div>
                        )}
                      </>
                    )}

                    {/* Property Summary */}
                    <div className="mb-6">
                      {" "}
                      <SectionTitle>Property Summary</SectionTitle>{" "}
                      <div className="text-14 text-ink-secondary leading-relaxed">
                        {" "}
                        <strong className="text-zinc-900">
                          {E.property?.type ||
                            E.property?.propertyType ||
                            "Residential"}
                        </strong>
                        — {(E.property?.homeSqFt || 0).toLocaleString()} sf /{" "}
                        {(E.property?.lotSqFt || 0).toLocaleString()} sf lot /{" "}
                        {E.property?.stories || 1} story
                        <br />
                        Footprint:{" "}
                        <strong>
                          {(E.property?.footprint || 0).toLocaleString()} sf
                        </strong>
                        | Pool:{" "}
                        {E.property?.pool === "YES" || E.property?.pool === true
                          ? "Yes"
                          : "No"}
                        {E.property?.poolCage === "YES" ||
                        E.property?.poolCage === true
                          ? ` (caged${E.property?.poolCageSize ? `: ${String(E.property.poolCageSize).toLowerCase()}` : ""})`
                          : ""}
                        <br />
                        Shrubs:{" "}
                        {E.property?.shrubDensity ||
                          E.property?.shrubs ||
                          "--"}{" "}
                        | Trees:{" "}
                        {E.property?.treeDensity || E.property?.trees || "--"} |
                        Complexity:{" "}
                        {E.property?.landscapeComplexity ||
                          E.property?.complexity ||
                          "--"}{" "}
                        | Water:{" "}
                        {E.property?.nearWater &&
                        E.property.nearWater !== "NONE"
                          ? E.property.nearWater.replace(/_/g, " ")
                          : "No"}
                        {E.property?.yearBuilt && (
                          <>
                            <br />
                            Built: {E.property.yearBuilt} |{" "}
                            {E.property?.constructionMaterial} |{" "}
                            {E.property?.foundationType} foundation |{" "}
                            {E.property?.roofType} roof
                          </>
                        )}
                        {roofEvidenceLine(E.engineRequest?.profile) && (
                          <>
                            <br />
                            {roofEvidenceLine(E.engineRequest?.profile)}
                          </>
                        )}
                        {E.property?.estimatedValue && (
                          <>
                            {" "}
                            <br />
                            Estimated value:{" "}
                            <strong className="text-zinc-900">
                              $
                              {Math.round(
                                E.property.estimatedValue,
                              ).toLocaleString()}
                            </strong>
                            {E.property.estimatedValueLow &&
                            E.property.estimatedValueHigh ? (
                              <>
                                ($
                                {Math.round(
                                  E.property.estimatedValueLow,
                                ).toLocaleString()}
                                –$
                                {Math.round(
                                  E.property.estimatedValueHigh,
                                ).toLocaleString()}
                                )
                              </>
                            ) : null}
                          </>
                        )}
                        {E.urgency?.label && (
                          <>
                            <br />
                            <Tag>{E.urgency.label}</Tag>
                          </>
                        )}
                        {E.recurringCustomer && (
                          <Tag>Recurring -15% one-time</Tag>
                        )}
                      </div>{" "}
                    </div>
                    {/* Pricing Modifiers */}
                    {E.modifiers?.length > 0 && (
                      <div className="mb-6">
                        {" "}
                        <SectionTitle>Pricing Modifiers</SectionTitle>{" "}
                        <div className="flex flex-col gap-1">
                          {E.modifiers.map((m, i) => (
                            <div
                              key={i}
                              className={cn(
                                "flex items-center gap-2 px-3 py-1.5 rounded-xs border-hairline",
                                m.type === "up"
                                  ? "border-zinc-300 bg-white"
                                  : m.type === "down"
                                    ? "border-zinc-300 bg-zinc-50"
                                    : "border-zinc-200 bg-white",
                              )}
                            >
                              {" "}
                              <span className="text-14 text-ink-tertiary flex-shrink-0 w-3 text-center">
                                {m.type === "up"
                                  ? "▲"
                                  : m.type === "down"
                                    ? "▼"
                                    : "·"}
                              </span>{" "}
                              <span className="text-14 text-ink-secondary flex-1">
                                {m.label}
                              </span>{" "}
                              <span className="text-14 font-medium text-zinc-900 u-nums">
                                {m.impact != null
                                  ? m.impact >= 0
                                    ? "+$" + m.impact
                                    : "-$" + Math.abs(m.impact)
                                  : "$0"}
                              </span>{" "}
                            </div>
                          ))}
                        </div>{" "}
                      </div>
                    )}

                    <PestProductionDiagnosticsPanel
                      diagnostics={E.productionDiagnostics}
                    />
                    {/* Recurring Programs */}
                    {E.hasRecurring && (
                      <>
                        {" "}
                        <GroupHeader>Recurring Programs</GroupHeader>
                        {R.lawn && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Lawn Care
                              <Tag>
                                {R.lawnMeta?.lsf?.toLocaleString()} sf turf
                              </Tag>
                              {R.lawnMeta?.grassName && (
                                <Tag>{R.lawnMeta.grassName}</Tag>
                              )}
                              {R.lawnMeta?.turfConfidence &&
                                R.lawnMeta.turfConfidence !== "HIGH" && (
                                  <Tag>
                                    {R.lawnMeta.turfConfidence === "LOW"
                                      ? "Low-confidence turf"
                                      : "Estimated turf"}
                                  </Tag>
                                )}
                              {R.lawnMeta?.turfConfidence === "LOW" && (
                                <FieldVerifyTag>FIELD VERIFY</FieldVerifyTag>
                              )}
                            </SectionTitle>{" "}
                            <TierGridV2>
                              {R.lawn.map((t, i) => (
                                <TierRowV2
                                  key={i}
                                  name={t.name}
                                  detail={`${fmt(t.pa)}/app x ${t.v}`}
                                  price={`${fmt(t.mo)}/mo`}
                                  recommended={t.recommended}
                                  dimmed={t.dimmed}
                                  selected={
                                    String(t.v) === String(form.lawnFreq)
                                  }
                                  onSelect={() => {
                                    set("lawnFreq", String(t.v));
                                    doGenerate({ lawnFreq: t.v });
                                  }}
                                />
                              ))}
                            </TierGridV2>{" "}
                          </div>
                        )}
                        {R.pestTiers && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>Pest Control</SectionTitle>{" "}
                            <TierGridV2>
                              {R.pestTiers.map((t, i) => (
                                <TierRowV2
                                  key={i}
                                  name={t.label}
                                  detail={`${fmt(t.pa)}/app x ${t.apps}`}
                                  price={`${fmt(t.mo)}/mo`}
                                  recommended={t.recommended}
                                  dimmed={t.dimmed}
                                  selected={
                                    String(t.apps) === String(form.pestFreq)
                                  }
                                  onSelect={() => {
                                    set("pestFreq", String(t.apps));
                                    doGenerate({ pestFreq: t.apps });
                                  }}
                                />
                              ))}
                            </TierGridV2>
                            {R.pestInitialRoachPrice > 0 && (
                              <div className="text-14 text-ink-secondary mt-1">
                                {R.pestRoachMod === "GERMAN"
                                  ? "German"
                                  : "Native"}{" "}
                                roach initial is added as a one-time knockdown,
                                not a recurring per-visit premium.
                              </div>
                            )}
                          </div>
                        )}
                        {R.ts && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Tree &amp; Shrub
                              <Tag>
                                {R.tsMeta?.eb} sf beds | {R.tsMeta?.et} trees
                              </Tag>
                              {R.tsMeta?.bedAreaIsEstimated && (
                                <FieldVerifyTag>FIELD VERIFY</FieldVerifyTag>
                              )}
                            </SectionTitle>{" "}
                            <TierGridV2>
                              {R.ts.map((t, i) => (
                                <TierRowV2
                                  key={i}
                                  name={t.name}
                                  detail={`${fmt(t.pa)}/app x ${t.v}`}
                                  price={`${fmt(t.mo)}/mo`}
                                  recommended={t.recommended}
                                  dimmed={t.dimmed}
                                />
                              ))}
                            </TierGridV2>{" "}
                          </div>
                        )}
                        {R.injection && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Palm Injection{" "}
                              <Tag>{R.injection.palms} palms</Tag>{" "}
                            </SectionTitle>{" "}
                            <TierGridV2>
                              {" "}
                              <TierRowV2
                                name="Arborjet"
                                detail={
                                  R.injection.detail ||
                                  `${R.injection.palms} palms x $${R.injection.pricePerPalm || 75} x ${R.injection.appsPerYear || 2}/yr`
                                }
                                price={`${fmt(R.injection.mo)}/mo`}
                                recommended
                              />{" "}
                            </TierGridV2>{" "}
                          </div>
                        )}
                        {R.mq && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Mosquito <Tag>Pressure {R.mqMeta?.pr}x</Tag>{" "}
                            </SectionTitle>{" "}
                            <TierGridV2>
                              {R.mq.map((t, i) => {
                                const flags = mosquitoTierSelectionFlags(R, t, i);
                                return (
                                  <TierRowV2
                                    key={i}
                                    name={t.n}
                                    detail={`$${t.pv}/visit x ${t.v}`}
                                    price={`${fmt(t.mo)}/mo`}
                                    recommended={flags.recommended}
                                    dimmed={flags.dimmed}
                                    selected={flags.selected}
                                  />
                                );
                              })}
                            </TierGridV2>{" "}
                          </div>
                        )}
                        {R.tmBait && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Termite Bait{" "}
                              <Tag>
                                {R.tmBait.quoteRequired || R.tmBait.requiresMeasurement
                                  ? "Quote Required"
                                  : `${R.tmBait.sta} sta | ${R.tmBait.perim} ft`}
                              </Tag>{" "}
                            </SectionTitle>{" "}
                            {R.tmBait.quoteRequired || R.tmBait.requiresMeasurement ? (
                              <div className="text-14 text-ink-secondary">
                                Footprint sqft or perimeter LF is required before pricing termite bait.
                              </div>
                            ) : (
                              <>
                                <TierGridV2>
                                  {" "}
                                  {/* Trelona-only menu + station-count
                                      bracket pricing (owner 2026-07-28) —
                                      the retired flat Basic/Premier figures
                                      must never render beside a bracketed
                                      quote total. Renders whichever system
                                      the result actually priced: new quotes
                                      are Trelona, but a replayed pre-change
                                      Advance draft still shows ITS row
                                      (server adapter exposes monMonthly;
                                      bmo is the legacy fallback name). */}
                                  {(() => {
                                    const card = termiteBaitCardDisplay(R.tmBait, fmtInt);
                                    return card.installPrice != null ? (
                                      <TierRowV2
                                        name={card.name}
                                        detail={card.detail}
                                        price={card.price}
                                        recommended
                                      />
                                    ) : null;
                                  })()}{" "}
                                </TierGridV2>{" "}
                                <div className="text-14 text-ink-secondary mt-1">
                                  {termiteBaitCardDisplay(R.tmBait, fmtInt).footer}
                                </div>{" "}
                              </>
                            )}
                          </div>
                        )}
                        {R.rodBaitMo && (
                          <div className="mb-6">
                            {" "}
                            <SectionTitle>
                              Rodent Bait Stations
                            </SectionTitle>{" "}
                            <TierGridV2>
                              {" "}
                              <TierRowV2
                                name={R.rodBait ? "Quarterly" : "Monthly"}
                                detail={R.rodBait
                                  ? `Up to ${R.rodBait.stations} stations`
                                  : `${R.rodBaitSize} property`}
                                price={R.rodBait
                                  ? `$${R.rodBait.perVisit}/application`
                                  : `$${R.rodBaitMo}/mo`}
                                recommended
                              />{" "}
                            </TierGridV2>{" "}
                            <div className="text-14 text-ink-secondary mt-1">
                              {rodentBaitPolicyNote(E)}
                            </div>{" "}
                          </div>
                        )}
                      </>
                    )}

                    {/* One-Time Services */}
                    {E.hasOneTime && (
                      <>
                        {" "}
                        <GroupHeader>One-Time Services</GroupHeader>
                        {E.oneTime.items.map((item, i) => {
                          if (item.name === "Top Dressing" && R.tdTiers) {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  Top Dressing
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {R.tdTiers.map((t, j) => (
                                    <TierRowV2
                                      key={j}
                                      name={t.name}
                                      detail={t.detail}
                                      price={t.quoteRequired ? "Quote Required" : fmtInt(t.price)}
                                    />
                                  ))}
                                </TierGridV2>{" "}
                              </div>
                            );
                          }
                          if (item.name === "Trenching" && R.trench) {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  Trenching
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {item.productLabel && (
                                    <TierRowV2
                                      name="Product"
                                      detail={`${item.productLabel} | ${item.applicationRate || "standard"} | ${item.trenchDepthFt || 1} ft`}
                                      price={item.activeIngredient || ""}
                                    />
                                  )}
                                  {" "}
                                  <TierRowV2
                                    name="Treatment"
                                    detail={item.detail}
                                    price={fmtInt(item.price)}
                                  />{" "}
                                  {item.productSurcharge > 0 && (
                                    <TierRowV2
                                      name="Product Premium"
                                      detail="Premium product/rate surcharge"
                                      price={`+$${item.productSurcharge}`}
                                    />
                                  )}
                                  {item.warrantyAdder > 0 && (
                                    <TierRowV2
                                      name="Warranty"
                                      detail={TRENCHING_WARRANTY_LABELS[item.warrantyTier] || item.warrantyTier || "Warranty"}
                                      price={`+$${item.warrantyAdder}`}
                                    />
                                  )}
                                  <TierRowV2
                                    name="Renewal"
                                    {...trenchingRenewalTierDisplay(item)}
                                    dimmed
                                  />{" "}
                                </TierGridV2>{" "}
                                <div className="text-14 text-ink-secondary italic mt-1">
                                  Best scheduled before rainy season (Apr-May)
                                </div>{" "}
                                {item.warningText && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    {item.warningText}
                                  </div>
                                )}
                                {item.allocatedChemicalCost !== undefined && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    Internal: {item.finishedGallons} gal | {item.productOz} oz | Chemical ${item.allocatedChemicalCost}
                                    {item.labelConfirmed ? " | Label confirmed" : " | Label review required"}
                                  </div>
                                )}
                              </div>
                            );
                          }
                          if (item.name === "Bora-Care") {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  Bora-Care Attic
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                  {item.atticIsEstimated && (
                                    <FieldVerifyTag>
                                      FIELD VERIFY ATTIC
                                    </FieldVerifyTag>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {" "}
                                  <TierRowV2
                                    name="Treatment"
                                    detail={item.detail}
                                    price={fmtInt(item.price)}
                                  />{" "}
                                </TierGridV2>{" "}
                                <div className="text-14 text-ink-secondary italic mt-1">
                                  Best time: Oct-Mar (cooler attic temps)
                                </div>{" "}
                              </div>
                            );
                          }
                          if (item.name === "Pre-Slab") {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  {item.displayName || "Pre-Slab Termiticide Treatment"}
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {item.productLabel && (
                                    <TierRowV2
                                      name="Product"
                                      detail={item.productLabel}
                                      price={item.activeIngredient || ""}
                                    />
                                  )}
                                  {" "}
                                  <TierRowV2
                                    name="Treatment"
                                    detail={item.detail}
                                    price={fmtInt(item.basePrice || item.price)}
                                  />
                                  {item.warrAdd > 0 && (
                                    <TierRowV2
                                      name="5yr Warranty"
                                      detail="Extended transferable"
                                      price="+$200"
                                    />
                                  )}
                                </TierGridV2>
                                {!item.warrAdd && String(item.warrantyTier || "BASIC").toUpperCase() !== "NONE" && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    {item.warrantyStatus || "No extended warranty selected"}
                                  </div>
                                )}
                                {!item.warrAdd && String(item.warrantyTier || "").toUpperCase() === "NONE" && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    No warranty selected
                                  </div>
                                )}
                                {item.warningText && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    {item.warningText}
                                  </div>
                                )}
                                <div className="text-14 text-ink-secondary mt-1">
                                  Certificate of Compliance required{item.labelConfirmed ? " | Label confirmed" : " | Label review required"}
                                  {item.productCost !== undefined && item.rawPrice !== undefined
                                    ? ` | ${item.preSlabJobContextLabel || item.jobContext || "Standalone"} | ${item.productOz} oz | Allocated material $${item.productCost.toFixed(2)} | Raw $${item.rawPrice} | Floor $${item.contextualFloor || item.priceBeforeVolumeDiscount}`
                                    : ""}
                                </div>
                              </div>
                            );
                          }
                          if (item.name === "Foam Drill") {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  Foam Drill
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {" "}
                                  <TierRowV2
                                    name={item.tierName}
                                    detail={item.detail}
                                    price={fmtInt(item.price)}
                                  />{" "}
                                </TierGridV2>{" "}
                                <div className="text-14 text-ink-secondary mt-1">
                                  For localized drywood, wall voids, door/window
                                  frames
                                </div>{" "}
                              </div>
                            );
                          }
                          if (item.name === "Plugging") {
                            return (
                              <div key={i} className="mb-6">
                                {" "}
                                <SectionTitle>
                                  Plugging
                                  {E.isRecurringCustomer && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                                </SectionTitle>{" "}
                                <TierGridV2>
                                  {" "}
                                  <TierRowV2
                                    name={item.spacing}
                                    detail={item.detail}
                                    price={fmtInt(item.price)}
                                  />{" "}
                                </TierGridV2>
                                {item.warn6 && (
                                  <div className="text-14 text-ink-secondary mt-1">
                                    Sod may be more cost-effective at 6"
                                  </div>
                                )}
                              </div>
                            );
                          }
                          const nameMap = {
                            "OT Pest": "One-Time Pest",
                            "OT Mosquito": "One-Time Mosquito",
                            "German Roach": "German Roach Initial",
                            "German Roach Initial": "German Roach Initial",
                            "Native Roach Initial": "Native Roach Initial",
                            "Initial German Roach Knockdown":
                              "Initial German Roach Knockdown",
                            "Initial Native Roach Knockdown":
                              "Initial Native Roach Knockdown",
                          };
                          const displayName = item.lawnType
                            ? `One-Time Lawn (${item.lawnType})`
                            : nameMap[item.name] || item.name;
                          const isGeneralOneTimePest =
                            item.service === "one_time_pest" || item.name === "OT Pest";
                          return (
                            <div key={i} className="mb-6">
                              {" "}
                              <SectionTitle>
                                {displayName}
                                {E.isRecurringCustomer &&
                                  recurringDiscountApplies(item) && (
                                    <DiscBadge>-15%</DiscBadge>
                                  )}
                              </SectionTitle>{" "}
                              <TierGridV2>
                                {" "}
                                <TierRowV2
                                  name={
                                    item.lawnType ||
                                    (isGeneralOneTimePest
                                      ? "Full Spray"
                                      : item.name === "OT Mosquito"
                                        ? "Event Spray"
                                        : item.service ===
                                              "pest_initial_roach" ||
                                            item.name === "German Roach" ||
                                            item.name ===
                                              "German Roach Initial" ||
                                            item.name === "Native Roach Initial"
                                          ? "Initial"
                                          : item.name === "Trapping"
                                            ? "Trapping"
                                            : areaAddOnRowLabel(item, "Standalone"))
                                  }
                                  detail={item.detail}
                                  price={<PerApplicationPrice item={item} amount={fmtInt(item.price)} />}
                                />{" "}
                              </TierGridV2>{" "}
                              {item.priceOverridden && (
                                <div className="text-14 text-ink-secondary mt-1">
                                  {item.service === "pest_initial_roach"
                                    ? `Fee manually overridden — engine bracket price is ${fmtInt(item.bracketPrice)}.`
                                    : `Price manually overridden — engine price is ${fmtInt(item.enginePrice ?? item.engineTotal)}.${item.priceOverrideReason ? ` Reason: ${item.priceOverrideReason}` : ""}`}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </>
                    )}

                    {/* Specialty Pest */}
                    {E.specItems && E.specItems.length > 0 && (
                      <>
                        {" "}
                        <GroupHeader>Specialty Pest</GroupHeader>{" "}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 mb-6">
                          {E.specItems.map((s, i) => (
                            <div
                              key={i}
                              className="bg-white border-hairline border-zinc-200 rounded-sm p-4"
                            >
                              {" "}
                              <div className="text-14 font-medium text-ink-secondary mb-1">
                                {s.name}
                              </div>{" "}
                              <div className="text-18 font-medium text-zinc-900 u-nums">
                                {s.quoteRequired ? "Quote Required" : s.onProg ? "$0 — Included" : fmtInt(s.price)}
                              </div>{" "}
                              {serviceDetailText(s) && (
                                <div className="text-14 text-ink-secondary mt-1">
                                  {serviceDetailText(s)}
                                </div>
                              )}{" "}
                              {s.priceOverridden && (
                                <div className="text-14 text-ink-secondary mt-1">
                                  Price manually overridden — engine price is {fmtInt(s.enginePrice ?? s.engineTotal)}.
                                  {s.priceOverrideReason ? ` Reason: ${s.priceOverrideReason}` : ""}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>{" "}
                      </>
                    )}
                    {(() => {
                      // Report-only low-margin signals (owner ruling
                      // 2026-07-17: margins are surfaced, never enforced) —
                      // rendered alongside the engine's pricing metadata so
                      // the owner sees "this looks low" before sending.
                      const marginNotes = collectMarginReviewNotes(E);
                      const pm = E.pricingMetadata || {};
                      const hasNotes =
                        pm.skippedServices?.length > 0 ||
                        pm.warnings?.length > 0 ||
                        pm.manualReviewReasons?.length > 0 ||
                        marginNotes.length > 0;
                      if (!hasNotes) return null;
                      return (
                        <div className="mb-6 p-3 bg-zinc-50 border-hairline border-zinc-300 rounded-sm text-14 text-zinc-900">
                          <div className="font-medium mb-1">Pricing Review Notes</div>
                          {(pm.skippedServices || []).map((item, i) => (
                            <div key={`skip-${i}`} className="text-ink-secondary">
                              {item.skippedReason === "recurring_pest_initial_roach_already_covers_regular_roach"
                                ? "Skipped standalone native cockroach charge because recurring pest already includes the Cockroach Treatment."
                                : item.skippedReason}
                            </div>
                          ))}
                          {(pm.warnings || []).map((warning, i) => (
                            <div key={`warning-${i}`} className="text-ink-secondary">
                              {warning}
                            </div>
                          ))}
                          {(pm.manualReviewReasons || []).map((reason, i) => (
                            <div key={`manual-review-${i}`} className="text-ink-secondary">
                              {humanizeQuoteReason(reason)}
                            </div>
                          ))}
                          {marginNotes.map((note, i) => (
                            <div key={`margin-${i}`} className="text-zinc-900 font-medium">
                              {note}
                            </div>
                          ))}
                        </div>
                      );
                    })()}

                    {/* The misting plan is flat and outside the WaveGuard count, so a misting-only
                        estimate has serviceCount 0 and no bundle card. With another service the bundle
                        card already lists the plan row. An oversize quote has no totals at all. */}
                    {E.recurring.serviceCount === 0
                      && (E.recurring.services || []).some((x) => x.service === "mosquito_misting") && (
                      <div data-testid="misting-plan" className="bg-zinc-50 border-hairline border-zinc-300 rounded-sm p-5 mb-6">
                        <div className="text-18 font-medium text-zinc-900">Mosquito misting system</div>
                        <div className="grid grid-cols-[1fr_auto] gap-y-1 gap-x-4 text-14 mt-3 p-3 bg-white rounded-xs border-hairline border-zinc-200">
                          {E.recurring.services.filter((x) => x.service === "mosquito_misting").map((x, i) => (
                            <React.Fragment key={i}>
                              <div className="text-ink-secondary">
                                <div>{x.displayName || x.name}</div>
                                {serviceDetailText(x) && (
                                  <div className="text-14 text-ink-tertiary leading-snug mt-0.5">{serviceDetailText(x)}</div>
                                )}
                                {mistingReasonNotes(x).map((note) => (
                                  <div key={note} className="text-14 text-ink-tertiary leading-snug mt-0.5">{note}</div>
                                ))}
                              </div>
                              <div className="text-zinc-900 text-right u-nums">
                                {x.quoteRequired ? "Quote Required" : `${fmt(x.mo)}/mo`}
                              </div>
                            </React.Fragment>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Bundle + Totals */}
                    {(E.recurring.serviceCount > 0 ||
                      Number(E.recurring.monthlyTotal) > 0 ||
                      E.oneTime.total > 0 ||
                      E.recurring.rodentBaitMo > 0 ||
                      E.recurring.palmInjectionMo > 0) && (
                      <>
                        {" "}
                        <div className="h-px bg-zinc-200 my-4" />
                        {E.recurring.serviceCount > 0 && (
                          <div className="bg-zinc-50 border-hairline border-zinc-300 rounded-sm p-5 mb-6">
                            {" "}
                            <div className="text-18 font-medium text-zinc-900">
                              {E.recurring.serviceCount}-service bundle
                            </div>{" "}
                            <div className="text-14 text-ink-secondary mt-0.5">
                              {E.recurring.serviceCount} recurring service
                              {E.recurring.serviceCount > 1 ? "s" : ""} —{" "}
                              {Math.round(E.recurring.discount * 100)}% bundle
                              discount
                            </div>
                            {E.recurring.savings > 0 && (
                              <div className="text-zinc-900 text-14 font-medium mt-1">
                                Bundling saves{" "}
                                <span className="u-nums">
                                  {fmt(E.recurring.savings)}
                                </span>
                                /year
                              </div>
                            )}
                            <div className="grid grid-cols-[1fr_auto] gap-y-1 gap-x-4 text-14 mt-3 p-3 bg-white rounded-xs border-hairline border-zinc-200">
                              {E.recurring.services.map((s, i) => (
                                <React.Fragment key={i}>
                                  {" "}
                                  <div className="text-ink-secondary">
                                    {" "}
                                    <div>{s.displayName || s.name}</div>
                                    {/* A manual-quote row also names its reason in words, as the one-time
                                        list does; priced rows keep their plain detail line. */}
                                    {(s.quoteRequired ? serviceDetailText(s) : s.detail) && (
                                      <div className="text-14 text-ink-tertiary leading-snug mt-0.5">
                                        {s.quoteRequired ? serviceDetailText(s) : s.detail}
                                      </div>
                                    )}
                                    {mistingReasonNotes(s).map((note) => (
                                      <div key={note} className="text-14 text-ink-tertiary leading-snug mt-0.5">{note}</div>
                                    ))}
                                  </div>{" "}
                                  <div className="text-zinc-900 text-right u-nums">
                                    {/* A manual-quote row (an oversize misting layout) carries mo 0 as a
                                        placeholder; never show an unpriced system as free (pre-push P1). */}
                                    {s.quoteRequired ? "Quote Required" : `${fmt(s.mo)}/mo`}
                                  </div>{" "}
                                </React.Fragment>
                              ))}
                              <div className="font-medium text-zinc-900 border-t border-hairline border-zinc-200 pt-1 mt-1">
                                Total before discount
                              </div>{" "}
                              <div className="font-medium border-t border-hairline border-zinc-200 pt-1 mt-1 text-right text-zinc-900 u-nums">
                                {fmt(
                                  Math.round(
                                    (E.recurring.annualBeforeDiscount / 12) *
                                      100,
                                  ) / 100,
                                )}
                                /mo
                              </div>
                              {E.recurring.discount > 0 && (
                                <>
                                  {" "}
                                  <div className="text-ink-secondary">
                                    {E.recurring.waveGuardTier} discount (-
                                    {Math.round(E.recurring.discount * 100)}%)
                                  </div>{" "}
                                  <div className="text-zinc-900 text-right u-nums">
                                    -
                                    {fmt(
                                      Math.round(
                                        (E.recurring.savings / 12) * 100,
                                      ) / 100,
                                    )}
                                    /mo
                                  </div>{" "}
                                </>
                              )}
                              <div className="font-medium text-zinc-900">
                                Your monthly rate
                              </div>{" "}
                              <div className="font-medium text-zinc-900 text-right u-nums">
                                {fmt(E.recurring.monthlyTotal)}/mo
                              </div>{" "}
                            </div>{" "}
                          </div>
                        )}
                        {/* Grand totals */}
                        <div className="bg-white border-hairline border-zinc-900 rounded-sm p-5">
                          {E.recurring.serviceCount > 0 && (
                            <div className="flex justify-between items-center py-1.5 text-14">
                              {" "}
                              <span className="text-ink-secondary">
                                Recurring (after bundle)
                              </span>{" "}
                              <span className="font-medium text-zinc-900 u-nums">
                                {fmt(E.recurring.annualAfterDiscount)}/yr (
                                {fmt(E.recurring.monthlyTotal)}/mo)
                              </span>{" "}
                            </div>
                          )}
                          {/* Legacy scalar-only results only — a 2026-08-29+
                              rodent_bait services row is already inside the
                              recurring totals (codex #3591 r7). */}
                          {E.recurring.rodentBaitMo > 0
                            && !(E.recurring.services || []).some((s) => (s.service || '') === 'rodent_bait') && (
                            <div className="flex justify-between items-center py-1.5 text-14">
                              {" "}
                              <span className="text-ink-secondary">
                                Rodent bait (separate)
                              </span>{" "}
                              <span className="font-medium text-zinc-900 u-nums">
                                {fmtInt(E.recurring.rodentBaitMo * 12)}/yr ($
                                {E.recurring.rodentBaitMo}/mo)
                              </span>{" "}
                            </div>
                          )}
                          {E.recurring.palmInjectionMo > 0 && (
                            <div className="flex justify-between items-center py-1.5 text-14">
                              {" "}
                              <span className="text-ink-secondary">
                                Palm injection (separate)
                              </span>{" "}
                              <span className="font-medium text-zinc-900 u-nums">
                                {fmtInt(
                                  E.recurring.palmInjectionAnn ||
                                    E.recurring.palmInjectionMo * 12,
                                )}
                                /yr ({fmt(E.recurring.palmInjectionMo)}/mo)
                              </span>{" "}
                            </div>
                          )}
                          {E.manualDiscount &&
                            (E.manualDiscount.recurringAmount ??
                              E.manualDiscount.amount) > 0 && (
                              <div className="flex justify-between items-center py-1.5 text-14">
                                {" "}
                                <span className="text-ink-secondary">
                                  {E.manualDiscount.label ||
                                    (E.manualDiscount.type === "PERCENT"
                                      ? `Discount (${E.manualDiscount.value}%)`
                                      : `Discount`)}
                                </span>{" "}
                                <span className="font-medium text-zinc-900 u-nums">
                                  -
                                  {fmt(
                                    E.manualDiscount.recurringAmount ??
                                      E.manualDiscount.amount,
                                  )}
                                  /yr
                                </span>{" "}
                              </div>
                            )}
                          {E.oneTime.tmInstall > 0 && (
                            <div className="flex justify-between items-center py-1.5 text-14">
                              {" "}
                              <span className="text-ink-secondary">
                                {`Termite bait install (${termiteBaitSystemLabel(
                                  R.tmBait?.selectedSystem ||
                                    R.tmBait?.system ||
                                    form.termiteBaitSystem,
                                )})`}
                              </span>{" "}
                              <span className="font-medium text-zinc-900 u-nums">
                                {fmtInt(E.oneTime.tmInstall)}
                              </span>{" "}
                            </div>
                          )}
                          {E.oneTime.otSubtotal > 0 && (
                            <>
                              {" "}
                              <div className="flex justify-between items-center py-2 text-14 border-t border-hairline border-zinc-200 mt-1.5">
                                {" "}
                                <span className="font-medium text-zinc-900">
                                  One-Time Services
                                </span>{" "}
                                <span className="font-medium text-zinc-900 u-nums">
                                  {fmtInt(
                                    E.oneTime.otSubtotal +
                                      (E.manualDiscount?.oneTimeAmount || 0),
                                  )}
                                </span>{" "}
                              </div>
                              {E.oneTime.items.map((item, i) => (
                                <div
                                  key={i}
                                  className="flex justify-between items-start gap-3 py-0.5 pl-4 text-14 text-ink-secondary"
                                >
                                  {" "}
                                  <span>
                                    {" "}
                                    <span>
                                      {item.name}
                                      {item.waivedWithPrepay ? (
                                        <span className="text-14 text-ink-tertiary ml-1">
                                          waived with annual prepay
                                        </span>
                                      ) : (
                                        ""
                                      )}
                                    </span>
                                    {item.detail && (
                                      <span className="block text-14 text-ink-tertiary leading-snug mt-0.5">
                                        {item.detail}
                                      </span>
                                    )}
                                  </span>{" "}
                                  <span className="text-14 u-nums">
                                    {fmtInt(item.price)}
                                  </span>{" "}
                                </div>
                              ))}
                              {E.oneTime.specItems.map((s, i) => (
                                <div
                                  key={`sp-${i}`}
                                  className="flex justify-between items-start gap-3 py-0.5 pl-4 text-14 text-ink-secondary"
                                >
                                  {" "}
                                  <span>
                                    {s.name}
                                    {serviceDetailText(s) && (
                                      <span className="block text-14 text-ink-tertiary leading-snug mt-0.5">
                                        {serviceDetailText(s)}
                                      </span>
                                    )}
                                  </span>{" "}
                                  <span className="text-14 u-nums">
                                    {s.quoteRequired ? "Quote Required" : fmtInt(s.price)}
                                  </span>{" "}
                                </div>
                              ))}
                              {E.manualDiscount &&
                                E.manualDiscount.oneTimeAmount > 0 && (
                                  <div className="flex justify-between items-start gap-3 py-0.5 pl-4 text-14 text-ink-secondary">
                                    {" "}
                                    <span>
                                      {E.manualDiscount.label ||
                                        (E.manualDiscount.type === "PERCENT"
                                          ? `Discount (${E.manualDiscount.value}%)`
                                          : `Discount`)}{" "}
                                      <span className="text-14 text-ink-tertiary">
                                        (one-time)
                                      </span>
                                    </span>{" "}
                                    <span className="text-14 u-nums">
                                      -{fmtInt(E.manualDiscount.oneTimeAmount)}
                                    </span>{" "}
                                  </div>
                                )}
                            </>
                          )}
                          {E.firstVisitDiscount && E.firstVisitDiscount.amount > 0 && (
                            <div
                              className="py-1 text-14 text-emerald-700"
                              data-testid="summary-first-visit-discount"
                            >
                              <div className="flex justify-between items-start gap-3">
                                <span>
                                  {E.firstVisitDiscount.label || "First-visit discount"}{" "}
                                  <span className="text-14 text-ink-tertiary">(first bill only)</span>
                                </span>
                                <span className="text-14 font-medium u-nums">
                                  -{fmt(E.firstVisitDiscount.amount)}
                                </span>
                              </div>
                              {E.firstVisitDiscount.capped && (
                                <div className="text-12 text-amber-800 mt-0.5">
                                  Capped at first-bill total ({fmt(E.firstVisitDiscount.amount)}) — excess does not carry to visits 2+.
                                </div>
                              )}
                            </div>
                          )}
                          <div className="flex justify-between items-center py-3 text-18 font-medium border-t-2 border-zinc-900 mt-2">
                            {" "}
                            <span className="text-zinc-900">
                              Year 1 Total
                            </span>{" "}
                            <span className="font-medium text-zinc-900 u-nums">
                              {fmt(E.totals.year1)}
                            </span>{" "}
                          </div>{" "}
                          <div className="flex justify-between items-center py-1.5 text-14">
                            {" "}
                            <span className="text-ink-secondary">
                              Year 2+ Annual
                            </span>{" "}
                            <span className="font-medium text-zinc-900 u-nums">
                              {fmt(E.totals.year2)}/yr ({fmt(E.totals.year2mo)}
                              /mo)
                            </span>{" "}
                          </div>{" "}
                        </div>{" "}
                      </>
                    )}
                      </div>
                    </details>
                  </div>{" "}
                </Card>{" "}
              </EstimateErrorBoundary>
            )}
          </aside>{" "}
        </div>{" "}
      </div>{" "}
      </UiSurface>
    </FormCtx.Provider>
  );
}
