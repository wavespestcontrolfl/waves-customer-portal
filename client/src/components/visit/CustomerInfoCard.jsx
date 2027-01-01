// "Customer info" on a visit (server/services/visit-customer-info.js): what is on file for the sprinklers and the pets, then
// an editor for each. One card for the technician's Visit Brief, the admin Job tab and the lawn finish form (sprinklers
// only). Staff only; nothing here is sent to the customer. `request(path, options)` is the caller's own staff fetch: it
// throws an Error with .status and the refusal body as .details or .body. Styled like HomeNoteSection beside it: inline,
// with the field tokens and their light fallbacks, because it also sits on screens with their own button sizes.
import { useCallback, useEffect, useRef, useState } from 'react';
import { CONTROLLER_BRANDS, CONTROLLER_MODELS, DAY_KEYS } from '@waves/irrigation-runtime';
import { Button, SwitchRow } from '../ui';
import SecondContactSection from './SecondContactSection';
import { C, FactRows, SectionButton, SectionHead, Labeled, btnRow as rowStyle, frameStyle, headingStyle, inputStyle, isBlank, mutedStyle, onFile, primaryBtn, quietBtn } from './visitCardParts';

const PET_KINDS = [
  ['Dog', 'Dog'], ['Cat', 'Cat'], ['Birds', 'Chickens or other birds'], ['Grass eater', 'Grass eater (rabbit, tortoise)'],
  ['Fish pond', 'Fish pond'], ['Beehives', 'Beehives'], ['Other', 'Other pet'],
];
const SPRINKLER_LABELS = {
  irrigationInchesPerWeek: 'Inches per week',
  irrigationRunMinutes: 'Minutes per zone',
  irrigationZones: 'Zones',
  irrigationControllerBrand: 'Timer brand',
  irrigationControllerModel: 'Timer model',
  wateringDays: 'Watering days',
};

const OLD_HOME = 'These are from the customer\'s old home. Check the timer here and update them.';
const CHECKED_HERE = 'I checked the timer here. The numbers I did not change are right.';

const plain = (text) => String(text || '').trim();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Sprinklers ─────────────────────────────────────────────

function sprinklerRows(s) {
  const timer = [CONTROLLER_BRANDS[s.irrigationControllerBrand], CONTROLLER_MODELS[s.irrigationControllerModel]].filter(Boolean).join(' ');
  return [
    ...(s.showInches ? [['Inches per week', s.irrigationInchesPerWeek]] : []),
    ['Minutes per zone', s.irrigationRunMinutes],
    ['Zones', s.irrigationZones],
    ['Timer', timer],
    ['Watering days', s.wateringDays.join(', ')],
  ];
}

const sprinklerDraft = (s) => Object.fromEntries(Object.keys(SPRINKLER_LABELS)
  .filter((field) => field !== 'irrigationInchesPerWeek' || s.showInches)
  .map((field) => [field, field === 'wateringDays' ? s.wateringDays : String(s[field] ?? '')]));

const savedText = (field, value) => ({ irrigationControllerBrand: CONTROLLER_BRANDS, irrigationControllerModel: CONTROLLER_MODELS }[field]?.[value] || [].concat(value).join(', '));

// Only what the person changed is sent; an emptied field is a removal, which asks first.
function sprinklerSave({ checkedHere, ...draft }, s) {
  const saved = sprinklerDraft(s);
  const changes = {};
  const clear = [];
  for (const [field, value] of Object.entries(draft)) {
    // Sending a number again confirms it for this home, so an unchanged one goes only when the person says they checked it.
    if (same(value, saved[field]) && !(checkedHere && !isBlank(value))) continue;
    if (isBlank(value)) clear.push(field);
    else changes[field] = value;
  }
  // Another brand has no Hunter model: that goes with the brand and is not a separate removal.
  const brandChanged = 'irrigationControllerBrand' in changes || clear.includes('irrigationControllerBrand');
  return { changes, clear, removes: clear.filter((f) => !(brandChanged && f === 'irrigationControllerModel')).map((f) => `${SPRINKLER_LABELS[f].toLowerCase()} (${savedText(f, saved[f])})`) };
}

