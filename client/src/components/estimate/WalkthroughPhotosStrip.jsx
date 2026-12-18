import React from 'react';
import { estimateCard, estimateInnerBox, ESTIMATE_CARD_BORDER } from './cardStyles';
import { W } from './tokens';
import { FONTS } from '../../theme-brand';
import { hasExclusionStudio } from './ExclusionWorkDiagram';
import { hasRoofPoints } from './RoofPointsCard';

const SERVICE_KEY_MAP = {
  pest_control: 'pest_control',
  commercial_pest: 'pest_control',
  general_pest: 'pest_control',
  ant_control: 'pest_control',
  lawn_care: 'lawn_care',
  turf_care: 'lawn_care',
  tree_shrub: 'tree_shrub',
  ornamental: 'tree_shrub',
  palm_care: 'tree_shrub',
  palm_injection: 'tree_shrub',
  rodent_bait: 'rodent_bait',
  rodent_bait_quarterly: 'rodent_bait',
  rodent_bait_setup: 'rodent_bait',
  rodent_exclusion: 'rodent_exclusion',
  rodent_trapping: 'rodent_exclusion',
  mosquito: 'mosquito',
  mosquito_misting: 'mosquito',
  termite: 'termite',
  termite_bait: 'termite',
  termite_monitoring: 'termite',
};

export const WALKTHROUGH_SERVICE_LABELS = Object.freeze({
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  tree_shrub: 'Tree & Shrub',
  rodent_bait: 'Rodent Bait Stations',
  rodent_exclusion: 'Rodent Exclusion',
  mosquito: 'Mosquito Control',
  termite: 'Termite Protection',
  general: 'Property Walkthrough',
});

export function sectionWalkthroughKeys(section) {
  if (!section || typeof section !== 'object') return [];
  const raw = [section.key, ...(Array.isArray(section.memberKeys) ? section.memberKeys : [])];
  const mapped = raw
    .map((k) => SERVICE_KEY_MAP[String(k || '').trim().toLowerCase()] || null)
    .filter(Boolean);
  return [...new Set(mapped)];
}

/**
 * Matches frozen walkthrough photos strictly to currently active service sections.
 * Photos whose service was opted out stay hidden and NEVER fall into generalItems;
 * only literal serviceKey === 'general' goes into the shared card above SlotPicker.
 */
export function groupWalkthroughPhotos(rawBlock, activeSections = []) {
  const items = Array.isArray(rawBlock?.items) ? rawBlock.items.filter((i) => i && i.imageUrl) : [];
  if (!items.length) return { bySectionKey: {}, generalItems: [], renderedCount: 0 };

  const keyToSection = new Map();
  for (const section of Array.isArray(activeSections) ? activeSections : []) {
    for (const wk of sectionWalkthroughKeys(section)) {
      if (!keyToSection.has(wk)) keyToSection.set(wk, section.key);
    }
  }

  const bySectionKey = {};
  const generalItems = [];
  let renderedCount = 0;

  for (const item of items) {
    const key = String(item.serviceKey || '').trim().toLowerCase();
    if (key === 'general') {
      generalItems.push(item);
      renderedCount += 1;
      continue;
    }
    const targetSection = keyToSection.get(key);
    if (!targetSection) continue;
    if (!bySectionKey[targetSection]) bySectionKey[targetSection] = [];
    bySectionKey[targetSection].push(item);
    renderedCount += 1;
  }

  return { bySectionKey, generalItems, renderedCount };
}

export function shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount = 0, mistingLayout = null, exclusionStudio = null, roofPoints = null } = {}) {
  if (renderedWalkthroughCount <= 0) return false;
  if (mistingLayout?.imageUrl) return false;
  if (hasExclusionStudio(exclusionStudio)) return false;
  if (hasRoofPoints(roofPoints)) return false;
  return true;
}

export function documentWalkthroughItems(data) {
  const raw = data?.walkthroughPhotos?.items;
  return Array.isArray(raw) ? raw.filter((item) => item && item.imageUrl) : [];
}

function oneTimeActiveSections(data, services) {
  const items = Array.isArray(data?.pricing?.oneTimeBreakdown?.items) ? data.pricing.oneTimeBreakdown.items : [];
  if (items.length) return items.filter((it) => it && it.optedOut !== true).map((it) => ({ key: it.service || it.key || '' }));
  return Array.isArray(services) && services.length ? services : (data?.estimate?.serviceCategory ? [{ key: data.estimate.serviceCategory }] : []);
}

