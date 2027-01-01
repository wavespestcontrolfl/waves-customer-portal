// client/src/components/tech/LateLawnProducts.jsx
//
// The lawn products of a visit already finished: the Complete service sheet's sections, tanks and gallons (FastCompleteLawnSheet.jsx). With
// nothing recorded it opens on the month's plan for the visit's day, as that sheet does; otherwise on what was recorded.
import React, { useMemo, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { fieldName } from '../../lib/field-names';
import { hasAmount } from '../../lib/fast-complete-products';
import { editableLines, recordedUnit } from '../../lib/late-products';
import { knownLawnArea, lawnEstimated } from '../../lib/lawn-completion';
import { visitLawnSqft } from '../../lib/lawn-sheet-rows';
import { isGallonSpot } from '../../lib/lawn-weed-gallons';
import { useProductPicker } from './FastCompleteParts';
import { ProductsSection, contextFrom, guideGovernance, productRow, programItemOf, recordedProduct, uniquePlanned, useProductRows, workedRows } from './FastCompleteLawnSheet';

const text = (value) => (value == null ? '' : String(value));
const sameId = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

// A recorded line as the sheet's row: its amount as entered, so its tank's gallons and square feet are worked out from it. Amounts of one
// tank that do not agree show as a mix of their own, with the gallons that were recorded.
function rowOf(line, ctx, catalog) {
  const product = catalog.find(({ id }) => sameId(id, line.productId)) || { id: line.productId, name: line.name, category: line.category };
  const planned = uniquePlanned(ctx.planned).find((item) => sameId(item.productId, line.productId)) || programItemOf(ctx, product) || null;
  const base = productRow(product, { added: true, planned, spotRules: !!ctx.spotRules, visitId: ctx.visit?.id });
  const entry = line.sprayEntry;
  const amount = line.totalAmount != null && { amountPicked: true, amountEntered: true, entered: 'amount', enteredSeq: 1 };
  return {
    ...base, method: line.applicationMethod || base.method, methodPicked: true,
    totalAmount: text(line.totalAmount), ...recordedUnit(line.amountUnit, base.dimension), fromPlan: false, rateChanged: true, ...amount,
    sprayedGallons: text(line.sprayedGallons ?? entry?.gallons), gallonsOther: false,
    ...(entry?.entered === 'mix' && { ownMix: true, treatedSqft: entry.typed?.includes('sqft') ? text(line.areaValue) : '' }),
  };
}

export async function loadLawn(view, request) {
  const [data, catalog, areas] = await Promise.all([
    request(`/admin/dispatch/${view.serviceId}/lawn-fast/context?finished=1`),
    request('/admin/dispatch/products/catalog?fields=form'),
    // Refused: this visit's home has no areas on file. Any other failure is said, or the lawn's square feet would go missing.
    request(`/admin/schedule/${view.serviceId}/property-areas`).catch((err) => { if (![404, 409].includes(err?.status)) throw err; return null; }),
  ]);
  const ctx = contextFrom(data, null);
  if (data?.eligible !== true || ctx.loadError) throw new Error('unreadable');
  const lines = editableLines(view.products);
  return {
    ...ctx, finished: true, catalog: catalog.products, startRows: lines.length ? lines.map((line) => rowOf(line, ctx, catalog.products)) : null,
    wholeLawn: Number(knownLawnArea(areas?.areas?.lawn)) || null, lawnEstimated: lawnEstimated(areas?.areas?.lawn),
  };
}

export function missingOf(rows, lines) {
  if (!rows.length && !lines.length) return 'Pick a product';
  const blank = rows.find((row) => !hasAmount(row));
  if (!blank) return '';
  return isGallonSpot(blank) || blank.gallonsOther ? 'How many gallons?' : `How much ${fieldName(blank.name)}?`;
}

export default function LateLawnProducts({ view, context: ctx, request, locked, head, footer }) {
  const isMobile = useIsMobile();
  const { catalog, wholeLawn } = ctx;
  const products = useProductRows(ctx, catalog);
  const [opened] = useState(() => products.rows);
  const [typedSqft, setTypedSqft] = useState('');
  const lines = useMemo(() => editableLines(view.products), [view]);
  const gov = useMemo(() => guideGovernance({ ctx, guide: null, status: 'idle' }), [ctx]);
  const lawnSqft = visitLawnSqft(typedSqft, wholeLawn);
  const worked = (rows, sqft) => workedRows(rows, { lawnSqft: sqft, wholeLawn, spotRules: ctx.spotRules, weedMix: ctx.weedMix });
  const rows = worked(products.rows, lawnSqft);
  const sent = (list, sqft) => list.map((row) => recordedProduct(row, { ctx, lawnSqft: sqft }));
  const picker = useProductPicker({ line: 'lawn', products: catalog, commonProducts: [], rows, locked, isMobile, onPick: products.pickProduct });
  return (
    <>
      <div className="tech-visit-body">
        {head}
        <ProductsSection
          ctx={ctx} request={request} weedMix={ctx.weedMix} gov={gov} rows={rows} products={products} catalog={catalog} lawnSqft={lawnSqft} locked={locked}
          inlineSearch={picker.inlineSearch} lawnSize={{ value: typedSqft, wholeLawn, estimated: ctx.lawnEstimated, onChange: setTypedSqft }}
        />
      </div>
      {footer({ missing: missingOf(rows, lines), ready: () => ({ opened: lines.length ? sent(worked(opened, wholeLawn), wholeLawn) : [], now: sent(rows, lawnSqft) }) })}
    </>
  );
}
