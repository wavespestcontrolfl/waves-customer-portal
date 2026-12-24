import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import PublicLoadError from '../components/PublicLoadError';
import { showCustomerAlert } from '../components/brand/CustomerDialogHost';
import { canSaveNative, isNativeApp, saveUrlNative } from '../native/nativeFile';
import { AccountHomeLink, signedInSafe } from '../components/brand/BackToAccount';
import MarkedPhotoCard from '../components/report/MarkedPhotoCard';
import LiveServicePhotosCard, { BottomFieldPhotosCard } from '../components/report/LiveServicePhotosCard';
import ProgressSliderCard from '../components/lawn/ProgressSliderCard';
import ReportRelevanceSection from '../components/report/ReportRelevanceCards';
import PoisonControlCopy, { applicatorIdLine } from '../components/report/PoisonControlCopy';
import { PrintContext as LawnPrintContext } from '../components/report/lawnV2/lawnPrintContext';
import { LawnLayoutSwitch, alsoSteps, lawnLayoutActive, lawnLayoutStatusData, lawnTodaysResult, reentryIsTimed, reentryRow, withoutRepeatedAppliedCard } from '../components/report/lawnV2/lawnLayoutRules';
import { usePrintRequested } from '../components/report/usePrintRequested';
import '../components/report/lawnV2/lawnStory.css';
import './ReportViewPage.css';
import ReportText, { reportSectionsForText } from '../components/report/ReportSections';
import { COCKROACH_V2_DASHBOARD_FIELD_KEYS } from '../components/report/cockroachV2/fieldKeys';
import { TERMITE_V2_DASHBOARD_FIELD_KEYS } from '../components/report/termiteV2/fieldKeys';
import { isProductApplication, reportHasRodenticide } from '../lib/product-application';
import { formatApplicationRate, formatApplicationTotal, formatLabeledFact } from './serviceReportCleanup';
import { isLawnFindingSelection } from '../lib/lawn-completion';
import { serviceCompletionChoicesFor } from '../lib/service-completion-choices';
import { sanitizeReentryCopy } from '../lib/sanitizeReentryCopy';
import {
  CheckCircle2,
  Clock,
  Cloud,
  CloudRain,
  CloudSun,
  Eye,
  Home,
  FileCheck2,
  Lock,
  MapPin,
  Printer,
  Route,
  Share2,
  Sun,
  Wind,
  Download,
} from 'lucide-react';
import {
  COLORS as B,
  FONTS,
} from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import {
  DOC_COLUMN_MAX,
  DOC_FONT,
  FW,
  LH,
  SP,
  docTransition,
} from '../theme-doc';
import { CustomerColumn, PublicStateCard } from '../components/brand';
import CustomerReportHeader, { usesSharedReportTemplate } from '../components/report/CustomerReportHeader';
import { useWavesShell } from '../components/brand/WavesShellContext';
import { useGlassSurface } from '../glass/glass-engine';
import PestPressureCard from '../components/PestPressureCard';
import { etDateString } from '../lib/timezone';
import TREATMENT_AREA_SCOPES from '../../../shared/treatment-area-scopes.json';
import ActivityCard from '../components/ActivityCard';
import { WAVES_PRODUCTS_SAFETY_URL } from '../constants/business';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';
import { reportGreetingFirstName } from '../lib/reportGreeting';
import { adminLoginUrl, PREVIEW_SIGN_IN_CODES } from '../utils/admin-fetch';
import createPreloadablePanel from '../components/report/createPreloadablePanel';
import TracedTreatmentZoneMap from '../components/report/panels/tracedMapPanel';
import {
  API_BASE,
  PREVIEW_REPORT_TOKEN,
  SERVICE_REPORT_TIME_ZONE,
  actionButtonStyle,
  applicationProductName,
  applicationZoneIds,
  calendarDateFromDateOnlyValue,
  formatDate,
  formatEnumLabel,
  formatPressureIndex,
  formatShortDate,
  formatTimelineDate,
  lawnPhotoAlt,
  recommendedFinding,
  reserviceAsksView,
  reserviceCardView,
  staffViewTokens,
  trackReportEvent,
  uniqueStrings,
} from '../components/report/panels/reportPanelUtils';
import {
  coverageStatusConfig,
  normalizeServiceCoverage,
  tracedVariantFallback,
} from '../components/report/panels/serviceCoverageModel';
import { PestLeadBody, PestLeadHeaderCard, PestLeadSwitch, pestLeadOrderActive } from '../components/report/pestV2/PestLeadLayout';
import BoraCareReportCard, { isBoraCareApplication, resolveBoraCareAreaLabel } from '../components/report/boracare/BoraCareReportCard';
import ReserviceLead, { reserviceLeadView } from '../components/report/pestV2/ReserviceLead';

export {
  formatDate,
  formatShortDate,
  lawnPhotoAlt,
  normalizeServiceCoverage,
  reserviceAsksView,
  reserviceCardView,
};

const ServiceReportDocument = createPreloadablePanel(() => import('./ServiceReportDocument'));
const LawnReportV2Section = createPreloadablePanel(() => import('../components/report/lawnV2/LawnReportV2Section'));
const PreloadableLawnNewSodCard = createPreloadablePanel(() => import('../components/report/lawnV2/LawnNewSodCard'));
const LawnLayoutBody = createPreloadablePanel(() => import('../components/report/lawnV2/LawnLayout'), (m) => m.LawnLayoutBody);
const LawnYourPartCard = createPreloadablePanel(() => import('../components/report/lawnV2/LawnLayout'), (m) => m.LawnYourPartCard);
const LawnLeadCard = createPreloadablePanel(() => import('../components/report/lawnV2/LawnReportV2'), (m) => m.LawnLeadCard);
const LawnVisitTimeline = createPreloadablePanel(() => import('../components/report/lawnV2/LawnReportV2'), (m) => m.LawnVisitTimeline);
const LawnWateringBanner = createPreloadablePanel(() => import('../components/report/lawnV2/LawnReportV2'), (m) => m.LawnWateringBanner);
const PestReportV2Section = createPreloadablePanel(() => import('../components/report/pestV2/PestReportV2Section'));
const PestCustomerConcern = createPreloadablePanel(() => import('../components/report/pestV2/PestReportV2'), (m) => m.PestCustomerConcern);
const MosquitoReportV2Section = createPreloadablePanel(() => import('../components/report/mosquitoV2/MosquitoReportV2Section'));
const TermiteReportV2Section = createPreloadablePanel(() => import('../components/report/termiteV2/TermiteReportV2Section'));
const CockroachReportV2Section = createPreloadablePanel(() => import('../components/report/cockroachV2/CockroachReportV2Section'));
const TreeShrubReportV2Section = createPreloadablePanel(() => import('../components/report/treeShrubV2/TreeShrubReportV2Section'));
const PreloadableStationMapCard = createPreloadablePanel(() => import('../components/StationMapCard'), (m) => m.StationMapCard);
const ReferralShareCard = createPreloadablePanel(() => import('../components/referral/ReferralShareCard'));
const PreloadableServiceCoverageCard = createPreloadablePanel(() => import('../components/report/panels/ServiceCoverageSection'), (m) => m.ServiceCoverageCard);
const PreloadableLawnAssessmentCard = createPreloadablePanel(() => import('../components/report/panels/LegacyLawnPanels'), (m) => m.LawnAssessmentCard);
const PreloadableLawnMowingHeight = createPreloadablePanel(() => import('../components/report/panels/LegacyLawnPanels'), (m) => m.LawnMowingHeight);
const PreloadableLawnProtocolCard = createPreloadablePanel(() => import('../components/report/panels/LegacyLawnPanels'), (m) => m.LawnProtocolCard);
const PreloadableLawnProgramOverviewCard = createPreloadablePanel(() => import('../components/report/panels/LegacyLawnPanels'), (m) => m.LawnProgramOverviewCard);
const PreloadablePressureTrendCard = createPreloadablePanel(() => import('../components/report/panels/PressureTrendCard'));
const PreloadableReserviceReportCard = createPreloadablePanel(() => import('../components/report/panels/ReserviceReportPanels'));
const PreloadableFloatingAskWaves = createPreloadablePanel(() => import('../components/report/panels/FloatingAskWaves'));
const PreloadableTodaysResultCard = createPreloadablePanel(() => import('../components/report/panels/TypedReportPanels'), (m) => m.TodaysResultCard);
const PreloadableTypedFindingsCard = createPreloadablePanel(() => import('../components/report/panels/TypedReportPanels'), (m) => m.TypedFindingsCard);
const PreloadableTypedVisitTimelineCard = createPreloadablePanel(() => import('../components/report/panels/TypedReportPanels'), (m) => m.TypedVisitTimelineCard);
const PreloadableCompanionSectionHeader = createPreloadablePanel(() => import('../components/report/panels/TypedReportPanels'), (m) => m.CompanionSectionHeader);
const PreloadableCrossSellCard = createPreloadablePanel(() => import('../components/report/panels/CrossSellCard'));
const PreloadablePendingAgreementBanner = createPreloadablePanel(() => import('../components/report/panels/PendingAgreementBanner'));
const PreloadableCommercialPartnerSection = createPreloadablePanel(() => import('../components/report/commercialV2/CommercialPartnerSection'));
const PreloadableSpecialtyReportSection = createPreloadablePanel(() => import('../components/report/specialtyV2/SpecialtyReportSection'));
const PreloadableSmsReportPreview = createPreloadablePanel(() => import('../components/report/panels/SmsReportPreview'));
const PreloadablePreviewBanner = createPreloadablePanel(() => import('../components/report/panels/PreviewBanner'));

function isNewSodEligible(data, mode) {
  const card = data?.lawnNewSod;
  return mode === 'live' && Boolean(card) && typeof card.title === 'string' && Array.isArray(card.items) && card.items.length > 0;
}

function isStationMapEligible(stationMap) {
  return Boolean(stationMap?.available && Array.isArray(stationMap.stations) && stationMap.stations.length > 0 && stationMap.image?.url);
}

function LawnNewSodCard(props) {
  if (!isNewSodEligible(props.data, props.mode)) return null;
  return <PreloadableLawnNewSodCard {...props} />;
}

function StationMapCard(props) {
  if (!isStationMapEligible(props.stationMap)) return null;
  return <PreloadableStationMapCard {...props} />;
}

function ServiceCoverageCard(props) {
  if (!props.coverage?.enabled && !props.tracedMap?.snapshotUrl) return null;
  return <PreloadableServiceCoverageCard {...props} />;
}

function LawnAssessmentCard(props) {
  if (!props.assessment?.scores) return null;
  return <PreloadableLawnAssessmentCard {...props} />;
}

function LawnMowingHeight(props) {
  if (!props.mowing || props.mowing.heightIn == null) return null;
  return <PreloadableLawnMowingHeight {...props} />;
}

function LawnProtocolCard(props) {
  if (!props.protocol?.window) return null;
  return <PreloadableLawnProtocolCard {...props} />;
}

function LawnProgramOverviewCard(props) {
  if (!props.context) return null;
  return <PreloadableLawnProgramOverviewCard {...props} />;
}

function PressureTrendCard(props) {
  if (!props.context) return null;
  return <PreloadablePressureTrendCard {...props} />;
}

export function ReserviceReportCard(props) {
  if (props.mode !== 'live' || (!props.data?.reserviceAsksReport && !props.data?.reserviceReportCard)) return null;
  return <PreloadableReserviceReportCard {...props} />;
}

function FloatingAskWaves({ mode, token, serviceLine, data }) {
  if (mode !== 'live') return null;
  return <PreloadableFloatingAskWaves mode={mode} token={token} prompts={reportAskPrompts(data, serviceLine)} />;
}

function TodaysResultCard(props) {
  if (!props.typedReport?.todaysResult?.headline) return null;
  return <PreloadableTodaysResultCard {...props} />;
}

function TypedFindingsCard(props) {
  if (!Array.isArray(props.typedReport?.findings) || !props.typedReport.findings.length) return null;
  return <PreloadableTypedFindingsCard {...props} />;
}

function TypedVisitTimelineCard(props) {
  if (!Array.isArray(props.timeline?.visits) || props.timeline.visits.filter(Boolean).length < 2) return null;
  return <PreloadableTypedVisitTimelineCard {...props} />;
}

function CompanionSectionHeader(props) {
  if (!props.companion) return null;
  return <PreloadableCompanionSectionHeader {...props} />;
}

function isCommercialPartnerData(data) {
  return Boolean(data?.commercialPartner?.enabled);
}

function reentryKeepAwayLine(data) {
  return isCommercialPartnerData(data)
    ? 'Keep staff and guests away from treated zones until they are ready.'
    : 'Keep pets and people away from treated zones until they are ready.';
}

function pendingTargetActionLabel(data, areaLabel) {
  return isCommercialPartnerData(data)
    ? `Follow your technician's timing and keep staff and guests off wet treated ${areaLabel} until dry.`
    : `Follow your technician's timing and keep people and pets off wet treated ${areaLabel} until dry.`;
}

function safetySectionHeading(commercialMode) {
  return commercialMode ? 'Safety & re-entry' : 'Pets & kids';
}

function shouldShowStandaloneStationMap(data, mode) {
  return mode === 'live'
    && !isCommercialPartnerData(data)
    && !(data.termiteReportV2 && data.stationMap?.program === 'termite');
}

function CommercialPartnerLiveSlot({ data, token, mode }) {
  if (mode !== 'live' || !isCommercialPartnerData(data)) return null;
  return (
    <PreloadableCommercialPartnerSection
      commercialPartner={data.commercialPartner}
      stationMap={data.stationMap}
      token={token}
      live
    />
  );
}

function SpecialtyReportLiveSlot({ data, mode }) {
  if (data?.boraCareSummary) return <BoraCareReportCard summary={data.boraCareSummary} />;
  if (mode !== 'live' || !data?.specialtyVisualV2?.family) return null;
  return <PreloadableSpecialtyReportSection visual={data.specialtyVisualV2} live />;
}

function CrossSellCard(props) {
  if (props.mode !== 'live' || isCommercialPartnerData(props.data) || !props.data?.crossSell?.serviceKey) return null;
  return <PreloadableCrossSellCard {...props} />;
}

function PendingAgreementBanner(props) {
  if (props.mode !== 'live' || isCommercialPartnerData(props.data) || !Array.isArray(props.data?.pendingAgreements) || props.data.pendingAgreements.length === 0) return null;
  return <PreloadablePendingAgreementBanner {...props} />;
}

function SmsReportPreview(props) {
  return <PreloadableSmsReportPreview {...props} />;
}

function PreviewBanner(props) {
  return <PreloadablePreviewBanner {...props} />;
}

const LIVE_CHUNK_PRELOADERS = [
  [(d) => d.serviceLine === 'lawn' && Boolean(d.reportV2), () => LawnReportV2Section.preload()],
  [(d) => d.serviceLine === 'lawn' && Boolean(d.reportV2), () => LawnVisitTimeline.preload()],
  [(d, m) => d.serviceLine === 'lawn' && Boolean(d.reportV2?.banner || (m === 'live' && d.lawnFallbackBanner)), () => LawnWateringBanner.preload()],
  [(d) => d.serviceLine === 'lawn' && Boolean(d.reportV2?.lead), () => LawnLeadCard.preload()],
  [(d, m) => lawnLayoutActive(d, m), () => LawnLayoutBody.preload()],
  [(d, m) => lawnLayoutActive(d, m), () => LawnYourPartCard.preload()],
  [(d) => d.serviceLine === 'tree_shrub' && Boolean(d.reportV2), () => TreeShrubReportV2Section.preload()],
  [(d) => d.serviceLine === 'tree_shrub' && Boolean(d.reportV2), () => LawnVisitTimeline.preload()],
  [(d, m) => isNewSodEligible(d, m), () => PreloadableLawnNewSodCard.preload()],
  [(d) => Boolean(d.customerConcernCard), () => PestCustomerConcern.preload()],
  [(d) => Boolean(d.pestReportV2), () => PestReportV2Section.preload()],
  [(d) => Boolean(d.mosquitoReportV2), () => MosquitoReportV2Section.preload()],
  [(d) => Boolean(d.termiteReportV2), () => TermiteReportV2Section.preload()],
  [(d) => Boolean(d.cockroachReportV2), () => CockroachReportV2Section.preload()],
  [(d, m) => isStationMapEligible(d.stationMap) && (m === 'live' || Boolean(d.termiteReportV2)), () => PreloadableStationMapCard.preload()],
  [(d) => Boolean(d.treatmentMap?.traced), () => TracedTreatmentZoneMap.preload()],
  [(d, m) => m === 'live' && Boolean(d.referral?.headline), () => ReferralShareCard.preload()],
  [(d) => !d.pestReportV2 && (Boolean(d.treatmentMap?.traced?.snapshotUrl) || (!(d.serviceLine === 'lawn' && d.reportV2) && !(d.serviceLine === 'tree_shrub' && d.reportV2) && Boolean(normalizeServiceCoverage(d)?.enabled))), () => PreloadableServiceCoverageCard.preload()],
  [(d) => d.serviceLine === 'lawn' && Boolean(d.lawnAssessment?.scores) && !d.reportV2, () => PreloadableLawnAssessmentCard.preload()],
  [(d) => d.serviceLine === 'lawn' && Boolean(d.mowingHeight) && !d.reportV2, () => PreloadableLawnMowingHeight.preload()],
  [(d) => !d.reportV2 && Boolean(d.dynamicContext?.lawnProtocol?.window), () => PreloadableLawnProtocolCard.preload()],
  [(d) => d.serviceLine === 'lawn' && !d.reportV2 && Boolean(d.lawnProgramOverview), () => PreloadableLawnProgramOverviewCard.preload()],
  [(d) => Boolean(d.dynamicContext?.pressureTrend), () => PreloadablePressureTrendCard.preload()],
  [(d, m) => m === 'live' && Boolean(d.reserviceAsksReport || d.reserviceReportCard), () => PreloadableReserviceReportCard.preload()],
  [(_d, m) => m === 'live', () => PreloadableFloatingAskWaves.preload()],
  [(d) => Boolean(d.typedReport?.todaysResult?.headline) || (d.companionReports || []).some((c) => Boolean(c?.todaysResult?.headline)), () => PreloadableTodaysResultCard.preload()],
  [(d) => (Array.isArray(d.typedReport?.findings) && d.typedReport.findings.length > 0) || (d.companionReports || []).some((c) => Array.isArray(c?.findings) && c.findings.length > 0), () => PreloadableTypedFindingsCard.preload()],
  [(d) => (Array.isArray(d.typedVisitTimeline?.visits) && d.typedVisitTimeline.visits.length >= 2) || (d.companionReports || []).some((c) => Array.isArray(c?.visitTimeline?.visits) && c.visitTimeline.visits.length >= 2), () => PreloadableTypedVisitTimelineCard.preload()],
  [(d) => Array.isArray(d.companionReports) && d.companionReports.length > 0, () => PreloadableCompanionSectionHeader.preload()],
  [(d, m) => m === 'live' && Boolean(d.crossSell?.serviceKey), () => PreloadableCrossSellCard.preload()],
  [(d, m) => m === 'live' && Array.isArray(d.pendingAgreements) && d.pendingAgreements.length > 0, () => PreloadablePendingAgreementBanner.preload()],
  [(d, m) => m === 'live' && Boolean(d.commercialPartner?.enabled), () => PreloadableCommercialPartnerSection.preload()],
  [(d, m) => m === 'live' && Boolean(d.specialtyVisualV2?.family), () => PreloadableSpecialtyReportSection.preload()],
];

async function preloadReportChunks(payload, effectiveMode, { isPreview = false } = {}) {
  if (!payload || payload.error || payload.reportVersion !== 'service_report_v1') {
    if (isPreview) await PreloadablePreviewBanner.preload().catch(() => {});
    return;
  }
  if (effectiveMode === 'sms_preview') {
    await PreloadableSmsReportPreview.preload().catch(() => {});
    return;
  }
  if (effectiveMode === 'pdf') {
    await ServiceReportDocument.preload().catch(() => {});
    return;
  }
  const tasks = LIVE_CHUNK_PRELOADERS
    .filter(([matches]) => matches(payload, effectiveMode))
    .map(([, preload]) => preload());
  if (isPreview) tasks.push(PreloadablePreviewBanner.preload());
  if (tasks.length) await Promise.allSettled(tasks);
}

if (import.meta.env.MODE === 'test' && typeof window !== 'undefined') {
  if (!globalThis.__WAVES_TEST_WARMUP__) globalThis.__WAVES_TEST_WARMUP__ = [];
  globalThis.__WAVES_TEST_WARMUP__.push(Promise.allSettled([
    ServiceReportDocument.preload(),
    LawnReportV2Section.preload(),
    PreloadableLawnNewSodCard.preload(),
    LawnLayoutBody.preload(),
    LawnYourPartCard.preload(),
    LawnLeadCard.preload(),
    LawnVisitTimeline.preload(),
    LawnWateringBanner.preload(),
    PestReportV2Section.preload(),
    PestCustomerConcern.preload(),
    MosquitoReportV2Section.preload(),
    TermiteReportV2Section.preload(),
    CockroachReportV2Section.preload(),
    TreeShrubReportV2Section.preload(),
    PreloadableStationMapCard.preload(),
    TracedTreatmentZoneMap.preload(),
    ReferralShareCard.preload(),
    PreloadableServiceCoverageCard.preload(),
    PreloadableLawnAssessmentCard.preload(),
    PreloadableLawnMowingHeight.preload(),
    PreloadableLawnProtocolCard.preload(),
    PreloadableLawnProgramOverviewCard.preload(),
    PreloadablePressureTrendCard.preload(),
    PreloadableReserviceReportCard.preload(),
    PreloadableFloatingAskWaves.preload(),
    PreloadableTodaysResultCard.preload(),
    PreloadableTypedFindingsCard.preload(),
    PreloadableTypedVisitTimelineCard.preload(),
    PreloadableCompanionSectionHeader.preload(),
    PreloadableCrossSellCard.preload(),
    PreloadablePendingAgreementBanner.preload(),
    PreloadableCommercialPartnerSection.preload(),
    PreloadableSpecialtyReportSection.preload(),
    PreloadableSmsReportPreview.preload(),
    PreloadablePreviewBanner.preload(),
  ]));
}

const WAVES_PHONE_DISPLAY = '(941) 297-5749';
const WAVES_PHONE_TEL = '+19412975749';
const FONT_BODY = DOC_FONT; // "'Inter', system-ui, sans-serif" — the one customer body stack
const ESTIMATE_BG = CUSTOMER_SURFACE.page;
const ESTIMATE_BORDER = CUSTOMER_SURFACE.border;
// Normalized from drifted gray-500 #6B7280 to the portal's slate-600.
const ESTIMATE_MUTED = CUSTOMER_SURFACE.muted;
const ESTIMATE_TEXT = CUSTOMER_SURFACE.text;
const ESTIMATE_BODY = CUSTOMER_SURFACE.body;
const ESTIMATE_BUTTON_BG = B.glassNavy;
const ESTIMATE_INPUT_BORDER = '#CFE7F5';
const ESTIMATE_INPUT_BG = '#F8FCFE';
const DEFAULT_PORTAL_DESCRIPTION = 'Your Waves service reports, billing, and account — view past visits, track action items, and schedule the next service.';
// Token bridge for ReportViewPage.css: keeps theme-brand/theme-doc values out of CSS
// literals while letting html[data-glass-theme] .service-report-v1 override --text/--page/--line.
const SERVICE_REPORT_V1_CSS_VARS = {
  '--sr-tok-estimate-text': ESTIMATE_TEXT,
  '--sr-tok-estimate-muted': ESTIMATE_MUTED,
  '--sr-tok-estimate-body': ESTIMATE_BODY,
  '--sr-tok-estimate-border': ESTIMATE_BORDER,
  '--sr-tok-estimate-input-bg': ESTIMATE_INPUT_BG,
  '--sr-tok-estimate-input-border': ESTIMATE_INPUT_BORDER,
  '--sr-tok-estimate-bg': ESTIMATE_BG,
  '--sr-tok-button-bg': ESTIMATE_BUTTON_BG,
  '--sr-tok-red': B.red,
  '--sr-tok-glass-navy': B.glassNavy,
  '--sr-tok-blue-dark': B.blueDark,
  '--sr-tok-blue-surface': B.blueSurface,
  '--sr-tok-yellow': B.yellow,
  '--sr-tok-font-body': FONT_BODY,
  '--sr-tok-font-heading': FONTS.heading,
  '--sr-tok-font-serif': FONTS.serif,
  '--sr-tok-doc-max': `${DOC_COLUMN_MAX}px`,
  '--sr-tok-lh-heading': LH.heading,
  '--sr-tok-sp-xs': `${SP.xs}px`,
  '--sr-tok-fw-bold': FW.bold,
  '--sr-tok-transition-card': docTransition('border-color', 'box-shadow', 'transform'),
  '--sr-tok-transition-cta': docTransition('transform', 'box-shadow'),
};
const REVIEW_LOCATIONS = [
  {
    key: 'parrish',
    name: 'Parrish',
    areaLabel: 'Parrish, Palmetto, and Ellenton',
    reviewUrl: 'https://g.page/r/Ca-4KKoWwFacEBM/review',
    match: ['parrish', 'palmetto', 'ellenton', '34219', '34221', '34222'],
  },
  {
    key: 'sarasota',
    name: 'Sarasota',
    areaLabel: 'Sarasota and Siesta Key',
    reviewUrl: 'https://g.page/r/CRkzS6M4EpncEBM/review',
    match: ['sarasota', 'siesta', '34231', '34232', '34233', '34236', '34237', '34238', '34239', '34240', '34241'],
  },
  {
    key: 'venice',
    name: 'Venice',
    areaLabel: 'Venice, North Port, and Englewood',
    reviewUrl: 'https://g.page/r/CURA5pQ1KatBEBM/review',
    match: ['venice', 'north port', 'englewood', 'nokomis', '34223', '34224', '34275', '34285', '34286', '34287', '34288', '34289', '34292', '34293'],
  },
  {
    key: 'bradenton',
    name: 'Lakewood Ranch',
    areaLabel: 'Lakewood Ranch and Bradenton',
    reviewUrl: 'https://g.page/r/CVRc_P5butTMEBM/review',
    match: ['lakewood ranch', 'bradenton', '34202', '34203', '34205', '34208', '34209', '34210', '34211', '34212'],
  },
];

function formatMetric(metric) {
  if (metric.value == null || metric.value === '') return '—';
  if (metric.key === 'pressure_index') return formatPressureIndex(metric.value);
  if (metric.format === 'decimal_1') return Number(metric.value).toFixed(1);
  return `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`;
}

function metricHelpText(metric) {
  if (metric?.key === 'on_site_min' && (metric.value == null || metric.value === '')) {
    return 'On-site duration unavailable — service may have been completed offline.';
  }
  return undefined;
}

function valueOrDash(value, suffix = '') {
  if (value == null || value === '') return '-';
  return `${value}${suffix}`;
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) return `${hours} hr ${minutes.toString().padStart(2, '0')} min`;
  if (minutes > 0) return `${minutes} min ${seconds.toString().padStart(2, '0')} sec`;
  return `${seconds} sec`;
}

function formatReadyTime(value, timezone = SERVICE_REPORT_TIME_ZONE) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('en-US', {
    timeZone: timezone || SERVICE_REPORT_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatClockTime(value, timezone = SERVICE_REPORT_TIME_ZONE) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('en-US', {
    timeZone: timezone || SERVICE_REPORT_TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function getFirstPresentValue(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function getFirstValidTimelineValue(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return value;
  }
  return null;
}

export function getReportArrivalTime(report = {}) {
  return getFirstValidTimelineValue(
    report?.serviceRecord?.arrived_at,
    report?.serviceRecord?.arrivedAt,
    report?.serviceRecord?.actual_start_time,
    report?.serviceRecord?.actualStartTime,
    report?.serviceRecord?.check_in_time,
    report?.serviceRecord?.checkInTime,

    report?.service_record?.arrived_at,
    report?.service_record?.actual_start_time,
    report?.service_record?.check_in_time,

    report?.arrived_at,
    report?.arrivedAt,
    report?.actual_start_time,
    report?.actualStartTime,
    report?.check_in_time,
    report?.checkInTime,

    report?.scheduledService?.arrived_at,
    report?.scheduledService?.arrivedAt,
    report?.scheduledService?.actual_start_time,
    report?.scheduledService?.actualStartTime,
    report?.scheduledService?.check_in_time,
    report?.scheduledService?.checkInTime,

    report?.scheduled_service?.arrived_at,
    report?.scheduled_service?.actual_start_time,
    report?.scheduled_service?.check_in_time,

    report?.visitTiming?.arrivedAt,
    report?.visitTiming?.arrived_at,
    report?.serviceRecord?.started_at,
    report?.service_record?.started_at,
    report?.started_at,
  );
}

export function getReportCompletionTime(report = {}) {
  return getFirstValidTimelineValue(
    report?.serviceRecord?.completed_at,
    report?.serviceRecord?.completedAt,
    report?.serviceRecord?.actual_end_time,
    report?.serviceRecord?.actualEndTime,
    report?.serviceRecord?.check_out_time,
    report?.serviceRecord?.checkOutTime,

    report?.service_record?.completed_at,
    report?.service_record?.actual_end_time,
    report?.service_record?.check_out_time,

    report?.completed_at,
    report?.completedAt,
    report?.actual_end_time,
    report?.actualEndTime,
    report?.check_out_time,
    report?.checkOutTime,

    report?.scheduledService?.completed_at,
    report?.scheduledService?.completedAt,
    report?.scheduledService?.actual_end_time,
    report?.scheduledService?.actualEndTime,
    report?.scheduledService?.check_out_time,
    report?.scheduledService?.checkOutTime,

    report?.scheduled_service?.completed_at,
    report?.scheduled_service?.actual_end_time,
    report?.scheduled_service?.check_out_time,

    report?.visitTiming?.exitedAt,
    report?.visitTiming?.exited_at,
    report?.serviceRecord?.ended_at,
    report?.service_record?.ended_at,
    report?.ended_at,
  );
}

export function getMinutesBetween(start, end) {
  if (!start || !end) return null;

  const startDate = new Date(start);
  const endDate = new Date(end);

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return null;
  }

  const diffMs = endDate.getTime() - startDate.getTime();

  if (diffMs <= 0) {
    return null;
  }

  return Math.round(diffMs / 60000);
}

export function formatTimelineTime(value) {
  return formatClockTime(value) || null;
}

export function formatDurationMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return null;
  }

  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;

  if (remainingMinutes === 0) {
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }

  return `${hours} hr ${remainingMinutes} min`;
}

function formatReportTitleDate(value) {
  if (!value) return '';
  const date = value instanceof Date && !Number.isNaN(value.getTime())
    ? new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), 12))
    : (() => {
      // calendarDateFromDateOnlyValue is ANCHORED: true timestamps fall
      // through to instant-based NY formatting, matching the body's
      // formatDate. An unanchored prefix match would pin a timestamp's UTC
      // date to noon and disagree with the body by a day.
      const dateOnly = calendarDateFromDateOnlyValue(value);
      if (dateOnly) return dateOnly;
      const parsed = new Date(String(value));
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    })();
  if (!date) return '';
  return date.toLocaleDateString('en-US', {
    timeZone: SERVICE_REPORT_TIME_ZONE,
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function serviceDisplayName(data = {}) {
  // The EXACT service name, cadence included — "Bi-Monthly Tree & Shrub Care
  // Service" (owner 2026-07-21: every service report names the exact service;
  // reverses the 2026-07-09 cadence-strip ruling). serviceDisplayName stays
  // first: for linked reports the server intentionally sends the LIVE
  // scheduled-service name there, while serviceType is the service-record
  // snapshot and can lag a rename (codex P2).
  return String(data.serviceDisplayName || data.serviceType || data.serviceLineDisplay || 'Service').trim() || 'Service';
}

function reportDocumentTitle(data = {}) {
  if (!data || data.error) return 'Waves Customer Portal';
  const serviceName = serviceDisplayName(data);
  const date = formatReportTitleDate(data.serviceDate);
  if (data.reportVersion === 'service_report_v1' || serviceName !== 'Service') {
    return ['Service report', date, serviceName].filter(Boolean).join(' · ');
  }
  return 'Waves Customer Portal';
}

// Filename handed to the native save/share sheet — date-stamped to match the
// server's Content-Disposition shape (browser downloads use that header; only
// the Capacitor path names the file client-side).
function reportPdfDownloadName(data = {}) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(data.serviceDate || ''));
  return m ? `Waves-Service-Report-${m[1]}.pdf` : 'Waves-Service-Report.pdf';
}

function reportDocumentDescription(data = {}) {
  if (!data || data.error) return DEFAULT_PORTAL_DESCRIPTION;
  const serviceName = serviceDisplayName(data);
  const date = formatReportTitleDate(data.serviceDate);
  if (serviceName === 'Service' && !date) return DEFAULT_PORTAL_DESCRIPTION;
  return date
    ? `Waves service report for ${date}: ${serviceName}. View visit details, action items, and next service.`
    : `Waves service report: ${serviceName}. View visit details, action items, and next service.`;
}

function updateDocumentMeta(selector, attrName, value) {
  if (typeof document === 'undefined' || !value) return;
  let element = document.head.querySelector(selector);
  if (!element) {
    element = document.createElement('meta');
    if (selector.includes('property=')) {
      const property = selector.match(/property="([^"]+)"/)?.[1];
      if (property) element.setAttribute('property', property);
    } else {
      const name = selector.match(/name="([^"]+)"/)?.[1];
      if (name) element.setAttribute('name', name);
    }
    document.head.appendChild(element);
  }
  element.setAttribute(attrName, value);
}

function applyReportDocumentMetadata(data = {}) {
  if (typeof document === 'undefined') return;
  const title = reportDocumentTitle(data);
  const description = reportDocumentDescription(data);
  document.title = title;
  updateDocumentMeta('meta[name="description"]', 'content', description);
  updateDocumentMeta('meta[property="og:title"]', 'content', title);
  updateDocumentMeta('meta[property="og:description"]', 'content', description);
  updateDocumentMeta('meta[name="twitter:title"]', 'content', title);
  updateDocumentMeta('meta[name="twitter:description"]', 'content', description);
}

function visitTimeRange(data = {}) {
  const arrived = formatTimelineTime(getReportArrivalTime(data));
  const exited = formatTimelineTime(getReportCompletionTime(data));
  if (arrived && exited) return `Arrived ${arrived} | Finished ${exited}`;
  if (arrived) return `Arrived ${arrived}`;
  if (exited) return `Finished ${exited}`;
  return '';
}

export function visitTimeLabel(data = {}) {
  const arrived = formatClockTime(data.visitTiming?.arrivedAt);
  const exited = formatClockTime(data.visitTiming?.exitedAt);
  if (arrived && exited && arrived !== exited) return `${arrived} to ${exited}`;
  return arrived || exited || '';
}

// The greeting's first name. ALL-CAPS records (older customer rows) title-case for display, same rule
// as the contact block ("Hey CHRIS" → "Hey Chris"; audit 2026-07-16).
function greetingFirstName(data) {
  const raw = reportGreetingFirstName(data) || 'there';
  return raw.length > 1 && raw === raw.toUpperCase() ? raw[0] + raw.slice(1).toLowerCase() : raw;
}

