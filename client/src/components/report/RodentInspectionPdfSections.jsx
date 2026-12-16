import React from 'react';

const NAVY = '#04395E';
const INK = '#04395E';
const MUTED = '#3F4A65';
const LINE = '#D8D0C0';
const HAIR = '#E7E2D7';

const ACTIVITY_TONE = {
  Yes: { bg: '#FDF2F2', border: '#E5B4B4', color: '#8C2D22', badge: 'Rodent activity found' },
  'Inconclusive / Historical': { bg: '#FDF8EC', border: '#E8D2A0', color: '#8A5A12', badge: 'Historical / inconclusive signs' },
  No: { bg: '#EEF7F2', border: '#B9DEC9', color: '#0F7B54', badge: 'No current activity observed' },
};

const PHOTO_STYLE = {
  display: 'block',
  width: '100%',
  height: 'auto',
  maxHeight: 240,
  objectFit: 'contain',
  background: '#F7F8F9',
  borderRadius: 8,
  border: `1px solid ${HAIR}`,
};

function findingRow(findings, key) {
  return (Array.isArray(findings) ? findings : []).find((f) => f && f.fieldKey === key) || null;
}

function findingValue(findings, key) {
  const row = findingRow(findings, key);
  return row ? String(row.customerValueLabel || row.value || '').trim() : '';
}

function resolveActivityTone(findings) {
  const row = findingRow(findings, 'activity_found');
  if (!row) return { bg: '#F7F8F9', border: LINE, color: NAVY, badge: 'Inspection completed' };
  const raw = String(row.value || '').trim();
  if (ACTIVITY_TONE[raw]) return ACTIVITY_TONE[raw];
  const label = String(row.customerValueLabel || raw).toLowerCase();
  if (label.includes('inconclusive') || label.includes('historical')) return ACTIVITY_TONE['Inconclusive / Historical'];
  if (label.includes('no current') || label === 'no') return ACTIVITY_TONE.No;
  if (label.includes('found') || label === 'yes') return ACTIVITY_TONE.Yes;
  return { bg: '#F7F8F9', border: LINE, color: NAVY, badge: 'Inspection completed' };
}

function SectionHeading({ children }) {
  return (
    <h2
      className="doc-keep-with-next"
      style={{
        margin: '14px 0 6px',
        paddingBottom: 4,
        borderBottom: `1.5px solid ${NAVY}`,
        fontSize: 14,
        fontWeight: 700,
        letterSpacing: '0.06em',
        textTransform: 'uppercase',
        color: NAVY,
      }}
    >
      {children}
    </h2>
  );
}

/**
 * Blue Hill Trl layout parity for rodent_inspection PDFs:
 * Page-1 executive callout card + structured 2-column "What we inspected" table.
 */
