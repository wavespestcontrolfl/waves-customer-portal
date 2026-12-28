import { useState } from 'react';
import { COLORS, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import useIsMobile from '../../hooks/useIsMobile';
import { resolveApiAssetUrl } from '../../utils/apiAssetUrl';
import { estimateCard, estimateInnerBox } from './cardStyles';
import { KICKER_STYLE } from './EstimateHero';
import ExclusionWorkDiagram, { hasExclusionStudio } from './ExclusionWorkDiagram';
import FieldFindingPhotoCard, { hasFieldFindingPhoto } from './FieldFindingPhotoCard';
import MistingLayoutCard from './MistingLayoutCard';
import RoofPointsCard, { hasRoofPoints } from './RoofPointsCard';

const listOf = (value) => (Array.isArray(value) ? value : []);
const labelStyle = { fontSize: 14, color: CUSTOMER_SURFACE.muted, textTransform: 'uppercase' };
const noteStyle = { marginTop: 8, fontSize: 14, color: CUSTOMER_SURFACE.muted, lineHeight: 1.5 };

// The picture that stands in for the satellite photo, or null when the photo stays.
function replacementVisual({ mistingLayout, exclusionStudio, roofPoints, address }, failed, onFailed) {
  if (mistingLayout?.imageUrl && !failed.misting) return <MistingLayoutCard layout={mistingLayout} address={address} onImageError={() => onFailed('misting')} />;
  if (hasExclusionStudio(exclusionStudio)) return <ExclusionWorkDiagram studio={exclusionStudio} address={address} variant="card" />;
  if (!failed.roof && hasRoofPoints(roofPoints)) return <RoofPointsCard points={roofPoints} address={address} onImageError={() => onFailed('roof')} />;
  return null;
}

function SatellitePhoto({ url, address, onError }) {
  return (
    <img src={resolveApiAssetUrl(url)} alt={`Satellite view of ${address || 'your property'}`} loading="lazy" onError={onError} style={{ display: 'block', width: '100%', maxHeight: 320, objectFit: 'cover', borderRadius: 10, border: `1px solid ${CUSTOMER_SURFACE.border}`, background: '#F7F5EE' }} />
  );
}

function PhotoNotes({ noVisitLine, showNoVisitLine, showOutlineNote }) {
  return (
    <>
      {showNoVisitLine ? <div data-testid="no-visit-line" style={noteStyle}>{noVisitLine}</div> : null}
      {showOutlineNote ? <div style={noteStyle}>Red outline: your property boundary from county records.</div> : null}
    </>
  );
}

function MetricTiles({ metrics }) {
  const phone = useIsMobile(560);
  if (!metrics.length) return null;
  return (
    <div className="gc-ai-metrics" style={{
      display: 'grid',
      // Three metrics share one row (owner 2026-07-10); any other count wraps.
      gridTemplateColumns: metrics.length === 3 ? 'repeat(3, 1fr)' : 'repeat(auto-fit, minmax(132px, 1fr))',
      gap: 12,
      marginTop: 16,
    }}>
      {metrics.map((metric) => (
        <div key={`${metric.label}-${metric.value}`} style={estimateInnerBox({ padding: phone ? '10px 10px' : '12px 12px' })}>
          <div style={{ ...labelStyle, letterSpacing: phone ? '0.03em' : '0.06em', marginBottom: 2 }}>{metric.label}</div>
          <div style={{ fontFamily: FONTS.serif, fontSize: 16, fontWeight: 500, color: CUSTOMER_SURFACE.text }}>{metric.value}</div>
        </div>
      ))}
    </div>
  );
}

function SourcedFact({ fact }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 12px',
      background: COLORS.white, border: `1px solid ${CUSTOMER_SURFACE.border}`, borderRadius: 10,
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ ...labelStyle, letterSpacing: '0.08em', marginBottom: 4 }}>{fact.label}</div>
        <div style={{ fontFamily: FONTS.serif, fontSize: 18, fontWeight: 500, color: CUSTOMER_SURFACE.text }}>{fact.value}</div>
      </div>
      <span style={{
        flex: 'none', padding: '4px 8px', borderRadius: 999, background: '#E3F5FD', color: '#065A8C', fontSize: 14,
        fontWeight: 700, lineHeight: 1, textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap',
      }}>
        {fact.source}
      </span>
    </div>
  );
}