// "Tue, Jul 22 · 9:00 AM–11:00 AM" from the payload's nextAppointment.
// The displayed arrival window is ALWAYS window_start + 2 hours — window_end
// is the internal job block and never renders on customer surfaces.
// EXACT service name, cadence included (owner 2026-07-21 — reversal of the
// 2026-07-09 strip applies to every report surface, next-service cell too).
function nextServiceName(serviceType) {
  return String(serviceType || '').trim() || null;
}

export function formatNextAppointmentLabel(nextAppointment) {
  if (!nextAppointment?.scheduledDate) return null;
  // calendarDateFromDateOnlyValue instead of string-concatenating T12:00:00Z:
  // if scheduledDate ever arrives as a full timestamp, the concat produced an
  // Invalid Date that toLocaleDateString renders as the literal "Invalid
  // Date" (it doesn't throw, so the old try/catch never fired).
  const scheduledCalendarDate = calendarDateFromDateOnlyValue(nextAppointment.scheduledDate);
  const dateLabel = scheduledCalendarDate
    ? scheduledCalendarDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    : null;
  if (!dateLabel) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(nextAppointment.windowStart || ''));
  const noWindowName = nextServiceName(nextAppointment.serviceType);
  if (!m) {
    const dayLabel = noWindowName ? `${noWindowName} · ${dateLabel}` : dateLabel;
    // GATE_DAY_ONLY_PROMISE: the customer was told only the day; the server sends no hour.
    return nextAppointment.day_only && nextAppointment.arrival_note ? `${dayLabel} · ${nextAppointment.arrival_note}` : dayLabel;
  }
  const fmt = (mins) => {
    const h24 = Math.floor(mins / 60) % 24;
    const h12 = h24 % 12 || 12;
    const mm = mins % 60;
    return `${h12}:${String(mm).padStart(2, '0')} ${h24 >= 12 ? 'PM' : 'AM'}`;
  };
  const start = (Number(m[1]) * 60) + Number(m[2]);
  const when = `${dateLabel} · ${fmt(start)}\u2013${fmt(start + 120)}`;
  const name = nextServiceName(nextAppointment.serviceType);
  return name ? `${name} · ${when}` : when;
}

// "Renews Mar 14, 2027" — or "Renewal due Mar 14, 2026" once that ET day
// has passed, the same distinction the portal My Plan bond card draws
// (bond rows are not auto-retired after their date — codex inline r4).
// Payload field is live-view only and gated with the portal bond card
// (owner 2026-08-27). `todayEt` is injectable for tests.
export function formatTermiteBondRenewalLabel(termiteBond, todayEt = etDateString()) {
  const date = calendarDateFromDateOnlyValue(termiteBond?.renewsAt);
  if (!date) return null;
  const pretty = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const renewsIso = String(termiteBond.renewsAt).slice(0, 10);
  return renewsIso < String(todayEt || '') ? `Renewal due ${pretty}` : `Renews ${pretty}`;
}

export function serviceReportDateTimeLabel(data = {}) {
  const serviceDate = formatDate(data.serviceDate);
  const serviceTime = visitTimeLabel(data);
  if (serviceDate && serviceTime) return `${serviceDate} at ${serviceTime}`;
  return serviceDate || serviceTime;
}

// A sentence about our own form that older fallback reports stored (reworded 2026-12-24). It says nothing to a customer.
export function withoutFormNote(text) {
  return String(text || '').replace(/\s*No separate technician finding was supplied with the structured details used for this fallback\./, '').trim();
}

export function cleanVisitSummary(value) {
  let text = withoutFormNote(value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  text = text.replace(/^Thanks for having us out today\.\s*/i, 'Your routine service is complete. ');
  text = text.replace(/\band also knocked\b/i, 'and knocked');
  text = text.replace(/\s*,?\s*and\s*-\s*Waves\.?$/i, '.');
  text = text.replace(/\s+-\s*Waves\.?$/i, '.');
  text = text.replace(/You should see activity ease over the next 1-2 weeks\.?/i, 'You may see activity ease over the next 1-2 weeks.');
  text = text.replace(/\s+\./g, '.').replace(/\.{2,}/g, '.');
  return text;
}

// The summary as the page and the PDF print it. The technician's own note
// (summaryIsOwnNote, owner 2026-11-19) prints as the server sends it: it is
// their signed words, and cleanVisitSummary's fixes ("Thanks for having us
// out today." and the rest) are for the stored legacy recap.
export function printedVisitSummary(data = {}) {
  if (data?.summaryIsOwnNote === true) return String(data.summary || '').trim();
  return cleanVisitSummary(data?.summary);
}

function visitSummaryCopy(data = {}, { skipPromotedBody = false } = {}) {
  // When the Today's Result card above already renders the promoted
  // technician-report prose (bodySource stamped on a rendered snapshot),
  // the legacy section keeps its deterministic framing line instead of
  // repeating the paragraph (codex r69 #3420).
  const cleaned = skipPromotedBody ? '' : printedVisitSummary(data);
  if (cleaned) return cleaned;
  if (visitDeclined(data)) return 'Service was not completed at this visit.';
  // V2 reports carry the full findings below — the summary line should frame
  // the professional record, not shrug (owner 2026-07-21). Treatment wording
  // only when products were actually applied: an inspection-only visit must
  // not claim treatment above a snapshot saying otherwise (codex P2).
  if (data.reportV2) {
    return (data.applications || []).length
      ? 'Today’s inspection and treatment are complete. The diagnostics, findings, and treatment record below document the condition of your property and the work performed on this visit.'
      : 'Today’s inspection is complete. The findings below show what we saw at your property on this visit.';
  }
  // The dedup path (Today's Result already carries the promoted technician
  // body) can reach here for one-time specialty visits with no reportV2 —
  // neutral framing, never the recurring-service line (codex r86 #3420).
  if (skipPromotedBody) return 'Today’s service is complete.';
  return 'Your routine service is complete.';
}

export function customerInteractionCopy(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const copy = {
    tech_home_spoke_with_them: 'The technician spoke with someone at the home.',
    tech_home_no_answer: 'The technician did not reach someone at the home.',
    customer_home_spoke_with_them: 'The technician spoke with someone at the home.',
    customer_home_no_answer: 'The technician did not reach someone at the home.',
    spoke: 'The technician spoke with someone at the home.',
    not_home_full_access: 'No one was home, and the technician had full access to complete service.',
    not_home_partial_access: 'No one was home, and the technician completed the accessible areas.',
    customer_specific_concern: 'The customer shared a specific concern with the technician.',
    customer_not_home: 'No one was home during the visit.',
    no_customer_contact: 'No customer interaction was recorded for this visit.',
    gate_access_used: 'The technician used the recorded access instructions.',
  };
  return copy[key] || formatEnumLabel(raw);
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function shortList(values = [], limit = 3) {
  const items = uniqueStrings(values).slice(0, limit);
  if (!items.length) return '';
  if (items.length === 1) return items[0];
  return items.join(' · ');
}

function highPriorityFindings(data = {}) {
  return (Array.isArray(data.findings) ? data.findings : [])
    .filter((finding) => ['critical', 'high'].includes(String(finding.severity || '').toLowerCase()));
}

function isCompletedCoverageStatus(status) {
  return ['completed', 'treated', 'serviced', 'device_placed', 'checked'].includes(String(status || '').toLowerCase());
}

function isInaccessibleCoverageStatus(status) {
  return ['inaccessible', 'skipped', 'not_serviced'].includes(String(status || '').toLowerCase());
}

function isActionNeededCoverageStatus(status) {
  const normalized = String(status || '').toLowerCase();
  return isInaccessibleCoverageStatus(normalized) || ['needs_attention', 'needs_follow_up'].includes(normalized);
}

export function latestPendingReentryTarget(targets = [], nowMs = Date.now()) {
  return (Array.isArray(targets) ? targets : []).reduce((latest, target) => {
    const readyAtMs = Date.parse(target?.readyAt);
    if (!Number.isFinite(readyAtMs) || readyAtMs <= nowMs) return latest;
    if (!latest || readyAtMs > latest.readyAtMs) return { target, readyAtMs };
    return latest;
  }, null)?.target || null;
}

// A lawn visit's re-entry is a CONDITION frozen at completion (GATE_LAWN_REPORT_FACTS, server
// lawn-report-facts.js): fixed sentences chosen by the server, no ready-at time and no countdown. A
// payload without `reentry.condition` (every other line, every older lawn record) keeps the timed targets.
export function reentryCondition(reentry) {
  const condition = reentry?.condition;
  return condition && typeof condition.text === 'string' && condition.text.trim() ? condition : null;
}

// Pest reports name no treated areas (owner 2026-10-05: "the areas treated
// needs to be removed from the report"). The product card, the "What Waves
// did today" cell, the status fallback line and the Ask Waves suggestions all
// ask this. Other lines keep their area wording: their zones are part of the
// work (lawn "front yard", tree and shrub beds). A payload with no
// serviceLine reads as pest, like applicationPurpose does.
export function hidesTreatedAreas(data = {}) {
  return (data?.serviceLine || 'pest') === 'pest';
}

// "What Waves did today" cell: the actual work, not "service areas were
// completed today" (owner 2026-07-21 — the customer knows it completed; the
// cell must say what happened: treatments applied, areas covered, photos
// documented). Shared by every report line.
export function visitWorkSummary(data = {}, fallback = '') {
  // Termite bait-station visits are monitoring, not application: the cell
  // says what was inspected/serviced, never "1 product applied" (owner
  // 2026-08-29). Counts come from the builder's metrics (documented station
  // counts) — same source the dashboard hero prints.
  const termiteMetrics = data.termiteReportV2?.source !== 'companion' && Array.isArray(data.termiteReportV2?.metrics)
    ? data.termiteReportV2.metrics
    : null;
  if (termiteMetrics) {
    const inspected = termiteMetrics.find((m) => m?.label === 'Stations inspected')?.value;
    const servicedRaw = termiteMetrics.find((m) => m?.label === 'Stations serviced')?.value;
    const serviced = Number(servicedRaw);
    // The builder emits a non-numeric "Performed" when bait/station work is
    // documented without a reliable count (fail-soft station sync) — keep
    // it as count-neutral wording, never drop it (codex P2 #3600 r17).
    let servicedPart = null;
    if (Number.isFinite(serviced) && serviced > 0) servicedPart = `${serviced} station${serviced === 1 ? '' : 's'} serviced`;
    else if (servicedRaw && !Number.isFinite(serviced)) servicedPart = 'bait service performed';
    // A genuine supplemental treatment (foam / liquid termiticide) recorded
    // on the bait visit is real work too — same identity rule as Products
    // Applied (codex P2 #3600 r21).
    const genuineCount = (Array.isArray(data.applications) ? data.applications : [])
      .filter((app) => applicationProductName(app) || app.product || app.productName || app.product_name)
      .filter(isProductApplication).length;
    const parts = [
      inspected ? `${inspected} stations inspected` : null,
      servicedPart,
      genuineCount ? `${genuineCount} product${genuineCount === 1 ? '' : 's'} applied` : null,
    ].filter(Boolean);
    if (parts.length) return parts.join(' · ');
  }
  // Same identity rule as Products Applied: a termite/rodent station or
  // cartridge check is monitoring, not a product applied — the header must
  // not count what the section below filters out (codex P2 #3600 r19).
  const appCount = (Array.isArray(data.applications) ? data.applications : [])
    .filter((app) => applicationProductName(app) || app.product || app.productName || app.product_name)
    .filter(isProductApplication).length;
  const photoCount = [data.photos, data.completionPhotos, data.reportV2?.photos]
    .map((list) => (Array.isArray(list) ? list.length : 0))
    .reduce((max, n) => Math.max(max, n), 0);
  const coverage = normalizeServiceCoverage(data);
  const completed = hidesTreatedAreas(data)
    ? []
    : (coverage?.items || []).filter((item) => isCompletedCoverageStatus(item.status));
  const parts = [
    appCount ? `${appCount} product${appCount === 1 ? '' : 's'} applied` : null,
    completed.length ? `${completed.length} area${completed.length === 1 ? '' : 's'} serviced` : null,
    photoCount ? `${photoCount} photo${photoCount === 1 ? '' : 's'} documented` : null,
  ].filter(Boolean);
  // Typed specialty reports (bed bug etc.) often carry no applications or
  // coverage rows, which left this cell on the generic fallback even though
  // the typed findings record exactly what was done — derive it from them.
  if (!appCount && !completed.length) {
    const typedFindings = Array.isArray(data.typedReport?.findings) ? data.typedReport.findings : [];
    const work = typedFindings.find((f) => f?.fieldKey === 'work_completed');
    // Count only from authoritative arrays — legacy snapshots persist the
    // chips as one comma-joined string, and splitting display text would
    // shred labels containing commas (ratified rule, see the findings-card
    // chips above). Legacy strings get a countless neutral phrase instead.
    const workParts = Array.isArray(work?.customerValueParts) && work.customerValueParts.length
      ? work.customerValueParts
      : (Array.isArray(work?.value) && work.value.length ? work.value : null);
    const hasLegacyWorkText = !workParts
      && [work?.customerValueLabel, work?.value].some((v) => typeof v === 'string' && v.trim());
    const rooms = typedFindings.find((f) => f?.fieldKey === 'rooms_treated');
    const roomsText = [rooms?.customerValueLabel, rooms?.value]
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .find(Boolean) || '';
    // "service steps", not "treatments" — work chips include inspection and
    // recommendation entries, and a visit of only those must not make a
    // customer-facing treatment claim.
    const actionPart = workParts
      ? `${workParts.length} service step${workParts.length === 1 ? '' : 's'} completed`
      : (hasLegacyWorkText ? 'Service work completed' : null);
    const typedParts = [
      actionPart,
      // Rooms only RIDE ALONG with an action — work_completed is optional,
      // and a bare location ("Primary bedroom") is not a statement of what
      // Waves did (codex P2, post-merge on #3111).
      actionPart && roomsText && roomsText.length <= 40 ? roomsText : null,
      photoCount ? `${photoCount} photo${photoCount === 1 ? '' : 's'} documented` : null,
    ].filter(Boolean);
    if (typedParts.length) return typedParts.join(' · ');
  }
  return parts.length ? parts.join(' · ') : fallback;
}

const visitDeclined = (data) => data?.visitOutcome === 'customer_declined';

// The banner of a visit the customer declined (server words: visit-outcomes.js DECLINED_VISIT_COPY).
// A re-service has its own copy for this outcome (reservice-report.js).
function declinedVisitStatus(data) {
  if (!visitDeclined(data) || data.reserviceReport) return null;
  return {
    heading: 'about your visit',
    status: 'Not completed',
    statusTone: 'neutral',
    result: 'Service was not completed today.',
    completedLine: 'No service was performed today.',
    detail: 'Please contact us if you would like to reschedule.',
  };
}

// Every status branch — high-priority findings, re-entry, the honest V2
// statuses, the callback branch itself — flows through the billing-line
// wrapper below, so an eligible member callback keeps its "$0 — included
// with WaveGuard" line no matter which summary wins (codex r5 P1: the
// earlier branches silently dropped it while the PDF printed it).
export function smartStatusSummary(data = {}, mode = 'live', nowMs = Date.now()) {
  const summary = declinedVisitStatus(data) || statusSummaryCore(data, mode, nowMs);
  const billingLine = data.reserviceReport && typeof data.reserviceReport === 'object'
    ? data.reserviceReport.billingLine : null;
  if (typeof billingLine === 'string' && billingLine && !String(summary.detail || '').includes(billingLine)) {
    summary.detail = [summary.detail || '', billingLine].filter(Boolean).join(' ');
  }
  return summary;
}

// The pieces of the status summary that belong to a frozen re-entry condition (GATE_LAWN_REPORT_FACTS). They live
// here, outside statusSummaryCore, so that function carries no extra decisions for them.
const visitCondition = (reentry, noTreatmentVisit) => (noTreatmentVisit ? null : reentryCondition(reentry));

// The condition and the keep-off line as one string, or '' (no condition, or a callback that applied nothing).
function conditionWarningLine(condition, reserviceNoApplication) {
  return condition && !reserviceNoApplication ? [condition.text, condition.pets].filter(Boolean).join(' ') : '';
}

function conditionStatus(condition, completedItems, completedAreas, resultOverridden = false) {
  return {
    heading: 'your service is complete!',
    status: 'Service complete',
    statusTone: 'neutral',
    result: condition.text,
    completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service completed today.',
    // GATE_LAWN_REPORT_POLISH: the keep-off line belongs right after the condition sentence; when the result line is
    // another sentence (the page's own status headline) there is no condition above it to follow.
    detail: resultOverridden ? '' : (condition.pets || ''),
  };
}

// The detail line of the "we found activity that needs attention" summary.
function findingStatusDetail({ pendingText, conditionLine, reserviceNotPerformed, reservice, noTreatmentVisit, commercialMode = false }) {
  if (pendingText) {
    return commercialMode
      ? 'Keep staff and guests away from treated zones until they are ready. We also included the recommended next step below.'
      : 'Keep pets and people away from treated zones until they are ready. We also included the recommended next step below.';
  }
  if (conditionLine) return `${conditionLine} We also included the recommended next step below.`;
  if (reserviceNotPerformed) {
    // 'incomplete' can include a PARTIAL application — only the two
    // genuinely non-performed outcomes may claim none (codex r10 P1).
    return reservice.outcome === 'incomplete'
      ? 'The visit could not be completed — we documented what we found and included the recommended next step below.'
      : 'No application was made on this visit — we documented what we found and included the recommended next step below.';
  }
  return noTreatmentVisit
    ? 'No application was made on this visit — we documented what we found and included the recommended next step below.'
    : 'We treated the documented area today and included the recommended next step below.';
}

// The detail line of the "one area needs attention / could not be serviced" summary.
function actionNeededDetail({ pendingReadyText, conditionLine, inaccessible, item, commercialMode = false }) {
  if (pendingReadyText) {
    return commercialMode
      ? 'Keep staff and guests away from treated zones until they are ready. Review the recommended next step below.'
      : 'Keep pets and people away from treated zones until they are ready. Review the recommended next step below.';
  }
  if (conditionLine) return `${conditionLine} Review the recommended next step below.`;
  return inaccessible
    ? 'You can contact Waves if you want us to return for the inaccessible area.'
    : (item.customerDescription || 'Review the recommended next step below.');
}

function statusSummaryCore(data = {}, mode = 'live', nowMs = Date.now()) {
  const coverage = normalizeServiceCoverage(data);
  const coverageItems = Array.isArray(coverage?.items) ? coverage.items : [];
  // No "N areas completed · …" status line on a pest report (hidesTreatedAreas).
  const completedItems = hidesTreatedAreas(data)
    ? []
    : coverageItems.filter((item) => isCompletedCoverageStatus(item.status));
  const actionNeededItems = coverageItems.filter((item) => isActionNeededCoverageStatus(item.status));
  const completedAreas = shortList(completedItems.map((item) => item.areaName || item.name), 4);
  const technician = data.technician?.name || data.technicianName || 'Your Waves technician';
  const completionTime = formatTimelineTime(getReportCompletionTime(data));
  const context = data.dynamicContext || {};
  const reentry = context.reentry || {};
  const targets = Array.isArray(reentry.targets) ? reentry.targets : [];
  // Server verdict for any visit (specialty inspection-only closeouts
  // included): treatmentPerformed === false means nothing was treated —
  // chemical or not — so no branch may claim "we treated" or a drying
  // countdown (codex P1 r11 #3701). null (product load failed) and legacy
  // payloads without the field keep the treatment presentation.
  const noTreatmentVisit = data.treatmentPerformed === false;
  const pendingTarget = noTreatmentVisit ? null : latestPendingReentryTarget(targets, nowMs);
  const condition = visitCondition(reentry, noTreatmentVisit);
  const pendingReadyText = pendingTarget
    ? (mode === 'live'
      ? `Ready in ${formatDuration(Date.parse(pendingTarget.readyAt) - nowMs)}`
      : `Ready after ${formatReadyTime(pendingTarget.readyAt, reentry.displayTimezone)}`)
    : null;
  const allReady = targets.length > 0 && targets.every((target) => {
    const readyAtMs = Date.parse(target.readyAt);
    return Number.isFinite(readyAtMs) && readyAtMs <= nowMs;
  });
  const importantFindings = highPriorityFindings(data);
  const primaryFinding = importantFindings[0];
  // Callback (re-service) block from the server — declared before EVERY
  // branch because the earlier summaries must also honor a non-performed
  // outcome: an inspection_only / customer_declined callback performed no
  // application, so no branch may claim "we treated" (codex r2 P1).
  const reservice = data.reserviceReport && typeof data.reserviceReport === 'object' ? data.reserviceReport : null;
  // Two distinct non-treated classes (codex r11): the no-application
  // outcomes may claim "no application"; 'incomplete' can include a PARTIAL
  // application, so it claims nothing either way and KEEPS the re-entry
  // drying/keep-off warnings (safety info for whatever was applied).
  const reserviceNoApplication = Boolean(reservice && ['inspection_only', 'customer_declined'].includes(reservice.outcome));
  const reserviceIncomplete = Boolean(reservice && reservice.outcome === 'incomplete');
  const reserviceNotPerformed = reserviceNoApplication || reserviceIncomplete;
  // A frozen re-entry condition (lawn) rides every branch that used to carry the timed warning, except a callback that
  // applied nothing: the dry / water-in condition and the keep-off line, or '' when there is none.
  const conditionLine = conditionWarningLine(condition, reserviceNoApplication);
  const reserviceStatus = () => ({
    heading: reservice.heading || 'we came back and took care of it!',
    status: allReady ? 'Ready now' : 'Service complete',
    statusTone: 'neutral',
    result: reservice.result || 'Re-service completed.',
    completedLine: completedAreas
      ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}`
      : (reservice.completedFallback || 'Reported areas were re-treated today.'),
    detail: [
      data.techVisitCard ? null : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
      reservice.expectation || null,
      reservice.billingLine || null,
    ].filter(Boolean).join(' '),
  });

  const commercialMode = isCommercialPartnerData(data);
  const keepAwayLine = reentryKeepAwayLine(data);
  if (primaryFinding) {
    // A NO-APPLICATION callback applied nothing, so the pending re-entry
    // arm ("still drying", "keep off treated zones") can never be true for
    // it — force the non-pending, outcome-honest arm (codex GH-r3 P1). An
    // INCOMPLETE callback may have a partial application drying: keep the
    // safety warning (codex r11 P1).
    const pendingText = reserviceNoApplication ? null : pendingReadyText;
    return {
      heading: 'we found activity that needs attention!',
      status: pendingText || 'Follow-up recommended',
      statusTone: pendingText ? 'pending' : 'warning',
      result: pendingText
        ? `${pendingTarget.label || 'Treated'} areas are still drying. ${primaryFinding.title || 'Activity was noted'} still needs attention.`
        : `${primaryFinding.title || 'Activity was noted'}${primaryFinding.recommendation ? ` ${primaryFinding.recommendation}` : ''}`,
      completedLine: completedAreas
        ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}`
        : (reserviceNotPerformed
          ? (reservice.completedFallback || 'No application was made today.')
          : (noTreatmentVisit ? 'No application was made today.' : 'Service areas completed today.')),
      detail: findingStatusDetail({ pendingText, conditionLine, reserviceNotPerformed, reservice, noTreatmentVisit, commercialMode }),
    };
  }

  // A non-performed callback (inspection_only / customer_declined /
  // incomplete) applied nothing — every remaining branch below can claim
  // areas were serviced/treated/drying or lead with treatment-program copy
  // (codex r7 P1), so the outcome-honest callback summary returns here.
  // High-priority findings above still outrank it (their copy is already
  // outcome-honest); the dashboards keep rendering as cards below.
  if (reserviceNoApplication) {
    return reserviceStatus();
  }
  if (reserviceIncomplete) {
    // Partial application possible: the standalone re-entry warning stays
    // (safety), everything else yields to the claim-nothing callback copy.
    // (No frozen lawn condition can exist here: an incomplete closeout returns before the report path, so it mints no
    // customer report and the lawn write gate never freezes re-entry facts for it. This branch keeps the timed warning.)
    if (pendingTarget && !allReady) {
      return {
        heading: reservice.heading || 'about your visit',
        status: pendingReadyText,
        statusTone: 'pending',
        result: `${pendingTarget.label || 'Treated'} areas are still drying.`,
        completedLine: reservice.completedFallback || 'The visit was not completed.',
        detail: [keepAwayLine, reservice.expectation || null, reservice.billingLine || null].filter(Boolean).join(' '),
      };
    }
    return reserviceStatus();
  }

  if (actionNeededItems.length) {
    const item = actionNeededItems[0];
    const area = item.areaName || item.name || 'one area';
    const inaccessible = isInaccessibleCoverageStatus(item.status);
    return {
      heading: inaccessible ? 'one area could not be serviced!' : 'one area needs attention!',
      status: pendingReadyText || (inaccessible ? 'Action needed' : 'Follow-up recommended'),
      statusTone: pendingReadyText ? 'pending' : 'warning',
      result: pendingReadyText
        ? `${pendingTarget.label || 'Treated'} areas are still drying. ${area} was marked ${coverageStatusConfig(item.status).label.toLowerCase()}.`
        : `${area} was marked ${coverageStatusConfig(item.status).label.toLowerCase()}.`,
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Accessible areas were serviced.',
      detail: actionNeededDetail({ pendingReadyText, conditionLine, inaccessible, item, commercialMode }),
    };
  }

  // A frozen re-entry condition (lawn): the result line IS the condition. It never counts down.
  if (condition) return conditionStatus(condition, completedItems, completedAreas, data.statusResultOverridden === true);

  if (pendingTarget) {
    return {
      heading: 'your service is complete!',
      status: pendingReadyText,
      statusTone: 'pending',
      result: `${pendingTarget.label || 'Treated'} areas are still drying.`,
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service completed today.',
      detail: keepAwayLine,
    };
  }

  if (context.pressureTrend?.direction === 'down' && !noTreatmentVisit) {
    return {
      heading: 'pest pressure is trending down!',
      status: allReady ? 'Ready now' : 'Service complete',
      statusTone: 'ready',
      result: context.pressureTrend.customerSummary || 'Activity has decreased since the last visit.',
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Protective service maintained today.',
      detail: 'Today we maintained the protective treatment plan for this property.',
    };
  }

  // Re-service visits are follow-ups on reported activity — "routine
  // service completed" undersells the entire point of the visit (owner
  // dry-run review 2026-07-21). Name what the visit was.
  // LEGACY position + name regex: only while the server sends no
  // `reserviceReport` block (GATE_RESERVICE_REPORT_COPY dark, or an older
  // cached payload). With the block present the callback branch moves
  // BELOW the honest V2 status branches — see `reservice` further down.
  // `data.isCallback === false` is the authoritative record saying this is
  // NOT a callback — an editable display name containing "Re-Service" must
  // not override it (codex r2 P1). Only a payload without the field at all
  // (gate-dark/legacy cache) still trusts the name.
  // When the gated composer RAN (reserviceGateOn) and still sent no block,
  // the server deliberately withheld the copy (unsupported service line —
  // e.g. a mosquito/termite callback whose name contains "Re-Service");
  // the legacy pest wording would be false there (codex GH-r2 P1). The
  // regex remains only for payloads from before the gate / while dark.
  // GATE_LAWN_REPORT_COPY_FIXES (the server sets lawnCopyFixes on a lawn report only): this header
  // is the pest program's wording ("activity you reported", "knock activity down"), so a lawn
  // report never takes this branch.
  if (!reservice && !data.reserviceGateOn && data.isCallback !== false && data.lawnCopyFixes !== true && /re-?service/i.test(String(data.serviceType || data.serviceDisplayName || ''))) {
    return {
      heading: 'we came back and took care of it!',
      status: allReady ? 'Ready now' : 'Service complete',
      statusTone: 'neutral',
      result: 'Re-service completed — we returned between your regular visits to address the activity you reported and re-treated the affected areas.',
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Reported activity areas were re-treated today.',
      // The tech photo card carries arrival/finish times and the "What Waves did
      // today" cell carries the product count — repeating both here read as filler
      // (audit 2026-07-28). The detail line keeps only what no other cell says.
      detail: [
        data.techVisitCard ? null : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
        'Treatments can take several days to knock activity down fully — contact us if you are still seeing activity after two weeks.',
      ].filter(Boolean).join(' '),
    };
  }

  // Termite V2 carries an honest station-scoped status — same rule as the
  // lawn/T&S branch below: the generic "No high-priority issues" line must
  // not sit above a colony-activity hero saying the opposite. Prefer the
  // dashboard's own summary whenever the payload is present.
  // The header cell carries the short HEADLINE only ("Termite activity
  // observed at 2 stations"); the full body lives in the dashboard hero
  // right below, so printing it here too read the same paragraph twice at
  // heading size (owner eyeball 2026-08-29).
  // Primary-source only: on a combined visit the bait dashboard is a
  // companion and the header keeps the PRIMARY service's status.
  // Cockroach V2: same header rule — short headline only, body in the hero.
  if (data.cockroachReportV2?.status?.label) {
    return {
      heading: 'your service is complete!',
      status: allReady ? 'Ready now' : 'Service complete',
      statusTone: 'neutral',
      result: data.cockroachReportV2.status.label,
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service areas were completed today.',
      detail: data.techVisitCard
        ? ''
        : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
    };
  }
  if (data.termiteReportV2?.source !== 'companion' && (data.termiteReportV2?.status?.label || data.termiteReportV2?.statusSummary)) {
    return {
      heading: 'your service is complete!',
      status: allReady ? 'Ready now' : 'Service complete',
      statusTone: 'neutral',
      result: data.termiteReportV2.status?.label || data.termiteReportV2.statusSummary,
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service areas were completed today.',
      detail: data.techVisitCard
        ? ''
        : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
    };
  }

  // V2 reports (lawn/T&S) list what we are watching — the generic
  // "No high-priority issues were noted." line must not sit two cards above
  // a finding saying the opposite. Use the snapshot's own peace-of-mind line
  // instead.
  const v2Snapshot = data.reportV2?.snapshot;
  if (v2Snapshot?.watching?.length) {
    return {
      heading: 'your service is complete!',
      status: allReady ? 'Ready now' : 'Service complete',
      statusTone: 'neutral',
      // A lawn report with the lead block prints the
      // snapshot headline right below as its own heading — not here too.
      result: v2Snapshot.peaceOfMind
        || (data.reportV2?.lead ? null : v2Snapshot.statusHeadline)
        || 'Service completed — we noted items to keep an eye on; details are below.',
      completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service areas were completed today.',
      // Times live on the tech card, product count on "What Waves did today" —
      // only state the completion here when neither is on screen (audit 2026-07-28).
      detail: data.techVisitCard
        ? ''
        : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
    };
  }

  // Callback (re-service) record, keyed on the server's is_callback-derived
  // block rather than the editable service name (audit 2026-08-30 G3/G4):
  // sits BELOW every honest-status branch above so a needs-attention gauge
  // or a program dashboard headline is never overwritten by "took care of
  // it", and carries the lawn-vs-pest wording plus the "$0 — included with
  // WaveGuard" line the tech completion panel promises the customer.
  if (reservice) {
    // Pest V2 carries its own honest status ("One step recommended" /
    // "Action needed") — same rule as the cockroach/termite/snapshot
    // branches above: it must not be overwritten by "took care of it!".
    const pestStatus = data.pestReportV2?.status;
    if (pestStatus?.label && String(pestStatus.key || '') === 'action') {
      return {
        heading: 'your service is complete!',
        status: allReady ? 'Ready now' : 'Service complete',
        statusTone: 'neutral',
        result: pestStatus.label,
        completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : (reservice.completedFallback || 'Reported areas were re-treated today.'),
        detail: [
          data.techVisitCard ? null : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
          reservice.expectation || null,
          reservice.billingLine || null,
        ].filter(Boolean).join(' '),
      };
    }
    return reserviceStatus();
  }

  return {
    heading: 'your service is complete!',
    status: allReady ? 'Ready now' : 'Service complete',
    statusTone: allReady ? 'ready' : 'neutral',
    result: pestVisitResultLine(data) || 'Service completed. Visit details are below.',
    completedLine: completedAreas ? `${completedItems.length} area${completedItems.length === 1 ? '' : 's'} completed · ${completedAreas}` : 'Service areas were completed today.',
    detail: data.techVisitCard
      ? ''
      : (completionTime ? `${technician} completed the visit at ${completionTime}.` : `${technician} completed the visit.`),
  };
}

// "Today's result" on a routine Pest V2 visit (owner 2026-10-04: "Service
// completed. Visit details are below." says nothing). Two facts the record
// already carries: where we treated and the pressure the customer is shown
// on the gauge. No treatment and no shown pressure => null, and the caller
// keeps the generic line.
// Where = the areas the technician recorded on the applied products, read
// through the shared interior/exterior area list, on a visit the server
// confirms was treated (treatmentPerformed === true; null means the product
// load failed). Never the re-entry targets: a record with no area keeps a
// default interior timer, which is guidance, not a location (Codex P1).
function pestVisitResultLine(data = {}) {
  if (!data.pestReportV2) return null;
  const areas = data.treatmentPerformed === true && Array.isArray(data.applications)
    // A station, cartridge or monitor row is a device checked, not a
    // product applied (isProductApplication, the Products Applied rule).
    ? data.applications.filter(isProductApplication)
      .flatMap((app) => String(app?.applicationArea || '').split(',').map((area) => area.trim()))
    : [];
  // The Fast Complete sheet records its own two chips, "Outside" and
  // "Inside", which the shared list does not carry (Codex P2 r4 #5888).
  const outside = areas.some((area) => area === 'Outside' || TREATMENT_AREA_SCOPES.exterior.includes(area));
  const inside = areas.some((area) => area === 'Inside' || TREATMENT_AREA_SCOPES.interior.includes(area));
  let where = null;
  if (outside && inside) where = 'We treated outside and inside.';
  else if (outside) where = 'We treated outside.';
  else if (inside) where = 'We treated inside.';
  const pressure = data.pestPressure;
  const pressureLabel = pressure?.enabled && pressure?.showOnCustomerReport && typeof pressure.label === 'string'
    ? pressure.label.trim().toLowerCase()
    : '';
  // "Pest pressure", the gauge's own name: the score can blend the review
  // window's reports, re-services and risk factors, so it is not "today's
  // activity" (Codex P2 r2 #5888).
  const activity = pressureLabel ? `Pest pressure: ${pressureLabel}.` : null;
  return [where, activity].filter(Boolean).join(' ') || null;
}

function dynamicHeroSummary(data) {
  if (data?.serviceLine === 'lawn' && data?.lawnAssessment?.customerSummary) {
    return `Lawn assessment is complete. ${data.lawnAssessment.customerSummary}`;
  }
  const context = data?.dynamicContext || {};
  if (!context.reentry && !context.pressureTrend) return null;
  const findings = Array.isArray(data?.findings) ? data.findings : [];
  if (findings.some((finding) => ['critical', 'high'].includes(String(finding.severity || '').toLowerCase()))) {
    return 'Service is complete. One recommendation needs your attention to help reduce recurring activity.';
  }
  const pendingTarget = latestPendingReentryTarget(context.reentry?.targets);
  if (pendingTarget) {
    return `Service is complete. ${pendingTarget.label} areas are ready at ${formatReadyTime(pendingTarget.readyAt, context.reentry.displayTimezone)}.`;
  }
  if (context.pressureTrend?.direction === 'down') {
    return `Service is complete. ${context.pressureTrend.customerSummary}`;
  }
  if (context.pressureTrend?.direction === 'up') {
    return 'Service is complete. Pest pressure increased this visit, and we treated the active zones.';
  }
  return 'Your routine service is complete.';
}

function conditionRows(conditions = {}, { weeklyRainIn = null } = {}) {
  // Lawn reports show the week's rain (the number the water card and 7-day
  // chart are built from) so every rain figure on the page agrees; other
  // lines keep the trailing-24h capture (owner 2026-07-30).
  const usingWeeklyRain = weeklyRainIn != null && weeklyRainIn !== '' && Number.isFinite(Number(weeklyRainIn));
  const rainRow = usingWeeklyRain
    ? ['Rain this week', weeklyRainIn, ' in']
    : ['24 Hr Rainfall', conditions.rain_24h_in, ' in'];
  // No Source row: the provider credit is internal provenance, not customer
  // information (owner directive 2026-08-03 — supersedes the codex #3093/r14
  // crediting rules, which now apply to nothing rendered here).
  const rows = [
    ['Air temp', conditions.temp_f ?? conditions.temp, '°F'],
    ['Humidity', conditions.humidity_pct ?? conditions.humidity, '%'],
    ['Wind', conditions.wind_mph ?? conditions.wind, ' mph'],
    rainRow,
    ['Sky', conditions.sky ?? conditions.cloudCover, ''],
  ];
  return rows
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([label, value, suffix]) => {
      const suffixText = suffix && Number.isFinite(Number(value)) ? suffix : '';
      return [label, `${value}${suffixText}`];
    });
}

