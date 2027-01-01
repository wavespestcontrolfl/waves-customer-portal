// admin-ui-standard: v1
// client/src/components/schedule/LateProducts.jsx
//
// "Products" on a finished pest, bee and wasp or lawn visit (owner 2026-12-30): what was recorded, and the sheet to add, correct or take one off. The same
// card on the phone's appointment sheet, the side panel and the Edit appointment window, for the office and the visit's own technician.
// GET /admin/dispatch/:id/late-products says whether the visit has one.
import { Suspense, useCallback, useEffect, useId, useState } from 'react';
import { Plus } from 'lucide-react';
import { adminFetch } from '../../utils/admin-fetch';
import { fieldName } from '../../lib/field-names';
import { inCardOrder, mayHaveProducts, recordedAmount } from '../../lib/late-products';
import { lazyPanel } from '../LazyPanel';
import { BesideProductPhoto } from '../ProductPhoto';
import { ActionFeedback, Button } from '../ui';

const LateProductsSheet = lazyPanel(() => import('../tech/LateProductsSheet'), { dialog: 'Products' });

function useLateProducts(visitId) {
  const [state, setState] = useState({ view: null, failed: false });
  const read = useCallback(() => {
    let live = true;
    setState({ view: null, failed: false });
    adminFetch(`/admin/dispatch/${visitId}/late-products`)
      .then((view) => { if (live) setState({ view, failed: false }); })
      // Not this person's visit to change (a technician reaches a week back): no card.
      .catch((err) => { if (live) setState([403, 404].includes(err?.status) ? { view: { eligible: false }, failed: false } : { view: null, failed: true }); });
    return () => { live = false; };
  }, [visitId]);
  useEffect(() => read(), [read]);
  return { ...state, read, setView: (view) => setState({ view, failed: false }) };
}

// The look of each place it stands in. The Edit window's is the card of its sections (EditSection), among the services.
const LOOKS = {
  sheet: { box: 'mt-4 rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-primary)] p-4', title: 'text-zinc-900 font-bold', titleStyle: { fontSize: 20 }, size: 16 },
  panel: { box: 'py-5 border-b border-hairline border-zinc-200', title: 'text-16 font-medium text-zinc-900', size: 14 },
  window: { box: 'ui-card order-1 mb-4 min-w-0 rounded-md border-hairline border-zinc-200 bg-white p-4', title: 'text-18 font-medium text-ink-primary', size: 14 },
};

function Lines({ products, size }) {
  return inCardOrder(products).map((line) => (
    <div key={line.id} className="pt-3 flex items-center justify-between gap-3" style={{ fontSize: size }}>
      <BesideProductPhoto productId={line.productId} enlarge={line.name}><span className="text-zinc-900">{fieldName(line.name)}</span></BesideProductPhoto>
      <span className="u-nums shrink-0 text-zinc-900">{recordedAmount(line)}</span>
    </div>
  ));
}

function Card({ visitId, likely, place }) {
  const id = useId();
  const { view, failed, read, setView } = useLateProducts(visitId);
  const [open, setOpen] = useState(false);
  if (view ? !view.eligible : !likely) return null;
  const look = LOOKS[place];
  const products = view?.products || [];
  return (
    <section aria-labelledby={id} className={look.box}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className={`m-0 ${look.title}`} style={look.titleStyle}>Products</h2>
        <Button density="touch" style={{ minWidth: 88 }} disabled={!view} aria-label={products.length ? 'Edit products' : undefined} onClick={() => setOpen(true)}>
          {products.length ? 'Edit' : <><Plus size={18} aria-hidden="true" className="mr-1" />Product</>}
        </Button>
      </div>
      {failed && <ActionFeedback error className="mt-3">Could not load the products. <Button variant="ghost" onClick={read}>Retry</Button></ActionFeedback>}
      <Lines products={products} size={look.size} />
      {open && (
        <Suspense fallback={null}>
          <LateProductsSheet view={view} onView={setView} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </section>
  );
}

/** `place`: 'sheet' (a phone), 'panel' (the side panel) or 'window' (Edit appointment). */
export default function LateProducts({ service, place = 'sheet' }) {
  if (service?.status !== 'completed') return null;
  return <Card key={service.id} visitId={service.id} likely={mayHaveProducts(service)} place={place} />;
}
