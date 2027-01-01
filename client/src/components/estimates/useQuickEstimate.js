import { useEffect, useMemo, useRef, useState } from 'react';
import { offeredServices, openQuestion, selectedServices, serviceAt, serviceByKey } from '../../lib/estimateServiceCatalog';
import { readEstimateSpeech } from '../../lib/estimateSpeech';

// What the quick estimate screen knows on top of the estimate form (`tool`, from EstimateToolViewV2):
// which questions are still open, what was heard but not understood, and the last thing removed.
// Prices always come from the tool's own Generate, so this screen and the full form cannot disagree.

const FLEA_OUTSIDE = 'svcFleaExterior';
const hasHomeSize = (form) => Number(form.homeSqFt) > 0;
const hasLawnSize = (tool) => Number(tool.form.lotSqFt) > 0 || tool.lawnSqFt > 0;

// Priced from their own inputs when they are the only service (lib/estimate-footprint.js). Everything else needs the
// home or the lot: Generate refuses without one of them, also when the lawn was measured.
const PRICED_ALONE = new Set(['svcBedbug', 'svcBeetle', 'svcPreslab', 'svcBoracare', 'svcFoamRecurring', 'svcBedWeedPlan', 'svcMisting', 'svcFireAnt', 'svcTickControl', 'svcPlugging']);
// A vehicle's cockroach treatment is one flat price; a home's reads the home.
const isVehicle = (tool, service) => service.key === 'svcRoach' && tool.form.roachPlace === 'VEHICLE' && !tool.commercial;
const pricedAlone = (tool, service) => PRICED_ALONE.has(service.key) || isVehicle(tool, service);
const needsFootprint = (tool, services) => services.length > 1 || (services.length === 1 && !pricedAlone(tool, services[0]));

// Asked once the lookup is over. A saved estimate has none (`onFile`), so it asks once its price is gone.
function sizeQuestion(tool, services, onFile) {
  const { type } = tool.lookupStatus;
  if (type === 'loading' || (type === '' && !(onFile && !tool.estimate))) return null;
  if (services.some((service) => service.size === 'home' && !isVehicle(tool, service)) && !hasHomeSize(tool.form)) return { field: 'homeSqFt', label: `How many sq ft is the ${tool.commercial ? 'building' : 'home'}?`, number: true };
  if (needsFootprint(tool, services) && !hasHomeSize(tool.form) && !(Number(tool.form.lotSqFt) > 0)) return { field: 'lotSqFt', label: 'How many sq ft is the lot?', number: true };
  if (services.some((service) => service.size === 'lawn') && !hasLawnSize(tool)) return { field: 'measuredTurfSf', label: 'How many sq ft is the lawn?', number: true };
  return null;
}

// The first thing that must be answered before there is a price.
function firstQuestion(tool, services, { fresh, answered }, onFile) {
  // A question the form already fills with a guess is asked only for a service added on this screen.
  const settled = { has: (id) => !fresh.has(id.split('.')[0]) || answered.has(id) };
  for (const service of services) {
    const question = openQuestion(service, tool.form, settled);
    if (question) return { service, ...question };
  }
  return sizeQuestion(tool, services, onFile);
}

// A saved estimate keeps the sizes it was saved with. It looks the property up only at a new address, or when a service
// is added and it has no size at all.
function useSizesOnFile(tool, fresh) {
  const [openedAt] = useState(() => (tool.editMode ? tool.form.address : null));
  const sized = hasHomeSize(tool.form) || Number(tool.form.lotSqFt) > 0;
  return openedAt !== null && openedAt === tool.form.address && (sized || !fresh.size);
}

// Look up the property once somebody picked a service: the lookup costs money, so opening the screen does not start one.
function usePropertyLookup(tool, services, onFile) {
  const wanted = !onFile && services.length > 0 && !tool.busy && Boolean(tool.form.address?.trim()) && !tool.hasProfile && tool.lookupStatus.type === '';
  const lookup = useRef(tool.lookup);
  lookup.current = tool.lookup;
  useEffect(() => { if (wanted) void lookup.current(); }, [wanted, tool.form.address]);
}