export function walkthroughPageState(data, services, serviceMode, intelligenceDisplay) {
  const isOneTime = serviceMode !== 'recurring';
  const grouped = groupWalkthroughPhotos(data?.walkthroughPhotos, isOneTime ? oneTimeActiveSections(data, services) : services);
  const generalItems = isOneTime ? [...Object.values(grouped.bySectionKey).flat(), ...grouped.generalItems].sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0)) : grouped.generalItems;
  const suppress = shouldSuppressGenericIntelligenceCard({ renderedWalkthroughCount: grouped.renderedCount, mistingLayout: data?.mistingLayout, exclusionStudio: data?.exclusionStudio, roofPoints: data?.roofPoints });
  return { ...grouped, generalItems, effectiveIntelligence: suppress ? null : intelligenceDisplay };
}

export function shouldShowDocIntelligence(intelligence, walkthroughItems, mistingLayout, exclusionStudio) {
  return Boolean(intelligence && (walkthroughItems.length === 0 || mistingLayout || exclusionStudio));
}

function PhotoTile({ item, documentMode, onImageError }) {
  const alt = item.title || WALKTHROUGH_SERVICE_LABELS[item.serviceKey] || 'Property walkthrough photo';
  const tileStyle = documentMode
    ? {
      border: `1px solid ${ESTIMATE_CARD_BORDER}`,
      borderRadius: 10,
      background: '#FFFFFF',
      overflow: 'hidden',
      breakInside: 'avoid',
      pageBreakInside: 'avoid',
    }
    : estimateInnerBox({ overflow: 'hidden', display: 'flex', flexDirection: 'column' });

  return (
    <figure style={{ ...tileStyle, margin: 0 }}>
      <div style={{ width: '100%', aspectRatio: '4 / 3', maxHeight: documentMode ? 200 : 260, background: W.warmBg, overflow: 'hidden' }}>
        <img
          src={item.imageUrl}
          alt={alt}
          loading="eager"
          decoding={documentMode ? 'sync' : 'async'}
          onError={onImageError}
          style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
        />
      </div>
      <figcaption style={{ padding: documentMode ? '10px 12px' : '12px 14px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {item.title ? (
          <div style={{ fontSize: 15, fontWeight: 700, color: W.navyDeep, lineHeight: 1.3 }}>
            {item.title}
          </div>
        ) : null}
        {item.finding ? (
          <p style={{ margin: 0, fontSize: 14, color: W.textBody, lineHeight: 1.5 }}>
            <strong style={{ color: W.navyDeep }}>What we saw: </strong>
            {item.finding}
          </p>
        ) : null}
        {item.protocolNote ? (
          <p style={{ margin: 0, fontSize: 14, color: W.textCaption, lineHeight: 1.5 }}>
            <strong style={{ color: W.navyDeep }}>How our protocol handles it: </strong>
            {item.protocolNote}
          </p>
        ) : null}
      </figcaption>
    </figure>
  );
}

export default function WalkthroughPhotosStrip({ items, variant = 'card', heading = null, onImageError = null }) {
  const list = Array.isArray(items) ? items.filter((item) => item && item.imageUrl) : [];
  if (!list.length) return null;

  const documentMode = variant === 'document';
  const gridStyle = {
    display: 'grid',
    gridTemplateColumns: list.length === 1
      ? 'minmax(0, 1fr)'
      : (documentMode ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(240px, 1fr))'),
    gap: documentMode ? 10 : 12,
  };

  if (variant === 'card') {
    return (
      <div data-testid="walkthrough-photos-inline" style={{ marginTop: 14, paddingTop: 14, borderTop: `1px solid ${ESTIMATE_CARD_BORDER}` }}>
        <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.02em', color: W.navyDeep, marginBottom: 10 }}>
          {heading || 'From our walk around your property'}
        </div>
        <div style={gridStyle}>
          {list.map((item) => <PhotoTile key={item.id} item={item} documentMode={false} onImageError={onImageError} />)}
        </div>
      </div>
    );
  }

  if (documentMode) {
    return (
      <div data-testid="walkthrough-photos-document" style={{ marginTop: 12 }}>
        <div style={{ fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: W.navyDeep, borderBottom: `1px solid ${ESTIMATE_CARD_BORDER}`, paddingBottom: 4, marginBottom: 8 }}>
          {heading || 'What we saw on your property'}
        </div>
        <div style={gridStyle}>
          {list.map((item) => <PhotoTile key={item.id} item={item} documentMode onImageError={onImageError} />)}
        </div>
      </div>
    );
  }

  return (
    <section data-testid="walkthrough-photos-general" style={estimateCard()}>
      <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: W.blue, marginBottom: 4 }}>
        Site Walkthrough
      </div>
      <h2 style={{ fontFamily: FONTS.serif, fontSize: 22, fontWeight: 500, lineHeight: 1.25, color: W.navyDeep, margin: '0 0 12px' }}>
        {heading || 'What we saw around your property'}
      </h2>
      <div style={gridStyle}>
        {list.map((item) => <PhotoTile key={item.id} item={item} documentMode={false} onImageError={onImageError} />)}
      </div>
    </section>
  );
}
