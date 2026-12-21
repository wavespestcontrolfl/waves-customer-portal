// admin-ui-standard: v1
import { useMemo, useState } from 'react';
import {
  CORE_EMERGENCY_CONTACTS, EMERGENCY_CHECKED_LABEL, ER_AREAS, SOS_PLAYBOOKS,
  VERIFIED_EMERGENCY_ROOMS, WAVES_OFFICE_CONTACT, downloadEmergencyVcard,
  facilityDirectionsHref, nearestErMapsHref,
} from '../../constants/emergencyDirectory';
import useEmergencySosOutbox from '../../hooks/useEmergencySosOutbox';
import { ActionFeedback, Button, buttonStyles, Field, Input, SearchInput, Tab, TabList, Tabs, UiSurface } from '../ui';

const SECTION_CLS = 'rounded-md border border-zinc-200 bg-white p-4 space-y-3';
// 48 px: this screen is used outdoors, also inside the Today drawer.
const LINK = buttonStyles({ density: 'comfortable', className: 'min-h-12 w-full no-underline' });
// In the drawer 911 is the one strong button; tech-field.css paints the other numbers lighter.
const QUIET_LINK = buttonStyles({ variant: 'ghost', density: 'comfortable', className: 'min-h-12 w-full no-underline' });

function CoreEmergencySection({ isComms }) {
  return (
    <section className="space-y-3" aria-label="Emergency phone numbers">
      <h2 className="m-0 text-16 font-semibold text-zinc-900">Immediate emergency</h2>
      <div className={isComms ? 'grid grid-cols-1 md:grid-cols-2 gap-3' : 'flex flex-col gap-3'}>
        {CORE_EMERGENCY_CONTACTS.map((item) => (
          <div key={item.id} className="rounded-md border border-zinc-200 bg-white p-4 flex flex-col justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-2">
                <strong className="text-16 font-semibold text-zinc-900">{item.name}</strong>
                <span className="text-14 font-semibold text-zinc-900 tabular-nums whitespace-nowrap shrink-0">{item.phoneDisplay}</span>
              </div>
              <p className="m-0 text-14 text-zinc-600">{item.whenToCall}</p>
              {isComms && <p className="m-0 text-14 text-zinc-500"><strong className="font-medium text-zinc-700">Have ready:</strong> {item.haveReady}</p>}
            </div>
            <a href={item.telHref} aria-label={item.shortLabel} className={isComms || item.primary ? LINK : QUIET_LINK}>
              {item.shortLabel}
            </a>
          </div>
        ))}
      </div>
    </section>
  );
}

function WavesEscalationSection({ fieldLead, note, setNote, sending, status, onAlert, onRetry }) {
  const hasAdamCell = Boolean(fieldLead?.fieldLeadTel && fieldLead?.fieldLeadPhone);
  return (
    <section className={SECTION_CLS} aria-label="Waves escalation">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-16 font-semibold text-zinc-900">Waves escalation</h2>
        <span className="text-14 text-zinc-500">Injury or spill? Call 911 or Poison Control if needed, then call Adam and tap Alert office</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {hasAdamCell && <a href={fieldLead.fieldLeadTel} className={LINK}>Call {fieldLead.fieldLeadName} · {fieldLead.fieldLeadPhone}</a>}
        <a href={WAVES_OFFICE_CONTACT.telHref} className={LINK}>Call Waves Office · {WAVES_OFFICE_CONTACT.phoneDisplay}</a>
      </div>
      <div className="border-t border-zinc-200 pt-3 space-y-2">
        <Field label="Optional note for urgent office bell">
          <Input className="min-h-12" placeholder="Location, chemical, or help needed…" value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Button className="min-h-12" disabled={sending} onClick={onAlert}>{sending ? 'Sending…' : 'Alert office'}</Button>
          <Button className="min-h-12" onClick={() => downloadEmergencyVcard(fieldLead || {})}>Save to contacts</Button>
        </div>
        {status && <ActionFeedback error={status.error} onRetry={status.retry ? onRetry : undefined}>{status.text}</ActionFeedback>}
      </div>
    </section>
  );
}

