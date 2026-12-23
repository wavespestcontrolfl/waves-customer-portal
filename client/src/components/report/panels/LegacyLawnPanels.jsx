import { useEffect } from 'react';
import { FileCheck2 } from 'lucide-react';
import { outsideSlider } from '../../../lib/lawn-slider';
import {
  CALIBRATION_STATUS_LABELS,
  formatDate,
  formatEnumLabel,
  formatIrrigationInches,
  formatShortDate,
  formatWaterInches,
  lawnAssessmentBody,
  lawnMetricRows,
  lawnPhotoAlt,
  lawnScoreLabel,
  lawnWaterLine,
  trackReportEvent,
} from './reportPanelUtils';

// Water-balance block: compares what the lawn receives (scheduled irrigation +
// rainfall) to the grass×season recommendation.
export function LawnWaterBalance({ water = {}, grassLabel = 'lawn', mode = 'live', overwateringObserved = false }) {
  const advice = water?.irrigationAdvice;
  if (!advice) {
    const line = lawnWaterLine(water);
    return line ? <div className="lawn-water-line">{line}</div> : null;
  }
  const recommended = formatWaterInches(advice.recommendedInchesPerWeek);

  if (advice.profileMissing) {
    return (
      <div className="lawn-water-line lawn-water-balance" data-water-status="unknown">
        We recommend about <strong>{recommended}/week</strong> of total water (rain + irrigation) for your {grassLabel} this time of year.{' '}
        {mode === 'live'
          ? <a className="lawn-water-cta" href="/?tab=property">Add your irrigation schedule</a>
          : <span>Add your irrigation schedule in the portal</span>}{' '}
        so we can tailor this to your lawn.
      </div>
    );
  }

  const applied = formatWaterInches(advice.appliedInchesPerWeek);
  const gap = formatWaterInches(Math.abs(Number(advice.differentialInchesPerWeek) || 0));
  const gettingPhrase = advice.rainKnown
    ? <>Your lawn is getting about <strong>{applied}/week</strong> of water (irrigation + rain)</>
    : <>You're applying about <strong>{applied}/week</strong> of irrigation</>;
  let message;
  if (advice.status === 'surplus') {
    message = overwateringObserved
      ? <>{gettingPhrase} — roughly {gap} more than the ~{recommended} your {grassLabel} needs this season, and the fungal/mushroom signs in today's photos line up with over-watering. Easing back on irrigation should reduce them along with weed pressure.</>
      : <>{gettingPhrase} — roughly {gap} more than the ~{recommended} your {grassLabel} needs this season. Easing back on irrigation can reduce fungus, mushrooms, and weed pressure.</>;
  } else if (advice.status === 'deficit') {
    message = <>{gettingPhrase} — roughly {gap} short of the ~{recommended} your {grassLabel} needs this season.</>;
  } else if (advice.status === 'rain_unknown') {
    message = <>You're applying about <strong>{applied}/week</strong> of irrigation. We couldn't read recent rainfall to finish the water balance — the seasonal target for your {grassLabel} is about {recommended}/week.</>;
  } else {
    message = <>{gettingPhrase}, right around the ~{recommended} target for this season.</>;
  }
  return <div className="lawn-water-line lawn-water-balance" data-water-status={advice.status}>{message}</div>;
}

export function LawnMowingHeight({ mowing }) {
  if (!mowing || mowing.heightIn == null) return null;
  const g = mowing.grassType;
  const grassLabel = g && g !== 'unknown' && g !== 'mixed' ? formatEnumLabel(g) : 'lawn';
  const h = <strong>{mowing.heightIn}&Prime;</strong>;
  const band = mowing.bandLabel;
  let message;
  if (mowing.status === 'below') {
    message = <>Your {grassLabel} is being cut low at {h} (ideal {band}) — raising the mower helps avoid scalping and stress.</>;
  } else if (mowing.status === 'above') {
    message = <>Your {grassLabel} is running a bit long at {h} — easing toward the {band} range keeps it healthiest.</>;
  } else {
    message = <>Your {grassLabel} is being kept at {h} — right in the ideal {band} range.</>;
  }
  return (
    <div className="lawn-water-line lawn-mowing-height" data-mowing-status={mowing.status}>
      <span className="lawn-mowing-label">Mowing height</span> {message}
    </div>
  );
}