function DayPicker({ value, disabled, onChange }) {
  const toggle = (day) => onChange(DAY_KEYS.filter((d) => (d === day ? !value.includes(d) : value.includes(d))));
  return (
    <div role="group" aria-label="Watering days">
      <span style={{ display: 'block', fontSize: 14, color: C.text, marginBottom: 4 }}>Watering days</span>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 4 }}>
        {DAY_KEYS.map((day) => (
          <Button key={day} density="touch" className="min-w-0 !px-0" aria-pressed={value.includes(day)} disabled={disabled} onClick={() => toggle(day)}>
            {day}
          </Button>
        ))}
      </div>
    </div>
  );
}

// The lawn sheet's sprinklers (owner 2027-01-01: "numbers that they can fill in"): open boxes that save as each is left, and days that save
// on a tap. An emptied number goes back to what is on file: nothing here removes one.
const BOXES = ['irrigationRunMinutes', 'irrigationZones'];
const boxesOf = (s) => Object.fromEntries([...BOXES, 'wateringDays'].map((field) => [field, sprinklerDraft(s)[field]]));

function SprinklerBoxes({ info, locked, save }) {
  const facts = info.sprinklers;
  // Only what was touched here, over what is on file: a number nobody touched is never sent.
  const [edits, setEdits] = useState({});
  const draft = { ...boxesOf(facts), ...edits };
  const [error, setError] = useState('');
  // What was left or tapped, waiting to be saved. One save at a time: the next goes out against the facts the last one answered with.
  const [waiting, setWaiting] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!waiting || busy) return;
    setWaiting(null);
    const done = () => setEdits((now) => Object.fromEntries(Object.entries(now).filter(([field, value]) => !same(value, waiting[field]))));
    const { changes, clear } = sprinklerSave({ ...boxesOf(facts), ...waiting }, facts);
    if (!Object.keys(changes).length && !clear.length) { done(); return; }
    setBusy(true);
    setError('');
    save({ section: 'sprinklers', customerId: info.customerId, version: facts.version, changes, clear }).then((failure) => {
      if (!failure) done();
      else if (failure.changed) {
        setEdits({});
        setWaiting(null);
        setError('Not saved. Someone else changed the sprinklers first. Enter yours again.');
      } else setError(failure.error);
      setBusy(false);
    });
  }, [waiting, busy, facts, info.customerId, save]);
  const commit = (next) => { setEdits(next); setWaiting(next); };
  const leave = (field) => commit(Object.fromEntries(Object.entries(edits).filter(([key, value]) => key !== field || !isBlank(value))));
  const number = (field, props) => (
    <Labeled label={SPRINKLER_LABELS[field]}>
      <input type="number" inputMode="numeric" step={1} value={draft[field]} disabled={locked} onChange={(e) => setEdits({ ...edits, [field]: e.target.value })} onBlur={() => leave(field)} style={inputStyle} {...props} />
    </Labeled>
  );
  return (
    <section aria-label="Sprinklers">
      <SectionHead title="Sprinklers" />
      {facts.fromLastHome && <p style={{ ...mutedStyle, color: C.amber }}>{OLD_HOME}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, margin: '8px 0 10px' }}>
        {number('irrigationRunMinutes', { min: 1, max: 240 })}
        {number('irrigationZones', { min: 0, max: 100 })}
      </div>
      <DayPicker value={draft.wateringDays} disabled={locked} onChange={(wateringDays) => commit({ ...edits, wateringDays })} />
      {facts.fromLastHome && facts.canConfirm && (
        <SwitchRow label={CHECKED_HERE} checked={!!draft.checkedHere} disabled={locked} onChange={(checkedHere) => commit({ ...edits, checkedHere })} />
      )}
      {error && <p role="alert" style={{ ...mutedStyle, color: C.red }}>{error}</p>}
    </section>
  );
}