export function RodentInspectionSummaryAndTable({ typed, findings }) {
  const rows = (Array.isArray(findings) ? findings : []).filter(
    (f) => f && String(f.customerValueLabel || f.value || '').trim(),
  );
  if (!typed || typed.type !== 'rodent_inspection') return null;
  const activityVal = findingValue(rows, 'activity_found');
  const recommended = findingValue(rows, 'recommended_service');
  const urgency = findingValue(rows, 'urgency');
  const tone = resolveActivityTone(rows);
  const showCallout = Boolean(activityVal || recommended || urgency);

  return (
    <div data-testid="doc-rodent-inspection-sections">
      {showCallout && (
        <div
          className="doc-keep"
          data-testid="doc-rodent-inspection-callout"
          style={{
            margin: '10px 0 12px',
            padding: '10px 12px',
            borderRadius: 8,
            border: `1px solid ${tone.border}`,
            background: tone.bg,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span style={{ fontSize: 15, fontWeight: 700, color: tone.color }}>{tone.badge}</span>
            {urgency && (
              <span style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: MUTED }}>
                Urgency: {urgency}
              </span>
            )}
          </div>
          {recommended && (
            <div style={{ marginTop: 4, fontSize: 14, lineHeight: 1.45, color: INK }}>
              <strong>Recommended next step:</strong> {recommended}
            </div>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div>
          <SectionHeading>What we inspected</SectionHeading>
          <table
            data-testid="doc-rodent-inspection-table"
            style={{ width: '100%', borderCollapse: 'collapse', border: `1px solid ${LINE}`, fontSize: 14 }}
          >
            <tbody>
              {rows.map((row) => (
                <tr key={row.fieldKey || row.customerLabel} className="doc-keep" style={{ borderBottom: `1px solid ${HAIR}` }}>
                  <th
                    scope="row"
                    style={{
                      width: '34%',
                      padding: '6px 10px',
                      textAlign: 'left',
                      verticalAlign: 'top',
                      background: '#F7F8F9',
                      color: NAVY,
                      fontWeight: 700,
                      borderRight: `1px solid ${HAIR}`,
                    }}
                  >
                    {row.customerLabel}
                  </th>
                  <td style={{ padding: '6px 10px', verticalAlign: 'top', color: INK, lineHeight: 1.45 }}>
                    {row.customerValueLabel || row.value}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Numbered 2-up evidence photos (Photo 1..N) for rodent_inspection PDFs so up to
 * 10 attic/perimeter shots stay legible and paginate cleanly without splitting.
 */
export function RodentInspectionEvidencePhotos({ photos, photoSummary, suppressPhotoCaption, markImageFailed }) {
  if (!Array.isArray(photos) || photos.length === 0) return null;
  return (
    <div data-testid="doc-rodent-evidence-photos">
      <SectionHeading>Inspection evidence photos</SectionHeading>
      {photoSummary && (
        <p style={{ margin: '0 0 8px', fontSize: 14, lineHeight: 1.5, color: INK }}>{photoSummary}</p>
      )}
      <div
        className="doc-photo-grid"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12, alignItems: 'start' }}
      >
        {photos.map((photo, index) => {
          const showCaption = !suppressPhotoCaption(photo);
          const captionText = showCaption ? (photo.caption || photo.stateBadge || '') : '';
          return (
            <figure
              key={photo.id || photo.url || index}
              className="doc-keep"
              style={{
                margin: 0,
                padding: 8,
                border: `1px solid ${HAIR}`,
                borderRadius: 10,
                background: '#FFFFFF',
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: NAVY, marginBottom: 5 }}>
                {`Photo ${index + 1}`}
              </div>
              {photo.unavailable ? (
                <div
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center',
                    width: '100%', height: 180, background: '#F7F8F9', borderRadius: 8,
                    border: `1px dashed ${LINE}`, color: MUTED, fontSize: 14, padding: 8, boxSizing: 'border-box',
                  }}
                >
                  Photo unavailable in this document — view it in your online report
                </div>
              ) : (
                <img
                  src={photo.url || photo.data}
                  alt={captionText || `Inspection photo ${index + 1}`}
                  onError={() => markImageFailed?.(photo.url || photo.data)}
                  style={PHOTO_STYLE}
                />
              )}
              {captionText && (
                <figcaption style={{ fontSize: 14, color: INK, lineHeight: 1.45, marginTop: 6 }}>
                  {captionText}
                </figcaption>
              )}
            </figure>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Visual-inspection scope, limitations, and outside-trade notice (Blue Hill Trl).
 */
export function RodentInspectionScopeFooter({ typed }) {
  if (!typed || typed.type !== 'rodent_inspection') return null;
  return (
    <div
      className="doc-keep"
      data-testid="doc-rodent-scope-footer"
      style={{
        marginTop: 14,
        padding: '9px 12px',
        borderRadius: 8,
        border: `1px solid ${LINE}`,
        background: '#F7F8F9',
        fontSize: 14,
        lineHeight: 1.5,
        color: MUTED,
      }}
    >
      <strong style={{ color: NAVY }}>Inspection scope &amp; limitations:</strong>{' '}
      Findings reflect a visual inspection of accessible areas at the time of service. Walls, sealed structural voids,
      and inaccessible attic or roof framing are not opened. Any outside-trade repairs noted (such as HVAC ductwork or
      insulation, roofing/flashing, or screen enclosure repairs) are outside pest-control scope and should be addressed
      by a licensed specialist in that trade.
    </div>
  );
}
