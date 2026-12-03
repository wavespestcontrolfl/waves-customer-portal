import { useState } from 'react';
import { Building2, Check, Copy, FileText, ShieldCheck } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';
import { API_BASE } from '../panels/reportPanelUtils';

function AuditReadinessRing({ cleared = 0, total = 0, scorePct = 100, live = true }) {
  const r = 40;
  const circ = Math.round(2 * Math.PI * r);
  const clampedPct = Math.max(0, Math.min(100, Number.isFinite(scorePct) ? scorePct : 100));
  const offset = Math.round(circ * (1 - clampedPct / 100));
  const strokeColor = clampedPct === 100 ? '#166534' : COLORS.blueDark;
  const centerLabel = total > 0 ? `${cleared}/${total}` : '100%';

  return (
    <svg
      viewBox="0 0 100 100"
      width="88"
      height="88"
      role="img"
      aria-label={`Audit readiness: ${centerLabel}`}
      className={live ? 'cp-live' : undefined}
      style={{
        display: 'block',
        flexShrink: 0,
        '--cp-ring-circ': circ,
        '--cp-ring-offset': offset,
      }}
    >
      <circle cx="50" cy="50" r={r} fill="none" stroke="rgba(4, 57, 94, 0.14)" strokeWidth="9" />
      <circle
        cx="50"
        cy="50"
        r={r}
        fill="none"
        stroke={strokeColor}
        strokeWidth="9"
        strokeLinecap="round"
        strokeDasharray={circ}
        strokeDashoffset={offset}
        transform="rotate(-90 50 50)"
        className="cp-ring-progress"
      />
      <text
        x="50"
        y="56"
        textAnchor="middle"
        fontSize="18"
        fontWeight="700"
        fill={COLORS.glassNavy}
        style={{ fontFamily: FONTS.body }}
      >
        {centerLabel}
      </text>
    </svg>
  );
}

const LINK_BUTTON_LABELS = {
  creating: 'Creating Inspector Link...',
  copied: 'Read-Only Inspector Link Copied',
  idle: 'Copy Read-Only Inspector Link',
  error: 'Copy Read-Only Inspector Link',
};

function formatAuditServiceDate(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T12:00:00Z`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    }
  }
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime()) && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  return value;
}

function AuditHeaderMetaStrip({ auditHeader }) {
  const license = auditHeader.fdacsLicense || 'JB351547';
  const serviceDateLabel = formatAuditServiceDate(auditHeader.serviceDate);
  const applicatorLine = auditHeader.applicatorFdacsId
    ? `${auditHeader.applicatorName} · ID #${auditHeader.applicatorFdacsId}`
    : auditHeader.applicatorName;

  return (
    <div className="cp-meta-strip">
      {serviceDateLabel && (
        <div className="cp-meta-box">
          <div className="cp-meta-label">Service Date</div>
          <div>{serviceDateLabel}</div>
        </div>
      )}
      {auditHeader.serviceTypeLabel && (
        <div className="cp-meta-box">
          <div className="cp-meta-label">Service Program</div>
          <div>{auditHeader.serviceTypeLabel}</div>
        </div>
      )}
      {auditHeader.applicatorName && (
        <div className="cp-meta-box">
          <div className="cp-meta-label">Serviced By</div>
          <div>{applicatorLine}</div>
        </div>
      )}
      <div className="cp-meta-box">
        <div className="cp-meta-label">Compliance Standard</div>
        <div>
          <Building2 size={14} aria-hidden="true" style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
          {`FDACS Commercial #${license}`}
        </div>
      </div>
    </div>
  );
}

function InspectorLinkFeedback({ status, copiedUrl }) {
  if (status === 'copied' && copiedUrl) {
    return (
      <div className="cp-detail-box" role="status">
        <strong>Read-only inspector link ready:</strong>{' '}
        <span>{copiedUrl}</span>
        <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 4 }}>
          Hides billing, pricing, and contact phone/email. Health and food-safety inspectors can view EPA/SDS sheets, station checks, and action items only.
        </div>
      </div>
    );
  }
  if (status === 'error') {
    return (
      <div className="cp-detail-box" role="alert">
        Unable to create an inspector share link right now. Please try again.
      </div>
    );
  }
  return null;
}

function resolveInspectorUrl(payload) {
  if (payload?.inspectorPath && typeof window !== 'undefined') {
    return `${window.location.origin}${payload.inspectorPath}`;
  }
  return payload?.inspectorUrl || null;
}

