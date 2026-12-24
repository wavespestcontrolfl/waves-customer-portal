import React from 'react';

function fmtGallons(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return '';
  return Number.isInteger(n) ? `${n}` : `${Number(n.toFixed(2))}`;
}

export function formatBoraCareVolumeLine(summary) {
  if (!summary) return '';
  const conc = fmtGallons(summary.concentrateGal);
  const finished = fmtGallons(summary.finishedSolutionGal);
  const dilution = String(summary.dilutionLabel || '').trim();
  if (conc && finished && dilution) {
    return `${conc} gal concentrate (${dilution} · ${finished} gal mixed solution)`;
  }
  if (conc && dilution) return `${conc} gal concentrate (${dilution})`;
  if (conc) return `${conc} gal concentrate`;
  if (dilution) return dilution;
  return '';
}

export function buildBoraCareFacts(summary) {
  const inspectionOnly = summary.inspectionOnly === true;
  const volumeLine = inspectionOnly ? '' : formatBoraCareVolumeLine(summary);
  const facts = [];
  if (summary.confirmedAtticSqFt) {
    facts.push({ label: 'Attic floor', value: `${Number(summary.confirmedAtticSqFt).toLocaleString('en-US')} sq ft` });
  }
  if (volumeLine) facts.push({ label: 'Product & mix applied', value: volumeLine });
  if (!inspectionOnly && summary.applicationMethodLabel) {
    facts.push({ label: 'Application method', value: summary.applicationMethodLabel });
  }
  if (summary.targetOrganism) facts.push({ label: 'Target organism', value: summary.targetOrganism });
  if (Array.isArray(summary.treatedAreas) && summary.treatedAreas.length > 0) {
    facts.push({ label: inspectionOnly ? 'Areas inspected' : 'Areas treated', value: summary.treatedAreas.join(', ') });
  }
  if (Array.isArray(summary.exclusions) && summary.exclusions.length > 0) {
    facts.push({ label: 'Access limitations', value: summary.exclusions.join(', ') });
  }
  if (!inspectionOnly && summary.noticeLocation) {
    facts.push({ label: 'Florida treatment notice', value: `Posted at ${summary.noticeLocation}` });
  }
  return facts;
}

export function isBoraCareApplication(app) {
  if (!app || typeof app !== 'object') return false;
  const prod = app.product || {};
  const epa = String(prod.epa_reg || prod.epa_reg_number || app.epaReg || '').trim();
  if (epa) return epa === '64405-1';
  const name = String(prod.name || app.productName || app.product_name || '').trim();
  return /\bbora[\s_-]*care\b/i.test(name);
}

// A product saved with no area gets every zone of the home, and that reads as the whole property. Bora-Care goes on bare wood only.
const WHOLE_PROPERTY = new Set(['Your whole property', 'Whole property']);

export function resolveBoraCareAreaLabel(rawLabel, boraCareSummary, { fallbackToTreatedAreas = false, hideAreas = false, app } = {}) {
  if (hideAreas) return null;
  const isBoraCare = isBoraCareApplication(app);
  const noArea = (isBoraCare && WHOLE_PROPERTY.has(rawLabel)) || (boraCareSummary && rawLabel === 'Treated area recorded');
  if (!noArea) return rawLabel;
  if (fallbackToTreatedAreas && (!app || isBoraCare)) return boraCareSummary?.treatedAreas?.join(', ') || null;
  return null;
}

export function BoraCarePdfSection({ summary, SectionHeader, InfoRow, mutedColor }) {
  if (!summary || typeof summary !== 'object') return null;
  const facts = buildBoraCareFacts(summary);
  return (
    <div className="doc-keep">
      <SectionHeader>{summary.title || 'Bora-Care Wood Treatment'}</SectionHeader>
      {facts.map((fact) => (
        <InfoRow key={fact.label} label={fact.label}>{fact.value}</InfoRow>
      ))}
      {summary.scopeNote && (
        <p style={{ margin: '4px 0 0', fontSize: 14, lineHeight: 1.45, color: mutedColor }}>
          {summary.scopeNote}
        </p>
      )}
    </div>
  );
}

export default function BoraCareReportCard({ summary }) {
  if (!summary || typeof summary !== 'object') return null;

  const facts = buildBoraCareFacts(summary);

  return (
    <section
      data-glass="card"
      className="sr-section"
      id="boracare-wood-treatment"
      data-section="boracare-wood-treatment"
    >
      <div className="section-eyebrow">{summary.eyebrow || 'Borate Wood Treatment'}</div>
      <h2>{summary.title || 'Bora-Care Wood Treatment'}</h2>
      {summary.subtitle && <p style={{ marginTop: 4 }}>{summary.subtitle}</p>}

      {facts.length > 0 && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 10,
            marginTop: 12,
          }}
        >
          {facts.map((fact) => (
            <div className="sr-cell" key={fact.label}>
              <div className="sr-cell-label">{fact.label}</div>
              <div className="sr-cell-value">{fact.value}</div>
            </div>
          ))}
        </div>
      )}

      {summary.scopeNote && (
        <p className="map-context-copy" style={{ marginTop: 12, marginBottom: 0 }}>
          {summary.scopeNote}
        </p>
      )}
    </section>
  );
}
