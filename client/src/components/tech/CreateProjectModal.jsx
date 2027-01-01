// admin-ui-standard: v1
import { X } from 'lucide-react';
import { renderWithDidYouMean } from '../admin/DidYouMean';
import MoreMatches from '../admin/MoreMatches';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { wdoFeeIsExplicitZero } from '@waves/report-redaction';
import { cleanSearchInput } from '@search-query';
import { ServicePickerSubtitle } from '../schedule/ServiceSearchResults';
import { adminFetch } from '../../lib/adminFetch';
import { formatPhone } from '../../lib/formatPhone';
import { readCollectionHold } from '../../hooks/useCollectionHold';
import { HOLD_UNKNOWN_MESSAGE } from '../admin/CollectionHoldNotice';
import WdoIntelligenceBar from './WdoIntelligenceBar';
import ProjectSignStep, { heldInvoiceOffered, canEditSignStep, signStepActions } from './ProjectSignStep';
import WdoSignaturePad from './WdoSignaturePad';
import { OFFICIAL_FORMS, PRE_TREATMENT_CERTIFICATE_TYPE, WDO_PROJECT_TYPE } from '../../lib/officialForms';
import useWdoLookup from '../../hooks/useWdoLookup';
import useSavedReport from '../../hooks/useSavedReport';
import { fdacsFormUrl, saveReportFields, saveWdoSignature, uploadPhotos } from '../../lib/projectReportSave';
import { ReportBox, ReportBoxRow } from './ReportBox';
import StickerButton from './StickerButton';
import CertificateFields from './CertificateFields';
import useCertificateAnswers from '../../hooks/useCertificateAnswers';
import { certificateIssue } from '../../lib/certificateAnswers';
import { wdoAnswersLine, wdoBlankBoxes, wdoBlankQuestion } from '../../lib/officialFormLabels';
import CompleteServiceContactBlock from './CompleteServiceContactBlock';
import { VisitDetailsContext } from './FastCompleteHeaderParts';
import { applyProfileToWdoFindings, applyHistoryToWdoFindings, applyRecordedTreatment, withPreviousTreatment } from '../../lib/wdoProfileToFindings';
import { invoiceDeliveryNote, isDeliveryEmailUncertain, sendMayHaveGoneOut } from '../../lib/projectAutoClose';
import {
  isWdoFieldVisible,
  wdoSectionTwoContradictionClient,
  wdoSectionTwoIssueClient,
} from '../../lib/wdoReportFields';
import { computePretreatChemistry } from '../../lib/termitePretreatRates';
import { DictationTextarea, ProjectFindingRow, hasCatalogBackedProjectFields, productFacts } from './ProjectFindingFieldInput';
import PhotoPickButton from './PhotoPickButton';
import useDictationPending from '../../hooks/dictationPending';
import useCustomerSuggestions from '../../hooks/useCustomerSuggestions';
import {
  ActionFeedback, Button, Field, Input, SearchInput, Select, Sheet, SheetBody, SheetFooter, SheetHeader, UiSurface, useConfirmDialog,
} from '../ui';
import {
  useCustomerCards,
  chargeableCardOnFile,
  cardOnFileTitle,
  isCardExpired,
} from '../../hooks/useCustomerCards';

// Tells the page behind this form to stay where it is: tapping the visit again opens the saved form here.
const SAVED_FOR_LATER = { savedForLater: true };
const DATE_LABELS = { [WDO_PROJECT_TYPE]: 'Inspection date', [PRE_TREATMENT_CERTIFICATE_TYPE]: 'Date of treatment' };
const WDO_BOX_PHOTOS = {
  live_wdo: 'wdo_evidence', wdo_evidence: 'wdo_evidence', wdo_damage: 'wdo_damage', inaccessible_areas: 'inaccessible_area', comments: 'other', recommendations: 'other',
};
const BANK_PAYMENT_METHOD_TYPES = new Set(['ach', 'us_bank_account', 'bank', 'bank_account']);
// project_photos.caption is varchar(200) — a longer description (typed or
// seeded by the prior-treatment extractor) fails the INSERT after the image
// is already in S3, so the queue clamps everywhere a caption enters.
const PHOTO_CAPTION_MAX = 200;
const RESULTS = 'overflow-hidden rounded-[10px] border border-solid border-zinc-200';

/**
 * CreateProjectModal — form for creating a Project (inspection or
 * documentation-heavy job). Mobile-first.
 *
 * Flow: pick type → pick customer → fill type-specific findings → optionally
 * attach photos → save as draft. Admin reviews + sends from the admin portal.
 *
 * Props:
 *   onClose, onCreated         modal callbacks
 *   defaultCustomerId          pre-fill customer (e.g. from a scheduled service)
 *   defaultScheduledServiceId  link back to the scheduled visit
 *
 * Audit focus:
 * - Photo upload pipeline: photos are attached client-side before save.
 *   Confirm "save as draft" only succeeds AFTER all photos are uploaded
 *   and registered against the project — silent photo failure here
 *   loses field data the tech can't easily re-capture.
 * - Submit while photos are uploading: the submit button must be
 *   disabled / queued until the upload promise(s) resolve, otherwise
 *   we save a project with broken photo references.
 * - Type-specific findings: each project type has its own field set.
 *   Confirm switching type mid-flow doesn't leak findings from the
 *   previous type into the saved payload.
 * - defaultScheduledServiceId linking:
 *   verify it gets persisted on the server side so the project can
 *   later be tied back to the originating visit.
 */

function todayDateInput() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

// A date input only accepts 'YYYY-MM-DD'. Schedule payloads have carried the
// visit date as either that string or a full ISO timestamp (a Postgres DATE
// serialized at UTC midnight) — a timestamp silently blanks the input and
// then saves the raw string. Take the date part positionally; never re-parse
// through `new Date`, which shifts the calendar day for ET viewers.
function dateInputValueFrom(value) {
  const raw = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : '';
}

