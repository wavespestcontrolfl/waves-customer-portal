import { useState } from 'react';
import CommercialAuditHeader from './CommercialAuditHeader';
import CommercialEpaSdsPacket from './CommercialEpaSdsPacket';
import CommercialCapaList from './CommercialCapaList';
import CommercialFacilityStations from './CommercialFacilityStations';
import './commercialV2.css';

export default function CommercialPartnerSection({
  commercialPartner,
  stationMap = null,
  token = null,
  live = true,
  inspectorMode = false,
  defaultPacketOpen = false,
}) {
  const [packetOpen, setPacketOpen] = useState(Boolean(defaultPacketOpen));

  if (!commercialPartner?.enabled) return null;

  return (
    <div data-section="commercial-partner-mode">
      <CommercialAuditHeader
        auditHeader={commercialPartner.auditHeader}
        capaSummary={commercialPartner.capa?.summary}
        businessAdvisory={commercialPartner.businessAdvisory}
        token={token}
        canCreateInspectorLink={Boolean(commercialPartner.inspectorShare?.canCreateLink)}
        inspectorMode={inspectorMode}
        packetOpen={packetOpen}
        onTogglePacket={() => setPacketOpen((prev) => !prev)}
        live={live}
      />
      <CommercialEpaSdsPacket
        items={commercialPartner.epaSdsPacket || []}
        open={packetOpen || inspectorMode}
      />
      <CommercialCapaList capa={commercialPartner.capa} />
      <CommercialFacilityStations
        facilityStations={commercialPartner.facilityStations}
        stationMap={stationMap}
      />
    </div>
  );
}