// Pest identity for purpose copy comes from what was RECORDED — the product's
// own name first (the SKU says what it is), then the technician's target list.
// Ambiguity or no match fails CLOSED to null and the copy stays generic: a
// wrong pest on a customer report is worse than a generic line (Advion
// COCKROACH Gel was captioned "Targeted ant bait" and two fogged roach
// products read "Mosquito pressure reduction" on a live cockroach report,
// 2026-08-02 — method keywords like bait/fog say the equipment, not the pest).
const APPLICATION_PEST_FAMILIES = [
  { noun: 'cockroach', plural: 'cockroaches', pattern: /\b(?:cock)?roach(?:es)?\b/i },
  { noun: 'ant', plural: 'ants', pattern: /\bants?\b/i },
  { noun: 'mosquito', plural: 'mosquitoes', pattern: /\bmosquito(?:e?s)?\b/i },
  { noun: 'termite', plural: 'termites', pattern: /\btermites?\b/i },
  { noun: 'flea', plural: 'fleas', pattern: /\bfleas?\b/i },
  { noun: 'bed bug', plural: 'bed bugs', pattern: /\bbed\s*bugs?\b/i },
  { noun: 'spider', plural: 'spiders', pattern: /\bspiders?\b/i },
  { noun: 'rodent', plural: 'rodents', pattern: /\brodents?\b|\bmice\b|\bmouse\b|\brats?\b/i },
];

function matchedPestFamilies(text = '') {
  if (!text) return [];
  // Live targets arrive both as display labels ("German cockroaches") and as
  // canonical enum keys ("german_roaches", "ghost_ant") — `_` is a regex word
  // character, so \b patterns silently miss the keys without this.
  const normalized = String(text).replace(/[_-]+/g, ' ');
  return APPLICATION_PEST_FAMILIES.filter((family) => family.pattern.test(normalized));
}

export function applicationPestFamily(app = {}) {
  const byName = matchedPestFamilies(String(app.product?.name || ''));
  if (byName.length) return byName.length === 1 ? byName[0] : null;
  const targets = (Array.isArray(app.targets) ? app.targets : [])
    .map((target) => String(target || '').trim()).filter(Boolean);
  if (!targets.length) return null;
  // Matched per target, not on the joined text: an unrecognized co-target
  // (e.g. Gentrol's prefill of cockroaches + drain flies + pantry pests)
  // means the recorded scope is wider than any one family — that is
  // ambiguity, not a match (codex P1, PR #3181 r1).
  const families = new Set();
  for (const target of targets) {
    const matched = matchedPestFamilies(target);
    if (matched.length !== 1) return null;
    families.add(matched[0]);
  }
  return families.size === 1 ? families.values().next().value : null;
}

// A spray adjuvant (the surfactant in the tank mix), by name, category or
// active ingredient. One test for the label and the technical details, so
// the two never disagree (GitHub Codex P1 on 4cc22e648b).
function isSprayAdjuvant(app = {}) {
  const product = app.product || {};
  return /surfactant|adjuvant|wetting/i.test(`${product.name || ''} ${product.category || ''} ${product.active_ingredient || ''}`);
}

export function applicationPurpose(app = {}, serviceLine = 'pest') {
  const method = String(app.method || '').toLowerCase();
  const product = String(app.product?.name || '').toLowerCase();
  const category = String(app.product?.category || '').toLowerCase();
  if (serviceLine === 'lawn') {
    // Classify by WHAT the product is (active ingredient + category + name),
    // never by method alone: "spot treatment" used to imply weed control, which
    // mislabeled a spot-applied insecticide (clothianidin) as targeting "visible
    // weed pressure" on a live report (audit 2026-07-28).
    const active = String(app.product?.active_ingredient || '').toLowerCase();
    const hay = `${product} ${category} ${active}`;
    if (/insect|chinch|grub|bifen\w*|\w*thrin\b|pyrethroid|imidacloprid|dinotefuran|clothianidin|thiamethoxam|fipronil|trichlorfon|spinosad|indoxacarb/.test(hay)) return 'Lawn insect control';
    if (/fung|azoxy|propiconazole|thiophanate|chlorothalonil|myclobutanil/.test(hay)) return 'Fungus control application';
    if (/pre.?emerg|prodiamine|dithiopyr|pendimethalin/.test(hay)) return 'Weed prevention application';
    if (/herb|weed|celsius|atrazine|2,?4-?d|metsulfuron|halosulfuron|sedgehammer|sulfentrazone|dicamba/.test(hay)) return 'Targeted weed treatment';
    if (/fert|\b\d{1,2}-\d{1,2}-\d{1,2}\b|chelat|micro[\s-]?nutrient|iron|humic|kelp|potash|nitrogen|urea|sulfur/.test(hay)) return 'Lawn nutrient application';
    if (method.includes('granular') || category.includes('fert')) return 'Lawn nutrient application';
    return 'Lawn treatment application';
  }
  // A spray adjuvant (the surfactant in the tank mix) is no treatment of its
  // own: never "Perimeter protection" (or a mosquito treatment) because of
  // the mix it rode in (owner report review 2026-10-03). Tree & shrub's own
  // branch below gives it the same label.
  if (isSprayAdjuvant(app)) return 'Spray coverage aid';
  if (serviceLine === 'mosquito') return 'Mosquito pressure reduction';
  if (serviceLine === 'tree_shrub') {
    // Classify from name + category + ACTIVE ingredient — blank/Uncategorized
    // catalog rows (Delta Dust/deltamethrin, Elector PSP/spinosad, Bifen XTS)
    // classify by active elsewhere, and the card must agree with the hero
    // treatment claim (codex P2 r14).
    const active = String(app.product?.active_ingredient || '').toLowerCase();
    const hay = `${product} ${category} ${active}`;
    if (/surfactant|adjuvant|wetting/.test(hay)) return 'Spray coverage aid';
    if (/drench|(?:root|soil)[\s_-]*inject/.test(method)) return 'Systemic root-zone treatment';
    if (method.includes('inject')) return 'Trunk injection';
    if (/herb|weed/.test(category)) return 'Targeted weed treatment';
    if (/fung|azoxy|propiconazole|thiophanate|chlorothalonil|phosphite|phosphonate|copper/.test(hay)) return 'Disease control application';
    if (/insect|mitic|bifen\w*|\w*thrin\b|pyrethroid|spinosad|spinetoram|indoxacarb|imidacloprid|dinotefuran|clothianidin|thiamethoxam|abamectin|spirotetramat|pyriproxyfen|fipronil|acephate|\bigr\b/.test(hay)) return 'Insect & mite control';
    if (/fert|\b\d{1,2}-\d{1,2}-\d{1,2}\b|chelat|micro[\s-]?nutrient/.test(hay)) return 'Plant nutrition application';
    return 'Plant health treatment';
  }
  if (serviceLine === 'termite' || serviceLine === 'rodent') {
    const specialtyPurpose = termiteOrRodentPurpose(app, product, method);
    if (specialtyPurpose) return specialtyPurpose;
  }
  if (method.includes('bait') || product.includes('bait') || product.includes('gel')) {
    const family = applicationPestFamily(app);
    return family ? `Targeted ${family.noun} bait` : 'Targeted bait placement';
  }
  if (method.includes('perimeter') || method.includes('broadcast')) return 'Perimeter protection';
  if (method.includes('spot') || method.includes('pin')) return 'Targeted treatment';
  if (method.includes('fog')) {
    const family = applicationPestFamily(app);
    if (family?.noun === 'mosquito') return 'Mosquito pressure reduction';
    return family ? `Targeted ${family.noun} treatment` : 'Space fog treatment';
  }
  return 'Treatment application';
}

const STATIC_APPLICATION_PURPOSE_COPY = Object.freeze({
  'Lawn treatment application': 'Recorded as part of today’s lawn care visit and treatment plan.',
  'Station service': 'Checked or serviced at the documented station locations.',
  'Wood borate treatment': 'Applied to accessible bare wood framing so the borate penetrates and protects treated wood against wood-destroying insects and decay fungi.',
  'Bait placement': 'Placed at documented activity or monitoring points.',
  'Perimeter protection': 'Used along treated exterior zones to maintain the protective band.',
  'Targeted bait placement': 'Placed at documented activity or monitoring points.',
  'Space fog treatment': 'Applied as a fine mist within the treated areas documented for this visit.',
  'Targeted treatment': 'Applied only where activity or conditions called for treatment.',
  'Mosquito pressure reduction': 'Applied to reduce resting adult mosquito pressure around target areas.',
});

function termiteOrRodentPurpose(app = {}, product = '', method = '') {
  if (isBoraCareApplication({ ...app, productName: product })) return 'Wood borate treatment';
  if (method.includes('station')) return 'Station service';
  if (method.includes('bait')) return 'Bait placement';
  return null;
}

// Recorded per-application targets as customer-readable text. Targets arrive
// both as display labels ("Large patch") and canonical enum keys
// ("take_all_root_rot") — convert underscores (enum separators) to spaces so
// keys never print raw, but KEEP hyphens: display labels like "Take-all root
// rot" spell them deliberately (unlike matchedPestFamilies, which only
// matches and can flatten both).
export function recordedTargetsText(app = {}) {
  const targets = (Array.isArray(app.targets) ? app.targets : [])
    .map((t) => String(t || '').replace(/_+/g, ' ').trim())
    .filter(Boolean);
  return targets.length ? targets.join(', ').toLowerCase() : '';
}

// Governed disease vocabulary for the fungicide purpose line: target chips
// accept unrestricted free text (ProductTargetsPicker), so only names
// recognized as turf diseases may render — ANY unrecognized target fails
// the WHOLE line closed to the generic copy, mirroring
// applicationPestFamily's unrecognized-co-target rule (codex P1 #3187
// r16; the completion intake gate also rejects banned copy in targets,
// this is the render-side backstop for records that predate it).
// Vocabulary mirrors the catalog prefill lists (20260723000001 /
// 20260801300000) — including the oomycete set (Pythium blight /
// damping-off, yellow tuft) so Banol/Subdue prefills render (codex P2
// r17). "Pythium root rot" is deliberately absent: that migration's own
// pre-push P1 keeps root-rot claims off lawn reports (ornamental-label
// use only).
const LAWN_DISEASE_TARGET_RE = /^(?:brown patch(?: ?\/ ?large patch)?|large patch|gray leaf spot|grey leaf spot|take[- ]?all root rot|fairy ring|dollar spot|anthracnose|pythium(?: (?:blight|damping[- ]?off))?|yellow tuft(?: \(downy mildew\))?|rust|leaf spot|melting out|summer patch|powdery mildew|slime mold)$/i;

export function recognizedDiseaseTargetsText(app = {}) {
  const targets = (Array.isArray(app.targets) ? app.targets : [])
    .map((t) => String(t || '').replace(/_+/g, ' ').trim())
    .filter(Boolean);
  if (!targets.length) return '';
  if (!targets.every((t) => LAWN_DISEASE_TARGET_RE.test(t))) return '';
  return targets.join(', ').toLowerCase();
}

export function applicationPurposeCopy(app = {}, serviceLine = 'pest') {
  const purpose = applicationPurpose(app, serviceLine);
  if (purpose === 'Targeted weed treatment') return 'Applied where visible weed pressure or service notes called for targeted control.';
  if (purpose === 'Lawn insect control') {
    // Name only the RECORDED targets — a hardcoded "chinch bugs and grubs"
    // example could describe an off-target use or imply unsupported history
    // when the application was tagged for something else (codex P2 #3038 r4).
    const insectTargets = recordedTargetsText(app);
    return insectTargets
      ? `Applied to protect the turf from ${insectTargets}, where activity, history, or seasonal pressure called for it.`
      : 'Applied to protect the turf from lawn-damaging insects where activity, history, or seasonal pressure called for it.';
  }
  if (purpose === 'Weed prevention application') return 'Applied to stop new weeds before they sprout, ahead of the season when they spread fastest.';
  if (purpose === 'Fungus control application') {
    // Recognized-disease-vocabulary guard: the names come from the
    // completion form's target chips — untrimmed catalog prefill (never
    // claim OBSERVED, codex P1 r3), hand-typed free text (never claim the
    // label DESIGNED it, r10; never render unvetted claims at all, r16).
    // Only governed disease names print; recording is the only claim made.
    const diseaseTargets = recognizedDiseaseTargetsText(app);
    return diseaseTargets
      ? `Applied to protect the turf against ${diseaseTargets}, the targets your technician recorded for this application.`
      : 'Applied to support turf health where fungus pressure or seasonal conditions called for protection.';
  }
  if (purpose === 'Lawn nutrient application') {
    return 'Used to support turf density, color, and recovery within the documented lawn program.';
  }
  if (STATIC_APPLICATION_PURPOSE_COPY[purpose]) return STATIC_APPLICATION_PURPOSE_COPY[purpose];
  const pestFamily = applicationPestFamily(app);
  if (pestFamily && purpose === `Targeted ${pestFamily.noun} bait`) {
    return `Placed in small amounts where ${pestFamily.plural} travel and hide, at the placement points documented for this visit.`;
  }
  if (pestFamily && purpose === `Targeted ${pestFamily.noun} treatment`) {
    return `Applied as a fine mist within the treated areas for the ${pestFamily.plural} documented on this visit.`;
  }
  const targets = (Array.isArray(app.targets) ? app.targets : []).filter(Boolean);
  const targetText = targets.length ? targets.join(', ').toLowerCase() : '';
  if (purpose === 'Systemic root-zone treatment') {
    return `Applied at the root zone so the active ingredient moves up through the plant's vascular system${targetText ? ` to control the ${targetText} activity documented today` : ''}.`;
  }
  if (purpose === 'Insect & mite control') {
    return `Applied to the affected foliage and stems${targetText ? ` to control the ${targetText} activity documented today` : ''}.`;
  }
  if (purpose === 'Trunk injection') return 'Delivered directly into the trunk so the treatment moves with the tree’s own vascular flow.';
  if (purpose === 'Disease control application') return 'Applied to protect foliage where disease-like signals or seasonal conditions called for it.';
  if (purpose === 'Plant nutrition application') return 'Applied to feed the documented plants — supporting color, density, root development, and new growth within the plant health program.';
  if (purpose === 'Spray coverage aid') {
    // Tree & shrub keeps its leaf wording; on any other visit the additive
    // rides an exterior spray, in the approved product wording (server
    // report-product-copy.js, LESCO 90/10).
    return serviceLine === 'tree_shrub'
      ? 'Added to the tank mix so the treatment spreads and holds on waxy leaves and stems instead of beading off.'
      : 'Added to the spray so it covers evenly and sticks to surfaces. It isn’t a pesticide on its own.';
  }
  if (purpose === 'Plant health treatment') return 'Applied as part of the documented plant health program for this visit.';
  return 'Application recorded for this visit.';
}

function productIdentifierDetails(app = {}) {
  const details = [];
  const epa = applicationEpaReg(app);
  const active = String(app.product?.active_ingredient || '').trim();
  if (epa) details.push(`EPA registration number recorded: ${epa}.`);
  if (active) details.push(`Active ingredient recorded: ${active}.`);
  return details;
}