function SprinklerEditor({ draft, setDraft, disabled, facts }) {
  const set = (field, value) => setDraft({ ...draft, [field]: value });
  const setBrand = (brand) => setDraft({ ...draft, irrigationControllerBrand: brand, irrigationControllerModel: '' });
  const number = (field, props) => (
    <Labeled label={SPRINKLER_LABELS[field]}>
      <input type="number" value={draft[field]} disabled={disabled} onChange={(e) => set(field, e.target.value)} style={inputStyle} {...props} />
    </Labeled>
  );
  const pick = (field, options, onPick) => (
    <Labeled label={SPRINKLER_LABELS[field]}>
      <select value={draft[field]} disabled={disabled} onChange={(e) => onPick(e.target.value)} style={inputStyle}>
        <option value="">Not on file</option>
        {Object.entries(options).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </Labeled>
  );
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, marginTop: 8 }}>
      {'irrigationInchesPerWeek' in draft && number('irrigationInchesPerWeek', { inputMode: 'decimal', min: 0, max: 5, step: 0.01 })}
      {number('irrigationRunMinutes', { inputMode: 'numeric', min: 1, max: 240, step: 1 })}
      {number('irrigationZones', { inputMode: 'numeric', min: 0, max: 100, step: 1 })}
      {pick('irrigationControllerBrand', CONTROLLER_BRANDS, setBrand)}
      {draft.irrigationControllerBrand === 'hunter' && pick('irrigationControllerModel', CONTROLLER_MODELS, (v) => set('irrigationControllerModel', v))}
      <div style={{ gridColumn: '1 / -1' }}>
        <DayPicker value={draft.wateringDays} disabled={disabled} onChange={(days) => set('wateringDays', days)} />
      </div>
      {facts.fromLastHome && facts.canConfirm && (
        <div style={{ gridColumn: '1 / -1' }}>
          <SwitchRow label={CHECKED_HERE} checked={draft.checkedHere} disabled={disabled} onChange={(on) => set('checkedHere', on)} />
        </div>
      )}
    </div>
  );
}

// ── Pets ───────────────────────────────────────────────────

const kindLabel = (type) => (PET_KINDS.find(([value]) => value.toLowerCase() === type.toLowerCase()) || [null, type])[1];
function petLine(pet) {
  return [pet.name, pet.type && kindLabel(pet.type), pet.breed].filter(Boolean).join(' · ') || 'No name or kind yet';
}

const petRows = (p) => [
  ['On visit day', p.petsSecuredPlan],
  ['How many', p.pets.length || null],
  ...p.pets.map((pet, i) => [`Pet ${i + 1}`, petLine(pet)]),
  ...(p.petDetails ? [['Note on file', p.petDetails]] : []),
];

// Each row remembers which saved pet it is (`from`), so the server keeps that pet's breed and other details.
const petDraft = (p) => ({ pets: p.pets.map(({ name, type }, from) => ({ from, name, type })), petsSecuredPlan: p.petsSecuredPlan });

const petLabel = (pet, i) => plain(pet.name) || `pet ${i + 1}`;
// An emptied name or kind is a removal: the row says so, because a blank alone keeps what is saved.
function petRow({ from, name, type }, saved) {
  const was = saved[from] || {};
  const clear = [['name', name], ['type', type]].filter(([field, value]) => plain(was[field]) && !plain(value)).map(([field]) => field);
  return { from, name, type, ...(clear.length ? { clear } : {}) };
}
function petRemovals(rows, saved) {
  const gone = saved.filter((pet) => !rows.some((row) => row.from === pet.from)).map((pet) => petLabel(pet, pet.from));
  const emptied = rows.flatMap((row) => (row.clear || []).map((field) => `the ${field === 'name' ? 'name' : 'kind'} of ${petLabel(saved[row.from], row.from)}`));
  return [...gone, ...emptied];
}