const priceBusy = (tool) => tool.busy || tool.lookupStatus.type === 'loading';

// Prices the estimate by itself once nothing is open. One set of answers is tried once (twice when an edit
// overtook the first try); after that the screen shows what went wrong with Try again.
function useAutoPrice(tool, ready) {
  const tried = useRef({ on: '', times: 0 });
  const [problem, setProblem] = useState(null);
  const on = JSON.stringify(tool.form);
  const run = async () => {
    if (tried.current.on !== on) tried.current = { on, times: 0 };
    tried.current.times += 1;
    let told = '';
    const result = await tool.generate({ tell: (message) => { told = message; } });
    setProblem(result ? null : told && { on, text: told });
    if (told) tried.current.times = 2;
  };
  const wanted = ready && !tool.estimate && !priceBusy(tool) && !(tried.current.on === on && tried.current.times >= 2);
  useEffect(() => { if (wanted) void run(); });
  return {
    problem: !tool.estimate && problem?.on === on ? problem.text : '',
    retry: () => { tried.current = { on: '', times: 0 }; setProblem(null); },
  };
}

const previewUrl = (viewUrl) => `${viewUrl}${viewUrl.includes('?') ? '&' : '?'}adminPreview=1`;

// The page Preview shows while it saves: our logo, never a blank page. From a blank page an iPhone hands our estimate
// link to the customer app, which has no staff sign-in and says "Estimate unavailable". From a page already on our
// site, the link stays in Waves Admin.
const PREVIEW_WAIT_PAGE = '/waves-logo-ui.png';
async function onOurSite(page) {
  for (let tries = 0; tries < 100 && !page.closed; tries += 1) {
    if (page.location.host === window.location.host) return true;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  return false;
}

// Preview and Send both save first. Send then waits one render, for the saved version to be the one on screen.
function useFinish(tool) {
  const [sendNext, setSendNext] = useState(false);
  const canSend = sendNext && Boolean(tool.savedId) && !tool.saving;
  const send = useRef(tool.send);
  send.current = tool.send;
  useEffect(() => {
    if (!canSend) return;
    setSendNext(false);
    void send.current();
  }, [canSend]);
  // An edit made while it was saving, or right after, leaves no saved version of what is on screen: Send has to be tapped again.
  const overtaken = sendNext && !tool.saving && !tool.savedId;
  useEffect(() => { if (overtaken) setSendNext(false); }, [overtaken]);
  return {
    send: async () => {
      if (!tool.savedId && !(await tool.save())) return;
      setSendNext(true);
    },
    preview: async () => {
      if (!tool.savedId && tool.isLive && !(await tool.ask('The customer already has this estimate. Preview saves your changes to it.', { confirmLabel: 'Save and preview' }))) return;
      if (tool.savedId) { window.open(previewUrl(tool.savedViewUrl), '_blank', 'noopener,noreferrer'); return; }
      // Opened before the save: a phone blocks a page that opens later than the tap.
      const page = window.open(PREVIEW_WAIT_PAGE, '_blank');
      if (page) page.opener = null;
      const viewUrl = (await tool.save())?.viewUrl;
      if (!viewUrl) { page?.close(); return; }
      if (!page) { window.open(previewUrl(viewUrl), '_blank', 'noopener,noreferrer'); return; }
      // Still blank after the wait: close it. The estimate is saved, so the next tap opens it directly.
      if (await onOurSite(page)) page.location.replace(previewUrl(viewUrl)); else page.close();
    },
  };
}

function setCommercial(tool, on) {
  tool.set('isCommercial', on ? 'YES' : 'NO');
  // The property type alone also makes it commercial.
  if (!on && tool.form.propertyType === 'Commercial') tool.set('propertyType', 'Single Family');
}

function useServiceEdits(tool) {
  const { form, toggle, set } = tool;
  const [fresh, setFresh] = useState(() => new Set());
  const [answered, setAnswered] = useState(() => new Set());
  const [removed, setRemoved] = useState(null);

  const answer = (key, values) => {
    for (const [field, value] of Object.entries(values)) if (form[field] !== value) set(field, value);
    setAnswered((now) => new Set([...now, ...Object.keys(values).map((field) => `${key}.${field}`)]));
  };
  const isOn = (key) => form[key] === true || (key === 'svcFlea' && form[FLEA_OUTSIDE] === true);
  const add = (key, values = {}) => {
    if (!isOn(key)) {
      toggle(key);
      setFresh((now) => new Set([...now, key]));
      setAnswered((now) => new Set([...now].filter((id) => !id.startsWith(`${key}.`))));
    }
    answer(key, values);
    setRemoved(null);
  };
  const remove = (key) => {
    if (form[key]) toggle(key);
    else if (key === 'svcFlea' && form[FLEA_OUTSIDE]) toggle(FLEA_OUTSIDE);
    else return;
    const wasOutsideOnly = key === 'svcFlea' && !form.svcFlea;
    setRemoved({ label: serviceByKey(key).label, undo: () => { toggle(wasOutsideOnly ? FLEA_OUTSIDE : key); if (form.svcFlea && form[FLEA_OUTSIDE]) toggle(FLEA_OUTSIDE); } });
  };
  return { fresh, answered, answer, add, remove, removed, setRemoved };
}

export default function useQuickEstimate(tool) {
  const [issues, setIssues] = useState([]);
  const edits = useServiceEdits(tool);
  const services = selectedServices(tool.form, tool.commercial);
  const offered = useMemo(() => offeredServices(tool.flags, tool.form), [tool.flags, tool.form]);
  const given = tool.form.manualDiscountType !== 'NONE' ? tool.form.manualDiscountPreset : '';
  // A discount this person cannot give or keep (the office typed it, or it left the list).
  const foreignDiscount = tool.discountsReady && !tool.canCustomDiscount && tool.form.manualDiscountType !== 'NONE' && !tool.discounts.some((row) => row.discount_key === given);

  const setDiscount = async (key) => {
    const before = given;
    const saidWhy = tool.form.manualDiscountInternalReason;
    const name = tool.discounts.find((row) => row.discount_key === key)?.name;
    const reason = key && tool.everyDiscountNeedsReason ? await tool.ask(`Why give ${name}?`, { input: 'Reason', confirmLabel: before ? 'Change' : 'Add' }) : '';
    if (reason === null) return;
    tool.applyDiscount(key || '', reason);
    edits.setRemoved(!key && before ? { label: tool.form.manualDiscountLabel || 'Discount', undo: () => tool.applyDiscount(before, saidWhy) } : null);
  };

  const hear = (text) => {
    const read = readEstimateSpeech(text, { onEstimate: services.map((s) => s.key), offered: offered.map((s) => s.key), discounts: tool.discounts, commercial: tool.commercial });
    if (read.commercial !== Boolean(tool.commercial)) setCommercial(tool, read.commercial);
    read.remove.forEach(edits.remove);
    read.add.forEach(({ key, set }) => edits.add(key, set));
    if (read.discount !== undefined && (read.discount || given)) setDiscount(read.discount);
    setIssues(read.issues.map((issue, i) => ({ ...issue, id: `${Date.now()}-${i}` })));
    return read;
  };

  const onFile = useSizesOnFile(tool, edits.fresh);
  usePropertyLookup(tool, services, onFile);
  const question = firstQuestion(tool, services, edits, onFile);
  const held = Boolean(question || issues.length || tool.scopeOpen || foreignDiscount);
  const looking = tool.lookupStatus.type === 'loading';
  const settled = onFile || tool.hasProfile || tool.lookupStatus.type === 'ok' || tool.lookupStatus.type === 'err' || !tool.form.address?.trim();
  const price = useAutoPrice(tool, services.length > 0 && !held && settled);
  const finish = useFinish(tool);

  return {
    services, offered, serviceFor: (key) => serviceAt(serviceByKey(key), tool.commercial), hear, issues, question, held, looking, price, finish, given, foreignDiscount, setDiscount,
    settle: (issue) => setIssues((now) => now.filter((row) => row.id !== issue.id)),
    ...edits,
  };
}
