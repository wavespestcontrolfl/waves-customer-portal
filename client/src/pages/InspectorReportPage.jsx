import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Printer } from 'lucide-react';
import { CustomerColumn, PublicStateCard } from '../components/brand';
import PublicLoadError from '../components/PublicLoadError';
import CommercialPartnerSection from '../components/report/commercialV2/CommercialPartnerSection';
import { API_BASE } from '../components/report/panels/reportPanelUtils';
import { useGlassSurface } from '../glass/glass-engine';
import { COLORS, FONTS } from '../theme-brand';

function useInspectorRobotsMeta() {
  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined;
    let meta = document.querySelector('meta[name="robots"]');
    let created = false;
    const prevContent = meta ? meta.getAttribute('content') : null;
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'robots');
      document.head.appendChild(meta);
      created = true;
    }
    meta.setAttribute('content', 'noindex, nofollow');
    return () => {
      if (created) meta.remove();
      else if (prevContent === null) meta.removeAttribute('content');
      else meta.setAttribute('content', prevContent);
    };
  }, []);
}

export default function InspectorReportPage() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useGlassSurface(true);
  useInspectorRobotsMeta();

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(false);

    fetch(`${API_BASE}/reports/inspector/${encodeURIComponent(token || '')}/data`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!active) return;
        if (res.status === 404) {
          setData(null);
          setLoading(false);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = await res.json();
        if (!active) return;
        setData(payload);
        setLoading(false);
      })
      .catch((err) => {
        if (!active || err?.name === 'AbortError') return;
        setLoadError(true);
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [token, attempt]);

  if (loading) {
    return (
      <CustomerColumn>
        <div
          data-glass="card"
          className="cp-card"
          style={{ fontFamily: FONTS.body, textAlign: 'center', padding: 28 }}
        >
          Loading inspector compliance packet...
        </div>
      </CustomerColumn>
    );
  }

  if (loadError) {
    return (
      <CustomerColumn>
        <PublicLoadError resource="inspector report" onRetry={() => setAttempt((a) => a + 1)} />
      </CustomerColumn>
    );
  }

  if (!data || !data.inspectorMode || !data.auditHeader) {
    return (
      <CustomerColumn>
        <PublicStateCard state="not-found" contact="none" title="Inspector link not available">
          This read-only inspector link is invalid, expired, or has been revoked.
        </PublicStateCard>
      </CustomerColumn>
    );
  }

  const commercialPartner = {
    enabled: true,
    auditHeader: data.auditHeader,
    businessAdvisory: data.businessAdvisory,
    epaSdsPacket: data.epaSdsPacket || [],
    capa: data.capa,
    facilityStations: data.facilityStations,
    inspectorShare: { canCreateLink: false },
  };

  return (
    <CustomerColumn>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
        <button
          type="button"
          className="cp-btn-outline"
          onClick={() => window.print()}
          style={{ fontFamily: FONTS.body }}
        >
          <Printer size={16} aria-hidden="true" />
          <span>Print Audit Packet</span>
        </button>
      </div>

      <CommercialPartnerSection
        commercialPartner={commercialPartner}
        stationMap={data.stationMap}
        inspectorMode
        defaultPacketOpen
        live
      />

      {data.visitSummary && (
        <section
          data-glass="card"
          className="cp-card"
          data-section="inspector-visit-summary"
          style={{ fontFamily: FONTS.body }}
        >
          <div className="cp-eyebrow">Service Documentation</div>
          <h3 style={{ fontSize: 20, fontWeight: 700, color: COLORS.glassNavy, margin: '0 0 8px', fontFamily: FONTS.heading }}>
            Visit Summary
          </h3>
          <p style={{ fontSize: 16, lineHeight: 1.55, color: COLORS.textBody, margin: 0 }}>
            {data.visitSummary}
          </p>
        </section>
      )}
    </CustomerColumn>
  );
}
