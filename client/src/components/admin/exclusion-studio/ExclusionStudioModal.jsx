// Full-screen mobile-first Exclusion Studio modal: $0 aerial + non-billable starter wall outline,
// tap-2-endpoints work runs & numbered pins with S3 photos, offline autosave, and Apply diff preview.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminPortalShellClass } from '../../tech/fieldPortal';
import { Button, CloseButton, cn } from '../../ui';
import useExclusionStudioState from './useExclusionStudioState';
import StudioCanvas from './StudioCanvas';
import StudioInspectorBar from './StudioInspectorBar';

const TOOLS = [{ key: 'pan', label: 'Pan / Zoom' }, { key: 'barrel_eave', label: 'Barrel Eave' }, { key: 'mesh_soft', label: 'Soft Mesh' }, { key: 'mesh_hard', label: 'Hard Mesh' }, { key: 'pin', label: 'Entry Pin' }];
const SYNC_LABELS = { saved_on_device: 'Saved on this iPhone', syncing: 'Syncing...', synced: 'Synced' };
const DIFF_FIELDS = [
  { key: 'barrelEaveFt', label: 'Barrel Eave (ft)' }, { key: 'meshSoftLF', label: 'Soft Mesh (LF)', ceil: true },
  { key: 'meshConcreteLF', label: 'Hard Mesh (LF)', ceil: true }, { key: 'standardWireMeshPoints', label: 'Standard Entry Points' },
  { key: 'advancedWireMeshPoints', label: 'Roof / High Points' }, { key: 'standardBirdBoxes', label: 'Standard Bird Boxes' },
  { key: 'tileHighBirdBoxes', label: 'Tile / High Bird Boxes' }, { key: 'customBirdBoxes', label: 'Custom Bird Boxes' },
];

function ApplyDiffPreview({ nextInputs, currentInputs, onConfirm, onCancel }) {
  const rows = DIFF_FIELDS.map(({ key, label, ceil }) => {
    const prev = Number(currentInputs?.[key] || 0);
    const raw = Number(nextInputs?.[key] || 0);
    return [label, prev, ceil && raw > 0 ? Math.ceil(raw) : raw];
  }).filter(([, prev, next]) => prev !== next || next > 0);
  return (
    <div data-testid="studio-apply-preview" className="fixed inset-0 z-[140] flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-sm bg-white border-hairline border-zinc-200 p-4 space-y-3 shadow-lg">
        <h3 className="text-16 font-semibold text-zinc-900">Apply Confirmed Studio Work to Quote</h3>
        <p className="text-14 text-zinc-600">Only confirmed work runs and entry pins update your quote. Unconfirmed starter outlines never price.</p>
        <div className="divide-y divide-zinc-100 border-y border-zinc-200">
          {rows.length ? rows.map(([label, prev, next]) => (
            <div key={label} className="flex items-center justify-between py-1.5 text-14"><span className="text-zinc-700">{label}</span><span className="font-medium text-zinc-900">{prev} &rarr; {next}</span></div>
          )) : <p className="py-2 text-14 text-zinc-500">No billable work items yet (advisory pins/notes only).</p>}
        </div>
        <div className="flex justify-end gap-2"><Button variant="ghost" density="comfortable" onClick={onCancel}>Back</Button><Button density="comfortable" onClick={onConfirm}>Apply to Quote</Button></div>
      </div>
    </div>
  );
}

function StudioHeader({ address, imageryLabel, syncState, showDiff, uploading, onOpenDiff, onClose }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h2 className="text-16 font-semibold text-zinc-900 truncate">Exclusion Studio</h2>
          <span data-testid="studio-sync-status" className="px-2 py-0.5 text-14 rounded-xs bg-zinc-100 text-zinc-700">{SYNC_LABELS[syncState] || SYNC_LABELS.saved_on_device}</span>
        </div>
        <p className="text-14 text-zinc-600 truncate">{address || 'Current property'}{imageryLabel ? ` · ${imageryLabel}` : ''}</p>
      </div>
      <div className="flex items-center gap-2"><Button density="comfortable" disabled={showDiff || uploading} onClick={onOpenDiff}>{uploading ? 'Uploading photo...' : 'Apply to Quote'}</Button><CloseButton density="comfortable" onClick={onClose} /></div>
    </header>
  );
}

