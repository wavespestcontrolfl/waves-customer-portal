import { useEffect, useState } from 'react';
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
  const [capaState, setCapaState] = useState(commercialPartner?.capa || null);
  useEffect(() => { setCapaState(commercialPartner?.capa || null); }, [commercialPartner?.capa]);

  if (!commercialPartner?.enabled) return null;
  const activeCapa = capaState || commercialPartner.capa;

  return (
    <div data-section="commercial-partner-mode">
      <CommercialAuditHeader
        auditHeader={commercialPartner.auditHeader}
        capaSummary={activeCapa?.summary}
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
      <CommercialCapaList capa={activeCapa} token={token} live={live} inspectorMode={inspectorMode} onCapaChange={setCapaState} />
      <CommercialFacilityStations
        facilityStations={commercialPartner.facilityStations}
        stationMap={stationMap}
      />
    </div>
  );
}