function hasMeaningfulValue(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

const PRETREAT_APPLICATION_KEYS = [
  'treatment_method',
  'product_name',
  'epa_registration',
  'active_ingredient',
  'concentration_pct',
  'square_footage',
  'linear_feet',
  'foundation_type',
  'trench_depth_ft',
  'gallons_applied',
];

function normalizeScheduledPretreatApplication(application = {}) {
  const normalized = { ...application };
  const chemistry = computePretreatChemistry({ productName: normalized.product_name });
  if (chemistry.status === 'ok' && !hasMeaningfulValue(normalized.concentration_pct)) {
    normalized.concentration_pct = chemistry.concentrationPct;
  }
  return normalized;
}

function hasPretreatApplicationContent(findings = {}) {
  if (PRETREAT_APPLICATION_KEYS.some((key) => hasMeaningfulValue(findings[key]))) return true;
  return Array.isArray(findings.additional_applications)
    && findings.additional_applications.some((row) => (
      row && PRETREAT_APPLICATION_KEYS.some((key) => hasMeaningfulValue(row[key]))
    ));
}

function formatCustomerAddress(customer) {
  if (!customer) return '';
  if (typeof customer.address === 'string') return customer.address.replace(/^,\s*/, '').trim();
  const address = customer.address && typeof customer.address === 'object' ? customer.address : null;
  const line1 = address?.line1 || customer.addressLine1 || customer.address_line1 || '';
  const city = address?.city || customer.city || '';
  const state = address?.state || customer.state || '';
  const zip = address?.zip || customer.zip || '';
  return [line1, [city, state].filter(Boolean).join(', '), zip]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Which finding field holds the service/treatment address for a project type.
// WDO inspections use `property_address` (handled by its own richer effect); the
// pre-treatment certificate uses a `treatment_address` autocomplete. Any future
// `type: 'address'` field is picked up automatically so the generic customer-
// address prefill stays type-agnostic.
function getProjectAddressFieldKey(fields) {
  if (!Array.isArray(fields)) return null;
  const match = fields.find((f) => f?.type === 'address' || f?.key === 'property_address');
  return match ? match.key : null;
}

// Loose address equality. The same address arrives punctuated differently by
// source: a customer search row carries the server `formatAddress` string
// ("123 Main St, Bradenton, FL 34205") while the estimates-summary refetch
// (used after a draft restore) is assembled client-side into "123 Main St
// Bradenton, FL 34205". Comparing on a case/punctuation/whitespace-normalized
// form lets the effect still recognize a customer-derived address it wrote.
function addressesMatch(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const na = norm(a);
  return na !== '' && na === norm(b);
}

function formatCustomerName(customer) {
  if (!customer) return '';
  const first = customer.firstName || customer.first_name || '';
  const last = customer.lastName || customer.last_name || '';
  const name = [first, last].filter(Boolean).join(' ').trim();
  return name || customer.companyName || customer.company_name || '';
}

// "Jane Doe · (941) 555-0101 · jane@example.com" for the FDACS contact fields.
function formatCustomerContact(customer) {
  if (!customer) return '';
  return [
    formatCustomerName(customer),
    customer.phone || customer.phone_number || customer.mobile || '',
    customer.email || customer.email_address || '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// Default structure list for the FDACS "Structures on Property Inspected" field.
function formatStructuresInspected(customer) {
  const type = String(customer?.property_type || customer?.propertyType || '').toLowerCase();
  if (type.includes('commercial') || type.includes('business')) return 'Commercial structure';
  if (type.includes('manufactured') || type.includes('mobile')) return 'Manufactured / mobile home';
  return 'Single-family residential structure';
}

// Construction type is only derivable from the customer record for
// manufactured/mobile homes (property_type says so, and it's a
// WDO_CONSTRUCTION_OPTIONS entry). CBS vs wood frame is never guessed here —
// that stays with the WDO Intelligence property lookup / the tech on site.
function formatStructureType(customer) {
  const type = String(customer?.property_type || customer?.propertyType || '').toLowerCase();
  if (type.includes('manufactured') || type.includes('mobile')) return 'Manufactured / Mobile Home';
  return '';
}

// The WDO fee seed for a schedule row — the inspection line's OWN booked price,
// or nothing. estimatedPrice is the visit's final total: on a single-line visit
// that IS the inspection's net, while with billable add-ons it includes their
// dollars too (Codex P1 r2). When billable add-ons exist and there is no
// appointment-level discount, primaryLinePrice carries the booked WDO line
// price ($150-$275) so the tech isn't left with a blank field that would fall
// back to $250; if primaryLinePrice is absent or an appointment-level discount
// applies across add-ons, seed nothing so the tech enters the exact fee.
import { wdoFeeSeedFromVisit } from '../../lib/wdoFeeSeed';
export { wdoFeeSeedFromVisit };

// The sign step's held send — the same legs as the Reports page drawer (ProjectsPage
// fetchSendWithInvoicePreview + holdBody): a brand-new WDO has no invoice row yet, so its draft is
// prepared first (no hold armed, nothing sent) and the preview is read again; the send names the
// invoice the tech confirmed. Returns the response, or null when the tech cancels the confirm.
async function deliverHeldInvoice(call, ask) {
  const fallback = 'Could not prepare the WDO report invoice';
  const dryRun = { dry_run: true, hold_report_until_paid: true };
  let preview = await call(dryRun, fallback);
  if (preview?.email_routing?.recipient_refused) {
    throw new Error('This invoice cannot be emailed: there is no billing email address that accepts email. Add one, or send the report with the invoice.');
  }
  if (preview?.invoice && !preview.invoice.id) {
    await call({ prepare_invoice: true, hold_report_until_paid: true }, fallback);
    preview = await call(dryRun, fallback);
  }
  if (!(await ask(heldSendConfirmText(preview), { confirmLabel: 'Send invoice' }))) return null;
  const fingerprint = preview?.invoice?.billing_fingerprint;
  const sent = await call({
    ...(preview?.invoice?.id ? { invoice_id: preview.invoice.id } : {}),
    hold_report_until_paid: true,
    ...(fingerprint ? { expected_billing_fingerprint: fingerprint } : {}),
  }, 'Could not send the WDO report invoice');
  if (!sent.sent) {
    const err = new Error('The invoice was not delivered. Please retry.');
    if (sent.sent === false) err.definiteNotSent = true;
    throw err;
  }
  return sent;
}

// The line under a certificate field: where its number came from, or why it stays blank.
function chemistryNote(key, chemistry) {
  const notes = {
    ok: {
      concentration_pct: 'Auto-filled with the label’s standard pre-construction dilution. Overtype to record a different labeled rate.',
    },
    not_applicable: {
      product_name: chemistry?.note,
      concentration_pct: 'Not applicable for this product, kept blank on the certificate.',
    },
  };
  return notes[chemistry?.status]?.[key];
}

const SEND_OUTCOME_UNKNOWN = 'Connection dropped while sending. Open the report on the Forms page to verify status before retrying. Tap Save for later.';

// This popup only ever makes the first send: the server refuses if the report already went out.
const FIRST_SEND = { expected_sent: false };

function heldSendConfirmText(preview) {
  const amount = Number(preview?.invoice?.total || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const release = preview?.report_hold_release || {};
  const reportTo = [release.recipient, ...(release.copies || [])].filter(Boolean).join(', ');
  return `Send the ${amount} invoice now, hold the WDO report until it is paid, and finish this service?\n\n`
    + 'The customer gets one email (invoice PDF + pay link) and one text (pay link). '
    + 'The report is emailed by itself once the invoice is paid. '
    + 'A bank payment takes a few days to clear, and the report waits until it does.'
    + (preview?.email_routing?.recipient ? `\n\nInvoice email to: ${preview.email_routing.recipient}` : '')
    + (preview?.email_routing?.billing_copy ? `\nBilling copy (same email): ${preview.email_routing.billing_copy}` : '')
    + `\nAfter payment the report goes to: ${reportTo || 'no one yet (no email on file)'}`;
}

// Why a held send must stop before closeout, or null. An unknown email outcome parks a first invoice
// unsent (server settleUnverifiedHeldInvoice) and rings the office bell, so closeout would refuse it;
// the copy matches the Reports page drawer (ProjectsPage sendWithInvoiceNotice).
function heldSendStopReason(sent) {
  if (sent.report_held !== true) {
    return 'The invoice was sent, but the WDO report hold was not confirmed. Open the report on the Forms page to check it before finishing. Tap Save for later.';
  }
  if (sent.channels?.email?.uncertain) {
    return 'The invoice email outcome is unknown. Check that the customer got it on the Forms page before resending. The report stays held until the invoice is paid. Tap Save for later.';
  }
  return null;
}

// Why a send must not be repeated from here, or null when its answer is clear. The unknown email
// outcome comes before `sent`: a WDO email timeout answers sent=false and may still arrive.
function sendStopReason(answer) {
  if (answer.code === 'report_already_sent') return 'This report was already sent, so nothing new went out. Open it on the Forms page to check it or send it again. Tap Save for later.';
  if (isDeliveryEmailUncertain(answer)) return 'The email outcome is unknown. Check that the customer got it on the Forms page before finishing. Tap Save for later.';
  return typeof answer.sent === 'boolean' ? null : SEND_OUTCOME_UNKNOWN;
}

function assertDelivered(sent, documentLabel, withInvoice = false) {
  if (sent.sent) return;
  const noun = withInvoice ? `The invoice and ${documentLabel} were` : `The ${documentLabel} was`;
  throw new Error(`${noun} not delivered. Please retry.`);
}

// In the order fieldsSnapshot writes them, so an untouched report is not called unsaved.
function savedReportFields(project) {
  const findings = typeof project.findings === 'string' ? JSON.parse(project.findings) : project.findings;
  return {
    projectDate: dateInputValueFrom(project.project_date),
    title: project.title || '',
    findings: findings || {},
    recommendations: project.recommendations || '',
  };
}

function SavedReportNotice({ status, photos, retry }) {
  if (status === 'failed') return <ActionFeedback error onRetry={retry}>Could not load the saved report.</ActionFeedback>;
  if (status === 'loading') return <ActionFeedback>Loading the saved report…</ActionFeedback>;
  return photos > 0 && <p className="m-0">{photos} photo{photos === 1 ? '' : 's'} already saved with this report.</p>;
}

// The licensee signing is the person on this phone; the server withholds an expired license number.
function signerFrom({ applicators, sessionTechnicianId }) {
  const technician = applicators?.find(({ id }) => id === sessionTechnicianId);
  return { defaultSignerName: technician?.name || '', defaultSignerIdCard: technician?.fdacsId || '' };
}

const SAVE_LABELS = { [WDO_PROJECT_TYPE]: 'Sign and send report', [PRE_TREATMENT_CERTIFICATE_TYPE]: 'Save and send certificate' };

// The form's own buttons. The two official forms save for later or send; the others only save.
function SaveFooter({ projectType, isSheet, error, saving, uploadProgress, readingPhoto, blocked, onSave, onSend, onLeave }) {
  const sendLabel = SAVE_LABELS[projectType];
  const saveLabel = sendLabel || (isSheet ? 'Save Report' : 'Save');
  return (
    <SheetFooter className="!grid grid-cols-2">
      {error && <ActionFeedback error className="col-span-2">{error}</ActionFeedback>}
      {saving && uploadProgress.total > 0 && (
        <ActionFeedback className="col-span-2">Uploading photos… {uploadProgress.done} / {uploadProgress.total}</ActionFeedback>
      )}
      {sendLabel
        ? <Button variant="ghost" onClick={onSave} disabled={blocked}>Save for later</Button>
        : <Button variant="ghost" onClick={onLeave} disabled={saving}>Cancel</Button>}
      <Button onClick={sendLabel ? onSend : onSave} disabled={blocked}>
        {(saving && 'Saving…') || (readingPhoto && 'Reading photo…') || saveLabel}
      </Button>
    </SheetFooter>
  );
}

// Populate the WDO contact/address fields from the selected customer. With
// overwrite=false (on selection) only blank fields are filled so typed values
// are preserved.
function applyCustomerToWdoFindings(prev, customer) {
  const address = formatCustomerAddress(customer);
  const contact = formatCustomerContact(customer);
  const structures = formatStructuresInspected(customer);
  const structureType = formatStructureType(customer);
  const next = { ...prev };
  if (address && !hasMeaningfulValue(next.property_address)) next.property_address = address;
  if (contact && !hasMeaningfulValue(next.requested_by)) next.requested_by = contact;
  if (contact && !hasMeaningfulValue(next.report_sent_to)) next.report_sent_to = contact;
  if (structures && !hasMeaningfulValue(next.structures_inspected)) next.structures_inspected = structures;
  if (structureType && !hasMeaningfulValue(next.structure_type)) next.structure_type = structureType;
  return next;
}

// The visit, as the contact row of every Complete service sheet reads it.
function headerVisit(customerId, customerName, customer, typeCfg) {
  const { address_line1: line1, city, state, zip, phone, email } = customer || {};
  return {
    customerId, customerName, serviceType: typeCfg?.label, customerPhone: phone, customerEmail: email,
    address: line1 ? { line1, city, state, zip } : formatCustomerAddress(customer),
  };
}

// The exact field values applyCustomerToWdoFindings derives from a customer.
// Recorded when a customer is applied so a later customer switch can tell
// auto-filled values apart from hand-typed ones and clear only the former.
function customerWdoAutoFillValues(customer) {
  return {
    property_address: formatCustomerAddress(customer),
    requested_by: formatCustomerContact(customer),
    report_sent_to: formatCustomerContact(customer),
    structures_inspected: formatStructuresInspected(customer),
    structure_type: formatStructureType(customer),
  };
}

// Which customer-derived values did an apply ACTUALLY write? Only fields the
// apply changed count as auto-filled — a hand-typed value the blank-only
// apply preserved (even one that coincidentally matches the customer) must
// stay owned by the tech, or "Change" would clear it.
function recordAppliedAutoFill(prev, next, customer) {
  const applied = {};
  for (const [key, value] of Object.entries(customerWdoAutoFillValues(customer))) {
    if (!hasMeaningfulValue(value) || next[key] !== value) continue;
    if (prev[key] !== next[key]) applied[key] = value;
  }
  return applied;
}

function mergeSuggestionsIntoFindings(current, suggestions, overwrite = false) {
  const allowed = [
    'property_address',
    'structures_inspected',
    'structure_type',
    'inspection_scope',
    'previous_treatment_notes',
  ];
  const next = { ...withPreviousTreatment(current, suggestions?.previous_treatment_evidence) };
  for (const key of allowed) {
    const value = suggestions?.[key];
    if (!hasMeaningfulValue(value)) continue;
    if (overwrite || !hasMeaningfulValue(next[key])) next[key] = value;
  }
  return next;
}

// The customer of a report that was not opened from a visit.
function CustomerPicker({ customerId, customerLabel, typeLabel, customerQuery, setCustomerQuery, customerSearch, onPick, onChange }) {
  if (customerId) {
    return (
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="m-0 text-16 font-semibold">{customerLabel || customerId}</p>
          {typeLabel && <p className="m-0 text-ink-secondary">{typeLabel}</p>}
        </div>
        {onChange && <Button className="shrink-0" onClick={onChange}>Change</Button>}
      </div>
    );
  }
  return (
    <div className="grid gap-2">
      <Field id="create-project-customer" label="Customer" required>
        <SearchInput aria-label="Search customers" value={customerQuery} onChange={(e) => setCustomerQuery(e.target.value)} />
      </Field>
      {customerSearch.failed && <ActionFeedback>Couldn't search customers. Try again.</ActionFeedback>}
      {customerSearch.results.length > 0 && (
        <div className={RESULTS}>
          {renderWithDidYouMean(customerSearch.results, (customer) => (
            <ResultRow
              title={formatCustomerName(customer) || formatPhone(customer.phone) || 'Unnamed customer'}
              onPick={() => onPick(customer)}
            >
              {[formatCustomerName(customer) && formatPhone(customer.phone), customer.city].filter(Boolean).join(' · ')}
            </ResultRow>
          ))}
          <MoreMatches {...customerSearch.paging} />
        </div>
      )}
    </div>
  );
}

const fieldNote = (key, lookupNotes, chemistry) => lookupNotes[key] || chemistryNote(key, chemistry);

// Asks about blank boxes before a WDO report goes out. "Fill in" opens the first one.
async function sendsWithBlanks(findings, confirm) {
  const blanks = wdoBlankBoxes(findings);
  if (!blanks.length || await confirm(wdoBlankQuestion(blanks), { confirmLabel: 'Send anyway', cancelLabel: 'Fill in' })) return true;
  // After the save lock lifts: a disabled box cannot take the cursor.
  setTimeout(() => document.getElementById(`create-project-${WDO_PROJECT_TYPE}-${blanks[0]}`)?.focus());
  return false;
}

export default function CreateProjectModal({
  onClose, onCreated, onPendingPhotosChange,
  defaultCustomerId, defaultScheduledServiceId,
  resumeProjectId = null, // an official form saved for later: it opens here again
  defaultCustomerLabel,
  defaultProjectDate,
  // The linked visit's NET price (estimated_price = final price after line
  // and appointment discounts) — seeds the WDO inspection-fee field
  // (blank-only) since the fee charged IS what the office booked the visit
  // at. Never the pre-discount primary_line_price: findings.inspection_fee
  // drives the WDO auto-invoice, so a base-price seed would un-discount it
  // (Codex P1 on this PR).
  defaultInspectionFee = '',
  defaultProjectType = '',
  allowedProjectTypes = null,
  // Invoice delivery + project close endpoints are admin-only, so only the office
  // gets them. A technician sends the signed report alone; the office bills and closes.
  allowInvoiceCompletion = false,
  // 'modal' = the floating ad-hoc dialog. 'sheet' = the Complete Service
  // frame (owner ask 2026-07-13): full-height edge-docked sheet, visit
  // context locked (no type/customer pickers, no title field) — the exact
  // same fields and save behavior, presented like the pest completion.
  presentation = 'modal',
  // Sheet-mode parity with the pest CompletionPanel's top-right Details
  // pill (owner ask 2026-07-13): opens the appointment detail sheet
  // (cancel / no-show / reschedule / rain-out / price edit) for the linked
  // visit. Caller-owned, rendered only when provided.
  // `suspended`: the customer's record is open over the form, which waits here with everything kept.
  onViewDetails = null, suspended,
}) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const isSheet = presentation === 'sheet';
  const [typesRegistry, setTypesRegistry] = useState(null);
  const [wdoAutoLookup, setWdoAutoLookup] = useState(false);
  const [typesFailed, setTypesFailed] = useState(false);
  const [productCatalog, setProductCatalog] = useState([]);
  const [projectType, setProjectType] = useState(defaultProjectType || '');
  const [customerId, setCustomerId] = useState(defaultCustomerId || '');
  // Only the office can charge a saved card from here, so only the office asks for them.
  const { cards: customerCards } = useCustomerCards(allowInvoiceCompletion ? customerId : '');
  const savedCardCandidate = chargeableCardOnFile(
    Array.isArray(customerCards)
      ? customerCards.filter((method) => !BANK_PAYMENT_METHOD_TYPES.has(
        String(method?.method_type || '').toLowerCase(),
      ))
      : customerCards,
  );
  // chargeableCardOnFile deliberately returns an expired fallback so read-only
  // card surfaces can label it. Completion is a mutation, so fail closed and
  // offer invoice delivery instead of attempting an expired payment method.
  const savedCard = savedCardCandidate && !isCardExpired(savedCardCandidate)
    ? savedCardCandidate
    : null;
  const savedCardLabel = savedCard
    ? `${cardOnFileTitle(savedCard).replace(/\s+\d{4}$/, '')} •••• ${savedCard.last_four}`
    : '';
  const [customerQuery, setCustomerQuery] = useState('');
  const customerSearch = useCustomerSuggestions(customerQuery);
  const [customerLabel, setCustomerLabel] = useState(defaultCustomerLabel || '');
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  // Tracks the most recently requested prefill client so a slow, stale
  // latest-scheduled-service response can't clobber a newer selection.
  const prefillCustomerRef = useRef(null);
  const autoTitleRef = useRef('');
  // What was last auto-filled into the WDO findings from the selected
  // customer — on a customer change, values still matching this map are
  // cleared so the previous customer's address/contacts never carry over
  // onto the new customer's FDACS-13645 form.
  const wdoAutoFillRef = useRef(null);
  // For non-WDO types with a single address field (e.g. the pre-treatment
  // certificate's `treatment_address`): the last customer-derived address we
  // auto-filled, so a customer switch re-syncs it and un-picking clears it,
  // while a hand-typed/autocompleted address the tech chose is never clobbered.
  const projectAddressAutoFillRef = useRef({ key: null, value: '' });
  // Licensed-applicator picker for the pre-treatment certificate (any type
  // whose fields include applicator_name + applicator_fdacs_id).
  const [applicators, setApplicators] = useState([]);
  const [defaultApplicatorTechId, setDefaultApplicatorTechId] = useState(null);
  const [signer, setSigner] = useState({});
  // The chemistry values this form last auto-calculated. A field is only
  // rewritten while blank or still holding what we wrote, so a hand-typed
  // concentration/gallons override always survives recalculation.
  const chemAutoFillRef = useRef({ concentration_pct: null, gallons_applied: null });
  // Exact application values seeded from the linked appointment. If the tech
  // changes customers, remove only values that still match our seed; anything
  // they edited is their field record and survives (without the old schedule tag).
  const scheduledApplicationAutoFillRef = useRef(null);
  const [projectDate, setProjectDate] = useState(
    dateInputValueFrom(defaultProjectDate)
    || (defaultScheduledServiceId ? '' : todayDateInput())
  );
  const [title, setTitle] = useState('');
  const [serviceSearch, setServiceSearch] = useState('');
  const [serviceResults, setServiceResults] = useState([]);
  const [serviceLoading, setServiceLoading] = useState(false);
  const [serviceSearchError, setServiceSearchError] = useState(false);
  const [findings, setFindings] = useState({});
  const [recommendations, setRecommendations] = useState('');
  const [saving, setSaving] = useState(false);
  // A mic (the recommendations box or a finding field) is recording or transcribing: its words
  // are still on the way, so Save waits instead of reading the fields without them.
  const dictationPending = useDictationPending();
  const [error, setError] = useState(null);
  const [createdProject, setCreatedProject] = useState(null);
  // The fields as the server last stored them; null until the first save.
  const [savedFields, setSavedFields] = useState(null);
  const fieldsSnapshot = () => JSON.stringify({ projectDate, title, findings, recommendations });
  // One-page official-document completion: after a successful save, the sheet
  // stays open for the remaining delivery action instead of detouring to the
  // legacy project editor. WDO adds its canvas signature here; pre-treatment
  // already carries its typed applicator attestation in the saved certificate.
  // Shape: { project, requiresSignature, applicator, signature,
  //          billingReason, invoiceStatus, noCharge }.
  // onCreated/onClose are DEFERRED to finishSignStep so parents (which
  // unmount the modal from onCreated) don't tear the step down.
  const [signStep, setSignStep] = useState(null);
  const reportOnlyCompletion = Boolean(
    signStep?.noCharge
    || ['prepaid_covered', 'not_billable'].includes(signStep?.billingReason)
    // An existing invoice that already settled ('paid', or credit-covered
    // 'prepaid') has nothing left to collect: offer the send-report path instead of
    // charge/invoice actions that /send-with-invoice would 409.
    || (signStep?.billingReason === 'invoice_exists'
      && ['paid', 'prepaid'].includes(String(signStep?.invoiceStatus || '').toLowerCase())),
  );
  const signaturePadRef = useRef(null);
  const sendNowRef = useRef(false);
  const treatmentAnsweredRef = useRef(Boolean(resumeProjectId)); // a saved report's answers are the licensee's
  // Invoice-first official-document completion is two durable server actions:
  // deliver the invoice with the report, then close the service.
  // Keep its own lock so no sign-step exit can unmount either request.
  const [completionBusy, setCompletionBusy] = useState(false);
  const [completionAction, setCompletionAction] = useState(null);

  // What the page behind is told about a saved report that was not finished here.
  const savedOutcome = OFFICIAL_FORMS.includes(projectType) ? SAVED_FOR_LATER : undefined;

  async function requestClose() {
    if (hasUnsavedEdits && !(await confirm('Discard unsaved report edits?', { confirmLabel: 'Discard' }))) return;
    if (createdProject && onCreated) onCreated(createdProject, savedOutcome);
    onClose?.();
  }

  // To the visit's details. Queued photos are files: they cannot ride the saved draft, so ask first.
  async function openDetails() {
    if (saving) return;
    const count = photoQueue.length;
    const question = count
      ? `${count} queued photo${count === 1 ? '' : 's'} will be discarded if you open appointment details before saving. Continue?`
      : 'Discard unsaved report edits?';
    if (hasUnsavedEdits && !(await confirm(question, { confirmLabel: 'Open details' }))) return;
    if (createdProject && onCreated) onCreated(createdProject);
    onViewDetails(createdProject || null);
  }

  // Every way out: the close button, Cancel, Escape and a tap outside. The sign step leaves through
  // finishSignStep, so the parent still learns about the saved report.
  function leave() {
    if (saving || completionBusy) return;
    if (signStep) finishSignStep();
    else requestClose();
  }

  // Previous-treatment photo extraction (WDO Section 3): AI reads a prior
  // company's treatment sticker/notice (or visible evidence) into the
  // previous-treatment fields. Seq + customer refs guard a slow extraction
  // against a mid-flight customer switch — like the intelligence bar, another
  // property's treatment details must never land on this FDACS filing.
  const [treatmentExtract, setTreatmentExtract] = useState({ status: 'idle', message: '' });
  const treatmentExtractSeqRef = useRef(0);
  const customerIdRef = useRef(customerId);
  customerIdRef.current = customerId;
  // Mirrors projectType for the same in-flight guard: switching the modal to
  // another project type clears the findings, and a late WDO extraction must
  // not write previous_treatment_* keys into the new type's report.
  const projectTypeRef = useRef(projectType);
  projectTypeRef.current = projectType;
  // Mirrors the WDO address context (typed property address, else the
  // customer's) the same way WdoIntelligenceBar keys its lookups on the
  // address: an extraction result must not land after the tech re-points
  // the report at a different property mid-request.
  const wdoAddressContext = String(findings.property_address || formatCustomerAddress(selectedCustomer) || '').trim();
  const wdoAddressRef = useRef(wdoAddressContext);
  wdoAddressRef.current = wdoAddressContext;
  // Invalidate the extraction the moment the report type changes — waiting
  // for the in-flight request to resolve would leave the switched-to type's
  // Save button stuck disabled at "Reading photo…" until the old request
  // returned (Codex r3 on #2748). The seq bump makes the eventual response a
  // silent no-op; a type round-trip back to WDO also invalidates, which is
  // right because the switch cleared the findings the result was meant for.
  // What the photo extraction actually WROTE into the Section-3 fields —
  // per field, the pre-extraction value and the value we left behind. Same
  // ownership rule as wdoAutoFillRef: on a customer switch, a field still
  // holding exactly what we wrote is restored to its pre-extraction value
  // (customer A's sticker details must never file on customer B's report);
  // a field the tech edited since is theirs and survives.
  const treatmentExtractAppliedRef = useRef(null);
  useEffect(() => {
    treatmentExtractSeqRef.current += 1;
    treatmentExtractAppliedRef.current = null;
    setTreatmentExtract({ status: 'idle', message: '' });
    // Queued prior-treatment evidence photos are WDO-specific: handleSave
    // uploads the whole queue to whatever project it creates, so leaving
    // them behind would attach a treatment-sticker image to the switched-to
    // non-WDO report. Same purge the customer-change path already does.
    setPhotoQueue(prev => prev.filter(p => p.category !== 'previous_treatment'));
  }, [projectType]);

  // Pre-save WDO property lookup & permit history cache — persisted onto the
  // newly created draft on POST /admin/projects so reopening the draft does
  // not re-run paid web-search/AI lookups. Cleared whenever customer or type
  // changes so cross-property specs can never attach to another customer.
  const [wdoPropertyProfile, setWdoPropertyProfile] = useState(null);
  const [wdoHistory, setWdoHistory] = useState(null);
  useEffect(() => {
    setWdoPropertyProfile(null);
    setWdoHistory(null);
  }, [customerId, projectType]);

  // Photo buffer — queued locally, uploaded after project is created.
  const [photoQueue, setPhotoQueue] = useState([]);
  const photoQueueRef = useRef(photoQueue);
  photoQueueRef.current = photoQueue;
  const [uploadProgress, setUploadProgress] = useState({ done: 0, total: 0 });

  // Files cannot join the localStorage draft, and once the report is saved neither do later
  // edits, so protect both through browser departure and the Tech portal's existing history
  // lock. The host callback is optional because admin surfaces also mount this component.
  const hasUnsavedEdits = photoQueue.length > 0 || (savedFields !== null && savedFields !== fieldsSnapshot());
  useEffect(() => {
    onPendingPhotosChange?.(hasUnsavedEdits);
  }, [onPendingPhotosChange, hasUnsavedEdits]);
  useEffect(() => () => onPendingPhotosChange?.(false), [onPendingPhotosChange]);
  useEffect(() => {
    if (!hasUnsavedEdits) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsavedEdits]);

  // --- Draft auto-save (localStorage) ---
  // Mirrors the completion-form draft pattern: debounced save of the typed
  // fields so a half-written report survives navigating away. Photos are File
  // objects and can't be serialized, so they're not part of the draft.
  // Scope unscheduled drafts by the modal's allowed types so a general-project
  // draft can't bleed into a restricted (e.g. WDO-only) create flow.
  const allowedTypesScope = allowedProjectTypes && allowedProjectTypes.length
    ? allowedProjectTypes.slice().sort().join('-')
    : 'all';
  const draftScope = defaultScheduledServiceId
    ? `sched_${defaultScheduledServiceId}`
    : `new_${allowedTypesScope}`;
  const draftKey = `waves_project_draft_${draftScope}`;
  const draftReadyRef = useRef(false);
  const [savedDraft, setSavedDraft] = useState(null);
  const [showDraftPrompt, setShowDraftPrompt] = useState(false);

  // Load any saved draft on open and offer to restore it.
  useEffect(() => {
    draftReadyRef.current = false;
    setSavedDraft(null);
    setShowDraftPrompt(false);
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) {
        const draft = JSON.parse(raw);
        if (draft && typeof draft === 'object') {
          setSavedDraft(draft);
          setShowDraftPrompt(true);
        }
      }
    } catch {
      try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    } finally {
      draftReadyRef.current = true;
    }
  }, [draftKey]);

  // Debounced auto-save of the typed fields. Held off while the restore
  // prompt is showing so we don't clobber the saved draft before the tech
  // chooses, and skipped entirely when the form is still empty.
  // draftFlushRef mirrors the CURRENT eligible payload so the unmount flush
  // below can write it synchronously — the Details handoff (and any other
  // unmount) inside the 700ms window was silently dropping the last edits
  // (Codex P2 on #2717).
  const draftFlushRef = useRef(null);
  // True only after the tech actually contributed content: typing anywhere
  // in the body (container onInput), an AI fill/append, a library pick, or
  // restoring a saved draft. Autofill EFFECTS (type defaults → title/
  // findings, customer autofill) deliberately do not set it — counting
  // effect output as content re-armed the flush on untouched sheets and
  // rewrote just-discarded drafts (Codex r12 P2).
  const userDirtyRef = useRef(false);
  useEffect(() => {
    // Stop once the project exists on the server — the server draft is then
    // the source of truth and a local draft would risk a duplicate on restore.
    if (!draftReadyRef.current || showDraftPrompt || createdProject) {
      draftFlushRef.current = null;
      return;
    }
    // Prefill alone must NOT arm a draft write (house review on #2717):
    // sheet mode always seeds projectType/customerId from props, and a
    // defaults-only draft made the unmount flush rewrite what the tech had
    // just discarded — a deterministic discard → close → restore-prompt
    // loop. Only content the tech actually entered counts.
    const hasContent = Boolean(
      (title && title.trim())
      || (recommendations && recommendations.trim())
      || Object.values(findings).some((v) => String(v || '').trim())
      || (projectType && projectType !== (defaultProjectType || ''))
      || (customerId && String(customerId) !== String(defaultCustomerId || '')),
    );
    if (!hasContent || !userDirtyRef.current) {
      draftFlushRef.current = null;
      return;
    }
    const payload = {
      savedAt: new Date().toISOString(),
      projectType, customerId, customerLabel, projectDate, title, findings, recommendations,
    };
    draftFlushRef.current = { key: draftKey, payload };
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(draftKey, JSON.stringify(payload));
      } catch { /* quota / serialization — non-blocking */ }
    }, 700);
    return () => clearTimeout(timer);
  }, [draftKey, showDraftPrompt, createdProject, projectType, customerId, customerLabel, projectDate, title, findings, recommendations, defaultProjectType, defaultCustomerId]);

  // Unmount-only flush of a pending draft write. The debounce cleanup above
  // cancels the timer on EVERY dep change, which is correct while mounted —
  // but on unmount the cancelled write must still land or the newest
  // keystrokes vanish. The ref is nulled whenever a write would be
  // ineligible (empty form, restore prompt showing, project created), so
  // this can never resurrect a cleared draft.
  useEffect(() => () => {
    const pending = draftFlushRef.current;
    if (!pending) return;
    try {
      localStorage.setItem(pending.key, JSON.stringify(pending.payload));
    } catch { /* quota / serialization — non-blocking */ }
  }, []);

  function restoreDraft() {
    const d = savedDraft; // the button shows only while there is one
    // Restored content is user content: it stays armed as a draft, and the lookup never changes its answers.
    userDirtyRef.current = true;
    treatmentAnsweredRef.current = true;
    // The findings belong to the type: both come back, or neither when this modal does not allow the type.
    const typeAllowed = d.projectType && (!allowedProjectTypes || allowedProjectTypes.includes(d.projectType));
    if (typeAllowed) {
      setProjectType(d.projectType);
      setFindings(d.findings && typeof d.findings === 'object' ? d.findings : {});
    }
    if (d.customerId) setCustomerId(d.customerId);
    if (d.customerLabel) setCustomerLabel(d.customerLabel);
    if (d.projectDate) setProjectDate(d.projectDate);
    setTitle(d.title || '');
    setRecommendations(d.recommendations || '');
    setShowDraftPrompt(false);
  }

  function discardDraft() {
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setSavedDraft(null);
    setShowDraftPrompt(false);
  }

  const savedReport = useSavedReport(resumeProjectId, {
    onDraft: (project) => {
      const saved = savedReportFields(project);
      setFindings(saved.findings);
      setProjectDate(saved.projectDate);
      setTitle(saved.title);
      setRecommendations(saved.recommendations);
      setWdoPropertyProfile(project.property_profile || null);
      setWdoHistory(project.wdo_history || null);
      setSavedFields(JSON.stringify(saved));
      setCreatedProject(project);
    },
    // It went out since the list loaded: the page behind opens it in the report editor.
    onSent: (project) => { onCreated?.(project); onClose?.(); },
  });

  const loadTypes = useCallback(async () => {
    setTypesFailed(false);
    try {
      const r = await adminFetch('/admin/projects/types');
      const d = await r.json();
      if (!r.ok || !d.types) throw new Error('no types');
      setTypesRegistry(d.types);
      setWdoAutoLookup(Boolean(d.wdoAutoLookup));
    } catch {
      setTypesFailed(true);
    }
  }, []);
  useEffect(() => { loadTypes(); }, [loadTypes]);

  useEffect(() => {
    if (!customerId) {
      setSelectedCustomer(null);
      return;
    }
    if (selectedCustomer?.id === customerId) return;
    let cancelled = false;
    adminFetch(`/admin/customers/${customerId}/estimates-summary`)
      .then(r => r.json())
      .then(d => {
        if (!cancelled && d.customer) setSelectedCustomer(d.customer);
      })
      .catch(() => { /* non-blocking: search result may already have enough */ });
    return () => { cancelled = true; };
  }, [customerId, selectedCustomer?.id]);

  // Debounced Service Library search for the report title. This mirrors the
  // appointment booking service picker so report names can match real services.
  useEffect(() => {
    let active = true;
    const q = cleanSearchInput(serviceSearch);
    if (q.length < 2) { setServiceResults([]); setServiceLoading(false); setServiceSearchError(false); return undefined; }
    setServiceLoading(true);
    setServiceSearchError(false);
    const t = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        params.set('search', q);
        params.set('is_active', 'true');
        params.set('limit', '10');
        const r = await adminFetch(`/admin/projects/service-search?${params}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        if (!active) return;
        const list = (d.services || []).slice(0, 10);
        setServiceResults(list);
      } catch {
        if (active) { setServiceResults([]); setServiceSearchError(true); }
      } finally {
        if (active) setServiceLoading(false);
      }
    }, 200);
    return () => { active = false; clearTimeout(t); };
  }, [serviceSearch]);

  // The fields wait for a saved report: the fills below only ever write blanks, and must not run ahead of it.
  const typeCfg = savedReport.status === 'ready' && typesRegistry && projectType ? typesRegistry[projectType] : null;
  const addressFieldKey = getProjectAddressFieldKey(typeCfg?.findingsFields);
  const typeFieldKeys = useMemo(
    () => new Set((typeCfg?.findingsFields || []).map((f) => f.key)),
    [typeCfg],
  );
  const hasApplicatorFields = typeFieldKeys.has('applicator_name') && typeFieldKeys.has('applicator_fdacs_id');
  // Picker options carry the technician id as the value so two techs who
  // share a display name stay distinct picks (the label gets the license #
  // appended only in that duplicate case, so the human can tell them apart).
  const applicatorOptions = useMemo(() => {
    const nameCounts = new Map();
    applicators.forEach((a) => nameCounts.set(a.name, (nameCounts.get(a.name) || 0) + 1));
    return applicators.map((a) => ({
      value: a.id,
      label: nameCounts.get(a.name) > 1 ? `${a.name} (${a.fdacsId || 'no license # on file'})` : a.name,
    }));
  }, [applicators]);
  // The stored findings are the printed name + FDACS ID pair, so the select's
  // current value is recovered by matching that pair back to a technician.
  // Drafts saved before the printed-name column carry the tech's old display
  // name — legacyName keeps them matched (an unmatched pair — restored
  // free-text draft or hand-edited ID — falls back to showing the raw name).
  const selectedApplicator = useMemo(() => {
    const storedName = String(findings.applicator_name || '').trim();
    const storedId = String(findings.applicator_fdacs_id || '').trim();
    return applicators.find((a) => (
      (a.name === storedName || (a.legacyName && a.legacyName === storedName))
      && String(a.fdacsId || '') === storedId
    )) || null;
  }, [applicators, findings.applicator_name, findings.applicator_fdacs_id]);
  // Upgrade a stored legacy display name to the printed name once the list
  // loads, so a draft saved as "Adam" re-sends as "Adam Benetti" instead of
  // silently keeping the casual name on a compliance certificate.
  useEffect(() => {
    if (!applicators.length) return;
    setFindings(prev => {
      const storedName = String(prev.applicator_name || '').trim();
      if (!storedName) return prev;
      const match = applicators.find((a) => (
        a.legacyName && a.legacyName === storedName && a.name !== storedName
        && String(a.fdacsId || '') === String(prev.applicator_fdacs_id || '').trim()
      ));
      if (!match) return prev;
      return { ...prev, applicator_name: match.name };
    });
  }, [applicators]);
  const hasChemistryFields = typeFieldKeys.has('product_name')
    && typeFieldKeys.has('concentration_pct')
    && typeFieldKeys.has('gallons_applied');
  // Pure function of the treatment inputs — recomputed on every keystroke so
  // the sync effect below and the inline hints always agree.
  const chemAuto = useMemo(() => (
    hasChemistryFields
      ? computePretreatChemistry({
        productName: findings.product_name,
        squareFootage: findings.square_footage,
        linearFeet: findings.linear_feet,
        foundationType: findings.foundation_type, trenchDepthFt: findings.trench_depth_ft,
        concentrationPct: findings.concentration_pct,
      })
      : null
  ), [hasChemistryFields, findings.product_name, findings.square_footage, findings.linear_feet, findings.foundation_type, findings.trench_depth_ft,
    findings.concentration_pct]);
  // appointmentManaged types complete through the standard appointment flow
  // now — they're not creatable as projects (server 422s them too).
  // linkedCreationOnly types (WDO, pre-treat cert — owner ruling 2026-07-13)
  // create only from their scheduled visit, so the AD-HOC picker hides them
  // — but a visit-linked open (defaultScheduledServiceId set) IS the allowed
  // door, and a legacy visit's profile may resolve no pointer to build an
  // explicit allowedProjectTypes from (Codex r3): keep the compliance types
  // selectable whenever a linked visit is present; the server still rejects
  // a mismatched visit (project_type_link_mismatch). An explicit
  // allowedProjectTypes prop (the special-project dispatch path) still wins.
  const linkedVisitContext = !!defaultScheduledServiceId;
  const visibleTypes = typesRegistry
    ? Object.entries(typesRegistry).filter(([key, cfg]) => (
      allowedProjectTypes
        ? allowedProjectTypes.includes(key)
        : !cfg?.appointmentManaged && (!cfg?.linkedCreationOnly || linkedVisitContext)
    ))
    : [];
  // One type on offer: there is nothing to pick.
  const onlyType = visibleTypes.length === 1 ? visibleTypes[0][0] : '';
  useEffect(() => {
    if (onlyType && !projectType) setProjectType(onlyType);
  }, [onlyType, projectType]);

  useEffect(() => {
    if (!typeCfg?.findingsFields || !hasCatalogBackedProjectFields(typeCfg.findingsFields) || productCatalog.length) return;
    adminFetch('/admin/dispatch/products/catalog?fields=form')
      .then(r => r.json())
      .then(d => setProductCatalog(d.products || []))
      .catch(() => { /* product search can still accept free text */ });
  }, [typeCfg, productCatalog.length]);

  useEffect(() => {
    const linkedCustomerIsActive = projectType === PRE_TREATMENT_CERTIFICATE_TYPE
      && defaultScheduledServiceId
      && defaultCustomerId
      && String(customerId) === String(defaultCustomerId);
    if (linkedCustomerIsActive) return;
    const applied = scheduledApplicationAutoFillRef.current;
    if (!applied) return;
    scheduledApplicationAutoFillRef.current = null;
    setFindings((previous) => {
      const next = { ...previous };
      Object.entries(applied.primary || {}).forEach(([key, value]) => {
        if (next[key] === value) delete next[key];
      });
      if (applied.squareFootage && next.square_footage === applied.squareFootage) {
        delete next.square_footage;
      }
      const currentAdditional = Array.isArray(next.additional_applications)
        ? next.additional_applications
        : [];
      if (JSON.stringify(currentAdditional) === JSON.stringify(applied.additional)) {
        delete next.additional_applications;
      } else if (currentAdditional.length) {
        next.additional_applications = currentAdditional.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const { _scheduled_service_label: _scheduleLabel, ...fieldValues } = row;
          return fieldValues;
        });
      }
      return next;
    });
  }, [projectType, customerId, defaultCustomerId, defaultScheduledServiceId]);

  useEffect(() => {
    if (projectType !== PRE_TREATMENT_CERTIFICATE_TYPE
      || !defaultScheduledServiceId
      || !defaultCustomerId
      || String(customerId) !== String(defaultCustomerId)
      || showDraftPrompt) return undefined;
    // A saved field draft owns these values. Wait for Restore/Discard rather
    // than racing a schedule prefill into the same application fields.
    try {
      if (localStorage.getItem(draftKey)) return undefined;
    } catch { /* localStorage unavailable — continue with server prefill */ }

    let cancelled = false;
    adminFetch(`/admin/projects/scheduled-service/${defaultScheduledServiceId}/application-prefill`)
      .then((response) => response.json().then((body) => ({ response, body })))
      .then(({ response, body }) => {
        if (cancelled || !response.ok) return;
        const applications = Array.isArray(body.applications)
          ? body.applications.map(normalizeScheduledPretreatApplication)
          : [];
        const prefillSqft = Number(body.squareFootage) > 0 ? String(Math.round(Number(body.squareFootage))) : '';
        if (!applications.length && !prefillSqft) return;
        setFindings((previous) => {
          const next = { ...previous };
          const auto = scheduledApplicationAutoFillRef.current || { primary: {}, additional: [] };
          let changed = false;
          if (applications.length && !hasPretreatApplicationContent(previous)) {
            const [primary, ...additional] = applications;
            const primaryFields = Object.fromEntries(
              PRETREAT_APPLICATION_KEYS
                .filter((key) => primary[key] !== undefined)
                .map((key) => [key, primary[key]]),
            );
            Object.assign(next, primaryFields, { additional_applications: additional });
            auto.primary = primaryFields;
            auto.additional = additional;
            changed = true;
          }
          if (prefillSqft && !hasMeaningfulValue(previous.square_footage)) {
            next.square_footage = prefillSqft;
            auto.squareFootage = prefillSqft;
            // The estimate that gave the size says which warranty was sold.
            next.warranty_type = previous.warranty_type || body.warrantyType || '';
            changed = true;
          }
          if (!changed) return previous;
          scheduledApplicationAutoFillRef.current = auto;
          return next;
        });
      })
      .catch(() => { /* optional convenience — manual fields remain available */ });
    return () => { cancelled = true; };
  }, [projectType, customerId, defaultCustomerId, defaultScheduledServiceId, showDraftPrompt, draftKey]);

  useEffect(() => {
    if (!typeCfg?.findingsFields?.length) return;
    setFindings(prev => {
      const next = { ...prev };
      let changed = false;
      typeCfg.findingsFields.forEach((field) => {
        if (!hasMeaningfulValue(field.defaultValue) || hasMeaningfulValue(next[field.key])) return;
        next[field.key] = field.defaultValue;
        changed = true;
      });
      return changed ? next : prev;
    });
  }, [typeCfg]);

  useEffect(() => {
    const defaultTitle = hasMeaningfulValue(typeCfg?.defaultTitle) ? typeCfg.defaultTitle : '';
    setTitle(prev => {
      if (defaultTitle) {
        if (!hasMeaningfulValue(prev) || prev === autoTitleRef.current) {
          autoTitleRef.current = defaultTitle;
          return defaultTitle;
        }
        return prev;
      }
      if (autoTitleRef.current && prev === autoTitleRef.current) {
        autoTitleRef.current = '';
        return '';
      }
      autoTitleRef.current = '';
      return prev;
    });
  }, [typeCfg?.defaultTitle]);

  useEffect(() => {
    if (projectType !== 'wdo_inspection') return;
    if (!selectedCustomer) return;
    // Seamlessly fill address + requested-by + report-sent-to from the picked
    // customer, without clobbering anything the tech already typed. Record
    // only what the apply actually changed (recordAppliedAutoFill) so a
    // preserved hand-typed value is never tagged auto-filled. The updater
    // stays idempotent, so a StrictMode double invocation is harmless.
    setFindings(prev => {
      const next = applyCustomerToWdoFindings(prev, selectedCustomer);
      wdoAutoFillRef.current = recordAppliedAutoFill(prev, next, selectedCustomer);
      return next;
    });
  }, [projectType, selectedCustomer]);

  // Seed the WDO inspection fee from the linked visit's quoted price.
  // Blank-only, like the customer autofill above: a hand-typed fee or a
  // restored draft always wins, and (per the #2717 rule) an autofill effect
  // never arms the draft writer.
  useEffect(() => {
    if (projectType !== 'wdo_inspection') return;
    // '' means "no price known" — seed nothing. A numeric 0 is different: an
    // explicitly $0-booked visit seeds "0", which the server reads as
    // no-charge (send-with-invoice refuses to bill it; the report sends by
    // itself) instead of falling through to the $250 blank-fee default.
    if (defaultInspectionFee === '' || defaultInspectionFee == null) return;
    const fee = Number(defaultInspectionFee);
    if (!Number.isFinite(fee) || fee < 0) return;
    const feeStr = Number.isInteger(fee) ? String(fee) : fee.toFixed(2);
    setFindings(prev => (hasMeaningfulValue(prev.inspection_fee) ? prev : { ...prev, inspection_fee: feeStr }));
  }, [projectType, defaultInspectionFee]);

  // Prefill the address field from the selected customer for every OTHER project
  // type that has one (the pre-treatment certificate's `treatment_address`, and
  // any future `type: 'address'` field). WDO keeps its dedicated multi-field
  // effect above. Blank-fills, re-syncs when the customer changes, and clears on
  // un-pick — but only ever touches the value it auto-filled, so an address the
  // tech typed or picked from the autocomplete is preserved.
  useEffect(() => {
    if (projectType === 'wdo_inspection' || !addressFieldKey) return;
    const address = formatCustomerAddress(selectedCustomer);
    setFindings(prev => {
      const current = prev[addressFieldKey] || '';
      const auto = projectAddressAutoFillRef.current;
      // A field already holding the selected customer's address counts as
      // auto-filled even if the ref was reset (e.g. a restored draft, whose
      // findings repopulate but leave the ref empty) — so re-adopt it and keep
      // it in sync on a later customer switch. A hand-entered pre-construction
      // lot address that DIFFERS from the customer's is left tech-owned.
      const isAutoFilled = (auto.key === addressFieldKey && addressesMatch(current, auto.value))
        || addressesMatch(current, address);
      if (hasMeaningfulValue(current) && !isAutoFilled) return prev;
      if (!address) {
        // Customer un-picked: drop only what we auto-filled.
        if (!isAutoFilled) return prev;
        projectAddressAutoFillRef.current = { key: null, value: '' };
        return { ...prev, [addressFieldKey]: '' };
      }
      // Re-establish the marker whenever the field matches the customer (covers
      // the restored-draft case, where the saved value may be punctuated
      // differently) so a subsequent switch re-syncs or clears it. Leave a
      // loosely-matching value in place — no need to rewrite just punctuation.
      projectAddressAutoFillRef.current = { key: addressFieldKey, value: address };
      if (addressesMatch(current, address)) return prev;
      return { ...prev, [addressFieldKey]: address };
    });
  }, [projectType, selectedCustomer, addressFieldKey]);

  // Load the licensed-applicator list once a type with applicator fields is
  // picked. The tech timetracking endpoints sanitize license numbers away,
  // so the certificate form has its own projects-scoped source.
  useEffect(() => {
    if (!(hasApplicatorFields || projectType === WDO_PROJECT_TYPE) || applicators.length) return;
    adminFetch('/admin/projects/applicators')
      .then((r) => r.json())
      .then((d) => {
        setApplicators(Array.isArray(d.applicators) ? d.applicators : []);
        setDefaultApplicatorTechId(d.defaultTechnicianId || null);
        setSigner(signerFrom(d));
      })
      .catch(() => { /* applicator fields still accept free text */ });
  }, [hasApplicatorFields, projectType, applicators.length]);

  // Default the applicator to the logged-in tech (the server sends
  // defaultTechnicianId only for a tech's own session, not admins). Fills
  // only while BOTH fields are untouched, so a restored draft or a picked
  // applicator is never overridden.
  useEffect(() => {
    if (!hasApplicatorFields || !applicators.length || !defaultApplicatorTechId) return;
    const me = applicators.find((a) => a.id === defaultApplicatorTechId);
    if (!me) return;
    setFindings(prev => {
      if (hasMeaningfulValue(prev.applicator_name) || hasMeaningfulValue(prev.applicator_fdacs_id)) return prev;
      return {
        ...prev,
        applicator_name: me.name,
        ...(me.fdacsId ? { applicator_fdacs_id: me.fdacsId } : {}),
      };
    });
  }, [hasApplicatorFields, applicators, defaultApplicatorTechId]);

  // Keep concentration_pct / gallons_applied in sync with the label-rate
  // calculation. Ownership rule: a field is written only while blank, still
  // holding our last auto-value, or already equal to the new computation (a
  // restored draft re-adopts) — a hand-typed labeled rate survives. Two
  // exceptions on product change: a KNOWN bait/wood product force-clears
  // both fields even over a hand-typed value (no finished-solution chemistry
  // exists, so anything here would print wrong on the certificate), while an
  // unrecognized product name only reclaims values the form itself wrote (a
  // free-text product's hand-entered chemistry is the tech's to keep).
  useEffect(() => {
    if (!chemAuto) return;
    setFindings(prev => {
      const auto = chemAutoFillRef.current;
      const next = { ...prev };
      let changed = false;
      const ownsField = (key, newValue) => {
        const current = String(prev[key] || '').trim();
        return current === ''
          || current === String(auto[key] ?? '')
          || (newValue != null && current === String(newValue));
      };
      const writeField = (key, value, { force = false } = {}) => {
        if (!force && !ownsField(key, value)) return;
        auto[key] = value || null;
        if (String(prev[key] || '') !== value) {
          next[key] = value;
          changed = true;
        }
      };
      if (chemAuto.status === 'ok') {
        writeField('concentration_pct', chemAuto.concentrationPct);
        writeField('gallons_applied', chemAuto.gallonsText || '');
      } else if (chemAuto.status === 'not_applicable') {
        writeField('concentration_pct', '', { force: true });
        writeField('gallons_applied', '', { force: true });
      } else {
        writeField('concentration_pct', '');
        writeField('gallons_applied', '');
      }
      return changed ? next : prev;
    });
    // The two output fields are deliberately in the deps: clearing an
    // auto-filled value re-runs the effect, which owns the now-blank field
    // and refills it (the effect converges — a re-run after its own write
    // changes nothing).
  }, [chemAuto, findings.concentration_pct, findings.gallons_applied]);

  // Picks fire no input event, so they mark the draft as the user's themselves.
  function pickType(type) {
    userDirtyRef.current = true;
    setProjectType(type);
    setFindings({});
    setRecommendations('');
  }

  // The WDO fields fill from the [projectType, selectedCustomer] effect only: filling them here too would
  // leave that effect nothing to record, and "Change" could not clear them again.
  function pickCustomer(customer) {
    userDirtyRef.current = true;
    setCustomerId(customer.id);
    setSelectedCustomer(customer);
    setCustomerLabel([formatCustomerName(customer), formatPhone(customer.phone)].filter(Boolean).join(' · ') || customer.id);
    prefillFromScheduledService(customer.id);
  }

  function pickService(service) {
    userDirtyRef.current = true;
    setTitle(service.name || '');
    setServiceSearch('');
    setServiceResults([]);
  }

  function changeCustomer() {
    setCustomerId('');
    setCustomerLabel('');
    setCustomerQuery('');
    setSelectedCustomer(null);
    prefillCustomerRef.current = null;
    clearWdoFindingsFromCustomer();
  }

  // Fills a blank construction and says if it did. Both fills clear a signature: it covers the answers it was given for.
  function fillFromProperty({ propertyProfile, suggestedFindings }) {
    if (propertyProfile) setWdoPropertyProfile(propertyProfile);
    const found = !hasMeaningfulValue(findings.structure_type) && suggestedFindings?.structure_type;
    if (!found) return false;
    signaturePadRef.current?.clear();
    applyWdoSuggestions({ structure_type: found });
    return true;
  }

  // A past treatment on record turns "previous treatment" to Yes, unless the licensee already answered it.
  function fillFromHistory(history) {
    setWdoHistory(history);
    if (treatmentAnsweredRef.current || applyRecordedTreatment(findings, history) === findings) return;
    signaturePadRef.current?.clear();
    setFindings((prev) => applyRecordedTreatment(prev, history));
  }

  function handleFindingChange(key, value) {
    // Every field control routes here — including chips, steppers, and
    // selects, which don't bubble an input event to the container
    // listener (Codex r13 P2).
    userDirtyRef.current = true;
    if (key === 'previous_treatment_evidence') treatmentAnsweredRef.current = true;
    const following = isCertificate && certificate.following(key, value);
    setFindings(prev => ({ ...prev, [key]: value, ...following }));
  }

  function handleApplicatorChange(value) {
    userDirtyRef.current = true;
    // Option values are technician ids. No match means the injected
    // current-value option (a restored draft's free-text name) — keep it as
    // the name and leave the ID alone.
    const match = applicators.find((a) => String(a.id) === String(value));
    setFindings(prev => ({
      ...prev,
      applicator_name: match ? match.name : value,
      // The FDACS ID prints beside the name on the certificate — re-bind it
      // on every pick (blank when none is on file) so a previous applicator's
      // number can never carry over to the new name.
      ...(match ? { applicator_fdacs_id: match.fdacsId || '' } : {}),
    }));
  }

  // The name itself already came in through handleFindingChange.
  function handleProductSelect(change) {
    userDirtyRef.current = true;
    setFindings(prev => ({ ...prev, ...productFacts(typeCfg?.findingsFields, prev, change) }));
  }

  // Called when the tech un-picks the customer ("Change"): drop the WDO fields
  // that still hold the previous customer's auto-filled values, keeping
  // anything hand-typed that differs, so re-selecting blank-fills from the new
  // customer instead of keeping the old property's address/contacts.
  function clearWdoFindingsFromCustomer() {
    const lastApplied = wdoAutoFillRef.current;
    wdoAutoFillRef.current = null;
    // The intelligence bar remounts on customer change, hiding its
    // selected-photo chip — but a queued prior-treatment evidence photo
    // (category 'previous_treatment') would still upload on save. It shows
    // the PREVIOUS customer's property; never carry it to the next one.
    setPhotoQueue(prev => prev.filter(p => p.category !== 'previous_treatment'));
    // Same reasoning for the field-level photo extraction: invalidate any
    // in-flight request and clear its status line.
    treatmentExtractSeqRef.current += 1;
    setTreatmentExtract({ status: 'idle', message: '' });
    // And unwind what a COMPLETED extraction wrote: the Section-3 values came
    // from the previous customer's photo, so any field still holding exactly
    // what the extraction left is restored to its pre-extraction value —
    // another property's sticker details must never file on the next
    // customer's FDACS report. A field the tech edited since stays theirs.
    const extractApplied = treatmentExtractAppliedRef.current;
    treatmentExtractAppliedRef.current = null;
    if (extractApplied) {
      setFindings(prev => {
        const next = { ...prev };
        if (extractApplied.notes && (prev.previous_treatment_notes || '') === extractApplied.notes.after) {
          next.previous_treatment_notes = extractApplied.notes.before;
        }
        if (extractApplied.evidence && (prev.previous_treatment_evidence || '') === extractApplied.evidence.after) {
          next.previous_treatment_evidence = extractApplied.evidence.before;
        }
        return next;
      });
    }
    if (!lastApplied) return;
    setFindings(prev => {
      const next = { ...prev };
      for (const [key, value] of Object.entries(lastApplied)) {
        if (!hasMeaningfulValue(value)) continue;
        if (next[key] === value) { next[key] = ''; continue; }
        // A composite the tech APPENDED to (customer contact + a typed realtor
        // email) no longer exact-matches, but the previous customer's
        // name/phone/email is still embedded in the text — strip the applied
        // substring and keep the tech's additions. Another person's contact
        // line must never carry onto the next customer's FDACS report.
        const current = String(next[key] ?? '');
        if (typeof value === 'string' && current.includes(value)) {
          next[key] = current
            .replace(value, '')
            .replace(/^[\s;,·]+|[\s;,·]+$/g, '')
            .replace(/\s{2,}/g, ' ');
        }
      }
      return next;
    });
  }

  function applyWdoSuggestions(suggestions, options = {}) {
    userDirtyRef.current = true;
    setFindings(prev => mergeSuggestionsIntoFindings(prev, suggestions, options.overwrite));
  }

  function applyWdoProfile(profile) {
    userDirtyRef.current = true;
    setFindings(prev => applyProfileToWdoFindings(prev, profile, { overwrite: true }));
  }

  function applyWdoHistory(history) {
    userDirtyRef.current = true;
    setFindings(prev => applyHistoryToWdoFindings(prev, history, { overwrite: true }));
  }

  // When a tech looks up and picks a client, pull their most recent scheduled
  // service and pre-fill the report's service title + date so they don't
  // re-type what's already on the schedule. Title only fills when still blank
  // (don't clobber something the tech typed); the date follows the matched
  // visit since the form otherwise defaults to today.
  async function prefillFromScheduledService(custId) {
    if (!custId) return;
    prefillCustomerRef.current = custId;
    try {
      const r = await adminFetch(`/admin/customers/${custId}/latest-scheduled-service`);
      const d = await r.json();
      // Ignore a stale response: if the tech has since picked a different
      // client, don't overwrite the now-active client's title/date.
      if (prefillCustomerRef.current !== custId) return;
      const svc = d?.service;
      if (!svc) return;
      if (svc.serviceType) setTitle(prev => (prev && prev.trim()) ? prev : svc.serviceType);
      const svcDate = dateInputValueFrom(svc.scheduledDate);
      if (svcDate) setProjectDate(svcDate);
    } catch { /* non-blocking: tech can still fill these in manually */ }
  }

  function queuePhoto(file, category) {
    const next = [
      ...photoQueueRef.current,
      { file, category, caption: '', id: `q_${Date.now()}_${photoQueueRef.current.length}` },
    ];
    // A native picker that opened before Save can resolve while uploads are
    // running. Mirror additions immediately so the in-flight save can leave
    // that new File queued for a second pass instead of clearing it.
    photoQueueRef.current = next;
    setPhotoQueue(next);
  }

  function holdSaveForQueuedPhotos() {
    const count = photoQueueRef.current.length;
    if (!count) return false;
    setError(`${count} photo${count === 1 ? ' was' : 's were'} added while this draft was saving. Save again to upload ${count === 1 ? 'it' : 'them'}.`);
    return true;
  }

  // "Extract from photo" on the Previous Treatment observations field: send
  // the photo to AI transcription and write the result into the Section-3
  // fields. The photo also joins the upload queue as prior-treatment evidence
  // (same category the intelligence bar uses), so it attaches to the report
  // on save regardless of how the extraction goes.
  // Stale-response check shared by the success and error paths below. A
  // superseded request (newer extraction owns the state) just drops out; a
  // context switch (customer, project type, or property address changed
  // mid-flight) additionally clears the pending state — leaving it at
  // 'working' would wedge the Save gate shut on the new context — and drops
  // the request's own queued evidence photo: the first-customer-selection
  // and address-edit paths have no queue purge of their own (unlike the
  // Change / type-switch paths), so a stale sticker photo would otherwise
  // upload onto the new context's report (Codex P1/P2s on #2748).
  function treatmentExtractWentStale(seq, started) {
    // An empty starting address ADOPTING a value (the async customer record
    // finishing its load) is not a property switch — only a change away
    // from a known address invalidates.
    const addressChanged = started.address !== '' && wdoAddressRef.current !== started.address;
    const contextChanged = customerIdRef.current !== started.customer
      || projectTypeRef.current !== started.type
      || addressChanged;
    if (contextChanged) {
      // The photo cleanup must run even for a SUPERSEDED request — checking
      // seq first let a request that was both superseded and context-stale
      // (extract → edit address → extract again) leave its photo queued for
      // the new property's report (Codex r7 P1). Only the LATEST request
      // owns the pending state, though: resetting it here while a newer
      // extraction is mid-flight would un-wedge its Save gate early.
      setPhotoQueue(prev => prev.filter(p => p.id !== started.photoId));
      if (treatmentExtractSeqRef.current === seq) setTreatmentExtract({ status: 'idle', message: '' });
      return true;
    }
    return treatmentExtractSeqRef.current !== seq;
  }

  async function handleTreatmentPhotoExtract(file) {
    if (!file || saving) return;
    const seq = ++treatmentExtractSeqRef.current;
    const started = {
      customer: customerIdRef.current,
      type: projectTypeRef.current,
      address: wdoAddressRef.current,
      photoId: `q_extract_${Date.now()}_${seq}`,
    };
    // Queued with a known id (not via queuePhoto) so the stale guard can
    // remove exactly this photo if the context changes mid-request.
    setPhotoQueue(prev => [...prev, { file, category: 'previous_treatment', caption: '', id: started.photoId }]);
    setTreatmentExtract({ status: 'working', message: '' });
    try {
      const fd = new FormData();
      if (customerId) fd.append('customer_id', customerId);
      if (createdProject?.id) fd.append('project_id', createdProject.id);
      if (defaultScheduledServiceId) fd.append('scheduled_service_id', defaultScheduledServiceId);
      if (started.address) fd.append('property_address', started.address);
      fd.append('previous_treatment_photo', file);
      const res = await adminFetch('/admin/projects/wdo-treatment-photo', { method: 'POST', body: fd, headers: {} });
      const data = await res.json();
      if (treatmentExtractWentStale(seq, started)) return;
      if (!res.ok) throw new Error(data?.error || 'Photo extraction failed');
      const suggested = data?.suggestedFindings || {};
      const notes = String(suggested.previous_treatment_notes || '').trim();
      const evidence = String(suggested.previous_treatment_evidence || '').trim();
      if (!notes && !evidence) {
        setTreatmentExtract({ status: 'done', message: 'No treatment details could be read from that photo. Verify on site.' });
        return;
      }
      // The tech explicitly asked to read THIS photo, so a readable sticker
      // may upgrade an earlier "No" to "Yes" — filing "No" beside observations
      // describing prior treatment is the inconsistency to prevent. The
      // reverse never overwrites: one photo of a clean area can't prove
      // property-wide absence, so "No" only fills a blank select.
      const evidenceUpgraded = evidence === 'Yes'
        && hasMeaningfulValue(findings.previous_treatment_evidence)
        && findings.previous_treatment_evidence !== 'Yes';
      userDirtyRef.current = true;
      setFindings(prev => {
        const next = { ...prev };
        // Record before/after per written field so the customer-switch path
        // can restore them. `before` is kept from the FIRST extraction since
        // the record was last cleared — a second extraction stacks on the
        // first, and a restore must unwind both. (Idempotent under a
        // StrictMode double-invoke: the second run sees the same prev and an
        // already-populated record.)
        const record = treatmentExtractAppliedRef.current || {};
        if (notes) {
          // Append below anything the tech already wrote — never clobber it.
          const existing = String(prev.previous_treatment_notes || '').trim();
          const applied = existing ? `${existing}\n${notes}` : notes;
          record.notes = { before: record.notes ? record.notes.before : (prev.previous_treatment_notes || ''), after: applied };
          next.previous_treatment_notes = applied;
        }
        if (evidence === 'Yes' || (evidence && !hasMeaningfulValue(prev.previous_treatment_evidence))) {
          record.evidence = { before: record.evidence ? record.evidence.before : (prev.previous_treatment_evidence || ''), after: evidence };
          next.previous_treatment_evidence = evidence;
        }
        treatmentExtractAppliedRef.current = record;
        return next;
      });
      // The same photo is included in the statutory addendum. Carry the
      // reviewed extraction into its caption so the PDF does not show a bare
      // "Photo N -" line or force the tech to type the same details twice.
      if (notes) {
        const generatedCaption = `Previous treatment evidence: ${notes}`.slice(0, PHOTO_CAPTION_MAX);
        setPhotoQueue(prev => prev.map(item => (
          item.id === started.photoId
            ? {
              ...item,
              caption: !item.caption || item.caption === item.generatedCaption
                ? generatedCaption
                : item.caption,
              generatedCaption,
            }
            : item
        )));
      }
      // Pass the AI's own caveats through (e.g. a smudged handwritten year)
      // so the tech sees WHICH detail needs confirming, not just a generic
      // verify reminder.
      const reviewNotes = Array.isArray(data?.reviewNotes) ? data.reviewNotes.filter(Boolean) : [];
      setTreatmentExtract({
        status: 'done',
        message: [
          evidenceUpgraded ? 'Evidence of previous treatment changed to "Yes" based on the photo.' : '',
          'Extracted from photo. Verify before filing.',
          ...reviewNotes,
        ].filter(Boolean).join(' '),
      });
    } catch (e) {
      if (treatmentExtractWentStale(seq, started)) return;
      setTreatmentExtract({ status: 'error', message: e.message || 'Photo extraction failed' });
    }
  }

  // Why the report cannot be saved yet, or ''.
  function saveProblem() {
    if (dictationPending) return 'Finish dictating first. The words are still being typed in.';
    if (!projectType) return 'Pick a project type';
    if (!customerId) return 'Pick a customer';
    // Saving mid-extraction would persist the pre-extraction findings and
    // close the modal, silently discarding the AI-read treatment details
    // (Codex P2 on #2748) — the save is a moment behind the photo anyway.
    if (treatmentExtract.status === 'working') {
      return 'Photo extraction is still running. It fills the Previous Treatment fields when it finishes.';
    }
    if (projectType === WDO_PROJECT_TYPE) {
      const contradiction = wdoSectionTwoContradictionClient(findings);
      if (contradiction) return contradiction;
    }
    return '';
  }

  // Photos that did not upload stay queued, and the error line says why.
  async function uploadQueue(projectId) {
    if (!photoQueue.length) return true;
    const failed = await uploadPhotos(projectId, photoQueue, setUploadProgress);
    const uploaded = new Set(photoQueue.map((item) => item.id));
    failed.forEach(({ id }) => uploaded.delete(id));
    // Read from the ref: a photo picked during the upload is in the queue too.
    const remainingQueue = photoQueueRef.current.filter((item) => !uploaded.has(item.id));
    photoQueueRef.current = remainingQueue;
    setPhotoQueue(remainingQueue);
    if (!failed.length) return true;
    setError(`Project draft was saved, but some photos did not upload. Save again to upload them. ${failed.map(({ reason }) => reason).join('; ')}`);
    return false;
  }

  // Saves the fields and uploads the waiting photos. The saved report, or null when photos are still
  // waiting; a failed save throws.
  async function persistReport() {
    const fieldsSent = fieldsSnapshot();
    const project = await saveReportFields(createdProject, {
      project_date: projectDate || null, title: title || null, findings, recommendations: recommendations || null,
    }, {
      customer_id: customerId, project_type: projectType,
      scheduled_service_id: (customerId === defaultCustomerId && defaultScheduledServiceId) || null,
      ...(wdoPropertyProfile && { property_profile: wdoPropertyProfile }),
      ...(wdoHistory && { wdo_history: wdoHistory }),
    });
    setCreatedProject(project);
    // The report now lives on the server. Drop the local draft so a later restore can't POST a duplicate, and
    // null its flush ref too: a parent that unmounts this form from onCreated would write the draft back.
    draftFlushRef.current = null;
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    setSavedFields(fieldsSent);
    // A picker opened before Save can add a photo during any of these requests.
    return await uploadQueue(project.id) && !holdSaveForQueuedPhotos() ? project : null;
  }

  // The billing choices and saved signature for a report that was just saved, or null when the
  // office's billing did not load: without it a paid visit would be offered a second invoice.
  async function loadSendStep(project) {
    const payload = await adminFetch(`/admin/projects/${project.id}`)
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    if (allowInvoiceCompletion && (!payload || payload.closeoutPreview === null)) {
      setError('Saved, but the billing for this visit did not load. Tap send again to continue.');
      return null;
    }
    const billing = payload?.closeoutPreview?.billing;
    const isWdo = projectType === WDO_PROJECT_TYPE;
    return {
      project,
      requiresSignature: isWdo,
      signature: null,
      billingReason: billing?.reason || null,
      invoiceStatus: billing?.invoiceStatus || null,
      noCharge: isWdo && wdoFeeIsExplicitZero(findings.inspection_fee),
      // "Invoice now, report after payment" (GATE_WDO_REPORT_HOLD) reads the detail's
      // report_payment_hold_available, the key the Reports page drawer reads (WDO only, server side).
      projectDetail: payload?.project || null,
    };
  }

  async function runSave(work) {
    const problem = saveProblem();
    if (problem) return setError(problem);
    setSaving(true);
    setError(null);
    try {
      return await work();
    } catch (e) {
      return setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  const handleSave = () => runSave(async () => {
    const project = await persistReport();
    if (!project) return;
    onCreated?.(project, savedOutcome);
    onClose?.();
  });

  // One tap signs, saves and sends. The ink is read first, so nothing is saved under a missing signature.
  const handleSignAndSend = () => runSave(async () => {
    const isWdo = projectType === WDO_PROJECT_TYPE;
    const issue = isWdo ? wdoSectionTwoIssueClient(findings) : certificateIssue(findings);
    if (issue) throw new Error(issue);
    const ink = isWdo ? signaturePadRef.current.read() : null;
    const project = (!isWdo || await sendsWithBlanks(findings, confirm)) && await persistReport();
    const step = project && await loadSendStep(project);
    // The billing request is another moment a native photo picker can finish in.
    if (!step || holdSaveForQueuedPhotos()) return;
    if (ink) step.signature = await saveWdoSignature(project.id, ink);
    sendNowRef.current = true;
    setSignStep(step);
  });

  // One way to send: the tap on "send" already asked for it. Several: the footer shows them.
  useEffect(() => {
    // A photo picked while the signature was saving is not in the signed report: upload it and sign again.
    if (signStep && photoQueue.length && !completionBusy && canEditSignStep(signStep)) return editReport();
    if (!signStep || !sendNowRef.current) return;
    // A ref, cleared before anything starts: a second render must never start a second send.
    sendNowRef.current = false;
    const offered = signStepActions(signStep, { officeCompletes: allowInvoiceCompletion, reportOnly: reportOnlyCompletion, savedCardLabel });
    // Saved cards still loading: a card may be one more way, so the choice is shown instead of starting an invoice.
    const allKnown = offered[0]?.[0] === 'report' || Array.isArray(customerCards);
    if (offered.length === 1 && allKnown) sendActions[offered[0][0]]();
  });

  // Open the filled FDACS-13645 PDF before signing so the inspector can verify
  // every section, continuation page, and photo addendum they are attesting to.
  // The server fills the form from the saved report, so the preview saves first.
  const previewFdacsPdf = () => runSave(async () => {
    const win = window.open('', '_blank');
    try {
      const project = await persistReport();
      if (!project) { win?.close(); return; }
      const url = await fdacsFormUrl(project.id);
      if (win) win.location = url;
      else window.open(url, '_blank', 'noopener');
    } catch (e) {
      win?.close();
      throw e;
    }
  });

  // A signature covers what was on the form when it was given, so an edit needs a new one.
  function editReport() {
    if (completionBusy) return;
    setError(null);
    signaturePadRef.current?.clear();
    setSignStep(null);
    holdSaveForQueuedPhotos();
  }

  async function readProjectAction(response, fallbackMessage) {
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.error || fallbackMessage);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  // Takes every send button off the sign step: the office checks the report first.
  function stopSending() {
    setSignStep(prev => (prev ? { ...prev, heldSendStopped: true } : prev));
  }

  // One POST that emails and texts the customer. An unknown outcome, or a report that already
  // went out, leaves no button on screen that would send again.
  async function sendToCustomer(post, fallbackMessage) {
    let answer;
    try {
      answer = await readProjectAction(await post(), fallbackMessage);
    } catch (e) {
      if (e.payload?.code !== 'report_already_sent' && !sendMayHaveGoneOut(e)) throw e;
      answer = e.payload || {};
    }
    const stopReason = sendStopReason(answer);
    if (!stopReason) return answer;
    stopSending();
    throw new Error(stopReason);
  }

  // heldDelivery: a held send the hold button already delivered — this only closes the service.
  async function sendInvoiceAndFinish(heldDelivery) {
    const requiresSignature = signStep?.requiresSignature !== false;
    if (!allowInvoiceCompletion
      || !signStep?.project?.id
      || (requiresSignature && !signStep.signature?.signed && !signStep.invoiceDelivery)) return;
    const isCertificate = signStep.project.project_type === PRE_TREATMENT_CERTIFICATE_TYPE;
    const documentLabel = isCertificate ? 'pre-treatment certificate' : 'WDO report';
    setCompletionBusy(true);
    setCompletionAction('invoice');
    setError(null);
    let invoiceDelivery = heldDelivery || signStep.invoiceDelivery;
    try {
      if (!invoiceDelivery) {
        const previewResponse = await adminFetch(
          `/admin/projects/${signStep.project.id}/send-with-invoice`,
          {
            method: 'POST',
            body: { dry_run: true },
          },
        );
        const preview = await readProjectAction(previewResponse, `Could not prepare the ${documentLabel} invoice`);
        const amount = Number(preview?.invoice?.total || 0).toLocaleString('en-US', {
          style: 'currency',
          currency: 'USD',
        });
        const deliveryExplanation = invoiceDeliveryNote(preview, documentLabel);
        if (!(await confirm(
          `Send the ${amount} invoice now and finish this service?\n\n${deliveryExplanation}`,
          { confirmLabel: 'Send invoice' },
        ))) return;

        const sent = await sendToCustomer(() => adminFetch(`/admin/projects/${signStep.project.id}/send-with-invoice`, {
          method: 'POST',
          body: preview?.invoice?.id ? { invoice_id: preview.invoice.id } : {},
        }), `Could not send the ${documentLabel} invoice`);
        assertDelivered(sent, documentLabel, true);
        invoiceDelivery = sent;
        // Persist this boundary in local UI state before attempting close. If
        // closeout fails, Retry finishes the service without emailing a second
        // invoice.
        setSignStep(prev => (prev ? { ...prev, invoiceDelivery: sent } : prev));
      }

      const closeResponse = await adminFetch(`/admin/projects/${signStep.project.id}/close`, {
        method: 'POST',
        body: {},
      });
      const closed = await readProjectAction(
        closeResponse,
        invoiceDelivery
          ? `The invoice was sent, but the service could not be closed. Tap Finish service to retry.`
          : `Could not finish the ${isCertificate ? 'pre-treatment' : 'WDO'} service`,
      );
      finishSignStep({
        project: closed.project || signStep.project,
        completed: true,
        invoice: invoiceDelivery.invoice || null,
      });
    } catch (e) {
      setError(e.message || `Could not finish the ${isCertificate ? 'pre-treatment' : 'WDO'} service`);
    } finally {
      setCompletionBusy(false);
      setCompletionAction(null);
    }
  }

  // "Invoice now, report after payment" (GATE_WDO_REPORT_HOLD): the invoice and pay link go now and the
  // server emails the report by itself once the invoice is paid. A send the server did not confirm as a
  // clean hold stops here, before closeout, and leaves no send button that could repeat the invoice.
  async function sendHeldInvoiceAndFinish() {
    if (!allowInvoiceCompletion || !signStep?.project?.id || !heldInvoiceOffered(signStep)) return;
    setCompletionBusy(true);
    setCompletionAction('hold');
    setError(null);
    let sent = null;
    let sendAttempted = false;
    try {
      const call = async (body, fallback) => readProjectAction(
        await adminFetch(`/admin/projects/${signStep.project.id}/send-with-invoice`, { method: 'POST', body }),
        fallback,
      );
      sent = await deliverHeldInvoice(call, async (question) => {
        sendAttempted = await confirm(question, { confirmLabel: 'Send invoice' });
        return sendAttempted;
      });
    } catch (e) {
      if (sendAttempted && sendMayHaveGoneOut(e)) {
        stopSending();
        setError(SEND_OUTCOME_UNKNOWN);
      } else {
        setError(e.message || 'Could not send the WDO invoice');
      }
    } finally {
      setCompletionBusy(false);
      setCompletionAction(null);
    }
    if (!sent) return;
    const stopReason = heldSendStopReason(sent);
    if (stopReason) {
      stopSending();
      setError(stopReason);
      return;
    }
    setSignStep(prev => (prev ? { ...prev, invoiceDelivery: sent } : prev));
    await sendInvoiceAndFinish(sent);
  }

  async function sendReportAndFinish() {
    const requiresSignature = signStep?.requiresSignature !== false;
    if (!signStep?.project?.id
      || (requiresSignature && !signStep.signature?.signed && !signStep.reportOnlyDelivery)) return;
    const isCertificate = signStep.project.project_type === PRE_TREATMENT_CERTIFICATE_TYPE;
    const documentLabel = isCertificate ? 'pre-treatment certificate' : 'WDO report';
    setCompletionBusy(true);
    setCompletionAction('report');
    setError(null);
    let reportOnlyDelivery = signStep.reportOnlyDelivery || null;
    try {
      if (!reportOnlyDelivery) {
        const sent = await sendToCustomer(() => adminFetch(`/admin/projects/${signStep.project.id}/send`, {
          method: 'POST',
          body: FIRST_SEND,
        }), `Could not send the ${documentLabel}`);
        assertDelivered(sent, documentLabel);
        reportOnlyDelivery = sent;
        setSignStep(prev => (prev ? { ...prev, reportOnlyDelivery: sent } : prev));
      }
      if (!allowInvoiceCompletion) return;

      const closeResponse = await adminFetch(`/admin/projects/${signStep.project.id}/close`, {
        method: 'POST',
        body: {},
      });
      const closed = await readProjectAction(
        closeResponse,
        `The ${documentLabel} was delivered, but the service could not be closed. Tap Finish service to retry.`,
      );
      finishSignStep({ project: closed.project || signStep.project, completed: true });
    } catch (e) {
      setError(e.message || `Could not deliver the ${documentLabel} and finish the service`);
    } finally {
      setCompletionBusy(false);
      setCompletionAction(null);
    }
  }

  async function chargeCardAndFinish() {
    const requiresSignature = signStep?.requiresSignature !== false;
    if (!allowInvoiceCompletion
      || !savedCard
      || !signStep?.project?.id
      || (requiresSignature && !signStep.signature?.signed && !signStep.cardCompletion)) return;
    const isCertificate = signStep.project.project_type === PRE_TREATMENT_CERTIFICATE_TYPE;
    const documentLabel = isCertificate ? 'pre-treatment certificate' : 'WDO report';
    setCompletionBusy(true);
    setCompletionAction('card');
    setError(null);
    let cardCompletion = signStep.cardCompletion || null;
    try {
      if (cardCompletion?.blocked) {
        throw new Error('The previous payment result is uncertain. Do not retry the charge; verify the invoice in Stripe first.');
      }

      if (!cardCompletion?.charged) {
        const prepareResponse = await adminFetch(
          `/admin/projects/${signStep.project.id}/send-with-invoice`,
          { method: 'POST', body: { prepare_invoice: true } },
        );
        const prepared = await readProjectAction(prepareResponse, `Could not create the ${documentLabel} invoice`);
        if (!prepared?.invoice?.id) throw new Error('The invoice could not be prepared for payment.');
        if (prepared.invoice.payer_billed) {
          throw new Error('This invoice is billed to a third-party payer. Send the invoice instead of charging the customer’s saved card.');
        }

        const quoteResponse = await adminFetch(`/admin/invoices/${prepared.invoice.id}/charge-card-quote`, {
          method: 'POST',
          body: { paymentMethodId: savedCard.id },
        });
        const quoted = await readProjectAction(quoteResponse, `Could not price the ${savedCardLabel} charge`);
        const quote = quoted?.quote || {};
        const total = Number(quote.total || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
        const base = Number(quote.base || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
        const surcharge = Number(quote.surcharge || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
        const pricingDetail = Number(quote.surcharge || 0) > 0
          ? `Invoice after account credit: ${base}\nCard fee: ${surcharge}\nTotal charge: ${total}`
          : quote.coveredByCredit
            ? `Account credit covers the invoice. Card charge: ${total}`
            : `Total charge: ${total}`;
        // B10: this charge goes past a collections dispute hold, so the
        // confirm names the hold (or says the check failed) before charging.
        const hold = await readCollectionHold(customerId);
        const holdNotice = hold.dispute
          ? 'BILLING HOLD: this customer disputed a bill on a collections call. This charge goes past the hold.\n\n'
          : hold.status === 'error'
            ? `${HOLD_UNKNOWN_MESSAGE}. This charge goes past a billing hold if there is one.\n\n`
            : '';
        if (!(await confirm(
          `${holdNotice}Charge ${savedCardLabel} and finish this service?\n\n${pricingDetail}\n\n` +
          `After payment succeeds, the customer receives the ${documentLabel} immediately.`,
          { confirmLabel: `Charge ${total}` },
        ))) return;

        try {
          const chargeResponse = await adminFetch(`/admin/invoices/${prepared.invoice.id}/charge-card`, {
            method: 'POST',
            body: { paymentMethodId: savedCard.id, expectedTotal: quote.total },
          });
          await readProjectAction(chargeResponse, `Could not charge ${savedCardLabel}`);
        } catch (chargeError) {
          const uncertain = chargeError?.payload?.orphan === true
            || chargeError?.payload?.ambiguous === true
            || chargeError?.payload?.in_progress === true;
          if (uncertain) {
            setSignStep((previous) => previous ? {
              ...previous,
              cardCompletion: { invoice: prepared.invoice, blocked: true, charged: false },
            } : previous);
            throw new Error(`${chargeError.message} Do not retry this charge; verify the invoice payment first.`);
          }
          throw chargeError;
        }

        cardCompletion = { invoice: prepared.invoice, charged: true, reportSent: false };
        setSignStep((previous) => previous ? { ...previous, cardCompletion } : previous);
      }

      if (!cardCompletion.reportSent) {
        const delivered = await sendToCustomer(
          () => adminFetch(`/admin/projects/${signStep.project.id}/send`, { method: 'POST', body: FIRST_SEND }),
          `Payment succeeded, but the ${documentLabel} could not be delivered. Tap Deliver & finish to retry; the card will not be charged again.`,
        );
        if (!delivered.sent) throw new Error(`Payment succeeded, but the ${documentLabel} was not delivered. Tap Deliver & finish to retry; the card will not be charged again.`);
        cardCompletion = { ...cardCompletion, reportSent: true };
        setSignStep((previous) => previous ? { ...previous, cardCompletion } : previous);
      }

      const closeResponse = await adminFetch(`/admin/projects/${signStep.project.id}/close`, {
        method: 'POST',
        body: {},
      });
      const closed = await readProjectAction(
        closeResponse,
        `Payment and delivery succeeded, but the service could not be closed. Tap Finish service to retry; the card will not be charged again.`,
      );
      finishSignStep({
        project: closed.project || signStep.project,
        completed: true,
        invoice: cardCompletion.invoice || null,
      });
    } catch (e) {
      setError(e.message || `Could not finish the ${isCertificate ? 'pre-treatment' : 'WDO'} service`);
    } finally {
      setCompletionBusy(false);
      setCompletionAction(null);
    }
  }

  // The only exit from the sign step — signed or not, the draft is already
  // saved, so leaving always reports the created project to the parent
  // (which refreshes its lists and may open the report) and closes. Held
  // while the pad's mutation is in flight.
  function finishSignStep(options = {}) {
    // The invoice workflow calls this from inside its own busy window after
    // both server actions have succeeded; user-driven exits remain locked.
    if (completionBusy && !options?.completed) return;
    const project = options?.project || signStep?.project;
    setSignStep(null);
    if (onCreated && project) {
      if (options?.completed) {
        onCreated(project, { completed: true, invoice: options.invoice || null });
      } else {
        onCreated(project, savedOutcome);
      }
    }
    onClose?.();
  }

  // The button beside a field's label.
  // A photo taken in a box is filed under that box's subject. The previous treatment photo is also read for its details.
  function fieldPhotos(key) {
    const disabled = saving || readingPhoto;
    if (isCertificate) return { disabled, onPick: (files) => files.forEach((file) => queuePhoto(file, 'other')) };
    if (projectType !== WDO_PROJECT_TYPE) return undefined;
    if (key === 'previous_treatment_notes') return { disabled, multiple: false, onPick: ([file]) => handleTreatmentPhotoExtract(file) };
    const category = WDO_BOX_PHOTOS[key];
    return category && { disabled, onPick: (files) => files.forEach((file) => queuePhoto(file, category)) };
  }

  const Row = OFFICIAL_FORMS.includes(projectType) ? ReportBoxRow : ProjectFindingRow;
  // Opened from a visit, the customer is the visit's.
  const visitCustomer = isSheet && defaultCustomerId;
  const isCertificate = projectType === PRE_TREATMENT_CERTIFICATE_TYPE;
  const looksUpItself = [wdoAutoLookup, visitCustomer, projectType === WDO_PROJECT_TYPE].every(Boolean);
  const lookupNotes = useWdoLookup({
    ready: [looksUpItself, savedReport.status === 'ready', !showDraftPrompt, !saving, !signStep].every(Boolean),
    known: { profile: wdoPropertyProfile, history: wdoHistory }, onProperty: fillFromProperty, onHistory: fillFromHistory,
    reportId: createdProject?.id, customerId, visitId: defaultScheduledServiceId, address: findings.property_address,
  });
  const certificate = useCertificateAnswers({ active: [isCertificate, visitCustomer, savedReport.status === 'ready', !showDraftPrompt].every(Boolean), resumed: Boolean(resumeProjectId), customer: selectedCustomer, projectDate, warrantyType: findings.warranty_type, setFindings });
  const dateBox = <Row field={{ key: 'project_date', type: 'date', label: DATE_LABELS[projectType] || 'Inspection / project date' }} id="create-project-date" value={projectDate} onChange={setProjectDate} />;

  function renderField(field, previous) {
    // The applicator is one of our licensed technicians; free text stays for when the list did not load.
    const picksApplicator = field.key === 'applicator_name' && applicators.length > 0;
    const photoNote = field.key === 'previous_treatment_notes' && (readingPhoto ? 'Reading the photo…' : treatmentExtract.message);
    return (
      <Row
        key={field.key}
        field={picksApplicator ? { ...field, type: 'select', options: applicatorOptions } : field}
        previous={previous}
        id={`create-project-${projectType}-${field.key}`}
        photos={fieldPhotos(field.key)}
        note={photoNote || fieldNote(field.key, lookupNotes, chemAuto)}
        noteError={Boolean(photoNote) && treatmentExtract.status === 'error'}
        dictationContext={{ customerId }}
        // A name and license that match no technician show as the typed name.
        value={(picksApplicator && selectedApplicator?.id) || findings[field.key] || ''}
        onChange={picksApplicator ? handleApplicatorChange : (value) => handleFindingChange(field.key, value)}
        products={productCatalog}
        onProductSelect={handleProductSelect}
      />
    );
  }

  const heading = isSheet ? 'Complete Service Report' : 'Create Project Report';
  const readingPhoto = treatmentExtract.status === 'working';
  const cannotSave = saving || savedReport.status !== 'ready' || dictationPending || readingPhoto || !projectType || !customerId;
  const sendActions = { card: chargeCardAndFinish, hold: sendHeldInvoiceAndFinish, invoice: () => sendInvoiceAndFinish(), report: sendReportAndFinish };

  return (
    <Sheet open={!suspended} keepMounted onClose={leave} layer={200} width="lg" className="admin-shell-v2" ariaLabel={heading}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col text-14 text-zinc-900">
        <SheetHeader className="gap-2">
          <h2 className="m-0 min-w-0 text-18 font-semibold">{heading}</h2>
          <div className="flex shrink-0">
            <Button variant="ghost" className="!px-3" aria-label="Close" onClick={leave}><X size={20} aria-hidden="true" /></Button>
          </div>
        </SheetHeader>
        {/* Typing bubbles to onInput and marks the draft as the user's; the autofill effects fire no input event. */}
        <SheetBody onInput={() => { userDirtyRef.current = true; }}>
          {/* Locked from the first tap, so what is signed, saved and sent is what the form shows. */}
          <fieldset disabled={saving || Boolean(signStep)} className="m-0 grid min-w-0 grid-cols-1 content-start gap-4 border-0 p-0 disabled:pointer-events-none">
          <SavedReportNotice {...savedReport} />
          {showDraftPrompt && !createdProject && !resumeProjectId && (
            <div className="grid gap-3 rounded-[14px] border border-solid border-zinc-200 p-3">
              <h3 className="m-0 text-16 font-semibold">Restore saved draft?</h3>
              <p className="m-0 text-ink-secondary">
                Saved {savedDraft?.savedAt ? new Date(savedDraft.savedAt).toLocaleString() : 'recently'} · photos aren’t saved and will need to be re-added.
              </p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="ghost" onClick={discardDraft}>Discard</Button>
                <Button onClick={restoreDraft}>Restore</Button>
              </div>
            </div>
          )}
          {typesFailed && <ActionFeedback error onRetry={loadTypes}>Could not load the report fields.</ActionFeedback>}
          {visibleTypes.length > 1 && (
            <Field id="create-project-type" label="Project type" required>
              {/* The report is saved under this type and customer: a retry updates it. */}
              <Select value={projectType} disabled={saving || Boolean(createdProject)} onChange={(e) => pickType(e.target.value)}>
                <option value="">Select…</option>
                {visibleTypes.map(([key, cfg]) => <option key={key} value={key}>{cfg.label}</option>)}
              </Select>
            </Field>
          )}
          {visitCustomer && (
            <VisitDetailsContext.Provider value={{ open: onViewDetails && openDetails, disabled: saving }}>
              <CompleteServiceContactBlock showNumber={false} service={headerVisit(customerId, customerLabel, selectedCustomer, typeCfg)} />
            </VisitDetailsContext.Provider>
          )}
          {!visitCustomer && (
            <CustomerPicker
              {...{ customerId, customerLabel, customerQuery, setCustomerQuery, customerSearch }}
              typeLabel={typeCfg?.label} onPick={pickCustomer} onChange={saving || createdProject ? null : changeCustomer}
            />
          )}

          {typeCfg && (
            <>
              {/* Opened from a visit, the report takes the visit's title. */}
              {!isSheet && (
                <div className="grid gap-2">
                  <Field id="create-project-title" label="Title / service performed (optional)">
                    <Input value={title} onChange={(e) => { setTitle(e.target.value); setServiceSearch(e.target.value); }} />
                  </Field>
                  {serviceLoading && <ActionFeedback>Searching services...</ActionFeedback>}
                  {!serviceLoading && serviceResults.length > 0 && (
                    <div className={RESULTS}>
                      {serviceResults.map((service) => (
                        <ResultRow key={service.id} title={service.name} onPick={() => pickService(service)}>
                          <ServicePickerSubtitle service={service} />
                          {[service.category, service.billing_type, service.default_duration_minutes && `${service.default_duration_minutes} min`].filter(Boolean).join(' · ')}
                        </ResultRow>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {!isCertificate && dateBox}
              {projectType === WDO_PROJECT_TYPE && !looksUpItself && (
                // Keyed by customer: a lookup for the last customer's property can never land on this filing.
                <WdoIntelligenceBar
                  key={customerId || 'none'}
                  projectId={createdProject?.id || null}
                  customerId={customerId}
                  scheduledServiceId={defaultScheduledServiceId}
                  propertyAddress={findings.property_address || formatCustomerAddress(selectedCustomer)}
                  findings={findings}
                  initialProfile={wdoPropertyProfile}
                  initialHistory={wdoHistory}
                  onProfileLoaded={setWdoPropertyProfile}
                  onHistoryLoaded={setWdoHistory}
                  onApplySuggestions={applyWdoSuggestions}
                  onApplyProfile={applyWdoProfile}
                  onApplyHistory={applyWdoHistory}
                  onEvidencePhotoSelected={(file) => queuePhoto(file, 'previous_treatment')}
                  disabled={saving}
                />
              )}
              {isCertificate
                ? <CertificateFields fields={typeCfg.findingsFields} findings={findings} chemistry={chemAuto} onAnswer={handleFindingChange} onTrench={(answer) => { userDirtyRef.current = true; certificate.answerTrench(findings, answer); }} sticker={{ projectDate, customerName: formatCustomerName(selectedCustomer) }} dateBox={dateBox} renderBox={(field) => renderField(field, field)} />
                : typeCfg.findingsFields
                  .filter((field) => isWdoFieldVisible(projectType, field.key, findings))
                  .map((field, index, visible) => renderField(field, visible[index - 1]))}
              {(!isCertificate || recommendations) && (
                <ReportBox id="create-project-notes" label="Recommendations">
                  <DictationTextarea
                    id="create-project-notes"
                    rows={3}
                    value={recommendations}
                    onChange={(e) => setRecommendations(e.target.value)}
                    dictationContext={{ customerId }}
                    micDisabled={saving}
                    photos={fieldPhotos('recommendations')}
                    onDictate={(text) => {
                      userDirtyRef.current = true;
                      setRecommendations((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${text}` : text));
                    }}
                  />
                </ReportBox>
              )}

              <PhotoQueue
                key={projectType}
                queue={photoQueue}
                setQueue={setPhotoQueue}
                categories={typeCfg.photoCategories}
                onAdd={queuePhoto}
                confirm={confirm}
                disabled={saving}
              />
              {projectType === WDO_PROJECT_TYPE && (
                <>
                  <WdoPreviews {...{ findings, projectDate }} onForm={previewFdacsPdf} formDisabled={readingPhoto || dictationPending} />
                  <p className="m-0 text-ink-secondary">{wdoAnswersLine(findings)}</p>
                  <WdoSignaturePad projectId="new" captureRef={signaturePadRef} {...signer} />
                </>
              )}
            </>
          )}
          </fieldset>
        </SheetBody>
        {signStep ? (
          <ProjectSignStep
            {...{ signStep, savedCardLabel, error }}
            officeCompletes={allowInvoiceCompletion}
            reportOnly={reportOnlyCompletion}
            running={completionAction}
            actions={sendActions}
            onEdit={editReport}
            onLeave={() => finishSignStep()}
          />
        ) : (
          <SaveFooter
            {...{ projectType, isSheet, error, saving, uploadProgress, readingPhoto }}
            blocked={cannotSave}
            onSave={handleSave}
            onSend={handleSignAndSend}
            onLeave={leave}
          />
        )}
      </UiSurface>
      {confirmDialog}
    </Sheet>
  );
}

