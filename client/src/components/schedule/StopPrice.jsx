// admin-ui-standard: v1
// What this stop costs the customer (owner 2026-12-28): each visit's price and what makes it up, what to collect, then the price
// list for sizing rodent work on site. The server sends every figure (server/services/visit-price.js).
function Lines({ rows }) {
  return rows.map(({ label, price }) => (
    <div key={label} className="stop-price-row"><dt>{label}</dt><dd>{price}</dd></div>
  ));
}

export default function StopPrice({ prices, collect }) {
  const priced = prices.filter((price) => price.amount);
  // Two rodent services on one stop share their lists.
  const groups = [...new Map(prices.flatMap((price) => price.groups).map((group) => [group.title, group])).values()];
  if (!priced.length && !groups.length && !collect) return null;
  return (
    <section aria-label="Price">
      <h3 className="stop-brief-title">Price</h3>
      <div className="stop-brief-card">
        {priced.map(({ id, name, amount, rows }) => (
          <dl key={id} className="stop-price-group">
            <div className="stop-price-row stop-price-total"><dt>{name}</dt><dd>{amount}</dd></div>
            <Lines rows={rows} />
          </dl>
        ))}
        {collect && <dl className="stop-price-group"><div className="stop-price-row"><dt>{collect.label}</dt><dd>{collect.text}</dd></div></dl>}
        {groups.map(({ title, rows }) => (
          <div key={title} className="stop-price-group">
            <h4 className="stop-price-name">{title}</h4>
            <dl className="m-0"><Lines rows={rows} /></dl>
          </div>
        ))}
      </div>
    </section>
  );
}
