// admin-ui-standard: v1
// Full-screen mobile-first Exclusion Studio modal: $0 aerial + non-billable starter wall outline,
// tap-2-endpoints work runs & numbered pins with S3 photos, offline autosave, and Apply diff preview.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAdminPortalShellClass } from '../../tech/fieldPortal';
import SlideRow from '../../tech/SlideRow';
import { Button, CloseButton, UiSurface, cn } from '../../ui';
import useExclusionStudioState from './useExclusionStudioState';
import StudioCanvas from './StudioCanvas';
import StudioInspectorBar from './StudioInspectorBar';

const TOOLS = [{ key: 'pan', label: 'Pan / Zoom' }, { key: 'barrel_eave', label: 'Barrel Eave' }, { key: 'mesh_soft', label: 'Soft Mesh' }, { key: 'mesh_hard', label: 'Hard Mesh' }, { key: 'pin', label: 'Entry Pin' }];
const SYNC_LABELS = { saved_on_device: 'Saved on this device', syncing: 'Syncing...', synced: 'Synced' };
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
      <div className="w-full max-w-md space-y-4 rounded-[14px] border-hairline border-zinc-200 bg-white p-4 shadow-lg">
        <h3 className="m-0 text-18 font-semibold text-ink-primary">Apply to quote</h3>
        <div className="divide-y divide-zinc-100 border-y border-zinc-200">
          {rows.length ? rows.map(([label, prev, next]) => (
            <div key={label} className="flex items-center justify-between py-1.5 text-14"><span className="text-zinc-700">{label}</span><span className="font-medium text-zinc-900">{prev} &rarr; {next}</span></div>
          )) : <p className="py-2 text-14 text-zinc-500">No billable work items yet</p>}
        </div>
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onCancel}>Back</Button><Button onClick={onConfirm}>Apply to Quote</Button></div>
      </div>
    </div>
  );
}

function StudioHeader({ address, imageryLabel, syncState, showDiff, uploading, onOpenDiff, onClose }) {
  return (
    <header className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
      <div className="min-w-0">
        <h2 className="m-0 truncate text-18 font-semibold text-ink-primary">Exclusion Studio</h2>
        <div className="truncate text-14 text-ink-secondary">{address || 'Current property'}</div>
        <div className="flex flex-wrap gap-x-3 text-14 text-ink-secondary">{imageryLabel ? <span>{imageryLabel}</span> : null}<span data-testid="studio-sync-status">{SYNC_LABELS[syncState] || SYNC_LABELS.saved_on_device}</span></div>
      </div>
      <div className="flex shrink-0 items-center gap-1"><Button disabled={showDiff || uploading} onClick={onOpenDiff}>{uploading ? 'Uploading photo...' : 'Apply to Quote'}</Button><CloseButton onClick={onClose} /></div>
    </header>
  );
}

export default function ExclusionStudioModal(props) {
  const { open, address, currentPricingInputs, quoteEstimate, spotPrice, boxRates, onClose, onOptionalRoofRead } = props;
  const [showDiff, setShowDiff] = useState(false);
  const [roofReadOpen, setRoofReadOpen] = useState(false);
  const st = useExclusionStudioState(props);
  const shellClass = useAdminPortalShellClass();
  useEffect(() => { if (!open) { setShowDiff(false); setRoofReadOpen(false); } }, [open]);
  if (!open) return null;
  // On body: iOS paints a fixed overlay inside the page's scroll area under the phone's top and tab bars.
  return createPortal(
    <UiSurface density="comfortable" data-testid="exclusion-studio-modal" role="dialog" aria-modal="true" aria-label="Exclusion Studio" className={cn(shellClass, 'fixed inset-0 z-[120] flex flex-col bg-zinc-50')}>
      <StudioHeader address={address} imageryLabel={st.imagery.meta?.label} syncState={st.syncState} showDiff={showDiff} uploading={st.uploading} onOpenDiff={() => setShowDiff(true)} onClose={onClose} />
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-1.5">
        <SlideRow role="group" aria-label="Drawing tools" className="!m-0 flex min-w-0 max-w-full gap-2">
          {TOOLS.map((t) => (
            <button key={t.key} type="button" aria-pressed={st.activeTool === t.key} onClick={() => { st.setActiveTool(t.key); st.setPendingStart(null); }} className={cn('min-h-11 shrink-0 whitespace-nowrap rounded-sm px-3 text-14 font-medium u-focus-ring', st.activeTool === t.key ? 'waves-pill-selected' : 'waves-seg-btn')}>{t.label}</button>
          ))}
        </SlideRow>
        {onOptionalRoofRead ? <Button variant="row" onClick={() => setRoofReadOpen((v) => !v)}>{roofReadOpen ? 'Hide AI helper' : 'Optional RoofRead AI (~2¢)'}</Button> : null}
      </div>
      {roofReadOpen && onOptionalRoofRead ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-1.5 text-14">
          <span>Optional AI helper scans roof returns (~2¢ API call). Suggestions never bill until you confirm each pin.</span>
          <Button onClick={onOptionalRoofRead}>Run RoofRead Helper</Button>
        </div>
      ) : null}
      {st.imagery.error || st.uploadError ? <div role="alert" className="border-b border-zinc-200 bg-white px-3 py-2 text-14 text-alert-fg">{st.uploadError || st.imagery.error}</div> : null}
      <StudioCanvas imageUrl={st.studioPayload.imageUrl} frame={st.frame} runs={st.runs} pins={st.pins} starterPoints={st.starterPoints} activeTool={st.activeTool} pendingStart={st.pendingStart} selectedId={st.selectedId} onPlacePoint={st.placePoint} onSelectRun={st.setSelectedId} onSelectPin={st.setSelectedId} onMoveStarterCorner={st.moveStarterCorner} />
      <StudioInspectorBar spotPrice={spotPrice} boxRates={boxRates} selectedRun={st.selectedRun} selectedPin={st.selectedPin} frame={st.frame} uploading={st.uploading} referenceLinks={st.imagery.links} quoteEstimate={quoteEstimate} starterOutline={st.starterPoints.length >= 3 ? st.imagery.starter : null} onUpdateRun={st.updateRun} onDeleteRun={st.deleteRun} onUpdatePin={st.updatePin} onDeletePin={st.deletePin} onUploadPhoto={st.uploadPhoto} onConfirmStarterAsRun={st.confirmStarter} />
      {showDiff ? <ApplyDiffPreview nextInputs={st.nextPricingInputs} currentInputs={currentPricingInputs} onConfirm={async () => { await st.confirmApply(); setShowDiff(false); }} onCancel={() => setShowDiff(false)} /> : null}
    </UiSurface>,
    document.body,
  );
}
