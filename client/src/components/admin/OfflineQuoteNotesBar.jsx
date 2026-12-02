import { useEffect, useState } from 'react';
import {
  formatOfflineSnapshotTime,
  listOfflineQuoteNotes,
  removeOfflineQuoteNote,
  saveOfflineQuoteNote,
  useOfflineStatus,
} from '../../lib/adminOfflineCore';
import { quoteDraftStaffScope } from '../../lib/quoteDraftAutosave';

const SERVICE_FLAG_LABELS = [
  ['svcPest', 'General Pest'],
  ['svcLawn', 'Lawn Care'],
  ['svcMosquito', 'Mosquito'],
  ['svcTermiteBait', 'Termite'],
];

const LABEL_TO_FLAG = new Map(SERVICE_FLAG_LABELS.map(([flag, label]) => [label, flag]));

function selectedServiceLabels(form) {
  return SERVICE_FLAG_LABELS
    .filter(([flag]) => Boolean(form?.[flag]))
    .map(([, label]) => label);
}

// Capture-only offline New Quote notes panel. Zero offline price math:
// staff save contact, address, services wanted, and notes in a dead zone,
// then load them back into the live estimator once online for authoritative pricing.
export default function OfflineQuoteNotesBar({
  editEstimateId,
  form,
  onLoadNote,
  pendingAutoLookupRef,
}) {
  const offline = useOfflineStatus();
  const scope = quoteDraftStaffScope();
  const [notes, setNotes] = useState(() => (scope ? listOfflineQuoteNotes(scope) : []));
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    setNotes(scope ? listOfflineQuoteNotes(scope) : []);
  }, [scope]);

  if (editEstimateId || !scope) return null;
  if (!offline && notes.length === 0) return null;

  const handleSaveOfflineNote = () => {
    const saved = saveOfflineQuoteNote(scope, {
      customerName: form?.customerName,
      customerPhone: form?.customerPhone,
      customerEmail: form?.customerEmail,
      address: form?.address,
      servicesWanted: selectedServiceLabels(form),
      notes: form?.notes,
    });
    if (!saved) {
      setStatusMessage('Enter a customer name, phone, address, service, or note first.');
      return;
    }
    setNotes(listOfflineQuoteNotes(scope));
    setStatusMessage('Offline note saved on this device. Price and send once back online.');
  };

  const handleLoadNote = (note) => {
    const servicePatch = {};
    for (const label of note.servicesWanted || []) {
      const flag = LABEL_TO_FLAG.get(label);
      if (flag) servicePatch[flag] = true;
    }
    if (note.address && pendingAutoLookupRef && !offline) {
      pendingAutoLookupRef.current = String(note.address).trim();
    }
    // Always load through a full blank-quote reset so prior customerId/leadId/
    // propertyId, linked-customer state, and missing contact fields never leak
    // from another customer onto this offline note.
    onLoadNote?.({
      customerName: note.customerName || '',
      customerPhone: note.customerPhone || '',
      customerEmail: note.customerEmail || '',
      address: note.address || '',
      notes: note.notes || '',
      ...servicePatch,
    });
    setStatusMessage('Loaded offline note into quote form. Run Generate Estimate online to price.');
  };

  const handleRemoveNote = (noteId) => {
    setNotes(removeOfflineQuoteNote(scope, noteId));
  };

  return (
    <div
      data-testid="offline-quote-notes-bar"
      className="mb-4 rounded-sm border border-hairline border-zinc-300 bg-zinc-50 px-3 py-3 text-14 text-zinc-900"
    >
      {offline && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="font-bold">Offline mode: </span>
            Pricing and quote sending require a live connection. Capture customer notes here and price online.
          </div>
          <button
            type="button"
            onClick={handleSaveOfflineNote}
            className="rounded-sm border-0 bg-[#065A8C] px-4 text-14 font-bold text-white hover:bg-[#054A73] u-focus-ring"
            style={{ minHeight: 44 }}
          >
            Save offline note
          </button>
        </div>
      )}
      {statusMessage && (
        <div role="status" className="mb-2 text-14 font-bold text-zinc-900">
          {statusMessage}
        </div>
      )}
      {notes.length > 0 && (
        <div className="space-y-2">
          <div className="font-bold text-zinc-900">
            Saved offline quote notes ({notes.length})
          </div>
          {notes.map((note) => (
            <div
              key={note.id}
              data-testid="offline-quote-note-row"
              className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-hairline border-zinc-200 bg-white px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="font-bold text-zinc-900">
                  {note.customerName || note.address || 'Unnamed note'}
                  {note.capturedAt ? ` · ${formatOfflineSnapshotTime(note.capturedAt)} ET` : ''}
                </div>
                <div className="text-14 text-zinc-700">
                  {[
                    note.address,
                    note.customerPhone,
                    note.servicesWanted?.join(', '),
                    note.notes,
                  ].filter(Boolean).join(' · ')}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handleLoadNote(note)}
                  className="rounded-sm border border-hairline border-[#065A8C] bg-white px-3 text-14 font-bold text-[#065A8C] hover:bg-zinc-50 u-focus-ring"
                  style={{ minHeight: 44 }}
                >
                  Load into quote
                </button>
                <button
                  type="button"
                  onClick={() => handleRemoveNote(note.id)}
                  className="rounded-sm border border-hairline border-zinc-300 bg-white px-3 text-14 font-bold text-zinc-900 hover:bg-zinc-50 u-focus-ring"
                  style={{ minHeight: 44 }}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
