import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';

const CATEGORY_LABEL = {
  sanitation: 'Sanitation',
  structural: 'Structural',
  conducive: 'Conducive Condition',
};

export default function CommercialCapaList({ capa }) {
  const items = Array.isArray(capa?.items) ? capa.items : [];

  return (
    <section
      data-glass="card"
      className="cp-card"
      data-section="commercial-capa-tracker"
      id="capa-tracker"
      style={{ fontFamily: FONTS.body }}
    >
      <div className="cp-eyebrow">Corrective &amp; Preventive Actions (CAPA)</div>
      <h3 style={{ fontSize: 20, fontWeight: 700, color: COLORS.glassNavy, margin: '0 0 6px', fontFamily: FONTS.heading }}>
        Sanitation &amp; Structural Action Tracker
      </h3>
      <p className="cp-sub">
        Read-only audit log — Waves technicians verify and clear completed items on the next scheduled visit.
      </p>

      {!items.length ? (
        <div className="cp-detail-box">
          No open sanitation or structural corrective actions were flagged on this visit.
        </div>
      ) : (
        <div className="cp-capa-list">
          {items.map((item) => {
            const isClear = item.status === 'verified_cleared';
            const pillClass = isClear
              ? 'cp-status-pill cp-status-pill--ready'
              : 'cp-status-pill cp-status-pill--attention';
            return (
              <div
                key={item.id}
                className={`cp-capa-item${isClear ? ' cp-capa-item--clear' : ''}`}
              >
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.blueDark, marginBottom: 2 }}>
                    {CATEGORY_LABEL[item.category] || 'Facility Item'}
                  </div>
                  <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.glassNavy }}>
                    {item.title}
                  </div>
                  {item.detail && (
                    <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 4, lineHeight: 1.45 }}>
                      {item.detail}
                    </div>
                  )}
                </div>
                <span className={pillClass}>
                  {isClear ? <CheckCircle2 size={15} aria-hidden="true" /> : <AlertTriangle size={15} aria-hidden="true" />}
                  <span>{item.statusLabel || (isClear ? 'Verified Clear' : 'Open — Waves Verifies Next Visit')}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
