// GATE_ONE_REPORT_PER_STOP: one report for every service finished at a stop (server/services/service-report/stop-one-report.js).
import CustomerReportHeader from './CustomerReportHeader';

/** The reports this page shows: the opened one, then the stop's other services as [{ token, data }]. */
export const stopParts = (data) => data?.stopReport?.parts || [];
/** True on a report whose own greeting and status card the stop's header replaces. */
export const inStopReport = (data) => Boolean(data?.stopReport || data?.stopPart);

const shortName = (name) => String(name || '').replace(/\s+service$/i, '').replace(/ service and /gi, ' and ').trim();

function listed(names) {
  return names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function StopReportLead({ data, firstName, serviceName, date, cleanText, bondLines }) {
  if (!data.stopReport) return null;
  const meta = [date, data.technician?.name || data.technicianName].filter(Boolean).join(' · ');
  const lines = [data, ...stopParts(data).map((part) => part.data)].flatMap(bondLines).map(({ label }) => label);
  // A technician's own note is never reworded.
  const paragraph = data.stopReport.paragraph.map(({ text, ownNote }) => (ownNote ? text : cleanText(text))).join(' ');
  const names = [serviceName, ...stopParts(data).map(({ name }) => name)].map(shortName).filter(Boolean);
  return (
    <section className="service-report-hero" id="service-status">
      <CustomerReportHeader
        className="service-report-hero-copy"
        title={`Hi ${firstName}, your ${listed(names)} services are complete`}
        customerName={data.customerName} customerEmail={data.customerEmail} customerPhone={data.customerPhone} address={data.serviceAddress}
      />
      {meta && <p className="sr-meta" style={{ margin: 0 }}>{meta}</p>}
      {lines.map((line) => <p key={line} className="sr-meta" style={{ margin: 0 }}>{line}</p>)}
      {paragraph && (
        <div data-glass="card" className="report-card" data-section="stop-summary">
          <p className="ai-summary-body" style={{ margin: 0 }}>{paragraph}</p>
        </div>
      )}
    </section>
  );
}

/** A service's name above its own details. Nothing on a page of one visit. */
export function StopServiceTitle({ data, name }) {
  if (!data.stopPart && !stopParts(data).length) return null;
  return <h2 className="stop-service-title" style={{ margin: '32px 0 0' }}>{shortName(name)}</h2>;
}

/** `prev` with only its map links from `fresh`, for every service already on the page. A service finished since then waits for the next open. */
export function withFreshMaps(prev, fresh) {
  const next = {
    ...prev,
    treatmentMap: prev.treatmentMap
      ? { ...prev.treatmentMap, satellite: fresh.treatmentMap?.satellite ?? prev.treatmentMap.satellite }
      : prev.treatmentMap,
    stationMap: fresh.stationMap ?? prev.stationMap, extraStationMaps: fresh.extraStationMaps ?? prev.extraStationMaps,
  };
  if (!prev.stopReport) return next;
  const freshData = new Map(stopParts(fresh).map(({ token, data }) => [token, data]));
  const parts = stopParts(prev).map((part) => (freshData.has(part.token) ? { ...part, data: withFreshMaps(part.data, freshData.get(part.token)) } : part));
  return { ...next, stopReport: { ...prev.stopReport, parts } };
}