function WdoPreviews({ findings, projectDate, onForm, formDisabled }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button onClick={onForm} disabled={formDisabled}>Preview form</Button>
      <StickerButton findings={findings} projectDate={projectDate}>Preview sticker</StickerButton>
    </div>
  );
}

// One search result: its name, and a line about it.
function ResultRow({ title, onPick, children }) {
  return (
    <button
      type="button"
      className="u-focus-ring block min-h-[48px] w-full cursor-pointer border-0 border-b border-solid border-zinc-200 bg-white px-3 py-2 text-left text-14 text-zinc-900 last:border-b-0 hover:bg-zinc-50"
      onClick={onPick}
    >
      <span className="block font-medium">{title}</span>
      <span className="block text-ink-secondary">{children}</span>
    </button>
  );
}

const readable = (category) => category.replace(/_/g, ' ');

// Photos wait here and upload once the report is saved.
function PhotoQueue({ queue, setQueue, categories = [], onAdd, confirm, disabled }) {
  const [category, setCategory] = useState(categories[0] || '');
  const pick = { multiple: true, disabled, onPick: (files) => files.forEach((file) => onAdd(file, category)) };

  async function remove(id) {
    if (await confirm('Remove this photo?', { confirmLabel: 'Remove' })) setQueue((items) => items.filter((item) => item.id !== id));
  }

  function describe(id, text) {
    const caption = text.slice(0, PHOTO_CAPTION_MAX);
    setQueue((items) => items.map((item) => (item.id === id ? { ...item, caption, generatedCaption: undefined } : item)));
  }

  return (
    <div className="grid gap-2">
      <h3 className="m-0 text-16 font-semibold">Photos</h3>
      <Select aria-label="Photo category" value={category} disabled={disabled} onChange={(e) => setCategory(e.target.value)}>
        {categories.map((name) => <option key={name} value={name}>{readable(name)}</option>)}
      </Select>
      <div className="grid grid-cols-2 gap-2">
        <PhotoPickButton {...pick} label="Camera" camera />
        <PhotoPickButton {...pick} label="Library" />
      </div>
      {queue.map((item) => (
        <div key={item.id} className="grid gap-2 rounded-[14px] border border-solid border-zinc-200 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="m-0 truncate">{item.file.name}</p>
              <p className="m-0 text-ink-secondary">{readable(item.category)}</p>
            </div>
            <Button variant="ghost" className="shrink-0 !px-3" aria-label="Remove" disabled={disabled} onClick={() => remove(item.id)}>
              <X size={20} aria-hidden="true" />
            </Button>
          </div>
          <Input
            value={item.caption || ''}
            maxLength={PHOTO_CAPTION_MAX}
            disabled={disabled}
            onChange={(e) => describe(item.id, e.target.value)}
            placeholder="Describe what this shows and where"
            aria-label={`Photo description for ${item.file.name}`}
          />
        </div>
      ))}
    </div>
  );
}
