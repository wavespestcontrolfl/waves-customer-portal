import { ExternalLink, FileText } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';

export default function CommercialEpaSdsPacket({ items = [], open = true }) {
  if (!open) return null;

  return (
    <section
      data-glass="card"
      className="cp-card"
      data-section="commercial-epa-sds-packet"
      id="epa-sds-packet"
      style={{ fontFamily: FONTS.body }}
    >
      <div className="cp-eyebrow">Official Compliance Packet</div>
      <h3 style={{ fontSize: 20, fontWeight: 700, color: COLORS.glassNavy, margin: '0 0 6px', fontFamily: FONTS.heading }}>
        EPA Labels &amp; Safety Data Sheets (SDS)
      </h3>
      <p className="cp-sub">
        Products documented on this visit with EPA registration numbers and direct manufacturer label/SDS links.
      </p>

      {!items.length ? (
        <div className="cp-detail-box">
          No chemical or bait products were logged on this inspection visit.
        </div>
      ) : (
        <div className="cp-sds-list">
          {items.map((item) => (
            <article className="cp-sds-row" key={item.key || item.name}>
              <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.glassNavy }}>
                  {item.name}
                </div>
                <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 4, lineHeight: 1.45 }}>
                  {[
                    `EPA Reg: ${item.epaReg || 'Not EPA-registered'}`,
                    item.activeIngredient ? `Active: ${item.activeIngredient}` : null,
                    item.signalWord ? `Signal: ${item.signalWord}` : null,
                    item.applicationArea ? `Area: ${item.applicationArea}` : null,
                  ].filter(Boolean).join(' · ')}
                </div>
              </div>

              <div className="cp-sds-links">
                {item.labelUrl && (
                  <a
                    className="cp-link-pill"
                    href={item.labelUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <FileText size={15} aria-hidden="true" />
                    <span>EPA Label</span>
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                )}
                {item.sdsUrl && (
                  <a
                    className="cp-link-pill"
                    href={item.sdsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <FileText size={15} aria-hidden="true" />
                    <span>SDS Sheet</span>
                    <ExternalLink size={14} aria-hidden="true" />
                  </a>
                )}
                {!item.labelUrl && !item.sdsUrl && (
                  <span style={{ fontSize: 14, color: COLORS.slate600 }}>
                    On file with Waves Pest Control
                  </span>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