// Where each fact came from, the county parcel match, and the confirm-on-site note.
function ShowYourWork({ work }) {
  const facts = listOf(work?.facts);
  if (!work) return null;
  return (
    <div style={{ display: 'grid', gap: 12, marginTop: 16, paddingTop: 16, borderTop: `1px solid ${CUSTOMER_SURFACE.border}` }}>
      <div style={{ ...labelStyle, letterSpacing: '0.08em', fontWeight: 700 }}>Where these details came from</div>
      {facts.length ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 }}>
          {facts.map((fact) => <SourcedFact key={`${fact.label}-${fact.value}`} fact={fact} />)}
        </div>
      ) : null}
      {[work.parcelLine, work.qualityNote].filter(Boolean).map((line) => (
        <p key={line} style={{ margin: 0, fontSize: 14, color: CUSTOMER_SURFACE.body, lineHeight: 1.5 }}>{line}</p>
      ))}
    </div>
  );
}

function SignalTiles({ signals }) {
  if (!signals.length) return null;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginTop: 16 }}>
      {signals.map((signal) => (
        <div
          key={signal}
          style={{
            // The glass theme recolors text but never border-left, so this is already the glass blue.
            border: `1px solid ${CUSTOMER_SURFACE.border}`, borderLeft: '4px solid #0A7EC2', borderRadius: 10,
            background: COLORS.white, padding: '12px 12px', color: '#3F4A65', fontSize: 16, lineHeight: 1.5,
          }}
        >
          {signal}
        </div>
      ))}
    </div>
  );
}

function CardIntro({ intelligence, flush }) {
  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <div style={{ ...KICKER_STYLE, marginBottom: 8 }}>{intelligence.eyebrow}</div>
        <h2 style={{ fontFamily: FONTS.serif, fontSize: 24, fontWeight: 500, lineHeight: 1.2, color: CUSTOMER_SURFACE.text, margin: 0, letterSpacing: 0 }}>
          {intelligence.title}
        </h2>
      </div>
      <p className="gc-lead" style={{ margin: flush ? '0' : '0 0 14px', color: '#3F4A65', fontSize: 14, lineHeight: 1.5 }}>
        {intelligence.body}
      </p>
    </>
  );
}

// The Waves AI card: what we know about the property behind the price. `data` is the
// /data body, `intelligence` its words and numbers (see intelligenceForPage).
export default function PropertyIntelligenceCard({ intelligence, data, noVisitLine, lockInCta }) {
  const [failed, setFailed] = useState({});
  const [failedPhoto, setFailedPhoto] = useState(null);
  const { showYourWork, fieldFindingPhoto, estimate: { address } } = data;
  const findingCard = <FieldFindingPhotoCard photo={fieldFindingPhoto} />;
  if (!intelligence) return findingCard;
  const visual = replacementVisual({ ...data, address }, failed, (kind) => setFailed((now) => ({ ...now, [kind]: true })));
  const photoReplaced = Boolean(visual) || hasFieldFindingPhoto(fieldFindingPhoto);
  const metrics = listOf(intelligence.metrics);
  const satelliteUrl = showYourWork?.overlaySatelliteUrl || intelligence.satelliteUrl;
  const photo = satelliteUrl ? <SatellitePhoto url={satelliteUrl} address={address} onError={() => setFailedPhoto(satelliteUrl)} /> : null;
  return (
    <>{findingCard}<section style={estimateCard()}>
      <CardIntro intelligence={intelligence} flush={!satelliteUrl && !photoReplaced && !metrics.length} />
      {visual || photo}
      {photoReplaced ? null : (
        <PhotoNotes
          noVisitLine={noVisitLine}
          showNoVisitLine={Boolean(noVisitLine && satelliteUrl) && failedPhoto !== satelliteUrl}
          showOutlineNote={Boolean(showYourWork?.overlaySatelliteUrl)}
        />
      )}
      <MetricTiles metrics={metrics} />
      <ShowYourWork work={showYourWork} />
      <SignalTiles signals={listOf(intelligence.signals)} />
      {lockInCta}
    </section></>
  );
}
