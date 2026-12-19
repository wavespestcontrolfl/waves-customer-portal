// client/src/components/estimate/FieldFindingPhotoCard.jsx
// Shared "What we spotted on your property" yard-finding photo card rendered on
// BOTH /estimate/:token (Web Glass UI) and EstimateProposalDocument.jsx (Field PDF).
// Gated server-side behind GATE_FIELD_FINDING_ESTIMATE_PHOTOS (never shows tech notes or prices).
import React, { useState } from 'react';
import { FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { estimateCard, estimateInnerBox } from './cardStyles';
import { resolveApiAssetUrl } from '../../utils/apiAssetUrl';

export function hasFieldFindingPhoto(photo) {
  return Boolean(photo && typeof photo === 'object' && typeof photo.photoUrl === 'string' && photo.photoUrl.trim());
}

function visitCaption(photo) {
  const day = photo.visitWeekday ? `Spotted during your visit on ${photo.visitWeekday}` : 'Spotted during your recent visit';
  return photo.serviceLabel ? `${day} · ${photo.serviceLabel}` : day;
}

export default function FieldFindingPhotoCard({ photo, variant = 'card', onImageError }) {
  const [failedUrl, setFailedUrl] = useState(null);
  if (!hasFieldFindingPhoto(photo) || failedUrl === photo.photoUrl) return null;
  const isDoc = variant === 'document';
  const imgAlt = photo.observationLabel || photo.serviceLabel || 'Yard area spotted during your visit';
  const handleError = () => {
    setFailedUrl(photo.photoUrl);
    onImageError?.();
  };

  if (isDoc) {
    return (
      <div data-testid="doc-field-finding-photo" className="doc-keep" style={{ marginTop: 12, padding: 12, borderRadius: 10, border: '1px solid #D9D3C4', background: '#FAF8F2' }}>
        <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#475569', marginBottom: 6 }}>
          What we spotted on your property
        </div>
        <img
          src={resolveApiAssetUrl(photo.photoUrl)}
          alt={imgAlt}
          onError={handleError}
          style={{ display: 'block', width: '100%', maxHeight: 240, objectFit: 'cover', borderRadius: 8, border: '1px solid #E2E8F0', background: '#FFFFFF' }}
        />
        {photo.observationLabel ? (
          <p style={{ margin: '8px 0 0', fontSize: 15, fontWeight: 600, color: '#0F172A', lineHeight: 1.4 }}>{photo.observationLabel}</p>
        ) : null}
        <p style={{ margin: '3px 0 0', fontSize: 14, color: '#475569', lineHeight: 1.4 }}>{visitCaption(photo)}</p>
      </div>
    );
  }

  return (
    <section data-testid="field-finding-photo-card" style={estimateCard()}>
      <div style={{ marginBottom: 12 }}>
        <div style={{ fontFamily: FONTS.body, fontSize: 14, fontWeight: 600, color: CUSTOMER_SURFACE.muted, marginBottom: 4 }}>
          Spotted during your visit
        </div>
        <h2 style={{ fontFamily: FONTS.serif, fontSize: 22, fontWeight: 500, lineHeight: 1.25, color: CUSTOMER_SURFACE.text, margin: 0 }}>
          What we spotted on your property
        </h2>
      </div>
      <div style={estimateInnerBox({ padding: 8 })}>
        <img
          src={resolveApiAssetUrl(photo.photoUrl)}
          alt={imgAlt}
          loading="lazy"
          onError={handleError}
          style={{ display: 'block', width: '100%', maxHeight: 360, objectFit: 'cover', borderRadius: 8, background: '#F7F5EE' }}
        />
      </div>
      {photo.observationLabel ? (
        <p style={{ margin: '12px 0 0', fontFamily: FONTS.body, fontSize: 15, fontWeight: 600, color: CUSTOMER_SURFACE.text, lineHeight: 1.45 }}>
          {photo.observationLabel}
        </p>
      ) : null}
      <p style={{ margin: '4px 0 0', fontFamily: FONTS.body, fontSize: 14, color: CUSTOMER_SURFACE.muted, lineHeight: 1.45 }}>
        {visitCaption(photo)}
      </p>
      {photo.preview === true ? (
        <p data-testid="field-finding-preview-note" style={{ margin: '8px 0 0', fontFamily: FONTS.body, fontSize: 14, color: CUSTOMER_SURFACE.muted, lineHeight: 1.45 }}>
          Staff preview: the customer sees this photo after the next send.
        </p>
      ) : null}
    </section>
  );
}
