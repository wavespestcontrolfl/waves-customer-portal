// admin-ui-standard: v1
import { useState } from 'react';
import { FileText } from 'lucide-react';
import { isCustomDiscountTemplate } from '../../lib/discountCatalog';
import AdminCommandHeader from '../admin/AdminCommandHeader';
import EstimateTalkPanel from './EstimateTalkPanel';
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
    canPreview: !isWalkup,
    buildProposal: builder.commercial && !isWalkup ? builder.openProposalBuilder : undefined,
    canCustomDiscount: !isWalkup,
    canChangeCustomer: who.canChange && !isWalkup,
    discounts: builder.discountPresets.filter((row) => !isCustomDiscountTemplate(row)),
    hasProfile: Boolean(builder.profile),
    scopeOpen: Boolean(scopeQuestion),
    scope: { profile: builder.profile, question: scopeQuestion, answer: '', notice: scopeQuestion === builder.scopeStaleNotice ? scopeQuestion : '', busy: builder.lookupStatus.type === 'loading', onAnswer: builder.answerScope },
    who: { ...who, leads: who.canPickLead ? who.leads : [] },
  };
}

/**
 * The estimate's two views, in the shared section row: Quick, and Details (`children`, the full form).
 * Details stays mounted behind Quick, so both hold the same estimate. `builder` is what
 * EstimateToolViewV2 lends them. Without `sayIt` there is only the full form.
 */
export default function EstimateViews({ sayIt, startOnDetails, builder, restoredAt, onDiscardDraft, onBack, children }) {
  const [view, setView] = useState(sayIt && !startOnDetails ? 'quick' : 'details');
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
      {quick && <EstimateTalkPanel tool={quickTool(builder, openDetails)} />}
      <div hidden={quick}>
        <span role="status" className="mb-3 block text-14 text-ink-secondary">{statusText(builder)}</span>
        {children}
      </div>
    </>
  );
}
