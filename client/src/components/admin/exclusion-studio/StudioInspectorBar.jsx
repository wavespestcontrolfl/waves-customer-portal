// Exclusion Studio bottom inspector: active run/pin editor (tape/laser override, 1-tap camera
// photo upload, $0 homeowner caption), $0 Street View & Look Around links, and private Route-Profit Bar.
import { PIN_CATEGORIES, RUN_KINDS, pinPriceLabel, computeRouteProfit, effectiveRunFeet } from '../../../lib/exclusionStudioModel';

function RunEditor({ run, frame, onUpdateRun, onDeleteRun }) {
  const { feet, source } = effectiveRunFeet(run, frame);
  const meta = RUN_KINDS[run.kind] || RUN_KINDS.mesh_soft;
  return (
    <div data-testid="studio-run-editor" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-14 font-medium text-zinc-900">{meta.label} · {feet > 0 ? `${feet} ft (${source === 'tape_laser' ? 'Tape / Laser' : 'Aerial'})` : 'Enter tape / laser ft to price'}</span>
        <button type="button" onClick={() => onDeleteRun(run.id)} className="px-2.5 py-1 text-14 rounded-xs border-hairline border-zinc-300 text-zinc-700 hover:bg-zinc-100">Delete</button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-14 text-zinc-700 flex items-center gap-2">Tape / laser override (ft)<input type="number" min="0" step="0.5" value={run.manualFeet ?? ''} placeholder={String(run.measuredFeet || feet)} onChange={(e) => onUpdateRun(run.id, { manualFeet: e.target.value === '' ? null : Number(e.target.value) })} className="w-24 px-2 py-1.5 text-14 rounded-xs border-hairline border-zinc-300 bg-white text-zinc-900" /></label>
        {run.manualFeet ? <button type="button" onClick={() => onUpdateRun(run.id, { manualFeet: null })} className="text-14 text-zinc-600 underline">Use aerial ({run.measuredFeet} ft)</button> : null}
      </div>
    </div>
  );
}

function PinEditor({ spotPrice, pin, uploading, onUpdatePin, onDeletePin, onUploadPhoto }) {
  return (
    <div data-testid="studio-pin-editor" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-14 font-medium text-zinc-900">Pin #{pin.n}</span>
        <button type="button" onClick={() => onDeletePin(pin.id)} className="px-2.5 py-1 text-14 rounded-xs border-hairline border-zinc-300 text-zinc-700 hover:bg-zinc-100">Delete</button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <select aria-label="Entry point category" value={pin.category} onChange={(e) => onUpdatePin(pin.id, { category: e.target.value })} className="px-2.5 py-1.5 text-14 rounded-xs border-hairline border-zinc-300 bg-white text-zinc-900">
          {Object.values(PIN_CATEGORIES).map((c) => <option key={c.key} value={c.key}>{c.label} ({pinPriceLabel(c, spotPrice)})</option>)}
        </select>
        <label className="inline-flex items-center justify-center gap-2 px-3 py-1.5 text-14 font-medium rounded-xs border-hairline border-zinc-300 bg-zinc-50 text-zinc-900 cursor-pointer hover:bg-zinc-100">
          {pin.photoUrl ? <img src={pin.photoUrl} alt={`Pin #${pin.n}`} className="w-6 h-6 rounded-xs object-cover border border-zinc-200" /> : null}
          {uploading ? 'Uploading photo...' : (pin.photoUrl || pin.photoKey ? 'Replace Photo' : 'Add Site Photo')}
          <input type="file" accept="image/*" capture="environment" className="hidden" disabled={uploading} onChange={(e) => { const f = e.target.files?.[0]; if (f) onUploadPhoto(pin.id, f); e.target.value = ''; }} />
        </label>
      </div>
      <input type="text" aria-label="Homeowner caption" maxLength={180} value={pin.label || ''} onChange={(e) => onUpdatePin(pin.id, { label: e.target.value })} placeholder="Plain-English homeowner note (no internal codes or prices)" className="w-full px-2.5 py-1.5 text-14 rounded-xs border-hairline border-zinc-300 bg-white text-zinc-900" />
    </div>
  );
}

export default function StudioInspectorBar({ spotPrice = null, selectedRun, selectedPin, frame, uploading, referenceLinks, quoteEstimate, starterOutline, onUpdateRun, onDeleteRun, onUpdatePin, onDeletePin, onUploadPhoto, onConfirmStarterAsRun }) {
  const rp = computeRouteProfit(quoteEstimate || {});
  const bandClass = rp.band === 'strong' ? 'text-emerald-700' : (rp.band === 'ok' ? 'text-zinc-900' : 'text-amber-700');
  return (
    <div className="border-t border-zinc-200 bg-white px-3 py-2.5 space-y-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] max-md:portrait:pb-[140px]">
      {selectedRun ? <RunEditor run={selectedRun} frame={frame} onUpdateRun={onUpdateRun} onDeleteRun={onDeleteRun} /> : null}
      {selectedPin ? <PinEditor spotPrice={spotPrice} pin={selectedPin} uploading={uploading} onUpdatePin={onUpdatePin} onDeletePin={onDeletePin} onUploadPhoto={onUploadPhoto} /> : null}
      {!selectedRun && !selectedPin && starterOutline ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xs border-hairline border-amber-300 bg-amber-50 px-2.5 py-1.5">
          <span className="text-14 text-zinc-800">Starter wall outline ({starterOutline.perimeterFt} ft) — drag corners to eave; not priced until confirmed.</span>
          <button type="button" onClick={onConfirmStarterAsRun} className="px-2.5 py-1 text-14 font-medium rounded-xs bg-zinc-900 text-white">Use Outline as Barrel Eave</button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-zinc-100">
        <div data-testid="studio-route-profit-bar" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-14">
          <span className="text-zinc-500 font-medium">Staff Route-Profit:</span><span className={`font-semibold ${bandClass}`}>${rp.revenue.toLocaleString('en-US')}</span><span className="text-zinc-700">~{rp.hours}h · ${rp.revenuePerHour}/hr</span><span className="text-zinc-700">{rp.stopEquivalents} avg stops</span><span className="text-zinc-600">Net ${rp.netMargin.toLocaleString('en-US')} ({rp.marginPct}%)</span>
        </div>
        {referenceLinks ? <div className="flex items-center gap-2"><a href={referenceLinks.streetView} target="_blank" rel="noopener noreferrer" className="px-2.5 py-1 text-14 no-underline rounded-xs border-hairline border-zinc-300 text-zinc-800 hover:bg-zinc-100">Street View</a><a href={referenceLinks.appleLookAround} target="_blank" rel="noopener noreferrer" className="px-2.5 py-1 text-14 no-underline rounded-xs border-hairline border-zinc-300 text-zinc-800 hover:bg-zinc-100">Look Around</a></div> : null}
      </div>
    </div>
  );
}
