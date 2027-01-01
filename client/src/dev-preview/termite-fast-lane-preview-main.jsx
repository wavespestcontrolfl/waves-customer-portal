/**
 * DEV HARNESS — the termite and trapping short forms (?visit=inspection, ?visit=trapping, with &traps=3 for a check), the REAL components
 * full-screen over synthetic data and a fake `request` (no network, no API,
 * no database). Served by `npx vite` at /preview-termite-fast-lane.html.
 * NOT part of the app build (no rollup input) — never a public route.
 * Same page setup as preview-lawn-fast-lane.html (admin-app class, the admin
 * entry's global stylesheets).
 */
import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-waves.css';
import '../styles/admin-dark.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { AdminPortalShellContext } from '../components/tech/fieldPortal';
import { servePictures } from './sample-product-pictures';
import FastCompleteTermiteTreatmentSheet from '../components/tech/FastCompleteTermiteTreatmentSheet';
import FastCompleteTermiteInspectionSheet from '../components/tech/FastCompleteTermiteInspectionSheet';
import FastCompleteRodentTrappingSheet from '../components/tech/FastCompleteRodentTrappingSheet';
import FastCompleteMosquitoSheet from '../components/tech/FastCompleteMosquitoSheet';
import { withVisitCapture } from './visit-capture-preview';

document.documentElement.classList.add('admin-app');
document.body.style.margin = '0';
document.body.style.background = '#fafafa';

const FORM = new URLSearchParams(window.location.search).get('visit');
// ?visit=mosquito&mix=bifenthrin|polyzone|none|callback: a plan visit's turn, its yard estimated.
const MIX = new URLSearchParams(window.location.search).get('mix');
const INSPECTION = FORM === 'inspection';
const [Sheet, SERVICE_TYPE] = {
  inspection: [FastCompleteTermiteInspectionSheet, 'Termite Inspection Service'],
  trapping: [FastCompleteRodentTrappingSheet, 'Rodent Trapping Service'],
  mosquito: [FastCompleteMosquitoSheet, 'Monthly Mosquito Control Service'],
}[FORM] || [FastCompleteTermiteTreatmentSheet, 'Termite Trenching Service'];

// ── synthetic data ──────────────────────────────────────────────────────────
const CATALOG = [
  { id: 'taurus', name: 'Taurus SC', category: 'termiticide / insecticide', service_lines: ['termite', 'pest'], epa_reg_number: '53883-279', formulation: 'SC' },
  { id: 'sc', name: 'Termidor SC', category: 'termiticide', epa_reg_number: '7969-210', formulation: 'SC' },
  { id: 'foam', name: 'Termidor Foam', category: 'termiticide', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%', formulation: 'liquid' },
  { id: 'bora', name: 'Bora-Care', category: 'termiticide', epa_reg_number: '64405-1', formulation: 'liquid' },
  { id: 'new', name: 'Sample Termiticide', category: 'termiticide', formulation: 'SC' },
];
const MOSQUITO_CATALOG = [
  { id: 'poly', name: 'Suspend Polyzone', category: 'insecticide' },
  { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR' },
  { id: 'dunk', name: 'Summit Mosquito Dunk Tablets', category: 'mosquito' },
  { id: 'cross', name: 'LESCO Crosscheck Plus', category: 'insecticide' },
];
const VISIT = {
  id: 'svc-preview', customerId: 'cust-preview', propertyId: 'prop-preview', catalogServiceId: 'cat-termite',
  serviceType: SERVICE_TYPE, scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-preview', customerName: 'Jordan Sample', serviceType: SERVICE_TYPE, address: '100 Sample Street', timeLabel: '9:00 AM', inspectionCredit: INSPECTION };
const CONTEXT = {
  eligible: true,
  reason: null,
  service: VISIT,
  products: FORM === 'mosquito' ? MOSQUITO_CATALOG : CATALOG,
  yardSqft: MIX ? 1600 : 6500,
  yardEstimated: !!MIX,
  mix: MIX || undefined,
  mixNote: ['polyzone', 'none'].includes(MIX) ? 'Bifenthrin went down here on Dec 8, so none before Jan 5.' : null,
  // ?work=foam|spot|wood|rod|drill: another booked termite treatment.
  bookedWork: new URLSearchParams(window.location.search).get('work') || 'trench',
  tracedFeet: 160,
  wrapUp: true,
};
const TIPS = {
  available: true,
  groups: [{
    id: 'termite',
    tips: [
      { id: 'termite-mulch', label: 'Keep mulch back', copy: 'Keep mulch a few inches back from the foundation.', keywords: ['mulch'] },
    ],
  }],
};

// A plain picture for the trap map, with `?traps=` pins on it.
const TRAP_COUNT = Number(new URLSearchParams(window.location.search).get('traps')) || 0;
const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="340"><rect width="640" height="340" fill="#5d7a4c"/><rect x="200" y="90" width="240" height="150" fill="#b8b2a6"/></svg>')}`;
const TRAP_MAP = {
  available: true, stationsLoaded: true, nextStationNumberByProgram: { trapping: TRAP_COUNT + 1 },
  stations: Array.from({ length: TRAP_COUNT }, (_, i) => ({ id: `t${i + 1}`, number: i + 1, label: ['Attic', 'Garage', 'By the AC'][i] || null, program: 'trapping', geometryImage: { type: 'circle', cx: 0.35 + i * 0.12, cy: 0.4, r: 0.035 } })),
  image: { url: PICTURE, width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(path, options) {
  if (path.endsWith('/fast-context')) return CONTEXT;
  if (path.endsWith('/property-map')) return TRAP_MAP;
  if (path.endsWith('/tech-tips')) return TIPS;
  if (path.endsWith('/complete')) { await wait(500); return { success: true }; }
  return {};
}
servePictures([...CATALOG, ...MOSQUITO_CATALOG]);

const SLOTS = { trapping: ['trapping_signs'], inspection: ['inspection_outside', 'inspection_found'], mosquito: ['mosquito_treated'] };
const captureRequest = withVisitCapture(request, {
  note: 'Droppings by the air handler and a gap at the garage door.', slots: SLOTS[FORM] || ['termite_before', 'termite_after'], map: FORM === 'trapping' ? TRAP_MAP.image : null,
});

function Preview() {
  const [closed, setClosed] = React.useState(null);
  if (closed) return <main style={{ maxWidth: 480, margin: '0 auto', padding: '48px 16px', fontSize: 16 }}><p>{closed}</p></main>;
  return (
    <AdminPortalShellContext.Provider value="admin-shell-v2">
    <Sheet
      service={SERVICE}
      request={captureRequest}
      onClose={() => setClosed('Closed without completing.')}
      onCompleted={() => setClosed('Visit completed (preview: nothing was saved).')}
      onFullForm={() => setClosed('The server would open the full form for this visit.')}
      onViewDetails={() => setClosed('Visit details would open here.')}
    />
    </AdminPortalShellContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<Preview />);
