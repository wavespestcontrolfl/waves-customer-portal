// admin-ui-standard: v1
import { useState } from 'react';
import { FileText } from 'lucide-react';
import { isCustomDiscountTemplate } from '../../lib/discountCatalog';
import { priceRows } from '../../lib/estimatePriceRows';
import { openQuestion, selectedServices } from '../../lib/estimateServiceCatalog';
import AdminCommandHeader from '../admin/AdminCommandHeader';
import EstimateTalkPanel from './EstimateTalkPanel';
import { ActionFeedback } from '../ui';
import { RestoredQuoteDraftNotice } from './QuotePhoneControls';

const VIEWS = [{ key: 'quick', label: 'Quick' }, { key: 'details', label: 'Details' }];

function statusText({ saving, generating, dirty, editMode }) {
  if (saving) return 'Saving…';
  if (generating) return 'Recalculating pricing…';
  if (dirty) return 'Unsaved changes';
  return editMode ? 'Saved estimate loaded' : 'New estimate';
}

// What the quick view reads and calls. It changes the same form and calls the same Generate, Save and Send as Details.
function quickTool(builder, openDetails) {
  const { who, scopeQuestion, isWalkup } = builder;
  return {
    ...builder,
    openDetails,
    isLive: ['sent', 'viewed'].includes(builder.editMode?.status),
    buildProposal: builder.commercial && !isWalkup ? builder.openProposalBuilder : undefined,
    canCustomDiscount: builder.canDiscount,
    canChangeCustomer: who.canChange && !isWalkup,
    discounts: builder.discountPresets.filter((row) => !isCustomDiscountTemplate(row)),
    hasProfile: Boolean(builder.profile),
    scopeOpen: Boolean(scopeQuestion),
    scope: { profile: builder.profile, question: scopeQuestion, answer: '', notice: scopeQuestion === builder.scopeStaleNotice ? scopeQuestion : '', busy: builder.lookupStatus.type === 'loading', onAnswer: builder.answerScope },
    who: { ...who, leads: who.canPickLead ? who.leads : [] },
  };
}

// A saved estimate the quick view cannot show whole: no service it knows, a price it cannot place, an answer it would
// ask for again before Send, or an address the office has to confirm.
const NOTHING_NEW = { has: () => true };
function needsDetails({ form, estimate, commercial, addressUnverified }) {
  const services = selectedServices(form, commercial);
  return Boolean(addressUnverified) || !services.length || services.some((service) => openQuestion(service, form, NOTHING_NEW))
    || (Boolean(estimate) && priceRows(estimate, services).rows.some((row) => row.missing));
}

function OpeningEstimate({ error, onRetry }) {
  if (error) return <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>;
  return <p role="status" className="m-0 text-14 text-ink-secondary">Loading estimate…</p>;
}

/**
 * The estimate's two views, in the shared section row: Quick, and Details (`children`, the full form).
 * Details stays mounted behind Quick, so both hold the same estimate. `builder` is what
 * EstimateToolViewV2 lends them. Without `sayIt` there is only the full form. `opensSaved`: this screen opens a saved
 * estimate, so Quick waits until it is loaded.
 */
export default function EstimateViews({ sayIt, startOnDetails, opensSaved, builder, restoredAt, onDiscardDraft, onBack, children }) {
  const [view, setView] = useState(sayIt && !startOnDetails ? 'quick' : 'details');
  const [opening, setOpening] = useState(Boolean(opensSaved));
  if (opening && builder.editMode) {
    setOpening(false);
    if (!builder.isWalkup && needsDetails(builder)) setView('details');
  }
  const quick = view === 'quick';
  const openDetails = (section) => {
    setView('details');
    requestAnimationFrame(() => document.getElementById(`estimate-${section}`)?.scrollIntoView?.({ block: 'start', behavior: 'instant' }));
  };
  return (
    <>
      <AdminCommandHeader title={builder.editMode ? 'Edit estimate' : 'Create estimate'} icon={FileText} sticky={false} className="!mb-4"
        action={{ label: 'Back', variant: 'ghost', onClick: onBack }}
        sections={sayIt ? VIEWS : []} activeKey={view} onSectionChange={setView} ariaLabel="Estimate view" />
      {quick && <RestoredQuoteDraftNotice restoredAt={restoredAt} onDiscard={onDiscardDraft} />}
      {quick && opening && <OpeningEstimate error={builder.loadError} onRetry={builder.retryLoad} />}
      {quick && !opening && <EstimateTalkPanel tool={quickTool(builder, openDetails)} />}
      <div hidden={quick}>
        <span role="status" className="mb-3 block text-14 text-ink-secondary">{statusText(builder)}</span>
        {children}
      </div>
    </>
  );
}