function EmergencyRoomsSection({ area, setArea }) {
  const facilities = useMemo(
    () => (area === 'All' ? VERIFIED_EMERGENCY_ROOMS : VERIFIED_EMERGENCY_ROOMS.filter((row) => row.area === area)),
    [area],
  );
  return (
    <section className={SECTION_CLS} aria-label="24/7 Emergency Rooms">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-16 font-semibold text-zinc-900">24/7 Local Emergency Rooms</h2>
        <span className="text-14 text-zinc-600">{EMERGENCY_CHECKED_LABEL}</span>
      </div>
      <a href={nearestErMapsHref()} target="_blank" rel="noopener noreferrer" className={LINK}>Find nearest ER in Maps</a>
      <p className="m-0 rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-zinc-800">
        For severe chemical exposure, chest pain, or trouble breathing, call <strong>911</strong> — do not drive yourself.
      </p>
      <Tabs variant="section" value={area} onValueChange={setArea}>
        <TabList scrollable aria-label="Hospitals by area">
          {ER_AREAS.map((label) => <Tab key={label} value={label} className="min-h-12 min-w-12">{label}</Tab>)}
        </TabList>
      </Tabs>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {facilities.map((er) => (
          <div key={er.id} className="rounded-md border border-zinc-200 bg-zinc-50/50 p-3 flex flex-col justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-baseline justify-between gap-2">
                <strong className="text-16 font-semibold text-zinc-900">{er.name}</strong>
                <span className="text-14 text-zinc-500 whitespace-nowrap shrink-0">{er.area}</span>
              </div>
              <div className="text-14 text-zinc-600">{er.facilityType}</div>
              <div className="text-14 text-zinc-600">{er.address}</div>
              <div className="text-14 text-zinc-600 tabular-nums">{er.phoneDisplay}</div>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <a href={er.telHref} aria-label={`Call ${er.name}`} className={LINK}>Call</a>
              <a href={facilityDirectionsHref(er.address)} aria-label={`Directions to ${er.name}`} target="_blank" rel="noopener noreferrer" className={LINK}>Directions</a>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function PlaybooksSection({ selectedId, setSelectedId }) {
  const currentTile = SOS_PLAYBOOKS.find((t) => t.id === selectedId) || SOS_PLAYBOOKS[0];
  return (
    <section className={SECTION_CLS} aria-label="Emergency playbooks">
      <div>
        <h2 className="m-0 text-16 font-semibold text-zinc-900">Field emergency playbooks</h2>
        <p className="m-0 text-14 text-zinc-500">Eye flush: fresh-water tank or nearest hose spigot (never a mix tank)</p>
      </div>
      <Tabs variant="section" value={currentTile.id} onValueChange={setSelectedId}>
        <TabList scrollable aria-label="Emergency playbooks">
          {SOS_PLAYBOOKS.map((tile) => <Tab key={tile.id} value={tile.id} className="min-h-12">{tile.title}</Tab>)}
        </TabList>
      </Tabs>
      <div className="rounded-md border border-zinc-200 bg-zinc-50 p-4" aria-label={currentTile.title}>
        <h3 className="m-0 mb-2 text-16 font-semibold text-zinc-900">{currentTile.title}</h3>
        <ol className="m-0 pl-5 space-y-2 text-14 text-zinc-800">
          {currentTile.steps.map((step, idx) => <li key={idx}>{step}</li>)}
        </ol>
      </div>
    </section>
  );
}

function ChemicalIndexSection({ sdsList, sdsQuery, setSdsQuery }) {
  const filteredSds = useMemo(() => {
    const q = sdsQuery.trim().toLowerCase();
    if (!q) return sdsList.slice(0, 8);
    return sdsList.filter((item) => (
      String(item.name || '').toLowerCase().includes(q)
      || String(item.activeIngredient || '').toLowerCase().includes(q)
      || String(item.epaRegNumber || '').toLowerCase().includes(q)
    )).slice(0, 12);
  }, [sdsList, sdsQuery]);

  return (
    <section className={SECTION_CLS} aria-label="Offline Chemical Index">
      <div>
        <h2 className="m-0 text-16 font-semibold text-zinc-900">Chemical Index ({sdsList.length} cached offline · SDS PDFs open online)</h2>
        <p className="m-0 text-14 text-zinc-500">For product-specific spill lines, check Section 1 of that chemical&apos;s SDS or the truck SDS binder.</p>
      </div>
      <SearchInput value={sdsQuery} onChange={(e) => setSdsQuery(e.target.value)} />
      <div className="divide-y divide-zinc-200">
        {filteredSds.map((item) => (
          <div key={item.id} className="py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <strong className="block text-14 font-semibold text-zinc-900">{item.name}</strong>
              <div className="text-14 text-zinc-500">
                {item.signalWord ? `${item.signalWord} · ` : ''}{item.epaRegNumber ? `EPA ${item.epaRegNumber}` : 'No EPA #'}{item.activeIngredient ? ` · ${item.activeIngredient}` : ''}
              </div>
            </div>
            {item.sdsUrl
              ? <a className={buttonStyles({ density: 'comfortable', className: 'min-h-12 shrink-0 no-underline' })} href={item.sdsUrl} target="_blank" rel="noopener noreferrer">SDS</a>
              : <span className="text-14 text-zinc-500 shrink-0">No SDS link — use truck binder</span>}
          </div>
        ))}
        {!filteredSds.length && <p className="m-0 py-2 text-14 text-zinc-500">No matching products cached yet.</p>}
      </div>
    </section>
  );
}

export default function EmergencyContactsView({ variant = 'communications', active = true, serviceId = null, reporterId = null, outbox = null }) {
  const isComms = variant === 'communications';
  // The first playbook shows until staff pick one. Only a picked one goes into the alert.
  const [selectedId, setSelectedId] = useState(null);
  const [area, setArea] = useState('All');
  const [note, setNote] = useState('');
  const [sdsQuery, setSdsQuery] = useState('');
  const internalOutbox = useEmergencySosOutbox({ active: outbox ? false : active, enabled: !outbox, reporterId, serviceId });
  const { sdsList, fieldLead, status, sending, sendOfficeAlert, retryAlert } = outbox || internalOutbox;

  async function handleAlert() {
    if (await sendOfficeAlert({ category: selectedId || 'general', note })) setNote('');
  }

  return (
    <UiSurface density="comfortable" className="space-y-4">
      <CoreEmergencySection isComms={isComms} />
      <WavesEscalationSection fieldLead={fieldLead} note={note} setNote={setNote} sending={sending} status={status} onAlert={handleAlert} onRetry={retryAlert} />
      {isComms ? (
        <>
          <EmergencyRoomsSection area={area} setArea={setArea} />
          <PlaybooksSection selectedId={selectedId} setSelectedId={setSelectedId} />
          <ChemicalIndexSection sdsList={sdsList} sdsQuery={sdsQuery} setSdsQuery={setSdsQuery} />
        </>
      ) : (
        <>
          <PlaybooksSection selectedId={selectedId} setSelectedId={setSelectedId} />
          <ChemicalIndexSection sdsList={sdsList} sdsQuery={sdsQuery} setSdsQuery={setSdsQuery} />
          <EmergencyRoomsSection area={area} setArea={setArea} />
        </>
      )}
    </UiSurface>
  );
}
