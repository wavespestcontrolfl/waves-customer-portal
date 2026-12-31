// client/src/components/tech/LatePestProducts.jsx
//
// The pest products of a visit already finished: the Complete service sheet's rows and gallons (FastCompleteSheet.jsx). With nothing
// recorded it opens on the usual products at their planned gallons, as that sheet does; otherwise on what was recorded.
import React, { useMemo, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { fieldName } from '../../lib/field-names';
import { houseMixKey } from '../../lib/fast-complete-dosage';
import { hasAmount } from '../../lib/fast-complete-products';
import { editableLines, recordedUnit } from '../../lib/late-products';
import { mixFor, sprayersFor } from '../../lib/spray-gallons';
import { dosageCtxFor } from './FastCompleteProductSizing';
import { useProductPicker } from './FastCompleteParts';
import { HouseMixLines, buildFastCompleteContext, productRow, recordedProduct, reportSprayMethod, useProductRows } from './FastCompleteSheet';
import ProductsHead from './ProductsHead';

const METHOD = reportSprayMethod(null);
const text = (value) => (value == null ? '' : String(value));
const sameId = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

// A recorded line as the sheet's row: its own amount and gallons, nothing planned.
function rowOf(line, ctx, serviceType) {
  const product = ctx.products.find(({ id }) => sameId(id, line.productId)) || { id: line.productId, name: line.name, category: line.category };
  const base = ctx.rows.find((row) => sameId(row.productId, line.productId))
    || { ...productRow(product, { serviceType, added: true }), ...mixFor(product, ctx), sprayers: sprayersFor(product, ctx) };
  const perGallon = line.rate > 0 && /\/gal$/.test(line.rateUnit || '');
  return {
    ...base, active: true, waiting: false, plannedGallons: null, tapGallons: !!houseMixKey(line.name),
    ...recordedUnit(line.amountUnit, base.dimension),
    totalAmount: text(line.totalAmount), sprayedGallons: text(line.sprayedGallons), gallonsOther: false,
    amountTyped: line.totalAmount != null && !line.sprayedGallons, methodInput: line.applicationMethod || null,
    ...(line.rate > 0 && { rateInput: String(line.rate), rateMethod: null, rateUnitOverride: line.rateUnit }),
    ...(perGallon && { mixRate: String(line.rate), mixedAt: null }),
    ...(line.sprayEntry?.entered === 'mix' && { ownMix: true, rateInput: '', rateMethod: null, rateUnitOverride: null, rateAutoSized: false }),
  };
}

function startRows(ctx, lines, serviceType) {
  if (!lines.length) return ctx.rows;
  const recorded = lines.map((line) => rowOf(line, ctx, serviceType));
  const usual = ctx.rows.map((row) => recorded.find((own) => sameId(own.productId, row.productId)) || { ...row, active: false, waiting: false });
  return [...usual, ...recorded.filter((row) => !usual.includes(row))];
}

export async function loadPest(view, request) {
  const base = `/admin/dispatch/${view.serviceId}`;
  const [data, cardDefaults] = await Promise.all([
    request(`${base}/pest-recap/context?include=common_products`),
    // The visit card's own label rates: a failed read keeps the catalog's, as the Complete service sheet does.
    request(`${base}/default-products`).catch(() => null),
  ]);
  const ctx = buildFastCompleteContext(data, null, cardDefaults, { serviceType: view.serviceType, reportFlow: true });
  const lines = editableLines(view.products);
  return { ...ctx, finished: true, blankStart: ctx.blankStart && !lines.length, rows: startRows(ctx, lines, view.serviceType) };
}

function missingOf(used, lines) {
  if (!used.length && !lines.length) return 'Pick a product';
  // One recorded with no amount can stay so.
  const blank = used.find((row) => !hasAmount(row) && !lines.some(({ productId, totalAmount }) => sameId(productId, row.productId) && totalAmount == null));
  return blank ? `How much ${fieldName(blank.name)}?` : '';
}

export default function LatePestProducts({ view, context: ctx, request, locked, head, footer }) {
  const isMobile = useIsMobile();
  const products = useProductRows(ctx, view.serviceType);
  const [opened] = useState(() => products.rows);
  const lines = useMemo(() => editableLines(view.products), [view]);
  const used = products.rows.filter((row) => row.active);
  const picker = useProductPicker({
    products: ctx.products, commonProducts: ctx.commonProducts, rows: used, locked, isMobile, onPick: (product) => products.addProduct(product, METHOD),
  });
  const sent = (rows) => rows.filter((row) => row.active).map((row) => recordedProduct(row, null));
  return (
    <>
      <div className="tech-visit-body">
        {head}
        <section className="tech-visit-choice-section">
          <ProductsHead search={picker.inlineSearch} />
          <HouseMixLines request={request} products={products} method={METHOD} dosageCtx={dosageCtxFor(ctx)} stickyPicks locked={locked} />
        </section>
      </div>
      {footer({ missing: missingOf(used, lines), ready: () => ({ opened: lines.length ? sent(opened) : [], now: sent(products.rows) }) })}
    </>
  );
}