export function LawnTrendChart({ trend = [], summary }) {
  const width = 320;
  const height = 120;
  const padding = { top: 12, right: 16, bottom: 24, left: 36 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;
  const points = trend.filter((point) => point.overallScore != null);
  if (points.length < 2) return null;
  const xFor = (index) => {
    if (points.length <= 1) return padding.left + chartWidth / 2;
    return padding.left + (index * chartWidth) / (points.length - 1);
  };
  const yFor = (score) => {
    const clamped = Math.max(0, Math.min(100, Number(score) || 0));
    return padding.top + ((100 - clamped) * chartHeight) / 100;
  };
  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${xFor(index)} ${yFor(point.overallScore)}`).join(' ');

  return (
    <svg
      className="lawn-trend-chart"
      role="img"
      aria-label={summary || 'Lawn health trend over recent assessments'}
      viewBox={`0 0 ${width} ${height}`}
    >
      {[0, 50, 100].map((value) => (
        <g key={value}>
          <line x1={padding.left} x2={width - padding.right} y1={yFor(value)} y2={yFor(value)} className="chart-gridline" />
          <text x={padding.left - 8} y={yFor(value)} textAnchor="end" dominantBaseline="middle" className="chart-label">{value}</text>
        </g>
      ))}
      <line x1={padding.left} y1={padding.top} x2={padding.left} y2={height - padding.bottom} className="chart-axis" />
      <line x1={padding.left} y1={yFor(0)} x2={width - padding.right} y2={yFor(0)} className="chart-axis" />
      {points.length > 1 && <path d={path} className="lawn-health-line" fill="none" />}
      {points.map((point, index) => {
        const label = point.date ? formatDate(point.date).replace(/, \d{4}$/, '') : `Visit ${index + 1}`;
        return (
          <g
            key={`${point.date || index}-${point.overallScore}`}
            className="pressure-point-hit"
            tabIndex={0}
            role="img"
            aria-label={`${label}: ${point.overallScore}% lawn health`}
          >
            <title>{`${label}: ${point.overallScore}% lawn health`}</title>
            <circle cx={xFor(index)} cy={yFor(point.overallScore)} r="10" className="pressure-point-target" />
            <circle cx={xFor(index)} cy={yFor(point.overallScore)} r={index === points.length - 1 ? 4 : 3} className="lawn-health-point" />
            <text x={xFor(index)} y={height - 6} textAnchor="middle" className="chart-label">
              {formatShortDate(point.date) || `V${index + 1}`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function LawnAssessmentCard({ assessment, mode, token, embedded = false }) {
  useEffect(() => {
    if (mode !== 'live' || !assessment) return;
    trackReportEvent(token, 'lawn_assessment_viewed');
  }, [assessment, mode, token]);

  if (!assessment?.scores) return null;
  const score = assessment.scores.overallScore;
  const Root = embedded ? 'div' : 'section';
  const profile = assessment.turfProfile;
  const irrigationInches = formatIrrigationInches(profile?.irrigationInchesPerWeek);
  const rawGrass = String(profile?.grassType || '').toLowerCase().trim();
  const hasKnownGrass = !!rawGrass && rawGrass !== 'unknown' && rawGrass !== 'mixed';
  const grassLabel = hasKnownGrass ? formatEnumLabel(profile.grassType) : 'lawn';
  const fungusControl = Number(assessment.scores?.fungusControl);
  const overwateringObserved = assessment.overwateringSignal === true
    || (Number.isFinite(fungusControl) && fungusControl > 0 && fungusControl <= 50);
  const metricRows = lawnMetricRows(assessment);
  const visiblePhotos = outsideSlider(assessment.photos).slice(0, 3);
  const trendPoints = (assessment.trend || []).filter((point) => point.overallScore != null);
  const hasTrend = trendPoints.length >= 2;

  return (
    <Root className={`${embedded ? 'lawn-assessment-card lawn-assessment-card-embedded' : 'report-card lawn-assessment-card'}`} data-section="lawn-assessment">
      <div className="section-eyebrow">Lawn intelligence</div>
      <div className={`lawn-assessment-layout${hasTrend ? '' : ' lawn-assessment-layout-no-trend'}`}>
        <div>
          <h2>{assessment.customerSummary || 'Lawn health assessment is ready.'}</h2>
          <div className="lawn-overall-score">
            <span>{score != null ? `${score}%` : '-'}</span>
            <div>
              <strong>{lawnScoreLabel(score)}</strong>
              <em>Overall lawn health</em>
            </div>
          </div>
          <p className="pressure-summary">{lawnAssessmentBody(assessment)}</p>
          {profile && (
            <div className="lawn-profile-line">
              {[
                hasKnownGrass ? formatEnumLabel(profile.grassType) : null,
                profile.lawnSqft ? `${Number(profile.lawnSqft).toLocaleString()} sq ft turf` : null,
                profile.irrigationType ? `${formatEnumLabel(profile.irrigationType)} irrigation` : null,
                irrigationInches ? `${irrigationInches} irrigation` : null,
              ].filter(Boolean).join(' · ')}
            </div>
          )}
        </div>
        {hasTrend && <LawnTrendChart trend={assessment.trend || []} summary={assessment.customerSummary} />}
      </div>
      <LawnWaterBalance water={assessment.waterContext} grassLabel={grassLabel} mode={mode} overwateringObserved={overwateringObserved} />
      <div className="lawn-score-grid">
        {metricRows.map(([label, value]) => (
          <div className="lawn-score-cell" key={label}>
            <div className="sr-cell-label">{label}</div>
            <div className="lawn-score-value">{value != null ? `${value}%` : '-'}</div>
          </div>
        ))}
      </div>
      {visiblePhotos.length > 0 && (
        <div className="lawn-photo-strip">
          {visiblePhotos.map((photo) => (
            <figure key={photo.id}>
              <img src={photo.url} alt={lawnPhotoAlt(photo)} />
              <figcaption>{photo.labelPicked || photo.zoneLabel || formatEnumLabel(photo.zone || photo.type || 'Turf photo')}</figcaption>
            </figure>
          ))}
        </div>
      )}
      {assessment.beforeAfter?.improvement?.overall != null && (
        <div className="lawn-before-after-line">
          Since first assessment: {assessment.beforeAfter.improvement.overall > 0 ? '+' : ''}{assessment.beforeAfter.improvement.overall} overall points.
        </div>
      )}
    </Root>
  );
}

export function LawnProtocolCard({ protocol, mode = 'live' }) {
  const window = protocol?.window;
  if (!protocol || !window) return null;
  const tasks = Array.isArray(window.requiredTasks) ? window.requiredTasks : [];
  const products = Array.isArray(protocol.products) ? protocol.products : [];
  const complianceGate = (protocol.gates || []).find((gate) => gate.type === 'ordinance');
  const serviceNote = window.customerNoteTemplates?.[0];
  const equipment = protocol.equipment || {};
  const calibration = protocol.calibration || {};
  const application = protocol.application || {};
  const assignment = protocol.assignment || {};
  const inventory = application.inventory || {};
  const substitutions = Array.isArray(application.substitutions) ? application.substitutions : [];
  const appliedCarrier = application.carrierGalPer1000 ?? calibration.carrierGalPer1000 ?? window.defaultCarrierGalPer1000;
  const sourceLabel = protocol.source === 'completion_ledger'
    ? 'Completed visit'
    : protocol.source === 'appointment_assignment'
      ? 'Assigned appointment'
      : 'Seasonal protocol';

  return (
    <section data-glass="card" className="sr-section lawn-protocol-section" id="lawn-protocol">
      <h2>Seasonal lawn protocol</h2>
      <p>{window.goal || 'Today’s lawn visit followed the current St. Augustine seasonal protocol for this property.'}</p>
      <div className="sr-grid-3">
        <div className="sr-cell">
          <div className="sr-cell-label">Program window</div>
          <div className="sr-cell-value">{window.title}</div>
        </div>
        <div className="sr-cell">
          <div className="sr-cell-label">Production mode</div>
          <div className="sr-cell-value">{String(window.productionMode || '').replace(/_/g, ' ') || 'Protocol route'}</div>
        </div>
        <div className="sr-cell">
          <div className="sr-cell-label">Carrier target</div>
          <div className="sr-cell-value">{appliedCarrier ? `${appliedCarrier} gal / 1,000 sq ft` : 'Scout or premium route'}</div>
        </div>
        <div className="sr-cell">
          <div className="sr-cell-label">Report source</div>
          <div className="sr-cell-value">{sourceLabel}</div>
        </div>
        <div className="sr-cell">
          <div className="sr-cell-label">Equipment</div>
          <div className="sr-cell-value">{equipment.systemName || 'Calibrated equipment'}</div>
        </div>
        <div className="sr-cell">
          <div className="sr-cell-label">Calibration</div>
          <div className="sr-cell-value">
            {CALIBRATION_STATUS_LABELS[calibration.status] || formatEnumLabel(calibration.status || 'Recorded')}
          </div>
        </div>
      </div>
      {(application.treatedSqft || application.totalCarrierGal || calibration.verifiedAt || assignment.assignedAt) && (
        <div className="supporting-detail-card" style={{ marginTop: 12 }}>
          <div className="sr-cell-label">Application record</div>
          <p>
            {[
              application.treatedSqft ? `${Number(application.treatedSqft).toLocaleString()} sq ft treated` : null,
              application.totalCarrierGal ? `${application.totalCarrierGal} gallons carrier used` : null,
              inventory.deductedCount ? `${inventory.deductedCount} inventory deduction${inventory.deductedCount === 1 ? '' : 's'} recorded` : null,
              calibration.verifiedAt ? `calibration verified ${formatDate(calibration.verifiedAt)}` : null,
              assignment.assignedAt && !application.treatedSqft ? `assigned ${formatDate(assignment.assignedAt)}` : null,
            ].filter(Boolean).join(' · ')}
          </p>
        </div>
      )}
      {complianceGate && (
        <div className="supporting-detail-card" style={{ marginTop: 12 }}>
          <div className="sr-cell-label">Compliance gate</div>
          <p>{complianceGate.ruleText}</p>
        </div>
      )}
      {tasks.length > 0 && (
        <div className="supporting-detail-card" style={{ marginTop: 12 }}>
          <div className="sr-cell-label">Field checks tied to this visit</div>
          <p>{tasks.map((task) => formatEnumLabel(task)).join(', ')}</p>
        </div>
      )}
      {application.expectedResponse?.window && (
        <div className="supporting-detail-card" style={{ marginTop: 12 }}>
          <div className="sr-cell-label">What we are watching next</div>
          <p>{application.expectedResponse.window}</p>
        </div>
      )}
      {substitutions.length > 0 && (
        <div className="supporting-detail-card" style={{ marginTop: 12 }}>
          <div className="sr-cell-label">Approved product substitution</div>
          <p>
            {substitutions.map((sub) => (
              `${sub.substituteProductName || 'Approved substitute'} used in place of ${sub.originalProductName || 'the planned product'}`
            )).join(' · ')}
          </p>
        </div>
      )}
      {products.length > 0 && (
        <details className="solution-detail report-accordion" open={mode !== 'live'}>
          <summary>
            <span>Protocol products and gates</span>
            <span className="accordion-action">Details</span>
          </summary>
          <div className="accordion-body solution-detail-body">
            {products.slice(0, 8).map((product) => (
              <div className="solution-product-detail" key={product.id || product.productName}>
                <div className="solution-product-name">{product.productName}</div>
                <p>
                  {formatEnumLabel(product.role)}
                  {product.ratePer1000 != null ? ` · ${product.ratePer1000} ${product.rateUnit || ''}/1,000 sq ft` : ' · label-rate or condition-gated'}
                </p>
              </div>
            ))}
          </div>
        </details>
      )}
      {serviceNote && <p className="smart-status-detail">{serviceNote}</p>}
    </section>
  );
}

export function LawnProgramOverviewCard({ context }) {
  if (!context) return null;
  const facts = [
    context.turfType ? { label: 'Turf program', value: context.turfType } : null,
    context.referenceAt ? { label: context.contextVerb === 'sent' ? 'Outline sent' : 'Outline recorded', value: formatDate(context.referenceAt) } : null,
    Number(context.viewCount || 0) > 0 ? { label: 'Client views', value: String(context.viewCount) } : null,
    Number(context.productCardCount || 0) > 0 ? { label: 'Product facts', value: `${context.productCardCount} reviewed` } : null,
  ].filter(Boolean);

  return (
    <section data-glass="card" className="report-card lawn-program-overview-card" data-section="lawn-program-overview">
      <div className="lawn-program-heading">
        <div className="lawn-program-icon" aria-hidden="true">
          <FileCheck2 size={20} />
        </div>
        <div>
          <div className="section-eyebrow">Lawn care program</div>
          <h2>{context.linked ? 'Program overview linked to this report' : 'How this report fits your lawn program'}</h2>
        </div>
      </div>
      <p className="lawn-program-copy">{context.contextCopy}</p>
      <p className="lawn-program-distinction">{context.distinctionCopy}</p>
      {facts.length > 0 && (
        <div className="lawn-program-facts">
          {facts.map((fact) => (
            <div className="lawn-program-fact" key={fact.label}>
              <div className="sr-cell-label">{fact.label}</div>
              <strong>{fact.value}</strong>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
