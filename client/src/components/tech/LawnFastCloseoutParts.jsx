import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';
import OptionalOutlineReuseBanner from './OptionalOutlineReuseBanner';
import { CollapsibleWrapUp } from './FastCompleteSpeedParts';
import VisitFollowUpComposer from './VisitFollowUpComposer';

const sameId = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function sameProductSet(rows, items) {
  const rowIds = new Set(rows.map((r) => String(r.productId).toLowerCase()));
  const itemIds = new Set(items.map((i) => String(i.productId).toLowerCase()));
  return rowIds.size === itemIds.size && [...itemIds].every((id) => rowIds.has(id));
}

function focusProductSearch(openPicker) {
  const inline = document.querySelector('.tech-product-search--inline .tech-product-search-input');
  if (inline) { inline.focus(); return; }
  openPicker?.();
}

function treatKnownWeedArea(place, { weedMix, areas, addOns, catalog, rows, setWeedPlaces, addProduct, openPicker, splitAddOns, weedPlaceChoices }) {
  const split = splitAddOns(addOns, weedMix, catalog);
  const choice = weedPlaceChoices({ weedMix, areas, withProduct: split.withProduct })?.find((c) => c.id === place);
  if (!choice) { focusProductSearch(openPicker); return; }
  const existingWeeds = (rows || []).filter((r) => r.weedGroup);
  if (existingWeeds.length && !sameProductSet(existingWeeds, choice.items)) {
    focusProductSearch(openPicker);
    return;
  }
  if (!existingWeeds.length) {
    setWeedPlaces([place]);
    choice.items.forEach((item) => addProduct(item.product, { planned: item, weedGroup: true, guided: 'weeds', source: 'tech_tap', place }));
    return;
  }
  setWeedPlaces((prev) => {
    const current = Array.isArray(prev) ? prev : (prev ? [prev] : []);
    return current.includes(place) ? current : [...current, place];
  });
}

function treatKnownChinchArea(place, { chinchDecision, areas, catalog, rows, addProduct, updateRow, onChinchTap, openPicker, chinchPlaceChoices, catalogProductFor }) {
  const choice = chinchPlaceChoices({ chinch: chinchDecision, areas })?.find((c) => c.id === place);
  if (!choice?.item) { focusProductSearch(openPicker); return; }
  const prod = catalogProductFor(choice.item, catalog);
  const existing = (rows || []).find((r) => sameId(r.productId, prod.id));
  if (existing) {
    const prev = Array.isArray(existing.pickedPlaces) ? existing.pickedPlaces : (existing.places || []);
    const merged = prev.includes(place) ? prev : [...prev, place];
    updateRow(existing.productId, { pickedPlaces: merged, ...(existing.guided ? {} : { guided: 'chinch' }) });
    onChinchTap?.(choice.item.productId);
    return;
  }
  addProduct(prod, { planned: choice.item, guided: 'chinch', source: 'tech_tap', place });
  onChinchTap?.(choice.item.productId);
}

export function treatKnownArea(area, deps) {
  if (!area?.place) return;
  if (area.type === 'weeds' && deps.weedMix) { treatKnownWeedArea(area.place, deps); return; }
  if (area.type === 'chinch') { treatKnownChinchArea(area.place, deps); return; }
  focusProductSearch(deps.openPicker);
}

export function useFlushClearsBeforeSubmit({ clearFlushRef, onLock, onReady }) {
  const [resubmit, setResubmit] = useState(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    if (!resubmit) return;
    setResubmit(false);
    void onReadyRef.current();
  }, [resubmit]);
  return async () => {
    const handle = clearFlushRef.current;
    if (!handle?.hasPending?.()) { await onReadyRef.current(); return; }
    onLock?.(true);
    try {
      const allOk = await handle.flush();
      if (allOk) setResubmit(true);
    } finally {
      onLock?.(false);
    }
  };
}

export function TreatmentZoneMapSection({ eligible, traced, hasCurrent, hasPrior, reusableOutline = null, outlineReuse, disabled, onOpen }) {
  if (!eligible) return null;
  const savedHere = traced || hasCurrent === true;
  return (
    <section className="tech-visit-choice-section" aria-label="Treatment zone map">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Treatment zone map</h3>
        {(savedHere || hasPrior) && <span className="tech-visit-muted">{savedHere ? 'Saved' : 'Prior outline on file'}</span>}
      </div>
      <OptionalOutlineReuseBanner
        reusableOutline={!savedHere ? reusableOutline : null}
        outlineReuse={outlineReuse}
        disabled={disabled}
        onEdit={onOpen}
      />
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" disabled={disabled} onClick={onOpen}>
        {savedHere ? 'Edit saved lawn outline (optional)' : 'Outline the treated lawn (optional)'}
      </Button>
    </section>
  );
}

export function LawnWrapUpFooter({ service, phase1, wrapUp, locked }) {
  const showStatusInline = Boolean(wrapUp.enabled && wrapUp.isAdmin && (wrapUp.view.previewStatus === 'loading' || wrapUp.view.previewStatus === 'error'));
  const inlineComposer = Boolean(wrapUp.enabled && (wrapUp.view.composerMeta?.enabled || showStatusInline));
  return (
    <>
      {inlineComposer && (
        <VisitFollowUpComposer
          meta={wrapUp.view.composerMeta}
          state={wrapUp.view.composer}
          willReview={wrapUp.view.willReview}
          reviewHint={wrapUp.view.hint}
          disabled={locked}
          isAdmin={wrapUp.isAdmin}
          previewStatus={wrapUp.view.previewStatus}
          onRetryPreview={wrapUp.view.onRetryPreview}
          request={wrapUp.view.request}
        />
      )}
      <CollapsibleWrapUp enabled={phase1} wrapUp={wrapUp} hideComposer={inlineComposer} />
    </>
  );
}