function petSave(draft, p) {
  const saved = petDraft(p);
  const changes = {};
  const clear = [];
  const removes = [];
  if (!draft.pets.length && (saved.pets.length || draft.noPets)) {
    clear.push('pets');
    removes.push('all pets');
    if (p.petDetails) removes.push(`the note “${p.petDetails}”`);
    if (p.petsSecuredPlan) removes.push('the visit-day plan');
    return { changes, clear, removes };
  }
  if (!same(draft.pets, saved.pets)) {
    changes.pets = draft.pets.map((pet) => petRow(pet, saved.pets));
    removes.push(...petRemovals(changes.pets, saved.pets));
  }
  if (plain(draft.petsSecuredPlan) !== p.petsSecuredPlan) {
    if (plain(draft.petsSecuredPlan)) changes.petsSecuredPlan = plain(draft.petsSecuredPlan);
    else { clear.push('petsSecuredPlan'); removes.push('the visit-day plan'); }
  }
  return { changes, clear, removes };
}

function PetEditor({ draft, setDraft, disabled, facts }) {
  const setPet = (i, patch) => setDraft({ ...draft, pets: draft.pets.map((pet, n) => (n === i ? { ...pet, ...patch } : pet)) });
  return (
    <div style={{ marginTop: 8 }}>
      {draft.pets.map((pet, i) => (
        <div key={pet.from ?? `new-${pet.added}`} role="group" aria-label={`Pet ${i + 1}`} style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, marginBottom: 10, borderBottom: `1px solid ${C.border}` }}>
          <Labeled label={`Pet ${i + 1} name`}>
            <input type="text" maxLength={60} value={pet.name} disabled={disabled} onChange={(e) => setPet(i, { name: e.target.value })} style={inputStyle} />
          </Labeled>
          <Labeled label="Kind">
            <select value={pet.type} disabled={disabled} onChange={(e) => setPet(i, { type: e.target.value })} style={inputStyle}>
              <option value="">Not on file</option>
              {pet.type && !PET_KINDS.some(([value]) => value === pet.type) && <option value={pet.type}>{pet.type}</option>}
              {PET_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Labeled>
          <button type="button" disabled={disabled} aria-label={`Remove pet ${i + 1}`} onClick={() => setDraft({ ...draft, pets: draft.pets.filter((_, n) => n !== i) })} style={{ ...quietBtn, gridColumn: '1 / -1', justifySelf: 'end', padding: '8px 4px', marginTop: -6, color: C.muted }}>Remove</button>
        </div>
      ))}
      <button type="button" disabled={disabled || draft.pets.length >= 20} onClick={() => setDraft({ ...draft, pets: [...draft.pets, { from: null, added: Date.now(), name: '', type: '' }] })} style={{ ...primaryBtn, marginBottom: 10 }}>Add a pet</button>
      {/* A note with no pets listed has no row to remove. */}
      {!facts.pets.length && !draft.pets.length && facts.petDetails && (
        <SwitchRow label="No pets here" checked={draft.noPets} disabled={disabled} onChange={(noPets) => setDraft({ ...draft, noPets })} />
      )}
      <Labeled label="Where are the pets on visit day?">
        <textarea rows={2} maxLength={2000} value={draft.petsSecuredPlan} disabled={disabled} placeholder="e.g. Dogs stay inside until we leave" onChange={(e) => setDraft({ ...draft, petsSecuredPlan: e.target.value })} style={{ ...inputStyle, resize: 'vertical' }} />
      </Labeled>
    </div>
  );
}

// ── The card ───────────────────────────────────────────────

const SECTIONS = {
  sprinklers: { title: 'Sprinklers', rows: sprinklerRows, toDraft: sprinklerDraft, toSave: sprinklerSave, Editor: SprinklerEditor },
  pets: { title: 'Pets', rows: petRows, toDraft: petDraft, toSave: petSave, Editor: PetEditor },
};
const IDLE = { busy: false, error: '', confirming: null };

