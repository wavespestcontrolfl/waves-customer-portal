import {
  actionButtonStyle,
  reserviceAsksView,
  reserviceCardView,
} from './reportPanelUtils';

function ReserviceAsksCard({ id, step, title, children }) {
  return (
    <section data-glass="card" className="sr-section reservice-card" id={id} data-section={id} aria-labelledby={`${id}-title`}>
      <h3 data-gt="h3x" id={`${id}-title`} className="reservice-card-title">
        <span className="reservice-step" aria-hidden="true">{step}</span>
        {title}
      </h3>
      {children}
    </section>
  );
}

function ReserviceAsksReport({ data }) {
  const view = reserviceAsksView(data?.reserviceAsksReport);
  if (!view) return null;
  const { title, summary, told, did, products, expectation, topic } = view;
  const canRebook = data.reserviceEligible === true && Boolean(topic);
  const cards = [
    {
      id: 'reservice-asks-told',
      title: 'What you told us',
      body: (
        <div className="reservice-rows reservice-rows-stacked">
          {told.map((row, index) => (
            <div key={`${row.label}-${index}`} data-glass="soft" className="reservice-row">
              <div data-gt="eyebrow" className="reservice-row-label">{row.label}</div>
              {row.words && (
                <div className="reservice-row-value" data-quoted={row.quoted ? 'true' : 'false'}>{row.words}</div>
              )}
            </div>
          ))}
        </div>
      ),
    },
    did.length > 0 && {
      id: 'reservice-asks-did',
      title: 'What we did for each',
      body: (
        <div className="reservice-rows reservice-rows-stacked">
          {did.map((row, index) => (
            <div key={`${row.subject}-${index}`} data-glass="soft" className="reservice-row">
              <div className="reservice-did-head">
                <span data-glass="chip" className="reservice-chip">{row.chip}</span>
                {row.subject && <span className="reservice-did-subject">{row.subject}</span>}
              </div>
              <div className="reservice-row-value">{row.line}</div>
            </div>
          ))}
        </div>
      ),
    },
    products.length > 0 && {
      id: 'reservice-asks-products',
      title: 'Products and how they help',
      body: (
        <div className="reservice-rows reservice-rows-stacked">
          {products.map((row, index) => (
            <div key={`${row.name}-${index}`} data-glass="soft" className="reservice-row">
              <div className="reservice-did-subject">{row.name}</div>
              {row.where && <div className="reservice-row-value">{`Where: ${row.where}`}</div>}
              {row.how && (
                <>
                  <div data-gt="eyebrow" className="reservice-row-label reservice-how-label">How it helps</div>
                  <div className="reservice-row-value">{row.how}</div>
                </>
              )}
            </div>
          ))}
        </div>
      ),
    },
    (expectation || canRebook) && {
      id: 'reservice-asks-expect',
      title: 'What to expect',
      body: (
        <>
          {expectation && <p className="reservice-card-body">{expectation}</p>}
          {canRebook && (
            <div className="reservice-card-cta">
              <a data-glass-accent="" href="/?tab=schedule" style={actionButtonStyle('primary')}>
                {`Still seeing ${topic}? Tell us`}
              </a>
            </div>
          )}
        </>
      ),
    },
  ].filter(Boolean);
  return (
    <div id="reservice-asks" data-section="reservice-asks">
      <section data-glass="card" className="sr-section reservice-card" aria-labelledby="reservice-asks-heading">
        <h2 data-gt="h3x" id="reservice-asks-heading">{title}</h2>
        {summary && <p className="reservice-card-body">{summary}</p>}
      </section>
      {cards.map((card, index) => (
        <ReserviceAsksCard key={card.id} id={card.id} step={index + 1} title={card.title}>{card.body}</ReserviceAsksCard>
      ))}
    </div>
  );
}

export function ReserviceReportCardContent({ data, mode }) {
  if (mode === 'live' && data?.reserviceAsksReport) return <ReserviceAsksReport data={data} />;
  const view = mode === 'live' ? reserviceCardView(data?.reserviceReportCard) : null;
  if (!view) return null;
  const {
    toldLine, toldQuoted, toldPests, showTold, rows: didRows, safetyLine, showDid, topic,
  } = view;
  const canRebook = data.reserviceEligible === true && Boolean(topic);
  if (!showTold && !showDid && !canRebook) return null;
  const cta = canRebook ? (
    <div className="reservice-card-cta">
      <a data-glass-accent="" href="/?tab=schedule" style={actionButtonStyle('primary')}>
        {`Still seeing ${topic}? Tell us`}
      </a>
    </div>
  ) : null;
  return (
    <>
      {showTold && (
        <section data-glass="card" className="sr-section reservice-card" id="reservice-you-told-us" data-section="reservice-you-told-us">
          <h2 data-gt="h3x">You told us</h2>
          {toldLine && (
            <p className="reservice-card-body" data-quoted={toldQuoted ? 'true' : 'false'}>{toldLine}</p>
          )}
          {toldPests.length > 0 && (
            <div className="reservice-chips" role="list" aria-label="What you reported">
              {toldPests.map((pest) => (
                <span key={pest} role="listitem" data-glass="chip" className="reservice-chip">{pest}</span>
              ))}
            </div>
          )}
          {!showDid && cta}
        </section>
      )}
      {showDid && (
        <section data-glass="card" className="sr-section reservice-card" id="reservice-what-we-did" data-section="reservice-what-we-did">
          <h2 data-gt="h3x">What we did</h2>
          {didRows.length > 0 && (
            <div className="reservice-rows">
              {didRows.map(([label, value]) => (
                <div key={label} data-glass="soft" className="reservice-row">
                  <div data-gt="eyebrow" className="reservice-row-label">{label}</div>
                  <div className="reservice-row-value">{value}</div>
                </div>
              ))}
            </div>
          )}
          {safetyLine && <p className="reservice-card-body">{safetyLine}</p>}
          {cta}
        </section>
      )}
      {!showTold && !showDid && cta && (
        <section data-glass="card" className="sr-section reservice-card" id="reservice-still-seeing" data-section="reservice-still-seeing">
          {cta}
        </section>
      )}
    </>
  );
}

export default ReserviceReportCardContent;
