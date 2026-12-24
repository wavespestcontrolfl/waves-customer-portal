// The lawn web report's top card (owner 2026-12-24): what was treated, who came and when, and the walk-on rule. The
// page computes every string; "Next service" and a termite warranty print only when nothing else on the page carries them.
import CustomerReportHeader from '../CustomerReportHeader';
import ProgressSliderCard from '../../lawn/ProgressSliderCard';

export default function LawnStatusFace({ data, title, result, when, badge, detail, nextLabel, bondLines }) {
  return (
    <section className="service-report-hero" id="service-status">
      <CustomerReportHeader
        className="service-report-hero-copy"
        eyebrow={'Service report \u00B7 Lawn care'}
        title={title}
        customerName={data.customerName}
        customerEmail={data.customerEmail}
        customerPhone={data.customerPhone}
        address={data.serviceAddress}
      />
      <ProgressSliderCard slider={data.progressSlider} />
      <div data-glass="card" className="service-status-card">
        <div className="service-status-main">
          <div>
            <div className="smart-status-result">{result}</div>
            {when ? <div className="sr-meta">{when}</div> : null}
          </div>
          {badge ? <div className={`status-badge status-${badge.tone}`}>{badge.label}</div> : null}
        </div>
        {nextLabel || bondLines.length ? (
          <div className="service-status-grid">
            {nextLabel ? (
              <div className="sr-cell">
                <div className="sr-cell-label">Next service</div>
                <div className="sr-cell-value">{nextLabel}</div>
                <div className="sr-cell-note">Subject to change</div>
              </div>
            ) : null}
            {bondLines.length ? (
              <div className="sr-cell">
                <div className="sr-cell-label">{bondLines.length > 1 ? 'Termite warranties' : 'Termite warranty'}</div>
                {bondLines.map((line) => <div className="sr-cell-value" key={line}>{line}</div>)}
                <div className="sr-cell-note"><a href="/?tab=documents">View your warranty in the portal</a></div>
              </div>
            ) : null}
          </div>
        ) : null}
        {detail ? <p className="smart-status-detail">{detail}</p> : null}
      </div>
    </section>
  );
}
