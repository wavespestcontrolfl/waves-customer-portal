/**
 * DEV HARNESS — the tree & shrub Fast Complete sheet, the REAL component
 * full-screen over synthetic data and a fake `request` (no network, no API,
 * no database). Served by `npx vite` at /preview-ts-fast-lane.html.
 * NOT part of the app build (no rollup input) — never a public route.
 * Same page setup as preview-lawn-fast-lane.html (admin-app class, the admin
 * entry's global stylesheets).
 */
import '../index.css';
import '../styles/brand-tokens.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { AdminPortalShellContext } from '../components/tech/fieldPortal';
import '../styles/admin-waves.css';
import FastCompleteTreeShrubSheet from '../components/tech/FastCompleteTreeShrubSheet';

document.documentElement.classList.add('admin-app');
document.body.style.margin = '0';
document.body.style.background = '#fafafa';

// ── synthetic data ──────────────────────────────────────────────────────────
const CATALOG = [
  { id: 'snapshot', name: 'Snapshot 2.5TG', category: 'herbicide', formulation: 'granular', tsFlags: {} },
  { id: 'palmfert', name: 'LESCO 8-0-12 Palm & Tropical', category: 'fertilizer', formulation: 'granular', tsFlags: {} },
  { id: 'bedfeed', name: 'LESCO 13-0-13', category: 'fertilizer', formulation: 'granular', tsFlags: {} },
  { id: 'mainspring', name: 'Mainspring GNL', sprayRate: { amount: 0.04, amountMax: 0.08, unit: 'fl oz' }, category: 'insecticide', formulation: 'liquid', active_ingredient: 'cyantraniliprole', irac_group: '28', tsFlags: { insectFamily: true, needsIracFrac: true } },
  { id: 'distance', name: 'Distance IGR', sprayRate: { amount: 0.06, amountMax: 0.08, unit: 'fl oz' }, category: 'insecticide', formulation: 'liquid', irac_group: '7C', tsFlags: { insectFamily: true, needsIracFrac: true } },
  { id: 'tritek', name: 'TriTek', sprayRate: { amount: 1.28, amountMax: 1.92, unit: 'fl oz' }, category: 'insecticide', formulation: 'liquid', tsFlags: { insectFamily: true, needsIracFrac: true } },
];
const VISIT = {
  id: 'svc-preview', customerId: 'cust-preview', propertyId: 'prop-preview', catalogServiceId: 'cat-ts',
  serviceType: 'Tree & Shrub Program', scheduledDate: '2026-10-08', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-preview', customerName: 'Jordan Sample', serviceType: 'Tree & Shrub', address: '100 Sample Street', timeLabel: '9:00 AM' };
const CONTEXT = {
  eligible: true,
  reason: null,
  service: VISIT,
  products: CATALOG,
  monthProducts: [
    { productId: 'snapshot', method: 'granular_broadcast' },
    { productId: 'palmfert', method: 'granular_broadcast' },
    { productId: 'bedfeed', method: 'granular_broadcast' },
    { productId: 'mainspring', method: 'foliar_spray' },
  ],
  bedSqft: 1200,
  bedSqftEstimated: true,
  palmSizes: { small: 2, medium: 3, large: 1 },
  lastVisit: { plantGroups: ['Palms', 'Shrubs'], areasTreated: ['Front landscape'], products: [] },
  warnings: [],
};
const TIPS = {
  available: true,
  groups: [{
    id: 'tree_shrub',
    tips: [
      { id: 'ts-water', label: 'Water at the base', copy: 'Water at the base of shrubs in the morning, not over the leaves.', keywords: ['water'] },
      { id: 'ts-mulch', label: 'Keep mulch off trunks', copy: 'Pull mulch a few inches back from trunks and stems.', keywords: ['mulch'] },
    ],
  }],
};

window.fetch = async () => new Response(JSON.stringify({ staged: true, photos: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(path, options) {
  if (path.endsWith('/tree-shrub/fast-context')) return CONTEXT;
  if (path.endsWith('/tech-tips')) return TIPS;
  if (path.endsWith('/tree-shrub/assess-preview')) {
    await wait(300);
    return { signs: { foliageFullness: 'none', leafColorVigor: 'moderate', pestActivity: 'none', diseaseLeafSpot: 'none', waterHeatStress: 'none' }, scoredCount: JSON.parse(options.body).photos.length, signature: 'preview', aiSummary: 'AI flagged 1 item to review.', findings: [{ key: 'leaf_color_vigor', label: 'Leaf color & vigor', detail: 'Some off-color foliage.', defaultAction: 'monitor' }] };
  }
  if (path.endsWith('/complete')) { await wait(500); return { success: true }; }
  return {};
}

function Preview() {
  const [closed, setClosed] = React.useState(null);
  if (closed) return <main style={{ maxWidth: 480, margin: '0 auto', padding: '48px 16px', fontSize: 16 }}><p>{closed}</p></main>;
  return (
    <AdminPortalShellContext.Provider value="admin-shell-v2">
    <FastCompleteTreeShrubSheet
      service={SERVICE}
      request={request}
      onClose={() => setClosed('Closed without completing.')}
      onCompleted={() => setClosed('Visit completed (preview: nothing was saved).')}
      onFullForm={() => setClosed('The server would open the full form for this visit.')}
    />
    </AdminPortalShellContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<Preview />);