function AuditHeaderActions({
  showTogglePacket,
  packetOpen,
  onTogglePacket,
  showCopyButton,
  linkStatus,
  onCopyInspectorLink,
}) {
  return (
    <div className="cp-actions">
      {showTogglePacket && (
        <button
          type="button"
          className="cp-btn-primary"
          aria-expanded={packetOpen}
          onClick={onTogglePacket}
        >
          <FileText size={16} aria-hidden="true" />
          <span>{packetOpen ? 'Hide EPA & SDS Packet' : 'Open EPA & SDS Packet'}</span>
        </button>
      )}
      {showCopyButton && (
        <button
          type="button"
          className="cp-btn-outline"
          onClick={onCopyInspectorLink}
          disabled={linkStatus === 'creating'}
        >
          {linkStatus === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          <span>{LINK_BUTTON_LABELS[linkStatus] || LINK_BUTTON_LABELS.idle}</span>
        </button>
      )}
    </div>
  );
}

async function copyTextSafe(text) {
  if (typeof navigator?.clipboard?.writeText !== 'function') return;
  await navigator.clipboard.writeText(text);
}

function resolveAuditStatusBadge(capaSummary, fallbackLabel) {
  const { open = 0, managerMarkedFixed = 0, total = 0 } = capaSummary || {};
  if (Number(open) > 0) return { cls: 'cp-status-pill cp-status-pill--attention', label: 'Follow-Up Items Noted' };
  if (Number(managerMarkedFixed) > 0) return { cls: 'cp-status-pill cp-status-pill--pending', label: 'Pending Waves Verification' };
  return { cls: 'cp-status-pill cp-status-pill--ready', label: Number(total) > 0 ? 'Audit Ready' : (fallbackLabel || 'Audit Ready') };
}

export default function CommercialAuditHeader({
  auditHeader,
  capaSummary = {},
  businessAdvisory,
  token = null,
  canCreateInspectorLink = false,
  inspectorMode = false,
  packetOpen = false,
  onTogglePacket,
  live = true,
}) {
  const [linkStatus, setLinkStatus] = useState('idle');
  const [copiedUrl, setCopiedUrl] = useState(null);

  if (!auditHeader) return null;

  const { cleared = 0, total = 0, scorePct = 100, statusLabel: capaStatusLabel } = capaSummary;
  const { cls: statusClass, label: headerStatusLabel } = resolveAuditStatusBadge(capaSummary, auditHeader.statusLabel);

  const handleCopyInspectorLink = async () => {
    if (!token || !canCreateInspectorLink || linkStatus === 'creating') return;
    setLinkStatus('creating');
    try {
      const response = await fetch(`${API_BASE}/reports/${encodeURIComponent(token)}/inspector-link`, {
        method: 'POST',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const targetUrl = resolveInspectorUrl(await response.json());
      if (!targetUrl) throw new Error('missing inspector url');
      await copyTextSafe(targetUrl);
      setCopiedUrl(targetUrl);
      setLinkStatus('copied');
    } catch {
      setLinkStatus('error');
    }
  };

  const facilityLine = [
    auditHeader.facilityAddress,
    `FDACS Lic #${auditHeader.fdacsLicense || 'JB351547'}`,
  ].filter(Boolean).join(' · ');

  return (
    <section
      data-glass="card"
      className="cp-card"
      data-section="commercial-audit-header"
      style={{ fontFamily: FONTS.body }}
    >
      <div className="cp-header-top">
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <div className="cp-eyebrow">
            {inspectorMode ? 'Read-Only Health Inspector View' : 'Commercial Partner Audit Report'}
          </div>
          <h2 className="cp-title" style={{ fontFamily: FONTS.heading }}>
            {auditHeader.businessName}
          </h2>
          <p className="cp-sub">{facilityLine}</p>
        </div>
        <span className={statusClass}>
          <ShieldCheck size={16} strokeWidth={2.2} aria-hidden="true" />
          <span>{headerStatusLabel}</span>
        </span>
      </div>

      <div className="cp-ring-row">
        <AuditReadinessRing cleared={cleared} total={total} scorePct={scorePct} live={live} />
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.glassNavy }}>
            Sanitation &amp; Structural Readiness
          </div>
          <p style={{ fontSize: 15, color: COLORS.textBody, margin: '4px 0 0', lineHeight: 1.5 }}>
            {capaStatusLabel || 'Commercial service documentation verified and ready for audit.'}
          </p>
          {businessAdvisory && (
            <p style={{ fontSize: 14, color: COLORS.slate600, margin: '6px 0 0', lineHeight: 1.45 }}>
              {businessAdvisory}
            </p>
          )}
        </div>
      </div>

      <AuditHeaderMetaStrip auditHeader={auditHeader} />

      <AuditHeaderActions
        showTogglePacket={typeof onTogglePacket === 'function'}
        packetOpen={packetOpen}
        onTogglePacket={onTogglePacket}
        showCopyButton={!inspectorMode && canCreateInspectorLink}
        linkStatus={linkStatus}
        onCopyInspectorLink={handleCopyInspectorLink}
      />

      <InspectorLinkFeedback status={linkStatus} copiedUrl={copiedUrl} />
    </section>
  );
}