function RemoveCheck({ removes, disabled, onYes, onNo }) {
  return (
    <div role="alert" style={{ marginTop: 10, padding: 10, borderRadius: 'var(--corner-control, 4px)', border: `1px solid ${C.border}`, background: C.card }}>
      <p style={{ ...mutedStyle, margin: 0, color: C.text }}>This removes {removes.join(' and ')} from the file.</p>
      <div style={rowStyle}>
        <button type="button" disabled={disabled} onClick={onYes} style={{ ...primaryBtn, opacity: disabled ? 0.6 : 1 }}>Remove and save</button>
        <button type="button" onClick={onNo} style={quietBtn}>Go back</button>
      </div>
    </div>
  );
}

function SectionEditor({ name, info, locked, save, onClose }) {
  const { title, toDraft, toSave, Editor } = SECTIONS[name];
  // What this editor was opened on. Saving the other section refreshes `info`; this draft must still be judged, and its
  // version sent, against the facts the person saw.
  const [opened] = useState(info);
  const facts = opened[name];
  const [draft, setDraft] = useState(() => toDraft(facts));
  const [state, setState] = useState(IDLE);
  const blocked = state.busy || locked;

  async function submit(confirmed) {
    if (blocked) return undefined;
    const { changes, clear, removes } = toSave(draft, facts);
    if (!Object.keys(changes).length && !clear.length) return onClose('');
    if (removes.length && !confirmed) return setState({ ...IDLE, confirming: removes });
    setState({ ...IDLE, busy: true });
    const failure = await save({ section: name, customerId: opened.customerId, version: facts.version, changes, clear });
    if (!failure) return onClose('Saved.');
    if (failure.changed) return onClose(`Not saved. Someone else changed the ${title.toLowerCase()} first. This is what is on file now. Tap Edit to try again.`, true);
    return setState({ ...IDLE, error: failure.error });
  }

  return (
    <>
      <Editor draft={draft} setDraft={(next) => { setDraft(next); setState(IDLE); }} disabled={blocked} facts={facts} />
      {state.confirming ? <RemoveCheck removes={state.confirming} disabled={blocked} onYes={() => submit(true)} onNo={() => setState(IDLE)} /> : (
        <div style={rowStyle}>
          <button type="button" disabled={blocked} onClick={() => submit(false)} style={{ ...primaryBtn, opacity: blocked ? 0.6 : 1 }}>{state.busy ? 'Saving…' : `Save ${title.toLowerCase()}`}</button>
          <button type="button" disabled={state.busy} onClick={() => onClose('')} style={quietBtn}>Cancel</button>
        </div>
      )}
      {state.error && <p role="alert" style={{ ...mutedStyle, color: C.red }}>{state.error}</p>}
    </>
  );
}

function InfoSection({ name, info, locked, save }) {
  const { title, rows } = SECTIONS[name];
  const facts = rows(info[name]);
  const act = onFile(facts).length ? 'Edit' : 'Add';
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState(null);
  const canEdit = info.editable && !locked && !editing;
  return (
    <section aria-label={title}>
      <SectionHead title={title}>
        {canEdit && <SectionButton aria-label={`${act} ${title.toLowerCase()}`} onClick={() => { setNotice(null); setEditing(true); }}>{act}</SectionButton>}
      </SectionHead>
      {notice && <p role={notice.warn ? 'alert' : 'status'} style={{ ...mutedStyle, color: notice.warn ? C.amber : C.muted }}>{notice.text}</p>}
      {info[name].fromLastHome && <p style={{ ...mutedStyle, color: C.amber }}>{OLD_HOME}</p>}
      {editing
        ? <SectionEditor name={name} info={info} locked={locked} save={save} onClose={(text, warn) => { setEditing(false); setNotice(text ? { text, warn } : null); }} />
        : <FactRows rows={facts} />}
    </section>
  );
}

const ALL_SECTIONS = ['sprinklers', 'pets', 'contact'];

function viewOf(status, info, customerId) {
  const moved = customerId && info?.customerId && String(info.customerId) !== String(customerId);
  return status === 'ready' && moved ? 'moved' : status;
}