export default function ExclusionStudioModal(props) {
  const { open, address, currentPricingInputs, quoteEstimate, spotPrice, onClose, onOptionalRoofRead } = props;
  const [showDiff, setShowDiff] = useState(false);
  const [roofReadOpen, setRoofReadOpen] = useState(false);
  const st = useExclusionStudioState(props);
  const shellClass = useAdminPortalShellClass();
  useEffect(() => { if (!open) { setShowDiff(false); setRoofReadOpen(false); } }, [open]);
  if (!open) return null;
  // On body: iOS paints a fixed overlay inside the page's scroll area under the phone's top and tab bars.
  return createPortal(
    <div data-testid="exclusion-studio-modal" role="dialog" aria-modal="true" aria-label="Exclusion Studio" className={cn(shellClass, 'fixed inset-0 z-[120] flex flex-col bg-zinc-50')}>
      <StudioHeader address={address} imageryLabel={st.imagery.meta?.label} syncState={st.syncState} showDiff={showDiff} uploading={st.uploading} onOpenDiff={() => setShowDiff(true)} onClose={onClose} />
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {TOOLS.map((t) => (
            <button key={t.key} type="button" onClick={() => { st.setActiveTool(t.key); st.setPendingStart(null); }} className={`px-2.5 py-1 text-14 rounded-xs font-medium ${st.activeTool === t.key ? 'bg-[var(--waves-ocean)] text-[var(--surface-primary)]' : 'border-hairline border-zinc-300 text-zinc-700 hover:bg-zinc-100'}`}>{t.label}</button>
          ))}
        </div>
        {onOptionalRoofRead ? <Button density="comfortable" onClick={() => setRoofReadOpen((v) => !v)}>{roofReadOpen ? 'Hide AI helper' : 'Optional RoofRead AI (~2¢)'}</Button> : null}
      </div>
      {roofReadOpen && onOptionalRoofRead ? (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-amber-50 border-b border-amber-200 px-3 py-1.5 text-14 text-zinc-800">
          <span>Optional AI helper scans roof returns (~2¢ API call). Suggestions never bill until you confirm each pin.</span>
          <Button density="comfortable" onClick={onOptionalRoofRead}>Run RoofRead Helper</Button>
        </div>
      ) : null}
      {st.imagery.error || st.uploadError ? <div className="bg-amber-50 border-b border-amber-200 px-3 py-1.5 text-14 text-amber-900">{st.uploadError || st.imagery.error}</div> : null}
      <StudioCanvas imageUrl={st.studioPayload.imageUrl} frame={st.frame} runs={st.runs} pins={st.pins} starterPoints={st.starterPoints} activeTool={st.activeTool} pendingStart={st.pendingStart} selectedId={st.selectedId} onPlacePoint={st.placePoint} onSelectRun={st.setSelectedId} onSelectPin={st.setSelectedId} onMoveStarterCorner={st.moveStarterCorner} />
      <StudioInspectorBar spotPrice={spotPrice} selectedRun={st.selectedRun} selectedPin={st.selectedPin} frame={st.frame} uploading={st.uploading} referenceLinks={st.imagery.links} quoteEstimate={quoteEstimate} starterOutline={st.starterPoints.length >= 3 ? st.imagery.starter : null} onUpdateRun={st.updateRun} onDeleteRun={st.deleteRun} onUpdatePin={st.updatePin} onDeletePin={st.deletePin} onUploadPhoto={st.uploadPhoto} onConfirmStarterAsRun={st.confirmStarter} />
      {showDiff ? <ApplyDiffPreview nextInputs={st.nextPricingInputs} currentInputs={currentPricingInputs} onConfirm={async () => { await st.confirmApply(); setShowDiff(false); }} onCancel={() => setShowDiff(false)} /> : null}
    </div>,
    document.body,
  );
}
