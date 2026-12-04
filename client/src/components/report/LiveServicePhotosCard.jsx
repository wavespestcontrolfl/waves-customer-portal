import { Camera } from 'lucide-react';
import { COLORS, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';

/**
 * Live-only lift for attached non-lawn service photos (owner 2026-12-04
 * "build core"): moves attached field photos up beside Visit Summary /
 * Findings on live web reports (matching rodentReportRefresh) without
 * duplicating the bottom gallery and while leaving PDF / static renders and
 * V2 lawn / tree-shrub photo galleries untouched.
 */
export function shouldLiftServicePhotos(data, mode, isLawnReport) {
  if (mode !== 'live') return false;
  if (!data || !Array.isArray(data.photos) || data.photos.length === 0) return false;
  if (data.reportV2 || data.rodentReportRefresh || isLawnReport) return false;
  return true;
}

export default function LiveServicePhotosCard({ data, mode, isLawnReport }) {
  if (!shouldLiftServicePhotos(data, mode, isLawnReport)) return null;
  return (
    <section
      data-glass="card"
      data-testid="live-service-photos-card"
      className="sr-section"
      id="photos"
      aria-label="Photos from today's visit"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span
          aria-hidden="true"
          style={{
            width: 34,
            height: 34,
            borderRadius: 10,
            background: '#EDF6FC',
            color: COLORS.glassNavy,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <Camera size={18} />
        </span>
        <h2 style={{ margin: 0, fontFamily: FONTS.heading, fontSize: 18, fontWeight: 700, color: CUSTOMER_SURFACE.text }}>
          Photos from today&apos;s visit
        </h2>
      </div>
      {data.typedReport?.photoSummary && (
        <p className="sr-ink" style={{ fontSize: 15, color: CUSTOMER_SURFACE.body, lineHeight: 1.55, margin: '0 0 14px' }}>
          {data.typedReport.photoSummary}
        </p>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
        {data.photos.map((photo, index) => (
          <figure
            key={photo.id || index}
            style={{
              margin: 0,
              padding: 8,
              borderRadius: 10,
              border: '1px solid rgba(4, 57, 94, 0.12)',
              background: '#FFFFFF',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {photo.url && (
              <img
                src={photo.url}
                alt={photo.caption || 'Service photo'}
                style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 8, border: '0.5px solid #d4d4d4', display: 'block' }}
              />
            )}
            <figcaption className="sr-cell-value" style={{ fontSize: 14, lineHeight: 1.45, color: CUSTOMER_SURFACE.body }}>
              {photo.caption || photo.stateBadge || 'Documented during this visit'}
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}

/**
 * Legacy bottom Field photos section — kept for PDF/static renders and legacy
 * assessed lawn reports, suppressed whenever LiveServicePhotosCard lifted them
 * above so photos and #photos never duplicate.
 */
export function BottomFieldPhotosCard({ data, mode, isLawnReport }) {
  if (!Array.isArray(data?.photos) || !data.photos.length) return null;
  if (data.reportV2 || data.rodentReportRefresh || shouldLiftServicePhotos(data, mode, isLawnReport)) return null;
  return (
    <section data-glass="card" className="sr-section" id="photos">
      <h2>Field photos</h2>
      {data.typedReport?.photoSummary && (
        <p className="sr-ink" style={{ fontSize: 16, color: '#04395E', lineHeight: 1.5, margin: '0 0 16px' }}>
          {data.typedReport.photoSummary}
        </p>
      )}
      <div className="sr-grid-3">
        {data.photos.map((photo, index) => (
          <div className="sr-cell" key={photo.id || index}>
            {photo.url && <img src={photo.url} alt={photo.caption || 'Service photo'} style={{ width: '100%', borderRadius: 6, border: '0.5px solid #d4d4d4' }} />}
            <div className="sr-cell-value">{photo.caption || photo.stateBadge || 'Service photo'}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
