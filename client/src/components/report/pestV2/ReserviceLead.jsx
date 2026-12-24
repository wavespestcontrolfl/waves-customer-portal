// The live pest re-service report: one glass card per thing the customer told us (their words, what we did, why that
// product), what to expect, the next visit, and the product and safety record folded at the end.
// The server decides every phrase (reserviceAsksReport.items); this file only draws it. A payload without `items`
// keeps the standard pest layout.
import React from 'react';
import CustomerReportHeader from '../CustomerReportHeader';
import { actionButtonStyle, reserviceLeadRows } from '../panels/reportPanelUtils';
import './reserviceLead.css';

const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

export function reserviceLeadView(data, mode) {
  const report = data?.reserviceAsksReport;
  if (mode !== 'live' || !Array.isArray(report?.items)) return null;
  const { items, steps } = reserviceLeadRows(report);
  if (!items.length) return null;
  return {
    headline: textOf(report.headline) || 'we came back and took care of it',
    items,
    expectation: textOf(report.expectation),
    steps,
    topic: data.reserviceEligible === true ? textOf(report.stillSeeing) : '',
    billingLine: textOf(data.reserviceReport?.billingLine),
  };
}

function AskCard({ item }) {
  return (
    <section data-glass="card" className="sr-section reservice-lead-card">
      <div data-gt="eyebrow" className="reservice-row-label">{item.label}</div>
      {item.words && <h2 className="reservice-lead-words">{item.words}</h2>}
      <p className="reservice-lead-line">{item.line}</p>
      {item.why && (
        <div data-glass="soft" className="reservice-row reservice-lead-why">
          <h3 data-gt="h3x">{item.why.title}</h3>
          {item.why.lines.map((line) => <p key={line}>{line}</p>)}
        </div>
      )}
    </section>
  );
}

function Expectation({ view }) {
  if (!view.steps.length) return view.expectation ? <p className="reservice-lead-line">{view.expectation}</p> : null;
  return (
    <dl className="reservice-lead-steps">
      {view.steps.map((step) => (
        <div key={step.when}>
          <dt>{step.when}</dt>
          <dd>{step.text}</dd>
        </div>
      ))}
    </dl>
  );
}

function ProductRow({ product, precautions }) {
  const adjuvant = product?.category === 'adjuvant';
  const epa = textOf(product?.epa_reg);
  return (
    <div data-glass="soft" className="reservice-row">
      <div className="reservice-did-subject">{product?.name}</div>
      {adjuvant
        ? <p>Helps the spray cover evenly and stick. It isn’t a pesticide.</p>
        : textOf(product?.active_ingredient) && <p>{product.active_ingredient}</p>}
      {epa && epa !== 'N/A' && <p>{`EPA Reg. No. ${epa}`}</p>}
      {precautions.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}

export default function ReserviceLead({ data, view, firstName, serviceLabel, dateLabel, slots }) {
  const products = (Array.isArray(data.applications) ? data.applications : []).filter((app) => app?.product?.name)
    .sort((a, b) => Number(a.product.category === 'adjuvant') - Number(b.product.category === 'adjuvant'));
  return (
    <>
      <section className="service-report-hero" id="service-status">
        <CustomerReportHeader
          className="service-report-hero-copy"
          eyebrow={`Service report · ${serviceLabel}`}
          title={`Hi ${firstName}, ${view.headline}`}
          customerName={data.customerName}
          customerEmail={data.customerEmail}
          customerPhone={data.customerPhone}
          address={data.serviceAddress}
        />
        <div data-glass="card" className="service-status-card reservice-lead-status">
          {slots.readiness}
          {slots.technician}
          <p className="reservice-lead-meta">{[dateLabel, view.billingLine].filter(Boolean).map((line) => <span key={line}>{line}</span>)}</p>
        </div>
      </section>
      <div id="reservice-asks" data-section="reservice-asks">
        {view.items.map((item, index) => <AskCard key={`${item.label}-${index}`} item={item} />)}
      </div>
      {(view.steps.length > 0 || view.expectation || view.topic) && (
        <section data-glass="card" className="sr-section reservice-lead-card">
          <h2>What to expect</h2>
          <Expectation view={view} />
          {view.topic && (
            <a data-glass-accent="" className="reservice-lead-cta" href="/?tab=schedule" style={actionButtonStyle('primary')}>
              {`Still seeing ${view.topic}? Tell us`}
            </a>
          )}
        </section>
      )}
      {slots.upcoming}
      {slots.review}
      <section data-glass="card" className="sr-section reservice-lead-card" id="products-applied">
        <details className="reservice-lead-details">
          <summary><h2>Products and safety</h2></summary>
          <div className="reservice-rows reservice-rows-stacked">
            {products.map((app, index) => <ProductRow key={`${app.product.name}-${index}`} product={app.product} precautions={slots.precautions(app)} />)}
          </div>
          {slots.poison}
        </details>
      </section>
      {slots.tools}
    </>
  );
}