// `bare`: no box or title, under a row that already names it. One section alone needs no title over its own name.
const Frame = ({ bare, titled, style, children }) => (
  <div data-testid="customer-info-card" style={{ ...(!bare && frameStyle), ...style }}>
    {!bare && titled && <div style={{ ...headingStyle, fontWeight: 600 }}>Customer info</div>}
    {children}
  </div>
);

// Mount it with key={serviceId}: another visit is another card, and a draft never follows to it. `onChanged` runs when
// the facts on file are newer than what the screen around the card was read with, so its own pet lines can be read again.
// `boxes`: the sprinklers as open boxes, on the lawn sheet.
// `customerId` is the customer that screen names: a visit since moved to another customer shows and saves nothing here.
export default function CustomerInfoCard({ request, serviceId, customerId, sections = ALL_SECTIONS, boxes = false, locked = false, bare, onChanged, style }) {
  const [info, setInfo] = useState(null);
  const [status, setStatus] = useState('loading');
  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const out = await request(`/admin/visit-customer-info/${serviceId}`);
      setInfo(out?.info || null);
      setStatus(out?.info ? 'ready' : 'error');
    } catch (err) {
      setStatus([403, 404].includes(err?.status) ? 'none' : 'error');
    }
  }, [request, serviceId]);
  useEffect(() => { if (request && serviceId) load(); }, [request, serviceId, customerId, load]);

  // null when saved; { changed } when the facts moved underneath (the card then shows the current ones); else { error }.
  const sendSave = useCallback(async (body) => {
    try {
      const out = await request(`/admin/visit-customer-info/${serviceId}`, { method: 'PUT', body: JSON.stringify(body) });
      if (!out?.info) return { error: 'Could not confirm the save. Reload the visit and check.' };
      setInfo(out.info);
      onChanged?.();
      return null;
    } catch (err) {
      const refused = err?.details || err?.body || {};
      if (refused.code === 'info_changed' && refused.info) {
        setInfo(refused.info);
        onChanged?.();
        return { changed: true };
      }
      return { error: String(err?.message || 'Could not save.').slice(0, 200) };
    }
  }, [request, serviceId, onChanged]);

  // One at a time: each answer holds every section, so an earlier save's answer must not land after a later one's.
  const lastSave = useRef(Promise.resolve());
  const save = useCallback((body) => {
    lastSave.current = lastSave.current.then(() => sendSave(body));
    return lastSave.current;
  }, [sendSave]);

  if (!request || !serviceId || status === 'none') return null;
  const view = viewOf(status, info, customerId);
  return (
    <Frame bare={bare} titled={sections.length > 1} style={style}>
      {view === 'loading' && <p style={mutedStyle}>Loading…</p>}
      {view === 'error' && (
        <p style={{ ...mutedStyle, color: C.red }}>
          Couldn&apos;t load this. <button type="button" onClick={load} style={{ ...primaryBtn, marginLeft: 8 }}>Load again</button>
        </p>
      )}
      {view === 'moved' && <p role="alert" style={{ ...mutedStyle, color: C.red }}>This visit now belongs to another customer. Reload the page and open it again.</p>}
      {view === 'ready' && (
        <>
          {info.reason && <p style={mutedStyle}>{info.reason}</p>}
          {info.secondHome && <p style={mutedStyle}>Sprinklers and pets here are for this home only, not the customer&apos;s main home.{sections.includes('contact') && ' The second contact is for the whole account.'}</p>}
          {sections.filter((name) => info[name]).map((name) => (boxes && info.editable && name === 'sprinklers'
            ? <SprinklerBoxes key={name} info={info} locked={locked} save={save} />
            : <InfoSection key={name} name={name} info={info} locked={locked} save={save} />))}
          {sections.includes('contact') && <SecondContactSection key={info.customerId} request={request} serviceId={serviceId} customerId={info.customerId} onMoved={load} />}
        </>
      )}
    </Frame>
  );
}
