// admin-ui-standard: v1
// Launcher bar inside EstimateToolViewV2's Rodent Exclusion section: opens Exclusion Studio,
// summarizes confirmed runs/pins, lets staff hide or clear the customer diagram, and launches Driveway Present Mode.
import { useState } from 'react';
import ExclusionStudioModal from './ExclusionStudioModal';
import DrivewayPresentModal from './DrivewayPresentModal';
import { Button, UiSurface, useConfirmDialog } from '../../ui';
import { clearStudioDraftOffline, loadStudioDraftOffline } from '../../../lib/exclusionStudioModel';
export const normalizeStudioState = (raw) => (raw && typeof raw === 'object' ? raw : null);
export const studioSaveField = (studio) => (studio !== null ? { exclusionStudio: studio } : {});
export const isStudioSaveCurrent = (curForm, savForm, curRev, savRev) => JSON.stringify(curForm) === savForm && curRev === savRev;
const studioWorkKey = (s) => JSON.stringify([s?.runs || [], s?.pins || []]);
export const markStudioDraftsSynced = (ok, id, addr, studio) => (ok && studio ? Promise.all([id, `addr:${String(addr || 'draft').trim().toLowerCase() || 'draft'}`].filter(Boolean).map(async (k) => { const d = await loadStudioDraftOffline(k); if (d && studioWorkKey(d) === studioWorkKey(studio)) await clearStudioDraftOffline(k); })) : null);

const STUDIO_FORM_FIELDS = [
  ['meshSoftLF', 'exclMeshSoftLF', true],
  ['meshConcreteLF', 'exclMeshConcreteLF', true],
  ['standardWireMeshPoints', 'exclStandardWireMesh', false],
  ['advancedWireMeshPoints', 'exclAdvancedWireMesh', false],
  ['standardBirdBoxes', 'exclStandardBirdBox', false],
  ['tileHighBirdBoxes', 'exclTileHighBirdBox', false],
  ['customBirdBoxes', 'exclCustomBirdBox', false],
];

export function applyStudioPricingToForm(prevForm, pricingInputs = {}) {
  const barrel = Number(pricingInputs.barrelEaveFt || 0);
  const next = { ...prevForm, ...(barrel > 0 ? { exclRoofStyle: 'barrel_tile', exclBarrelEaveFt: String(barrel) } : { exclBarrelEaveFt: '' }) };
  for (const [src, dst, ceil] of STUDIO_FORM_FIELDS) {
    const raw = Number(pricingInputs[src] || 0);
    const val = ceil ? Math.ceil(raw) : raw;
    next[dst] = val > 0 ? String(val) : '';
  }
  return next;
}

const tokenFromViewUrl = (url) => { const m = /\/estimate\/([^/?#]+)/.exec(String(url || '')); return m ? decodeURIComponent(m[1]) : null; };
const currentPricingFromForm = (f = {}) => ({
  barrelEaveFt: f.exclRoofStyle === 'barrel_tile' ? Number(f.exclBarrelEaveFt || 0) : 0,
  meshSoftLF: Number(f.exclMeshSoftLF || 0), meshConcreteLF: Number(f.exclMeshConcreteLF || 0),
  standardWireMeshPoints: Number(f.exclStandardWireMesh || 0), advancedWireMeshPoints: Number(f.exclAdvancedWireMesh || 0),
  standardBirdBoxes: Number(f.exclStandardBirdBox || 0), tileHighBirdBoxes: Number(f.exclTileHighBirdBox || 0), customBirdBoxes: Number(f.exclCustomBirdBox || 0),
});
const quoteProfitInputs = (est) => {
  const total = Number(est?.oneTime?.total ?? est?.summary?.oneTimeTotal ?? 0);
  return { quoteTotal: total > 0 ? total : 0, estimatedMinutes: total >= 1500 ? 180 : 120, materialCostEst: Math.round(total * 0.12) };
};
function studioSummary(studio) {
  const runs = Array.isArray(studio?.runs) ? studio.runs.length : 0;
  const pins = Array.isArray(studio?.pins) ? studio.pins.length : 0;
  const hasWork = runs > 0 || pins > 0;
  const hidden = studio?.hideOnEstimate === true;
  const counts = [[runs, 'run'], [pins, 'pin']].filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`);
  const text = hasWork ? [...counts, hidden ? 'hidden on customer quote' : 'shown on customer quote'].join(' · ') : '';
  return { hasWork, hidden, text };
}

const matchingSpot = (meta, address) => (meta && meta.address === address ? meta.roofSpot : null) || {};
function resolveLauncherContext(form, lookupMeta, savedViewUrl, estimateStatus, editMode) {
  const address = String(form && form.address ? form.address : '').trim();
  const spot = matchingSpot(lookupMeta, address);
  const token = tokenFromViewUrl(savedViewUrl);
  const status = estimateStatus || (editMode ? editMode.status : null);
  return { address, lat: spot.lat ?? null, lng: spot.lng ?? null, county: spot.county || '', token, canPresent: Boolean(token && status && status !== 'draft') };
}

export default function ExclusionStudioLauncher({ spotPrice = null, boxRates, form, estimate, estimateId, estimateStatus, editMode, savedViewUrl, lookupMeta, studio, onStudioChange, onApplyForm }) {
  const [studioOpen, setStudioOpen] = useState(false); const [presentOpen, setPresentOpen] = useState(false);
  const ctx = resolveLauncherContext(form, lookupMeta, savedViewUrl, estimateStatus, editMode);
  const { hasWork, hidden, text } = studioSummary(studio);
  const [confirm, confirmDialog] = useConfirmDialog();
  const handleDelete = async () => {
    if (!(await confirm('Delete this drawing? The quote keeps its footage and entry points.', { confirmLabel: 'Delete drawing' }))) return;
    await clearStudioDraftOffline(estimateId || `addr:${(ctx.address || 'draft').toLowerCase()}`); onStudioChange?.({ clear: true });
  };
  return (
    <UiSurface density="comfortable" data-testid="exclusion-studio-launcher" className="space-y-2 rounded-[14px] border-hairline border-zinc-200 bg-white p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-16 font-semibold text-ink-primary">Exclusion Studio</div>
          {text ? <div className="text-14 text-ink-secondary">{text}</div> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => setStudioOpen(true)}>{hasWork ? 'Edit' : 'Open'}</Button>
          {ctx.token ? <Button disabled={!ctx.canPresent} onClick={() => setPresentOpen(true)}>{ctx.canPresent ? 'Present' : 'Send quote to present'}</Button> : null}
        </div>
      </div>
      {hasWork ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="row" onClick={() => onStudioChange?.({ ...studio, hideOnEstimate: !hidden })}>{hidden ? 'Show diagram' : 'Hide diagram'}</Button>
          <Button variant="ghost" onClick={handleDelete}>Delete drawing</Button>
        </div>
      ) : null}
      {confirmDialog}
      <ExclusionStudioModal spotPrice={spotPrice} boxRates={boxRates} open={studioOpen} estimateId={estimateId} address={ctx.address} lat={ctx.lat} lng={ctx.lng} county={ctx.county} initialStudio={studio} currentPricingInputs={currentPricingFromForm(form)} quoteEstimate={quoteProfitInputs(estimate)} onClose={() => setStudioOpen(false)} onApply={({ studio: nextStudio, pricingInputs }) => { onStudioChange?.(nextStudio); onApplyForm?.(pricingInputs); }} />
      <DrivewayPresentModal open={presentOpen} estimateToken={ctx.token} address={ctx.address} onClose={() => setPresentOpen(false)} />
    </UiSurface>
  );
}
