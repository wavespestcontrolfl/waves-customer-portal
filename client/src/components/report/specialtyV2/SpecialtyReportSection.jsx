import './specialtyVisuals.css';
import { FONTS } from '../../../theme-brand';
import {
  GuaranteePill,
  LifecycleCurveVisual,
  RodentSuiteVisual,
  WavesMisterVisual,
} from './SpecialtyVisualsPrimitives';

function renderFamilyBody(visual) {
  if (visual.family === 'rodent_suite') return <RodentSuiteVisual visual={visual} />;
  if (visual.family === 'waves_mister') return <WavesMisterVisual visual={visual} />;
  if (visual.family === 'bed_bug' || visual.family === 'flea') {
    return <LifecycleCurveVisual visual={visual} />;
  }
  return null;
}

export default function SpecialtyReportSection({ visual, live = true }) {
  if (!live || !visual?.family) return null;
  const body = renderFamilyBody(visual);
  if (!body) return null;

  return (
    <section
      data-glass="card"
      className="sv-card"
      data-section={`specialty-visual-${visual.family}`}
      style={{ fontFamily: FONTS.body }}
    >
      <div className="sv-title-row">
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <div className="sv-eyebrow">{visual.eyebrow}</div>
          <h3 className="sv-title" style={{ fontFamily: FONTS.heading }}>{visual.title}</h3>
          {visual.subtitle && <p className="sv-sub">{visual.subtitle}</p>}
        </div>
        <GuaranteePill badge={visual.guaranteeBadge} />
      </div>
      {body}
    </section>
  );
}
