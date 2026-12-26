import { Fragment, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useId, createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import { useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { useAuth, tokenCustomerId, tokenContactKey } from '../hooks/useAuth';
import useLockBodyScroll from '../hooks/useLockBodyScroll';
import useModalFocus from '../hooks/useModalFocus';
import usePortalActivity from '../hooks/usePortalActivity';
import { usePageTitle } from '../hooks/useNoIndexMeta';
import api, { sameRequestSession, tokenSessionIdentity } from '../utils/api';
import { resolveApiAssetUrl } from '../utils/apiAssetUrl';
import usePortalRead, { PortalReadProvider, READ_TIMEOUT_MS, usePortalRefresh } from '../hooks/usePortalRead';
import { homeIdentityKey, readHomeReads } from '../lib/homeSnapshot';
import ProgressSliderCard from '../components/lawn/ProgressSliderCard';
import PropertySelectionRevalidator from '../components/portal/PropertySelectionRevalidator';
import { PortalRefreshArea, SavedPortalRead } from '../components/portal/PortalRefresh';
import { formatAddress } from '../utils/format-address';
import { propertyRelationshipChip } from '../lib/contact-roles';
import { fmtMoney } from '../lib/money';
import { COLORS as B, TIER, FONTS, BUTTON_BASE, CUSTOMER_SECTION_LABEL } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import NotificationBell from '../components/NotificationBell';
import { showCustomerAlert, showCustomerConfirm } from '../components/brand/CustomerDialogHost';
import { cardBrandLabel } from '../lib/cardBrand';
import { microdepositSavedPhrases } from '../lib/microdeposit';
import AutopayCard from '../components/billing/AutopayCard';
import { annualPrepayRenewalLine } from '../lib/annualPrepayRenewal';
import { AWAY_WATCH_COPY, awayWatchSummary } from '../lib/awayWatchCopy';
import SaveCardConsent from '../components/billing/SaveCardConsent';
import WalletCardSaveButton, { bindPaymentTabChange } from '../components/billing/WalletCardSaveButton';
import Icon from '../components/Icon';
import { StationMapCard, STATION_CARD_PROGRAM_META } from '../components/StationMapCard';
import CancelFlow from '../components/portal/CancelFlow';
import MovingEntry, { useMovingEntry } from '../components/portal/MovingEntry';
import WeeklyWateringPlanCard from '../components/portal/WeeklyWateringPlanCard';
import SprinklerTimerCard from '../components/portal/SprinklerTimerCard';
import MistingSystemCard from '../components/portal/MistingSystemCard';
import YardWrappedCard from '../components/portal/YardWrappedCard';
import PetNameAskCard from '../components/portal/PetNameAskCard';
import PortalMessages, { usePortalMessagesGate } from '../components/portal/PortalMessages';
import PestFrequencyChange, { usePestFrequency } from '../components/portal/PestFrequencyChange';
import CustomerSelect from '../components/portal/CustomerSelect';
import CancelledPlanPanel, { CancelledBanner } from '../components/portal/CancelledPlan';
import { PhotoIdSheet, usePhotoIdGate } from '../components/portal/PhotoId';
import YardMonthCard, { useYardMonth } from '../components/portal/YardMonthCard';
import { etDateString, formatETDateTime, formatETTime } from '../lib/timezone';
import { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } from '../constants/business';
import { getStripe } from '../lib/stripeLoader';
import {
  buildSetupIntentReturnUrl,
  clearReturnedSetupIntent,
  getReturnedSetupIntent,
  redirectToSetupIntentAction,
  setupIntentIncompleteMessage,
} from '../lib/stripeSetupActions';
import useIsMobile from '../hooks/useIsMobile';
import useAppNotifications from '../hooks/useAppNotifications';
import { isNativeApp, nativePlatform } from '../native/platform';
import { dismissVisibleDialog, minimizeOrExitAndroidApp, registerBackButtonHandler } from '../native/nativeBackButton';
import { APP_STORE_URL, PLAY_STORE_URL } from '../components/estimate/AppShowcaseCard';
import { canSaveNative, canShareNative, saveBlobNative, saveUrlNative, shareUrlNative } from '../native/nativeFile';
import { captureCameraPhoto } from '../native/camera';
import { maybeAskForAppRating } from '../native/appRating';
import ProfileEditCard from '../components/portal/ProfileEditCard';
import {
  isContactSession, isViewOnlyContact, canUseSavedCardWallet,
  canManageHolderAccount, applyContactPlanRestrictions, makeBlankServiceContact,
  buildServiceContactsSavePayload, contactSaveValidationError, contactSaveErrorMessage,
  resolveBillingWalletTiles, HolderOnlySection, BillingPaymentMethodsGate, useBillingWalletAccess, useContactFullAccessEditor,
  ContactAccessSlotControl, ContactFullAccessConsentBox,
} from '../components/portal/ContactAccessControls';
import EmailBounceBanner from '../components/portal/EmailBounceBanner';
import { useBiometricLock } from '../components/BiometricGate';
import AppAlertsInvite from '../components/portal/AppAlertsInvite';
import { VISIT_APP_CHANNEL_KEYS } from '../native/appAlerts';
import { useGlassSurface } from '../glass/glass-engine';
import VisitPrepPhotoSheet from '../components/visit-prep/VisitPrepPhotoSheet';
import VisitPrepGuidance from '../components/portal/VisitPrepGuidance';
import AppliedProductsCard from '../components/portal/AppliedProductsCard';
import ProgramGuideAction from '../components/portal/ProgramGuideAction';
import { PortalHeading } from '../components/portal/PortalHeading';
import useSheetViewport from '../hooks/useSheetViewport';
import { celsiusCapTip } from '../lib/celsiusCapCopy';
import { deriveIrrigationInchesPerWeek, describeRuntimeBasis, DAY_ALIASES, MAX_RUN_MINUTES, OWNER_HEAD_RATE_IN_PER_HR } from '@waves/irrigation-runtime';
import { scrollBehavior } from '../lib/scrollMotion';

// Bank rows arrive under BOTH aliases — the server guards handle 'ach'
// and 'us_bank_account' equally (Codex #2706 r6), and the portal UI must
// too or alias rows lose the pending/failed affordances.
// FOUR aliases, matching server/services/autopay-eligibility.js
// isBankMethodType ('bank' / 'bank_account' are the defensive aliases the
// server already treats as bank) — GH codex #3556 r3.
const isBankMethod = (t) => {
  const v = String(t || '').toLowerCase();
  return v === 'ach' || v === 'us_bank_account' || v === 'bank' || v === 'bank_account';
};

// Portal glass state, readable from any tab component. Warm #FAF8F3
// sub-panels turn whisper-white under glass (the report-glass idiom) so
// solid beige tiles never sit on top of translucent cards.
const PortalGlassContext = createContext(false);
const usePortalGlass = () => useContext(PortalGlassContext);
const GLASS_SUBTLE = 'rgba(255,255,255,0.55)';
const API_BASE = import.meta.env.VITE_API_URL || '/api';
function homeReportKey(visitId, report, propertyId) {
  if (!visitId || !report || report.reportWithheld || report.reportAvailable === false) return null;
  return JSON.stringify([propertyId, visitId, report.reportUrl, report.reportPdfUrl]);
}
const portalHomeReportUrl = (url) => {
  if (!url || !String(url).startsWith('/report/')) return url;
  const join = String(url).includes('?') ? '&' : '?';
  return `${url}${join}source=portal_home`;
};

// Authenticated fetch → blob download for Bearer-only report endpoints. A
// bare <a href> to these endpoints opens a raw 401 JSON page (no cookie
// auth) — same path DocumentsTab's handleDownload uses.
async function downloadAuthedPdf(url, fileName = 'Waves_Service_Report.pdf') {
  let abs = url;
  try { abs = new URL(url, window.location.origin).toString(); } catch { /* keep as-is */ }
  // api.fetchRaw, not raw fetch: it attaches the Bearer token and rotates the
  // refresh session on 401, so downloads still work after the 15-minute
  // access-token lifetime in an idle-open portal.
  const r = await api.fetchRaw(abs);
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const blob = await r.blob();
  // In the Capacitor shell the programmatic <a download> click below is a
  // silent no-op — hand the bytes to the OS share sheet instead (F-017).
  if (await saveBlobNative(blob, fileName)) return;
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
}

// Public (token-authenticated) PDF download — receipts. No Bearer needed, but
// the same two traps as downloadAuthedPdf apply: a root-relative path misses a
// configured VITE_API_URL origin, and in the Capacitor shell a programmatic
// <a download> click is a silent no-op, so hand the bytes to the OS instead.
// Absolute URL for a public receipt endpoint — the native share/save plugin
// fetches the URL itself, so it needs a real origin (and must honor a
// configured cross-origin VITE_API_URL, same splice as downloadPublicPdf).
function receiptApiUrl(path) {
  const spliced = path.startsWith('/api/') ? `${API_BASE}${path.slice(4)}` : path;
  try { return new URL(spliced, window.location.origin).toString(); } catch { return spliced; }
}

// Share a customer-facing link: native share sheet in the app, Web Share
// where the browser has it, clipboard otherwise. Cancelling the sheet is not
// an error.
async function shareLink(rawUrl, title) {
  // Report / receipt links arrive root-relative (`/report/:token`) — a
  // relative path is useless once it leaves this page (pre-push P1).
  let url = rawUrl;
  try { url = new URL(rawUrl, window.location.origin).toString(); } catch { /* keep as-is */ }
  try {
    if (isNativeApp() && canShareNative()) { await shareUrlNative(url, title); return; }
    if (typeof navigator !== 'undefined' && navigator.share) { await navigator.share({ title, url }); return; }
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(url);
    showCustomerAlert('Link copied.');
  } catch (err) {
    if (err?.name !== 'AbortError') showCustomerAlert('Could not share this link. Please try again.');
  }
}

async function downloadPublicPdf(path, fileName = 'Waves_Receipt.pdf') {
  // Server sends an app-absolute '/api/...' path; API_BASE already ends in
  // '/api' (default '/api', or a full cross-origin API URL), so splice.
  const abs = path.startsWith('/api/') ? `${API_BASE}${path.slice(4)}` : path;
  const r = await fetch(abs);
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const blob = await r.blob();
  if (await saveBlobNative(blob, fileName)) return;
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
}

// A save that fails with the phone offline says so, instead of "please try again"
// (which sends the customer tapping again on a dead connection). Used at the
// network-failure points of the save actions below, NOT inside showCustomerAlert,
// which also carries validation messages. navigator.onLine can read true on a bad
// signal, so the generic text stays the fallback.
const OFFLINE_SAVE_MESSAGE = "You're offline. Try again when you have signal.";
function whenOffline(message) {
  return typeof navigator !== 'undefined' && navigator.onLine === false ? OFFLINE_SAVE_MESSAGE : message;
}

// The visit .ics is a PUBLIC token endpoint (no Bearer needed), but it shares
// two traps with downloadAuthedPdf: a root-relative href misses a configured
// VITE_API_URL origin, and in the Capacitor shell a programmatic <a download>
// click is a silent no-op. Resolve against API_BASE and hand the bytes to the
// OS — share sheet on native, <a download> on web — so the .ics opens in the
// calendar app (codex #3249 r1).
async function downloadCalendarIcs(path, fileName = 'Waves_Visit.ics') {
  // Server sends the app-absolute '/api/...' path; API_BASE already ends in
  // '/api' (default '/api', or a full cross-origin API URL), so splice.
  const abs = path.startsWith('/api/') ? `${API_BASE}${path.slice(4)}` : path;
  const r = await fetch(abs);
  if (!r.ok) throw new Error(`Calendar download failed (${r.status})`);
  const blob = await r.blob();
  if (await saveBlobNative(blob, fileName)) return;
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(blobUrl);
}

// Authenticated fetch → PDF blob, with the JSON "not ready yet" body turned
// into a readable error. Shared by the Documents + Visits report flows.
async function fetchAuthedPdfBlob(url) {
  let abs = resolveApiAssetUrl(url);
  try { abs = new URL(abs, window.location.origin).toString(); } catch { /* keep as-is */ }
  // api.fetchRaw, not raw fetch — see downloadAuthedPdf above.
  const r = await api.fetchRaw(abs);
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const contentType = r.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const body = await r.json().catch(() => null);
    throw new Error(body?.message || body?.error || 'This document is not ready to download yet.');
  }
  return r.blob();
}

// In-app report preview state for the Capacitor shell (rendered by
// DocumentPreviewOverlay). Page previews iframe a report route directly;
// PDF previews fetch Bearer-only endpoints into a blob URL first. The doc
// passed in needs { id, title, fileName?, pdfUrl? } — pdfUrl drives the
// overlay's Save-to-share-sheet button.
function useReportPreview(onError, reportKey) {
  const [preview, setPreview] = useState(null); // { doc, src, blob?, blobUrl?, loading? }
  // The blob URL this hook owns lives in a ref too, so an unmount (a tab or
  // property switch that never calls closePreview) still releases it, and a
  // fetch that settles after unmount or after the preview closed creates none.
  const previewRef = useRef(null);
  previewRef.current = preview;
  const ownedBlobUrl = useRef(null);
  const unmountedRef = useRef(false);
  const releaseBlob = useCallback(() => {
    if (ownedBlobUrl.current) URL.revokeObjectURL(ownedBlobUrl.current);
    ownedBlobUrl.current = null;
  }, []);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      releaseBlob();
    };
  }, [releaseBlob]);

  const closePreview = useCallback(() => {
    releaseBlob();
    previewRef.current = null;
    setPreview(p => {
      if (p?.blobUrl) URL.revokeObjectURL(p.blobUrl);
      return null;
    });
  }, [releaseBlob]);

  // reportKey is a key, or a function of the previewed doc (a list of visits
  // binds each preview to its own row). A null key means the report was
  // withdrawn: the preview closes and its blob is revoked.
  const keyOf = (doc) => (typeof reportKey === 'function' ? reportKey(doc) : reportKey);
  const currentKey = preview ? keyOf(preview.doc) : undefined;
  const withdrawn = Boolean(preview && (currentKey === null || preview.reportKey !== currentKey));
  useEffect(() => {
    if (withdrawn) closePreview();
  }, [withdrawn, closePreview]);

  const openPagePreview = (doc, src) => setPreview({ doc, src, reportKey: keyOf(doc) });

  const openPdfPreview = (doc, url) => {
    const openedKey = keyOf(doc);
    // Set the ref now: the fetch can settle before React commits the render.
    previewRef.current = { doc, src: null, loading: true, reportKey: openedKey };
    setPreview(previewRef.current);
    fetchAuthedPdfBlob(url)
      .then(blob => {
        // Discard a late result: unmounted, closed, or replaced by another doc.
        if (unmountedRef.current || previewRef.current?.doc !== doc) return;
        releaseBlob();
        const blobUrl = URL.createObjectURL(blob);
        ownedBlobUrl.current = blobUrl;
        setPreview(p => {
          if (!p || p.doc !== doc) { URL.revokeObjectURL(blobUrl); return p; }
          return { doc, src: blobUrl, blob, blobUrl, reportKey: openedKey };
        });
      })
      .catch(err => {
        console.error(err);
        setPreview(p => (p?.doc === doc ? null : p));
        onError?.(err);
      });
  };

  return { preview: withdrawn ? null : preview, openPagePreview, openPdfPreview, closePreview };
}

// The arrival window quoted to customers is ALWAYS window_start + 2 hours
// (owner directive — see server/utils/sms-time-format.js). window_end is the
// internal job-duration block and must never render on customer surfaces.
// Accepts an "HH:MM[:SS]" time string or an ISO datetime; returns the same
// shape shifted +120 minutes, or null when the start is unparseable.
const arrivalWindowEnd = (windowStart) => {
  if (!windowStart) return null;
  const raw = String(windowStart);
  const m = /^(\d{1,2}):(\d{2})/.exec(raw);
  if (m) {
    const mins = ((Number(m[1]) * 60) + Number(m[2]) + 120) % 1440;
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 120 * 60000).toISOString();
};

// True while the visit's quoted arrival window has not closed — mirrors
// services/appointment-ics-eligibility on the server, so a long-open tab
// stops offering a calendar file the route will refuse.
// The deadline is SERVER-OWNED (schedule payload's calendarExpiresAt, from
// services/appointment-ics-eligibility). The client parses no dates and holds
// no copy of the arrival-window constant, so it can't drift from the endpoint
// that serves the file (codex #3249 r6 P1).
const calendarLinkEndsAt = (svc) => {
  if (!svc?.calendarExpiresAt) return null;
  const endsAt = new Date(svc.calendarExpiresAt);
  return Number.isNaN(endsAt.getTime()) ? null : endsAt;
};

const calendarLinkStillLive = (svc) => {
  const endsAt = calendarLinkEndsAt(svc);
  return !!endsAt && endsAt.getTime() >= Date.now();
};


const PORTAL_ALLOWED_TABS = ['dashboard', 'plan', 'visits', 'billing', 'refer', 'documents', 'property', 'messages'];

const PORTAL_SPA_ROUTE_RE = /^\/(?:reschedule|reservice|pay|report|track|receipt|contract|moving)\//;

function resolveSameOriginSpaPath(href) {
  if (!href || typeof href !== 'string' || /^(?:tel:|sms:|mailto:)/i.test(href)) return null;
  try {
    const u = new URL(href, window.location.origin);
    if (u.origin !== window.location.origin || !PORTAL_SPA_ROUTE_RE.test(u.pathname)) return null;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

function PortalSpaLinkInner({ href, onClick, ...props }) {
  const navigate = useNavigate();
  const spaPath = resolveSameOriginSpaPath(href);
  const handleClick = (e) => {
    onClick?.(e);
    if (e.defaultPrevented || !spaPath || props.target === '_blank') return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(spaPath);
  };
  return <a href={href} onClick={handleClick} {...props} />;
}

function PortalSpaLink(props) {
  return useInRouterContext() ? <PortalSpaLinkInner {...props} /> : <a {...props} />;
}

function BiometricGuardedPortal({ locked, children }) {
  if (locked || typeof document === 'undefined') return null;
  return createPortal(children, document.body);
}

function shouldMountOneTapCard(open, step, mustCollectCard, biometricLocked) {
  return Boolean(open && step === 'confirm' && mustCollectCard && !biometricLocked);
}

function useBiometricOverlayLocks(open, onClose) {
  const locked = useBiometricLock();
  const active = open && !locked;
  useLockBodyScroll(active);
  const dialogRef = useModalFocus(active, onClose);
  return { locked, dialogRef };
}

function useRegisterPortalRefresh(refreshFn) {
  const portal = usePortalRefresh();
  const register = portal?.enabled ? portal.register : null;
  const fnRef = useRef(refreshFn);
  fnRef.current = refreshFn;
  useEffect(() => {
    if (typeof register !== 'function') return undefined;
    return register(() => fnRef.current?.());
  }, [register]);
}

const DASHBOARD_BILLING_LABELS = { per_application: 'Per application', per_visit: 'Per visit', one_time: 'Per visit' };

function resolveReadyDashboardBillingTile(billingMode, monthlyRate, tierDiscountSub) {
  if (billingMode == null && !(Number(monthlyRate) > 0)) {
    return { label: 'Plan billing', value: 'Per application', sub: tierDiscountSub };
  }
  return { label: 'Monthly rate', value: monthlyRate ? fmtMoney(monthlyRate) : '—', sub: tierDiscountSub };
}

function resolveDashboardBillingTile({ annualPrepay, annualPrepayLine, billingMode, resolvedNonMonthly, billingModeStatus, monthlyRate, tierDiscountSub }) {
  if (annualPrepay) {
    return { label: 'Billing', value: annualPrepay.status === 'payment_pending' ? 'Pending' : 'Prepaid', sub: annualPrepayLine || tierDiscountSub };
  }
  const modeValue = DASHBOARD_BILLING_LABELS[billingMode] || (!billingMode && resolvedNonMonthly ? 'Per visit' : null);
  if (modeValue) return { label: 'Billing', value: modeValue, sub: tierDiscountSub };
  if (billingModeStatus !== 'ready') {
    const isErr = billingModeStatus === 'error';
    return { label: 'Billing', value: billingModeStatus === 'loading' ? '...' : '—', sub: isErr ? 'Unavailable right now' : tierDiscountSub };
  }
  return resolveReadyDashboardBillingTile(billingMode, monthlyRate, tierDiscountSub);
}

function resolveBillingPlanTile({ billingMode, perApplicationBilling, annualPrepayBilling, perVisitBilling, monthlyRate, money, activeTierName, tierName, customerTier }) {
  const sub = activeTierName ? `WaveGuard ${tierName}` : (membershipTierKey(customerTier) === 'commercial' ? 'Commercial service plan' : 'No active plan');
  const inferredPerApp = billingMode == null && !annualPrepayBilling && !perVisitBilling && !(Number(monthlyRate) > 0);
  if (perApplicationBilling || inferredPerApp) return { label: 'Plan billing', value: 'Per application', sub };
  if (annualPrepayBilling) return { label: 'Plan billing', value: 'Prepaid', sub };
  if (perVisitBilling) return { label: 'Plan billing', value: 'Per visit', sub };
  return { label: 'Monthly plan', value: money(monthlyRate), sub };
}

function openExternalVerifyUrl(url) {
  if (!url || isNativeApp()) return false;
  return Boolean(window.open(url, '_blank', 'noopener,noreferrer'));
}

function PendingBankVerifyAction({ card, verifyUrl, onResume }) {
  if (!isBankMethod(card.methodType) || card.achStatus !== 'pending_verification') return null;
  const phrases = microdepositSavedPhrases(null);
  return (
    <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginTop: 2 }}>
      Verification pending — watch for {phrases.deposits} from Stripe.{' '}
      {verifyUrl ? (
        <a
          href={verifyUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: B.glassNavy, fontWeight: 700, textDecoration: 'underline', display: 'inline-block', padding: '4px 0' }}
        >
          Open bank verification
        </a>
      ) : (
        <button
          data-glass-accent=""
          type="button"
          onClick={() => onResume(card.id)}
          style={{ background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', fontSize: 14, fontWeight: 700, color: B.glassNavy, textDecoration: 'underline' }}
        >
          {phrases.actionLabel}
        </button>
      )}
    </div>
  );
}

function resolvePlanBillingSummary({ activeTierName, annualPrepay, annualPrepayLabel, annualPrepayLine, billingMode, resolvedNonMonthly, monthlyRate }) {
  if (!activeTierName) return { label: 'No active plan', value: '—', sub: 'No WaveGuard plan on file' };
  if (annualPrepay) {
    return { label: annualPrepayLabel || 'Active plan', value: annualPrepay.status === 'payment_pending' ? 'Pending' : 'Prepaid', sub: annualPrepayLine };
  }
  if (billingMode === 'per_application') return { label: 'Active plan', value: 'Per application', sub: 'Charged per application' };
  const perVisit = billingMode === 'per_visit' || billingMode === 'one_time' || (billingMode === null && resolvedNonMonthly);
  if (perVisit) return { label: 'Active plan', value: 'Per visit', sub: 'Billed per completed visit' };
  return { label: 'Active plan', value: formatPortalMoney(monthlyRate), sub: 'per month' };
}

function useTrackerPolling(trackerPhase, fetchTracker) {
  const biometricLocked = useBiometricLock();
  useEffect(() => {
    if (biometricLocked || (trackerPhase !== 'none' && trackerPhase >= 7)) return undefined;
    const tick = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchTracker();
    };
    const interval = setInterval(tick, trackerPhase === 'none' ? 60000 : 15000);
    return () => clearInterval(interval);
  }, [trackerPhase, fetchTracker, biometricLocked]);
}

function useTrackerContext(hasTracker, profileFactsApply) {
  const [weather, setWeather] = useState(null);
  const [propertyPrefs, setPropertyPrefs] = useState(null);
  useEffect(() => {
    if (!hasTracker) return undefined;
    let stale = false;
    api.getWeather().then((d) => { if (!stale) setWeather(d); }).catch(() => {});
    return () => { stale = true; };
  }, [hasTracker]);
  useEffect(() => {
    if (!hasTracker || !profileFactsApply) { setPropertyPrefs(null); return undefined; }
    let stale = false;
    api.getPropertyPreferences().then((d) => { if (!stale) setPropertyPrefs(d.preferences); }).catch(() => {});
    return () => { stale = true; };
  }, [hasTracker, profileFactsApply]);
  return { weather, propertyPrefs };
}

function copyAndOpenShareUrl(url, shareLink, flash) {
  window.location.href = url;
  if (!navigator.clipboard?.writeText) {
    flash('Text message opened.');
    return;
  }
  navigator.clipboard.writeText(shareLink)
    .then(() => flash('Text message opened. Referral link copied as a backup.'))
    .catch(() => flash('Text message opened.'));
}

function documentDate(docOrDate) {
  const isDoc = docOrDate && typeof docOrDate === 'object';
  const raw = isDoc ? (docOrDate.serviceDate || docOrDate.createdAt) : docOrDate;
  if (!raw) return new Date(NaN);
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? parseDate(raw) : new Date(raw);
}

function formatDocumentRelativeTime(docOrDate) {
  const d = documentDate(docOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24));
  if (diff < 0) return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 30) return `${diff} days ago`;
  if (diff < 365) return `${Math.floor(diff / 30)} months ago`;
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

function useCancellableTimer(active) {
  const ref = useRef(null);
  const clear = useCallback(() => {
    if (ref.current != null) { clearTimeout(ref.current); ref.current = null; }
  }, []);
  useEffect(() => {
    if (!active) clear();
    return clear;
  }, [active, clear]);
  return useCallback((fn, ms) => {
    clear();
    ref.current = setTimeout(() => { ref.current = null; fn(); }, ms);
  }, [clear]);
}

function useOverlayLastService(open, currentEntry, savedScope, selectionNamed) {
  const [state, setState] = useState({ status: 'loading', service: null });
  const scopeRef = useRef({ currentEntry, savedScope, selectionNamed });
  scopeRef.current = { currentEntry, savedScope, selectionNamed };
  useEffect(() => {
    if (!open) return undefined;
    let stale = false;
    setState({ status: 'loading', service: null });
    api.getServices({ limit: 1, propertyScoped: 1 })
      .then((d) => {
        if (stale) return;
        const { currentEntry: entry, savedScope: saved, selectionNamed: named } = scopeRef.current;
        const matched = d?.services?.length && !scopeEchoMismatch(d.propertyScope, entry, saved, named) ? d.services[0] : null;
        setState({ status: 'ready', service: matched });
      })
      .catch(() => { if (!stale) setState({ status: 'error', service: null }); });
    return () => { stale = true; };
  }, [open]);
  return state;
}

function formatLastServiceLabel(lastServiceState) {
  if (lastServiceState.service) return fmtDate(lastServiceState.service.date, { month: 'short', day: 'numeric' });
  if (lastServiceState.status === 'loading') return 'Checking...';
  if (lastServiceState.status === 'error') return 'Unavailable';
  return 'No visits yet';
}

function isClosedHolderHistory(customer, activePropertyId, selectedProperty) {
  if (selectedProperty?.closed !== true) return false;
  if (selectedProperty.key != null || selectedProperty.propertyId != null) return false;
  return String(selectedProperty.customerId || '') === String(customer?.id || '')
    && String(activePropertyId || '') === String(customer?.id || '');
}

function resolveVisitsHistoryScope(customer, properties, activePropertyId, selectedProperty, showAllProperties) {
  const entry = properties.find((p) => p.id === activePropertyId);
  const historyPropertyId = selectedProperty?.propertyId || entry?.propertyId;
  const holderCanRead = customer?.actor?.kind !== 'contact' && !customer?.cancelled;
  const closedHolderHistory = holderCanRead && isClosedHolderHistory(customer, activePropertyId, selectedProperty);
  const canFilterHistory = Boolean(historyPropertyId && holderCanRead);
  const historyProperty = closedHolderHistory ? 'all' : (canFilterHistory ? (showAllProperties ? 'all' : historyPropertyId) : null);
  return { entry, historyPropertyId, closedHolderHistory, canFilterHistory, historyProperty };
}

function planCalendarDate(date) {
  const d = parseDate(date);
  if (isNaN(d)) return 'Date pending';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function planClockLabel(value) {
  if (!value) return '';
  const raw = String(value);
  const timeMatch = raw.match(/^(\d{1,2}):(\d{2})/);
  if (timeMatch) {
    const d = new Date();
    d.setHours(Number(timeMatch[1]), Number(timeMatch[2]), 0, 0);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  const d = new Date(raw);
  if (isNaN(d)) return '';
  return d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
}

function planCalendarTime(event = {}) {
  const startRaw = event.windowStart || event.window_start;
  const windowStart = planClockLabel(startRaw);
  const windowEnd = planClockLabel(arrivalWindowEnd(startRaw));
  if (windowStart && windowEnd) return `${windowStart} - ${windowEnd}`;
  if (windowStart) return windowStart;
  if (event.day_only && event.arrival_note) return event.arrival_note;
  const checkIn = planClockLabel(event.checkInTime || event.check_in_time);
  const checkOut = planClockLabel(event.checkOutTime || event.check_out_time);
  if (checkIn && checkOut) return `${checkIn} - ${checkOut}`;
  return checkIn || (event.source === 'completed' ? 'Completed visit' : 'Scheduling soon');
}

function openCompletedVisitReport(s, { reportTitle, fileName, openPagePreview, openPdfPreview, savePdf }) {
  const authedUrl = api.getServiceReportUrl(s.id);
  const pdfPath = s.isProjectCompletion ? null : s.reportPdfUrl;
  if (isNativeApp()) {
    if (s.reportUrl) { openPagePreview({ id: s.id, title: reportTitle, fileName, pdfUrl: pdfPath }, s.reportUrl); return; }
    if (nativePlatform() !== 'android') { openPdfPreview({ id: s.id, title: reportTitle, fileName, pdfUrl: authedUrl }, authedUrl); return; }
  }
  if (s.reportUrl) { window.open(s.reportUrl, '_blank', 'noopener'); return; }
  savePdf();
}

function CompletedVisitReportPanel({ s, reportPanelId, compact, subtle, detailCard, sectionTitle, muted, openPagePreview, openPdfPreview }) {
  const reportTitle = `Visit Report — ${s.type}`;
  const fileName = `Service_Report_${s.date}.pdf`;
  const canDownload = s.isProjectCompletion ? Boolean(s.reportUrl) : s.reportAvailable !== false;
  const canShare = Boolean(s.reportUrl);
  const savePdf = () => {
    downloadAuthedPdf(api.getServiceReportUrl(s.id), fileName).catch(() => {
      showCustomerAlert('Could not download this report. Please try again.');
    });
  };
  const viewReport = () => openCompletedVisitReport(s, { reportTitle, fileName, openPagePreview, openPdfPreview, savePdf });
  const opensReport = Boolean(s.reportUrl) || (isNativeApp() && nativePlatform() !== 'android');
  const showPdfButton = canDownload && !s.isProjectCompletion && !isNativeApp() && Boolean(s.reportUrl);
  const actionStyle = { ...PORTAL_SECONDARY_ACTION, minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, position: 'relative' };
  const btnCount = [canShare, canDownload, showPdfButton].filter(Boolean).length;
  return (
    <div id={reportPanelId} style={{ borderTop: '1px solid #E7E2D7', padding: compact ? 14 : 18, background: subtle }}>
      <div style={{ ...detailCard, padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: 16 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="document" size={14} strokeWidth={2} />Service Report</div>
          <div style={{ marginTop: 6, fontSize: 18, fontWeight: 700, color: B.glassNavy }}>{s.type}</div>
          <div style={{ marginTop: 4, fontSize: 14, color: muted }}>
            {parseDate(s.date).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          </div>
          {s.notes && <div style={{ marginTop: 10, fontSize: 15, color: B.glassNavy, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{s.notes}</div>}
        </div>
        {btnCount > 0 && (
          <div style={{ padding: 14, borderTop: '1px solid #E7E2D7', display: 'grid', gridTemplateColumns: `repeat(${btnCount}, minmax(0, 1fr))`, gap: 10 }}>
            {canShare && (
              <button type="button" data-glass-accent="" onClick={() => shareLink(s.reportUrl, reportTitle)} style={actionStyle}>
                <Icon name="share" size={16} strokeWidth={2} /> Share
              </button>
            )}
            {canDownload && (
              <button type="button" data-glass-accent="" onClick={viewReport} style={actionStyle}>
                <Icon name="document" size={16} strokeWidth={2} /> {opensReport ? 'View report' : 'Download'}
              </button>
            )}
            {showPdfButton && (
              <button type="button" data-glass-accent="" onClick={savePdf} style={actionStyle}>
                <Icon name="download" size={16} strokeWidth={2} /> Download
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// Normalize date strings from API — handles both "2026-04-02" and "2026-04-02T00:00:00.000Z"
function parseDate(d) {
  if (!d) return new Date(NaN);
  const str = typeof d === 'string' ? d.split('T')[0] : etDateString(new Date(d));
  return new Date(str + 'T12:00:00');
}

function utcDayFromDateKey(key) {
  const [y, m, d] = String(key || '').split('-').map(Number);
  if (!y || !m || !d) return NaN;
  return Date.UTC(y, m - 1, d);
}

// Signed ET-calendar-day difference from today (negative = past), null when
// the input doesn't yield a valid date key.
function etDayDiff(d) {
  const targetKey = typeof d === 'string' ? d.split('T')[0] : etDateString(new Date(d));
  const targetDay = utcDayFromDateKey(targetKey);
  const todayDay = utcDayFromDateKey(etDateString());
  if (!Number.isFinite(targetDay) || !Number.isFinite(todayDay)) return null;
  return Math.round((targetDay - todayDay) / 86400000);
}

function daysUntilEtDate(d) {
  const diff = etDayDiff(d);
  return diff == null ? null : Math.max(0, diff);
}

function fmtDate(d, opts) {
  const dt = parseDate(d);
  return isNaN(dt) ? '—' : dt.toLocaleDateString('en-US', { timeZone: 'America/New_York', ...opts });
}

// "September 25, 2027" — the long date the Billing copy quotes.
function fmtLongDate(d) {
  return fmtDate(d, { month: 'long', day: 'numeric', year: 'numeric' });
}

function formatPortalMoney(n, digits = 2) {
  return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function annualPrepayStatusLabel(term) {
  if (!term) return null;
  if (term.status === 'payment_pending') return 'Prepay pending';
  if (term.status === 'renewal_pending') return 'Renewal pending';
  return 'Annual prepay';
}

// Codex #4940 r7: a termite annual term still awaiting its station
// installation (/me annualPrepay.awaitsInstallation) has only a PROVISIONAL
// term_end — never quote it; coverage runs 12 months from the installation.
const FROM_INSTALLATION = '12 months from your station installation';

function annualPrepayTermLine(term) {
  if (!term) return null;
  const pending = term.status === 'payment_pending';
  if (term.awaitsInstallation === true) return pending ? `Invoice pending · ${FROM_INSTALLATION}` : `Paid — ${FROM_INSTALLATION}`;
  const termEnd = term.termEnd ? fmtDate(term.termEnd, { month: 'short', day: 'numeric', year: 'numeric' }) : null;
  if (pending) {
    return termEnd ? `Invoice pending · term ends ${termEnd}` : 'Invoice pending';
  }
  return termEnd ? `Paid through ${termEnd}` : 'Prepaid account';
}

// =========================================================================
// SECTION HEADING HELPER
// =========================================================================
function SectionHeading({ children }) {
  return <div style={{ fontSize: 24, fontWeight: 500, color: ESTIMATE_TEXT, letterSpacing: 0, lineHeight: 1.15 }}>{children}</div>;
}

const ESTIMATE_BG = CUSTOMER_SURFACE.page;
const ESTIMATE_BORDER = CUSTOMER_SURFACE.border;
const ESTIMATE_BORDER_STRONG = CUSTOMER_SURFACE.borderStrong;
const ESTIMATE_TEXT = CUSTOMER_SURFACE.text;
const ESTIMATE_BODY = CUSTOMER_SURFACE.body;
const ESTIMATE_MUTED = CUSTOMER_SURFACE.muted;
const ESTIMATE_SOFT = CUSTOMER_SURFACE.soft;
const ESTIMATE_SOFT_BORDER = CUSTOMER_SURFACE.softBorder;

// WebKit before 15.4 (inside Capacitor's iOS 14 deployment floor) has no
// dvh unit — an inline declaration using it is DISCARDED, not fallen back
// from, scroll-locking sheets out of reach. Detect once; vh is the degraded
// but safe budget on old engines.
const DVH = (typeof CSS !== 'undefined' && CSS.supports && CSS.supports('height', '100dvh')) ? 'dvh' : 'vh';

const PORTAL_SHELL = {
  page: ESTIMATE_BG,
  surface: '#FFFFFF',
  border: ESTIMATE_BORDER,
  borderStrong: ESTIMATE_BORDER_STRONG,
  muted: ESTIMATE_MUTED,
  text: ESTIMATE_TEXT,
  body: ESTIMATE_BODY,
  soft: ESTIMATE_SOFT,
  softBorder: ESTIMATE_SOFT_BORDER,
  successBg: CUSTOMER_SURFACE.successBg,
  successBorder: CUSTOMER_SURFACE.successBorder,
  successText: CUSTOMER_SURFACE.successText,
  shadow: '0 18px 45px rgba(4,57,94,0.10)',
  shadowSoft: 'none',
};

const PORTAL_BUTTON_BASE = {
  ...BUTTON_BASE,
  letterSpacing: 0,
};

function ShellIconTile({ icon, active = false, tone = 'brand', size = 36 }) {
  const toneStyle = tone === 'danger'
    ? { background: `${B.red}10`, color: B.red }
    : tone === 'success'
      ? { background: PORTAL_SHELL.successBg, color: PORTAL_SHELL.successText }
      : { background: active ? PORTAL_SHELL.surface : PORTAL_SHELL.soft, color: PORTAL_SHELL.text };
  return (
    <span style={{
      width: size,
      height: size,
      borderRadius: 8,
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
      ...toneStyle,
    }}>
      <Icon name={icon} size={Math.max(14, Math.round(size * 0.45))} strokeWidth={2} />
    </span>
  );
}

function ShellCloseButton({ onClick, label = 'Close' }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      style={{
        // 44x44 minimum touch target on customer surfaces.
        width: 44,
        height: 44,
        borderRadius: 8,
        border: `1px solid ${PORTAL_SHELL.borderStrong}`,
        background: PORTAL_SHELL.surface,
        color: PORTAL_SHELL.text,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer',
        flexShrink: 0,
      }}
    >
      <Icon name="close" size={16} strokeWidth={2} />
    </button>
  );
}

const PORTAL_CARD_STYLE = {
  background: PORTAL_SHELL.surface,
  border: `1px solid ${PORTAL_SHELL.border}`,
  borderRadius: 16,
  boxShadow: PORTAL_SHELL.shadowSoft,
};

const PORTAL_SECONDARY_ACTION = {
  ...PORTAL_BUTTON_BASE,
  background: PORTAL_SHELL.surface,
  color: PORTAL_SHELL.text,
  border: `1px solid ${PORTAL_SHELL.borderStrong}`,
  borderRadius: 10,
  boxShadow: 'none',
  minHeight: 44,
  padding: '10px 15px',
  fontSize: 14,
  fontFamily: FONTS.body,
  fontWeight: 700,
};

const PORTAL_PRIMARY_ACTION = {
  ...PORTAL_SECONDARY_ACTION,
  background: B.glassNavy,
  color: '#fff',
  border: 'none',
  minHeight: 48,
};

function PortalStatePanel({
  icon = 'waves',
  tone = 'brand',
  eyebrow,
  title,
  // 'h1' when the panel IS the whole tab (loading/error early returns) so the
  // page keeps a heading; leave 'div' for panels inline under the tab's own h1.
  titleAs: TitleTag = 'div',
  message,
  children,
  actionLabel,
  onAction,
  actionStyle = PORTAL_SECONDARY_ACTION,
  actionIsPrimary = false,
}) {
  return (
    <section data-glass="card" style={{
      ...PORTAL_CARD_STYLE,
      position: 'relative',
      padding: 24,
      textAlign: 'center',
      color: PORTAL_SHELL.text,
    }}>
      <ShellIconTile icon={icon} tone={tone} size={46} />
      {eyebrow && (
        <div style={{
          marginTop: 14,
          fontSize: 14,
          fontWeight: 700,
          color: PORTAL_SHELL.muted,
          textTransform: 'uppercase',
          letterSpacing: 0,
        }}>
          {eyebrow}
        </div>
      )}
      <TitleTag style={{
        margin: `${eyebrow ? 5 : 14}px 0 0`,
        fontSize: 20,
        fontWeight: 700,
        color: PORTAL_SHELL.text,
        lineHeight: 1.2,
      }}>
        {title}
      </TitleTag>
      {message && (
        <div style={{
          margin: '7px auto 0',
          maxWidth: 460,
          fontSize: 14,
          color: PORTAL_SHELL.muted,
          lineHeight: 1.55,
        }}>
          {message}
        </div>
      )}
      {children}
      {actionLabel && onAction && (
        <button type="button" onClick={onAction} data-glass-accent="" data-glass-size={actionIsPrimary ? 'primary' : undefined} style={{ ...actionStyle, marginTop: 16, position: 'relative' }}>
          {actionLabel}
        </button>
      )}
    </section>
  );
}

function PortalInlineState({ icon = 'document', title, message, tone = 'brand', actionLabel, onAction }) {
  return (
    <div style={{
      padding: 16,
      borderRadius: 8,
      // Whisper-white, not the warm PORTAL_SHELL.page — this inline state
      // sits inside glass cards and the warm wash read as the old theme.
      background: GLASS_SUBTLE,
      border: '1px solid rgba(255,255,255,0.65)',
      display: 'flex',
      gap: 12,
      alignItems: 'flex-start',
      color: PORTAL_SHELL.text,
    }}>
      <ShellIconTile icon={icon} tone={tone} size={34} />
      <div>
        <div style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>{title}</div>
        {message && <div style={{ marginTop: 3, fontSize: 14, color: PORTAL_SHELL.muted, lineHeight: 1.45 }}>{message}</div>}
        {actionLabel && onAction && (
          <button data-glass-accent=""
            type="button"
            onClick={onAction}
            style={{
              marginTop: 8, padding: '7px 12px', borderRadius: 8,
              border: `1px solid ${B.glassNavy}`, background: 'none',
              color: B.glassNavy, fontSize: 14, fontWeight: 700,
              cursor: 'pointer', fontFamily: FONTS.body,
            }}
          >
            {actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}

// =========================================================================
// LAWN HEALTH HOOK
// =========================================================================
// `scope` (app property scope, PR 4): the entry the consuming tab shows.
// A lawn read the server scoped to ANOTHER house than the tab shows (the
// selected house retired, or the gate flipped) is withheld here, centrally,
// so Home and My Plan cannot render a fallback house's lawn under the shown
// address (GitHub codex #4322 r0 P1). A read with no echo under a saved
// selection is the customer-wide default — consumers keep their own rule
// for that (Home withholds it under a secondary).
function useLawnHealth(customerId, scope = null) {
  const [data, setData] = useState({
    latestVisit: null, hasLawnCare: false, loading: true,
    photos: [], progressSlider: null, recommendations: null, seasonalContext: null,
  });
  const scopeStale = !!(scope && data.propertyScope
    && scopeEchoMismatch(data.propertyScope, scope.currentEntry || null, !!scope.savedScope, scope.selectedPropertyId || null));
  useEffect(() => {
    if (scopeStale && scope?.onSavedScopeUnavailable) scope.onSavedScopeUnavailable();
  }, [scopeStale, scope?.onSavedScopeUnavailable]);

  useEffect(() => {
    if (!customerId) return;
    api.getLawnHealth(customerId)
      .then(d => setData({
        // The selection the read was scoped to (app property scope, PR 4):
        // Home shows the lawn teaser under a secondary house only when the
        // server says the lawn data is that house's.
        propertyScope: d.propertyScope || null,
        latestVisit: d.latestVisit || null,
        hasLawnCare: d.hasLawnCare,
        loading: false,
        photos: d.photos || [],
        progressSlider: d.progressSlider || null,
        recommendations: d.recommendations || null,
        seasonalContext: d.seasonalContext || null,
        mowingHeight: d.mowingHeight || null,
      }))
      .catch(() => setData(prev => ({ ...prev, loading: false })));
  }, [customerId]);

  if (scopeStale) {
    return { ...data, scopeStale: true, hasLawnCare: false, latestVisit: null, photos: [], progressSlider: null, recommendations: null };
  }
  return data;
}

// =========================================================================
// PROPERTY SCORE HOOK — unified property health (dark behind
// GATE_PROPERTY_SCORE; gate-off answers available:false and the card
// renders nothing). Best-effort: a failed load just hides the card.
// =========================================================================
function usePropertyScore(enabled = true) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    api.getPropertyScore()
      .then(d => { if (!cancelled && d?.available) setData(d); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled]);
  return data;
}

// =========================================================================
// PORTAL RECOMMENDATIONS HOOK — the home stack (dark behind
// GATE_PROPERTY_RECOMMENDATIONS; gate-off answers available:false and the
// card renders nothing). Best-effort: a failed load just hides the card.
// =========================================================================
// reloadKey: a host that changes it reads the stack again (Billing does,
// after a purchase from its offer card). A reload starts from an empty
// stack: what was shown is out of date (it offers the service just bought),
// and only a read that succeeds may show cards again.
function usePropertyRecommendations(enabled = true, reloadKey = 0) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    if (reloadKey > 0) setData(null);
    api.getPropertyRecommendations()
      .then(d => { if (!cancelled) setData(d?.available && d.cards?.length ? d : null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled, reloadKey]);
  return data;
}

// =========================================================================
// MY PLAN "ADD A SERVICE" HOOK (owner 2026-11-11) — one priced offer for each
// service the customer does not have, bought through the same one-tap
// purchase as the Home card. Dark behind GATE_ONE_TAP_PURCHASE: gate-off
// answers an empty list and the card renders nothing. Best-effort: a failed
// load just hides the card. `enabled` is false for a cancelled account,
// whose session may not read it.
// =========================================================================
function usePlanOffers(enabled, reloadKey = 0) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!enabled) { setData(null); return undefined; }
    let cancelled = false;
    if (reloadKey > 0) setData(null);
    api.oneTapOffers()
      .then((d) => {
        if (cancelled) return;
        if (!d?.offers?.length) { setData(null); return; }
        setData({
          oneTap: true,
          cards: d.offers.map((offer) => ({
            ...offer,
            id: `plan_offer_${offer.serviceKey}`,
            kind: 'offer',
            title: offer.label,
            // "9 applications/yr" reads "9 applications a year." on the card.
            body: offer.option?.cadence ? `${String(offer.option.cadence).replace(/\/(yr|year)$/, ' a year')}.` : '',
          })),
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled, reloadKey]);
  return data;
}

// =========================================================================
// The member's plan services, for the two places that NAME them: Billing's
// Plan Charges and the Learn sentence (owner 2026-11-22, "fix box"). The
// server builds the list (planFamilies on the all-properties schedule read,
// from the tier alignment's own rules); this hook only maps each family to
// its catalog entry, in catalog order. It never guesses from the tier: both
// places listed the first N catalog services for an N-service tier, so a
// lawn-only Bronze member read "Pest Control".
// null while the read loads, after a failed read, and from a server that
// does not send the list: the caller then names no service. `enabled` is
// false for a cancelled account (its session may not read the schedule) and
// for a non-member.
// =========================================================================
const PLAN_FAMILY_CATALOG_IDS = { termite_bait: 'termite' };
function planServicesFromFamilies(families) {
  if (!Array.isArray(families)) return null;
  const ids = new Set(families.map((family) => PLAN_FAMILY_CATALOG_IDS[family] || family));
  return SERVICE_CATALOG.filter((svc) => ids.has(svc.id));
}
function usePlanServices(enabled, reloadKey = 0) {
  const [families, setFamilies] = useState(null);
  useEffect(() => {
    if (!enabled) {
      setFamilies(null);
      return undefined;
    }
    let cancelled = false;
    api.getSchedule(365, { allProperties: true })
      .then((data) => { if (!cancelled) setFamilies(Array.isArray(data?.planFamilies) ? data.planFamilies : null); })
      .catch(() => { if (!cancelled) setFamilies(null); });
    return () => { cancelled = true; };
  }, [enabled, reloadKey]);
  return useMemo(() => planServicesFromFamilies(families), [families]);
}

// =========================================================================
// PROPERTY ALERTS HOOK — recent advisories from the daily alerts sweep
// (dark behind GATE_PROPERTY_ALERTS; gate-off answers available:false and
// the card renders nothing). Best-effort: a failed load just hides the card.
// =========================================================================
function usePropertyAlerts() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let cancelled = false;
    api.getPropertyAlerts()
      .then(d => { if (!cancelled && d?.available && d.alerts?.length) setData(d); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  return data;
}

// =========================================================================
// PROPERTY SCORE CARD — one card, every protection domain. Protection
// components (pest/termite/mosquito) show presence; irrigation shows the
// snapshot status.
// "Not monitored" is deliberately quiet copy — factual, not a pitch.
// =========================================================================
// YYYY-MM-DD → "Aug 1, 2026". Noon-UTC anchor so the date-only string never
// slides to the previous calendar day in any viewer timezone.
function formatScoreDate(dateOnly) {
  const d = new Date(`${dateOnly}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateOnly;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function PropertyScoreCard({ data, compact }) {
  if (!data?.available) return null;
  const components = data.components || [];
  const anyContent = components.some(c => c && c.status !== 'not_monitored');
  if (!anyContent) return null;

  const card = { ...PORTAL_CARD_STYLE, position: 'relative' };
  const muted = PORTAL_SHELL.muted;
  const labelStyle = {
    display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10,
  };
  const TONES = {
    good: { background: GLASS_SUBTLE, border: '#E7E2D7', color: B.glassNavy },
    watch: { background: '#FFF7ED', border: '#FED7AA', color: '#9A3412' },
    quiet: { background: GLASS_SUBTLE, border: PORTAL_SHELL.border, color: muted },
  };

  const chipFor = (c) => {
    if (c.status === 'active') return { text: 'Active', tone: 'good' };
    if (c.status === 'pending') return { text: 'Coming soon', tone: 'quiet' };
    if (c.status === 'status') {
      if (c.waterStatus === 'balanced') return { text: 'On track', tone: 'good' };
      return { text: 'Watch', tone: 'watch' };
    }
    return { text: 'Not monitored', tone: 'quiet' };
  };

  return (
    <section data-glass="card" style={{ ...card, padding: 20 }}>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={labelStyle}><Icon name="house" size={14} strokeWidth={2} />Property Health</div>
          {data.rain?.note && (
            <div style={{ marginTop: 4, fontSize: 14, color: muted }}>{data.rain.note}</div>
          )}
        </div>
      </div>
      <div style={{
        marginTop: 16, display: 'grid', gap: compact ? 8 : 10,
        gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))',
      }}>
        {components.map((c) => {
          const chip = chipFor(c);
          const tone = TONES[chip.tone];
          return (
            <div key={c.key} style={{
              display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10,
              padding: '10px 12px', borderRadius: 8,
              background: GLASS_SUBTLE, border: `1px solid ${PORTAL_SHELL.border}`,
            }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{c.label}</div>
                {c.reason && <div style={{ marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.4 }}>{c.reason}</div>}
                {c.asOf && (
                  <div style={{ marginTop: 2, fontSize: 14, color: muted }}>As of {formatScoreDate(c.asOf)}</div>
                )}
              </div>
              <div style={{
                flexShrink: 0, padding: '3px 10px', borderRadius: 999,
                background: tone.background, border: `1px solid ${tone.border}`, color: tone.color,
                fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap',
              }}>
                {chip.text}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// =========================================================================
// RECOMMENDATIONS CARD — the portal-home stack (portal roadmap bet 2, owner
// rulings 2026-08-13): advice cards + at most one matrix-derived offer + a
// quote-only seasonal note. All copy and pricing are SERVER-composed; the
// client only renders and taps. CTA writes go through the fingerprint-
// checked request endpoint — a 409 means the server-recomputed offer no
// longer matches this render, so prompt a refresh, never a dead retry.
// =========================================================================
const RECOMMENDATION_PRIORITY_CHIPS = {
  high: { text: 'High priority', background: '#FFF7ED', border: '#FED7AA', color: '#9A3412' },
  medium: { text: 'Recommended', background: GLASS_SUBTLE, border: '#E7E2D7', color: B.glassNavy },
  low: { text: 'Optional', background: GLASS_SUBTLE, border: PORTAL_SHELL.border, color: PORTAL_SHELL.muted },
};

const RECOMMENDATION_ICONS = {
  irrigation_advice: 'droplet',
  mosquito_note: 'bug',
  // Offer icon by service family: the matrix targets, and the two families
  // only the My Plan list offers.
  pest_control: 'shield',
  lawn_care: 'leaf',
  tree_shrub: 'tree',
  termite: 'shield',
  mosquito: 'bug',
  rodent_bait: 'rat',
};

// The Home stack's heading, and the My Plan "Add a service" list's.
const RECOMMENDATIONS_HEADING = {
  icon: 'sparkles', label: 'Recommendations', title: 'For your property',
  subtitle: 'Services that fit this property and your current plan.',
};
const ADD_SERVICE_HEADING = {
  icon: 'plus', label: 'Add a service', title: 'Add to your plan',
  subtitle: 'Priced for this property. You pay per application, after each visit.',
};

function RecommendationsCard({ data, heading = RECOMMENDATIONS_HEADING, surface = 'home', onCardSaved = null, onPurchased = null }) {
  // Per-card request state: idle → sending → sent | stale | failed.
  const [requestStates, setRequestStates] = useState({});
  // One-tap purchase overlay target (bet 3) — a priced offer card while the
  // server said oneTap:true. Everything else keeps the request-only CTA.
  const [purchaseCard, setPurchaseCard] = useState(null);
  // Resume payload after a hosted SetupIntent redirect (3DS/bank auth): the
  // return handler saves the card, fetches the purchase snapshot, and
  // reopens the overlay at the right step.
  const [purchaseResume, setPurchaseResume] = useState(null);
  const resumeProcessedRef = useRef(false);
  // The host tab's "a payment method was saved here" hook (Billing reloads
  // its card list). A ref, so the mount-only resume effect below calls the
  // current one.
  const onCardSavedRef = useRef(onCardSaved);
  onCardSavedRef.current = onCardSaved;
  const notifyCardSaved = () => { onCardSavedRef.current?.(); };
  useEffect(() => {
    if (resumeProcessedRef.current) return;
    const returned = getReturnedSetupIntent('one_tap_card');
    const params = new URLSearchParams(window.location.search);
    const resumeId = params.get('one_tap_resume');
    if (!returned || !resumeId) return;
    resumeProcessedRef.current = true;
    (async () => {
      let cardJustSaved = false;
      try {
        await api.saveStripeCard(null, returned.setupIntentId);
        cardJustSaved = true;
      } catch { /* state fetch below reports hasCardOnFile either way */ }
      // After the attempt, saved or not: the host tab read its card list
      // before this save, and a failed call can still be a card that an
      // earlier try already saved.
      notifyCardSaved();
      let resolved = false;
      try {
        const state = await api.oneTapGet(resumeId);
        resolved = true;
        if (state.open) setPurchaseResume({ ...state, cardJustSaved });
      } catch (err) {
        // Deterministic outcomes (gone/voided/gate off) end the resume; a
        // transient failure (network, 5xx) must KEEP the return params so a
        // reload retries instead of stranding the held purchase.
        resolved = err?.status === 404 || err?.status === 409 || err?.status === 400;
      }
      if (resolved) {
        clearReturnedSetupIntent();
        const url = new URL(window.location.href);
        url.searchParams.delete('one_tap_resume');
        window.history.replaceState({}, '', url.toString());
      } else {
        resumeProcessedRef.current = false;
      }
    })();
  }, []);
  // A restored purchase must render even when the recommendations payload
  // is empty or failed transiently — the resume fetch succeeding is the
  // customer's only automatic path back to the held purchase (the return
  // URL params are cleared once the state loads).
  //
  // ONE overlay element at ONE place in this component's tree, whatever the
  // card list does (not loaded yet, empty, advice only, loaded): every return
  // below is a fragment whose second child is this element. A purchase
  // resumed before the cards arrive keeps its instance when they do; an
  // overlay that unmounts releases the held visit time. The overlay draws
  // through a portal, so its place here is not its place on the screen.
  const overlay = (purchaseCard || purchaseResume) ? (
    <OneTapPurchaseOverlay
      open
      card={purchaseCard}
      resume={purchaseCard ? null : purchaseResume}
      onClose={() => { setPurchaseCard(null); setPurchaseResume(null); }}
      onCardSaved={notifyCardSaved}
      onPurchased={onPurchased}
    />
  ) : null;
  const overlayOnly = <>{null}{overlay}</>;
  if (!data?.cards?.length) return overlayOnly;
  const muted = PORTAL_SHELL.muted;
  const setCardState = (id, value) => setRequestStates((prev) => ({ ...prev, [id]: value }));

  const handleRequest = async (card) => {
    const state = requestStates[card.id];
    if (state === 'sending' || state === 'sent') return;
    setCardState(card.id, 'sending');
    try {
      await api.requestPropertyRecommendation(card.kind === 'offer' ? {
        cardId: 'plan_offer',
        serviceKey: card.serviceKey,
        offerMode: card.mode,
        optionId: card.option?.id || null,
        perApplication: card.option?.perVisit ?? null,
        // Server-issued digest of everything this card rendered — the
        // request path rejects any drift from what the customer saw.
        fingerprint: card.fingerprint || null,
        // Which tab the card is on, so the office request names it.
        surface,
      } : { cardId: card.id });
      setCardState(card.id, 'sent');
    } catch (err) {
      setCardState(card.id, err?.status === 409 ? 'stale' : 'failed');
    }
  };

  // Tier line per card, from the SERVER-priced option's waveguardTier (the
  // estimator's projection of the tier after adding that service) — never
  // derived from customer.tier, which can be stale or tierless (pre-push
  // P1, AGENTS.md estimator-authority rule). No projection → no claim.
  const canonTier = (t) => {
    const raw = String(t || '').trim().toLowerCase();
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : '';
  };
  const tierLineFor = (card) => {
    // The engine emits lowercase tiers ('silver'); TIER_DISCOUNTS is keyed
    // by display case (pre-push P1 on the first cut).
    // States the option's tier, never "moves you" — that would compare
    // against customer.tier, which can be stale (pre-push P1).
    const after = canonTier(card?.option?.waveguardTier);
    const pct = TIER_DISCOUNTS[after];
    if (!after || !pct) return null;
    return `With this service your plan prices as WaveGuard ${after} — ${Math.round(pct * 100)}% off ${after === 'Silver' ? 'both services' : 'every plan service'}.`;
  };
  // Advice cards (irrigation nudges etc.) are out (owner 08-28) — this card
  // is for services the customer can ask about.
  const visibleCards = (data?.cards || []).filter((c) => c.kind !== 'advice');
  // Same rule as the empty-payload guard above: a restored purchase must
  // still render when only advice cards came back (pre-push P1).
  if (visibleCards.length === 0) return overlayOnly;

  return (
    <>
    <section data-glass="card" style={{ ...PORTAL_CARD_STYLE, position: 'relative', padding: 20 }}>
      <div data-glass="chip" style={CUSTOMER_SECTION_LABEL}>
        <Icon name={heading.icon} size={14} strokeWidth={2} />{heading.label}
      </div>
      <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>{heading.title}</div>
      <div style={{ marginTop: 4, fontSize: 14, color: PORTAL_SHELL.muted, lineHeight: 1.45 }}>{heading.subtitle}</div>
      <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
        {visibleCards.map((card) => {
          const chip = RECOMMENDATION_PRIORITY_CHIPS[card.priority] || RECOMMENDATION_PRIORITY_CHIPS.low;
          const icon = RECOMMENDATION_ICONS[card.id] || RECOMMENDATION_ICONS[card.serviceKey] || 'sparkles';
          const state = requestStates[card.id] || 'idle';
          const priced = card.kind === 'offer' && card.mode === 'priced' && Number(card.option?.perVisit) > 0;
          return (
            <div key={card.id} style={{
              padding: '12px 14px', borderRadius: 10,
              background: GLASS_SUBTLE, border: `1px solid ${PORTAL_SHELL.border}`,
            }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', minWidth: 0 }}>
                  <ShellIconTile icon={icon} size={34} />
                  <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{card.title}</div>
                </div>
                {/* Owner ruling 08-13: offer cards carry no priority chip —
                    the section header already says "Recommended for your
                    property". Advice cards keep theirs. */}
                {/* Owner 08-28: low priority renders no chip at all — an
                    "Optional" tag next to a service ask read as a shrug. */}
                {card.kind !== 'offer' && card.priority !== 'low' && (
                  <div style={{
                    flexShrink: 0, padding: '3px 10px', borderRadius: 999,
                    background: chip.background, border: `1px solid ${chip.border}`, color: chip.color,
                    fontSize: 14, fontWeight: 700, whiteSpace: 'nowrap',
                  }}>
                    {chip.text}
                  </div>
                )}
              </div>
              <div style={{ marginTop: 8, fontSize: 14, color: muted, lineHeight: 1.5 }}>{card.body}</div>
              {/* Owner 08-28: no per-application price on the card (the
                  estimate carries pricing) and no "No purchase needed" tag
                  on advice cards. Offer cards say what adding a service does
                  to the WaveGuard tier instead — Bronze → Silver = 10% off
                  both services, and so on up the ladder. */}
              {card.kind === 'offer' && tierLineFor(card) && (
                <div style={{ marginTop: 8, fontSize: 14, fontWeight: 700, color: B.glassNavy, lineHeight: 1.45 }}>{tierLineFor(card)}</div>
              )}
              {(card.kind === 'offer' || card.kind === 'ask') && (
                <div style={{ marginTop: 10 }}>
                  {state === 'sent' ? (
                    <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>
                      Request received — we&apos;ll confirm the details with you before anything is scheduled.
                    </div>
                  ) : state === 'stale' ? (
                    <button data-glass-accent="" type="button" style={PORTAL_SECONDARY_ACTION} onClick={() => window.location.reload()}>
                      Offer updated — refresh to see the latest
                    </button>
                  ) : data?.oneTap && card.kind === 'offer' && card.mode === 'priced' && priced ? (
                    // One-tap purchase (bet 3): the buy action is the card's
                    // ONLY CTA (owner ruling 08-13 — no secondary ask), and it
                    // carries the yellow glass accent, same treatment as the
                    // Waves AI Ask button (data-glass-accent, navy text).
                    <button
                      type="button"
                      onClick={() => setPurchaseCard(card)}
                      data-glass-accent=""
                      data-glass-size="primary"
                      style={{ ...PORTAL_PRIMARY_ACTION, width: '100%', display: 'flex', justifyContent: 'center', alignItems: 'center' }}
                    >
                      Add now — {fmtMoney(card.option.perVisit)} per application
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={state === 'sending'}
                      onClick={() => handleRequest(card)}
                      data-glass-accent=""
                      data-glass-size={card.kind === 'offer' && priced ? 'primary' : undefined}
                      style={{ ...(card.kind === 'offer' && priced ? PORTAL_PRIMARY_ACTION : PORTAL_SECONDARY_ACTION), width: '100%', display: 'flex', justifyContent: 'center', alignItems: 'center' }}
                    >
                      {/* One consistent label across offer and ask cards
                          (owner 08-28) — the request lands with the office
                          either way, so the server's per-card ctaLabel is
                          not rendered. */}
                      {state === 'sending' ? 'Sending…' : 'Get estimate'}
                    </button>
                  )}
                  {state === 'failed' && (
                    <div style={{ marginTop: 6, fontSize: 14, color: '#9A3412' }}>
                      That didn&apos;t go through — please try again, or call (941) 297-5749.
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
    {overlay}
    </>
  );
}

// =========================================================================
// ONE-TAP PURCHASE OVERLAY — buy the portal-home priced offer (portal
// roadmap bet 3, owner rulings 2026-08-13). TERMS → TIME → CONFIRM → DONE.
// All pricing and terms copy are SERVER-composed at init; the client only
// renders and taps. Any 409 means the server-recomputed offer no longer
// matches this render — prompt a refresh, never a dead retry. Nothing is
// charged here: if no card is on file, the confirm step saves one through
// the existing SetupIntent + save-card flow (consent copy shown, save only).
// Closing before confirm releases the slot hold best-effort; the server
// sweeper is the backstop.
// =========================================================================
function oneTapTime12(value) {
  const [h, m] = String(value || '').split(':').map(Number);
  if (!Number.isFinite(h)) return String(value || '');
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = ((h + 11) % 12) + 1;
  return `${hour}:${String(m || 0).padStart(2, '0')} ${suffix}`;
}

function oneTapArrivalWindow(windowStart) {
  if (!windowStart) return '';
  const end = arrivalWindowEnd(windowStart);
  return end ? `${oneTapTime12(windowStart)}–${oneTapTime12(end)}` : oneTapTime12(windowStart);
}

function oneTapDayLabel(date) {
  const [y, m, d] = String(date || '').split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12));
  if (Number.isNaN(dt.getTime())) return String(date || '');
  return dt.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function OneTapPurchaseOverlay({ open, card, onClose, resume = null, onCardSaved = null, onPurchased = null }) {
  // Close is LOCKED while a confirmation is in flight (same guard as
  // "Change time"): unmounting races the in-flight /confirm — a commit
  // that lands after the close books the customer with no success screen
  // (release correctly refuses to undo a completed purchase, but the
  // overlay is already gone). Ref so the modal-focus escape handler sees
  // the live value without re-binding.
  const confirmingRef = useRef(false);
  // True once the overlay's unmount cleanup has run — in-flight responses
  // (a late reserve) check it before acting on a dead overlay.
  const closedRef = useRef(false);
  const guardedClose = () => { if (confirmingRef.current) return; onClose(); };
  const { locked: biometricLocked, dialogRef } = useBiometricOverlayLocks(open, guardedClose);
  const compact = useIsMobile(760);
  const muted = PORTAL_SHELL.muted;

  const [step, setStep] = useState('terms'); // terms | time | confirm | done
  const [init, setInit] = useState(null);
  const [initError, setInitError] = useState(''); // '' | 'stale' | message
  const [slots, setSlots] = useState(null);
  const [slotsBusy, setSlotsBusy] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState(null);
  const [reserving, setReserving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  confirmingRef.current = confirming;
  const [stepError, setStepError] = useState('');
  const [needsCard, setNeedsCard] = useState(false);
  const [cardSaved, setCardSaved] = useState(false);
  const [cardBusy, setCardBusy] = useState(false);
  const [cardError, setCardError] = useState('');
  const [cardReady, setCardReady] = useState(false);
  const [result, setResult] = useState(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const paymentElementRef = useRef(null);
  const cardMountRef = useRef(null);
  // Snapshot for the unmount-time hold release (best-effort).
  const releaseRef = useRef({});
  releaseRef.current = { purchaseId: init?.purchaseId || null, done: step === 'done' };

  useEffect(() => {
    if (!open || (!card && !resume)) return undefined;
    let stale = false;
    setStep('terms');
    setInit(null);
    setInitError('');
    setSlots(null);
    setSelectedSlot(null);
    setStepError('');
    setNeedsCard(false);
    setCardSaved(false);
    setResult(null);
    // Resume path (return from a hosted SetupIntent redirect): the server
    // snapshot re-hydrates the flow — no re-init, the price lock and hold
    // (if still live) stand. Card was just saved by the return handler.
    if (resume) {
      setInit({
        purchaseId: resume.purchaseId,
        estimateId: resume.estimateId,
        serviceKey: resume.serviceKey,
        label: resume.label,
        perVisit: resume.perVisit,
        cadenceLabel: resume.cadenceLabel || '',
        visitsPerYear: resume.visitsPerYear,
        pricing: resume.pricing || null,
        terms: resume.terms,
        hasCardOnFile: resume.hasCardOnFile,
        holdMinutes: resume.holdMinutes,
      });
      setCardSaved(!!resume.cardJustSaved);
      if (resume.holdLive && resume.slot) {
        setSelectedSlot({ slotId: null, ...resume.slot });
        setStep('confirm');
      } else {
        setStep('time');
        refreshSlots(resume.purchaseId);
      }
      return () => { stale = true; };
    }
    api.oneTapInit({
      fingerprint: card.fingerprint || null,
      serviceKey: card.serviceKey,
      optionId: card.option?.id || null,
      perApplication: card.option?.perVisit ?? null,
    }).then((d) => {
      if (stale) {
        // The overlay closed while init was in flight: the unmount cleanup
        // saw no purchase id, so this late success is the only holder of the
        // new id — release it or its draft sits in the admin pipeline until
        // the 24h expiry sweep.
        if (d?.purchaseId) api.oneTapRelease(d.purchaseId).catch(() => {});
        return;
      }
      setInit(d);
      setSlots(d.slots || null);
    }).catch((err) => {
      if (stale) return;
      setInitError(err?.status === 409 ? 'stale' : (err?.message || 'Something went wrong — please try again.'));
    });
    return () => { stale = true; };
  }, [open, card, resume]);

  // Release the hold when the overlay closes without a completed purchase.
  useEffect(() => {
    if (!open) return undefined;
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      const { purchaseId, done } = releaseRef.current;
      if (purchaseId && !done) api.oneTapRelease(purchaseId).catch(() => {});
      paymentElementRef.current = null;
      elementsRef.current = null;
      stripeRef.current = null;
    };
  }, [open]);

  const refreshSlots = async (purchaseId) => {
    const id = purchaseId || init?.purchaseId;
    if (!id) return;
    setSlotsBusy(true);
    try {
      setSlots(await api.oneTapSlots(id));
    } catch (err) {
      if (err?.status === 409) setInitError('stale');
    } finally {
      setSlotsBusy(false);
    }
  };

  const pickSlot = async (slot) => {
    if (!init || reserving) return;
    setReserving(true);
    setStepError('');
    try {
      await api.oneTapReserve(init.purchaseId, slot.slotId);
      if (closedRef.current) {
        // The overlay closed while the reserve was in flight: the unmount
        // release ran BEFORE the hold attached (its null-identity CAS
        // missed), so this response is the only holder of the live hold —
        // release again now that the row carries it.
        api.oneTapRelease(init.purchaseId).catch(() => {});
        return;
      }
      setSelectedSlot(slot);
      setStep('confirm');
    } catch (err) {
      if (err?.code === 'SLOT_UNAVAILABLE') {
        setStepError('That time was just taken — pick another slot.');
        refreshSlots();
      } else if (err?.status === 409) {
        setInitError('stale');
      } else {
        setStepError(whenOffline(err?.message || 'Could not hold that time — please try again.'));
      }
    } finally {
      setReserving(false);
    }
  };

  // Inline card capture on CONFIRM when no consented card is on file —
  // the EXISTING portal save-card sequence (SetupIntent → Payment Element →
  // save), with the same locked consent copy. Save only; no charge.
  const mustCollectCard = !!init && (!init.hasCardOnFile || needsCard) && !cardSaved;
  const showCardElement = shouldMountOneTapCard(open, step, mustCollectCard, biometricLocked);

  // Tear down Stripe Payment Element on step leave or Face ID lock; rebuild on return/unlock.
  useEffect(() => {
    if (showCardElement) return;
    if (paymentElementRef.current) { try { paymentElementRef.current.unmount(); } catch { /* gone */ } }
    paymentElementRef.current = null; elementsRef.current = null; stripeRef.current = null;
    setCardReady(false);
  }, [showCardElement]);

  useEffect(() => {
    if (!showCardElement || elementsRef.current) return undefined;
    let stale = false;
    (async () => {
      setCardBusy(true);
      setCardError('');
      setCardReady(false);
      try {
        const setupData = await api.createSetupIntent('card');
        const stripe = await getStripe(setupData.publishableKey);
        if (stale) return;
        stripeRef.current = stripe;
        const elements = stripe.elements({ clientSecret: setupData.clientSecret, appearance: { theme: 'stripe' } });
        elementsRef.current = elements;
        setTimeout(() => {
          if (stale || !cardMountRef.current) return;
          const pe = elements.create('payment', {
            layout: { type: 'tabs' },
            paymentMethodOrder: ['card', 'apple_pay', 'google_pay'],
          });
          pe.mount(cardMountRef.current);
          paymentElementRef.current = pe;
          pe.on('ready', () => setCardReady(true));
        }, 100);
      } catch (err) {
        if (!stale) setCardError(err?.message || 'Failed to initialize the payment form');
      } finally {
        if (!stale) setCardBusy(false);
      }
    })();
    return () => { stale = true; };
  }, [showCardElement]);

  const handleSaveCard = async () => {
    if (!stripeRef.current || !elementsRef.current || cardBusy) return;
    setCardBusy(true);
    setCardError('');
    try {
      // One-tap-specific return context: a hosted redirect (3DS, bank auth)
      // navigates away and loses the overlay — the flow + purchase id in
      // the return URL let the dashboard resume this purchase at confirm.
      const returnUrl = new URL(buildSetupIntentReturnUrl('one_tap_card'));
      returnUrl.searchParams.set('one_tap_resume', init.purchaseId);
      const { error, setupIntent } = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: returnUrl.toString() },
        redirect: 'if_required',
      });
      if (error) {
        setCardError(error.message);
        setCardBusy(false);
        return;
      }
      if (redirectToSetupIntentAction(setupIntent)) return;
      if (!setupIntent || setupIntent.status !== 'succeeded') {
        setCardError(setupIntentIncompleteMessage('saving'));
        setCardBusy(false);
        return;
      }
      if (setupIntent.payment_method) {
        await api.saveStripeCard(setupIntent.payment_method, setupIntent.id);
        // The card is on the account now, whether or not the customer
        // finishes this purchase: the host tab reloads what it shows.
        if (onCardSaved) onCardSaved();
      }
      setCardSaved(true);
      setNeedsCard(false);
      paymentElementRef.current = null;
      elementsRef.current = null;
      stripeRef.current = null;
      setCardReady(false);
    } catch (err) {
      setCardError(err?.message || 'Failed to save the payment method');
    }
    setCardBusy(false);
  };

  const handleConfirm = async () => {
    if (!init || confirming) return;
    setConfirming(true);
    setStepError('');
    try {
      const r = await api.oneTapConfirm(init.purchaseId, { termsAccepted: true });
      setResult(r);
      setStep('done');
      // The plan changed on the server: a host that shows the plan reloads.
      if (onPurchased) onPurchased();
    } catch (err) {
      if (err?.status === 402) {
        setNeedsCard(true);
        setCardSaved(false);
        setStepError('Save a payment method above to finish.');
      } else if (err?.code === 'RESERVATION_EXPIRED' || err?.code === 'SLOT_UNAVAILABLE') {
        setSelectedSlot(null);
        setStep('time');
        setStepError('Your held time expired — pick a slot again.');
        refreshSlots();
      } else if (err?.status === 409) {
        setInitError('stale');
      } else {
        setStepError(whenOffline(err?.message || 'Could not confirm — please try again or call (941) 297-5749.'));
      }
    } finally {
      setConfirming(false);
    }
  };

  if (!open) return null;

  const allSlots = [...(slots?.primary || []), ...(slots?.expander || [])];
  const slotGroups = [];
  for (const s of allSlots) {
    const g = slotGroups.find((x) => x.date === s.date);
    if (g) g.slots.push(s);
    else slotGroups.push({ date: s.date, slots: [s] });
  }

  const softBox = {
    padding: '12px 14px',
    borderRadius: 10,
    background: GLASS_SUBTLE,
    border: `1px solid ${PORTAL_SHELL.border}`,
  };
  const summaryRow = (label, value) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 15 }}>
      <span style={{ color: muted }}>{label}</span>
      <span style={{ fontWeight: 700, color: B.glassNavy, textAlign: 'right' }}>{value}</span>
    </div>
  );
  // WaveGuard discount (owner 2026-11-11). The server composes every figure
  // (`pricing` on init, resume and confirm); a purchase without one renders
  // the rows it always did.
  const tierName = (pricing) => `WaveGuard${pricing?.tierLabel ? ` ${pricing.tierLabel}` : ''}`;
  const priceRows = (pricing, perVisit) => (
    <>
      {pricing?.newService ? (
        <>
          {summaryRow('List price', `${fmtMoney(pricing.newService.listPerVisit)} per application`)}
          <div style={{ height: 6 }} />
          {summaryRow(`${tierName(pricing)} discount`, `−${fmtMoney(pricing.newService.savingsPerVisit)} (${pricing.newService.discountPct}%)`)}
          <div style={{ height: 6 }} />
        </>
      ) : null}
      {summaryRow(pricing?.newService ? 'Your price' : 'Price', `${fmtMoney(perVisit)} per application`)}
    </>
  );
  // The services the customer already has, at the price the new tier gives
  // them. Before confirm these are the frozen plan; on the done screen only
  // the ones the purchase actually repriced.
  const existingServicesBox = (pricing, { done = false } = {}) => {
    const rows = pricing?.existingServices || [];
    if (!rows.length && !(done && pricing?.existingPending)) return null;
    return (
      <div style={softBox}>
        <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>
          {done ? `Your current services at the ${tierName(pricing)} price` : `Your current services get the ${tierName(pricing)} price too`}
        </div>
        {rows.map((svc) => {
          const days = (svc.upcomingVisitDates || []).map(formatScoreDate);
          return (
            <div key={svc.key || svc.label} style={{ marginTop: 10 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>{svc.label}</div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                <s style={{ fontSize: 14, color: muted }}>{fmtMoney(svc.currentPerVisit)}</s>
                <span style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{fmtMoney(svc.newPerVisit)}</span>
                <span style={{ fontSize: 14, color: muted }}>per application</span>
              </div>
              {days.length ? (
                <div style={{ marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                  {days.length === 1 ? 'Upcoming visit: ' : 'Upcoming visits: '}{days.join(' · ')}
                </div>
              ) : null}
              {svc.prepaid === true ? (
                <div style={{ marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                  This service is prepaid, so the difference is credited to your account instead.
                </div>
              ) : null}
            </div>
          );
        })}
        {done && pricing?.existingPending ? (
          <div style={{ marginTop: 10, fontSize: 14, color: muted, lineHeight: 1.5 }}>
            We are moving {rows.length ? 'the rest of your' : 'your'} current services to the {tierName(pricing)} price.
          </div>
        ) : null}
        {!done ? (
          <div style={{ marginTop: 10, fontSize: 14, color: muted, lineHeight: 1.5 }}>
            Applied automatically when you confirm. Your visit schedule does not change.
          </div>
        ) : null}
      </div>
    );
  };

  const desktopScrimBlur = compact ? 'none' : 'blur(5px)';

  // Portaled to <body>: the launch button lives inside a data-glass card
  // whose backdrop-filter makes it the fixed-position containing block —
  // rendered in place, the overlay pins to the card instead of the viewport
  // (on mobile the tab bar painted over the sheet). Hidden while Face ID
  // lock is active so no portaled payment/order DOM leaks behind BiometricGate.
  return (
    <BiometricGuardedPortal locked={biometricLocked}>
    <div data-glass-scrim={compact ? undefined : ''} style={{
      position: 'fixed', inset: 0, zIndex: 1000,
      background: compact ? PORTAL_SHELL.page : 'rgba(15,23,42,0.48)',
      backdropFilter: desktopScrimBlur,
      WebkitBackdropFilter: desktopScrimBlur,
      display: 'flex',
      alignItems: compact ? 'stretch' : 'center',
      justifyContent: 'center',
      padding: compact ? 0 : 24,
    }}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Add ${init?.label || String(card?.title || 'service').replace(/^Add\s+/i, '')}`}
        data-glass="modal"
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: compact ? 'none' : 560,
          height: compact ? '100%' : 'auto',
          maxHeight: compact ? 'none' : 'calc(100vh - 48px)',
          background: PORTAL_SHELL.page,
          borderRadius: compact ? 0 : 8,
          boxShadow: compact ? 'none' : '0 24px 70px rgba(15,23,42,0.28)',
          border: compact ? 'none' : `1px solid ${PORTAL_SHELL.border}`,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <header style={{
          flexShrink: 0,
          background: 'rgba(255,255,255,0.96)',
          borderBottom: `1px solid ${PORTAL_SHELL.border}`,
          padding: compact
            ? 'calc(12px + env(safe-area-inset-top, 0px)) calc(14px + env(safe-area-inset-right, 0px)) 12px calc(14px + env(safe-area-inset-left, 0px))'
            : '14px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <ShellIconTile icon="sparkles" size={34} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: PORTAL_SHELL.text, lineHeight: 1.2 }}>
                {step === 'done' ? 'You are booked' : `Add ${init?.label || String(card?.title || 'service').replace(/^Add\s+/i, '')}`}
              </div>
              {step !== 'done' && init && (
                <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>
                  {fmtMoney(init.perVisit)} per application{init.cadenceLabel ? ` · ${init.cadenceLabel}` : ''}
                </div>
              )}
            </div>
          </div>
          <ShellCloseButton onClick={guardedClose} label="Close purchase" />
        </header>

        <div style={{
          flex: 1,
          overflowY: 'auto',
          padding: compact
            ? '16px calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))'
            : 20,
          display: 'grid',
          gap: 14,
          alignContent: 'start',
        }}>
          {initError === 'stale' ? (
            <div style={softBox}>
              <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>This offer changed</div>
              <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.5 }}>
                The offer was updated since this page loaded, so nothing was purchased. Refresh to see the latest.
              </div>
              <button data-glass-accent="" type="button" style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10 }} onClick={() => window.location.reload()}>
                Refresh the page
              </button>
            </div>
          ) : initError ? (
            <div style={softBox}>
              <div style={{ fontSize: 14, color: '#9A3412', lineHeight: 1.5 }}>{initError}</div>
            </div>
          ) : !init ? (
            <div style={{ fontSize: 15, color: muted }}>Loading your offer…</div>
          ) : step === 'terms' ? (
            <>
              <div style={softBox}>
                {summaryRow('Service', init.label)}
                <div style={{ height: 6 }} />
                {priceRows(init.pricing, init.perVisit)}
                {init.cadenceLabel ? (<><div style={{ height: 6 }} />{summaryRow('Visits', init.cadenceLabel)}</>) : null}
              </div>
              {existingServicesBox(init.pricing)}
              <div style={softBox}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10, }}>
                  <Icon name="clipboard" size={14} strokeWidth={2} />Terms
                </div>
                <div style={{ marginTop: 8, fontSize: 14, color: PORTAL_SHELL.body, lineHeight: 1.55, whiteSpace: 'pre-line' }}>
                  {init.terms?.text}
                </div>
              </div>
              <button type="button" data-glass-accent="" data-glass-size="primary" style={PORTAL_PRIMARY_ACTION} onClick={() => setStep('time')}>
                Agree and choose a time
              </button>
            </>
          ) : step === 'time' ? (
            <>
              <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>
                Choose your first visit
              </div>
              {stepError && <div style={{ fontSize: 14, color: '#9A3412' }}>{stepError}</div>}
              {slotGroups.length === 0 && (
                <div style={{ fontSize: 14, color: muted }}>
                  {slotsBusy ? 'Checking availability…' : 'No times are available right now — try refreshing, or call (941) 297-5749.'}
                </div>
              )}
              {slotGroups.map((group) => (
                <div key={group.date}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginBottom: 6 }}>
                    {oneTapDayLabel(group.date)}
                  </div>
                  <div style={{ display: 'grid', gap: 8 }}>
                    {group.slots.map((slot) => (
                      <button
                        key={slot.slotId}
                        type="button"
                        disabled={reserving}
                        onClick={() => pickSlot(slot)}
                        style={{
                          ...softBox,
                          textAlign: 'left',
                          cursor: 'pointer',
                          fontFamily: FONTS.body,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>
                          Arrival {oneTapArrivalWindow(slot.windowStart)}
                        </span>
                        {slot.routeOptimal && (
                          <span style={{
                            fontSize: 14, fontWeight: 700, color: B.glassNavy,
                            background: GLASS_SUBTLE, border: '1px solid #E7E2D7',
                            padding: '3px 10px', borderRadius: 999, whiteSpace: 'nowrap',
                          }}>
                            Tech nearby — priority
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <button data-glass-accent="" type="button" style={PORTAL_SECONDARY_ACTION} disabled={slotsBusy} onClick={() => refreshSlots()}>
                {slotsBusy ? 'Refreshing…' : 'Refresh times'}
              </button>
            </>
          ) : step === 'confirm' ? (
            <>
              <div style={softBox}>
                {summaryRow('Service', init.label)}
                <div style={{ height: 6 }} />
                {priceRows(init.pricing, init.perVisit)}
                <div style={{ height: 6 }} />
                {summaryRow('First visit', selectedSlot
                  ? `${oneTapDayLabel(selectedSlot.date)}, ${oneTapArrivalWindow(selectedSlot.windowStart)}`
                  : '—')}
              </div>
              {existingServicesBox(init.pricing)}
              <div style={{ fontSize: 14, color: muted }}>
                Your time is held for {init.holdMinutes || 15} minutes.{' '}
                {/* Locked while confirming: reserving a replacement slot
                    mid-confirm races the in-flight confirmation's hold. */}
                <button
                  type="button"
                  disabled={confirming}
                  onClick={() => { if (confirming) return; setStep('time'); setStepError(''); }}
                  style={{ background: 'none', border: 'none', padding: 0, color: B.glassNavy, fontWeight: 700, fontSize: 14, cursor: confirming ? 'default' : 'pointer', textDecoration: 'underline', opacity: confirming ? 0.55 : 1 }}
                >
                  Change time
                </button>
              </div>
              {mustCollectCard && (
                <div style={softBox}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>
                    Add a payment method
                  </div>
                  <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.5 }}>
                    Nothing is charged today — each visit is billed after it is completed.
                  </div>
                  <div ref={cardMountRef} style={{ marginTop: 10, minHeight: 60 }} />
                  <SaveCardConsent locked onChange={() => {}} methodType="card" style={{ marginTop: 10 }} />
                  {cardError && <div style={{ marginTop: 8, fontSize: 14, color: '#9A3412' }}>{cardError}</div>}
                  <button data-glass-accent=""
                    type="button"
                    style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10 }}
                    disabled={cardBusy || !cardReady}
                    onClick={handleSaveCard}
                  >
                    {cardBusy ? 'Saving…' : 'Save payment method'}
                  </button>
                </div>
              )}
              {stepError && <div style={{ fontSize: 14, color: '#9A3412' }}>{stepError}</div>}
              <button
                type="button"
                data-glass-accent=""
                data-glass-size="primary"
                style={{ ...PORTAL_PRIMARY_ACTION, opacity: mustCollectCard || confirming ? 0.55 : 1 }}
                disabled={mustCollectCard || confirming}
                onClick={handleConfirm}
              >
                {confirming ? 'Confirming…' : 'Confirm'}
              </button>
            </>
          ) : (
            <>
              <div style={{ textAlign: 'center', padding: '10px 0 0' }}>
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 60, height: 60, borderRadius: 8,
                  background: PORTAL_SHELL.successBg, color: PORTAL_SHELL.successText,
                }}>
                  <Icon name="check" size={28} strokeWidth={2.2} />
                </span>
              </div>
              <div style={{ textAlign: 'center', fontSize: 18, fontWeight: 700, color: B.glassNavy }}>
                {result?.label || init.label} is confirmed
              </div>
              <div style={softBox}>
                {priceRows(result?.pricing, result?.perVisit ?? init.perVisit)}
                {result?.firstVisit?.date ? (
                  <>
                    <div style={{ height: 6 }} />
                    {summaryRow('First visit', `${oneTapDayLabel(result.firstVisit.date)}${result.firstVisit.windowStart ? `, ${oneTapArrivalWindow(result.firstVisit.windowStart)}` : ''}`)}
                  </>
                ) : null}
              </div>
              {existingServicesBox(result?.pricing, { done: true })}
              <div style={{ fontSize: 14, color: muted, lineHeight: 1.5, textAlign: 'center' }}>
                {/* Only promise what can send: email is nullable on
                    phone-authenticated accounts (server says emailQueued). */}
                {result?.emailQueued
                  ? 'A confirmation email and an app notification are on the way.'
                  : 'A confirmation notification is on the way.'}
              </div>
              <button type="button" data-glass-accent="" data-glass-size="primary" style={PORTAL_PRIMARY_ACTION} onClick={onClose}>
                Done
              </button>
            </>
          )}
        </div>
      </div>
    </div>
    </BiometricGuardedPortal>
  );
}

// =========================================================================
// PROPERTY ALERTS CARD — recent advisories from the daily alerts sweep
// (portal roadmap bet 6, owner ruling 2026-08-13: push + bell). Read-only:
// the same rows already delivered as bell + native push; this card keeps
// them visible on the home after the notification moment passes. All copy
// is SERVER-composed at fire time.
// =========================================================================
const PROPERTY_ALERT_ICONS = {
  rain_skip_irrigation: 'cloudRain',
  lawn_inspection_reassurance: 'sun',
};

function formatAlertWhen(firedAt) {
  const d = new Date(firedAt);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

function PropertyAlertsCard({ data }) {
  if (!data?.alerts?.length) return null;
  const muted = PORTAL_SHELL.muted;
  return (
    <section data-glass="card" style={{ ...PORTAL_CARD_STYLE, position: 'relative', padding: 20 }}>
      <div>
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10,
        }}>
          <Icon name="cloudRain" size={14} strokeWidth={2} />Property Alerts
        </div>
        <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>What to watch this week</div>
        <div style={{ marginTop: 4, fontSize: 16, color: muted, lineHeight: 1.45 }}>Based on weather and your visit history.</div>
      </div>
      <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
        {data.alerts.map((alert) => (
          <div key={alert.id} style={{
            display: 'flex', gap: 12, alignItems: 'flex-start',
            padding: '12px 14px', borderRadius: 10,
            background: GLASS_SUBTLE, border: `1px solid ${PORTAL_SHELL.border}`,
          }}>
            <ShellIconTile icon={PROPERTY_ALERT_ICONS[alert.ruleKey] || 'bell'} size={36} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{alert.title}</div>
                <div style={{ fontSize: 14, color: muted, whiteSpace: 'nowrap' }}>{formatAlertWhen(alert.firedAt)}</div>
              </div>
              <div style={{ marginTop: 4, fontSize: 16, color: muted, lineHeight: 1.5 }}>{alert.body}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// =========================================================================
// PHOTO GALLERY — latest visit photos
// =========================================================================
function PhotoGallery({ photos }) {
  const visiblePhotos = (photos || []).filter(p => p.url);
  if (!visiblePhotos.length) return null;

  return (
    <div style={{ display: 'flex', gap: 8, overflowX: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 4 }}>
      {visiblePhotos.map((p, i) => {
        const label = p.labelPicked || (p.type && p.type !== 'general' ? p.type.replace(/_/g, ' ') : '');
        return (
          <div key={p.id || i} style={{
            position: 'relative', flex: '0 0 auto', width: visiblePhotos.length === 1 ? '100%' : 140,
            height: visiblePhotos.length === 1 ? 180 : 105,
            borderRadius: 12, overflow: 'hidden', border: `1px solid ${B.grayLight}`,
          }}>
            {/* Eager: presigned URL — lazy deferred the fetch past expiry
                and thumbnails rendered blank. */}
            <img src={p.url} alt={`${label || 'Service'} photo`} style={{
              width: '100%', height: '100%', objectFit: 'cover',
            }} />
            {label && (
              <div style={{
                position: 'absolute', bottom: 0, left: 0, right: 0,
                background: 'linear-gradient(transparent, rgba(0,0,0,0.6))',
                color: '#fff', fontSize: 14, fontWeight: 600, padding: '12px 8px 6px',
                textTransform: 'capitalize',
              }}>
                {label}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// =========================================================================
// LAWN HEALTH CARD — photo slider, latest visit, mowing height, tips. No score (owner 2026-12-22).
// =========================================================================
// Customer card mowing-height section. Advisory voice — Waves doesn't mow, so the
// copy speaks to how the lawn is being kept. `below` is the only red state.
function PortalMowingHeight({ mowing }) {
  if (!mowing || mowing.heightIn == null) return null;
  const meta = {
    in_range: { color: B.glassNavy, pill: 'In range', copy: `Right in the ideal ${mowing.bandLabel} range — keep it up.` },
    above: { color: B.orange, pill: 'A bit long', copy: `A notch toward ${mowing.bandLabel} keeps it healthiest.` },
    below: { color: B.red, pill: 'Cut low', copy: `Raising the mower toward ${mowing.bandLabel} avoids scalping and stress.` },
  }[mowing.status] || { color: B.textCaption, pill: '', copy: '' };
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{
        display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10, marginBottom: 8,
      }}>
        Mowing height
      </div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 30, lineHeight: 1, color: B.navy }}>{mowing.heightIn}&Prime;</span>
        {meta.pill && (
          <span style={{
            fontSize: 14, fontWeight: 700, color: '#fff', background: meta.color, borderRadius: 999,
            padding: '3px 10px', textTransform: 'uppercase', letterSpacing: '0.03em',
          }}>{meta.pill}</span>
        )}
        <span style={{ fontSize: 14, color: B.textCaption, fontFamily: FONTS.body }}>Ideal {mowing.bandLabel}</span>
      </div>
      {meta.copy && (
        <div style={{ marginTop: 6, fontSize: 16, color: B.textBody, fontFamily: FONTS.body, lineHeight: 1.5 }}>
          {meta.copy}
        </div>
      )}
    </div>
  );
}

function LawnHealthCard({ latestVisit, photos, progressSlider, recommendations, seasonalContext, mowingHeight, embedded = false }) {
  return (
    // embedded = rendered inside the My Plan lawn row, which already
    // provides the card chrome — no second glass wrapper.
    <div data-glass={embedded ? undefined : 'card'} style={embedded ? { position: 'relative' } : {
      ...PORTAL_CARD_STYLE,
      position: 'relative',
      padding: 20,
    }}>
      <ProgressSliderCard slider={progressSlider} embedded />

      <div style={{ margin: '16px 0' }}>
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10, marginBottom: 8,
        }}>
          Latest Visit — {latestVisit.assessmentDate ? fmtDate(latestVisit.assessmentDate, { month: 'short', day: 'numeric', year: 'numeric' }) : 'Recent'}
        </div>
        {latestVisit.aiSummary && (
          <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.6, marginBottom: 8 }}>{latestVisit.aiSummary}</div>
        )}
        <PhotoGallery photos={photos} />
      </div>

      {/* Mowing height-of-cut */}
      <PortalMowingHeight mowing={mowingHeight} />

      {/* AI Recommendations */}
      {recommendations && (
        <div style={{ marginTop: 16 }}>
          {recommendations.customerTip && (
            <div style={{
              padding: '12px 16px', borderRadius: 8,
              background: `${B.teal}08`, border: `1px solid ${B.teal}20`,
            }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: B.teal, marginBottom: 4 }}>
                Between-Visit Tip
              </div>
              <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.6 }}>
                {recommendations.customerTip}
              </div>
            </div>
          )}
          {recommendations.nextVisitFocus && (
            <div style={{
              marginTop: 8, padding: '12px 16px', borderRadius: 8,
              background: `${B.green}08`, border: `1px solid ${B.green}20`,
            }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginBottom: 4 }}>
                Next Visit Focus
              </div>
              <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.6 }}>
                {recommendations.nextVisitFocus}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Fallback "What's Next" if no AI recommendations */}
      {!recommendations && (
        <div style={{
          marginTop: 16, padding: '12px 16px', borderRadius: 8,
          background: `${B.teal}08`, border: `1px solid ${B.teal}20`,
        }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: B.teal, marginBottom: 4 }}>What's Next</div>
          <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.6 }}>
            Next visit we'll focus on strengthening turf density and applying preventive fungicide.
          </div>
        </div>
      )}

      {/* Seasonal context — FAWN weather powered */}
      {seasonalContext && (
        <div style={{
          marginTop: 10, padding: '10px 12px', borderRadius: 8,
          background: `${B.wavesBlue}08`, fontSize: 14, color: PORTAL_SHELL.muted, lineHeight: 1.5,
        }}>
          <div style={{ fontWeight: 600, color: B.grayDark, marginBottom: 3 }}>{seasonalContext.seasonName}</div>
          <div>{seasonalContext.explanation}</div>
          {seasonalContext.expectation && (
            <div style={{ marginTop: 4, color: B.teal, fontWeight: 500 }}>{seasonalContext.expectation}</div>
          )}
        </div>
      )}

      {/* Pressure signals when relevant */}
      {seasonalContext?.pressureSignals?.length > 0 && (
        <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {seasonalContext.pressureSignals.filter(s => s.level === 'high' || s.level === 'regulatory').slice(0, 3).map((s, i) => (
            <span key={i} style={{
              fontSize: 14, padding: '3px 8px', borderRadius: 6,
              background: s.level === 'regulatory' ? `${B.red}15` : `${B.orange}15`,
              color: s.level === 'regulatory' ? B.red : B.orange,
              fontWeight: 600,
            }}>
              {s.type.replace(/_/g, ' ')}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// Share action on the home-page content cards (owner 2026-07-09): explicit
// channel menu — Facebook, Twitter, Instagram, email, text message.
// Instagram has no web share intent, so that option copies the link and
// opens Instagram with a "Link copied!" flash on the button. The menu is
// position:fixed because the cards clip overflow and live inside a
// horizontal scroll rail; any scroll closes it so it can't drift.
const SHARE_BRAND_ICONS = {
  facebook: (
    <svg viewBox="0 0 24 24" width={15} height={15} fill="#1877F2" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z" /></svg>
  ),
  twitter: (
    <svg viewBox="0 0 24 24" width={14} height={14} fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231 5.451-6.231zm-1.161 17.52h1.833L7.084 4.126H5.117l11.966 15.644z" /></svg>
  ),
  instagram: (
    <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="#E1306C" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="5" /><circle cx="12" cy="12" r="4.2" /><circle cx="17.4" cy="6.6" r="0.6" fill="#E1306C" stroke="none" /></svg>
  ),
};

function SharePostButton({ url, title }) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState(null);
  const [flash, setFlash] = useState('');
  const rootRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (rootRef.current?.contains(e.target)) return;
      if (menuRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKeyDown = (e) => { if (e.key === 'Escape') setOpen(false); };
    const onScroll = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    // Capture-phase so the card rail's own horizontal scroll closes it too.
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  // 5 items × 42px + 12px padding + 2px border — used to decide whether the
  // menu fits above the button; measured-after-render would flash misplaced.
  const MENU_HEIGHT = 228;

  const toggle = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (open) { setOpen(false); return; }
    const absolute = new URL(url, window.location.origin).toString();
    // Capacitor shell: window.open(_blank) dead-ends the webview and the
    // webview clipboard is unreliable (see nativeFile.js) — hand the link to
    // the OS share sheet instead, which offers the same channels natively.
    if (isNativeApp() && await shareUrlNative(absolute, title || 'Waves Pest Control').catch(() => false)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - rect.right);
    // Prefer opening above the button (the footer sits at the card bottom),
    // but a rail scrolled near the viewport top would push the top options
    // off-screen — and the scroll-closes-menu listener makes them
    // unreachable — so flip below when the space above is too short.
    if (rect.top >= MENU_HEIGHT + 12) {
      setMenuPos({ right, bottom: window.innerHeight - rect.top + 8 });
    } else {
      setMenuPos({ right, top: rect.bottom + 8 });
    }
    setOpen(true);
  };

  const shareTo = async (channel) => {
    const absolute = new URL(url, window.location.origin).toString();
    const text = title || 'Waves Pest Control';
    setOpen(false);
    if (channel === 'facebook') {
      window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(absolute)}`, '_blank', 'noopener,noreferrer');
    } else if (channel === 'twitter') {
      window.open(`https://twitter.com/intent/tweet?url=${encodeURIComponent(absolute)}&text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
    } else if (channel === 'instagram') {
      // No web share intent exists for Instagram: copy the link and open the
      // app/site. Open FIRST (synchronously, keeping the click's popup
      // activation), then report honestly — Instagram sharing depends
      // entirely on the copied URL, so a swallowed copy failure would strand
      // the customer there with nothing to paste and a false "copied" flash.
      window.open('https://www.instagram.com/', '_blank', 'noopener,noreferrer');
      try {
        await navigator.clipboard.writeText(absolute);
        setFlash('Link copied!');
      } catch {
        setFlash("Couldn't copy link");
      }
      setTimeout(() => setFlash(''), 2400);
    } else if (channel === 'email') {
      window.location.href = `mailto:?subject=${encodeURIComponent(text)}&body=${encodeURIComponent(absolute)}`;
    } else if (channel === 'sms') {
      window.location.href = `sms:?body=${encodeURIComponent(`${text} ${absolute}`)}`;
    }
  };

  const options = [
    { key: 'facebook', label: 'Facebook', icon: SHARE_BRAND_ICONS.facebook },
    { key: 'twitter', label: 'Twitter', icon: SHARE_BRAND_ICONS.twitter },
    { key: 'instagram', label: 'Instagram', icon: SHARE_BRAND_ICONS.instagram },
    { key: 'email', label: 'Email', icon: <Icon name="mail" size={15} strokeWidth={2} /> },
    { key: 'sms', label: 'Text message', icon: <Icon name="message" size={15} strokeWidth={2} /> },
  ];

  return (
    <span ref={rootRef} style={{ marginLeft: 'auto', display: 'inline-flex' }}>
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        style={{
          border: 'none', background: 'none', padding: 0, cursor: 'pointer',
          fontSize: 14, fontWeight: 700,
          color: open ? B.glassNavy : PORTAL_SHELL.muted, whiteSpace: 'nowrap',
        }}
      >
        {flash || 'Share'}
      </button>
      {open && menuPos && createPortal(
        // Portaled to <body>: the glass cards carry transform/backdrop-filter,
        // which would otherwise make the card (clipped, horizontally
        // scrolling) the containing block for this fixed-position menu.
        <div
          ref={menuRef}
          role="menu"
          style={{
            position: 'fixed', right: menuPos.right, zIndex: 1200,
            ...(menuPos.bottom != null ? { bottom: menuPos.bottom } : { top: menuPos.top }),
            background: '#fff', border: '1px solid #E7E2D7', borderRadius: 12,
            boxShadow: '0 8px 24px rgba(15,23,42,0.14)', padding: 6, minWidth: 172,
          }}
        >
          {options.map((opt) => (
            <button
              key={opt.key}
              type="button"
              role="menuitem"
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); shareTo(opt.key); }}
              style={{
                display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left',
                padding: '10px 12px', minHeight: 42, borderRadius: 8,
                fontSize: 14, fontWeight: 700, color: B.glassNavy,
              }}
            >
              <span style={{ display: 'inline-flex', width: 18, justifyContent: 'center', flexShrink: 0 }}>{opt.icon}</span>
              {opt.label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </span>
  );
}

// Feed dates arrive in mixed shapes (ISO from Facebook, RFC-822 from the
// RSS/newsletter feeds) — parseDate/fmtDate only handle YYYY-MM-DD, so this
// mirrors the Learn tab's ContentCard: plain Date parse, month + day, no
// year, and nothing rendered when the feed omits or mangles the date.
function formatPostDate(d) {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt)) return null;
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Home-page content row (owner 2026-07-09): one glass section per source —
// Facebook, the Waves blog, Instagram, and the newsletter — each a swipeable
// card rail mirroring the wavespestcontrol.com Social Hub cards (View Post +
// Share, no quote CTA). Hidden entirely while its feed is empty or
// unreachable. Titles are deliberately plain and uniform (owner 2026-07-10
// — reverted the playful set); the icon tile + CTA label carry the "where
// does this go" signal.
function WavesLogoTile({ compact }) {
  return (
    <span style={{
      width: compact ? 30 : 38, height: compact ? 30 : 38, borderRadius: compact ? 8 : 10, flexShrink: 0,
      background: B.wavesBlue, border: '1px solid rgba(4,57,94,0.22)', overflow: 'hidden',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <img src="/waves-logo.png" alt="" style={{ width: '84%', height: '84%', objectFit: 'contain', display: 'block' }} />
    </span>
  );
}

function HomeContentRow({ iconTile, title, posts, compact, ctaLabel }) {
  if (!posts.length) return null;
  return (
    <section data-glass="card" style={{ ...PORTAL_CARD_STYLE, position: 'relative', padding: compact ? 14 : 18 }}>
      <div data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginLeft: 0, minWidth: 0, marginBottom: compact ? 10 : 14 }}>
        {iconTile}
        <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{title}</div>
      </div>
      <div style={{
        display: 'flex', gap: 12, overflowX: 'auto', scrollSnapType: 'x mandatory',
        WebkitOverflowScrolling: 'touch', paddingBottom: 4, scrollbarWidth: 'thin',
      }}>
        {posts.map((post) => (
          <div
            key={post.url}
            data-glass="soft"
            style={{
              // Exactly three cards fill the rail on desktop (owner
              // 2026-07-09); extra posts overflow into the horizontal
              // scroll. Mobile keeps a fixed swipe width.
              flex: compact ? '0 0 180px' : '0 0 calc((100% - 24px) / 3)', scrollSnapAlign: 'start',
              display: 'flex', flexDirection: 'column',
              background: '#fff', border: '1px solid #E7E2D7', borderRadius: 12,
              overflow: 'hidden', position: 'relative',
            }}
          >
            <a href={post.url} target={post.external ? '_blank' : undefined} rel={post.external ? 'noopener noreferrer' : undefined} style={{ display: 'block', textDecoration: 'none' }}>
              {post.image ? (
                // no-referrer: blog images live on wavespestcontrol.com,
                // whose Cloudflare hotlink protection 403s foreign referers.
                <img
                  src={post.image}
                  alt=""
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  style={{ width: '100%', aspectRatio: compact ? '16 / 10' : '4 / 3', objectFit: 'cover', display: 'block' }}
                />
              ) : (
                <div style={{
                  width: '100%', aspectRatio: compact ? '16 / 10' : '4 / 3', display: 'flex',
                  alignItems: 'center', justifyContent: 'center',
                  background: PORTAL_SHELL.soft, color: B.glassNavy,
                }}>
                  <Icon name="waves" size={30} strokeWidth={1.6} />
                </div>
              )}
            </a>
            <div style={{ padding: compact ? '8px 10px 10px' : '10px 12px 12px', display: 'flex', flexDirection: 'column', gap: compact ? 5 : 6, flex: 1 }}>
              {formatPostDate(post.date) && (
                <div style={{ fontSize: 14, color: PORTAL_SHELL.muted }}>
                  {formatPostDate(post.date)}
                </div>
              )}
              {post.title && (
                <div style={{
                  fontSize: 16, fontWeight: 700, color: B.glassNavy, lineHeight: 1.3,
                  display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                }}>{post.title}</div>
              )}
              {post.text && (
                <div style={{
                  fontSize: 16, color: PORTAL_SHELL.body, lineHeight: 1.45,
                  display: '-webkit-box', WebkitLineClamp: post.title ? 2 : (compact ? 2 : 3), WebkitBoxOrient: 'vertical', overflow: 'hidden',
                }}>{post.text}</div>
              )}
              <div style={{ marginTop: 'auto', display: 'flex', alignItems: 'center', gap: 14 }}>
                <a
                  href={post.url}
                  target={post.external ? '_blank' : undefined}
                  rel={post.external ? 'noopener noreferrer' : undefined}
                  style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, textDecoration: 'none' }}
                >
                  {ctaLabel} →
                </a>
                <SharePostButton url={post.url} title={post.title || post.text} />
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// Every tab behind the saved home screen shows this until the account is fresh.
function AccountUpdatingNotice() {
  return (
    <section data-glass="card" role="status" style={{ padding: 20, marginBottom: 16, borderRadius: 14, color: B.glassNavy }}>
      <h2 style={{ fontSize: 20, margin: '0 0 8px' }}>Updating…</h2>
      <p style={{ fontSize: 16, lineHeight: 1.5, margin: 0 }}>We are loading your latest account details. Your plan, billing and settings will open as soon as they arrive.</p>
      {/* Plain tel: and sms: links make no request, so this screen's no-read, no-write rule holds.
          A phone call works where data does not. */}
      <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
        <a href="tel:+19412975749" data-glass-accent="" style={{ ...PORTAL_SECONDARY_ACTION, flex: 1, minHeight: 44, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>Call Waves</a>
        <a href="sms:+19412975749" data-glass-accent="" data-glass-size="primary" style={{ ...PORTAL_PRIMARY_ACTION, flex: 1, minHeight: 44, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>Text Waves</a>
      </div>
    </section>
  );
}

// The saved home screen (customerSaved): what the app paints at once on a weak
// signal while the account loads. It is NOT the portal: no tab, no overlay, no
// read, no write and nothing derived from the account's money. It shows the
// saved profile line and the two saved visit cards from storage, and it makes
// no network request. When the account turns fresh the normal portal mounts
// once and starts every live read exactly once.
function SavedHomeView({ customer, entry, identity, property }) {
  const [reads] = useState(() => readHomeReads(identity, property));
  const next = reads['next-visit'];
  const last = reads['latest-service'];
  const nextVisit = next?.data?.next || null;
  const lastVisit = last?.data?.services?.[0] || null;
  const savedRead = (read) => ({ updatedAt: read?.updatedAt || null, error: '', offline: false, pending: true, refresh: () => {} });
  const address = formatPropertyAddress(entry?.address ? entry : customer);
  const label = entry?.profileLabel || '';
  return (
    <PortalGlassContext.Provider value={true}>
      <div className="portal-root" style={{ minHeight: '100vh', background: 'transparent', fontFamily: FONTS.body, color: PORTAL_SHELL.body }}>
        <div style={{
          background: PORTAL_SHELL.surface, borderBottom: `1px solid ${PORTAL_SHELL.border}`,
          padding: '12px 16px', paddingTop: 'calc(12px + env(safe-area-inset-top, 0px))',
          display: 'flex', alignItems: 'center', gap: 10,
        }}>
          <img src="/waves-logo.png" alt="" style={{ height: 34, width: 'auto', display: 'block', flexShrink: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: PORTAL_SHELL.text, lineHeight: 1.2 }}>Waves</div>
            <div role="status" data-testid="portal-updating" style={{ fontSize: 14, color: PORTAL_SHELL.muted, lineHeight: 1.3 }}>Updating…</div>
          </div>
        </div>
        <main id="portal-main" style={{ maxWidth: 760, margin: '0 auto', padding: '24px 16px 32px', boxSizing: 'border-box' }}>
          <section data-glass="card" style={{ padding: 20, marginBottom: 16, borderRadius: 14, color: B.glassNavy }}>
            <h1 style={{ fontSize: 24, margin: 0 }}>Hello {customer.firstName || 'there'}!</h1>
            {label && <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 4 }}>{label}</div>}
            {address && <div style={{ fontSize: 16, marginTop: 2 }}>{address}</div>}
          </section>
          <AccountUpdatingNotice />
          <SavedPortalRead title="Saved next visit" read={savedRead(next)}>
            <SavedVisitDetails visits={nextVisit ? [nextVisit] : []} />
          </SavedPortalRead>
          <SavedPortalRead title="Saved completed visit" read={savedRead(last)}>
            <SavedVisitDetails visits={lastVisit ? [lastVisit] : []} />
          </SavedPortalRead>
        </main>
      </div>
    </PortalGlassContext.Provider>
  );
}

function SavedVisitDetails({ visits }) {
  if (!visits.length) return <p style={{ fontSize: 16 }}>No saved visits are available.</p>;
  return <ul style={{ paddingLeft: 20, fontSize: 16, lineHeight: 1.6 }}>
    {visits.map(visit => <li key={visit.id} style={{ marginBottom: 12 }}>
      <strong>{visit.serviceType || visit.type || 'Service visit'}</strong>
      {visit.propertyAddress && <div>{visit.propertyAddress}</div>}
      <div>{visit.customerPickBy ? PICK_DAY_LABEL : parseDate(visit.date).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</div>
      {visit.customerPickBy ? (
        <div>Pick a time</div>
      ) : visit.windowStart ? (
        <div>Arrival {formatTime(visit.windowStart)} – {formatTime(arrivalWindowEnd(visit.windowStart))}</div>
      ) : visit.day_only && visit.arrival_note ? (
        /* GATE_DAY_ONLY_PROMISE: the customer was told only the day; the server sends no hour. */
        <div>{visit.arrival_note}</div>
      ) : null}
    </li>)}
  </ul>;
}

// The Google review card stops showing once the customer taps it or dismisses
// it. A tracked click also ends it server-side (review_requests.redirected_at);
// this remembers the untracked bare-link tap and dismissals per completed visit
// in the browser only — no new table.
const REVIEW_CARD_DONE_KEY = 'waves.googleReviewCardDone';
// Keyed by the scheduled visit, which every service record of that visit
// shares; an unlinked legacy record falls back to its own id.
const reviewCardKey = (c) => c.scheduledServiceId || c.serviceRecordId;
function reviewCardDone(serviceRecordId) {
  try { return JSON.parse(localStorage.getItem(REVIEW_CARD_DONE_KEY) || '[]').includes(serviceRecordId); } catch { return false; }
}
function rememberReviewCardDone(serviceRecordId) {
  if (!serviceRecordId) return; // no visit id to remember: the dismissal lasts this session only
  try {
    const ids = JSON.parse(localStorage.getItem(REVIEW_CARD_DONE_KEY) || '[]').filter((id) => id !== serviceRecordId);
    localStorage.setItem(REVIEW_CARD_DONE_KEY, JSON.stringify([...ids, serviceRecordId].slice(-20)));
  } catch { /* storage unavailable — the card just shows again next visit to Home */ }
}

// The pet-name ask's "Not now", per customer, on this device (a convenience: lost storage just asks again).
const PET_NAME_ASK_DONE_KEY = 'waves.petNameAskDone';
function petNameAskDone(customerId) {
  try { return JSON.parse(localStorage.getItem(PET_NAME_ASK_DONE_KEY) || '[]').includes(customerId); } catch { return false; }
}
function rememberPetNameAskDone(customerId) {
  if (!customerId) return;
  try {
    const ids = JSON.parse(localStorage.getItem(PET_NAME_ASK_DONE_KEY) || '[]').filter((id) => id !== customerId);
    localStorage.setItem(PET_NAME_ASK_DONE_KEY, JSON.stringify([...ids, customerId].slice(-20)));
  } catch { /* storage unavailable: the card hides for this visit to Home only */ }
}

function dashboardDaysUntil(nextService) {
  if (!nextService || nextService.customerPickBy) return null;
  return daysUntilEtDate(nextService.date);
}

function dashboardNextDateLabel({ nextServiceStatus, nextService, nextDate }) {
  if (nextServiceStatus === 'loading') return 'Checking schedule';
  if (nextServiceStatus === 'error') return 'Schedule unavailable';
  if (nextService?.customerPickBy) return PICK_DAY_LABEL;
  if (nextDate && !isNaN(nextDate)) {
    return nextDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }
  return 'No visit scheduled';
}

function isReadOnlyVisitCustomer(customer) {
  return !!(customer?.cancelled || isViewOnlyContact(customer));
}

function customerPickDeadlineNote(pickBy, { canPickNow = true, nowMs = Date.now() } = {}) {
  const at = new Date(pickBy);
  const label = formatPickBy(pickBy);
  if (!Number.isNaN(at.getTime()) && at.getTime() <= nowMs) {
    return canPickNow
      ? `The pick-by time passed (${label}). You can still pick a time now, or overnight we'll book the best open time and text you 3 days before.`
      : `The pick-by time passed (${label}). Overnight we'll book the best open time and text you 3 days before.`;
  }
  return canPickNow
    ? `Pick a new time by ${label}. If you don't, we'll book the best open time and text you 3 days before.`
    : `The pick-by time is ${label}. If no time is picked, we'll book the best open time and text you 3 days before.`;
}

function CustomerPickDeadlineNote({ pickBy, canPickNow = true }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const at = new Date(pickBy).getTime();
    if (Number.isNaN(at)) return undefined;
    const remaining = at - Date.now();
    if (remaining <= 0) return undefined;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(remaining, 2147483647));
    return () => clearTimeout(timer);
  }, [pickBy, tick]);
  return <>{customerPickDeadlineNote(pickBy, { canPickNow })}</>;
}

function renderDashboardNextVisitMeta(nextService, customer, muted) {
  if (!nextService) return null;
  if (nextService.customerPickBy) {
    const canPickNow = Boolean(nextService.rescheduleUrl && !isReadOnlyVisitCustomer(customer));
    return (
      <>
        <div style={{ marginTop: 2, fontSize: 14, color: muted }}>Pick a time</div>
        <div style={{ fontSize: 14, color: '#92400E', marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#FFFBEB', border: '1px solid #FDE68A' }}>
          <CustomerPickDeadlineNote pickBy={nextService.customerPickBy} canPickNow={canPickNow} />
        </div>
      </>
    );
  }
  if (nextService.windowStart) {
    return (
      <div style={{ marginTop: 2, fontSize: 14, color: muted }}>
        {formatTime(nextService.windowStart)} - {formatTime(arrivalWindowEnd(nextService.windowStart))}
      </div>
    );
  }
  if (nextService.day_only && nextService.arrival_note) {
    return (
      <div data-testid="next-visit-day-only-note" style={{ marginTop: 2, fontSize: 14, color: muted }}>
        {nextService.arrival_note}
      </div>
    );
  }
  return null;
}

function renderDashboardPickLink(nextService, customer, buttonStyle) {
  if (!nextService?.rescheduleUrl || isReadOnlyVisitCustomer(customer)) return null;
  return (
    <PortalSpaLink href={nextService.rescheduleUrl} data-glass-accent="" data-glass-size="primary" style={{
      ...buttonStyle,
      textDecoration: 'none',
      position: 'relative',
    }}>Pick a time</PortalSpaLink>
  );
}

function renderDashboardPickBar(nextService, customer, primaryStyle, secondaryStyle, onOpenPrepPhotos) {
  const pickLink = renderDashboardPickLink(nextService, customer, primaryStyle);
  const prepBtn = nextService?.prepPhotos?.eligible ? (
    <button type="button" onClick={() => onOpenPrepPhotos(nextService.id)} data-glass-accent="" style={{
      ...secondaryStyle,
      position: 'relative',
    }}>Send photos</button>
  ) : null;
  if (!pickLink && !prepBtn) return null;
  return (
    <div style={{ padding: 20, display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
      {pickLink}
      {prepBtn}
    </div>
  );
}

function DashboardTab({ customer, refreshCustomer, onSwitchTab, onOpenPlanService, onOpenPets, onOpenAccess, onRescheduleRequest, properties = [], activePropertyId, selectedProperty = null, onSavedScopeUnavailable, focusRequestId }) {
  // Saved-property scope: the entry this tab shows, for the scope-echo check.
  const dashboardEntry = properties.find((p) => p.id === (activePropertyId || customer?.id)) || null;
  const dashboardSavedScope = properties.some((p) => p.key);
  // A NON-primary saved property is selected: the protection score and the
  // local alerts describe the PRIMARY address (customer-keyed reads, the
  // primary's ZIP) — withheld here rather than shown as house B's
  // (uncapped codex r1t P1). Next visit, tracker and last visit follow the
  // selection; the plan recommendations are plan-wide.
  // Shown only once the selected entry is CONFIRMED the profile's primary (or
  // a row-less profile, its own primary). A selection with no listed entry
  // (the list read failed while /auth/me resolved a house; a house retired
  // mid-session before the re-read; a closed profile) is withheld too
  // (uncapped codex r1x P1) — never the primary's facts under an unconfirmed
  // house. Profile mode (no selection, no saved entries) shows them as today.
  const entryConfirmedPrimary = !!dashboardEntry && (dashboardEntry.isPrimaryProperty === true || !dashboardEntry.propertyId);
  const dashboardSecondarySelection = !!(selectedProperty || dashboardSavedScope) && !entryConfirmedPrimary;
  const compact = useIsMobile(720);
  const nextRead = usePortalRead('next-visit', () => api.getNextService());
  // A next visit scoped to a different house than Home shows is stale (the
  // office retired the shown house, or the gate flipped): re-read the
  // property list and withhold the card's actions until the label follows.
  const dashboardSelectionNamed = (selectedProperty && selectedProperty.propertyId) || null;
  // Read by the satisfaction load below (a one-shot effect): the scope Home
  // showed when the response arrives, not when the effect was declared.
  const pendingScopeRef = useRef({ entry: null, saved: false, named: false, refresh: null });
  pendingScopeRef.current = { entry: dashboardEntry, saved: dashboardSavedScope, named: dashboardSelectionNamed, refresh: onSavedScopeUnavailable };
  const nextScopeStale = scopeEchoMismatch(nextRead.data?.propertyScope, dashboardEntry, dashboardSavedScope, dashboardSelectionNamed);
  useEffect(() => { if (nextScopeStale && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [nextScopeStale, onSavedScopeUnavailable]);
  const nextService = nextScopeStale ? null : (nextRead.data?.next || null);
  // The Add-to-Calendar button hides itself once the arrival window closes,
  // but an idle dashboard never rerenders to notice. Fire a one-shot timer at
  // the deadline so the button disappears on its own (codex #3249 r4 P2).
  const [calendarWindowTick, setCalendarWindowTick] = useState(0);
  useEffect(() => {
    const endsAt = calendarLinkEndsAt(nextService);
    if (!nextService?.calendarUrl || !endsAt) return undefined;
    const ms = endsAt.getTime() - Date.now();
    if (ms <= 0) return undefined;
    // setTimeout saturates past ~24.8 days; the window is hours away, but
    // clamp so a far-future visit can't wrap to an immediate fire.
    const timer = setTimeout(() => setCalendarWindowTick(t => t + 1), Math.min(ms, 2147483647));
    return () => clearTimeout(timer);
    // calendarWindowTick is a dependency ON PURPOSE: when the delay saturates
    // the setTimeout ceiling the timer fires early, and without re-running
    // here it would never be rescheduled toward the real deadline (codex r5).
  }, [nextService, calendarWindowTick]);
  const nextServiceStatus = nextRead.error ? 'error' : nextRead.data ? 'ready' : 'loading';
  const [confirmingVisit, setConfirmingVisit] = useState(false);
  // Visit prep photos, app entry (GATE_VISIT_PREP_PHOTOS): the sheet mounts
  // as a separate component (VisitPrepPhotoSheet) rather than growing this
  // file further — see its own header. The button only shows while the
  // server's own eligibility says so (nextService.prepPhotos.eligible),
  // never inferred client-side.
  // The visit id the sheet was opened for, not a bare boolean: the sheet is
  // open only while the card still shows THAT visit, so a refresh that
  // drops it (A → none → B) can never reopen the sheet for B on its own
  // (Codex #5306 r3 P2).
  const [visitPrepSheetFor, setVisitPrepSheetFor] = useState(null);
  // Forget it as soon as the card shows anything else, so even the same
  // visit coming back after a gap does not reopen the sheet by itself.
  useEffect(() => {
    if (visitPrepSheetFor != null && String(nextService?.id ?? '') !== String(visitPrepSheetFor)) {
      setVisitPrepSheetFor(null);
    }
  }, [nextService?.id, visitPrepSheetFor]);
  const [stats, setStats] = useState(null);
  const [statsStatus, setStatsStatus] = useState('loading');
  const [balance, setBalance] = useState(null);
  const [balanceStatus, setBalanceStatus] = useState('loading');
  // One read for the first load and for "Tap to retry" on the Home balance tile.
  const loadBalance = useCallback(() => {
    setBalanceStatus('loading');
    return api.getBalance()
      .then((d) => { setBalance(d); setBalanceStatus('ready'); })
      .catch((err) => { console.error(err); setBalanceStatus('error'); });
  }, []);
  // The selected house's last visit (server-scoped; a no-op off the gate).
  const lastRead = usePortalRead('latest-service', () => api.getServices({ limit: 1, propertyScoped: 1 }));
  // The read echoes the selection it was scoped to; a mismatch (the selected
  // house retired while Home was open — the server fell back to the primary)
  // withholds the card and its report link, exactly like the next visit
  // (uncapped codex r1v P1).
  const lastScopeStale = scopeEchoMismatch(lastRead.data?.propertyScope, dashboardEntry, dashboardSavedScope, dashboardSelectionNamed);
  useEffect(() => { if (lastScopeStale && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [lastScopeStale, onSavedScopeUnavailable]);
  const lastService = lastScopeStale ? null : (lastRead.data?.services?.[0] || null);
  const { preview: reportPreview, openPagePreview: openReportPage, openPdfPreview: openReportPdf, closePreview: closeReportPreview } = useReportPreview(
    () => showCustomerAlert('Could not open this report. Please try again.'),
    homeReportKey(lastService?.id, lastRead.saved ? null : lastService, activePropertyId),
  );
  // Misting system card (dark behind GATE_MOSQUITO_MISTING: gate off = { system: null }).
  // A loading or failed read renders nothing.
  const mistingRead = usePortalRead('misting-system', () => api.getMistingSystem());
  const mistingScopeStale = scopeEchoMismatch(mistingRead.data?.propertyScope, dashboardEntry, dashboardSavedScope, dashboardSelectionNamed);
  useEffect(() => { if (mistingScopeStale && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [mistingScopeStale, onSavedScopeUnavailable]);
  const mistingSystem = mistingScopeStale ? null : (mistingRead.data?.system || null);
  // Yard Wrapped card (dark behind GATE_YARD_WRAPPED: gate off, outside Dec 1 - Jan 31 or no card = { enabled: false }).
  // A card served under another house than Home shows is dropped, like the misting card.
  const yardWrappedRead = usePortalRead('yard-wrapped', () => api.getYardWrapped());
  const yardWrappedScopeStale = scopeEchoMismatch(yardWrappedRead.data?.propertyScope, dashboardEntry, dashboardSavedScope, dashboardSelectionNamed);
  useEffect(() => { if (yardWrappedScopeStale && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [yardWrappedScopeStale, onSavedScopeUnavailable]);
  const yardWrapped = yardWrappedScopeStale ? null : (yardWrappedRead.data || null);
  // Pet-name ask (dark behind GATE_PET_NAME_TEXT: the server answers { ask: false } unless the pet-named visit text
  // is live for a member with no usable name on file). Pets are the profile's, so a secondary house shows no ask.
  const petNameAskRead = usePortalRead('pet-name-ask', () => api.getPetNameAsk());
  const [petNameAskHidden, setPetNameAskHidden] = useState(() => petNameAskDone(customer?.id));
  const showPetNameAsk = petNameAskRead.data?.ask === true && !petNameAskHidden && !dashboardSecondarySelection;
  // The server works out the next mist when it is read. Re-read just after that time passes, so a
  // Home left open never keeps showing a mist that already ran (the card shows "—" meanwhile).
  const mistingNextAt = mistingSystem?.nextMistAt || null;
  const refreshMisting = mistingRead.refresh;
  useEffect(() => {
    const at = mistingNextAt ? new Date(mistingNextAt).getTime() : NaN;
    if (!Number.isFinite(at)) return undefined;
    const timer = setTimeout(() => { void refreshMisting(); }, Math.min(Math.max(at - Date.now(), 0) + 1000, 2147483647));
    return () => clearTimeout(timer);
  }, [mistingNextAt, refreshMisting]);
  const lastServiceStatus = lastRead.error ? 'error' : lastRead.data ? 'ready' : 'loading';
  const [reviewCard, setReviewCard] = useState(null);
  const [reviewCardStatus, setReviewCardStatus] = useState('loading');
  const [referralStats, setReferralStats] = useState(null);
  const [referralStatsStatus, setReferralStatsStatus] = useState('loading');
  // Authoritative billing mode from the autopay response — /auth/me still
  // supplies monthlyRate for per-application customers, and labeling that
  // "Monthly rate" contradicts both My Plan and the billing contract.
  const [billingMode, setBillingMode] = useState(null);
  // Server-resolved lane verdict for NULL modes (non_monthly_billing) — the
  // cron skips resolver-non-monthly rows, so the summary must not advertise
  // a monthly plan charge for them (Codex r10).
  const [resolvedNonMonthly, setResolvedNonMonthly] = useState(false);
  // 'loading' | 'ready' | 'error' — the At-a-Glance tile must not fall back
  // to a "Monthly rate" label before the mode resolves (false for
  // per-visit/per-application customers), nor forever when the load fails.
  const [billingModeStatus, setBillingModeStatus] = useState('loading');
  const loadAutopay = useCallback(() => api.getAutopay()
    .then((d) => {
      setBillingMode(d?.billing_mode || null);
      setResolvedNonMonthly(d?.non_monthly_billing === true);
      setBillingModeStatus('ready');
    })
    .catch(() => setBillingModeStatus('error')), []);
  useEffect(() => { void loadAutopay(); }, [loadAutopay]);
  useRegisterPortalRefresh(() => Promise.allSettled([loadBalance(), loadAutopay()]));
  const [reviewCardDismissed, setReviewCardDismissed] = useState(false);
  // Home-page content rows (owner 2026-07-09) — Facebook and Instagram
  // (same public feed the wavespestcontrol.com Social Hub renders), the
  // Waves blog, and the newsletter. Best-effort: an empty/failed feed just
  // hides its row.
  const [facebookPosts, setFacebookPosts] = useState([]);
  const [instagramPosts, setInstagramPosts] = useState([]);
  const [blogPosts, setBlogPosts] = useState([]);
  const [newsletterPosts, setNewsletterPosts] = useState([]);
  const lawnHealth = useLawnHealth(customer.id, { currentEntry: dashboardEntry, savedScope: dashboardSavedScope, selectedPropertyId: dashboardSelectionNamed, onSavedScopeUnavailable });
  // Under a NON-primary selection the lawn read is customer-keyed unless the
  // server resolved it to the shown house (GATE_LAWN_PROPERTY_HISTORY +
  // the session property — app property scope, PR 4): its echo must name
  // this entry, exactly like the next/last reads.
  // The hook withholds a mismatched echo for every consumer (scopeStale); here
  // only "did the server resolve the lawn to the shown house" remains.
  const lawnScopedToShownHouse = !!(dashboardEntry?.propertyId && lawnHealth.propertyScope?.enabled && !lawnHealth.scopeStale
    && String(lawnHealth.propertyScope.propertyId || '') === String(dashboardEntry.propertyId));
  // Unified Property Score (GATE_PROPERTY_SCORE) — null until the gate is on
  // and the load succeeds, so the card costs nothing while dark.
  const propertyScore = usePropertyScore(!isContactSession(customer));
  const [offersReloadKey, setOffersReloadKey] = useState(0);
  const propertyRecommendations = usePropertyRecommendations(canUseSavedCardWallet(customer), offersReloadKey);
  const handleOfferCardSaved = () => { void loadAutopay(); };
  const handleOfferPurchased = () => {
    if (typeof refreshCustomer === 'function') Promise.resolve(refreshCustomer()).catch(() => {});
    setOffersReloadKey((k) => k + 1);
    void nextRead.refresh();
    void loadBalance();
    void loadAutopay();
  };
  const propertyAlerts = usePropertyAlerts();
  const tier = TIER[customer.tier];
  // 0% is not a perk — the At-a-Glance sub shows the plan name instead of
  // advertising "0% discount" (eyeball 07-12). >0% keeps the discount line.
  // Plan name comes from the membership resolver, not raw customer.tier —
  // non-membership sentinels (Commercial, One-Time) must not render as
  // "WaveGuard Commercial".
  const atGlanceTierName = resolveActiveTierName(customer);
  const tierDiscountSub = tier?.discount && tier.discount !== '0%'
    ? `${tier.discount} discount`
    : atGlanceTierName ? `WaveGuard ${atGlanceTierName}` : 'recurring plan';
  const annualPrepay = customer.annualPrepay || null;
  const annualPrepayLabel = annualPrepayStatusLabel(annualPrepay);
  const annualPrepayLine = annualPrepayTermLine(annualPrepay);

  useEffect(() => {
    api.getServiceStats()
      .then(d => {
        setStats(d);
        setStatsStatus('ready');
      })
      .catch(err => {
        console.error(err);
        setStatsStatus('error');
      });
    loadBalance();
    api.getGoogleReviewCard().then(d => {
      // A card served under another house than Home shows (the echo
      // disagrees with the entry) is not asked — the selection is re-read
      // instead (GitHub codex r11 P2). Same rule as the next/last reads.
      const { entry, saved, named, refresh } = pendingScopeRef.current;
      if (scopeEchoMismatch(d.propertyScope, entry, saved, named)) {
        if (typeof refresh === 'function') Promise.resolve(refresh()).catch(() => {});
      } else if (d.card && !reviewCardDone(reviewCardKey(d.card))) setReviewCard(d.card);
      setReviewCardStatus('ready');
    }).catch(err => {
      // No error UI: the review card only exists when the server offers one,
      // so a failed load safely renders nothing.
      console.error(err);
      setReviewCardStatus('error');
    });
    api.getReferrals().then(d => {
      if (d?.stats) setReferralStats({
        ...d.stats,
        // Server-authoritative figures so the dashboard never disagrees with
        // the Refer tab. No $25 fallback: a missing or zero reward means the
        // program currently grants nothing we can promise.
        totalEarned: d.totalEarned != null ? Number(d.totalEarned) / 100 : 0, // dollars
        // A member at the yearly limit (Step 2) is promised nothing on the dashboard either.
        rewardPerReferral: d.capReached === true ? 0 : Number(d.rewardPerReferral) || 0,
      });
      setReferralStatsStatus('ready');
    }).catch(err => {
      // Decorative here (the $ figure on the Refer quick action) — the
      // action stays visible with neutral copy rather than a made-up figure.
      console.error(err);
      setReferralStatsStatus('error');
    });
    fetch(`${API_BASE}/public/social-feed`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const byPlatform = (platform) => (d?.posts || [])
          .filter((p) => p.platform === platform && p.postUrl)
          .slice(0, 6);
        setFacebookPosts(byPlatform('facebook'));
        setInstagramPosts(byPlatform('instagram'));
      })
      .catch(() => {});
    api.getBlogPosts()
      .then((d) => setBlogPosts((d?.posts || []).filter((p) => p.link).slice(0, 6)))
      .catch(() => {});
    api.getNewsletterPosts()
      .then((d) => setNewsletterPosts((d?.posts || []).filter((p) => p.link).slice(0, 6)))
      .catch(() => {});
  }, [loadBalance]);

  // position:relative lets the glass specular pseudo-elements anchor to each
  // card; inert without the glass theme mounted (no offsets, no stacking context).
  const card = { ...PORTAL_CARD_STYLE, position: 'relative' };
  const muted = PORTAL_SHELL.muted;
  // Whisper-white like every other tab — the warm PORTAL_SHELL.page wash
  // read as the old theme on the glass scene (portal is glass-only).
  const subtle = GLASS_SUBTLE;
  const dashboardLabel = CUSTOMER_SECTION_LABEL;
  const dashboardActionCard = {
    border: `1px solid ${PORTAL_SHELL.border}`,
    borderRadius: 8,
    background: subtle,
    padding: compact ? 10 : 14,
    textAlign: compact ? 'center' : 'left',
    cursor: 'pointer',
    minHeight: compact ? 66 : 86,
    fontFamily: FONTS.body,
    display: 'flex',
    flexDirection: 'column',
    alignItems: compact ? 'center' : 'flex-start',
    justifyContent: compact ? 'center' : 'flex-start',
    gap: compact ? 6 : 8,
    boxShadow: 'none',
    position: 'relative',
  };
  const dashboardSecondaryButton = {
    ...PORTAL_SECONDARY_ACTION,
    padding: '11px 18px',
    fontSize: 14,
  };
  const dashboardPrimaryButton = {
    ...PORTAL_PRIMARY_ACTION,
    padding: '11px 18px',
    fontSize: 14,
    position: 'relative',
  };
  if (nextRead.offline) {
    return <>
      <SavedPortalRead title="Saved next visit" titleAs="h1" read={nextRead}>
        {nextService ? <SavedVisitDetails visits={[nextService]} /> : <p style={{ fontSize: 16 }}>{nextRead.data ? 'No upcoming visit was listed when last checked.' : 'Open Home while connected to load your next visit.'}</p>}
      </SavedPortalRead>
      <SavedPortalRead title="Saved completed visit" read={lastRead}>
        {lastService ? <SavedVisitDetails visits={[lastService]} /> : <p style={{ fontSize: 16 }}>{lastRead.data ? 'No completed visit was listed when last checked.' : 'Open Home while connected to load your latest visit.'}</p>}
      </SavedPortalRead>
    </>;
  }

  const balanceReady = balanceStatus === 'ready' && !!balance;
  const balancePending = balanceStatus === 'loading';
  const balanceError = balanceStatus === 'error';
  const currentBalance = balanceReady ? Number(balance.currentBalance || 0) : 0;
  const hasBalance = balanceReady && currentBalance > 0;
  const nextDate = nextService ? parseDate(nextService.date) : null;
  const daysUntilNextService = dashboardDaysUntil(nextService);
  const nextServiceReady = nextServiceStatus === 'ready';
  const nextDateLabel = dashboardNextDateLabel({ nextServiceStatus, nextService, nextDate });
  const onBalanceTap = balanceError ? loadBalance : () => onSwitchTab?.('billing');
  const balanceLabel = balancePending
    ? 'Checking balance'
    : balanceError
      ? 'Billing unavailable'
      : hasBalance ? 'Balance due' : 'Account current';
  const balanceValue = balancePending
    ? '...'
    : balanceError
      ? 'Tap to retry'
      : `$${currentBalance.toFixed(2)}`;
  const billingSub = balancePending
    ? 'Checking...'
    : balanceError
      ? 'Tap to view'
      : hasBalance ? `$${currentBalance.toFixed(2)} due` : (annualPrepayLabel || 'All current');
  // Only advertise a reward the server confirms — while loading, on error,
  // or when the program reports zero, a hardcoded $25 would promise money
  // the current offer may not provide.
  const referralReward = referralStatsStatus === 'ready'
    ? Number(referralStats?.rewardPerReferral) || 0
    : 0;
  const quickActions = [
    { icon: 'wrench', label: 'Request', sub: 'New service', action: () => onSwitchTab?.('request') },
    { icon: 'chat', label: 'Text us', sub: 'Text the team', action: () => { window.location.href = 'sms:+19412975749'; } },
    { icon: 'card', label: hasBalance ? 'Pay now' : 'Billing', sub: billingSub, action: () => onSwitchTab?.('billing') },
    { icon: 'gift', label: 'Refer', sub: referralReward > 0 ? `$${Number.isInteger(referralReward) ? referralReward : referralReward.toFixed(2)} credit` : 'View details', action: () => onSwitchTab?.('refer') },
  ];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {reportPreview && <DocumentPreviewOverlay preview={reportPreview} onClose={closeReportPreview} onError={() => showCustomerAlert('Could not save this report. Please try again.')} />}
      {/* Service-day tracker leads the dashboard (owner ruling 2026-08-14):
          on the day of service, where the tech is matters more than the
          greeting. ServiceTracker renders null on every other day, so
          non-service-day layout is unchanged. */}
      <ServiceTracker currentEntry={dashboardEntry} savedScope={dashboardSavedScope} selectedProperty={selectedProperty} onSavedScopeUnavailable={onSavedScopeUnavailable} onOpenAccess={onOpenAccess} onOpenPets={onOpenPets} onReschedule={onRescheduleRequest} />

      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {(() => {
                // Use the shared membership resolver so a non-member tier
                // (e.g. the flat-commercial 'Commercial' sentinel) does NOT
                // render a "WaveGuard …" badge.
                const activeTierName = resolveActiveTierName(customer);
                if (!activeTierName) return null;
                return (
                  <div data-gt="eyebrow" style={{
                    display: 'inline-flex', alignItems: 'center', gap: 8,
                    color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
                  }}>
                    <Icon name="shield" size={14} strokeWidth={2} />
                    WaveGuard {activeTierName}
                  </div>
                );
              })()}
              {/* The eyebrow role forces the sheet grey; pending prepay keeps its
                  warning colour, so the role is dropped there (the inline styles
                  already spell out the eyebrow type). */}
              {annualPrepay && (
                <div data-gt={annualPrepay.status === 'payment_pending' ? undefined : 'eyebrow'} style={{
                  display: 'inline-flex', alignItems: 'center', gap: 8,
                  color: annualPrepay.status === 'payment_pending' ? '#9A3412' : PORTAL_SHELL.muted,
                  fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
                }}>
                  <Icon name="card" size={14} strokeWidth={2} />
                  {annualPrepayLabel}
                </div>
              )}
            </div>
            <h1 style={{
              margin: '12px 0 8px',
              color: B.glassNavy,
              fontSize: compact ? 28 : 34,
              lineHeight: 1.1,
              letterSpacing: 0,
            }}>
              Hello {customer.firstName || 'there'}!
            </h1>
          </div>
          {/* Same glass chip as the quick actions — the opaque #FFF7ED panel
              read as a peach block over the hero. The amber label carries
              the "due" signal. */}
          <button type="button" data-glass="chip" onClick={onBalanceTap} style={{
            minWidth: compact ? '100%' : 180,
            padding: '14px 16px',
            borderRadius: 8,
            background: GLASS_SUBTLE,
            border: '1px solid rgba(255,255,255,0.65)',
            cursor: 'pointer',
            // A long-press on iOS selected the label + amount (blue bars).
            userSelect: 'none',
            WebkitUserSelect: 'none',
            textAlign: 'left',
            fontFamily: FONTS.body,
          }}>
            <div style={{ fontSize: 14, color: balanceReady ? (hasBalance ? '#9A3412' : B.glassNavy) : muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
              {balanceLabel}
            </div>
            <div style={{ marginTop: 3, fontSize: 24, fontWeight: 700, color: B.glassNavy }}>
              {balanceValue}
            </div>
          </button>
        </div>

      </section>

      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'minmax(0, 1.35fr) minmax(280px, .65fr)', gap: 16, alignItems: 'start' }}>
        {nextRead.saved ? (
          <SavedPortalRead title="Saved next visit" read={nextRead}>
            <SavedVisitDetails visits={nextService ? [nextService] : []} />
          </SavedPortalRead>
        ) : <section data-glass="card" style={{ ...card, overflow: 'hidden' }}>
          <div style={{ padding: 20, borderBottom: '1px solid #E7E2D7', display: 'flex', justifyContent: 'space-between', gap: 16 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', minWidth: 0 }}>
              <div style={{ minWidth: 0 }}>
                <div data-glass="chip" style={dashboardLabel}><Icon name="calendar" size={14} strokeWidth={2} />Next Visit</div>
                <div style={{ marginTop: 8, fontSize: 26, fontWeight: 700, color: B.glassNavy }}>{nextDateLabel}</div>
                <div style={{ marginTop: 6, fontSize: 15, fontWeight: 700, color: B.glassNavy }}>
                  {nextService?.serviceType || 'Request service when you need us.'}
                </div>
                {renderDashboardNextVisitMeta(nextService, customer, muted)}
              </div>
            </div>
            {daysUntilNextService != null && (
              <div style={{ textAlign: 'center', minWidth: 76 }}>
                <div style={{ fontSize: 34, fontWeight: 700, color: B.glassNavy, lineHeight: 1 }}>
                  {daysUntilNextService}
                </div>
                <div style={{ marginTop: 4, fontSize: 14, color: muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>days</div>
              </div>
            )}
          </div>
          {nextService?.customerPickBy ? (
            renderDashboardPickBar(nextService, customer, dashboardPrimaryButton, dashboardSecondaryButton, setVisitPrepSheetFor)
          ) : nextService ? (
            <div style={{ padding: 20, display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
              {!nextService.customerConfirmed ? (
                <button type="button" disabled={confirmingVisit} onClick={async () => {
                  if (confirmingVisit) return;
                  setConfirmingVisit(true);
                  try {
                    await api.confirmAppointment(nextService.id, { date: nextService.date, windowStart: nextService.windowStart });
                    await nextRead.refresh();
                  } catch (err) {
                    console.error(err);
                    showCustomerAlert(whenOffline('Could not confirm this visit. Please try again.'));
                  } finally {
                    setConfirmingVisit(false);
                  }
                }} data-glass-accent="" data-glass-size="primary" style={{
                  ...dashboardPrimaryButton,
                  ...(confirmingVisit ? { opacity: 0.6, cursor: 'default' } : {}),
                }}>
                  {confirmingVisit ? 'Confirming…' : 'Confirm Visit'}
                </button>
              ) : (
                <span style={{
                  padding: '11px 18px', borderRadius: 8, background: GLASS_SUBTLE,
                  color: B.glassNavy, fontSize: 14, fontWeight: 700,
                }}>Confirmed</span>
              )}
              {/* Self-serve first: the visit's tokenized reschedule page
                  (same one the reminder texts link). SMS-to-office only for
                  legacy rows without a token. */}
              <PortalSpaLink href={nextService.rescheduleUrl || `sms:+19412975749?body=Hi Waves, I'd like to reschedule my ${nextService.serviceType || 'service'} visit.`} data-glass-accent="" style={{
                ...dashboardSecondaryButton,
                textDecoration: 'none',
                position: 'relative',
              }}>Reschedule</PortalSpaLink>
              {/* Tokenized .ics from the public appointment page — drops the
                  visit (2-hour arrival window) into the phone's calendar.
                  Server nulls calendarUrl for every case the route would 404
                  (gate dark, pre-token row, no window, window elapsed), so no
                  fallback needed here. */}
              {/* The dashboard fetches the next visit once, so a page left
                  open past the arrival window would keep a calendarUrl the
                  .ics route now 404s. Re-check the window client-side on each
                  render against the same 2-hour promise (codex r3 P2). */}
              {nextService.calendarUrl && calendarLinkStillLive(nextService) && (
                <button type="button" onClick={() => {
                  downloadCalendarIcs(nextService.calendarUrl).catch(() => {
                    showCustomerAlert('Could not download the calendar file. Please try again.');
                  });
                }} data-glass-accent="" style={{
                  ...dashboardSecondaryButton,
                  position: 'relative',
                }}>Add to Calendar</button>
              )}
              {/* GATE_VISIT_PREP_PHOTOS (dark): shown only when the server's
                  own eligibility says this visit currently takes photos —
                  the same rule the appointment page's own block uses. */}
              {nextService.prepPhotos?.eligible && (
                <button type="button" onClick={() => setVisitPrepSheetFor(nextService.id)} data-glass-accent="" style={{
                  ...dashboardSecondaryButton,
                  position: 'relative',
                }}>Send photos</button>
              )}
            </div>
          ) : nextServiceReady ? (
            <div style={{ padding: 20 }}>
              <button type="button" onClick={() => onSwitchTab?.('request')} data-glass-accent="" data-glass-size="primary" style={{
                ...dashboardPrimaryButton,
              }}>
                Request Service
              </button>
            </div>
          ) : (
            <div style={{ padding: 20, color: muted, fontSize: 14, lineHeight: 1.5 }}>
              {{ loading: 'Checking your upcoming visits...', error: 'We could not load your schedule right now.' }[nextServiceStatus]}
              <div hidden={nextServiceStatus !== 'error'} style={{ marginTop: 12 }}>
                <button type="button" onClick={() => { void nextRead.refresh(); }} data-glass-accent="" style={dashboardSecondaryButton}>Try again</button>
              </div>
            </div>
          )}
        </section>}

        {/* GATE_VISIT_PREP_PHOTOS (dark): fixed-position overlay, so its
            place in the tree doesn't affect layout. `photosRemaining`
            defaults to the form's own full allowance when the read hasn't
            landed yet — VisitPrepPhotoForm re-derives the real cap from it,
            and the button itself only shows once eligible is true. */}
        {nextService && (
          <VisitPrepPhotoSheet
            open={visitPrepSheetFor != null && String(visitPrepSheetFor) === String(nextService.id)}
            onClose={() => setVisitPrepSheetFor(null)}
            scheduledServiceId={nextService.id}
            photosRemaining={nextService.prepPhotos?.photosRemaining}
            onSent={() => { void nextRead.refresh(); }}
          />
        )}

        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={dashboardLabel}><Icon name="chart" size={14} strokeWidth={2} />At a glance</div>
          <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Billing, visits, and membership in one place.</div>
          <div style={{ display: 'grid', gap: 12, marginTop: 14 }}>
            {[
              resolveDashboardBillingTile({ annualPrepay, annualPrepayLine, billingMode, resolvedNonMonthly, billingModeStatus, monthlyRate: customer.monthlyRate, tierDiscountSub }),
              {
                label: 'Services YTD',
                value: statsStatus === 'loading' ? '...' : stats?.servicesYTD ?? '—',
                sub: statsStatus === 'error'
                  ? 'Unavailable right now'
                  : weedTreatmentsLine(stats) || 'completed visits',
              },
              { label: 'Member since', value: customer.memberSince ? fmtDate(customer.memberSince, { month: 'short', year: 'numeric' }) : '—', sub: 'active customer' },
            ].map(item => (
              <div key={item.label} style={{ display: 'flex', justifyContent: 'space-between', gap: 14, alignItems: 'baseline', borderBottom: '1px solid #E7E2D7', paddingBottom: 10 }}>
                <div>
                  <div style={{ fontSize: 14, color: muted }}>{item.label}</div>
                  <div style={{ fontSize: 14, color: '#475569', marginTop: 1 }}>{item.sub}</div>
                </div>
                <div style={{ fontSize: 18, fontWeight: 700, color: B.glassNavy }}>{item.value}</div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* The next visit and its Reschedule lead and the shortcuts follow
          (owner pick 1A, UI audit 2026-11-02): above it, they pushed
          Reschedule under the phone's bottom bar. 2-up on phones: four
          columns squeezed the chips to ~66px on 320-390px viewports. */}
      <div style={{ display: 'grid', gridTemplateColumns: compact ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))', gap: compact ? 8 : 10 }}>
        {quickActions.map((item) => (
          <button key={item.label} type="button" onClick={item.action} data-glass="chip" style={dashboardActionCard}>
            <ShellIconTile icon={item.icon} size={compact ? 30 : 34} />
            <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, lineHeight: 1.15 }}>{item.label}</div>
            {!compact && <div style={{ marginTop: 2, fontSize: 14, color: muted }}>{item.sub}</div>}
          </button>
        ))}
      </div>

      {/* Open requests sit right under the shortcuts, above the social, blog
          and newsletter rows. The card renders nothing when none are open. */}
      <MyRequestsCard focusRequestId={focusRequestId} />

      {mistingSystem && <MistingSystemCard system={mistingSystem} cardStyle={card} muted={muted} />}

      {/* Yard Wrapped (dark behind GATE_YARD_WRAPPED: the card renders nothing until the server says enabled). */}
      <YardWrappedCard data={yardWrapped} cardStyle={card} />

      {showPetNameAsk && (
        <PetNameAskCard
          cardStyle={card}
          onAdd={() => onOpenPets?.()}
          onNotNow={() => { rememberPetNameAskDone(customer?.id); setPetNameAskHidden(true); }}
        />
      )}

      {dashboardSecondarySelection ? (
        <section data-glass="card" style={{ ...card, padding: compact ? 18 : 22 }} data-testid="home-primary-facts-notice">
          <div style={{ fontSize: 14, color: muted, lineHeight: 1.5 }}>
            {lawnScopedToShownHouse
              ? 'Your protection score and local alerts are shown for your primary address. Switch to that property to see them.'
              : 'Your protection score, lawn health and local alerts are shown for your primary address. Switch to that property to see them.'}
          </div>
        </section>
      ) : (
        <PropertyScoreCard data={propertyScore} compact={compact} />
      )}

      <RecommendationsCard data={propertyRecommendations} onCardSaved={handleOfferCardSaved} onPurchased={handleOfferPurchased} />

      {!dashboardSecondarySelection && <PropertyAlertsCard data={propertyAlerts} />}

      {reviewCardStatus === 'ready' && reviewCard && !reviewCardDismissed && (
        <section data-glass="card" style={{ ...card, padding: 20, borderColor: '#BFDBFE' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', minWidth: 0 }}>
              <ShellIconTile icon="star" tone="success" size={38} />
              <div style={{ minWidth: 0 }}>
                <div data-glass="chip" style={dashboardLabel}><Icon name="star" size={14} strokeWidth={2} />Visit Feedback</div>
                <div style={{ marginTop: 4, fontSize: 17, fontWeight: 700, color: B.glassNavy }}>How was your visit?</div>
                <div style={{ marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                  {reviewCard.serviceType}
                  {reviewCard.technicianName ? ` · ${reviewCard.technicianName}` : ''}
                </div>
              </div>
            </div>
            <ShellCloseButton
              onClick={() => { rememberReviewCardDone(reviewCardKey(reviewCard)); setReviewCardDismissed(true); }}
              label="Dismiss feedback prompt"
            />
          </div>
          <div style={{ marginTop: 12, fontSize: 14, color: B.grayDark, lineHeight: 1.5 }}>
            A quick Google review helps neighbors find the {reviewCard.officeName || 'Waves'} team.
          </div>
          <div style={{ marginTop: 14 }}>
            <a
              data-glass-accent=""
              href={reviewCard.reviewLink}
              target="_blank"
              rel="noopener noreferrer"
              // Hide the card in the same handler; the link itself still opens Google.
              onClick={() => { rememberReviewCardDone(reviewCardKey(reviewCard)); setReviewCardDismissed(true); }}
              style={{
                ...PORTAL_BUTTON_BASE, textDecoration: 'none', background: B.glassNavy, color: '#fff', padding: '10px 18px',
                boxShadow: 'none', borderRadius: 8,
              }}
            >Open Google</a>
          </div>
        </section>
      )}

      {lastRead.saved ? (
        <SavedPortalRead title="Saved completed visit" read={lastRead}>
          <SavedVisitDetails visits={lastService ? [lastService] : []} />
        </SavedPortalRead>
      ) : lastServiceStatus === 'loading' ? (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <PortalInlineState
            icon="clipboard"
            title="Loading last visit"
            message="Checking the latest completed service report."
          />
        </section>
      ) : lastServiceStatus === 'error' ? (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <PortalInlineState
            icon="warning"
            tone="danger"
            title="Could not load last visit"
            message="Visit history is still available from the Visits tab."
          />
        </section>
      ) : lastService ? (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, alignItems: 'flex-start' }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', minWidth: 0 }}>
              <div style={{ minWidth: 0 }}>
                <div data-glass="chip" style={dashboardLabel}><Icon name="clock" size={14} strokeWidth={2} />Last Visit</div>
                <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>{lastService.type || lastService.serviceType}</div>
                <div style={{ marginTop: 4, fontSize: 14, color: muted }}>
                  {fmtDate(lastService.date, { weekday: 'short', month: 'short', day: 'numeric' })}
                </div>
              </div>
            </div>
          </div>
          {lastService.homeSummary ? (
            <p style={{ margin: '12px 0 0', color: B.grayDark, fontSize: 14, lineHeight: 1.6 }}>
              {lastService.homeSummary}
            </p>
          ) : lastService.reportAvailable !== false ? (
            <div style={{ marginTop: 12 }}>
              <PortalInlineState
                icon="document"
                title="Report available"
                message="Your full service report is ready below."
              />
            </div>
          ) : null}
          {lastService.reportUrl ? (
            isNativeApp() ? (
              <button
                type="button"
                data-glass-accent=""
                style={{ ...dashboardPrimaryButton, display: 'inline-flex', marginTop: 14 }}
                onClick={() => {
                  const reportUrl = portalHomeReportUrl(lastService.reportUrl);
                  const pdfCandidate = lastService.reportPdfUrl;
                  const pdfUrl = pdfCandidate && !String(pdfCandidate).startsWith('/report/')
                    ? resolveApiAssetUrl(pdfCandidate)
                    : null;
                  openReportPage({
                    id: lastService.id,
                    title: `Visit Report — ${lastService.type || lastService.serviceType || 'Service'}`,
                    fileName: `Service_Report_${lastService.date}.pdf`,
                    ...(pdfUrl ? { pdfUrl } : {}),
                  }, reportUrl);
                }}
              >
                View service report
              </button>
            ) : (
              <PortalSpaLink href={portalHomeReportUrl(lastService.reportUrl)} data-glass-accent="" style={{ ...dashboardPrimaryButton, display: 'inline-flex', marginTop: 14, textDecoration: 'none' }}>
                View service report
              </PortalSpaLink>
            )
          ) : lastService.reportAvailable !== false ? (
            <button
              type="button"
              data-glass-accent=""
              style={{ ...dashboardPrimaryButton, marginTop: 14 }}
              onClick={() => {
                const url = resolveApiAssetUrl(lastService.reportPdfUrl || api.getServiceReportUrl(lastService.id));
                const doc = { id: lastService.id, title: 'Service report', fileName: `Service_Report_${lastService.date}.pdf`, pdfUrl: url };
                // Match Visits: iOS can preview a fetched PDF in-app;
                // Android WebView cannot, so fetch it and hand the bytes to
                // the OS share/save sheet through downloadAuthedPdf.
                if (isNativeApp() && nativePlatform() !== 'android') { openReportPdf(doc, url); return; }
                downloadAuthedPdf(url, doc.fileName).catch(() => showCustomerAlert('Could not open this report. Please try again.'));
              }}
            >
              View service report
            </button>
          ) : null}
        </section>
      ) : (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <PortalInlineState
            icon="calendar"
            title="No completed visits yet"
            message="Your first completed service report will appear here after the appointment."
          />
        </section>
      )}

      {/* Lawn health detail lives in the My Plan lawn row now (owner
          2026-07-15) — home keeps a one-glance teaser that opens it. The pre-assessment state
          (mowing height + "tracking will start soon") moved with it. */}
      {/* Lawn health is read by CUSTOMER (useLawnHealth(customer.id)) — the primary's turf; withheld under a secondary with the score and alerts (uncapped codex r1u P1). */}
      {(!dashboardSecondarySelection || lawnScopedToShownHouse) && !lawnHealth.loading && lawnHealth.latestVisit && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div data-glass="chip" style={dashboardLabel}><Icon name="leaf" size={14} strokeWidth={2} />Lawn Health</div>
              <div style={{ marginTop: 6, fontSize: 17, fontWeight: 700, color: B.glassNavy }}>
                {lawnHealth.progressSlider?.frames.length > 1
                  ? 'Compare photos from your visits'
                  : `Last checked ${fmtDate(lawnHealth.latestVisit.assessmentDate, { month: 'short', day: 'numeric', year: 'numeric' })}`}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onOpenPlanService?.('lawn_care')}
              data-glass-accent=""
              style={dashboardSecondaryButton}
            >
              View lawn health
            </button>
          </div>
        </section>
      )}

      {/* Home content rows (owner 2026-07-09): Facebook, the Waves blog,
          Instagram, and the newsletter — Social Hub-style cards in glass,
          each with View Post + Share (no quote CTA). Order is deliberate:
          Facebook → blog → Instagram → newsletter. */}
      <HomeContentRow
        compact={compact}
        title="Waves on Facebook"
        ctaLabel="View Post"
        iconTile={(
          <span style={{
            width: compact ? 30 : 38, height: compact ? 30 : 38, borderRadius: compact ? 8 : 10, flexShrink: 0,
            background: '#1877F2', color: '#fff',
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg viewBox="0 0 24 24" width={compact ? 15 : 18} height={compact ? 15 : 18} fill="currentColor" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z" /></svg>
          </span>
        )}
        posts={facebookPosts.map((p) => ({
          url: p.postUrl, image: p.image, text: p.caption || 'View this post on Facebook.', date: p.postedAt, external: true,
        }))}
      />
      <HomeContentRow
        compact={compact}
        title="From the Waves Blog"
        ctaLabel="Read Post"
        iconTile={<WavesLogoTile compact={compact} />}
        posts={blogPosts.map((p) => ({
          url: p.link, image: p.image, title: p.title, text: p.description, date: p.pubDate, external: true,
        }))}
      />
      <HomeContentRow
        compact={compact}
        title="Waves on Instagram"
        ctaLabel="View Post"
        iconTile={(
          <span style={{
            width: compact ? 30 : 38, height: compact ? 30 : 38, borderRadius: compact ? 8 : 10, flexShrink: 0,
            background: 'radial-gradient(circle at 30% 107%, #FDF497 0%, #FDF497 5%, #FD5949 45%, #D6249F 60%, #285AEB 90%)',
            color: '#fff',
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <svg viewBox="0 0 24 24" width={compact ? 15 : 18} height={compact ? 15 : 18} fill="currentColor" aria-hidden="true"><path d="M12 0C8.74 0 8.333.015 7.053.072 5.775.132 4.905.333 4.14.63c-.789.306-1.459.717-2.126 1.384S.935 3.35.63 4.14C.333 4.905.131 5.775.072 7.053.012 8.333 0 8.74 0 12s.015 3.667.072 4.947c.06 1.277.261 2.148.558 2.913.306.788.717 1.459 1.384 2.126.667.666 1.336 1.079 2.126 1.384.766.296 1.636.499 2.913.558C8.333 23.988 8.74 24 12 24s3.667-.015 4.947-.072c1.277-.06 2.148-.262 2.913-.558.788-.306 1.459-.718 2.126-1.384.666-.667 1.079-1.335 1.384-2.126.296-.765.499-1.636.558-2.913.06-1.28.072-1.687.072-4.947s-.015-3.667-.072-4.947c-.06-1.277-.262-2.149-.558-2.913-.306-.789-.718-1.459-1.384-2.126C21.319 1.347 20.651.935 19.86.63c-.765-.297-1.636-.499-2.913-.558C15.667.012 15.26 0 12 0zm0 2.16c3.203 0 3.585.016 4.85.071 1.17.055 1.805.249 2.227.415.562.217.96.477 1.382.896.419.42.679.819.896 1.381.164.422.36 1.057.413 2.227.057 1.266.07 1.646.07 4.85s-.015 3.585-.074 4.85c-.061 1.17-.256 1.805-.421 2.227-.224.562-.479.96-.899 1.382-.419.419-.824.679-1.38.896-.42.164-1.065.36-2.235.413-1.274.057-1.649.07-4.859.07-3.211 0-3.586-.015-4.859-.074-1.171-.061-1.816-.256-2.236-.421-.569-.224-.96-.479-1.379-.899-.421-.419-.69-.824-.9-1.38-.165-.42-.359-1.065-.42-2.235-.045-1.26-.061-1.649-.061-4.844 0-3.196.016-3.586.061-4.861.061-1.17.255-1.814.42-2.234.21-.57.479-.96.9-1.381.419-.419.81-.689 1.379-.898.42-.166 1.051-.361 2.221-.421 1.275-.045 1.65-.06 4.859-.06l.045.03zm0 3.678c-3.405 0-6.162 2.76-6.162 6.162 0 3.405 2.76 6.162 6.162 6.162 3.405 0 6.162-2.76 6.162-6.162 0-3.405-2.76-6.162-6.162-6.162zM12 16c-2.21 0-4-1.79-4-4s1.79-4 4-4 4 1.79 4 4-1.79 4-4 4zm7.846-10.405c0 .795-.646 1.44-1.44 1.44-.795 0-1.44-.646-1.44-1.44 0-.794.646-1.439 1.44-1.439.793-.001 1.44.645 1.44 1.439z" /></svg>
          </span>
        )}
        posts={instagramPosts.map((p) => ({
          url: p.postUrl, image: p.image, text: p.caption || 'View this post on Instagram.', date: p.postedAt, external: true,
        }))}
      />
      <HomeContentRow
        compact={compact}
        title="From the Waves Newsletter"
        ctaLabel="Read Issue"
        iconTile={<WavesLogoTile compact={compact} />}
        posts={newsletterPosts.map((p) => ({
          url: p.link, image: p.image, title: p.title, text: p.description, date: p.pubDate,
          external: !String(p.link || '').startsWith('/'),
        }))}
      />

      {/* Store badges for web-portal regulars — hidden inside the native
          apps (isNativeApp), where advertising an install is noise. */}
      {!isNativeApp() && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <ShellIconTile icon="smartphone" size={38} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>
                The Waves app
              </div>
              <div style={{ marginTop: 5, fontSize: 14, color: B.grayDark, lineHeight: 1.5 }}>
                Track your tech in real time, read every service report, and pay in seconds — wherever you are.
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, marginTop: 14, alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap' }}>
            <a href="https://apps.apple.com/us/app/waves-pest-control/id6782775654" target="_blank" rel="noopener noreferrer" aria-label="Download the Waves app on the App Store" style={{ minWidth: 0 }}>
              <img src="/app-email/apple-app-store-badge.png" alt="Download on the App Store" style={{ height: 44, maxWidth: '100%', display: 'block' }} />
            </a>
            <a href="https://play.google.com/store/apps/details?id=com.wavespestcontrol.portal" target="_blank" rel="noopener noreferrer" aria-label="Get the Waves app on Google Play" style={{ minWidth: 0 }}>
              <img src="/app-email/google-play-badge-tight.png" alt="Get it on Google Play" style={{ height: 44, maxWidth: '100%', display: 'block' }} />
            </a>
          </div>
        </section>
      )}
    </div>
  );
}

// =========================================================================
// SERVICES TAB
// =========================================================================
function historyAuthorizationDenied(error) {
  return error?.status === 401 || error?.status === 403 || error?.sessionExpired;
}

function historyPropertyUnavailable(error, historyProperty) {
  return Boolean(historyProperty) && error?.status === 403 && error?.code === 'PROPERTY_HISTORY_UNAVAILABLE';
}

function historyScopeMismatch(result, historyProperty, customerId) {
  return Boolean(historyProperty)
    && (result?.historyProperty !== historyProperty || result?.historyCustomerId !== customerId);
}

function settleHistoryScopeConflict({
  current, originalCacheEntryIsCurrent, evictOriginalCache,
  invalidateCurrentScope, requestedScopeKey, message,
}) {
  if (!current) {
    if (originalCacheEntryIsCurrent()) evictOriginalCache();
    return;
  }
  invalidateCurrentScope(requestedScopeKey, message);
}

function ServicesTab({ historyProperty = null, customerId = null, onSavedScopeUnavailable = null }) {
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  const reportPanelIdPrefix = useId();
  const historyScopeKey = `${customerId || 'customer'}:${historyProperty || 'profile'}`;
  const mountedRef = useRef(false);
  const activeHistoryScopeRef = useRef(historyScopeKey);
  const scopeRefreshRequestedRef = useRef(null);
  const invalidateHistoryScopeRef = useRef(() => {});
  const evictHistoryCacheRef = useRef(() => {});
  const historyCacheEntryGuardRef = useRef(() => () => false);
  if (activeHistoryScopeRef.current !== historyScopeKey) {
    activeHistoryScopeRef.current = historyScopeKey;
    scopeRefreshRequestedRef.current = null;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const requestPropertyRefresh = (requestedScopeKey) => {
    if (!mountedRef.current
      || activeHistoryScopeRef.current !== requestedScopeKey
      || scopeRefreshRequestedRef.current === requestedScopeKey
      || typeof onSavedScopeUnavailable !== 'function') return;
    scopeRefreshRequestedRef.current = requestedScopeKey;
    // Start on a microtask so an unmount/property switch caused by the same
    // response can invalidate this request first. A failed picker refresh
    // leaves the history error visible and is not retried in a loop.
    Promise.resolve()
      .then(() => {
        if (!mountedRef.current || activeHistoryScopeRef.current !== requestedScopeKey) return undefined;
        return onSavedScopeUnavailable();
      })
      .catch(() => {});
  };
  const readPage = async (pagination, { isCurrent = () => true } = {}) => {
    const requestedScopeKey = historyScopeKey;
    const evictOriginalCache = evictHistoryCacheRef.current;
    const originalCacheEntryIsCurrent = historyCacheEntryGuardRef.current();
    const requestIsCurrent = () => mountedRef.current
      && activeHistoryScopeRef.current === requestedScopeKey
      && isCurrent();
    let result;
    try {
      result = await api.getServices(historyProperty ? { ...pagination, historyProperty } : pagination);
      if (historyScopeMismatch(result, historyProperty, customerId)) {
        const mismatch = new Error('Your selected property changed. Reopen Visits to see its history.');
        mismatch.status = 409;
        throw mismatch;
      }
    } catch (error) {
      const authorizationDenied = historyAuthorizationDenied(error);
      const propertyConflict = Boolean(historyProperty) && error?.status === 409;
      // Pagination bypasses usePortalRead.refresh. A denial that arrives after
      // Completed unmounts must still evict the provider cache, or an offline
      // remount can resurrect the previously authorized rows and actions.
      const current = requestIsCurrent();
      if (authorizationDenied) evictOriginalCache({ clearAll: true });
      // A scope conflict invalidates the cache entry this request started
      // from even after unmount. Preserve a replacement written by a newer
      // verified request for the same key.
      if (propertyConflict) {
        settleHistoryScopeConflict({
          current, originalCacheEntryIsCurrent, evictOriginalCache,
          invalidateCurrentScope: invalidateHistoryScopeRef.current,
          requestedScopeKey, message: error?.message,
        });
      } else if (current && authorizationDenied) {
        invalidateHistoryScopeRef.current(requestedScopeKey, error?.message, {
          clearAll: true,
          refreshPicker: historyPropertyUnavailable(error, historyProperty),
        });
      }
      throw error;
    }
    if (!requestIsCurrent()) {
      throw new Error('This service-history request is no longer current.');
    }
    // A verified response ends the previous conflict episode. A later scope
    // conflict must be allowed to refresh the picker again automatically.
    scopeRefreshRequestedRef.current = null;
    return result;
  };
  const historyRead = usePortalRead(`service-history:${historyProperty || 'profile'}`, ({ isCurrent }) => readPage({ limit: 100 }, { isCurrent }));
  evictHistoryCacheRef.current = historyRead.evict;
  historyCacheEntryGuardRef.current = historyRead.cacheEntryGuard;
  const { loading, error: loadError } = historyRead;
  const [expanded, setExpanded] = useState(null);
  const [typeFilter, setTypeFilter] = useState('All');
  const [yearFilter, setYearFilter] = useState('All');
  const [searchTerm, setSearchTerm] = useState('');
  const services = historyRead.data?.services || [];
  const totalServices = Number.isFinite(historyRead.data?.total) ? historyRead.data.total : null;
  // Raw pagination cursor — counts rows RECEIVED, not rows kept after the
  // boundary-row dedupe, so the next page never re-requests a seen row.
  const servicesOffset = historyRead.data?.nextOffset ?? services.length;
  const [loadingMore, setLoadingMore] = useState(false);
  const moreSequence = useRef(0);
  const [lightbox, setLightbox] = useState(null);
  // Dialog contract for the photo lightbox: focus trap, Escape closes, AT
  // announces a modal — it was a click-only overlay keyboard users couldn't
  // open or leave.
  useLockBodyScroll(!!lightbox);
  const lightboxRef = useModalFocus(!!lightbox, () => setLightbox(null));
  // Each preview is bound to the row it opened from. A refresh that drops the
  // row, or returns it with reportAvailable false (a contact's report access
  // withdrawn), closes the preview and revokes its blob.
  const { preview, openPagePreview, openPdfPreview, closePreview } = useReportPreview(
    (err) => showCustomerAlert(err?.message || 'Could not open this report. Please try again.'),
    (doc) => {
      const row = services.find(item => item.id === doc?.id);
      return homeReportKey(row?.id, row, historyProperty || 'profile');
    },
  );

  invalidateHistoryScopeRef.current = (requestedScopeKey, message, { clearAll = false, refreshPicker = true } = {}) => {
    if (!mountedRef.current || activeHistoryScopeRef.current !== requestedScopeKey) return;
    moreSequence.current += 1;
    setLoadingMore(false);
    setExpanded(null);
    setLightbox(null);
    closePreview();
    historyRead.invalidate(message || 'Your property selection changed. Refresh it before reopening completed visits.', { clearAll });
    if (refreshPicker) requestPropertyRefresh(requestedScopeKey);
  };

  const retryHistory = () => {
    // A deliberate retry means the property-list refresh may have recovered.
    // Lifecycle/provider refreshes keep the guard armed so they cannot loop.
    scopeRefreshRequestedRef.current = null;
    void historyRead.refresh();
  };

  const SERVICES_PAGE_SIZE = 100;
  // Layout effect runs synchronously on commit so a fast click on "Load More"
  // cannot race ahead of a passive reset and get aborted by its own render.
  useLayoutEffect(() => {
    moreSequence.current += 1;
    setLoadingMore(false);
    if (!historyRead.data) {
      setExpanded(null);
      setLightbox(null);
      closePreview();
    }
    return () => { moreSequence.current += 1; };
  }, [historyRead.data, historyRead.pending, closePreview]);

  // The server caps each page at 100 rows — older visits stay reachable
  // through an explicit Load More instead of silently vanishing from history.
  const loadMoreServices = () => {
    if (loadingMore) return;
    setLoadingMore(true);
    const attempt = ++moreSequence.current;
    const historyIsCurrent = historyRead.freshnessGuard();
    readPage({ limit: SERVICES_PAGE_SIZE, offset: servicesOffset }, {
      isCurrent: () => moreSequence.current === attempt && historyIsCurrent(),
    })
      .then(d => {
        if (moreSequence.current !== attempt) return;
        // The offset runs against a live newest-first query — a visit
        // completed between pages shifts the boundary and re-sends the last
        // row of the previous page. Dedupe by id so it can't render twice,
        // but advance the cursor by rows RECEIVED so paging never stalls.
        historyRead.update(previous => {
          const existing = previous.services || [];
          const seen = new Set(existing.map(s => s.id));
          return {
            ...previous,
            services: [...existing, ...(d.services || []).filter(s => !seen.has(s.id))],
            nextOffset: servicesOffset + (d.services || []).length,
            ...(Number.isFinite(d.total) ? { total: d.total } : {}),
          };
        });
      })
      .catch(err => {
        if (moreSequence.current !== attempt) return;
        console.error(err);
        showCustomerAlert(err?.message || 'Could not load more visits. Please try again.');
      })
      .finally(() => { if (moreSequence.current === attempt) setLoadingMore(false); });
  };
  const hasMoreServices = totalServices != null && servicesOffset < totalServices;


  // Latest-request-per-service: expand → collapse → re-expand can overlap two
  // getService calls, and a stale FAILURE resolving after a newer SUCCESS
  // would clobber good data with the error state. Only the most recent
  // request for a given id may write its result.

  const toggleExpand = (svc) => {
    setExpanded(expanded === svc.id ? null : svc.id);
  };

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;

  // The stable key keeps an open iframe alive when the list enters saved mode.
  const previewOverlay = historyRead.data && preview && <DocumentPreviewOverlay key="report-preview"
    preview={preview} onClose={closePreview}
    onError={(err) => showCustomerAlert(err?.message || 'Could not save this report. Please try again.')} />;

  if (historyRead.saved || historyRead.offline) {
    return <div>
      <SavedPortalRead title="Saved completed visits" read={historyRead}>
        <SavedVisitDetails visits={historyRead.data?.services || []} />
      </SavedPortalRead>
      {previewOverlay}
    </div>;
  }

  if (loading) {
    return (
      <PortalStatePanel
        icon="calendar"
        eyebrow="Completed Visits"
        title="Loading service history"
        message="Pulling visit notes, product details, photos, and reports."
      />
    );
  }

  if (loadError) {
    return (
      <PortalStatePanel
        icon="warning"
        tone="danger"
        eyebrow="Completed Visits"
        title="Could not load service history"
        message={loadError}
        actionLabel="Try Again"
        onAction={retryHistory}
      />
    );
  }

  // --- Helpers ---
  const classifyType = (type) => {
    if (!type) return 'Other';
    const t = type.toLowerCase();
    if (t.includes('lawn') || t.includes('fertiliz') || t.includes('weed') || t.includes('turf')) return 'Lawn Care';
    if (t.includes('mosquito')) return 'Mosquito';
    if (t.includes('pest') || t.includes('interior') || t.includes('exterior') || t.includes('roach') || t.includes('ant') || t.includes('spider') || t.includes('rodent')) return 'Pest Control';
    return 'Other';
  };

  const getStatus = (s) => {
    if (s.isCallback || s.is_callback) return 'Callback';
    if (s.status === 'rescheduled' || s.rescheduled) return 'Rescheduled';
    return 'Completed';
  };

  const statusBadge = (status) => {
    const styles = {
      Completed: { bg: GLASS_SUBTLE, color: B.glassNavy, border: '#E7E2D7' },
      Callback: { bg: '#F8FCFE', color: B.wavesBlue, border: '#BFDBFE' },
      Rescheduled: { bg: subtle, color: muted, border: '#E7E2D7' },
    };
    const st = styles[status] || styles.Completed;
    return (
      <span style={{ fontSize: 14, padding: '5px 9px', borderRadius: 8, background: st.bg, color: st.color, border: `1px solid ${st.border}`, fontWeight: 700, whiteSpace: 'nowrap' }}>
        {status}
      </span>
    );
  };


  // --- Filtering ---
  const filtered = services.filter(s => {
    const cat = classifyType(s.type);
    if (typeFilter !== 'All' && cat !== typeFilter) return false;
    if (yearFilter !== 'All') {
      const yr = parseDate(s.date).getFullYear();
      if (String(yr) !== yearFilter) return false;
    }
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      const haystack = [s.notes, s.type, s.technician, s.propertyAddress].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });

  // --- Aggregate stats ---
  const currentYear = new Date().getFullYear();
  const thisYearServices = services.filter(s => parseDate(s.date).getFullYear() === currentYear);
  const totalProducts = thisYearServices.reduce((sum, s) => sum + (s.products?.length || 0), 0);
  const uniqueTechs = new Set(thisYearServices.map(s => s.technician).filter(Boolean)).size;
  // A visit is a day with a completed service, not a record: one stop can
  // carry several appointments, sibling records, or a record that never
  // completed (scheduled / in_progress / incomplete / cancelled).
  // Keyed off parseDate, the same ET day the year buckets and sort use.
  const visitDay = (s) => {
    const dt = parseDate(s.date);
    return Number.isNaN(dt.getTime()) ? '' : `${dt.getFullYear()}-${dt.getMonth() + 1}-${dt.getDate()}`;
  };
  const isCompletedVisit = (s) => s.status === 'completed' && visitDay(s);
  const thisYearVisits = new Set(thisYearServices.filter(isCompletedVisit).map(visitDay)).size;
  // No average-visit-time tile: the portal does not tally visit duration, and a tile
  // that always read "N/A" looked broken.

  // --- Monthly grouping ---
  const grouped = {};
  filtered.forEach(s => {
    const dt = parseDate(s.date);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(s);
  });
  const sortedMonths = Object.keys(grouped).sort((a, b) => b.localeCompare(a));

  // --- Visit numbering --- per service line and year, one number per
  // completed visit day (same-day records share it); a record that did not
  // complete gets no number.
  const visitDays = {};
  const sortedAll = [...services].sort((a, b) => parseDate(a.date) - parseDate(b.date));
  sortedAll.forEach((s) => {
    s._visitNum = null;
    s._visitTotal = null;
    if (!isCompletedVisit(s)) return;
    const k = `${classifyType(s.type)}-${parseDate(s.date).getFullYear()}`;
    const days = visitDays[k] || (visitDays[k] = []);
    if (days[days.length - 1] !== visitDay(s)) days.push(visitDay(s));
    s._visitKey = k;
    s._visitNum = days.length;
  });
  sortedAll.forEach((s) => { if (s._visitNum) s._visitTotal = visitDays[s._visitKey].length; });

  // --- Available years ---
  const years = [...new Set(services.map(s => parseDate(s.date).getFullYear()))].sort((a, b) => b - a);

  // Expanded visit report = a stack of cards (owner 08-28), not a run of
  // bordered strips.
  const detailCard = { padding: 14, borderRadius: 8, background: '#fff', border: '1px solid #E7E2D7', boxShadow: '0 4px 14px rgba(4, 57, 94, 0.08)' };

  const filterLabel = { fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: 0, marginBottom: 6 };
  const filterControl = {
    width: '100%', minHeight: 44, padding: '10px 12px', borderRadius: 8,
    border: '1px solid #D8D0C0', background: '#fff', color: B.glassNavy,
    fontSize: 14, fontFamily: FONTS.body, boxSizing: 'border-box',
  };

  const typeOptions = ['All', 'Pest Control', 'Lawn Care', 'Mosquito', 'Other'];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 24 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="checkCircle" size={14} strokeWidth={2} />Completed Visits</div>
        <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
          Visit history
        </div>
        <div style={{ marginTop: 4, fontSize: 16, color: B.grayDark, lineHeight: 1.55 }}>
          Service reports and photos from completed visits.
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(3, 1fr)', gap: 10, marginTop: 18 }}>
          {[
            { val: thisYearVisits, label: `${currentYear} visits` },
            { val: totalProducts, label: 'Products applied' },
            { val: uniqueTechs, label: 'Technicians' },
          ].map((stat, i) => (
            <div key={stat.label} style={{ padding: 12, borderRadius: 8, background: subtle, border: '1px solid #E7E2D7', minHeight: compact ? 0 : 70, ...(compact && i === 2 ? { gridColumn: '1 / -1' } : {}) }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: B.glassNavy, lineHeight: 1.1 }}>{stat.val}</div>
              <div style={{ marginTop: 5, fontSize: 14, color: muted, fontWeight: 700 }}>{stat.label}</div>
            </div>
          ))}
        </div>
      </section>

      {/* Filters — two labelled selects + search on one grid. The old
          two rows of loose chips (five types, then years, then the search
          box) read as clutter on a phone (owner 08-28). */}
      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="search" size={14} strokeWidth={2} />Filter Visits</div>
        <div style={{ marginTop: 4, fontSize: 16, color: muted, lineHeight: 1.45 }}>Narrow by service type, year, or a note.</div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr 1fr' : '1fr 1fr 2fr', gap: 10, marginTop: 12 }}>
          <label style={{ display: 'block', minWidth: 0 }}>
            <div style={filterLabel}>Type</div>
            <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} className="waves-focus-ring" style={filterControl}>
              {typeOptions.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          <label style={{ display: 'block', minWidth: 0 }}>
            <div style={filterLabel}>Year</div>
            <select value={yearFilter} onChange={e => setYearFilter(e.target.value)} className="waves-focus-ring" style={filterControl}>
              {['All', ...years.map(String)].map(y => <option key={y} value={y}>{y === 'All' ? 'All years' : y}</option>)}
            </select>
          </label>
          <label style={{ display: 'block', minWidth: 0, gridColumn: compact ? '1 / -1' : 'auto' }}>
            <div style={filterLabel}>Search</div>
            <input
              id="portal-service-history-search"
              name="serviceHistorySearch"
              type="search"
              placeholder="Search notes..."
              aria-label="Search service notes"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="waves-focus-ring"
              style={filterControl}
            />
          </label>
        </div>
      </section>

      {/* Empty state */}
      {filtered.length === 0 && (
        <PortalStatePanel
          icon={services.length === 0 ? 'calendar' : 'search'}
          eyebrow="Completed Visits"
          title={services.length === 0 ? 'No completed visits yet' : 'No visits match those filters'}
          message={services.length === 0
            ? (historyProperty && historyProperty !== 'all' ? 'No completed visits are linked to this property. Choose “All properties on this profile” to see older visits.' : 'Your completed service reports will appear here after your first appointment.')
            : 'Try clearing the year, type, or search filters to see more visit history.'}
          actionLabel={services.length === 0 ? undefined : 'Clear Filters'}
          onAction={services.length === 0 ? undefined : () => { setTypeFilter('All'); setYearFilter('All'); setSearchTerm(''); }}
          actionStyle={PORTAL_SECONDARY_ACTION}
        />
      )}

      {/* 4. Monthly grouped list */}
      {sortedMonths.map(monthKey => {
        const monthServices = grouped[monthKey];
        const [yr, mo] = monthKey.split('-');
        const monthLabel = new Date(Number(yr), Number(mo) - 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
        return (
          <div key={monthKey} style={{ marginBottom: 6 }}>
            {/* Month header */}
            <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: 0, padding: '6px 0 10px' }}>
              {monthLabel}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {monthServices.map(s => {
                const status = getStatus(s);
                const reportPanelId = `${reportPanelIdPrefix}-${s.id}`;
                return (
                  <div key={s.id} style={{
                    ...card,
                    overflow: 'hidden',
                    border: `1px solid ${expanded === s.id ? B.yellow : '#E7E2D7'}`,
                    // Slight lift on service / invoice / document cards (owner 08-28).
                    boxShadow: '0 4px 14px rgba(4, 57, 94, 0.08)',
                  }}>
                    {/* Header — always visible */}
                    <button type="button" onClick={() => toggleExpand(s)} data-glass="soft"
                      aria-expanded={expanded === s.id} aria-controls={reportPanelId}
                      style={{ width: '100%', padding: '16px 18px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14, flexWrap: compact ? 'wrap' : 'nowrap', border: 'none', background: 'rgba(255,255,255,0.64)', textAlign: 'left', fontFamily: FONTS.body, position: 'relative' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: '1 1 280px' }}>
                        <div style={{
                          width: 50, height: 50, borderRadius: 8,
                          background: subtle,
                          border: '1px solid #E7E2D7',
                          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                          flexShrink: 0,
                        }}>
                          <div style={{ fontSize: 18, fontWeight: 700, color: B.glassNavy, lineHeight: 1 }}>
                            {parseDate(s.date).getDate()}
                          </div>
                          <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', marginTop: 2 }}>
                            {parseDate(s.date).toLocaleDateString('en-US', { month: 'short' })}
                          </div>
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy, lineHeight: 1.25 }}>
                            {s.type}
                            {s._visitNum && <span style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.muted, marginLeft: 8, whiteSpace: 'nowrap' }}>#{s._visitNum}{s._visitTotal ? ` of ${s._visitTotal}` : ''}</span>}
                          </div>
                          <div style={{ fontSize: 14, color: muted, marginTop: 3 }}>
                            {parseDate(s.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
                          </div>
                          {historyProperty && <div style={{ fontSize: 14, color: muted }}>{s.propertyAddress || 'Address unavailable'}</div>}
                        </div>
                      </div>
                      {/* Every row in this list is a finished visit — a
                          "Completed" chip on each one was noise; only the
                          exceptions (Callback etc.) keep a badge. */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: compact && status !== 'Completed' ? 62 : 0 }}>
                        {status !== 'Completed' && statusBadge(status)}
                        <Icon name="chevronDown" size={18} strokeWidth={2} style={{ color: muted, transform: expanded === s.id ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.2s ease' }} />
                      </div>
                    </button>

                    {/* Expanded = the service report itself as a card: the
                        top of the report rendered inline (same-origin iframe,
                        non-interactive, frame-ancestors 'self') + Share and
                        Download. The old inline reproduction (notes, product
                        table, conditions, precautions, footer) duplicated
                        the report and read as clutter (owner 08-28). */}
                    {expanded === s.id && (
                      <CompletedVisitReportPanel
                        s={s}
                        reportPanelId={reportPanelId}
                        compact={compact}
                        subtle={subtle}
                        detailCard={detailCard}
                        sectionTitle={sectionTitle}
                        muted={muted}
                        openPagePreview={openPagePreview}
                        openPdfPreview={openPdfPreview}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {hasMoreServices && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '4px 0 8px' }}>
          <button data-glass-accent=""
            type="button"
            onClick={loadMoreServices}
            disabled={loadingMore}
            style={{ ...PORTAL_SECONDARY_ACTION, opacity: loadingMore ? 0.65 : 1, cursor: loadingMore ? 'wait' : 'pointer' }}
          >
            {loadingMore ? 'Loading...' : 'Load More Visits'}
          </button>
          <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>
            {/* One card per service performed (a pest + lawn stop is two),
                so this counts services; the tile above counts visit days. */}
            Showing {services.length} of {totalServices} services
          </div>
        </div>
      )}

      {previewOverlay}
      {lightbox && (
        <div onClick={() => setLightbox(null)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.85)', zIndex: 9999,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 'calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))',
            cursor: 'pointer',
          }}>
          <div ref={lightboxRef} role="dialog" aria-modal="true" aria-label={lightbox.caption || lightbox.type || 'Service photo'} onClick={(e) => e.stopPropagation()}
            style={{ position: 'relative', maxWidth: '95vw', maxHeight: '95vh', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <img src={lightbox.url} alt={lightbox.caption || 'service photo'}
              style={{ maxWidth: '95vw', maxHeight: '85vh', objectFit: 'contain', borderRadius: 10, background: '#000' }} />
            {(lightbox.caption || lightbox.type) && (
              <div style={{ color: B.white, fontSize: 14, textAlign: 'center', maxWidth: 600 }}>
                {lightbox.type && <span style={{ textTransform: 'uppercase', fontWeight: 700, marginRight: 8, opacity: 0.8 }}>{lightbox.type}</span>}
                {lightbox.caption}
              </div>
            )}
            <button type="button" aria-label="Close photo" data-glass-pill="" onClick={() => setLightbox(null)}
              style={{
                position: 'absolute', top: -10, right: -10, width: 44, height: 44, borderRadius: '50%',
                border: 'none', background: B.white, color: B.navy, fontSize: 18, fontWeight: 700, cursor: 'pointer',
              }}>×</button>
          </div>
        </div>
      )}
    </div>
  );
}

// =========================================================================
// SCHEDULE TAB
// =========================================================================

// Treatment descriptions mapped by service type keyword
const SCHEDULE_TREATMENT_DESCRIPTIONS = {
  'Pest': [
    'Interior + exterior perimeter spray — general pest barrier',
    'Quarterly pest barrier renewal — interior baseboards + exterior foundation',
    'Seasonal pest inspection + preventive barrier treatment',
    'Full perimeter re-treatment + targeted interior applications',
  ],
  'Lawn': [
    'Spring green-up fertilizer + pre-emergent weed control',
    'Broadleaf weed treatment + slow-release nitrogen application',
    'Summer fertilizer + chinch bug preventive',
    'Fall fertilizer blend + winterizer prep',
    'Iron supplement + micro-nutrient foliar spray',
    'Weed management + turf health assessment',
  ],
  'Mosquito': [
    'Perimeter barrier treatment — breeding site reduction + foliage spray',
    'Barrier spray — foliage, fence lines, standing water areas',
    'Barrier re-application + larvicide in standing water zones',
  ],
  'Rodent': [
    'Bait station inspection + replenishment — exterior perimeter',
    'Rodent exclusion check + bait rotation',
  ],
  // First match wins, so 'Termite' stays last: an inspection or trenching visit promises no station check or treatment.
  'Termite Bait Station Service': ['Termite station check, bait replaced when needed'],
  'Termite Active Bait Station': ['Termite station check, bait replaced when needed'],
  'Termite Bait Monitoring': ['Termite station check, bait replaced when needed'],
  'Termite Monitoring': ['Termite station check'],
  'Termite': ['Scheduled termite visit'],
};

function getScheduleVisitDescription(serviceType, visitNumber) {
  const num = visitNumber || 1;
  const key = Object.keys(SCHEDULE_TREATMENT_DESCRIPTIONS).find(k => (serviceType || '').toLowerCase().includes(k.toLowerCase()));
  if (!key) return 'Scheduled service visit — inspection + treatment';
  const descs = SCHEDULE_TREATMENT_DESCRIPTIONS[key];
  return descs[(num - 1) % descs.length];
}

function formatPhoneDisplay(phone) {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return phone;
}

function formatPropertyAddress(property) {
  const address = property?.address || {};
  const cityStateZip = [address.city, address.state, address.zip].filter(Boolean).join(' ');
  return [address.line1, cityStateZip].filter(Boolean).join(', ');
}

// Mirrors MAX_SERVICE_CONTACTS in server/routes/notifications.js.
const MAX_PROPERTY_CONTACTS = 3;

// Per-notification delivery channel. Appointment notices can be sent by text,
// email, or both — e.g. a customer travelling overseas can switch to email.
// Mirrors the *_channel columns wired through server/services/appointment-reminders.js.
const CHANNEL_OPTIONS = [
  { value: 'sms', label: 'Text' },
  { value: 'email', label: 'Email' },
  { value: 'both', label: 'Both' },
];
// The five appointment toggles a saved property owns once GATE_APP_PROPERTY_TEXTS
// enforces (server: property-notification-prefs APPOINTMENT_TOGGLES).
const PROPERTY_OWNED_PREF_KEYS = ['appointmentConfirmation', 'serviceReminder72h', 'serviceReminder24h', 'techEnRoute', 'techArrived'];
const APP_CHANNEL_KEYS = ['appointmentConfirmationChannel', 'serviceReminder72hChannel', 'serviceReminder24hChannel', 'enRouteChannel', 'techArrivedChannel', 'serviceCompleteChannel', 'paymentConfirmationChannel', 'invoiceChannel', 'paymentIssueChannel', 'requestChannel'];
const APP_OPTION = { value: 'push', label: 'App' };
const REMINDER_CHANNEL_LABELS = { sms: 'text', email: 'email', both: 'text + email', push: 'app' };

// Gold on/off switch — the ONE toggle idiom for customer notification rows
// (owner 2026-08-28: keep the gold on/off look; 2026-09-06: switches, never
// pill buttons). 44x44 hit target around the 44x24 track. `locked` renders
// the always-on state without a handler.
function GoldSwitch({ on, onChange, label, disabled = false, locked = false }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled || locked}
      onClick={locked ? undefined : onChange}
      style={{
        width: 44, height: 44, border: 'none', padding: 0,
        background: 'transparent',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        cursor: locked ? 'default' : disabled ? 'wait' : 'pointer',
        opacity: locked ? 0.85 : disabled ? 0.6 : 1,
        flexShrink: 0,
      }}
    >
      <span aria-hidden="true" style={{
        width: 44, height: 24, borderRadius: 12, flexShrink: 0,
        // Gold = on, pale gold = off (owner 2026-08-28)
        background: on ? B.yellow : `${B.yellow}55`,
        position: 'relative', display: 'inline-block', transition: 'background 0.3s',
      }}>
        <span style={{
          position: 'absolute', top: 2, width: 20, height: 20,
          borderRadius: '50%', background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,0.2)',
          left: on ? 22 : 2, transition: 'left 0.3s',
        }} />
      </span>
    </button>
  );
}

function NotificationLabelDisclosure({ label, description }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} style={{ minWidth: 0 }}>
      <summary
        className="waves-focus-ring"
        style={{
          minHeight: 44, display: 'flex', alignItems: 'center', gap: 6,
          cursor: 'pointer', listStyle: 'none', color: B.glassNavy,
          fontSize: 16, fontWeight: 700, lineHeight: 1.25,
        }}
      >
        <span style={{ minWidth: 0 }}>{label}</span>
        <span aria-hidden="true" style={{ display: 'inline-flex', color: B.grayMid, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease' }}>
          <Icon name="chevronDown" size={16} strokeWidth={2} />
        </span>
      </summary>
      <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.5, paddingBottom: 4 }}>
        {description}
      </div>
    </details>
  );
}

// Email resubscribe: the account holder's own address carries an unsubscribe the
// customer made by email link. The app cannot undo it (a phone code does not prove the mailbox);
// the button asks for ONE email to that address, and only its link turns emails back on.
const EMAIL_RESUBSCRIBE_COPY = {
  paused: (maskedEmail) => `Emails to ${maskedEmail} are off because of an unsubscribe link.`,
  button: 'Turn emails back on',
  sent: (maskedEmail) => `Check your email. We sent a link to ${maskedEmail}. Open it to turn emails back on.`,
  failed: "We couldn't send the email. Please try again later.",
  // `time` is an Eastern wall-clock time such as "3:42 PM".
  wait: (time) => `We already sent a link today. You can ask for a new one after ${time}.`,
};

function EmailResubscribeNotice({ resubscribe }) {
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = answer || resubscribe;
  if (!current || current.state === 'not_paused') return null;
  const maskedEmail = current.maskedEmail || resubscribe?.maskedEmail || 'your email';
  const sent = current.state === 'sent';
  // A link was already sent (and used) inside the 24 h cap: no new email until nextAt.
  const nextAt = current.nextAt ? new Date(current.nextAt) : null;
  const waiting = !sent && !!nextAt && nextAt.getTime() > Date.now();
  const ask = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const res = await api.requestEmailResubscribe();
      if (res?.state === 'failed') setFailed(true);
      else setAnswer(res);
    } catch {
      setFailed(true);
    } finally { setBusy(false); }
  };
  return (
    <div data-testid="email-resubscribe" style={{ marginTop: 16, fontSize: 16, lineHeight: 1.5, color: B.grayDark }}>
      <div role="status">{sent ? EMAIL_RESUBSCRIBE_COPY.sent(maskedEmail) : EMAIL_RESUBSCRIBE_COPY.paused(maskedEmail)}</div>
      {waiting && <div style={{ marginTop: 6 }}>{EMAIL_RESUBSCRIBE_COPY.wait(formatETTime(nextAt))}</div>}
      {failed && <div role="alert" style={{ marginTop: 6 }}>{EMAIL_RESUBSCRIBE_COPY.failed}</div>}
      {!sent && (
        <button data-glass-accent="" type="button" disabled={busy || waiting} onClick={ask} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10, display: 'block' }}>
          {EMAIL_RESUBSCRIBE_COPY.button}
        </button>
      )}
    </div>
  );
}

function AppNotificationSettings({ prefs, app, saving, onSave }) {
  const [expanded, setExpanded] = useState(false);
  const settingsId = useId();
  if (!prefs.appPreferencesAvailable) return null;
  const { fresh, registered } = app.status ?? {};
  const connected = fresh === true;
  const connectionCopy = {
    checking: 'Checking this device…',
    granted: 'This device is connected.',
    denied: 'Enable notifications for Waves in your device Settings, then check again.',
    prompt: 'Allow notifications to connect this device.',
    'prompt-with-rationale': 'Allow notifications to connect this device.',
    setup_unavailable: 'The Waves app did not respond to notification setup. Close and reopen the app, then try again.',
    permission_unavailable: 'Waves did not receive a notification permission response. Check Waves in your device’s notification Settings, then try again.',
    registration_unavailable: 'This device could not connect. Check your connection and try again.',
    unavailable: 'App notification setup is unavailable on this device.',
    web: connected ? 'Connected to your Waves app.' : 'Open the Waves app on your phone to connect a device.',
  };
  const needsSetup = prefs.pushEnabled === false || (app.deviceState !== 'checking' && !app.ready);
  const showSettings = expanded || needsSetup;
  const disclosureLabel = expanded ? 'Hide' : 'Manage';
  return (
    <div style={{ marginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div role="status" style={{ fontSize: 16, lineHeight: 1.5, color: B.grayDark }}>
          {prefs.pushEnabled === false ? 'App notifications are off.'
            : connectionCopy[app.deviceState] || connectionCopy.registration_unavailable}
        </div>
        {!needsSetup && (
          <button type="button" data-glass="chip" aria-expanded={expanded} aria-controls={settingsId}
            aria-label={`${disclosureLabel} app notification settings`}
            onClick={() => setExpanded((previous) => !previous)}
            style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44, flexShrink: 0 }}>
            {disclosureLabel}
          </button>
        )}
      </div>
      <div id={settingsId} hidden={!showSettings} style={{ marginTop: 12, padding: 16, background: GLASS_SUBTLE, border: '1px solid #E7E2D7', borderRadius: 8 }}>
        {prefs.pushEnabled !== false && !connected && registered && (
          <p style={{ margin: '0 0 12px', fontSize: 16, color: B.grayDark, lineHeight: 1.5 }}>
            Open the app to refresh its connection.
          </p>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {prefs.pushEnabled === false && (
            <button type="button" data-glass-accent="" disabled={saving} onClick={() => onSave({ pushEnabled: true })} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44 }}>
              Turn on app notifications
            </button>
          )}
          {isNativeApp() && app.deviceState !== 'granted' && (
            <button type="button" data-glass-accent="" disabled={app.busy} onClick={app.enable} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44 }}>
              {app.busy ? 'Connecting…' : 'Connect this device'}
            </button>
          )}
          <button type="button" data-glass-accent="" disabled={saving || !app.ready} onClick={() => onSave(Object.fromEntries(VISIT_APP_CHANNEL_KEYS.map((key) => [key, 'push'])))} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44, opacity: app.ready ? 1 : 0.5 }}>
            Use app for visit updates
          </button>
        </div>
        <details style={{ marginTop: 8, fontSize: 16, lineHeight: 1.5, color: B.grayDark }}>
          <summary data-glass="chip" style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, minHeight: 44, alignContent: 'center', width: 'fit-content', padding: '0 10px', borderRadius: 8, color: B.glassNavy, position: 'relative' }}>Delivery details</summary>
          <p style={{ margin: '4px 0 12px' }}>
            Use app notifications for appointments, reminders, technician updates, reports and requests. Alerts you have turned off stay off.
          </p>
          <p style={{ margin: '0 0 12px' }}>
            If an app notification cannot be delivered, we may use text or email where available, following your preferences.
            {Object.entries({ smsEnabled: 'Text', emailEnabled: 'Email' })
              .filter(([key]) => prefs[key] === false)
              .map(([, label]) => ` ${label} backup is off.`)}
          </p>
          <p style={{ margin: '0 0 12px' }}>
            Request confirmations continue by email. Manage invoices and payment notifications in Billing. Messages with attachments, review requests, conversations, security codes and marketing keep their current delivery methods.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button type="button" data-glass-accent="" onClick={app.refresh} disabled={app.busy} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44 }}>Check connection</button>
            {prefs.pushEnabled !== false && (
              <button type="button" data-glass="chip" disabled={saving} onClick={() => onSave({ pushEnabled: false })} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44 }}>
                Turn off app notifications on all devices
              </button>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

// Square glass icon tile — the one icon treatment on the Visits tab.
function GlassTile({ name, size = 36, color = B.glassNavy, background = GLASS_SUBTLE, border = '#E7E2D7' }) {
  return (
    <span className="glass-tile" style={{
      width: size, height: size, borderRadius: 8, background,
      border: `1px solid ${border}`, color, display: 'inline-flex',
      alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    }}>
      <Icon name={name} size={Math.round(size / 2)} strokeWidth={1.75} />
    </span>
  );
}

// "9:00 AM" from a Postgres time-of-day string — shared by the Visits tab's
// cards and the account-wide next-visit chips.
function formatTime(t) {
  if (!t) return 'TBD';
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

// "Thu, Sep 10 · 9:00 AM – 11:00 AM" for an account-next row, or the empty copy.
// Saved-property scope: does a scoped read's echoed selection (`propertyScope`
// from /schedule and /schedule/next — what the SERVER honored) differ from the
// entry this tab shows? Null from the server means the primary. A mismatch
// means the office retired the shown house, or the gate flipped, while the
// tab was open: the tab re-reads the property list and withholds actions on
// these visits until the label follows (codex #4207 r1j).
export function scopeEchoMismatch(propertyScope, currentEntry, savedScope, selectedPropertyId = null) {
  if (!propertyScope) return false;
  const named = selectedPropertyId ? String(selectedPropertyId) : null;
  // The server is NOT scoping any more (gate off, cancelled) while this tab
  // still dresses reads as one house — a saved list, or a selection naming
  // a house even when the list read failed: those reads are customer-wide,
  // so they are withheld until the client adopts profile mode (uncapped
  // codex r1m; the selection case uncapped codex r2c P1).
  if (!propertyScope.enabled) return !!savedScope || !!named;
  // Every property retired (closed): no house to show anything under — stale
  // in EVERY client state, entry or not (GitHub codex r5 P1): the list is
  // re-read (it lists no entry for this profile) and property-facing
  // actions are withheld.
  if (propertyScope.closed) return true;
  // The RESOLVED selection (what the read was scoped to, fallbacks included):
  // null = no property predicate (single home / profile-keyed entry).
  const honored = propertyScope.propertyId ? String(propertyScope.propertyId) : null;
  // No saved list (profile mode, or the list read failed on a fresh session
  // while /auth/me resolved a house): a selection naming a house is the only
  // binding there is — the echo must name that house (uncapped codex r2c
  // P1). No selection: a server scoped to a house while this client is in
  // profile mode (the gate came back after a rollback) is stale until the
  // list is re-read.
  if (!savedScope) return named ? honored !== named : !!honored;
  // A house is SELECTED but the retained list has no entry for it (another
  // tab switched to a newly added house and the list reload failed): the
  // server may have fallen back to a different house, and there is no entry
  // to compare the echo against — stale until the entry resolves, so no
  // fallback house's visits, tracker or ticket is accepted under the named
  // selection (uncapped codex r2a P1). No selection named = profile/primary.
  if (!currentEntry) return !!named;
  if (honored) return honored !== String(currentEntry.propertyId || '');
  return currentEntry.isPrimaryProperty !== true;
}

// Quick Move "let the customer pick a day": the visit's date is a placeholder
// until the customer picks, so the cards say so instead of showing it.
const PICK_DAY_LABEL = 'New day: your pick';

// "Wed, Nov 4 at 8 PM" in Eastern time; the minutes show only when not :00.
function formatPickBy(iso) {
  const at = new Date(iso);
  if (isNaN(at)) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).formatToParts(at).reduce((acc, p) => ({ ...acc, [p.type]: p.value }), {});
  const clock = parts.minute === '00' ? `${parts.hour} ${parts.dayPeriod}` : `${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
  return `${parts.weekday}, ${parts.month} ${parts.day} at ${clock}`;
}

function nextVisitLabel(next) {
  if (!next) return 'No visit scheduled';
  if (next.customerPickBy) return `${PICK_DAY_LABEL} · Pick a time`;
  const day = parseDate(next.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const time = next.windowStart
    ? `${formatTime(next.windowStart)} – ${formatTime(arrivalWindowEnd(next.windowStart))}`
    : (next.day_only && next.arrival_note ? next.arrival_note : 'Time TBD');
  return `${day} · ${time}`;
}

// Glass property picker for accounts with more than one property. It is the
// account-menu "Service Property" switcher surfaced where the customer is
// looking: choosing a property calls the same selectProperty → switchProperty
// path, so every tab re-scopes. The listbox is portalled to <body> — rendered
// inside a [data-glass="card"] it is clipped by the card and the glass theme
// forces its surface translucent.
// A pick re-keys the whole portal tree (propertyRenderKey), so the trigger the
// customer used unmounts mid-switch and focus fell to <body> (UI audit
// 2026-11-02, UI-04). The picker with the same id that mounts after the switch
// takes focus back. Honored for a short time only, so a picker that mounts
// much later never pulls focus.
const pickerFocusReturn = { id: null, at: 0 };
const PICKER_FOCUS_RETURN_MS = 15000;

function PropertyScopeSelect({ id, properties, currentId, onSelect, switchingId, nextById, compact = false }) {
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState(null);
  const ref = useRef(null);
  const popRef = useRef(null);
  const triggerRef = useRef(null);
  // Profile entries fall back to the first profile (today's rule). Saved-
  // property entries never do: an unknown selection (list reloading after a
  // switch) reads as "Select a property" rather than the wrong house.
  const savedEntries = properties.some((p) => p.key);
  const current = properties.find((p) => p.id === currentId) || (savedEntries ? null : properties[0]);
  const busy = !!switchingId;
  const place = useCallback(() => { if (ref.current) setRect(ref.current.getBoundingClientRect()); }, []);
  useEffect(() => {
    if (pickerFocusReturn.id !== id) return;
    if (Date.now() - pickerFocusReturn.at > PICKER_FOCUS_RETURN_MS) {
      pickerFocusReturn.id = null;
      return;
    }
    // Only when focus has nowhere better to be: an alert raised by a failed
    // switch, or a control the customer moved to, keeps it.
    const focused = document.activeElement;
    if (!focused || focused === document.body || ref.current?.contains(focused)) triggerRef.current?.focus();
    if (!busy) pickerFocusReturn.id = null;
  }, [id, busy]);
  // Keyboard: the open list takes focus on the selected option; arrows,
  // Home and End move through it.
  useEffect(() => {
    if (!open || !rect || !popRef.current) return;
    if (popRef.current.contains(document.activeElement)) return;
    const options = popRef.current.querySelectorAll('[role="option"]');
    const selected = popRef.current.querySelector('[role="option"][aria-selected="true"]');
    (selected || options[0])?.focus({ preventScroll: true });
  }, [open, rect]);
  useEffect(() => {
    if (!open) return undefined;
    place();
    const onDoc = (e) => { if (!ref.current?.contains(e.target) && !popRef.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('touchstart', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('touchstart', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, place]);
  if (!current && !savedEntries) return null;
  // Saved-property entries (a `propertyId`) are named by the HOUSE — its
  // label, else its relationship chip, else "Primary residence" / "Property"
  // — and only the primary PROPERTY reads "Primary residence" (GitHub codex
  // #4299 r2 P2). Profile entries keep the profile label.
  const savedEntry = (p) => p.propertyId !== undefined && p.propertyId !== null;
  // "Primary residence" = the primary PROFILE's primary property only; a
  // sibling profile's primary house keeps that profile's identity.
  const isPrimaryEntry = (p) => p.isPrimaryProfile === true && (!savedEntry(p) || p.isPrimaryProperty === true);
  const label = (p) => (savedEntry(p)
    ? (p.label || propertyRelationshipChip(p) || (isPrimaryEntry(p) ? 'Primary residence' : (p.isPrimaryProfile ? 'Property' : (p.profileLabel || 'Property'))))
    : (p.profileLabel || (p.isPrimaryProfile ? 'Primary' : 'Property')));
  const subline = (p) => `${isPrimaryEntry(p) ? 'Primary residence · ' : ''}${formatPropertyAddress(p) || 'No address on file'}`;
  const valueId = `${id}-value`;
  const onListKeyDown = (e) => {
    // Tab closes the list and continues from the trigger, so focus never
    // walks into the portalled list's spot at the end of <body>.
    if (e.key === 'Tab') {
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    const options = Array.from(popRef.current?.querySelectorAll('[role="option"]') || []);
    const at = options.indexOf(document.activeElement);
    const target = {
      ArrowDown: options[Math.min(at + 1, options.length - 1)],
      ArrowUp: options[Math.max(at - 1, 0)],
      Home: options[0],
      End: options[options.length - 1],
    }[e.key];
    if (!target) return;
    e.preventDefault();
    target.focus();
  };
  const pick = (p, active) => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    if (active) return;
    pickerFocusReturn.id = id;
    pickerFocusReturn.at = Date.now();
    onSelect(p.id);
  };
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      {/* aria-disabled, not disabled, while switching: a disabled button
          drops focus, and the trigger is where focus waits for the switch.
          aria-describedby reads the selected property after the name. */}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        data-glass="chip"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Choose which property you are viewing"
        aria-describedby={valueId}
        aria-disabled={busy || undefined}
        onClick={() => { if (!busy) setOpen((o) => !o); }}
        className="waves-focus-ring"
        style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: 12,
          padding: compact ? '10px 12px' : '12px 14px', minHeight: 56,
          borderRadius: 12, border: `1px solid ${open ? B.yellow : '#E7E2D7'}`,
          background: GLASS_SUBTLE, cursor: busy ? 'wait' : 'pointer', textAlign: 'left',
          fontFamily: FONTS.body, color: B.glassNavy, opacity: busy ? 0.7 : 1,
        }}
      >
        <GlassTile name={current?.isPrimaryProfile ? 'home' : 'building'} />
        {/* The glass theme flattens every weight inside a button to 600, so the
            hierarchy here is size + colour only — same scale as the visit
            cards (16 navy name, 14 muted detail). */}
        <span id={valueId} style={{ minWidth: 0, flex: 1 }}>
          <span style={{ display: 'block', fontSize: 16, fontWeight: 700, lineHeight: 1.25 }}>
            {busy ? 'Switching…' : (current ? label(current) : 'Select a property')}
          </span>
          <span style={{ display: 'block', fontSize: 14, fontWeight: 400, color: '#475569', marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {current ? subline(current) : 'Your properties are still loading'}
          </span>
        </span>
        <span style={{ display: 'inline-flex', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .2s' }}>
          <Icon name="chevronDown" size={20} strokeWidth={2} />
        </span>
      </button>
      {open && rect && createPortal(
        <div
          ref={popRef}
          role="listbox"
          aria-label="Your properties"
          onKeyDown={onListKeyDown}
          style={{
            position: 'fixed', zIndex: 9999, top: rect.bottom + 8, left: rect.left, width: rect.width,
            background: 'rgba(255,255,255,0.96)',
            backdropFilter: 'blur(24px) saturate(160%)', WebkitBackdropFilter: 'blur(24px) saturate(160%)',
            border: '1px solid #E7E2D7', borderRadius: 14, boxShadow: '0 18px 45px rgba(4,57,94,0.18)',
            padding: 6, display: 'grid', gap: 4, fontFamily: FONTS.body,
          }}
        >
          {properties.map((p) => {
            const active = p.id === currentId;
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => pick(p, active)}
                className="waves-focus-ring"
                style={{
                  display: 'flex', alignItems: 'center', gap: 12, width: '100%', padding: '10px 12px',
                  borderRadius: 10, border: `1px solid ${active ? B.yellow : 'transparent'}`,
                  background: active ? `${B.yellow}33` : 'transparent', cursor: active ? 'default' : 'pointer',
                  textAlign: 'left', fontFamily: 'inherit', color: B.glassNavy,
                }}
              >
                <GlassTile name={isPrimaryEntry(p) ? 'home' : 'building'} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span style={{ display: 'block', fontSize: 16, fontWeight: 700, lineHeight: 1.25 }}>{label(p)}</span>
                  <span style={{ display: 'block', fontSize: 14, fontWeight: 400, color: '#475569', marginTop: 3 }}>{subline(p)}</span>
                  {nextById && (
                    <span style={{ display: 'block', fontSize: 14, fontWeight: 400, color: '#475569', marginTop: 2 }}>
                      {nextById[p.id] ? `Next visit ${nextVisitLabel(nextById[p.id])}` : 'No visit scheduled'}
                    </span>
                  )}
                </span>
                {active && <span style={{ display: 'inline-flex' }}><Icon name="check" size={20} strokeWidth={2.25} /></span>}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}

// Contact session (GATE_CONTACT_LOGIN): the on-location contact's OWN
// notification choices (GET/PUT /notifications/contact-preferences) in place
// of the holder's Reminder Settings + contacts cards. Choices only narrow: a
// purpose the account holder turned off reads off and locked. Turning texts
// on needs the contact's own consent statement once (the server refuses
// otherwise); that attestation also stands in for the YES reply on a pending
// opt-in text (owner 2026-10-20).
const CONTACT_PREF_ROWS = [
  // Cancellation notices carry no per-purpose switch (for the holder or a
  // contact), so this row promises only what it controls (codex #6363 r9).
  { key: 'appointmentConfirmation', channelKey: 'appointmentConfirmationChannel', label: 'Appointment updates', desc: 'Bookings and schedule changes', icon: 'calendar' },
  { key: 'serviceReminder72h', channelKey: 'serviceReminder72hChannel', label: '3-day reminder', desc: 'A reminder three days before the visit', icon: 'clock' },
  { key: 'serviceReminder24h', channelKey: 'serviceReminder24hChannel', label: 'Day-before reminder', desc: 'A reminder the day before the visit', icon: 'bell' },
  { key: 'techEnRoute', channelKey: 'enRouteChannel', label: 'On the way', desc: 'Live technician tracking', icon: 'truck' },
  { key: 'techArrived', channelKey: 'techArrivedChannel', label: 'Technician arrival', desc: 'An alert when the technician reaches the property', icon: 'door' },
  { key: 'serviceCompleted', channelKey: 'serviceCompleteChannel', label: 'Service reports', desc: 'The report after each completed visit', icon: 'document' },
];
const CONTACT_CHANNEL_OPTIONS = [
  { value: 'both', label: 'Text & Email' },
  { value: 'sms', label: 'Text' },
  { value: 'email', label: 'Email' },
];
// Does this save OPEN a text path — a purpose that will now text the contact
// (holder has it on, contact has it on, delivery text-capable, texts not
// switched off) that was closed before? Only that needs the attestation:
// the same rule the server applies (textPathsOpened), evaluated on the
// EFFECTIVE preferences so re-enabling an email-only purpose, or a purpose
// while texts are off, never demands text consent (codex #6363 r8 P2).
const contactPatchEnablesTexts = (patch, data) => {
  const before = data?.preferences || {};
  const after = { ...before, ...patch };
  const holderOff = data?.accountOff || {};
  const textPath = (p, r) => holderOff[r.key] !== true && p[r.key] !== false && p.smsEnabled !== false
    && [undefined, null, 'both', 'sms'].includes(p[r.channelKey]);
  return CONTACT_PREF_ROWS.some((r) => textPath(after, r) && !textPath(before, r));
};

// The contact card's state machine: the read, the optimistic save with its
// per-control lock and rollback, and the attestation — kept apart from the
// rendering decisions (codex #6363 r3 P2).
function useContactNotificationPrefs() {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  // ONE save at a time (codex #6363 r4 P2): every response is a full
  // snapshot, so two in-flight saves would let the slower one overwrite the
  // newer choices, and a failure's rollback could undo the other's success.
  // Every control is disabled while a save is in flight.
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [consentChecked, setConsentChecked] = useState(false);
  const load = useCallback(() => api.getContactNotificationPrefs()
    .then((d) => { setData(d); setFailed(false); })
    .catch(() => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);
  const attested = !!data?.consentAttestedAt;
  const run = async (fn) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await fn(); } finally { busyRef.current = false; setBusy(false); }
  };
  const save = (patch) => {
    const needsConsent = !attested && contactPatchEnablesTexts(patch, data);
    if (needsConsent && !consentChecked) {
      showCustomerAlert('Please confirm the text-message consent statement first.');
      return undefined;
    }
    return run(async () => saveNow(patch, needsConsent));
  };
  const saveNow = async (patch, needsConsent) => {
    const before = data;
    setData((prev) => (prev ? { ...prev, preferences: { ...prev.preferences, ...patch } } : prev));
    try {
      setData(await api.updateContactNotificationPrefs(needsConsent ? { ...patch, consentAttested: true } : patch));
    } catch (err) {
      setData(before);
      showCustomerAlert(whenOffline(err?.message || 'Could not update your notifications. Please try again.'));
      console.error(err);
    }
  };
  // Ticking the statement IS the attestation (codex #6363 r2 P2): it is
  // recorded at once — and confirms a pending opt-in ask — rather than riding
  // on a later preference change that the already-on defaults may never make.
  const attest = (checked) => run(async () => {
    setConsentChecked(checked);
    if (!checked) return;
    try {
      setData(await api.updateContactNotificationPrefs({ consentAttested: true }));
    } catch (err) {
      setConsentChecked(false);
      showCustomerAlert(whenOffline(err?.message || 'Could not record your consent. Please try again.'));
      console.error(err);
    }
  });
  return { data, failed, busy, consentChecked, attested, load, save, attest };
}

// One master switch row of the contact card (texts, email).
function ContactMasterSwitch({ icon, label, description, on, disabled, onChange }) {
  return (
    <div data-reminder-row="" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', padding: '12px 0', borderBottom: '1px solid #E7E2D7', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 140px', minWidth: 0 }}>
        <GlassTile name={icon} size={34} />
        <NotificationLabelDisclosure label={label} description={description} />
      </div>
      <GoldSwitch on={on} disabled={disabled} onChange={onChange} label={label} />
    </div>
  );
}

// The contact's own text-consent statement, worded for the opt-in ask's
// state: a pending ask is confirmed by agreeing; after a STOP, agreeing only
// records consent — texts stay paused until the carrier START.
function ContactConsentStatement({ phone, smsOptin, checked, disabled, onChange }) {
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '12px 0 4px', borderTop: '1px solid #E7E2D7', fontSize: 14, lineHeight: 1.5, color: B.glassNavy, cursor: 'pointer' }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} style={{ width: 20, height: 20, marginTop: 2, flexShrink: 0 }} />
      <span>
        I agree to receive service text messages from Waves Pest Control{phone ? ` at ${phone}` : ''} about this property. Message and data rates may apply. Reply STOP to opt out.
        {smsOptin === 'pending' && ' We also sent you a text asking you to confirm; agreeing here confirms it.'}
        {smsOptin === 'declined' && ' Agreeing here records your consent; texts stay paused until you text START.'}
      </span>
    </label>
  );
}

// The multi-property Visits header's second half: one chip per property with
// its next visit, from the account-wide summary (accountNextRead). Choosing a
// chip re-scopes the portal to that property.
function NextVisitAtEachProperty({ properties, activePropertyId, nextById, accountNextFailed, onRetry, switchingPropertyId, onSelectProperty, compact, muted, subtle }) {
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span data-gt="eyebrow" style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: '0.11em' }}>Next visit at each property</span>
        {accountNextFailed && (
          <span role="alert" style={{ display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 14, color: muted }}>
            Next visits couldn&rsquo;t be loaded.
            <button type="button" onClick={onRetry} className="waves-focus-ring" style={{ border: 'none', background: 'none', color: B.wavesBlue, fontWeight: 700, fontSize: 14, cursor: 'pointer', padding: '8px 4px', fontFamily: 'inherit' }}>Try again</button>
          </span>
        )}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 }}>
        {properties.map((p) => {
          const active = p.id === activePropertyId;
          const n = nextById ? nextById[p.id] : undefined;
          return (
            <button
              key={p.id}
              type="button"
              // The glass theme owns a chip's surface colour, so the
              // current property uses the theme's gold accent surface
              // instead of an inline background it would override.
              {...(active ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' })}
              aria-current={active ? 'true' : undefined}
              disabled={!!switchingPropertyId}
              onClick={() => !active && onSelectProperty && onSelectProperty(p.id)}
              className="waves-focus-ring"
              style={{
                display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', borderRadius: 12,
                border: `1px solid ${active ? B.yellow : '#E7E2D7'}`, background: active ? B.yellow : subtle,
                cursor: active ? 'default' : 'pointer', textAlign: 'left', color: B.glassNavy,
              }}
            >
              <GlassTile name="calendar" />
              <span style={{ minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 15, fontWeight: 700, lineHeight: 1.25 }}>{p.profileLabel || (p.isPrimaryProfile ? 'Primary' : 'Property')}</span>
                <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: n || active ? B.glassNavy : muted, marginTop: 4 }}>
                  {n === undefined ? (accountNextFailed ? 'Next visit unavailable' : 'Checking…') : nextVisitLabel(n)}
                </span>
                {n?.serviceType && <span style={{ display: 'block', fontSize: 14, fontWeight: 400, color: active ? B.glassNavy : muted, marginTop: 2 }}>{n.serviceType}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// The one OS permission ask a contact's fresh native install needs before
// /push/native-subscribe can ever run for them (useAppNotifications.enable →
// requestNativePushPermission). Nothing while the state is still being read
// or once granted; a denial points at the phone's settings.
function ContactDeviceEnrollment({ app, muted }) {
  if (app.deviceState === 'granted' || app.deviceState === 'checking') return null;
  const denied = app.deviceState === 'denied';
  return (
    <div data-testid="contact-device-enroll" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '8px 0 12px', borderBottom: '1px solid #E7E2D7' }}>
      <span style={{ fontSize: 14, lineHeight: 1.5, color: muted, flex: '1 1 200px' }}>
        {denied ? 'App notifications are turned off for Waves in your phone’s settings.' : 'Allow app notifications on this phone to get these updates as alerts.'}
      </span>
      {!denied && (
        <button type="button" data-glass-accent="" disabled={app.busy} onClick={app.enable} style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44 }}>
          {app.busy ? 'Connecting…' : 'Connect this device'}
        </button>
      )}
    </div>
  );
}

export function ContactNotificationCard({ customer, card, sectionTitle, muted, subtle }) {
  const { data, failed, busy, consentChecked, attested, load, save, attest } = useContactNotificationPrefs();
  // The contact's own device enrollment (codex #6364 r1 P2): a contact
  // session mounts neither the bell nor the holder's app-notification rows,
  // so this card carries the one OS permission ask a fresh install needs
  // before /push/native-subscribe can ever run for them. Native app only.
  const app = useAppNotifications(isNativeApp(), customer?.id);

  if (failed && !data) {
    return (
      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="bell" size={14} strokeWidth={2} />Your notifications</div>
        <div role="alert" style={{ marginTop: 10, fontSize: 14, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px' }}>
          Your notification choices couldn&apos;t be loaded.
          <button data-glass-accent="" type="button" onClick={load} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10, display: 'block' }}>Try again</button>
        </div>
      </section>
    );
  }
  if (!data) return null;
  const prefs = data.preferences || {};
  const accountOff = data.accountOff || {};
  const phone = data.contact?.phone || customer?.phone || '';
  const rows = CONTACT_PREF_ROWS.filter((r) => r.key !== 'serviceCompleted' || !data.reportsWithheld);
  // The contact replied STOP: the carrier is the only way back (START), so
  // nothing here may read as texts switched back on (codex #6363 r3 P2).
  const stopped = data.smsOptin === 'declined';
  const channelOptions = data.emailAvailable ? CONTACT_CHANNEL_OPTIONS : CONTACT_CHANNEL_OPTIONS.filter((o) => o.value !== 'email');
  return (
    <section data-glass="card" style={{ ...card, overflow: 'hidden' }} data-testid="contact-notification-card">
      <div style={{ padding: '16px 18px', borderBottom: '1px solid #E7E2D7' }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="bell" size={14} strokeWidth={2} />Your notifications</div>
        <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Updates for this property</div>
        <p style={{ margin: '4px 0 0', fontSize: 16, lineHeight: 1.5, color: muted }}>
          Choose which updates reach you{phone ? ` at ${phone}` : ''}. The account holder decides what this property sends; you can turn yours off or pick how they reach you.
        </p>
        {data.reportsWithheld && (
          <p style={{ margin: '8px 0 0', fontSize: 14, lineHeight: 1.5, color: muted }}>Service reports for this property go to the account holder.</p>
        )}
        {stopped && (
          <p role="status" style={{ margin: '8px 0 0', fontSize: 14, lineHeight: 1.5, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px' }}>
            Texts to {phone || 'your number'} are paused because you replied STOP. To start them again, text START to the number our messages come from; the choices below are kept and apply once texts resume.
          </p>
        )}
      </div>
      <div style={{ padding: '4px 18px 12px' }}>
        <ContactMasterSwitch
          icon="smartphone" label="Text messages" description="Off stops every text and app notification to your phone; email updates are unaffected. App notifications follow your Text choices below."
          on={prefs.smsEnabled !== false} disabled={busy} onChange={() => save({ smsEnabled: prefs.smsEnabled === false })}
        />
        {isNativeApp() && <ContactDeviceEnrollment app={app} muted={muted} />}

        {data.emailAvailable && (
          <ContactMasterSwitch
            icon="mail" label="Email messages" description="Off stops every email to your address, including notices with no setting of their own; texts are unaffected."
            on={prefs.emailEnabled !== false} disabled={busy} onChange={() => save({ emailEnabled: prefs.emailEnabled === false })}
          />
        )}
        {rows.map((p, i) => {
          const holderOff = accountOff[p.key] === true;
          const isOn = !holderOff && prefs[p.key] !== false;
          return (
            <div key={p.key} data-reminder-row="" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', padding: '12px 0', borderBottom: i < rows.length - 1 ? '1px solid #E7E2D7' : 'none', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 140px', minWidth: 0 }}>
                <span style={{ width: 34, height: 34, borderRadius: 8, background: subtle, border: '1px solid #E7E2D7', color: B.glassNavy, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Icon name={p.icon} size={18} strokeWidth={1.75} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <NotificationLabelDisclosure label={p.label} description={p.desc} />
                  {holderOff && (
                    <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>Turned off for this property by the account holder</div>
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, marginLeft: 'auto', flex: '0 0 auto', justifyContent: 'flex-end' }}>
                <CustomerSelect
                  value={prefs[p.channelKey] || 'both'}
                  onChange={(e) => save({ [p.channelKey]: e.target.value })}
                  disabled={holderOff || !isOn || busy}
                  aria-label={`Delivery method for ${p.label}`}
                >
                  {channelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </CustomerSelect>
                <GoldSwitch on={isOn} disabled={holderOff || busy} onChange={() => save({ [p.key]: !isOn })} label={p.label} />
              </div>
            </div>
          );
        })}
        {!attested && (
          <ContactConsentStatement phone={phone} smsOptin={data.smsOptin} checked={consentChecked} disabled={busy} onChange={attest} />
        )}
      </div>
    </section>
  );
}

// People named on a call ("text my husband Bob too"): visit texts only, no app
// login. The account holder can stop or restart each one, or give one app
// access through the on-location contacts editor (same consent tick). Holder
// sessions only; a failed load shows a Retry banner while empty lists hide.
function ReminderContactsSection({ property, enabled, savedContactsKey, editorLocked, muted, buttonStyle, onGiveAccess }) {
  const profileId = property.customerId || property.id;
  const [list, setList] = useState([]);
  const [loadErr, setLoadErr] = useState('');
  const [busyId, setBusyId] = useState(null);
  // Shown after "Give app access" filled the editor; a contact save clears it.
  const [accessNote, setAccessNote] = useState(false);
  // A Stop / Restart bumps this: a read that started before it is dropped, so it never puts back the old state, and
  // the list then reads again (reloads), so nothing a dropped read carried (such as "also in your contacts") is lost.
  const readSeq = useRef(0);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    if (!enabled || !profileId) { setList([]); setLoadErr(''); return undefined; }
    let alive = true;
    const mine = ++readSeq.current;
    const current = () => alive && readSeq.current === mine;
    Promise.resolve(api.getReminderContacts(profileId))
      .then((res) => { if (current()) { setLoadErr(''); setList(Array.isArray(res?.reminderContacts) ? res.reminderContacts : []); } })
      .catch((err) => { console.error(err); if (current()) setLoadErr('Could not refresh reminder contacts.'); });
    return () => { alive = false; };
  // savedContactsKey: a count of contact saves, so "also in your contacts" and hasAppAccess stay current after Save.
  }, [enabled, profileId, savedContactsKey, reloads]);
  useEffect(() => { setAccessNote(false); }, [savedContactsKey]);
  if (!enabled || (!list.length && !loadErr)) return null;
  const toggle = async (person) => {
    if (busyId) return;
    setBusyId(person.id);
    try {
      const res = person.stopped
        ? await api.restartReminderContact(profileId, person.id)
        : await api.stopReminderContact(profileId, person.id);
      if (res?.reminderContact) {
        readSeq.current += 1;
        setList((prev) => prev.map((x) => (x.id === person.id ? { ...x, ...res.reminderContact } : x)));
        setReloads((n) => n + 1);
      }
    } catch (err) {
      console.error(err);
      showCustomerAlert(whenOffline(person.stopped
        ? 'Could not restart texts. Please try again.'
        : 'Could not stop texts. Please try again.'));
    } finally {
      setBusyId(null);
    }
  };
  return (
    <div data-testid="reminder-contacts" style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #E7E2D7' }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Also gets visit texts</div>
      <div style={{ fontSize: 14, color: muted, marginTop: 4, lineHeight: 1.4 }}>
        People named on a call get the booking, reminder and on-the-way texts for every visit. Stop and Restart apply to every address on this profile. Being on this list does not give app access.
      </div>
      {loadErr && (
        <div role="alert" style={{ fontSize: 14, color: B.orange, marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span>{loadErr}</span>
          <button type="button" onClick={() => setReloads((n) => n + 1)} style={{ ...buttonStyle, padding: '4px 10px', fontSize: 14 }}>Retry</button>
        </div>
      )}
      {accessNote && (
        <div role="status" style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginTop: 8 }}>
          Check the box above and tap Save to give them app access.
        </div>
      )}
      {list.map((person) => {
        const name = [person.firstName, person.lastName].filter(Boolean).join(' ') || 'Contact';
        const busy = busyId === person.id;
        return (
          <div key={person.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'space-between', padding: '10px 0', borderTop: '1px solid #E7E2D7', marginTop: 10 }}>
            <div style={{ minWidth: 0, flex: '1 1 160px' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{name}</div>
              <div style={{ fontSize: 14, color: muted }}>{formatPhoneDisplay(person.phone)}</div>
              {person.stopped && <div style={{ fontSize: 14, fontWeight: 700, color: B.orange }}>Stopped</div>}
              {person.inContacts && (
                <div style={{ fontSize: 14, color: muted }}>
                  {person.hasAppAccess ? 'Has app access. ' : ''}Also in your contacts above, which has its own text settings.
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {!person.stopped && person.canGiveAppAccess && (
                <button
                  type="button"
                  onClick={() => { if (onGiveAccess && onGiveAccess(person)) setAccessNote(true); }}
                  disabled={!!busyId || editorLocked}
                  className="waves-focus-ring"
                  style={{ ...buttonStyle, position: 'relative' }}
                >
                  Give app access
                </button>
              )}
              <button
                type="button"
                onClick={() => toggle(person)}
                disabled={!!busyId}
                aria-label={`${person.stopped ? 'Restart texts' : 'Stop texts'} for ${name}`}
                className="waves-focus-ring"
                style={{ ...buttonStyle, position: 'relative', opacity: busy ? 0.6 : 1 }}
              >
                {busy ? 'Saving...' : person.stopped ? 'Restart texts' : 'Stop texts'}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ScheduleTab({ customer, properties = [], activePropertyId: activePropertyIdProp, selectedProperty = null, onRequestVisit, onSelectProperty, onSavedScopeUnavailable, switchingPropertyId }) {
  // The entry this session is scoped to (saved-property key, else the profile
  // id). Falls back to the profile for callers that do not pass one.
  const activePropertyId = activePropertyIdProp || customer?.id;
  const currentEntry = properties.find((p) => p.id === activePropertyId) || null;
  // Saved-property entries carry `key` (GET /auth/properties?scope=saved).
  const savedScope = properties.some((p) => p.key);
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  // C4: a cancelled account keeps the schedule READS; every notification /
  // property-preference control writes through blocked routes, so those
  // sections are hidden rather than shown broken.
  const cancelledAccount = customer?.cancelled === true;
  // Contact session (GATE_CONTACT_LOGIN): the schedule READS stay; Confirm,
  // Reschedule and requests are the holder's (owner 2026-10-20: view only),
  // and the holder's preference + contact cards are replaced by the
  // contact's own notification card (ContactNotificationCard).
  const contactSession = isContactSession(customer);
  const viewOnlyContact = isViewOnlyContact(customer);
  const hideHolderPrefs = cancelledAccount || contactSession;
  const readOnlyVisits = cancelledAccount || viewOnlyContact;
  const scheduleRead = usePortalRead('schedule', () => api.getSchedule(90));
  const { loading, error: loadError } = scheduleRead;
  // A read scoped to a different house than this tab shows is stale: re-read
  // the property list and show nothing actionable until the label follows.
  const scopeStale = scopeEchoMismatch(scheduleRead.data?.propertyScope, currentEntry, savedScope, selectedProperty?.propertyId || null);
  useEffect(() => { if (scopeStale && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [scopeStale, onSavedScopeUnavailable]);
  const upcoming = scopeStale ? [] : (scheduleRead.data?.upcoming || []);
  // Self-serve re-service tie-in: /api/schedule includes { url, lanes } only
  // when GATE_RESERVICE_SELF_SERVE is on AND the customer's live plan grants
  // a lane — absent, the CTA card below simply doesn't render.
  // Withheld with the visits while stale (uncapped codex r1m P1): a retired
  // secondary makes the server fall back to the primary, and its re-service
  // link books the PRIMARY address from the secondary's screen.
  const reservice = scopeStale ? null : (scheduleRead.data?.reservice || null);
  // Does this property have a plan at all (recurring series, upcoming rows,
  // monthly billing or a live prepay term — the schedule payload's
  // hasCancellableWork)? A property with none gets no "request a visit"
  // empty state (owner 2026-09-06: only recurring customers see it).
  const hasPlanWork = scheduleRead.data?.hasCancellableWork !== false;
  const [prefs, setPrefs] = useState(null);
  const [prefsError, setPrefsError] = useState(false);
  const [propertyPrefs, setPropertyPrefs] = useState([]);
  // The Appointment-texts card lists one entry per SAVED property once the
  // server answers that shape (app property scope, PR 3); a profile-shaped
  // list keeps the per-profile card.
  const perPropertyTexts = savedScope && propertyPrefs.some((p) => p.propertyId);
  const shownTextsEntry = perPropertyTexts ? propertyPrefs.find((p) => p.id === activePropertyId) || null : null;
  const [propertyPrefsError, setPropertyPrefsError] = useState(false);
  // What an on-location contact is told they get. The report text follows the
  // account holder's own visit-complete text, so the wording carries that condition.
  const CONTACT_TEXTS_COPY = 'appointment texts and, when your own visit-complete texts are on, a text with the service report link after each visit';
  // The report text never goes to a contact our records mark as a tenant, or
  // to any contact on a property manager's account
  // (customer-contact.js slotWithheldFromReports). A contact added here has
  // no recorded role, so the copy promises only what the records decide.
  const CONTACT_REPORT_EXCEPTION_COPY = ' Contacts our records list as tenants, and contacts on a property manager\'s account other than a manager or landlord, get appointment texts only.';
  // The entries the contact card renders (one house, or the profile list).
  const contactCardEntries = perPropertyTexts
    ? propertyPrefs.filter((p) => p.id === activePropertyId)
    : propertyPrefs.length > 1 ? propertyPrefs.filter((p) => p.id === customer?.id) : propertyPrefs;

  const [confirmTimestamps, setConfirmTimestamps] = useState({});
  const [confirmingIds, setConfirmingIds] = useState({});
  const [prefsLocked, setPrefsLocked] = useState({});
  // Successful contact saves per property: the caller-named list re-reads after each one.
  const [contactSaves, setContactSaves] = useState({});
  const app = useAppNotifications(prefs?.appPreferencesAvailable === true, customer?.id);
  // Per-property attestation that listed on-location contacts agreed to
  // receive service texts. Re-attested on every contact save.
  const [contactConsent, setContactConsent] = useState({});
  const fullAccessEditor = useContactFullAccessEditor();
  // Multi-property accounts: every property's next visit for the picker and
  // the "next visit at each property" chips. Independent of the schedule
  // load so a failure here never blanks the tab; null = still loading.
  const multiProperty = properties.length > 1;
  // Saved-property scope reads the per-entry twin (/schedule/properties-next,
  // rows keyed like the entries); the profile scope keeps /account-next.
  // A contact session's entries are the rows their number is a contact on
  // (not one account's profiles), so neither read applies: the picker
  // renders without next-visit chips.
  const accountNextRead = usePortalRead(`account-next:${customer?.id}:${activePropertyId}:${multiProperty}:${savedScope}`, () => multiProperty && !contactSession
    ? (savedScope
      // A 404 here means GATE_APP_PROPERTY_SCOPE went dark while this tab was
      // open (codex #4207 r1 P1): the server has already dropped its property
      // predicate, so this tab must fall back to the profile model too —
      // re-read the property list (which now answers the profile shape) and
      // serve the profile summary meanwhile.
      ? api.getSavedPropertiesNext().then((res) => {
        // Every unified entry gets a row; a selection missing from them means
        // the office retired that house while this tab was open — the server
        // has already fallen back to the primary, so the label must follow
        // (codex #4207 r1g P1): re-read the list, which carries the honored
        // selection. The rows still render meanwhile.
        const rows = Array.isArray(res?.properties) ? res.properties : [];
        if (rows.length && !rows.some((row) => row.key === activePropertyId) && onSavedScopeUnavailable) onSavedScopeUnavailable();
        return res;
      }).catch((err) => {
        if (err?.status !== 404) throw err;
        if (onSavedScopeUnavailable) onSavedScopeUnavailable();
        return api.getAccountUpcoming();
      })
      : api.getAccountUpcoming()).then(res => Array.isArray(res?.properties) ? res.properties : [])
    : Promise.resolve(null));
  // A summary awaiting revalidation must not look like a current appointment.
  const accountNextFailed = Boolean(accountNextRead.error);
  const accountNext = accountNextRead.pending || accountNextFailed ? null : accountNextRead.data;
  const nextById = multiProperty && accountNext
    ? Object.fromEntries(properties.map((p) => [p.id, accountNext.find((row) => (savedScope ? row.key : row.id) === p.id)?.next || null]))
    : null;

  // Refresh visit data independently: a return to the app must never replace
  // unsaved service-contact edits or race an in-flight preference save.
  const loadSchedulePreferences = useCallback(() => Promise.all([
    hideHolderPrefs
      ? Promise.resolve({ data: null, failed: false })
      : api.getNotificationPrefs().then(data => ({ data, failed: false })).catch(() => ({ data: null, failed: true })),
    hideHolderPrefs
      ? Promise.resolve({ data: null, failed: false })
      : api.getPropertyNotificationPrefs().then(data => ({ data, failed: false })).catch(() => ({ data: null, failed: true })),
  ]).then(([prefsResult, propertyPrefsData]) => {
    setPrefsError(prefsResult.failed);
    setPrefs(prefsResult.data);
    setPropertyPrefsError(propertyPrefsData.failed);
    if (propertyPrefsData.data) {
      setPropertyPrefs(propertyPrefsData.data.properties || []);
      fullAccessEditor.hydrateFromPropertyPrefs(propertyPrefsData.data);
    }
  }), [hideHolderPrefs, customer, fullAccessEditor.hydrateFromPropertyPrefs]);
  useEffect(() => { void loadSchedulePreferences(); }, [loadSchedulePreferences]);

  const handleToggle = async (key) => {
    if (prefsLocked[key]) return;
    const newVal = !prefs[key];
    setPrefsLocked(prev => ({ ...prev, [key]: true }));
    setPrefs(prev => ({ ...prev, [key]: newVal }));
    try {
      await api.updateNotificationPrefs({ [key]: newVal });
    } catch (err) {
      setPrefs(prev => ({ ...prev, [key]: !newVal }));
      showCustomerAlert(whenOffline('Could not update notification preferences. Please try again.'));
      console.error(err);
    } finally {
      setPrefsLocked(prev => ({ ...prev, [key]: false }));
    }
  };

  // Optional account alerts combine delivery and Off in one control. Off
  // changes only the enable flag, retaining the saved delivery channel.
  const handleChannelChange = async (channelKey, value, enabledKey) => {
    const lockKeys = [channelKey, enabledKey].filter(Boolean);
    if (lockKeys.some(key => prefsLocked[key])) return;
    const changes = {
      ...(channelKey && value !== 'off' ? { [channelKey]: value } : {}),
      ...(enabledKey ? { [enabledKey]: value !== 'off' } : {}),
    };
    const keys = Object.keys(changes);
    if (keys.every(key => prefs[key] === changes[key])) return;
    const previous = Object.fromEntries(keys.map(key => [key, prefs[key]]));
    setPrefsLocked(prev => ({ ...prev, ...Object.fromEntries(lockKeys.map(key => [key, true])) }));
    setPrefs(prev => ({ ...prev, ...changes }));
    try {
      const result = await api.updateNotificationPrefs(changes);
      if ((enabledKey || channelKey === 'requestChannel') && keys.some(key => result.preferences?.[key] !== changes[key])) {
        throw new Error('Refresh the app to manage notification preferences.');
      }
    } catch (err) {
      setPrefs(prev => ({ ...prev, ...previous }));
      showCustomerAlert(whenOffline('Could not update delivery preference. Please try again.'));
      console.error(err);
    } finally {
      setPrefsLocked(prev => ({ ...prev, ...Object.fromEntries(lockKeys.map(key => [key, false])) }));
    }
  };

  const saveAppPreferences = async (changes) => {
    if (Object.values(prefsLocked).some(Boolean)) return;
    const keys = Object.keys(changes);
    setPrefsLocked((previous) => ({ ...previous, ...Object.fromEntries(keys.map((key) => [key, true])) }));
    try {
      const result = await api.updateNotificationPrefs(changes);
      setPrefs((previous) => ({ ...previous, ...Object.fromEntries(keys.map((key) => [key, result.preferences?.[key] ?? changes[key]])) }));
      app.refresh();
    } catch (err) {
      showCustomerAlert(whenOffline(err.message || 'Could not save app preferences. Please try again.'));
    } finally { setPrefsLocked((previous) => ({ ...previous, ...Object.fromEntries(keys.map((key) => [key, false])) })); }
  };

  const handlePropertyPrefToggle = async (propertyId, key) => {
    const property = propertyPrefs.find(p => p.id === propertyId);
    if (!property || prefsLocked[`${propertyId}:${key}`]) return;
    const current = property.preferences?.[key] !== false;
    const newVal = !current;
    const lockKey = `${propertyId}:${key}`;
    setPrefsLocked(prev => ({ ...prev, [lockKey]: true }));
    setPropertyPrefs(prev => prev.map(p => (
      p.id === propertyId
        ? { ...p, preferences: { ...(p.preferences || {}), [key]: newVal } }
        : p
    )));
    try {
      // Saved-property entries (app property scope, PR 3) address the PROFILE
      // and name the saved property; a profile entry is addressed by its id.
      const result = await api.updatePropertyNotificationPrefs(property.customerId || propertyId, {
        [key]: newVal,
        ...(property.propertyId ? { propertyId: property.propertyId } : {}),
      });
      // Only THIS toggle from the response: two quick taps on different
      // alerts run concurrently and an earlier snapshot arriving last would
      // otherwise revert the other switch (GitHub codex r4 P2).
      const confirmed = result?.preferences && result.preferences[key] !== undefined ? { [key]: result.preferences[key] } : {};
      setPropertyPrefs(prev => prev.map(p => (
        p.id === propertyId
          ? { ...p, preferences: { ...(p.preferences || {}), ...confirmed } }
          : p
      )));
      // The signed-in profile's own row changed (its primary property, or the
      // profile entry): the account-level card mirrors it.
      if ((property.customerId || propertyId) === customer.id && property.isPrimaryProperty !== false) {
        setPrefs(prev => ({ ...(prev || {}), ...confirmed }));
      }
    } catch (err) {
      setPropertyPrefs(prev => prev.map(p => (
        p.id === propertyId
          ? { ...p, preferences: { ...(p.preferences || {}), [key]: current } }
          : p
      )));
      showCustomerAlert(whenOffline('Could not update notification preferences. Please try again.'));
      console.error(err);
    } finally {
      setPrefsLocked(prev => ({ ...prev, [lockKey]: false }));
    }
  };

  const emptyServiceContact = () => makeBlankServiceContact(fullAccessEditor.meta.available);

  // Always render at least one editable contact block per property.
  const displayContacts = (property) => {
    const contacts = Array.isArray(property?.serviceContacts) ? property.serviceContacts : [];
    return contacts.length ? contacts : [emptyServiceContact()];
  };

  const setPropertyContacts = (propertyId, updater) => {
    setPropertyPrefs(prev => prev.map(p => (
      p.id === propertyId
        ? { ...p, serviceContacts: updater(displayContacts(p)) }
        : p
    )));
    // Any edit (change/add/remove) voids a previously checked attestation —
    // the stored consent must describe the list the account holder actually
    // saw when they checked the box (codex #2948 P2).
    setContactConsent(prev => (prev[propertyId] ? { ...prev, [propertyId]: false } : prev));
    fullAccessEditor.clearConsent(propertyId);
  };

  const handlePropertyContactChange = (propertyId, index, key, value) => {
    setPropertyContacts(propertyId, contacts => contacts.map((c, i) => (
      i === index ? { ...c, [key]: value, ...(key === 'phone' ? { eligibleForFullAccess: undefined } : {}) } : c
    )));
  };

  const handlePropertyContactAdd = (propertyId) => {
    setPropertyContacts(propertyId, contacts => (
      contacts.length >= MAX_PROPERTY_CONTACTS ? contacts : [...contacts, emptyServiceContact()]
    ));
  };

  const handlePropertyContactRemove = (propertyId, index) => {
    setPropertyContacts(propertyId, contacts => {
      const next = contacts.filter((_, i) => i !== index);
      return next.length ? next : [emptyServiceContact()];
    });
  };

  // "Give app access": copy a named-on-a-call person into the editor. Nothing
  // is saved until the holder ticks the consent box and taps Save. Goes through
  // setPropertyContacts so the consent tick is cleared like any other edit.
  const handleGiveAppAccess = (propertyId, person) => {
    const property = propertyPrefs.find(p => p.id === propertyId);
    if (!property) return false;
    const current = displayContacts(property);
    const isBlank = (c) => !(c.firstName || '').trim() && !(c.lastName || '').trim() && !(c.phone || '').trim() && !(c.email || '').trim();
    const digits = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    // Already in the editor (in a spot without sign-in, or a repeat tap before Save): nothing is added; the holder ticks
    // the box and saves, which attests the number.
    const already = current.some((c) => digits(c.phone) && digits(c.phone) === digits(person.phone));
    if (!already && !current.some(isBlank) && current.length >= MAX_PROPERTY_CONTACTS) {
      showCustomerAlert('All 3 contact spots are in use. Remove one first.');
      return false;
    }
    const entry = { firstName: person.firstName || '', lastName: person.lastName || '', phone: person.phone || '', email: '', accessLevel: 'view_only' };
    setPropertyContacts(propertyId, (contacts) => {
      if (contacts.some((c) => digits(c.phone) && digits(c.phone) === digits(person.phone))) return contacts;
      const at = contacts.findIndex(isBlank);
      if (at >= 0) return contacts.map((c, i) => (i === at ? entry : c));
      return contacts.length >= MAX_PROPERTY_CONTACTS ? contacts : [...contacts, entry];
    });
    const box = typeof document !== 'undefined' ? document.getElementById(`svc-contact-consent-${propertyId}`) : null;
    if (box && typeof box.focus === 'function') box.focus();
    return true;
  };

  const handlePropertyContactSave = async (propertyId) => {
    const property = propertyPrefs.find(p => p.id === propertyId);
    if (!property || prefsLocked[`${propertyId}:contact`]) return;
    const rawContacts = displayContacts(property);
    const validationErr = contactSaveValidationError(rawContacts, { contactConsent: contactConsent[propertyId], fullAccessConsent: fullAccessEditor.fullAccessConsent[propertyId], savedKeys: fullAccessEditor.savedKeys[propertyId], fullAccessAvailable: fullAccessEditor.meta.available });
    if (validationErr) { showCustomerAlert(validationErr); return; }
    const payload = buildServiceContactsSavePayload(rawContacts, { contactConsent: contactConsent[propertyId], fullAccessConsent: fullAccessEditor.fullAccessConsent[propertyId], fullAccessMeta: fullAccessEditor.meta });
    const lockKey = `${propertyId}:contact`;
    setPrefsLocked(prev => ({ ...prev, [lockKey]: true }));
    try {
      const targetProfileId = property.customerId || propertyId;
      const result = await api.updatePropertyNotificationPrefs(targetProfileId, payload);
      const nextContacts = result.serviceContacts || payload.serviceContacts;
      const sameProfile = (p) => (p.customerId ? String(p.customerId) === String(targetProfileId) : p.id === propertyId);
      const profileToggles = (p) => !p.propertyId || p.isPrimaryProperty === true;
      setPropertyPrefs(prev => prev.map(p => (sameProfile(p) ? { ...p, ...(p.id === propertyId && profileToggles(p) ? { preferences: { ...(p.preferences || {}), ...(result.preferences || {}) } } : {}), serviceContacts: nextContacts } : p)));
      fullAccessEditor.recordSaved(propertyId, propertyPrefs, sameProfile, nextContacts);
      setContactConsent(prev => ({ ...prev, [propertyId]: false }));
      setContactSaves(prev => ({ ...prev, [propertyId]: (prev[propertyId] || 0) + 1 }));
    } catch (err) {
      if (err?.status === 409) void loadSchedulePreferences();
      showCustomerAlert(contactSaveErrorMessage(err, whenOffline('Could not save the on-location contacts. Please try again.')));
      console.error(err);
    } finally { setPrefsLocked(prev => ({ ...prev, [lockKey]: false })); }
  };

  const handleConfirm = async (id, shown) => {
    if (confirmingIds[id]) return;
    setConfirmingIds(prev => ({ ...prev, [id]: true }));
    try {
      await api.confirmAppointment(id, shown);
      const ts = new Date();
      setConfirmTimestamps(prev => ({ ...prev, [id]: ts }));
      await scheduleRead.refresh();
    } catch (err) {
      console.error(err);
      showCustomerAlert('Could not confirm this appointment. Refreshing latest status...');
      try {
        await scheduleRead.refresh();
      } catch (e) { console.error(e); }
    } finally {
      setConfirmingIds(prev => ({ ...prev, [id]: false }));
    }
  };

  const formatConfirmTs = (ts) => {
    if (!ts) return '';
    return ts.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' at ' +
      ts.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  };

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const primaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: B.glassNavy,
    color: '#fff',
    border: 'none',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 16px',
    fontSize: 14,
    minHeight: 48,
    position: 'relative',
  };
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
  };

  if (scheduleRead.saved || scheduleRead.offline) {
    return <SavedPortalRead title="Saved upcoming visits" read={scheduleRead}>
      <SavedVisitDetails visits={scheduleRead.data?.upcoming || []} />
    </SavedPortalRead>;
  }

  if (loading) {
    return (
      <PortalStatePanel
        icon="calendar"
        eyebrow="Upcoming Visits"
        title="Loading schedule"
        message="Checking upcoming appointments, reminders, and confirmation status."
      />
    );
  }

  if (loadError) {
    return (
      <PortalStatePanel
        icon="warning"
        tone="danger"
        eyebrow="Upcoming Visits"
        title="Could not load your schedule"
        message={loadError}
        actionLabel="Try Again"
        onAction={scheduleRead.refresh}
      />
    );
  }

  // Compute time-awareness for each service
  const now = new Date();
  const enriched = upcoming.map((s, idx) => {
    const svcDate = parseDate(s.date);
    const diffHrs = (svcDate - now) / (1000 * 60 * 60);
    // ET-calendar-day math, not rolling hours: a 46-hours-out visit is
    // "2 days", not "Tomorrow", and the counter can't drift before noon.
    const dayDiff = etDayDiff(s.date);
    const isToday = dayDiff === 0;
    const isTomorrow = dayDiff === 1;
    const isSoon = isTomorrow;
    const isFuture = dayDiff != null && dayDiff > 1;
    const daysUntil = dayDiff == null ? 0 : Math.max(0, dayDiff);
    const visitNum = s.visitNumber || (idx + 1);
    const description = getScheduleVisitDescription(s.serviceType, visitNum);
    return { ...s, svcDate, diffHrs, isToday, isTomorrow, isSoon, isFuture, daysUntil, visitNum, description };
  });

  // Split completed visits from upcoming
  const recentCompleted = (upcoming || [])
    .filter(s => s.status === 'completed')
    .slice()
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 2);
  const upcomingOnly = enriched.filter(s => s.diffHrs > -24 && s.status !== 'completed');

  // The Service Today tile used to pulse forever; it is a static tile now
  // (motion audit 2026-11-02, owner pick 3A).
  const scheduleGlassCss = `
  /* GlassTile inside a gold accent chip: the theme's [data-glass-accent] *
     rule fills every svg shape navy — keep the lucide strokes as strokes. */
  [data-glass-accent] .glass-tile svg * { fill: none !important; }
`;

  // Time TBD note helper
  const renderTimeTBD = (s) => {
    if (s.windowStart) return null;
    // GATE_DAY_ONLY_PROMISE: the time line above already says the window is texted the day before.
    if (s.day_only) return null;
    if (s.customerPickBy) {
      const canPickNow = Boolean(s.rescheduleUrl && !readOnlyVisits);
      return (
        <div style={{ fontSize: 14, color: '#92400E', marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#FFFBEB', border: '1px solid #FDE68A' }}>
          <CustomerPickDeadlineNote pickBy={s.customerPickBy} canPickNow={canPickNow} />
          {canPickNow && (
            <div style={{ marginTop: 8 }}>
              <PortalSpaLink href={s.rescheduleUrl} data-glass-accent="" style={{
                ...secondaryButton, padding: '9px 14px', textDecoration: 'none', fontSize: 14, display: 'inline-flex', alignItems: 'center',
              }}>Pick a time</PortalSpaLink>
            </div>
          )}
        </div>
      );
    }
    const prefTime = customer?.preferredTimeWindow;
    return (
      <div style={{ fontSize: 14, color: '#92400E', marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#FFFBEB', border: '1px solid #FDE68A' }}>
        {prefTime
          ? `We'll aim for your preferred ${prefTime.toLowerCase()} window`
          : "We'll confirm your time window 72 hours before this visit"}
      </div>
    );
  };

  // Confirm button with timestamp
  const renderConfirmBtn = (s, compact) => {
    const ts = confirmTimestamps[s.id];
    if (s.customerConfirmed || ts) {
      return (
        <span style={{
          flex: compact ? undefined : 1,
          padding: compact ? '9px 14px' : '10px 14px',
          borderRadius: 8, background: GLASS_SUBTLE,
          color: B.glassNavy, border: '1px solid #E7E2D7', fontSize: 14, fontWeight: 700, textAlign: 'center',
          display: 'inline-flex', alignItems: 'center', gap: 4,
        }}>
          <Icon name="check" size={16} strokeWidth={1.75} /> Confirmed{ts ? ` ${formatConfirmTs(ts)}` : ''}
        </span>
      );
    }
    // C4 (codex GH r4 P1): a cancelled session is read-only — confirming is
    // a write (its route is not widened for cancelled reads), so no button.
    // The Confirmed badge above still renders: it is pure status display.
    // A contact session is view-only too (owner 2026-10-20).
    if (readOnlyVisits) return null;
    // A visit handed to the customer has no time yet: the server refuses a
    // confirm (409 PICK_A_TIME); the card's "Pick a time" link is the action.
    if (s.customerPickBy) return null;
    const busy = !!confirmingIds[s.id];
    return (
      <button type="button" onClick={() => handleConfirm(s.id, { date: s.date, windowStart: s.windowStart })} disabled={busy} data-glass-accent="" data-glass-size="primary" style={{
        ...primaryButton, padding: compact ? '9px 14px' : '10px 14px', flex: compact ? undefined : 1,
        fontSize: 14,
        opacity: busy ? 0.6 : 1, cursor: busy ? 'wait' : 'pointer',
      }}>{busy ? 'Confirming...' : 'Confirm'}</button>
    );
  };

  // Featured card with full timeline (Today / Tomorrow-48hrs / first card)
  const renderFeaturedCard = (s) => {
    const isGreen = s.isToday;
    const isOrange = s.isSoon;
    const toneColor = isGreen ? B.green : isOrange ? B.orange : B.wavesBlue;
    const toneBg = isGreen ? GLASS_SUBTLE : isOrange ? '#FFF7ED' : '#F8FCFE';
    const toneBorder = isGreen ? '#E7E2D7' : isOrange ? '#FED7AA' : '#BFDBFE';

    return (
      <div key={s.id} data-glass="card" style={{
        ...card,
        overflow: 'hidden',
        border: `1px solid ${toneBorder}`,
      }}>
        <div style={{
          background: toneBg, padding: '16px 18px', color: B.glassNavy,
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14,
          borderBottom: `1px solid ${toneBorder}`,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{
              width: 34, height: 34, borderRadius: 8, background: '#fff',
              border: `1px solid ${toneBorder}`,
              color: toneColor, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              flexShrink: 0,
            }}>
              <Icon name={isGreen ? 'truck' : isOrange ? 'clock' : 'calendar'} size={18} strokeWidth={1.9} />
            </span>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0, color: toneColor }}>
                {isGreen ? 'Service Today' : isOrange ? 'Service Tomorrow' : 'Next Up'}
              </div>
              <div style={{ marginTop: 3, fontSize: 18, fontWeight: 700, color: B.glassNavy }}>
                {s.customerPickBy ? PICK_DAY_LABEL : s.svcDate.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}
              </div>
            </div>
          </div>
          {!isGreen && !s.customerPickBy && (
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 24, fontWeight: 700, fontFamily: FONTS.ui, color: B.glassNavy }}>{s.daysUntil}</div>
              <div style={{ fontSize: 14, color: muted, textTransform: 'uppercase', letterSpacing: 0, fontWeight: 700 }}>{s.daysUntil === 1 ? 'day' : 'days'}</div>
            </div>
          )}
        </div>

        <div style={{ padding: '16px 18px' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{s.serviceType}</div>
          <div style={{ fontSize: 14, color: muted, marginTop: 3 }}>
            {s.windowStart ? `${formatTime(s.windowStart)} - ${formatTime(arrivalWindowEnd(s.windowStart))}` : (s.customerPickBy ? 'Pick a time' : (s.day_only && s.arrival_note ? s.arrival_note : 'Time TBD'))}
          </div>

          {/* Service description */}
          <div style={{
            fontSize: 14, color: B.glassNavy, marginTop: 10,
            padding: '10px 12px', borderRadius: 8,
            background: subtle, border: '1px solid #E7E2D7',
          }}>
            Visit #{s.visitNum} — {s.description}
          </div>
          <VisitPrepGuidance visit={s} subtle={subtle} />
          {renderTimeTBD(s)}

          {/* Communication Timeline — the holder's promises, built from the
              holder's prefs. A read-only session has none loaded (a contact's
              own choices live on their notification card, and a withheld
              report never comes), so it promises nothing (codex #6363 r6). */}
          {!readOnlyVisits && (
          <div style={{
            marginTop: 14, padding: 12, borderRadius: 10,
            background: subtle, border: '1px solid #E7E2D7',
          }}>
            <div data-glass="chip" style={{ ...sectionTitle, marginBottom: 8 }}>
              <Icon name="bell" size={14} strokeWidth={2} />
              You'll hear from us
            </div>
            {[
              { enabled: prefs?.serviceReminder72h !== false, icon: 'clock', label: `72-hour ${REMINDER_CHANNEL_LABELS[prefs?.serviceReminder72hChannel] || 'text'} reminder`, time: '3 days before your visit', done: s.diffHrs <= 72 },
              { enabled: prefs?.serviceReminder24h !== false, icon: 'bell', label: `24-hour ${REMINDER_CHANNEL_LABELS[prefs?.serviceReminder24hChannel] || 'text'} reminder`, time: 'Day before your visit', done: s.diffHrs <= 24 },
              { icon: 'truck', label: 'Tech en route', time: '~1 hour before arrival - live GPS', done: false, active: s.isToday },
              { icon: 'document', label: 'Service complete report', time: 'Products used + tech notes delivered using your saved contact preferences', done: false },
            ].filter((step) => step.enabled !== false).map((step, i, steps) => (
              // One icon per step, the shared square tile, 16/14 text — the
              // same row idiom as the notification lists (owner 2026-09-06).
              <div key={step.label} style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: i < steps.length - 1 ? 10 : 0 }}>
                <GlassTile
                  name={step.icon}
                  size={32}
                  color={step.done ? B.green : step.active ? B.orange : B.glassNavy}
                  background={step.active ? '#FFF7ED' : GLASS_SUBTLE}
                  border={step.active ? '#FED7AA' : '#E7E2D7'}
                />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 16, fontWeight: 700, color: step.done ? B.green : step.active ? B.orange : B.glassNavy }}>
                    {step.label}
                  </div>
                  <div style={{ fontSize: 14, color: muted, marginTop: 1 }}>{step.time}</div>
                </div>
              </div>
            ))}
          </div>
          )}

          {/* Confirm + Reschedule — C4: both are appointment mutations, so a
              cancelled (read-only) session renders neither control; the
              tokenized reschedule route refuses inactive accounts
              server-side too. The Confirmed badge (status display) stays. */}
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            {renderConfirmBtn(s, false)}
            {!readOnlyVisits && (
              <PortalSpaLink href={s.rescheduleUrl || `sms:+19412975749?body=Hi Waves, I'd like to reschedule my ${s.serviceType} on ${s.svcDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}. What's available?`} data-glass-accent="" style={{
                ...secondaryButton, padding: '10px 14px', flex: 1, textDecoration: 'none',
                fontSize: 14, position: 'relative',
              }}>Reschedule</PortalSpaLink>
            )}
          </div>
        </div>
      </div>
    );
  };

  // Compact card for future (3+ days) services
  const renderCompactCard = (s) => (
    <div key={s.id} data-glass="card" style={{
      ...card,
      padding: 16,
      display: 'flex', gap: 14, alignItems: 'center',
      flexWrap: compact ? 'wrap' : 'nowrap',
    }}>
      <div style={{
        minWidth: 52, height: 52, borderRadius: 8,
        background: subtle, border: '1px solid #E7E2D7',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      }}>
        {s.customerPickBy ? (
          <Icon name="calendar" size={22} strokeWidth={1.75} />
        ) : (
          <>
            <div style={{ fontSize: 18, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui, lineHeight: 1 }}>
              {s.svcDate.getDate()}
            </div>
            <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', marginTop: 2 }}>
              {s.svcDate.toLocaleDateString('en-US', { month: 'short' })}
            </div>
          </>
        )}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>{s.serviceType}</div>
        {s.customerPickBy && <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginTop: 2 }}>{PICK_DAY_LABEL}</div>}
        <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>
          {s.windowStart ? `${formatTime(s.windowStart)} - ${formatTime(arrivalWindowEnd(s.windowStart))}` : (s.customerPickBy ? 'Pick a time' : (s.day_only && s.arrival_note ? s.arrival_note : 'Time TBD'))}
        </div>
        <div style={{ fontSize: 14, color: B.grayDark, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          Visit #{s.visitNum} — {s.description}
        </div>
        {renderTimeTBD(s)}
        {/* Actions only — the "In N days" countdown is gone (owner 2026-09-06:
            the date tile already says when). */}
        <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          {renderConfirmBtn(s, true)}
          {/* C4: no Reschedule mutation control for a cancelled or contact session. */}
          {!readOnlyVisits && (
            <PortalSpaLink href={s.rescheduleUrl || `sms:+19412975749?body=Hi Waves, I'd like to reschedule my ${s.serviceType} on ${s.svcDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}. What's available?`} data-glass-accent="" style={{
              ...secondaryButton, padding: '9px 14px', textDecoration: 'none',
              fontSize: 14, position: 'relative',
            }}>Reschedule</PortalSpaLink>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <style>{scheduleGlassCss}</style>

      {(multiProperty || scopeStale) && (
        <section data-glass="card" style={{ ...card, padding: compact ? 16 : 20 }}>
          {scopeStale && (
            <div style={{ fontSize: 14, color: B.grayDark, lineHeight: 1.5, marginBottom: multiProperty ? 12 : 0 }}>
              Your property selection changed. Refreshing…
            </div>
          )}
          {multiProperty && (
            <div style={{ display: 'grid', gap: 14 }}>
              <div style={{ display: 'grid', gap: 6 }}>
                <span data-gt="eyebrow" style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: '0.11em' }}>You're viewing</span>
                <PropertyScopeSelect
                  id="visits-property-scope"
                  properties={properties}
                  currentId={activePropertyId}
                  onSelect={onSelectProperty}
                  switchingId={switchingPropertyId}
                  nextById={nextById}
                  compact={compact}
                />
              </div>
              {!contactSession && (
                <NextVisitAtEachProperty
                  properties={properties}
                  activePropertyId={activePropertyId}
                  nextById={nextById}
                  accountNextFailed={accountNextFailed}
                  onRetry={accountNextRead.refresh}
                  switchingPropertyId={switchingPropertyId}
                  onSelectProperty={onSelectProperty}
                  compact={compact}
                  muted={muted}
                  subtle={subtle}
                />
              )}
            </div>
          )}
        </section>
      )}

      {/* Empty state — the schedule API is the only source of truth; never
          invent a next-treatment month or mosquito restart the customer's
          plan may not include (tranche-1 truth fix) */}
      {/* resolveActiveTierName, not raw tier truthiness: 'One-Time' / 'Commercial'
          are non-member tiers and must not resurrect the panel (codex P2). */}
      {/* A contact session has no plan facts at all (no tier, no cancellable
          work) and still needs the panel — its own copy below (codex r22). */}
      {upcomingOnly.length === 0 && (hasPlanWork || !!resolveActiveTierName(customer) || contactSession) && (
        // A cancelled account (C4) can't create requests — every
        // request-creation route is blocked for this session, so the copy
        // must not instruct an impossible action (codex GH r14 P2).
        <PortalStatePanel
          icon="leaf"
          eyebrow="Upcoming Visits"
          title={readOnlyVisits ? 'No visits scheduled' : 'No upcoming services scheduled'}
          message={cancelledAccount
            ? 'Your plan is cancelled, so no visits are scheduled. Your past service records remain available.'
            : viewOnlyContact
              ? 'Nothing is on the calendar for this property yet. You will see upcoming visits here as they are booked.'
              : "Nothing is on your calendar yet. Request a visit and we'll get you scheduled."}
          actionLabel={readOnlyVisits ? undefined : 'Request a Visit'}
          onAction={readOnlyVisits ? undefined : onRequestVisit}
          actionStyle={primaryButton}
          actionIsPrimary
        />
      )}

      {/* Service cards — time-based rendering */}
      {upcomingOnly.map((s, idx) => {
        // Today or within 48hrs: full card with timeline
        if (s.isToday || s.isSoon) return renderFeaturedCard(s);
        // First card always gets featured treatment
        if (idx === 0) return renderFeaturedCard(s);
        // Future (3+ days): compact card
        return renderCompactCard(s);
      })}

      {/* Free re-service tie-in — same self-serve scheduler the office
          texts (/reservice/:token). Server-gated: `reservice` is only in
          the payload when the gate is on and the plan grants a lane. */}
      {reservice?.url ? (
        <section data-glass="card" style={{ ...card, padding: compact ? 20 : 24 }}>
          {/* Phones stack copy over the button — side-by-side squeezed the
              copy into a 3-word column next to a full-width CTA (08-28). */}
          <div style={{ display: 'flex', flexDirection: compact ? 'column' : 'row', justifyContent: 'space-between', gap: compact ? 14 : 16, alignItems: compact ? 'stretch' : 'center' }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy }}>
                {reservice.lanes?.includes('lawn') && !reservice.lanes?.includes('pest')
                  ? 'Lawn trouble between visits?'
                  : 'Pests back between visits?'}
              </div>
              <div style={{ marginTop: 4, fontSize: 14, color: B.grayDark, lineHeight: 1.55 }}>
                Breakthrough activity is covered by your plan — book a free
                re-service and we'll send a tech back out, no charge.
              </div>
            </div>
            <PortalSpaLink href={reservice.url} data-glass-accent="" style={{ ...secondaryButton, padding: '10px 14px', textDecoration: 'none', fontSize: 14, flexShrink: 0, textAlign: 'center' }}>
              Book a free re-service
            </PortalSpaLink>
          </div>
        </section>
      ) : null}

      {/* Recent Completed Visits */}
      {recentCompleted.length > 0 && (
        <section data-glass="card" style={{ ...card, padding: 20, marginTop: 4 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="clock" size={14} strokeWidth={2} />Recent Visits</div>
          {recentCompleted.map(s => {
            const sDate = parseDate(s.date);
            return (
              <div key={s.id} style={{
                background: subtle, borderRadius: 8, padding: '12px 14px', marginTop: 10,
                border: '1px solid #E7E2D7', display: 'flex', gap: 12, alignItems: 'center',
              }}>
                <div style={{
                  width: 9, height: 9, borderRadius: '50%', background: B.green, flexShrink: 0,
                }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{s.serviceType}</div>
                    <div style={{ fontSize: 14, color: muted }}>
                      {sDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                    </div>
                  </div>
                  <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>
                    {s.technician}{s.productsApplied ? ` · ${s.productsApplied}` : ''}
                  </div>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Notification Preferences — when the prefs request failed, say so
          with a retry instead of silently omitting the section (the schedule
          above stays fully usable). */}
      {contactSession && <ContactNotificationCard customer={customer} card={card} sectionTitle={sectionTitle} muted={muted} subtle={subtle} />}

      {prefsError && !prefs && !hideHolderPrefs && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="bell" size={14} strokeWidth={2} />Reminder Settings</div>
          <div role="alert" style={{ marginTop: 10, fontSize: 14, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px' }}>
            Your schedule is up to date, but notification preferences couldn&apos;t be loaded.
            <button data-glass-accent="" type="button" onClick={loadSchedulePreferences} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10, display: 'block' }}>Try again</button>
          </div>
        </section>
      )}
      {prefs && !hideHolderPrefs && (
        <section data-glass="card" style={{ ...card, overflow: 'hidden' }}>
          <div style={{ padding: '16px 18px', borderBottom: '1px solid #E7E2D7' }}>
            <div data-glass="chip" style={sectionTitle}><Icon name="bell" size={14} strokeWidth={2} />Reminder Settings</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Service notifications</div>
            <p id="appointment-delivery-note" style={{ margin: '4px 0 0', fontSize: 16, lineHeight: 1.5, color: muted }}>
              {perPropertyTexts
                ? 'Delivery methods apply across your account. Turn appointment alerts on or off under Property notifications below.'
                : 'Choose how you receive each update.'}
            </p>
            <EmailBounceBanner emailBounce={prefs.emailBounce} canEditEmail={customer} />
            <EmailResubscribeNotice resubscribe={prefs.emailResubscribe} />
            <AppNotificationSettings prefs={prefs} app={app} saving={Object.values(prefsLocked).some(Boolean)} onSave={saveAppPreferences} />
          </div>
          <div style={{ padding: '4px 18px 12px' }}>
            {(() => {
              const items = [
                { key: 'appointmentConfirmation', channelKey: 'appointmentConfirmationChannel', label: 'Appointment updates', desc: 'Bookings, changes and cancellations', icon: 'calendar', locked: false, defaultOn: true },
                { key: 'serviceReminder72h', channelKey: 'serviceReminder72hChannel', label: '3-day reminder', desc: 'A reminder three days before your visit', icon: 'clock', locked: false, defaultOn: true },
                { key: 'serviceReminder24h', channelKey: 'serviceReminder24hChannel', label: 'Day-before reminder', desc: 'A reminder the day before your visit', icon: 'bell', locked: false, defaultOn: true },
                { key: 'techEnRoute', channelKey: 'enRouteChannel', label: 'On the way', desc: 'Live technician tracking', icon: 'truck', locked: false, defaultOn: true },
                // Arrival alert — fires when the tracker flips to on-site, the
                // moment the tech reaches the property. Independent of the
                // en-route text so a customer can keep one and mute the other.
                // Text / Email / Both: the arrival email twin (retired
                // 2026-08-06) is back on the owner's 2026-09-06 go.
                { key: 'techArrived', channelKey: 'techArrivedChannel', label: 'Technician arrival', desc: 'An alert when your technician reaches the property', icon: 'door', locked: false, defaultOn: true },
                // Weather & property advisories (portal roadmap bet 6, owner
                // ruling 2026-08-13: push + bell). A NEW alert type must ship
                // with its self-service opt-out on the live settings surface
                // (codex #3390 P1) — this is a deliberate, single-item
                // extension of the 2026-07-09 "stops at appointment alerts"
                // ruling, which predates this lane. No channelKey: these are
                // app/bell advisories only — never SMS or email.
                ...(prefs.appPreferencesAvailable ? [{ key: 'serviceCompleted', channelKey: 'serviceCompleteChannel', label: 'Service reports', desc: 'Choose text or app alerts; app may fall back to text. Off stops all report notifications, including emails. Reports remain in Documents.', icon: 'document', locked: false, defaultOn: true }] : []),
                { key: 'weatherAlerts', label: 'Weather & property alerts', desc: 'Rain and lawn advisories in the app. Choose Off to stop these alerts.', icon: 'cloudRain', locked: false, defaultOn: true },
                // Owner ruling 2026-07-09: the list stops at the appointment
                // alerts. Auto En Route from GPS (internal detail of the
                // en-route alert above), Service Complete Report (locked
                // always-on — a toggle that can't toggle is noise), Billing
                // Reminder (copy promised a "monthly charge" that doesn't
                // match per-application billing; the Billing tab keeps the
                // real billing-texts control), and Seasonal Lawn Tips were
                // removed from this customer-facing list. The underlying
                // notification_prefs columns stay honored server-side —
                // existing opt-outs keep working, and the irrigation weekly
                // email footer offers the reply-to opt-out (migration
                // 20260709000030).
              ];
              return items.map((p, i) => {
              const isOn = p.locked ? true : (prefs[p.key] !== undefined ? prefs[p.key] : (p.defaultOn || false));
              const propertyOwned = perPropertyTexts && PROPERTY_OWNED_PREF_KEYS.includes(p.key);
              const optionalDelivery = p.key === 'serviceCompleted' || p.key === 'weatherAlerts';
              return (
                <div key={p.key} data-reminder-row="" style={{
                  // Let each label and its controls share a row while they
                  // fit, then wrap the control group together on narrow screens.
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                  flexWrap: 'wrap',
                  padding: '12px 0',
                  borderBottom: i < items.length - 1 ? '1px solid #E7E2D7' : 'none',
                  gap: 12,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 140px', minWidth: 0 }}>
                    <span style={{ width: 34, height: 34, borderRadius: 8, background: subtle, border: '1px solid #E7E2D7', color: B.glassNavy, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                      <Icon name={p.icon} size={18} strokeWidth={1.75} />
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <NotificationLabelDisclosure label={p.label} description={p.desc} />
                      {p.locked && (
                        <div style={{ fontSize: 14, color: B.orange, marginTop: 2, fontWeight: 700 }}>Required for service coordination</div>
                      )}
                    </div>
                  </div>
                  {/* Legacy appointment switches stay beside their delivery
                      choice. Optional account alerts use a single select. */}
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0,
                    marginLeft: 'auto',
                    flex: '0 0 auto',
                    justifyContent: 'flex-end',
                  }}>
                  {p.channelKey && (() => {
                    // Email/Both can only be offered once an email is on file —
                    // otherwise the backend silently falls back to SMS and the
                    // customer would think email was configured when it wasn't.
                    // Channels are account-level: on a secondary property the
                    // account primary's email counts (the senders fall back to
                    // it), so key on the server's account-level flag when the
                    // payload carries it (#1995 E) and on this row otherwise.
                    const hasEmail = prefs && prefs.channelEmailAvailable != null
                      ? !!prefs.channelEmailAvailable
                      : !!customer.email;
                    const supportsApp = prefs.appPreferencesAvailable && APP_CHANNEL_KEYS.includes(p.channelKey);
                    const emailOptions = hasEmail && p.channelKey !== 'serviceCompleteChannel' ? CHANNEL_OPTIONS : CHANNEL_OPTIONS.filter(o => o.value === 'sms');
                    const opts = supportsApp ? [...emailOptions, APP_OPTION] : emailOptions;
                    // With per-property texts active the on/off answer for the
                    // five appointment alerts is the SELECTED house's, so its
                    // delivery choice stays selectable when the house enables an
                    // alert the profile row has off (GitHub codex #4299 r3 P2).
                    const alertOn = perPropertyTexts && PROPERTY_OWNED_PREF_KEYS.includes(p.key)
                      ? shownTextsEntry?.preferences?.[p.key] !== false
                      : isOn;
                    const selectable = optionalDelivery || (alertOn && opts.length > 1);
                    return (
                      <CustomerSelect
                        data-testid={propertyOwned ? `per-property-${p.key}` : undefined}
                        value={optionalDelivery && !isOn ? 'off' : prefs[p.channelKey] === 'push' || hasEmail ? (prefs[p.channelKey] || 'sms') : 'sms'}
                        onChange={(e) => handleChannelChange(p.channelKey, e.target.value, optionalDelivery ? p.key : undefined)}
                        disabled={!selectable || !!prefsLocked[p.channelKey] || (optionalDelivery && !!prefsLocked[p.key])}
                        aria-label={`Delivery method for ${p.label}`}
                        aria-describedby={propertyOwned ? 'appointment-delivery-note' : undefined}
                      >
                        {opts.map(o => <option key={o.value} value={o.value} disabled={o.value === 'push' && !app.ready}>{o.label}</option>)}
                        {optionalDelivery && <option value="off">Off</option>}
                      </CustomerSelect>
                    );
                  })()}
                  {p.key === 'weatherAlerts' && (
                    <CustomerSelect
                      value={isOn ? 'push' : 'off'}
                      onChange={(e) => handleChannelChange(null, e.target.value, p.key)}
                      disabled={!!prefsLocked[p.key]}
                      aria-label={`Delivery method for ${p.label}`}
                    >
                      <option value="push">App</option>
                      <option value="off">Off</option>
                    </CustomerSelect>
                  )}
                  {!propertyOwned && !optionalDelivery && (
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                      <GoldSwitch on={isOn} onChange={() => handleToggle(p.key)} label={p.label} locked={p.locked} />
                      {p.locked && (
                        <span style={{ fontSize: 14, color: muted, textTransform: 'uppercase', letterSpacing: 0 }}>Locked</span>
                      )}
                    </div>
                  )}
                  </div>
                </div>
              );
              });
            })()}
            {prefs.appPreferencesAvailable && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: '1px solid #E7E2D7' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 140px', minWidth: 0 }}>
                  <GlassTile name="mail" size={34} />
                  <NotificationLabelDisclosure label="Request updates" description="Updates when your service request is received or changes" />
                </div>
                <CustomerSelect aria-label="Delivery method for request updates" value={prefs.requestChannel || 'email'}
                  disabled={!!prefsLocked.requestChannel} onChange={(e) => handleChannelChange('requestChannel', e.target.value)}>
                  <option value="email">Email</option>
                  <option value="push" disabled={!app.ready && prefs.requestChannel !== 'push'}>App</option>
                </CustomerSelect>
              </div>
            )}
          </div>
        </section>
      )}

      {propertyPrefsError && (
        <section role="alert" data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Property contacts couldn&rsquo;t be loaded</div>
          <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>Your schedule is still available. Try again to manage notification recipients for each property.</div>
          <button data-glass-accent="" type="button" onClick={loadSchedulePreferences} style={{ ...secondaryButton, marginTop: 10 }}>Try again</button>
        </section>
      )}

      {propertyPrefs.length > 0 && !hideHolderPrefs && (
        <section data-glass="card" style={{ ...card, overflow: 'hidden' }}>
          <div style={{ padding: '16px 18px', borderBottom: '1px solid #E7E2D7' }}>
            {(propertyPrefs.length > 1 || perPropertyTexts) ? (
              <>
                <div data-glass="chip" style={sectionTitle}><Icon name="bell" size={14} strokeWidth={2} />Property Notifications</div>
                <div style={{ marginTop: 6, fontSize: 22, fontWeight: 700, color: B.glassNavy }}>Appointment notifications</div>
                <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>Delivered by app, text, or email, as you chose under Service notifications.</div>
                <div style={{ marginTop: 12 }}>
                  {/* Under the saved-property scope the server lists one entry
                      per SAVED property (id = the entry key, so this picker
                      and the page selection agree): a primary property reads
                      its profile's notification_prefs row, a non-primary one
                      its own toggles (app property scope, PR 3). A profile-
                      shaped list (gate off) still lists profiles. */}
                  <PropertyScopeSelect
                    id="notifications-property-scope"
                    properties={savedScope ? propertyPrefs : properties}
                    currentId={savedScope && !perPropertyTexts ? customer.id : activePropertyId}
                    onSelect={onSelectProperty}
                    switchingId={switchingPropertyId}
                    nextById={savedScope ? null : nextById}
                    compact
                  />
                </div>
                {savedScope && (
                  <div style={{ fontSize: 14, color: muted, marginTop: 8 }}>
                    {perPropertyTexts
                      ? 'Each property keeps its own appointment notifications. On-location contacts are shared across this profile.'
                      : 'These settings apply to every property on this profile.'}
                  </div>
                )}
                <div style={{ fontSize: 15, color: muted, marginTop: 10 }}>
                  {perPropertyTexts && !shownTextsEntry
                    ? 'Select a property above to manage its appointment notifications.'
                    : perPropertyTexts
                    ? (shownTextsEntry?.isPrimaryProperty
                      ? 'Your primary residence gets every alert unless you turn one off.'
                      : shownTextsEntry?.quietByDefault
                        ? 'Rentals and managed properties start quiet. Turn on what you want to hear about here.'
                        : 'This property follows your primary residence until you change a setting here.')
                    : (customer.isPrimaryProfile
                      ? 'Your primary residence gets every alert unless you turn one off.'
                      : 'Other properties start quiet. Turn on what you want to hear about here.')}
                </div>
              </>
            ) : (
              <>
                <div data-glass="chip" style={sectionTitle}><Icon name="smartphone" size={14} strokeWidth={2} />Contacts</div>
                <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>On-location contacts</div>
                <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>
                  {savedScope && properties.length > 1
                    // One profile, several saved houses: contacts and texts are
                    // stored per PROFILE, so a tenant added here hears about
                    // every house — say so (codex #4207 r1c).
                    ? `Add up to ${MAX_PROPERTY_CONTACTS} people — a spouse, tenant, or property manager — to get appointment texts. They apply to every property on this profile.`
                    : `Add up to ${MAX_PROPERTY_CONTACTS} people — a spouse, tenant, or property manager — to get appointment texts for this property.`}
                </div>
              </>
            )}
          </div>
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {/* A lone SECONDARY saved property (the primary retired) still gets its
                own toggles — never the contacts-only card editing the profile
                defaults (GitHub codex r0 P2). */}
            {contactCardEntries.map((property) => {
              const label = property.propertyId
                ? (property.label || propertyRelationshipChip(property) || property.profileLabel || 'Service property')
                : (property.profileLabel || 'Service property');
              const address = formatPropertyAddress(property);
              // One distinct icon per alert (2026-09-06: no repeats, one tile style).
              const options = [
                { key: 'appointmentConfirmation', label: 'New appointment', desc: 'Heads-up when a visit is booked', icon: 'calendar' },
                { key: 'serviceReminder72h', label: '72-hour reminder', desc: '3 days before a visit', icon: 'clock' },
                { key: 'serviceReminder24h', label: '24-hour reminder', desc: 'The day before a visit', icon: 'bell' },
                { key: 'techEnRoute', label: 'Tech en route', desc: 'Live GPS, about an hour out', icon: 'truck' },
                { key: 'techArrived', label: 'Tech arrived', desc: 'The moment we reach the property', icon: 'door' },
                { key: 'appointmentNotifyPrimary', label: 'Send me appointment alerts', desc: 'Receive this property\'s appointment and technician alerts in addition to any on-location contacts.', icon: 'smartphone' },
              ];
              const onCount = options.filter((o) => o.key !== 'appointmentNotifyPrimary' && property.preferences?.[o.key] !== false).length;
              const alertCount = options.length - 1;
              const contacts = displayContacts(property);
              const contactLockKey = `${property.id}:contact`;
              const multiProperty = propertyPrefs.length > 1 || perPropertyTexts;
              return (
                <div key={property.id} style={{
                  border: '1px solid #E7E2D7',
                  borderRadius: 8,
                  padding: 14,
                  background: (property.propertyId ? property.isPrimaryProperty : property.id === customer.id) ? '#F8FCFE' : subtle,
                }}>
                  {!multiProperty && (
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{label}</div>
                      <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>{address || 'No address on file'}</div>
                    </div>
                  )}
                  {multiProperty && (
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', paddingBottom: 6 }}>
                        <span style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy, background: onCount ? B.yellow : `${B.yellow}55`, borderRadius: 999, padding: '8px 14px', whiteSpace: 'nowrap' }}>
                          {onCount === alertCount ? 'All alerts on' : onCount ? `${onCount} ${onCount === 1 ? 'alert' : 'alerts'} on` : 'All alerts off'}
                        </span>
                      </div>
                      {options.map((option) => {
                        const on = property.preferences?.[option.key] !== false;
                        const lockKey = `${property.id}:${option.key}`;
                        return (
                          <div key={option.key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: '1px solid #E7E2D7' }}>
                            <GlassTile name={option.icon} />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <NotificationLabelDisclosure label={option.label} description={option.desc} />
                            </div>
                            <GoldSwitch
                              on={on}
                              disabled={!!prefsLocked[lockKey]}
                              onChange={() => handlePropertyPrefToggle(property.id, option.key)}
                              label={`${option.label} for ${label}`}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div style={multiProperty
                    ? { marginTop: 14, paddingTop: 14, borderTop: '1px solid #E7E2D7' }
                    : undefined}>
                    {(multiProperty || contacts.length > 1) && (
                      <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginBottom: 8 }}>
                        On-location contacts{contacts.length > 1 ? ` (${contacts.length} of ${MAX_PROPERTY_CONTACTS})` : ''}
                      </div>
                    )}
                    {contacts.map((contact, idx) => (
                      <div key={idx} style={{ marginBottom: 10 }}>
                        {contacts.length > 1 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                            <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase' }}>Contact {idx + 1}</div>
                            <button
                              type="button"
                              onClick={() => handlePropertyContactRemove(property.id, idx)}
                              disabled={!!prefsLocked[contactLockKey]}
                              className="waves-focus-ring"
                              style={{
                                border: 'none', background: 'none', cursor: 'pointer', padding: '12px 10px',
                                fontSize: 14, fontWeight: 700, color: B.orange, fontFamily: FONTS.body,
                              }}
                            >
                              Remove
                            </button>
                          </div>
                        )}
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8, marginBottom: 8 }}>
                          <label htmlFor={`svc-contact-${property.id}-${idx}-first`} style={{ display: 'grid', gap: 4 }}>
                            <span style={{ fontSize: 14, fontWeight: 700, color: muted }}>First name</span>
                            <input
                              id={`svc-contact-${property.id}-${idx}-first`}
                              value={contact.firstName || ''}
                              onChange={(e) => handlePropertyContactChange(property.id, idx, 'firstName', e.target.value)}
                              disabled={!!prefsLocked[contactLockKey]}
                              autoCapitalize="words"
                              autoComplete={`section-recipient-${property.id}-${idx + 1} given-name`}
                              className="waves-focus-ring"
                              style={{ padding: '12px 14px', width: '100%', boxSizing: 'border-box', background: '#fff', minHeight: 44, borderRadius: 8, border: '1px solid #D8D0C0', fontSize: 16, color: B.glassNavy, fontFamily: FONTS.body }}
                            />
                          </label>
                          <label htmlFor={`svc-contact-${property.id}-${idx}-last`} style={{ display: 'grid', gap: 4 }}>
                            <span style={{ fontSize: 14, fontWeight: 700, color: muted }}>Last name</span>
                            <input
                              id={`svc-contact-${property.id}-${idx}-last`}
                              value={contact.lastName || ''}
                              onChange={(e) => handlePropertyContactChange(property.id, idx, 'lastName', e.target.value)}
                              disabled={!!prefsLocked[contactLockKey]}
                              autoCapitalize="words"
                              autoComplete={`section-recipient-${property.id}-${idx + 1} family-name`}
                              className="waves-focus-ring"
                              style={{ padding: '12px 14px', width: '100%', boxSizing: 'border-box', background: '#fff', minHeight: 44, borderRadius: 8, border: '1px solid #D8D0C0', fontSize: 16, color: B.glassNavy, fontFamily: FONTS.body }}
                            />
                          </label>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
                          <label htmlFor={`svc-contact-${property.id}-${idx}-phone`} style={{ display: 'grid', gap: 4 }}>
                            <span style={{ fontSize: 14, fontWeight: 700, color: muted }}>Phone number</span>
                            <input id={`svc-contact-${property.id}-${idx}-phone`} value={contact.phone || ''} onChange={(e) => handlePropertyContactChange(property.id, idx, 'phone', e.target.value)} disabled={!!prefsLocked[contactLockKey]} type="tel" inputMode="tel" autoComplete={`section-recipient-${property.id}-${idx + 1} tel`} className="waves-focus-ring" style={{ padding: '12px 14px', width: '100%', boxSizing: 'border-box', background: '#fff', minHeight: 44, borderRadius: 8, border: '1px solid #D8D0C0', fontSize: 16, color: B.glassNavy, fontFamily: FONTS.body }} />
                          </label>
                          <label htmlFor={`svc-contact-${property.id}-${idx}-email`} style={{ display: 'grid', gap: 4 }}>
                            <span style={{ fontSize: 14, fontWeight: 700, color: muted }}>Email address</span>
                            <input id={`svc-contact-${property.id}-${idx}-email`} value={contact.email || ''} onChange={(e) => handlePropertyContactChange(property.id, idx, 'email', e.target.value)} disabled={!!prefsLocked[contactLockKey]} type="email" inputMode="email" autoCapitalize="none" autoComplete={`section-recipient-${property.id}-${idx + 1} email`} className="waves-focus-ring" style={{ padding: '12px 14px', width: '100%', boxSizing: 'border-box', background: '#fff', minHeight: 44, borderRadius: 8, border: '1px solid #D8D0C0', fontSize: 16, color: B.glassNavy, fontFamily: FONTS.body }} />
                          </label>
                        </div>
                        <ContactAccessSlotControl available={fullAccessEditor.meta.available} contact={contact} propertyId={property.id} index={idx} disabled={!!prefsLocked[contactLockKey]} muted={muted} onChange={(level) => handlePropertyContactChange(property.id, idx, 'accessLevel', level)} />
                      </div>
                    ))}
                    {contacts.length < MAX_PROPERTY_CONTACTS && (
                      <button
                        type="button"
                        onClick={() => handlePropertyContactAdd(property.id)}
                        disabled={!!prefsLocked[contactLockKey]}
                        className="waves-focus-ring"
                        data-glass-accent=""
                        style={{ ...secondaryButton, marginBottom: 10, position: 'relative', fontSize: 14 }}
                      >
                        + Add another contact
                      </button>
                    )}
                    <label htmlFor={`svc-contact-consent-${property.id}`} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', margin: '2px 0 12px', cursor: 'pointer' }}>
                      <input
                        id={`svc-contact-consent-${property.id}`}
                        type="checkbox"
                        checked={!!contactConsent[property.id]}
                        onChange={(e) => setContactConsent(prev => ({ ...prev, [property.id]: e.target.checked }))}
                        disabled={!!prefsLocked[contactLockKey]}
                        className="waves-focus-ring"
                        style={{ width: 20, height: 20, marginTop: 2, accentColor: B.glassNavy, flexShrink: 0 }}
                      />
                      <span style={{ fontSize: 14, color: B.grayDark, lineHeight: 1.5 }}>
                        Everyone listed with a phone number agreed to get automated service and appointment texts from Waves Pest Control. Msg frequency varies; msg &amp; data rates may apply. Reply STOP to opt out, HELP for help.
                      </span>
                    </label>
                    <ContactFullAccessConsentBox contacts={contacts} savedKeys={fullAccessEditor.savedKeys[property.id]} available={fullAccessEditor.meta.available} propertyId={property.id} checked={!!fullAccessEditor.fullAccessConsent[property.id]} disabled={!!prefsLocked[contactLockKey]} onChange={(checked) => fullAccessEditor.setConsent(property.id, checked)} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                      <div style={{ fontSize: 14, color: muted, lineHeight: 1.4, flex: compact ? '1 1 100%' : 1, minWidth: 0 }}>
                        {multiProperty ? 'Want these alerts too? Turn on “Send me appointment alerts.”' : 'You’ll keep getting them too.'}
                        <details style={{ marginTop: 6 }}>
                          <summary data-glass="chip" style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, minHeight: 44, alignContent: 'center', width: 'fit-content', padding: '0 10px', borderRadius: 8, color: B.glassNavy, position: 'relative' }}>What they’ll get</summary>
                          <p style={{ margin: '4px 0 0' }}>
                            They get {CONTACT_TEXTS_COPY}.{CONTACT_REPORT_EXCEPTION_COPY}
                          </p>
                        </details>
                      </div>
                      <button
                        type="button"
                        onClick={() => handlePropertyContactSave(property.id)}
                        disabled={!!prefsLocked[contactLockKey]}
                        className="waves-focus-ring"
                        data-glass-accent=""
                        style={{
                          ...PORTAL_BUTTON_BASE,
                          padding: '12px 16px',
                          minHeight: 44,
                          position: 'relative',
                          background: B.glassNavy,
                          color: '#fff',
                          fontSize: 16,
                          borderRadius: 8,
                          boxShadow: 'none',
                          flexShrink: 0,
                          opacity: prefsLocked[contactLockKey] ? 0.6 : 1,
                        }}
                      >
                        {prefsLocked[contactLockKey] ? 'Saving...' : contacts.length > 1 ? 'Save contacts' : 'Save contact'}
                      </button>
                    </div>
                    <ReminderContactsSection
                      property={property}
                      enabled={!contactSession}
                      savedContactsKey={contactSaves[property.id]}
                      editorLocked={!!prefsLocked[contactLockKey]}
                      muted={muted}
                      buttonStyle={secondaryButton}
                      onGiveAccess={(person) => handleGiveAppAccess(property.id, person)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

// =========================================================================
// BILLING TAB
// =========================================================================
const CARD_REFRESH_MISS_MSG = 'Saved — but the card list didn’t refresh. Reopen the Billing tab to see it.';
const BILLING_CHANNEL_ORDER = ['email', 'sms', 'push'];
const BILLING_CHANNEL_FIELDS = [
  { key: 'invoiceChannels', legacyKey: 'invoiceChannel', label: 'Invoices', description: 'New invoices and follow-up reminders.', icon: 'document' },
  { key: 'paymentIssueChannels', legacyKey: 'paymentIssueChannel', label: 'Payment problems', description: 'Failed payments, retries and bank verification.', icon: 'alert' },
  { key: 'billingReminderChannels', legacyKey: 'billingReminderChannel', label: 'Billing reminders', description: 'Upcoming and overdue payments.', icon: 'clock' },
  { key: 'paymentConfirmationChannels', legacyKey: 'paymentConfirmationChannel', label: 'Payment receipts', description: 'Confirmation after a payment.', icon: 'checkCircle' },
];
// One dropdown per category, like Service notifications (owner 2026-11-19:
// the Visits list plus App + email). A stored mix outside this list shows as
// its own entry until the customer picks another.
const BILLING_CHANNEL_CHOICES = [
  { channels: ['sms'], label: 'Text' },
  { channels: ['email'], label: 'Email' },
  { channels: ['email', 'sms'], label: 'Both' },
  { channels: ['push'], label: 'App' },
  { channels: ['email', 'push'], label: 'App + email' },
];
const BILLING_CHANNEL_NAMES = { email: 'Email', sms: 'Text', push: 'App' };
const billingChoiceValue = (channels) => BILLING_CHANNEL_ORDER.filter((channel) => channels.includes(channel)).join('+');

function normalizeBillingChannels(channels, legacyChannel = 'sms') {
  const fromArray = Array.isArray(channels)
    ? BILLING_CHANNEL_ORDER.filter((channel) => channels.includes(channel))
    : [];
  if (fromArray.length) return fromArray;
  if (legacyChannel === 'both') return ['email', 'sms'];
  return BILLING_CHANNEL_ORDER.includes(legacyChannel) ? [legacyChannel] : ['sms'];
}

function sameBillingChannels(left, right) {
  return BILLING_CHANNEL_ORDER.every((channel) => left.includes(channel) === right.includes(channel));
}

// A billing row in the Service notifications layout: icon, tap-to-explain
// label, delivery control on the right.
function BillingNotificationRow({ icon, label, description, last = false, children }) {
  return (
    <div data-billing-row="" style={{
      display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
      padding: '12px 0', gap: 12, borderBottom: last ? 'none' : '1px solid #E7E2D7',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 140px', minWidth: 0 }}>
        <GlassTile name={icon} size={34} />
        <NotificationLabelDisclosure label={label} description={description} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '0 0 auto', marginLeft: 'auto', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        {children}
      </div>
    </div>
  );
}

function BillingChannelSelect({ field, channels, usable, saving, onChange }) {
  const current = billingChoiceValue(channels);
  const listed = BILLING_CHANNEL_CHOICES.some((choice) => billingChoiceValue(choice.channels) === current);
  const choices = listed ? BILLING_CHANNEL_CHOICES : [...BILLING_CHANNEL_CHOICES, {
    channels: BILLING_CHANNEL_ORDER.filter((channel) => channels.includes(channel)),
    label: BILLING_CHANNEL_ORDER.filter((channel) => channels.includes(channel)).map((channel) => BILLING_CHANNEL_NAMES[channel]).join(' + '),
  }];
  return (
    <CustomerSelect
      value={current}
      onChange={(e) => onChange(field.key, choices.find((choice) => billingChoiceValue(choice.channels) === e.target.value).channels)}
      disabled={saving}
      aria-label={`Delivery method for ${field.label.toLowerCase()}`}
    >
      {choices.map((choice) => {
        const value = billingChoiceValue(choice.channels);
        return (
          <option key={value} value={value} disabled={value !== current && !choice.channels.every(usable)}>{choice.label}</option>
        );
      })}
    </CustomerSelect>
  );
}

// The Billing tab's root column: one style for its loading, error and loaded
// views, so the root stays the same <div> across them.
const BILLING_COLUMN = { display: 'flex', flexDirection: 'column', gap: 16 };

// A save-only form opened before a deploy changed its text is refused as stale.
// The link was consumed when the form opened, so a refresh would land on the
// ordinary Add payment button (the Auto Pay form): put the link back so the
// refresh opens the save-only form again.
function restoreAddCardParamOnStaleConsent(saveOnlyAdd, err) {
  if (!saveOnlyAdd || err?.code !== 'CONSENT_VERSION_STALE') return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('add_card', '1');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch { /* a browser without history.replaceState: the customer reopens the link from the email */ }
}

const CLOSED_ADD_CARD = { open: false, saveOnly: false };

async function persistPortalSetupIntent({
  setupIntent, saveOnlyAdd, setStripeLoading, setStripeError, setAddCardForm,
  setSavedWithoutAutopay, setWalletCtx, refs, refreshCards, setAutopayRefreshKey,
}) {
  setStripeLoading(true);
  setStripeError('');
  try {
    const saved = setupIntent?.payment_method ? await api.saveStripeCard(setupIntent.payment_method, setupIntent.id) : null;
    setAddCardForm(CLOSED_ADD_CARD);
    setSavedWithoutAutopay(saved?.enrollReason === 'save_only');
    setWalletCtx({ enabled: false, stripe: null, elements: null, agreed: false });
    refs.payment.current = null;
    refs.elements.current = null;
    refs.stripe.current = null;
    await refreshCards();
    setAutopayRefreshKey((k) => k + 1);
  } catch (err) {
    restoreAddCardParamOnStaleConsent(saveOnlyAdd, err);
    setStripeError(err.message || 'Failed to save card');
  }
  setStripeLoading(false);
}

function lockPortalCardElement(paymentElementRef, setStripeLoading, active) {
  setStripeLoading(active);
  try { paymentElementRef.current?.update?.({ readOnly: active }); } catch { /* element gone */ }
}

function isPortalCardSaveBlocked(stripeLoading, stripeReady, walletCtx) {
  return stripeLoading || !stripeReady || (walletCtx.enabled && !walletCtx.agreed);
}

function BillingTab({ customer, refreshCustomer, focusPaymentMethods = false, openAddCard = false, onSwitchTab = null }) {
  const portalGlass = usePortalGlass();
  const [autopay, setAutopay] = useState(null);
  const { cancelledAccount, holderBilling, payerWalletLocked, walletWritable, setCardsPayerLocked } = useBillingWalletAccess(customer, autopay);
  const [offersReloadKey, setOffersReloadKey] = useState(0);
  const homeRecommendations = usePropertyRecommendations(walletWritable, offersReloadKey);
  // The services Plan Charges lists, from the server (usePlanServices). A
  // purchase from the offer card changes the plan, so the list reads again
  // with the offers.
  const planServices = usePlanServices(!cancelledAccount && !!resolveActiveTierName(customer), offersReloadKey);
  const billingOffers = useMemo(() => {
    const cards = (homeRecommendations?.cards || []).filter((c) => c.kind === 'offer');
    return cards.length ? { ...homeRecommendations, cards } : null;
  }, [homeRecommendations]);
  const [payments, setPayments] = useState([]);
  // "Apply my credit automatically" slider (owner ruling 2026-08-28): the
  // balance stays on the account until the customer turns this on. Server-
  // authoritative (/auth/me autoApplyAccountCredit); optimistic flip, revert
  // on failure.
  const [autoApplyCredit, setAutoApplyCredit] = useState(!!customer?.autoApplyAccountCredit);
  const [autoApplyCreditBusy, setAutoApplyCreditBusy] = useState(false);
  useEffect(() => { setAutoApplyCredit(!!customer?.autoApplyAccountCredit); }, [customer?.autoApplyAccountCredit]);
  const handleAutoApplyCreditToggle = async () => {
    if (autoApplyCreditBusy || !walletWritable) return;
    const next = !autoApplyCredit;
    setAutoApplyCreditBusy(true);
    setAutoApplyCredit(next);
    try {
      await api.updateAccountCreditPreference(next);
      // Awaited so a second flip cannot start before the authoritative
      // /auth/me reload lands (out-of-order reloads would show the
      // opposite of the persisted preference).
      if (typeof refreshCustomer === 'function') await refreshCustomer();
    } catch {
      setAutoApplyCredit(!next);
      showCustomerAlert(whenOffline('Could not save your credit preference. Please try again.'));
    } finally {
      setAutoApplyCreditBusy(false);
    }
  };
  const [balance, setBalance] = useState(null);
  const [cards, setCards] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [yearFilter, setYearFilter] = useState('All');
  const [typeFilter, setTypeFilter] = useState('All');
  const [billingEmail, setBillingEmail] = useState('');
  const [savedBillingEmail, setSavedBillingEmail] = useState('');
  const [billingReminderChannel, setBillingReminderChannel] = useState('sms');
  const [invoiceChannel, setInvoiceChannel] = useState('sms');
  const [savedInvoiceChannel, setSavedInvoiceChannel] = useState('sms');
  const [paymentIssueChannel, setPaymentIssueChannel] = useState('sms');
  const [savedPaymentIssueChannel, setSavedPaymentIssueChannel] = useState('sms');
  const [billingChannelsAvailable, setBillingChannelsAvailable] = useState(false);
  const [billingChannels, setBillingChannels] = useState(() => Object.fromEntries(BILLING_CHANNEL_FIELDS.map((field) => [field.key, ['sms']])));
  const [savedBillingChannels, setSavedBillingChannels] = useState(() => Object.fromEntries(BILLING_CHANNEL_FIELDS.map((field) => [field.key, ['sms']])));
  const [appPreferencesAvailable, setAppPreferencesAvailable] = useState(false);
  const billingApp = useAppNotifications(appPreferencesAvailable, customer?.id);
  // Receipt texts have no on/off switch (owner 08-28), but a customer who
  // opted out earlier keeps a way back on (pre-push P1) — the field is only
  // sent once they tap it, so unrelated saves never touch the stored value.
  const [paymentSmsOff, setPaymentSmsOff] = useState(false);
  const [paymentSmsReenabled, setPaymentSmsReenabled] = useState(false);
  const [paymentConfirmationChannel, setPaymentConfirmationChannel] = useState('sms');
  // The legacy form sends the receipt channel on every save; this marks a save where the customer changed it,
  // so the server can tell a pick from an echo (routes/notifications.js dropLegacyReceiptAppEcho).
  const [receiptChannelEdited, setReceiptChannelEdited] = useState(false);
  // True when the server said it accepts that mark (preferences.receiptChannelEditMark). An older server's
  // schema rejects an unknown key and would fail the whole billing save, so the mark is sent only then.
  const [receiptEditMarkAccepted, setReceiptEditMarkAccepted] = useState(false);
  const [smsPrefEnabled, setSmsPrefEnabled] = useState(true);
  const [billingPrefsSaving, setBillingPrefsSaving] = useState(false);
  const [billingPrefsStatus, setBillingPrefsStatus] = useState(null); // 'saved' | 'error' | null
  useEffect(() => {
    if (billingPrefsStatus !== 'saved') return undefined;
    const timer = setTimeout(() => setBillingPrefsStatus((s) => (s === 'saved' ? null : s)), 3000);
    return () => clearTimeout(timer);
  }, [billingPrefsStatus]);
  const [billingPrefsLoadError, setBillingPrefsLoadError] = useState(false);
  const [billingFieldSaving, setBillingFieldSaving] = useState({});
  const [receiptTextsSaving, setReceiptTextsSaving] = useState(false);
  const compact = useIsMobile(760);
  useEffect(() => {
    if (!loading && focusPaymentMethods) {
      document.getElementById('billing-payment-methods')?.scrollIntoView?.({ block: 'start' });
    }
  }, [loading, focusPaymentMethods]);

  // Stripe card management state
  // The reminder link requests a card without Auto Pay. Open the dialog with
  // that request's consent mode, even if React hasn't rendered the loading state.
  const [addCardForm, setAddCardForm] = useState(CLOSED_ADD_CARD);
  const { open: showAddCard, saveOnly: saveOnlyAdd } = addCardForm;
  useLockBodyScroll(showAddCard); // freeze the page behind the add-card modal
  const [autopayRefreshKey, setAutopayRefreshKey] = useState(0);
  // "Replace card" on the in-use row → open the AutopayCard method picker.
  const [autopayOpenRequest, setAutopayOpenRequest] = useState(null);
  const [stripeLoading, setStripeLoading] = useState(false);
  const [stripeError, setStripeError] = useState('');
  const [stripeReady, setStripeReady] = useState(false);
  // Portal ACH (gated server-side): which method family the customer has
  // selected in the Payment Element — drives the consent copy (card vs ACH
  // authorization; the texts are NOT interchangeable) — plus whether the
  // bank tab is offered at all (the setup-intent response is authoritative;
  // with GATE_PORTAL_ACH_AUTOPAY off the server mints card-only) and the
  // micro-deposit pending notice after a deferred bank save.
  const [addMethodType, setAddMethodType] = useState('card');
  const [walletCtx, setWalletCtx] = useState({ enabled: false, stripe: null, elements: null, agreed: false });
  const [achOffered, setAchOffered] = useState(false);
  const [bankPendingNotice, setBankPendingNotice] = useState(false);
  const [savedWithoutAutopay, setSavedWithoutAutopay] = useState(false);
  const [bankPendingVerifyUrl, setBankPendingVerifyUrl] = useState('');
  const [bankPendingMicrodepositType, setBankPendingMicrodepositType] = useState(null);
  const [resumeVerifyLinks, setResumeVerifyLinks] = useState({});
  // Set-default consent retry: the default role carries Auto Pay, and a
  // method with no enrollment-scoped consent row 409s. The retry must
  // present the REAL SaveCardConsent checkbox — the recorded snapshot's
  // copy is checkbox-phrased ("By checking this box…"), so a generic
  // Agree dialog would record consent for a box never checked.
  const [defaultConsentPrompt, setDefaultConsentPrompt] = useState(null); // { cardId, methodType } | null
  const [defaultConsentChecked, setDefaultConsentChecked] = useState(false);
  const [defaultConsentSaving, setDefaultConsentSaving] = useState(false);
  useLockBodyScroll(!!defaultConsentPrompt);
  const defaultConsentDialogRef = useModalFocus(!!defaultConsentPrompt, () => setDefaultConsentPrompt(null));
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const paymentElementRef = useRef(null);
  const cardMountRef = useRef(null);
  const processedSetupReturnRef = useRef(false);
  // Close, the scrim and Escape wait while a save runs: closing mid-save hid
  // the result while the save went on (UI audit 2026-11-02, UI-06).
  const closeAddCard = () => {
    if (stripeLoading) return;
    // A deliberate dismissal ends the save-only mode (the normal Add payment button offers the bank tab again); a
    // failed start never reaches here, so it keeps the mode for its retry.
    setAddCardForm(CLOSED_ADD_CARD);
    setWalletCtx({ enabled: false, stripe: null, elements: null, agreed: false });
    paymentElementRef.current = null;
    elementsRef.current = null;
  };
  const addCardDialogRef = useModalFocus(showAddCard, closeAddCard);

  // Monotonic sequence over card/autopay freshness: the setup-return save's
  // refreshCards() races the mount loadBilling() — a slow PRE-SAVE response
  // resolving last would overwrite the just-saved card list / Auto Pay
  // state with stale data. Only the latest-issued fetch may write them.
  const cardsSeqRef = useRef(0);

  const refreshCards = () => {
    const seq = ++cardsSeqRef.current;
    // Refresh cards AND Auto Pay together: a save/default/remove can enroll
    // or move Auto Pay server-side, and bumping the sequence here suppresses
    // the older loadBilling()'s autopay write — so the LATEST refresh must
    // own both or the banner keeps a stale "Auto Pay off". Autopay is
    // best-effort (its own AutopayCard remounts via autopayRefreshKey); a
    // getAutopay miss leaves the prior banner rather than erroring the save.
    return Promise.all([
      api.getCards(),
      api.getAutopay().catch(() => undefined),
    ])
      .then(([cardData, autopayData]) => {
        if (seq !== cardsSeqRef.current) return;
        setCards(cardData.cards || []);
        if (autopayData !== undefined) setAutopay(autopayData);
        // Only this exact message: a newer unrelated error set while this
        // refresh was in flight must survive.
        setStripeError(prev => (prev === CARD_REFRESH_MISS_MSG ? '' : prev));
      })
      .catch(err => {
        console.error(err);
        // Swallowing this as success closed the modal over a stale list —
        // the save itself succeeded, so surface the refresh miss honestly
        // instead of failing the action.
        if (seq === cardsSeqRef.current) setStripeError(CARD_REFRESH_MISS_MSG);
      });
  };

  // A payment method saved from the add-a-service offer's purchase overlay.
  // The same two steps as the add-payment flow below: a consented save can
  // enroll Auto Pay server-side, so the AutopayCard remounts after the card
  // list reloads.
  const handleOfferCardSaved = async () => {
    await refreshCards();
    setAutopayRefreshKey((k) => k + 1);
  };

  // A purchase confirmed from the offer card changed the plan. Billing shows
  // the plan (WaveGuard tier, discount, services under Plan Charges), so the
  // customer record reloads; and the offers read again, so the service just
  // bought is no longer offered here.
  // The purchase can also change how the account is billed (per visit to
  // per application); Plan Charges reads that from the Auto Pay data, so
  // that reloads too.
  const handleOfferPurchased = () => {
    if (typeof refreshCustomer === 'function') Promise.resolve(refreshCustomer()).catch(() => {});
    setOffersReloadKey((k) => k + 1);
    handleOfferCardSaved();
  };

  const loadBilling = useCallback(({ silent = false } = {}) => {
    const cardsSeq = ++cardsSeqRef.current;
    if (!silent) setLoading(true);
    setLoadError('');
    // /api/billing pages at ≤100 rows — follow the cursor to the end so the
    // year filters and paid totals below see the customer's full history.
    const loadAllPayments = async () => {
      const payments = [];
      let cursor = 0;
      for (let page = 0; page < 50; page += 1) {
        const d = await api.getPayments(100, cursor);
        payments.push(...(d.payments || []));
        if (!d.hasMore || d.nextCursor == null) break;
        cursor = d.nextCursor;
      }
      return { payments };
    };
    return Promise.all([
      loadAllPayments(),
      api.getBalance(),
      // C4: the cancelled tab hides Payment Methods and Billing
      // Preferences, so their reads are skipped — a cancelled session must
      // not fetch saved-card details it will never render (the cards route
      // is not widened for cancelled reads either).
      !canUseSavedCardWallet(customer) ? Promise.resolve({ cards: [], payerWalletLocked: !cancelledAccount }) : api.getCards(),
      !holderBilling || silent ? Promise.resolve(undefined) : api.getNotificationPrefs().catch(() => null),
      api.getAutopay().catch(() => ({ state: 'unknown', loadError: true })),
    ])
      .then(([payData, balData, cardData, prefsData, autopayData]) => {
        setPayments(payData.payments || []); setBalance(balData);
        if (cardsSeq === cardsSeqRef.current) {
          setCards(cardData.cards || []);
          setCardsPayerLocked(Boolean(cardData.payerWalletLocked));
          setAutopay(autopayData);
        }
        if (!silent) {
          setBillingPrefsLoadError(holderBilling && !prefsData);
          if (prefsData) {
            setBillingEmail(prefsData.billingEmail || '');
            setSavedBillingEmail(prefsData.billingEmail || '');
            setBillingReminderChannel(prefsData.billingReminderChannel || 'sms');
            setInvoiceChannel(prefsData.invoiceChannel || 'sms');
            setSavedInvoiceChannel(prefsData.invoiceChannel || 'sms');
            setPaymentIssueChannel(prefsData.paymentIssueChannel || 'sms');
            setSavedPaymentIssueChannel(prefsData.paymentIssueChannel || 'sms');
            setPaymentSmsOff(prefsData.paymentConfirmationSms === false);
            setPaymentSmsReenabled(false);
            setPaymentConfirmationChannel(prefsData.paymentConfirmationChannel || 'sms');
            setReceiptChannelEdited(false);
            setReceiptEditMarkAccepted(prefsData.receiptChannelEditMark === true);
            const nextBillingChannels = Object.fromEntries(BILLING_CHANNEL_FIELDS.map((field) => [
              field.key,
              normalizeBillingChannels(prefsData[field.key], prefsData[field.legacyKey] || 'sms'),
            ]));
            setBillingChannelsAvailable(prefsData.billingChannelsAvailable === true);
            setBillingChannels(nextBillingChannels);
            setSavedBillingChannels(nextBillingChannels);
            setAppPreferencesAvailable(prefsData.appPreferencesAvailable === true);
            setSmsPrefEnabled(prefsData.smsEnabled !== false);
          }
        }
        setLoading(false);
      }).catch(err => {
        console.error(err);
        if (!silent) { setLoadError(err?.message || 'Could not load billing details.'); setLoading(false); }
      });
  }, [cancelledAccount, holderBilling, customer]);

  useEffect(() => {
    void loadBilling();
  }, [loadBilling]);
  useRegisterPortalRefresh(() => {
    setAutopayRefreshKey((k) => k + 1);
    return loadBilling({ silent: true });
  });

  useEffect(() => {
    if (processedSetupReturnRef.current) return;
    const returned = getReturnedSetupIntent('portal_add_card');
    if (!returned) return;

    processedSetupReturnRef.current = true;
    setStripeLoading(true);
    setStripeError('');
    api.saveStripeCard(null, returned.setupIntentId)
      .then(async (saved) => {
        clearReturnedSetupIntent();
        setAddCardForm(CLOSED_ADD_CARD);
        setSavedWithoutAutopay(saved?.enrollReason === 'save_only');
        await refreshCards();
        // Same as the inline confirmSetup path (Codex #2507 round-7): a
        // consented save can ENROLL Auto Pay server-side — remount the
        // AutopayCard so a redirected save (3DS, bank auth) never leaves
        // the page showing Auto Pay off after the server enabled it.
        setAutopayRefreshKey((k) => k + 1);
      })
      .catch((err) => {
        // An intent from before a text change is refused as stale (same as the inline save). Drop the returned intent
        // from the URL, so a refresh does not resubmit it; a save-only one also brings the save-only link back, so the
        // refresh reopens the save-only form, never the Auto Pay one.
        if (err?.code === 'CONSENT_VERSION_STALE') {
          try {
            clearReturnedSetupIntent();
            if (err.saveOnly === true) {
              // The visible Add payment button retries in the same mode until the refresh.
              setAddCardForm({ open: false, saveOnly: true });
              const url = new URL(window.location.href);
              url.searchParams.set('add_card', '1');
              window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
            }
          } catch { /* a browser without history.replaceState: the customer reopens the link from the email */ }
        }
        setStripeError(err.message || 'Failed to finish bank account setup');
      })
      .finally(() => setStripeLoading(false));
  }, []);

  const handleAddCard = async (opts) => {
    if (payerWalletLocked) return;
    const saveOnly = opts?.saveOnly === true;
    setStripeLoading(true);
    setStripeError('');
    setStripeReady(false);
    setBankPendingNotice(false);
    setSavedWithoutAutopay(false);
    setAddCardForm({ open: false, saveOnly });
    try {
      // card_or_bank is a REQUEST — the server downgrades to card-only
      // while GATE_PORTAL_ACH_AUTOPAY is off, and the echoed
      // paymentMethodTypes is what actually decides the bank affordances.
      const setupData = saveOnly
        ? await api.createSetupIntent('card', { enrollAutopay: false })
        : await api.createSetupIntent('card_or_bank');
      const bankOffered = (setupData.paymentMethodTypes || []).includes('us_bank_account');
      const stripe = await getStripe(setupData.publishableKey);
      stripeRef.current = stripe;
      const elements = stripe.elements({ clientSecret: setupData.clientSecret, appearance: { theme: 'stripe' } });
      elementsRef.current = elements;
      // Seed the first tab alongside the dialog. Stripe may never emit 'change' at mount.
      setAchOffered(bankOffered);
      setAddMethodType(bankOffered ? 'us_bank_account' : 'card');
      setWalletCtx({ enabled: Boolean(setupData.walletCardSave), stripe, elements, agreed: false });
      setAddCardForm({ open: true, saveOnly });
      // The form is open: consume the email link now. A Stripe redirect (3DS, bank auth) returns to THIS url, and a page
      // that still carried add_card=1 would open a second form after the save. Until this point (a failed Stripe.js
      // load or SetupIntent) the link stays, so a refresh tries the same save-only form again. The router's own
      // location is left as it is.
      if (saveOnly) {
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('add_card');
          window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
        } catch { /* a browser without history.replaceState keeps the param; the ref still guards this mount */ }
      }
      // Mount after modal renders
      setTimeout(() => {
        if (cardMountRef.current) {
          const pe = elements.create('payment', {
            layout: { type: 'tabs' },
            // Bank-first (owner 2026-11-01). The consent state was seeded
            // from this same first tab when the dialog opened (see above);
            // later tab picks fire 'change' and the handler below follows.
            paymentMethodOrder: ['us_bank_account', 'card', 'apple_pay', 'google_pay'],
          });
          pe.mount(cardMountRef.current);
          paymentElementRef.current = pe;
          pe.on('ready', () => setStripeReady(true));
          // The consent copy must follow the selected tab — card and ACH
          // authorizations have different regulatory floors, and the box
          // the customer sees has to be the text that gets snapshotted.
          bindPaymentTabChange(pe, bankOffered ? 'us_bank_account' : 'card', setAddMethodType, () => setWalletCtx((p) => (p.agreed ? { ...p, agreed: false } : p)));
        }
      }, 100);
    } catch (err) {
      setStripeError(err.message || 'Failed to initialize payment form');
    }
    setStripeLoading(false);
  };

  // Deep link from the "add a card" reminder email: open the save-only form once the billing data has loaded.
  const openAddCardHandledRef = useRef(false);
  useEffect(() => {
    if (!openAddCard || loading || !walletWritable || openAddCardHandledRef.current) return;
    openAddCardHandledRef.current = true;
    handleAddCard({ saveOnly: true });
  }, [openAddCard, loading, walletWritable]);

  const finalizePortalSavedSetupIntent = (setupIntent) => persistPortalSetupIntent({
    setupIntent, saveOnlyAdd, setStripeLoading, setStripeError, setAddCardForm,
    setSavedWithoutAutopay, setWalletCtx,
    refs: { payment: paymentElementRef, elements: elementsRef, stripe: stripeRef },
    refreshCards, setAutopayRefreshKey,
  });

  const handleConfirmCard = async () => {
    if (!stripeRef.current || !elementsRef.current) return;
    setStripeLoading(true);
    setStripeError('');
    try {
      const { error, setupIntent } = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: buildSetupIntentReturnUrl('portal_add_card') },
        redirect: 'if_required',
      });
      if (error) {
        setStripeError(error.message);
        setStripeLoading(false);
        return;
      }
      // Micro-deposit fallback (portal ACH): handled BEFORE the generic
      // redirect (Codex #2706 r1) — redirectToSetupIntentAction follows
      // hosted_verification_url, which would navigate away without ever
      // persisting the pending row or the ACH consent. The SetupIntent
      // stays requires_action for 1–2 business days; the server saves the
      // bank account as PENDING (consent recorded now, Auto Pay enrollment
      // deferred to the verification webhook) and the notice carries the
      // hosted verification link instead of the redirect.
      const awaitingMicrodeposits = setupIntent?.status === 'requires_action'
        && setupIntent?.next_action?.type === 'verify_with_microdeposits';
      if (awaitingMicrodeposits && setupIntent.payment_method) {
        await api.saveStripeCard(setupIntent.payment_method, setupIntent.id);
        setBankPendingVerifyUrl(setupIntent?.next_action?.verify_with_microdeposits?.hosted_verification_url || '');
        setBankPendingMicrodepositType(setupIntent?.next_action?.verify_with_microdeposits?.microdeposit_type || null);
        setBankPendingNotice(true);
        setAddCardForm(CLOSED_ADD_CARD);
        paymentElementRef.current = null;
        elementsRef.current = null;
        stripeRef.current = null;
        await refreshCards();
        setStripeLoading(false);
        return;
      }
      if (redirectToSetupIntentAction(setupIntent)) return;
      if (!setupIntent || setupIntent.status !== 'succeeded') {
        setStripeError(setupIntentIncompleteMessage('saving'));
        setStripeLoading(false);
        return;
      }
      await finalizePortalSavedSetupIntent(setupIntent);
      return;
    } catch (err) {
      restoreAddCardParamOnStaleConsent(saveOnlyAdd, err);
      setStripeError(err.message || 'Failed to save card');
    }
    setStripeLoading(false);
  };

  // Resume micro-deposit verification for a pending bank row (Codex #2706
  // r3): the hosted link from save time doesn't survive a reload, so this
  // rebuilds it server-side. The endpoint also heals stale states (already
  // verified / verification failed) — refresh the list on those.
  const handleResumeBankVerification = async (cardId) => {
    setStripeError('');
    try {
      const result = await api.getBankVerificationLink(cardId);
      if (result?.url) {
        setResumeVerifyLinks((prev) => ({ ...prev, [cardId]: result.url }));
        openExternalVerifyUrl(result.url);
        return;
      }
      setResumeVerifyLinks((prev) => ({ ...prev, [cardId]: '' }));
      await refreshCards();
      if (result?.verified) setAutopayRefreshKey((k) => k + 1);
    } catch (err) {
      setStripeError(err.message || 'Could not load the verification link');
    }
  };

  // Row hierarchy (owner ruling 2026-08-27): the rows Auto Pay is USING
  // come from the server's canonical resolver (autopay_selected_method_ids
  // — the same set DELETE refuses), never from the per-row autopayEnabled
  // flag, which can be stale. Those rows get Replace card / Turn off Auto
  // Pay and no Remove; the server 409 remains the real guard.
  const removalGuard = autopay?.removal_guard === true;
  const autopaySelectedIds = removalGuard ? (autopay?.autopay_selected_method_ids || []).map(String) : [];
  const isAutopayRow = (c) => autopaySelectedIds.includes(String(c.id));

  const handleRemoveCard = async (cardId) => {
    const target = cards.find((c) => String(c.id) === String(cardId));
    const verifiedBank = !!target && isBankMethod(target.methodType) && target.achStatus === 'verified';
    // GATE_PORTAL_CARD_REMOVAL_HOLD_NOTICE (owner ruling 2026-09-03): the
    // card is holding a future secured visit — say so before it goes. The
    // visit and the agreed late-cancel fee survive removal (removal is
    // revocation on the charge path, so the office bills the fee another
    // way); the way out is a call or a reschedule, and the card stays
    // removable — the customer can always withdraw a stored card.
    const hold = target?.holdsAppointment || null;
    const confirmed = await showCustomerConfirm(
      hold ? (
        <>
          This card is holding your {hold.serviceType || 'service'} visit on{' '}
          {formatETDateTime(hold.start, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. Removing it does not cancel the visit or the
          {' '}{hold.feeAmount != null ? `${fmtMoney(hold.feeAmount)} ` : ''}late-cancel fee you agreed to.
          To change or cancel the visit, call us at{' '}
          <a href={WAVES_SUPPORT_PHONE_TEL} style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2, whiteSpace: 'nowrap' }}>{WAVES_SUPPORT_PHONE_DISPLAY}</a>
          {hold.rescheduleUrl ? (
            <> or <a href={hold.rescheduleUrl} style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2 }}>reschedule online</a></>
          ) : null}.
        </>
      ) : verifiedBank
        // ACH authorization copy: revocation takes up to 3 business days
        // to stop a scheduled debit (copy only — no enforced delay).
        ? 'Remove this bank account? Bank authorizations can take up to 3 business days to stop.'
        : 'Remove this payment method?',
      hold
        ? { title: 'This card holds an appointment', confirmLabel: 'Remove anyway', cancelLabel: 'Keep card', danger: true }
        : { title: 'Remove payment method?', confirmLabel: 'Remove', danger: true },
    );
    if (!confirmed) return;
    try {
      await api.removeCard(cardId);
      await refreshCards();
      // Card changes can move or disable Auto Pay server-side — remount the
      // AutopayCard so it never shows "Active" against a removed card.
      setAutopayRefreshKey((k) => k + 1);
    } catch (err) {
      // 409 autopay_method_in_use (race — Auto Pay moved in another tab):
      // the server message says exactly what to do; refresh so the row
      // hierarchy catches up.
      showCustomerAlert(err.message || 'Failed to remove card');
      if (err.status === 409) {
        // Auto Pay moved in another tab: refresh the rows AND remount the
        // AutopayCard (it owns its own state) so both agree again.
        refreshCards();
        setAutopayRefreshKey((k) => k + 1);
      }
    }
  };

  const handleReplaceCard = () => {
    setAutopayOpenRequest({ modal: 'card', seq: Date.now() });
    // Bring the picker into view — it lives in the Auto Pay card above.
    document.getElementById('billing-autopay')?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
  };

  const handleTurnOffAutopay = async () => {
    const confirmed = await showCustomerConfirm(
      'Turn off Auto Pay? Your saved payment method stays on file, and invoices for completed service will be sent to you to pay.',
      { title: 'Turn off Auto Pay?', confirmLabel: 'Turn off', danger: true },
    );
    if (!confirmed) return;
    try {
      await api.updateAutopay({ autopay_enabled: false });
      await refreshCards();
      setAutopayRefreshKey((k) => k + 1);
    } catch (err) {
      showCustomerAlert(err.message || 'Failed to turn off Auto Pay');
    }
  };

  const handleSetDefault = async (cardId) => {
    try {
      await api.setDefaultCard(cardId);
      await refreshCards();
      setAutopayRefreshKey((k) => k + 1);
    } catch (err) {
      if (err.status === 409 && err.code === 'consent_required') {
        // The default role carries Auto Pay, and this method has no
        // recurring-charge authorization on record (e.g. it was saved for
        // an estimate card hold). Open the checkbox modal — the retry with
        // consent_accepted only fires after the box is actually ticked.
        setDefaultConsentChecked(false);
        setDefaultConsentPrompt({ cardId, methodType: err.methodType || 'card' });
        return;
      }
      showCustomerAlert(err.message || 'Failed to set default card');
    }
  };

  const confirmDefaultConsent = async () => {
    if (!defaultConsentPrompt) return;
    setDefaultConsentSaving(true);
    try {
      await api.setDefaultCard(defaultConsentPrompt.cardId, { consent_accepted: true });
      setDefaultConsentPrompt(null);
      await refreshCards();
      setAutopayRefreshKey((k) => k + 1);
    } catch (retryErr) {
      setDefaultConsentPrompt(null);
      showCustomerAlert(retryErr.message || 'Failed to set default card');
    }
    setDefaultConsentSaving(false);
  };

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const primaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: B.glassNavy,
    color: '#fff',
    border: 'none',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 16px',
    fontSize: 14,
    minHeight: 48,
    position: 'relative',
  };
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
  };
  const money = (n, digits = 2) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const methodLast4 = (method) => method?.lastFour || method?.last4 || '';
  const methodLabel = (method) => {
    if (!method) return 'No method on file';
    const last4 = methodLast4(method);
    if (isBankMethod(method.methodType)) return `${method.bankName || 'Bank account'}${last4 ? ` ending in ${last4}` : ''}`;
    return `${cardBrandLabel(method.brand)}${last4 ? ` ending in ${last4}` : ''}`;
  };

  // The add-a-service card owns its purchase overlay and the return from a
  // bank page for it (it saves the returned method and reopens the held
  // purchase). It is the same keyed child of the same root <div> in every
  // branch below, so React keeps the one instance: the return is resumed
  // while Billing loads or fails to load, and the reopened purchase stays
  // open when Billing then renders. Before Billing has loaded it gets no
  // offers, so it shows nothing but a resumed purchase.
  const offerCard = (offers) => (cancelledAccount ? null : (
    <RecommendationsCard key="billing-offer" data={offers} surface="billing" onCardSaved={handleOfferCardSaved} onPurchased={handleOfferPurchased} />
  ));

  if (loading) {
    return (
      <div style={BILLING_COLUMN}>
        <PortalStatePanel
          icon="card"
          eyebrow="Billing"
          titleAs="h1"
          title="Loading billing"
          message="Checking your balance, saved methods, autopay status, and payment history."
        />
        {offerCard(null)}
      </div>
    );
  }

  if (loadError) {
    return (
      <div style={BILLING_COLUMN}>
        <PortalStatePanel
          icon="warning"
          tone="danger"
          eyebrow="Billing"
          titleAs="h1"
          title="Could not load billing"
          message={loadError}
          actionLabel="Try Again"
          onAction={loadBilling}
        />
        {offerCard(null)}
      </div>
    );
  }

  // Compute upcoming auto-pay info
  const nextCharge = balance?.nextCharge;
  const rawAutopayState = autopay?.state || (autopay?.autopay_enabled ? 'active' : '');
  const autopayState = ['active', 'paused', 'disabled'].includes(rawAutopayState)
    ? rawAutopayState
    : autopay?.loadError
      ? 'unknown'
      : autopay?.autopay_enabled
        ? 'active'
        : 'disabled';
  // Per-application customers pay per completed visit — no monthly charge to
  // project, so never fall back to monthly_rate for them (the server also
  // sends next_charge_amount/date as null).
  const perApplicationBilling = autopay?.billing_mode === 'per_application';
  // Annual prepay is term-covered — no monthly charge runs; the saved method
  // is used at renewal.
  const annualPrepayBilling = autopay?.billing_mode === 'annual_prepay';
  // Explicit per-visit lanes invoice each completed service — the monthly
  // cron skips them, so monthly projection copy is wrong here too (Codex
  // r6). NULL modes the SERVER resolved non-monthly (non_monthly_billing)
  // read as per-visit for copy as well — the client has no tier to resolve
  // with, and a monthly_rate fallback would promise a charge the cron will
  // never run (Codex r9).
  const perVisitBilling = autopay?.billing_mode === 'per_visit' || autopay?.billing_mode === 'one_time'
    || (autopay?.non_monthly_billing === true && !perApplicationBilling && !annualPrepayBilling);
  const nonMonthlyBilling = perApplicationBilling || annualPrepayBilling || perVisitBilling;
  const amountDue = Number(autopayState === 'active'
    ? (autopay?.next_charge_amount ?? (nonMonthlyBilling ? 0 : autopay?.monthly_rate) ?? 0)
    : (nextCharge?.amount ?? balance?.currentBalance ?? customer?.monthlyRate ?? 0));
  // NULL monthly_rate = unpriced (manual quote pending), never a real $0.00
  // charge — the server sends next_charge_amount/date as null and the cron
  // will not charge, so "Next charge $0.00" would be false.
  const autopayMonthlyUnpriced = autopayState === 'active' && !nonMonthlyBilling && !(amountDue > 0);
  const autopayBaseAmount = Number(autopay?.next_charge_base_amount ?? 0);
  const autopaySurcharge = Number(autopay?.next_charge_surcharge_amount ?? 0);
  const dueDate = autopayState === 'active'
    ? (autopay?.next_charge_date ? parseDate(autopay.next_charge_date) : null)
    : nextCharge?.date ? parseDate(nextCharge.date) : balance?.dueDate ? parseDate(balance.dueDate) : null;
  const daysUntilDue = dueDate ? Math.max(0, Math.ceil((dueDate - parseDate(etDateString())) / 86400000)) : null;
  const dueDateLabel = dueDate && !isNaN(dueDate)
    ? dueDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : 'Not scheduled';
  const defaultCard = cards.find(c => c.isDefault) || cards[0];
  const lastPaymentFailed = balance?.lastPaymentFailed || false;
  const activeTierName = resolveActiveTierName(customer);
  const tierName = activeTierName || 'No Plan';
  const tier = activeTierName ? TIER[tierName] : null;
  const monthlyRate = customer?.monthlyRate || 0;
  const discount = activeTierName ? (TIER_DISCOUNTS[tierName] || 0) : 0;

  // Card expiry check — already expired, or expiring within 60 days. An
  // expired default card must never fall through to the green "all good"
  // state: it cannot be charged.
  const cardExpiringSoon = (() => {
    if (!defaultCard) return null;
    // Bank accounts (ACH) carry null expiry fields — they never expire and
    // must not be flagged. Only real cards with expiry data participate.
    if (defaultCard.methodType && defaultCard.methodType !== 'card') return null;
    if (!defaultCard.expMonth || !defaultCard.expYear) return null;
    const now = new Date();
    // End of the last day of the expiry month (23:59:59, matching
    // useCustomerCards) — the card stays valid through month-end.
    const expDate = new Date(defaultCard.expYear, defaultCard.expMonth, 0, 23, 59, 59);
    const diffMs = expDate - now;
    const diffDays = Math.ceil(diffMs / 86400000);
    if (diffDays <= 0) return { last4: defaultCard.lastFour, expired: true };
    if (diffDays <= 60) {
      const months = Math.ceil(diffDays / 30);
      return { last4: defaultCard.lastFour, months };
    }
    return null;
  })();

  // Banner state: red (failed/expired) > amber (expiring) > green (all good)
  const bannerState = lastPaymentFailed
    ? 'failed'
    : cardExpiringSoon?.expired
      ? 'expired'
      : cardExpiringSoon
        ? 'expiring'
        : autopayState === 'active'
        ? 'active'
        : autopayState === 'paused'
          ? 'paused'
          : autopayState === 'disabled'
            ? 'disabled'
            : 'unknown';
  // Open-invoice pay CTAs (GATE_PORTAL_PAY_NOW): hoisted above bannerConfig so
  // the Auto Pay-off banner can point at the Pay now button when one renders.
  const openInvoices = (Array.isArray(balance?.openInvoices) ? balance.openInvoices : []).filter(inv => inv?.payUrl);
  const primaryOpenInvoice = openInvoices[0] || null;
  const bannerConfig = {
    failed: {
      bg: `${B.red}10`, border: `${B.red}33`, icon: 'warning',
      badge: 'Action needed', titleColor: B.red, subtitleColor: B.grayDark,
      title: 'Payment failed - update your payment method',
      // No interruption claim: a balance never withholds service (nothing
      // reads service_paused_at to block a visit). No retry promise either —
      // billing-cron only retries rows it armed with next_retry_at, which
      // happens solely in the MONTHLY dues failure path, so a per-visit or
      // Auto Pay-off customer seeing this banner is never retried. And a
      // saved card never settles an EXISTING invoice — so this points at Pay
      // now for the balance, exactly like the Auto Pay-off banner below.
      // No promise about future charges either: this banner also renders
      // after the final retry sets service_paused_at, which billing-cron
      // skips and no card update clears (there is no resume path today), and
      // it renders with Auto Pay off. Both actions are stated plainly and
      // nothing is guaranteed about what happens next.
      detail: primaryOpenInvoice
        ? `Your last payment could not be processed. Pay your open ${openInvoices.length === 1 ? 'invoice' : 'invoices'} with the Pay now ${openInvoices.length === 1 ? 'button' : 'buttons'} above, and update your saved card below.`
        : 'Your last payment could not be processed. Update your saved card below.',
    },
    expired: {
      bg: `${B.red}10`, border: `${B.red}33`, icon: 'warning',
      badge: 'Action needed', titleColor: B.red, subtitleColor: B.grayDark,
      title: `Card ending in ${cardExpiringSoon?.last4 || ''} has expired`,
      detail: 'This card can no longer be charged. Update your saved payment method below.',
    },
    expiring: {
      bg: `${B.orange}10`, border: `${B.orange}33`, icon: 'warning',
      badge: 'Card expiring', titleColor: B.orange, subtitleColor: B.grayDark,
      title: `Card ending in ${cardExpiringSoon?.last4 || ''} expires in ${cardExpiringSoon?.months || 0} month${cardExpiringSoon?.months === 1 ? '' : 's'}`,
      detail: 'Update your saved payment method below before this card expires.',
    },
    active: {
      bg: GLASS_SUBTLE, border: '#E7E2D7', icon: 'check',
      badge: 'Auto Pay active', titleColor: B.glassNavy, subtitleColor: B.grayDark,
      title: perApplicationBilling
        ? 'Auto Pay is on — charged per application'
        : annualPrepayBilling
          ? 'Auto Pay is on — plan prepaid'
          : perVisitBilling
            ? 'Auto Pay is on — invoiced per visit'
            : autopayMonthlyUnpriced
            ? 'Auto Pay is on — rate being finalized'
            : daysUntilDue === 0
              ? 'Auto Pay is processing today'
              : dueDate
                ? `Next charge ${money(amountDue)} on ${dueDateLabel}`
                : `Next charge ${money(amountDue)}`,
      detail: perApplicationBilling
        ? 'Your saved payment method is charged for each service visit after it is completed.'
        : perVisitBilling
          ? 'We send an invoice after each completed service visit — your saved payment method makes paying it quick.'
          : annualPrepayBilling
          // Codex r2 P1: billing_mode stays 'annual_prepay' after a portal
          // decline — /me's annualPrepay says the plan won't renew.
          ? annualPrepayRenewalLine(customer, fmtLongDate, 'Your plan is prepaid for the year. Your saved payment method will be used at renewal.')
          : autopayMonthlyUnpriced
            ? 'Your monthly rate is being finalized, so no charge is scheduled yet.'
            : daysUntilDue === 0
          ? `Amount: ${money(amountDue)}`
          : autopaySurcharge > 0
            ? `${money(autopayBaseAmount)} + ${money(autopaySurcharge)} credit card surcharge`
            : `Amount due ${money(amountDue)}${dueDate ? ` - due ${dueDateLabel}` : ''}`,
    },
    paused: {
      bg: `${B.orange}10`, border: `${B.orange}33`, icon: 'clock',
      badge: 'Auto Pay paused', titleColor: B.orange, subtitleColor: B.grayDark,
      title: 'Auto Pay is paused',
      detail: autopay?.paused_until
        ? `Automatic charges resume after ${parseDate(autopay.paused_until).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`
        : 'Automatic charges are paused until you resume Auto Pay.',
    },
    disabled: {
      bg: subtle, border: '#E7E2D7', icon: 'card',
      badge: 'Auto Pay off', titleColor: B.glassNavy, subtitleColor: B.grayDark,
      title: 'Auto Pay is off',
      // Cancelled accounts have no Auto Pay controls to point at — the
      // copy must not instruct "enable below" when everything below is
      // hidden (codex GH r8 P2). Read-only status instead; the tokenized
      // Pay now path stays for any open balance.
      detail: cancelledAccount
        ? (balance?.currentBalance > 0
          ? `Balance due: ${money(balance.currentBalance)}${primaryOpenInvoice ? ` — pay your open ${openInvoices.length === 1 ? 'invoice' : 'invoices'} with the Pay now ${openInvoices.length === 1 ? 'button' : 'buttons'} above` : ''}. Your plan is cancelled, so nothing runs automatically.`
          : 'Your plan is cancelled — nothing is billed automatically.')
        : balance?.currentBalance > 0
          ? (primaryOpenInvoice
            ? `Balance due: ${money(balance.currentBalance)} — pay your open ${openInvoices.length === 1 ? 'invoice' : 'invoices'} with the Pay now ${openInvoices.length === 1 ? 'button' : 'buttons'} above. Auto Pay covers future charges automatically once enabled; it does not pay existing balances.`
            : `Balance due: ${money(balance.currentBalance)}. Add or enable Auto Pay below to run future charges automatically.`)
          : 'Charges will not run automatically unless you enable Auto Pay below.',
    },
    unknown: {
      bg: subtle, border: '#E7E2D7', icon: 'alert',
      badge: 'Status unavailable', titleColor: B.glassNavy, subtitleColor: B.grayDark,
      title: 'Auto Pay status unavailable',
      detail: 'We could not load your Auto Pay status. Your saved settings have not been changed.',
    },
  }[bannerState];

  // Payment status badge helper
  const statusBadge = (status) => {
    const map = {
      paid: { bg: `${B.yellow}40`, color: B.glassNavy },
      upcoming: { bg: `${B.orange}20`, color: B.orange },
      processing: { bg: B.blueSurface, color: B.wavesBlue },
      failed: { bg: `${B.red}20`, color: B.red },
      refunded: { bg: B.offWhite, color: PORTAL_SHELL.muted },
    };
    const s = map[status] || map.paid;
    return { background: s.bg, color: s.color };
  };

  // Display status: a row still flagged 'upcoming' whose date has already
  // passed hasn't resolved to paid/failed yet — render it as 'processing'
  // rather than promising a future charge on a past date (eyeball 07-12
  // finding 8). Display-only: filters and totals keep the raw status.
  const displayStatus = (p) => {
    if (p.status !== 'upcoming') return p.status;
    const d = parseDate(p.date);
    return !isNaN(d) && d < parseDate(etDateString()) ? 'processing' : p.status;
  };

  // Year-to-date summary
  const currentYear = parseDate(etDateString()).getFullYear();
  const ytdPayments = payments.filter(p => {
    const yr = parseDate(p.date).getFullYear();
    return yr === currentYear && p.status === 'paid';
  });
  // Partially refunded payments stay status 'paid' while refundAmount
  // carries the returned portion — YTD figures count only what the customer
  // actually kept paying.
  const netPaid = (p) => Math.max(0, (p.amount || 0) - (p.refundAmount || 0));
  const ytdTotal = ytdPayments.reduce((sum, p) => sum + netPaid(p), 0);
  const ytdRecurring = ytdPayments.filter(p => p.type === 'recurring').reduce((sum, p) => sum + netPaid(p), 0);
  const ytdOneTime = ytdPayments.filter(p => p.type === 'one_time').reduce((sum, p) => sum + netPaid(p), 0);
  const paymentYears = Array.from(new Set([
    currentYear,
    ...payments.map(p => parseDate(p.date).getFullYear()).filter(Number.isFinite),
  ])).sort((a, b) => b - a).map(String);

  // Filtered payments
  const filteredPayments = payments.filter(p => {
    const yr = parseDate(p.date).getFullYear();
    if (yearFilter !== 'All' && yr !== parseInt(yearFilter)) return false;
    if (typeFilter === 'Recurring' && p.type !== 'recurring') return false;
    if (typeFilter === 'One-Time' && p.type !== 'one_time') return false;
    return true;
  });

  // Credits
  const credits = customer?.credits || [];
  const referralCredits = credits.filter(c => c.type === 'referral');
  const serviceCredits = credits.filter(c => c.type === 'service');
  const promoCredits = credits.filter(c => c.type === 'promo');
  // "Total Account Credit" = the real net balance (server-authoritative), not the
  // sum of issuances — so it stays correct after a credit is applied to an invoice.
  const totalCredits = customer?.accountCredit != null
    ? Number(customer.accountCredit)
    : credits.reduce((sum, c) => sum + (c.amount || 0), 0);

  // WaveGuard membership — services & upsell. The old dollar "savings"
  // figures (static catalog basePrice × 12 × discount) were fabricated
  // annual totals — the card now speaks in the tier's real percentage
  // (owner 2026-07-11: no per-year totals, no invented per-service rates).
  // The member's own plan services (planServices, read above): never the
  // first N catalog services for an N-service tier. No row while the read
  // loads or after it fails.
  const includedServices = planServices || [];

  const currentBalance = Number(balance?.currentBalance || 0);
  const balanceState = currentBalance > 0 ? 'Balance due' : 'Current';
  const balanceTone = B.glassNavy;
  // Open-invoice pay links (GATE_PORTAL_PAY_NOW; server includes them only
  // while the gate is on). Each entry carries the invoice's existing
  // tokenized /pay URL — the same checkout the SMS/email links open — so
  // "Pay now" here is a link, not a new payment path.
  const payNowButtonStyle = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    padding: '0 16px',
    borderRadius: 8,
    background: B.glassNavy,
    color: '#fff',
    fontSize: 14,
    fontWeight: 700,
    textDecoration: 'none',
    whiteSpace: 'nowrap',
  };
  const autopayLabel = bannerConfig.badge;
  const defaultMethodLabel = methodLabel(defaultCard);
  const historyDescription = filteredPayments.length === payments.length
    ? `${payments.length} total payment${payments.length === 1 ? '' : 's'}`
    : `${filteredPayments.length} of ${payments.length} payment${payments.length === 1 ? '' : 's'}`;

  // Segmented filter helper

  // Email/Both delivery can only be offered with an email on file (the billing
  // recipient email or the account email) — otherwise the backend would
  // suppress the texts with no deliverable email leg left. The portal-wide
  // email switch does not matter here: payment emails cannot be turned off
  // (owner ruling 2026-09-26).
  const hasBillingEmail = !!(String(billingEmail || '').trim() || String(customer?.email || '').trim());
  const billingChannelAvailability = {
    email: hasBillingEmail,
    sms: smsPrefEnabled && !!String(customer?.phone || '').trim(),
    push: billingApp.ready,
  };

  const billingChannelUsable = (fieldKey) => (channel) => billingChannelAvailability[channel]
    && (fieldKey !== 'paymentConfirmationChannels' || channel !== 'sms' || !paymentSmsOff);

  // Each billing dropdown saves on change, like Service notifications. The
  // server must echo the requested array back, or the row returns to the
  // last confirmed choice.
  const saveBillingChannelChoice = (fieldKey, channels) => {
    if (billingFieldSaving[fieldKey] || sameBillingChannels(channels, billingChannels[fieldKey] || [])) return;
    if (!channels.every(billingChannelUsable(fieldKey))) return;
    const confirmedChannels = savedBillingChannels[fieldKey];
    setBillingChannels((previous) => ({ ...previous, [fieldKey]: channels }));
    setBillingFieldSaving((previous) => ({ ...previous, [fieldKey]: true }));
    setBillingPrefsStatus(null);
    api.updateNotificationPrefs({ [fieldKey]: [...channels] })
      .then((result) => {
        const confirmed = (result?.preferences || result || {})[fieldKey];
        if (!Array.isArray(confirmed) || !sameBillingChannels(confirmed, channels)) throw new Error('Billing delivery preference was not saved');
        setSavedBillingChannels((previous) => ({ ...previous, [fieldKey]: channels }));
      })
      .catch(() => {
        setBillingChannels((previous) => ({ ...previous, [fieldKey]: confirmedChannels }));
        setBillingPrefsStatus('error');
      })
      .finally(() => setBillingFieldSaving((previous) => ({ ...previous, [fieldKey]: false })));
  };

  const turnOnReceiptTexts = () => {
    if (receiptTextsSaving) return;
    setReceiptTextsSaving(true);
    setBillingPrefsStatus(null);
    api.updateNotificationPrefs({ paymentConfirmationSms: true })
      .then((result) => {
        if ((result?.preferences || result || {}).paymentConfirmationSms !== true) throw new Error('Receipt text preference was not saved');
        setPaymentSmsOff(false);
      })
      .catch(() => setBillingPrefsStatus('error'))
      .finally(() => setReceiptTextsSaving(false));
  };

  const saveBillingPrefs = () => {
    if (billingPrefsSaving) return;
    // With the per-category dropdowns (they save on change) this button only
    // saves the billing recipient email.
    const leavesEmailWithoutRecipient = BILLING_CHANNEL_FIELDS.some((field) => {
      const channels = billingChannels[field.key] || [];
      return channels.includes('email') && !channels.some((channel) => channel !== 'email' && billingChannelUsable(field.key)(channel));
    });
    if (billingChannelsAvailable && String(savedBillingEmail).trim() && !String(billingEmail).trim() && !hasBillingEmail && leavesEmailWithoutRecipient) {
      setBillingPrefsStatus('email-required');
      return;
    }
    setBillingPrefsSaving(true);
    setBillingPrefsStatus(null);
    // The receipt channel the selector shows: with no deliverable email an Email choice is locked to Text.
    const receiptShown = paymentConfirmationChannel === 'push' || hasBillingEmail ? paymentConfirmationChannel : 'sms';
    // The receipt channel goes with this save only when the customer changed the selector, or when that lock
    // changes the stored value. An untouched selector sends nothing: a second tab's untouched Text must not
    // overwrite an App choice saved in the first tab.
    const receiptChannelSent = receiptChannelEdited || receiptShown !== paymentConfirmationChannel;
    // An App pick for receipts that this save carries. The server writes it only with the mark below.
    const receiptAppPickSent = !billingChannelsAvailable && receiptChannelEdited && paymentConfirmationChannel === 'push';
    api.updateNotificationPrefs({
      billingEmail: billingEmail || '',
      ...(paymentSmsReenabled ? { paymentConfirmationSms: true } : {}),
      // No email on file (or email messages opted out portal-wide) → the
      // dropdowns render locked to Text; persist what is shown so an
      // SMS-suppressing 'email' choice can't linger with no deliverable
      // email leg. (The receipt channel: only when changed or locked, above.)
      ...(!billingChannelsAvailable ? {
        billingReminderChannel: hasBillingEmail ? billingReminderChannel : 'sms',
        ...(appPreferencesAvailable && invoiceChannel !== savedInvoiceChannel ? { invoiceChannel } : {}),
        ...(appPreferencesAvailable && paymentIssueChannel !== savedPaymentIssueChannel ? { paymentIssueChannel } : {}),
        ...(receiptChannelSent ? { paymentConfirmationChannel: receiptShown } : {}),
        ...(receiptChannelEdited && receiptEditMarkAccepted ? { paymentConfirmationChannelEdited: true } : {}),
      } : {}),
    })
      .then((result) => {
        if (!billingChannelsAvailable && appPreferencesAvailable && (
          (invoiceChannel !== savedInvoiceChannel && result?.preferences?.invoiceChannel !== invoiceChannel)
          || (paymentIssueChannel !== savedPaymentIssueChannel && result?.preferences?.paymentIssueChannel !== paymentIssueChannel)
        )) {
          setInvoiceChannel(result?.preferences?.invoiceChannel || savedInvoiceChannel);
          setPaymentIssueChannel(result?.preferences?.paymentIssueChannel || savedPaymentIssueChannel);
          throw new Error('Billing delivery preference was not saved');
        }
        // Read first what this server accepts, so a pick made again after a refusal carries the mark.
        if (result?.preferences) setReceiptEditMarkAccepted(result.preferences.receiptChannelEditMark === true);
        // The server did not store the App pick (it got no mark: the page loaded from a server that did not
        // offer one). Show what is stored and report the failure, as the invoice selectors above do.
        const storedReceipt = !billingChannelsAvailable ? result?.preferences?.paymentConfirmationChannel : undefined;
        if (receiptAppPickSent && storedReceipt !== 'push') {
          setPaymentConfirmationChannel(storedReceipt || 'sms');
          setReceiptChannelEdited(false);
          throw new Error('Receipt delivery preference was not saved');
        }
        // Show where receipts go now. Another tab may have changed the stored channel, or the server
        // dropped an App value this page showed and did not change.
        if (storedReceipt) setPaymentConfirmationChannel(storedReceipt);
        if (!billingChannelsAvailable) {
          setSavedInvoiceChannel(invoiceChannel);
          setSavedPaymentIssueChannel(paymentIssueChannel);
        }
        setSavedBillingEmail(billingEmail);
        // The receipt selector is locked while this save runs, so the mark cleared here is the one just sent.
        setReceiptChannelEdited(false);
        // Keep local state in step with the coerced save — otherwise
        // re-adding an email (or re-enabling email messages) in the same
        // session resurrects a stale Email/Both selection the server was
        // just normalized away from.
        if (!billingChannelsAvailable && !hasBillingEmail) {
          setBillingReminderChannel('sms');
          if ((storedReceipt || paymentConfirmationChannel) !== 'push') setPaymentConfirmationChannel('sms');
        }
        setBillingPrefsSaving(false);
        setPaymentSmsReenabled(false);
        setBillingPrefsStatus('saved');
      })
      .catch(() => {
        // A silent failure here left the customer believing prefs were saved.
        if (paymentSmsReenabled) {
          setPaymentSmsOff(true);
          setPaymentSmsReenabled(false);
        }
        setBillingPrefsSaving(false);
        setBillingPrefsStatus('error');
      });
  };

  return (
    <div style={BILLING_COLUMN}>
      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <div data-gt="eyebrow" style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
            }}>
              <Icon name="card" size={14} strokeWidth={2} />
              Billing & Payments
            </div>
            <h1 style={{
              margin: '12px 0 8px',
              color: B.glassNavy,
              fontSize: compact ? 28 : 34,
              lineHeight: 1.1,
              letterSpacing: 0,
            }}>
              Billing
            </h1>
            <div style={{ fontSize: 15, color: B.grayDark, lineHeight: 1.55 }}>
              Payment methods, auto pay, receipts, and billing preferences.
            </div>
          </div>
          {/* Glass, not a gold tint: 9% gold over the blue scene read as a
              muddy green wash. The Pay button carries the gold. */}
          <div data-glass="soft" style={{
            minWidth: compact ? '100%' : 190,
            padding: '14px 16px',
            borderRadius: 8,
            background: GLASS_SUBTLE,
            border: '1px solid rgba(255,255,255,0.65)',
            boxSizing: 'border-box',
          }}>
            <div style={{ fontSize: 14, color: balanceTone, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
              {balanceState}
            </div>
            <div style={{ marginTop: 3, fontSize: 24, fontWeight: 700, color: B.glassNavy }}>
              {money(currentBalance)}
            </div>
            <div style={{ marginTop: 2, fontSize: 14, color: muted }}>
              {dueDate && currentBalance > 0 ? `Due ${dueDateLabel}` : 'Account balance'}
            </div>
            {primaryOpenInvoice && (
              <div id="billing-open-invoices" style={{ marginTop: 10, display: 'grid', gap: 8 }}>
                <PortalSpaLink href={primaryOpenInvoice.payUrl} style={{ ...payNowButtonStyle, width: '100%', boxSizing: 'border-box' }} data-glass-accent="">
                  Pay {money(primaryOpenInvoice.amountDue)} now
                </PortalSpaLink>
                {openInvoices.slice(1).map((inv) => (
                  <PortalSpaLink
                    key={inv.payUrl}
                    href={inv.payUrl}
                    style={{
                      ...payNowButtonStyle,
                      width: '100%',
                      boxSizing: 'border-box',
                      background: '#fff',
                      color: B.glassNavy,
                      border: '1px solid #E7E2D7',
                      fontWeight: 700,
                    }}
                  >
                    {inv.invoiceNumber ? `${inv.invoiceNumber} · ` : ''}Pay {money(inv.amountDue)}
                  </PortalSpaLink>
                ))}
              </div>
            )}
          </div>
        </div>

        <div style={{
          display: 'grid',
          gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(4, 1fr)',
          gap: 10,
          marginTop: 22,
        }}>
          {[
            ...resolveBillingWalletTiles({ payerWalletLocked, cancelledAccount, autopayTile: { label: 'Auto Pay', value: autopayLabel, sub: autopayState === 'active' ? (perApplicationBilling ? 'Charged per application' : annualPrepayBilling ? 'Plan prepaid' : perVisitBilling ? 'Invoiced per visit' : dueDate ? `Next ${dueDateLabel}` : 'No charge scheduled') : cancelledAccount ? 'Plan cancelled' : 'Manage below' }, defaultMethodLabel, cardsCount: cards.length }),
            // Billing-mode aware (codex 2642 r4): per-application / prepaid
            // customers never see a combined monthly total here either.
            resolveBillingPlanTile({ billingMode: autopay?.billing_mode, perApplicationBilling, annualPrepayBilling, perVisitBilling, monthlyRate, money, activeTierName, tierName, customerTier: customer?.tier }),
            { label: `${currentYear} paid`, value: money(ytdTotal), sub: `${ytdPayments.length} payment${ytdPayments.length === 1 ? '' : 's'}` },
          ].map((item) => (
            <div key={item.label} style={{
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              background: subtle,
              padding: 14,
              minHeight: compact ? 0 : 74,
            }}>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
              <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 16, fontWeight: 700, lineHeight: 1.15 }}>{item.value}</div>
              <div style={{ marginTop: 3, color: muted, fontSize: 14 }}>{item.sub}</div>
            </div>
          ))}
        </div>
      </section>

      {/* Alert states only — the healthy 'active' summary lives on the
          AutopayCard directly below; repeating it here read as clutter. */}
      {bannerState !== 'active' && !payerWalletLocked && (
      <div style={{
        background: bannerConfig.bg,
        borderRadius: 8,
        padding: 16,
        border: `1px solid ${bannerConfig.border}`,
        display: 'flex',
        alignItems: 'flex-start',
        gap: 12,
      }}>
        <div style={{
          width: 36,
          height: 36,
          borderRadius: 10,
          background: '#fff',
          color: bannerConfig.titleColor,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          border: `1px solid ${bannerConfig.border}`,
        }}>
          <Icon name={bannerConfig.icon} size={18} strokeWidth={2} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, color: bannerConfig.titleColor, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
            {bannerConfig.badge}
          </div>
          <div style={{ marginTop: 3, fontSize: 15, fontWeight: 700, color: B.glassNavy, lineHeight: 1.3 }}>
            {bannerConfig.title}
          </div>
          <div style={{ fontSize: 14, color: bannerConfig.subtitleColor, marginTop: 3, lineHeight: 1.45 }}>
            {bannerConfig.detail}
          </div>
          {bannerState === 'failed' && primaryOpenInvoice && (
            <div style={{ marginTop: 10 }}>
              <PortalSpaLink href={primaryOpenInvoice.payUrl} style={payNowButtonStyle} data-glass-accent="">
                Pay {money(primaryOpenInvoice.amountDue)} now
              </PortalSpaLink>
            </div>
          )}
        </div>
      </div>
      )}

      <div data-glass="card" style={{
        ...card,
        padding: 20,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <div data-glass="chip" style={sectionTitle}><Icon name="card" size={14} strokeWidth={2} />Plan Charges</div>
            <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 20, fontWeight: 700 }}>
              {activeTierName ? `WaveGuard ${tierName}` : 'No active WaveGuard plan'}
            </div>
            {/* Rate framing follows the REAL billing mode (owner 2026-07-11):
                per-application / prepaid plans never restate a monthly total —
                only true monthly billing keeps its /mo figure. Rendered as the
                card's subline (eyebrow / title / subline like every other
                Billing card) — as a right-side 18px span it wrapped under the
                title on phones and read as a second heading (08-28). */}
            <div style={{ marginTop: 4, fontSize: 14, color: muted, fontWeight: 700 }}>
              {perApplicationBilling ? 'Billed per application' : annualPrepayBilling ? 'Prepaid for the year' : perVisitBilling ? 'Billed per visit' : `${money(monthlyRate)}/mo`}
            </div>
          </div>
        </div>
        <div style={{ display: 'grid', gap: 8, marginTop: 16 }}>
          {/* Service rows list what the plan covers — no per-service price
              chips: those figures came from the static catalog × tier
              discount, not the customer's real billing (owner 2026-07-11:
              no fabricated /mo rates). */}
          {includedServices.map(svc => (
            <div key={svc.id} style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '10px 12px',
              borderRadius: 8,
              background: subtle,
              border: '1px solid #E7E2D7',
              fontSize: 14,
              color: B.grayDark,
            }}>
              <Icon name={svc.icon} size={16} strokeWidth={1.8} style={{ color: B.glassNavy }} />
              <span style={{ minWidth: 0, flex: 1 }}>{svc.name}</span>
            </div>
          ))}
        </div>
        {discount > 0 && (
          <div style={{ marginTop: 12, padding: '10px 12px', background: GLASS_SUBTLE, border: '1px solid #E7E2D7', borderRadius: 8, fontSize: 14, color: B.glassNavy, fontWeight: 700 }}>
            Saving {Math.round(discount * 100)}% on every service with your {tierName} bundle
          </div>
        )}
        {/* Name the NEXT tier up, not always the top one — telling a Bronze
            customer about Platinum skips the step they'd actually take
            (owner, 2026-08-06). Nothing renders on the top tier. */}
        {(() => {
          if (!activeTierName) return null;
          const idx = TIER_ORDER.indexOf(tierName);
          const nextTier = idx >= 0 ? TIER_ORDER[idx + 1] : null;
          const nextDiscount = nextTier ? (TIER_DISCOUNTS[nextTier] || 0) : 0;
          if (!nextTier || nextDiscount <= discount) return null;
          return (
            <div style={{ marginTop: 10, fontSize: 14, color: muted, fontWeight: 700 }}>
              {nextTier} bumps that to {Math.round(nextDiscount * 100)}% off every service.
            </div>
          );
        })()}
      </div>

      {!cancelledAccount && (
      <div id="billing-payment-methods" data-glass="card" style={{ ...card, padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', marginBottom: 14, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0, flex: '1 1 100%' }}>
            <div data-glass="chip" style={sectionTitle}><Icon name="card" size={14} strokeWidth={2} />Payment Methods</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Saved methods</div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Cards and bank accounts on file for Auto Pay and invoices.</div>
          </div>
        </div>

        <BillingPaymentMethodsGate locked={payerWalletLocked}>
        {cards.map(c => (
          <div key={c.id} style={{
            display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px',
            background: subtle, borderRadius: 8, marginBottom: 8, border: '1px solid #E7E2D7',
            flexWrap: 'wrap',
          }}>
            {/* Real brand mark (same SVGs as the wavespestcontrol.com footer);
                unknown brands fall back to a neutral navy tile. */}
            {['visa', 'mastercard', 'amex', 'discover'].includes(String(c.brand || '').toLowerCase()) ? (
              <img
                src={`/card-brands/${String(c.brand).toLowerCase()}.svg`}
                alt={c.brand}
                style={{ width: 48, height: 32, borderRadius: 6, objectFit: 'cover', border: '1px solid #E7E2D7', background: '#fff' }}
              />
            ) : (
              <div style={{
                width: 48, height: 32, borderRadius: 6,
                background: B.glassNavy,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: '#fff', fontSize: 14, fontWeight: 700, letterSpacing: 0, fontFamily: FONTS.ui,
              }}>{(c.brand || (isBankMethod(c.methodType) ? 'BANK' : 'CARD')).toUpperCase().slice(0, 6)}</div>
            )}
            <div style={{ flex: 1, minWidth: 180 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{methodLabel(c)}</div>
              {c.expMonth && <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>Expires {c.expMonth}/{c.expYear}</div>}
              {/* Status reads as text under the label, so the action area
                  holds ONLY buttons — status chips styled like the buttons
                  read as four buttons in a row (owner eyeball 2026-08-27). */}
              {(c.isDefault || isAutopayRow(c)) && (
                <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, marginTop: 4 }}>
                  {[c.isDefault ? 'Default' : null, isAutopayRow(c) ? 'Auto Pay method' : null].filter(Boolean).join(' · ')}
                </div>
              )}
              {isBankMethod(c.methodType) && c.bankName && <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>{c.bankName}</div>}
              <PendingBankVerifyAction card={c} verifyUrl={resumeVerifyLinks[c.id]} onResume={handleResumeBankVerification} />
              {isBankMethod(c.methodType) && c.achStatus === 'verification_failed' && (
                <div style={{ fontSize: 14, fontWeight: 700, color: B.red, marginTop: 2 }}>
                  Verification failed — remove this account and add it again
                </div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, flexWrap: 'wrap', flex: compact ? '1 1 100%' : '0 0 auto' }}>
              {c.isDefault ? (
                null
              ) : isAutopayRow(c) ? (
                // The in-use row is replaced or turned off, never re-defaulted.
                null
              ) : (isBankMethod(c.methodType) && ['pending_verification', 'verification_failed'].includes(c.achStatus)) ? (
                // Server refuses a pending/failed bank as default
                // (set-default carries Auto Pay) — don't offer the
                // dead-end button.
                null
              ) : (
                <button type="button" onClick={() => handleSetDefault(c.id)} data-glass-accent="" style={{ ...secondaryButton, padding: '8px 14px', fontSize: 14, minHeight: 44, position: 'relative', flex: compact ? 1 : '0 0 150px', minWidth: 0, justifyContent: 'center' }}>Set default</button>
              )}
              {isAutopayRow(c) ? (
                <>
                  <button type="button" onClick={handleReplaceCard} data-glass-accent="" style={{ ...secondaryButton, padding: '8px 14px', fontSize: 14, minHeight: 44, position: 'relative', flex: compact ? 1 : '0 0 150px', minWidth: 0, justifyContent: 'center' }}>{isBankMethod(c.methodType) ? 'Replace bank account' : 'Replace card'}</button>
                  <button type="button" onClick={handleTurnOffAutopay} data-glass-accent="" style={{ ...secondaryButton, padding: '8px 14px', fontSize: 14, minHeight: 44, position: 'relative', flex: compact ? 1 : '0 0 150px', minWidth: 0, justifyContent: 'center' }}>Turn off</button>
                </>
              ) : (
                <button type="button" onClick={() => handleRemoveCard(c.id)} data-glass-accent="" style={{ ...secondaryButton, padding: '8px 14px', fontSize: 14, minHeight: 44, position: 'relative', flex: compact ? 1 : '0 0 150px', minWidth: 0, justifyContent: 'center' }}>Remove</button>
              )}
            </div>
          </div>
        ))}

        {cards.length === 0 && (
          <PortalInlineState
            icon="card"
            title="No payment methods on file"
            message="Add a saved method to enable Auto Pay and keep service billing current."
          />
        )}

        {stripeError && !showAddCard && (
          <div style={{ padding: 10, background: `${B.red}10`, border: `1px solid ${B.red}33`, borderRadius: 8, fontSize: 14, color: B.red, marginTop: 8 }}>
            {stripeError}
          </div>
        )}
        {savedWithoutAutopay && !showAddCard && (
          <div style={{ padding: 10, background: GLASS_SUBTLE, border: '1px solid #E7E2D7', borderRadius: 8, fontSize: 14, color: B.glassNavy, marginTop: 8 }}>
            Card saved. Saving it did not turn Auto Pay on.{autopay?.state === 'active' ? '' : ' You can turn it on below if you want it.'}
          </div>
        )}
        {bankPendingNotice && !showAddCard && (
          <div style={{ padding: 10, background: GLASS_SUBTLE, border: '1px solid #E7E2D7', borderRadius: 8, fontSize: 14, color: B.glassNavy, marginTop: 8 }}>
            Bank account saved. Stripe will send {microdepositSavedPhrases(bankPendingMicrodepositType).deposits} in 1–2 business days — once you {microdepositSavedPhrases(bankPendingMicrodepositType).confirmStep}, the account is verified and ready for Auto Pay.
            {bankPendingVerifyUrl && (
              <>
                {' '}
                <a href={bankPendingVerifyUrl} target="_blank" rel="noopener noreferrer" style={{ color: B.glassNavy, fontWeight: 700 }}>
                  {microdepositSavedPhrases(bankPendingMicrodepositType).linkLabel}
                </a>
                {' '}{microdepositSavedPhrases(bankPendingMicrodepositType).arrival}.
              </>
            )}
          </div>
        )}
        {/* Add payment sits under the saved methods, and Auto Pay status +
            Manage live in this same card — a separate Auto Pay card above
            it repeated the same information (owner 08-28). */}
        <button
          type="button"
          onClick={() => handleAddCard({ saveOnly: saveOnlyAdd })}
          disabled={stripeLoading}
          data-glass-accent=""
          style={{ ...secondaryButton, marginTop: 14, width: '100%', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', opacity: stripeLoading ? 0.6 : 1, cursor: stripeLoading ? 'wait' : 'pointer', position: 'relative' }}
        >
          {stripeLoading && !showAddCard ? 'Loading...' : 'Add payment'}
        </button>
        <AutopayCard key={autopayRefreshKey} embedded customer={customer} onStateChange={setAutopay} openRequest={autopayOpenRequest} onOpenRequestHandled={() => setAutopayOpenRequest(null)} />
        </BillingPaymentMethodsGate>
      </div>
      )}

      {/* ── Set-default Auto Pay consent modal (checkbox required) ── */}
      {defaultConsentPrompt && (
        <div data-glass-scrim="" style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 9999,
          padding: 'calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))',
        }} onClick={(e) => { if (e.target === e.currentTarget) setDefaultConsentPrompt(null); }}>
          <div ref={defaultConsentDialogRef} role="dialog" aria-modal="true" aria-label="Authorize Auto Pay" data-glass="modal" style={{
            background: '#fff', borderRadius: 8, padding: 24, width: '100%', maxWidth: 460,
            maxHeight: '100%', boxSizing: 'border-box', overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
            boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
            border: '1px solid #E7E2D7',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <div style={{ fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Authorize Auto Pay</div>
              <button type="button" aria-label="Close" onClick={() => setDefaultConsentPrompt(null)} style={{
                background: 'transparent', border: 'none', cursor: 'pointer', color: muted, lineHeight: 1,
                width: 44, height: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}><Icon name="close" size={20} strokeWidth={2} /></button>
            </div>
            <div style={{ fontSize: 14, color: muted, lineHeight: 1.5, marginBottom: 14 }}>
              Your default payment method is used for Auto Pay, and this method was saved
              without an Auto Pay authorization. Check the box below to authorize it.
            </div>
            <SaveCardConsent
              checked={defaultConsentChecked}
              onChange={setDefaultConsentChecked}
              methodType={defaultConsentPrompt.methodType}
              headline="Use this payment method for Auto Pay"
            />
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
              <button type="button" onClick={() => setDefaultConsentPrompt(null)} style={secondaryButton}>Cancel</button>
              <button
                data-glass-accent=""
                type="button"
                disabled={!defaultConsentChecked || defaultConsentSaving}
                onClick={confirmDefaultConsent}
                data-glass-size="primary"
                style={{ ...primaryButton, opacity: (!defaultConsentChecked || defaultConsentSaving) ? 0.55 : 1, cursor: (!defaultConsentChecked || defaultConsentSaving) ? 'default' : 'pointer' }}
              >
                {defaultConsentSaving ? 'Saving...' : 'Agree & Set Default'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Stripe Add Card Modal ── */}
      {showAddCard && (
        <div data-glass-scrim="" style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 9999,
          padding: 'calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))',
        }} onClick={(e) => { if (e.target === e.currentTarget) closeAddCard(); }}>
          <div ref={addCardDialogRef} role="dialog" aria-modal="true" aria-label="Add payment method" data-glass="modal" style={{
            background: '#fff', borderRadius: 8, padding: 24, width: '100%', maxWidth: 460,
            maxHeight: '100%', boxSizing: 'border-box', overflowY: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
            boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
            border: '1px solid #E7E2D7',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
              <div style={{ fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Add Payment Method</div>
              <button type="button" aria-label="Close" onClick={closeAddCard} disabled={stripeLoading} style={{
                background: 'transparent', border: 'none', cursor: stripeLoading ? 'not-allowed' : 'pointer', color: muted, lineHeight: 1,
                width: 44, height: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                opacity: stripeLoading ? 0.5 : 1,
              }}><Icon name="close" size={20} strokeWidth={2} /></button>
            </div>
            <WalletCardSaveButton enabled={walletCtx.enabled} visible={addMethodType !== 'us_bank_account'} agreed={walletCtx.agreed} busy={stripeLoading}
              stripe={walletCtx.stripe} elements={walletCtx.elements} returnUrl={buildSetupIntentReturnUrl('portal_add_card')}
              onConfirmingChange={(a) => lockPortalCardElement(paymentElementRef, setStripeLoading, a)}
              onSaved={finalizePortalSavedSetupIntent} onError={setStripeError} />
            <div ref={cardMountRef} style={{ minHeight: 120, marginBottom: 16 }} />
            {stripeError && (
              <div style={{ padding: 10, background: `${B.red}10`, border: `1px solid ${B.red}33`, borderRadius: 8, fontSize: 14, color: B.red, marginBottom: 12 }}>
                {stripeError}
              </div>
            )}
            {achOffered && (
              <div style={{ fontSize: 14, color: muted, marginBottom: 12 }}>
                Bank payments have no card surcharge.
              </div>
            )}
            {/* Save-method authorization — interactive when digital wallets are enabled
                so a wallet tap can never bypass consent; locked otherwise. */}
            <div style={{ marginBottom: 12 }}>
              <SaveCardConsent locked={!walletCtx.enabled} checked={walletCtx.agreed} disabled={stripeLoading} onChange={(v) => setWalletCtx((p) => ({ ...p, agreed: v }))} methodType={addMethodType} variant={saveOnlyAdd ? 'save_only' : null} />
            </div>
            <button onClick={handleConfirmCard} disabled={isPortalCardSaveBlocked(stripeLoading, stripeReady, walletCtx)} data-glass-accent="" data-glass-size="primary" style={{
              ...primaryButton,
              width: '100%',
              padding: 14,
              background: stripeReady ? B.glassNavy : B.grayLight,
              color: stripeReady ? '#fff' : B.grayMid,
              opacity: isPortalCardSaveBlocked(stripeLoading, stripeReady, walletCtx) ? 0.6 : 1,
              cursor: isPortalCardSaveBlocked(stripeLoading, stripeReady, walletCtx) ? 'not-allowed' : 'pointer',
            }}>{stripeLoading ? 'Saving...' : (addMethodType === 'us_bank_account' ? 'Save Bank Account' : 'Save Card')}</button>
            <div style={{ fontSize: 14, color: muted, marginTop: 10, textAlign: 'center' }}>
              Secured by Stripe. We never store your {addMethodType === 'us_bank_account' ? 'bank' : 'card'} details directly.
            </div>
          </div>
        </div>
      )}

      {(totalCredits > 0 || credits.length > 0 || autoApplyCredit) && (
        <div data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="coins" size={14} strokeWidth={2} />Credits</div>
          <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Adjustments</div>
          <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45, marginBottom: 14 }}>Referral, service, and promo credits on your account.</div>
          {totalCredits > 0 && (
            <div style={{
              padding: '10px 14px',
              background: GLASS_SUBTLE,
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              marginBottom: 12,
              fontSize: 14,
              fontWeight: 700,
              color: B.glassNavy,
              display: 'flex',
              justifyContent: 'space-between',
              gap: 12,
            }}>
              <span>Total Account Credit</span>
              <span>{money(totalCredits)}</span>
            </div>
          )}
          {(totalCredits > 0 || autoApplyCredit) && walletWritable && (
            <div
              data-testid="auto-apply-credit-row"
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                padding: '10px 12px', background: subtle, borderRadius: 8, marginBottom: 12, border: '1px solid #E7E2D7',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Apply my credit to invoices automatically</div>
                <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>
                  {autoApplyCredit
                    ? 'Your credit is applied to your open and future invoices before anything is charged.'
                    : 'Off — your credit stays on your account until you turn this on.'}
                </div>
              </div>
              <ToggleSwitch
                checked={autoApplyCredit}
                disabled={autoApplyCreditBusy}
                onChange={handleAutoApplyCreditToggle}
                label="Apply my account credit to invoices automatically"
              />
            </div>
          )}
          {[
            { label: 'Referral Credits', items: referralCredits, icon: 'hand' },
            { label: 'Service Credits', items: serviceCredits, icon: 'wrench' },
            { label: 'Promo Credits', items: promoCredits, icon: 'party' },
          ].filter(g => g.items.length > 0).map(group => (
            <div key={group.label} style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: 0, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                <Icon name={group.icon} size={12} strokeWidth={2} /> {group.label}
              </div>
              {group.items.map((cr, i) => (
                <div key={i} style={{
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                  padding: '10px 12px', background: subtle, borderRadius: 8, marginBottom: 4, border: '1px solid #E7E2D7',
                }}>
                  <span style={{ fontSize: 14, color: B.grayDark }}>{cr.description || group.label}</span>
                  <span style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>{money(cr.amount || 0)}</span>
                </div>
              ))}
            </div>
          ))}
          {credits.length === 0 && (
            <div style={{ padding: 16, textAlign: 'center', color: muted, fontSize: 14 }}>No credits on your account</div>
          )}
        </div>
      )}

      <div data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="chart" size={14} strokeWidth={2} />{currentYear} Summary</div>
        <div style={{ marginTop: 8, fontSize: 28, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>
          {money(ytdTotal)}
        </div>
        <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>
          Across {ytdPayments.length} payment{ytdPayments.length !== 1 ? 's' : ''}
        </div>
        <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Everything you have paid this year, plan visits and one-time work.</div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 1fr', gap: 10, marginTop: 14 }}>
          <div style={{ padding: 12, background: subtle, border: '1px solid #E7E2D7', borderRadius: 8 }}>
            <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>
              {activeTierName ? `WaveGuard ${tierName}` : 'No active plan'}
            </div>
            <div style={{ marginTop: 5, color: B.glassNavy, fontSize: 18, fontWeight: 700 }}>{money(ytdRecurring)}</div>
          </div>
          <div style={{ padding: 12, background: subtle, border: '1px solid #E7E2D7', borderRadius: 8 }}>
            <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>One-time services</div>
            <div style={{ marginTop: 5, color: B.glassNavy, fontSize: 18, fontWeight: 700 }}>{money(ytdOneTime)}</div>
          </div>
        </div>
      </div>

      <div data-glass="card" style={{ ...card, padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
          <div>
            <div data-glass="chip" style={sectionTitle}><Icon name="clock" size={14} strokeWidth={2} />Payment History</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>{historyDescription}</div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Every payment and receipt, newest first.</div>
          </div>
        </div>

        {/* Year / Type as labelled selects (same control as the Visits
            filter) — the loose pill rows read as clutter (owner 08-28). */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 16 }}>
          {[
            { key: 'year', label: 'Year', value: yearFilter, set: setYearFilter, options: [...paymentYears, 'All'].map(y => ({ value: y, label: y === 'All' ? 'All years' : y })) },
            { key: 'type', label: 'Type', value: typeFilter, set: setTypeFilter, options: ['All', 'Recurring', 'One-Time'].map(t => ({ value: t, label: t === 'All' ? 'All types' : t })) },
          ].map(f => (
            <label key={f.key} style={{ display: 'block', minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: muted, textTransform: 'uppercase', letterSpacing: 0, marginBottom: 6 }}>{f.label}</div>
              <CustomerSelect fullWidth value={f.value} onChange={e => f.set(e.target.value)} className="waves-focus-ring">
                {f.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </CustomerSelect>
            </label>
          ))}
        </div>

        {filteredPayments.length === 0 && (
          <PortalInlineState
            icon="search"
            title={payments.length ? 'No payments match your filters' : 'No payments yet'}
            message={payments.length ? 'Try a different year or payment type to view more billing history.' : 'Your payments and receipts will appear here after your first payment.'}
          />
        )}
        {filteredPayments.map(p => (
          <div key={p.id} style={{
            padding: 14, marginBottom: 10,
            borderRadius: 8, background: '#fff', border: '1px solid #E7E2D7',
            boxShadow: '0 4px 14px rgba(4, 57, 94, 0.08)',
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              {/* The billing-mode suffix ("— per application") is noise on
                  a receipt row (owner 08-28). */}
              <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{String(p.description || '').replace(/\s+[—-]\s+per (application|visit)\s*$/i, '')}</div>
              <div style={{ fontSize: 14, color: muted, marginTop: 3 }}>
                {parseDate(p.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                {/* ACH rows store card_brand null — label by methodType so a
                    bank payment never reads "Card ending in …". */}
                {p.lastFour && ` - ${isBankMethod(p.methodType) ? (p.bankName || 'Bank account') : cardBrandLabel(p.cardBrand)} ending in ${p.lastFour}`}
              </div>
              {p.status === 'failed' && (
                <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  {/* Only link directly to Pay when the server verified THIS failed
                      attempt's own open invoice (never openInvoices[0], which can
                      belong to a different service/amount). Legacy unlinked rows
                      offer a safe scroll to the open-invoices card instead; rows
                      whose invoice is already settled show no Pay action. */}
                  {p.payableInvoice?.payUrl ? (
                    <PortalSpaLink data-glass-accent="" href={p.payableInvoice.payUrl} style={{ ...payNowButtonStyle, minHeight: 44, fontSize: 14 }}>
                      Pay {money(p.payableInvoice.amountDue)} now
                    </PortalSpaLink>
                  ) : (!p.invoiceLinked && primaryOpenInvoice) ? (
                    <button
                      type="button"
                      data-glass-accent=""
                      onClick={() => document.getElementById('billing-open-invoices')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' })}
                      style={{ ...payNowButtonStyle, minHeight: 44, fontSize: 14, border: 'none', cursor: 'pointer' }}
                    >
                      View open invoices
                    </button>
                  ) : null}
                  {/* Cancelled accounts have no card management: the setup-
                      intent route is not on the cancelled allowlist, so this
                      second entry point must hide with the section (the pay
                      link above still works — /pay is tokenized). */}
                  {walletWritable && (
                  <button type="button" onClick={() => {
                    document.getElementById('billing-payment-methods')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
                    handleAddCard({ saveOnly: saveOnlyAdd });
                  }} style={{
                    minHeight: 44, padding: '7px 10px', borderRadius: 8, border: `1px solid ${B.red}`,
                    background: '#fff', color: B.red, fontSize: 14, fontWeight: 700, cursor: 'pointer',
                  }}>Update Payment Method</button>
                  )}
                </div>
              )}
            </div>
            <div style={{ textAlign: 'right', flexShrink: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>{money(p.amount)}</div>
              {p.refundAmount > 0 && p.status === 'paid' && (
                <div style={{ fontSize: 14, color: muted, marginTop: 2, fontWeight: 700 }}>
                  −{money(p.refundAmount)} refunded
                </div>
              )}
              <span data-glass-accent={displayStatus(p) === 'paid' ? '' : undefined} style={{
                display: 'inline-flex',
                marginTop: 5,
                fontSize: 14,
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: 0,
                padding: '4px 8px',
                borderRadius: 999,
                ...statusBadge(displayStatus(p)),
              }}>{displayStatus(p)}</span>
            </div>
            </div>
            {/* Receipt as a Share / Download pair — same two actions as the
                visit report cards (owner 08-28). The server nulls every
                receipt field when nothing is retrievable. Native shells
                can't use target=_blank (F-017) or a blob <a download>, so
                they hand the file (or the link) to the OS instead. */}
            {(p.receiptUrl || p.stripeReceiptUrl) && (() => {
              const native = isNativeApp();
              if (native && !canSaveNative() && !canShareNative()) return null;
              const link = p.receiptUrl ? receiptApiUrl(p.receiptUrl) : p.stripeReceiptUrl;
              const receiptName = `Waves_Receipt_${p.receiptNumber || String(p.id).slice(0, 8)}.pdf`;
              const canDownload = Boolean(p.receiptPdfUrl);
              const download = () => {
                const task = native
                  ? (canSaveNative() ? saveUrlNative(receiptApiUrl(p.receiptPdfUrl), receiptName) : shareUrlNative(link, 'Waves receipt'))
                  : downloadPublicPdf(p.receiptPdfUrl, receiptName);
                Promise.resolve(task).catch(() => showCustomerAlert('Could not download this receipt. Please try again.'));
              };
              const actionStyle = { ...secondaryButton, minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, position: 'relative', textDecoration: 'none' };
              const second = canDownload
                ? <button type="button" data-glass-accent="" onClick={download} style={actionStyle}><Icon name="document" size={16} strokeWidth={2} /> Download</button>
                : (!native ? <a data-glass-accent="" href={link} target="_blank" rel="noopener noreferrer" style={actionStyle}><Icon name="document" size={16} strokeWidth={2} /> View</a> : null);
              return (
                <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #E7E2D7', display: 'grid', gridTemplateColumns: second ? '1fr 1fr' : '1fr', gap: 10 }}>
                  <button type="button" data-glass-accent="" onClick={() => shareLink(link, 'Waves receipt')} style={actionStyle}><Icon name="share" size={16} strokeWidth={2} /> Share</button>
                  {second}
                </div>
              );
            })()}
          </div>
        ))}
      </div>

      {holderBilling && (
      <form onSubmit={event => { event.preventDefault(); saveBillingPrefs(); }} data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="mail" size={14} strokeWidth={2} />Billing Preferences</div>
        <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Billing notifications</div>
        <div id="billing-channel-instructions" style={{ marginTop: 4, fontSize: 16, color: muted, lineHeight: 1.5, marginBottom: 14 }}>
          Choose how you receive each update.
        </div>

        {billingPrefsLoadError && (
          <div role="alert" style={{ marginBottom: 14, fontSize: 14, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px' }}>
            Billing details are available, but notification preferences couldn&rsquo;t be loaded. Try reloading before changing recipients.
            <button data-glass-accent="" type="button" onClick={loadBilling} style={{ ...secondaryButton, marginTop: 10, display: 'block' }}>Try again</button>
          </div>
        )}

        {!billingPrefsLoadError && <>
        {/* Billing recipient email is no longer offered (owner 08-28 —
            receipts go to the account email), but a customer who already
            stored one keeps a visible edit / clear control: the server keeps
            routing billing mail to it (GH codex P1). Clearing + saving
            removes it, and the field disappears. */}
        {String(billingEmail || '').trim() && (
          <div style={{ marginBottom: 14 }}>
            <label htmlFor="portal-billing-email" style={{ fontSize: 14, fontWeight: 700, color: muted, display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0 }}>
              Billing recipient email
            </label>
            <div style={{ display: 'flex', gap: 10 }}>
              <input
                id="portal-billing-email"
                name="billingEmail"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                value={billingEmail}
                onChange={e => setBillingEmail(e.target.value)}
                aria-label="Billing email"
                className="waves-focus-ring"
                style={{
                  flex: 1, minWidth: 0, minHeight: 44, padding: '10px 12px', borderRadius: 8, border: '1px solid #D8D0C0',
                  fontSize: 14, fontFamily: FONTS.body, color: B.glassNavy, background: '#fff', boxSizing: 'border-box',
                }}
              />
              <button type="button" data-glass-accent="" onClick={() => setBillingEmail('')} style={{ ...secondaryButton, minHeight: 44, position: 'relative', flexShrink: 0 }}>
                Clear
              </button>
            </div>
            <div style={{ marginTop: 5, color: muted, fontSize: 14 }}>Invoices and receipts go here instead of your account email. Clear it and save to use your account email.</div>
          </div>
        )}

        {billingChannelsAvailable && (
          <div aria-label="Billing notification delivery methods" style={{ marginBottom: 14 }}>
            {BILLING_CHANNEL_FIELDS.map((field, i) => (
              <BillingNotificationRow key={field.key} icon={field.icon} label={field.label} description={field.description} last={i === BILLING_CHANNEL_FIELDS.length - 1}>
                <BillingChannelSelect
                  field={field}
                  channels={billingChannels[field.key]}
                  usable={billingChannelUsable(field.key)}
                  saving={!!billingFieldSaving[field.key] || billingPrefsSaving}
                  onChange={saveBillingChannelChoice}
                />
                {field.key === 'paymentConfirmationChannels' && paymentSmsOff && (
                  <div style={{ flex: '1 0 100%', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap', fontSize: 14, color: muted }}>
                    Text receipts are off.
                    {billingChannelAvailability.sms && <button type="button" data-glass-accent="" disabled={receiptTextsSaving}
                      onClick={turnOnReceiptTexts}
                      style={{ ...secondaryButton, minHeight: 44, position: 'relative' }}>{receiptTextsSaving ? 'Turning on…' : 'Turn on receipt texts'}</button>}
                  </div>
                )}
              </BillingNotificationRow>
            ))}
          </div>
        )}

        {!billingChannelsAvailable && (
          <div style={{ marginBottom: 14 }}>
            {appPreferencesAvailable && (
              <BillingNotificationRow icon="document" label="Invoices" description="New invoices and payment reminders.">
                <CustomerSelect aria-label="Delivery method for invoices" value={invoiceChannel} onChange={(e) => setInvoiceChannel(e.target.value)}>
                  <option value="sms">Text</option>
                  <option value="push" disabled={!billingApp.ready}>App</option>
                </CustomerSelect>
              </BillingNotificationRow>
            )}
            {appPreferencesAvailable && (
              <BillingNotificationRow icon="alert" label="Payment problems" description="Failed payments, retries and bank verification.">
                <CustomerSelect aria-label="Delivery method for payment problems" value={paymentIssueChannel} onChange={(e) => setPaymentIssueChannel(e.target.value)}>
                  <option value="sms">Text</option>
                  <option value="push" disabled={!billingApp.ready}>App</option>
                </CustomerSelect>
              </BillingNotificationRow>
            )}
            {/* No on/off toggle (owner ruling 2026-08-01): billing reminders
                are account-operational — every customer gets them, like
                receipts. Only the delivery method is a choice; STOP remains
                the master kill switch. */}
            <BillingNotificationRow icon="clock" label="Billing reminders" description="Upcoming and overdue payments.">
              <CustomerSelect
                value={hasBillingEmail ? billingReminderChannel : 'sms'}
                onChange={(e) => setBillingReminderChannel(e.target.value)}
                disabled={!hasBillingEmail}
                aria-label="Delivery method for billing reminders"
              >
                {(hasBillingEmail ? CHANNEL_OPTIONS : CHANNEL_OPTIONS.filter(o => o.value === 'sms')).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </CustomerSelect>
            </BillingNotificationRow>
            {/* No on/off switch (owner ruling 2026-08-28): payment
                confirmations are receipts — every customer gets one; only the
                delivery method is a choice, like billing reminders. A stored
                opt-out shows a one-tap way back on. */}
            <BillingNotificationRow icon="checkCircle" label="Payment receipts" description="Confirmation after a payment." last>
              {(() => {
                const emailOptions = hasBillingEmail ? CHANNEL_OPTIONS : CHANNEL_OPTIONS.filter(o => o.value === 'sms');
                const opts = appPreferencesAvailable ? [...emailOptions, APP_OPTION] : emailOptions;
                return (
                  <CustomerSelect
                    value={paymentConfirmationChannel === 'push' || hasBillingEmail ? paymentConfirmationChannel : 'sms'}
                    onChange={(e) => { setPaymentConfirmationChannel(e.target.value); setReceiptChannelEdited(true); }}
                    disabled={opts.length <= 1 || billingPrefsSaving}
                    aria-label="Delivery method for payment confirmations"
                  >
                    {opts.map(o => <option key={o.value} value={o.value} disabled={o.value === 'push' && !billingApp.ready}>{o.label}</option>)}
                  </CustomerSelect>
                );
              })()}
              {paymentSmsOff && (
                <div style={{ flex: '1 0 100%', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap', fontSize: 14, color: muted }}>
                  Text receipts are off.
                  <button type="button" data-glass-accent="" onClick={() => { setPaymentSmsOff(false); setPaymentSmsReenabled(true); }} style={{ ...secondaryButton, minHeight: 44, position: 'relative', flexShrink: 0 }}>
                    Turn on
                  </button>
                </div>
              )}
            </BillingNotificationRow>
          </div>
        )}

        {!billingChannelsAvailable && appPreferencesAvailable && (
          <details style={{ marginBottom: 14, fontSize: 16, lineHeight: 1.5, color: muted }}>
            <summary data-glass="chip" style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, minHeight: 44, alignContent: 'center', width: 'fit-content', padding: '0 10px', borderRadius: 8, color: B.glassNavy, position: 'relative' }}>Delivery details</summary>
            App notifications open the relevant invoice, receipt or payment settings. If they cannot be delivered, text backup follows your preferences. Existing email copies continue.
          </details>
        )}

        {['error', 'email-required'].includes(billingPrefsStatus) && (
          <div role="alert" style={{ marginBottom: 10, fontSize: 14, fontWeight: 700, color: B.red, background: `${B.red}12`, borderRadius: 8, padding: '10px 14px' }}>
            {billingPrefsStatus === 'email-required'
              ? 'Add an available Text or App option to each Email-only category before clearing this address.'
              : 'Couldn’t save your billing preferences. Please try again.'}
          </div>
        )}
        {/* The category dropdowns save on change; the button stays for the
            older server's scalar controls and for a stored billing email. */}
        {(!billingChannelsAvailable || String(savedBillingEmail).trim() || billingPrefsStatus === 'saved') && (
        <button type="submit" disabled={billingPrefsSaving} data-glass-accent="" data-glass-size="primary" style={{
          ...primaryButton,
          opacity: billingPrefsSaving ? 0.6 : 1,
          width: '100%',
          cursor: billingPrefsSaving ? 'wait' : 'pointer',
        }}>
          {billingPrefsSaving ? 'Saving...' : billingPrefsStatus === 'saved' ? 'Saved' : billingChannelsAvailable ? 'Save billing email' : 'Save billing preferences'}
        </button>
        )}
        </>}
      </form>
      )}

      {offerCard(billingOffers)}
      {!cancelledAccount && onSwitchTab && (
        <section data-glass="card" data-section="billing-refer" style={{ ...card, padding: 20, marginTop: 16, textAlign: 'center' }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: B.glassNavy, margin: '0 0 6px' }}>Know someone who could use Waves?</h2>
          <p style={{ fontSize: 14, color: muted, margin: '0 0 12px' }}>Share your referral link from the Refer tab.</p>
          <button type="button" data-glass-accent="" onClick={() => onSwitchTab('refer')} style={primaryButton}>
            Refer a friend
          </button>
        </section>
      )}
    </div>
  );
}

// =========================================================================
// MY PROPERTY TAB — access codes, pets, scheduling, irrigation, HOA
// =========================================================================
// Arriving at /?tab=property#<id> (the lawn report's "Add your weekly inches" button points at #irrigation) brings that
// section into view. The sections mount only after the tab's data has loaded, so the first scroll happens on mount;
// the cards above load a little later (the weekly plan), so one more scroll follows only if the section moved away.
// The portal's header (and on desktop the tab nav) is sticky, so the section stops BELOW them: the margin is the sticky
// chrome's measured height (elements marked data-portal-sticky: their sticky top plus their height) plus a gap, with the
// same 90px fallback the weekly watering plan card uses when nothing can be measured.
const SECTION_SCROLL_GAP = 12;
const SECTION_SCROLL_FALLBACK = 'calc(90px + env(safe-area-inset-top, 0px))';
function stickyChromeHeight() {
  return Math.max(0, ...[...document.querySelectorAll('[data-portal-sticky]')].map((el) => (parseFloat(window.getComputedStyle(el).top) || 0) + el.getBoundingClientRect().height));
}
function useScrollToHashSection(id) {
  useEffect(() => {
    if (!id || typeof window === 'undefined' || window.location.hash !== `#${id}`) return undefined;
    const scroll = () => {
      const el = document.getElementById(id);
      if (!el) return 0;
      const chrome = stickyChromeHeight();
      const margin = chrome > 0 ? chrome + SECTION_SCROLL_GAP : 0;
      el.style.scrollMarginTop = margin > 0 ? `${margin}px` : SECTION_SCROLL_FALLBACK;
      el.scrollIntoView?.({ behavior: 'auto', block: 'start' });
      return margin || 90;
    };
    const expected = scroll();
    const timer = setTimeout(() => {
      const top = document.getElementById(id)?.getBoundingClientRect?.().top;
      if (Number.isFinite(top) && Math.abs(top - expected) > 120) scroll();
    }, 700);
    return () => clearTimeout(timer);
  }, [id]);
}

function PropertySection({ id, title, icon = 'document', summary, defaultOpen, children, aside }) {
  const [open, setOpen] = useState(defaultOpen !== false);
  useScrollToHashSection(id);
  return (
    <section id={id} data-glass="card" style={{
      ...(id ? { scrollMarginTop: SECTION_SCROLL_FALLBACK } : {}),
      background: B.white,
      borderRadius: 8,
      overflow: 'hidden',
      border: '1px solid #E7E2D7',
      boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
      position: 'relative',
    }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        data-glass="soft"
        style={{
          width: '100%',
          border: 'none',
          background: 'rgba(248,252,254,0.72)',
          padding: '16px 18px',
          cursor: 'pointer',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          textAlign: 'left',
          fontFamily: FONTS.body,
          position: 'relative',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span style={{ minWidth: 0 }}>
            <span data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginLeft: 0 }}>
              <Icon name={icon} size={15} strokeWidth={2} />
              {title}
            </span>
            {summary && <span style={{ display: 'block', marginTop: 3, fontSize: 14, color: '#475569', lineHeight: 1.35 }}>{summary}</span>}
          </span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {aside}
          <Icon name="chevronDown" size={18} strokeWidth={2} style={{ color: '#475569', transform: open ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.2s ease' }} />
        </span>
      </button>
      {open && <div style={{ padding: '8px 18px 18px' }}>{children}</div>}
    </section>
  );
}

function PasswordField({ value, onChange, placeholder, label }) {
  const [show, setShow] = useState(false);
  const inputLabel = label || placeholder || 'Secure field';
  return (
    <div>
      {label && <label style={{ fontSize: 14, fontWeight: 700, color: '#475569', marginBottom: 8, display: 'block', textTransform: 'uppercase', letterSpacing: 0 }}>{label}</label>}
      <div style={{ position: 'relative' }}>
        <input
          type={show ? 'text' : 'password'}
          value={value || ''}
          onChange={e => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label={inputLabel}
          // Gate / garage / lockbox access codes — not login credentials.
          // Suppress the password-manager save/fill prompt and text munging.
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="waves-focus-ring"
          style={{
            width: '100%',
            padding: '10px 52px 10px 12px', minHeight: 44,
            borderRadius: 8,
            border: '1px solid #D8D0C0',
            fontSize: 14,
            fontFamily: FONTS.body,
            color: B.glassNavy,
            boxSizing: 'border-box',
            background: '#fff',
          }}
          onFocus={e => e.target.style.borderColor = B.yellow}
          onBlur={e => e.target.style.borderColor = '#D8D0C0'}
        />
        <button type="button" onClick={() => setShow(!show)} aria-label={show ? `Hide ${inputLabel}` : `Show ${inputLabel}`} style={{
          position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
          background: 'transparent', border: 'none', cursor: 'pointer',
          color: PORTAL_SHELL.muted, padding: 10, width: 44, height: 44,
        }}><Icon name={show ? 'eyeOff' : 'eye'} size={18} strokeWidth={2} /></button>
      </div>
    </div>
  );
}

// Pets form kinds (owner 2026-12-18): main row shows Dog, Cat and Other only.
// Selecting Other reveals optional sub-choices whose four specialty values (owner 2026-11-15)
// stay exact so the technician's lawn visit brief keeps picking its label warnings from them
// (server/services/lawn-label-animal-lines.js: keep in step).
const PET_TYPE_OPTIONS = [
  { value: 'Dog', label: 'Dog' },
  { value: 'Cat', label: 'Cat' },
  { value: 'Other', label: 'Other' },
];
const OTHER_PET_TYPE_OPTIONS = [
  { value: 'Other', label: 'Other pet' },
  { value: 'Birds', label: 'Chickens or other birds' },
  { value: 'Grass eater', label: 'Rabbit, tortoise or other grass eater' },
  { value: 'Fish pond', label: 'Fish pond' },
  { value: 'Beehives', label: 'Beehives' },
];
const OTHER_PET_TYPE_BY_LOWER = new Map(
  OTHER_PET_TYPE_OPTIONS.map(o => [o.value.toLowerCase(), o.value]),
);
const canonicalOtherPetType = (value) => (
  OTHER_PET_TYPE_BY_LOWER.get(String(value || '').trim().toLowerCase()) || null
);

function PetTypePicker({ value, onChange, labelStyle, muted }) {
  const otherType = canonicalOtherPetType(value);
  return (
    <>
      <PillSelector
        value={otherType ? 'Other' : value}
        onChange={v => {
          if (v === 'Other' && otherType) return;
          onChange(v);
        }}
        options={PET_TYPE_OPTIONS}
      />
      {otherType && (
        <div
          role="group"
          aria-label="Other pet type"
          style={{
            marginTop: 12,
            paddingLeft: 12,
            borderLeft: '2px solid #D8D0C0',
          }}
        >
          <div style={{ ...labelStyle, marginBottom: 4 }}>Other type (optional)</div>
          <div style={{ fontSize: 14, color: muted, marginBottom: 8 }}>
            Helps technicians plan treatments around ponds, hives, and backyard animals.
          </div>
          <PillSelector
            value={otherType}
            onChange={onChange}
            options={OTHER_PET_TYPE_OPTIONS}
          />
        </div>
      )}
    </>
  );
}

function PillSelector({ options, value, onChange, multiple = false }) {
  const selected = multiple ? (Array.isArray(value) ? value : (value ? [value] : [])) : value;
  const isActive = (v) => (multiple ? selected.includes(v) : selected === v);
  const handleClick = (v) => {
    if (!multiple) return onChange(v);
    const next = selected.includes(v) ? selected.filter(x => x !== v) : [...selected, v];
    onChange(next);
  };
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {options.map(o => {
        const active = isActive(o.value);
        return (
          // Active = gold accent surface; inactive = glass chip (the theme owns
          // both surfaces, so the inline background is the non-glass fallback).
          <button {...(active ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' })} className="pill-chip" key={o.value} type="button" onClick={() => handleClick(o.value)} aria-pressed={active} style={{
            ...PORTAL_BUTTON_BASE,
            minHeight: 44,
            padding: '8px 12px',
            fontSize: 14,
            borderRadius: 8,
            letterSpacing: 0,
            boxShadow: 'none',
            background: active ? '#F8FCFE' : '#fff',
            color: active ? B.glassNavy : ESTIMATE_MUTED,
            border: `1px solid ${active ? B.yellow : '#D8D0C0'}`,
          }}>{o.label}</button>
        );
      })}
    </div>
  );
}

function NumberStepper({ value, onChange, min = 0, max = 99, label = 'Value' }) {
  const v = value || 0;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <button type="button" onClick={() => onChange(Math.max(min, v - 1))} aria-label={`Decrease ${label}`} style={{
        width: 44, height: 44, borderRadius: 8, border: '1px solid #D8D0C0',
        background: '#fff', cursor: 'pointer', color: B.glassNavy,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}><Icon name="minus" size={16} strokeWidth={2} /></button>
      <span style={{ fontSize: 20, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui, minWidth: 28, textAlign: 'center' }}>{v}</span>
      <button type="button" onClick={() => onChange(Math.min(max, v + 1))} aria-label={`Increase ${label}`} style={{
        width: 44, height: 44, borderRadius: 8, border: '1px solid #D8D0C0',
        background: '#fff', cursor: 'pointer', color: B.glassNavy,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}><Icon name="plus" size={16} strokeWidth={2} /></button>
    </div>
  );
}

function ToggleSwitch({ checked, onChange, disabled, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!!checked}
      aria-label={label}
      data-glass-pill=""
      onClick={onChange}
      disabled={disabled}
      style={{
        width: 50,
        height: 44,
        borderRadius: 999,
        border: 'none',
        cursor: disabled ? 'wait' : 'pointer',
        background: 'transparent',
        position: 'relative',
        flexShrink: 0,
        opacity: disabled ? 0.7 : 1,
      }}
    >
      {/* Preserve the 30px gold track inside a full-height touch target. */}
      <span aria-hidden="true" style={{ position: 'absolute', inset: '7px 0', borderRadius: 999,
        background: checked ? B.yellow : `${B.yellow}55`, transition: 'background 0.18s ease' }}>
      <span style={{
        position: 'absolute',
        top: 4,
        left: checked ? 24 : 4,
        width: 22,
        height: 22,
        borderRadius: 999,
        background: '#fff',
        boxShadow: '0 1px 3px rgba(15,23,42,0.22)',
        transition: 'left 0.18s ease',
      }} />
      </span>
    </button>
  );
}

// Service preferences — customer can opt out of interior spraying or
// exterior eave sweep for their pest control visits. Reads/writes
// /api/service-preferences; the PUT pings the admin notification bus
// so the office knows to update the tech's next work order.
function ServicePrefsSection() {
  const [prefs, setPrefs] = useState(null);
  const [editable, setEditable] = useState(null); // per-key editability from the server
  const [busy, setBusy] = useState(null); // which key is currently saving
  const [error, setError] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);

  // Fail closed: a read failure must never render defaults — a customer who
  // opted out of interior spraying would see the opposite of the work-order
  // source of truth, including the safety-sensitive exterior-only choice.
  const loadPrefs = useCallback(() => {
    setLoadFailed(false);
    api.getServicePreferences()
      .then((d) => {
        setPrefs(d.preferences || { interior_spray: true, exterior_sweep: true });
        setEditable(d.editable || null);
      })
      .catch(() => setLoadFailed(true));
  }, []);

  useEffect(() => {
    loadPrefs();
  }, [loadPrefs]);

  async function toggle(key) {
    if (!prefs) return;
    const nextVal = !prefs[key];
    const prev = prefs;
    setPrefs({ ...prefs, [key]: nextVal });
    setBusy(key);
    setError(null);
    try {
      const d = await api.updateServicePreferences({ [key]: nextVal });
      if (d && d.preferences) setPrefs(d.preferences);
    } catch (e) {
      setPrefs(prev);
      setError(whenOffline('Could not save. Please try again.'));
    } finally {
      setBusy(null);
    }
  }

  if (!prefs) {
    if (!loadFailed) return null; // still loading
    return (
      <PropertySection
        title="Service preferences"
        icon="wrench"
        summary="Choose what is included on each recurring pest control visit."
      >
        <div role="alert" style={{ fontSize: 14, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px', lineHeight: 1.5 }}>
          Your saved visit preferences couldn&apos;t be loaded, so they aren&apos;t shown here. Your work orders still follow what&apos;s on file.
          <button data-glass-accent="" type="button" onClick={loadPrefs} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10, display: 'block' }}>Try again</button>
        </div>
      </PropertySection>
    );
  }

  const rows = [
    { key: 'interior_spray', icon: 'home', title: 'Interior spraying', desc: 'Treat inside the home on each visit. Turn off for exterior-only service.' },
    { key: 'exterior_sweep', icon: 'sparkles', title: 'Exterior eave sweep', desc: 'Sweep cobwebs from eaves and exterior corners during recurring service.' },
  ];

  return (
    <PropertySection
      title="Service preferences"
      icon="wrench"
      summary="Choose what is included on each recurring pest control visit."
    >
      <div style={{ fontSize: 14, color: '#475569', marginBottom: 12, lineHeight: 1.5 }}>
        These update your next work order automatically, so the office and technician see the same preference.
      </div>
      {rows.map((r) => {
        const on = prefs[r.key] !== false;
        // Server-declared lock (commercial plans price interior service as a
        // plan component): render the row disabled with the office-reprice
        // explanation instead of an optimistic flip that bounces off the PUT.
        const locked = editable ? editable[r.key] === false : false;
        // The lock only applies to a commercial exterior-only plan (the
        // toggle would re-enable interior work the plan doesn't price).
        const desc = locked
          ? 'Interior service is not part of your current commercial plan — contact our office to add it, priced from your building.'
          : r.desc;
        return (
          <div key={r.key} style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            padding: '14px 0',
            borderTop: '1px solid #E7E2D7',
          }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flex: 1, minWidth: 0 }}>
              <span style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                background: on ? '#F8FCFE' : GLASS_SUBTLE,
                color: on ? B.glassNavy : ESTIMATE_MUTED,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                border: '1px solid rgba(255,255,255,0.65)',
              }}>
                <Icon name={r.icon} size={17} strokeWidth={2} />
              </span>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{r.title}</div>
                <div style={{ fontSize: 14, color: '#475569', marginTop: 2, lineHeight: 1.45 }}>{desc}</div>
              </div>
            </div>
            <ToggleSwitch
              checked={on}
              onChange={() => { if (!locked) toggle(r.key); }}
              disabled={busy === r.key || locked}
              label={`${r.title} ${on ? 'enabled' : 'disabled'}${locked ? ' (set by your plan)' : ''}`}
            />
          </div>
        );
      })}
      {error && <div style={{ fontSize: 14, color: B.red || '#c8102e', marginTop: 8 }}>{error}</div>}
    </PropertySection>
  );
}

// In-flight property-preference PUTs. Property switch and logout await these
// alongside the waves:property-switching waiters, so a save started by the
// tab-away unmount flush below — after the tab's event listener is gone —
// still settles under the token of the property it describes before any
// token swap.
const inFlightPropertyPrefSaves = new Set();

// Mirrors IRRIGATION_INPUT_FIELDS in server/routes/property.js (camelCase):
// a successful save of any of these stamps the row's irrigation_system on.
const IRRIGATION_EDIT_FIELDS = new Set([
  'irrigationControllerLocation', 'irrigationZones', 'irrigationInchesPerWeek', 'irrigationRunMinutes',
  'irrigationScheduleNotes', 'wateringDays', 'irrigationSystemType', 'rainSensor', 'irrigationWaterSource', 'irrigationIssues',
]);

// The sprinkler timer, and the same as one comparable value (a save response puts the server's timer on screen only
// when it differs).
const SPRINKLER_TIMER_FIELDS = ['irrigationControllerBrand', 'irrigationControllerModel', 'irrigationControllerApp'];
const sprinklerTimerOf = (p) => Object.fromEntries(SPRINKLER_TIMER_FIELDS.map((field) => [field, p?.[field] ?? null]));
const sprinklerTimerKey = (p) => SPRINKLER_TIMER_FIELDS.map((field) => p?.[field] ?? '').join('|');

// Away Watch dates. The pair saves whole or not at all, so nothing is sent until both days are chosen (one autosave
// carries both); clearing both, or Remove, sends two nulls. A draft that loses a day before its autosave leaves
// withdraws the queued pair (withdrawPair), so a pair the screen no longer shows never saves.
const AWAY_WATCH_PAIR_FIELDS = ['awayWatchFrom', 'awayWatchUntil'];
function withoutAwayWatchPair(fields) {
  const copy = { ...fields };
  AWAY_WATCH_PAIR_FIELDS.forEach((field) => { delete copy[field]; });
  return copy;
}
function AwayWatchFields({ prefs, updateField, withdrawPair, error, styles }) {
  const { labelStyle, inputStyle, fieldGrid, muted, focusBorder, blurBorder } = styles;
  const [from, setFrom] = useState(prefs.awayWatchFrom || '');
  const [until, setUntil] = useState(prefs.awayWatchUntil || '');
  const change = (nextFrom, nextUntil) => {
    setFrom(nextFrom);
    setUntil(nextUntil);
    if (nextFrom && nextUntil) {
      updateField('awayWatchFrom', nextFrom);
      updateField('awayWatchUntil', nextUntil);
    } else if (!nextFrom && !nextUntil) {
      updateField('awayWatchFrom', null);
      updateField('awayWatchUntil', null);
    } else {
      withdrawPair();
    }
  };
  const dateInput = (value, label, onChange, min) => (
    <div>
      <label style={labelStyle}>{label}</label>
      <input
        type="date"
        value={value}
        min={min || undefined}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        className="waves-focus-ring"
        style={error ? { ...inputStyle, borderColor: B.red } : inputStyle}
        onFocus={focusBorder}
        onBlur={blurBorder}
      />
    </div>
  );
  return (
    <div>
      <p style={{ margin: '0 0 14px', fontSize: 14, lineHeight: 1.5, color: muted }}>{AWAY_WATCH_COPY.description}</p>
      <div style={fieldGrid}>
        {dateInput(from, AWAY_WATCH_COPY.fromLabel, (v) => change(v, until))}
        {dateInput(until, AWAY_WATCH_COPY.untilLabel, (v) => change(from, v), from)}
      </div>
      {error && <div role="alert" style={{ marginTop: 8, fontSize: 14, color: B.red }}>{error}</div>}
      {(from || until) && !(from && until) && <div style={{ marginTop: 8, fontSize: 14, color: muted }}>{AWAY_WATCH_COPY.bothDays}</div>}
      {(from || until) && (
        <button
          type="button"
          onClick={() => change('', '')}
          className="waves-focus-ring"
          style={{ ...inputStyle, width: 'auto', marginTop: 12, cursor: 'pointer', fontWeight: 700, color: B.glassNavy }}
        >
          {AWAY_WATCH_COPY.remove}
        </button>
      )}
    </div>
  );
}

// The Property tab section, after Pets. Shown only when the server says GATE_AWAY_WATCH is live.
function AwayWatchSection({ enabled, prefs, updateField, withdrawPair, error, styles }) {
  if (!enabled) return null;
  return (
    <PropertySection title={AWAY_WATCH_COPY.title} icon="camera" summary={awayWatchSummary(prefs)}>
      <AwayWatchFields prefs={prefs} updateField={updateField} withdrawPair={withdrawPair} error={error} styles={styles} />
    </PropertySection>
  );
}

function PropertyTab({
  customer,
  propertyId = null,
  propertyLabel = null,
  isSecondaryProperty = false,
  selectedPropertyEntry = null,
  wateringPlanCustomerId,
  onOpenWateringProperty,
}) {
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  const [prefs, setPrefs] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saveStatus, setSaveStatus] = useState(null); // null | 'saving' | 'saved' | 'error'
  // Per-field messages for values the server rejected as permanently
  // invalid (e.g. a malformed HOA email) — keyed by the camelCase field
  // name the server names in its `rejected` list. Never re-queued: see
  // flushAllPendingSaves. Surfaced under the offending input so the
  // customer can act on it instead of a generic "error" banner (prod
  // incident 2026-09-11).
  const [fieldErrors, setFieldErrors] = useState({});
  // The rejections the CURRENT banner is about — kept per flush, never read
  // off cumulative fieldErrors (pre-push audit P1): a stale message from an
  // earlier batch would otherwise make a later transport failure read as a
  // validation problem. The banner names the messages itself rather than
  // saying "see below", because not every field on this tab renders through
  // the textInput() helper that shows an inline message (pre-push audit P1) —
  // an enumerated or numeric control would have left "below" empty.
  const [lastFlushRejections, setLastFlushRejections] = useState([]);
  const debounceRef = useRef(null);
  const pendingRef = useRef({});
  const lastSavedRef = useRef(null);
  // The home stamp of the data this screen shows: irrigation_home_changed_at as the load returned it. This tab loads
  // once per mount ("Try Again" runs only before any data shows), so every edit queued here was made against it.
  // Every save sends it as `confirmed_as_of`, through flushes and retries: never a newer stamp a later save response
  // reported, because the customer has not seen that home's settings (pre-push audit on #8107).
  const screenStampRef = useRef(null);
  // The customer's own timer pick that the server refused: it stays on screen beside the reason, and no save response
  // replaces it, until a later pick is sent and taken.
  const timerRefusedRef = useRef(false);
  // The timers the row may hold as far as the queued timer changes know (sprinklerTimerKey values): the one this screen
  // showed before the first of them, and the timer of a failed save that went back in the queue (it may have landed). The save
  // sends them as controller_timer_seen, and the server sets the timer only over one of them: a page left open never
  // puts back a timer someone else replaced, and an app answer never lands on another box.
  const timerSeenRef = useRef(null);
  const saveQueueRef = useRef(Promise.resolve());
  // Identity these edits belong to. The whole portal tree remounts on any
  // property/customer change, so capturing once at mount is sufficient.
  const editsCustomerIdRef = useRef(customer?.id);
  // Capture propertyId at mount so a property switch mid-edit can never write to another home.
  const editsPropertyIdRef = useRef(propertyId || null);
  const [inheritedFromPrimary, setInheritedFromPrimary] = useState(false);
  const [serverHasLawnCare, setServerHasLawnCare] = useState(null);
  const [serverHasLawnService, setServerHasLawnService] = useState(null);
  // A legacy row stored "off" by the retired toggle: the report and Monday
  // email suppress derivation until the customer's next irrigation edit
  // stamps it on, so the card must not claim a figure they aren't counting.
  const [irrigationSuppressed, setIrrigationSuppressed] = useState(false);
  // GATE_AWAY_WATCH: the server says whether the Away Watch section shows (key present only while the gate is live).
  const [awayWatchEnabled, setAwayWatchEnabled] = useState(false);
  const irrigationEditRevision = useRef(0);
  // Bumped each time the member withdraws an Away Watch pair: a save that left before the withdrawal and then fails
  // never re-queues that pair.
  const awayWatchPairRevision = useRef(0);
  const [wateringPlanRevision, setWateringPlanRevision] = useState(0);
  const [savedWateringRevision, setSavedWateringRevision] = useState(0);

  const loadPropertyPreferences = useCallback(() => {
    setLoading(true);
    setLoadError('');
    const targetPropertyId = editsPropertyIdRef.current;
    const req = targetPropertyId
      ? api.getPropertyPreferences(targetPropertyId)
      : api.getPropertyPreferences();
    req
      .then(d => {
        if (isSecondaryProperty && targetPropertyId && d.isSecondary !== true) {
          setLoadError('Per-property settings are not enabled for this home yet. Please refresh shortly.');
          setLoading(false);
          return;
        }
        setPrefs(d.preferences);
        lastSavedRef.current = d.preferences;
        screenStampRef.current = d.preferences?.irrigationHomeChangedAt ?? null;
        setInheritedFromPrimary(Boolean(d.inherited));
        // Server-side lawn eligibility (tier / turf type OR recurring lawn
        // service evidence) — the same test the PUT applies to Weekly
        // Inches, so the field never renders and then drops on save.
        if (typeof d.hasLawnCare === 'boolean') setServerHasLawnCare(d.hasLawnCare);
        if (typeof d.hasLawnService === 'boolean') setServerHasLawnService(d.hasLawnService);
        setIrrigationSuppressed(d.irrigationSuppressed === true);
        setAwayWatchEnabled(!isSecondaryProperty && d.awayWatchEnabled === true);
        setLoading(false);
      })
      .catch(err => {
        setLoadError(err?.message || 'Could not load property preferences.');
        setLoading(false);
      });
  }, [isSecondaryProperty]);

  useEffect(() => {
    loadPropertyPreferences();
  }, [loadPropertyPreferences]);

  // Save any pending debounced edits NOW, with the current property's token.
  // Every PUT this starts is tracked in inFlightPropertyPrefSaves until it
  // settles, so switch/logout can await saves whose component is gone.
  // Saves chain through saveQueueRef so overlapping flushes reach the server
  // in edit order — a slow older PUT can't land after (and overwrite) a newer
  // value, and lastSavedRef only ever advances. A REJECTED save RE-QUEUES its
  // fields (merged UNDER any newer edits) so nothing is dropped — the
  // switch-flush path (flushBeforeSwitch) has no other retry surface, and
  // selectProperty keeps the property open on failure. The original
  // hidden-save footgun (a queue diverging from a reverted UI) is avoided by
  // NOT reverting the optimistic UI on failure: the edits stay visible AND
  // stay queued, so a later flush that finally persists them can't surprise
  // the customer with values the UI had hidden.
  const flushAllPendingSaves = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const save = saveQueueRef.current
      .catch(() => {}) // a failed earlier save must not block later ones
      .then(async () => {
        // The token can be swapped out from under a queued save — a property
        // switch in ANOTHER tab adopts the new token (useAuth storage
        // handler) before this tab's portal unmounts and the cleanup flush
        // below runs. Never write this property's fields under a different
        // identity: drop the edits instead. A null decode (missing token) is
        // allowed through — without a valid token the PUT fails auth
        // server-side, so it can't cross-write either.
        const tokenId = tokenCustomerId(api.token);
        if (tokenId !== null && tokenId !== editsCustomerIdRef.current) return;
        const toSave = { ...pendingRef.current };
        if (!Object.keys(toSave).length) return;
        pendingRef.current = {};
        // Freshness token (codex #3565 gh-r43): the server confirms a
        // sprinkler field for the weekly watering plan only when this save
        // was rendered against the CURRENT home — a queued pre-move autosave
        // draining after an address change must not re-confirm the former
        // home's settings. The stamp is the one this screen loaded with
        // (screenStampRef), not the newest a save returned: a save that
        // reports a move does not show the customer the new home's settings.
        toSave.confirmed_as_of = screenStampRef.current;
        const savingTimerSeen = timerSeenRef.current;
        if (SPRINKLER_TIMER_FIELDS.some((field) => field in toSave)) {
          toSave.controller_timer_seen = savingTimerSeen;
          timerSeenRef.current = null;
        }
        const savingIrrigationRevision = irrigationEditRevision.current;
        const savingAwayWatchRevision = awayWatchPairRevision.current;
        try {
          const targetPropertyId = editsPropertyIdRef.current;
          const result = targetPropertyId
            ? await api.updatePropertyPreferences(toSave, targetPropertyId)
            : await api.updatePropertyPreferences(toSave);
          if (typeof result?.inherited === 'boolean') {
            setInheritedFromPrimary(result.inherited);
          }
          const rejectedFields = Array.isArray(result?.rejected) ? result.rejected : [];
          if (SPRINKLER_TIMER_FIELDS.some((field) => field in toSave)) {
            timerRefusedRef.current = rejectedFields.some((r) => SPRINKLER_TIMER_FIELDS.includes(r.field));
          }
          if (result && result.preferences) {
            lastSavedRef.current = result.preferences;
            // After every save the card shows the timer the server holds: the customer's pick it took, or a timer
            // staff saved in Customer 360 (it comes back in this row, even one saved just after this pick). Not while
            // a pick of the customer's own waits in the queue (a batch leaves pendingRef only when its save starts, so
            // every newer edit is still there) or was refused. Left stale, an app answer here would send the old
            // timer back over the server's.
            if (!timerRefusedRef.current && !SPRINKLER_TIMER_FIELDS.some((field) => field in pendingRef.current)) {
              const timerNow = sprinklerTimerKey(result.preferences);
              setPrefs((prev) => (sprinklerTimerKey(prev) === timerNow ? prev : { ...prev, ...sprinklerTimerOf(result.preferences) }));
            }
          }
          // A pair the member withdrew while this save was in flight saved anyway: show the window the server now
          // holds, so the summary (and the inputs, when the section reopens) never hide an active Away Watch. A newer
          // Away Watch edit still queued (Remove, a new pair) wins: saves run one after another, so it is still in
          // pendingRef here, and its own save settles the screen.
          if (result?.preferences && awayWatchPairRevision.current !== savingAwayWatchRevision
            && AWAY_WATCH_PAIR_FIELDS.some((field) => field in toSave)
            && !AWAY_WATCH_PAIR_FIELDS.some((field) => field in pendingRef.current)) {
            setPrefs((prev) => ({
              ...prev,
              awayWatchFrom: result.preferences.awayWatchFrom ?? null,
              awayWatchUntil: result.preferences.awayWatchUntil ?? null,
            }));
          }
          // A field the server validated and saved THIS round clears any
          // stale message from an earlier rejection of the same field; a
          // field the server names here gets (or keeps) its message.
          const rejectedByField = new Map(rejectedFields.map((r) => [r.field, r.message]));
          setFieldErrors(prev => {
            const next = { ...prev };
            for (const key of Object.keys(toSave)) {
              if (key === 'confirmed_as_of') continue;
              if (rejectedByField.has(key)) next[key] = rejectedByField.get(key);
              else delete next[key];
            }
            return next;
          });
          // The server stamps irrigation_system=true on any irrigation
          // write, so suppression ends when THIS batch — the one that
          // actually carried an irrigation field — succeeds. Never a shared
          // flag: an older non-irrigation PUT resolving must not clear it.
          // A partial save whose IRRIGATION field is the rejected one did not
          // store that value (pre-push audit P1): before per-field
          // validation such a batch always 400'd, so this branch never ran
          // on bad irrigation data, and confirming it now would tell the
          // watering plan a setting was saved that the server dropped. Any
          // OTHER field's rejection still leaves the irrigation write
          // confirmed — it landed.
          // Suppression and the watering-plan revision answer DIFFERENT
          // questions (codex r1 P2), so a mixed batch splits them: any
          // irrigation field that LANDED means the server stamped
          // irrigation_system=true, so the "not being counted" note must go
          // — leaving it up tells the customer a setting she did save is
          // being ignored. The revision, which claims the plan reflects THIS
          // edit, is withheld while any irrigation field in the batch was
          // rejected.
          const submittedIrrigation = Object.keys(toSave).filter((k) => IRRIGATION_EDIT_FIELDS.has(k));
          const rejectedIrrigation = rejectedFields.filter((r) => IRRIGATION_EDIT_FIELDS.has(r.field));
          if (submittedIrrigation.length > rejectedIrrigation.length) setIrrigationSuppressed(false);
          if (submittedIrrigation.length && rejectedIrrigation.length === 0) {
            setSavedWateringRevision(savingIrrigationRevision);
          }
          // Resolve with THIS flush's rejections — never a shared ref
          // (codex r1 P2): with a slow save still in flight, a ref reset at
          // enqueue time let one request's rejection decide another
          // request's banner.
          return rejectedFields;
        } catch (err) {
          // Fields the server names as rejected (bad format, out of range)
          // are permanently invalid — retrying them can never succeed, and
          // re-queuing them would poison every OTHER field's autosave behind
          // them forever (prod incident 2026-09-11: one bad hoaEmail 400'd —
          // and then endlessly re-400'd — the whole batch). Drop exactly
          // those fields and re-queue the rest UNDER newer edits, same as
          // before. A genuine transport/5xx failure (no per-field detail)
          // still re-queues the whole batch, unchanged.
          const rejectedFields = Array.isArray(err?.rejected) ? err.rejected : [];
          // What a failure may re-queue: never an Away Watch pair the member withdrew after this save left, and never
          // `confirmed_as_of` or `controller_timer_seen` (every flush synthesizes them), so a batch left with no real
          // field queues nothing.
          const requeueable = (fields) => {
            const kept = awayWatchPairRevision.current === savingAwayWatchRevision ? { ...fields } : withoutAwayWatchPair(fields);
            delete kept.confirmed_as_of;
            delete kept.controller_timer_seen;
            return kept;
          };
          // Re-queue UNDER newer edits (a field re-edited since this PUT left wins). A timer change goes back naming the
          // timers its save named and the timer it sent: a save with no answer may have landed, and any timer change
          // queued since was made over it.
          const requeue = (fields) => {
            if (!Object.keys(fields).length) return;
            pendingRef.current = { ...fields, ...pendingRef.current };
            if (SPRINKLER_TIMER_FIELDS.some((field) => field in fields)) {
              timerSeenRef.current = [...new Set([...(savingTimerSeen || []), sprinklerTimerKey(toSave)])];
            }
          };
          if (rejectedFields.length) {
            if (rejectedFields.some((r) => SPRINKLER_TIMER_FIELDS.includes(r.field))) timerRefusedRef.current = true;
            setFieldErrors(prev => {
              const next = { ...prev };
              for (const r of rejectedFields) next[r.field] = r.message;
              return next;
            });
            const rejectedSet = new Set(rejectedFields.map((r) => r.field));
            // `confirmed_as_of` is metadata this function synthesizes, not a
            // customer edit (codex r1 P1). Left in the retry payload, a
            // batch whose every REAL field was rejected re-queues a
            // metadata-only request that the server 400s with no `rejected`
            // list — which re-queues it again, forever, and every
            // property-switch flush keeps failing on it.
            requeue(requeueable(Object.fromEntries(
              Object.entries(toSave).filter(([k]) => k !== 'confirmed_as_of' && !rejectedSet.has(k)),
            )));
          } else {
            // The next flush retries these without clobbering fresher input.
            // The UI is not reverted, so queue and screen agree.
            requeue(requeueable(toSave));
          }
          throw err;
        }
      });
    saveQueueRef.current = save;
    inFlightPropertyPrefSaves.add(save);
    const untrack = () => inFlightPropertyPrefSaves.delete(save);
    save.then(untrack, untrack);
    return save;
  }, []);

  const updateField = useCallback((field, value) => {
    setPrefs(prev => ({ ...prev, [field]: value }));
    // Re-typing a rejected field clears its stale message immediately — the
    // next autosave re-validates it and will re-set the message if it's
    // still invalid.
    setFieldErrors(prev => (field in prev ? Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field)) : prev));
    if (IRRIGATION_EDIT_FIELDS.has(field)) {
      irrigationEditRevision.current += 1;
      setWateringPlanRevision(irrigationEditRevision.current);
    }
    // Merge into pending so earlier-edited fields aren't lost when the
    // debounce timer resets for a later field.
    pendingRef.current = { ...pendingRef.current, [field]: value };

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setSaveStatus('saving');
      flushAllPendingSaves()
        .then((rejections) => {
          // A flush that saved SOME fields and had others rejected resolves,
          // but must not claim success — its own resolved value carries the
          // rejections, so a concurrent flush can never decide this banner.
          const rejected = Array.isArray(rejections) ? rejections : [];
          if (rejected.length) {
            setLastFlushRejections(rejected);
            setSaveStatus('error');
            return;
          }
          setLastFlushRejections([]);
          setSaveStatus('saved');
          setTimeout(() => setSaveStatus(prev => (prev === 'saved' ? null : prev)), 2000);
        })
        .catch((err) => {
          console.error('[PropertyTab] save failed', err);
          // Do NOT revert the optimistic UI: the failed fields are re-queued
          // (flushAllPendingSaves) and will retry, so the screen and the
          // queue agree on the customer's entered values. Reverting here
          // would recreate the divergence (UI shows old, queue holds new)
          // that let a later flush silently persist hidden values. Just
          // surface the failure.
          // The 400-with-detail case throws, carrying its own list.
          setLastFlushRejections(Array.isArray(err?.rejected) ? err.rejected : []);
          setSaveStatus('error');
        });
    }, 1000);
  }, [flushAllPendingSaves]);

  // Away Watch: drop both dates from the queued autosave (other queued edits stay), put them back to the server's
  // latest view, and clear their stale messages: the incomplete draft on screen saves nothing.
  const withdrawAwayWatchPair = useCallback(() => {
    awayWatchPairRevision.current += 1;
    pendingRef.current = withoutAwayWatchPair(pendingRef.current);
    const saved = lastSavedRef.current || {};
    setPrefs((prev) => ({ ...prev, awayWatchFrom: saved.awayWatchFrom ?? null, awayWatchUntil: saved.awayWatchUntil ?? null }));
    setFieldErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([field]) => !AWAY_WATCH_PAIR_FIELDS.includes(field))));
  }, []);

  // The 1s debounce above survives this tab's unmount, but switching
  // properties swaps the access token first — a delayed PUT would then write
  // THIS property's gate/pet details into the newly selected account. The
  // shell dispatches this event before switching so edits flush while the
  // token still belongs to the property they describe. Tab navigation
  // unmounts this tab and removes the listener while the debounce may still
  // be pending — the cleanup flushes too, so the PUT leaves immediately with
  // this property's token and stays awaitable via inFlightPropertyPrefSaves.
  useEffect(() => {
    const flushBeforeSwitch = (event) => {
      const pendingSave = flushAllPendingSaves();
      if (Array.isArray(event?.detail?.waiters)) event.detail.waiters.push(pendingSave);
      else pendingSave.catch(() => {});
    };
    window.addEventListener('waves:property-switching', flushBeforeSwitch);
    return () => {
      window.removeEventListener('waves:property-switching', flushBeforeSwitch);
      flushAllPendingSaves().catch(() => {});
    };
  }, [flushAllPendingSaves]);

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const labelStyle = {
    fontSize: 14,
    fontWeight: 700,
    color: muted,
    marginBottom: 8,
    display: 'block',
    textTransform: 'uppercase',
    letterSpacing: 0,
  };
  const inputStyle = {
    width: '100%',
    padding: '10px 12px',
    borderRadius: 8,
    border: '1px solid #D8D0C0',
    fontSize: 14,
    fontFamily: FONTS.body,
    color: B.glassNavy,
    boxSizing: 'border-box',
    background: '#fff', minHeight: 44,
  };
  const fieldGrid = {
    display: 'grid',
    gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))',
    gap: 16,
  };

  if (loading) {
    return (
      <PortalStatePanel
        icon="house"
        eyebrow="My Property"
        titleAs="h1"
        title="Loading property info"
        message="Checking your gate, pets, scheduling, HOA, and service-day notes."
      />
    );
  }
  if (loadError || !prefs) {
    return (
      <PortalStatePanel
        icon="warning"
        tone="danger"
        eyebrow="My Property"
        titleAs="h1"
        title="Unable to load preferences"
        message={loadError || 'Refresh the portal and try again.'}
        actionLabel="Try Again"
        onAction={loadPropertyPreferences}
      />
    );
  }

  const updatedAt = prefs.updatedAt ? (() => {
    const d = new Date(prefs.updatedAt);
    if (isNaN(d)) return null;
    const diff = Math.floor((Date.now() - d) / (1000 * 60 * 60 * 24));
    if (diff === 0) return 'Updated today';
    if (diff === 1) return 'Updated yesterday';
    return `Updated ${diff} days ago`;
  })() : null;

  const focusBorder = e => { e.target.style.borderColor = B.yellow; };
  const blurBorder = e => { e.target.style.borderColor = '#D8D0C0'; };
  const textArea = (field, placeholder, rows = 2, label, valueOverride) => (
    <textarea
      value={valueOverride ?? prefs[field] ?? ''}
      onChange={e => updateField(field, e.target.value)}
      placeholder={placeholder}
      aria-label={label || placeholder}
      rows={rows}
      className="waves-focus-ring"
      style={{ ...inputStyle, minHeight: rows * 28 + 34, resize: 'vertical', lineHeight: 1.45 }}
      onFocus={focusBorder}
      onBlur={blurBorder}
    />
  );

  // Mobile keyboard hints derived from the field type, so every typed usage
  // (e.g. HOA phone/email) gets the right keyboard without touching each call
  // site. No autoComplete: these collect third-party contacts (HOA/management),
  // so autofill shouldn't offer the account holder's own details. Plain text
  // stays unhinted.
  const TYPE_HINTS = {
    tel: { inputMode: 'tel' },
    email: { inputMode: 'email', autoCapitalize: 'none' },
  };
  const textInput = (field, placeholder, label, type = 'text') => {
    const fieldError = fieldErrors[field];
    return (
      <div>
        {label && <label style={labelStyle}>{label}</label>}
        <input
          type={type}
          {...(TYPE_HINTS[type] || {})}
          value={prefs[field] || ''}
          onChange={e => updateField(field, e.target.value)}
          placeholder={placeholder}
          aria-label={label || placeholder}
          aria-invalid={fieldError ? true : undefined}
          className="waves-focus-ring"
          style={fieldError ? { ...inputStyle, borderColor: B.red } : inputStyle}
          onFocus={focusBorder}
          onBlur={blurBorder}
        />
        {fieldError && <div role="alert" style={{ marginTop: 4, fontSize: 14, color: B.red }}>{fieldError}</div>}
      </div>
    );
  };

  const irrigationInchesInput = () => (
    <div>
      <label style={labelStyle}>Weekly Inches</label>
      <div style={{ position: 'relative' }}>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          max="5"
          step="0.01"
          value={prefs.irrigationInchesPerWeek ?? ''}
          onChange={e => updateField('irrigationInchesPerWeek', e.target.value === '' ? null : Number(e.target.value))}
          placeholder="1.00"
          aria-label="Weekly irrigation inches"
          className="waves-focus-ring"
          style={{ ...inputStyle, paddingRight: 48 }}
          onFocus={focusBorder}
          onBlur={blurBorder}
        />
        <span style={{
          position: 'absolute',
          right: 12,
          top: '50%',
          transform: 'translateY(-50%)',
          color: muted,
          fontSize: 14,
          fontWeight: 700,
        }}>in</span>
      </div>
    </div>
  );

  // Minutes each zone runs on a watering day. With watering days and a single
  // head type, @waves/irrigation-runtime turns this into the weekly-inches
  // figure the lawn report and the Monday irrigation check-in balance against
  // rain — so customers who know their controller (most) but not their inches
  // (almost none) still get real recommendations.
  const irrigationMinutesInput = () => (
    <div>
      <label style={labelStyle}>Minutes per Zone</label>
      <div style={{ position: 'relative' }}>
        <input
          type="number"
          inputMode="numeric"
          min="1"
          max={MAX_RUN_MINUTES}
          step="1"
          value={prefs.irrigationRunMinutes ?? ''}
          // Zero is not a schedule — the server validates 1–240 and the
          // runtime treats <= 0 as missing, so 0 (or blank) clears to null.
          onChange={e => {
            const n = Math.round(Number(e.target.value));
            updateField('irrigationRunMinutes', e.target.value === '' || !Number.isFinite(n) || n <= 0 ? null : Math.min(MAX_RUN_MINUTES, n));
          }}
          placeholder="20"
          aria-label="Total minutes each zone runs on a watering day, adding up multiple cycles"
          className="waves-focus-ring"
          style={{ ...inputStyle, paddingRight: 52 }}
          onFocus={focusBorder}
          onBlur={blurBorder}
        />
        <span style={{
          position: 'absolute',
          right: 12,
          top: '50%',
          transform: 'translateY(-50%)',
          color: muted,
          fontSize: 14,
          fontWeight: 700,
        }}>min</span>
      </div>
    </div>
  );

  // Same conversion the server uses — the number shown here is the number
  // the emails will use, so the customer can sanity-check it while typing.
  const derivedIrrigation = deriveIrrigationInchesPerWeek({
    runMinutes: prefs.irrigationRunMinutes,
    wateringDays: prefs.wateringDays,
    systemType: prefs.irrigationSystemType,
  }, { rates: OWNER_HEAD_RATE_IN_PER_HR });
  const explicitInchesEntered = Number.isFinite(Number(prefs.irrigationInchesPerWeek)) && Number(prefs.irrigationInchesPerWeek) > 0;
  // Stored "off" from the retired toggle: the report and Monday email
  // suppress a prefs-only schedule — typed inches AND a derived figure alike
  // — until an irrigation save stamps the row on. Say so for either.
  const irrigationSuppressedNote = irrigationSuppressed && (explicitInchesEntered || derivedIrrigation.inchesPerWeek != null)
    ? `${explicitInchesEntered ? 'Your Weekly Inches entry' : 'This schedule'} isn't being counted yet — irrigation was switched off earlier. Save any change here and we'll start counting it.`
    : null;
  const derivedIrrigationLine = (() => {
    if (prefs.irrigationRunMinutes == null) return null;
    if (derivedIrrigation.inchesPerWeek != null) {
      const inches = derivedIrrigation.inchesPerWeek.toFixed(2).replace(/\.?0+$/, '');
      return explicitInchesEntered
        ? `Your ${describeRuntimeBasis(derivedIrrigation)} works out to about ${inches}" a week — your Weekly Inches entry above is what we'll use.`
        : `About ${inches}" a week from ${describeRuntimeBasis(derivedIrrigation)} — typical head rates. If your controller runs more than one cycle a day, enter the total minutes; enter Weekly Inches if you know your system's actual output.`;
    }
    // An explicit Weekly Inches entry is already authoritative — a decline
    // prompt asking for what's filled in above would never be satisfiable.
    if (explicitInchesEntered) return null;
    switch (derivedIrrigation.reason) {
      case 'missing_days': return 'Pick your watering days below and we can work out your weekly inches.';
      case 'missing_head_type': return 'Pick a system type below and we can work out your weekly inches.';
      // Head-type-neutral: the mix may be any combination (spray+drip,
      // rotor+drip…) — naming types the customer didn't pick reads as us
      // corrupting their profile.
      case 'mixed_head_types': return "Different head types put down water at very different rates, so we can't turn minutes into inches for a mixed system — enter Weekly Inches if you know it.";
      case 'drip_only': return 'Drip waters beds rather than turf — if the lawn gets sprinkler water too, add that head type.';
      case 'implausible_total': return 'Those numbers work out to more water each week than any lawn could use — double-check the minutes per zone.';
      default: return null;
    }
  })();

  const sqft = (n) => {
    const num = Number(n || 0);
    return num > 0 ? `${num.toLocaleString()} sq ft` : 'Not set';
  };
  const displayChoice = (value, fallback = 'No preference') => {
    if (!value || value === 'no_preference') return fallback;
    return String(value).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  };
  const fullAddress = isSecondaryProperty
    ? (selectedPropertyEntry ? formatPropertyAddress(selectedPropertyEntry) : (propertyLabel || ''))
    : formatPropertyAddress(customer);
  const cleanTurf = isSecondaryProperty
    ? 'Not set'
    : ((customer.property?.lawnType || '').replace(/\s*(Full Sun|Shade|Sun\/Shade)\s*/gi, '').trim() || 'Not set');
  const tierHasLawnCare = ['Silver', 'Gold', 'Platinum'].includes(String(customer.tier || ''));
  // Local shortcut OR the server's recurring-lawn-service evidence — a
  // standalone lawn-plan customer with no turf type on file used to get no
  // Weekly Inches field at all (found on a customer's phone 2026-08-27).
  const hasLawnCare = tierHasLawnCare || (!isSecondaryProperty && !!String(customer.property?.lawnType || '').trim()) || serverHasLawnCare === true;
  // The sprinkler timer card is a lawn surface: the server's answer only, by the Lawn Health card's rule (owner ruling
  // 2026-08-28). A tier counts any two services and a pest-only home can have a turf type on file, so neither counts.
  const hasLawnService = serverHasLawnService === true;
  // Schema semantics (initial_schema.js): property_sqft IS the treated lawn
  // area and bed_sqft is the separate ornamental-bed measurement — never
  // subtract one from the other, that understates the service area.
  const lawnSqFt = isSecondaryProperty ? 0 : Number(customer.property?.propertySqFt || 0);
  const bedSqFt = isSecondaryProperty ? 0 : Number(customer.property?.bedSqFt || 0);
  const accessReady = [
    prefs.neighborhoodGateCode,
    prefs.propertyGateCode,
    prefs.garageCode,
    prefs.lockboxCode,
    prefs.sideGateAccess,
  ].some(Boolean);
  const petCount = Math.max(0, Number(prefs.petCount || 0));
  const petPlan = prefs.petsSecuredPlan ?? prefs.petSecuredPlan ?? '';
  const petSummary = petCount > 0 ? `${petCount} pet${petCount === 1 ? '' : 's'} on file` : 'No pets listed';
  const scheduleSummary = `${displayChoice(prefs.preferredDay)}, ${displayChoice(prefs.preferredTime).toLowerCase()}`;
  const irrigationInches = Number(prefs.irrigationInchesPerWeek);
  const irrigationRunMinutes = Number(prefs.irrigationRunMinutes);
  const irrigationInchesSummary = Number.isFinite(irrigationInches) && irrigationInches > 0
    ? ` · ${irrigationInches.toFixed(2).replace(/\.00$/, '')}" / week`
    : (Number.isFinite(irrigationRunMinutes) && irrigationRunMinutes > 0 ? ` · ${irrigationRunMinutes} min / zone` : '');
  const wateringDayCount = Array.isArray(prefs.wateringDays) ? prefs.wateringDays.length : 0;
  const irrigationSummaryParts = [
    prefs.irrigationZones ? `${prefs.irrigationZones} zone${Number(prefs.irrigationZones) === 1 ? '' : 's'}` : '',
    wateringDayCount ? `${wateringDayCount} watering day${wateringDayCount === 1 ? '' : 's'}` : '',
    irrigationInchesSummary.replace(/^ · /, ''),
    prefs.rainSensor ? 'rain sensor' : '',
    ({ county: 'county water', reclaimed: 'reclaimed water', well: 'well water' })[prefs.irrigationWaterSource] || '',
  ].filter(Boolean);
  // Any persisted irrigation input is a schedule on file — watering days,
  // head type, controller location or notes alone must not read as empty.
  const irrigationHasAnything = irrigationSummaryParts.length > 0
    || (Array.isArray(prefs.irrigationSystemType) && prefs.irrigationSystemType.length > 0)
    || !!String(prefs.irrigationControllerLocation || '').trim()
    || !!String(prefs.irrigationScheduleNotes || '').trim();
  const irrigationSummary = irrigationSummaryParts.length
    ? irrigationSummaryParts.join(' · ')
    : (irrigationHasAnything ? 'Schedule details on file' : 'Add your watering schedule');
  const MOWING_DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const MOWING_TIME_SUMMARY = { morning: 'mornings', midday: 'midday', afternoon: 'afternoons', varies: 'time varies' };
  const mowingDaysList = MOWING_DAY_ORDER.filter(d => (Array.isArray(prefs.mowingDays) ? prefs.mowingDays : []).includes(d));
  const mowingTimeLabel = MOWING_TIME_SUMMARY[prefs.mowingTimeOfDay] || '';
  // Summarize whichever pieces are set — a time-only or notes-only answer is
  // a real saved preference, so the collapsed header must never read "none".
  const mowingSummaryParts = [mowingDaysList.join(', '), mowingTimeLabel].filter(Boolean);
  const mowingSummary = mowingSummaryParts.length
    ? mowingSummaryParts.join(' · ')
    : (String(prefs.mowingNotes || '').trim() ? 'Schedule notes added' : 'No mowing schedule listed');
  const hoaSummary = prefs.hoaName || prefs.hoaCompany || 'No HOA details listed';
  const mapsKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
  const staticMapAddress = isSecondaryProperty
    ? (selectedPropertyEntry ? formatPropertyAddress(selectedPropertyEntry) : '')
    : (customer.address?.line1 ? formatAddress(customer.address) : '');
  const staticMapUrl = mapsKey && staticMapAddress
    ? `https://maps.googleapis.com/maps/api/staticmap?center=${encodeURIComponent(staticMapAddress)}&zoom=19&size=640x280&scale=2&maptype=satellite&key=${mapsKey}`
    : '';
  const saveText = saveStatus === 'saving'
    ? 'Saving changes'
    : saveStatus === 'saved'
      ? 'Saved'
      : saveStatus === 'error'
        ? 'Save failed'
        : 'Auto-save on';
  const saveColor = saveStatus === 'error' ? B.red : saveStatus === 'saved' ? B.green : B.glassNavy;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, position: 'relative' }}>
      {isSecondaryProperty && (
        <div
          data-testid="secondary-property-prefs-banner"
          style={{
            padding: '12px 14px',
            borderRadius: 12,
            background: '#FAF6EE',
            border: '1px solid #E5D9C3',
            color: B.glassNavy,
            fontSize: 14,
            lineHeight: 1.45,
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 2 }}>
            {propertyLabel ? `Editing settings for ${propertyLabel}` : 'Editing settings for this property'}
          </div>
          <div style={{ color: muted }}>
            {inheritedFromPrimary
              ? 'Showing settings from your primary home. Any change here saves only to this property.'
              : 'Showing custom settings for this property. Contact preference stays account-wide.'}
          </div>
        </div>
      )}
      {saveStatus && (
        <div style={{
          padding: '12px 14px',
          borderRadius: 8,
          border: `1px solid ${saveStatus === 'error' ? `${B.red}33` : '#E7E2D7'}`,
          background: saveStatus === 'error' ? `${B.red}10` : GLASS_SUBTLE,
          color: saveStatus === 'error' ? B.red : B.green,
          fontSize: 14,
          fontWeight: 700,
        }}>
          {saveStatus === 'saving'
            ? 'Saving property details...'
            : saveStatus === 'error'
              // Named field errors mean the server understood the request and
              // rejected specific values — that is not a connection problem,
              // so don't tell the customer to check their connection. The
              // messages are listed here, not merely "below": an enumerated
              // or numeric control has no inline message slot.
              ? (lastFlushRejections.length
                ? (
                  <>
                    Some details couldn&apos;t be saved:
                    <ul style={{ margin: '6px 0 0', paddingLeft: 20, fontWeight: 400 }}>
                      {lastFlushRejections.map((r) => <li key={r.field}>{r.message}</li>)}
                    </ul>
                  </>
                )
                : 'Could not save. Please check your connection and try again.')
              : 'Property details saved.'}
        </div>
      )}

      <section data-glass="card" style={{ ...card, overflow: 'hidden' }}>
        {staticMapUrl && (
          <div style={{ width: '100%', height: compact ? 140 : 170, overflow: 'hidden', background: subtle }}>
            <img
              src={staticMapUrl}
              alt="Property satellite view"
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              onError={e => { e.currentTarget.style.display = 'none'; }}
            />
          </div>
        )}
        <div style={{ padding: compact ? 20 : 28 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0, flex: '1 1 300px' }}>
              <div data-gt="eyebrow" style={{
                display: 'inline-flex', alignItems: 'center', gap: 8,
                color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
              }}>
                <Icon name="house" size={14} strokeWidth={2} />
                Property Profile
              </div>
              <h1 style={{
                margin: '12px 0 8px',
                color: B.glassNavy,
                fontSize: compact ? 28 : 34,
                lineHeight: 1.1,
                letterSpacing: 0,
              }}>
                My Property
              </h1>
              <div style={{ fontSize: 15, color: B.grayDark, lineHeight: 1.55 }}>
                Access notes, pets, scheduling preferences, irrigation, mowing, and HOA details for your service team.
              </div>
              {fullAddress && <div style={{ marginTop: 4, fontSize: 14, color: muted }}>{fullAddress}</div>}
            </div>
            <div style={{
              minWidth: compact ? '100%' : 210,
              padding: '14px 16px',
              borderRadius: 8,
              background: subtle,
              border: '1px solid #E7E2D7',
              boxSizing: 'border-box',
            }}>
              <div data-glass="chip" style={{ ...sectionTitle, color: saveColor }}><Icon name="checkCircle" size={14} strokeWidth={2} />Status</div>
              <div style={{ marginTop: 3, fontSize: 20, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>
                {saveText}
              </div>
              <div style={{ marginTop: 2, fontSize: 14, color: muted }}>
                {updatedAt || 'Ready for updates'}
              </div>
            </div>
          </div>

          <div style={{
            display: 'grid',
            gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(4, 1fr)',
            gap: 10,
            marginTop: 22,
          }}>
            {[
              { label: 'Turf', value: cleanTurf, sub: 'Lawn profile' },
              { label: 'Treated Lawn', value: sqft(lawnSqFt), sub: 'Service area on file' },
              { label: 'Beds', value: sqft(bedSqFt), sub: 'Ornamental beds' },
              { label: 'Lot', value: sqft(customer.property?.lotSqFt), sub: 'Parcel size' },
            ].map((item) => (
              <div key={item.label} style={{
                border: '1px solid #E7E2D7',
                borderRadius: 8,
                background: subtle,
                padding: 14,
                minHeight: compact ? 0 : 78,
                boxSizing: 'border-box',
              }}>
                <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
                <div style={{
                  marginTop: 6,
                  color: B.glassNavy,
                  fontSize: 16,
                  fontWeight: 700,
                  lineHeight: 1.2,
                  fontFamily: FONTS.ui,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}>{item.value}</div>
                <div style={{ marginTop: 3, color: muted, fontSize: 14 }}>{item.sub}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {(hasLawnCare || (wateringPlanCustomerId && wateringPlanCustomerId !== String(customer.id))) && <WeeklyWateringPlanCard
        customerId={customer.id}
        targetCustomerId={wateringPlanCustomerId}
        onOpenProperty={onOpenWateringProperty}
        pending={wateringPlanRevision !== savedWateringRevision}
        refreshKey={savedWateringRevision}
      />}

      {/* The timer on file for THIS home (step 1 of sprinkler timer connect). Lawn-service customers only; it saves
          through this tab's autosave. Not in IRRIGATION_EDIT_FIELDS: a timer is not a watering input, so the plan does
          not reload. */}
      {hasLawnService && <SprinklerTimerCard
        brand={prefs.irrigationControllerBrand}
        model={prefs.irrigationControllerModel}
        app={prefs.irrigationControllerApp}
        error={fieldErrors.irrigationControllerBrand || fieldErrors.irrigationControllerModel || fieldErrors.irrigationControllerApp}
        onChange={(fields) => {
          if (!SPRINKLER_TIMER_FIELDS.some((field) => field in pendingRef.current)) timerSeenRef.current = [sprinklerTimerKey(prefs)];
          Object.entries(fields).forEach(([field, value]) => updateField(field, value));
        }}
      />}

      {!isSecondaryProperty && <ServicePrefsSection />}

      <PropertySection
        id="access"
        title="Access"
        icon="key"
        summary={accessReady ? 'Technician access details are on file.' : 'Add gate or parking details before the next visit.'}
        aside={<span style={{ fontSize: 14, fontWeight: 700, color: accessReady ? B.glassNavy : muted }}>{accessReady ? 'Ready' : 'Needs details'}</span>}
      >
        <div style={fieldGrid}>
          <PasswordField
            label="Community Gate"
            value={prefs.neighborhoodGateCode}
            onChange={v => updateField('neighborhoodGateCode', v)}
            placeholder="e.g., #1234 or press 5"
          />
          <PasswordField
            label="Property Gate"
            value={prefs.propertyGateCode}
            onChange={v => updateField('propertyGateCode', v)}
            placeholder="e.g., Combination lock: 4821"
          />
          <PasswordField
            label="Garage Code"
            value={prefs.garageCode}
            onChange={v => updateField('garageCode', v)}
            placeholder="e.g., Keypad code: 9876"
          />
          <PasswordField
            label="Lockbox Code"
            value={prefs.lockboxCode}
            onChange={v => updateField('lockboxCode', v)}
            placeholder="e.g., Back door lockbox: 0000"
          />
          {textInput('sideGateAccess', 'e.g., Side gate - lift latch, no code needed', 'Side Gate / Backyard Access')}
        </div>
        <div style={{ marginTop: 16 }}>
          <label style={labelStyle}>Parking Notes</label>
          {textArea('parkingNotes', 'e.g., Park in driveway, HOA enforces no street parking')}
        </div>
        <div style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'flex-start', color: muted, fontSize: 14, lineHeight: 1.45 }}>
          <Icon name="lock" size={15} strokeWidth={2} style={{ marginTop: 1 }} />
          <span>Access codes are only shown to the assigned technician on service day.</span>
        </div>
      </PropertySection>

      <PropertySection id="pets" title="Pets" icon="paw" summary={petSummary}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14, padding: 14, borderRadius: 8, background: subtle, border: '1px solid #E7E2D7', marginBottom: 14 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Pets at this property</div>
            <div style={{ marginTop: 2, fontSize: 14, color: muted }}>Helps technicians plan safe entry and treatment timing.</div>
          </div>
          <NumberStepper value={prefs.petCount} onChange={v => {
            updateField('petCount', v);
            const current = Array.isArray(prefs.petsStructured) ? prefs.petsStructured : [];
            if (v > current.length) {
              const extended = [...current];
              for (let i = current.length; i < v; i++) {
                extended.push({ name: '', type: '', breed: '', indoor: '', temperament: '' });
              }
              updateField('petsStructured', extended);
            } else if (v < current.length) {
              updateField('petsStructured', current.slice(0, v));
            }
          }} max={10} />
        </div>
        {petCount > 0 && (
          <>
            {Array.from({ length: petCount }).map((_, idx) => {
              const pet = (Array.isArray(prefs.petsStructured) ? prefs.petsStructured : [])[idx] || {};
              const updatePet = (key, val) => {
                const arr = Array.isArray(prefs.petsStructured) ? [...prefs.petsStructured] : [];
                while (arr.length <= idx) arr.push({ name: '', type: '', breed: '', indoor: '', temperament: '' });
                arr[idx] = { ...arr[idx], [key]: val };
                updateField('petsStructured', arr);
              };
              return (
                // Glass sub-panel, not a flat white box inside a glass card
                // (owner 2026-09-06: the pet cards were "not glass UI").
                <div key={idx} data-glass="soft" style={{
                  marginBottom: 14,
                  padding: 16,
                  borderRadius: 12,
                  background: subtle,
                  border: '1px solid #E7E2D7',
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                    <GlassTile name="paw" size={32} />
                    <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>Pet {idx + 1}</div>
                  </div>
                  <div style={fieldGrid}>
                    <div>
                      <label style={labelStyle}>Name</label>
                      <input
                        type="text"
                        value={pet.name || ''}
                        onChange={e => updatePet('name', e.target.value)}
                        placeholder="e.g., Max"
                        aria-label={`Pet ${idx + 1} name`}
                        className="waves-focus-ring"
                        style={inputStyle}
                        onFocus={focusBorder}
                        onBlur={blurBorder}
                      />
                    </div>
                    <div>
                      <label style={labelStyle}>Breed</label>
                      <input
                        type="text"
                        value={pet.breed || ''}
                        onChange={e => updatePet('breed', e.target.value)}
                        placeholder="e.g., Golden Retriever"
                        aria-label={`Pet ${idx + 1} breed`}
                        className="waves-focus-ring"
                        style={inputStyle}
                        onFocus={focusBorder}
                        onBlur={blurBorder}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))', gap: 16, marginTop: 16 }}>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <label style={labelStyle}>Type</label>
                      <PetTypePicker value={pet.type} onChange={v => updatePet('type', v)} labelStyle={labelStyle} muted={muted} />
                    </div>
                    <div>
                      <label style={labelStyle}><Icon name="map" size={14} strokeWidth={2} style={{ marginRight: 6 }} />Location</label>
                      <PillSelector value={pet.indoor} onChange={v => updatePet('indoor', v)} options={['Indoor', 'Outdoor', 'Both'].map(t => ({ value: t, label: t }))} />
                    </div>
                    <div>
                      <label style={labelStyle}>Temperament</label>
                      <PillSelector value={pet.temperament} onChange={v => updatePet('temperament', v)} options={['Friendly', 'Cautious', 'Aggressive'].map(t => ({ value: t, label: t }))} />
                    </div>
                  </div>
                </div>
              );
            })}
            <div>
              <label style={labelStyle}>Service Day Plan</label>
              {textArea('petsSecuredPlan', 'e.g., Dogs will be inside. Please text 15 min before so I can secure them.', 2, 'Service day pet plan', petPlan)}
            </div>
          </>
        )}
      </PropertySection>

      <AwayWatchSection
        enabled={awayWatchEnabled}
        prefs={prefs}
        updateField={updateField}
        withdrawPair={withdrawAwayWatchPair}
        error={fieldErrors.awayWatchUntil || fieldErrors.awayWatchFrom}
        styles={{ labelStyle, inputStyle, fieldGrid, muted, focusBorder, blurBorder }}
      />

      <PropertySection title="Scheduling" icon="calendar" summary={scheduleSummary}>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))', gap: 16 }}>
          <div>
            <label style={labelStyle}>Preferred Day</label>
            <PillSelector
              value={prefs.preferredDay}
              onChange={v => updateField('preferredDay', v)}
              options={[
                { value: 'monday', label: 'Mon' }, { value: 'tuesday', label: 'Tue' },
                { value: 'wednesday', label: 'Wed' }, { value: 'thursday', label: 'Thu' },
                { value: 'friday', label: 'Fri' }, { value: 'no_preference', label: 'Any' },
              ]}
            />
          </div>
          <div>
            <label style={labelStyle}>Preferred Time</label>
            <PillSelector
              value={prefs.preferredTime}
              onChange={v => updateField('preferredTime', v)}
              options={[
                { value: 'early_morning', label: '7-9' }, { value: 'morning', label: '9-11' },
                { value: 'midday', label: '11-1' }, { value: 'afternoon', label: '1-4' },
                { value: 'no_preference', label: 'Any' },
              ]}
            />
          </div>
        </div>
      </PropertySection>

      <PropertySection id="irrigation" title="Irrigation" icon="droplet" summary={irrigationSummary}>
        {/* Irrigation is on by default (owner ruling 2026-08-27) — no toggle;
            the fields are always available. The server stamps
            irrigation_system=true on any irrigation write. */}
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Irrigation system</div>
          <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>
            {hasLawnCare
              ? 'Watering volume and timing let your lawn reports compare what the lawn gets to what it needs.'
              : 'Watering volume and timing help us read lawn stress correctly.'}
          </div>
        </div>
        <div style={fieldGrid}>
          {textInput('irrigationControllerLocation', 'e.g., Left side of garage, gray box', 'Controller Location')}
          <div>
            <label style={labelStyle}>Number of Zones</label>
            <NumberStepper value={prefs.irrigationZones} onChange={v => updateField('irrigationZones', v)} max={100} label="Irrigation zones" />
          </div>
          {irrigationMinutesInput()}
          {hasLawnCare && irrigationInchesInput()}
        </div>
        {/* Lawn customers only — the copy references the Weekly Inches
            field, which is gated on hasLawnCare just above. */}
        {hasLawnCare && irrigationSuppressedNote && (
          <div style={{ marginTop: 6, fontSize: 14, color: B.glassNavy, fontWeight: 600, lineHeight: 1.45 }} data-testid="irrigation-suppressed-note">
            {irrigationSuppressedNote}
          </div>
        )}
        {/* While suppressed the note above is the only word on the figure —
            a derived line ("is what we'll use") would contradict it. */}
        {hasLawnCare && derivedIrrigationLine && !irrigationSuppressed && (
          <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }} data-testid="irrigation-derived-line">
            {derivedIrrigationLine}
          </div>
        )}
        {hasLawnCare && (
          <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Enter the estimated total irrigation applied to the lawn each week. Most St. Augustine lawns are evaluated against about 1 inch per week, adjusted for rainfall and site conditions.
          </div>
        )}
        <div style={{ marginTop: 16 }}>
          <label style={labelStyle}>Watering Days</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => {
              // Legacy rows can hold full day names ("Monday") the server
              // now rejects — every edit restates the field in canonical
              // keys via the runtime's EXACT alias map (a prefix rule
              // fabricated days from non-day text), unknowns dropped, so
              // a stale value can never 400 the customer's correction.
              const CANONICAL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
              const days = (Array.isArray(prefs.wateringDays) ? prefs.wateringDays : [])
                .map(d => DAY_ALIASES[String(d || '').trim().toLowerCase()])
                .filter(Boolean);
              const active = days.includes(day);
              return (
                // Same surfaces as PillSelector: gold accent when active, glass chip otherwise.
                <button {...(active ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' })} className="pill-chip" key={day} type="button" aria-pressed={active} onClick={() => {
                  const next = active ? days.filter(d => d !== day) : [...days, day];
                  updateField('wateringDays', CANONICAL_DAYS.filter(d => next.includes(d)));
                }} style={{
                  ...PORTAL_BUTTON_BASE,
                  minWidth: 44,
                  padding: '8px 10px',
                  fontSize: 14,
                  borderRadius: 8,
                  letterSpacing: 0,
                  boxShadow: 'none',
                  background: active ? '#F8FCFE' : '#fff',
                  color: active ? B.glassNavy : muted,
                  border: `1px solid ${active ? B.yellow : '#D8D0C0'}`,
                }}>{day}</button>
              );
            })}
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 220px', gap: 16, marginTop: 16, alignItems: 'end' }}>
          <div>
            <label style={labelStyle}>System Type</label>
            <PillSelector
              multiple
              value={Array.isArray(prefs.irrigationSystemType)
                ? prefs.irrigationSystemType
                : (prefs.irrigationSystemType ? [prefs.irrigationSystemType] : [])}
              // Legacy rows can hold off-vocabulary types ("bubbler") the
              // server now rejects; PillSelector carries prior values
              // through, so every edit drops unknowns — the customer's
              // selection replaces the stale value instead of 400ing.
              onChange={v => updateField('irrigationSystemType', v.map(t => String(t).toLowerCase()).filter(t => ['spray', 'drip', 'rotor'].includes(t)))}
              options={[
                { value: 'spray', label: 'In-ground Spray' },
                { value: 'drip', label: 'Drip' },
                { value: 'rotor', label: 'Rotor' },
              ]}
            />
            <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
              Select all that apply — many properties mix spray, drip, and rotor zones.
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '10px 12px', border: '1px solid #E7E2D7', borderRadius: 8, background: subtle }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Rain sensor</div>
            <ToggleSwitch checked={!!prefs.rainSensor} onChange={() => updateField('rainSensor', !prefs.rainSensor)} label="Rain sensor installed" />
          </div>
        </div>
        <div style={{ marginTop: 16 }}>
          <label style={labelStyle}>Water Source</label>
          <PillSelector
            value={prefs.irrigationWaterSource || null}
            onChange={v => updateField('irrigationWaterSource', prefs.irrigationWaterSource === v ? null : v)}
            options={[
              { value: 'county', label: 'County water' },
              { value: 'reclaimed', label: 'Reclaimed' },
              { value: 'well', label: 'Private well' },
            ]}
          />
          <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Where your sprinklers' water comes from. On county water we can tell you what a skipped run is worth; your water bill says which one you have.
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 1fr', gap: 16, marginTop: 16 }}>
          <div>
            <label style={labelStyle}>Schedule Notes</label>
            {textArea('irrigationScheduleNotes', 'e.g., Runs Mon/Wed/Fri at 4am. Zone 3 seems to run too long.', 3)}
          </div>
          <div>
            <label style={labelStyle}>Known Issues</label>
            {textArea('irrigationIssues', "e.g., Zone 4 doesn't reach the back corner", 3)}
          </div>
        </div>
      </PropertySection>

      <PropertySection title="Mowing" icon="sprout" summary={mowingSummary}>
        <div style={{ marginBottom: 14, fontSize: 14, color: muted, lineHeight: 1.45 }}>
          Mowing right before or right after a lawn treatment can undo it. Tell us when your
          mower or lawn crew typically comes through — your service team sees it with your
          visit details, so treatments can be planned around the cut.
        </div>
        <div>
          <label style={labelStyle}>Typical Mowing Days</label>
          <PillSelector
            multiple
            value={Array.isArray(prefs.mowingDays) ? prefs.mowingDays : []}
            onChange={v => updateField('mowingDays', v)}
            options={MOWING_DAY_ORDER.map(d => ({ value: d, label: d }))}
          />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 1fr', gap: 16, marginTop: 16 }}>
          <div>
            <label style={labelStyle}>Typical Time</label>
            <PillSelector
              value={prefs.mowingTimeOfDay}
              // Tapping the active pill clears it. This field feeds the
              // technician's visit alert, so a stale time must be removable
              // without picking a different wrong one.
              onChange={v => updateField('mowingTimeOfDay', v === prefs.mowingTimeOfDay ? '' : v)}
              options={[
                { value: 'morning', label: 'Morning (7-11)' },
                { value: 'midday', label: 'Midday (11-2)' },
                { value: 'afternoon', label: 'Afternoon (2-6)' },
                { value: 'varies', label: 'Varies' },
              ]}
            />
            <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
              Tap the selected time again to clear it.
            </div>
          </div>
          <div>
            <label style={labelStyle}>Mowing Notes</label>
            {textArea('mowingNotes', 'e.g., Lawn crew comes every other Thursday, usually before lunch.', 2)}
          </div>
        </div>
      </PropertySection>

      <PropertySection title="HOA" icon="building" summary={hoaSummary}>
        <div style={fieldGrid}>
          {textInput('hoaName', 'e.g., Sandpiper Bay HOA', 'HOA Name')}
          {textInput('hoaCompany', 'e.g., FirstService Residential', 'Management Company')}
          {textInput('hoaPhone', 'e.g., (239) 555-0100', 'Contact Phone', 'tel')}
          {textInput('hoaEmail', 'e.g., manager@sandpiperhoa.com', 'Contact Email', 'email')}
          {textInput('hoaLawnHeight', 'e.g., Must be mowed below 4 inches', 'Lawn Height Requirement')}
          {textInput('hoaInspectionPeriod', 'e.g., March and October', 'Inspection Period')}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 1fr', gap: 16, marginTop: 16 }}>
          <div>
            <label style={labelStyle}>HOA Restrictions</label>
            {textArea('hoaRestrictions', 'e.g., No signs in yard, must notify management 24hr before exterior treatment, no parking on street', 3)}
          </div>
          <div>
            <label style={labelStyle}>Treatment Signage</label>
            {textArea('hoaSignageRules', 'e.g., No lawn signs allowed', 3)}
          </div>
        </div>
        <div style={{ marginTop: 16 }}>
          <label style={labelStyle}>Application Timing Restrictions</label>
          {textArea('hoaTimingRestrictions', 'e.g., No spray before 9 AM near pool', 2)}
        </div>
      </PropertySection>

      <PropertySection title="Technician notes" icon="clipboard" summary="Doorbell, access, and special instructions for the service day.">
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '1fr 1fr', gap: 16 }}>
          <div>
            <label style={labelStyle}>Access Notes</label>
            {textArea('accessNotes', "e.g., Please don't ring doorbell - baby sleeping during morning appointments", 3)}
          </div>
          <div>
            <label style={labelStyle}>Anything Else</label>
            {textArea('specialInstructions', 'Anything else your technician should know about your property...', 3)}
          </div>
        </div>
      </PropertySection>
    </div>
  );
}

// =========================================================================
// KNOWLEDGE BASE TAB — SWFL-specific pest & lawn content
// =========================================================================
// The sub-line under "Services YTD": the Celsius count with the window the stats route says it counted (celsiusWindow). Only
// 'rolling365' (the last 365 days) adds "in the last 12 months"; an older response without the field, or 'calendar_year', reads as before.
export const weedTreatmentsLine = (stats) => {
  if (stats?.celsiusApplicationsThisYear == null) return null;
  const count = stats.celsiusApplicationsThisYear;
  const noun = Number(count) === 1 ? 'weed treatment' : 'weed treatments';
  return `${count} ${noun}${stats.celsiusWindow === 'rolling365' ? ' in the last 12 months' : ''}`;
};

// The Celsius tip follows the program: the stats route's celsiusMaxPerYear (2 under the v13 lawn
// program, 3 before it), never a number written here.
const buildArticles = ({ celsiusMaxPerYear = null } = {}) => [
  {
    id: 1, icon: 'bug', category: 'Pests',
    title: 'Why Ghost Ants Love Your Kitchen',
    summary: 'Ghost ants are one of the most common indoor pests in Southwest Florida. They\'re attracted to moisture and sweet foods, and their tiny size (1.3mm) lets them slip through the smallest cracks.',
    tips: ['Keep counters wiped down — even small crumbs attract them', 'Fix any dripping faucets or pipes', 'Don\'t leave pet food out overnight', 'Our quarterly treatment creates a barrier they can\'t cross'],
  },
  {
    id: 2, icon: 'leaf', category: 'Lawn Care',
    title: 'Large Patch Fungus in St. Augustine',
    summary: 'Large patch (Rhizoctonia solani) is the #1 disease in St. Augustine lawns in Florida. It shows up as circular brown patches, usually in fall/spring when soil temps are 60-75°F.',
    tips: ['Don\'t water in the evening — morning irrigation only', 'Reduce nitrogen fertilizer during active infection', 'Improve air circulation by trimming overhanging branches', 'We treat with Headway G or Azoxystrobin for proven control'],
  },
  {
    id: 3, icon: 'bug', category: 'Pests',
    title: 'Mosquito Season in SWFL',
    summary: 'In Southwest Florida, mosquito season runs nearly year-round but peaks June through October. Standing water after rain is their #1 breeding ground.',
    tips: ['Empty saucers, bird baths, and any standing water weekly', 'Keep gutters clear and draining properly', 'Our barrier treatments last 21-30 days per application', 'Recurring mosquito barrier plans can be added to any WaveGuard membership'],
  },
  {
    id: 4, icon: 'palm', category: 'Lawn Care',
    title: 'Dollar Weed: What It Tells You',
    summary: 'Dollar weed (Hydrocotyle) is actually an indicator plant — it thrives in overwatered areas. If you see it spreading, your irrigation is probably too aggressive.',
    tips: ['Water only when the grass shows folded blades, a blue-gray tint, or footprints that stay pressed in — never on a timer alone', 'Keep each run at ½ to ¾ inch and drop a watering day instead of shortening the runs', celsiusCapTip(celsiusMaxPerYear), 'Proper irrigation is the real long-term fix'],
  },
  {
    id: 5, icon: 'bug', category: 'Pests',
    title: 'Spiders Around Your Lanai',
    summary: 'Most spiders in SWFL (banana spiders, orb weavers, wolf spiders) are harmless and actually helpful — they eat other pests. But nobody wants webs all over their lanai.',
    tips: ['Our cobweb sweep is included in every quarterly visit', 'Reducing outdoor lighting at night reduces spider food (bugs)', 'Seal gaps around doors and windows', 'Dangerous species (brown recluse, black widow) are rare but we monitor'],
  },
  {
    id: 6, icon: 'sprout', category: 'Lawn Care',
    title: 'Chinch Bugs: The Silent Lawn Killer',
    summary: 'Southern chinch bugs cause more damage to St. Augustine lawns in Florida than any other insect. They suck plant juices and inject a toxin that kills the grass.',
    tips: ['Damage looks like drought stress — yellowing then browning at edges', 'Peak season is July-September in the hottest, sunniest spots', 'Thatch buildup over 0.5" increases risk — ask us about dethatching', 'We rotate insecticide modes of action to prevent resistance'],
  },
];

// The Learn articles with the figures the server owns. Nothing renders the article list today (the old
// module-level ARTICLES constant was never used, so its Celsius tip could only ever have shown a bare
// default); this is the one entry point to render it from: it reads the Celsius yearly limit from the
// stats response (/services/stats/summary celsiusMaxPerYear), so the tip says 2 under the v13 lawn
// program and 3 before it, and names no number until the stats arrive.
function useLearnArticles() {
  const [celsiusMaxPerYear, setCelsiusMaxPerYear] = useState(null);
  useEffect(() => {
    let live = true;
    api.getServiceStats().then((d) => { if (live) setCelsiusMaxPerYear(d?.celsiusMaxPerYear ?? null); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return useMemo(() => buildArticles({ celsiusMaxPerYear }), [celsiusMaxPerYear]);
}

// Local Conditions slot on the Learn tab: GET /api/feed/yard serves the
// yard-month card (with {available:false} fallback to WeatherPestWidget). While the gate answer is pending the widget is already mounted
// (its reads start at once) but held on its own loading panel, so gate-off
// pays no extra round trip and gate-on never flashes the old widget.
function LocalConditionsSlot({ customer, nextService, onOpenPhotoId, scope = null }) {
  const yard = useYardMonth();
  // A card the server resolved to another house than this tab shows (the
  // selected house retired, a stale claim) is withheld: re-read the property
  // list and show the customer-level widget until the label follows.
  const scopeStale = !!(scope && yard.status === 'on' && yard.data?.propertyScope
    && scopeEchoMismatch(yard.data.propertyScope, scope.currentEntry || null, !!scope.savedScope, scope.selectedPropertyId || null));
  useEffect(() => {
    if (scopeStale && scope?.onSavedScopeUnavailable) scope.onSavedScopeUnavailable();
  }, [scopeStale, scope?.onSavedScopeUnavailable]);
  // Capacitor shell: target=_blank strands the SPA (F-017), so the app opens
  // the report in the same in-app overlay the Services tab uses.
  const { preview, openPagePreview, closePreview } = useReportPreview(
    (err) => showCustomerAlert(err?.message || 'Could not open this report. Please try again.')
  );
  const onOpenReport = isNativeApp()
    ? (url) => openPagePreview({ id: 'yard-last-lawn-visit', title: 'Lawn service report' }, url)
    : null;
  if (yard.status === 'on' && !scopeStale) return <>
    <YardMonthCard yard={yard.data} onOpenPhotoId={onOpenPhotoId} onOpenReport={onOpenReport} externalLinks={!isNativeApp()} />
    {preview && <DocumentPreviewOverlay key="report-preview"
      preview={preview} onClose={closePreview}
      onError={(err) => showCustomerAlert(err?.message || 'Could not save this report. Please try again.')} />}
  </>;
  return <WeatherPestWidget customer={customer} nextService={nextService} hold={yard.status === 'loading'} />;
}

function WeatherPestWidget({ customer, nextService, hold = false }) {
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  // Fungus / chinch are lawn advisories — pest-only customers
  // see mosquito pressure only (owner ruling 2026-08-28: lawn surfaces are
  // gated on real lawn-care evidence, same predicate as the health card).
  const lawnHealth = useLawnHealth(customer?.id);
  const hasLawnCare = !lawnHealth.loading && lawnHealth.hasLawnCare === true;
  const [weather, setWeather] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api.getWeather()
      .then(d => { setWeather(d); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';

  if (hold || loading || lawnHealth.loading) return (
    <PortalStatePanel
      icon="cloud"
      eyebrow="Local Conditions"
      title="Loading local conditions"
      message="Checking weather and seasonal pest pressure for your area."
    />
  );

  if (!weather) return null;

  // The server names the place the data is actually for (the customer's own
  // forecast city, or its fallback) — never label it with a different city.
  const localizedLocation = weather.location ? `${weather.location.replace(/,\s*FL$/, '')} Weather` : 'Local Weather';

  // Build action items per pest pressure indicator
  const getActionItem = (type, level) => {
    if (level === 'LOW') return null;
    const nextDate = nextService?.date ? parseDate(nextService.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : null;
    const actions = {
      mosquito: {
        HIGH: `Empty standing water, clear gutters.${nextDate ? ` Your next barrier: ${nextDate}.` : ''}`,
        MODERATE: `Reduce standing water sources. Treat birdbaths weekly.`,
      },
      fungus: {
        HIGH: `Avoid evening irrigation. Water before 10 AM only.`,
        MODERATE: `Avoid evening irrigation. Ensure good air circulation around turf.`,
      },
      chinch: {
        HIGH: `Watch for yellowing edges in sunny spots. Water stressed areas.`,
        MODERATE: `Monitor sunny turf edges for early yellowing.`,
      },
    };
    return actions[type]?.[level] || null;
  };

  const pressure = weather.pestPressure || {};
  const pressureItems = [
    { label: 'Mosquito Pressure', icon: 'bug', type: 'mosquito', level: pressure.mosquito?.level || 'LOW', color: pressure.mosquito?.color || B.green },
    ...(hasLawnCare ? [
      { label: 'Fungus Risk', icon: 'leaf', type: 'fungus', level: pressure.fungus?.level || 'LOW', color: pressure.fungus?.color || B.green },
      { label: 'Chinch Bug Risk', icon: 'bug', type: 'chinch', level: pressure.chinch?.level || 'LOW', color: pressure.chinch?.color || B.green },
    ] : []),
  ];
  const updatedAt = weather.updatedAt ? new Date(weather.updatedAt) : null;
  const updatedText = updatedAt && !isNaN(updatedAt)
    ? updatedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : null;

  return (
    <section data-glass="card" style={{ ...card, padding: 20 }}>
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 18,
        alignItems: 'flex-start',
        flexWrap: 'wrap',
      }}>
        <div style={{ minWidth: 0, flex: '1 1 260px' }}>
          <div style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 10px',
            borderRadius: 8,
            background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`,
            color: B.glassNavy,
            fontSize: 14,
            fontWeight: 700,
          }}>
            <Icon name="sun" size={14} strokeWidth={2} />
            Local Conditions
          </div>
          <div style={{ marginTop: 10, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
            {localizedLocation}
          </div>
          <div style={{ marginTop: 3, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            {weather.forecast || 'Current local weather'}{updatedText ? ` - updated ${updatedText}` : ''}
          </div>
        </div>
        {/* Phones: the temp tile spans the row (it used to wrap into a
            half-width, right-aligned box under the heading — 08-28). */}
        <div style={{
          padding: '12px 14px',
          borderRadius: 8,
          background: subtle,
          border: '1px solid #E7E2D7',
          boxSizing: 'border-box',
          ...(compact
            ? { flex: '1 1 100%', display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }
            : { minWidth: 152, textAlign: 'right' }),
        }}>
          <div style={{ fontSize: 40, lineHeight: 1, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>
            {weather.temp}°
          </div>
          <div style={{ marginTop: compact ? 0 : 4, fontSize: 14, color: muted, textAlign: 'right' }}>
            {weather.isDaytime === false ? 'Tonight' : `Tonight ${weather.nightTemp}°`} · {weather.humidity}% humidity
          </div>
        </div>
      </div>

      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        gap: 10,
        marginTop: 16,
      }}>
        {pressureItems.map(p => {
          const action = getActionItem(p.type, p.level);
          return (
            <div key={p.label} style={{
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              background: subtle,
              padding: 12,
              // Equal-height tiles only matter in the multi-column grid;
              // stacked on a phone the fixed height was dead space.
              minHeight: compact ? 0 : 112,
              boxSizing: 'border-box',
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                  <Icon name={p.icon} size={15} strokeWidth={2} /> {p.label}
                </span>
                <span style={{
                  fontSize: 14, fontWeight: 700, letterSpacing: 0,
                  padding: '3px 7px', borderRadius: 8,
                  background: `${p.color}33`, color: p.color,
                }}>{p.level}</span>
              </div>
              <div style={{ height: 5, borderRadius: 999, background: '#E2E8F0' }}>
                <div style={{
                  height: '100%', borderRadius: 999, background: p.color,
                  width: p.level === 'HIGH' ? '100%' : p.level === 'MODERATE' ? '60%' : '25%',
                  transition: 'width 1s ease-out',
                }} />
              </div>
              {action && (
                <div style={{ fontSize: 14, color: muted, marginTop: 8, lineHeight: 1.45 }}>
                  {action}
                </div>
              )}
            </div>
          );
        })}
      </div>

    </section>
  );
}

function FeedSection({ title, icon, fetchFn, emptyMsg }) {
  const [posts, setPosts] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchFn()
      .then(d => { setPosts(d.posts || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  if (loading) return (
    <div style={{ padding: 20, textAlign: 'center', color: PORTAL_SHELL.muted, fontSize: 14 }}>Loading {title.toLowerCase()}...</div>
  );
  if (!posts.length) return null;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 20 }}>{icon}</span>
        <div style={{ fontSize: 15, fontWeight: 700, color: B.navy }}>{title}</div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {posts.map((p, i) => {
          const pubDate = p.pubDate ? new Date(p.pubDate) : null;
          return (
            <a key={i} href={p.link} target="_blank" rel="noopener noreferrer" style={{
              background: B.white, borderRadius: 12, padding: '14px 16px',
              border: `1px solid ${B.grayLight}`, textDecoration: 'none',
              transition: 'border-color 0.2s',
            }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: B.navy, lineHeight: 1.4 }}>{p.title}</div>
              {p.description && (
                <div style={{ fontSize: 14, color: B.grayDark, marginTop: 4, lineHeight: 1.5 }}>
                  {p.description}{p.description.length >= 200 ? '...' : ''}
                </div>
              )}
              <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 6 }}>
                {pubDate && !isNaN(pubDate) ? pubDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : ''}
                {p.category ? ` · ${p.category}` : ''}
              </div>
            </a>
          );
        })}
      </div>
    </div>
  );
}

function ContentCard({ post, large, compact }) {
  const pubDate = post.pubDate ? new Date(post.pubDate) : null;
  const sourceMeta = {
    blog: { color: B.wavesBlue, label: 'Waves', icon: 'waves' },
    newsletter: { color: B.wavesBlue, label: 'Newsletter', icon: 'newspaper' },
    ifas: { color: B.glassNavy, label: 'UF/IFAS', icon: 'leaf' },
    local: { color: PORTAL_SHELL.muted, label: 'Local', icon: 'map' },
  };
  const meta = sourceMeta[post.source] || { color: PORTAL_SHELL.muted, label: post.sourceName || 'Article', icon: 'document' };
  const srcColor = meta.color;
  const sourceLabel = post.sourceName || meta.label;

  // Defense in depth — server already filters, but never trust a URL
  // coming off an external RSS feed. Only http(s) links are rendered, and
  // images used in CSS backgrounds must not contain url(...) breakouts.
  const safeHref = (() => {
    try {
      const u = new URL(post.link, window.location.origin);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : null;
    } catch { return null; }
  })();
  const safeImg = (() => {
    if (!post.image) return null;
    try {
      const u = new URL(post.image, window.location.origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const s = u.toString();
      return /[\s"'<>\\)]/.test(s) ? null : s;
    } catch { return null; }
  })();

  if (!safeHref) return null;

  return (
    <a href={safeHref} target="_blank" rel="noopener noreferrer" style={{
      background: B.white,
      borderRadius: 8,
      overflow: 'hidden',
      border: '1px solid #E7E2D7',
      textDecoration: 'none',
      display: 'flex',
      flexDirection: large ? 'column' : 'row',
      minHeight: large ? 0 : 104,
      boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    }}>
      {safeImg && large && (
        <div style={{
          height: compact ? 130 : 170,
          background: `url("${safeImg}") center/cover no-repeat`,
          borderBottom: '1px solid #E7E2D7',
        }} />
      )}
      {!safeImg && large && (
        <div style={{
          height: compact ? 92 : 124,
          background: '#F8FCFE',
          borderBottom: '1px solid #E7E2D7',
          color: B.glassNavy,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}>
          <Icon name={meta.icon} size={30} strokeWidth={1.8} />
        </div>
      )}
      <div style={{
        padding: large ? 16 : 14,
        display: 'flex',
        gap: 12,
        flex: 1,
        minWidth: 0,
      }}>
        {safeImg && !large && (
          <div style={{
            width: 64,
            height: 64,
            borderRadius: 8,
            flexShrink: 0,
            background: `url("${safeImg}") center/cover no-repeat, ${B.blueSurface}`,
          }} />
        )}
        {!safeImg && !large && (
          <span style={{
            width: 40,
            height: 40,
            borderRadius: 8,
            background: '#F8FCFE',
            color: B.glassNavy,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}>
            <Icon name={meta.icon} size={18} strokeWidth={2} />
          </span>
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 7, flexWrap: 'wrap' }}>
            <span style={{
              fontSize: 14,
              fontWeight: 700,
              padding: '4px 7px',
              borderRadius: 8,
              background: `${srcColor}18`,
              color: srcColor,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}>
              <Icon name={meta.icon} size={12} strokeWidth={2} />
              {sourceLabel}
            </span>
            {pubDate && !isNaN(pubDate) && (
              <span style={{ fontSize: 14, color: '#475569' }}>
                {pubDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
              </span>
            )}
          </div>
          <div style={{
            fontSize: large ? 17 : 14,
            fontWeight: 700,
            color: B.glassNavy,
            lineHeight: 1.35,
            overflow: 'hidden',
            display: '-webkit-box',
            WebkitLineClamp: large ? 2 : 3,
            WebkitBoxOrient: 'vertical',
          }}>{post.title}</div>
          {post.description && (large || !safeImg) && (
            <div style={{
              fontSize: 14,
              color: '#475569',
              marginTop: 7,
              lineHeight: 1.45,
              overflow: 'hidden',
              display: '-webkit-box',
              WebkitLineClamp: large ? 3 : 2,
              WebkitBoxOrient: 'vertical',
            }}>{post.description}</div>
          )}
          <div style={{ marginTop: 10, fontSize: 14, color: B.glassNavy, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            Read article
          </div>
        </div>
      </div>
    </a>
  );
}

function LearnTab({ customer, onOpenPhotoId = null, scope = null }) {
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  const [alerts, setAlerts] = useState([]);
  const [blogPosts, setBlogPosts] = useState([]);
  const [newsletterPosts, setNewsletterPosts] = useState([]);
  const [expertPosts, setExpertPosts] = useState([]);
  const [localNews, setLocalNews] = useState([]);
  const [faq, setFaq] = useState([]);
  const [monthlyTip, setMonthlyTip] = useState(null);
  const [expandedFaq, setExpandedFaq] = useState(null);
  const [faqSearch, setFaqSearch] = useState('');
  const [showAllPosts, setShowAllPosts] = useState(false);
  const [nextService, setNextService] = useState(null);

  useEffect(() => {
    api.getAlerts().then(d => setAlerts(d.alerts || [])).catch(() => {});
    api.getBlogPosts(24).then(d => setBlogPosts(d.posts || [])).catch(() => {});
    api.getNewsletterPosts().then(d => setNewsletterPosts(d.posts || [])).catch(() => {});
    api.getExpertPosts().then(d => setExpertPosts(d.posts || [])).catch(() => {});
    api.getLocalNews().then(d => setLocalNews(d.posts || [])).catch(() => {});
    api.getFaq().then(d => setFaq(d.categories || [])).catch(() => {});
    api.getMonthlyTip().then(setMonthlyTip).catch(() => {});
    api.getNextService().then(d => setNextService(d.next || null)).catch(() => {});
  }, []);

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
    letterSpacing: 0,
  };
  const alertColors = { urgent: B.red, seasonal: B.wavesBlue, info: B.wavesBlue };
  const blogLimit = compact ? 3 : 4;
  const sortedBlogPosts = [...blogPosts]
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
  const sortedNewsletterPosts = [...newsletterPosts]
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
  const visibleBlogPosts = showAllPosts ? sortedBlogPosts : sortedBlogPosts.slice(0, blogLimit);
  const hasMoreBlogPosts = sortedBlogPosts.length > blogLimit;
  const allWavesPosts = [...sortedBlogPosts, ...sortedNewsletterPosts]
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
  const allContent = [...allWavesPosts, ...expertPosts, ...localNews]
    .sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
  const latestContent = allContent[0];
  const totalFaqQuestions = faq.reduce((sum, cat) => sum + (cat.questions?.length || 0), 0);

  const activeTierName = resolveActiveTierName(customer);
  const tierName = activeTierName || 'No Plan';
  // The member's own plan services, from the server (usePlanServices): never
  // the first N catalog services for an N-service tier. No name while the
  // read loads or after it fails: the sentence below stays out.
  const planServices = usePlanServices(customer?.cancelled !== true && !!activeTierName);
  const customerServiceNames = (planServices || [])
    .map(s => s.name.replace(/ Program| Barrier Treatment/g, '').replace('Quarterly ', ''));
  // The count is the number of services the sentence names. No count while
  // the list is not known: never the tier's size as a guess.
  const numServices = customerServiceNames.length;

  const filteredFaq = faqSearch.trim()
    ? faq.map(cat => ({
        ...cat,
        questions: cat.questions.filter(q =>
          `${q.q} ${q.a}`.toLowerCase().includes(faqSearch.toLowerCase())
        ),
      })).filter(cat => cat.questions.length > 0)
    : faq;

  const personalizeFaqAnswer = (answer) => {
    if (!answer || !activeTierName) return answer;
    return answer
      .replace(/your (plan|membership|tier)/gi, `your WaveGuard ${tierName}`)
      .replace(/unlimited callbacks/gi, `unlimited callbacks (included with WaveGuard ${tierName})`)
      .replace(/callback guarantee/gi, `callback guarantee (${tierName} benefit)`);
  };

  const faqIconFor = (category = '') => {
    const text = category.toLowerCase();
    if (text.includes('lawn') || text.includes('turf') || text.includes('grass')) return 'sprout';
    if (text.includes('billing') || text.includes('payment')) return 'card';
    if (text.includes('termite')) return 'shield';
    if (text.includes('schedule') || text.includes('service')) return 'calendar';
    if (text.includes('mosquito') || text.includes('pest')) return 'bug';
    return 'bulb';
  };

  // Feed cards carry the pill → title → one sentence header like every
  // other portal card (owner 08-28); the bare "N items" line is gone.
  const FEED_HEADS = {
    'Waves Newsletter': ['Latest issues', 'What we sent customers this month.'],
    'From the Experts': ['Expert references', 'University and industry guidance we trust.'],
    'Local Suncoast News': ['Local updates', 'What is happening around the Suncoast.'],
  };
  const renderFeedSection = (title, icon, posts, emptyText) => (
    <section data-glass="card" style={{ ...card, padding: 20, minWidth: 0 }}>
      <div style={{ marginBottom: 14 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="newspaper" size={14} strokeWidth={2} />{title}</div>
        <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>{FEED_HEADS[title]?.[0] || 'Latest'}</div>
        <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>{FEED_HEADS[title]?.[1] || `${posts.length} item${posts.length === 1 ? '' : 's'}.`}</div>
      </div>
      {posts.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {posts.slice(0, 4).map((p, i) => (
            <ContentCard key={`${title}-${i}`} post={p} compact={compact} />
          ))}
        </div>
      ) : (
        <PortalInlineState
          icon={icon}
          title="Nothing new yet"
          message={emptyText}
        />
      )}
    </section>
  );

  const latestDate = latestContent?.pubDate ? new Date(latestContent.pubDate) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0, flex: '1 1 320px' }}>
            <div data-gt="eyebrow" style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
            }}>
              <Icon name="bulb" size={14} strokeWidth={2} />
              Learning Center
            </div>
            <h1 style={{
              margin: '12px 0 8px',
              color: B.glassNavy,
              fontSize: compact ? 28 : 34,
              lineHeight: 1.1,
              letterSpacing: 0,
            }}>
              Learn
            </h1>
            <div style={{ fontSize: 15, color: B.grayDark, lineHeight: 1.55 }}>
              {activeTierName
                ? 'Seasonal pest and lawn guidance for Southwest Florida, plus answers tied to your WaveGuard plan.'
                : 'Seasonal pest and lawn guidance for Southwest Florida, plus service and prevention resources.'}
            </div>
          </div>
          <div style={{
            minWidth: compact ? '100%' : 220,
            padding: '14px 16px',
            borderRadius: 8,
            background: subtle,
            border: '1px solid #E7E2D7',
            boxSizing: 'border-box',
          }}>
            <div data-glass="chip" style={sectionTitle}><Icon name="shield" size={14} strokeWidth={2} />Your Plan</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
              {activeTierName ? `WaveGuard ${tierName}` : 'No active WaveGuard plan'}
            </div>
            {(!activeTierName || numServices > 0) && (
              <div style={{ marginTop: 4, fontSize: 14, color: muted }}>
                {activeTierName
                  ? `${numServices} included service${numServices === 1 ? '' : 's'} in your guidance.`
                  : 'Plan-specific guidance appears after activation.'}
              </div>
            )}
          </div>
        </div>

        <div style={{
          display: 'grid',
          gridTemplateColumns: compact ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))',
          gap: 10,
          marginTop: 22,
        }}>
          {[
            // "Recent Posts", not "Blog Posts": the value is the feed's
            // most-recent slice (capped at 24 by /feed/blog), NOT the size of
            // the blog library — the old label undersold a 150+ post archive.
            { label: 'Recent Posts', value: sortedBlogPosts.length, sub: 'wavespestcontrol.com' },
            { label: 'Expert Articles', value: expertPosts.length, sub: 'UF/IFAS and references' },
            { label: 'FAQ Answers', value: totalFaqQuestions, sub: 'Service and lawn topics' },
            {
              label: 'Latest',
              value: latestDate && !isNaN(latestDate) ? latestDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'None',
              // Latest pools Waves posts + UF/IFAS + LOCAL NEWS — name the
              // source so a Tampa Bay Times headline sitting beside the
              // wavespestcontrol.com tile can't read as a Waves post.
              sub: latestContent
                ? [latestContent.sourceName, latestContent.title].filter(Boolean).join(' · ')
                : 'No articles loaded yet',
            },
          ].map(item => (
            <div key={item.label} style={{
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              background: subtle,
              padding: 14,
              minHeight: compact ? 0 : 78,
              minWidth: 0,
              boxSizing: 'border-box',
            }}>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
              <div style={{
                marginTop: 6,
                color: B.glassNavy,
                fontSize: typeof item.value === 'number' ? 20 : 16,
                fontWeight: 700,
                lineHeight: 1.2,
                fontFamily: FONTS.ui,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}>{item.value}</div>
              <div style={{ marginTop: 3, color: muted, fontSize: 14, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {item.sub}
              </div>
            </div>
          ))}
        </div>
      </section>

      <LocalConditionsSlot customer={customer} nextService={nextService} onOpenPhotoId={onOpenPhotoId} scope={scope} />

      {alerts.length > 0 && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
            <div>
              <div data-glass="chip" style={sectionTitle}><Icon name="megaphone" size={14} strokeWidth={2} />SWFL Alerts</div>
              <div style={{ marginTop: 2, fontSize: 14, color: muted }}>Local pest and lawn notices.</div>
            </div>
          </div>
          <div style={{
            display: 'grid',
            gridAutoFlow: compact ? 'column' : 'row',
            gridAutoColumns: compact ? 'minmax(260px, 82%)' : undefined,
            gridTemplateColumns: compact ? undefined : 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: 10,
            overflowX: compact ? 'auto' : 'visible',
            WebkitOverflowScrolling: 'touch',
            paddingBottom: compact ? 2 : 0,
          }}>
            {alerts.map((a, i) => (
              <div key={i} style={{
                background: subtle,
                borderRadius: 8,
                padding: 14,
                border: '1px solid #E7E2D7',
                borderLeft: `4px solid ${alertColors[a.type] || B.wavesBlue}`,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
                  <Icon name={a.type === 'urgent' ? 'warning' : a.type === 'seasonal' ? 'sun' : 'bell'} size={16} strokeWidth={2} style={{ color: alertColors[a.type] || B.wavesBlue }} />
                  <span style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{a.title}</span>
                </div>
                <div style={{ fontSize: 14, color: muted, lineHeight: 1.45 }}>{a.desc}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {monthlyTip && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div data-glass="chip" style={sectionTitle}><Icon name="bulb" size={14} strokeWidth={2} />{monthlyTip.month} Homeowner Tip</div>
              <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy, lineHeight: 1.25 }}>
                {monthlyTip.title}
              </div>
              <div style={{ marginTop: 7, fontSize: 14, color: B.grayDark, lineHeight: 1.6 }}>
                {monthlyTip.tip}
              </div>
              {customerServiceNames.length > 0 && (
                <div style={{
                  marginTop: 12,
                  padding: 12,
                  borderRadius: 8,
                  background: subtle,
                  border: '1px solid #E7E2D7',
                  fontSize: 14,
                  color: muted,
                  lineHeight: 1.45,
                }}>
                  Your {tierName} plan includes {customerServiceNames.join(', ')}.
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: compact ? '1 1 100%' : '1 1 auto', minWidth: 0 }}>
            <div>
              <div data-glass="chip" style={sectionTitle}><Icon name="newspaper" size={14} strokeWidth={2} />Waves Pest Control Blog</div>
              <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Latest articles</div>
              <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Seasonal tips and how-tos from the Waves team.</div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {hasMoreBlogPosts && (
              <button data-glass-accent="" type="button" onClick={() => setShowAllPosts(v => !v)} style={secondaryButton}>
                {showAllPosts ? 'Show less' : `View all (${sortedBlogPosts.length})`}
              </button>
            )}
          </div>
        </div>

        {visibleBlogPosts.length > 0 ? (
          <div style={{
            display: 'grid',
            gridTemplateColumns: compact || visibleBlogPosts.length < 2 ? '1fr' : 'minmax(0, 1.15fr) minmax(280px, 0.85fr)',
            gap: 10,
          }}>
            <ContentCard post={visibleBlogPosts[0]} large compact={compact} />
            {visibleBlogPosts.length > 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {visibleBlogPosts.slice(1).map((p, i) => (
                  <ContentCard key={`waves-blog-${i}`} post={p} compact={compact} />
                ))}
              </div>
            )}
          </div>
        ) : (
          <PortalInlineState
            icon="waves"
            title="No blog articles loaded"
            message="Latest Waves Pest Control blog articles from wavespestcontrol.com will appear here."
          />
        )}

        {/* Newsletter signup lives only on the newsletter pages
            (owner 2026-07-09). */}
      </section>

      {renderFeedSection('Waves Newsletter', 'newspaper', sortedNewsletterPosts, 'Waves newsletter issues will appear here.')}

      <div style={{
        display: 'grid',
        gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))',
        gap: 16,
      }}>
        {renderFeedSection('From the Experts', 'leaf', expertPosts, 'Expert pest and lawn references will appear here.')}
        {renderFeedSection('Local Suncoast News', 'map', localNews, 'Local Suncoast updates will appear here.')}
      </div>

      {(filteredFaq.length > 0 || faqSearch.trim()) && (
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: compact ? '1 1 100%' : '1 1 auto', minWidth: 0 }}>
              <div>
                <div data-glass="chip" style={sectionTitle}><Icon name="message" size={14} strokeWidth={2} />Pest & Lawn FAQ</div>
                <div style={{ marginTop: 2, fontSize: 14, color: muted }}>{totalFaqQuestions} answer{totalFaqQuestions === 1 ? '' : 's'} available</div>
              </div>
            </div>
            <a data-glass-accent="" href="sms:+19412975749" style={{
              ...secondaryButton,
              textDecoration: 'none',
              display: 'inline-flex',
              gap: 7,
              alignItems: 'center',
            }}>
              <Icon name="message" size={14} strokeWidth={2} /> Text Us
            </a>
          </div>

          <div style={{ position: 'relative', marginBottom: 12 }}>
            <span style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: muted, pointerEvents: 'none' }}>
              <Icon name="search" size={16} strokeWidth={2} />
            </span>
            <input
              type="text"
              value={faqSearch}
              onChange={e => setFaqSearch(e.target.value)}
              placeholder="Search questions..."
              aria-label="Search pest and lawn questions"
              className="waves-focus-ring"
              style={{
                width: '100%',
                padding: '10px 14px 10px 38px',
                borderRadius: 8,
                border: '1px solid #D8D0C0',
                fontSize: 14,
                fontFamily: FONTS.body,
                color: B.glassNavy,
                boxSizing: 'border-box',
              }}
              onFocus={e => e.target.style.borderColor = B.yellow}
              onBlur={e => e.target.style.borderColor = '#D8D0C0'}
            />
          </div>

          {filteredFaq.length === 0 && faqSearch.trim() && (
            <PortalInlineState
              icon="search"
              title="No matching answers"
              message={`No results for "${faqSearch}". Try different keywords or text us below.`}
            />
          )}

          {filteredFaq.map(cat => (
            <div key={cat.category} style={{ marginBottom: 14 }}>
              <div data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginLeft: 0, marginBottom: 8 }}>
                <Icon name={faqIconFor(cat.category)} size={15} strokeWidth={2} />
                {cat.category}
              </div>
              {cat.questions.map((q, qi) => {
                const faqId = `${cat.category}-${qi}`;
                const isOpen = expandedFaq === faqId;
                return (
                  <div key={qi} style={{
                    background: 'transparent',
                    borderRadius: 8,
                    marginBottom: 8,
                    overflow: 'hidden',
                  }}>
                    <button
                      type="button"
                      onClick={() => setExpandedFaq(isOpen ? null : faqId)}
                      aria-expanded={isOpen}
                      data-glass="soft"
                      style={{
                        width: '100%',
                        padding: '13px 14px',
                        cursor: 'pointer',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 12,
                        border: `1px solid ${isOpen ? '#A7DDF8' : '#E7E2D7'}`,
                        borderRadius: 8,
                        background: isOpen ? subtle : 'rgba(255,255,255,0.64)',
                        textAlign: 'left',
                        fontFamily: FONTS.body,
                        position: 'relative',
                      }}
                    >
                      <span style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy, flex: 1 }}>{q.q}</span>
                      <Icon name="chevronDown" size={18} strokeWidth={2} style={{ color: muted, transform: isOpen ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.2s ease' }} />
                    </button>
                    {isOpen && (
                      <div style={{ padding: '0 14px 14px', borderTop: '1px solid #E7E2D7' }}>
                        <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.65, marginTop: 10 }}>
                          {personalizeFaqAnswer(q.a)}
                        </div>
                        {/* Callback-coverage banner removed 2026-07-22: it promised
                            unconditional unlimited callbacks while Plan coverage says
                            callbacks run 30 days from service — the service-specific
                            coverage copy on the Plan tab is the single source now. */}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

// =========================================================================
// SERVICE CATALOG — pricing & details for My Plan
// =========================================================================
// The pest card's cadence line. My Plan used to render the first of the pest
// frequencies for every customer, so a plan on every two months or monthly
// read "Quarterly (4x)". The plan's own cadence is in its catalog name
// ("Bi-Monthly Pest Control Service"); a name that states none keeps the first.
export function pestCadenceLine(planName, frequencies) {
  const name = String(planName || '').toLowerCase();
  if (/bi-?monthly|every (two|2) months/.test(name)) return frequencies[1];
  if (/monthly|every month/.test(name)) return frequencies[2];
  return frequencies[0];
}

const SERVICE_CATALOG = [
  {
    id: 'pest_control', name: 'Pest Control', icon: 'bug',
    // The three general pest cadences, in this order: pestCadenceLine picks
    // the customer's own from the plan's catalog name.
    frequencies: ['Quarterly (4x)', 'Bi-Monthly (6x)', 'Monthly (12x)'],
    basePrice: 55, description: 'Interior + exterior treatment, granular perimeter band, bait station check, cobweb sweep on all eaves',
  },
  {
    id: 'lawn_care', name: 'Lawn Care', icon: 'sprout',
    // My Plan renders frequencies[0] as the cadence line and SERVICE_CATALOG
    // has no link to the customer's enrolled program — same as mosquito
    // below. Customers enrolled before a cadence retired (4x 2026-08-04, 6x
    // bi-monthly 2026-09-24) keep their plan, so naming any one cadence
    // misstates someone's; variant-neutral until the panel reads the
    // matched service's real cadence.
    frequencies: ['Recurring lawn program'],
    basePrice: 84, description: 'Fertilization, weed control, fungicide treatments, thatch monitoring, soil testing when a lawn is not responding (any other soil test is an added fee)',
  },
  {
    id: 'mosquito', name: 'Mosquito Control', icon: 'bug',
    // My Plan renders frequencies[0] as the cadence line for whichever mosquito
    // service it matched, and SERVICE_CATALOG carries no link to the customer's
    // enrolled program — so naming either cadence here states the wrong one for
    // the other program's customers. Variant-neutral until the panel can read
    // the matched service's real cadence. Was 'Monthly (Apr–Oct)', 7 visits,
    // which matches neither program.
    frequencies: ['Seasonal or monthly program'],
    // basePrice has NO renderer on main — the per-service dollar figures were
    // removed 2026-07-11 (owner: they were fabricated static-catalog math, see
    // the comments at :4742 and :9026). Kept in sync with the rate card floor
    // (SMALL lot, 12-visit = $60/visit) so a future re-wire can't resurrect the
    // old $45, which the engine can never produce.
    basePrice: 60, description: 'Perimeter barrier spray, standing water treatment, foliage and shrub line application',
  },
  {
    id: 'tree_shrub', name: 'Tree & Shrub', icon: 'palm',
    // My Plan renders frequencies[0] as the cadence line and SERVICE_CATALOG
    // has no link to the customer's enrolled program — same as lawn/mosquito
    // above. Customers enrolled before a cadence retired (4x/quarterly,
    // owner directive 2026-09-24) keep their plan, so naming any one
    // cadence misstates someone's; variant-neutral until the panel reads
    // the matched service's real cadence.
    frequencies: ['Recurring tree & shrub program'],
    basePrice: 50, description: 'Deep root feeding, insect & disease treatment, seasonal shrub and ornamental care',
  },
  {
    id: 'termite', name: 'Termite Bait Monitoring', icon: 'shield',
    // Yearly and quarterly plans are both live, and the catalog cannot tell which one a customer is on.
    frequencies: ['Station checks on your plan’s schedule'],
    basePrice: 35, description: 'Bait station installation and monitoring. Coverage follows your signed termite agreement',
  },
  // Rodent bait is billed separately and excluded from WaveGuard plan
  // coverage (PLAN_NON_QUALIFIER_RE mirrors the server classifier), so this
  // entry exists for the My Plan added-service row and ?service= deep-links
  // only. Tier slices (max 4) and entitlement padding never reach it.
  // Cadence matches the scheduled program ('Quarterly Rodent Bait Station
  // Service', 4 applications/year — estimate-converter), not the monthly
  // billing rate.
  {
    id: 'rodent_bait', name: 'Rodent Bait Station', icon: 'shield',
    frequencies: ['Quarterly (4x)'],
    basePrice: 49, description: 'Exterior bait station inspection, bait replenishment and rotation, exclusion check around entry points',
  },
];

const TIER_ORDER = ['Bronze', 'Silver', 'Gold', 'Platinum'];
const TIER_SERVICES = { Bronze: 1, Silver: 2, Gold: 3, Platinum: 4 };
const TIER_DISCOUNTS = { Bronze: 0, Silver: 0.10, Gold: 0.15, Platinum: 0.20 };

// Tier values that explicitly mean "not a WaveGuard member" (mirrors the server
// NON_MEMBERSHIP_TIER_KEYS in services/waveguard-existing-services.js).
const NON_MEMBERSHIP_TIER_KEYS = new Set(['none', 'onetime', 'na', 'no', 'notset', 'commercial']);
function membershipTierKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// Shared WaveGuard membership check (mirrors server isMembershipCustomerRow). A
// customer is an active member if they carry a recognized tier; an explicit
// non-member sentinel (One-Time/none/na/...) is NOT a member even with a positive
// monthly rate; otherwise legacy/active members whose tier was never backfilled fall
// back to a positive monthly rate. Genuine non-members resolve to null so the portal
// does not fabricate a Bronze plan. Bronze is the conservative floor until the
// alignment script backfills the real tier.
function resolveActiveTierName(customer = {}) {
  const tierKey = membershipTierKey(customer?.tier);
  if (tierKey && NON_MEMBERSHIP_TIER_KEYS.has(tierKey)) return null;
  if (customer && customer.tier && TIER_SERVICES[customer.tier]) return customer.tier;
  const rate = Number(customer?.monthlyRate ?? customer?.monthly_rate ?? 0);
  if (Number.isFinite(rate) && rate > 0) return 'Bronze';
  return null;
}

const TIER_SERVICE_NAMES = {
  Bronze: ['Pest Control'],
  Silver: ['Pest Control', 'Lawn Care'],
  Gold: ['Pest Control', 'Lawn Care', 'Mosquito Control'],
  Platinum: ['Pest Control', 'Lawn Care', 'Mosquito Control', 'Tree & Shrub'],
};

// Coverage details for each included service
const SERVICE_COVERAGE = {
  pest_control: { summary: 'Unlimited callbacks within 30 days. Interior re-treatment included.', details: ['Interior + exterior perimeter treatment', 'Granular bait band around foundation', 'Bait station monitoring', 'Cobweb sweep on all eaves', 'Free callback if pests return within 30 days'] },
  lawn_care: { summary: 'Fertilization, weed control, fungicide. Callbacks for breakthrough weeds.', details: ['Custom fertilization for your turf type', 'Pre-emergent and post-emergent weed control', 'Fungicide treatments as needed', 'Thatch monitoring, plus soil testing when a lawn is not responding (any other soil test is an added fee)', 'Callback for breakthrough weeds between visits'] },
  mosquito: { summary: 'Barrier treatments for seasonal or year-round plans. Re-spray within 14 days of heavy rain.', details: ['Perimeter barrier spray on foliage and shaded areas', 'Standing water treatment with larvicide', 'Foliage and shrub line application', 'Free re-spray within 14 days of heavy rain', 'Event spray available on request'] },
  tree_shrub: { summary: 'Deep root feeding, insect & disease treatment, and ornamental care.', details: ['Deep root fertilization', 'Insect and disease treatment', 'Ornamental shrub and tree care', 'Seasonal monitoring and reporting'] },
  termite: { summary: 'Bait station installation and monitoring. Coverage follows your signed termite agreement.', details: ['Bait station installation around perimeter', 'Station checks on your plan’s schedule', 'Coverage follows your signed termite agreement', 'Annual re-certification report'] },
  rodent_bait: { summary: 'Exterior bait stations inspected and replenished on every visit.', details: ['Exterior rodent bait station inspection', 'Bait replenishment and rotation', 'Exclusion check around entry points'] },
};

// Service schedule months for calendar view. getScheduledMonthsForService
// UNIONS this static cadence guess with the customer's real (completed +
// upcoming) events, so it renders even before a series is fully seeded.
//
// tree_shrub has NO entry (codex P1 pre-push, 2026-09-24): SERVICE_CATALOG
// has no link to which cadence a given customer is actually on (same gap
// the neutral "Recurring tree & shrub program" cadence label above already
// documents), and the four-month Feb/May/Aug/Nov pattern this used to fall
// back to was the RETIRED 4x/quarterly Light cadence — every newly sold 6x
// Standard or 9x Enhanced customer would see four fabricated planned visits
// that never happen. Omitting the key (getScheduledMonthsForService's own
// `|| []` fallback) shows only the customer's real scheduled/completed
// months instead of a wrong guess.
// lawn_care also has NO entry: 4x/year lawn plans are retired (9x and 12x
// plans are active), so falling back to [0, 2, 5, 8] fabricated a 4-visit
// calendar whenever a lawn customer's schedule had not loaded or seeded yet.
// termite has NO entry either: new plans are checked once a year, older ones quarterly.
const SERVICE_SCHEDULE_MONTHS = {
  pest_control: [0, 3, 6, 9],        // Jan, Apr, Jul, Oct (quarterly)
  mosquito: [1, 2, 3, 4, 5, 6, 7, 8, 9], // Feb-Oct (seasonal 9-visit program)
};

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The pricing card's primary action: today's "Request This", or "See my price and book" when the
// server offers a first plan (GATE_PORTAL_PLAN_START). One button, so both look and behave alike.
function PricingActionButton({ onClick, busy, disabled = false, label, busyLabel, compact, primaryButton }) {
  return (
    <button type="button" onClick={onClick} disabled={busy || disabled} data-glass-accent="" data-glass-size="primary" style={{
      ...primaryButton,
      width: compact ? '100%' : 'fit-content',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      opacity: busy || disabled ? 0.65 : 1,
      cursor: busy ? 'wait' : (disabled ? 'not-allowed' : 'pointer'),
    }}>
      <Icon name="plus" size={15} strokeWidth={2} />
      {busy ? busyLabel : label}
    </button>
  );
}

// Plan-start refusals that file today's request: the server could not price or book the option
// online. Any other coded refusal shows the server's own message and files nothing; one is
// delivery_in_flight, a quote staff are sending this customer right now (codex pre-push P1).
const PLAN_START_REQUEST_CODES = ['pricing_unavailable', 'not_eligible', 'offer_changed'];

function WavesAiPricingPanel({ compact, card, sectionTitle, primaryButton, secondaryButton, onExploreTiers }) {
  const [prompt, setPrompt] = useState("I'm interested in adding lawn care");
  const [result, setResult] = useState(null);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [requested, setRequested] = useState(false);
  const [startingPlan, setStartingPlan] = useState(false);
  const [planStartUrl, setPlanStartUrl] = useState('');
  const planStartTimer = useRef(null);
  // The tap's session check for the estimate on screen (codex pre-push P0): the hand-off, on the
  // timer or on "Open it now", opens the estimate only while that session is active and drops it
  // otherwise. "Open it now" is a button, so the page never holds the estimate link itself.
  const planStartSession = useRef(null);
  // A start the server is still minting, whatever option is on screen now. The mint archives
  // the account's other live plan-start quote, so a second start before the first settles could
  // archive the quote the browser then opens: starts run one at a time (codex pre-push P1).
  const [minting, setMinting] = useState(false);
  // Bumped whenever the answer or the option changes, and when the card goes away: a start still
  // in flight for the old one is dropped, never opened, and a request that lands for the old one
  // never marks the new one as sent (codex pre-push P1s).
  const planStartSeq = useRef(0);
  const dropPendingPlanStart = () => {
    planStartSeq.current += 1;
    clearTimeout(planStartTimer.current);
    planStartSession.current = null;
    setPlanStartUrl('');
    setStartingPlan(false);
  };
  const openPlanStart = (url) => {
    if (planStartSession.current?.()) window.location.assign(url);
    else dropPendingPlanStart();
  };
  // Bumped on every pricing query and when the card goes away: only the latest
  // answer may set the result, the option, the error or the loading state, so
  // an older answer never turns booking on (codex pre-push P1).
  const pricingSeq = useRef(0);
  useEffect(() => () => {
    planStartSeq.current += 1;
    pricingSeq.current += 1;
    clearTimeout(planStartTimer.current);
  }, []);
  useEffect(dropPendingPlanStart, [selectedId]);

  const money = (n, digits = 2) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const options = result?.options || [];
  const selected = options.find((option) => option.id === selectedId) || options[0] || null;
  // GATE_PORTAL_PLAN_START: a customer with no recurring plan books through a real estimate instead of
  // filing a request. The server hint lists the options it can book; the start-plan route decides.
  const canStartPlan = Boolean(selected) && (result.planStart?.optionIds || []).includes(selected.id);

  const runPricing = async (nextPrompt = prompt) => {
    const cleanPrompt = String(nextPrompt || '').trim();
    pricingSeq.current += 1;
    const seq = pricingSeq.current;
    setPrompt(cleanPrompt);
    setLoading(true);
    setError('');
    setRequested(false);
    dropPendingPlanStart();
    try {
      const data = await api.queryCustomerPricing(cleanPrompt);
      if (seq !== pricingSeq.current) return;
      setResult(data);
      setSelectedId(data?.options?.[0]?.id || '');
    } catch (err) {
      if (seq !== pricingSeq.current) return;
      setError(err.message || 'Pricing unavailable.');
    } finally {
      if (seq === pricingSeq.current) setLoading(false);
    }
  };

  // Off while a new answer loads, as the start is: the option on screen is the old answer's, and
  // the request would capture the new answer's sequence, so it could mark the new answer as sent
  // (codex pre-push P1).
  const submitRequest = async () => {
    if (requesting || loading) return;
    const seq = planStartSeq.current;
    setRequesting(true);
    try {
      const subject = selected?.requestSubject || 'Service pricing review requested';
      const description = selected?.requestDescription || `Customer asked WAVES AI: "${prompt}". ${result?.message || ''}`;
      await api.createRequest?.({ category: 'add_service', subject, description, flow: 'pricing_assistant' });
      if (seq === planStartSeq.current) setRequested(true);
    } catch (err) {
      showCustomerAlert(whenOffline(`Couldn't send request: ${err.message || 'please try again or call us at (941) 297-5749.'}`));
    } finally {
      setRequesting(false);
    }
  };

  // Sure refusals made no quote: a 4xx the mint coded (priced by hand, the price changed, a quote on
  // its way), and the 404 the route answers before the mint while plan start is off. No answer, a
  // server or gateway error, or any other 4xx with no code (a proxy timeout, a 409 whose body did
  // not parse, which may be delivery_in_flight) may hide a quote the server already made, or one on
  // its way (codex pre-push P1s).
  const startRefused = (err) => Number.isInteger(err?.status) && err.status >= 400 && err.status < 500
    && (Boolean(err.code) || err.status === 404);

  // Opens the priced estimate (pick a time, save a card there). A pricing or eligibility refusal,
  // or the 404 the route answers before the mint while plan start is off, falls back to today's
  // request, so the customer never hits a dead end. A failure with no sure answer files nothing and asks for a new
  // tap, which hands back the quote the first call may have made: one tap never makes both a quote
  // and a request. The card never repeats a start on its own, because a late repeat would replace
  // a quote another tab made since and free its slot hold (codex pre-push P1). Off while a new
  // answer loads (the option on screen is the old answer's) and while an earlier start still mints
  // (codex pre-push P1s).
  //
  // Everything stays with the tap's own session (codex pre-push P0/P1): the API client answers a
  // request whose session changed while it waited, so a late reply could hand this account's
  // estimate link, or file its request, under another account. The check is the API client's own
  // (sameRequestSession); a requestSuperseded cancel means it already failed. It reads the stored
  // credential too: a login or logout in another tab rewrites waves_token before this tab's storage
  // handler updates api.token (codex pre-push P0). It compares the contact claim too, as useAuth does
  // (tokenContactKey): the API client's check reads none, and it lets a same-customer token of any
  // session stand in for a token from before durable sessions, so a contact signing in on the
  // holder's row would pass it (codex pre-push P0).
  const startPlan = async () => {
    if (minting || startingPlan || requesting || loading || !selected) return;
    const seq = planStartSeq.current;
    const tapToken = api.token;
    const tapSession = tokenSessionIdentity(tapToken);
    const tapContact = tokenContactKey(tapToken);
    const tapSessionActive = () => [api.token, localStorage.getItem('waves_token')]
      .every((token) => token === tapToken
        || (sameRequestSession(tapSession, tokenSessionIdentity(token)) && tokenContactKey(token) === tapContact));
    // Another tab already changed the account, and this tab has not heard of it yet: the start would
    // mint under the old token and could replace that account's quote and free its slot hold (codex
    // pre-push P1). Send nothing; the storage handler brings this tab up to date.
    if (!tapSessionActive()) return;
    setMinting(true);
    setStartingPlan(true);
    const { serviceKey, id: optionId, monthly, perVisit, dueAtStart, oneTime, setupFee } = selected;
    let out = null;
    let refusal = null;
    try {
      out = await api.startPlan({ serviceKey, optionId, shown: { monthly, perVisit, dueAtStart, oneTime, setupFee } });
    } catch (err) {
      if (startRefused(err)) refusal = err;
    } finally {
      setMinting(false);
    }
    if (seq !== planStartSeq.current) return; // another option or a new answer took over
    if (!tapSessionActive()) {
      setStartingPlan(false); // another session is active now: this reply is not its own
      return;
    }
    if (out?.url) {
      // Same hand-off as the cancelled-plan restart: a beat on screen, plus a button if navigation is blocked.
      planStartSession.current = tapSessionActive;
      setPlanStartUrl(out.url);
      planStartTimer.current = setTimeout(() => openPlanStart(out.url), 1500);
      return;
    }
    setStartingPlan(false);
    if (refusal && (!refusal.code || PLAN_START_REQUEST_CODES.includes(refusal.code))) {
      await submitRequest();
      return;
    }
    showCustomerAlert(refusal ? refusal.message : 'We could not confirm your estimate. Please tap again in a moment, or call us at (941) 297-5749.');
  };

  const promptChips = [
    { icon: 'sprout', label: 'Lawn care', prompt: "I'm interested in adding lawn care" },
    { icon: 'bug', label: 'Mosquito', prompt: "I'm interested in adding mosquito service" },
    { icon: 'tree', label: 'Tree & shrub', prompt: "I'm interested in adding tree and shrub care" },
    { icon: 'shield', label: 'Termite', prompt: "I'm interested in termite bait monitoring" },
  ];

  return (
    <section data-glass="card" style={{ ...card, padding: 20 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="sparkles" size={14} strokeWidth={2} />WAVES AI</div>
          <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 20, fontWeight: 700 }}>Property-aware pricing</div>
          <div style={{ marginTop: 4, color: '#475569', fontSize: 14, lineHeight: 1.5 }}>
            Pricing is calculated from this property profile and your current Waves services.
          </div>
        </div>
        {result?.currentServices?.length ? (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {result.currentServices.slice(0, 4).map((service) => (
              <span key={service} style={{
                padding: '5px 8px',
                borderRadius: 8,
                border: '1px solid #CFE7F5',
                background: '#F8FCFE',
                color: B.glassNavy,
                fontSize: 14,
                fontWeight: 700,
              }}>
                {service}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          runPricing();
        }}
        style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'minmax(0, 1fr) auto', gap: 10, marginTop: 16 }}
      >
        <div style={{ position: 'relative' }}>
          <Icon name="sparkles" size={16} strokeWidth={2} style={{ position: 'absolute', left: 12, top: 13, color: B.wavesBlue }} />
          <input
            id="portal-waves-ai-pricing"
            name="wavesAiPricing"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="I'm interested in adding lawn care"
            className="waves-focus-ring"
            style={{
              width: '100%',
              minHeight: 44,
              borderRadius: 8,
              border: '1px solid #D8D0C0',
              padding: '10px 12px 10px 38px',
              fontSize: 14,
              color: B.glassNavy,
              fontFamily: FONTS.body,
              boxSizing: 'border-box',
            }}
          />
        </div>
        <button type="submit" disabled={loading} data-glass-accent="" data-glass-size="primary" style={{
          ...primaryButton,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          opacity: loading ? 0.65 : 1,
          cursor: loading ? 'wait' : 'pointer',
        }}>
          {loading ? 'Pricing...' : 'Get Pricing'}
        </button>
      </form>

      {/* Quick prompts as an even grid, then the tier explorer as one
          full-width secondary action — the old header-right button + loose
          chip row read as clutter on a phone (owner 08-28). */}
      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(4, 1fr)', gap: 8, marginTop: 10 }}>
        {promptChips.map((chip) => (
          <button
            key={chip.label}
            type="button"
            onClick={() => runPricing(chip.prompt)}
            style={{ ...secondaryButton, padding: '8px 10px', fontSize: 14, minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
          >
            <Icon name={chip.icon} size={14} strokeWidth={1.8} />
            {chip.label}
          </button>
        ))}
      </div>
      {onExploreTiers && (
        <button
          type="button"
          onClick={onExploreTiers}
          data-glass-accent=""
          style={{ ...secondaryButton, width: '100%', marginTop: 10, minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, position: 'relative' }}
        >
          Explore WaveGuard tiers
        </button>
      )}

      {error && (
        <div style={{ marginTop: 14 }}>
          <PortalInlineState icon="warning" tone="danger" title="Pricing unavailable" message={error} />
        </div>
      )}

      {result && !error && (
        <div style={{ marginTop: 16, display: 'grid', gap: 12 }}>
          <div style={{
            border: `1px solid ${result.ok ? '#BFDBFE' : '#FED7AA'}`,
            borderRadius: 8,
            background: result.ok ? '#F8FBFF' : '#FFF7ED',
            padding: 12,
            color: B.grayDark,
            fontSize: 14,
            lineHeight: 1.5,
          }}>
            <strong style={{ color: B.glassNavy }}>{result.ok ? 'WAVES AI:' : 'Review needed:'}</strong> {result.message}
            {result.property?.homeSqFt || result.property?.lotSqFt ? (
              <div style={{ marginTop: 6, color: '#475569', fontSize: 14 }}>
                Property basis: {[
                  result.property.homeSqFt ? `${Number(result.property.homeSqFt).toLocaleString()} sq ft home` : null,
                  result.property.lotSqFt ? `${Number(result.property.lotSqFt).toLocaleString()} sq ft lot` : null,
                  result.property.lawnSqFt ? `${Number(result.property.lawnSqFt).toLocaleString()} sq ft turf` : null,
                ].filter(Boolean).join(' - ')}
              </div>
            ) : null}
          </div>

          {options.length > 0 && (
            <>
              <label style={{ display: 'grid', gap: 6 }}>
                <span style={{ fontSize: 14, color: '#475569', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>Pricing option</span>
                <select
                  value={selected?.id || ''}
                  onChange={(e) => {
                    setSelectedId(e.target.value);
                    setRequested(false);
                  }}
                  style={{
                    width: '100%',
                    minHeight: 42,
                    borderRadius: 8,
                    border: '1px solid #D8D0C0',
                    background: '#fff',
                    color: B.glassNavy,
                    padding: '9px 12px',
                    fontSize: 14,
                    fontFamily: FONTS.body,
                  }}
                >
                  {options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}{option.perVisit ? ` - ${money(option.perVisit)}/application` : option.serviceKey === 'waveguard_tier' ? '' : option.monthly ? ' - priced per application' : ` - ${money(option.oneTime || option.dueAtStart)}`}
                    </option>
                  ))}
                </select>
              </label>

              {selected && (
                <div style={{
                  border: '1px solid #E7E2D7',
                  borderRadius: 8,
                  background: '#fff',
                  padding: 14,
                  display: 'grid',
                  gap: 12,
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontSize: 16, color: B.glassNavy, fontWeight: 700 }}>{selected.label}</div>
                      <div style={{ marginTop: 3, color: '#475569', fontSize: 14 }}>{selected.cadence}</div>
                    </div>
                    <div style={{ textAlign: compact ? 'left' : 'right' }}>
                      <div style={{ fontSize: 24, color: B.glassNavy, fontWeight: 700, lineHeight: 1 }}>
                        {selected.perVisit ? `${money(selected.perVisit)}/application` : selected.serviceKey === 'waveguard_tier' ? 'Member per-visit pricing' : selected.monthly ? 'Priced per application' : money(selected.oneTime || selected.dueAtStart)}
                      </div>
                      <div style={{ marginTop: 4, color: '#475569', fontSize: 14 }}>
                        {selected.confidence ? `${selected.confidence} confidence` : 'pricing estimate'}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                    {[
                      // No combined plan-monthly tiles (owner 2026-07-11): the
                      // option's own price leads above; only setup / one-time
                      // / tier facts tile here.
                      selected.dueAtStart ? { label: 'Setup', value: money(selected.dueAtStart) } : null,
                      // A bookable first plan shows the WaveGuard setup fee its estimate charges (codex pre-push
                      // P1). Only with the plan-start button: the request flow keeps today's tiles.
                      canStartPlan && selected.setupFee ? { label: 'WaveGuard setup', value: money(selected.setupFee) } : null,
                      selected.oneTime ? { label: 'One-time', value: money(selected.oneTime) } : null,
                      selected.waveguardTier ? { label: 'Tier', value: selected.waveguardTier } : null,
                    ].filter(Boolean).slice(0, 3).map((item) => (
                      <div key={item.label} style={{ padding: 10, borderRadius: 8, background: GLASS_SUBTLE, border: '1px solid rgba(255,255,255,0.65)' }}>
                        <div style={{ color: '#475569', fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>{item.label}</div>
                        <div style={{ marginTop: 4, color: B.glassNavy, fontSize: 15, fontWeight: 700 }}>{item.value}</div>
                      </div>
                    ))}
                  </div>

                  {selected.notes?.length ? (
                    <div style={{ color: B.orange, fontSize: 14, lineHeight: 1.45 }}>
                      {selected.notes[0]}
                    </div>
                  ) : null}

                  {requested ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: B.glassNavy, fontSize: 14, fontWeight: 700 }}>
                      <Icon name="check" size={15} strokeWidth={2} /> Request sent
                    </span>
                  ) : planStartUrl ? (
                    <span style={{ color: B.glassNavy, fontSize: 14, fontWeight: 700 }}>
                      Opening your estimate... <button type="button" onClick={() => openPlanStart(planStartUrl)} style={{ color: B.wavesBlue, background: 'none', border: 0, padding: 0, font: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>Open it now</button>
                    </span>
                  ) : canStartPlan ? (
                    <div style={{ display: 'grid', gap: 6 }}>
                      <PricingActionButton onClick={startPlan} busy={requesting || startingPlan} disabled={loading || minting} label="See my price and book" busyLabel="Opening..." compact={compact} primaryButton={primaryButton} />
                      <div style={{ color: '#475569', fontSize: 14, lineHeight: 1.45 }}>
                        Your estimate shows the full price and open times. Pick a time to book.
                      </div>
                    </div>
                  ) : (
                    <PricingActionButton onClick={submitRequest} busy={requesting} disabled={loading} label="Request This" busyLabel="Sending..." compact={compact} primaryButton={primaryButton} />
                  )}
                </div>
              )}
            </>
          )}

          {options.length === 0 && result && (
            <button data-glass-accent="" type="button" onClick={submitRequest} disabled={requesting || requested || loading} style={{
              ...secondaryButton,
              width: compact ? '100%' : 'fit-content',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
            }}>
              <Icon name={requested ? 'check' : 'message'} size={15} strokeWidth={2} />
              {requested ? 'Review request sent' : 'Request Manual Review'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function WaveGuardTierExplorerModal({ currentTierName, compact, primaryButton, secondaryButton, onClose }) {
  // Rendered only while open — lock the page behind the modal.
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onClose);
  const narrowGrid = useIsMobile(900);
  const currentTier = TIER_ORDER.includes(currentTierName) ? currentTierName : 'Bronze';
  const currentIdx = Math.max(0, TIER_ORDER.indexOf(currentTier));
  const nextTier = TIER_ORDER[Math.min(TIER_ORDER.length - 1, currentIdx + 1)] || currentTier;
  const [selectedTier, setSelectedTier] = useState(nextTier);
  const [result, setResult] = useState(null);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [requested, setRequested] = useState(false);

  const money = (n, digits = 2) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const targetIdx = Math.max(0, TIER_ORDER.indexOf(selectedTier));
  const canPriceTier = targetIdx > currentIdx;
  const targetServices = TIER_SERVICE_NAMES[selectedTier] || [];
  const currentServices = TIER_SERVICE_NAMES[currentTier] || [];
  const addedServices = SERVICE_CATALOG
    .slice(TIER_SERVICES[currentTier] || 1, TIER_SERVICES[selectedTier] || 1)
    .map(s => s.name.replace(/ Program| Barrier Treatment/g, '').replace('Quarterly ', ''));
  const options = result?.options || [];
  const selected = options.find(option => option.id === selectedId) || options[0] || null;

  const formatList = (items) => {
    if (items.length <= 1) return items[0] || '';
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
  };

  const promptForTier = () => {
    const added = formatList(addedServices.map(name => name.toLowerCase()));
    return added
      ? `I'm interested in upgrading to WaveGuard ${selectedTier} by adding ${added}`
      : `I want to review WaveGuard ${selectedTier} pricing`;
  };

  const runPricing = async () => {
    if (!canPriceTier || loading) return;
    setLoading(true);
    setError('');
    setRequested(false);
    try {
      const data = await api.queryCustomerPricing(promptForTier(), selectedTier);
      setResult(data);
      setSelectedId(data?.options?.[0]?.id || '');
    } catch (err) {
      setError(err.message || 'Tier pricing unavailable.');
    } finally {
      setLoading(false);
    }
  };

  const submitRequest = async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      const category = canPriceTier ? 'upgrade' : 'other';
      const subject = `WaveGuard plan ${canPriceTier ? 'upgrade' : 'review'}: ${currentTier} to ${selectedTier}`;
      const details = selected?.requestDescription || 'Manual account review requested from the portal tier explorer.';
      const description = `Current tier: WaveGuard ${currentTier}. Requested tier: WaveGuard ${selectedTier}. ${details}`.slice(0, 500);
      await api.createRequest?.({ category, subject, description, flow: 'tier_explorer' });
      setRequested(true);
    } catch (err) {
      showCustomerAlert(whenOffline(`Couldn't send request: ${err.message || 'please try again or call us at (941) 297-5749.'}`));
    } finally {
      setRequesting(false);
    }
  };

  return (
    <div
      data-glass-scrim=""
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 180,
        background: 'rgba(15,23,42,0.48)',
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        display: 'flex',
        alignItems: compact ? 'flex-end' : 'center',
        justifyContent: 'center',
        padding: compact ? 0 : 20,
      }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Explore WaveGuard tiers" data-glass="modal" style={{
        position: 'relative',
        width: '100%',
        maxWidth: 860,
        maxHeight: compact ? `calc(100${DVH} - 10px)` : `calc(100${DVH} - 40px)`,
        overflowY: 'auto',
        background: PORTAL_SHELL.page,
        border: `1px solid ${PORTAL_SHELL.border}`,
        borderRadius: compact ? '8px 8px 0 0' : 8,
        boxShadow: PORTAL_SHELL.shadow,
        padding: compact
          ? 'calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))'
          : '20px calc(20px + env(safe-area-inset-right, 0px)) 20px calc(20px + env(safe-area-inset-left, 0px))',
        boxSizing: 'border-box',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
              WaveGuard tiers
            </div>
            <div style={{ marginTop: 5, color: B.glassNavy, fontSize: compact ? 22 : 26, fontWeight: 700, lineHeight: 1.15 }}>
              Explore plan upgrades
            </div>
            <div style={{ marginTop: 5, color: B.grayDark, fontSize: 14, lineHeight: 1.5 }}>
              Select a tier, then WAVES AI prices it from this property's profile and current services.
            </div>
          </div>
          <ShellCloseButton onClick={onClose} label="Close tier explorer" />
        </div>

        <section data-glass="soft" style={{
          marginTop: 16,
          border: `1px solid ${PORTAL_SHELL.border}`,
          borderRadius: 8,
          background: PORTAL_SHELL.surface,
          padding: 14,
          position: 'relative',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div>
              <div style={{ color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>Current plan</div>
              <div style={{ marginTop: 4, color: B.glassNavy, fontSize: 18, fontWeight: 700 }}>WaveGuard {currentTier}</div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: compact ? 'flex-start' : 'flex-end' }}>
              {currentServices.map(service => (
                <span key={service} style={{
                  padding: '5px 8px',
                  borderRadius: 8,
                  border: '1px solid #CFE7F5',
                  background: '#F8FCFE',
                  color: B.glassNavy,
                  fontSize: 14,
                  fontWeight: 700,
                }}>{service.replace(/ Program| Barrier Treatment/g, '')}</span>
              ))}
            </div>
          </div>
        </section>

        <div style={{
          display: 'grid',
          gridTemplateColumns: compact ? '1fr' : 'repeat(4, minmax(0, 1fr))',
          gap: 10,
          marginTop: 12,
        }}>
          {TIER_ORDER.map(tierName => {
            const isCurrent = tierName === currentTier;
            const isSelected = tierName === selectedTier;
            const disc = TIER_DISCOUNTS[tierName] || 0;
            return (
              <button
                key={tierName}
                type="button"
                onClick={() => {
                  setSelectedTier(tierName);
                  setResult(null);
                  setSelectedId('');
                  setError('');
                  setRequested(false);
                }}
                aria-pressed={isSelected}
                style={{
                  textAlign: 'left',
                  border: `1px solid ${isSelected ? B.yellow : PORTAL_SHELL.border}`,
                  borderRadius: 8,
                  background: isSelected ? '#F8FCFE' : PORTAL_SHELL.surface,
                  padding: 13,
                  cursor: 'pointer',
                  fontFamily: FONTS.body,
                  minHeight: 142,
                }}
              >
                <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: narrowGrid ? 'wrap' : 'nowrap' }}>
                  <span style={{ fontSize: 16, color: B.glassNavy, fontWeight: 700 }}>WaveGuard {tierName}</span>
                  {isCurrent && <span style={{ color: B.glassNavy, fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>Current</span>}
                </span>
                <span style={{ display: 'block', marginTop: 6, color: disc > 0 ? B.glassNavy : PORTAL_SHELL.muted, fontSize: 14, fontWeight: 700 }}>
                  {disc > 0 ? `${Math.round(disc * 100)}% bundle discount` : 'Base plan'}
                </span>
                <span style={{ display: 'grid', gap: 5, marginTop: 10 }}>
                  {(TIER_SERVICE_NAMES[tierName] || []).map(service => (
                    <span key={service} style={{ display: 'flex', gap: 6, color: B.grayDark, fontSize: 14, lineHeight: 1.35 }}>
                      <Icon name="check" size={13} strokeWidth={2} style={{ color: B.glassNavy, marginTop: 1 }} />
                      <span>{service.replace(/ Program| Barrier Treatment/g, '')}</span>
                    </span>
                  ))}
                </span>
              </button>
            );
          })}
        </div>

        <section data-glass="soft" style={{
          marginTop: 12,
          border: `1px solid ${PORTAL_SHELL.border}`,
          borderRadius: 8,
          background: PORTAL_SHELL.surface,
          padding: 14,
          position: 'relative',
          display: 'grid',
          gap: 12,
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <div>
              <div style={{ color: B.glassNavy, fontSize: 16, fontWeight: 700 }}>Selected: WaveGuard {selectedTier}</div>
              <div style={{ marginTop: 3, color: PORTAL_SHELL.muted, fontSize: 14 }}>
                {canPriceTier
                  ? `Adds ${formatList(addedServices)}.`
                  : selectedTier === currentTier
                    ? 'This is your current tier.'
                    : 'Lower-tier changes need a manual account review.'}
              </div>
            </div>
            {canPriceTier ? (
              <button type="button" onClick={runPricing} disabled={loading} data-glass-accent="" data-glass-size="primary" style={{
                ...primaryButton,
                fontSize: 16,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                opacity: loading ? 0.65 : 1,
                cursor: loading ? 'wait' : 'pointer',
              }}>
                <Icon name="brain" size={15} strokeWidth={2} />
                {loading ? 'Pricing...' : 'Check My Price'}
              </button>
            ) : (
              <button data-glass-accent="" type="button" onClick={submitRequest} disabled={requesting || requested} style={{
                ...secondaryButton,
                minHeight: 44,
                fontSize: 16,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
              }}>
                <Icon name={requested ? 'check' : 'message'} size={15} strokeWidth={2} />
                {requested ? 'Review request sent' : 'Request Plan Review'}
              </button>
            )}
          </div>

          {error && <PortalInlineState icon="warning" tone="danger" title="Pricing unavailable" message={error} />}

          {result && !error && (
            <div style={{ display: 'grid', gap: 12 }}>
              <div style={{
                border: `1px solid ${result.ok ? '#BFDBFE' : '#FED7AA'}`,
                borderRadius: 8,
                background: result.ok ? '#F8FBFF' : '#FFF7ED',
                padding: 12,
                color: B.grayDark,
                fontSize: 14,
                lineHeight: 1.5,
              }}>
                <strong style={{ color: B.glassNavy }}>{result.ok ? 'WAVES AI:' : 'Review needed:'}</strong> {result.message}
              </div>

              {options.length > 0 ? (
                <>
                  <label style={{ display: 'grid', gap: 6 }}>
                    <span style={{ fontSize: 14, color: PORTAL_SHELL.muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>Pricing option</span>
                    <select
                      value={selected?.id || ''}
                      onChange={(e) => {
                        setSelectedId(e.target.value);
                        setRequested(false);
                      }}
                      className="waves-focus-ring"
                      style={{
                        width: '100%',
                        minHeight: 48,
                        borderRadius: 8,
                        border: '1px solid #D8D0C0',
                        background: '#fff',
                        color: B.glassNavy,
                        padding: '11px 12px',
                        fontSize: 16,
                        fontFamily: FONTS.body,
                      }}
                    >
                      {options.map(option => (
                        <option key={option.id} value={option.id}>
                          {option.label}{option.perVisit ? ` - ${money(option.perVisit)}/application` : option.serviceKey === 'waveguard_tier' ? '' : option.monthly ? ' - priced per application' : ` - ${money(option.oneTime || option.dueAtStart)}`}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selected && (
                    <div style={{ border: '1px solid #E7E2D7', borderRadius: 8, background: '#fff', padding: 14, display: 'grid', gap: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontSize: 16, color: B.glassNavy, fontWeight: 700 }}>{selected.label}</div>
                          <div style={{ marginTop: 3, color: PORTAL_SHELL.muted, fontSize: 14, lineHeight: 1.45 }}>{selected.cadence}</div>
                        </div>
                        <div style={{ textAlign: compact ? 'left' : 'right' }}>
                          <div style={{ fontSize: 24, color: B.glassNavy, fontWeight: 700, lineHeight: 1 }}>
                            {selected.perVisit ? `${money(selected.perVisit)}/application` : selected.serviceKey === 'waveguard_tier' ? 'Member per-visit pricing' : selected.monthly ? 'Priced per application' : money(selected.oneTime || selected.dueAtStart)}
                          </div>
                          <div style={{ marginTop: 4, color: PORTAL_SHELL.muted, fontSize: 14 }}>
                            {selected.confidence ? `${selected.confidence} confidence` : 'pricing estimate'}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                        {[
                          // No combined plan-monthly tiles (owner 2026-07-11).
                          selected.waveguardTier ? { label: 'Tier', value: selected.waveguardTier } : null,
                        ].filter(Boolean).map(item => (
                          <div key={item.label} style={{ padding: 10, borderRadius: 8, background: GLASS_SUBTLE, border: '1px solid rgba(255,255,255,0.65)' }}>
                            <div style={{ color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>{item.label}</div>
                            <div style={{ marginTop: 4, color: B.glassNavy, fontSize: 15, fontWeight: 700 }}>{item.value}</div>
                          </div>
                        ))}
                      </div>

                      {selected.notes?.length ? (
                        <div style={{ color: B.orange, fontSize: 14, lineHeight: 1.45 }}>{selected.notes[0]}</div>
                      ) : null}

                      {requested ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: B.glassNavy, fontSize: 14, fontWeight: 700 }}>
                          <Icon name="check" size={15} strokeWidth={2} /> Request sent
                        </span>
                      ) : (
                        <button type="button" onClick={submitRequest} disabled={requesting} data-glass-accent="" data-glass-size="primary" style={{
                          ...primaryButton,
                          width: compact ? '100%' : 'fit-content',
                          fontSize: 16,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 8,
                          opacity: requesting ? 0.65 : 1,
                          cursor: requesting ? 'wait' : 'pointer',
                        }}>
                          <Icon name="upgrade" size={15} strokeWidth={2} />
                          {requesting ? 'Sending...' : 'Request This Tier'}
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <button data-glass-accent="" type="button" onClick={submitRequest} disabled={requesting || requested} style={{
                  ...secondaryButton,
                  width: compact ? '100%' : 'fit-content',
                  minHeight: 44,
                  fontSize: 16,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}>
                  <Icon name={requested ? 'check' : 'message'} size={15} strokeWidth={2} />
                  {requested ? 'Review request sent' : 'Request Manual Review'}
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// =========================================================================
// MY PLAN TAB
// =========================================================================
// Station-map dropdown inside a plan row (owner 2026-07-15: the map sits
// behind a click, never always-on). Chevron flips and the map fades/slides
// in so the reveal reads as motion, not a static swap.
// The station-map image is a signed proxy link that expires (2 h). The map is
// fetched when My Plan mounts but the card only mounts on dropdown open, so a
// tab left open can hold a dead link: re-request the map when the dropdown
// opens if the payload is older than this, and once more on an image error.
const STATION_MAP_STALE_MS = 90 * 60 * 1000;

function PlanStationMap({ map, onOpen = null, onImageError = null }) {
  const [open, setOpen] = useState(false);
  const retried = useRef(false);
  const handleImageError = useCallback(() => {
    // ONE refetch per mounted map, not per URL: a refetch returns a brand-new
    // link, so keying on the URL would loop whenever the image keeps failing
    // for a reason a fresh link cannot fix (e.g. the upstream provider is down).
    if (!onImageError || retried.current) return;
    retried.current = true;
    onImageError();
  }, [onImageError]);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (!open) { setEntered(false); return undefined; }
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const meta = STATION_CARD_PROGRAM_META[map.program] || STATION_CARD_PROGRAM_META.termite;
  const panelId = `plan-station-map-${map.program}`;
  return (
    <div style={{ marginTop: 14 }}>
      <button
        type="button"
        onClick={() => { if (!open && onOpen) onOpen(); setOpen(!open); }}
        aria-expanded={open}
        aria-controls={panelId}
        data-glass="soft"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          width: '100%',
          padding: '11px 12px',
          borderRadius: 8,
          border: '1px solid #E7E2D7',
          background: 'rgba(248,252,254,0.72)',
          color: B.glassNavy,
          fontFamily: FONTS.body,
          fontSize: 14,
          fontWeight: 700,
          cursor: 'pointer',
          textAlign: 'left',
          position: 'relative',
        }}
      >
        <span data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginLeft: 0, minWidth: 0 }}>
          <Icon name="property" size={16} strokeWidth={1.9} />
          <span>{meta.title}</span>
        </span>
        <Icon
          name="chevronDown"
          size={16}
          strokeWidth={2}
          style={{ transition: 'transform 0.2s ease', transform: open ? 'rotate(180deg)' : 'none', flexShrink: 0 }}
        />
      </button>
      {open && (
        <div style={{ overflow: 'hidden' }}>
          <div style={{
            marginTop: 12,
            transition: 'opacity 0.25s ease, transform 0.25s ease',
            opacity: entered ? 1 : 0,
            transform: entered ? 'translateY(0)' : 'translateY(-8px)',
          }}>
            <StationMapCard variant="plan" hideTitle stationMap={map} sectionId={panelId} onImageError={handleImageError} />
          </div>
        </div>
      )}
    </div>
  );
}

function MyPlanTab({ customer, focusService, onOpenRequest, refreshCustomer, currentEntry = null, savedScope = false, selectedProperty = null, onSavedScopeUnavailable = null, messagesEnabled = false, onSwitchTab }) {
  const portalGlass = usePortalGlass();
  // focusService pre-expands a row on mount — set by the home-page lawn
  // teaser and by ?tab=plan&service=<catalog id> deep-links.
  const [expandedService, setExpandedService] = useState(focusService || null);
  // Deep-link hygiene: ?tab=plan&service=… pre-expands a row, but once the
  // customer manually toggles rows the link has been consumed — drop the
  // param (no history entry) so a refresh doesn't reopen a collapsed row.
  const toggleExpandedService = (next) => {
    setExpandedService(next);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('service')) {
        url.searchParams.delete('service');
        const qs = url.searchParams.toString();
        window.history.replaceState(window.history.state, '', `${url.pathname}${qs ? `?${qs}` : ''}${url.hash}`);
      }
    } catch { /* URL cleanup is cosmetic */ }
  };
  const [hoveredCalendarItem, setHoveredCalendarItem] = useState(null);
  const [nextService, setNextService] = useState(null);
  const [upcomingServices, setUpcomingServices] = useState([]);
  const [serviceHistory, setServiceHistory] = useState([]);
  const [showTierExplorer, setShowTierExplorer] = useState(false);
  // C4: /api/lawn-health is deliberately NOT a cancelled read — a null id
  // disables the hook so the default Plan tab mount doesn't 401 into the
  // API client's retry traffic for data the cancelled panel never renders
  // (codex GH r17 P2).
  const lawnHealth = useLawnHealth(customer?.cancelled === true ? null : customer.id, { currentEntry, savedScope, selectedPropertyId: selectedProperty?.propertyId || null, onSavedScopeUnavailable });
  const holderPlan = canManageHolderAccount(customer);
  const [offersReloadKey, setOffersReloadKey] = useState(0);
  const planOffers = usePlanOffers(canUseSavedCardWallet(customer), offersReloadKey); const pestFrequency = usePestFrequency(canUseSavedCardWallet(customer));
  const compact = useIsMobile(760);
  // Real billing mode (owner 2026-07-11): per-application / prepaid plans
  // must not present a "$X per month" plan rate — same source of truth as
  // the Billing tab's AutopayCard.
  const [billingMode, setBillingMode] = useState(null);
  // Server-resolved lane verdict for NULL modes — see the dashboard summary
  // (Codex r10).
  const [resolvedNonMonthly, setResolvedNonMonthly] = useState(false);
  // Server-computed cancellation-eligibility verdict — the SAME predicate
  // POST /api/requests enforces (cancellation-eligibility service), served
  // on /api/schedule. Client-side approximations of it drifted three times
  // in review (rescheduled date-exemption, armed next_charge_date,
  // dispatch-owned pending rows), so the gate consumes the server's answer.
  // null = payload didn't carry the field (older cached bundle mid-deploy).
  const [serverCancellable, setServerCancellable] = useState(null);
  // Current bait-station layout (GATE_PORTAL_STATION_MAP; station-map-v1
  // lane). Fail-soft: no data or gate off simply renders no map.
  const [stationMaps, setStationMaps] = useState(null);
  // Active termite bond(s) (GATE_PORTAL_TERMITE_BOND). Fail-soft: no bond
  // or gate off simply renders no card.
  const [planStatus, setPlanStatus] = useState('loading');
  // Termite annual plan renewal card(s) (slice 6a, GATE_TERMITE_ANNUAL_PLAN
  // + GATE_CANCEL_FLOW_V2). Gate off or no applicable term renders no card
  // — but a load FAILURE renders an explicit error + Retry (codex round-1
  // P1: never silently hidden, distinct from "nothing to show"). A
  // multi-property account can carry more than one overlapping term, so
  // this is an array — one card per term, each with its own decline
  // control: [{ id, propertyLabel, termEnd, awaitsInstallation,
  // prepayAmount, declined, canDecline, propertyUnclear? }] — propertyLabel
  // (server-resolved, ownership-scoped, distinct across cards) tells one
  // property's card from another's.
  const [termiteAnnualPlans, setTermiteAnnualPlans] = useState([]);
  const [termiteAnnualPlanStatus, setTermiteAnnualPlanStatus] = useState('loading');
  const loadTermiteAnnualPlan = useCallback(() => {
    setTermiteAnnualPlanStatus('loading');
    api.getTermiteAnnualPlan()
      .then((d) => {
        setTermiteAnnualPlans(d?.available ? (d.terms || []) : []);
        setTermiteAnnualPlanStatus('ready');
      })
      .catch(() => setTermiteAnnualPlanStatus('error'));
  }, []);

  const stationMapsLoadedAt = useRef(0);
  const loadStationMaps = useCallback(() => (
    api.getStationMap().then(d => {
      stationMapsLoadedAt.current = Date.now();
      setStationMaps(d?.available ? d : null);
    }).catch(() => {})
  ), []);
  const refreshStationMapsIfStale = useCallback(() => {
    if (Date.now() - stationMapsLoadedAt.current > STATION_MAP_STALE_MS) loadStationMaps();
  }, [loadStationMaps]);
  const loadPlan = useCallback(({ silent = false } = {}) => {
    if (!silent) setPlanStatus('loading');
    return Promise.all([
      // Coverage evidence is per CUSTOMER (WaveGuard covers every house):
      // never narrowed to the selected saved property.
      api.getNextService({ allProperties: true }),
      api.getSchedule(365, { allProperties: true }),
      // Completed-service history is optional context. Keep the current plan
      // usable when that focused endpoint is temporarily unavailable.
      api.getServices({ limit: 50 }).catch((err) => {
        console.error(err);
        return { services: [] };
      }),
    ]).then(([nextData, scheduleData, servicesData]) => {
      setNextService(nextData.next || null);
      setUpcomingServices(scheduleData.upcoming || []);
      setServerCancellable(typeof scheduleData.hasCancellableWork === 'boolean'
        ? scheduleData.hasCancellableWork
        : null);
      setServiceHistory(servicesData.services || []);
      setPlanStatus('ready');
    }).catch((err) => {
      console.error(err);
      if (!silent) setPlanStatus('error');
    });
  }, []);

  const loadPlanAutopay = useCallback(() => api.getAutopay()
    .then((d) => {
      setBillingMode(d?.billing_mode || null);
      setResolvedNonMonthly(d?.non_monthly_billing === true);
    })
    .catch(() => {}), []);

  // C4: a cancelled account renders the cancelled panel below — none of the
  // live-plan reads are needed (and the station map is not a cancelled read).
  const cancelledAccount = customer?.cancelled === true;
  useEffect(() => {
    if (cancelledAccount) return;
    void loadPlan();
    void loadPlanAutopay();
    loadStationMaps();
    loadTermiteAnnualPlan();
  }, [loadPlan, loadPlanAutopay, cancelledAccount, loadTermiteAnnualPlan, loadStationMaps]);

  useRegisterPortalRefresh(() => {
    if (cancelledAccount) return Promise.resolve();
    setOffersReloadKey((k) => k + 1);
    return Promise.allSettled([loadPlan({ silent: true }), loadPlanAutopay()]);
  });

  const handleOfferCardSaved = () => { void loadPlanAutopay(); };
  const handleOfferPurchased = () => {
    if (typeof refreshCustomer === 'function') Promise.resolve(refreshCustomer()).catch(() => {});
    setOffersReloadKey((k) => k + 1);
    void loadPlan({ silent: true });
    void loadPlanAutopay();
  };

  const serviceMatches = (svcId, service = {}) => {
    // Server-resolved family wins when present (codex #3591 r58 P1):
    // catalog-over-label, so a bait row wearing a stale 'Rodent Trapping'
    // label lands on the bait plan card instead of being dropped or
    // reclassified from text.
    const fam = String(service.serviceFamily || '').toLowerCase();
    if (fam) {
      if (svcId === 'termite') return fam === 'termite_bait' || fam === 'termite';
      return fam === svcId;
    }
    const svcType = (service.serviceType || service.service_type || service.type || '').toLowerCase();
    return (
      (svcId === 'pest_control' && (svcType.includes('pest') || svcType.includes('general'))) ||
      (svcId === 'lawn_care' && (svcType.includes('lawn') || svcType.includes('fertiliz') || svcType.includes('turf'))) ||
      (svcId === 'mosquito' && svcType.includes('mosquito')) ||
      (svcId === 'tree_shrub' && (svcType.includes('tree') || svcType.includes('shrub') || svcType.includes('palm'))) ||
      (svcId === 'termite' && svcType.includes('termite')) ||
      // Powers the schedule/calendar helpers for the standalone rodent row.
      // Plan-coverage detection still never sees rodent rows — the
      // PLAN_NON_QUALIFIER_RE filter runs upstream of detection. Narrowed to
      // bait/station/monitoring labels: serviceHistory carries no recurring
      // signal, so a bare /rodent/ match would count a one-time "Rodent
      // Exclusion" project as a completed bait application (codex P2).
      (svcId === 'rodent_bait' && svcType.includes('rodent')
        && (svcType.includes('bait') || svcType.includes('station') || svcType.includes('monitor')))
    );
  };

  const activeTierName = resolveActiveTierName(customer);
  const tier = activeTierName ? TIER[activeTierName] : null;
  const tierName = activeTierName || 'No Plan';
  const tierIdx = activeTierName ? TIER_ORDER.indexOf(activeTierName) : -1;
  const discount = activeTierName ? (TIER_DISCOUNTS[activeTierName] || 0) : 0;
  const memberMonths = customer.memberSince
    ? Math.max(1, Math.round((new Date() - parseDate(customer.memberSince)) / (1000 * 60 * 60 * 24 * 30)))
    : 0;
  const tierServiceLimit = activeTierName ? (TIER_SERVICES[activeTierName] || 1) : 0;
  // Pause/Cancel are only offered when there is something to pause or cancel.
  // When the schedule payload carries the server's nothing_to_cancel verdict
  // (same shared predicate POST /api/requests enforces), it is AUTHORITATIVE
  // both ways — client-visible signals can't reproduce cases like a
  // live-track-only visit the sweep would never cancel. The client-side belt
  // exists only for a payload missing the field (mid-deploy cache), so an
  // obviously-active account never loses the controls. A tier-'none'
  // account with only one-time history gets no account-wide churn control.
  // Rendered only at planStatus 'ready', so the schedule data is loaded.
  const hasCancellableAccount = serverCancellable !== null
    ? serverCancellable
    : (!!activeTierName || !!nextService
      || upcomingServices.length > 0
      || Number(customer?.monthlyRate ?? customer?.monthly_rate ?? 0) > 0);
  // "Take WaveGuard with you" (GATE_MOVING_PORTAL): the server says whether to offer it. Asked only
  // while Account Options can render: a cancelled account's read-only portal never calls the route.
  const movingEntryEnabled = useMovingEntry(hasCancellableAccount && holderPlan);

  const detectCatalogServiceId = (service) => {
    for (const svc of SERVICE_CATALOG) {
      if (serviceMatches(svc.id, service)) return svc.id;
    }
    return null;
  };
  const detectedServiceIds = [];
  const planRowName = (service) => service.serviceDisplayName || service.serviceType || service.service_type || service.type;
  // Real catalog name of the visit that matched each card ("Seasonal Mosquito
  // Control Service"), so the card never states the wrong program — the
  // SERVICE_CATALOG names are family placeholders for tier padding only.
  const detectedServiceNames = {};
  const addDetectedService = (service) => {
    const id = detectCatalogServiceId(service);
    if (!id) return;
    if (!detectedServiceIds.includes(id)) detectedServiceIds.push(id);
    // serviceDisplayName is the server's resolved CATALOG name, set only
    // when catalog identity overrode a stale label's family (codex #3591
    // r79 P2) — prefer it so the card title matches the card's program
    // (a repointed "Rodent Trapping" label never titles the bait card).
    const realName = planRowName(service);
    if (realName && !detectedServiceNames[id]) detectedServiceNames[id] = realName;
  };
  // Only recurring, non-callback visits represent WaveGuard plan coverage. One-time
  // visits (e.g. a single termite inspection) and free re-service callbacks must not
  // drive the included-services list, or under the tier-limit slice they could
  // displace the customer's real plan. Service history (service_records) carries no
  // is_recurring signal, so it is not used for detection. We also exclude
  // non-qualifying families — palm injection, rodent, and one-time work — to match the
  // server classifier (toQualifyingKey), so e.g. a recurring palm row never shows as
  // Tree & Shrub coverage. When nothing qualifies we fall back to the tier defaults.
  const PLAN_NON_QUALIFIER_RE = /palm|one[\s_-]?time|onetime/;
  const PLAN_TERMINAL_STATUSES = new Set(['rescheduled', 'cancelled', 'canceled', 'completed', 'skipped', 'no_show']);
  const isPlanCoverageRow = (s) => {
    if (!s || s.isRecurring !== true || s.isCallback === true) return false;
    // A rescheduled/terminal recurring row is a phantom for coverage — it must not be
    // detected and, under the tier-limit slice, displace the customer's real plan.
    if (PLAN_TERMINAL_STATUSES.has((s.status || '').toLowerCase())) return false;
    // Server-derived qualification wins when present (schedule route,
    // codex #3591 r19 P1): it follows the live rodent_waveguard flag through
    // the same classifier alignment uses, so a rodent-only account whose
    // tier was cleared server-side never lists bait stations as coverage.
    if (typeof s.waveguardQualifying === 'boolean') return s.waveguardQualifying;
    const text = (s.serviceType || s.service_type || s.type || '').toLowerCase();
    if (PLAN_NON_QUALIFIER_RE.test(text)) return false;
    // Legacy payloads (no server flag): rodent BAIT stations are WaveGuard
    // plan coverage since 2026-08-29 — mirrors the server classifier;
    // non-bait rodent work (trapping, exclusion, one-time) never qualifies.
    if (/rodent|rat\b|mice|mouse/.test(text) && !/bait|station|monitor/.test(text)) return false;
    return true;
  };
  [nextService, ...upcomingServices].filter(isPlanCoverageRow).forEach(addDetectedService);
  // The pest card names the plan as it goes on: its LAST upcoming visit (the
  // schedule read is in date order). After a frequency change the next visit
  // can be one that stays as booked on the old plan
  // (pest-frequency-change.js), and a card titled by it would still read
  // "Quarterly" right after the customer chose monthly. The other cards keep
  // the name of their first visit.
  const lastPestVisit = upcomingServices.filter(isPlanCoverageRow)
    .filter((service) => detectCatalogServiceId(service) === 'pest_control').pop();
  const pestPlanName = (lastPestVisit && planRowName(lastPestVisit)) || detectedServiceNames.pest_control;

  // For a tier'd member, the included-services list reflects the tier ENTITLEMENT, not
  // just the rows that happen to be on the visible schedule: surface detected recurring
  // coverage first, then pad with tier-default catalog services so a Gold/Platinum member
  // with only a partial future schedule still shows the full count, savings, and copy.
  // Non-tier customers only ever show what was actually detected (no entitlement padding).
  let includedServiceIds;
  if (activeTierName) {
    includedServiceIds = [...detectedServiceIds];
    for (const svc of SERVICE_CATALOG) {
      if (includedServiceIds.length >= tierServiceLimit) break;
      if (!includedServiceIds.includes(svc.id)) includedServiceIds.push(svc.id);
    }
    includedServiceIds = includedServiceIds.slice(0, tierServiceLimit);
  } else {
    includedServiceIds = detectedServiceIds;
  }
  const includedServices = includedServiceIds
    .map(id => SERVICE_CATALOG.find(svc => svc.id === id))
    .filter(Boolean);
  const numServices = includedServices.length;

  // Rodent bait stations joined WaveGuard 2026-08-29 (owner directive) —
  // bait rows flow through the normal plan-coverage detection above like
  // any other qualifying service, so no separate append is needed.
  const displayedServices = includedServices;

  const monthlyRate = customer.monthlyRate || 0;
  const annualPrepay = customer.annualPrepay || null;
  const annualPrepayLabel = annualPrepayStatusLabel(annualPrepay);
  const annualPrepayLine = annualPrepayTermLine(annualPrepay);
  const { label: planBillingLabel, value: planBillingValue, sub: planBillingSub } = resolvePlanBillingSummary({
    activeTierName, annualPrepay, annualPrepayLabel, annualPrepayLine, billingMode, resolvedNonMonthly, monthlyRate,
  });

  // Build bundled services one-liner
  const bundleSummary = includedServices.map(s => s.name.replace(/ Program| Barrier Treatment| Control/g, '').replace('Quarterly ', '')).join(' + ');

  // Build plan history timeline from member data

  // Current month for calendar
  const now = parseDate(etDateString());
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  // Determine completed months from service history
  const getCompletedMonths = (svcId) => {
    const completed = new Set();
    serviceHistory.forEach(s => {
      if (serviceMatches(svcId, s) && s.date) {
        const d = parseDate(s.date);
        if (d.getFullYear() === currentYear) {
          completed.add(d.getMonth());
        }
      }
    });
    return completed;
  };

  const getCalendarEventsForMonth = (svcId, monthIndex) => {
    const completedEvents = serviceHistory
      .filter(s => serviceMatches(svcId, s) && s.date)
      .filter(s => {
        const d = parseDate(s.date);
        return d.getFullYear() === currentYear && d.getMonth() === monthIndex;
      })
      .map(s => ({ ...s, source: 'completed' }));

    const scheduledEvents = upcomingServices
      .filter(s => serviceMatches(svcId, s) && s.date)
      .filter(s => {
        const d = parseDate(s.date);
        return d.getFullYear() === currentYear && d.getMonth() === monthIndex;
      })
      .map(s => ({ ...s, source: 'scheduled' }));

    if (nextService?.date && serviceMatches(svcId, nextService)) {
      const d = parseDate(nextService.date);
      const alreadyIncluded = scheduledEvents.some(s => s.id === nextService.id);
      if (!alreadyIncluded && d.getFullYear() === currentYear && d.getMonth() === monthIndex) {
        scheduledEvents.push({ ...nextService, source: 'scheduled' });
      }
    }

    return [...completedEvents, ...scheduledEvents]
      .sort((a, b) => parseDate(a.date) - parseDate(b.date));
  };

  const getScheduledMonthsForService = (svcId) => {
    const actualMonths = MONTH_LABELS
      .map((_, monthIndex) => (getCalendarEventsForMonth(svcId, monthIndex).length > 0 ? monthIndex : null))
      .filter(monthIndex => monthIndex !== null);

    const fallbackMonths = SERVICE_SCHEDULE_MONTHS[svcId] || [];
    const memberSinceDate = customer.memberSince ? parseDate(customer.memberSince) : null;
    const cadenceMonths = (memberSinceDate && !isNaN(memberSinceDate) && memberSinceDate.getFullYear() === currentYear)
      ? fallbackMonths.filter(monthIndex => monthIndex >= memberSinceDate.getMonth())
      : fallbackMonths;

    // Overlay actual events on the expected plan cadence rather than replacing it, so a
    // member with only a partially-seeded schedule (e.g. one upcoming quarterly visit)
    // still shows all planned cadence months, not just the seeded one.
    return Array.from(new Set([...cadenceMonths, ...actualMonths])).sort((a, b) => a - b);
  };

  const getCalendarDetail = (svc, monthIndex, statusLabel) => {
    const events = getCalendarEventsForMonth(svc.id, monthIndex);
    const event = events[0];
    if (!event) {
      return {
        date: `${MONTH_LABELS[monthIndex]} ${currentYear}`,
        time: statusLabel === 'Completed' ? 'Completed visit' : 'Scheduling soon',
        type: svc.name,
        status: statusLabel,
      };
    }
    return {
      date: planCalendarDate(event.date),
      time: planCalendarTime(event),
      type: event.serviceType || event.service_type || event.type || svc.name,
      status: event.source === 'completed' ? 'Completed' : event.status || statusLabel,
    };
  };

  const money = (n, digits = 2) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const nextDate = nextService ? parseDate(nextService.date) : null;
  const nextVisitLabel = nextService?.customerPickBy
    ? PICK_DAY_LABEL
    : nextDate && !isNaN(nextDate)
    ? nextDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : 'No visit scheduled';
  const memberSinceLabel = customer.memberSince
    ? parseDate(customer.memberSince).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
    : 'Not set';

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const primaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: B.glassNavy,
    color: '#fff',
    border: 'none',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 16px',
    fontSize: 14,
    minHeight: 48,
    position: 'relative',
  };
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
  };
  const smallLinkButton = {
    border: 'none',
    background: 'transparent',
    color: muted,
    cursor: 'pointer',
    fontSize: 14,
    fontWeight: 700,
    fontFamily: FONTS.body,
    textDecoration: 'underline',
    textUnderlineOffset: 3,
    padding: '8px 10px',
    minHeight: 44,
  };
  const iconName = (name) => (typeof name === 'string' && /^[a-z]/i.test(name) ? name : 'shield');
  const pestFrequencyEntry = (
    <PestFrequencyChange
      data={pestFrequency.data}
      ui={{ shell: PORTAL_SHELL, subtle: GLASS_SUBTLE, primaryAction: PORTAL_PRIMARY_ACTION, secondaryAction: PORTAL_SECONDARY_ACTION, CloseButton: ShellCloseButton, IconTile: ShellIconTile }}
      messagesEnabled={messagesEnabled}
      onChanged={() => {
        loadPlan();
        pestFrequency.reload();
        if (typeof refreshCustomer === 'function') Promise.resolve(refreshCustomer()).catch(() => {});
      }}
    />
  );
  const pestFrequencyInServiceRow = pestFrequency.data?.available === true && displayedServices.some((s) => s.id === 'pest_control');

  // C4: the cancelled state replaces every live plan card (and the cancel
  // flow) — one "Restart my plan" action that lands on a fresh estimate.
  if (cancelledAccount) {
    return (
      <CancelledPlanPanel
        customer={customer}
        compact={compact}
        styles={{ card, muted, subtle, sectionTitle, primaryButton, secondaryButton }}
      />
    );
  }

  if (planStatus !== 'ready') {
    return (
      <section role={planStatus === 'error' ? 'alert' : undefined} data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
          {planStatus === 'loading' ? 'Loading your plan…' : 'We couldn’t load your plan'}
        </h1>
        {planStatus === 'error' && (
          <>
            <div style={{ marginTop: 6, color: muted, fontSize: 14 }}>Your plan is still on file. This looks temporary.</div>
            <button data-glass-accent="" type="button" onClick={loadPlan} style={{ ...secondaryButton, marginTop: 14 }}>Try again</button>
          </>
        )}
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            {/* Same hero pill as Billing & Payments (owner 08-28) — the
                tier-tinted pill was the one hero that didn't match. */}
            <div data-gt="eyebrow" style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
            }}>
              <Icon name="shield" size={14} strokeWidth={2} />
              {activeTierName ? `WaveGuard ${tierName}` : 'No active WaveGuard plan'}
            </div>
            <h1 style={{
              margin: '12px 0 8px',
              color: B.glassNavy,
              fontSize: compact ? 28 : 34,
              lineHeight: 1.1,
              letterSpacing: 0,
            }}>
              {customer.firstName ? `${customer.firstName}'s plan` : 'Your plan'}
            </h1>
            <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.55 }}>
              {/* A rodent-only customer has no WaveGuard plan but DOES have a
                  recurring service on the schedule — "no recurring plan"
                  would contradict the row rendered below (codex P2). */}
              {activeTierName
                ? `${bundleSummary || 'Recurring service'} — ${numServices} service${numServices > 1 ? 's' : ''} bundled under WaveGuard ${tierName}.`
                : displayedServices.length
                  ? `${displayedServices.length} recurring service${displayedServices.length > 1 ? 's' : ''} on your schedule, no WaveGuard plan yet.`
                  : 'No recurring plan on file yet.'}
            </div>
          </div>
          <div style={{
            minWidth: compact ? '100%' : 190,
            padding: '14px 16px',
            borderRadius: 8,
            background: activeTierName ? GLASS_SUBTLE : '#F8FAFC',
            border: `1px solid ${activeTierName ? '#E7E2D7' : '#E2E8F0'}`,
            boxSizing: 'border-box',
          }}>
            <div style={{ fontSize: 14, color: activeTierName ? B.glassNavy : muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
              {planBillingLabel}
            </div>
            <div style={{ marginTop: 3, fontSize: 24, fontWeight: 700, color: B.glassNavy }}>
              {planBillingValue}
            </div>
            <div style={{ marginTop: 2, fontSize: 14, color: muted }}>{planBillingSub}</div>
          </div>
        </div>

        <div style={{
          display: 'grid',
          gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(4, 1fr)',
          gap: 10,
          marginTop: 22,
        }}>
          {[
            { label: 'Next visit', value: nextVisitLabel, sub: nextService?.serviceType || 'Schedule' },
            // 0% is not a perk — hide the discount tile entirely at zero
            // (eyeball 07-12 finding 6).
            // Not "every plan service": a pre-realignment rodent bait plan
            // keeps its snapshotted rate and never received the tier %
            // (codex #3591 r10 P2) — the tile speaks to plan pricing; the
            // rows below carry the label only where the % applies.
            discount > 0 && { label: 'Bundle discount', value: `${Math.round(discount * 100)}%`, sub: 'on WaveGuard plan pricing' },
            { label: 'Member since', value: memberSinceLabel, sub: `${memberMonths} month${memberMonths === 1 ? '' : 's'}` },
          ].filter(Boolean).map((item, idx, arr) => (
            <div key={item.label} style={{
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              background: subtle,
              padding: 14,
              minHeight: compact ? 0 : 74,
              // Odd tile count on a two-column phone grid left an orphan
              // half-width tile (owner 08-28) — the last one spans the row.
              gridColumn: compact && arr.length % 2 === 1 && idx === arr.length - 1 ? '1 / -1' : 'auto',
            }}>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
              <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 18, fontWeight: 700, lineHeight: 1.1 }}>{item.value}</div>
              <div style={{ marginTop: 3, color: muted, fontSize: 14 }}>{item.sub}</div>
            </div>
          ))}
        </div>
      </section>

      <RecommendationsCard
        key="plan-offers"
        data={planOffers}
        heading={ADD_SERVICE_HEADING}
        surface="plan"
        onCardSaved={handleOfferCardSaved}
        onPurchased={handleOfferPurchased}
      />

      <div style={{
        display: 'grid',
        gridTemplateColumns: '1fr',
        gap: 16,
        alignItems: 'start',
      }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section data-glass="card" style={{ ...card, overflow: 'hidden' }}>
            <div style={{ padding: 20, borderBottom: '1px solid #E7E2D7' }}>
              <div data-glass="chip" style={sectionTitle}><Icon name="shield" size={14} strokeWidth={2} />Included Services</div>
              <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 20, fontWeight: 700 }}>
                {activeTierName
                  ? `${numServices} recurring service${numServices > 1 ? 's' : ''}`
                  : displayedServices.length
                    ? `${displayedServices.length} recurring service${displayedServices.length > 1 ? 's' : ''}`
                    : 'No recurring services'}
              </div>
              <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                {activeTierName ? `Covered by WaveGuard ${tierName} — every visit below is part of your plan.` : displayedServices.length ? 'On your schedule, outside a WaveGuard plan.' : 'Nothing recurring is on file yet.'}
              </div>
            </div>

            <div>
              {displayedServices.map((svc, index) => {
                const completedMonths = getCompletedMonths(svc.id);
                const scheduleMonths = getScheduledMonthsForService(svc.id);
                const totalVisits = scheduleMonths.length;
                const completedVisits = scheduleMonths.filter(m => completedMonths.has(m)).length;
                const progress = totalVisits > 0 ? Math.round((completedVisits / totalVisits) * 100) : 0;
                const coverage = SERVICE_COVERAGE[svc.id];
                const expanded = expandedService === svc.id;
                return (
                  <div key={svc.id} style={{
                    borderTop: index === 0 ? 'none' : '1px solid #E7E2D7',
                    padding: 18,
                  }}>
                    <button
                      type="button"
                      onClick={() => toggleExpandedService(expanded ? null : svc.id)}
                      aria-expanded={expanded}
                      data-glass="soft"
                      style={{
                        border: '1px solid #E7E2D7',
                        borderRadius: 8,
                        background: 'rgba(248,252,254,0.72)',
                        padding: 12,
                        width: '100%',
                        textAlign: 'left',
                        cursor: 'pointer',
                        fontFamily: FONTS.body,
                        position: 'relative',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, alignItems: 'flex-start' }}>
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, minWidth: 0 }}>
                          <span style={{ minWidth: 0 }}>
                            <span data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginLeft: 0 }}>
                              <Icon name={iconName(svc.icon)} size={15} strokeWidth={1.8} />
                              {(svc.id === 'pest_control' && pestPlanName) || detectedServiceNames[svc.id] || svc.name}
                            </span>
                            <span style={{ display: 'block', marginTop: 3, fontSize: 14, color: muted }}>
                              {svc.id === 'pest_control' ? pestCadenceLine(pestPlanName, svc.frequencies) : svc.frequencies[0]}
                            </span>
                          </span>
                        </div>
                        <div style={{ textAlign: 'right', flexShrink: 0 }}>
                          {/* "applications" not "visits" — matches the "4 Apps"
                              frequency label beside it (owner rule 07-12:
                              per-application wording everywhere). */}
                          <div style={{ fontSize: 14, color: muted }}>{completedVisits}/{totalVisits || 0} applications</div>
                          {/* Percentage framing only — the old $/yr figures were
                              static catalog basePrice math, not real billing
                              (owner 2026-07-11: no per-year totals). Rodent bait
                              joined WaveGuard 2026-08-29, but only plans priced
                              on/after that date receive the tier % — a
                              grandfathered bait plan keeps its snapshotted rate.
                              The portal payload carries no pricing provenance
                              (service type + price only), so the rodent row
                              makes NO discount claim rather than promising a
                              percentage it may never have received (codex
                              #3591 r10 P2). */}
                          {discount > 0 && svc.id !== 'rodent_bait' ? (
                            <div style={{ marginTop: 4, fontSize: 14, color: B.glassNavy, fontWeight: 700 }}>
                              WaveGuard {tierName}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </button>

                    <div style={{ marginTop: 12, height: 5, borderRadius: 999, background: '#E8EEF5', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%',
                        width: `${Math.max(0, Math.min(100, progress))}%`,
                        borderRadius: 999,
                        background: B.yellow,
                      }} />
                    </div>

                    {svc.id === 'pest_control' && pestFrequencyInServiceRow && (
                      <div style={{ marginTop: 12 }}>{pestFrequencyEntry}</div>
                    )}

                    {expanded && (
                      <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #E7E2D7' }}>
                        <div style={{ fontSize: 14, color: B.grayDark, lineHeight: 1.55 }}>{svc.description}</div>
                        {coverage && (
                          <div style={{ marginTop: 12, padding: 12, borderRadius: 8, background: subtle, border: '1px solid #E7E2D7' }}>
                            <div style={{ fontSize: 14, color: B.glassNavy, fontWeight: 700 }}>{coverage.summary}</div>
                            <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                              {coverage.details.map((detail) => (
                                <div key={detail} style={{ display: 'flex', gap: 8, color: B.grayDark, fontSize: 14, lineHeight: 1.45 }}>
                                  <Icon name="check" size={14} strokeWidth={2} style={{ color: B.glassNavy, marginTop: 2 }} />
                                  <span>{detail}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                        <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          <ProgramGuideAction
                            serviceId={svc.id}
                            selectedProperty={selectedProperty}
                            customer={customer}
                            nextService={nextService}
                            upcomingServices={upcomingServices}
                            onSwitchTab={onSwitchTab}
                            buttonStyle={secondaryButton}
                          />
                          {typeof onSwitchTab === 'function' && (
                            <button
                              type="button"
                              onClick={() => onSwitchTab('documents')}
                              data-glass-accent=""
                              style={{
                                ...secondaryButton,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 8,
                              }}
                            >
                              <Icon name="flask" size={14} strokeWidth={2} />
                              <span>View applied products &amp; labels</span>
                            </button>
                          )}
                        </div>
                        {/* Lawn health detail moved here from the home page
                            (owner 2026-07-15). hasLawnCare guards it — a
                            tier-entitlement padded lawn row without real
                            lawn service shows coverage copy only. */}
                        {svc.id === 'lawn_care' && !lawnHealth.loading && lawnHealth.hasLawnCare && (
                          lawnHealth.latestVisit ? (
                            <div style={{ marginTop: 14 }}>
                              <LawnHealthCard
                                embedded
                                latestVisit={lawnHealth.latestVisit}
                                photos={lawnHealth.photos}
                                progressSlider={lawnHealth.progressSlider}
                                recommendations={lawnHealth.recommendations}
                                seasonalContext={lawnHealth.seasonalContext}
                                mowingHeight={lawnHealth.mowingHeight}
                              />
                            </div>
                          ) : (
                            <div style={{ marginTop: 14 }}>
                              {/* Mowing height shows even before the first vision assessment. */}
                              <PortalMowingHeight mowing={lawnHealth.mowingHeight} />
                              <PortalInlineState
                                icon="sprout"
                                title="Lawn health tracking will start soon"
                                message="Progress photos will appear after the first lawn assessment."
                              />
                            </div>
                          )
                        )}
                        {/* Bait-station map (station-map-v1 lane): current
                            layout with each station's latest check, behind
                            a dropdown toggle. Data + gate driven — no
                            stations or gate off renders nothing. Termite
                            row ↔ termite program; rodent row ↔ rodent
                            program (trap map stays a report artifact). */}
                        {(svc.id === 'termite' || svc.id === 'rodent_bait') && (() => {
                          const map = stationMaps?.programs?.[svc.id === 'termite' ? 'termite' : 'rodent'];
                          return map ? <PlanStationMap map={map} onOpen={refreshStationMapsIfStale} onImageError={loadStationMaps} /> : null;
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {pestFrequency.data?.available === true && !pestFrequencyInServiceRow && (
            <section data-glass="card" style={{ ...card, padding: 20 }}>{pestFrequencyEntry}</section>
          )}

          {/* A lawn customer whose visible schedule has no qualifying lawn
              row (paused plan, tier slice) still gets their health card —
              without this, moving it off Home would lose it entirely. */}
          {!includedServices.some(s => s.id === 'lawn_care') && !lawnHealth.loading && lawnHealth.hasLawnCare && (
            lawnHealth.latestVisit ? (
              <LawnHealthCard
                latestVisit={lawnHealth.latestVisit}
                photos={lawnHealth.photos}
                progressSlider={lawnHealth.progressSlider}
                recommendations={lawnHealth.recommendations}
                seasonalContext={lawnHealth.seasonalContext}
                mowingHeight={lawnHealth.mowingHeight}
              />
            ) : (
              <section data-glass="card" style={{ ...card, padding: 20 }}>
                {/* Mowing height shows even before the first vision assessment. */}
                <PortalMowingHeight mowing={lawnHealth.mowingHeight} />
                <PortalInlineState
                  icon="sprout"
                  title="Lawn health tracking will start soon"
                  message="Progress photos will appear after the first lawn assessment."
                />
              </section>
            )
          )}

          <WavesAiPricingPanel
            compact={compact}
            card={card}
            sectionTitle={sectionTitle}
            primaryButton={primaryButton}
            secondaryButton={secondaryButton}
            onExploreTiers={() => setShowTierExplorer(true)}
          />
        </div>

        <aside style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section data-glass="card" style={{ ...card, padding: 20 }}>
            <div data-glass="chip" style={sectionTitle}><Icon name="calendar" size={14} strokeWidth={2} />Year At A Glance</div>
            <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 20, fontWeight: 700 }}>{currentYear} service calendar</div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Scheduled, completed, and overdue visits by month.</div>
            <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
              {displayedServices.map((svc) => {
                const scheduleMonths = getScheduledMonthsForService(svc.id);
                const completedMonths = getCompletedMonths(svc.id);
                return (
                  <div key={svc.id} style={{
                    position: 'relative',
                    background: subtle,
                    border: '1px solid rgba(255,255,255,0.65)',
                    borderRadius: 14,
                    padding: '12px 12px 10px',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginBottom: 10 }}>
                      <Icon name={iconName(svc.icon)} size={15} strokeWidth={1.8} />
                      <span>{svc.name.replace(/ Program| Barrier Treatment/g, '')}</span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(44px, 1fr))', gap: 2 }}>
                      {MONTH_LABELS.map((month, mi) => {
                        const hasActualEvent = getCalendarEventsForMonth(svc.id, mi).length > 0;
                        const isScheduled = hasActualEvent || scheduleMonths.includes(mi);
                        const isCompleted = completedMonths.has(mi);
                        const isCurrentMonth = mi === currentMonth;
                        const isOverdue = isScheduled && !isCompleted && mi < currentMonth;
                        const isFilled = isCompleted || isOverdue || (isCurrentMonth && isScheduled);
                        const fill = isCompleted ? B.green : isOverdue ? B.orange : isCurrentMonth && isScheduled ? B.wavesBlue : isScheduled ? 'rgba(255,255,255,0.85)' : 'transparent';
                        const border = isFilled ? 'rgba(255,255,255,0.55)' : isScheduled ? 'rgba(4,57,94,0.35)' : 'rgba(4,57,94,0.14)';
                        const statusLabel = isCompleted ? 'Completed' : isOverdue ? 'Pending or missed' : isCurrentMonth && isScheduled ? 'This month' : isScheduled ? 'Scheduled' : 'No service';
                        const detail = isScheduled ? getCalendarDetail(svc, mi, statusLabel) : null;
                        const tooltipKey = `${svc.id}-${mi}`;
                        const isHovered = isScheduled && hoveredCalendarItem === tooltipKey;
                        return (
                          <div key={month} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, minWidth: 0 }}>
                            <button
                              type="button"
                              disabled={!isScheduled}
                              onMouseEnter={() => isScheduled && setHoveredCalendarItem(tooltipKey)}
                              onMouseLeave={() => setHoveredCalendarItem(null)}
                              onFocus={() => isScheduled && setHoveredCalendarItem(tooltipKey)}
                              onBlur={() => setHoveredCalendarItem(null)}
                              onClick={() => setHoveredCalendarItem(tooltipKey)}
                              aria-label={isScheduled ? `${svc.name} on ${detail.date}, ${detail.time}` : `${svc.name}: no ${month} service`}
                              style={{
                                width: '100%',
                                height: 44,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: 'transparent',
                                border: 'none',
                                padding: 0,
                                cursor: isScheduled ? 'pointer' : 'default',
                              }}
                            >
                              <span aria-hidden="true" style={{
                                display: 'block',
                                boxSizing: 'border-box',
                                width: 15,
                                height: 15,
                                borderRadius: 999,
                                background: fill,
                                border: `1.5px solid ${border}`,
                                boxShadow: isFilled
                                  ? `inset 0 1px 0 rgba(255,255,255,0.45), 0 2px 6px rgba(4,57,94,0.22)${isCurrentMonth ? `, 0 0 0 3px ${B.wavesBlue}2E` : ''}`
                                  : isScheduled
                                    ? 'inset 0 1px 0 rgba(255,255,255,0.8), 0 1px 3px rgba(4,57,94,0.12)'
                                    : 'none',
                                transform: isHovered ? 'scale(1.35)' : 'scale(1)',
                                transition: 'transform 240ms cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 200ms ease',
                              }} />
                            </button>
                            {isScheduled && hoveredCalendarItem === tooltipKey && (
                              <div role="tooltip" style={{
                                position: 'absolute',
                                zIndex: 30,
                                bottom: 'calc(100% + 8px)',
                                left: 12,
                                right: 12,
                                padding: 10,
                                borderRadius: 8,
                                background: B.glassNavy,
                                color: '#fff',
                                boxShadow: '0 12px 30px rgba(15,23,42,0.22)',
                                textAlign: 'left',
                                pointerEvents: 'none',
                              }}>
                                <div style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.25 }}>{detail.type}</div>
                                <div style={{ marginTop: 6, display: 'grid', gap: 3, fontSize: 14, color: 'rgba(255,255,255,0.86)', lineHeight: 1.35 }}>
                                  <span>Date: {detail.date}</span>
                                  <span>Time: {detail.time}</span>
                                  <span>Status: {detail.status}</span>
                                </div>
                              </div>
                            )}
                            <div style={{
                              fontSize: 14,
                              fontWeight: isCurrentMonth ? 700 : 600,
                              letterSpacing: '0.02em',
                              color: isCurrentMonth ? B.wavesBlue : 'rgba(4,57,94,0.5)',
                            }}>{month}</div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <TermiteAnnualPlanSection
            status={termiteAnnualPlanStatus}
            plans={applyContactPlanRestrictions(termiteAnnualPlans, !holderPlan)}
            onRetry={loadTermiteAnnualPlan}
            onDeclined={(termId, update) => {
              setTermiteAnnualPlans((prev) => prev.map((t) => (t.id === termId ? { ...t, ...update } : t)));
              // Codex r2 P1: /me's annualPrepay.renewalDeclined drives the
              // Billing tab's renewal copy — refresh it so Billing stops
              // promising a renewal charge right away. Best-effort.
              if (typeof refreshCustomer === 'function') Promise.resolve(refreshCustomer()).catch(() => {});
            }}
            card={card}
            sectionTitle={sectionTitle}
            primaryButton={primaryButton}
            secondaryButton={secondaryButton}
            muted={muted}
          />

          {tier && tierIdx >= 2 && (
            <section data-glass="card" style={{ ...card, padding: 20 }}>
              <div data-glass="chip" style={sectionTitle}><Icon name="star" size={14} strokeWidth={2} />Loyalty</div>
              <div style={{ display: 'grid', gap: 10, marginTop: 14 }}>
                {[
                  // Renewal-credit bullet removed: it promised a tenure-
                  // prorated dollar figure no server system grants (F-015).
                  // Upgrade-credit bullet removed for the same reason — the
                  // $25/$50/$100 amounts existed only in this expression,
                  // with no credit field or grant path behind them. The
                  // section now renders only when a real perk remains.
                  tierIdx >= 2 && { text: 'Priority hurricane scheduling', icon: 'tornado' },
                ].filter(Boolean).map((item) => (
                  <div key={item.text} style={{ display: 'flex', gap: 9, color: B.grayDark, fontSize: 14, lineHeight: 1.45 }}>
                    <Icon name={item.icon} size={16} strokeWidth={1.8} style={{ color: B.glassNavy, marginTop: 1 }} />
                    <span>{item.text}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {hasCancellableAccount && holderPlan && (
          <section data-glass="card" style={{ ...card, padding: 20 }}>
            <div data-glass="chip" style={sectionTitle}><Icon name="wrench" size={14} strokeWidth={2} />Account Options</div>
            <MovingEntry enabled={movingEntryEnabled} styles={{ muted, secondaryButton }} />
            {/* C1 three-screen cancel flow (GATE_CANCEL_FLOW_V2); falls back to
                the H0 single-step form inside the component when the gate is off. */}
            <CancelFlow
              tierName={tierName}
              compact={compact}
              onOpenRequest={onOpenRequest}
              refreshCustomer={refreshCustomer}
              movingEntryEnabled={movingEntryEnabled}
              styles={{ muted, subtle, primaryButton, secondaryButton, smallLinkButton }}
            />
          </section>
          )}
        </aside>
      </div>

      {showTierExplorer && (
        <WaveGuardTierExplorerModal
          currentTierName={tierName}
          compact={compact}
          primaryButton={primaryButton}
          secondaryButton={secondaryButton}
          onClose={() => setShowTierExplorer(false)}
        />
      )}
    </div>
  );
}

// The My Plan tab's termite annual plan section (slice 6a): an explicit
// load-failure state with Retry (never silently hidden — codex round-1 P1),
// then one renewal card per applicable term.
function TermiteAnnualPlanSection({
  status, plans, onRetry, onDeclined, card, sectionTitle, primaryButton, secondaryButton, muted,
}) {
  return (
    <>
      {status === 'error' && (
        <section role="alert" data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="shield" size={14} strokeWidth={2} />Termite Annual Plan</div>
          <div style={{ marginTop: 10, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Your termite annual plan couldn&rsquo;t be loaded. Your coverage is not affected.
          </div>
          <button
            type="button"
            data-glass-accent=""
            onClick={onRetry}
            style={{ ...secondaryButton, marginTop: 14, minHeight: 44 }}
          >
            Retry
          </button>
        </section>
      )}
      {plans.map((term) => (
        <TermiteAnnualRenewalCard
          key={term.id}
          term={term}
          card={card}
          sectionTitle={sectionTitle}
          primaryButton={primaryButton}
          secondaryButton={secondaryButton}
          muted={muted}
          onDeclined={(update) => onDeclined(term.id, update)}
        />
      ))}
    </>
  );
}

// Termite annual plan renewal card (My Plan tab, slice 6a). Dark behind
// GATE_TERMITE_ANNUAL_PLAN + GATE_CANCEL_FLOW_V2 (server resolves the gate;
// one of these renders per applicable term GET /property/termite-annual-plan
// returns — see loadTermiteAnnualPlan / termiteAnnualPlans above; a
// multi-property account can carry more than one overlapping term, each
// with its own independent decline control).
// Agreement v3: "The customer may decline renewal at any time before the
// renewal date online through their customer portal ... never only by
// phone." Coverage through term_end is unaffected either way — the copy
// says so before AND after confirming, and never signs off (no signature on
// customer texts/copy rule).
function TermiteAnnualRenewalCard({
  term, card, sectionTitle, primaryButton, secondaryButton, muted, onDeclined,
}) {
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  if (!term) return null;

  const termEndLabel = term.termEnd ? fmtLongDate(term.termEnd) : 'your term end date';
  const feeLabel = term.prepayAmount != null ? formatPortalMoney(term.prepayAmount) : null;
  // Which property this plan covers (pre-push audit P1: a multi-property
  // account's cards were otherwise identical). Absent label = single card.
  const propertyLabel = typeof term.propertyLabel === 'string' && term.propertyLabel.trim() ? term.propertyLabel.trim() : null;
  // Codex r2 P1: an original plan not yet anchored to its station
  // installation has a PROVISIONAL term end — never quote it; describe
  // coverage relative to the installation instead.
  const awaitsInstallation = term.awaitsInstallation === true;
  // A plan declined before its prepay is paid (term.unpaid) has no paid
  // coverage to quote — the copy says only that it will not renew.
  const nonRenewalCopy = term.unpaid
    ? 'Your plan will not renew.'
    : (awaitsInstallation
      ? 'Your plan will not renew. Coverage runs 12 months from your station installation.'
      : `Your plan will not renew. Coverage continues through ${termEndLabel}.`);

  const handleDecline = async () => {
    setSubmitting(true);
    setError('');
    try {
      const result = await api.declineTermiteAnnualPlanRenewal(term.id);
      onDeclined({
        declined: true,
        canDecline: false,
        termEnd: result.termEnd || term.termEnd,
        prepayAmount: result.prepayAmount != null ? result.prepayAmount : term.prepayAmount,
        // Declined before the prepay was paid: no paid coverage to quote.
        ...(result.unpaid ? { covered: false } : {}),
      });
      setConfirming(false);
    } catch (err) {
      if (err?.code === 'not_covered') {
        // Codex r3 P2: already declined, but that year was since refunded
        // or disputed — render the decline with NO coverage claim.
        onDeclined({ declined: true, canDecline: false, covered: false });
        setConfirming(false);
      } else {
        setError(err?.message || 'Something went wrong. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section data-glass="card" style={{ ...card, padding: 20 }}>
      <div data-glass="chip" style={sectionTitle}><Icon name="shield" size={14} strokeWidth={2} />Termite Annual Plan</div>
      {propertyLabel && (
        <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>{propertyLabel}</div>
      )}
      {term.declined ? (
        <div style={{ marginTop: 10, fontSize: 14, color: muted, lineHeight: 1.5 }}>
          {term.covered === false ? 'Your plan will not renew.' : nonRenewalCopy}
        </div>
      ) : (
        <>
          <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
            {awaitsInstallation ? '12 months after installation' : termEndLabel}
          </div>
          <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Renewal date{feeLabel ? ` · ${feeLabel} renewal fee` : ''}
          </div>
          {term.propertyUnclear && (
            <div style={{ marginTop: 10, fontSize: 14, color: muted, lineHeight: 1.45 }}>
              We couldn’t confirm which property this plan covers, so it can’t be changed online right now. Please contact us about its renewal.
            </div>
          )}
          {term.canDecline && (confirming ? (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: B.glassNavy, lineHeight: 1.45 }}>
                {propertyLabel ? `Don’t renew the plan at ${propertyLabel}?` : 'Don’t renew your plan?'}
              </div>
              <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                {nonRenewalCopy}
              </div>
              {error && (
                <div role="alert" style={{ marginTop: 8, fontSize: 14, color: B.red }}>{error}</div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 12 }}>
                <button
                  type="button"
                  data-glass-accent=""
                  onClick={() => { setConfirming(false); setError(''); }}
                  disabled={submitting}
                  style={{ ...secondaryButton, minHeight: 44 }}
                >
                  Never mind
                </button>
                <button
                  type="button"
                  data-glass-accent=""
                  data-glass-size="primary"
                  onClick={handleDecline}
                  disabled={submitting}
                  style={primaryButton}
                >
                  {submitting ? 'Saving…' : 'Confirm'}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              data-glass-accent=""
              onClick={() => setConfirming(true)}
              style={{ ...secondaryButton, marginTop: 14, minHeight: 44 }}
            >
              Don’t renew my plan
            </button>
          ))}
        </>
      )}
    </section>
  );
}

// =========================================================================
// EN-ROUTE LIVE MAP — Google Map with moving truck + customer pin.
//
// Rendered inside ServiceTracker when step === 3 AND both the tech's
// Bouncie position and the customer's geocode lat/lng are available
// on the tracker response. Parent ServiceTracker polls every 15s and
// passes fresh `techPosition` down; this component just animates the
// truck marker on each new prop. Falls back to null if anything's
// missing (no Maps key, no bouncie imei on tech, no geocoded customer,
// Maps script blocked) — the existing ETA card below handles the
// "no map" case.
// =========================================================================
function EnRouteLiveMap({ techPosition, customerLocation, techName, truckTitle }) {
  const mapRef = useRef(null);
  const mapInstRef = useRef(null);
  const truckMarkerRef = useRef(null);
  const customerMarkerRef = useRef(null);
  const [mapsKey, setMapsKey] = useState(null);
  const [mapReady, setMapReady] = useState(false);

  // Fetch the Maps key once on mount.
  useEffect(() => {
    api.request('/tracking/maps-key')
      .then((d) => setMapsKey(d?.key || ''))
      .catch(() => setMapsKey(''));
  }, []);

  // Load Google Maps JS once the key is in hand.
  useEffect(() => {
    if (!mapsKey) return undefined;
    if (window.google?.maps) { setMapReady(true); return undefined; }
    const existing = document.querySelector('script[data-waves-maps-loader]');
    if (existing) {
      // Another mount already owns the script tag. A finished load would have
      // window.google.maps (caught above), so wait for its 'load' — with a
      // cleanup: the tag outlives this component, and a leaked anonymous
      // handler would setState against an unmounted map on every remount.
      const onLoad = () => setMapReady(true);
      existing.addEventListener('load', onLoad);
      return () => existing.removeEventListener('load', onLoad);
    }
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(mapsKey)}`;
    script.async = true;
    script.defer = true;
    script.setAttribute('data-waves-maps-loader', '1');
    script.onload = () => setMapReady(true);
    script.onerror = () => setMapReady(false);
    document.head.appendChild(script);
  }, [mapsKey]);

  // Create map + customer marker once the script + both positions exist.
  useEffect(() => {
    if (!mapReady || !mapRef.current || !techPosition || !customerLocation) return;
    if (!mapInstRef.current) {
      const map = new window.google.maps.Map(mapRef.current, {
        center: { lat: techPosition.lat, lng: techPosition.lng },
        zoom: 13,
        disableDefaultUI: true,
        zoomControl: true,
        gestureHandling: 'cooperative',
        clickableIcons: false,
        // Hide all POI types (not just businesses) and transit so the
        // map reads as "where is my tech" rather than a cluttered city
        // map. Matches the styling used on the public /track page.
        styles: [
          { featureType: 'poi', stylers: [{ visibility: 'off' }] },
          { featureType: 'transit', stylers: [{ visibility: 'off' }] },
        ],
      });
      mapInstRef.current = map;

      // Property marker: small navy house-roof shape (was a green
      // circle). Gives a directional anchor that visually distinguishes
      // it from the moving tech pin without relying on color alone.
      customerMarkerRef.current = new window.google.maps.Marker({
        map,
        position: customerLocation,
        title: 'Your property',
        icon: {
          path: 'M -10,4 L -10,-4 L 0,-12 L 10,-4 L 10,4 Z',
          scale: 1,
          fillColor: B.glassNavy,
          fillOpacity: 1,
          strokeColor: '#fff',
          strokeWeight: 2,
        },
        zIndex: 1,
      });

      // Fit map to both points with breathing room. 80px matches the
      // /track page so the same tech vehicle pin sits ~the same
      // distance from the chrome on both surfaces.
      const bounds = new window.google.maps.LatLngBounds();
      bounds.extend({ lat: techPosition.lat, lng: techPosition.lng });
      bounds.extend(customerLocation);
      map.fitBounds(bounds, 80);
    }

    // Truck marker — Waves-blue circle on white halo. Replaces the
    // earlier rotated rectangle; the rotation telegraphed direction
    // but at the typical zoom level read as a small smudge. Circle
    // matches the /track page treatment.
    const truckPos = { lat: techPosition.lat, lng: techPosition.lng };
    if (!truckMarkerRef.current) {
      truckMarkerRef.current = new window.google.maps.Marker({
        map: mapInstRef.current,
        position: truckPos,
        // Scheduled-state reuse passes a neutral title — the default
        // en-route claim must not leak onto a card that says the customer
        // will be texted once the tech IS on the way.
        title: truckTitle || `${techName || 'Tech'} is on the way`,
        icon: {
          path: window.google.maps.SymbolPath.CIRCLE,
          scale: 11,
          fillColor: B.wavesBlue,
          fillOpacity: 1,
          strokeColor: '#fff',
          strokeWeight: 4,
        },
        zIndex: 2,
      });
    } else {
      truckMarkerRef.current.setPosition(truckPos);
    }
  }, [mapReady, techPosition, customerLocation, techName]);

  if (!techPosition || !customerLocation) return null;
  if (mapsKey === '') return null; // no Maps key configured — silently skip the map
  return (
    <div
      ref={mapRef}
      aria-label="Live tech location map"
      style={{
        width: '100%',
        height: 320,
        borderRadius: 8,
        overflow: 'hidden',
        background: B.blueLight,
        border: '1px solid #E7E2D7',
      }}
    />
  );
}

// =========================================================================
// WAVES SERVICE TRACKER — Domino's-style real-time tracker
// =========================================================================
function useLastUpdated(iso) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (!iso) {
      setText('');
      return undefined;
    }
    const tick = () => {
      const sec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (sec < 10) setText('Updated just now');
      else if (sec < 60) setText(`Updated ${sec}s ago`);
      else if (sec < 3600) setText(`Updated ${Math.floor(sec / 60)} min ago`);
      else setText(`Updated ${Math.floor(sec / 3600)}h ago`);
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => clearInterval(id);
  }, [iso]);
  return text;
}

// "N stops before yours" hero + route-dots strip (GATE_STOPS_AWAY).
// stopsAhead is null unless the gate is on AND the clamped count is within
// the display cap — null renders nothing, so gate-off behavior is
// byte-for-byte unchanged. Bare counts only, by owner ruling: the strip
// shows positions and totals, never any other customer's information.
function StopsAheadHero({ stopsAhead, routeProgress, techFirst, techApprox, customerLocation }) {
  if (stopsAhead == null) return null;
  const yourStop = routeProgress?.yourStop;
  const totalStops = routeProgress?.totalStops;
  // The truck's MEASURED position from the server — never derived from the
  // clamped count. The strip renders only when the measured position AGREES
  // with the clamped numeral: after a reorder the clamp can hold the numeral
  // at a smaller value, and a strip built from disagreeing figures would
  // fabricate "Now at stop X". The hero numeral still shows on its own.
  const truckStop = routeProgress?.currentStop;
  // While the tech is actively AT a stop, that stop is counted in BOTH
  // stopsAhead (it isn't serviced yet) and currentStop — so the expected
  // gap between yourStop and truckStop is stopsAhead exactly; between
  // stops it's stopsAhead + 1.
  const expectedGap = (routeProgress?.atStop || routeProgress?.headingToStop) ? 0 : 1;
  // One truthful phrase for BOTH the visible caption and the truck dot's
  // accessible label — a screen reader must never hear "Now at" while the
  // caption says "Heading to"/"Finished".
  const truckPhrase = routeProgress?.atStop ? 'Now at' : routeProgress?.headingToStop ? 'Heading to' : 'Finished';
  const stripConsistent = yourStop != null && totalStops != null
    && Number.isFinite(truckStop)
    && (yourStop - truckStop - expectedGap) === stopsAhead;
  const started = stripConsistent && truckStop >= 1;

  const dot = (bg, fg, iconName, size, label) => (
    <div style={{
      width: size, height: size, borderRadius: '50%', background: bg,
      display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    }} aria-label={label}>
      <Icon name={iconName} size={Math.round(size * 0.55)} style={{ color: fg }} />
    </div>
  );
  const seg = (color) => (
    <div style={{ flex: 1, height: 2, background: color, minWidth: 8 }} />
  );
  const betweenStops = [];
  if (stripConsistent) {
    for (let s = truckStop + 1; s < yourStop; s += 1) betweenStops.push(s);
  }

  return (
    <div style={{ marginTop: 16 }}>
      {stopsAhead > 0 ? (
        <>
          <div style={{ fontSize: 16, color: B.textBody }}>
            {started ? `${techFirst} is out on the route —` : `${techFirst}'s route today —`}
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 2 }}>
            <span style={{
              fontFamily: FONTS.display, fontSize: 54, lineHeight: 1,
              color: B.glassNavy, letterSpacing: '0.02em',
            }}>
              {stopsAhead}
            </span>
            <span style={{ fontSize: 19, fontWeight: 600, color: B.glassNavy }}>
              {stopsAhead === 1 ? 'stop before yours' : 'stops before yours'}
            </span>
          </div>
        </>
      ) : (
        <div style={{
          fontFamily: FONTS.display, fontSize: 32, lineHeight: 1.1,
          color: B.glassNavy, letterSpacing: '0.02em',
        }}>
          You&apos;re next
        </div>
      )}

      {stripConsistent && (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {started && (
              <>
                {dot(B.wavesBlue, B.white, 'check', 22, 'Completed stops')}
                {seg(B.wavesBlue)}
              </>
            )}
            {dot(B.glassNavy, B.white, 'truck', 28, started ? `${truckPhrase} stop ${truckStop}` : 'Route starting soon')}
            {betweenStops.map((s) => (
              <Fragment key={s}>
                {seg(B.grayLight)}
                <div style={{
                  width: 20, height: 20, borderRadius: '50%', flexShrink: 0,
                  border: `1.5px solid ${B.grayLight}`, color: B.textCaption,
                  fontSize: 14, fontWeight: 700, display: 'flex',
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  {s}
                </div>
              </Fragment>
            ))}
            {seg(B.grayLight)}
            {dot(B.yellow, B.glassNavy, 'home', 28, `Your stop: ${yourStop}`)}
          </div>
          <div style={{
            display: 'flex', justifyContent: 'space-between', marginTop: 8,
            fontSize: 14, color: B.textCaption,
          }}>
            {/* Three truthful labels: "Now at" only while physically AT a
                stop, "Heading to" while merely driving to it, "Finished"
                between stops. */}
            <span>{started
              ? <>{truckPhrase} <strong style={{ color: B.glassNavy }}>stop {truckStop} of {totalStops}</strong></>
              : 'Route starts soon'}</span>
            <span style={{ fontWeight: 700, color: B.glassNavy }}>You&apos;re stop {yourStop}</span>
          </div>
        </div>
      )}

      {/* Approximate route map: the truck's ~1km-rounded position (server
          rounds — precise coords mid-route would disclose another
          customer's address) + this property. Precise live tracking stays
          an en-route-only feature. */}
      {/* Both points need FINITE lat AND lng — partial geocodes exist and
          a null lng would center the map at longitude 0 / throw in Maps. */}
      {Number.isFinite(techApprox?.lat) && Number.isFinite(techApprox?.lng)
        && Number.isFinite(customerLocation?.lat) && Number.isFinite(customerLocation?.lng) && (
        <div style={{ marginTop: 14 }}>
          <EnRouteLiveMap
            techPosition={techApprox}
            customerLocation={customerLocation}
            techName={techFirst}
            truckTitle={`${techFirst}'s approximate location`}
          />
          <div style={{ fontSize: 14, color: B.textCaption, marginTop: 6 }}>
            Approximate location — updates as {techFirst} works the route.
          </div>
        </div>
      )}
    </div>
  );
}

// One "Before your tech arrives" row. A warning row that has somewhere to go
// (add the gate code, set the pet plan) is a button that opens My Property at that section.
function TrackerChecklistRow({ item, interactive }) {
  const rowStyle = {
    display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6,
    borderLeft: item.ok ? 'none' : `2px solid ${B.orange}`,
    paddingLeft: item.ok ? 0 : 8,
  };
  const body = (
    <>
      <Icon name={item.icon} size={16} strokeWidth={1.75} style={{ flexShrink: 0 }} />
      <span style={{ fontSize: 14, fontWeight: item.ok ? 400 : 600, color: item.ok ? B.textBody : B.navy, lineHeight: 1.4 }}>{item.text}</span>
    </>
  );
  // Not interactive when the row does not describe the shown house (a secondary property): My Property
  // there is a notice about the primary address, with no editor for this visit's house.
  if (item.ok || !interactive || typeof item.onTap !== 'function') return <div style={rowStyle}>{body}</div>;
  return (
    <button type="button" onClick={item.onTap} style={{
      ...rowStyle, width: '100%', minHeight: 44, boxSizing: 'border-box', background: 'none',
      borderTop: 0, borderRight: 0, borderBottom: 0, cursor: 'pointer', textAlign: 'left', font: 'inherit',
    }}>
      {body}
      <Icon name="chevronRight" size={16} strokeWidth={2} style={{ flexShrink: 0, marginLeft: 'auto' }} />
    </button>
  );
}

// A missed or cancelled visit says "Reschedule any time", so it carries the button. The tracker
// read has no reschedule link of its own: use one if the data ever has it, otherwise open the
// request form, opened fresh as a schedule change that names this visit.
// The form values for a fresh schedule-change request naming the missed or cancelled visit. Every field is
// set, so the overlay never shows a draft the customer dismissed earlier (the same handoff Photo ID uses).
function trackerReschedulePrefill(tracker) {
  const when = tracker?.service?.date ? fmtDate(tracker.service.date, { month: 'short', day: 'numeric' }) : '';
  const what = tracker?.service?.type || 'service';
  const outcome = tracker?.state === 'no_show' ? 'was missed' : 'was cancelled';
  return { category: 'schedule_change', note: `Please reschedule my ${what} visit${when ? ` on ${when}` : ''}, which ${outcome}.`, location: '', photos: [], photoIdSource: null };
}

function TrackerRescheduleButton({ tracker, onReschedule }) {
  const style = { ...PORTAL_PRIMARY_ACTION, width: '100%', minHeight: 48, marginTop: 16, boxSizing: 'border-box', textDecoration: 'none', textTransform: 'none' };
  if (tracker?.rescheduleUrl) {
    return <PortalSpaLink href={tracker.rescheduleUrl} data-glass-accent="" data-glass-size="primary" style={style}>Reschedule</PortalSpaLink>;
  }
  if (typeof onReschedule !== 'function') return null;
  return <button type="button" onClick={() => onReschedule(trackerReschedulePrefill(tracker))} data-glass-accent="" data-glass-size="primary" style={style}>Reschedule</button>;
}

function ServiceTracker({ currentEntry = null, savedScope = false, selectedProperty = null, onSavedScopeUnavailable = null, onOpenAccess, onOpenPets, onReschedule }) {
  const [tracker, setTracker] = useState(null);
  const trackerRef = useRef(null);
  trackerRef.current = tracker;
  const [loading, setLoading] = useState(true);
  const [reportRefreshing, setReportRefreshing] = useState(false);
  const reportRefreshAttemptRef = useRef(0);
  const portalRead = usePortalRefresh();
  const registerPortalRead = portalRead?.register;
  const { preview: reportPreview, openPagePreview: openReportPage, openPdfPreview: openReportPdf, closePreview: closeReportPreview } = useReportPreview(
    () => showCustomerAlert('Could not open this report. Please try again.'),
    homeReportKey(tracker?.id, tracker?.serviceSummary, selectedProperty || currentEntry?.id),
  );
  const trackerSeqRef = useRef(0);
  // Saved-property scope (GATE_APP_PROPERTY_SCOPE): the tracker reads echo the
  // selection they were scoped to. A poll that comes back scoped to another
  // house than this tab shows (the selected house was retired mid-session;
  // the server fell back to the primary) must not adopt that house's tracker
  // (uncapped codex r1m P1) — drop it and re-read the property list, exactly
  // like the schedule reads. Refs: the poll callback is stable.
  const scopeRef = useRef({ entry: null, saved: false, named: false, refresh: null });
  scopeRef.current = { entry: currentEntry, saved: savedScope, named: (selectedProperty && selectedProperty.propertyId) || null, refresh: onSavedScopeUnavailable };
  // The arrival checklist's gate-code and pet-plan rows come from
  // /property/preferences, which is keyed by the CUSTOMER — they describe the
  // profile's PRIMARY address. Under a NON-primary saved selection they are
  // neither fetched nor shown (uncapped codex r1s P1): "Gate code on file"
  // for house A must not render on house B's tracker. The generic prep
  // reminders stay. Shown only once the selected entry is CONFIRMED the
  // profile's primary (or a row-less profile entry): a selection with NO
  // listed entry (another tab switched to a newly added house and the list
  // reload failed, so the old list was retained; a house retired mid-session)
  // is withheld too (uncapped codex r1z P1) — same rule as DashboardTab's
  // entryConfirmedPrimary. Profile mode (no selection, no saved entries)
  // shows them as today.
  const entryConfirmedPrimary = !!currentEntry && (currentEntry.isPrimaryProperty === true || !currentEntry.propertyId);
  const profileFactsApply = !(selectedProperty || savedScope) || entryConfirmedPrimary;
  const profileFactsRef = useRef(profileFactsApply);
  profileFactsRef.current = profileFactsApply;
  const adoptTracker = useCallback((d, expectedStopId = null) => {
    const { entry, saved, named, refresh } = scopeRef.current;
    if (scopeEchoMismatch(d?.propertyScope, entry, saved, named)) {
      setTracker(null);
      if (typeof refresh === 'function') Promise.resolve(refresh()).catch(() => {});
      return;
    }
    if (expectedStopId != null && String(d?.tracker?.id) !== String(expectedStopId)) return;
    setTracker(d?.tracker ?? null);
  }, []);

  const fetchTracker = useCallback(() => {
    const seq = ++trackerSeqRef.current;
    return api.getActiveTracker()
      .then(d => { if (seq !== trackerSeqRef.current) return; adoptTracker(d); setLoading(false); })
      .catch(() => { if (seq === trackerSeqRef.current) setLoading(false); });
  }, [adoptTracker]);

  useEffect(() => {
    const seq = ++trackerSeqRef.current;
    api.getTodayTracker()
      .then(d => { if (seq !== trackerSeqRef.current) return; adoptTracker(d); setLoading(false); })
      .catch(() => { if (seq === trackerSeqRef.current) fetchTracker(); });
  }, [fetchTracker, adoptTracker]);
  const { weather, propertyPrefs } = useTrackerContext(Boolean(tracker), profileFactsApply);

  // 'none' | step number — derived so the interval effect keys on the PHASE,
  // not the tracker object identity (which changes on every poll).
  const trackerPhase = tracker ? tracker.currentStep : 'none';
  useTrackerPolling(trackerPhase, fetchTracker);

  const withdrawCompletionReport = useCallback((displayedTrackerId) => {
    setTracker(current => {
      if (!current?.serviceSummary || String(current.id) !== String(displayedTrackerId)) return current;
      // Keep the completed-stop status, but discard every report-derived
      // field immediately. homeReportKey then closes an open native preview.
      return {
        ...current,
        serviceSummary: {
          customerSummary: null,
          reportUrl: null,
          reportPdfUrl: null,
          reportPending: false,
          reportWithheld: true,
          reportAvailable: false,
        },
      };
    });
  }, []);

  const revalidateCompletedTracker = useCallback(({ preserveOnMissing = false, showBusy = false } = {}) => {
    const displayedTracker = trackerRef.current;
    if (!displayedTracker || displayedTracker.currentStep !== 7 || displayedTracker.state !== 'complete') {
      return Promise.resolve();
    }
    const displayedTrackerId = displayedTracker.id;
    const reportWasVisible = Boolean(displayedTracker.serviceSummary
      && !displayedTracker.serviceSummary.reportPending
      && !displayedTracker.serviceSummary.reportWithheld
      && displayedTracker.serviceSummary.reportAvailable !== false);
    const seq = ++trackerSeqRef.current;
    const busyAttempt = showBusy ? ++reportRefreshAttemptRef.current : null;
    if (showBusy) setReportRefreshing(true);
    let timer;
    return Promise.race([
      api.getTodayTracker(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Report refresh timed out')), READ_TIMEOUT_MS);
      }),
    ])
      .then(d => {
        if (seq !== trackerSeqRef.current) return;
        adoptTracker(d, preserveOnMissing ? displayedTrackerId : null);
      })
      .catch(error => {
        if (seq !== trackerSeqRef.current) return;
        const denied = error?.status === 401 || error?.status === 403 || error?.sessionExpired;
        if (denied || reportWasVisible) withdrawCompletionReport(displayedTrackerId);
      })
      .finally(() => {
        clearTimeout(timer);
        if (showBusy && busyAttempt === reportRefreshAttemptRef.current) setReportRefreshing(false);
      });
  }, [adoptTracker, withdrawCompletionReport]);

  // Terminal trackers stop the 15-second poll, but report permission can
  // still change while Home remains mounted. Join the portal refresh cycle so
  // reconnect/focus/pull refreshes withdraw stale excerpts, links and previews.
  useEffect(() => {
    if (typeof registerPortalRead !== 'function') return undefined;
    return registerPortalRead(() => revalidateCompletedTracker());
  }, [registerPortalRead, revalidateCompletedTracker]);

  // A provider-wide authorization eviction (a 401 or 403 on any read) clears
  // every reader. The completed tracker withdraws its excerpt, links and open
  // preview at once and cancels any pending completion read.
  const registerPortalInvalidation = portalRead?.enabled ? portalRead.registerInvalidation : null;
  const getPortalEpoch = portalRead?.enabled ? portalRead.getInvalidationEpoch : null;
  useEffect(() => {
    if (typeof registerPortalInvalidation !== 'function') return undefined;
    const key = 'home-completed-tracker';
    return registerPortalInvalidation(key, getPortalEpoch?.(key), () => {
      trackerSeqRef.current += 1;
      const displayed = trackerRef.current;
      if (displayed?.currentStep === 7 && displayed?.state === 'complete') withdrawCompletionReport(displayed.id);
    });
  }, [registerPortalInvalidation, getPortalEpoch, withdrawCompletionReport]);

  const lastReportedAt = tracker?.techPosition?.lastReportedAt || tracker?.techPosition?.updatedAt;
  const lastUpdated = useLastUpdated(lastReportedAt);

  if (loading || !tracker) return null;

  const step = tracker.currentStep;
  const techName = tracker.technician?.name || 'Your tech';
  const techFirst = techName.split(' ')[0];
  const techInitials = tracker.technician?.initials || '?';
  const svcType = tracker.service?.type || 'Service';
  const eta = tracker.etaMinutes;
  const notes = tracker.liveNotes || [];
  const summary = tracker.serviceSummary;
  const refreshPendingReport = () => {
    // Completion lives on /today after /active stops returning terminal
    // visits. Only refresh the report for the stop already on screen: a
    // different or missing visit must not swap or clear the completed card.
    void revalidateCompletedTracker({ preserveOnMissing: true, showBusy: true });
  };
  const serviceDescription = tracker.service?.summary;
  const office = tracker.office || { name: 'Waves Pest Control', phone: '(941) 297-5749', area: 'Southwest Florida' };
  const isLawn = svcType.toLowerCase().includes('lawn') || svcType.toLowerCase().includes('turf');
  const isPest = svcType.toLowerCase().includes('pest');
  const isMosquito = svcType.toLowerCase().includes('mosquito');
  const isTermite = svcType.toLowerCase().includes('termite');

  const fmtTime = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };
  const window = tracker.service?.windowStart ? `${fmtTime(tracker.service.windowStart)} – ${fmtTime(arrivalWindowEnd(tracker.service.windowStart))}` : 'today';
  const stepTs = tracker.steps[step - 1]?.completedAt;
  const etaSource = tracker.etaSource || tracker.techPosition?.eta?.source;
  const etaDisplay = eta == null ? '—' : eta < 1 ? 'Now' : Math.round(eta);
  const hasLiveMap = !!(tracker.techPosition && tracker.customerLocation);

  // Estimated completion
  const avgDurations = { lawn: 45, pest: 35, mosquito: 25, termite: 60 };
  const svcDuration = isLawn ? avgDurations.lawn : isPest ? avgDurations.pest : isMosquito ? avgDurations.mosquito : isTermite ? avgDurations.termite : 40;
  const estComplete = step >= 4 && step < 6 && tracker.steps[3]?.completedAt
    ? new Date(new Date(tracker.steps[3].completedAt).getTime() + svcDuration * 60000)
    : null;

  // Status pill: maps the 7-step internal model to the 5-state UI
  // taxonomy used on the public /track/<token> page so authenticated
  // and public customers see the same status vocabulary.
  // Distance-driven sub-states for en route (Nearby / Arriving now)
  // pull from tracker.techPosition.eta.distanceMiles when available.
  const distMi = tracker.techPosition?.eta?.distanceMiles;
  const status = (() => {
    if (tracker.state === 'no_show') return { label: 'Missed visit', color: B.orange };
    // The API maps track_state='cancelled' to step 7 with state:'cancelled' —
    // it must not fall into the completion branch below.
    if (tracker.state === 'cancelled') return { label: 'Visit cancelled', color: B.orange };
    if (step === 7) return { label: 'Service complete', color: B.glassNavy };
    if (step >= 4) {
      if (step === 6) return { label: 'Finishing up', color: B.glassNavy };
      if (step === 5) return { label: 'Servicing now', color: B.glassNavy };
      return { label: 'On property', color: B.glassNavy };
    }
    if (step === 3) {
      if (distMi != null && distMi < 0.3) return { label: 'Arriving now', color: B.glassNavy };
      if (distMi != null && distMi < 3)   return { label: 'Nearby',       color: B.wavesBlue };
      return { label: 'On the way', color: B.wavesBlue };
    }
    if (step === 2) return { label: 'Confirmed', color: B.wavesBlue };
    return { label: 'Scheduled', color: B.wavesBlue };
  })();

  const cardBase = {
    background: B.white,
    borderRadius: 8,
    padding: 20,
    border: '1px solid #E7E2D7',
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
  };
  const subCardBase = {
    background: B.white,
    borderRadius: 8,
    padding: '14px 16px',
    border: `1px solid ${B.slate200 || '#E2E8F0'}`,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
  };
  // Checklist rows are single-line: long pet plans cut at a word boundary
  // with an ellipsis, never mid-word ("…during service. Plea").
  const petPlanRaw = propertyPrefs?.petsSecuredPlan || propertyPrefs?.petSecuredPlan || '';
  const petPlanShort = petPlanRaw.length <= 40
    ? petPlanRaw
    : `${petPlanRaw.slice(0, 40).replace(/\s+\S*$/, '').replace(/[.,;:]$/, '')}…`;

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 12,
    }}>
      {reportPreview && <DocumentPreviewOverlay preview={reportPreview} onClose={closeReportPreview} onError={() => showCustomerAlert('Could not save this report. Please try again.')} />}
      {/* Status pill + weather strip. The pill is the authoritative
          state read; the weather chip is informational context.
          Replaces the gradient header + 6-step chevron bar. */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div style={{
          display: 'inline-block',
          fontSize: 14, fontWeight: 700,
          letterSpacing: 0, textTransform: 'uppercase',
          color: status.color, background: `${status.color}1A`,
          padding: '6px 12px', borderRadius: 8,
          border: `1px solid ${status.color}33`,
        }}>
          <span style={{
            display: 'inline-block', width: 6, height: 6, borderRadius: '50%',
            background: status.color, marginRight: 8, verticalAlign: 'middle',
          }} />
          {status.label}
        </div>
        {(weather || (tracker.rainChance != null && tracker.rainChance >= 40)) && (
          <div style={{ fontSize: 14, color: B.textBody, fontFamily: FONTS.ui, textAlign: 'right' }}>
            {weather && <>{weather.temp}°F</>}
            {/* Rain chip (tracker.rainChance): at ≥40% show the specific
                chance; otherwise fall back to the forecast-string caption. */}
            {tracker.rainChance != null && tracker.rainChance >= 40 ? (
              <div style={{ fontSize: 14, color: B.textCaption, marginTop: 2 }}>
                {tracker.rainChance}% chance of rain — your tech may adjust timing if needed
              </div>
            ) : weather?.forecast?.toLowerCase().includes('rain') && (
              <div style={{ fontSize: 14, color: B.textCaption, marginTop: 2 }}>Rain possible — tech may adjust timing</div>
            )}
          </div>
        )}
      </div>

      {/* Main state card. Content depends on step; chrome is constant —
          a data-glass card so the tracker matches the portal's frosted
          material (the inline white background is the print/no-theme
          fallback only). */}
      <div data-glass="card" style={cardBase}>
        {/* Step 1-2: Scheduled / Confirmed message */}
        {step <= 2 && (
          <>
            <div style={{
              fontSize: 22, fontWeight: 700,
              lineHeight: 1.25, color: B.glassNavy,
            }}>
              Your {svcType.toLowerCase()} is {step === 2 ? 'confirmed' : 'booked'}{tracker.service?.windowStart ? ` for ${window}` : ''}.
            </div>
            <StopsAheadHero
              stopsAhead={tracker.stopsAhead}
              routeProgress={tracker.routeProgress}
              techFirst={techFirst}
              techApprox={tracker.techApprox}
              customerLocation={tracker.customerLocation}
            />
            <div style={{ fontSize: 16, color: B.textBody, marginTop: 12, lineHeight: 1.5 }}>
              You'll get a text as soon as {techFirst} is on the way.
            </div>
          </>
        )}

        {/* Step 3: EN ROUTE — Anton ETA hero + map + tech block + contact CTA */}
        {step === 3 && (
          <>
            <div>
              <div style={{ fontSize: 16, color: B.textBody, marginBottom: 4 }}>
                {techName} arrives in
              </div>
              <div style={{
                fontFamily: FONTS.display,
                fontSize: 'clamp(56px, 14vw, 88px)',
                fontWeight: 700,
                color: B.glassNavy,
                lineHeight: 1,
                letterSpacing: 0,
                display: 'flex',
                alignItems: 'baseline',
                gap: 12,
              }}>
                <span>{etaDisplay}</span>
                {eta != null && eta >= 1 && (
                  <span style={{
                    fontSize: 22, color: B.textCaption,
                    fontFamily: FONTS.body, fontWeight: 600, letterSpacing: 0,
                  }}>min</span>
                )}
              </div>
              {etaSource === 'haversine' && (
                <div style={{ fontSize: 14, color: B.textCaption, marginTop: 8 }}>
                  Estimated based on distance
                </div>
              )}
            </div>
            {hasLiveMap ? (
              <>
                <EnRouteLiveMap
                  techPosition={tracker.techPosition}
                  customerLocation={tracker.customerLocation}
                  techName={techName}
                />
                {lastUpdated && (
                  <div style={{
                    fontSize: 14, color: B.textCaption,
                    marginTop: 10, textAlign: 'right',
                  }}>
                    {lastUpdated}{tracker.techPosition?.stale ? ' · GPS reconnecting' : ''}
                  </div>
                )}
              </>
            ) : (
              <div style={{
                marginTop: 20, padding: 14, background: B.blueSurface || B.blueLight,
                borderRadius: 8, fontSize: 14, color: B.textBody,
              }}>
                {techFirst} is on the way. We'll update once GPS reconnects.
              </div>
            )}
          </>
        )}

        {/* Step 4-6: ON PROPERTY / IN PROGRESS / WRAPPING UP */}
        {step >= 4 && step < 7 && (
          <>
            <div style={{
              fontSize: 22, fontWeight: 700,
              lineHeight: 1.25, color: B.glassNavy,
            }}>
              {techName} is {step === 6 ? 'wrapping up' : step === 5 ? 'servicing your property' : 'on your property'}.
            </div>
            {estComplete && (
              <div style={{ fontSize: 16, color: B.textBody, marginTop: 10, lineHeight: 1.5 }}>
                Estimated done at {estComplete.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.
              </div>
            )}
          </>
        )}

        {/* Step 7: NO-SHOW (terminal; status='no_show' maps to step 7 but
            must not read as a completed visit) */}
        {step === 7 && tracker.state === 'no_show' && (
          <>
            <div style={{
              fontSize: 22, fontWeight: 700,
              lineHeight: 1.25, color: B.glassNavy,
            }}>
              We missed you.
            </div>
            <div style={{ fontSize: 16, color: B.textBody, marginTop: 8 }}>
              We weren't able to complete your {svcType.toLowerCase()} today. Reschedule any time and we'll find a slot that works for you.
            </div>
            <TrackerRescheduleButton tracker={tracker} onReschedule={onReschedule} />
          </>
        )}

        {/* Step 7: CANCELLED — no service happened, so no thank-you or
            completion time (which would read cancelled_at as a finish). */}
        {step === 7 && tracker.state === 'cancelled' && (
          <>
            <div style={{
              fontSize: 22, fontWeight: 700,
              lineHeight: 1.25, color: B.glassNavy,
            }}>
              This visit was cancelled.
            </div>
            <div style={{ fontSize: 16, color: B.textBody, marginTop: 8 }}>
              No service was performed. Reschedule any time and we&apos;ll get you back on the calendar.
            </div>
            <TrackerRescheduleButton tracker={tracker} onReschedule={onReschedule} />
          </>
        )}

        {/* Step 7: COMPLETE */}
        {step === 7 && tracker.state !== 'no_show' && tracker.state !== 'cancelled' && (
          <>
            <div style={{
              fontSize: 22, fontWeight: 700,
              lineHeight: 1.25, color: B.glassNavy,
            }}>
              Thanks for choosing Waves.
            </div>
            <div style={{ fontSize: 16, color: B.textBody, marginTop: 8 }}>
              {svcType} completed{stepTs ? ` at ${new Date(stepTs).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : ''}.
            </div>
          </>
        )}

        {/* Tech block (steps 2+) — name + service-type pill */}
        {step >= 2 && step < 7 && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 14,
            marginTop: 20, paddingTop: 16,
            borderTop: `1px solid ${B.offWhite}`,
          }}>
            {tracker.technician?.photoUrl ? (
              <img
                src={tracker.technician.photoUrl}
                alt={tracker.technician?.firstName || techName}
                referrerPolicy="no-referrer"
                style={{
                  width: 56, height: 56, borderRadius: '50%',
                  objectFit: 'cover', border: `2px solid ${B.offWhite}`, flexShrink: 0,
                }}
              />
            ) : (
              <div style={{
                width: 56, height: 56, borderRadius: '50%',
                background: B.glassNavy, color: '#fff',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 22, fontWeight: 700, flexShrink: 0,
              }}>{techInitials}</div>
            )}
            <div>
              <div style={{ fontSize: 18, fontWeight: 700, color: B.navy, lineHeight: 1.2 }}>{techName}</div>
              <div style={{ fontSize: 14, color: B.textCaption, marginTop: 4 }}>{svcType}</div>
            </div>
          </div>
        )}

        {/* Service meta — type + window + tech timestamp */}
        <div style={{
          marginTop: 16, paddingTop: 16,
          borderTop: `1px solid ${B.offWhite}`,
        }}>
          <div style={{ fontSize: 14, color: B.textCaption, marginBottom: 4 }}>Today's visit</div>
          <div style={{ fontSize: 16, fontWeight: 600, color: B.navy }}>{svcType}</div>
          {serviceDescription && (
            <div style={{ fontSize: 16, color: B.textBody, marginTop: 6, lineHeight: 1.5 }}>
              {serviceDescription}
            </div>
          )}
          {tracker.service?.windowStart && (
            <div style={{ fontSize: 14, color: B.textBody, marginTop: 6 }}>{window}</div>
          )}
          {stepTs && step < 7 && (
            <div style={{ fontSize: 14, color: B.textCaption, marginTop: 4 }}>
              {techFirst} · {new Date(stepTs).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
            </div>
          )}
          {tracker.trackUrl && (
            <PortalSpaLink
              href={tracker.trackUrl}
              style={{
                display: 'inline-flex', alignItems: 'center',
                fontSize: 14, color: B.glassNavy, fontWeight: 700,
                marginTop: 10, textDecoration: 'none',
              }}
            >
              Open live tracking page
            </PortalSpaLink>
          )}
        </div>

        {/* Text Waves CTA — only EN ROUTE. Same pattern as
            /track/<token>: SMS to office.phone (per-office). */}
        {step === 3 && office?.phone && (
          <a
            href={`sms:${office.phone.replace(/\D/g, '')}`}
            data-glass-accent="" data-glass-size="primary" style={{
              ...PORTAL_PRIMARY_ACTION,
              width: '100%',
              minHeight: 48,
              marginTop: 20,
              boxSizing: 'border-box',
              textDecoration: 'none',
              textTransform: 'none',
            }}
          >
            Text Waves
          </a>
        )}
      </div>

      {/* Pre-arrival checklist — richer than /track's because it
          consults the customer's actual property prefs and service
          type. Shown until the tech is fully servicing (step 5+). */}
      {step < 5 && (
        <div data-glass="soft" style={subCardBase}>
          <div style={{ fontSize: 16, fontWeight: 600, color: B.glassNavy, marginBottom: 8 }}>Before your tech arrives</div>
          {[
            ...(profileFactsApply ? [
              propertyPrefs?.neighborhoodGateCode || propertyPrefs?.propertyGateCode
                ? { icon: 'checkCircle', text: 'Gate code on file', ok: true }
                : { icon: 'warning', text: 'No gate code on file', ok: false, onTap: onOpenAccess },
            ] : []),
            profileFactsApply && propertyPrefs?.petCount > 0 && (propertyPrefs?.petsSecuredPlan || propertyPrefs?.petSecuredPlan)
              ? { icon: 'checkCircle', text: `Pet plan: ${petPlanShort}`, ok: true }
              : { icon: 'warning', text: 'Secure pets before tech arrives', ok: false, onTap: onOpenPets },
            { icon: 'unlock', text: 'Ensure gates are unlocked', ok: true },
            ...(isLawn ? [
              { icon: 'droplet', text: 'Turn off irrigation 24hrs before', ok: true },
              { icon: 'leaf', text: "Don't mow 3 days before/after", ok: true },
            ] : []),
            ...(isPest ? [
              { icon: 'home', text: 'Clear counters and baseboards', ok: true },
              { icon: 'fish', text: 'Cover fish tanks and pet bowls', ok: true },
            ] : []),
            ...(isMosquito ? [
              { icon: 'droplet', text: 'Remove standing water', ok: true },
              { icon: 'checkCircle', text: 'Exterior only — no indoor prep', ok: true },
            ] : []),
            ...(isTermite ? [
              { icon: 'home', text: 'Clear access to garage/attic', ok: true },
            ] : []),
          ].map((item, i) => (
            <TrackerChecklistRow key={i} item={item} interactive={profileFactsApply} />
          ))}
        </div>
      )}

      {/* Live notes from tech, if any */}
      {notes.length > 0 && (
        <div data-glass="soft" style={subCardBase}>
          <div style={{
            fontSize: 14, fontWeight: 700, letterSpacing: 0,
            textTransform: 'uppercase', color: B.wavesBlue, marginBottom: 8,
          }}>Live updates</div>
          {notes.map((n, i) => (
            <div key={i} style={{ display: 'flex', gap: 10, marginBottom: i < notes.length - 1 ? 8 : 0 }}>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 12, flexShrink: 0 }}>
                <div style={{ width: 8, height: 8, borderRadius: '50%', background: B.wavesBlue, marginTop: 4 }} />
                {i < notes.length - 1 && <div style={{ width: 1.5, flex: 1, background: B.bluePale, marginTop: 2 }} />}
              </div>
              <div>
                <div style={{ fontSize: 15, color: B.navy, fontWeight: 500, lineHeight: 1.4 }}>{n.note}</div>
                <div style={{ fontSize: 14, color: B.textCaption, marginTop: 2 }}>
                  {new Date(n.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Office card — Call / Text. Always shown; the CTA above
          covers en-route specifically, this is the always-available
          contact path. */}
      <div data-glass="soft" style={subCardBase}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: B.navy }}>{office.name}</div>
          <div style={{ fontSize: 14, color: B.textCaption }}>Open 24 hrs</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <a
            href={`tel:${office.phone.replace(/\D/g, '')}`}
            data-glass-accent="" data-glass-size="primary" style={{ ...PORTAL_PRIMARY_ACTION, flex: 1, padding: '12px 16px', fontSize: 14, textDecoration: 'none', borderRadius: 10, boxShadow: 'none' }}
          >Call</a>
          <a
            href={`sms:${office.phone.replace(/\D/g, '')}`}
            data-glass-accent="" data-glass-size="primary" style={{ ...PORTAL_PRIMARY_ACTION, flex: 1, padding: '12px 16px', fontSize: 14, textDecoration: 'none', borderRadius: 10, boxShadow: 'none' }}
          >Text</a>
        </div>
      </div>

      {/* Completion summary at step 7 — never for a cancelled visit, where
          any summary data would describe work that didn't happen */}
      {step === 7 && tracker.state === 'complete' && summary && !summary.reportWithheld && (
        <div data-glass="soft" style={{ ...subCardBase, background: GLASS_SUBTLE, borderColor: '#E7E2D7' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 8, background: PORTAL_SHELL.soft, border: `1px solid ${PORTAL_SHELL.softBorder}`, color: B.glassNavy, fontSize: 14, fontWeight: 700, marginLeft: -10, marginBottom: 8 }}><Icon name="clipboard" size={14} strokeWidth={2} />Service summary</div>
          {summary.customerSummary && (
            <div style={{ fontSize: 15, color: B.textBody, lineHeight: 1.55, marginBottom: 12 }}>
              {summary.customerSummary}
            </div>
          )}
          {summary.productsApplied?.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 14, color: B.textBody, fontWeight: 600, marginBottom: 6 }}>Products</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {summary.productsApplied.map((p, i) => (
                  <span key={i} style={{ fontSize: 14, padding: '4px 10px', borderRadius: 6, background: B.white, color: B.navy, fontWeight: 600 }}>{p}</span>
                ))}
              </div>
            </div>
          )}
          {summary.areasTreated?.length > 0 && (
            <div style={{ fontSize: 15, color: B.textBody, marginBottom: 8 }}>
              <strong>Areas:</strong> {summary.areasTreated.join(' · ')}
            </div>
          )}
          {summary.recommendations && (
            <div style={{ fontSize: 15, color: B.textBody, fontStyle: 'italic' }}>{summary.recommendations}</div>
          )}
          {summary.nextVisitDate && !Number.isNaN(parseDate(summary.nextVisitDate).getTime()) && (
            <div style={{ fontSize: 14, color: B.wavesBlue, fontWeight: 600, marginTop: 8 }}>
              Next visit: {parseDate(summary.nextVisitDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
            </div>
          )}
          {summary.reportUrl ? (
            isNativeApp() ? (
              <button
                type="button"
                data-glass-accent=""
                style={{ ...PORTAL_PRIMARY_ACTION, width: '100%', minHeight: 46, marginTop: 12 }}
                onClick={() => {
                  const reportUrl = portalHomeReportUrl(summary.reportUrl);
                  const pdfCandidate = summary.reportPdfUrl;
                  const pdfUrl = pdfCandidate && !String(pdfCandidate).startsWith('/report/')
                    ? resolveApiAssetUrl(pdfCandidate)
                    : null;
                  openReportPage({
                    id: tracker.id,
                    title: `Visit Report — ${svcType}`,
                    fileName: `Service_Report_${tracker.service?.date || 'Today'}.pdf`,
                    ...(pdfUrl ? { pdfUrl } : {}),
                  }, reportUrl);
                }}
              >
                View today&apos;s report
              </button>
            ) : (
              <PortalSpaLink
                href={portalHomeReportUrl(summary.reportUrl)}
                data-glass-accent=""
                style={{ ...PORTAL_PRIMARY_ACTION, display: 'flex', width: '100%', minHeight: 46, marginTop: 12, boxSizing: 'border-box', textDecoration: 'none' }}
              >
                View today&apos;s report
              </PortalSpaLink>
            )
          ) : summary.reportPdfUrl ? (
            <button
              type="button"
              data-glass-accent=""
              style={{ ...PORTAL_PRIMARY_ACTION, width: '100%', minHeight: 46, marginTop: 12 }}
              onClick={() => {
                const url = resolveApiAssetUrl(summary.reportPdfUrl);
                const doc = { id: tracker.id, title: 'Service report', fileName: 'Waves_Service_Report.pdf', pdfUrl: url };
                if (isNativeApp() && nativePlatform() !== 'android') { openReportPdf(doc, url); return; }
                downloadAuthedPdf(url, doc.fileName).catch(() => {
                  showCustomerAlert('Could not open this report. Please try again.');
                });
              }}
            >
              View today&apos;s report
            </button>
          ) : summary.reportPending ? (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 14, color: B.textCaption, lineHeight: 1.45 }}>Your report is still being prepared.</div>
              <button
                type="button"
                disabled={reportRefreshing}
                style={{ ...PORTAL_SECONDARY_ACTION, minHeight: 44, marginTop: 8 }}
                onClick={refreshPendingReport}
              >
                {reportRefreshing ? 'Checking...' : 'Check for report'}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

// =========================================================================
// REFER & EARN TAB
// =========================================================================
const PENDING_REFERRAL_STATUSES = ['pending', 'contacted', 'estimated', 'sms_failed'];

// GATE_REFERRAL_STEP2 words for the Refer tab (owner 2026-11-21): the friend's benefit is an account credit after the
// first plan service. The server sends annualCap only while the program is on Step 2, with friendReward in dollars (the
// live Referee Discount setting). Every field is null when the tab must keep today's words: Step 2 off, or the server
// confirms no amount for that line (friend amount 0, member at the yearly limit, program paused). Both credits post at
// the friend's first performed recurring plan service, so every line says "first plan service" (not "paid", not any
// one-time service).
function referTabStep2Words({ data, rewardPerReferral, earnsCredit, money, shareLink }) {
  if (data?.annualCap == null) return { heading: null, intro: null, limitLine: null, earnStep: null, shareText: null };
  const friendReward = Number(data.friendReward) || 0;
  const cap = Number(data.annualCap);
  // A member at the yearly limit reads how many credits the year brought, and that the note still comes. A paused
  // program promises nothing (the server then sends programPaused and every amount at 0): no line, since it
  // promises the note and the January restart while no friend can use a link.
  const atLimit = data.capReached === true && Number(data.creditsThisYear) > 0 && data.programPaused !== true;
  const amounts = [
    friendReward > 0 && `They get a ${money(friendReward)} credit after their first plan service.`,
    earnsCredit && `You earn a ${money(rewardPerReferral)} credit after their first plan service. Up to ${cap} credit${cap === 1 ? '' : 's'} a year.`,
  ].filter(Boolean);
  return {
    heading: 'Friends & Neighbors',
    intro: amounts.length ? ['Share your link.', ...amounts].join(' ') : null,
    limitLine: atLimit
      ? `You earned ${Number(data.creditsThisYear)} credits this year, the most we give. Thank you! Credits start again January 1. We still send a thank-you note for every friend who books.`
      : null,
    earnStep: `Your ${money(rewardPerReferral)} credit is applied after their first plan service.`,
    shareText: friendReward > 0
      ? `I use Waves and thought you might want their info. You get a ${money(friendReward)} credit after your first plan service with my link: ${shareLink}`
      : null,
  };
}

function ReferTab({ customer, onSwitchTab }) {
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState({ name: '', phone: '' });
  const [emailForm, setEmailForm] = useState({ name: '', email: '' });
  const [submitting, setSubmitting] = useState(false);
  const [emailSubmitting, setEmailSubmitting] = useState(false);
  const [notice, setNotice] = useState(null);
  const [copied, setCopied] = useState(false);

  const fetchData = ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setLoadError('');
    api.getReferrals()
      .then(d => {
        setData(prev => {
          if (!silent || !prev?.referrals?.length) return d;
          const incoming = d.referrals || [];
          const incomingIds = new Set(incoming.map(r => r.id).filter(Boolean));
          const localPending = (prev.referrals || []).filter(r => r._optimistic && !incomingIds.has(r.id));
          if (!localPending.length) return d;
          const mergedReferrals = [...localPending, ...incoming];
          return {
            ...d,
            referrals: mergedReferrals,
            stats: {
              ...(d.stats || {}),
              totalReferrals: Math.max(Number(d.stats?.totalReferrals || 0), mergedReferrals.length),
              pending: mergedReferrals.filter(r => PENDING_REFERRAL_STATUSES.includes(r.status)).length,
            },
          };
        });
        setLoading(false);
      })
      .catch(err => {
        if (!silent) setLoadError(err?.message || 'Could not load referral details.');
        else console.error(err);
        setLoading(false);
      });
  };

  useEffect(() => { fetchData(); }, []);

  const flash = (text, type = 'success') => {
    setNotice({ text, type });
    window.setTimeout(() => setNotice(null), 6000);
  };

  const handleCopy = async (value) => {
    if (!value) return;
    try {
      // Optional chaining resolves undefined (no throw) when the Clipboard
      // API is absent (in-app webviews, non-secure contexts) — never report
      // "Copied" without an actual write. Mirrors ReportViewPage's share().
      if (typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      flash('Could not copy the referral link.', 'error');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const friendName = form.name.trim();
    const friendPhone = form.phone.trim();
    if (!friendName || !friendPhone) return;
    setSubmitting(true);
    try {
      const result = await api.submitReferral({ name: friendName, phone: friendPhone });
      const referral = result?.referral;
      const smsSent = referral?.smsSent !== false;
      const displayName = referral?.name || friendName;
      const optimisticReferral = {
        id: referral?.id || `pending-${Date.now()}`,
        name: displayName,
        phone: referral?.phone || '••• ••• ••••',
        status: referral?.status || (smsSent ? 'contacted' : 'sms_failed'),
        rewardStatus: 'pending',
        createdAt: referral?.createdAt || new Date().toISOString(),
        _optimistic: true,
      };
      setData(prev => {
        if (!prev) return prev;
        const existing = prev.referrals || [];
        const nextReferrals = [
          optimisticReferral,
          ...existing.filter(r => r.id !== optimisticReferral.id),
        ];
        return {
          ...prev,
          referrals: nextReferrals,
          stats: {
            ...(prev.stats || {}),
            totalReferrals: Math.max(Number(prev.stats?.totalReferrals || 0), nextReferrals.length),
            pending: nextReferrals.filter(r => PENDING_REFERRAL_STATUSES.includes(r.status)).length,
          },
        };
      });
      setForm({ name: '', phone: '' });
      flash(
        smsSent
          ? `Your referral to ${displayName.split(/\s+/)[0]} is on the way!`
          : `Your referral to ${displayName.split(/\s+/)[0]} is saved, but the text did not send automatically. We will follow up.`,
        smsSent ? 'success' : 'error',
      );
      fetchData({ silent: true });
    } catch (err) {
      flash(whenOffline(err?.message || 'Could not submit your referral. Please try again.'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const primaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: B.glassNavy,
    color: '#fff',
    border: 'none',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 16px',
    fontSize: 14,
    minHeight: 48,
    position: 'relative',
  };
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
  };
  // Whole dollars stay whole ($25); an amount with cents shows them ($25.50), never rounded to $26.
  const money = (n, digits = Number.isInteger(Number(n || 0)) ? 0 : 2) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  const cents = (n, digits = 0) => money(Number(n || 0) / 100, digits);

  if (loading) {
    return (
      <PortalStatePanel
        icon="gift"
        eyebrow="Referrals"
        titleAs="h1"
        title="Loading referrals"
        message="Checking your referral link, credits, and recent invites."
      />
    );
  }

  if (loadError) {
    return (
      <PortalStatePanel
        icon="warning"
        tone="danger"
        eyebrow="Referrals"
        titleAs="h1"
        title="Could not load referrals"
        message={loadError}
        actionLabel="Try Again"
        onAction={fetchData}
      />
    );
  }

  // Server says this profile can't be enrolled yet: its phone already
  // belongs to another account's referral record (a staff data question,
  // not an outage — GET /api/referrals answers 200 with enrolled:false).
  // Plain copy, no share link: a code the server never issued must not be
  // built from customer.referralCode here.
  if (data?.enrolled === false) {
    return (
      <PortalStatePanel
        icon="waves"
        eyebrow="Referrals"
        titleAs="h1"
        title="Referral sharing isn't connected yet"
        message="This account's phone number is already linked to another referral record. Text or call us and we'll connect it, then your share link will be ready here."
      />
    );
  }

  const referralCode = data?.referralCode || customer?.referralCode || '';
  const shareLink = data?.referralLink || data?.shareLink || (referralCode ? `https://portal.wavespestcontrol.com/r/${referralCode}` : 'https://portal.wavespestcontrol.com');
  const stats = data?.stats || { totalReferrals: 0, converted: 0, totalEarned: 0 };
  const referrals = data?.referrals || [];
  const totalReferrals = Number(stats.totalReferrals || referrals.length || 0);
  const converted = Number(stats.converted ?? stats.totalConverted ?? 0);
  const pending = Number(stats.pending ?? referrals.filter(r => PENDING_REFERRAL_STATUSES.includes(r.status)).length);
  const clicks = Number(stats.totalClicks || 0);
  // Server-authoritative only — 0 (paused/changed promotion) must not be
  // papered over with a default figure the program won't pay.
  const rewardPerReferral = Number(data?.rewardPerReferral) || 0;
  // Step 2: a member at the yearly limit is told so instead of being promised another credit (the server sends
  // capReached and annualCap only while the program is on Step 2).
  const atYearlyLimit = data?.capReached === true;
  const earnsCredit = rewardPerReferral > 0 && !atYearlyLimit;
  const lifetimeEarned = data?.totalEarned != null
    ? Number(data.totalEarned || 0) / 100
    : Number(stats.totalEarned || 0);
  const availableBalance = Number(data?.availableBalance || 0) / 100;
  const pendingEarnings = Number(data?.pendingEarnings || 0) / 100;
  const step2Words = referTabStep2Words({ data, rewardPerReferral, earnsCredit, money, shareLink });
  const shareText = step2Words.shareText || `I use Waves and thought you might want their info. Here is my referral link: ${shareLink}`;
  const customerFirstName = customer?.firstName || customer?.first_name || 'your friend';

  const statusConfig = {
    pending: { label: 'Pending', color: muted, bg: GLASS_SUBTLE },
    contacted: { label: 'Contacted', color: B.wavesBlue, bg: '#F8FCFE' },
    estimated: { label: 'Estimated', color: B.orange, bg: `${B.orange}14` },
    signed_up: { label: 'Signed up', color: B.glassNavy, bg: GLASS_SUBTLE },
    credited: { label: 'Credit applied', color: B.glassNavy, bg: GLASS_SUBTLE },
    sms_failed: { label: 'Text failed', color: B.red, bg: `${B.red}10` },
    rejected: { label: 'Closed', color: B.red, bg: `${B.red}10` },
    lost: { label: 'Closed', color: B.red, bg: `${B.red}10` },
  };
  const milestoneMeta = {
    none: { label: 'Getting started', next: 'advocate' },
    advocate: { label: 'Advocate', next: 'ambassador' },
    ambassador: { label: 'Ambassador', next: 'champion' },
    champion: { label: 'Champion', next: null },
  };
  const currentMilestone = data?.milestoneLevel || (converted >= 10 ? 'champion' : converted >= 5 ? 'ambassador' : converted >= 3 ? 'advocate' : 'none');
  // The fallback keeps the level ladder for progress display but never
  // invents bonus dollars — a "Bonus $X" line renders only when the server's
  // nextMilestone actually carries one.
  const fallbackMilestone = [
    { level: 'advocate', threshold: 3 },
    { level: 'ambassador', threshold: 5 },
    { level: 'champion', threshold: 10 },
  ].find(m => converted < m.threshold);
  const nextMilestone = data?.nextMilestone || fallbackMilestone;
  const milestoneThreshold = Number(nextMilestone?.threshold || 0);
  const milestoneProgress = milestoneThreshold ? Math.min(100, Math.round((converted / milestoneThreshold) * 100)) : 100;
  const milestoneRemaining = Number(nextMilestone?.remaining ?? Math.max(0, milestoneThreshold - converted));
  const handleSmsShare = () => {
    copyAndOpenShareUrl(`sms:?body=${encodeURIComponent(shareText)}`, shareLink, flash);
  };
  // Email now routes through the branded-glass server send (Email a friend
  // form below) instead of a plain mailto draft — focus that form.
  const handleEmailShare = () => {
    const el = document.getElementById('portal-referral-email');
    if (!el) return;
    el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
    window.setTimeout(() => el.focus(), 350);
  };
  const handleEmailSubmit = async (e) => {
    e.preventDefault();
    const friendName = emailForm.name.trim();
    const friendEmail = emailForm.email.trim();
    if (!friendName || !friendEmail) return;
    setEmailSubmitting(true);
    try {
      await api.sendReferralEmailInvite({ friendName, email: friendEmail });
      setEmailForm({ name: '', email: '' });
      flash(`Your referral email to ${friendName.split(/\s+/)[0]} is on the way!`);
    } catch (err) {
      flash(whenOffline(err?.message || 'Could not send the referral email. Please try again.'), 'error');
    } finally {
      setEmailSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {notice && (
        <div style={{
          padding: '12px 14px',
          borderRadius: 8,
          border: `1px solid ${notice.type === 'error' ? `${B.red}33` : '#E7E2D7'}`,
          background: notice.type === 'error' ? `${B.red}10` : GLASS_SUBTLE,
          color: notice.type === 'error' ? B.red : B.green,
          fontSize: 14,
          fontWeight: 700,
        }}>
          {notice.text}
        </div>
      )}

      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0, flex: '1 1 300px' }}>
            <div data-gt="eyebrow" style={{
              display: 'inline-flex', alignItems: 'center', gap: 8,
              color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
            }}>
              <Icon name="gift" size={14} strokeWidth={2} />
              Referral Program
            </div>
            <h1 style={{
              margin: '12px 0 8px',
              color: B.glassNavy,
              fontSize: compact ? 28 : 34,
              lineHeight: 1.1,
              letterSpacing: 0,
            }}>
              {step2Words.heading || (earnsCredit ? 'Refer and Earn' : 'Refer a Neighbor')}
            </h1>
            <div style={{ fontSize: 15, color: B.grayDark, lineHeight: 1.55 }}>
              {step2Words.limitLine || step2Words.intro || (earnsCredit
                ? `Share your Waves link with neighbors. You earn ${money(rewardPerReferral)} account credit when a referral starts service.`
                : 'Share your Waves link with neighbors who could use a hand with pest or lawn care.')}
            </div>
          </div>
          <div style={{
            minWidth: compact ? '100%' : 210,
            padding: '14px 16px',
            borderRadius: 8,
            background: availableBalance > 0 ? GLASS_SUBTLE : subtle,
            border: `1px solid ${availableBalance > 0 ? '#E7E2D7' : '#E7E2D7'}`,
            boxSizing: 'border-box',
          }}>
            <div style={{ fontSize: 14, color: B.glassNavy, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>
              Available credit
            </div>
            <div style={{ marginTop: 3, fontSize: 24, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui }}>
              {money(availableBalance)}
            </div>
            <div style={{ marginTop: 2, fontSize: 14, color: muted }}>
              {money(lifetimeEarned)} earned all time
            </div>
          </div>
        </div>

        <div style={{
          display: 'grid',
          gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(4, 1fr)',
          gap: 10,
          marginTop: 22,
        }}>
          {[
            { label: 'Sent', value: totalReferrals, sub: pending ? `${pending} in progress` : 'Ready to share' },
            { label: 'Started', value: converted, sub: `${Math.round(totalReferrals ? (converted / totalReferrals) * 100 : 0)}% conversion` },
            { label: 'Pending', value: money(pendingEarnings), sub: 'Awaiting first service' },
            { label: 'Clicks', value: clicks, sub: clicks ? 'Link traffic' : 'No clicks yet' },
          ].map((item) => (
            <div key={item.label} style={{
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              background: subtle,
              padding: 14,
              minHeight: compact ? 0 : 74,
              boxSizing: 'border-box',
            }}>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
              <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 17, fontWeight: 700, lineHeight: 1.15, fontFamily: FONTS.ui }}>{item.value}</div>
              <div style={{ marginTop: 3, color: muted, fontSize: 14 }}>{item.sub}</div>
            </div>
          ))}
        </div>
      </section>

      <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16, alignItems: 'stretch' }}>
        <section data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="share" size={14} strokeWidth={2} />Share Link</div>
          <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Your referral code</div>
          <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Send the link directly or copy it into your own message.
          </div>
          <div style={{
            marginTop: 16,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '12px 14px',
            borderRadius: 8,
            background: subtle,
            border: '1px solid #E7E2D7',
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>Code</div>
              <div style={{ marginTop: 3, fontSize: 18, fontWeight: 700, color: B.glassNavy, fontFamily: FONTS.ui, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {referralCode || 'Auto-assigned'}
              </div>
            </div>
            <button type="button" onClick={() => handleCopy(shareLink)} data-glass-accent="" data-glass-size="primary" style={{
              ...primaryButton,
              whiteSpace: 'nowrap',
              position: 'relative',
            }}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div style={{
            marginTop: 10,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid #E7E2D7',
            color: muted,
            fontSize: 14,
            lineHeight: 1.45,
            overflowWrap: 'anywhere',
          }}>
            {shareLink}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button type="button" onClick={handleSmsShare} data-glass-accent="" style={{ ...secondaryButton, flex: '1 1 120px', justifyContent: 'center', position: 'relative' }}>
              Text
            </button>
            <HolderOnlySection customer={customer}><button type="button" onClick={handleEmailShare} data-glass-accent="" style={{ ...secondaryButton, flex: '1 1 120px', justifyContent: 'center', position: 'relative' }}>Email</button></HolderOnlySection>
          </div>
        </section>

        <HolderOnlySection customer={customer}><section data-glass="card" style={{ ...card, padding: 20 }}>
          <div data-glass="chip" style={sectionTitle}><Icon name="smartphone" size={14} strokeWidth={2} />Send SMS Invite</div>
          <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Text a friend</div>
          <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            We will send a short referral text from {customerFirstName}.
          </div>
          <form onSubmit={handleSubmit} style={{ marginTop: 16 }}>
            <label htmlFor="portal-referral-name" style={{ fontSize: 14, fontWeight: 700, color: muted, display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0 }}>
              Friend's Name
            </label>
            <input
              id="portal-referral-name"
              name="referralName"
              type="text"
              value={form.name}
              onChange={e => setForm(prev => ({ ...prev, name: e.target.value }))}
              placeholder="Jane Smith"
              autoComplete="name"
              className="waves-focus-ring"
              style={{
                width: '100%',
                padding: '10px 12px', minHeight: 44,
                borderRadius: 8,
                border: '1px solid #D8D0C0',
                fontSize: 14,
                fontFamily: FONTS.body,
                color: B.glassNavy,
                background: '#fff',
                boxSizing: 'border-box',
                marginBottom: 12,
              }}
            />
            <label htmlFor="portal-referral-phone" style={{ fontSize: 14, fontWeight: 700, color: muted, display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0 }}>
              Phone Number
            </label>
            <input
              id="portal-referral-phone"
              name="referralPhone"
              type="tel"
              inputMode="tel"
              value={form.phone}
              onChange={e => setForm(prev => ({ ...prev, phone: e.target.value }))}
              placeholder="(941) 555-0123"
              autoComplete="tel"
              className="waves-focus-ring"
              style={{
                width: '100%',
                padding: '10px 12px', minHeight: 44,
                borderRadius: 8,
                border: '1px solid #D8D0C0',
                fontSize: 14,
                fontFamily: FONTS.body,
                color: B.glassNavy,
                background: '#fff',
                boxSizing: 'border-box',
                marginBottom: 14,
              }}
            />
            <button type="submit" disabled={!form.name.trim() || !form.phone.trim() || submitting} data-glass-accent="" data-glass-size="primary" style={{
              ...primaryButton,
              width: '100%',
              opacity: submitting || !form.name.trim() || !form.phone.trim() ? 0.65 : 1,
              cursor: submitting || !form.name.trim() || !form.phone.trim() ? 'not-allowed' : 'pointer',
            }}>
              {submitting ? 'Sending...' : 'Send SMS invite'}
            </button>
          </form>
        </section></HolderOnlySection>
      </div>

      <HolderOnlySection customer={customer}><section data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="mail" size={14} strokeWidth={2} />Send Email Invite</div>
        <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Email a friend</div>
        <div style={{ marginTop: 6, fontSize: 14, color: muted, lineHeight: 1.45 }}>
          We will send a branded referral email from Waves with your link and their new-customer offer.
        </div>
        <form onSubmit={handleEmailSubmit} style={{ marginTop: 16 }}>
          <label htmlFor="portal-referral-email-name" style={{ fontSize: 14, fontWeight: 700, color: muted, display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0 }}>
            Friend's Name
          </label>
          <input
            id="portal-referral-email-name"
            name="referralEmailName"
            type="text"
            value={emailForm.name}
            onChange={e => setEmailForm(prev => ({ ...prev, name: e.target.value }))}
            placeholder="Jane Smith"
            autoComplete="name"
            className="waves-focus-ring"
            style={{
              width: '100%',
              padding: '10px 12px', minHeight: 44,
              borderRadius: 8,
              border: '1px solid #D8D0C0',
              fontSize: 14,
              fontFamily: FONTS.body,
              color: B.glassNavy,
              background: '#fff',
              boxSizing: 'border-box',
              marginBottom: 12,
            }}
          />
          <label htmlFor="portal-referral-email" style={{ fontSize: 14, fontWeight: 700, color: muted, display: 'block', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0 }}>
            Email Address
          </label>
          <input
            id="portal-referral-email"
            name="referralEmail"
            type="email"
            inputMode="email"
            value={emailForm.email}
            onChange={e => setEmailForm(prev => ({ ...prev, email: e.target.value }))}
            placeholder="jane@example.com"
            autoComplete="email"
            className="waves-focus-ring"
            style={{
              width: '100%',
              padding: '10px 12px', minHeight: 44,
              borderRadius: 8,
              border: '1px solid #D8D0C0',
              fontSize: 14,
              fontFamily: FONTS.body,
              color: B.glassNavy,
              background: '#fff',
              boxSizing: 'border-box',
              marginBottom: 14,
            }}
          />
          <button type="submit" disabled={!emailForm.name.trim() || !emailForm.email.trim() || emailSubmitting} data-glass-accent="" data-glass-size="primary" style={{
            ...primaryButton,
            width: '100%',
            opacity: emailSubmitting || !emailForm.name.trim() || !emailForm.email.trim() ? 0.65 : 1,
            cursor: emailSubmitting || !emailForm.name.trim() || !emailForm.email.trim() ? 'not-allowed' : 'pointer',
          }}>
            {emailSubmitting ? 'Sending...' : 'Send email invite'}
          </button>
        </form>
      </section></HolderOnlySection>

      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
          <div>
            <div data-glass="chip" style={sectionTitle}><Icon name="trophy" size={14} strokeWidth={2} />Milestone</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
              {milestoneMeta[currentMilestone]?.label || 'Getting started'}
            </div>
          </div>
          {nextMilestone ? (
            <div style={{ color: muted, fontSize: 14, lineHeight: 1.4, textAlign: compact ? 'left' : 'right' }}>
              {milestoneRemaining} more converted referral{milestoneRemaining === 1 ? '' : 's'} to {milestoneMeta[nextMilestone.level]?.label || 'the next level'}
              {nextMilestone.bonus ? <div style={{ color: B.glassNavy, fontWeight: 700 }}>Bonus {cents(nextMilestone.bonus)}</div> : null}
            </div>
          ) : (
            <div style={{ color: B.glassNavy, fontSize: 14, fontWeight: 700 }}>Top referral level reached</div>
          )}
        </div>
        <div style={{ height: 8, borderRadius: 999, background: subtle, overflow: 'hidden', border: '1px solid #E7E2D7' }}>
          <div style={{
            width: `${milestoneProgress}%`,
            height: '100%',
            background: B.yellow,
            borderRadius: 999,
            transition: 'width 0.4s ease',
          }} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 7, color: muted, fontSize: 14 }}>
          <span>{converted} converted</span>
          <span>{milestoneThreshold ? `${milestoneThreshold} target` : 'Complete'}</span>
        </div>
      </section>

      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
          <div>
            <div data-glass="chip" style={sectionTitle}><Icon name="gift" size={14} strokeWidth={2} />Referral Activity</div>
            <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
              {referrals.length ? `${referrals.length} referral${referrals.length === 1 ? '' : 's'}` : 'No referrals yet'}
            </div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Where each referral stands.</div>
          </div>
        </div>

        {referrals.length === 0 ? (
          <div style={{
            padding: 18,
            background: subtle,
            border: '1px solid #E7E2D7',
            borderRadius: 8,
            display: 'flex',
            gap: 12,
            alignItems: 'flex-start',
          }}>
            <span style={{
              width: 36,
              height: 36,
              borderRadius: 8,
              background: '#F8FCFE',
              color: B.glassNavy,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}>
              <Icon name="gift" size={18} strokeWidth={2} />
            </span>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Start with one neighbor</div>
              <div style={{ marginTop: 3, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                Copy your link or send an invite above. New referrals will appear here as they move through the signup process.
              </div>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {referrals.map((r, idx) => {
              const s = statusConfig[r.status] || statusConfig.pending;
              const nameLabel = r.name || r.refereeName || 'Referral';
              const created = r.createdAt ? new Date(r.createdAt) : null;
              const reward = Number(r.rewardAmount ?? r.creditAmount ?? 0);
              const rewardEarned = r.rewardStatus === 'earned' || r.rewardStatus === 'paid' || r.referrerCredited;
              return (
                <div key={r.id || `${nameLabel}-${idx}`} style={{
                  padding: '14px 0',
                  borderTop: idx === 0 ? 'none' : '1px solid #E7E2D7',
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 12,
                  alignItems: 'flex-start',
                }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{nameLabel}</div>
                    <div style={{ marginTop: 3, fontSize: 14, color: muted }}>
                      {/* No phone number here (owner 08-28) — the referred neighbor's contact isn't the referrer's to see. */}
                      {created && !isNaN(created) ? created.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : ''}
                    </div>
                    {rewardEarned && reward > 0 && (
                      <div style={{ marginTop: 6, fontSize: 14, color: B.glassNavy, fontWeight: 700 }}>
                        {money(reward)} credit earned
                      </div>
                    )}
                  </div>
                  <span style={{
                    flexShrink: 0,
                    fontSize: 14,
                    fontWeight: 700,
                    padding: '5px 9px',
                    borderRadius: 8,
                    background: s.bg,
                    color: s.color,
                    border: `1px solid ${s.color}22`,
                  }}>{s.label}</span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section data-glass="card" style={{ ...card, padding: 20 }}>
        <div data-glass="chip" style={sectionTitle}><Icon name="bulb" size={14} strokeWidth={2} />How It Works</div>
        <div style={{ marginTop: 8, fontSize: 20, fontWeight: 700, color: B.glassNavy }}>Share, they start, you earn</div>
        <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>Three steps from share to credit.</div>
        <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: compact ? '1fr' : `repeat(${earnsCredit ? 3 : 2}, 1fr)`, gap: 10 }}>
          {[
            { icon: 'share', title: 'Share', text: 'Send your code or referral link to a neighbor.' },
            { icon: 'checkCircle', title: 'They start', text: 'We track the referral when they become a Waves customer.' },
            earnsCredit && { icon: 'coins', title: 'You earn', text: step2Words.earnStep || `${money(rewardPerReferral)} credit is applied after their qualifying first service.` },
          ].filter(Boolean).map(item => (
            <div key={item.title} style={{
              padding: 14,
              background: subtle,
              border: '1px solid #E7E2D7',
              borderRadius: 8,
              minHeight: compact ? 0 : 108,
              boxSizing: 'border-box',
            }}>
              <span style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                background: '#F8FCFE',
                color: B.glassNavy,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}>
                <Icon name={item.icon} size={17} strokeWidth={2} />
              </span>
              <div style={{ marginTop: 10, fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{item.title}</div>
              <div style={{ marginTop: 3, fontSize: 14, color: muted, lineHeight: 1.45 }}>{item.text}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

// =========================================================================
// DOCUMENTS TAB
// =========================================================================
// Termite bond card — lives on the Documents tab (owner 08-28: a bond is
// paperwork, not a plan row). GATE_PORTAL_TERMITE_BOND: the endpoint answers
// available:false when dark. Informational only — renewal is a conversation,
// not a portal action (owner 2026-08-11), and coverage terms stay generic,
// the same stance the renewal email holds.
function TermiteBondCard({ bonds, compact, card, secondaryButton, muted, subtle }) {
  if (!Array.isArray(bonds) || bonds.length === 0) return null;
  return (
    <section data-glass="card" style={{ ...card, padding: 20 }}>
      <PortalHeading>Termite bond</PortalHeading>
      {bonds.map((bond, index) => {
        const renewalDiff = etDayDiff(bond.renewsAt);
        const renewalPast = renewalDiff != null && renewalDiff < 0;
        return (
          <div
            key={`${bond.startedAt}-${index}`}
            style={{
              display: 'grid',
              gridTemplateColumns: compact ? '1fr 1fr' : 'repeat(3, 1fr)',
              gap: 10,
              marginTop: 14,
              paddingTop: index === 0 ? 0 : 14,
              borderTop: index === 0 ? 'none' : '1px solid #E7E2D7',
            }}
          >
            {[
              { label: 'Term', value: `${bond.termYears}-year` },
              { label: 'Started', value: fmtDate(bond.startedAt, { month: 'short', day: 'numeric', year: 'numeric' }) },
              { label: renewalPast ? 'Renewal due' : 'Renews', value: fmtDate(bond.renewsAt, { month: 'short', day: 'numeric', year: 'numeric' }) },
            ].map((item, idx, arr) => (
              <div key={item.label} style={{
                border: '1px solid #E7E2D7',
                borderRadius: 8,
                background: subtle,
                padding: 14,
                gridColumn: compact && arr.length % 2 === 1 && idx === arr.length - 1 ? '1 / -1' : 'auto',
              }}>
                <div style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{item.label}</div>
                <div style={{ marginTop: 6, color: B.glassNavy, fontSize: 18, fontWeight: 700, lineHeight: 1.1 }}>{item.value}</div>
              </div>
            ))}
          </div>
        );
      })}
      <div style={{ display: 'flex', gap: 9, marginTop: 14, color: B.grayDark, fontSize: 14, lineHeight: 1.5 }}>
        <Icon name="shield" size={16} strokeWidth={1.8} style={{ color: B.glassNavy, marginTop: 2, flexShrink: 0 }} />
        <span>
          Questions about what your bond covers, or ready to renew? Call or
          text us and we’ll walk through your specific terms.
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 12 }}>
        <a href="tel:+19412975749" style={{ ...secondaryButton, textDecoration: 'none', position: 'relative', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>Call us</a>
        <a href="sms:+19412975749?body=Hi Waves, I have a question about my termite bond." style={{ ...secondaryButton, textDecoration: 'none', position: 'relative', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>Text us</a>
      </div>
    </section>
  );
}

function DocumentsTab({ customer, onSwitchTab }) {
  // Contact session (GATE_CONTACT_LOGIN): the server lists service reports
  // only. The termite-bond read and every share action are the holder's
  // (their routes answer 403), so neither is attempted or offered.
  const viewOnlyContact = isViewOnlyContact(customer);
  const termiteBondsRead = usePortalRead('termite-bonds', () => (viewOnlyContact
    ? Promise.resolve(null)
    : api.getTermiteBond().then(d => d?.available && Array.isArray(d.bonds) && d.bonds.length ? d.bonds : null)));
  const termiteBonds = termiteBondsRead.verified ? termiteBondsRead.data : null;
  const portalGlass = usePortalGlass();
  const compact = useIsMobile(760);
  const documentsRead = usePortalRead('documents', () => api.getDocuments());
  const { loading, error: loadError } = documentsRead;
  const docs = documentsRead.data?.documents || {};
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [notice, setNotice] = useState(null);
  const [shareStatus, setShareStatus] = useState({}); // { docId: 'copying' | 'copied' | shareLink }
  const { preview, openPagePreview, openPdfPreview, closePreview } = useReportPreview(
    (err) => flash(err?.message || 'Could not open this document. Please try again.', 'error')
  );

  const card = {
    background: B.white,
    border: '1px solid #E7E2D7',
    borderRadius: 8,
    boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
    position: 'relative',
  };
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const secondaryButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 10,
    boxShadow: 'none',
    padding: '10px 14px',
    fontSize: 14, minHeight: 44,
    letterSpacing: 0,
  };

  const flash = (text, type = 'success') => {
    setNotice({ text, type });
    window.setTimeout(() => setNotice(null), 3600);
  };

  const absoluteUrl = (path) => {
    if (!path) return '';
    try {
      return new URL(path, window.location.origin).toString();
    } catch {
      return path;
    }
  };

  const downloadBlob = async (blob, fileName = 'Waves_Document.pdf') => {
    // In the Capacitor shell the programmatic <a download> click below is a
    // silent no-op — hand the bytes to the OS share sheet instead (F-017).
    if (await saveBlobNative(blob, fileName)) return;
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(blobUrl);
  };

  // Generated document PDFs use the same authenticated preview/download
  // path, including annual-plan summaries. Projects open their report page.
  const generatedDocumentPdfUrl = (doc) =>
    doc.isAutoGenerated && !doc.isProjectReport
      ? resolveApiAssetUrl(doc.pdfUrl || (doc.linkedServiceRecordId ? api.getServiceReportUrl(doc.linkedServiceRecordId) : doc.downloadUrl) || null)
      : null;

  const handleDownload = (doc) => {
    // Capacitor shell: window.open(_blank) and <a download> are both dead
    // ends in the webview (F-017/F-046) — render the report itself in an
    // in-app overlay instead. Android's webview can't display PDFs inline,
    // so PDF-only docs there fall through to the share-sheet download path.
    if (isNativeApp()) {
      if (doc.viewUrl || doc.isProjectReport) {
        openPagePreview({ ...doc, pdfUrl: generatedDocumentPdfUrl(doc) }, absoluteUrl(doc.viewUrl || doc.downloadUrl));
        return;
      }
      const pdfUrl = generatedDocumentPdfUrl(doc);
      if (pdfUrl && nativePlatform() !== 'android') {
        openPdfPreview({ ...doc, pdfUrl }, pdfUrl);
        return;
      }
    }

    if (doc.viewUrl || doc.isProjectReport) {
      window.open(absoluteUrl(doc.viewUrl || doc.downloadUrl), '_blank', 'noopener,noreferrer');
      return;
    }

    const url = doc.isAutoGenerated && doc.linkedServiceRecordId
      ? api.getServiceReportUrl(doc.linkedServiceRecordId)
      : doc.downloadUrl;

    if (!url) {
      flash('This document is not ready to download yet.', 'error');
      return;
    }

    fetchAuthedPdfBlob(url)
      .then(blob => downloadBlob(blob, doc.fileName || `${doc.title || 'Waves_Document'}.pdf`))
      .catch(err => {
        console.error(err);
        flash(err?.message || 'Could not download this document. Please try again.', 'error');
      });
  };

  const handleShare = async (doc) => {
    setShareStatus(prev => ({ ...prev, [doc.id]: 'copying' }));
    try {
      // Native shell: share the report file itself when a PDF exists — the
      // OS share sheet previews the document and the recipient receives the
      // report, not a bare link. Link-only docs (project reports, uploaded
      // files) go through the Share plugin with a URL; the clipboard path
      // below is unreliable in the webview. Old binaries without the plugins
      // fall through to clipboard.
      if (isNativeApp() && canSaveNative()) {
        const pdfUrl = generatedDocumentPdfUrl(doc);
        if (pdfUrl) {
          await saveUrlNative(pdfUrl, doc.fileName || `${doc.title || 'Waves_Document'}.pdf`);
          setShareStatus(prev => ({ ...prev, [doc.id]: null }));
          return;
        }
      }
      const shareLink = doc.viewUrl || doc.isProjectReport
        ? absoluteUrl(doc.viewUrl || doc.downloadUrl)
        : (await api.shareDocument(doc.id)).shareLink;
      if (isNativeApp() && await shareUrlNative(shareLink, doc.title)) {
        setShareStatus(prev => ({ ...prev, [doc.id]: null }));
        return;
      }
      // Optional chaining resolves undefined (no throw) when the Clipboard
      // API is absent (in-app webviews, non-secure contexts) — never report
      // "Copied" without an actual write. Mirrors ReportViewPage's share().
      if (typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(shareLink);
      setShareStatus(prev => ({ ...prev, [doc.id]: 'copied' }));
      setTimeout(() => setShareStatus(prev => ({ ...prev, [doc.id]: null })), 3000);
    } catch (err) {
      console.error(err);
      setShareStatus(prev => ({ ...prev, [doc.id]: null }));
      flash('Could not create a share link right now. Please try again.', 'error');
    }
  };

  const handleShareWithRealtor = (doc) => {
    const safeAddress = formatPropertyAddress(customer) || 'the property on file';
    const safeReportTitle = doc.title || 'WDO Inspection Report';
    const subject = encodeURIComponent(`WDO Inspection Report - ${safeAddress}`);
    const docLink = doc.viewUrl || doc.isProjectReport ? `\nReport link: ${absoluteUrl(doc.viewUrl || doc.downloadUrl)}\n` : '';
    // parseDate handles both bare YYYY-MM-DD and full ISO timestamps; a raw
    // `+ 'T12:00:00'` on the latter rendered "Valid through: Invalid Date".
    const expiration = parseDate(doc.expirationDate);
    const validThrough = !Number.isNaN(expiration.getTime())
      ? `Valid through: ${expiration.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`
      : '';
    const body = encodeURIComponent(
      `Hi,\n\nPlease find the WDO inspection report for ${safeAddress}.\n\nReport: ${safeReportTitle}\n${validThrough}${docLink}\nFor questions, contact Waves Pest Control at (941) 297-5749.\n\nBest regards,\n${customer.firstName || ''} ${customer.lastName || ''}`
    );
    window.open(`mailto:?subject=${subject}&body=${body}`, '_self');
  };

  const previewOverlay = preview && <DocumentPreviewOverlay key="report-preview"
    preview={preview} onClose={closePreview}
    onError={(err) => flash(err?.message || 'Could not save this document. Please try again.', 'error')} />;

  if (documentsRead.saved || documentsRead.offline) {
    return <div>
      <SavedPortalRead title="Saved documents" titleAs="h1" read={documentsRead}>
        {Object.values(docs).flat().length ? <ul style={{ paddingLeft: 20, fontSize: 16, lineHeight: 1.6 }}>
          {Object.values(docs).flat().map(doc => <li key={doc.id}>{doc.title || 'Document'}</li>)}
        </ul> : <p style={{ fontSize: 16 }}>{documentsRead.data ? 'No documents were listed when last checked.' : 'Open Documents while connected to load your document list.'}</p>}
      </SavedPortalRead>
      {previewOverlay}
    </div>;
  }

  if (loading) {
    return (
      <PortalStatePanel
        icon="document"
        titleAs="h1"
        title="Loading documents"
        message="Checking agreements, inspection reports, insurance certificates, and compliance paperwork."
      />
    );
  }

  if (loadError) {
    return (
      <PortalStatePanel
        icon="warning"
        tone="danger"
        titleAs="h1"
        title="Could not load documents"
        message={loadError}
        actionLabel="Try Again"
        onAction={documentsRead.refresh}
      />
    );
  }

  const categories = [
    { id: 'service_reports', keys: ['service_report'], label: 'Service reports', icon: 'clipboard', empty: 'Quarterly Pest Control and other completed visit reports will appear here after service.' },
    { id: 'wdo', keys: ['wdo_inspection'], label: 'Real estate', icon: 'clipboard', empty: 'No WDO or real estate reports on file.' },
    { id: 'agreements', keys: ['service_agreement'], label: 'Agreements', icon: 'shield', empty: 'Your service agreement will appear here after enrollment.' },
    { id: 'insurance', keys: ['insurance_cert'], label: 'Insurance', icon: 'document', empty: 'Insurance certificates will be uploaded by Waves.' },
    { id: 'compliance', keys: ['pesticide_record', 'compliance_certificate'], label: 'Compliance', icon: 'flask', empty: 'Compliance records will appear here when available.' },
    { id: 'other', keys: ['proposal', 'annual_summary', 'other'], label: 'Other paperwork', icon: 'paperclip', empty: 'No other paperwork is currently on file.' },
  ];

  const typeFilters = [
    { value: 'all', label: 'All' },
    ...categories.map(c => ({ value: c.id, label: c.label })),
  ];

  const docsForCategory = (category) => category.keys
    .flatMap(key => (docs[key] || []).map(doc => ({ ...doc, categoryId: category.id, categoryLabel: category.label })))
    .sort((a, b) => documentDate(b) - documentDate(a));

  const filteredCategories = categories
    .filter(c => typeFilter === 'all' || c.id === typeFilter)
    .map(c => {
      let items = docsForCategory(c);
      if (search.trim()) {
        const q = search.toLowerCase();
        items = items.filter(d =>
          d.title?.toLowerCase().includes(q) ||
          d.description?.toLowerCase().includes(q) ||
          d.fileName?.toLowerCase().includes(q) ||
          d.documentType?.toLowerCase().includes(q) ||
          d.createdAt?.includes(q)
        );
      }
      return { ...c, items };
    });

  const getExpirationBadge = (expDate) => {
    if (!expDate) return null;
    // Bare YYYY-MM-DD or full ISO timestamp — parseDate normalizes both; bail
    // if it still won't parse.
    const exp = parseDate(expDate);
    if (Number.isNaN(exp.getTime())) return null;
    const now = new Date();
    const daysUntil = Math.ceil((exp - now) / (1000 * 60 * 60 * 24));

    if (daysUntil < 0) return { label: 'Expired', color: B.red, bg: `${B.red}20` };
    if (daysUntil <= 30) return { label: `Valid through ${exp.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, color: B.red, bg: `${B.red}20` };
    if (daysUntil <= 60) return { label: `Valid through ${exp.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, color: B.orange, bg: `${B.orange}20` };
    return { label: `Valid through ${exp.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, color: B.glassNavy, bg: `${B.green}20` };
  };

  const formatDate = (docOrDate) => {
    const d = documentDate(docOrDate);
    if (isNaN(d)) return 'Date unavailable';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const formatSize = (bytes) => {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const currentTotal = categories.reduce((sum, c) => sum + docsForCategory(c).length, 0);
  const resultCount = filteredCategories.reduce((sum, c) => sum + c.items.length, 0);
  const hasActiveFilter = search.trim() || typeFilter !== 'all';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {notice && (
        <div role={notice.type === 'error' ? 'alert' : 'status'} style={{
          padding: '12px 14px',
          borderRadius: 8,
          border: `1px solid ${notice.type === 'error' ? `${B.red}33` : '#E7E2D7'}`,
          background: notice.type === 'error' ? `${B.red}10` : GLASS_SUBTLE,
          color: notice.type === 'error' ? B.red : B.green,
          fontSize: 14,
          fontWeight: 700,
        }}>
          {notice.text}
        </div>
      )}

      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <h1 style={{ margin: 0, color: B.glassNavy, fontSize: compact ? 28 : 34, lineHeight: 1.1, letterSpacing: 0 }}>Documents</h1>

        {currentTotal === 0 && <div style={{ marginTop: 14 }}><PortalInlineState icon="document" title="No documents yet"
          message="Your paperwork will appear here when it is available. You can still view completed visits or request paperwork below." /></div>}
      </section>

      {currentTotal > 0 && <section data-glass="card" style={{ ...card, padding: 20 }}>
        {/* Search + Type on one grid with labels — same control as the
            Visits / Payment History filters (owner 08-28). */}
        <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '2fr 1fr', gap: 10 }}>
          <label style={{ display: 'block', minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: muted, marginBottom: 6 }}>Search</div>
            <input
              id="portal-document-search"
              name="documentSearch"
              type="search"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search documents..."
              aria-label="Search documents"
              className="waves-focus-ring"
              style={{
                width: '100%', minHeight: 44, padding: '10px 12px', borderRadius: 8,
                border: '1px solid #D8D0C0', background: '#fff', color: B.glassNavy,
                fontSize: 14, fontFamily: FONTS.body, boxSizing: 'border-box',
              }}
            />
          </label>
          <label style={{ display: 'block', minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: muted, marginBottom: 6 }}>Type</div>
            <CustomerSelect fullWidth value={typeFilter} onChange={e => setTypeFilter(e.target.value)} aria-label="Document type" className="waves-focus-ring">
              {typeFilters.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
            </CustomerSelect>
          </label>
        </div>
        {hasActiveFilter && (
          <div style={{ marginTop: 10, fontSize: 14, color: muted }}>
            Showing {resultCount} matching document{resultCount === 1 ? '' : 's'}.
          </div>
        )}
      </section>}

      <section data-glass="card" style={{
        ...card,
        padding: 20,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 14,
        flexWrap: 'wrap',
      }}>
        <div style={{ minWidth: 0, flex: '1 1 100%' }}>
          <PortalHeading>{currentTotal > 0 ? 'Past visits' : 'Service reports'}</PortalHeading>
        </div>
        <button type="button" onClick={() => onSwitchTab?.('services')} style={{ ...secondaryButton, position: 'relative', width: '100%', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          See past visits
        </button>
      </section>

      <AppliedProductsCard
        data={documentsRead.data}
        compact={compact}
        card={card}
        subtle={subtle}
        secondaryButton={secondaryButton}
        muted={muted}
      />

      {/* Document Categories */}
      {currentTotal > 0 && filteredCategories.map(cat => (
        <DocumentSection
          key={cat.id}
          section={cat}
          items={cat.items}
          emptyMessage={cat.empty}
          onDownload={handleDownload}
          onShare={handleShare}
          onShareWithRealtor={handleShareWithRealtor}
          shareStatus={shareStatus}
          getExpirationBadge={getExpirationBadge}
          formatDate={formatDate}
          relativeTime={formatDocumentRelativeTime}
          formatSize={formatSize}
          customer={customer}
          compact={compact}
        />
      ))}

      {/* Invoices link — redirect to Billing tab */}
      <TermiteBondCard
        bonds={termiteBonds}
        compact={compact}
        card={card}
        secondaryButton={secondaryButton}
        muted={muted}
        subtle={subtle}
      />

      {/* View-only contacts have no Billing tab to open (codex #6363 r4 P2). */}
      {!viewOnlyContact && <section data-glass="card" style={{
        ...card,
        padding: 20,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 14,
        flexWrap: 'wrap',
      }}>
        <div style={{ minWidth: 0, flex: '1 1 100%' }}>
          <PortalHeading>Invoices and receipts</PortalHeading>
        </div>
        <button type="button" onClick={() => onSwitchTab?.('billing')} style={{ ...secondaryButton, position: 'relative', width: '100%', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          See invoices
        </button>
      </section>}

      {/* Bottom note */}
      <section data-glass="card" style={{
        ...card,
        padding: 20,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 14,
        flexWrap: 'wrap',
      }}>
        <div style={{ minWidth: 0, flex: '1 1 100%' }}>
          <PortalHeading>Need something else?</PortalHeading>
          <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>
            Tell us what you need and we will upload it to your portal.
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, width: '100%' }}>
          <a href="tel:+19412975749" style={{ ...secondaryButton, textDecoration: 'none', position: 'relative', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            Call
          </a>
          <a href="sms:+19412975749" style={{ ...secondaryButton, textDecoration: 'none', position: 'relative', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            Text
          </a>
          <a href="mailto:contact@wavespestcontrol.com?subject=Document%20request" style={{ ...secondaryButton, textDecoration: 'none', position: 'relative', minHeight: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            Email
          </a>
        </div>
      </section>

      {previewOverlay}
    </div>
  );
}

// Full-screen in-app viewer for the Capacitor shell: the webview has no new
// tab and no download UI, so "Open"/"Download" render the report itself here
// instead (report pages via their token route, legacy PDFs via a blob URL —
// WKWebView displays PDFs inline). Save hands the bytes to the OS share sheet.
function DocumentPreviewOverlay({ preview, onClose, onError }) {
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onClose);
  const { doc, src, loading } = preview;
  const canSave = canSaveNative() && Boolean(preview.blob || doc.pdfUrl);
  const handleSave = async () => {
    const fileName = doc.fileName || `${doc.title || 'Waves_Document'}.pdf`;
    try {
      if (preview.blob && await saveBlobNative(preview.blob, fileName)) return;
      if (doc.pdfUrl && await saveUrlNative(doc.pdfUrl, fileName)) return;
      throw new Error('Could not save this document. Please try again.');
    } catch (err) {
      console.error(err);
      onError?.(err);
    }
  };
  const headerButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 8,
    boxShadow: 'none',
    padding: '8px 12px',
    fontSize: 14,
    minHeight: 44,
    letterSpacing: 0,
  };

  return (
    // data-glass: the preview shell + header pick up the glass material like
    // every other portal overlay (owner 2026-07-09); the document itself
    // stays opaque inside its iframe. Inert without the glass theme.
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={doc.title || 'Document preview'} data-glass="modal" style={{
      position: 'fixed', inset: 0, zIndex: 9999, background: '#FAF8F3',
      display: 'flex', flexDirection: 'column',
      paddingLeft: 'env(safe-area-inset-left, 0px)',
      paddingRight: 'env(safe-area-inset-right, 0px)',
      paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      boxSizing: 'border-box',
    }}>
      <div data-glass="soft" style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: 'calc(env(safe-area-inset-top, 0px) + 10px) 14px 10px',
        background: B.white, borderBottom: '1px solid #E7E2D7', flexShrink: 0,
        position: 'relative',
      }}>
        <div style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 700, color: B.glassNavy, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {doc.title || 'Document'}
        </div>
        {canSave && (
          <button type="button" onClick={handleSave} style={headerButton} aria-label="Save or share this document">
            <Icon name="download" size={15} strokeWidth={2} style={{ marginRight: 5 }} />
            Save
          </button>
        )}
        <button type="button" onClick={onClose} style={{ ...headerButton, padding: '8px 10px' }} aria-label="Close preview">
          <Icon name="x" size={16} strokeWidth={2} />
        </button>
      </div>
      {src ? (
        <iframe
          src={src}
          title={doc.title || 'Document preview'}
          style={{ flex: 1, width: '100%', border: 'none', background: '#fff' }}
        />
      ) : (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: 14 }}>
          {loading ? 'Loading your report…' : 'This document is not ready yet.'}
        </div>
      )}
    </div>
  );
}

function DocumentSection({ section, items, emptyMessage, onDownload, onShare, onShareWithRealtor, shareStatus, getExpirationBadge, formatDate, relativeTime, formatSize, customer, compact }) {
  const portalGlass = usePortalGlass();
  // Dropdown behavior: sections with documents open themselves; empty
  // categories stay collapsed so the tab isn't a wall of "Nothing here yet".
  const [open, setOpen] = useState(items.length > 0);
  const muted = '#475569';
  const subtle = portalGlass ? GLASS_SUBTLE : '#FAF8F3';
  const actionButton = {
    ...PORTAL_BUTTON_BASE,
    background: '#fff',
    color: B.glassNavy,
    border: '1px solid #D8D0C0',
    borderRadius: 8,
    boxShadow: 'none',
    padding: '8px 12px',
    fontSize: 14,
    minHeight: 44,
    letterSpacing: 0,
  };

  return (
    <section data-glass="card" style={{
      background: B.white,
      borderRadius: 8,
      overflow: 'hidden',
      border: '1px solid #E7E2D7',
      boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
      position: 'relative',
    }}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        data-glass="soft"
        style={{
          width: '100%',
          border: 'none',
          background: 'rgba(248,252,254,0.72)',
          padding: '16px 18px',
          cursor: 'pointer',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          textAlign: 'left',
          fontFamily: FONTS.body,
          position: 'relative',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>
            <span style={{ display: 'block', fontSize: 20, fontWeight: 700, color: B.glassNavy }}>{section.label}</span>
            <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: muted }}>
              {items.length} document{items.length === 1 ? '' : 's'}
            </span>
          </span>
        </div>
        <Icon name="chevronDown" size={18} strokeWidth={2} style={{ color: muted, transform: open ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.2s ease' }} />
      </button>

      {open && (
        <div style={{ padding: '0 18px 16px' }}>
          {/* Service reports get a visual slider (owner 2026-07-09): one card
              per past visit with the tech's first photo, swipeable so clients
              can slide through their report history. Tapping opens the report
              via the same handler as the list rows. The detailed list below
              keeps the download/share actions. */}
          {section.id === 'service_reports' && items.length > 0 && (
            <div style={{
              display: 'flex', gap: 12, overflowX: 'auto', scrollSnapType: 'x mandatory',
              WebkitOverflowScrolling: 'touch', padding: '2px 0 12px', scrollbarWidth: 'thin',
            }}>
              {items.map((doc) => (
                <button
                  key={`slide-${doc.id}`}
                  type="button"
                  onClick={() => onDownload(doc)}
                  data-glass="soft"
                  aria-label={`Open ${doc.title}`}
                  style={{
                    // Exactly three cards fill the rail on desktop (owner
                    // 2026-07-09); older reports overflow into the
                    // horizontal scroll. Mobile keeps a fixed swipe width.
                    flex: compact ? '0 0 180px' : '0 0 calc((100% - 24px) / 3)', scrollSnapAlign: 'start',
                    display: 'flex', flexDirection: 'column', textAlign: 'left',
                    background: '#fff', border: '1px solid #E7E2D7', borderRadius: 12,
                    boxShadow: '0 4px 14px rgba(4, 57, 94, 0.08)',
                    overflow: 'hidden', padding: 0, cursor: 'pointer', position: 'relative',
                    fontFamily: FONTS.body,
                  }}
                >
                  {doc.previewImage ? (
                    // Eager: presigned URL — lazy deferred the fetch past
                    // expiry (same class as the report photo strips).
                    <img
                      src={doc.previewImage}
                      alt=""
                      style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', display: 'block' }}
                    />
                  ) : (
                    <div style={{
                      width: '100%', aspectRatio: '4 / 3', display: 'flex',
                      alignItems: 'center', justifyContent: 'center',
                      background: '#F8FCFE', color: B.glassNavy,
                    }}>
                      <Icon name="clipboard" size={28} strokeWidth={1.6} />
                    </div>
                  )}
                  <div style={{ padding: '10px 12px 12px' }}>
                    <div style={{
                      fontSize: 14, fontWeight: 700, color: B.glassNavy, lineHeight: 1.3,
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}>
                      {(doc.title || '').replace(/^Visit Report — /, '')}
                    </div>
                    <div style={{ marginTop: 3, fontSize: 14, color: muted }}>{formatDate(doc)}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
          {items.length === 0 ? (
            <PortalInlineState
              icon="document"
              title="Nothing here yet"
              message={emptyMessage}
            />
          ) : (
            <div style={{ borderTop: '1px solid #E7E2D7' }}>
              {items.map((doc, idx) => {
              const expBadge = doc.expirationDate ? getExpirationBadge(doc.expirationDate) : null;
              const share = shareStatus[doc.id];
              const isWdo = doc.documentType === 'wdo_inspection';
              const isInsurance = doc.documentType === 'insurance_cert';
              const isServiceReport = doc.documentType === 'service_report';
              const canOpen = !!(doc.viewUrl || doc.isProjectReport);
              // Stored documents without a file: the server returns
              // downloadUrl: null / shareable: false and rejects /share with
              // 409 — don't offer actions that can only fail.
              // C4: a link-less doc's share mints via POST /documents/share
              // — not a cancelled read, so the button would only 401. Docs
              // with their own view URL share without the API and stay.
              // A contact session (contact login) never shares a document out.
              const canShare = doc.shareable !== false
                && customer?.actor?.kind !== 'contact'
                && !(customer?.cancelled === true && !doc.viewUrl && !doc.isProjectReport);
              const canDownload = !!(canOpen || doc.downloadUrl || (doc.isAutoGenerated && doc.linkedServiceRecordId));
              const meta = [
                formatDate(doc),
                relativeTime(doc),
                doc.fileSizeBytes ? formatSize(doc.fileSizeBytes) : null,
                doc.isAutoGenerated ? 'Generated by Waves' : null,
              ].filter(Boolean);

              return (
                <div key={doc.id} style={{
                  padding: '16px 0',
                  borderTop: idx === 0 ? 'none' : '1px solid #E7E2D7',
                }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                    <span style={{
                      width: 38,
                      height: 38,
                      borderRadius: 8,
                      flexShrink: 0,
                      background: doc.isAutoGenerated ? '#F8FCFE' : subtle,
                      border: '1px solid #E7E2D7',
                      color: B.glassNavy,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}>
                      <Icon name={isWdo || isServiceReport ? 'clipboard' : isInsurance ? 'shield' : 'document'} size={18} strokeWidth={2} />
                    </span>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{
                        fontSize: 15,
                        fontWeight: 700,
                        color: B.glassNavy,
                        lineHeight: 1.25,
                      }}>{doc.title}</div>
                      {doc.description && (
                        <div style={{ marginTop: 3, fontSize: 14, color: muted, lineHeight: 1.45 }}>
                          {doc.description}
                        </div>
                      )}
                      <div style={{ fontSize: 14, color: muted, marginTop: 5, fontWeight: 700 }}>
                        {meta.join(' - ')}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                        {expBadge && (
                          <span style={{
                            fontSize: 14,
                            fontWeight: 700,
                            padding: '4px 8px',
                            borderRadius: 8,
                            background: expBadge.bg,
                            color: expBadge.color,
                          }}>{expBadge.label}</span>
                        )}
                        {doc.isSharedWithThirdParty && (
                          <span style={{
                            fontSize: 14,
                            fontWeight: 700,
                            padding: '4px 8px',
                            borderRadius: 8,
                            background: '#F8FCFE',
                            color: B.glassNavy,
                          }}>Shared</span>
                        )}
                        {isInsurance && (doc.licenseNumber || customer?.licenseNumber) && (
                          <span style={{
                            fontSize: 14,
                            fontWeight: 700,
                            padding: '4px 8px',
                            borderRadius: 8,
                            background: subtle,
                            color: muted,
                            border: '1px solid #E7E2D7',
                          }}>License {doc.licenseNumber || customer.licenseNumber}</span>
                        )}
                      </div>
                      {isWdo && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                          <button type="button" onClick={() => onShareWithRealtor(doc)} style={actionButton}>
                            <Icon name="mail" size={14} strokeWidth={2} style={{ marginRight: 5 }} />
                            Realtor email
                          </button>
                        </div>
                      )}
                    </div>

                    {(canShare || canDownload) ? (
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: canShare && canDownload ? '1fr 1fr' : '1fr',
                        gap: 8,
                        flexShrink: 0,
                        width: compact ? '100%' : 'auto',
                        alignItems: 'stretch',
                      }}>
                        {canShare && (
                          <button
                            type="button"
                            onClick={() => onShare(doc)}
                            disabled={share === 'copying'}
                            style={{
                              ...actionButton,
                              background: share === 'copied' ? GLASS_SUBTLE : '#fff',
                              color: B.glassNavy,
                              opacity: share === 'copying' ? 0.65 : 1,
                              cursor: share === 'copying' ? 'wait' : 'pointer',
                            }}
                            aria-label={`Share ${doc.title || 'document'}`}
                          >
                            <Icon name={share === 'copied' ? 'check' : 'share'} size={14} strokeWidth={2} style={{ marginRight: 5 }} />
                            {share === 'copied' ? 'Copied' : share === 'copying' ? 'Copying' : 'Share'}
                          </button>
                        )}
                        {canDownload && (
                          <button
                            type="button"
                            onClick={() => onDownload(doc)}
                            style={actionButton}
                            aria-label={`${canOpen ? 'Open' : 'Download'} ${doc.title || 'document'}`}
                          >
                            <Icon name={canOpen ? 'arrowRight' : 'document'} size={14} strokeWidth={2} style={{ marginRight: 5 }} />
                            {canOpen ? 'Open' : 'Download'}
                          </button>
                        )}
                      </div>
                    ) : (
                      <span style={{ fontSize: 14, color: muted, fontWeight: 700, flexShrink: 0, alignSelf: 'center' }}>
                        Not available online
                      </span>
                    )}
                  </div>
                </div>
              );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// =========================================================================
// NEW REQUEST OVERLAY — shared support form triggered across the portal
// =========================================================================

// My Property under a SECONDARY saved-property selection (GitHub codex r4
// P1): the tab's facts, gate codes, pet plan, irrigation settings and access
// notes are stored per PROFILE (GET/PUT /property/preferences key on the
// customer, not the saved property) — rendering it under house B would show
// and overwrite house A's. Until those reads and writes are saved-property
// aware, the tab is explicitly profile-scoped: it names the address the
// details belong to and offers the switch, and nothing is read or written.
function PropertyProfileScopedNotice({ primaryEntry, onSwitch }) {
  const address = primaryEntry ? formatPropertyAddress(primaryEntry) : '';
  // Same tokens the tabs build locally (PORTAL_CARD_STYLE / PORTAL_SHELL /
  // PORTAL_BUTTON_BASE) — this component sits outside any tab.
  const card = { ...PORTAL_CARD_STYLE, position: 'relative' };
  const muted = PORTAL_SHELL.muted;
  const iconTile = { width: 38, height: 38, borderRadius: 8, background: '#F8FCFE', color: B.glassNavy, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 };
  const secondaryButton = { ...PORTAL_BUTTON_BASE, background: '#fff', color: B.glassNavy, border: '1px solid #D8D0C0', borderRadius: 10, boxShadow: 'none', padding: '10px 14px', fontSize: 14, minHeight: 44 };
  return (
    <section data-glass="card" style={{ ...card, padding: 24 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <span style={iconTile}><Icon name="house" size={16} strokeWidth={2} /></span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>Property details are kept for your primary address</div>
          <div style={{ fontSize: 14, color: muted, marginTop: 6, lineHeight: 1.5 }}>
            {address
              ? <>Gate codes, pet and access notes, and watering settings on file belong to <strong>{address}</strong>. Switch to that property to view or edit them.</>
              : 'Gate codes, pet and access notes, and watering settings are kept with your primary address, which is not available to switch to right now. Call or text Waves to update them.'}
          </div>
          {primaryEntry && typeof onSwitch === 'function' && (
            <button type="button" onClick={onSwitch} data-glass-accent="" style={{ ...secondaryButton, marginTop: 14, padding: '10px 14px', fontSize: 14 }}>
              View {primaryEntry.label || 'primary'} property details
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function ReportIssueOverlay({ open, onClose, onSubmitted, customer, propertyAddress: propertyAddressProp, currentEntry = null, savedScope = false, selectedProperty = null, scopeUnavailable = false, onSavedScopeUnavailable = null, initialValues = null }) {
  // A house is selected (a saved-property id on the selection) whether or
  // not the retained list has an entry for it — see scopeEchoMismatch.
  const selectionNamed = (selectedProperty && selectedProperty.propertyId) || null;
  useLockBodyScroll(open);
  const dialogRef = useModalFocus(open, onClose);
  const viewport = useSheetViewport(open, dialogRef);
  const compact = useIsMobile(760);
  const [category, setCategory] = useState('');
  const [urgency, setUrgency] = useState('routine');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [photos, setPhotos] = useState([]); // array of { preview, data? } or { preview, photoId }
  const [photoIdSource, setPhotoIdSource] = useState(null);
  // FileReader is async — submitting while a selection is still being read
  // silently sent the request WITHOUT the photo. A COUNTER, not a boolean:
  // two overlapping handlePhoto calls each read files, and a boolean cleared
  // by the first-finishing batch would unblock submit while the second is
  // still reading. photoProcessing is derived (> 0) so submit/picker stay
  // blocked until every in-flight read settles.
  const [photoReadCount, setPhotoReadCount] = useState(0);
  const photoProcessing = photoReadCount > 0;
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submittedNote, setSubmittedNote] = useState('');
  const [submitError, setSubmitError] = useState('');
  const lastServiceState = useOverlayLastService(open, currentEntry, savedScope, selectionNamed);
  const lastService = lastServiceState.service;
  const scheduleClose = useCancellableTimer(open);
  const [nextService, setNextService] = useState(null);
  // /api/schedule payload — carries the server-gated streamline handoff flag
  // (overlayHandoff), the re-service picker url/lanes, and the per-visit
  // reschedule token links. Null until loaded (or on failure), which renders
  // the classic ticket form — the handoff only ever REPLACES the form when
  // the server explicitly grants it.
  const [scheduleData, setScheduleData] = useState(null);
  const fileRef = useRef(null);
  // Photo ID hands off here with a category/location/note/photos it already
  // gathered (see PhotoId.jsx) — seed the form on the open transition only,
  // so it never clobbers what the customer types after the sheet lands.
  // Every field is REPLACED (including empty ones), not merged — the overlay
  // stays mounted across opens, so a truthy-only seed would let a stale
  // value from an earlier session (manual or a different Photo ID handoff)
  // survive into this one (Codex r2 P1: "open a history result with
  // photos: [] still shows the previous identification's photos"). The
  // handoff-seeded state is then cleared again when THIS session closes
  // (submitted or cancelled), so a later plain "New Request" open — or the
  // next handoff — never inherits it either.
  const wasOpenRef = useRef(false);
  const seededByHandoffRef = useRef(false);
  const submittedRef = useRef(false);
  submittedRef.current = submitted;
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (initialValues) {
        seededByHandoffRef.current = true;
        setCategory(initialValues.category || '');
        setDescription(initialValues.note || '');
        // Restore routine urgency on handoff (Codex r7 P2).
        setUrgency('routine');
        setLocation(initialValues.location || '');
        setPhotos(Array.isArray(initialValues.photos) ? initialValues.photos.slice(0, photoLimit) : []);
        setPhotoIdSource(initialValues.photoIdSource || null);
      } else {
        seededByHandoffRef.current = false;
        setPhotoIdSource(null);
      }
    } else if (!open && wasOpenRef.current) {
      if (seededByHandoffRef.current || submittedRef.current) {
        setCategory(''); setDescription(''); setUrgency('routine');
        setLocation(''); setPhotos([]);
      }
      setSubmitted(false);
      setSubmittedNote('');
      setPhotoIdSource(null);
      seededByHandoffRef.current = false;
    }
    wasOpenRef.current = open;
  }, [open, initialValues]);

  useEffect(() => {
    if (!open) return undefined;
    let stale = false;
    setSubmitError('');
    // The "defer until your visit on …" advisory follows the house too: a
    // next visit echoed under another house than this overlay names is not
    // this house's (GitHub codex r13 P2).
    api.getNextService().then(d => {
      if (!stale && !scopeEchoMismatch(d.propertyScope, currentEntry, savedScope, selectionNamed)) setNextService(d.next || null);
    }).catch(() => {});
    // Fail-closed on every path: reset BEFORE the fetch and null on failure,
    // so a reopen after the streamline kill switch (or an eligibility change)
    // can never keep serving a stale handoff off the previous payload — a
    // fetch miss renders the classic ticket form. The stale flag discards
    // responses from an obsolete open/close cycle.
    setScheduleData(null);
    api.getSchedule()
      .then(d => { if (!stale) setScheduleData(d || null); })
      .catch(() => { if (!stale) setScheduleData(null); });
    return () => { stale = true; };
  }, [open]);

  const requestCategories = [
    { value: 'pest_issue', label: 'Pest issue', shortLabel: 'Pest', icon: 'bug', description: 'Activity inside, outside, or around entry points.' },
    { value: 'lawn_concern', label: 'Lawn concern', shortLabel: 'Lawn', icon: 'leaf', description: 'Weeds, turf stress, irrigation, or lawn pests.' },
    { value: 'billing', label: 'Billing help', shortLabel: 'Billing', icon: 'card', description: 'Invoices, payments, credits, or account questions.' },
    { value: 'schedule_change', label: 'Schedule change', shortLabel: 'Schedule', icon: 'calendar', description: 'Move, add, or adjust an upcoming visit.' },
  ];

  const locationOptions = [
    { value: 'front_yard', label: 'Front Yard' },
    { value: 'back_yard', label: 'Back Yard' },
    { value: 'side_yard', label: 'Side Yard' },
    { value: 'inside_home', label: 'Inside Home' },
    { value: 'garage_lanai', label: 'Garage / Lanai' },
    { value: 'garden_beds', label: 'Garden Beds' },
    { value: 'other', label: 'Other' },
  ];

  const problemCategoryValues = ['pest_issue', 'lawn_concern', 'schedule_change'];
  const isProblemCategory = problemCategoryValues.includes(category);
  const selectedCategory = requestCategories.find(c => c.value === category);
  // The house this ticket is about: the SELECTED saved property's address
  // (the server files the ticket under the same selection — codex #4207
  // GitHub r3 P1), not the profile mirror, which is always the primary.
  const propertyAddress = propertyAddressProp !== undefined ? propertyAddressProp : formatPropertyAddress(customer);
  const customerName = [customer?.firstName, customer?.lastName].filter(Boolean).join(' ');

  // Callback recognition: pest/lawn issue within 30 days of last service
  const activeTierName = resolveActiveTierName(customer);
  const tierName = activeTierName || 'No Plan';
  const isCallbackEligible = isProblemCategory && lastService && (() => {
    const svcDate = parseDate(lastService.date);
    const daysSince = (new Date() - svcDate) / (1000 * 60 * 60 * 24);
    return daysSince <= 30 && daysSince >= 0;
  })();

  // Streamline handoff (owner ruling 2026-08-08: re-services go through the
  // /reservice/:token picker ONLY). Server-gated end to end: overlayHandoff is
  // computed from GATE_RESERVICE_STREAMLINE and reservice.url/lanes only exist
  // while GATE_RESERVICE_SELF_SERVE grants a lane — with either gate dark this
  // is null and the overlay renders exactly as it does today. When granted,
  // the eligible pest/lawn ticket form is REPLACED by the picker CTA (the
  // picker's own details box reaches dispatch notes; photos are accepted as
  // lost on this lane — the ticket form survives only for ineligible plans).
  // The schedule read echoes the selection it was scoped to; a mismatch with
  // the house this overlay names (the selected secondary was retired while
  // the page stayed open — the server fell back to the primary) withholds
  // every action here — the picker handoff, the per-visit reschedule links
  // AND the ticket itself, which the server would file under the fallback
  // house — until the selection is refreshed (uncapped codex r1n P1).
  // scopeUnavailable: the page already knows there is no house (every saved
  // property retired) — withheld before any read lands, no re-read to ask for.
  const scopeStale = scopeUnavailable || scopeEchoMismatch(scheduleData?.propertyScope, currentEntry, savedScope, selectionNamed);
  useEffect(() => { if (scopeStale && !scopeUnavailable && onSavedScopeUnavailable) onSavedScopeUnavailable(); }, [scopeStale, scopeUnavailable, onSavedScopeUnavailable]);
  // Shown in the address slot while the selection is being refreshed.
  const propertyAddressShown = scopeStale ? 'Refreshing your property selection…' : propertyAddress;
  const overlayHandoff = !scopeStale && !!scheduleData?.overlayHandoff;
  const handoffLane = category === 'pest_issue' ? 'pest' : category === 'lawn_concern' ? 'lawn' : null;
  // A Photo ID handoff (initialValues set) already made its OWN next-step
  // decision server-side — 'reservice' goes straight to the /reservice/:token
  // link from the sheet itself and never opens this overlay at all; 'request'
  // / 'inspection' / 'unclear' land here specifically because Photo ID
  // decided this is NOT an automatic re-service. This generic
  // schedule-derived streamline must not override that with its own "book
  // your free re-service" CTA — doing so would silently swap out the
  // prefilled note/photos for an unrelated picker (Codex r3 P1).
  const pickerHandoffUrl = !initialValues && overlayHandoff && handoffLane && scheduleData?.reservice?.url
    && (scheduleData.reservice.lanes || []).includes(handoffLane)
    ? scheduleData.reservice.url
    : null;
  // schedule_change: offer each upcoming visit's own /reschedule/:token page
  // (the same page the reminder texts link). The ticket form stays below for
  // adds/adjustments a per-visit move can't express.
  const reschedulableVisits = overlayHandoff && category === 'schedule_change'
    ? (scheduleData?.upcoming || []).filter(v => v.rescheduleUrl)
    : [];

  // Schedule awareness: next service within 3 days
  const nextServiceSoon = nextService && (() => {
    const nextDate = parseDate(nextService.date);
    const daysUntil = (nextDate - new Date()) / (1000 * 60 * 60 * 24);
    return daysUntil >= 0 && daysUntil <= 3;
  })();
  const nextServiceDateStr = nextService ? fmtDate(nextService.date, { month: 'short', day: 'numeric' }) : '';
  const lastServiceDateStr = formatLastServiceLabel(lastServiceState);
  const descriptionLimit = 500;
  const photoLimit = 3;
  const canSubmit = !!category && !!description.trim() && !submitting && !scopeStale;
  const photosRemaining = Math.max(0, photoLimit - photos.length);

  const muted = PORTAL_SHELL.muted;
  const card = {
    background: PORTAL_SHELL.surface,
    border: `1px solid ${PORTAL_SHELL.border}`,
    borderRadius: 8,
    boxShadow: PORTAL_SHELL.shadowSoft,
    position: 'relative',
  };
  const sectionTitle = CUSTOMER_SECTION_LABEL;
  const helperText = {
    marginTop: 4,
    fontSize: 14,
    color: muted,
    lineHeight: 1.45,
  };
  const iconTile = {
    width: 36,
    height: 36,
    borderRadius: 8,
    background: PORTAL_SHELL.soft,
    color: PORTAL_SHELL.text,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  };
  const secondaryAction = {
    minHeight: 44,
    borderRadius: 8,
    border: `1px solid ${PORTAL_SHELL.borderStrong}`,
    background: PORTAL_SHELL.surface,
    color: PORTAL_SHELL.text,
    fontSize: 14,
    fontWeight: 700,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    textDecoration: 'none',
    cursor: 'pointer',
  };

  const toggleLocation = (val) => {
    setLocation(prev => prev === val ? '' : val);
  };

  // Some browsers report an empty file.type for HEIC/HEIF, and FileReader
  // then emits data:;base64,… with no mime — which the server's data-URL
  // prefix check rejects wholesale. Rebuild the prefix from the extension so
  // the accepted-but-typeless file still uploads with a valid mime.
  const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif' };
  const mimeFromName = (name) => EXT_MIME[String(name || '').split('.').pop().toLowerCase()] || null;

  const readPhotoFile = (file) => new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (ev) => {
      let dataUrl = ev.target.result;
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:;base64,')) {
        const mime = file.type || mimeFromName(file.name);
        // No inferable image mime → drop it (filtered below) rather than
        // send a body the server will reject.
        if (!mime) return resolve(null);
        dataUrl = `data:${mime};base64,${dataUrl.slice('data:;base64,'.length)}`;
      }
      resolve({ preview: dataUrl, data: dataUrl, name: file.name });
    };
    // A corrupt/unreadable file fires error/abort instead of load — settle
    // with null so one bad image can't hang Promise.all (and the photo
    // picker) forever; nulls are filtered out below.
    reader.onerror = () => resolve(null);
    reader.onabort = () => resolve(null);
    reader.readAsDataURL(file);
  });

  // Mirror the server's photo rules HERE (request-photo-validation.js:
  // jpeg/png/webp/heic + 5MB decoded): the picker accepted GIFs and
  // oversized files that the backend later rejected wholesale, after the
  // customer had already left the form. An empty file.type passes through —
  // some browsers report none for HEIC and the server re-validates by the
  // data-URL mime anyway.
  const PHOTO_TYPE_RE = /^image\/(jpeg|jpg|png|webp|heic|heif)$/i;
  const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

  const handlePhoto = async (e) => {
    const all = Array.from(e.target.files || []);
    e.target.value = '';
    if (!all.length) return;
    const usable = all
      // Accept by mime when present; when empty (HEIC on some browsers),
      // require a recognized extension so readPhotoFile can rebuild the
      // data-URL prefix — an empty type with no usable extension would
      // upload as data:;base64 and be server-rejected.
      .filter(f => (f.type ? PHOTO_TYPE_RE.test(f.type) : !!mimeFromName(f.name)) && f.size <= MAX_PHOTO_BYTES)
      .slice(0, photosRemaining);
    const rejectedCount = all.length - usable.length;
    setSubmitError(rejectedCount > 0
      ? `${rejectedCount === 1 ? 'One photo was' : `${rejectedCount} photos were`} skipped — photos must be JPG, PNG, WebP, or HEIC and under 5 MB each.`
      : '');
    if (!usable.length) return;
    setPhotoReadCount(c => c + 1);
    try {
      const nextPhotos = (await Promise.all(usable.map(readPhotoFile))).filter(Boolean);
      setPhotos(prev => [...prev, ...nextPhotos].slice(0, photoLimit));
    } finally {
      setPhotoReadCount(c => Math.max(0, c - 1));
    }
  };

  // Native iOS shell: use the Capacitor camera/photo picker instead of the
  // <input type="file"> (more reliable inside a WKWebView). If the Camera plugin
  // isn't in this build (older binary loading newer web code), fall back to the
  // file input so the photo tile never silently does nothing. User cancel = no-op.
  const handleNativePhoto = async () => {
    if (photosRemaining <= 0) return;
    // Hold the busy counter across native capture too — on iPad the photo
    // sheet is a popover, so Submit stays tappable mid-capture.
    setPhotoReadCount(c => c + 1);
    try {
      const result = await captureCameraPhoto();
      if (result.photo) {
        setPhotos(prev => [...prev, result.photo].slice(0, photoLimit));
      } else if (result.unavailable) {
        fileRef.current?.click();
      }
    } finally {
      setPhotoReadCount(c => Math.max(0, c - 1));
    }
  };

  const removePhoto = (idx) => {
    setPhotos(prev => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e) => {
    e?.preventDefault();
    // Handoff-active categories have no submit button, but a stale Enter-key
    // submit must not file the ticket the picker replaced.
    if (pickerHandoffUrl) return;
    if (!category || !description.trim()) {
      setSubmitError('Choose a request type and add a short description so the team has enough context.');
      return;
    }
    if (photoProcessing) {
      setSubmitError('One moment — your photo is still being added.');
      return;
    }
    setSubmitting(true);
    setSubmitError('');
    try {
      const result = await api.createRequest({
        category,
        subject: description.trim().slice(0, 80),
        description: description.trim(),
        urgency: isProblemCategory ? urgency : 'routine',
        locationOnProperty: location || null,
        // Newly captured/live Photo ID photos carry base64 data. Saved
        // history attachments carry only a photoId and are copied from
        // private storage by the server after ownership validation.
        photos: photos.filter(p => p.data).map(p => p.data),
        ...(photoIdSource?.type && photoIdSource?.id ? {
          photoIdSource: {
            type: photoIdSource.type,
            id: photoIdSource.id,
            photoIds: photos.filter(p => p.photoId).map(p => p.photoId),
          },
        } : {}),
        // The house shown in this overlay — the server refuses the ticket
        // when its resolved scope names another (uncapped codex r1o P1).
        // Pinned to the SELECTION when the list has no entry for it yet — the
        // entry's id and the selection's id are the same house whenever both
        // exist (uncapped codex r2a P1) — and independently of the list: a
        // fresh session whose /auth/properties read failed while /auth/me
        // resolved a house still binds its ticket to that house (uncapped
        // codex r2c P1); the server answers 409 on a mismatch.
        ...(currentEntry?.propertyId || selectedProperty?.propertyId
          ? { expectedPropertyId: String(currentEntry?.propertyId || selectedProperty.propertyId) } : {}),
      });
      // A retry returns the original request without replacing its photos.
      // Its count cannot prove that newly selected photos were saved.
      const hadNote = result?.deduped && photos.length > 0;
      const existingPhotoCount = Number(result?.request?.photoCount) || 0;
      setSubmittedNote(hadNote
        ? `We already received this request${existingPhotoCount > 0 ? ` with ${existingPhotoCount} photo${existingPhotoCount === 1 ? '' : 's'} attached` : ''}. This retry did not change its photos. Text us any additional photos.`
        : '');
      setSubmitted(true);
      onSubmitted?.();
      scheduleClose(() => {
        setSubmitted(false);
        setCategory(''); setDescription('');
        setUrgency('routine'); setLocation(''); setPhotos([]); setSubmitError('');
        setPhotoIdSource(null);
        setSubmittedNote('');
        onClose();
        // Give the photos-not-attached note time to be read before closing.
      }, hadNote ? 7000 : 2500);
    } catch (err) {
      console.error(err);
      // The selection went stale between open and submit: re-read the list so
      // the overlay names the house the server will actually bind to.
      if (err?.code === 'property_selection_stale' && onSavedScopeUnavailable) onSavedScopeUnavailable();
      setSubmitError(whenOffline(err?.message || 'Could not submit the request. Please try again or call Waves at (941) 297-5749.'));
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  const overlayBackdropBlur = compact ? 'none' : 'blur(5px)';

  return (
    <div data-glass-scrim={compact ? undefined : ''} style={{
      position: 'fixed', inset: 0, zIndex: 1000,
      ...(compact && viewport ? { top: viewport.top, height: viewport.height, bottom: 'auto' } : {}),
      // Mobile: full-screen sheet — keep the backdrop clear so the glass
      // modal frosts the portal scene instead of an opaque tan wash.
      background: compact ? 'transparent' : 'rgba(15,23,42,0.48)',
      backdropFilter: overlayBackdropBlur,
      WebkitBackdropFilter: overlayBackdropBlur,
      display: 'flex',
      alignItems: compact ? 'stretch' : 'center',
      justifyContent: 'center',
      padding: compact ? 0 : 24,
    }}>
      <style>{`
        @keyframes requestOverlayIn { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes checkPop { 0% { transform: scale(0); opacity: 0; } 50% { transform: scale(1.2); } 100% { transform: scale(1); opacity: 1; } }
        @media (prefers-reduced-motion: reduce) {
          [data-request-overlay], [data-request-check] { animation: none !important; }
        }
      `}</style>

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="New request"
        data-request-overlay
        data-glass="modal"
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: compact ? 'none' : 720,
          height: compact ? '100%' : 'auto',
          maxHeight: compact ? 'none' : 'calc(100vh - 48px)',
          background: PORTAL_SHELL.page,
          borderRadius: compact ? 0 : 8,
          boxShadow: compact ? 'none' : '0 24px 70px rgba(15,23,42,0.28)',
          border: compact ? 'none' : `1px solid ${PORTAL_SHELL.border}`,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          animation: 'requestOverlayIn 0.22s ease',
        }}
      >
        <header style={{
          flexShrink: 0,
          background: 'rgba(255,255,255,0.88)',
          borderBottom: `1px solid ${PORTAL_SHELL.border}`,
          // Full-screen overlay: keep the header below the iOS status bar / notch.
          padding: compact
            ? 'calc(12px + env(safe-area-inset-top, 0px)) calc(14px + env(safe-area-inset-right, 0px)) 12px calc(14px + env(safe-area-inset-left, 0px))'
            : '14px 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span style={iconTile}>
              <Icon name="wrench" size={17} strokeWidth={2} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 20, fontWeight: 700, color: PORTAL_SHELL.text, lineHeight: 1.2 }}>New Request</div>
              <div style={{ fontSize: 14, color: muted, marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                Service, scheduling, and account help
              </div>
            </div>
          </div>
          <ShellCloseButton onClick={onClose} label="Close request" />
        </header>

        {submitted ? (
          <div role="status" style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: compact
              ? '20px calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))'
              : 32,
          }}>
            <div style={{ ...card, width: '100%', maxWidth: 460, padding: compact ? 24 : 30, textAlign: 'center' }}>
              <div data-request-check="" style={{ animation: 'checkPop 0.5s ease-out' }}>
                <span style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 68,
                  height: 68,
                  borderRadius: 8,
                  background: B.greenLight,
                  color: B.glassNavy,
                }}>
                  <Icon name="check" size={30} strokeWidth={2.2} />
                </span>
              </div>
              <div style={{ fontSize: 22, fontWeight: 700, color: B.glassNavy, marginTop: 16 }}>Request sent</div>
              <div style={{ fontSize: 15, color: B.textBody, marginTop: 8, lineHeight: 1.55 }}>
                Waves will review this and follow up, usually within one business hour between 8 AM and 8 PM.
                {urgency === 'urgent' && isProblemCategory ? ' Urgent requests are prioritized for the next available response.' : ''}
              </div>
              {submittedNote && (
                <div role="alert" style={{ fontSize: 14, color: B.glassNavy, background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8, padding: '10px 12px', marginTop: 10, lineHeight: 1.5, textAlign: 'left' }}>
                  {submittedNote}
                </div>
              )}
              <div style={{ marginTop: 18, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                <a data-glass-accent="" href="tel:+19412975749" style={secondaryAction}>Call</a>
                <a data-glass-accent="" href="sms:+19412975749" style={secondaryAction}>Text</a>
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              WebkitOverflowScrolling: 'touch',
              padding: compact
                ? '14px calc(14px + env(safe-area-inset-right, 0px)) 18px calc(14px + env(safe-area-inset-left, 0px))'
                : '18px 20px',
              display: 'grid',
              gap: 12,
            }}>
              {customer && (
                <section data-glass="card" style={{ ...card, padding: 14 }}>
                  <div style={{ display: 'grid', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span style={iconTile}><Icon name="house" size={16} strokeWidth={2} /></span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>
                          {customerName || 'Waves customer'}
                        </div>
                        {propertyAddressShown && (
                          <div style={{ fontSize: 14, color: muted, marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {propertyAddressShown}
                          </div>
                        )}
                      </div>
                    </div>
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: compact ? '1fr' : 'repeat(2, minmax(0, 1fr))',
                      gap: 8,
                    }}>
                      <div style={{ background: GLASS_SUBTLE, border: '1px solid rgba(255,255,255,0.65)', borderRadius: 8, padding: 10 }}>
                        <div data-glass="chip" style={sectionTitle}><Icon name="shield" size={14} strokeWidth={2} />Plan</div>
                        <div style={{ marginTop: 4, fontSize: 14, color: PORTAL_SHELL.text, fontWeight: 700 }}>
                          {activeTierName ? `WaveGuard ${tierName}` : 'No active plan'}
                        </div>
                      </div>
                      <div style={{ background: GLASS_SUBTLE, border: '1px solid rgba(255,255,255,0.65)', borderRadius: 8, padding: 10 }}>
                        <div data-glass="chip" style={sectionTitle}><Icon name="clock" size={14} strokeWidth={2} />Last service</div>
                        <div style={{ marginTop: 4, fontSize: 14, color: PORTAL_SHELL.text, fontWeight: 700 }}>{lastServiceDateStr}</div>
                      </div>
                    </div>
                  </div>
                </section>
              )}

              <section data-glass="card" style={{ ...card, padding: 16 }}>
                <div data-glass="chip" style={sectionTitle}><Icon name="message" size={14} strokeWidth={2} />Request type</div>
                <div style={helperText}>Pick the closest match so the right Waves team sees it first.</div>
                <div style={{
                  display: 'grid',
                  gridTemplateColumns: compact ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))',
                  gap: 8,
                  marginTop: 12,
                }}>
                  {requestCategories.map(c => {
                    const active = category === c.value;
                    return (
                      <button
                        key={c.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setCategory(c.value);
                          setSubmitError('');
                          if (!problemCategoryValues.includes(c.value)) setUrgency('routine');
                        }}
                        style={{
                          minHeight: compact ? 94 : 104,
                          borderRadius: 8,
                          border: `1px solid ${active ? B.yellow : 'rgba(255,255,255,0.7)'}`,
                          background: active ? 'rgba(255,214,102,0.22)' : GLASS_SUBTLE,
                          color: PORTAL_SHELL.text,
                          cursor: 'pointer',
                          textAlign: 'left',
                          padding: 10,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                          fontFamily: FONTS.body,
                          boxShadow: active ? '0 0 0 2px rgba(0,156,222,0.12)' : 'none',
                        }}
                      >
                        <span style={{ ...iconTile, width: 34, height: 34, background: active ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.6)' }}>
                          <Icon name={c.icon} size={16} strokeWidth={2} />
                        </span>
                        <span>
                          <span style={{ display: 'block', fontSize: 14, fontWeight: 700 }}>{compact ? c.shortLabel : c.label}</span>
                          {!compact && <span style={{ display: 'block', marginTop: 3, fontSize: 14, color: muted, lineHeight: 1.35 }}>{c.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {pickerHandoffUrl && (
                <section data-glass="card" style={{
                  ...card,
                  padding: 16,
                  background: PORTAL_SHELL.successBg,
                  borderColor: PORTAL_SHELL.successBorder,
                }}>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                    <span style={{ ...iconTile, background: B.greenLight, color: B.glassNavy }}><Icon name="checkCircle" size={16} strokeWidth={2} /></span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.successText }}>Covered — book your free re-service</div>
                      <div style={{ marginTop: 2, fontSize: 14, color: PORTAL_SHELL.successText, lineHeight: 1.45 }}>
                        {activeTierName
                          ? `Re-services are included with your WaveGuard ${tierName} plan.`
                          : 'Re-services are included with your plan.'}
                        {' '}Pick a time that works and tell us what you're seeing — it goes straight on the schedule, no office follow-up needed.
                      </div>
                      <PortalSpaLink href={pickerHandoffUrl} onClick={onClose} data-glass-accent="" style={{
                        ...secondaryAction,
                        marginTop: 12,
                        padding: '0 16px',
                        background: B.glassNavy,
                        borderColor: B.glassNavy,
                        color: '#fff',
                        display: 'inline-flex',
                      }}>
                        Book a free re-service
                      </PortalSpaLink>
                    </div>
                  </div>
                </section>
              )}

              {reschedulableVisits.length > 0 && (
                <section data-glass="card" style={{ ...card, padding: 16 }}>
                  <div data-glass="chip" style={sectionTitle}><Icon name="calendar" size={14} strokeWidth={2} />Reschedule online</div>
                  <div style={helperText}>Move a visit yourself — each link opens that visit's scheduling page. Use the form below for anything else.</div>
                  <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
                    {reschedulableVisits.map(v => (
                      <div key={v.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>{v.serviceType || 'Service visit'}</div>
                          <div style={{ fontSize: 14, color: muted, marginTop: 2 }}>{fmtDate(v.date, { weekday: 'short', month: 'short', day: 'numeric' })}</div>
                        </div>
                        <PortalSpaLink href={v.rescheduleUrl} onClick={onClose} data-glass-accent="" style={{ ...secondaryAction, padding: '0 12px', flexShrink: 0 }}>
                          Reschedule
                        </PortalSpaLink>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {!pickerHandoffUrl && (isCallbackEligible || (nextServiceSoon && isProblemCategory)) && (
                <section style={{ display: 'grid', gap: 8 }}>
                  {isCallbackEligible && (category === 'pest_issue' || category === 'lawn_concern') && (
                    <div style={{
                      ...card,
                      padding: 12,
                      background: PORTAL_SHELL.successBg,
                      borderColor: PORTAL_SHELL.successBorder,
                      display: 'flex',
                      gap: 10,
                      alignItems: 'flex-start',
                    }}>
                      <span style={{ ...iconTile, background: B.greenLight, color: B.glassNavy }}><Icon name="checkCircle" size={16} strokeWidth={2} /></span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.successText }}>Covered callback</div>
                        <div style={{ marginTop: 2, fontSize: 14, color: PORTAL_SHELL.successText, lineHeight: 1.4 }}>
                          {activeTierName
                            ? `Callbacks are included with your WaveGuard ${tierName} plan when an issue returns soon after service.`
                            : 'Callbacks may be included when an issue returns soon after service.'}
                        </div>
                      </div>
                    </div>
                  )}
                  {nextServiceSoon && isProblemCategory && (
                    <div style={{
                      ...card,
                      padding: 12,
                      background: PORTAL_SHELL.soft,
                      borderColor: PORTAL_SHELL.softBorder,
                      display: 'flex',
                      gap: 10,
                      alignItems: 'flex-start',
                    }}>
                      <span style={iconTile}><Icon name="calendar" size={16} strokeWidth={2} /></span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>Upcoming visit</div>
                        <div style={{ marginTop: 2, fontSize: 14, color: PORTAL_SHELL.text, lineHeight: 1.4 }}>
                          Your next visit is {nextServiceDateStr}. Tell us if this can wait for that visit or needs a separate stop.
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {isProblemCategory && !pickerHandoffUrl && (
                <section data-glass="card" style={{ ...card, padding: 16 }}>
                  <div data-glass="chip" style={sectionTitle}><Icon name="zap" size={14} strokeWidth={2} />Priority</div>
                  <div style={helperText}>Routine is best for most issues. Use urgent for active interior activity or access-sensitive timing.</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginTop: 12 }}>
                    {[
                      { value: 'routine', label: 'Routine', desc: 'Next business window', icon: 'clock', color: B.wavesBlue, bg: '#F8FCFE' },
                      { value: 'urgent', label: 'Urgent', desc: 'Prioritize response', icon: 'warning', color: B.red, bg: '#FEF2F2' },
                    ].map(u => {
                      const active = urgency === u.value;
                      return (
                        <button
                          key={u.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setUrgency(u.value)}
                          style={{
                            minHeight: 72,
                            borderRadius: 8,
                            cursor: 'pointer',
                            border: `1px solid ${active ? u.color : 'rgba(255,255,255,0.7)'}`,
                            background: active ? u.bg : GLASS_SUBTLE,
                            textAlign: 'left',
                            padding: 12,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            fontFamily: FONTS.body,
                          }}
                        >
                          <span style={{ ...iconTile, background: active ? '#fff' : '#F8FCFE', color: active ? u.color : B.glassNavy }}>
                            <Icon name={u.icon} size={16} strokeWidth={2} />
                          </span>
                          <span style={{ minWidth: 0 }}>
                            <span style={{ display: 'block', fontSize: 14, fontWeight: 700, color: active ? u.color : B.glassNavy }}>{u.label}</span>
                            <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.35 }}>{u.desc}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {!pickerHandoffUrl && (
              <section data-glass="card" style={{ ...card, padding: 16 }}>
                <label htmlFor="portal-request-description" data-glass="chip" style={sectionTitle}><Icon name="clipboard" size={14} strokeWidth={2} />Details</label>
                <div style={helperText}>
                  {selectedCategory
                    ? `Tell us what you are seeing for ${selectedCategory.label.toLowerCase()}.`
                    : 'Tell us what you are seeing and what you need from Waves.'}
                </div>
                <textarea
                  id="portal-request-description"
                  name="requestDescription"
                  value={description}
                  onChange={e => { if (e.target.value.length <= descriptionLimit) setDescription(e.target.value); }}
                  rows={5}
                  aria-label="Describe what's happening"
                  placeholder="Example: I am seeing ants by the kitchen window and along the lanai door."
                  className="waves-focus-ring"
                  style={{
                    width: '100%',
                    minHeight: 132,
                    marginTop: 10,
                    padding: '12px 13px',
                    borderRadius: 8,
                    border: '1px solid #D8D0C0',
                    fontSize: 14,
                    fontFamily: FONTS.body,
                    color: B.glassNavy,
                    boxSizing: 'border-box',
                    resize: 'vertical',
                    background: '#fff',
                    lineHeight: 1.5,
                  }}
                  onFocus={e => e.target.style.borderColor = B.yellow}
                  onBlur={e => e.target.style.borderColor = '#D8D0C0'}
                />
                <div style={{
                  marginTop: 6,
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 10,
                  fontSize: 14,
                  color: description.length > 450 ? B.red : muted,
                }}>
                  <span>{description.trim() ? 'Enough detail helps dispatch route this quickly.' : 'A short description is required.'}</span>
                  <span>{description.length}/{descriptionLimit}</span>
                </div>
              </section>
              )}

              {isProblemCategory && !pickerHandoffUrl && (
                <section data-glass="card" style={{ ...card, padding: 16 }}>
                  <div data-glass="chip" style={sectionTitle}><Icon name="map" size={14} strokeWidth={2} />Location</div>
                  <div style={helperText}>Select the area where the issue is happening.</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7, marginTop: 12 }}>
                    {locationOptions.map(l => {
                      const active = location === l.value;
                      return (
                        <button data-glass-accent={active ? '' : undefined}
                          key={l.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleLocation(l.value)}
                          style={{
                            minHeight: 44,
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: `1px solid ${active ? B.yellow : 'rgba(255,255,255,0.7)'}`,
                            background: active ? 'rgba(255,214,102,0.22)' : GLASS_SUBTLE,
                            color: active ? B.glassNavy : B.textBody,
                            cursor: 'pointer',
                            fontSize: 14,
                            fontWeight: 700,
                          }}
                        >
                          {l.label}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {!pickerHandoffUrl && (
              <section data-glass="card" style={{ ...card, padding: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
                  <div>
                    <div data-glass="chip" style={sectionTitle}><Icon name="camera" size={14} strokeWidth={2} />Photos</div>
                    <div style={helperText}>Optional, up to {photoLimit}. Photos help the technician identify the issue before arrival.</div>
                  </div>
                  <div style={{ fontSize: 14, color: muted, fontWeight: 700, whiteSpace: 'nowrap' }}>{photos.length}/{photoLimit}</div>
                </div>
                <input
                  ref={fileRef}
                  id="portal-request-photos"
                  name="requestPhotos"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"
                  multiple
                  onChange={handlePhoto}
                  style={{ display: 'none' }}
                />
                <div style={{ display: 'grid', gridTemplateColumns: compact ? '1fr' : '160px 1fr', gap: 10, marginTop: 12 }}>
                  {photosRemaining > 0 && (
                    <button
                      type="button"
                      onClick={isNativeApp() ? handleNativePhoto : () => fileRef.current?.click()}
                      disabled={photoProcessing}
                      style={{
                        minHeight: compact ? 64 : 92,
                        borderRadius: 8,
                        cursor: photoProcessing ? 'wait' : 'pointer',
                        border: '1px dashed rgba(4,57,94,0.28)',
                        background: GLASS_SUBTLE,
                        color: B.glassNavy,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        fontWeight: 700,
                        opacity: photoProcessing ? 0.6 : 1,
                      }}
                    >
                      <Icon name="camera" size={22} strokeWidth={2} />
                      <span style={{ fontSize: 14 }}>{photoProcessing ? 'Adding…' : 'Add photos'}</span>
                      <span style={{ fontSize: 14, color: muted, fontWeight: 700 }}>{photosRemaining} remaining</span>
                    </button>
                  )}
                  <div style={{
                    display: photos.length ? 'grid' : 'flex',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(72px, 1fr))',
                    gap: 8,
                    alignItems: photos.length ? 'stretch' : 'center',
                    minHeight: photos.length ? 0 : 92,
                    borderRadius: 8,
                    border: photos.length ? 'none' : '1px solid rgba(255,255,255,0.65)',
                    background: photos.length ? 'transparent' : GLASS_SUBTLE,
                    padding: photos.length ? 0 : 12,
                    color: muted,
                    fontSize: 14,
                  }}>
                    {!photos.length && <span>No photos added yet.</span>}
                    {photos.map((p, i) => (
                      <div key={`${p.name || 'photo'}-${i}`} style={{ position: 'relative', aspectRatio: '1 / 1', minWidth: 0 }}>
                        {p.preview ? <img src={p.preview} alt="" style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'cover',
                          borderRadius: 8,
                          border: '1px solid #E7E2D7',
                          display: 'block',
                        }} /> : <div style={{ height: '100%', border: '1px solid #E7E2D7', borderRadius: 8, display: 'flex', alignItems: 'center', padding: 8, fontSize: 14, color: muted }}>Preview unavailable</div>}
                        <button
                          type="button"
                          onClick={() => removePhoto(i)}
                          aria-label={`Remove photo ${i + 1}`}
                          style={{
                            // 44x44 hit target; the visible 26x26 chip stays
                            // small so it doesn't swallow the thumbnail.
                            position: 'absolute',
                            top: -4,
                            right: -4,
                            width: 44,
                            height: 44,
                            background: 'transparent',
                            border: 'none',
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            padding: 0,
                          }}
                        >
                          <span aria-hidden="true" style={{
                            width: 26,
                            height: 26,
                            borderRadius: 8,
                            background: 'rgba(15,23,42,0.82)',
                            color: '#fff',
                            border: '1px solid rgba(255,255,255,0.65)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}>
                            <Icon name="close" size={13} strokeWidth={2.2} />
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
              )}

              {submitError && (
                <div role="alert" style={{
                  ...card,
                  padding: 12,
                  background: '#FEF2F2',
                  borderColor: '#FECACA',
                  color: B.red,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 10,
                  fontSize: 14,
                  lineHeight: 1.45,
                  fontWeight: 700,
                }}>
                  <Icon name="warning" size={16} strokeWidth={2} style={{ marginTop: 1 }} />
                  <span>{submitError}</span>
                </div>
              )}
            </div>

            <footer style={{
              flexShrink: 0,
              borderTop: '1px solid rgba(255,255,255,0.65)',
              background: 'rgba(255,255,255,0.88)',
              padding: compact
                ? '10px calc(14px + env(safe-area-inset-right, 0px)) calc(14px + env(safe-area-inset-bottom, 0px)) calc(14px + env(safe-area-inset-left, 0px))'
                : '14px 18px',
              display: 'grid',
              gridTemplateColumns: compact ? '1fr' : '1fr auto',
              gap: 10,
              alignItems: 'center',
            }}>
              <div style={{ display: 'flex', gap: 8, minWidth: 0 }}>
                <a data-glass-accent="" href="tel:+19412975749" style={{ ...secondaryAction, flex: compact ? 1 : '0 0 auto', padding: '0 12px' }}>
                  Call
                </a>
                <a data-glass-accent="" href="sms:+19412975749" style={{ ...secondaryAction, flex: compact ? 1 : '0 0 auto', padding: '0 12px' }}>
                  Text
                </a>
              </div>
              {pickerHandoffUrl ? (
                <a href={pickerHandoffUrl} data-glass-accent="" style={{
                  minHeight: 44,
                  borderRadius: 8,
                  border: 'none',
                  background: B.glassNavy,
                  color: '#fff',
                  fontSize: 14,
                  fontWeight: 700,
                  cursor: 'pointer',
                  textDecoration: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: '0 18px',
                  minWidth: compact ? '100%' : 180,
                }}>
                  Book a free re-service
                </a>
              ) : (
              <button data-glass-accent="" type="submit" disabled={!canSubmit} style={{
                minHeight: 44,
                borderRadius: 8,
                border: 'none',
                background: canSubmit ? B.glassNavy : '#D8D0C0',
                color: '#fff',
                fontSize: 14,
                fontWeight: 700,
                cursor: canSubmit ? 'pointer' : 'not-allowed',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: '0 18px',
                minWidth: compact ? '100%' : 180,
              }}>
                {submitting ? 'Sending...' : 'Submit Request'}
              </button>
              )}
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}

// =========================================================================
// MY REQUESTS CARD — recent receipts and the exact request opened from App
// =========================================================================
// The pill shows the office's real status on every Home visit, not only when the
// customer opened the request from a notification. An unknown value reads "Received".
const REQUEST_STATUS_LABELS = { new: 'Received', acknowledged: 'Acknowledged', scheduled: 'Scheduled', resolved: 'Resolved', closed: 'Closed', cancelled: 'Cancelled' };
// The office's terminal statuses (admin-requests.js TERMINAL_STATUSES): off the open list, still readable when a notification opens one.
const TERMINAL_REQUEST_STATUSES = ['resolved', 'closed', 'cancelled'];
function requestStatusLabel(status) {
  return REQUEST_STATUS_LABELS[status] || 'Received';
}

function MyRequestsCard({ focusRequestId } = {}) {
  const cardRef = useRef(null);
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const loadRequests = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    api.getRequests(focusRequestId)
      .then(d => { setRequests(d.requests || []); setLoading(false); })
      .catch(() => { setLoadError(true); setLoading(false); });
  }, [focusRequestId]);

  useEffect(() => { loadRequests(); }, [loadRequests]);

  useEffect(() => {
    if (!loading && focusRequestId) {
      cardRef.current?.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
      cardRef.current?.focus({ preventScroll: true });
    }
  }, [loading, focusRequestId]);

  if (loading) return null;

  if (loadError) {
    return (
      <section role="alert" data-glass="card" style={{
        background: B.white, borderRadius: 8, padding: 16,
        border: '1px solid #E7E2D7', boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
      }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy }}>Recent requests couldn&rsquo;t be loaded</div>
        <div style={{ fontSize: 14, color: '#475569', marginTop: 4 }}>A submitted request is not affected. Retry to view its receipt.</div>
        <button data-glass-accent="" type="button" onClick={loadRequests} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 10, padding: '8px 12px' }}>Try again</button>
      </section>
    );
  }

  const RECENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
  const recent = requests
    .filter(r => {
      if (focusRequestId) return r.id === focusRequestId;
      if (TERMINAL_REQUEST_STATUSES.includes(r.status)) return false; // dropped once the office marks it handled
      const created = new Date(r.createdAt).getTime();
      return Number.isFinite(created) && Date.now() - created < RECENT_WINDOW_MS;
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (!recent.length) return focusRequestId
    ? <section ref={cardRef} tabIndex={-1} role="status" data-glass="card" style={{ padding: 16 }}>This request isn’t available for the selected property.</section> : null;

  const muted = '#475569';

  return (
    <section ref={cardRef} tabIndex={-1} aria-label="My Requests" data-glass="card" style={{
      background: B.white,
      borderRadius: 8,
      padding: 16,
      border: '1px solid #E7E2D7',
      boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
      position: 'relative',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, marginBottom: 12 }}>
        <span style={{
          width: 38,
          height: 38,
          borderRadius: 8,
          background: '#F8FCFE',
          color: B.glassNavy,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}>
          <Icon name="clipboard" size={18} strokeWidth={2} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 20, fontWeight: 700, color: B.glassNavy }}>My Requests</div>
          <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>{focusRequestId ? 'View the latest status of this request.' : "We've got your recent requests — our team will follow up directly."}</div>
        </div>
      </div>

      <div style={{ display: 'grid', gap: 8 }}>
        {recent.slice(0, 3).map(r => {
          const created = new Date(r.createdAt);
          return (
            <article key={r.id} style={{
              border: '1px solid rgba(255,255,255,0.65)',
              borderRadius: 8,
              background: GLASS_SUBTLE,
              padding: 12,
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: B.glassNavy, lineHeight: 1.35 }}>{r.subject}</div>
                  <div style={{ fontSize: 14, color: muted, marginTop: 4 }}>
                    {r.category?.replace(/_/g, ' ')} · {formatETDateTime(created, { month: 'short', day: 'numeric', ...(focusRequestId ? { year: 'numeric' } : {}) })}
                  </div>
                </div>
                <span style={{
                  fontSize: 14,
                  fontWeight: 700,
                  padding: '5px 8px',
                  borderRadius: 8,
                  background: GLASS_SUBTLE,
                  color: B.glassNavy,
                  border: '1px solid #E7E2D7',
                  whiteSpace: 'nowrap',
                }}>{requestStatusLabel(r.status)}</span>
              </div>
              {r.urgency === 'urgent' && (
                <div style={{ marginTop: 8, fontSize: 14, color: B.red, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Icon name="warning" size={13} strokeWidth={2} /> Urgent priority
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

// =========================================================================
// MAIN PORTAL
// =========================================================================
// Bottom nav pins the four primary destinations plus "More" (5 items across,
// matching Apple HIG / Material 3 mobile bar limits); the rest live behind the
// "More" sheet. Desktop keeps all tabs via [...PRIMARY_TABS, ...MORE_TABS].
const PRIMARY_TABS = [
  { id: 'dashboard', label: 'Home', icon: 'home' },
  { id: 'visits', label: 'Visits', icon: 'calendar' },
  { id: 'billing', label: 'Billing', icon: 'card' },
  { id: 'plan', label: 'Plan', icon: 'plan' },
];
const MORE_TABS = [
  // Listed only while the server offers it (usePortalMessagesGate answers 200).
  { id: 'messages', label: 'Messages', icon: 'message', description: 'Questions and answers with our team' },
  { id: 'documents', label: 'Documents', icon: 'document', description: 'Reports, invoices, and agreements' },
  { id: 'property', label: 'My Property', icon: 'house', description: 'Property details and service notes' },
  { id: 'refer', label: 'Refer', icon: 'gift', description: 'Share Waves with friends and neighbors' },
];
// C4: the read-only surfaces a cancelled customer keeps — plan (cancelled
// state + restart), visit history, billing (pay what is owed), documents.
// Everything else needs an active plan and its reads are not widened.
const CANCELLED_TABS = ['plan', 'visits', 'billing', 'documents'];
// Contact session (GATE_CONTACT_LOGIN): an on-location contact signed in with
// their own number sees the schedule, visit history, tracking and service
// reports — nothing billing, plan, referral or property related (those routes
// answer 403 ACCOUNT_HOLDER_ONLY). Visits is home.
const CONTACT_TABS = ['visits', 'documents'];
const unreadLabel = (n) => `${n} unread message${n === 1 ? '' : 's'}`;
// Count pill for the Messages rows (More sheet, desktop nav).
function UnreadCount({ count }) {
  return (
    <span role="img" aria-label={unreadLabel(count)} style={{
      minWidth: 22, height: 22, padding: '0 6px', borderRadius: 999, boxSizing: 'border-box',
      background: B.red, color: '#fff', fontSize: 14, fontWeight: 700, lineHeight: '22px', textAlign: 'center',
    }}>{count}</span>
  );
}
// The sub-tabs on Visits surface their own IDs, so "Visits" stays lit
// whether the customer is on Upcoming or Completed.
function BottomNav({ activeTab, onSelect, onOpenMore, moreActive, moreButtonRef, tabs = PRIMARY_TABS, moreTabs = MORE_TABS, moreUnread = 0 }) {
  const navRef = useRef(null);
  useEffect(() => {
    const measure = () => {
      const height = navRef.current?.getBoundingClientRect().height;
      if (height) document.documentElement.style.setProperty('--portal-bottom-nav-height', `${height}px`);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(navRef.current);
    measure();
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      document.documentElement.style.removeProperty('--portal-bottom-nav-height');
    };
  }, []);
  const button = (t, onClick, isActive) => (
    <button
      key={t.id}
      ref={t.id === 'more' ? moreButtonRef : undefined}
      type="button"
      onClick={onClick}
      aria-current={isActive ? 'page' : undefined}
      style={{
        flex: '1 0 auto', minWidth: 44, display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', gap: 4, padding: '7px 2px', border: 'none',
        background: 'transparent', cursor: 'pointer', minHeight: 58,
        color: isActive ? PORTAL_SHELL.text : PORTAL_SHELL.muted,
        transition: 'color 0.15s ease',
        position: 'relative',
      }}
    >
      {isActive && <span aria-hidden="true" style={{
        position: 'absolute',
        top: 4,
        width: 24,
        height: 3,
        borderRadius: 999,
        background: B.yellow,
      }} />}
      <span style={{ position: 'relative', display: 'inline-flex' }}>
        <Icon name={t.icon} size={21} strokeWidth={isActive ? 2.25 : 1.75} />
        {t.id === 'more' && moreUnread > 0 && (
          <span role="img" aria-label={unreadLabel(moreUnread)} style={{
            position: 'absolute', top: -2, right: -4, width: 10, height: 10,
            borderRadius: 999, background: B.red, border: '2px solid #fff', boxSizing: 'content-box',
          }} />
        )}
      </span>
      {/* Large labels move to another row; the measured bar lifts the FAB. */}
      <span style={{
        fontSize: 14, fontWeight: isActive ? 700 : 600, letterSpacing: 0,
        whiteSpace: 'nowrap', lineHeight: 1.2,
      }}>{t.label}</span>
    </button>
  );
  return (
    <nav ref={navRef} aria-label="Main" data-glass="" style={{
      position: 'fixed',
      bottom: 8,
      left: 'calc(10px + env(safe-area-inset-left, 0px))',
      right: 'calc(10px + env(safe-area-inset-right, 0px))',
      zIndex: 98,
      background: 'rgba(255,255,255,0.98)', backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)',
      border: `1px solid ${PORTAL_SHELL.border}`,
      borderRadius: 8,
      boxShadow: '0 14px 32px rgba(15,23,42,0.16)',
      display: 'flex', flexWrap: 'wrap', maxWidth: 700, margin: '0 auto',
      padding: '4px 8px max(6px, env(safe-area-inset-bottom))',
      boxSizing: 'border-box',
    }}>
      {tabs.map(t => button(t, () => onSelect(t.id), activeTab === t.id))}
      {button(
        { id: 'more', label: 'More', icon: 'more' },
        onOpenMore,
        moreActive || moreTabs.some(m => m.id === activeTab),
      )}
    </nav>
  );
}

// `slide` is true only when a pointer or touch opened the sheet; a sheet opened
// from the keyboard appears at once (motion audit 2026-11-02, owner pick 3A).
function MoreSheet({ activeTab, onSelect, onClose, onRequest, onChat, onOpenPhotoId, tabs = MORE_TABS, slide = true, unread = 0 }) {
  // Rendered only while open — lock the page behind the sheet.
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onClose);

  const muted = PORTAL_SHELL.muted;
  const card = {
    background: PORTAL_SHELL.surface,
    border: `1px solid ${PORTAL_SHELL.border}`,
    borderRadius: 8,
    boxShadow: PORTAL_SHELL.shadowSoft,
    position: 'relative',
  };
  const iconTile = {
    width: 38,
    height: 38,
    borderRadius: 8,
    background: PORTAL_SHELL.soft,
    color: PORTAL_SHELL.text,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  };
  const supportActionStyle = {
    minHeight: 44,
    borderRadius: 8,
    border: `1px solid ${PORTAL_SHELL.borderStrong}`,
    background: PORTAL_SHELL.surface,
    color: PORTAL_SHELL.text,
    fontSize: 14,
    fontWeight: 700,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    textDecoration: 'none',
    cursor: 'pointer',
  };

  return (
    <div
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      data-glass-scrim=""
      style={{
        position: 'fixed', inset: 0, zIndex: 150,
        background: 'rgba(15,23,42,0.42)',
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
      }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="More navigation" data-more-sheet="" data-glass="modal" style={{
        background: PORTAL_SHELL.page,
        borderRadius: '8px 8px 0 0',
        position: 'relative',
        padding: '12px calc(14px + env(safe-area-inset-right, 0px)) calc(18px + env(safe-area-inset-bottom, 0px)) calc(14px + env(safe-area-inset-left, 0px))',
        boxShadow: '0 -8px 40px rgba(15,23,42,0.18)',
        animation: slide ? 'moreSheetUp 0.25s ease' : 'none',
        borderTop: `1px solid ${PORTAL_SHELL.border}`,
        // dvh: 100vh over-measures behind the iOS Safari toolbar.
        maxHeight: `calc(100${DVH} - 16px - env(safe-area-inset-top, 0px))`,
        boxSizing: 'border-box',
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        overscrollBehavior: 'contain',
      }}>
        <style>{`@keyframes moreSheetUp { from { transform: translateY(100%); } to { transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) {
  [data-more-sheet] { animation: none !important; }
}`}</style>
        <div style={{
          width: 36, height: 4, borderRadius: 999, background: '#D8D0C0',
          margin: '0 auto 12px',
        }} />
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
          <div>
            <div style={{ fontSize: 20, fontWeight: 700, color: PORTAL_SHELL.text, lineHeight: 1.15 }}>Your Account</div>
            <div style={{ marginTop: 3, fontSize: 14, color: muted }}>Documents, your property, and help when you need it.</div>
          </div>
          <ShellCloseButton onClick={onClose} label="Close more menu" />
        </div>

        <section data-glass="soft" style={{ ...card, padding: 8, marginBottom: 10 }}>
          {tabs.map(t => {
            const isActive = activeTab === t.id;
            return (
              <button key={t.id} onClick={() => onSelect(t.id)} style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '11px 10px',
                border: 'none',
                background: isActive ? PORTAL_SHELL.soft : 'transparent',
                borderRadius: 8,
                cursor: 'pointer',
                textAlign: 'left',
                color: isActive ? PORTAL_SHELL.text : B.grayDark,
                fontFamily: FONTS.body,
              }}>
                <span style={{ ...iconTile, background: isActive ? PORTAL_SHELL.surface : PORTAL_SHELL.soft }}>
                  <Icon name={t.icon} size={18} strokeWidth={2} />
                </span>
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span style={{ display: 'block', fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>{t.label}</span>
                  <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.35 }}>{t.description}</span>
                </span>
                {t.id === 'messages' && unread > 0 && <UnreadCount count={unread} />}
                <Icon name="chevronRight" size={17} strokeWidth={2} style={{ color: muted }} />
              </button>
            );
          })}
          {onOpenPhotoId && (
            <button key="photoid" onClick={() => onOpenPhotoId()} style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '11px 10px',
              border: 'none',
              background: 'transparent',
              borderRadius: 8,
              cursor: 'pointer',
              textAlign: 'left',
              color: B.grayDark,
              fontFamily: FONTS.body,
            }}>
              <span style={iconTile}>
                <Icon name="camera" size={18} strokeWidth={2} />
              </span>
              <span style={{ minWidth: 0, flex: 1 }}>
                <span style={{ display: 'block', fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>Photo ID</span>
                <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: muted, lineHeight: 1.35 }}>Bugs, lawn, trees & shrubs</span>
              </span>
              <Icon name="chevronRight" size={17} strokeWidth={2} style={{ color: muted }} />
            </button>
          )}
        </section>

        <section data-glass="soft" style={{ ...card, padding: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={iconTile}><Icon name="sos" size={18} strokeWidth={2} /></span>
            <div>
              <div style={{ fontSize: 14, color: muted, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0 }}>Support</div>
              <div style={{ marginTop: 2, fontSize: 14, color: PORTAL_SHELL.text, fontWeight: 700 }}>Need help with service?</div>
            </div>
          </div>
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: 8,
            marginTop: 12,
          }}>
            <a data-glass-accent="" href="tel:+19412975749" onClick={onClose} style={supportActionStyle}>Call</a>
            <a data-glass-accent="" href="sms:+19412975749" onClick={onClose} style={supportActionStyle}>Text</a>
            {/* Request + Ask Waves AI create work / need an active plan — a
                cancelled account (C4) passes neither, so only Call / Text
                remain. "Ask Waves AI", not "Chat", beside "Text": owner pick
                1A (UI audit 2026-11-02, UI-07). */}
            {onRequest && (
              <button data-glass-accent="" type="button" onClick={() => { onRequest(); onClose(); }} style={supportActionStyle}>
                Request
              </button>
            )}
            {onChat && (
              <button data-glass-accent="" type="button" onClick={() => { onChat(); onClose(); }} style={supportActionStyle}>
                Ask Waves AI
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// Wraps ScheduleTab (upcoming) + ServicesTab (completed) behind a single
// "Visits" surface — a visit is one object moving from upcoming → completed,
// so customers shouldn't have to know which tab holds which state.
function VisitsTab({ customer, properties = [], activePropertyId, selectedProperty = null, subTab, onSubTabChange, onRequestVisit, onSelectProperty, onSavedScopeUnavailable, switchingPropertyId }) {
  const compact = useIsMobile(760);
  const active = subTab === 'completed' ? 'completed' : 'upcoming';
  const [showAllProperties, setShowAllProperties] = useState(false);
  const { entry, historyPropertyId, closedHolderHistory, canFilterHistory, historyProperty } = resolveVisitsHistoryScope(
    customer, properties, activePropertyId, selectedProperty, showAllProperties,
  );
  const card = { background: B.white, border: '1px solid #E7E2D7', borderRadius: 8, boxShadow: '0 1px 2px rgba(15,23,42,0.04)', position: 'relative' };
  const muted = '#475569';
  const pill = (id, label) => {
    const isActive = active === id;
    return (
      <button data-glass-accent={isActive ? '' : undefined} type="button" key={id} onClick={() => onSubTabChange(id)} style={{
        flex: 1, padding: '9px 14px', borderRadius: 8, border: `1px solid ${isActive ? B.yellow : 'transparent'}`,
        cursor: 'pointer', fontSize: 14, fontWeight: 700, background: isActive ? '#F8FCFE' : 'transparent', color: isActive ? B.glassNavy : muted, minHeight: 44,
      }}>{label}</button>
    );
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section data-glass="card" style={{ ...card, padding: compact ? 16 : 24 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <div data-gt="eyebrow" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: PORTAL_SHELL.muted, fontSize: 14, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
              <Icon name="calendar" size={14} strokeWidth={2} />
              Service Schedule
            </div>
            <h1 style={{ margin: '8px 0 4px', color: B.glassNavy, fontSize: compact ? 26 : 32, lineHeight: 1.1, letterSpacing: 0 }}>Visits</h1>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', width: compact ? '100%' : 'auto' }}>
            <div style={{ display: 'flex', gap: 4, background: GLASS_SUBTLE, borderRadius: 8, padding: 4, border: '1px solid rgba(255,255,255,0.65)', flex: compact ? '1 1 100%' : '0 0 240px' }}>
              {pill('upcoming', 'Upcoming')}
              {pill('completed', 'Completed')}
            </div>
            {onRequestVisit && (
              <button type="button" onClick={onRequestVisit} data-glass-accent="" data-glass-size="primary"
                style={{ ...PORTAL_PRIMARY_ACTION, minHeight: 44, padding: '9px 16px', flexShrink: 0, ...(compact ? { width: '100%' } : {}) }}>
                Request Visit
              </button>
            )}
          </div>
        </div>
      </section>
      {active === 'upcoming' ? <ScheduleTab customer={customer} properties={properties} activePropertyId={activePropertyId} selectedProperty={selectedProperty} onRequestVisit={onRequestVisit} onSelectProperty={onSelectProperty} onSavedScopeUnavailable={onSavedScopeUnavailable} switchingPropertyId={switchingPropertyId} /> : (
        <>
          {(canFilterHistory || closedHolderHistory) && (
            <label style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, color: B.glassNavy, fontSize: 14, fontWeight: 700 }}>
              Show completed visits for
              <CustomerSelect fullWidth disabled={closedHolderHistory} style={{ textOverflow: 'ellipsis' }} value={closedHolderHistory || showAllProperties ? 'all' : 'selected'} onChange={e => setShowAllProperties(e.target.value === 'all')}>
                {!closedHolderHistory && <option value="selected">This property{entry?.propertyId === historyPropertyId && entry.address?.line1 ? ` · ${formatAddress(entry.address)}` : ''}</option>}
                <option value="all">All properties on this profile</option>
              </CustomerSelect>
            </label>
          )}
          <ServicesTab key={historyProperty || 'profile'} historyProperty={historyProperty} customerId={customer?.id} onSavedScopeUnavailable={onSavedScopeUnavailable} />
        </>
      )}
    </div>
  );
}

// =========================================================================
// AI CHAT WIDGET
// =========================================================================
// Buttons the assistant may show under a reply. The server builds every label
// and target; only a self-serve reschedule or re-service page, or a known
// portal tab, renders.
const CHAT_ACTION_TABS = ['billing', 'schedule', 'services', 'plan', 'documents', 'refer'];
const CHAT_ACTION_BUTTON = {
  ...PORTAL_SECONDARY_ACTION,
  padding: '11px 18px',
  fontSize: 14,
  maxWidth: '100%',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
};
function chatActionsOf(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.filter((a) => a && typeof a.label === 'string' && a.label && (
    (a.type === 'link' && typeof a.href === 'string' && /^\/(reschedule|reservice)\/[A-Za-z0-9_-]+$/.test(a.href))
    || (a.type === 'tab' && CHAT_ACTION_TABS.includes(a.tab))
  // The server's distinct targets: six tabs, three reschedule links, one
  // re-service link and up to two booked re-service reschedule links.
  )).slice(0, 12);
}

// Fact cards the assistant may show under a reply (GATE_PORTAL_CHAT_FACTS).
// The server renders every label; the client shows only a payments card
// whose receipt links are Waves receipt pages.
const CHAT_CARD_TEXT = (v) => (typeof v === 'string' ? v.slice(0, 120) : '');
function chatCardsOf(cards) {
  if (!Array.isArray(cards)) return [];
  const known = cards.filter((c) => c && ['payments', 'visits'].includes(c.type) && Array.isArray(c.rows) && c.rows.length).slice(0, 2);
  return known.map((c) => (c.type === 'visits' ? {
    type: 'visits',
    title: CHAT_CARD_TEXT(c.title) || 'Recent visits',
    rows: c.rows.slice(0, 5).map((r, i) => ({
      id: typeof r.id === 'string' ? r.id : String(i),
      service: CHAT_CARD_TEXT(r.service),
      dateLabel: CHAT_CARD_TEXT(r.dateLabel),
      technician: CHAT_CARD_TEXT(r.technician),
      summary: typeof r.summary === 'string' ? r.summary.slice(0, 700) : '',
      reportUrl: typeof r.reportUrl === 'string' && /^\/report\/[A-Za-z0-9_-]+$/.test(r.reportUrl) ? r.reportUrl : null,
    })),
  } : {
    type: 'payments',
    title: CHAT_CARD_TEXT(c.title) || 'Recent payments',
    rows: c.rows.slice(0, 5).map((r, i) => ({
      id: typeof r.id === 'string' ? r.id : String(i),
      description: CHAT_CARD_TEXT(r.description),
      dateLabel: CHAT_CARD_TEXT(r.dateLabel),
      amountLabel: CHAT_CARD_TEXT(r.amountLabel),
      statusLabel: CHAT_CARD_TEXT(r.statusLabel),
      methodLabel: CHAT_CARD_TEXT(r.methodLabel),
      receiptUrl: typeof r.receiptUrl === 'string' && /^\/receipt\/[A-Za-z0-9_-]+$/.test(r.receiptUrl) ? r.receiptUrl : null,
    })),
  }));
}

const CHAT_RECEIPT_LINK = { display: 'inline-block', marginTop: 4, color: PORTAL_SHELL.text, textDecoration: 'underline', minHeight: 44, lineHeight: '44px' };

function ChatCards({ cards }) {
  if (!cards?.length) return null;
  return cards.map((card, ci) => (
    <div key={ci} data-chat-card={card.type} style={{ marginTop: 8, borderRadius: 8, background: '#fff', border: `1px solid ${PORTAL_SHELL.border}`, padding: 12, maxWidth: '84%' }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text, marginBottom: 6 }}>{card.title}</div>
      {card.type === 'visits' && card.rows.map((r) => (
        <div key={r.id} style={{ padding: '8px 0', borderTop: `1px solid ${PORTAL_SHELL.border}`, fontSize: 14, color: PORTAL_SHELL.text }}>
          <div style={{ fontWeight: 700 }}>{r.service}</div>
          <div style={{ color: PORTAL_SHELL.muted, marginTop: 2 }}>{[r.dateLabel, r.technician].filter(Boolean).join(' · ')}</div>
          {r.summary && <div style={{ marginTop: 6, lineHeight: 1.5 }}>{r.summary}</div>}
          {/* The report page is an in-app route: a same-tab link works in the
              browser and the native shell alike. */}
          {r.reportUrl && <PortalSpaLink href={r.reportUrl} style={CHAT_RECEIPT_LINK}>View report</PortalSpaLink>}
        </div>
      ))}
      {card.type === 'payments' && card.rows.map((r) => (
        <div key={r.id} style={{ padding: '8px 0', borderTop: `1px solid ${PORTAL_SHELL.border}`, fontSize: 14, color: PORTAL_SHELL.text }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
            <span style={{ fontWeight: 700, minWidth: 0 }}>{r.description}</span>
            <span style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{r.amountLabel}</span>
          </div>
          <div style={{ color: PORTAL_SHELL.muted, marginTop: 2 }}>
            {[r.dateLabel, r.methodLabel, r.statusLabel].filter(Boolean).join(' · ')}
          </div>
          {/* The native shell cannot open a target=_blank link (F-017): hand
              the receipt to the OS share sheet there, as the Billing tab does. */}
          {r.receiptUrl && (isNativeApp() ? (
            <button type="button" onClick={() => shareLink(receiptApiUrl(r.receiptUrl), 'Waves receipt')} style={{ ...CHAT_RECEIPT_LINK, background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 'inherit' }}>View receipt</button>
          ) : (
            <a href={receiptApiUrl(r.receiptUrl)} target="_blank" rel="noopener noreferrer" style={CHAT_RECEIPT_LINK}>View receipt</a>
          ))}
        </div>
      ))}
    </div>
  ));
}

// A /ai/chat response as the chat rows it adds: the assistant's reply (with
// its buttons), then the "team notified" line only when the server says the
// bell rang (teamNotified false = the request is saved but nobody was paged,
// and the reply itself tells the customer to call).
function chatRowsFor(data) {
  // Only model-generated replies are reportable — the greeting and the
  // hardcoded fallback/error strings are not AI output.
  const rows = [{
    role: 'assistant',
    content: data.reply || "I'm having trouble right now. Please try calling us at (941) 297-5749.",
    reportable: !!data.reply && data.canReport !== false,
    conversationId: data.conversationId || null,
    actions: chatActionsOf(data.actions),
    cards: chatCardsOf(data.cards),
  }];
  if (data.escalated && data.teamNotified !== false) {
    rows.push({ role: 'system', content: 'A team member has been notified and will follow up shortly.' });
  }
  return rows;
}

function newChatRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((n) => n.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const CHAT_TRANSPORT_TIMEOUT_MS = 17_000;

function ChatActions({ actions, onNavigate }) {
  if (!actions?.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, marginTop: 8 }}>
      {actions.map((a) => (a.type === 'link' ? (
        <PortalSpaLink key={a.href} href={a.href} data-glass-accent="" style={{ ...CHAT_ACTION_BUTTON, textDecoration: 'none' }}>{a.label}</PortalSpaLink>
      ) : (
        <button key={a.tab} type="button" onClick={() => onNavigate?.(a.tab)} data-glass-accent="" style={CHAT_ACTION_BUTTON}>{a.label}</button>
      )))}
    </div>
  );
}

function ChatWidget({ customer, onClose, initialQuestion, onNavigate }) {
  // Rendered only while open — lock the page behind the chat overlay.
  useLockBodyScroll(true);
  const dialogRef = useModalFocus(true, onClose);
  const compact = useIsMobile(760);
  const firstName = [customer?.firstName, customer?.first_name].find(Boolean);
  const [messages, setMessages] = useState([
    { role: 'assistant', content: `Hi${firstName ? ` ${firstName}` : ''}! I'm the Waves AI assistant. How can I help you today?` },
  ]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  // Per-message report state, keyed by message index: 'sending' | 'done' | 'error'.
  const [reportState, setReportState] = useState({});
  const messagesEndRef = useRef(null);
  const sessionId = useRef(`chat-${Date.now()}`);
  const initialSentRef = useRef(false);
  // A network timeout is ambiguous: the server may have completed the turn.
  // Keep each unresolved text's durable id so later turns cannot discard it.
  const retryTurnsRef = useRef(new Map());

  // Report an AI reply as inappropriate (Microsoft Store policy 11.16 —
  // users must be able to flag AI-generated content for review).
  const reportMessage = async (idx, content, conversationId) => {
    if (['sending', 'done'].includes(reportState[idx])) return;
    setReportState(prev => ({ ...prev, [idx]: 'sending' }));
    try {
      // api.request, not raw fetch: access tokens expire after 15 minutes and
      // only the api client can rotate the refresh session on a 401.
      await api.request('/ai/chat/report', {
        method: 'POST',
        body: JSON.stringify({ sessionId: sessionId.current, conversationId, messageContent: content }),
      });
      setReportState(prev => ({ ...prev, [idx]: 'done' }));
    } catch {
      setReportState(prev => ({ ...prev, [idx]: 'error' }));
    }
  };

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }, [messages]);

  const viewport = useSheetViewport(true, dialogRef);
  const viewportH = viewport?.height;

  // A question handed in from the Waves AI bar sends itself on open.
  useEffect(() => {
    if (initialQuestion && !initialSentRef.current) {
      initialSentRef.current = true;
      send(initialQuestion);
    }
    // (react-hooks/exhaustive-deps disable removed — the plugin left the
    // errors-only lint config, and the stale directive itself errored,
    // blocking every commit that touches this file.)
  }, [initialQuestion]);

  const send = async (textOverride) => {
    const text = (typeof textOverride === 'string' ? textOverride : input).trim();
    if (!text || sending) return;

    const retryRequestId = retryTurnsRef.current.get(text);
    const retrying = Boolean(retryRequestId);
    const requestId = retryRequestId || newChatRequestId();

    if (!retrying) setMessages(prev => [...prev, { role: 'user', content: text }]);
    setInput('');
    setSending(true);

    const controller = new AbortController();
    let timer;
    try {
      // api.request, not raw fetch: access tokens expire after 15 minutes and
      // only the api client can rotate the refresh session on a 401.
      const request = api.request('/ai/chat', {
        method: 'POST',
        body: JSON.stringify({ message: text, sessionId: sessionId.current, requestId }),
        signal: controller.signal,
      });
      // The signal bounds fetch, but an expired-token request can be waiting
      // inside the shared refresh promise or Web Lock, neither of which owns
      // this signal. Race the whole API operation so the chat always becomes
      // retryable after 17s. The shared refresh may still finish for the rest
      // of the app; this turn keeps its requestId for reconciliation.
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('Portal chat transport deadline reached'));
        }, CHAT_TRANSPORT_TIMEOUT_MS);
      });
      const data = await Promise.race([request, deadline]);
      setMessages(prev => [...prev, ...chatRowsFor(data)]);
      if (data.retryable) {
        retryTurnsRef.current.set(text, requestId);
        // The input stays enabled while a turn is pending so the customer can
        // draft their next question. Restore the retry text only if they have
        // not started one; the retry map still preserves this original turn.
        setInput(current => current.trim() ? current : text);
      } else {
        retryTurnsRef.current.delete(text);
      }
    } catch {
      setMessages(prev => [...prev, { role: 'assistant', content: "Connection issue — please try again or call us at (941) 297-5749." }]);
      retryTurnsRef.current.set(text, requestId);
      setInput(current => current.trim() ? current : text);
    } finally {
      clearTimeout(timer);
      setSending(false);
    }
  };

  return (
    <div data-glass-scrim="" style={{
      position: 'fixed', bottom: 0, left: 0, right: 0, top: 0, zIndex: 200,
      ...(compact && viewport ? { top: viewport.top, height: viewport.height, bottom: 'auto' } : {}),
      background: 'rgba(15,23,42,0.42)', backdropFilter: 'blur(5px)', WebkitBackdropFilter: 'blur(5px)',
      display: 'flex', flexDirection: 'column', justifyContent: compact ? 'flex-end' : 'center',
      padding: compact ? 0 : 24,
    }} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Waves assistant"
        data-chat-sheet=""
        data-glass="modal"
        style={{
          background: PORTAL_SHELL.page,
          position: 'relative',
          boxSizing: 'border-box',
          borderRadius: compact ? '8px 8px 0 0' : 8,
          maxHeight: compact
            ? (viewportH ? `min(85${DVH}, ${viewportH}px)` : `85${DVH}`)
            : 'min(760px, calc(100vh - 48px))',
          maxWidth: 640,
          width: '100%',
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: compact ? '0 -8px 40px rgba(15,23,42,0.18)' : PORTAL_SHELL.shadow,
          animation: 'chatSlideUp 0.3s ease',
          border: `1px solid ${PORTAL_SHELL.border}`,
          borderBottom: compact ? 'none' : `1px solid ${PORTAL_SHELL.border}`,
          overflow: 'hidden',
        }}
      >
        <style>{`@keyframes chatSlideUp { from { opacity: .65; transform: translateY(${compact ? '100%' : '16px'}); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) {
  [data-chat-sheet], [data-chat-typing] { animation: none !important; }
}`}</style>

        <div style={{
          flexShrink: 0,
          padding: '16px calc(18px + env(safe-area-inset-right, 0px)) 16px calc(18px + env(safe-area-inset-left, 0px))',
          borderBottom: `1px solid ${PORTAL_SHELL.border}`,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          background: 'rgba(255,255,255,0.96)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <img src="/waves-logo.png" alt="Waves" style={{ height: 40, width: 'auto', display: 'block', flexShrink: 0 }} />
            <div>
              <div style={{ fontSize: 15, fontWeight: 700, color: PORTAL_SHELL.text }}>Waves Assistant</div>
              <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 2 }}>Usually replies instantly</div>
            </div>
          </div>
          <ShellCloseButton onClick={onClose} label="Close chat" />
        </div>

        <div role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions text" style={{
          flex: compact ? '1 1 300px' : '1 1 360px',
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          padding: '16px calc(18px + env(safe-area-inset-right, 0px)) 16px calc(18px + env(safe-area-inset-left, 0px))',
          background: 'transparent',
        }}>
          {messages.map((msg, i) => (
            <div key={i} style={{
              display: 'flex', flexDirection: 'column',
              alignItems: msg.role === 'user' ? 'flex-end' : 'flex-start',
              marginBottom: 10,
            }}>
              <div style={{
                maxWidth: '84%',
                padding: '10px 13px',
                borderRadius: 8,
                fontSize: 16,
                lineHeight: 1.5,
                fontFamily: FONTS.body,
                boxShadow: '0 1px 2px rgba(15,23,42,0.04)',
                ...(msg.role === 'user' ? {
                  background: B.glassNavy, color: '#fff',
                } : msg.role === 'system' ? {
                  background: PORTAL_SHELL.soft, color: PORTAL_SHELL.text, fontSize: 14, fontWeight: 700,
                  border: `1px solid ${PORTAL_SHELL.softBorder}`,
                } : {
                  background: PORTAL_SHELL.surface, color: PORTAL_SHELL.text,
                  border: `1px solid ${PORTAL_SHELL.border}`,
                }),
              }}>
                {msg.content}
              </div>
              <ChatCards cards={msg.cards} />
              <ChatActions actions={msg.actions} onNavigate={onNavigate} />
              {msg.reportable && (
                reportState[i] === 'done' ? (
                  <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, fontFamily: FONTS.body, marginTop: 4, paddingLeft: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Icon name="check" size={12} strokeWidth={2} /> Reported — our team will review this response.
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => reportMessage(i, msg.content, msg.conversationId)}
                    disabled={reportState[i] === 'sending'}
                    aria-label="Report this AI response as inappropriate"
                    style={{
                      border: 'none', background: 'transparent', cursor: 'pointer',
                      fontSize: 14, fontFamily: FONTS.body, color: PORTAL_SHELL.muted,
                      textDecoration: 'underline', padding: '8px 4px', minHeight: 44, marginTop: 2,
                    }}
                  >
                    {reportState[i] === 'sending' ? 'Reporting…'
                      : reportState[i] === 'error' ? "Couldn't send report — try again"
                      : 'Report this response'}
                  </button>
                )
              )}
            </div>
          ))}
          {sending && (
            <div style={{ display: 'flex', justifyContent: 'flex-start', marginBottom: 10 }}>
              <div style={{ background: PORTAL_SHELL.surface, padding: '10px 14px', borderRadius: 8, fontSize: 14, color: PORTAL_SHELL.muted, border: `1px solid ${PORTAL_SHELL.border}` }}>
                <span data-chat-typing="" style={{ animation: 'pulse 1.5s ease infinite' }}>{'•••'}</span>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        <div style={{
          flexShrink: 0,
          padding: '12px calc(16px + env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))',
          borderTop: `1px solid ${PORTAL_SHELL.border}`,
          display: 'flex', gap: 8, alignItems: 'center',
        }}>
          <input
            name="chatMessage"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && send()}
            placeholder="Type a message..."
            aria-label="Chat message"
            className="waves-focus-ring"
            style={{
              flex: 1,
              minWidth: 0,
              height: 44,
              padding: '0 14px',
              borderRadius: 8,
              border: `1px solid ${PORTAL_SHELL.borderStrong}`,
              // 16px floor: anything smaller makes iOS auto-zoom the page on
              // focus, which is what pushed the open chat off the screen.
              fontSize: 16,
              fontFamily: FONTS.body,
              background: '#fff',
              color: PORTAL_SHELL.text,
            }}
            autoFocus={!compact}
          />
          <button data-glass-accent="" onClick={send} disabled={sending || !input.trim()} style={{
            width: 44,
            height: 44,
            borderRadius: 8,
            border: 'none',
            background: input.trim() ? B.glassNavy : '#D8D0C0',
            color: '#fff', cursor: input.trim() ? 'pointer' : 'default',
            display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
            transition: 'background 0.15s',
          }} aria-label="Send message"><Icon name="arrowUp" size={18} strokeWidth={2.2} /></button>
        </div>
      </div>
    </div>
  );
}

// Store rating pop-up (GATE_APP_RATING_PROMPT): how long the home tab must stay
// on screen, unlocked and with no sheet open, before the app asks.
const APP_RATING_ASK_DELAY_MS = 8000;

function usePendingProfileState(customer) {
  const customerId = customer?.id;
  const activeIdRef = useRef(customerId);
  activeIdRef.current = customerId;
  const [state, setState] = useState({ ownerId: null, email: '', notice: '' });
  const isOwner = state.ownerId === customerId;
  const setEmail = useCallback((nextEmail) => {
    const originId = customerId;
    if (activeIdRef.current !== originId) return;
    setState((prev) => ({ ownerId: originId, email: nextEmail, notice: prev.ownerId === originId ? prev.notice : '' }));
  }, [customerId]);
  const setNotice = useCallback((nextNotice) => {
    const originId = customerId;
    if (activeIdRef.current !== originId) return;
    setState((prev) => ({ ownerId: originId, email: prev.ownerId === originId ? prev.email : '', notice: nextNotice }));
  }, [customerId]);
  return [isOwner ? state.email : '', setEmail, isOwner ? state.notice : '', setNotice];
}

export default function PortalPage() {
  usePageTitle('Customer Portal | Waves Pest Control');
  const { customer, customerSaved = false, sessionEpoch, logout, properties, propertiesError, refreshProperties, switchProperty, refreshCustomer, selectedProperty = null, propertyScope = 'profile' } = useAuth();
  const isMobileShell = useIsMobile(900);
  // C4: /auth/me reports `cancelled` for a churned account admitted under
  // the read-only allowance — the shell narrows to CANCELLED_TABS, shows the
  // cancelled banner, and hides every action that creates work.
  const cancelledAccount = customer?.cancelled === true;
  // Contact session (GATE_CONTACT_LOGIN): /auth/me reports actor.kind
  // 'contact' — the shell narrows to CONTACT_TABS and hides every action
  // that creates work or reads the holder's billing (same mechanics as the
  // cancelled narrowing; the cancelled branch wins when both apply).
  const contactSession = isContactSession(customer);
  const viewOnlyContact = isViewOnlyContact(customer);
  const allowedTabs = cancelledAccount ? CANCELLED_TABS : viewOnlyContact ? CONTACT_TABS : null;
  const homeTab = cancelledAccount ? 'plan' : viewOnlyContact ? 'visits' : 'dashboard';
  // Messages (dark behind a server gate): probed once the customer is loaded,
  // never for a cancelled or contact session. A deep link to it waits for the
  // probe and falls back home only once the server said it is off.
  // One key per signed-in customer and session: the activity beacon and the Messages probe restart on it.
  const sessionKey = `${customer?.id ?? ''}:${sessionEpoch}`;
  // Nothing probes or loads behind the saved home screen: these start when the account is fresh.
  const messagesGate = usePortalMessagesGate(!!customer?.id && !allowedTabs && !customerSaved, sessionKey);
  const tabBlocked = (tab) => (!!allowedTabs && !allowedTabs.includes(tab)) || (tab === 'messages' && messagesGate.off);
  // Rollback applies to this mounted session, including tab/property navigation.
  const [refreshEnabled] = useState(() => new URLSearchParams(window.location.search).get('appRefresh') !== '0');
  // Honor ?tab=billing etc. so deep-links from SMS (e.g. the "update your
  // card" link in autopay-failure texts) land the customer on the right tab.
  // Returns [tabId, visitsSubTab, openRequest, planService]. Legacy
  // ?tab=schedule / ?tab=services land on Visits with the matching sub-tab
  // preselected; ?tab=request opens the request overlay instead of routing
  // to a tab; ?tab=plan&service=<catalog id> (e.g. lawn_care) lands on My
  // Plan with that service row pre-expanded.
  const [initialTab, initialVisitsSubTab, initialOpenRequest, initialPlanService] = (() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const t = params.get('tab');
      if (t === 'schedule') return ['visits', 'upcoming', false, null];
      if (t === 'services') return ['visits', 'completed', false, null];
      if (t === 'request') return ['dashboard', 'upcoming', true, null];
      const tab = t && PORTAL_ALLOWED_TABS.includes(t) ? t : 'dashboard';
      const svc = params.get('service');
      const planService = tab === 'plan' && SERVICE_CATALOG.some(s => s.id === svc) ? svc : null;
      return [tab, 'upcoming', false, planService];
    } catch { return ['dashboard', 'upcoming', false, null]; }
  })();
  // C4: a cancelled session must never MOUNT a blocked tab — Dashboard's
  // first-commit fetches (lawn health, property score, referrals…) would
  // 401 and churn the refresh token before the redirect effect runs. Clamp
  // synchronously; the effect below still handles later customer changes.
  const [activeTab, setActiveTab] = useState(
    tabBlocked(initialTab) ? homeTab : initialTab,
  );
  // Tab view beacon.
  usePortalActivity(customerSaved ? null : activeTab, sessionKey);
  // Re-probe the Messages count when the customer changes tab (and for the first probe).
  // The open Waves Chat sheet reports the count itself, as the Messages page does.
  const { probe: probeMessages } = messagesGate;
  useEffect(() => { probeMessages(activeTab); }, [probeMessages, activeTab, sessionEpoch]);
  const resetTabScroll = useRef(false);
  const moreButtonRef = useRef(null);
  useEffect(() => {
    if (!resetTabScroll.current) return;
    resetTabScroll.current = false;
    // After outgoing sheets unlock the body, open explicit destinations
    // at the top. History and focused deep links keep their own behavior.
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [activeTab]);
  // Which My Plan service row to open expanded on the next Plan mount —
  // deep-link above or the home lawn teaser; nav clicks reset it.
  const [planFocusService, setPlanFocusService] = useState(initialPlanService);
  const [visitsSubTab, setVisitsSubTab] = useState(initialVisitsSubTab);
  const [showMenu, setShowMenu] = useState(false);
  const [pendingProfileEmail, setPendingProfileEmail, pendingProfileNotice, setPendingProfileNotice] = usePendingProfileState(customer);
  const accountMenuDialogRef = useModalFocus(showMenu, () => setShowMenu(false));
  // "Request" is no longer a tab — it's the same bottom-sheet overlay used
  // for the FAB. Kept the old state name (showReportIssue) since a lot of
  // UI hangs off it; only the surfaced copy changed to "New Request".
  const [showReportIssue, setShowReportIssue] = useState(initialOpenRequest && !cancelledAccount && !viewOnlyContact);
  // Tab navigation writes the URL and back/forward adopts it, so a refresh
  // returns to the same tab (the deep-link parser above already reads
  // ?tab=) and the browser Back button walks portal tabs instead of
  // leaving the app.
  const location = useLocation();
  const navigate = useNavigate();
  // Canonical view token for a URL search string — legacy spellings collapse
  // to the view they render (?tab=schedule and plain ?tab=visits are both
  // visits:upcoming; a plan service param is row focus, not a different
  // view), so equivalent URLs never stack duplicate history entries.
  const searchView = (search) => {
    const params = new URLSearchParams(search);
    const t = params.get('tab');
    if (t === 'schedule') return 'visits:upcoming';
    if (t === 'services') return 'visits:completed';
    const tab = t && PORTAL_ALLOWED_TABS.includes(t) ? t : 'dashboard';
    return tab === 'visits' ? 'visits:upcoming' : tab;
  };
  // urlId is the deep-link token, which may be a LEGACY value ('schedule',
  // 'services') the initial parser understands — writing it verbatim keeps
  // a refreshed or shared URL restoring the exact Visits sub-tab.
  const syncTabUrl = (urlId) => {
    const target = urlId === 'dashboard' ? '/' : `/?tab=${urlId}`;
    if (searchView(window.location.search) === searchView(urlId === 'dashboard' ? '' : `?tab=${urlId}`)) return;
    if (window.location.pathname + window.location.search !== target) navigate(target);
  };
  // Back/forward: adopt what the URL names — tab, legacy Visits sub-tab,
  // and plan service focus — using the same rules as the initial deep-link
  // parser. A no-op when the navigation came from switchTab (state already
  // matches). The request overlay is never reopened from history.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const t = params.get('tab');
    let urlTab;
    if (t === 'schedule' || t === 'services') {
      urlTab = 'visits';
      setVisitsSubTab(t === 'schedule' ? 'upcoming' : 'completed');
    } else {
      urlTab = t && PORTAL_ALLOWED_TABS.includes(t) ? t : 'dashboard';
      // Plain ?tab=visits means upcoming (the parser's default) — adopt it
      // so the URL and the rendered sub-tab can never disagree on refresh.
      if (urlTab === 'visits') setVisitsSubTab('upcoming');
    }
    // Cancelled: clamp WHILE adopting the URL, not a commit later — without
    // this a disallowed deep link (?tab=property, ?tab=refer) mounts the
    // blocked tab and fires its 401'ing reads before the redirect effect
    // catches up (codex GH r8 P2).
    if (tabBlocked(urlTab)) urlTab = homeTab;
    if (t === 'learn') navigate(homeTab === 'dashboard' ? '/' : `/?tab=${homeTab}`, { replace: true });
    const svc = params.get('service');
    setPlanFocusService(urlTab === 'plan' && SERVICE_CATALOG.some(s => s.id === svc) ? svc : null);
    setActiveTab(prev => (prev === urlTab ? prev : urlTab));
  }, [location.search, cancelledAccount, viewOnlyContact]);
  // Translates legacy 'schedule' / 'services' / 'request' targets into
  // their consolidated surfaces (Visits sub-tabs, request overlay) so
  // existing call-sites route correctly without rewriting each one.
  const switchTab = (id) => {
    // A narrowed session (cancelled, contact) never mounts a tab it cannot
    // read, even for one render: the blocked tab's reads would 403 before
    // the redirect effect below moves it home (codex #6363 r4 P2).
    if (tabBlocked(['schedule', 'services'].includes(id) ? 'visits' : id)) return;
    // Plain nav clears any pending row focus so Plan doesn't keep
    // re-expanding a row the customer already closed.
    setPlanFocusService(null);
    const nextTab = ['schedule', 'services'].includes(id) ? 'visits' : id;
    resetTabScroll.current = nextTab !== 'request' && nextTab !== activeTab;
    if (id === 'schedule') { setVisitsSubTab('upcoming'); setActiveTab('visits'); syncTabUrl('schedule'); return; }
    if (id === 'services') { setVisitsSubTab('completed'); setActiveTab('visits'); syncTabUrl('services'); return; }
    if (id === 'request') { setShowReportIssue(true); return; }
    setActiveTab(id);
    // The plain Visits nav keeps whatever sub-tab is showing — encode it in
    // the URL (services = completed) so a refresh restores the same view.
    syncTabUrl(id === 'visits' && visitsSubTab === 'completed' ? 'services' : id);
  };
  const openPlanService = (svcId) => {
    setPlanFocusService(svcId);
    setActiveTab('plan');
    // Carry the service in the URL so refresh/back restore the focused row.
    const target = SERVICE_CATALOG.some(s => s.id === svcId) ? `/?tab=plan&service=${svcId}` : '/?tab=plan';
    if (window.location.pathname + window.location.search !== target) navigate(target);
  };
  // The narrowed nav for a cancelled or contact session; the full nav otherwise.
  const narrowedPrimaryTabs = allowedTabs ? PRIMARY_TABS.filter(t => allowedTabs.includes(t.id)) : PRIMARY_TABS;
  const listedMoreTabs = MORE_TABS.filter(t => t.id !== 'messages' || messagesGate.enabled);
  const narrowedMoreTabs = allowedTabs ? listedMoreTabs.filter(t => allowedTabs.includes(t.id)) : listedMoreTabs;
  const headerNavItems = [...narrowedPrimaryTabs, ...narrowedMoreTabs];
  // A narrowed session never lands on a tab it cannot read — Home (and any
  // deep link outside its tabs) redirects to its home tab.
  useEffect(() => {
    if (!tabBlocked(activeTab)) return;
    setActiveTab(homeTab);
    syncTabUrl(homeTab);
  }, [cancelledAccount, viewOnlyContact, activeTab, messagesGate.off]);
  const headerNavButton = (tab) => {
    const isActive = activeTab === tab.id;
    return (
      <button
        key={tab.id}
        type="button"
        onClick={() => switchTab(tab.id)}
        aria-current={isActive ? 'page' : undefined}
        style={{
          border: `1px solid ${isActive ? PORTAL_SHELL.softBorder : 'transparent'}`,
          borderRadius: 8,
          minHeight: 44,
          padding: '8px 8px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          flex: '1 0 auto',
          minWidth: 'max-content',
          background: isActive ? PORTAL_SHELL.surface : 'transparent',
          color: isActive ? PORTAL_SHELL.text : PORTAL_SHELL.muted,
          fontFamily: FONTS.body,
          fontSize: 14,
          fontWeight: 700,
          cursor: 'pointer',
          boxShadow: isActive ? PORTAL_SHELL.shadowSoft : 'none',
        }}
      >
        <Icon name={tab.icon} size={15} strokeWidth={isActive ? 2.1 : 1.75} />
        <span style={{ whiteSpace: 'nowrap' }}>{tab.label}</span>
        {tab.id === 'messages' && messagesGate.unread > 0 && <UnreadCount count={messagesGate.unread} />}
      </button>
    );
  };
  const [showChat, setShowChat] = useState(false);
  const [showMoreSheet, setShowMoreSheet] = useState(false);
  // How More was opened. A keyboard-activated click has event.detail 0; the
  // sheet then skips its 0.25 s slide (motion audit 2026-11-02, owner pick 3A).
  const [moreByKeyboard, setMoreByKeyboard] = useState(false);
  // Photo ID (GATE_CUSTOMER_PHOTO_ID) — one gate read shared by the floating
  // button and the More-sheet row so they can never disagree about whether
  // the feature is live (404 hides both). reportIssuePrefill carries the
  // category/location/note/photos a "Request service" next-step hands to
  // the New Request form.
  const photoIdGate = usePhotoIdGate(sessionEpoch, !cancelledAccount && !viewOnlyContact && !customerSaved);
  const [showPhotoId, setShowPhotoId] = useState(false);
  const [reportIssuePrefill, setReportIssuePrefill] = useState(null);
  // Store rating pop-up (GATE_APP_RATING_PROMPT, owner 2026-11-02 "do the rating
  // for everyone"): the native app asks from the home tab once it has been on
  // screen for a while, after Face ID, so the card never lands on a task.
  // maybeAskForAppRating also refuses while any sheet or dialog is open (its
  // page-wide look covers sheets a tab opens itself) and keeps the once-a-day
  // phone check; the server decides (finished visit, 120-day spacing) and the
  // store decides last.
  const biometricLocked = useBiometricLock();
  const appRatingQuiet = activeTab === 'dashboard' && !cancelledAccount && !contactSession && !biometricLocked && !customerSaved;
  useEffect(() => {
    if (!appRatingQuiet || !isNativeApp()) return undefined;
    // Cleanup runs the moment the screen stops being quiet, so a claim still
    // in flight then never reaches the store.
    let current = true;
    const timer = setTimeout(() => { void maybeAskForAppRating({ stillQuiet: () => current }); }, APP_RATING_ASK_DELAY_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [appRatingQuiet]);
  const photoIdAvailable = photoIdGate.status === 'available' && !cancelledAccount && !viewOnlyContact;
  // reportIssuePrefill lives here, above the keyed PortalReadProvider, so a
  // property/account switch (sessionEpoch — another tab, or this one) does
  // NOT clear it on its own. Left alone, a still-open Photo ID handoff would
  // survive the switch and could submit the OLD property's note/photos
  // against the NEWLY selected one once ReportIssueOverlay's own scope-echo
  // check clears (Codex r6 P1). Only a session actually seeded by a handoff
  // is affected — an ordinary manually-opened request keeps relying on that
  // existing scope-echo/staleness handling untouched.
  const lastPhotoIdSessionEpochRef = useRef(sessionEpoch);
  useEffect(() => {
    if (lastPhotoIdSessionEpochRef.current !== sessionEpoch) {
      lastPhotoIdSessionEpochRef.current = sessionEpoch;
      if (reportIssuePrefill) {
        setReportIssuePrefill(null);
        setShowReportIssue(false);
      }
    }
  }, [sessionEpoch, reportIssuePrefill]);
  // Desktop section nav floats (owner 2026-07-22): it sticks just below the
  // sticky header while the customer scrolls. The header's height varies
  // (safe-area inset, wrapping), so measure it instead of hardcoding.
  const headerRef = useRef(null);
  const [navStickyTop, setNavStickyTop] = useState(64);
  useEffect(() => {
    const measure = () => {
      if (headerRef.current) setNavStickyTop(headerRef.current.offsetHeight);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (headerRef.current) observer?.observe(headerRef.current);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  const [requestRefreshKey, setRequestRefreshKey] = useState(0);
  const [switchingPropertyId, setSwitchingPropertyId] = useState(null);
  const menuRef = useRef(null);
  // Pin the page at its current offset while the account menu is open. The
  // shared lock preserves sticky-header geometry on iOS and restores the
  // exact scroll position on close.
  useLockBodyScroll(showMenu, { preserveSticky: true });
  // Home is the hero surface (full scene with orbs). Glass is the unconditional
  // portal theme now, so the scene always mounts.
  // Still glass: the customer app renders routine content at once, with no
  // tab-change entrances, orb parallax or hover lift (motion audit
  // 2026-11-02, owner pick 3A). Other glass pages keep their motion.
  useGlassSurface(true, { motion: false });

  // Close menu on outside click
  useEffect(() => {
    const onOpenMenu = () => setShowMenu(true);
    window.addEventListener('waves:open-account-menu', onOpenMenu);
    return () => window.removeEventListener('waves:open-account-menu', onOpenMenu);
  }, []);

  useEffect(() => {
    if (!showMenu) return;
    const onPointer = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) setShowMenu(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('mousedown', onPointer);
    };
  }, [showMenu]);

  // Android hardware / gesture Back button: dismiss topmost portal sheet or
  // menu first, then return from a secondary tab to Home before allowing the
  // native back handler to minimize the app.
  useEffect(() => registerBackButtonHandler(() => {
    if (showReportIssue) { setShowReportIssue(false); setReportIssuePrefill(null); return true; }
    if (showChat) { setShowChat(false); return true; }
    if (showPhotoId) { setShowPhotoId(false); return true; }
    if (showMoreSheet) { setShowMoreSheet(false); return true; }
    if (showMenu) { setShowMenu(false); return true; }
    // Give any active accessible modal inside the current tab (e.g. DocumentPreview,
    // Reschedule, Cancel) first chance to dismiss before switching tabs to Home.
    if (dismissVisibleDialog()) return true;
    if (activeTab !== homeTab) {
      switchTab(homeTab);
      return true;
    }
    // Already at the resolved home tab (including ?tab=visits / ?tab=plan for
    // cancelled or contact sessions): minimize cleanly instead of falling back
    // to window.history.back(), which can ping-pong back to a previous tab.
    void minimizeOrExitAndroidApp();
    return true;
  }), [showReportIssue, showChat, showPhotoId, showMoreSheet, showMenu, activeTab, homeTab]);

  if (!customer) return null;

  const initials = `${customer.firstName?.[0] || ''}${customer.lastName?.[0] || ''}` || 'W';
  const portalProperties = Array.isArray(properties) ? properties : [];
  // The entry the session is scoped to: the saved-property selection's key
  // (GATE_APP_PROPERTY_SCOPE), else the profile — every switcher compares
  // entry ids against this, never against customer.id directly.
  const activePropertyId = selectedProperty?.key || customer.id;
  const activeProperty = portalProperties.find((property) => property.id === activePropertyId) || null;
  // The saved home screen stands in for the whole portal until the account is
  // fresh (see SavedHomeView): none of the tabs below mounts, so none of their
  // reads, purchase flows or SetupIntent return handling can start from it.
  if (customerSaved) return <SavedHomeView customer={customer} entry={activeProperty} identity={homeIdentityKey(api.token)} property={activePropertyId} />;
  // Every saved property of this profile retired (closed): the list names no
  // selectable entry (`selected.key` null). No house to show, edit or file
  // under (GitHub codex r5 P1) — the header shows no address, My Property
  // renders the profile-scoped notice, the request overlay withholds submit.
  const propertyUnavailable = propertyScope === 'saved' && !!selectedProperty && !selectedProperty.key;
  const wateringPlanCustomerId = new URLSearchParams(location.search).get('wateringPlanCustomer');
  // The watering-plan deep link names a PROFILE; saved-property entries carry
  // composite ids, so match on the entry's customer (its first entry wins).
  const wateringPlanProperty = portalProperties.find((property) => String(property.customerId || property.id) === wateringPlanCustomerId);
  // Switchable with 2+ entries — or with ONE entry that is not the current
  // selection (this profile closed, every saved property retired, while a
  // sibling profile still lists a house): the sole entry is the way out, not
  // a no-op (GitHub codex r8 P2).
  const canSwitchProperties = portalProperties.length > 1 || (propertyScope === 'saved' && !activeProperty && portalProperties.length > 0);
  const propertyRenderKey = `${activePropertyId}:${requestRefreshKey}`;
  // A NON-primary saved property of a profile is selected: My Property is
  // profile-scoped (see PropertyProfileScopedNotice) — the primary entry of
  // the same profile is the switch target (absent when the office retired it).
  // Also PENDING while a saved-property selection has no resolved entry yet
  // (the list read failed; /auth/me still names the claim — uncapped codex
  // r1r P1): a missing entry is NOT a primary selection, and the tab would
  // read and write the primary's preferences under an unknown house.
  const savedSecondarySelection = propertyUnavailable || !!(selectedProperty && selectedProperty.propertyId
    && (!activeProperty || (activeProperty.key && activeProperty.propertyId && activeProperty.isPrimaryProperty !== true)));
  const profilePrimaryEntry = savedSecondarySelection && !propertyUnavailable
    ? (portalProperties.find((p) => String(p.customerId) === String(selectedProperty.customerId) && p.isPrimaryProperty === true) || null)
    : null;
  // Keep the destination explicit for Visits and watering-plan deep links.
  const selectProperty = async (propertyId, { tab = 'dashboard' } = {}) => {
    if (!propertyId || propertyId === activePropertyId || switchingPropertyId) return;
    setSwitchingPropertyId(propertyId);
    // Flush PropertyTab's debounced edits BEFORE switchProperty replaces the
    // access token — a delayed save after the swap would write the previous
    // property's gate/pet details into the newly selected account.
    const waiters = [];
    window.dispatchEvent(new CustomEvent('waves:property-switching', { detail: { waiters } }));
    // Also await saves already in flight — e.g. one started by PropertyTab's
    // unmount flush after tab navigation removed its event listener.
    // One Set: PropertyTab's switch listener pushes the save it starts into
    // `waiters`, and flushAllPendingSaves tracks that SAME promise in
    // inFlightPropertyPrefSaves, so a plain concat settles it twice and
    // repeats every rejection message in the alert below (codex r2 P3).
    const saves = await Promise.allSettled([...new Set([...waiters, ...inFlightPropertyPrefSaves])]);
    if (saves.some(result => result.status === 'rejected')) {
      setSwitchingPropertyId(null);
      showCustomerAlert('Your latest property edits could not be saved, so we kept this property open. Try saving again before switching.');
      return;
    }
    // A partial save RESOLVES — with the list of values the server refused
    // (codex r1 P1). Switching away on that would unmount the per-field
    // messages before the customer ever saw them, so this reads the
    // fulfilled value too and keeps the property open, naming the values
    // that did not stick. The valid fields in that batch DID save, and the
    // refused ones are deliberately not queued for retry, so this is the
    // only chance to tell her.
    const switchRejections = saves.flatMap((result) => (
      result.status === 'fulfilled' && Array.isArray(result.value) ? result.value : []
    ));
    if (switchRejections.length) {
      setSwitchingPropertyId(null);
      const detail = switchRejections.map((r) => r.message).filter(Boolean).join(' ');
      showCustomerAlert(`We kept this property open — some details couldn't be saved. ${detail}`.trim());
      return;
    }
    // A saved-property entry switches by its (profile, property) pair; a
    // profile entry (or a legacy caller) still passes the profile id.
    const targetEntry = portalProperties.find((property) => property.id === propertyId);
    const switched = await switchProperty(targetEntry && targetEntry.propertyId !== undefined
      ? { customerId: targetEntry.customerId, propertyId: targetEntry.propertyId }
      : propertyId);
    setSwitchingPropertyId(null);
    if (switched) {
      setActiveTab(tab);
      // Replace, not push: the prior tab history belongs to the PREVIOUS
      // property's session — Back must not restore a stale tab context
      // against the newly selected property.
      const wateringCustomerId = (targetEntry && targetEntry.customerId) || propertyId;
      const target = tab === 'visits' ? '/?tab=schedule' : (tab === 'property' ? `/?tab=property&wateringPlanCustomer=${encodeURIComponent(wateringCustomerId)}` : '/');
      if (window.location.pathname + window.location.search !== target) navigate(target, { replace: true });
      setVisitsSubTab('upcoming');
      setShowMenu(false);
      setShowMoreSheet(false);
      setRequestRefreshKey(key => key + 1);
    } else {
      // UI audit F0314: switchProperty stores the failure on AuthContext.error,
      // which nothing on this page renders — the "Switching" label just
      // vanished and the menu stayed on the old property.
      showCustomerAlert(whenOffline('We could not switch to that property just now. Please try again.'));
    }
  };
  // The header address is the selected entry's. A selection whose entry is
  // not loaded shows no address rather than the primary's (codex #4207 r1).
  const activePropertyAddress = activeProperty
    ? formatPropertyAddress(activeProperty)
    : (propertyUnavailable || (selectedProperty && activePropertyId !== customer.id) ? '' : formatPropertyAddress(customer));
  const accountMenuItems = (allowedTabs ? (items) => items.filter(i => allowedTabs.includes(i.tab)) : (items) => items)([
    { icon: 'home', label: 'Home', sub: 'Portal overview', tab: 'dashboard', action: () => switchTab('dashboard') },
    { icon: 'plan', label: 'My Plan', sub: 'Services and bundle savings', tab: 'plan', action: () => switchTab('plan') },
    { icon: 'calendar', label: 'Visits', sub: 'Upcoming and completed service', tab: 'visits', action: () => switchTab('visits') },
    { icon: 'card', label: 'Billing', sub: 'Payments, cards, and history', tab: 'billing', action: () => switchTab('billing') },
    { icon: 'gift', label: 'Refer & Earn', sub: 'Share Waves with neighbors', tab: 'refer', action: () => switchTab('refer') },
    { icon: 'document', label: 'Documents', sub: 'Reports and agreements', tab: 'documents', action: () => switchTab('documents') },
    { icon: 'house', label: 'My Property', sub: 'Property profile and notes', tab: 'property', action: () => switchTab('property') },
  ]);
  const accountSupportActions = [
    { icon: 'phone', label: 'Call', href: 'tel:+19412975749' },
    { icon: 'chat', label: 'Text', href: 'sms:+19412975749' },
    // Request + Chat need an active plan (C4) and the account holder: a
    // cancelled account or a contact session keeps Call / Text only.
    ...(cancelledAccount || viewOnlyContact ? [] : [{ icon: 'wrench', label: 'Request', action: () => setShowReportIssue(true) }]),
    ...(cancelledAccount || contactSession ? [] : [{ icon: 'bot', label: 'Ask Waves AI', action: () => setShowChat(true) }]),
  ];
  // Rate-the-app: inside the native shell an https store URL is a webview
  // navigation that strands the SPA (same trap as window.open — F-017), so
  // hand off to the OS through the store URL schemes, which Capacitor routes
  // externally exactly like the tel:/sms: links above. In a browser, open
  // the matching store page in a new tab.
  const openStoreReview = () => {
    const platform = isNativeApp() ? nativePlatform() : null;
    const writeReviewUrl = `${APP_STORE_URL}${APP_STORE_URL.includes('?') ? '&' : '?'}action=write-review`;
    if (platform === 'ios') {
      window.location.href = writeReviewUrl.replace(/^https:\/\//, 'itms-apps://');
      return;
    }
    if (platform === 'android') {
      let packageId = null;
      try { packageId = new URL(PLAY_STORE_URL).searchParams.get('id'); } catch { /* https fallback below */ }
      window.location.href = packageId ? `market://details?id=${packageId}` : PLAY_STORE_URL;
      return;
    }
    window.open(/Android/i.test(navigator.userAgent || '') ? PLAY_STORE_URL : writeReviewUrl, '_blank', 'noopener,noreferrer');
  };
  const shellMaxWidth = 760; // the document column (owner 2026-09-05, Customer Glass Contract D5)
  const customerName = [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'Account';

  return (
    <PortalGlassContext.Provider value={true}>
    <PortalReadProvider key={`${propertyRenderKey}:${cancelledAccount}:${sessionEpoch}`} enabled={refreshEnabled}
      persistIdentity={cancelledAccount || contactSession ? null : homeIdentityKey(api.token)} persistProperty={activePropertyId}>
      {/* Always registered (codex #4207 r2): a gate rollback drops the client
          to profile mode, but the refresh token still forwards its property
          claim — when the gate returns, the next refresh must re-read the
          list or reads would honor a house the UI no longer names. */}
      <PropertySelectionRevalidator active refresh={refreshProperties} />
    <div className="portal-root" style={{ '--gt-h2-size': '20px', // one heading size for every portal card
      minHeight: '100vh',
      // Under glass the fixed scene on <html> provides the backdrop; an
      // opaque page wash here would occlude it.
      background: 'transparent',
      fontFamily: FONTS.body,
      color: PORTAL_SHELL.body,
    }}>
      {/* First focusable element: hidden-until-focus skip link past the
          sticky header (styles in index.css). */}
      <a href="#portal-main" className="waves-skip-link">Skip to content</a>
      {/* Header */}
      <div ref={headerRef} data-portal-sticky="" data-glass="soft" style={{
        background: PORTAL_SHELL.surface,
        borderBottom: `1px solid ${PORTAL_SHELL.border}`,
        boxShadow: 'none',
        padding: '12px max(16px, calc((100vw - 1440px) / 2 + 16px))',
        // Clear the iPhone notch/status bar in standalone PWA mode (viewport-fit=cover).
        paddingTop: 'calc(12px + env(safe-area-inset-top, 0px))',
        paddingLeft: 'max(calc(16px + env(safe-area-inset-left, 0px)), calc((100vw - 1440px) / 2 + 16px))',
        paddingRight: 'max(calc(16px + env(safe-area-inset-right, 0px)), calc((100vw - 1440px) / 2 + 16px))',
        display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        gap: 12,
        position: 'sticky', top: 0, zIndex: 100,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 auto', minWidth: 0 }}>
          <img src="/waves-logo.png" alt="" style={{ height: 34, width: 'auto', display: 'block', flexShrink: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: PORTAL_SHELL.text, lineHeight: 1.2, overflowWrap: 'anywhere' }}>Waves</div>
          </div>
        </div>
        {/* Desktop tab nav moved out of this bar (owner 2026-07-09) — it now
            renders as a glass card above the Waves AI bar in the content
            column. Mobile keeps the bottom nav untouched. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexShrink: 0 }}>
          {/* The header Request button creates work — hidden for a cancelled
              account (C4), which keeps Call / Text in the account menu. */}
          {!isMobileShell && !cancelledAccount && !viewOnlyContact && (
            <button
              type="button"
              onClick={() => setShowReportIssue(true)}
              data-glass-accent=""
              style={{
                minHeight: 44,
                borderRadius: 10,
                border: 'none',
                background: PORTAL_SHELL.text,
                color: '#fff',
                position: 'relative',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
                padding: '0 12px',
                fontSize: 14,
                fontWeight: 700,
                fontFamily: FONTS.body,
                cursor: 'pointer',
              }}
            >
              <Icon name="wrench" size={15} strokeWidth={2} />
              Request
            </button>
          )}
          {/* The bell polls /customer-notifications/unread-count every 30s —
              not a cancelled read, so mounting it for a cancelled session
              would burn the refresh-token allowance on guaranteed 401s. */}
          {!cancelledAccount && !contactSession && <NotificationBell type="customer" />}
          <div ref={menuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              onClick={() => setShowMenu(!showMenu)}
              aria-label="Account menu"
              aria-haspopup="dialog"
              aria-expanded={showMenu}
              data-glass="chip"
              style={{
                minHeight: 44,
                minWidth: 44,
                borderRadius: 10,
                background: PORTAL_SHELL.surface,
                border: `1px solid ${PORTAL_SHELL.borderStrong}`,
                position: 'relative',
                padding: isMobileShell ? 6 : '4px 8px 4px 4px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: PORTAL_SHELL.text,
                fontSize: 14,
                fontWeight: 700,
                cursor: 'pointer',
                fontFamily: FONTS.body,
                boxShadow: showMenu ? '0 0 0 3px rgba(0,156,222,0.14)' : PORTAL_SHELL.shadowSoft,
              }}
            >
              <span style={{
                minWidth: 30,
                minHeight: 30,
                padding: '0 3px', boxSizing: 'border-box',
                borderRadius: 10,
                background: PORTAL_SHELL.text,
                color: '#fff',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 14,
                fontWeight: 700,
                flexShrink: 0,
              }}>{initials}</span>
              {!isMobileShell && (
                <>
                  <span style={{ maxWidth: 132, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{customerName}</span>
                  <Icon name="chevronDown" size={15} strokeWidth={2} />
                </>
              )}
            </button>
            {showMenu && (
              <div ref={accountMenuDialogRef} role="dialog" aria-modal="true" aria-label="Account menu" data-glass="modal" style={{
                position: 'absolute',
                right: 0,
                top: 46,
                width: 360,
                maxWidth: 'calc(100vw - 24px)',
                background: PORTAL_SHELL.page,
                borderRadius: 16,
                overflow: 'hidden',
                // dvh + safe-area: the menu sits ~60px below the notch, so a
                // plain 100vh budget pushed the last rows off-screen on iOS.
                maxHeight: `calc(100${DVH} - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 84px)`,
                overflowY: 'auto',
                WebkitOverflowScrolling: 'touch',
                // Keep the menu's scroll from chaining to the page behind it.
                overscrollBehavior: 'contain',
                boxShadow: PORTAL_SHELL.shadow,
                border: `1px solid ${PORTAL_SHELL.border}`,
                zIndex: 200,
              }}>
                <div style={{ padding: 14, background: PORTAL_SHELL.surface, borderBottom: `1px solid ${PORTAL_SHELL.border}` }}>
                  <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, fontWeight: 700, letterSpacing: 0, textTransform: 'uppercase', marginBottom: 10 }}>
                    Account
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <span style={{
                      width: 42,
                      height: 42,
                      borderRadius: 8,
                      background: PORTAL_SHELL.text,
                      color: '#fff',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 15,
                      fontWeight: 700,
                      flexShrink: 0,
                    }}>{initials}</span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 15, fontWeight: 700, color: PORTAL_SHELL.text }}>
                        {customerName}
                      </div>
                      <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 2 }}>{formatPhoneDisplay(customer.phone)}</div>
                      {activePropertyAddress && (
                        <div style={{ fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {activePropertyAddress}
                        </div>
                      )}
                    </div>
                  </div>
                  {/* Edit own name and email (GATE_CUSTOMER_PROFILE_EDIT): /auth/me profileEdit is true only while the gate is on. */}
                  <ProfileEditCard
                    customer={customer}
                    refreshCustomer={refreshCustomer}
                    pendingEmail={pendingProfileEmail}
                    onPendingEmailChange={setPendingProfileEmail}
                    notice={pendingProfileNotice}
                    onNoticeChange={setPendingProfileNotice}
                  />
                </div>
                {propertiesError && (
                  <div role="alert" style={{ padding: 12, borderBottom: `1px solid ${PORTAL_SHELL.border}`, background: '#FFF7ED' }}>
                    <div style={{ fontSize: 14, color: PORTAL_SHELL.text, lineHeight: 1.4 }}>{propertiesError}</div>
                    <button data-glass-accent="" type="button" onClick={refreshProperties} style={{ ...PORTAL_SECONDARY_ACTION, marginTop: 8, padding: '7px 10px', minHeight: 34 }}>Try again</button>
                  </div>
                )}
                {canSwitchProperties && (
                  <div style={{ padding: 12, borderBottom: `1px solid ${PORTAL_SHELL.border}` }}>
                    <div style={{
                      fontSize: 14,
                      color: PORTAL_SHELL.muted,
                      fontWeight: 700,
                      letterSpacing: 0,
                      textTransform: 'uppercase',
                      padding: '0 2px 8px',
                    }}>
                      Service Property
                    </div>
                    <div style={{ display: 'grid', gap: 6 }}>
                      {portalProperties.map(property => {
                        const active = property.id === activePropertyId;
                        const address = formatPropertyAddress(property);
                        return (
                          <button
                            key={property.id}
                            type="button"
                            onClick={() => selectProperty(property.id)}
                            disabled={active || !!switchingPropertyId}
                            style={{
                              width: '100%',
                              border: `1px solid ${active ? PORTAL_SHELL.softBorder : PORTAL_SHELL.border}`,
                              borderRadius: 8,
                              textAlign: 'left',
                              padding: '9px 10px',
                              cursor: active || switchingPropertyId ? 'default' : 'pointer',
                              background: active ? PORTAL_SHELL.soft : PORTAL_SHELL.surface,
                              color: PORTAL_SHELL.text,
                              fontFamily: FONTS.body,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <span style={{ fontSize: 14, fontWeight: 700, minWidth: 0 }}>
                                {property.profileLabel || (property.isPrimaryProfile ? 'Primary' : 'Property')}
                              </span>
                              {active && <span style={{ fontSize: 14, color: B.glassNavy, fontWeight: 700 }}>Current</span>}
                              {switchingPropertyId === property.id && <span style={{ fontSize: 14, color: PORTAL_SHELL.muted, fontWeight: 700 }}>Switching</span>}
                            </div>
                            {address && (
                              <div style={{
                                fontSize: 14, color: PORTAL_SHELL.muted, marginTop: 2,
                                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                              }}>
                                {address}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div style={{ padding: 12, background: PORTAL_SHELL.surface, borderBottom: `1px solid ${PORTAL_SHELL.border}` }}>
                  <div style={{
                    fontSize: 14,
                    color: PORTAL_SHELL.muted,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: 0,
                    padding: '0 2px 8px',
                  }}>Support</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 6 }}>
                    {accountSupportActions.map(action => {
                      const sharedStyle = {
                        minHeight: 54,
                        borderRadius: 8,
                        border: `1px solid ${PORTAL_SHELL.border}`,
                        background: PORTAL_SHELL.surface,
                        color: PORTAL_SHELL.text,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 5,
                        fontSize: 14,
                        fontWeight: 700,
                        textDecoration: 'none',
                        cursor: 'pointer',
                      };
                      const content = (
                        <>
                          <Icon name={action.icon} size={16} strokeWidth={2} />
                          <span>{action.label}</span>
                        </>
                      );
                      if (action.href) {
                        return (
                          <a data-glass-accent="" key={action.label} href={action.href} onClick={() => setShowMenu(false)} style={sharedStyle}>
                            {content}
                          </a>
                        );
                      }
                      return (
                        <button
                          key={action.label}
                          type="button"
                          data-glass-accent=""
                          onClick={() => { action.action(); setShowMenu(false); }}
                          style={sharedStyle}
                        >
                          {content}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div style={{ padding: 8, background: PORTAL_SHELL.surface }}>
                  {accountMenuItems.map(item => {
                    const isActive = activeTab === item.tab;
                    return (
                      <button
                        key={item.label}
                        type="button"
                        onClick={() => { item.action(); setShowMenu(false); }}
                        style={{
                          width: '100%',
                          border: 'none',
                          background: isActive ? PORTAL_SHELL.soft : 'transparent',
                          borderRadius: 8,
                          padding: '10px 8px',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          textAlign: 'left',
                          fontFamily: FONTS.body,
                        }}
                      >
                        <span style={{
                          width: 34,
                          height: 34,
                          borderRadius: 8,
                          background: isActive ? PORTAL_SHELL.surface : PORTAL_SHELL.soft,
                          color: PORTAL_SHELL.text,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}>
                          <Icon name={item.icon} size={16} strokeWidth={2} />
                        </span>
                        <span style={{ minWidth: 0, flex: 1 }}>
                          <span style={{ display: 'block', fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>{item.label}</span>
                          <span style={{ display: 'block', marginTop: 1, fontSize: 14, color: PORTAL_SHELL.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.sub}</span>
                        </span>
                        {isActive && <Icon name="check" size={15} strokeWidth={2.2} style={{ color: B.glassNavy }} />}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => { openStoreReview(); setShowMenu(false); }}
                    style={{
                      width: '100%',
                      border: 'none',
                      background: 'transparent',
                      borderRadius: 8,
                      padding: '10px 8px',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      textAlign: 'left',
                      fontFamily: FONTS.body,
                    }}
                  >
                    <span style={{
                      width: 34,
                      height: 34,
                      borderRadius: 8,
                      background: PORTAL_SHELL.soft,
                      color: PORTAL_SHELL.text,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}>
                      <Icon name="star" size={16} strokeWidth={2} />
                    </span>
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span style={{ display: 'block', fontSize: 14, fontWeight: 700, color: PORTAL_SHELL.text }}>Rate the Waves App</span>
                      <span style={{ display: 'block', marginTop: 1, fontSize: 14, color: PORTAL_SHELL.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Love the app? Leave a quick review</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      // Flush any debounced property edits while the token is
                      // still valid — logout revokes the refresh session, so a
                      // delayed PUT would be silently lost (or, after a fast
                      // re-login, could fire under the next account's token).
                      const waiters = [];
                      window.dispatchEvent(new CustomEvent('waves:property-switching', { detail: { waiters } }));
                      await Promise.allSettled([...waiters, ...inFlightPropertyPrefSaves]);
                      logout();
                      setShowMenu(false);
                    }}
                    style={{
                      width: '100%',
                      marginTop: 6,
                      padding: '11px 8px',
                      border: 'none',
                      borderTop: `1px solid ${PORTAL_SHELL.border}`,
                      background: 'transparent',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      color: B.red,
                      fontFamily: FONTS.body,
                      textAlign: 'left',
                    }}
                  >
                    <span style={{
                      width: 34,
                      height: 34,
                      borderRadius: 8,
                      background: `${B.red}10`,
                      color: B.red,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}>
                      <Icon name="door" size={16} strokeWidth={2} />
                    </span>
                    <span style={{ fontSize: 14, fontWeight: 700 }}>Sign Out</span>
                  </button>
                  {/* Account deletion is the holder's (a contact session's
                      DELETE /auth/account answers 403). */}
                  {!contactSession && <button
                    type="button"
                    onClick={async () => {
                      setShowMenu(false);
                      const confirmed = await showCustomerConfirm(
                        `This permanently removes your app and portal login. Deleting your account here does not cancel active service plans, upcoming visits, or Auto Pay — cancel your plan or contact us at ${WAVES_SUPPORT_PHONE_DISPLAY} first if you want service or billing stopped. This can’t be undone from the app.`,
                        { title: 'Delete your Waves account?', confirmLabel: 'Delete account', danger: true },
                      );
                      if (!confirmed) return;
                      try {
                        await api.deleteAccount();
                        logout();
                        setShowMenu(false);
                      } catch (e) {
                        showCustomerAlert('Sorry — we couldn’t delete your account just now. Please try again or contact support.');
                      }
                    }}
                    style={{
                      width: '100%',
                      padding: '11px 8px',
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      color: PORTAL_SHELL.muted,
                      fontFamily: FONTS.body,
                      textAlign: 'left',
                    }}
                  >
                    <span style={{
                      width: 34,
                      height: 34,
                      borderRadius: 8,
                      background: `${PORTAL_SHELL.muted}14`,
                      color: PORTAL_SHELL.muted,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}>
                      <Icon name="warning" size={16} strokeWidth={2} />
                    </span>
                    <span style={{ fontSize: 14, fontWeight: 700 }}>Delete Account</span>
                  </button>}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Content — bottom padding clears the mobile nav so fixed UI doesn't hide the last section. */}
      {/* tabIndex=-1: WebKit/Safari only moves focus to fragment targets
          that are programmatically focusable — without it the skip link
          scrolls but Tab keeps walking the header. */}
      {/* Mobile bottom padding budgets the floating nav (minHeight 58 + 8px
          float) plus the iOS home-indicator inset — a flat 92px left the last
          card underneath the bar on notched phones. */}
      <main id="portal-main" tabIndex={-1} style={{
        padding: isMobileShell
          ? '24px calc(16px + env(safe-area-inset-right, 0px)) calc(var(--portal-bottom-nav-height, 78px) + 30px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))'
          : '24px calc(16px + env(safe-area-inset-right, 0px)) 32px calc(16px + env(safe-area-inset-left, 0px))',
        // shellMaxWidth is the content cap. Preserve the existing 760px
        // desktop content column now that safe-area padding is border-box.
        maxWidth: shellMaxWidth + 32,
        margin: '0 auto',
        outline: 'none',
        boxSizing: 'border-box',
      }}>
        {/* No shell-level h1: every non-dashboard tab renders its own visible
            h1, and doubling it here exposed two h1s to assistive tech. */}
        {/* Desktop tab nav (owner 2026-07-09): the portal's section nav —
            Home · Plan · Visits · Billing · Refer · Documents · My Property ·
            Learn — renders as a glass card right above the Waves AI bar
            instead of inside the sticky top bar. Desktop only; the mobile
            shell keeps its bottom nav. data-glass is inert without glass. */}
        {cancelledAccount && (
          <CancelledBanner cancelledAt={customer.cancelledAt} onOpenBilling={() => switchTab('billing')} />
        )}
        {!isMobileShell && (
          <nav aria-label="Customer portal" data-portal-sticky="" data-glass="card" style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            gap: 3, overflowX: 'auto', scrollbarWidth: 'none',
            background: PORTAL_SHELL.soft,
            border: `1px solid ${PORTAL_SHELL.border}`,
            borderRadius: 14,
            padding: 5,
            marginBottom: 12,
            // Floats with the scroll (owner 2026-07-22): pinned right below
            // the measured sticky header. Under the header (z 100) and the
            // account/scrim layers; above tab content.
            position: 'sticky',
            top: navStickyTop,
            zIndex: 90,
          }}>
            {headerNavItems.map(headerNavButton)}
          </nav>
        )}
        <PortalRefreshArea available={['dashboard', 'visits', 'billing', 'plan', 'documents'].includes(activeTab)}>
        <AppAlertsInvite key={`alerts-${customer.id}`} customerId={customer.id} quiet={appRatingQuiet} />
        {activeTab === 'dashboard' && !cancelledAccount && <DashboardTab key={`dashboard-${propertyRenderKey}`} customer={customer} refreshCustomer={refreshCustomer} onSwitchTab={switchTab} onOpenPlanService={openPlanService} onOpenPets={() => navigate('/?tab=property#pets')} onOpenAccess={() => navigate('/?tab=property#access')} onRescheduleRequest={(prefill) => { setReportIssuePrefill(prefill); setShowReportIssue(true); }} properties={portalProperties} activePropertyId={activePropertyId} selectedProperty={selectedProperty} onSavedScopeUnavailable={refreshProperties}  focusRequestId={new URLSearchParams(location.search).get('requestId')} />}
        {activeTab === 'plan' && <MyPlanTab key={`plan-${propertyRenderKey}`} customer={customer} focusService={planFocusService} onOpenRequest={() => setShowReportIssue(true)} refreshCustomer={refreshCustomer} currentEntry={activeProperty} savedScope={portalProperties.some((p) => p.key)} selectedProperty={selectedProperty} onSavedScopeUnavailable={refreshProperties} messagesEnabled={messagesGate.enabled} onSwitchTab={switchTab} />}
        {activeTab === 'visits' && <VisitsTab key={`visits-${propertyRenderKey}`} customer={customer} properties={portalProperties} activePropertyId={activePropertyId} selectedProperty={selectedProperty} onSavedScopeUnavailable={refreshProperties} subTab={visitsSubTab} onSubTabChange={(sub) => {
          setVisitsSubTab(sub);
          // Keep the URL's legacy token in step so refresh/share restores the
          // same sub-tab; replace (not push) so pill toggles don't stack
          // history entries.
          navigate(sub === 'completed' ? '/?tab=services' : '/?tab=schedule', { replace: true });
        }} onRequestVisit={cancelledAccount || viewOnlyContact ? null : () => setShowReportIssue(true)} onSelectProperty={(id) => selectProperty(id, { tab: 'visits' })} switchingPropertyId={switchingPropertyId} />}
        {activeTab === 'billing' && <BillingTab key={`billing-${propertyRenderKey}`} customer={customer} refreshCustomer={refreshCustomer} onSwitchTab={switchTab} focusPaymentMethods={new URLSearchParams(location.search).get('focus') === 'payment-methods'} openAddCard={new URLSearchParams(location.search).get('add_card') === '1'} />}
        {activeTab === 'refer' && <ReferTab key={`refer-${propertyRenderKey}`} customer={customer} onSwitchTab={switchTab} />}
        {activeTab === 'documents' && <DocumentsTab key={`documents-${propertyRenderKey}`} customer={customer} onSwitchTab={switchTab} />}
        {activeTab === 'property' && ((propertyUnavailable || (savedSecondarySelection && !selectedProperty?.propertyId))
          ? <PropertyProfileScopedNotice key={`property-notice-${propertyRenderKey}`} primaryEntry={profilePrimaryEntry} onSwitch={profilePrimaryEntry ? () => selectProperty(profilePrimaryEntry.id, { tab: 'property' }) : undefined} />
          : <PropertyTab
              key={`property-${propertyRenderKey}`}
              customer={customer}
              propertyId={selectedProperty?.propertyId || null}
              propertyLabel={activeProperty?.label || activeProperty?.addressLine1 || null}
              isSecondaryProperty={Boolean(savedSecondarySelection)}
              selectedPropertyEntry={savedSecondarySelection ? activeProperty : null}
              wateringPlanCustomerId={savedSecondarySelection ? null : wateringPlanCustomerId}
              onOpenWateringProperty={savedSecondarySelection ? undefined : (wateringPlanProperty ? () => selectProperty(wateringPlanProperty.id, { tab: 'property' }) : undefined)}
            />
        )}
        {/* A deep link (a push tap) can land before the first probe answers: show the page unless the server said it is off. */}
        {activeTab === 'messages' && !messagesGate.off && <PortalMessages onUnread={messagesGate.setUnread} />}
        </PortalRefreshArea>
      </main>

      {/* Bottom nav — primary destinations pinned as icons, rest behind "More". */}
      {isMobileShell && (
        <BottomNav
          activeTab={activeTab}
          onSelect={switchTab}
          onOpenMore={(e) => { setMoreByKeyboard(e?.detail === 0); setShowMoreSheet(true); }}
          moreActive={showMoreSheet}
          moreButtonRef={moreButtonRef}
          tabs={narrowedPrimaryTabs}
          moreTabs={narrowedMoreTabs}
          moreUnread={messagesGate.unread}
        />
      )}
      {isMobileShell && showMoreSheet && (
        <MoreSheet
          activeTab={activeTab}
          onSelect={(id) => { switchTab(id); setShowMoreSheet(false); }}
          onClose={() => setShowMoreSheet(false)}
          slide={!moreByKeyboard}
          onRequest={cancelledAccount || viewOnlyContact ? null : () => { moreButtonRef.current?.focus({ preventScroll: true }); setShowReportIssue(true); }}
          onChat={cancelledAccount || contactSession ? null : () => { moreButtonRef.current?.focus({ preventScroll: true }); setShowChat(true); }}
          onOpenPhotoId={photoIdAvailable ? () => { moreButtonRef.current?.focus({ preventScroll: true }); setShowPhotoId(true); setShowMoreSheet(false); } : null}
          tabs={narrowedMoreTabs}
          unread={messagesGate.unread}
        />
      )}

      {/* Photo ID sheet (GATE_CUSTOMER_PHOTO_ID; unavailable on a 404 from
          GET /api/photo-id, see usePhotoIdGate). */}
      <PhotoIdSheet
        open={showPhotoId && photoIdAvailable}
        onClose={() => setShowPhotoId(false)}
        items={photoIdGate.items}
        onRefreshHistory={photoIdGate.refresh}
        onGateUnavailable={photoIdGate.refresh}
        onOpenRequest={(prefill) => {
          setReportIssuePrefill(prefill);
          setShowPhotoId(false);
          setShowReportIssue(true);
        }}
      />

      {/* AI Chat Widget */}
      {showChat && <ChatWidget customer={customer} onClose={() => setShowChat(false)} onNavigate={(tab) => { setShowChat(false); switchTab(tab); }} />}

      {/* Report Issue Overlay */}
      <ReportIssueOverlay
        open={showReportIssue}
        // Clear the Photo ID handoff on close (submitted or cancelled) — an
        // ordinary New Request opened afterward must never inherit a stale
        // category/note/photos from a previous Photo ID result (Codex r1 P1).
        onClose={() => { setShowReportIssue(false); setReportIssuePrefill(null); }}
        onSubmitted={() => setRequestRefreshKey(k => k + 1)}
        customer={customer}
        propertyAddress={activePropertyAddress}
        currentEntry={activeProperty}
        savedScope={portalProperties.some((p) => p.key)}
        selectedProperty={selectedProperty}
        scopeUnavailable={propertyUnavailable}
        onSavedScopeUnavailable={refreshProperties}
        initialValues={reportIssuePrefill}
      />
    </div>
    </PortalReadProvider>
    </PortalGlassContext.Provider>
  );
}

// Focused exports keep partial-failure behavior directly testable without
// mounting the entire authenticated shell.
export { buildArticles, useLearnArticles, SERVICE_CATALOG, SERVICE_COVERAGE, LawnHealthCard, ChatWidget, LocalConditionsSlot, WeatherPestWidget, ScheduleTab, BillingTab, LearnTab, PropertyScopeSelect, MyPlanTab, MyRequestsCard, PropertyTab, DocumentSection, DashboardTab, ReferTab, ServiceTracker, ServicesTab, VisitsTab, ReportIssueOverlay, PortalGlassContext };