export function applicationTechnicalExplanation(app = {}, serviceLine = 'pest') {
  const method = String(app.method || '').toLowerCase();
  const productName = String(app.product?.name || 'This product');
  const active = String(app.product?.active_ingredient || '').trim();
  const product = productName.toLowerCase();
  const details = [];

  if (serviceLine === 'lawn') {
    details.push(`${productName} was documented as part of today’s lawn treatment plan. The treatment is interpreted against turf density, weed pressure, fungus signal, color health, thatch, irrigation context, and recent lawn history so the next visit can track response instead of treating each visit as isolated.`);
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (serviceLine === 'tree_shrub') {
    const isSurfactant = /surfactant|adjuvant|wetting/i.test(`${productName} ${active}`);
    const isHerbicide = applicationPurpose(app, serviceLine) === 'Targeted weed treatment';
    const isSystemic = method.includes('drench') || method.includes('inject')
      || /dinotefuran|imidacloprid|spirotetramat|systemic/i.test(active);
    if (isSurfactant) {
      details.push(`${productName} is a spray adjuvant, not a pesticide. It lowers the surface tension of the spray so the treatment spreads evenly and holds on waxy leaves, stems, and the protective coatings of pests like scale and mealybugs — improving the coverage and performance of the products it is mixed with.`);
    } else if (isHerbicide) {
      const area = String(app.applicationArea || '').trim();
      const targets = recordedTargetsText(app);
      details.push(`${productName} was applied in the treated areas recorded for this visit${area ? ` (${area})` : ''}${targets ? ` for the documented targets: ${targets}` : ' for documented weed control'}.`);
    } else if (isSystemic) {
      details.push(`${productName} is a systemic treatment${active ? ` (active ingredient: ${active})` : ''}. It is absorbed into the plant and moved through its vascular system, so sap-feeding pests such as scale, mealybugs, and whiteflies take it in as they feed — including pests concealed under waxy coverings or tucked into branch crotches where contact sprays cannot reach. Systemic protection builds over days to weeks and keeps working between visits.`);
    } else {
      details.push(`${productName} was applied to the affected plants${active ? ` (active ingredient: ${active})` : ''} per its label directions, targeting the documented activity while minimizing impact on the surrounding landscape.`);
    }
    details.push('The application is tracked against this property’s plant inventory, photo history, and prior treatments so the next visit measures response rather than starting over.');
    details.push(...productIdentifierDetails(app));
    return details;
  }

  // A spray adjuvant is no residual application or bait of its own: it is
  // described for what it does to the spray, as its label reads (GitHub
  // Codex P1 on 4cc22e648b).
  if (isSprayAdjuvant(app)) {
    details.push(`${productName} is a spray adjuvant, not a pesticide. It is mixed into the spray so the treatment spreads evenly and sticks to the treated surfaces, improving the coverage of the products it is mixed with.`);
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (method.includes('bait') || product.includes('bait') || product.includes('gel')) {
    const family = applicationPestFamily(app);
    // The transfer/sharing mechanism is only documented for social or
    // aggregating insects (ants, cockroaches, termites); rodents get
    // travel-route copy, and every other or unknown target gets feeding-only
    // copy — the fail-closed path must not invent a treatment mechanism
    // either (pre-push P1, 2026-08-03).
    if (family?.noun === 'rodent') {
      details.push(`${productName} is a targeted bait placement, positioned along documented travel routes and activity points so rodents encounter it where they already move.`);
    } else if (['ant', 'cockroach', 'termite'].includes(family?.noun)) {
      details.push(`${productName} is a targeted bait placement. Foraging ${family.plural} feed on the bait and can share it with others in the nest or harborage, which helps reduce activity at the source instead of only where it is visible.`);
      details.push(`Bait depends on foraging behavior, so some activity near the placement for a short period can be normal while ${family.plural} find and feed on the bait.`);
    } else {
      const feeders = family ? family.plural : 'the target pests';
      details.push(`${productName} is a targeted bait placement. It works as ${feeders} feed on it at the placement points, which helps reduce activity at the source instead of only where it is visible.`);
      details.push(`Bait depends on feeding behavior, so some activity near the placement for a short period can be normal while ${feeders} find and feed on the bait.`);
    }
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (method.includes('perimeter') || method.includes('broadcast')) {
    details.push(`${productName} was used as a residual exterior perimeter application. Target pests contact treated surfaces as they move through edges, thresholds, utility penetrations, protected corners, and other entry-prone paths.`);
    details.push('The goal is to reduce entry pressure by maintaining a label-directed treatment band outside the structure. This is designed for residual control over time, not as a guarantee that every insect stops immediately at the edge of the treated zone.');
    if (/demand|cs|lambda/i.test(`${productName} ${active}`)) {
      details.push('Demand CS is a capsule-suspension formulation; the active ingredient is held in small capsules that remain on treated surfaces and release as pests contact the application zone.');
    }
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (method.includes('spot') || method.includes('pin')) {
    details.push(`${productName} was used as a targeted application at documented activity points. This limits treatment to the areas where activity, access, or conducive conditions were observed.`);
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (serviceLine === 'mosquito' || (method.includes('fog') && applicationPestFamily(app)?.noun === 'mosquito')) {
    details.push(`${productName} was documented for mosquito pressure reduction around target resting areas. Mosquito applications are interpreted with weather, shade, moisture, foliage, and recurring pressure because outdoor pressure can rebuild from nearby breeding or resting sites.`);
    details.push(...productIdentifierDetails(app));
    return details;
  }

  if (method.includes('fog')) {
    // A fog on a pest visit is not a mosquito application — the pest, when
    // known, comes from the recorded identity, never from the equipment. The
    // copy states only what is documented: the method, the treated areas,
    // and the recorded target (no reach/performance claims).
    const family = applicationPestFamily(app);
    details.push(`${productName} was applied as a fine fog, distributing the treatment as fine droplets across the areas documented for this visit${family ? ` for the recorded ${family.plural}` : ''}.`);
    details.push(...productIdentifierDetails(app));
    return details;
  }

  details.push(`${productName} was documented for this service visit. The application is interpreted with the treated zones, target pests, technician findings, site conditions, and recent service history.`);
  details.push(...productIdentifierDetails(app));
  return details;
}

function applicationEpaReg(app = {}) {
  const raw = String(app.product?.epa_reg || app.epaReg || '').trim();
  // Catalog rows for unregistered products (fertilizers, micronutrients) store
  // the literal "N/A" — rendering an "EPA Reg. No.: N/A" cell reads like missing
  // paperwork to a customer. Treat it as absent so the cell hides.
  if (/^n\/?a$/i.test(raw) || /^none$/i.test(raw)) return '';
  return raw;
}

function applicationActiveIngredient(app = {}) {
  return app.product?.active_ingredient || app.activeIngredient || '';
}

function applicationProductSummary(app = {}) {
  return app.product?.service_report_summary || app.product?.public_summary || '';
}

function applicationPrecautionSummary(app = {}) {
  return app.product?.precaution_summary || '';
}

function applicationReentrySummary(app = {}) {
  return app.product?.reentry_summary || '';
}

function applicationManufacturer(app = {}) {
  return app.product?.manufacturer || '';
}

// GATE_REPORT_PRODUCT_COPY (owner-approved 2026-09-28) — the server omits
// `report_copy` entirely when the gate is off or the product has no
// approved wording, so this reads as absent, never a placeholder.
function applicationReportCopy(app = {}) {
  return app.product?.report_copy || null;
}

// Product-specific watering guidance for the lawn report, sourced ONLY from the
// approved per-product irrigation note (label-derived `irrigation_notes`). We do
// not synthesize watering intervals from product category/name — that would
// invent label-like guidance, which the product-safety convention forbids
// (see server report-copy-context.js: "do not invent numbers"). When a product
// has no approved watering note, returns null and the report shows the neutral,
// service-note-deferring guidance carried once in the section explainer.
export function lawnWateringGuidance(app = {}) {
  const note = String(app.product?.irrigation_notes || '').trim();
  if (!note) return null;
  return { headline: 'Watering note for this product', detail: note };
}

function applicationZoneText(app = {}, zoneById = new Map(), serviceLine = 'pest') {
  // A spot product's frozen "where it was used" (GATE_LAWN_REPORT_FACTS): the server sends it only for a spot row of a
  // lawn visit that froze it; every other row keeps the zone text below.
  if (typeof app.areaUse === 'string' && app.areaUse.trim()) return app.areaUse.trim();
  const zones = applicationZoneIds(app).map((id) => zoneById.get(String(id))).filter(Boolean);
  if (!zones.length) return app.applicationArea || 'Treated area recorded';
  // Applied to every zone → a friendly whole-coverage phrase beats listing each one
  // (and the internal A/B/C/D zone letters mean nothing to a homeowner). "Your whole
  // lawn" is only right for lawn; perimeter pest/mosquito/tree covers the property.
  const totalZones = zoneById.size;
  if (totalZones > 1 && zones.length >= totalZones) return serviceLine === 'lawn' ? 'Your whole lawn' : 'Your whole property';
  // Otherwise name the AREAS the customer recognizes — never the internal letters.
  const labels = zones.map((zone) => zone.label).filter(Boolean);
  if (labels.length) return labels.join(', ');
  return app.applicationArea || 'Treated area recorded';
}

// `app` is any application in the group — the group key includes the purpose
// string, so every member resolves the same pest family by construction.
function applicationGroupPurposeCopy(purpose, serviceLine = 'pest', app = {}) {
  if (purpose === 'Perimeter protection') {
    return 'These products were used along treated exterior zones to help maintain the protective band.';
  }
  if (purpose === 'Lawn nutrient application') {
    return 'These products were applied as part of the lawn program to support turf density, color, and recovery.';
  }
  if (purpose === 'Targeted weed treatment') {
    return 'These products were applied where visible weed pressure or service notes called for targeted control.';
  }
  if (purpose === 'Lawn insect control') {
    return 'These products were applied to protect the turf from lawn-damaging insects where activity, history, or seasonal pressure called for it.';
  }
  if (purpose === 'Weed prevention application') {
    return 'These products were applied to stop new weeds before they sprout.';
  }
  if (purpose === 'Fungus control application') {
    return 'These products were applied to support turf health where fungus pressure or seasonal conditions called for protection.';
  }
  if (purpose === 'Mosquito pressure reduction') {
    return 'These products were applied to reduce mosquito pressure around target resting areas.';
  }
  const family = applicationPestFamily(app);
  if (family && purpose === `Targeted ${family.noun} bait`) {
    return `These bait placements target ${family.plural} where they travel and hide.`;
  }
  if (family && purpose === `Targeted ${family.noun} treatment`) {
    return `These products were applied as a fine mist within the treated areas for the ${family.plural} documented on this visit.`;
  }
  if (purpose === 'Targeted bait placement') return 'These products were placed at documented activity or monitoring points.';
  if (purpose === 'Space fog treatment') return 'These products were applied as a fine mist within the treated areas documented for this visit.';
  return applicationPurposeCopy({ method: '', product: {} }, serviceLine).replace(/^Application recorded.*$/i, 'These products were documented for this service visit.');
}

function groupApplicationsByPurpose(applications = [], data = {}) {
  const zoneById = new Map((data.zones || []).map((zone) => [String(zone.id), zone]));
  const groups = new Map();
  for (const app of applications) {
    const purpose = applicationPurpose(app, data.serviceLine);
    const method = app.methodLabel || formatEnumLabel(app.method) || 'Application';
    const zones = applicationZoneText(app, zoneById, data.serviceLine);
    const key = [purpose, method, zones].join('|');
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        purpose,
        method,
        zones,
        copy: applicationGroupPurposeCopy(purpose, data.serviceLine, app),
        products: [],
      });
    }
    groups.get(key).products.push(app);
  }
  return Array.from(groups.values());
}

function conditionInterpretation(conditions = {}, { applicationMade = true } = {}) {
  if (!applicationMade) return 'Weather conditions were documented for this service visit.';
  const wind = Number(conditions.wind_mph ?? conditions.wind);
  const rain = Number(conditions.rain_24h_in);
  const hasWind = Number.isFinite(wind);
  const hasRain = Number.isFinite(rain);
  if (!hasWind && !hasRain) {
    return 'Weather was marked suitable for treatment.';
  }
  if (Number.isFinite(wind) && wind > 10) {
    return 'Wind was elevated, so treatment was adjusted to match label and site conditions.';
  }
  if (Number.isFinite(rain) && rain > 0.25) {
    return 'Rainfall in the 24 hours before treatment was noted. Treatment decisions were adjusted for site conditions.';
  }
  if (hasRain && hasWind && rain <= 0.1 && wind <= 10) {
    // rain_24h_in is a point-in-time 24-hour capture — a wet week can end
    // in a dry final day, and unqualified "low rainfall" beside the weekly
    // "Rain this week" row reads as a contradiction (codex P2 r39).
    return 'Weather was suitable for treatment. Low rainfall in the 24 hours before the visit and moderate wind supported exterior application.';
  }
  if ((!hasRain || rain <= 0.1) && (!hasWind || wind <= 10)) {
    return 'Weather was marked suitable for treatment.';
  }
  return 'Conditions were documented at application time for this service record.';
}

function weatherIconInfo(conditions = {}, weatherCall) {
  const wind = Number(conditions.wind_mph ?? conditions.wind);
  const rain = Number(conditions.rain_24h_in);
  const sky = String(conditions.sky || conditions.condition || '').toLowerCase();
  const headline = String(weatherCall?.headline || '').toLowerCase();
  const signal = `${sky} ${headline}`.toLowerCase();

  if ((Number.isFinite(wind) && wind > 10) || /\bwind\b/.test(headline)) return { Icon: Wind, label: 'Wind noted', kind: 'wind' };
  if ((Number.isFinite(rain) && rain > 0.1) || /\brain|storm|shower|drizzle\b/.test(signal)) {
    return { Icon: CloudRain, label: 'Rain noted', kind: 'rain' };
  }
  if (/\bclear|sun|sunny\b/.test(signal)) return { Icon: Sun, label: 'Sunny conditions', kind: 'sun' };
  if (/\bpartly|mostly sunny|few clouds\b/.test(signal)) return { Icon: CloudSun, label: 'Partly cloudy', kind: 'partly' };
  if (/\bcloud|overcast\b/.test(signal)) return { Icon: Cloud, label: 'Cloud cover', kind: 'cloud' };
  return { Icon: CloudSun, label: 'Treatment weather', kind: 'partly' };
}

// Animated weather mark for the conditions panel — etched-instrument line work
// in the report ink at one 1.6px stroke weight, cool glass tints, and a single
// condition-matched motion each (sun turns, rain falls, clouds drift, wind
// flows). Animates in live mode only; static/pdf/reduced-motion get the
// settled frame via the shared media block.
function AnimatedWeatherIcon({ kind = 'partly', live = false }) {
  const ink = 'var(--text)';
  const s = { fill: 'none', stroke: ink, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' };
  const cloud = (d, tint = 'rgba(175, 225, 255, 0.28)', w = 1.6) => (
    <path d={d} fill={tint} stroke={ink} strokeWidth={w} strokeLinejoin="round" />
  );
  return (
    <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" className={live ? 'wx wx--live' : 'wx'} style={{ display: 'block', overflow: 'visible' }}>
      {kind === 'sun' && (
        <>
          <g className="wx-rays">
            {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
              <line key={a} x1="18" y1="5" x2="18" y2={a % 90 === 0 ? '8.4' : '7.4'} {...s} strokeWidth={1.4} transform={`rotate(${a} 18 18)`} />
            ))}
          </g>
          <circle className="wx-core" cx="18" cy="18" r="6.2" fill="rgba(255, 222, 120, 0.4)" stroke={ink} strokeWidth="1.6" />
          <path d="M13.6 15.4 a5.4 5.4 0 0 1 3.4-2.4" fill="none" stroke="rgba(255,255,255,0.95)" strokeWidth="1.1" strokeLinecap="round" />
        </>
      )}
      {kind === 'partly' && (
        <>
          <g className="wx-rays" style={{ transformOrigin: '13px 12px' }}>
            {[0, 60, 120, 180, 240, 300].map((a) => (
              <line key={a} x1="13" y1="3.6" x2="13" y2="5.8" {...s} strokeWidth={1.3} transform={`rotate(${a} 13 12)`} />
            ))}
          </g>
          <circle cx="13" cy="12" r="4.2" fill="rgba(255, 222, 120, 0.4)" stroke={ink} strokeWidth="1.4" />
          <g className="wx-cloud">
            {cloud('M11.5 28.5 a4.9 4.9 0 0 1 1.2-9.6 A6.4 6.4 0 0 1 25 17 a4.5 4.5 0 0 1 1.5 8.8 Z', 'rgba(255,255,255,0.92)')}
            <path d="M13.6 20.6 a5 5 0 0 1 3.2-1.9" fill="none" stroke="rgba(175,225,255,0.85)" strokeWidth="1" strokeLinecap="round" />
          </g>
        </>
      )}
      {kind === 'cloud' && (
        <>
          <g className="wx-cloud-back">
            {cloud('M14.5 16.5 a4.2 4.2 0 0 1 1-8.2 A5.6 5.6 0 0 1 26 7.4 a3.9 3.9 0 0 1 1.3 7.6 Z', 'rgba(175, 225, 255, 0.22)', 1.3)}
          </g>
          <g className="wx-cloud">
            {cloud('M9.5 27.5 a5.3 5.3 0 0 1 1.3-10.4 A7 7 0 0 1 24.6 14.6 a4.9 4.9 0 0 1 1.7 9.6 Z', 'rgba(255,255,255,0.92)')}
            <path d="M11.8 20.6 a5.4 5.4 0 0 1 3.5-2.1" fill="none" stroke="rgba(175,225,255,0.85)" strokeWidth="1" strokeLinecap="round" />
          </g>
        </>
      )}
      {kind === 'rain' && (
        <>
          {cloud('M10 22.5 a5.6 5.6 0 0 1 1.4-11 A7.4 7.4 0 0 1 26 9.9 a5.1 5.1 0 0 1 1.7 10.1 Z', 'rgba(255,255,255,0.92)')}
          <path d="M12.4 15.2 a5.6 5.6 0 0 1 3.6-2.2" fill="none" stroke="rgba(175,225,255,0.85)" strokeWidth="1" strokeLinecap="round" />
          <g stroke="#0A7EC2" strokeWidth="1.7" strokeLinecap="round">
            <line className="wx-drop wx-drop-1" x1="13.5" y1="26" x2="12.4" y2="30" />
            <line className="wx-drop wx-drop-2" x1="19" y1="26" x2="17.9" y2="30" />
            <line className="wx-drop wx-drop-3" x1="24.5" y1="26" x2="23.4" y2="30" />
          </g>
        </>
      )}
      {kind === 'wind' && (
        <g fill="none" strokeLinecap="round">
          <path className="wx-gust wx-gust-1" d="M4.5 13 h15.5 a3.4 3.4 0 1 0 -3.4 -3.4" stroke="#0A7EC2" strokeWidth="1.7" />
          <path className="wx-gust wx-gust-2" d="M4.5 19 h21.5 a3.4 3.4 0 1 1 -3.4 3.4" stroke={ink} strokeWidth="1.6" />
          <path className="wx-gust wx-gust-3" d="M4.5 25 h12.5 a2.9 2.9 0 1 1 -2.9 2.9" stroke="#7CC7F0" strokeWidth="1.6" />
        </g>
      )}
    </svg>
  );
}

function reviewLocationForReport(data = {}) {
  const haystack = [
    data.serviceAddress,
    data.cityState,
    data.property?.city,
    data.property?.postal_code,
    data.property?.zip,
  ].filter(Boolean).join(' ').toLowerCase();
  return REVIEW_LOCATIONS.find((location) => location.match.some((term) => haystack.includes(term))) || REVIEW_LOCATIONS[3];
}

function ReentryTargetTile({ target, nowMs, mode, timezone }) {
  const readyAtMs = Date.parse(target.readyAt);
  const hasReadyAt = Number.isFinite(readyAtMs);
  const ready = hasReadyAt && readyAtMs <= nowMs;
  return (
    <div className="reentry-target-tile">
      <div className="sr-cell-label">{target.label}</div>
      <div className="reentry-target-value">
        {!hasReadyAt
          ? 'Ready time pending'
          : mode === 'live'
          ? (ready ? 'Ready now' : `Ready in ${formatDuration(readyAtMs - nowMs)}`)
          : `Ready after ${formatReadyTime(target.readyAt, timezone)}`}
      </div>
    </div>
  );
}

function TechnicianVisitLine({ data }) {
  const technician = data.technician || {};
  const name = technician.name || data.technicianName || 'Your Waves technician';
  const initials = technician.initials || name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || 'W';
  const timing = visitTimeRange(data);

  return (
    <div className="tech-visit-line">
      {technician.photoUrl ? (
        <img src={technician.photoUrl} alt={name} className="tech-photo" referrerPolicy="no-referrer" />
      ) : (
        <div className="tech-photo tech-photo-fallback" aria-hidden="true">{initials}</div>
      )}
      <div>
        <div className="tech-name">{name}</div>
        <div className="tech-role">Your Waves technician</div>
        {timing && <div className="tech-visit-times">{timing}</div>}
      </div>
    </div>
  );
}


/* ── Tips from your tech — the note ─────────────────────────────────
   Renders the tips frozen at completion (payload.techNote) as one quoted
   note from the technician, under the Visit Timeline on the live report
   (owner decisions 2026-09-01: first name only, no sign-off, varied
   greeting — the hero already says "Hi {first}", so the note never does —
   live only, never the PDF). The card is a data-glass section like its
   neighbours, so the glass theme dresses it; only the quote treatment is
   local. Greeting and opener are seeded by the record id: the same report
   always reads the same, the next visit's reads differently. */
const TECH_NOTE_GREETINGS = [
  (first) => `Hey ${first},`,
  (first) => `${first},`,
  (first) => `Hello ${first},`,
];
// Neutral on purpose — to the schedule (a one-time visit has no "next
// visit") AND to the treatment method (trapping, exclusion and bait
// stations are not spray work): the opener gets no service context.
const TECH_NOTE_OPENERS = {
  1: ['One thing that will make a real difference:', 'If you do one thing this week, make it this:'],
  2: ['Two things that will make a real difference:', 'A couple of things I’d take care of soon:'],
  3: ['Three things that will make a real difference:', 'A few things I’d take care of soon:'],
};

// A note made only of aftercare tips (what to expect after this service's
// work, owner 2026-10-09) is not "one thing to do": it gets its own opener.
const TECH_NOTE_AFTERCARE_OPENERS = ['Here is what to expect after this visit:', 'A quick note on what comes next:'];

export function techNoteSeed(value) {
  let h = 0;
  for (const ch of String(value || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

// ALL-CAPS records title-case for display, the same rule the hero uses.
function techNoteFirstName(customerName) {
  const raw = String(customerName || '').trim().split(/\s+/)[0] || '';
  if (!raw) return null;
  return raw.length > 1 && raw === raw.toUpperCase() ? raw[0] + raw.slice(1).toLowerCase() : raw;
}

// `firstName` (the payload's greeting first name; '' = none) outranks customerName.
export function composeTechNote({ tips = [], customerName = '', firstName, seed = 0 } = {}) {
  const count = Math.min(Math.max(tips.length, 1), 3);
  const first = techNoteFirstName(firstName !== undefined ? firstName : customerName);
  const greeting = first ? TECH_NOTE_GREETINGS[seed % TECH_NOTE_GREETINGS.length](first) : 'Hey there,';
  // The technician's own line may be something they did or saw at this visit
  // (owner 2026-10-09: advice or an observation, both), which does not read
  // under "One thing that will make a real difference:". A note made only of
  // their own words gets the greeting and no opener.
  if (tips.length > 0 && tips.every((tip) => tip?.source === 'technician')) return { greeting, opener: null };
  const openers = tips.length > 0 && tips.every((tip) => tip?.aftercare === true) ? TECH_NOTE_AFTERCARE_OPENERS : TECH_NOTE_OPENERS[count];
  return { greeting, opener: openers[Math.floor(seed / 7) % openers.length] };
}

export function TechNoteCard({ data, mode = 'live' }) {
  // A photo that fails to load falls back to the initial instead of a
  // broken-image glyph beside the name (hook first: it runs on every render).
  // The page stays mounted across /report/:token navigations, so the failure
  // resets whenever the report or the photo URL changes.
  const [photoBroken, setPhotoBroken] = useState(false);
  const photoKey = `${data?.serviceRecordId || data?.token || ''}|${data?.technician?.photoUrl || ''}`;
  useEffect(() => { setPhotoBroken(false); }, [photoKey]);
  const note = data?.techNote;
  const tips = Array.isArray(note?.tips) ? note.tips.filter((t) => t && t.copy) : [];
  if (mode !== 'live' || !tips.length) return null;
  const techFirst = String(note.technicianFirstName || '').trim();
  const { greeting, opener } = composeTechNote({
    tips,
    firstName: reportGreetingFirstName(data),
    seed: techNoteSeed(data.serviceRecordId || data.token),
  });
  // Live reports with a recorded technician set payload.techVisitCard = true;
  // PDF/static modes and technician-less records keep the initial fallback.
  const photoUrl = data.techVisitCard === true ? (data.technician?.photoUrl || null) : null;
  const initial = (techFirst || 'W')[0].toUpperCase();
  return (
    <section data-glass="card" className="sr-section" id="tech-note">
      <div className="section-eyebrow">{techFirst ? `A note from ${techFirst}` : 'A note from your technician'}</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '10px 0 12px' }}>
        {photoUrl && !photoBroken ? (
          <img src={photoUrl} alt="" className="tech-photo" referrerPolicy="no-referrer" onError={() => setPhotoBroken(true)} style={{ width: 38, height: 38, borderRadius: '50%', objectFit: 'cover' }} />
        ) : (
          <div aria-hidden="true" style={{ width: 38, height: 38, borderRadius: '50%', background: 'var(--text, #04395E)', color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 600, fontSize: 14 }}>{initial}</div>
        )}
        <div>
          <div style={{ fontWeight: 600, color: 'var(--text, #04395E)', lineHeight: 1.3 }}>{techFirst || 'Your technician'}</div>
          <div style={{ fontSize: 14, color: 'var(--muted, #475569)' }}>Your Waves technician</div>
        </div>
      </div>
      <blockquote style={{ position: 'relative', margin: 0, padding: '4px 4px 0 22px' }}>
        <span aria-hidden="true" style={{ position: 'absolute', left: -2, top: -14, fontSize: 56, lineHeight: 1, color: 'var(--line-strong, rgba(4,57,94,0.35))', fontFamily: 'Georgia, serif' }}>“</span>
        <p style={{ margin: '0 0 10px', fontWeight: 600, color: 'var(--text, #04395E)' }}>{greeting}</p>
        {opener && <p style={{ margin: '0 0 10px', lineHeight: 1.6 }}>{opener}</p>}
        {tips.map((tip, i) => (
          <p key={`${tip.id || 'tip'}-${i}`} style={{ margin: '0 0 10px', lineHeight: 1.6 }}>
            {tip.copy}
            {tip.link?.path ? (
              <>
                {' '}
                <a href={tip.link.path}>{tip.link.label || 'My Property'}</a>
              </>
            ) : null}
            {/* The sources behind the tip (tips with facts, owner
                2026-10-24): each label a link after the sentence, inside the
                quote, never the raw URL. The server sends them only with an
                https URL on an allowed host. */}
            {Array.isArray(tip.citations) && tip.citations.length ? (
              <>
                {' '}
                <span className="tech-note-source" style={{ fontSize: 14, color: 'var(--muted, #475569)' }}>
                  {tip.citations.length > 1 ? 'Sources: ' : 'Source: '}
                  {tip.citations.map((citation, j) => (
                    <Fragment key={`${citation.url}-${j}`}>
                      {j ? ', ' : ''}
                      <a href={citation.url} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>{citation.label}</a>
                    </Fragment>
                  ))}
                </span>
              </>
            ) : null}
            {i === tips.length - 1 ? <span aria-hidden="true" style={{ fontFamily: 'Georgia, serif', fontSize: 22, lineHeight: 0, verticalAlign: -6, marginLeft: 3, color: 'var(--line-strong, rgba(4,57,94,0.55))' }}>”</span> : null}
          </p>
        ))}
      </blockquote>
    </section>
  );
}

// "From the Waves blog" (GATE_REPORT_BLOG_POST): the one post the technician
// or the office picked at completion, frozen on the record with its title
// and live URL (the server checks the URL is on the Waves site), plus the
// post's main image when the site has one. Owner 2026-10-22: it sits right
// under the status card (weather), shows the image, and never prints the
// raw URL. Live view only, like the tech note.
export function BlogPostCard({ data, mode = 'live' }) {
  const post = data?.blogPost;
  if (mode !== 'live' || !post?.url || !post?.title) return null;
  try {
    new URL(post.url);
  } catch {
    return null;
  }
  const imageUrl = typeof post.imageUrl === 'string' && /^https:\/\//i.test(post.imageUrl) ? post.imageUrl : null;
  return (
    <section data-glass="card" className="sr-section blog-post-card" id="from-the-blog">
      {/* h2, not .section-eyebrow — see PlanSummaryCard. */}
      <h2>From the Waves blog</h2>
      <a className="blog-post-link" href={post.url} target="_blank" rel="noopener noreferrer">
        {imageUrl && (
          <img className="blog-post-image" src={imageUrl} alt="" loading="lazy" />
        )}
        <span className="blog-post-title">{post.title}</span>
      </a>
    </section>
  );
}

function readinessSummary(context, mode = 'live', nowMsOverride) {
  const fallbackNowMs = mode === 'live' ? Date.now() : Date.parse(context?.generatedAt) || Date.now();
  const nowMs = Number.isFinite(nowMsOverride) ? nowMsOverride : fallbackNowMs;
  const targets = Array.isArray(context?.targets) ? context.targets : [];
  const readyTargets = targets.filter((target) => {
    const readyAtMs = Date.parse(target.readyAt);
    return Number.isFinite(readyAtMs) && readyAtMs <= nowMs;
  });
  const allReady = targets.length > 0 && readyTargets.length === targets.length;
  const areaTypes = targets.map((target) => target.label).filter(Boolean);
  // "Ready time pending" only when NO target has a concrete ready-at —
  // otherwise the chip claimed the time was pending while a live countdown
  // ticked right beside it. With known times, name the last one.
  const readyAtTimes = targets.map((target) => Date.parse(target.readyAt)).filter(Number.isFinite);
  const lastReadyAtMs = readyAtTimes.length ? Math.max(...readyAtTimes) : null;
  const pendingStatus = lastReadyAtMs != null
    ? `Ready after ${formatReadyTime(new Date(lastReadyAtMs).toISOString(), context?.displayTimezone)}`
    : 'Ready time pending';
  return {
    allReady,
    areaType: areaTypes.length ? areaTypes.join(', ') : 'Treatment areas',
    status: targets.length ? (allReady ? 'Ready now' : pendingStatus) : 'See advisory',
    badge: targets.length ? (allReady ? 'Ready now' : 'Re-entry timing') : 'Readiness noted',
    headline: allReady
      ? (areaTypes.length ? `Treated ${areaTypes.join(', ').toLowerCase()} areas are ready now.` : 'Treated areas are ready now.')
      : (context?.customerSummary || 'Review the readiness details below.'),
    precautions: context?.petAdvisory || 'None listed',
  };
}

// What the readiness card and chip show. A frozen condition (lawn) has no clock: the sentence, one status word, the
// precaution line. Anything else is the timed summary above.
function conditionReadiness(condition) {
  return {
    allReady: false,
    condition: true,
    areaType: 'Lawn',
    status: condition.statusLabel || 'Once dry',
    badge: condition.statusLabel || 'Once dry',
    headline: condition.text,
    precautions: condition.pets || 'None listed',
  };
}

function readinessView(context, mode, nowMsOverride) {
  const condition = reentryCondition(context);
  return condition ? conditionReadiness(condition) : readinessSummary(context, mode, nowMsOverride);
}

export function readinessStatusBadge(context, mode = 'live', nowMsOverride) {
  if (!context) return null;
  const summary = readinessView(context, mode, nowMsOverride);
  return {
    label: summary.badge,
    ready: summary.allReady,
  };
}

function useReadinessNow(context, mode) {
  const generatedAtMs = Date.parse(context?.generatedAt) || Date.now();
  const [nowMs, setNowMs] = useState(mode === 'live' ? Date.now() : generatedAtMs);

  useEffect(() => {
    if (mode !== 'live' || !context) return undefined;
    // Tick only while a countdown is actually running: once every target's
    // readyAt has passed (or none has one) the 1 Hz re-render is pure waste —
    // and previously it never stopped for the life of the page.
    const readyAts = (Array.isArray(context.targets) ? context.targets : [])
      .map((target) => Date.parse(target.readyAt))
      .filter(Number.isFinite);
    const lastReadyMs = readyAts.length ? Math.max(...readyAts) : null;
    if (lastReadyMs == null || lastReadyMs <= Date.now()) return undefined;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
      if (Date.now() >= lastReadyMs) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [context, mode]);

  return nowMs;
}

// GATE_LAWN_REPORT_LAYOUT: the "Your part" card. The re-entry sentence is the report's own (the
// re-entry builder's customerSummary, a timed line or a condition, with its pet advisory); the
// card prints the watering banner once and the lead's own homeowner step beside it.
function LawnYourPart({ data, mode, token, othersCarryInstruction = false, nowMs: clockMs = Date.now(), printing = false }) {
  const context = data.dynamicContext?.reentry;
  const nowMs = useReadinessNow(context, mode);
  const reentry = context ? reentryRow(context, readinessView(context, mode, nowMs)) : null;
  // The re-entry card records that the customer saw its timer; this card replaces it, so the event is sent
  // when this card RENDERS timed readiness content (a row for timed targets), once. A condition has no timer;
  // a finished timer with no pet advisory renders no row, so nothing was seen and nothing is recorded.
  const timedShown = reentryIsTimed(context) && reentry !== null;
  useEffect(() => {
    if (mode !== 'live' || !timedShown) return;
    trackReportEvent(token, 'reentry_timer_viewed');
  }, [context, mode, token, timedShown]);
  return (
    <LawnYourPartCard
      banner={data.reportV2?.banner}
      reentry={reentry}
      lines={alsoSteps(data.reportV2?.lead)}
      othersCarryInstruction={othersCarryInstruction}
      nowMs={clockMs}
      printing={printing}
      style={{ marginTop: 16 }}
    />
  );
}

// Technician recommendations (owner 2026-08-27): the completion form's recommendation lines
// finally reach the customer. Sourced from data.recommendations (protocol recommendations +
// findings recommendations, already banned-copy-screened upstream). Renders for every layout.
function RecommendationsSection({ data }) {
  if (!(data.recommendations || []).length) return null;
  return (
    <section data-glass="card" className="sr-section" id="recommendations">
      <h2>What we recommend</h2>
      <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.6 }}>
        {data.recommendations.map((rec, i) => (
          <li key={`${i}-${rec}`}>{rec}</li>
        ))}
      </ul>
    </section>
  );
}

// GATE_LAWN_REPORT_POLISH: what the lawn status card prints for its result line and whether the keep-off line
// follows. With a frozen re-entry condition the plain status prints the condition sentence as the result and the
// keep-off line right after it. When another sentence is the result (the page's own, or, on the lawn layout, the
// lead's status headline instead of the walk-on rule that "Your part" states) the keep-off line has no condition
// above it, so it is left off the card. The layout hero is changed only when the lead has a headline to print.
function polishStatusProps(data, mode, override, layout) {
  if (visitDeclined(data)) return { data, override: null };
  const condition = data.lawnPolish === true ? reentryCondition(data.dynamicContext?.reentry) : null;
  if (!condition) return { data, override };
  // The page's own result line over the condition drops the keep-off line in every mode (live, PDF, static). Only the
  // layout hero's headline substitution is live-only.
  const headline = !override && layout && mode === 'live' && smartStatusSummary(data, mode, Date.now()).result === condition.text
    ? data.reportV2?.lead?.headline || null : null;
  const result = override || headline;
  return result ? { data: { ...data, statusResultOverridden: true }, override: result } : { data, override };
}

// The lawn status card, standard or on the lawn layout (the layout drops "Your documents" and a next appointment the
// plan area prints; see lawnLayoutStatusData).
function LawnStatusCard({ data, mode, layout, compact = false }) {
  const base = layout ? lawnLayoutStatusData(data, mode) : data;
  const props = polishStatusProps(base, mode, layout ? lawnTodaysResult(data) : (data.reportV2?.todaysResult || null), layout);
  return <ServiceStatusCard data={props.data} mode={mode} resultOverride={props.override} compact={compact} />;
}

// "Quarterly Pest Control Service" → "Quarterly Pest Control" so the headline never reads "... Service service is
// complete". Two visits on one report ("A Service and B Service") read "your A and B services are complete".
export function serviceHeadline(heading, serviceLabel) {
  const label = String(serviceLabel || '').replace(/\s+service$/i, '').trim();
  if (!label) return heading;
  const text = String(heading || '');
  return / service and /i.test(label)
    ? text.replace(/^your service is\b/, `your ${label.replace(/ service and /gi, ' and ')} services are`)
    : text.replace(/^your service\b/, `your ${label} service`);
}

// compact (the lawn layout's status card). The headline names the lawn service plainly, the technician line steps aside
// when the technician's note prints right below.
function ServiceStatusCard({ data, mode, resultOverride = null, compact = false }) {
  const technician = data.technician?.name || data.technicianName || 'Your Waves technician';
  const nowMs = useReadinessNow(data.dynamicContext?.reentry, mode);
  const readinessBadge = readinessStatusBadge(data.dynamicContext?.reentry, mode, nowMs);
  const smartStatus = smartStatusSummary(data, mode, nowMs);
  const firstName = greetingFirstName(data);
  const serviceLabel = serviceDisplayName(data);
  const headline = serviceHeadline(smartStatus.heading, compact ? 'lawn care' : serviceLabel);
  const serviceDateTime = serviceReportDateTimeLabel(data);
  // Left out when the plan card already lists that visit (owner 2026-10-22:
  // the next service is named once on the report).
  const nextAppointmentLabel = nextVisitShownInPlanCard(data, mode, data.nextAppointment)
    ? null
    : formatNextAppointmentLabel(data.nextAppointment);
  return (
    <section className="service-report-hero" id="service-status">
      {/* Owner ruling 2026-12-20: lawn web reports show customer name, email, phone, and service
          address just like pest, WDO, and other reports. Outside the shared template the header
          keeps the classes and text it had before: no style reads report-header-* outside
          .customer-report-template. */}
      <CustomerReportHeader
        className="service-report-hero-copy"
        eyebrow={`Service report${serviceLabel ? ` \u00B7 ${serviceLabel}` : ''}`}
        title={`Hi ${firstName}, ${headline}`}
        customerName={data.customerName}
        customerEmail={data.customerEmail} customerPhone={data.customerPhone}
        address={data.serviceAddress}
      />
      <ProgressSliderCard slider={data.progressSlider} />
      <div data-glass="card" className="service-status-card">
        <div className="service-status-main">
          <div>
            <div className="section-eyebrow">Today&apos;s result</div>
            <div className="smart-status-result">{resultOverride || smartStatus.result}</div>
            {serviceDateTime && <div className="sr-meta">{serviceDateTime}</div>}
          </div>
          {(smartStatus.status || readinessBadge) && (
            <div className={`status-badge status-${smartStatus.statusTone || (readinessBadge?.ready ? 'ready' : 'pending')}`}>
              {smartStatus.status || readinessBadge.label}
            </div>
          )}
        </div>
        <div className="service-status-grid">
          <div className="sr-cell">
            <div className="sr-cell-label">What Waves did today</div>
            <div className="sr-cell-value">{visitWorkSummary(data, smartStatus.completedLine)}</div>
          </div>
          {/* Gate on: the photo card below carries the tech identity, so the
              plain-text cell would duplicate the name inside the same card. */}
          {!data.techVisitCard && (
            <div className="sr-cell">
              <div className="sr-cell-label">Technician</div>
              <div className="sr-cell-value">{technician}</div>
            </div>
          )}
          {/* No "Completion status: Completed" cell — the status badge above
              already says it, and the customer is reading a completed report
              (owner 2026-07-21). */}
          {nextAppointmentLabel && (
            <div className="sr-cell">
              <div className="sr-cell-label">Next service</div>
              <div className="sr-cell-value">{nextAppointmentLabel}</div>
              <div className="sr-cell-note">Subject to change</div>
            </div>
          )}
          {(() => {
            // Termite warranty cell (owner 2026-08-27): the renewal date plus
            // a deep link to the portal's My Plan bond card. The payload field
            // only arrives on live termite-line views with the bond gate on.
            const bondLines = (data.termiteBonds || [])
              .map((bond) => ({ bond, label: formatTermiteBondRenewalLabel(bond) }))
              .filter((entry) => entry.label);
            return bondLines.length ? (
              <div className="sr-cell">
                <div className="sr-cell-label">{bondLines.length > 1 ? 'Termite warranties' : 'Termite warranty'}</div>
                {bondLines.map(({ bond, label }, i) => (
                  <div className="sr-cell-value" key={`${i}-${bond.renewsAt}`}>
                    {bondLines.length > 1 && bond.serviceType ? `${bond.serviceType} · ` : ''}{label}
                  </div>
                ))}
                <div className="sr-cell-note">
                  <a href="/?tab=documents">View your warranty in the portal</a>
                </div>
              </div>
            ) : null;
          })()}
          {(() => {
            // Documents cell (owner 2026-08-27): titles tied to THIS visit,
            // plus the customer's document count, linking the portal
            // Documents tab. Live-view-only payload field.
            // Present on every live report (the Documents tab always holds
            // this report itself); absent on pdf/static renders.
            const docs = data.relatedDocuments;
            if (!docs) return null;
            const linkedTitles = (docs.linked || []).map((d) => d.title).filter(Boolean);
            return (
              <div className="sr-cell">
                <div className="sr-cell-label">Your documents</div>
                <div className="sr-cell-value">
                  {linkedTitles.length
                    ? linkedTitles.join(' · ')
                    : 'Available in your portal'}
                </div>
                <div className="sr-cell-note">
                  <a href="/?tab=documents">View documents in the portal</a>
                </div>
              </div>
            );
          })()}
        </div>
        {data.techVisitCard && !(compact && data.techNote?.tips?.length) && <TechnicianVisitLine data={data} />}
        {smartStatus.detail && <p className="smart-status-detail">{smartStatus.detail}</p>}
        <HeroConditions
          conditions={data.conditions || {}}
          weatherCall={data.dynamicContext?.premiumExperience?.weatherCall}
          applicationMade={data.applicationMade === true
            // null = product load failed: keep the application presentation.
            || data.applicationMade === null
            // The server verdict is authoritative; row inference only backs
            // up payloads that carry no verdict at all (local audit P1).
            || (data.applicationMade === undefined && (data.applications || []).some(isProductApplication))}
          live={mode === 'live'}
          weeklyRainIn={data.serviceLine === 'lawn'
            // Legacy lawn payloads (no reportV2) still carry the weekly
            // total on the water context — the all-lawn weekly-rain
            // invariant must hold on those permanent links too (codex P2
            // r32).
            ? (data.reportV2?.water?.rainInches ?? data.lawnAssessment?.waterContext?.rainfallInches7d ?? null)
            : null}
        />
      </div>
    </section>
  );
}

// "Your plan" section (owner ask 2026-09-28): an active plan member's visit +
// re-service COUNTS for this year — never a price, owner rule that prices
// only ever appear on estimate pages, and no "at no charge" claim (a member's
// callback can still be billed). The server sends it for members only.
// Owner 2026-10-04: the bare count line "says nothing", so the card also
// names the membership, the next visit and how to reach us between visits,
// each only when the payload carries it.
// Live view only; the payload field itself is stripped from
// pdf/static/sms_preview renders server-side (stripLiveOnlyScheduleFields),
// so `mode` is a belt-and-braces check here, same as the other live-only
// cards on this page.
export function PlanSummaryCard({ data, mode }) {
  if (mode !== 'live') return null;
  const plan = data.planSummary;
  // With the gate on, upcoming visits live INSIDE this section (owner
  // 2026-10-06: one "Your plan" section, a Reschedule button on each
  // visit). Server-driven, same
  // as the old standalone card: property scoping, the 90-day window, the
  // excluded statuses and the ~6 cap all live in report-data.js.
  // Only when the server sent `merged: true` (GATE_REPORT_PLAN_RESCHEDULE);
  // otherwise the standalone UpcomingVisitsCard shows them, as before.
  const merged = data?.upcomingVisitsCard?.merged === true;
  const upcoming = merged && Array.isArray(data.upcomingVisitsCard.visits) ? data.upcomingVisitsCard.visits : [];
  const hasUpcoming = upcoming.length > 0;
  const visits = Number(plan?.visitsThisYear) || 0;
  const hasPlan = Boolean(plan) && visits > 0;
  if (!hasPlan && !hasUpcoming) return null;
  const reservices = Number(plan?.reservicesThisYear) || 0;
  const visitWord = visits === 1 ? 'visit' : 'visits';
  const reserviceWord = reservices === 1 ? 're-service' : 're-services';
  const yearLine = reservices > 0
    ? `We've completed ${visits} ${visitWord} for you this year, including ${reservices} ${reserviceWord}.`
    : `We've completed ${visits} ${visitWord} for you this year.`;
  // The current tier the server sends with the counts, never the tier frozen
  // on this visit (data.waveGuardTier): an old report must not name a tier
  // the customer has since left.
  const tier = String(plan?.tier || '').trim();
  // The upcoming-visits list names the dates when it is on the page.
  // nextAppointment is the account-wide pick (the plan is account-level) and
  // prefers this report's own service line, so the line names the service:
  // another line's visit may come sooner. Not nextSameServiceAppointment,
  // which is scoped to this property for the "What's next" section.
  const nextAppointment = data.upcomingVisitsCard ? null : data.nextAppointment;
  // The arrival window rides with the date, so the status card can leave out
  // its own "Next service" cell without losing the window (#6491 audit P1).
  const nextVisitDate = hasPlan ? planNextVisitDateLabel(nextAppointment) : null;
  const nextVisitWindow = nextVisitDate ? appointmentWindowLabel(nextAppointment) : null;
  const nextVisit = nextVisitDate && nextVisitWindow ? `${nextVisitDate}, ${nextVisitWindow}` : nextVisitDate;
  const nextVisitService = String(nextServiceName(nextAppointment?.serviceType) || '').replace(/\s+service$/i, '').trim();
  return (
    <section
      data-glass="card"
      className={`sr-section plan-summary-section${hasUpcoming ? ' upcoming-visits-card' : ''}`}
      id={hasPlan ? 'your-plan' : undefined}
      data-section={hasUpcoming ? 'upcoming-visits' : undefined}
    >
      {/* h2, not .section-eyebrow: the glass theme hides every
          .section-eyebrow outside the hero kicker, which left this card
          with no visible title (codex P2 on #5177). With no plan summary the
          section is only the visits list, under a neutral title. */}
      <h2>{hasPlan ? 'Your plan' : 'Your upcoming visits'}</h2>
      {hasPlan && tier && <p className="map-context-copy">You&apos;re a WaveGuard {tier} member.</p>}
      {hasPlan && <p className="map-context-copy">{yearLine}</p>}
      {nextVisit && nextVisitService && (
        <p className="map-context-copy">Your next {nextVisitService} visit is {nextVisit}.</p>
      )}
      {hasUpcoming && (
        <>
          <div className="service-status-grid">
            {upcoming.map((visit, index) => (
              <div className="sr-cell plan-visit-row" key={`${index}-${visit.scheduledDate || ''}-${visit.serviceType || ''}`}>
                <div className="sr-cell-value plan-visit-label">
                  <VisitLabelLines visit={visit} />
                </div>
                {typeof visit.rescheduleUrl === 'string' && visit.rescheduleUrl && (
                  <a
                    className="plan-visit-reschedule"
                    href={visit.rescheduleUrl}
                    // The gold glass accent of the report's other CTAs (owner 2026-10-22).
                    data-glass-accent=""
                    style={{ ...actionButtonStyle('plain'), minHeight: 44, padding: '0 14px' }}
                    aria-label={`Reschedule ${formatNextAppointmentLabel(visit) || nextServiceName(visit.serviceType) || 'this visit'}`}
                  >
                    Reschedule
                  </a>
                )}
                {/* Admin preview: the server sends no live link (it would open the customer's real
                    reschedule flow), only this marker. Same look, not a link, cannot be clicked. */}
                {visit.reschedulePreview === true && !visit.rescheduleUrl && (
                  <span
                    className="plan-visit-reschedule"
                    aria-disabled="true"
                    title="Turned off in the preview"
                    data-glass-accent=""
                    style={{ ...actionButtonStyle('plain'), minHeight: 44, padding: '0 14px', opacity: 0.55, cursor: 'not-allowed', display: 'inline-flex', alignItems: 'center' }}
                  >
                    Reschedule
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="sr-cell-note">Dates and windows are subject to change</div>
        </>
      )}
      {/* An invitation only, no promise to come back: reserviceEligible
          does not say this report's own service line is covered. */}
      {hasPlan && data.reserviceEligible === true && (
        <p className="map-context-copy">Something come up between visits? Text us.</p>
      )}
    </section>
  );
}

// "Mon, Jan 4" for the plan card, or null for a missing, unreadable or past
// date (a report opened months later must not promise a visit that has gone).
// Past is judged on the Eastern calendar, whatever the browser's zone.
// True when the plan card or the upcoming visits card (live view only) prints
// the visit `next` names (default: data.nextSameServiceAppointment): the same date and
// service in its visits list, or as the plan card's "Your next … visit" line.
// The narrative a termite or cockroach status card prints under its status
// line. When the server marks it as the fixed fallback summary (summaryIsTemplate),
// every fact in it is already on the card (status line, result rows, the
// reconciled next-step section), so the card leaves it out: the termite card
// said "we inspected 22 stations, no activity" three times and the cockroach
// card repeated its status line word for word (owner 2026-10-22: say a thing
// once). Model prose and a written report print in full.
export function dashboardNarrative(data, dashboard) {
  const body = dashboard?.aiSummary?.body;
  if (typeof body !== 'string' || !body.trim()) return null;
  if (dashboard.source === 'primary' && data?.summaryIsTemplate === true) return null;
  return cleanVisitSummary(body);
}

export function nextVisitShownInPlanCard(data, mode, next = data?.nextSameServiceAppointment) {
  if (mode !== 'live' || !next?.scheduledDate) return false;
  // Date, service AND window: two same-day visits of one service (two
  // properties) differ only by window, and the status card's visit is the
  // customer-wide pick while the list is property-scoped (Codex P2 on #6491).
  const sameVisit = (visit) => Boolean(visit)
    && String(visit.scheduledDate || '').slice(0, 10) === String(next.scheduledDate).slice(0, 10)
    && String(visit.serviceType || '') === String(next.serviceType || '')
    && String(visit.windowStart || '').slice(0, 5) === String(next.windowStart || '').slice(0, 5);
  const listed = Array.isArray(data.upcomingVisitsCard?.visits) ? data.upcomingVisitsCard.visits : [];
  if (listed.some(sameVisit)) return true;
  const plan = data.planSummary;
  const planLine = !data.upcomingVisitsCard && Boolean(plan) && Number(plan.visitsThisYear) > 0
    && Boolean(planNextVisitDateLabel(data.nextAppointment))
    && Boolean(String(nextServiceName(data.nextAppointment?.serviceType) || '').replace(/\s+service$/i, '').trim());
  return planLine && sameVisit(data.nextAppointment);
}

// A visit in the plan / upcoming visits list: the service on one line, the
// date and window on the next (owner 2026-10-22: the one run-on line broke
// mid-date, "Mon," / "Jan 18"). Same words as formatNextAppointmentLabel.
function VisitLabelLines({ visit }) {
  const label = formatNextAppointmentLabel(visit);
  const service = nextServiceName(visit?.serviceType);
  if (label && service && label.startsWith(`${service} · `)) {
    return (
      <>
        <span className="plan-visit-service">{service}</span>
        <span className="plan-visit-when">{label.slice(service.length + 3)}</span>
      </>
    );
  }
  return label || service || 'Scheduled visit';
}

// The customer-facing arrival window of a visit ("10:00 AM–12:00 PM"), the
// last part of formatNextAppointmentLabel, or null when the visit has none.
function appointmentWindowLabel(appointment) {
  if (!/^\d{1,2}:\d{2}/.test(String(appointment?.windowStart || ''))) return null;
  const parts = String(formatNextAppointmentLabel(appointment) || '').split(' · ');
  return parts.length > 1 ? parts[parts.length - 1] : null;
}

function planNextVisitDateLabel(nextAppointment, todayEt = etDateString()) {
  const date = calendarDateFromDateOnlyValue(nextAppointment?.scheduledDate);
  if (!date) return null;
  if (date.toISOString().slice(0, 10) < todayEt) return null;
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// "Near you" line on a lawn report (owner ask 2026-09-28, "lawn only"):
// customer's city this past month. The server sends it only for a live lawn
// report once enough other customers there had that pest, and strips it from
// pdf/static/sms_preview renders; `mode` is the same belt-and-braces check
// as PlanSummaryCard.
function NearYouCard({ data, mode }) {
  const nearYou = data.nearYou;
  if (mode !== 'live' || !nearYou?.city || !nearYou?.pest) return null;
  return (
    <section data-glass="card" className="sr-section near-you-section" id="near-you">
      {/* h2, not .section-eyebrow — see PlanSummaryCard. */}
      <h2>Near you</h2>
      <p className="map-context-copy">
        Around {nearYou.city} this past month, {nearYou.pest} were the lawn pest we found most often.
      </p>
    </section>
  );
}

// Shown to staff viewing an internal-only (shadow) report in place of the
// download/share bar: no PDF is rendered for these records and the public
// link 404s for customers, so every control there would dead-end. Customers
// never reach this page for suppressed reports (the server 404s them).
function InternalReviewBar() {
  return (
    <section data-glass="card" className="report-action-bar" aria-label="Internal review notice">
      <div className="section-eyebrow">Internal Review</div>
      <h2 className="report-action-title">Not sent to the customer</h2>
      <p className="report-action-copy">
        This report is stored for staff review only. Download and share become
        available once this service type graduates to customer delivery.
      </p>
    </section>
  );
}

// Phones show the tools as one row of short labels (owner pick B,
// 2026-10-03) so the greeting and Today's result fit the first screen.
// The full label stays the accessible name everywhere: on phones it is
// visually hidden, not removed, and the short label is aria-hidden.
function ToolLabel({ full, short }) {
  return (
    <>
      <span className="report-action-label-full">{full}</span>
      <span className="report-action-label-short" aria-hidden="true">{short}</span>
    </>
  );
}

// Download PDF on the report pages. In the app the file goes to the share
// sheet: an <a download> dead-ends the webview (F-046). An app built before
// the Filesystem/Share plugins (2026-07-07) cannot save it, and the bare link
// would cover the app with the PDF and no way back, so it gets no link.
function ReportPdfLink({ pdfUrl, fileName, onTap, children, ...anchorProps }) {
  if (isNativeApp() && !canSaveNative()) return null;
  return (
    <a
      {...anchorProps}
      href={pdfUrl}
      download
      onClick={(e) => {
        onTap?.();
        if (canSaveNative()) {
          e.preventDefault();
          saveUrlNative(pdfUrl, fileName)
            .catch(() => showCustomerAlert('Could not save the PDF. Please try again.'));
        }
      }}
    >{children}</a>
  );
}

function ReportActionBar({ pdfUrl, token, onShare, fileName = 'Waves-Service-Report.pdf', compactToolbar = false }) {
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef(null);
  // Clear the copied-feedback timer on unmount so it can't fire setState on
  // an unmounted component.
  useEffect(() => () => window.clearTimeout(copiedTimerRef.current), []);
  const handleShare = async () => {
    const result = await onShare();
    if (result === 'copied') {
      setCopied(true);
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    }
  };
  const primaryProps = compactToolbar
    ? { className: 'report-tool-btn report-tool-primary' }
    : { 'data-glass-accent': '', style: actionButtonStyle('primary') };
  const secondaryProps = compactToolbar
    ? { className: 'report-tool-btn report-tool-secondary' }
    : { 'data-glass-accent': '', style: actionButtonStyle('primary') };
  const disabledPdfProps = compactToolbar
    ? { className: 'report-tool-btn report-tool-primary', style: { opacity: 0.45, cursor: 'not-allowed' } }
    : { 'data-glass-accent': '', style: { ...actionButtonStyle('primary'), opacity: 0.45, cursor: 'not-allowed' } };
  return (
    <section
      data-glass="card"
      className={`report-action-bar${compactToolbar ? ' report-action-bar-compact' : ''}`}
      aria-label="Report tools"
    >
      <div className="section-eyebrow">Report Tools</div>
      <div className="report-action-buttons">
        {pdfUrl
          ? <ReportPdfLink
              {...primaryProps}
              pdfUrl={pdfUrl}
              fileName={fileName}
              onTap={() => trackReportEvent(token, 'pdf_downloaded')}
            ><Download size={16} /> <ToolLabel full="Download PDF" short="PDF" /></ReportPdfLink>
          : <button {...disabledPdfProps} type="button" disabled><Download size={16} /> <ToolLabel full="Download PDF" short="PDF" /></button>}
        <button {...secondaryProps} type="button" onClick={handleShare}><Share2 size={16} /> {copied ? <ToolLabel full="Link copied" short="Copied" /> : 'Share'}</button>
        {/* window.print() is a no-op in the Capacitor webview — hide the
            button there; the Download PDF share sheet carries Print on iOS. */}
        {isNativeApp() ? null : <button {...secondaryProps} type="button" onClick={() => window.print()}><Printer size={16} /> Print</button>}
        {signedInSafe()
          ? <AccountHomeLink {...secondaryProps}><Home size={16} /> <ToolLabel full="My account" short="Account" /></AccountHomeLink>
          : <a {...secondaryProps} href="/login"><Lock size={16} /> <ToolLabel full="Portal Login" short="Login" /></a>}
      </div>
    </section>
  );
}

// "Your Visit, in Motion" — the tech-approved recap clip embedded in the
// report (owner ask 2026-07-05; the standalone /recap/:token player was
// retired 2026-07-09 — this card is the only surface, and old SMS links
// redirect here). The server only attaches `recap` on live views of PEST
// reports when an approved clip exists, so this self-gates everywhere else
// (pdf/static/sms_preview, non-pest lines, and visits without a recap).
function RecapVideoCard({ recap, token }) {
  // ready:true only reflects the DB row — the video read can still 404/5xx
  // (pruned clip, S3 error), which used to strand a dead black player. Hide
  // the whole card on load failure instead.
  const [videoFailed, setVideoFailed] = useState(false);
  if (!recap?.ready || !token || videoFailed) return null;
  return (
    <section data-glass="card" className="sr-section recap-video-section" id="visit-recap">
      <div className="section-eyebrow">Your visit, in motion</div>
      <h2>Watch today&apos;s service</h2>
      <p className="map-context-copy">A short recap your technician recorded during the visit.</p>
      <video
        src={`${API_BASE}/reports/${token}/recap/video`}
        controls
        preload="metadata"
        playsInline
        onError={() => setVideoFailed(true)}
        style={{ width: '100%', maxWidth: 420, borderRadius: 12, background: '#000', display: 'block', margin: '12px auto 0' }}
      />
    </section>
  );
}

function ReentryReadinessCard({ context, mode, token }) {
  const nowMs = useReadinessNow(context, mode);
  const readiness = readinessView(context, mode, nowMs);
  const targets = Array.isArray(context?.targets) ? context.targets : [];
  const timezone = context?.displayTimezone || SERVICE_REPORT_TIME_ZONE;

  useEffect(() => {
    // A frozen condition has no timer, so there is no timer view to count.
    if (mode !== 'live' || !context || reentryCondition(context)) return;
    trackReportEvent(token, 'reentry_timer_viewed');
  }, [context, mode, token]);

  if (!context) return null;
  return (
    <section data-glass="card" className={`sr-section readiness-card ${readiness.allReady ? 'is-ready' : ''}`} id="re-entry">
      <div className="readiness-card-header">
        <div>
          <div className="section-eyebrow">Re-entry / readiness</div>
          <h2>Ready to Re-enter</h2>
          <p>{readiness.headline}</p>
        </div>
        <div className="readiness-status-chip">{readiness.status}</div>
      </div>
      {readiness.condition ? (
        /* A frozen condition: the headline already says it, so only the precaution line follows. */
        <div className="sr-cell">
          <div className="sr-cell-label">Precautions</div>
          <div className="sr-cell-value">{readiness.precautions}</div>
        </div>
      ) : readiness.allReady ? (
        /* Everything is ready: the chip + headline already say "Ready now" —
           repeating it in a Status cell and again per-area tile said the same
           thing four times over 1.5 phone screens (audit 2026-07-28). Keep just
           the one fact the header doesn't carry: the precautions line. */
        <div className="sr-cell">
          <div className="sr-cell-label">Precautions</div>
          <div className="sr-cell-value">{readiness.precautions}</div>
        </div>
      ) : targets.length === 0 && !context?.petAdvisory ? null : (
        <>
          <div className="readiness-facts">
            <div className="sr-cell">
              <div className="sr-cell-label">Treatment area type</div>
              <div className="sr-cell-value">{readiness.areaType}</div>
            </div>
            <div className="sr-cell">
              <div className="sr-cell-label">Status</div>
              <div className="sr-cell-value">{readiness.status}</div>
            </div>
            <div className="sr-cell">
              <div className="sr-cell-label">Precautions</div>
              <div className="sr-cell-value">{readiness.precautions}</div>
            </div>
          </div>
          {targets.length > 0 && (
            <div className="reentry-target-grid readiness-target-grid" aria-label="Re-entry ready times">
              {targets.map((target) => (
                <ReentryTargetTile
                  key={target.key || target.label || target.readyAt}
                  target={target}
                  nowMs={nowMs}
                  mode={mode}
                  timezone={timezone}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function HeroConditions({ conditions, weatherCall, applicationMade = true, live = false, weeklyRainIn = null }) {
  const rows = conditionRows(conditions, { weeklyRainIn });
  const effectiveWeatherCall = applicationMade ? weatherCall : null;
  const copy = effectiveWeatherCall
    ? [effectiveWeatherCall.headline, effectiveWeatherCall.body].filter(Boolean).join(' ')
    : conditionInterpretation(conditions, { applicationMade });
  const weatherInfo = weatherIconInfo(conditions, effectiveWeatherCall);
  const label = applicationMade ? weatherInfo.label : 'Visit weather';
  const { kind } = weatherInfo;
  return (
    <div className="hero-conditions">
      <div className="hero-conditions-copy">
        <div className="weather-call-title">
          <span className="weather-call-icon weather-call-icon-animated" aria-hidden="true"><AnimatedWeatherIcon kind={kind} live={live} /></span>
          <div>
            <div className="section-eyebrow">{effectiveWeatherCall ? 'Weather call' : applicationMade ? 'Conditions at application' : 'Conditions at visit'}</div>
            <div className="weather-call-icon-label">{label}</div>
          </div>
        </div>
        <p>{copy}</p>
      </div>
      {rows.length > 0 && (
        <div className="hero-condition-row">
          {rows.map(([label, value]) => (
            <div className="hero-condition-cell" key={label}>
              <div className="sr-cell-label">{label}</div>
              <div className="sr-cell-value">{value}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Whether the report has re-entry information to ask about: timed targets, or a frozen condition (lawn).
function reentryInfoPresent(reentry) {
  return (Array.isArray(reentry?.targets) && reentry.targets.length > 0) || !!reentryCondition(reentry);
}

export function reportAskPrompts(data = {}, serviceLine = 'pest') {
  const prompts = [];
  const add = (text) => {
    const clean = String(text || '').trim();
    if (clean && !prompts.some((prompt) => prompt.toLowerCase() === clean.toLowerCase())) prompts.push(clean);
  };
  // A spreader is not what treated the pest, so the question names it only when nothing else was used.
  const productsAsked = [...(data.applications || [])].sort((a, b) => Number(a?.product?.category === 'adjuvant') - Number(b?.product?.category === 'adjuvant'));
  const product = uniqueStrings(productsAsked.map((app) => applicationProductName(app)))[0];
  const hasReentry = reentryInfoPresent(data.dynamicContext?.reentry);
  const coverage = normalizeServiceCoverage(data);
  const hasCoverage = Array.isArray(coverage?.items) && coverage.items.length > 0;
  const hasPressure = data.pestPressure
    && data.pestPressure.showOnCustomerReport !== false
    && data.pestPressure.enabled !== false;
  const hasInaccessible = hasCoverage && coverage.items.some((item) => isInaccessibleCoverageStatus(item.status));

  // Lead with questions tied to THIS visit's actual findings (from reportV2), so the
  // prompts read specific instead of generic. The deterministic generic set fills the
  // rest up to the cap.
  const v2 = data.reportV2;
  if (v2 && Array.isArray(v2.insights)) {
    const QUESTION_BY_CATEGORY = {
      water: 'Am I watering the right amount?',
      weeds: 'How do I keep the weeds from spreading?',
      damage: 'What are the stress areas you flagged?',
      coverage: 'How can I thicken up the thin areas?',
      color: 'How do I get more even color?',
      mowing: 'What mowing height is best for my lawn?',
      customer_concern: 'Can you follow up on what I flagged?',
    };
    v2.insights
      .filter((i) => i.status === 'needs_attention' || i.status === 'watch')
      .forEach((i) => { if (QUESTION_BY_CATEGORY[i.category]) add(QUESTION_BY_CATEGORY[i.category]); });
  }

  // never the word "safe" on a customer surface (owner rule; the server's own
  // EXTRA_FORBIDDEN bans it for narrative on this exact page) — "re-enter"
  // still routes to the assistant's re-entry answer
  if (hasReentry) add('When can I re-enter treated areas?');
  if (hasCoverage && serviceLine !== 'pest') add('What areas were treated?');
  if (product) add(`Why was ${product} used?`);
  else if ((data.applications || []).length) add('Why were these products used?');
  if (hasPressure) add('What does Pest Pressure mean?');
  if (hasInaccessible) add('What should I do about the inaccessible area?');
  // Exactly three questions on every report (owner 2026-10-22). Visit-specific
  // questions lead; this per-line set fills any gap so each line always has 3.
  // Each fill question gets its own answer from the report's fixed-rule router
  // (report-assistant.js) with no AI and no extra report data: that answer is
  // what a mosquito report always gives, and what the others give when the AI
  // is off or misses.
  const FILL_BY_LINE = {
    lawn: ['How is my lawn trending?', 'What should I watch for next?', 'When is my next service?'],
    mosquito: ['What can I do to cut down mosquitoes?', 'What did you find today?', 'When is my next service?'],
    tree_shrub: ['What did you find today?', 'What should I watch for next?', 'When is my next service?'],
  };
  (FILL_BY_LINE[serviceLine] || ['What should I watch for next?', 'What did you find today?', 'When is my next service?']).forEach(add);
  return prompts.slice(0, 3);
}

// Owner ruling 2026-08-13: the ask names the technician and the customer
// ("How did Adam do today, Casey?"), and the CTA names the specific
// low-commitment action instead of the generic "Share feedback". BOTH
// placements carry it (codex #3379 r2 P2): top and bottom are mutually
// exclusive mounts — pest/V2 reports place the card high, legacy non-pest
// reports low — so legacy reports were silently keeping the old copy.
// placement survives for layout classes and the click event's metadata: 'top' and 'bottom' are the two
// standard mounts, 'lawn-layout' is the lawn layout's mount (GATE_LAWN_REPORT_LAYOUT), mid-page.
export function reviewRequestCopy(placement = 'top', firstName = '', techName = '') {
  const name = String(firstName || '').trim();
  const tech = String(techName || '').trim().split(/\s+/)[0];
  const who = tech || 'we';
  return {
    title: `How did ${who} do today${name ? `, ${name}` : ''}?`,
    cta: 'Rate today’s visit',
  };
}

function ReviewRequestCard({ data, token, mode, placement = 'top' }) {
  if (mode !== 'live' || isCommercialPartnerData(data)) return null;
  if (data?.hasLeftGoogleReview || data?.reviewRequestEligible === false) return null;
  // Server-resolved canonical office first (payload.reviewLocation — the ONE
  // resolver in config/locations.js); the local substring table is only a
  // fallback for cached pre-resolver payloads. The table is incomplete by
  // construction (no Port Charlotte / 33948) — never extend it, extend the
  // server resolver.
  const location = data?.reviewLocation?.reviewUrl
    ? { key: data.reviewLocation.id, reviewUrl: data.reviewLocation.reviewUrl }
    : reviewLocationForReport(data);
  const copy = reviewRequestCopy(placement, reportGreetingFirstName(data), data?.technicianName);
  return (
    <section data-glass="card" className={`report-card review-request-card review-request-card-${placement}`} data-section={`review-request-${placement}`}>
      <div>
        {/* h3, not h2 (owner ruling C5, DECISIONS 2026-09-11): these CTA-card
            headlines were authored as h2 and then shrunk back down by two
            separate size exceptions. h3 is 20px on the sheet by itself. */}
        <h3>{copy.title}</h3>
      </div>
      <a
        data-glass-accent=""
        className="review-cta"
        href={location.reviewUrl}
        target="_blank"
        rel="noreferrer"
        onClick={() => trackReportEvent(token, 'review_request_clicked', { location: location.key, placement })}
      >
        {copy.cta}
      </a>
    </section>
  );
}

// "Your upcoming visits" card (owner-approved 2026-09-27,
// GATE_REPORT_UPCOMING_VISITS). Server-driven: renders only when the LIVE
// payload carries upcomingVisitsCard.visits — property scoping (this
// report's property only), the 90-day window, the excluded statuses, and
// the ~6 cap all live server-side (report-data.js); the client renders
// exactly what it is given. Distinct from the hero's "Next service" cell
// above, which stays scoped to this report's own service line only.
function UpcomingVisitsCard({ data, mode }) {
  const visits = data?.upcomingVisitsCard?.visits;
  // GATE_REPORT_PLAN_RESCHEDULE: the server sets `merged` and the visits move
  // into the "Your plan" section (PlanSummaryCard). Off = this card, as before.
  if (data?.upcomingVisitsCard?.merged === true) return null;
  if (mode !== 'live' || !Array.isArray(visits) || !visits.length) return null;
  return (
    <section data-glass="card" className="report-card upcoming-visits-card" data-section="upcoming-visits">
      {/* h2, not .section-eyebrow (codex round-2 P2): the glass theme hides
          EVERY .section-eyebrow outside the hero kicker
          (html[data-glass-theme] .service-report-v1 .section-eyebrow), so
          the title was invisible under glass. .report-card h2 already
          carries real, deliberate styling (same pattern the companion
          section heading and the generic .report-card/.sr-section rule
          use) and the glass rule never targets headings. */}
      <h2>Your upcoming visits</h2>
      <div className="service-status-grid">
        {visits.map((visit, index) => (
          <div className="sr-cell" key={`${index}-${visit.scheduledDate || ''}-${visit.serviceType || ''}`}>
            <div className="sr-cell-value">
              <VisitLabelLines visit={visit} />
            </div>
          </div>
        ))}
      </div>
      <div className="sr-cell-note">Dates and windows are subject to change</div>
    </section>
  );
}

// Cross-sell offer card (owner-approved 2026-08-11, GATE_REPORT_CROSS_SELL).
// Referral card (owner-approved 2026-08-11; redesigned per owner 2026-08-13:
// headline + button only, and the click reveals the same share module the
// portal's Refer tab uses — code, prefilled text and email). The card itself
// is the shared ReferralShareCard (also on the estimate's accepted screens);
// this wrapper owns the report-specific parts: the analytics beacon on the
// tap, the report endpoint, and the staff-QA suppression. Rides the same
// GATE_REPORT_CROSS_SELL payload — dark gate keeps reports byte-identical.
function ReferralCard({ data, token, mode }) {
  const referral = data?.referral;
  if (mode !== 'live' || isCommercialPartnerData(data) || !referral?.headline) return null;
  const fetchLink = async () => {
    const response = await fetch(`${API_BASE}/reports/${token}/referral-link`, { method: 'POST' });
    if (!response.ok) throw new Error(`referral link ${response.status}`);
    return response.json();
  };
  return (
    <ReferralShareCard
      referral={referral}
      className="report-card cross-sell-card referral-card"
      // The beacon fires on every tap, staff QA included — the same event
      // contract as before the extraction; only the enrolling fetch is
      // suppressed for staff views.
      onTap={() => trackReportEvent(token, 'referral_cta_clicked', {})}
      staffView={staffViewTokens.has(token)}
      fetchLink={fetchLink}
    />
  );
}

// A frozen re-entry condition (lawn) is an action item of its own: the sentence, then the keep-off line.
function addConditionAction(add, data) {
  const condition = reentryCondition(data.dynamicContext?.reentry);
  if (condition) add(condition.text, condition.pets);
}

export function customerActionItems({ data = {}, coverage, primaryMove, aiSummary, nowMs } = {}) {
  const actions = [];
  const add = (label, detail) => {
    const clean = String(label || '').trim();
    if (!clean || actions.some((action) => action.label.toLowerCase() === clean.toLowerCase())) return;
    actions.push({ label: clean, detail: String(detail || '').trim() });
  };
  const actionNeededCoverage = (coverage?.items || []).find((item) => isActionNeededCoverageStatus(item.status));
  const finding = recommendedFinding(data.findings || []);
  const seriousFinding = highPriorityFindings(data)[0];
  const pendingTarget = latestPendingReentryTarget(data.dynamicContext?.reentry?.targets, nowMs);

  if (primaryMove?.title) add(primaryMove.title, primaryMove.why || primaryMove.impact);
  if (finding?.recommendation) add(finding.recommendation, finding.detail || finding.title);
  if (seriousFinding && !finding?.recommendation) {
    add(
      seriousFinding.title
        ? `Review the documented activity: ${seriousFinding.title}.`
        : 'Review the documented high-priority activity.',
      seriousFinding.detail || 'Waves documented activity that needs attention in this report.',
    );
  }
  if (aiSummary?.recommendedNextStep?.text) add(aiSummary.recommendedNextStep.text);
  if (actionNeededCoverage) {
    const area = actionNeededCoverage.areaName || 'the flagged area';
    if (isInaccessibleCoverageStatus(actionNeededCoverage.status)) {
      add(`Request a follow-up for ${area}.`, actionNeededCoverage.customerDescription);
    } else {
      add(
        `Review ${area} marked ${coverageStatusConfig(actionNeededCoverage.status).label.toLowerCase()}.`,
        actionNeededCoverage.customerDescription,
      );
    }
  }
  addConditionAction(add, data);
  if (pendingTarget) {
    const areaLabel = String(pendingTarget.label || 'areas').toLowerCase();
    add(
      pendingTargetActionLabel(data, areaLabel),
      data.dynamicContext?.reentry?.petAdvisory,
    );
  }
  return actions.slice(0, 3);
}

// Service Highlights: the technician-approved photos, videos, captions and locations
// (proofMoments). Its own section so the lawn layout (GATE_LAWN_REPORT_LAYOUT) can place it too.
function ServiceHighlightsSection({ moments }) {
  if (!moments.length) return null;
  return (
      <section data-glass="card" className="sr-section" id="service-highlights">
        <h2>Service Highlights</h2>
        <p style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5, margin: '0 0 16px' }}>
          {visualProofMomentIntro(moments)}
        </p>
        <div className="sr-grid-3">
          {moments.map((moment) => (
            <div className="sr-cell" key={moment.id}>
              {moment.mediaUrl && moment.mediaType === 'video' && (
                <video
                  src={moment.mediaUrl}
                  controls
                  style={{ width: '100%', borderRadius: 6, border: '0.5px solid #d4d4d4' }}
                />
              )}
              {moment.mediaUrl && moment.mediaType !== 'video' && (
                <img
                  src={moment.mediaUrl}
                  alt={moment.tagLabel || 'Service highlight'}
                  style={{ width: '100%', borderRadius: 6, border: '0.5px solid #d4d4d4' }}
                />
              )}
              <div className="sr-cell-label">{visualProofMomentStage(moment)}</div>
              <div className="sr-cell-value">{moment.tagLabel || 'Service highlight'}</div>
              {moment.locationArea && (
                <div style={{ fontSize: 14, color: ESTIMATE_MUTED, marginTop: 4 }}>
                  {moment.locationArea}
                </div>
              )}
              <div style={{ fontSize: 14, lineHeight: 1.5, color: ESTIMATE_BODY, marginTop: 8 }}>
                {moment.customerCaption || 'Service highlight documented by your technician.'}
              </div>
            </div>
          ))}
        </div>
      </section>
  );
}

// Treated-point marks on the tech's own photo (GATE_PHOTO_MARKS). Own component so the lawn
// layout places the same marks the standard page prints.
function MarkedPhotosSection({ data, mode }) {
  return (data.markedPhotos || []).map((marked) => (
    <MarkedPhotoCard key={marked.photoId} marked={marked} live={mode === 'live'} />
  ));
}

// What AppliedProductsSection prints: 'products' (the product cards and the Poison Control note),
// 'poison' (no product rows, but something went down: the Poison Control section alone) or 'none'.
// One verdict for the section and for the lawn layout's wrapper around it.
function appliedProductsKind(data) {
  const applications = (Array.isArray(data.applications) ? data.applications : []).filter(isProductApplication);
  if (applications.length) return 'products';
  const something = data.applicationMade === true || data.applicationMade === null || reportHasRodenticide(data);
  return something ? 'poison' : 'none';
}

// The product card's "why" line; a seasonal substitution says so first.
function productWhyText(why, substitution) {
  return substitution ? `This approved seasonal equivalent was used for today's protocol window. ${why}` : why;
}

// The lawn layout's presentation 'story' (lawn only): keep plain purpose, exact product name,
// manufacturer, and treated area always visible on the card face; fold the long prose and label
// explanation into the tap-open details row (which auto-opens on Print).
function TreatmentStoryFace({ facts }) {
  const { productName, purpose, usedIn, manufacturer } = facts;
  return (
    <>
      <h3>{purpose.replace(/\s+application$/i, '')}</h3>
      <div className="treatment-story-product">
        <span className="sr-cell-label">Product</span>
        <span>{productName}</span>
      </div>
      {manufacturer && <div className="applied-product-maker">by {manufacturer}</div>}
      {/* usedIn is null when the report hides treated areas. */}
      {usedIn && (
        <div className="treatment-story-area">
          <span className="sr-cell-label">Applied in</span>
          <span>{usedIn}</span>
        </div>
      )}
    </>
  );
}

function TreatmentStorySafetyNotes({ labelLine, safetyLines, commercialMode, petsKids }) {
  if (!labelLine && safetyLines.length === 0) return null;
  const heading = petsKids && !commercialMode ? 'Pets & kids' : 'Safety & re-entry';
  return (
    <div className="treatment-story-notes">
      {labelLine && (
        <div className="treatment-story-note">
          <div className="sr-cell-label">On the label</div>
          <p>{labelLine}</p>
        </div>
      )}
      {safetyLines.length > 0 && (
        <div className="treatment-story-note">
          <div className="sr-cell-label">{heading}</div>
          {safetyLines.map((line) => <p key={line}>{line}</p>)}
        </div>
      )}
    </div>
  );
}

function TreatmentStoryDetails({ facts, commercialMode = false }) {
  const { why, productSummary, precautionSummary, reentrySummary, reportCopy, substitution } = facts;
  const showWhy = !reportCopy || substitution;
  const howItWorks = reportCopy ? reportCopy.how_it_works : productSummary;
  const petsKids = reportCopy?.pets_kids;
  const safetyLines = petsKids ? [sanitizeReentryCopy(petsKids)] : [precautionSummary, reentrySummary].filter(Boolean);
  return (
    <>
      {(showWhy || howItWorks) && (
        <div className="treatment-story-columns">
          {showWhy && (
            <div className="treatment-story-column">
              <div className="sr-cell-label">Why we used it</div>
              <p>{productWhyText(why, substitution)}</p>
            </div>
          )}
          {howItWorks && (
            <div className="treatment-story-column">
              <div className="sr-cell-label">How it works</div>
              <p>{howItWorks}</p>
            </div>
          )}
        </div>
      )}
      <TreatmentStorySafetyNotes
        labelLine={reportCopy?.also_labeled_for}
        safetyLines={safetyLines}
        commercialMode={commercialMode}
        petsKids={petsKids}
      />
    </>
  );
}

function ProductDetailsAccordion({ app, serviceLine, storyPresentation, commercialMode, facts, technicalFacts, watering, isLawn, open }) {
  return (
    <details className="solution-detail report-accordion" open={open}>
      <summary>
        <span>{storyPresentation ? 'Full product & label details' : 'More information'}</span>
        <span className="accordion-action">Details</span>
      </summary>
      <div className="accordion-body solution-detail-body">
        {storyPresentation && <TreatmentStoryDetails commercialMode={commercialMode} facts={facts} />}
        <div className="solution-product-detail">
          <div className="solution-product-name">{facts.productName}</div>
          {technicalFacts.length > 0 && <div className="solution-product-facts">{technicalFacts.join(' | ')}</div>}
          {applicationTechnicalExplanation(app, serviceLine).map((detail) => <p key={detail}>{detail}</p>)}
          {watering && (
            <div className="product-watering-guidance">
              <div className="sr-cell-label">Watering after this application</div>
              <p className="watering-headline">{watering.headline}</p>
              <p>{watering.detail}</p>
            </div>
          )}
          {isLawn && facts.manufacturer && (
            <p className="product-manufacturer-line">
              Manufacturer: {facts.manufacturer}. Applied to the manufacturer&apos;s label directions.
            </p>
          )}
        </div>
      </div>
    </details>
  );
}

function substitutionMap(data) {
  const list = data.dynamicContext?.lawnProtocol?.application?.substitutions;
  if (!Array.isArray(list)) return new Map();
  return new Map(
    list
      .filter((sub) => sub && sub.substituteProductName)
      .map((sub) => [String(sub.substituteProductName).toLowerCase(), sub]),
  );
}

function AppliedProductsSection({ data, mode = 'live', presentation = 'record', intro = null }) {
  const printRequested = usePrintRequested();
  const applications = (Array.isArray(data.applications) ? data.applications : []).filter(isProductApplication);
  const kind = appliedProductsKind(data);
  if (kind === 'none') return null;
  if (kind === 'poison') {
    return (
      <section data-glass="card" className="sr-section applied-products-section" id="poison-control">
        <h2>Poison Control</h2>
        <PoisonControlNote data={data} titled showApplicator={data.applicationMade === true} />
      </section>
    );
  }
  const isLawn = data.serviceLine === 'lawn';
  const commercialMode = Boolean(data.commercialPartner?.enabled);
  const storyPresentation = presentation === 'story';
  const hideAreas = hidesTreatedAreas(data);
  const zoneById = new Map((data.zones || []).map((zone) => [String(zone.id), zone]));
  const substitutionByName = substitutionMap(data);

  return (
    <section
      data-glass="card"
      className={`sr-section applied-products-section${storyPresentation ? ' treatment-story' : ''}`}
      id="products-applied"
    >
      <div className="applied-products-header">
        <div>
          <h2>{storyPresentation ? 'Your treatment, explained' : 'Products Applied'}</h2>
          {storyPresentation && intro ? <p className="treatment-story-intro">{intro}</p> : null}
        </div>
      </div>
      {isLawn && !storyPresentation && (
        <div className="manufacturer-guideline-note">
          <strong>Following the manufacturer&apos;s directions.</strong> Every product below is
          applied to its manufacturer&apos;s label directions, and each card shows who makes it.
          Open &ldquo;More information&rdquo; on any product for its watering note, and follow your
          technician&apos;s service notes for what to do after today&apos;s visit.
        </div>
      )}
      {applications.length > 0 && (
        <div className="applied-products-grid">
          {applications.map((app, index) => {
            const productName = applicationProductName(app);
            const active = applicationActiveIngredient(app);
            const epa = applicationEpaReg(app);
            const purpose = applicationPurpose(app, data.serviceLine);
            const why = applicationPurposeCopy(app, data.serviceLine);
            const usedIn = hideAreas ? null : resolveBoraCareAreaLabel(applicationZoneText(app, zoneById, data.serviceLine), data.boraCareSummary, { fallbackToTreatedAreas: true, app });
            const productSummary = applicationProductSummary(app);
            const precautionSummary = applicationPrecautionSummary(app);
            const reentrySummary = applicationReentrySummary(app);
            const manufacturer = applicationManufacturer(app);
            const reportCopy = applicationReportCopy(app);
            const watering = isLawn ? lawnWateringGuidance(app) : null;
            const substitution = substitutionByName.get(String(productName).toLowerCase());
            const technicalFacts = [
              storyPresentation && active ? `Active ingredient: ${active}` : null,
              epa ? `EPA reg. ${epa}` : null,
              app.product?.facts_approved ? 'Approved product facts' : null,
              formatLabeledFact('Rate', formatApplicationRate(app)),
              formatLabeledFact('Total', formatApplicationTotal(app)),
              substitution ? `Approved substitute for ${substitution.originalProductName || 'planned protocol product'}` : null,
            ].filter(Boolean);
            return (
              <article
                className={`applied-product-card product-group-card${storyPresentation ? ' treatment-story-card' : ''}`}
                key={app.id || `${productName}-${index}`}
              >
                {storyPresentation ? (
                  <TreatmentStoryFace facts={{ productName, purpose, usedIn, manufacturer }} />
                ) : (
                  <>
                    <h3>{productName}</h3>
                    {isLawn && manufacturer && (
                      <div className="applied-product-maker">by {manufacturer}</div>
                    )}
                    <div className="product-purpose-grid">
                      <div>
                        <div className="sr-cell-label">Purpose</div>
                        <p>{purpose}</p>
                      </div>
                      {usedIn && (
                        <div>
                          <div className="sr-cell-label">Used in</div>
                          <p>{usedIn}</p>
                        </div>
                      )}
                      {active && (
                        <div>
                          <div className="sr-cell-label">Active ingredient</div>
                          <p>{active}</p>
                        </div>
                      )}
                      {epa && (
                        <div>
                          <div className="sr-cell-label">EPA Reg. No.</div>
                          <p>{epa}</p>
                        </div>
                      )}
                    </div>
                    {/* Approved report_copy (How it works / On the label / Pets &
                        kids, below) says why the product is used and what the
                        re-entry rule is, so the generic "Why used today", "Safety
                        & re-entry" and "Product note" lines are filler next to it
                        (owner 2026-10-05). A seasonal substitution keeps its
                        "Why used today" line: the swap needs saying. */}
                    {(!reportCopy || substitution) && (
                      <div className="product-why">
                        <div className="sr-cell-label">Why used today</div>
                        <p>{productWhyText(why, substitution)}</p>
                      </div>
                    )}
                    {/* Label-derived safety protocol, visible on the card face —
                        not buried in Details (owner 2026-07-21). Sourced from the
                        approved per-product label facts only. */}
                    {!reportCopy && (precautionSummary || reentrySummary) && (
                      <div className="product-why">
                        <div className="sr-cell-label">Safety &amp; re-entry</div>
                        {precautionSummary && <p>{precautionSummary}</p>}
                        {reentrySummary && <p>{reentrySummary}</p>}
                      </div>
                    )}
                    {!reportCopy && productSummary && (
                      <div className="product-why">
                        <div className="sr-cell-label">Product note</div>
                        <p>{productSummary}</p>
                      </div>
                    )}
                    {/* Owner-approved product wording (GATE_REPORT_PRODUCT_COPY,
                        2026-09-28) — customer-display only, never fed into the
                        AI report writer. also_labeled_for describes the LABEL,
                        never what was treated on this visit, so it never reads
                        next to "Why used today" above. Since 2026-09-29 the
                        line itself is a full sentence ("Labeled for 75+
                        Bradenton pests") rather than a named pest list, so the
                        cell label reads "On the label" instead of "Also labeled
                        for" to avoid "Also labeled for: Labeled for ..."
                        (owner ruling 2026-09-29). Narrow products (gel baits,
                        granular bait, IGRs) and LESCO carry no also_labeled_for
                        key at all (owner ruling). */}
                    {reportCopy && (
                      <div className="product-why">
                        <div className="sr-cell-label">How it works</div>
                        <p>{reportCopy.how_it_works}</p>
                        {reportCopy.also_labeled_for && (
                          <>
                            <div className="sr-cell-label">On the label</div>
                            <p>{reportCopy.also_labeled_for}</p>
                          </>
                        )}
                        <div className="sr-cell-label">{safetySectionHeading(commercialMode)}</div>
                        <p>{sanitizeReentryCopy(reportCopy.pets_kids)}</p>
                      </div>
                    )}
                  </>
                )}
              <ProductDetailsAccordion
                app={app}
                serviceLine={data.serviceLine}
                storyPresentation={storyPresentation}
                commercialMode={commercialMode}
                facts={{ productName, why, productSummary, precautionSummary, reentrySummary, manufacturer, reportCopy, substitution }}
                technicalFacts={technicalFacts}
                watering={watering}
                isLawn={isLawn}
                open={mode !== 'live' || printRequested}
              />
            </article>
            );
          })}
        </div>
      )}
      {/* Poison Control rides the product list: this section only mounts
          when something was actually applied, so WDO, assessment and
          monitoring-only visits never carry it (owner 2026-09-26). */}
      <PoisonControlNote data={data} listsProducts showApplicator />
    </section>
  );
}

// titled: the standalone section already heads it "Poison Control".
// showApplicator: the visit recorded an actual application.
function PoisonControlNote({ data, listsProducts = false, titled = false, showApplicator = false }) {
  const applicator = showApplicator ? applicatorIdLine(data.technicianName, data.applicatorFdacsId) : null;
  return (
    <div className="manufacturer-guideline-note poison-control-note" data-testid="poison-control-note">
      {!titled && <><strong>Poison Control.</strong>{' '}</>}<PoisonControlCopy listsProducts={listsProducts} />
      {applicator && <div className="poison-control-applicator">{applicator}</div>}
    </div>
  );
}

function workflowIconForType(type) {
  if (type === 'technician_en_route') return Route;
  if (type === 'technician_on_site' || type === 'arrived_on_site') return MapPin;
  if (type === 'customer_interaction') return CheckCircle2;
  if (type === 'inspection_started') return Eye;
  if (type === 'service_completed') return CheckCircle2;
  if (type === 'report_published') return FileCheck2;
  return Clock;
}

const DEFAULT_VISIT_TIMELINE_CONFIG = {
  enabled: true,
  showOnCustomerReports: true,
  title: 'Visit Timeline',
  showTechnicianEnRoute: true,
  showTechnicianOnSite: true,
  showServiceCompleted: true,
  serviceCompletedRequiredWhenReportCompleted: true,
  showCustomerContact: true,
  showCustomerContactAsTimelineEvent: false,
  showReportGenerated: false,
  showExactTimes: true,
  showDuration: false,
  minimumDurationMinutes: 5,
  showTimingNoteWhenDurationUnavailable: true,
  showDataSourceNote: true,
  dataSourceNote: 'Times are based on available technician status updates, vehicle data, and report completion records.',
};

const PRIMARY_VISIT_TIMELINE_TYPES = new Set([
  'technician_en_route',
  'technician_on_site',
  'arrived_on_site',
  'service_completed',
]);

function normalizeVisitTimelineServiceLine(serviceLine, serviceType) {
  const text = `${serviceLine || ''} ${serviceType || ''}`.toLowerCase();
  // "turf": commercial lawn persists as "Commercial Turf Treatment Program"
  // (mirrors the server visit-timeline normalizer).
  if (text.includes('lawn') || text.includes('turf')) return 'lawn';
  if (text.includes('termite')) return 'termite';
  if (text.includes('tree') || text.includes('shrub') || text.includes('palm')) return 'tree_shrub';
  if (text.includes('mosquito')) return 'mosquito';
  if (text.includes('rodent')) return 'rodent';
  if (text.includes('commercial')) return 'commercial';
  if (text.includes('pest') || text.includes('quarterly') || text.includes('perimeter')) return 'pest';
  return 'default';
}

function normalizeVisitTimelineEventType(type) {
  const key = String(type || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (key === 'arrived_on_site' || key === 'technician_arrived') return 'technician_on_site';
  if (key === 'visit_completed') return 'service_completed';
  return key;
}

function serviceCompletedDescription(serviceLine, serviceLabel) {
  // Typed specialty reports name the actual service — "the pest control
  // service" reads wrong under a Bed Bug Treatment header.
  if (serviceLabel) return `Your technician completed your ${serviceLabel} and finalized the report.`;
  const descriptions = {
    pest: 'Your technician completed the pest control service and finalized the report.',
    lawn: 'Your technician completed the lawn service and finalized the report.',
    termite: 'Your technician completed the termite service and finalized the report.',
    tree_shrub: 'Your technician completed the tree and shrub service and finalized the report.',
    mosquito: 'Your technician completed the mosquito service and finalized the report.',
    rodent: 'Your technician completed the rodent service and finalized the report.',
    default: 'Your technician completed the service and finalized the report.',
  };
  return descriptions[serviceLine] || descriptions.default;
}

function timelineDefaultLabel(type) {
  if (type === 'technician_en_route') return 'Technician en route';
  if (type === 'technician_on_site') return 'Technician on site';
  if (type === 'service_completed') return 'Service completed';
  return formatEnumLabel(type);
}

function timelineDefaultDescription(type, serviceLine, occurredAt, serviceLabel = null) {
  if (type === 'technician_en_route') return 'Your technician was on the way to the property.';
  if (type === 'technician_on_site') return 'Your technician was recorded at the property.';
  if (type === 'service_completed') {
    return occurredAt ? serviceCompletedDescription(serviceLine, serviceLabel) : 'The service was marked complete.';
  }
  return '';
}

function visitTimelineSortOrder(type) {
  if (type === 'technician_en_route') return 1;
  if (type === 'technician_on_site') return 2;
  if (type === 'service_completed') return 3;
  return 99;
}

function normalizeVisitTimelineConfig(config = {}) {
  const merged = { ...DEFAULT_VISIT_TIMELINE_CONFIG, ...(config || {}) };
  merged.enabled = merged.enabled !== false;
  merged.showOnCustomerReports = merged.showOnCustomerReports !== false;
  merged.showTechnicianEnRoute = merged.showTechnicianEnRoute !== false;
  merged.showTechnicianOnSite = merged.showTechnicianOnSite !== false;
  merged.serviceCompletedRequiredWhenReportCompleted = merged.serviceCompletedRequiredWhenReportCompleted !== false;
  merged.showServiceCompleted = merged.serviceCompletedRequiredWhenReportCompleted ? true : merged.showServiceCompleted !== false;
  merged.showCustomerContact = merged.showCustomerContact !== false;
  merged.showCustomerContactAsTimelineEvent = merged.showCustomerContactAsTimelineEvent === true;
  merged.showReportGenerated = merged.showReportGenerated === true;
  merged.showExactTimes = merged.showExactTimes !== false;
  merged.showDuration = merged.showDuration === true;
  merged.minimumDurationMinutes = Math.max(1, Number.parseInt(merged.minimumDurationMinutes, 10) || 5);
  merged.showTimingNoteWhenDurationUnavailable = merged.showTimingNoteWhenDurationUnavailable !== false;
  merged.showDataSourceNote = merged.showDataSourceNote !== false;
  merged.title = String(merged.title || 'Visit Timeline').trim() || 'Visit Timeline';
  merged.dataSourceNote = String(merged.dataSourceNote || DEFAULT_VISIT_TIMELINE_CONFIG.dataSourceNote).trim()
    || DEFAULT_VISIT_TIMELINE_CONFIG.dataSourceNote;
  return merged;
}

function normalizeVisitTimelineEvent(event = {}, index = 0, serviceLine = 'default', config = DEFAULT_VISIT_TIMELINE_CONFIG, serviceLabel = null) {
  const type = normalizeVisitTimelineEventType(event.type);
  if (!PRIMARY_VISIT_TIMELINE_TYPES.has(type)) return null;
  const occurredAt = firstValidTimelineValue(
    event.occurredAt,
    event.occurred_at,
    event.timestamp,
    event.time,
  );
  if (!occurredAt && type !== 'service_completed') return null;
  const label = String(event.label || timelineDefaultLabel(type)).trim();
  const customerDescription = String(
    event.customerDescription
    || event.customerVisibleDescription
    || event.customer_visible_description
    || timelineDefaultDescription(type, serviceLine, occurredAt, serviceLabel)
    || '',
  ).trim();
  const source = event.source || (type === 'service_completed' ? 'service_report' : 'bouncie');
  const sortOrder = Number(event.sortOrder || event.sort_order || visitTimelineSortOrder(type) || index + 1);
  return {
    ...event,
    id: event.id || `${type}-${index + 1}`,
    type,
    label,
    customerDescription,
    customerVisibleDescription: customerDescription,
    occurredAt,
    timestamp: occurredAt,
    displayTime: config.showExactTimes !== false ? (event.displayTime || event.display_time || formatClockTime(occurredAt) || null) : null,
    source,
    confidence: event.confidence || (occurredAt ? 'high' : 'medium'),
    status: event.status || 'completed',
    sortOrder,
  };
}

export function timelineEventsForDisplay(workflowEvents = []) {
  return (Array.isArray(workflowEvents) ? workflowEvents : [])
    .map((event, index) => normalizeVisitTimelineEvent(event, index))
    .filter(Boolean);
}

const TIMELINE_EVENT_ORDER = [
  'technician_en_route',
  'technician_on_site',
  'arrived_on_site',
  'customer_interaction',
  'inspection_started',
  'service_started',
  'service_completed',
  'quality_reviewed',
  'report_published',
];

function timelineEventOrder(type) {
  const index = TIMELINE_EVENT_ORDER.indexOf(type);
  return index >= 0 ? index : TIMELINE_EVENT_ORDER.length;
}

function sortTimelineEvents(events = []) {
  return [...events]
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const orderDiff = (a.event?.sortOrder || visitTimelineSortOrder(a.event?.type))
        - (b.event?.sortOrder || visitTimelineSortOrder(b.event?.type));
      if (orderDiff !== 0) return orderDiff;

      const aTime = Date.parse(a.event?.timestamp);
      const bTime = Date.parse(b.event?.timestamp);
      const aHasTime = Number.isFinite(aTime);
      const bHasTime = Number.isFinite(bTime);

      if (aHasTime && bHasTime && aTime !== bTime) return aTime - bTime;
      if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;

      const legacyOrderDiff = timelineEventOrder(a.event?.type) - timelineEventOrder(b.event?.type);
      if (legacyOrderDiff !== 0) return legacyOrderDiff;

      return a.index - b.index;
    })
    .map(({ event }) => event);
}

function collapseSameTimeTimelineEvents(events = []) {
  const completed = events.find((event) => event.type === 'service_completed' && event.occurredAt);
  const completedMs = Date.parse(completed?.occurredAt);
  if (!Number.isFinite(completedMs)) return events;
  return events.filter((event) => {
    if (event.type !== 'technician_on_site' || !event.occurredAt) return true;
    const eventMs = Date.parse(event.occurredAt);
    return !Number.isFinite(eventMs) || eventMs !== completedMs;
  });
}

function firstValidTimelineValue(...values) {
  return values.find((value) => value && Number.isFinite(Date.parse(value))) || null;
}

function minutesBetween(start, end) {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return Math.round((endMs - startMs) / 60000);
}

function formatCompactDurationMinutes(minutes) {
  const value = positiveNumber(minutes);
  if (!value) return '';
  const rounded = Math.max(1, Math.round(value));
  if (rounded < 60) return `${rounded} min`;
  const hours = Math.floor(rounded / 60);
  const remaining = rounded % 60;
  return remaining ? `${hours} hr ${remaining} min` : `${hours} hr`;
}

function timelineAnchorTimes(timingSource = {}, visitTiming = {}) {
  const sourceTiming = timingSource?.visitTiming || {};
  const serviceRecord = timingSource?.serviceRecord || {};
  const scheduledService = timingSource?.scheduledService || timingSource?.scheduled_service || {};
  const arrivedAt = firstValidTimelineValue(
    visitTiming?.arrivedAt,
    visitTiming?.arrived_at,
    sourceTiming?.arrivedAt,
    sourceTiming?.arrived_at,
    sourceTiming?.onSiteAt,
    sourceTiming?.on_site_at,
    serviceRecord?.arrived_at,
    serviceRecord?.actual_start_time,
    serviceRecord?.check_in_time,
    serviceRecord?.started_at,
    scheduledService?.arrivedAt,
    scheduledService?.arrived_at,
    scheduledService?.actualStartTime,
    scheduledService?.actual_start_time,
    scheduledService?.checkInTime,
    scheduledService?.check_in_time,
    timingSource?.arrivedAt,
    timingSource?.arrived_at,
    timingSource?.started_at,
  );
  const completedAt = firstValidTimelineValue(
    visitTiming?.exitedAt,
    visitTiming?.completedAt,
    visitTiming?.completed_at,
    sourceTiming?.exitedAt,
    sourceTiming?.completedAt,
    sourceTiming?.completed_at,
    serviceRecord?.completed_at,
    serviceRecord?.actual_end_time,
    serviceRecord?.check_out_time,
    serviceRecord?.ended_at,
    scheduledService?.completedAt,
    scheduledService?.completed_at,
    scheduledService?.actualEndTime,
    scheduledService?.actual_end_time,
    scheduledService?.checkOutTime,
    scheduledService?.check_out_time,
    timingSource?.completedAt,
    timingSource?.completed_at,
    timingSource?.ended_at,
  );
  const derivedMinutes = minutesBetween(arrivedAt, completedAt);
  const reportedMinutes = positiveNumber(visitTiming?.onSiteMinutes || sourceTiming?.onSiteMinutes);

  return {
    arrivedAt,
    completedAt,
    timeOnSiteDisplay: formatCompactDurationMinutes(derivedMinutes || reportedMinutes),
  };
}

function firstWorkflowEventTimestamp(workflowEvents = [], type) {
  const event = (Array.isArray(workflowEvents) ? workflowEvents : []).find((candidate) => (
    normalizeVisitTimelineEventType(candidate?.type) === type
    && candidate?.status !== 'pending'
  ));
  return firstValidTimelineValue(event?.occurredAt, event?.timestamp, event?.time);
}

function completedTimelineReport(timingSource = {}, workflowEvents = []) {
  const status = String(
    timingSource?.status
    || timingSource?.visitOutcome
    || timingSource?.visitStatus
    || timingSource?.serviceRecord?.status
    || timingSource?.service_record?.status
    || '',
  ).toLowerCase();
  if (['completed', 'complete', 'finalized', 'closed'].includes(status)) return true;
  if (firstWorkflowEventTimestamp(workflowEvents, 'service_completed')) return true;
  return Boolean(getReportCompletionTime(timingSource));
}

function reportGeneratedDetailText(timestamp, { showExactTimes = true } = {}) {
  const dateLabel = formatDate(timestamp);
  const timeLabel = showExactTimes ? formatClockTime(timestamp) : null;
  if (dateLabel && timeLabel) return `Report generated ${dateLabel.replace(/^[A-Za-z]+,\s*/, '')} at ${timeLabel}.`;
  if (dateLabel) return `Report generated ${dateLabel.replace(/^[A-Za-z]+,\s*/, '')}.`;
  return 'Report generated after service completion.';
}

export function normalizeVisitTimeline({
  visitTimeline,
  workflowEvents = [],
  customerInteraction,
  visitTiming = {},
  timingSource = {},
  serviceType,
  serviceLine,
  config = {},
} = {}) {
  const source = visitTimeline && typeof visitTimeline === 'object' ? visitTimeline : null;
  const resolvedConfig = normalizeVisitTimelineConfig({
    ...(source?.config || {}),
    ...(config || {}),
  });
  const normalizedServiceLine = normalizeVisitTimelineServiceLine(
    source?.serviceLine || serviceLine || timingSource?.serviceLine || timingSource?.coverageServiceType,
    serviceType || timingSource?.serviceType,
  );
  const hasServerTimeline = Boolean(source);
  const { arrivedAt, completedAt } = timelineAnchorTimes(timingSource, visitTiming);
  const reportCompleted = source?.status === 'completed' || completedTimelineReport(timingSource, workflowEvents);
  // Typed specialty reports carry the linked service name — the completed
  // event then says "your Bed Bug Treatment" instead of the per-line generic.
  const typedServiceLabel = timingSource?.typedReport && typeof timingSource?.serviceDisplayName === 'string'
    ? timingSource.serviceDisplayName.trim() || null
    : null;
  const rawSourceEvents = Array.isArray(source?.events) ? source.events : workflowEvents;
  const nextEvents = (Array.isArray(rawSourceEvents) ? rawSourceEvents : [])
    .map((event, index) => normalizeVisitTimelineEvent(event, index, normalizedServiceLine, resolvedConfig, typedServiceLabel))
    .filter(Boolean);

  const enRouteAt = firstValidTimelineValue(
    timingSource?.en_route_at,
    timingSource?.enRouteAt,
    timingSource?.serviceRecord?.en_route_at,
    timingSource?.scheduledService?.en_route_at,
    firstWorkflowEventTimestamp(workflowEvents, 'technician_en_route'),
  );

  if (!hasServerTimeline && resolvedConfig.showTechnicianEnRoute && enRouteAt && !nextEvents.some((event) => event.type === 'technician_en_route')) {
    nextEvents.push({
      id: 'technician_en_route-derived',
      type: 'technician_en_route',
      label: 'Technician en route',
      occurredAt: enRouteAt,
      timestamp: enRouteAt,
      displayTime: resolvedConfig.showExactTimes !== false ? (formatClockTime(enRouteAt) || null) : null,
      source: 'bouncie',
      status: 'completed',
      customerDescription: 'Your technician was on the way to the property.',
      customerVisibleDescription: 'Your technician was on the way to the property.',
      sortOrder: 1,
    });
  }

  if (!hasServerTimeline && resolvedConfig.showTechnicianOnSite && arrivedAt && !nextEvents.some((event) => event.type === 'technician_on_site')) {
    nextEvents.push({
      id: 'technician_on_site-derived',
      type: 'technician_on_site',
      label: 'Technician on site',
      occurredAt: arrivedAt,
      timestamp: arrivedAt,
      displayTime: resolvedConfig.showExactTimes !== false ? (formatClockTime(arrivedAt) || null) : null,
      source: 'bouncie',
      status: 'completed',
      customerDescription: 'Your technician was recorded at the property.',
      customerVisibleDescription: 'Your technician was recorded at the property.',
      sortOrder: 2,
    });
  }

  if (!hasServerTimeline && resolvedConfig.showServiceCompleted && reportCompleted && !nextEvents.some((event) => event.type === 'service_completed')) {
    nextEvents.push({
      id: 'service_completed-derived',
      type: 'service_completed',
      label: 'Service completed',
      occurredAt: completedAt || null,
      timestamp: completedAt || null,
      displayTime: resolvedConfig.showExactTimes !== false ? (formatClockTime(completedAt) || null) : null,
      source: 'service_report',
      confidence: completedAt ? 'high' : 'medium',
      status: 'completed',
      customerDescription: completedAt ? serviceCompletedDescription(normalizedServiceLine, typedServiceLabel) : 'The service was marked complete.',
      customerVisibleDescription: completedAt ? serviceCompletedDescription(normalizedServiceLine, typedServiceLabel) : 'The service was marked complete.',
      sortOrder: 3,
    });
  }

  const events = collapseSameTimeTimelineEvents(sortTimelineEvents(nextEvents)
    .filter((event) => {
      if (event.type === 'technician_en_route') return resolvedConfig.showTechnicianEnRoute;
      if (event.type === 'technician_on_site') return resolvedConfig.showTechnicianOnSite;
      if (event.type === 'service_completed') return resolvedConfig.showServiceCompleted;
      return false;
    }));

  const sourceDetails = Array.isArray(source?.details) ? source.details : [];
  const interactionText = customerInteractionCopy(customerInteraction || timingSource?.customerInteraction);
  const details = sourceDetails
    .filter((detail) => (
      detail
      && detail.type !== 'report_generated'
      && (detail.type !== 'customer_contact' || resolvedConfig.showCustomerContact)
    ))
    .map((detail, index) => ({
      id: detail.id || `detail-${index + 1}`,
      type: detail.type || 'detail',
      label: detail.label || formatEnumLabel(detail.type || 'detail'),
      text: detail.text || detail.customerDescription || detail.customerVisibleDescription || '',
      occurredAt: firstValidTimelineValue(detail.occurredAt, detail.timestamp),
      displayTime: resolvedConfig.showExactTimes !== false ? (detail.displayTime || formatClockTime(detail.occurredAt || detail.timestamp) || null) : null,
      showAsTimelineEvent: detail.showAsTimelineEvent === true,
    }))
    .filter((detail) => detail.text);
  if (resolvedConfig.showCustomerContact && interactionText && !details.some((detail) => detail.type === 'customer_contact')) {
    details.push({
      id: 'customer_contact',
      type: 'customer_contact',
      label: 'Customer contact',
      text: interactionText,
      occurredAt: null,
      displayTime: null,
      showAsTimelineEvent: resolvedConfig.showCustomerContactAsTimelineEvent,
    });
  }

  const reportGeneratedAt = firstValidTimelineValue(
    source?.reportGeneratedAt,
    timingSource?.reportGeneratedAt,
    timingSource?.report_generated_at,
    firstWorkflowEventTimestamp(workflowEvents, 'report_published'),
  );
  if (resolvedConfig.showReportGenerated && reportGeneratedAt && !details.some((detail) => detail.type === 'report_generated')) {
    details.push({
      id: 'report_generated',
      type: 'report_generated',
      label: 'Report generated',
      text: reportGeneratedDetailText(reportGeneratedAt, { showExactTimes: resolvedConfig.showExactTimes !== false }),
      occurredAt: reportGeneratedAt,
      displayTime: resolvedConfig.showExactTimes !== false ? (formatClockTime(reportGeneratedAt) || null) : null,
      showAsTimelineEvent: false,
    });
  }

  const timelineOnSiteAt = arrivedAt || events.find((event) => event.type === 'technician_on_site')?.occurredAt;
  const timelineCompletedAt = completedAt || events.find((event) => event.type === 'service_completed')?.occurredAt;
  const rawDurationMinutes = minutesBetween(timelineOnSiteAt, timelineCompletedAt);
  const reliableDurationMinutes = rawDurationMinutes != null && rawDurationMinutes >= resolvedConfig.minimumDurationMinutes
    ? rawDurationMinutes
    : null;
  const shouldShowTimingNote = resolvedConfig.showTimingNoteWhenDurationUnavailable
    && reportCompleted
    && timelineOnSiteAt
    && (!reliableDurationMinutes || rawDurationMinutes < resolvedConfig.minimumDurationMinutes);

  return {
    enabled: source?.enabled !== false && resolvedConfig.enabled && resolvedConfig.showOnCustomerReports && events.length > 0,
    title: source?.title || resolvedConfig.title,
    intro: source?.intro || "Here’s a simple summary of today’s service visit.",
    serviceLine: normalizedServiceLine,
    status: reportCompleted ? 'completed' : 'in_progress',
    events,
    details,
    timingNote: source?.timingNote || (shouldShowTimingNote ? 'Exact on-site duration was not available for this visit.' : null),
    dataSourceNote: resolvedConfig.showDataSourceNote ? (source?.dataSourceNote || resolvedConfig.dataSourceNote) : null,
    durationMinutes: resolvedConfig.showDuration
      ? (positiveNumber(source?.durationMinutes) || reliableDurationMinutes)
      : null,
    reportGeneratedAt: reportGeneratedAt || null,
    config: resolvedConfig,
  };
}

export function timelineEventsWithReportTiming(workflowEvents = [], customerInteraction, visitTiming = {}, timingSource = {}) {
  return normalizeVisitTimeline({
    workflowEvents,
    customerInteraction,
    visitTiming,
    timingSource,
    serviceType: timingSource?.coverageServiceType || timingSource?.serviceLine || timingSource?.serviceType,
  }).events;
}

function ServiceTimelineSection({ serviceType, visitTimeline, workflowEvents, customerInteraction, visitTiming, timingSource, loading = false, priorVisits = [] }) {
  const timeline = normalizeVisitTimeline({
    visitTimeline,
    workflowEvents,
    customerInteraction,
    visitTiming,
    timingSource,
    serviceType,
  });
  const events = timeline.events;
  // WaveGuard memberships don't account for an hourly/per-visit time figure on customer-facing
  // service reports — the "Time on site" duration is suppressed (reads as zero) for members.
  // Non-member reports keep honoring the admin "Show duration when reliable" setting, which
  // governs whether timeline.durationMinutes is populated upstream. timingSource is the full
  // report payload (passed as timingSource={data}), so the membership flag is read from it.
  const isWaveGuardMember = Boolean(
    timingSource?.waveGuardTier || timingSource?.waveguardTier || timingSource?.plan?.isWaveGuard,
  );
  const timeOnSiteDisplay = isWaveGuardMember
    ? ''
    : (timeline.durationMinutes ? formatCompactDurationMinutes(timeline.durationMinutes) : '');

  if (loading) {
    return (
      <section data-glass="card" className="sr-section service-workflow-section service-workflow-loading" id="service-timeline">
        <h2>Visit Timeline</h2>
        <div className="workflow-skeleton-list">
          <span />
          <span />
          <span />
        </div>
      </section>
    );
  }

  if (!timeline.enabled) return null;

  // Typed trend programs (bed bug) fold their cross-visit history into this
  // card (owner 2026-07-31: one timeline story, not a separate "Visit
  // history" card): prior visits lead as dated rows, today's events follow.
  const historyRows = (Array.isArray(priorVisits) ? priorVisits : []).filter((v) => v && v.serviceDate);
  return (
    <section data-glass="card" className="sr-section service-workflow-section" id="service-timeline">
      <div className="coverage-section-header">
        <div>
          <h2>{timeline.title || 'Visit Timeline'}</h2>
          <p className="map-context-copy">
            {historyRows.length
              ? 'Here’s a simple summary of this visit and your recent service history.'
              : (timeline.intro || 'Here’s a simple summary of today’s service visit.')}
          </p>
        </div>
      </div>

      {!events.length ? (
        <div className="coverage-empty-state">Service timeline details are not available for this visit.</div>
      ) : (
        <>
          <ol className="service-workflow-timeline">
            {historyRows.map((visit) => (
              <li className="workflow-event workflow-status-completed" key={visit.serviceRecordId || visit.serviceDate}>
                <span className="workflow-event-icon" aria-hidden="true">
                  <CheckCircle2 size={16} strokeWidth={2} />
                </span>
                <div className="workflow-event-body">
                  <div className="workflow-event-heading">
                    <h3>{formatTimelineDate(visit.serviceDate)}</h3>
                  </div>
                  {visit.headline && <p>{visit.headline}</p>}
                </div>
              </li>
            ))}
            {events.map((event) => {
              const Icon = workflowIconForType(event.type);
              return (
                <li className={`workflow-event workflow-status-${event.status || 'completed'}`} key={event.id || `${event.type}-${event.timestamp}`}>
                  <span className="workflow-event-icon" aria-hidden="true">
                    <Icon size={16} strokeWidth={2} />
                  </span>
                  <div className="workflow-event-body">
                    <div className="workflow-event-heading">
                      <h3>{event.label || formatEnumLabel(event.type)}</h3>
                      {event.occurredAt && event.displayTime && <time dateTime={event.occurredAt}>{event.displayTime}</time>}
                    </div>
                    {(event.customerDescription || event.customerVisibleDescription) && <p>{event.customerDescription || event.customerVisibleDescription}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
          {timeline.details.length > 0 && (
            <div className="visit-timeline-details" aria-label="Visit timeline details">
              {timeline.details.map((detail) => (
                <div className="visit-timeline-detail" key={detail.id || detail.type}>
                  <span>{detail.label}</span>
                  <p>{detail.text}</p>
                </div>
              ))}
            </div>
          )}
          {timeOnSiteDisplay && (
            <div className="visit-progress-summary">
              <span>Time on site</span>
              <strong>{timeOnSiteDisplay}</strong>
            </div>
          )}
          {timeline.timingNote && <p className="timeline-note">{timeline.timingNote}</p>}
          {timeline.dataSourceNote && <p className="timeline-note visit-timeline-data-source">{timeline.dataSourceNote}</p>}
        </>
      )}
    </section>
  );
}

function overlayBox(geometry = {}) {
  if (geometry.type === 'circle') {
    const r = Number(geometry.r || 8);
    return {
      x: Number(geometry.cx || 0) - r,
      y: Number(geometry.cy || 0) - r,
      w: r * 2,
      h: r * 2,
    };
  }
  if (geometry.type === 'polygon' && Array.isArray(geometry.points) && geometry.points.length) {
    const xs = geometry.points.map((point) => Number(point[0]) || 0);
    const ys = geometry.points.map((point) => Number(point[1]) || 0);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return {
      x: minX,
      y: minY,
      w: Math.max(...xs) - minX,
      h: Math.max(...ys) - minY,
    };
  }
  return {
    x: Number(geometry.x || 0),
    y: Number(geometry.y || 0),
    w: Number(geometry.w || 0),
    h: Number(geometry.h || 0),
  };
}

function overlayCenter(geometry = {}) {
  if (geometry.type === 'circle') return { x: Number(geometry.cx || 0), y: Number(geometry.cy || 0) };
  const box = overlayBox(geometry);
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

function OverlayShape({ geometry, className = '', fill, children }) {
  if (geometry?.type === 'polygon' && Array.isArray(geometry.points) && geometry.points.length) {
    const points = geometry.points.map((point) => `${Number(point[0]) || 0},${Number(point[1]) || 0}`).join(' ');
    return <polygon points={points} className={className} fill={fill}>{children}</polygon>;
  }
  if (geometry?.type === 'circle') {
    return <circle cx={Number(geometry.cx || 0)} cy={Number(geometry.cy || 0)} r={Number(geometry.r || 8)} className={className} fill={fill}>{children}</circle>;
  }
  const box = overlayBox(geometry);
  return <rect x={box.x} y={box.y} width={box.w} height={box.h} className={className} fill={fill}>{children}</rect>;
}

// Both interstitial states render glass-native while the theme is mounted
// (the page-level useGlassSurface has already set html[data-glass-theme]
// before first paint) and keep the warm legacy tokens for the pdf / static
// print renders, which never mount the scene.
function LoadingState({ glass = false }) {
  const skeleton = glass ? 'rgba(4, 57, 94, 0.10)' : '#F7F5EE';
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: glass ? 'transparent' : ESTIMATE_BG, fontFamily: FONT_BODY, padding: 20 }}>
      <div
        data-glass={glass ? 'card' : undefined}
        style={{
          background: glass ? undefined : '#fff',
          border: glass ? undefined : `1px solid ${ESTIMATE_BORDER}`,
          borderRadius: 16,
          padding: 24,
          width: 'min(420px, 100%)',
          boxSizing: 'border-box',
        }}
      >
        <div style={{ height: 12, width: 120, background: skeleton, borderRadius: 6 }} />
        <div style={{ height: 32, width: '70%', background: skeleton, borderRadius: 6, marginTop: 16 }} />
        <div style={{ height: 14, width: '50%', background: skeleton, borderRadius: 6, marginTop: 12 }} />
      </div>
    </div>
  );
}

function NotFoundState() {
  // `glass` is gone: PublicStateCard carries data-glass="card", so the sheet
  // styles it on glass and BrandCard's own tokens style it off glass — the
  // two hand-authored branches this used to switch between.
  //
  // The lone "Call Waves" button becomes the standard pair. That is a CTA-set
  // change, not a copy change: no sentence is rewritten, and G-02 lists "Call
  // Waves alone (report)" as one of the sets it exists to unify.
  return (
    <CustomerColumn>
      <PublicStateCard state="not-found" title="Report unavailable">
        This link may have expired or is not valid.
      </PublicStateCard>
    </CustomerColumn>
  );
}

function LegacyReport({ data, token, glass = false }) {
  // A live older report takes the shared customer header and the stacked layout. The older payload
  // carries the customer's name and city, not a street address.
  const sharedTemplate = glass && usesSharedReportTemplate(data);
  const pdfUrl = `${API_BASE}/reports/${token}`;
  const firstName = greetingFirstName(data);
  // The /report route is shell-wrapped (owner 2026-07-06), so the shell's
  // sticky header replaces this page-local top bar — rendering both stacked
  // two headers (codex P2, PR #2439). Kept for any standalone render.
  const { inShell } = useWavesShell();
  return (
    <div className={sharedTemplate ? 'customer-report-template' : undefined} style={{ flex: 1, background: glass ? 'transparent' : ESTIMATE_BG, fontFamily: FONT_BODY, color: glass ? '#04395E' : ESTIMATE_TEXT, display: 'flex', flexDirection: 'column' }}>
      {!inShell ? (
      <header style={{ background: '#fff', borderBottom: `1px solid ${ESTIMATE_BORDER}` }}>
        <div style={{
          maxWidth: 960,
          margin: '0 auto',
          padding: '16px 24px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
        }}>
          <a href={`tel:${WAVES_PHONE_TEL}`} style={{ color: ESTIMATE_TEXT, fontSize: 16, fontWeight: 600, textDecoration: 'none' }}>
            {WAVES_PHONE_DISPLAY}
          </a>
          <img src="/waves-logo.png" alt="Waves" style={{ height: 28, display: 'block' }} />
        </div>
      </header>
      ) : null}
      {/* div, not <main> — WavesShell supplies the main landmark. */}
      <CustomerColumn>
        {sharedTemplate ? (
          <CustomerReportHeader
            eyebrow={`Service report${data.serviceType ? ` · ${data.serviceType}` : ''}`}
            title={`Hi ${firstName}, here's your service report!`}
            customerName={data.customerName}
            address={data.cityState}
          />
        ) : (
          <div style={{ padding: '8px 0 24px' }}>
            <div style={{ fontSize: 14, color: ESTIMATE_MUTED, textTransform: 'uppercase', fontWeight: 700, marginBottom: 8 }}>
              Service report{data.serviceType ? ` · ${data.serviceType}` : ''}
            </div>
            <h1 style={{ fontFamily: FONTS.serif, fontSize: 'clamp(34px, 5vw, 48px)', fontWeight: 500, letterSpacing: 0, lineHeight: 1.1, color: ESTIMATE_TEXT, margin: 0 }}>
              Hi {firstName}, here's your service report!
            </h1>
            {data.cityState && <div style={{ fontSize: 20, color: ESTIMATE_BODY, marginTop: 16, lineHeight: 1.35 }}>{data.cityState}</div>}
          </div>
        )}
        <section data-glass={glass ? 'card' : undefined} style={{ background: glass ? undefined : '#fff', borderRadius: 16, padding: 24, border: glass ? undefined : `1px solid ${ESTIMATE_BORDER}` }}>
          <div style={{ fontSize: 14, color: ESTIMATE_MUTED, textTransform: 'uppercase', fontWeight: 700, marginBottom: 8 }}>Report details</div>
          <div style={{ fontSize: 18, fontWeight: 700, color: glass ? '#04395E' : ESTIMATE_TEXT }}>{data.serviceType}</div>
          <div style={{ fontSize: 14, color: ESTIMATE_BODY, marginTop: 4 }}>{[formatDate(data.serviceDate), data.technicianName].filter(Boolean).join(' | ')}</div>
          {data.notes && <p style={{ fontSize: 16, color: ESTIMATE_BODY, lineHeight: 1.5, marginTop: 16, whiteSpace: 'pre-wrap' }}>{data.notes}</p>}
          <ReportPdfLink
            pdfUrl={pdfUrl}
            fileName={reportPdfDownloadName(data)}
            data-glass-accent={glass ? '' : undefined}
            style={{ ...actionButtonStyle('primary'), marginTop: 16 }}
          ><Download size={16} /> Download PDF</ReportPdfLink>
          {/* Owner ask 2026-09-28: legacy (pre-v1) reports carry the Products
              & Safety link too; they never mount the v1 footer. */}
          <p style={{ fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>
            <a href={`${WAVES_PRODUCTS_SAFETY_URL}#safety-protocol`} target="_blank" rel="noopener noreferrer" style={{ color: '#04395E', fontWeight: 600 }}>
              See every product we use and our safety protocol
            </a>
          </p>
        </section>
        <div data-glass={glass ? 'card' : undefined} style={{ marginTop: 16, borderRadius: 16, overflow: 'hidden', border: glass ? undefined : `1px solid ${ESTIMATE_BORDER}`, background: glass ? undefined : '#fff' }}>
          <iframe src={pdfUrl} style={{ width: '100%', height: 620, border: 'none', background: '#fff' }} title="Service report PDF" />
        </div>
      </CustomerColumn>
    </div>
  );
}

const VISUAL_PROOF_STAGE_ORDER = {
  Observed: 10,
  Treated: 20,
  Recommendation: 30,
  Access: 40,
  'Before / After': 50,
  General: 60,
};

function visualProofMomentStage(moment = {}) {
  const group = String(moment.tagGroup || '').toLowerCase();
  const code = String(moment.tagCode || '').toLowerCase();
  if (code === 'no_major_activity') return 'General';
  if (group === 'treatment' || code === 'treatment_applied') return 'Treated';
  if (group === 'recommendation' || code === 'recommendation') return 'Recommendation';
  if (group === 'access' || code === 'access_issue' || code === 'entry_point') return 'Access';
  if (group === 'before_after' || code === 'before' || code === 'after') return 'Before / After';
  return 'Observed';
}

function visualProofMomentTime(moment = {}) {
  const value = moment.capturedAt || moment.createdAt;
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

function orderVisualProofMoments(moments = []) {
  return [...moments].sort((a, b) => {
    const stageDiff = (VISUAL_PROOF_STAGE_ORDER[visualProofMomentStage(a)] || 99)
      - (VISUAL_PROOF_STAGE_ORDER[visualProofMomentStage(b)] || 99);
    if (stageDiff !== 0) return stageDiff;
    return visualProofMomentTime(a) - visualProofMomentTime(b);
  });
}

function visualProofMomentIntro(moments = []) {
  const stages = new Set(moments.map(visualProofMomentStage));
  if (stages.has('Observed') && stages.has('Treated') && stages.has('Recommendation')) {
    return 'Reviewed service highlights show what was observed, what was treated, and what to watch next.';
  }
  if (stages.has('Observed') && stages.has('Treated')) {
    return 'Reviewed service highlights show what was observed and included in today\'s treatment.';
  }
  if (stages.has('Recommendation')) {
    return 'Reviewed service highlights include follow-up recommendations from today\'s visit.';
  }
  return 'Reviewed service highlights from today\'s visit.';
}

function LawnWateringBannerSlot({ isLawnReport, data, mode }) {
  const banner = isLawnReport
    ? data.reportV2?.banner
    : (data.serviceLine === 'lawn' && mode === 'live' ? data.lawnFallbackBanner : null);
  if (!banner) return null;
  return (
    <LawnPrintContext.Provider value={mode === 'pdf' || mode === 'static'}>
      <LawnWateringBanner banner={banner} style={{ marginTop: 16 }} />
    </LawnPrintContext.Provider>
  );
}

// The re-service report's one re-entry statement: the live badge and the precaution line.
function ReserviceReadyLine({ context, mode, token }) {
  const readiness = readinessView(context, mode, useReadinessNow(context, mode));
  useEffect(() => {
    if (mode === 'live' && reentryIsTimed(context)) trackReportEvent(token, 'reentry_timer_viewed');
  }, [context, mode, token]);
  // The label says "until dry", not a clock time (owner 2026-12-24), so a line that already says so gets no time.
  const untilDry = !readiness.allReady && /\b(?:dry|dried)\b/i.test(readiness.precautions);
  return (
    <div className="reservice-lead-ready" id="re-entry">
      <span className={`status-badge status-${readiness.allReady ? 'ready' : 'pending'}`}>{untilDry ? 'Ready once dry' : readiness.status}</span>
      <p>{readiness.precautions}</p>
    </div>
  );
}

// What a product's own label asks for ("Leave the placements undisturbed"), as the standard product card prints it.
function productPrecautions(app) {
  const petsKids = app?.product?.report_copy?.pets_kids;
  return petsKids ? [sanitizeReentryCopy(petsKids)] : [applicationPrecautionSummary(app), applicationReentrySummary(app)].filter(Boolean);
}

// True when the lead itself draws, so the report tools print at its end and not at the top.
function reserviceLeadActive(data, mode, lawnLayoutOn) {
  return pestLeadOrderActive(data, mode, lawnLayoutOn) && reserviceLeadView(data, mode) !== null;
}

// The re-service lead when the payload carries its items; otherwise `children`, the standard pest layout.
function ReserviceLeadReport({ data, mode, token, tools, children }) {
  const view = reserviceLeadView(data, mode);
  if (!view) return children;
  return (
    <ReserviceLead
      data={data} view={view} firstName={greetingFirstName(data)} serviceLabel={serviceDisplayName(data)} dateLabel={formatDate(data.serviceDate)}
      slots={{
        technician: <TechnicianVisitLine data={data} />,
        readiness: data.dynamicContext?.reentry ? <ReserviceReadyLine context={data.dynamicContext.reentry} mode={mode} token={token} /> : null,
        // One of the two draws: the server either merges the visits into the plan card or sends them for their own.
        upcoming: <><PlanSummaryCard data={{ ...data, planSummary: null }} mode={mode} /><UpcomingVisitsCard data={data} mode={mode} /></>,
        precautions: productPrecautions,
        review: <ReviewRequestCard data={data} token={token} mode={mode} placement="top" />,
        poison: <PoisonControlNote data={data} listsProducts showApplicator />,
        tools,
      }}
    />
  );
}

// Download PDF / Share / Print / Portal Login, then Ask Waves. The lawn layout prints Ask Waves in its own section.
function ReportTools({ data, mode, token, pdfUrl, onShare, lawnLayoutOn }) {
  return (
    <>
      {mode === 'live' && !data.internalOnly && <ReportActionBar pdfUrl={pdfUrl} token={token} onShare={onShare} fileName={reportPdfDownloadName(data)} compactToolbar={lawnLayoutOn} />}
      {!lawnLayoutOn && <FloatingAskWaves mode={mode} token={token} serviceLine={data.serviceLine} data={data} />}
    </>
  );
}

function PestLeadReportView({
  data, mode, token, dynamicContext, reportSections, nextSameServiceLabel, recordedFindingsList, reviewAskOnTop,
  visitTimelineServiceType, normalizedVisitTimeline, orderedProofMoments,
}) {
  const serviceLabel = serviceDisplayName(data);
  const rawHeading = smartStatusSummary(data, mode, Date.now()).heading;
  const trendSlot = dynamicContext.pressureTrend && data.pestReportV2?.status
    ? <PressureTrendCard context={dynamicContext.pressureTrend} neighborhood={dynamicContext.neighborhoodPressure} mode={mode} token={token} embedded />
    : null;
  const pestV2 = (
    <div id="visit-summary">
      <PestReportV2Section
        data={data.pestReportV2} reportSections={reportSections} nextVisitLabel={nextSameServiceLabel}
        print={false} token={token} mode={mode} tracedMap={data.treatmentMap?.traced || null}
        pressureTrendSlot={trendSlot}
      />
      {recordedFindingsList && (
        <section data-glass="card" className="sr-section">
          <h2>What we found</h2>
          {recordedFindingsList}
        </section>
      )}
    </div>
  );
  const nextApptFallback = nextVisitShownInPlanCard(data, mode, data.nextAppointment) ? null : formatNextAppointmentLabel(data.nextAppointment);
  const statusCard = data.isCallback
    ? <LawnStatusCard data={data} mode={mode} layout={false} />
    : (
      <PestLeadHeaderCard
        data={data} firstName={greetingFirstName(data)} serviceLabel={serviceLabel} rawHeading={rawHeading}
        serviceDateTime={serviceReportDateTimeLabel(data)} technician={data.technician?.name || data.technicianName || 'Your Waves technician'}
        nextAppointmentLabel={nextApptFallback}
      />
    );
  return (
    <PestLeadBody
      slots={{
        status: statusCard,
        reservice: <ReserviceReportCard data={data} mode={mode} />,
        plan: <PlanSummaryCard data={data} mode={mode} />,
        pestV2,
        customerConcern: data.customerConcernCard ? <PestCustomerConcern concern={data.customerConcernCard} /> : null,
        review: reviewAskOnTop ? <ReviewRequestCard data={data} token={token} mode={mode} placement="top" /> : null,
        products: <AppliedProductsSection data={data} mode={mode} />,
        reentry: <ReentryReadinessCard context={dynamicContext.reentry} mode={mode} token={token} />,
        timeline: <ServiceTimelineSection serviceType={visitTimelineServiceType} visitTimeline={normalizedVisitTimeline} workflowEvents={data.workflowEvents} customerInteraction={data.customerInteraction} visitTiming={data.visitTiming} timingSource={data} priorVisits={[]} />,
        recap: <RecapVideoCard recap={data.recap} token={token} />,
        photos: <LiveServicePhotosCard data={data} mode={mode} isLawnReport={false} />,
        markedPhotos: <MarkedPhotosSection data={data} mode={mode} />,
        relevance: <ReportRelevanceSection relevance={data.reportRelevance} mode={mode} />,
        recommendations: <RecommendationsSection data={data} />,
        techNote: <TechNoteCard data={data} mode={mode} />,
        blog: <BlogPostCard data={data} mode={mode} />,
        upcoming: <UpcomingVisitsCard data={data} mode={mode} />,
        nearYou: <NearYouCard data={data} mode={mode} />,
        crossSell: <CrossSellCard data={data} token={token} mode={mode} />,
        referral: <ReferralCard data={data} token={token} mode={mode} />,
        stationMap: shouldShowStandaloneStationMap(data, mode) ? <StationMapCard stationMap={data.stationMap} trapPins={false} animate={false} stationPins={false} /> : null,
        highlights: <ServiceHighlightsSection moments={orderedProofMoments} />,
      }}
    />
  );
}

function ServiceReportV1({ data, token, mode = 'live' }) {
  const location = useLocation();
  // The live web view takes the shared customer header and the stacked layout (reportTemplate.css).
  // The PDF document and the static render never do.
  const sharedTemplate = mode === 'live' && usesSharedReportTemplate(data);
  const pdfUrl = data.pdfUrl ? `${API_BASE}${data.pdfUrl.replace(/^\/api/, '')}` : null;
  const reportUrl = typeof window !== 'undefined' ? `${window.location.origin}/report/${token}` : `/report/${token}`;
  const serviceCoverage = normalizeServiceCoverage(data);
  const hasApplications = (data.applications || []).length > 0;
  const dynamicContext = data.dynamicContext || {};
  const premium = dynamicContext.premiumExperience || {};
  const isLawnReport = data.serviceLine === 'lawn' && data.lawnAssessment?.scores;
  // A live lawn report the lawn layout orders takes the story order (lawnStory.css).
  const lawnLayoutOn = lawnLayoutActive(data, mode);
  const customerSafeObservationLabels = new Set(
    serviceCompletionChoicesFor(data.serviceLine, 'observations').map(({ label }) => label),
  );
  const hasServerValidatedObservationSnapshot = data.protocol?.structuredObservationsProvenance
    === 'completion_form_snapshot';
  const routineFindings = [...new Set(
    (Array.isArray(data.protocol?.structuredObservations) ? data.protocol.structuredObservations : [])
      .filter((value) => typeof value === 'string' && value.trim())
      .filter((value) => hasServerValidatedObservationSnapshot
        || customerSafeObservationLabels.has(value)
        || (data.serviceLine === 'lawn' && isLawnFindingSelection(value))),
  )];
  const recordedFindingsList = routineFindings.length > 0 ? (
    <ul aria-label={data.serviceLine === 'lawn' ? 'Recorded lawn findings' : 'Recorded visit findings'}>
      {routineFindings.map((finding) => <li key={finding}>{finding}</li>)}
    </ul>
  ) : null;
  // Tree & Shrub V2 adopts the same "lead layout" as lawn V2: the visit timeline +
  // Ask-Waves + products render up top (under Re-entry), not in the generic non-lawn
  // slots lower down. `isV2LeadLayout` is the shared gate for that reordering.
  const isTreeShrubV2 = data.serviceLine === 'tree_shrub' && !!data.reportV2;
  const isV2LeadLayout = (isLawnReport && !!data.reportV2) || isTreeShrubV2;
  // RULE (owner 2026-07-30): the pressure trend and the Pest Pressure gauge
  // render as ONE box, not two stacked cards. When the gauge will render,
  // the trend embeds inside it (replacing the gauge's own history chart);
  // the standalone trend card remains only for layouts with no gauge.
  // (a COMPANION termite dashboard leaves the primary pest gauge in place —
  // only a primary termite dashboard replaces it; codex P2 #3600 r15)
  const pressureGaugeVisible = !data.activity
    && !data.pestReportV2
    && !data.mosquitoReportV2
    && !(data.termiteReportV2 && data.termiteReportV2.source !== 'companion')
    && !data.cockroachReportV2
    && !!data.pestPressure
    && data.pestPressure.enabled !== false
    && data.pestPressure.showOnCustomerReport !== false;
  const proofMoments = Array.isArray(data.proofMoments)
    ? data.proofMoments
    : (Array.isArray(data.visualServiceMoments) ? data.visualServiceMoments : []);
  const orderedProofMoments = useMemo(() => orderVisualProofMoments(proofMoments), [proofMoments]);
  const viewSource = useMemo(() => (
    new URLSearchParams(location.search).get('source') === 'portal_home' ? 'portal_home' : null
  ), [location.search]);

  useEffect(() => {
    if (mode !== 'live') return;
    trackReportEvent(token, 'service_report_viewed', viewSource ? { source: viewSource } : {});
  }, [mode, token, viewSource]);

  useEffect(() => {
    if (mode !== 'live') return;
    if (!data.lawnProgramOverview?.packetId) return;
    trackReportEvent(token, 'service_report_linked_to_outline', {
      packetId: data.lawnProgramOverview.packetId,
      estimateId: data.lawnProgramOverview.estimateId || null,
    });
  }, [data.lawnProgramOverview?.estimateId, data.lawnProgramOverview?.packetId, mode, token]);

  const visitTimelineServiceType = data.coverageServiceType || data.serviceLine || data.serviceType;
  const normalizedVisitTimeline = normalizeVisitTimeline({
    visitTimeline: data.visitTimeline,
    workflowEvents: data.workflowEvents,
    customerInteraction: data.customerInteraction,
    visitTiming: data.visitTiming,
    timingSource: data,
    serviceType: visitTimelineServiceType,
  });
  const hasPestPressure = Boolean(data.pestPressure && data.pestPressure.showOnCustomerReport !== false && data.pestPressure.enabled !== false);
  // Engagement cards are INTERWOVEN, not stacked at the bottom: review ask
  // high (under the status card), cross-sell mid, referral after the
  // treatment record. Lawn/tree V2 and pest already place the review ask
  // high; mosquito follows the pest layout (owner 2026-08-27: "evenly
  // spaced — see the recurring pest control report"). The two review
  // mounts are mutually exclusive on this flag.
  const reviewAskOnTop = Boolean(data.reportV2) || Boolean(data.termiteReportV2) || Boolean(data.cockroachReportV2) || data.serviceLine === 'pest' || data.serviceLine === 'mosquito';
  // Termite V2 replaces ONE typed section: the primary cards (source
  // 'primary') or the bait-station companion block (source 'companion' —
  // combined pest + termite visits). Every suppression below keys on the
  // matching flag so a pest primary never loses its own cards to a
  // companion dashboard (codex P1 #3600 r13).
  const termiteV2Primary = Boolean(data.termiteReportV2) && data.termiteReportV2.source !== 'companion';
  const termiteV2Companion = Boolean(data.termiteReportV2) && data.termiteReportV2.source === 'companion';
  // Cockroach V2 (one-time treatment program dashboard, primary only): the
  // hero replaces Today's Result + Visit Summary; the typed tiles drop the
  // fields the dashboard renders; the activity gauge stays (owner 07-14 /
  // 08-29). Mutually exclusive with pest V2 by the cockroach classifier.
  const cockroachV2Primary = Boolean(data.cockroachReportV2) && data.cockroachReportV2.source !== 'companion';
  const reconcileTermiteTimeline = (timeline) => (data.termiteReportV2?.status?.label && Array.isArray(timeline?.visits)
    ? {
      ...timeline,
      visits: timeline.visits.map((visit) => (visit?.isCurrent
        ? { ...visit, headline: data.termiteReportV2.status.label }
        : visit)),
    }
    : null);
  // Termite V2: the visit-history card's CURRENT row carries the reconciled
  // dashboard headline instead of the frozen snapshot headline.
  const termiteReconciledTimeline = termiteV2Primary && Array.isArray(data.typedVisitTimeline?.visits)
    ? reconcileTermiteTimeline(data.typedVisitTimeline)
    : null;
  const hasReentry = Boolean(dynamicContext.reentry);
  // Bed bug: the typed narrative owns the report's ONE summary surface even
  // without a Pest/Mosquito V2 hero (owner 2026-07-31) — Today's Result
  // carries the narrative body and the legacy Visit Summary card is
  // suppressed, the same single-summary pattern as the V2 paths. Narrative
  // is live-only upstream, so pdf/static keep the legacy layout untouched.
  const typedNarrativeOwnsSummary = data.summarySource === 'typed_narrative'
    && data.typedReport?.type === 'bed_bug'
    && !data.pestReportV2 && !data.mosquitoReportV2;
  // The tech-reviewed AI report copy can drive BOTH the promoted Visit
  // Summary (summarySource 'technician_report') and a rendered snapshot's
  // Today's Result body (bodySource stamped where the story consumed it).
  // Pest/Mosquito V2 suppress the legacy section entirely; every other
  // layout renders both surfaces, so the customer would read the same
  // paragraph twice (codex r69). Today's Result owns the prose — the legacy
  // Visit Summary falls back to its deterministic framing line. The section
  // itself stays: it hosts the rodent photo grid and the lawn dashboard.
  const todaysResultCarriesSummary = data.summarySource === 'technician_report'
    && (data.typedReport?.todaysResult?.bodySource === 'technician_report'
      || (data.companionReports || []).some(
        (companion) => companion?.todaysResult?.bodySource === 'technician_report',
      ));
  // Four-section report (GATE_REPORT_WRITER_RULES): its sections, shown
  // wherever the report's text prints, and the next visit on this report's
  // own service line for "What's next" (live view only: the server strips
  // it from every other render).
  const reportSections = Array.isArray(data.reportSections) ? data.reportSections : null;
  // Owner 2026-10-22 ("we dont need to mention the next service twice"):
  // "What's next" leaves out its "Next visit:" line when the "Your plan" /
  // upcoming visits card already names that same visit.
  const nextSameServiceLabel = nextVisitShownInPlanCard(data, mode)
    ? null
    : formatNextAppointmentLabel(data.nextSameServiceAppointment);
  // When the four-section report is what a termite or cockroach dashboard
  // shows, its next visit is the property-scoped one opening "What's next";
  // the dashboard's own customer-wide label stays off (Codex #5500).
  const termiteSectionsShown = Boolean(data.termiteReportV2
    && reportSectionsForText(reportSections, cleanVisitSummary(data.termiteReportV2.aiSummary?.body || '')));
  const cockroachSectionsShown = Boolean(data.cockroachReportV2
    && reportSectionsForText(reportSections, cleanVisitSummary(data.cockroachReportV2.aiSummary?.body || '')));
  // Bed bug also folds its cross-visit activity history into the Visit
  // Timeline card (one chronological story) — the standalone "Visit
  // history" card is suppressed only when the merged rows actually render.
  const typedTimelineVisits = Array.isArray(data.typedVisitTimeline?.visits)
    ? data.typedVisitTimeline.visits.filter(Boolean)
    : [];
  const mergeTypedVisitHistory = data.typedReport?.type === 'bed_bug'
    && typedTimelineVisits.length >= 2
    && normalizedVisitTimeline.enabled
    && (normalizedVisitTimeline.events || []).length > 0;
  // Lawn and tree & shrub reports don't show the per-area Coverage map — the
  // lawn-intelligence/assessment surfaces tell that story instead. Pest V2
  // hides it too; its hero carries any technician-recorded treatment map.
  // A technician-traced satellite map overrides every hide: it is the real
  // photo of THIS property's treated perimeter, which beats any generic
  // diagram (that replacement is the Treatment Zone Mapper's whole point).
  // Pest V2 reports NEVER render the Service Coverage card (owner
  // 2026-07-21): the protection hero carries the traced spray map, the
  // narrative names the areas, and Products Applied carries the products —
  // the lettered A-E list + "Completed 5" chips read as duplication.
  const hideCoverageCard = Boolean(data.pestReportV2)
    // Rodent refresh: when the server suppressed coverage (enabled: false —
    // the trap map renders in its place), hide the ENTIRE mount, traced map
    // included. ServiceCoverageCard lets a traced snapshot bypass the
    // enabled flag, which would render the coverage card alongside the trap
    // map this suppression exists to deduplicate (codex round-2 P2). A
    // refreshed rodent report the server did NOT suppress (no station map)
    // keeps the card — and its traced override — as before.
    || Boolean(data.rodentReportRefresh && data.serviceCoverage?.enabled === false)
    || ((data.serviceLine === 'lawn'
      || /tree|shrub/.test(String(data.serviceLine || ''))
      // Pest reports drop the generic lettered coverage card (owner
      // 2026-07-30: "we don't use this") — the card returns only when the
      // tech traced a real spray map, which renders in this same slot.
      // Mosquito V2 KEEPS the coverage card (owner 2026-08-27): its habitat
      // diagram is retired, so the traced yard map + lettered zone list is
      // the mosquito where-we-treated picture.
      || data.serviceLine === 'pest')
      && !data.treatmentMap?.traced?.snapshotUrl);

  // Returns 'copied' when the clipboard fallback ran so the action bar can
  // show feedback. Canceling the native share sheet is not an error and
  // records no event.
  const share = async () => {
    // Preview: /report/admin-preview is not a real link, so there is nothing to share.
    if (token === PREVIEW_REPORT_TOKEN) return null;
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Waves service report', url: reportUrl });
        trackReportEvent(token, 'share_link_copied', { method: 'native_share' });
        return null;
      }
    } catch {
      return null; // share sheet canceled
    }
    try {
      // Optional chaining resolves undefined (no throw) when the Clipboard
      // API is absent (in-app webviews, non-secure contexts) — never report
      // "Link copied" without an actual write.
      if (typeof navigator.clipboard?.writeText !== 'function') return null;
      await navigator.clipboard.writeText(reportUrl);
      trackReportEvent(token, 'share_link_copied', { method: 'clipboard' });
      return 'copied';
    } catch {
      return null; // clipboard unavailable
    }
  };

  if (mode === 'sms_preview') return <SmsReportPreview data={data} />;

  // The technician-traced map mount of the V2 lead layouts. A const so the lawn layout
  // (GATE_LAWN_REPORT_LAYOUT) can place the same element; the standard page prints it where it was.
  const tracedMapMount = isV2LeadLayout && data.treatmentMap?.traced?.snapshotUrl && (
    <div id="map">
      <ServiceCoverageCard
        coverage={serviceCoverage}
        evidenceLevel={data.evidenceLevel}
        mapBackgroundUrl={mode === 'live' ? data.treatmentMap?.satellite?.live?.url : null}
        mapAttribution={mode === 'live' ? data.treatmentMap?.satellite?.attributionText : null}
        tracedMap={data.pestReportV2 ? null : (data.treatmentMap?.traced || null)}
        tracedVariant={tracedVariantFallback(data.treatmentMap?.traced, data.serviceLine)}
        live={mode === 'live'}
        applications={data.applications || []}
      />
    </div>
  );
  const reportTools = <ReportTools data={data} mode={mode} token={token} pdfUrl={pdfUrl} onShare={share} lawnLayoutOn={lawnLayoutOn} />;
  return (
    <div className={`service-report-v1${sharedTemplate ? ' customer-report-template' : ''}`} style={SERVICE_REPORT_V1_CSS_VARS}>
      {/* Page-local .sr-top bar removed — the WavesShell top bar (App.jsx
          route wrap, owner 2026-07-06) provides the standard chrome. */}
      {/* div, not <main> — WavesShell supplies the main landmark. */}
      <CustomerColumn className="sr-shell">
        {/* Staff-only shadow reports keep the internal notice on top. */}
        {mode === 'live' && data.internalOnly && <InternalReviewBar />}
        {/* RULE (owner 2026-07-30, supersedes the 07-28 audit placement):
            the report tools — Download PDF / Share / Print / Portal Login —
            render at the TOP of EVERY service report, above the Waves AI
            bar. Exception: a re-service lead report puts the answer first
            and prints both at the end (owner 2026-12-24). */}
        {!reserviceLeadActive(data, mode, lawnLayoutOn) && reportTools}

        {/* Ask Waves floats with the customer: sticky under the shell header for
            the whole scroll (owner ask 2026-07-09). Live only — the pdf/static
            document keeps the legacy section below instead. */}
        {/* The lawn layout prints Ask Waves in the page (its "ask" section) instead. */}

        <CommercialPartnerLiveSlot data={data} token={token} mode={mode} />
        <PendingAgreementBanner data={data} token={token} mode={mode} />
        {/* GATE_LAWN_REPORT_LAYOUT: LawnLayoutBody prints phone-order sections on live lawn reports; otherwise children render unchanged. */}
        <PestLeadSwitch active={pestLeadOrderActive(data, mode, lawnLayoutOn)} layout={<ReserviceLeadReport data={data} mode={mode} token={token} tools={reportTools}><PestLeadReportView data={data} mode={mode} token={token} dynamicContext={dynamicContext} reportSections={reportSections} nextSameServiceLabel={nextSameServiceLabel} recordedFindingsList={recordedFindingsList} reviewAskOnTop={reviewAskOnTop} visitTimelineServiceType={visitTimelineServiceType} normalizedVisitTimeline={normalizedVisitTimeline} orderedProofMoments={orderedProofMoments} /></ReserviceLeadReport>}>
        <LawnLayoutSwitch
          data={data}
          mode={mode}
          layout={(
            <LawnLayoutBody
              data={data}
              slots={{
                ask: <FloatingAskWaves mode={mode} token={token} serviceLine={data.serviceLine} data={data} />,
                status: <LawnStatusCard data={data} mode={mode} layout compact />,
                blog: <BlogPostCard data={data} mode={mode} />,
                reservice: <ReserviceReportCard data={data} mode={mode} />,
                plan: <PlanSummaryCard data={data} mode={mode} />,
                upcoming: <UpcomingVisitsCard data={data} mode={mode} />,
                newSod: <LawnNewSodCard data={data} mode={mode} />,
                yourPart: <LawnYourPart data={data} mode={mode} token={token} />,
                recap: <RecapVideoCard recap={data.recap} token={token} />,
                recordedFindings: recordedFindingsList,
                visitSummary: { text: visitSummaryCopy(data, { skipPromotedBody: todaysResultCarriesSummary }), sections: reportSections, nextVisitLabel: nextSameServiceLabel },
                recommendations: <RecommendationsSection data={data} />,
                tracedMap: tracedMapMount,
                techNote: <TechNoteCard data={data} mode={mode} />,
                nearYou: <NearYouCard data={data} mode={mode} />,
                crossSell: <CrossSellCard data={data} token={token} mode={mode} />,
                review: <ReviewRequestCard data={data} token={token} mode={mode} placement="lawn-layout" />,
                referral: <ReferralCard data={data} token={token} mode={mode} />,
                highlights: <ServiceHighlightsSection moments={orderedProofMoments} />,
                markedPhotos: <MarkedPhotosSection data={data} mode={mode} />,
                productsKind: appliedProductsKind(data),
                products: <AppliedProductsSection data={data} mode={mode} />,
              }}
            />
          )}
        >
        <LawnStatusCard data={data} mode={mode} layout={false} />

        {/* The Waves blog post picked at completion, right under the status
            card and its weather call (owner 2026-10-22; live only). */}
        <BlogPostCard data={data} mode={mode} />

        {/* The lawn watering instruction (GATE_LAWN_WATERING_RULE) sits right
            under the visit status, ahead of everything else the customer
            reads; the lawn section below no longer repeats it. */}
        <LawnWateringBannerSlot isLawnReport={isLawnReport} data={data} mode={mode} />

        {/* The lawn lead is the report's above-the-fold
            summary, so it sits right under the status and watering banner, not
            down in the lawn section (which then drops its hero). */}
        {isLawnReport && data.reportV2?.lead && (
          <LawnPrintContext.Provider value={mode === 'pdf' || mode === 'static'}>
            <LawnLeadCard lead={data.reportV2.lead} snapshot={data.reportV2.snapshot || {}} style={{ marginTop: 16 }} />
          </LawnPrintContext.Provider>
        )}

        <LawnNewSodCard data={data} mode={mode} style={{ marginTop: 16 }} />

        <ReserviceReportCard data={data} mode={mode} />

        <PlanSummaryCard data={data} mode={mode} />

        <NearYouCard data={data} mode={mode} />

        {/* V2 + pest: a review ask up top, location-synced to the closest GBP
            (ReviewRequestCard picks the office review URL). Self-gates on
            eligibility / already-reviewed. Pest gets the top placement like
            lawn V2 (owner 2026-07-05), mosquito too (owner 2026-08-27); the
            bottom card below is suppressed for them to match. */}
        {reviewAskOnTop && <ReviewRequestCard data={data} token={token} mode={mode} placement="top" />}

        {/* Termite V2 owns the visit story (hero + station network) — the
            typed Today's Result card would restate it (same rationale as the
            pest V2 tile suppression, owner 2026-07-21). */}
        {!termiteV2Primary && !cockroachV2Primary && (
          <TodaysResultCard
            typedReport={data.typedReport}
            bodyOverride={data.summarySource === 'typed_narrative'
              && (data.pestReportV2 || data.mosquitoReportV2 || typedNarrativeOwnsSummary)
              ? cleanVisitSummary(data.summary)
              : null}
            reportSections={reportSections}
            nextVisitLabel={nextSameServiceLabel}
          />
        )}

        <SpecialtyReportLiveSlot data={data} mode={mode} />

        {/* Standalone concern acknowledgment for pest reports WITHOUT the V2
            dashboard (cockroach-family typed reports skip it by design) — the
            dashboard path renders the same card inside PestReportV2Section
            (codex P2 #3043). */}
        {data.customerConcernCard ? <PestCustomerConcern concern={data.customerConcernCard} /> : null}

        <RecapVideoCard recap={data.recap} token={token} />

        <ReentryReadinessCard context={dynamicContext.reentry} mode={mode} token={token} />

        {/* Visit Timeline sits directly under Re-entry on every layout (owner
            ask 2026-07-05): lawn/tree V2 already lead with it below; the
            standard layout renders it here instead of down in the coverage
            block. */}
        {!isV2LeadLayout && (
          <ServiceTimelineSection
            serviceType={visitTimelineServiceType}
            visitTimeline={normalizedVisitTimeline}
            workflowEvents={data.workflowEvents}
            customerInteraction={data.customerInteraction}
            visitTiming={data.visitTiming}
            timingSource={data}
            priorVisits={mergeTypedVisitHistory ? typedTimelineVisits.filter((v) => !v.isCurrent) : []}
          />
        )}

        {/* Tips from your tech — directly under the Visit Timeline (owner
            2026-09-01). The V2-lead layouts mount their own copy after the
            lawn timeline below; the two are exclusive on isV2LeadLayout so
            #tech-note never duplicates. Live only. */}
        {!isV2LeadLayout && <TechNoteCard data={data} mode={mode} />}

        {/* Your upcoming visits (owner-approved 2026-09-27,
            GATE_REPORT_UPCOMING_VISITS) — right beside the cross-sell offer,
            same interwoven placement. Live-only; renders nothing unless the
            payload carries upcomingVisitsCard. Renders nothing too when
            GATE_REPORT_PLAN_RESCHEDULE merged it into "Your plan". */}
        <UpcomingVisitsCard data={data} mode={mode} />

        {/* Cross-sell offer — INTERWOVEN placement (owner 2026-08-11: spaced
            through the report, not stacked at the bottom): after the visit
            story (hero / re-entry / timeline), before the findings detail.
            Live-only; renders nothing unless the payload carries crossSell. */}
        {<CrossSellCard data={data} token={token} mode={mode} />}

        {/* Pest Report V2 — protection-first dashboard, right under Re-entry so it
            leads the pest report. Surfaces the premium-experience intelligence
            (protection status, next step, bug files, receipt) + the seasonal
            forecast. Flag-gated: the payload only exists for pest visits with
            PEST_REPORT_V2 on, so this is a no-op everywhere else. The legacy
            pest-pressure chart + products + photos stay below as supporting detail. */}
        {data.pestReportV2 && (
          <div id="visit-summary">
            <PestReportV2Section
              data={data.pestReportV2}
              reportSections={reportSections}
              nextVisitLabel={nextSameServiceLabel}
              print={mode === 'pdf' || mode === 'static'}
              token={token}
              mode={mode}
              tracedMap={data.treatmentMap?.traced || null}
              /* Pressure trend rides INSIDE the hero (owner 2026-07-30:
                 "merge into one block") — the standalone card below is
                 suppressed whenever this slot is filled. */
              pressureTrendSlot={dynamicContext.pressureTrend && data.pestReportV2?.status ? (
                <PressureTrendCard
                  context={dynamicContext.pressureTrend}
                  neighborhood={dynamicContext.neighborhoodPressure}
                  mode={mode}
                  token={token}
                  embedded
                />
              ) : null}
            />
            {recordedFindingsList && (
              <section data-glass="card" className="sr-section">
                <h2>What we found</h2>
                {recordedFindingsList}
              </section>
            )}
          </div>
        )}

        {/* Mosquito Report V2 — yard-usability dashboard, same slot and same
            suppression rules as Pest V2. Mutually exclusive with pestReportV2
            (one service line per report), so the visit-summary anchor is never
            duplicated. */}
        {data.mosquitoReportV2 && (
          <div id="visit-summary">
            <MosquitoReportV2Section
              data={data.mosquitoReportV2}
              reportSections={reportSections}
              nextVisitLabel={nextSameServiceLabel}
              print={mode === 'pdf' || mode === 'static'}
              token={token}
              mode={mode}
              /* Pressure trend rides INSIDE the hero (owner 2026-08-27: one
                 block, pest-hero parity) — the standalone card below is
                 suppressed whenever this slot is filled. */
              pressureTrendSlot={dynamicContext.pressureTrend && data.mosquitoReportV2?.status ? (
                <PressureTrendCard
                  context={dynamicContext.pressureTrend}
                  neighborhood={dynamicContext.neighborhoodPressure}
                  mode={mode}
                  token={token}
                  embedded
                />
              ) : null}
            />
          </div>
        )}

        {/* Termite Report V2 — station-protection dashboard for bait/monitoring
            visits (flag-gated server-side; mounts purely on payload presence,
            same rule as pest/mosquito V2). Mutually exclusive with the other
            V2 payloads (one service line per report). */}
        {/* A companion dashboard (combined pest + termite) shares the page
            with the pest V2 block that owns #visit-summary — distinct anchor
            so the ids never collide (codex P3 #3600 r24). */}
        {data.termiteReportV2 && (
          <div id={termiteV2Companion ? 'termite-visit-summary' : 'visit-summary'}>
            <TermiteReportV2Section
              data={data.termiteReportV2}
              print={mode === 'pdf' || mode === 'static'}
              token={token}
              mode={mode}
              /* Station map rides INSIDE the dashboard (the standalone mount
                 below is suppressed for termite V2). Only a termite-program
                 map: a rodent primary with a termite companion renders the
                 RODENT pins (codex P1 #3600 r21). */
              stationMap={data.stationMap?.program === 'termite' ? data.stationMap : null}
              stationPins={Boolean(data.termiteStationPins)}
              /* Same-line next visit only — the builder scopes it; the
                 top-level nextAppointment may be ANY service line. */
              nextVisitLabel={termiteSectionsShown || nextVisitShownInPlanCard(data, mode, data.termiteReportV2.nextVisit) ? null : formatNextAppointmentLabel(data.termiteReportV2.nextVisit)}
              reportNextVisitLabel={termiteSectionsShown ? nextSameServiceLabel : null}
              narrative={dashboardNarrative(data, data.termiteReportV2)}
              reportSections={reportSections}
              /* Cross-visit trend from the activity gauge payload OF THE
                 REPORT ENTRY THAT OWNS THE DASHBOARD — the primary's gauge
                 for a primary dashboard, the bait companion's gauge for a
                 companion dashboard (a roach trend must never read as a
                 termite trend; codex P1 #3600 r14). The owning entry's
                 standalone ActivityCard is suppressed. */
              activityTrend={termiteV2Companion
                ? ((data.companionReports || []).find((c) => c?.type === 'termite_bait_station' && !c.internalOnly)?.activity || null)
                : (data.activity || null)}
              bondLines={(data.termiteBonds || [])
                .map((bond) => ({ serviceType: bond.serviceType || null, label: formatTermiteBondRenewalLabel(bond) }))
                .filter((entry) => entry.label)}
            />
          </div>
        )}

        {/* Cockroach Report V2 — one-time treatment-program dashboard
            (flag-gated server-side; mounts purely on payload presence). */}
        {data.cockroachReportV2 && (
          <div id="visit-summary">
            <CockroachReportV2Section
              data={data.cockroachReportV2}
              print={mode === 'pdf' || mode === 'static'}
              token={token}
              mode={mode}
              /* Same-line next visit only — the builder scopes it to the
                 next ROACH-FAMILY appointment (live view only). */
              nextVisitLabel={cockroachSectionsShown || nextVisitShownInPlanCard(data, mode, data.cockroachReportV2.nextVisit) ? null : formatNextAppointmentLabel(data.cockroachReportV2.nextVisit)}
              reportNextVisitLabel={cockroachSectionsShown ? nextSameServiceLabel : null}
              narrative={dashboardNarrative(data, data.cockroachReportV2)}
              reportSections={reportSections}
              /* the gauge trend describes the frozen select; when the status
                 was reconciled away from it the trend is stale (codex P2 #3613 r1) */
              activityTrend={data.cockroachReportV2.statusReconciled ? null : (data.activity || null)}
            />
          </div>
        )}

        {/* V2: Visit Timeline renders directly under Re-entry (lawn + tree_shrub). */}
        {isV2LeadLayout && (
          <>
            {/* marginTop keeps the 20px card rhythm — the V2 timeline card carries
                only a bottom margin, so without this it sat flush against the
                Re-enter card above (owner-flagged overlap 2026-07-09).
                Audit 2026-07-16 fixes: (a) the timeline always feeds through
                normalizeVisitTimeline — the raw server object bypassed the
                per-event-type config filters; (b) PrintContext rides this
                mount (the one V2 mount outside its Section wrapper), else PDF
                capture races the stagger-fade and prints faded/blank rows;
                (c) the anchor div only renders when the timeline will. */}
            {normalizedVisitTimeline.enabled && (normalizedVisitTimeline.events || []).length > 0 && (
              <div id="service-timeline" style={{ marginTop: 20 }}>
                <LawnPrintContext.Provider value={mode === 'pdf' || mode === 'static'}>
                  <LawnVisitTimeline timeline={normalizedVisitTimeline} />
                </LawnPrintContext.Provider>
              </div>
            )}
            <TechNoteCard data={data} mode={mode} />
          </>
        )}

        {/* Pest/Mosquito V2 own the summary slot (the dashboard above carries
            the id="visit-summary" anchor), so the legacy Visit Summary
            paragraph is suppressed for them to avoid showing the report twice.
            Bed bug's typed narrative owns the summary the same way (it renders
            as the Today's Result body above). The interactive quick-nav /
            Ask-Waves section that used to render into pdf/static documents was
            removed 2026-08-02 (dead chrome in a printed PDF — owner); live
            mode's ask surface is FloatingAskWaves. */}
        {/* Lawn callbacks whose narrative already renders in Today's Result
            drop the section when it would carry only the "Today's service is
            complete." dedup stub (owner 2026-08-30) — any real inner content
            (V2 dashboard, legacy assessment, mowing block) keeps it. */}
        {!data.pestReportV2 && !data.mosquitoReportV2 && !termiteV2Primary && !cockroachV2Primary && !typedNarrativeOwnsSummary
          && !(data.isCallback && data.reserviceGateOn && todaysResultCarriesSummary
            && data.serviceLine === 'lawn' && !data.reportV2 && !data.lawnAssessment && !data.mowingHeight && !routineFindings.length) && (
          <section data-glass="card" className="sr-section visit-summary-section" id="visit-summary">
            <h2>Visit Summary</h2>
            <ReportText
              text={visitSummaryCopy(data, { skipPromotedBody: todaysResultCarriesSummary })}
              sections={reportSections}
              nextVisitLabel={nextSameServiceLabel}
            />
            {recordedFindingsList}
            {/* Rodent refresh: the photo evidence the summary narrates renders
                WITH the summary (owner 2026-07-27) — the bottom Field photos
                gallery is skipped for these reports so the photos show once.
                The typed snapshot's consolidated photoSummary moves with the
                gallery (it only rendered in the legacy section — codex P2). */}
            {data.rodentReportRefresh && (data.photos || []).length > 0 && (
              <>
                {data.typedReport?.photoSummary && (
                  <p className="sr-ink" style={{ fontSize: 16, color: '#04395E', lineHeight: 1.5, margin: '16px 0 0' }}>
                    {data.typedReport.photoSummary}
                  </p>
                )}
                <div className="sr-grid-3" style={{ marginTop: 16 }}>
                  {data.photos.map((photo) => (
                    <div className="sr-cell" key={photo.id}>
                      {photo.url && <img src={photo.url} alt={photo.caption || 'Service photo'} style={{ width: '100%', borderRadius: 6, border: '0.5px solid #d4d4d4' }} />}
                      <div className="sr-cell-value">{photo.caption || photo.stateBadge || 'Documented during this visit'}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
            {/* Lawn Report V2 visual dashboard slots in here (right after Re-entry),
                REPLACING the legacy Lawn Intelligence card + mowing block it supersedes.
                Falls back to the legacy card when reportV2 is absent (flag off). */}
            {isLawnReport && (
              data.reportV2
                ? <LawnReportV2Section data={data.reportV2} print={mode === 'pdf' || mode === 'static'} />
                : <LawnAssessmentCard
                    assessment={data.lawnAssessment}
                    mode={mode}
                    token={token}
                    embedded
                  />
            )}
            {data.serviceLine === 'lawn' && data.mowingHeight && !data.reportV2 && (
              <LawnMowingHeight mowing={data.mowingHeight} />
            )}
            {/* Tree & Shrub Report V2 visual dashboard — the plant-health snapshot,
                five photo-diagnosis categories, plant groups, and insights. Flag-gated:
                the payload only exists for a tree_shrub visit with TREE_SHRUB_REPORT_V2
                on and a tech-confirmed assessment, so this is a no-op everywhere else. */}
            {data.serviceLine === 'tree_shrub' && data.reportV2 && (
              <TreeShrubReportV2Section data={data.reportV2} print={mode === 'pdf' || mode === 'static'} />
            )}
          </section>
        )}

        {/* Live-only photo lift for non-lawn reports (owner 2026-12-04): moves
            attached photos up beside Visit Summary / Findings so they render
            once near the top while leaving PDF/static and V2 galleries untouched. */}
        <LiveServicePhotosCard data={data} mode={mode} isLawnReport={isLawnReport} />

        {/* Live-only SWFL seasonal context & same-home past-visit continuity
            (owner 2026-12-04 "build core"): frozen at completion, omitted on
            PDF/static renders and absent on legacy reports. */}
        <ReportRelevanceSection relevance={data.reportRelevance} mode={mode} />

        {/* Technician recommendations (owner 2026-08-27): the completion
            form's recommendation lines finally reach the customer. Sourced
            from data.recommendations (protocol recommendations + findings
            recommendations, already banned-copy-screened upstream). Renders
            for every layout — V2 dashboards own the SUMMARY slot, not this. */}
        <RecommendationsSection data={data} />

        {/* V2 lead layout (lawn + tree_shrub WITH reportV2) leads with the factual
            record — products applied right after the assessment; the visit
            timeline already rendered up top under Re-entry. Legacy lawn and every
            other service line render products + timeline lower down, gated by
            !isV2LeadLayout — so this must gate on isV2LeadLayout (not just
            isLawnReport), otherwise a legacy lawn report renders both and the
            Products/Timeline sections (and their DOM ids) duplicate. */}
        {isV2LeadLayout && (
          <AppliedProductsSection data={data} mode={mode} />
        )}

        {/* Referral — second interwoven slot, after the treatment record.
            The two AppliedProductsSection mounts are mutually exclusive on
            isV2LeadLayout, so exactly one ReferralCard renders per report. */}
        {isV2LeadLayout && <ReferralCard data={data} token={token} mode={mode} />}

        {/* V2 lead layouts (lawn/tree-shrub reportV2) skip the lower coverage
            mount entirely, so a technician-traced map gets its own mount here —
            otherwise saved traces would silently vanish from these reports.
            Mutually exclusive with the !isV2LeadLayout mount below, so the
            #map id never duplicates. */}
        {tracedMapMount}

        {/* Pest V2 reports: the dashboard already tells the findings story —
            the tile card duplicated it ("What we found: German cockroaches")
            right below (owner 2026-07-21). Typed compliance reports (termite,
            WDO, rodent...) keep the card — those tiles ARE the record. */}
        {/* Termite V2 keeps the card for every typed field the dashboard
            does not render (activity signs, bait/station issues and actions,
            conducive conditions, the full recommendation list) — only the
            hero-owned counts/status tiles drop (codex P1 #3600 r1). */}
        {!data.pestReportV2 && (
          <TypedFindingsCard
            typedReport={(termiteV2Primary || cockroachV2Primary) && data.typedReport
              ? {
                ...data.typedReport,
                findings: (data.typedReport.findings || []).filter((f) => !(termiteV2Primary ? TERMITE_V2_DASHBOARD_FIELD_KEYS : COCKROACH_V2_DASHBOARD_FIELD_KEYS).has(f?.fieldKey)),
              }
              : data.typedReport}
          />
        )}

        {/* Seasonal-protocol card renders internal operating fields (production
            mode, carrier target, inventory deductions, compliance gate) that
            read as ops language on a customer surface. The V2 lawn report
            already tells the treatment story in customer terms, so suppress it
            there — same pattern as LawnProgramOverviewCard below. */}
        {!data.reportV2 && <LawnProtocolCard protocol={dynamicContext.lawnProtocol} mode={mode} />}

        {/* Standalone trend card: only for layouts that embed it nowhere
            else — the gauge card hosts it on recurring reports, and the pest
            / mosquito V2 heroes host it on dashboard reports (owner
            2026-07-30 / 2026-08-27). */}
        {dynamicContext.pressureTrend && !pressureGaugeVisible && !data.pestReportV2?.status && !data.mosquitoReportV2?.status && (
          <PressureTrendCard
            context={dynamicContext.pressureTrend}
            neighborhood={dynamicContext.neighborhoodPressure}
            mode={mode}
            token={token}
          />
        )}

        {/* Typed specialty reports render the activity gauge in this slot;
            recurring reports keep PestPressureCard (the server nulls
            pestPressure whenever activity is present, and vice versa).
            Only pass token in live mode so the interactive rating picker
            doesn't render into generated/cached PDFs (mode === 'pdf' /
            'static') where the controls would be non-functional anyway. */}
        {/* Pest/Mosquito V2 surface the pressure/activity reading in the dashboard
            hero, so the standalone meter is suppressed for them (no double report)
            — EXCEPT typed reports with a gauge (owner ruling 2026-07-14): they
            render the full ActivityCard (score history + knockdown progress chip)
            alongside the dashboard, and the server withholds `activity` from the
            hero on typed visits so the reading still shows exactly once. */}
        {/* Termite V2 renders the current reading in its hero/metrics AND
            carries the cross-visit trend line itself (activityTrend), so the
            standalone gauge would print the reading twice (codex P2 #3600 r5). */}
        {/* A reconciled cockroach reading (live evidence beside a "None
            observed" select) must not sit above a gauge that still shows the
            stale zero — the dashboard is the reading (local codex P1). */}
        {!termiteV2Primary && !(cockroachV2Primary && data.cockroachReportV2?.statusReconciled) && ((data.typedReport && data.activity) || (!data.pestReportV2 && !data.mosquitoReportV2)) && (data.activity
          ? <ActivityCard data={data.activity} />
          : (
            <PestPressureCard
              data={data.pestPressure}
              token={mode === 'live' ? token : null}
              trendSection={dynamicContext.pressureTrend && pressureGaugeVisible ? (
                <PressureTrendCard
                  context={dynamicContext.pressureTrend}
                  neighborhood={dynamicContext.neighborhoodPressure}
                  mode={mode}
                  token={token}
                  embedded
                />
              ) : null}
            />
          ))}

        {/* D2: cross-visit timeline right under the gauge — the same trend
            neighborhood. Server ships it only for typed trend programs with
            2+ visits, so this renders nothing everywhere else. Bed bug folds
            these rows into the Visit Timeline card instead (owner 2026-07-31)
            — suppressed here only when the merged rows actually rendered. */}
        {/* Termite V2: the current row restates the reconciled V2 headline
            (visit-backed pins may escalate a frozen "None observed"), so the
            history never disagrees with the hero (codex P2 #3600 r10). */}
        {!mergeTypedVisitHistory && <TypedVisitTimelineCard timeline={termiteReconciledTimeline || data.typedVisitTimeline} />}

        {/* Companion typed sections (combined services): primary content
            first, then one block per companion — heading, Today's Result,
            findings, and the activity gauge, all rendered from the
            companion's frozen snapshot. The server already filtered
            internal_only entries out of customer payloads; the
            companion-internal wrapper additionally excludes staff-only
            sections from PRINT (the print stylesheet hides the warning
            header, so a staff print must match the customer artifact). */}
        {(data.companionReports || []).map((companion) => {
          // Combined visit with a bait-station companion: the dashboard
          // above owns its result, reading, and hero-owned tiles — the
          // companion block keeps its header and the typed fields the
          // dashboard does not render (same filter as a primary bait visit).
          const ownedByDashboard = termiteV2Companion && companion.type === 'termite_bait_station' && !companion.internalOnly;
          return (
            <div
              key={companion.type}
              className={companion.internalOnly ? 'companion-internal' : undefined}
            >
              <CompanionSectionHeader companion={companion} />
              {!ownedByDashboard && (
                <TodaysResultCard
                  typedReport={companion}
                  sectionId={`companion-${companion.type}-todays-result`}
                  reportSections={reportSections}
                  nextVisitLabel={nextSameServiceLabel}
                />
              )}
              <TypedFindingsCard
                typedReport={ownedByDashboard
                  ? { ...companion, findings: (companion.findings || []).filter((f) => !TERMITE_V2_DASHBOARD_FIELD_KEYS.has(f?.fieldKey)) }
                  : companion}
                sectionId={`companion-${companion.type}-findings`}
              />
              {companion.activity && !ownedByDashboard && (
                <ActivityCard
                  data={companion.activity}
                  sectionId={`companion-${companion.type}-activity`}
                />
              )}
              <TypedVisitTimelineCard
                timeline={ownedByDashboard ? (reconcileTermiteTimeline(companion.visitTimeline) || companion.visitTimeline) : companion.visitTimeline}
                sectionId={`companion-${companion.type}-visit-timeline`}
              />
            </div>
          );
        })}

        {/* Treated-point marks on the tech's own photo (GATE_PHOTO_MARKS,
            dark — the server sends an empty list when off, so this renders
            nothing today). This is the LIVE mount only: `mode === 'pdf'`
            returns ServiceReportDocument before this tree ever renders, and
            that document draws its own marked-photo block. Both read their
            wording from components/report/markedPhotoCopy.js. */}
        <MarkedPhotosSection data={data} mode={mode} />

        {/* Bait station map (station-map-v1) — live web only; pdf/static have
            no satellite basemap to pin against (provider ToS). Rodent refresh
            draws trapping pins as animated snap traps. */}
        {/* Suppressed only when the termite dashboard actually OWNS the map
            (termite program) — a rodent primary with a termite companion
            keeps its rodent map here (codex P2 #3600 r27). */}
        {shouldShowStandaloneStationMap(data, mode) && (
          <StationMapCard
            stationMap={data.stationMap}
            trapPins={Boolean(data.rodentReportRefresh)}
            animate={Boolean(data.rodentReportRefresh)}
            stationPins={Boolean(data.termiteStationPins)}
          />
        )}

        {/* Lawn: program explainer drops below the factual record, just above
            Ask-Waves. Removed from the V2 report (the visit-specific dashboard
            covers what was done; the generic program explainer added noise). */}
        {data.serviceLine === 'lawn' && !data.reportV2 && (
          <LawnProgramOverviewCard context={data.lawnProgramOverview} />
        )}

        {/* Non-lead-layout lines keep Timeline + Coverage and Products here; lawn +
            tree_shrub V2 already rendered them up top. */}
        {!isV2LeadLayout && !hideCoverageCard && (
          <div id="map">
            <ServiceCoverageCard
              coverage={serviceCoverage}
              evidenceLevel={data.evidenceLevel}
              mapBackgroundUrl={mode === 'live' ? data.treatmentMap?.satellite?.live?.url : null}
              mapAttribution={mode === 'live' ? data.treatmentMap?.satellite?.attributionText : null}
              tracedMap={data.pestReportV2 ? null : (data.treatmentMap?.traced || null)}
              tracedVariant={tracedVariantFallback(data.treatmentMap?.traced, data.serviceLine)}
              live={mode === 'live'}
              applications={data.applications || []}
            />
          </div>
        )}

        {/* Bait cartridge / station checks are monitoring, not application
            (owner 2026-08-29) — the section filters them out on every line
            via the shared identity rule; a REAL termiticide recorded on a
            bait visit (foam, liquid — the panel still defaults it to
            station_check) keeps the section with its EPA facts and
            precautions (codex P1 #3600 r2). */}
        {!isV2LeadLayout && (
          <AppliedProductsSection
            data={data}
            mode={mode}
          />
        )}

        {/* Referral — standard-layout mount of the same interwoven slot (see
            the isV2LeadLayout mount above; mutually exclusive). */}
        {!isV2LeadLayout && <ReferralCard data={data} token={token} mode={mode} />}

        <ServiceHighlightsSection moments={orderedProofMoments} />

        {/* Legacy field photos render for PDF/static and legacy assessed lawn;
            live non-lawn reports lift them into LiveServicePhotosCard above. */}
        <BottomFieldPhotosCard data={data} mode={mode} isLawnReport={isLawnReport} />

        {/* V2 and pest show the review ask up top — don't also render the bottom one (dup CTA + dup events). */}
        {!reviewAskOnTop && <ReviewRequestCard data={data} token={token} mode={mode} placement="bottom" />}
        </LawnLayoutSwitch>
        </PestLeadSwitch>
        <ServiceReportFooter live={mode === 'live'}>
          Questions about today&apos;s service? Ask Waves in your portal or call (941) 297-5749.
          {/* Owner ask 2026-09-28: every report links to the public Products &
              Safety page. The footer renders on every report, so assessment-
              and inspection-only visits get it too. */}
          {' '}
          <a href={`${WAVES_PRODUCTS_SAFETY_URL}#safety-protocol`} target="_blank" rel="noopener noreferrer" style={{ color: '#04395E', fontWeight: 600 }}>
            See every product we use and our safety protocol
          </a>.
          {/* GATE_LAWN_REPORT_COPY_FIXES: the sentence and its booking link are the pest program's
              re-service wording; a lawn report (server sets lawnCopyFixes) prints neither. */}
          {(data.waveGuardTier || data.waveguardTier || data.plan?.isWaveGuard) && data.lawnCopyFixes !== true ? ' WaveGuard members receive free re-service when covered activity continues after the treatment window.' : ''}
          {/* Pair the sentence with a "book it" path. Server-gated boolean
              only (reserviceEligible) — the standing reservice_token must
              never ride this public, forwardable report payload, so the link
              goes to the AUTHENTICATED portal Schedule tab where the picker
              card renders behind login. Live view only — PDF/static/
              sms_preview keep the print pipeline byte-identical. */}
          {data.reserviceEligible && mode === 'live' && data.lawnCopyFixes !== true ? (
            <>
              {' '}
              <a href="/?tab=schedule" style={{ color: '#04395E', fontWeight: 600 }}>Book a free re-service in your portal</a>.
            </>
          ) : ''}
          {' '}This report is provided for your records.
          {/* Only claim tamper-evidence when at least one photo is displayed and
              every displayed photo is part of the chain. Lawn turf photos
              appended to the gallery are deliberately outside the service_photos
              hash chain, and a chain over only a hidden photo (e.g. the gauge
              shot filtered out of the display payload) must not over-claim. */}
          {data.photoChain?.valid === true && (data.photos || []).length > 0 && (data.photos || []).every((p) => p?.hashSha256) ? ' Photos hash-chained and tamper-evident.' : ''}
        </ServiceReportFooter>
      </CustomerColumn>
    </div>
  );
}

function ServiceReportFooter({ live, children }) {
  const Tag = live ? 'div' : 'footer';
  return <Tag className="sr-footer">{children}</Tag>;
}

function reportDataUrl(token, mode, pinnedAssessment) {
  return `${API_BASE}/reports/${token}/data?mode=${encodeURIComponent(mode)}`
    + (pinnedAssessment
      ? `&assessment=${encodeURIComponent(pinnedAssessment.id)}`
        + `&asig=${encodeURIComponent(pinnedAssessment.sig)}`
        + `&aexp=${encodeURIComponent(pinnedAssessment.exp)}`
        + (pinnedAssessment.plan ? `&plan=${encodeURIComponent(pinnedAssessment.plan)}` : '')
      : '');
}

// The report's satellite images are signed proxy links that expire (2 h). A
// page left open (or restored from the background) past this re-requests just
// the map fields, silently, instead of leaving a dead map behind.
const REPORT_MAP_STALE_MS = 90 * 60 * 1000;

// `previewServiceId` (admin route /admin/report-preview/:serviceId) renders the
// report for a visit that is NOT completed from the admin preview endpoint
// instead of a report token. Read-only: the page makes no token-keyed call.
function isJwtExpired(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return false;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const p = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')));
    return typeof p?.exp === 'number' && p.exp * 1000 <= Date.now() + 5000;
  } catch { return false; }
}

async function resolveReportAuthToken(preview) {
  let staffToken = null; let customerToken = null; let refreshToken = null;
  try {
    staffToken = localStorage.getItem('waves_admin_token');
    if (!preview) { customerToken = localStorage.getItem('waves_token'); refreshToken = localStorage.getItem('waves_refresh_token'); }
  } catch { return null; }
  if (staffToken && (preview || !isJwtExpired(staffToken))) return staffToken;
  if (!customerToken) return staffToken || null;
  if (!isJwtExpired(customerToken) || !refreshToken) return customerToken;
  try {
    const { default: api } = await import('../utils/api');
    if (!api.refreshPromise && (api.token !== customerToken || api.refreshToken !== refreshToken)) api.adoptTokens(customerToken, refreshToken);
    if (await api.attemptRefresh() === 'refreshed' && api.token) return api.token;
  } catch { /* degrade cleanly */ }
  return customerToken;
}

export default function ReportViewPage({ previewServiceId = null } = {}) {
  const { token: routeToken } = useParams();
  const isPreview = Boolean(previewServiceId);
  const token = isPreview ? PREVIEW_REPORT_TOKEN : routeToken;
  // The server's refusal for a visit that cannot be previewed (already
  // completed, cancelled, or signed out), shown instead of the generic 404.
  const [previewRefusal, setPreviewRefusal] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mode = useMemo(() => {
    if (typeof window === 'undefined') return 'live';
    const requestedMode = new URLSearchParams(window.location.search).get('mode');
    return ['pdf', 'static', 'sms_preview'].includes(requestedMode) ? requestedMode : 'live';
  }, []);
  // ?assessment=<id> pins which lawn assessment this render shows (#3168). The
  // PDF renderer opens this page with the pin, and the page's OWN fetch is what
  // actually builds the report — so the pin has to be forwarded here or it does
  // nothing at all. The server validates it against the assessments this token
  // already exposes and answers 409 for anything else.
  const pinnedAssessment = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const id = params.get('assessment');
    if (!id || !id.trim()) return null;
    // The signature travels with the id — the server refuses an unsigned pin,
    // since pinning narrows what the report says and only this server may ask
    // for that.
    return {
      id: id.trim(),
      sig: (params.get('asig') || '').trim(),
      exp: (params.get('aexp') || '').trim(),
      // Week-plan identity the render is pinned to (inside the signature).
      plan: (params.get('plan') || '').trim(),
    };
  }, []);

  // Liquid-glass theme — live view only, mounted at the PAGE level so the
  // scene is up from the very first paint (loading skeleton included), not
  // only after /data resolves — mounting it inside ServiceReportV1 made the
  // legacy warm theme flash for the whole fetch. PDF / static / sms_preview
  // renders never mount the scene, so the Playwright print pipeline and
  // cached artifacts stay byte-identical.
  const glassActive = mode === 'live';
  useGlassSurface(glassActive);

  const mapsLoadedAt = useRef(0);
  const mapsRefreshing = useRef(false);
  const mapErrorRefetched = useRef(false);
  // Identity of the report on screen: an in-flight map refresh for a report the
  // reader has since navigated away from must not touch the new one.
  // Every preview shares one placeholder token, so the previewed visit is part of the identity.
  const reportKey = `${token}|${previewServiceId || ''}|${mode}`;
  const dataUrlFor = useCallback(
    () => (isPreview
      ? `${API_BASE}/admin/report-preview/${encodeURIComponent(previewServiceId)}/data`
      : reportDataUrl(token, mode, pinnedAssessment)),
    [isPreview, previewServiceId, token, mode, pinnedAssessment],
  );
  const currentReportKey = useRef(reportKey);
  currentReportKey.current = reportKey;
  useEffect(() => {
    mapErrorRefetched.current = false; // one error-retry per report, not per SPA session
  }, [reportKey]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    const dataUrl = dataUrlFor();
    if (isPreview) staffViewTokens.add(token);
    setPreviewRefusal(null);
    // Staff browsers attach their portal JWT so internal-only shadow reports
    // (Phase 1b) render for review; the server ignores it for normal reports
    // and customers never have one. Same-origin localStorage only. Guarded:
    // sandboxed webviews can throw on localStorage access, and an unguarded
    // throw here stranded the page on the loading skeleton — degrade to an
    // unauthenticated fetch instead.
    resolveReportAuthToken(isPreview).then((authToken) => {
      if (cancelled) return Promise.resolve(null);
      return fetch(dataUrl, {
        cache: 'no-store',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
      });
    })
      .then((r) => {
        if (!r) return null;
        // Static sentinel, not r.json(): a 404/410 with an HTML body (proxy
        // error pages) made the parse reject into the retryable error state
        // when the truth is "this report does not exist".
        if (r.status === 404 || r.status === 410) {
          return r.json().catch(() => ({ error: 'not_found' }));
        }
        // Preview: say WHY there is nothing to preview (already completed, cancelled,
        // not an admin) rather than the retryable error or a plain not-found.
        if (isPreview && [401, 403, 409].includes(r.status)) {
          return r.json().catch(() => ({})).then((b) => {
            // This page sits outside AdminLayoutV2, so it handles the staff session itself: a
            // missing/expired/revoked JWT and the password-change / MFA gates go through the normal
            // staff sign-in (which brings the reader back here), not a dead-end refusal card.
            if (r.status === 401 || PREVIEW_SIGN_IN_CODES.has(b?.code)) {
              window.location.assign(adminLoginUrl(window.location));
              // Stay on the loading state while the browser leaves; no refusal card.
              return new Promise(() => {});
            }
            return {
              error: 'preview_refused',
              message: b?.error || 'This visit cannot be previewed.',
            };
          });
        }
        if (!r.ok) throw new Error(`temporary report failure: ${r.status}`);
        return r.json();
      })
      .then(async (d) => {
        // A SUPERSEDED effect decides nothing. staffViewTokens is a module
        // global that outlives this mount, so a cancelled response must not
        // touch it: an in-flight staff read can resolve AFTER the reader has
        // navigated away, lost the admin JWT, and reopened the same token,
        // and it would then re-add a suppression the current load just
        // cleared — the dropped-request bug below, arriving from behind.
        if (cancelled) return;
        await preloadReportChunks(d, isPreview ? 'live' : mode, { isPreview });
        if (cancelled) return;
        // Must register BEFORE setData: the view-event effect fires on first
        // render of the report, and a staff read may never post events.
        // Mirrors THIS response in both directions. The set used to be
        // append-only, so once staff opened a token, a later unauthenticated
        // load of the same token in the same SPA session (admin JWT cleared or
        // expired, no full reload — the module global outlives it) kept the
        // suppression: submitReportEvent then returned a fake success and the
        // customer saw "Request received" with no durable request row written.
        // Error sentinels (404/410) never carry the flag, so they decide
        // nothing either way.
        if (d && !d.error) {
          if (d.staffViewer || isPreview) staffViewTokens.add(token);
          else staffViewTokens.delete(token);
        }
        if (d?.error === 'preview_refused') setPreviewRefusal(d.message);
        mapsLoadedAt.current = Date.now();
        setData(d);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, mode, pinnedAssessment, loadAttempt, dataUrlFor, isPreview]);

  useEffect(() => {
    if (!data || data.error) return;
    applyReportDocumentMetadata(data);
  }, [data]);

  // Silent refresh of ONLY the map fields (fresh signed links); never touches
  // the loading state or any other part of the rendered report.
  const dataHasMaps = Boolean(data && !data.error
    && (data.treatmentMap?.satellite?.live?.url || data.stationMap?.image?.url));
  const refreshReportMaps = useCallback(() => {
    if (mode !== 'live' || mapsRefreshing.current) return;
    mapsRefreshing.current = true;
    const requestedFor = reportKey;
    let staffToken = null;
    try { staffToken = localStorage.getItem('waves_admin_token') || (isPreview ? null : localStorage.getItem('waves_token')); } catch { /* storage blocked */ }
    fetch(dataUrlFor(), {
      cache: 'no-store',
      headers: staffToken ? { Authorization: `Bearer ${staffToken}` } : undefined,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((fresh) => {
        if (!fresh || fresh.error || currentReportKey.current !== requestedFor) return;
        mapsLoadedAt.current = Date.now();
        setData((prev) => (prev && !prev.error ? {
          ...prev,
          treatmentMap: prev.treatmentMap
            ? { ...prev.treatmentMap, satellite: fresh.treatmentMap?.satellite ?? prev.treatmentMap.satellite }
            : prev.treatmentMap,
          stationMap: fresh.stationMap ?? prev.stationMap,
        } : prev));
      })
      .catch(() => {})
      .finally(() => { mapsRefreshing.current = false; });
  }, [reportKey, mode, dataUrlFor, isPreview]);
  useEffect(() => {
    if (mode !== 'live' || !dataHasMaps) return undefined;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - mapsLoadedAt.current > REPORT_MAP_STALE_MS) {
        refreshReportMaps();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [mode, dataHasMaps, refreshReportMaps]);
  // Once per page load: if the map image cannot load (an already-expired link,
  // e.g. a restored tab), fetch fresh links a single time.
  const mapProbeUrl = data?.treatmentMap?.satellite?.live?.url || data?.stationMap?.image?.url || null;
  useEffect(() => {
    if (mode !== 'live' || !mapProbeUrl || typeof Image === 'undefined') return undefined;
    let done = false;
    const probe = new Image();
    probe.onerror = () => {
      if (done || mapErrorRefetched.current) return;
      mapErrorRefetched.current = true; // a single retry per page load, never a loop
      refreshReportMaps();
    };
    probe.src = resolveApiAssetUrl(mapProbeUrl);
    return () => { done = true; probe.onerror = null; };
    // Only the URL identity matters: a refreshed URL re-probes exactly once.
  }, [mode, mapProbeUrl]);

  // The browser resolves the URL fragment against the loading skeleton —
  // anchor targets (e.g. #visit-recap from recap SMS links) don't exist
  // until /data resolves and the report tree commits, so re-run the scroll
  // here. Cards above the anchor keep settling after that first commit
  // (self-gating sections unmount, images load) and shift the target, so
  // re-anchor for a short window — stopping the moment the reader scrolls
  // or the window elapses. No-op when the hash is absent or the target
  // never renders (recap not ready), which leaves the reader at the top.
  useEffect(() => {
    if (!data || data.error) return undefined;
    const anchorId = window.location.hash.slice(1);
    if (!anchorId) return undefined;

    let readerTookOver = false;
    const markTakeover = () => { readerTookOver = true; };
    const inputEvents = ['wheel', 'touchstart', 'keydown', 'pointerdown'];
    inputEvents.forEach((e) => window.addEventListener(e, markTakeover, { passive: true }));

    const align = () => {
      const target = document.getElementById(anchorId);
      if (!target) return;
      // The WavesShell top bar is sticky — without a scroll margin the
      // card's top edge lands underneath it.
      const header = document.querySelector('[data-waves-shell-header]');
      const margin = (header?.offsetHeight || 64) + 12;
      target.style.scrollMarginTop = `${margin}px`;
      if (Math.abs(target.getBoundingClientRect().top - margin) > 4) {
        target.scrollIntoView({ block: 'start' });
      }
    };

    align();
    const interval = setInterval(() => {
      if (readerTookOver) { clearInterval(interval); return; }
      align();
    }, 250);
    const stop = setTimeout(() => clearInterval(interval), 2000);
    return () => {
      clearInterval(interval);
      clearTimeout(stop);
      inputEvents.forEach((e) => window.removeEventListener(e, markTakeover));
    };
  }, [data]);

  if (loading) return <LoadingState glass={glassActive} />;
  if (isPreview && previewRefusal) return (
    <>
      <PreviewBanner />
      <CustomerColumn>
        <PublicStateCard state="not-found" contact="none" title="No preview for this visit">{previewRefusal}</PublicStateCard>
      </CustomerColumn>
    </>
  );
  // Was a full-viewport centred grid, which pushed the shell footer below the
  // fold (G-02; DECISIONS 09-04 says page roots use flex:1 so the footer
  // follows the content). The shared column is what every other state uses.
  if (loadError) return (
    <CustomerColumn>
      <PublicLoadError resource="service report" onRetry={() => setLoadAttempt(a => a + 1)} />
    </CustomerColumn>
  );
  if (!data || data.error) return <NotFoundState />;
  if (isPreview) {
    return (
      <>
        <PreviewBanner />
        <ServiceReportV1 data={withoutRepeatedAppliedCard(data)} token={token} mode="live" />
      </>
    );
  }
  if (data.reportVersion === 'service_report_v1') {
    // The PDF artifact is the work-order document (owner 2026-08-03):
    // the renderer hits ?mode=pdf, so the download, the share sheet, and
    // the post-service email attachment all serve this capture. The glass
    // web report (live) and the unused static mode are unchanged.
    if (mode === 'pdf') return <ServiceReportDocument data={data} token={token} />;
    // GATE_LAWN_REPORT_STAGE1_FIXES: the web page leaves out an applied card that repeats Today's result (the PDF returns above).
    return <ServiceReportV1 data={withoutRepeatedAppliedCard(data)} token={token} mode={mode} />;
  }
  return <LegacyReport data={data} token={token} glass={glassActive} />;
}

// Route element for /admin/report-preview/:serviceId.
export function ReportPreviewPage() {
  const { serviceId } = useParams();
  return <ReportViewPage previewServiceId={serviceId} />;
}
