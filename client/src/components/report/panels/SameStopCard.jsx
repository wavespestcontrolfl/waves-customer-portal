// GATE_ONE_TEXT_PER_STOP: the stop's other services, since only the first one finished sends the customer a text.
import { actionButtonStyle } from './reportPanelUtils';

export default function SameStopCard({ data, mode }) {
  const services = data?.sameStopServices;
  if (mode !== 'live' || !Array.isArray(services) || !services.length) return null;
  return (
    <section data-glass="card" className="report-card same-stop-card" data-section="same-stop">
      <h2>Also at this visit</h2>
      <div className="service-status-grid">
        {services.map(({ name, reportPath }, index) => (
          <div className="sr-cell plan-visit-row" key={`${index}-${name}`}>
            <div className="sr-cell-value plan-visit-label">{name}</div>
            {reportPath
              ? <a className="plan-visit-reschedule" href={reportPath} data-glass-accent="" style={{ ...actionButtonStyle('plain'), minHeight: 44, padding: '0 14px' }} aria-label={`${name} report`}>View report</a>
              : <span>In progress</span>}
          </div>
        ))}
      </div>
    </section>
  );
}
