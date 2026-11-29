// client/src/components/admin/CustomerMap.jsx
// Extracted from the retired V1 CustomersPage.jsx shared-utility module.
// Lazy-loaded by CustomersPageV2 for the Map view.
import { useState, useEffect, useRef, useMemo } from "react";

const D = {
  bg: "#F1F5F9",
  card: "#FFFFFF",
  border: "#E2E8F0",
  teal: "#0A7EC2",
  green: "#16A34A",
  amber: "#F0A500",
  red: "#C0392B",
  text: "#334155",
  muted: "#64748B",
  white: "#FFFFFF",
  heading: "#0F172A",
  inputBorder: "#CBD5E1",
};

// ═══════════════════════════════════════════════════════════════════
// CUSTOMER MAP — Interactive Google Maps with customer pins
// ═══════════════════════════════════════════════════════════════════
const MAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || "";
const TIER_PIN_COLORS = {
  Platinum: "#E5E4E2",
  Gold: "#FDD835",
  Silver: "#90CAF9",
  Bronze: "#CD7F32",
  "One-Time": "#0A7EC2",
};
const STAGE_PIN_COLORS = {
  active_customer: "#16A34A",
  won: "#16A34A",
  new_lead: "#0A7EC2",
  contacted: "#0A7EC2",
  estimate_sent: "#F0A500",
  at_risk: "#C0392B",
  churned: "#C0392B",
};

// A marker needs a real stored coordinate pair. null/undefined must not coerce
// to 0 and a (0, 0) pair is the "never located" placeholder, not a customer.
function storedCoordinates(c) {
  if (c?.lat == null || c?.lng == null || c.lat === "" || c.lng === "") return null;
  const lat = Number(c.lat);
  const lng = Number(c.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

const NO_MAP_ROWS = [];

function hasMappableAddress(c) {
  const text = [c?.address, c?.city].filter(Boolean).join(", ");
  return text.replace(/[,\s]/g, "").length >= 5;
}

// The Directory loads the rows (every page of its current search/filters, up
// to its cap) and passes them in; `total` is the server's match count. Markers
// come from stored coordinates only: this component makes no customer request
// and no geocoder call, so a customer is "mapped" only when a marker exists.
function CustomerMap({ customers: rows, total, loading = false, onSelect }) {
  const mapRef = useRef(null);
  const mapInstance = useRef(null);
  const markersRef = useRef([]);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState(null);
  const [filterTier, setFilterTier] = useState("all");
  const [filterStage, setFilterStage] = useState("all");
  const [stats, setStats] = useState({
    mapped: 0,
    notLocated: 0,
    noAddress: 0,
  });
  const [selectedPin, setSelectedPin] = useState(null);
  const customers = Array.isArray(rows) ? rows : NO_MAP_ROWS;

  // Load Google Maps script
  useEffect(() => {
    try {
      if (window.google?.maps) {
        setMapReady(true);
        return;
      }
      if (!MAPS_KEY) return;
      const existingScript = document.querySelector(
        'script[src*="maps.googleapis.com/maps/api/js"]',
      );
      if (existingScript) {
        // Script exists — wait for it to load
        if (window.google?.maps) {
          setMapReady(true);
          return;
        }
        existingScript.addEventListener("load", () => setMapReady(true));
        existingScript.addEventListener("error", () =>
          setMapError("Google Maps failed to load"),
        );
        return;
      }
      const script = document.createElement("script");
      script.src = `https://maps.googleapis.com/maps/api/js?key=${MAPS_KEY}&libraries=places`;
      script.async = true;
      script.defer = true;
      script.onload = () => setMapReady(true);
      script.onerror = () =>
        setMapError("Google Maps script failed to load. Check API key.");
      document.head.appendChild(script);
    } catch (e) {
      setMapError(e.message);
    }
  }, []);

  // Filter customers
  const filtered = useMemo(() => {
    if (!customers || !Array.isArray(customers)) return [];
    return customers.filter((c) => {
      if (
        filterTier !== "all" &&
        (c.tier || null) !== (filterTier === "none" ? null : filterTier)
      )
        return false;
      if (filterStage !== "all" && c.pipelineStage !== filterStage)
        return false;
      return true;
    });
  }, [customers, filterTier, filterStage]);

  // Build map + markers
  useEffect(() => {
    if (!mapReady || !mapRef.current || !window.google?.maps) return undefined;
    let fitTimer = null;
    try {
      // Init map centered on Bradenton/LWR area
      if (!mapInstance.current) {
        mapInstance.current = new window.google.maps.Map(mapRef.current, {
          center: { lat: 27.45, lng: -82.45 },
          zoom: 10,
          mapTypeId: "roadmap",
          styles: [
            { elementType: "geometry", stylers: [{ color: "#1a2332" }] },
            {
              elementType: "labels.text.stroke",
              stylers: [{ color: "#1a2332" }],
            },
            {
              elementType: "labels.text.fill",
              stylers: [{ color: "#8ec3e8" }],
            },
            {
              featureType: "road",
              elementType: "geometry",
              stylers: [{ color: "#2c3e50" }],
            },
            {
              featureType: "water",
              elementType: "geometry",
              stylers: [{ color: "#0e1926" }],
            },
            { featureType: "poi", stylers: [{ visibility: "off" }] },
          ],
        });
      }

      // Clear old markers
      markersRef.current.forEach((m) => m.setMap(null));
      markersRef.current = [];

      // Place markers from stored coordinates only (no geocoding).
      let mapped = 0,
        notLocated = 0,
        noAddress = 0;
      const bounds = new window.google.maps.LatLngBounds();

      function placeMarker(c, position) {
        const color =
          TIER_PIN_COLORS[c.tier] ||
          STAGE_PIN_COLORS[c.pipelineStage] ||
          "#0A7EC2";
        const marker = new window.google.maps.Marker({
          position,
          map: mapInstance.current,
          icon: {
            path: window.google.maps.SymbolPath.CIRCLE,
            scale: 8,
            fillColor: color,
            fillOpacity: 0.9,
            strokeColor: "#fff",
            strokeWeight: 2,
          },
          title: `${c.firstName} ${c.lastName}`,
        });

        marker.addListener("click", () => {
          setSelectedPin(c);
        });

        markersRef.current.push(marker);
      }

      filtered.forEach((c) => {
        const position = storedCoordinates(c);
        if (position) {
          placeMarker(c, position);
          mapped++;
          bounds.extend(position);
        } else if (hasMappableAddress(c)) {
          notLocated++;
        } else {
          noAddress++;
        }
      });

      setStats({ mapped, notLocated, noAddress });

      if (mapped > 0) {
        fitTimer = setTimeout(() => {
          if (bounds.getNorthEast().equals(bounds.getSouthWest())) {
            mapInstance.current.setCenter(bounds.getCenter());
            mapInstance.current.setZoom(14);
          } else {
            mapInstance.current.fitBounds(bounds, 50);
          }
        }, 1500);
      }
    } catch (e) {
      console.error("[CustomerMap] Error:", e);
      setMapError(e.message);
    }
    return () => {
      if (fitTimer) clearTimeout(fitTimer);
    };
  }, [mapReady, filtered]);

  if (!MAPS_KEY) {
    return (
      <div
        style={{
          background: D.card,
          borderRadius: 12,
          padding: 40,
          textAlign: "center",
          border: `1px solid ${D.border}`,
        }}
      >
        {" "}
        <div style={{ fontSize: 32, marginBottom: 12 }}></div>{" "}
        <div
          style={{
            fontSize: 15,
            fontWeight: 500,
            color: D.heading,
            marginBottom: 4,
          }}
        >
          Map unavailable
        </div>{" "}
        <div style={{ fontSize: 14, color: D.muted }}>
          Customer addresses are still available in the Directory.
        </div>{" "}
      </div>
    );
  }

  if (mapError) {
    return (
      <div
        style={{
          background: D.card,
          borderRadius: 12,
          padding: 40,
          textAlign: "center",
          border: `1px solid ${D.border}`,
        }}
      >
        {" "}
        <div style={{ fontSize: 32, marginBottom: 12 }}></div>{" "}
        <div
          style={{
            fontSize: 15,
            fontWeight: 500,
            color: D.red,
            marginBottom: 4,
          }}
        >
          Map Error
        </div>{" "}
        <div style={{ fontSize: 14, color: D.muted }}>{mapError}</div>{" "}
        <div style={{ fontSize: 14, color: D.muted, marginTop: 8 }}>
          Ensure Maps JavaScript API is enabled in Google Cloud Console.
        </div>{" "}
      </div>
    );
  }

  if (!mapReady) {
    return (
      <div
        style={{
          background: D.card,
          borderRadius: 12,
          padding: 40,
          textAlign: "center",
          border: `1px solid ${D.border}`,
        }}
      >
        {" "}
        <div style={{ fontSize: 14, color: D.muted }}>Loading map...</div>{" "}
      </div>
    );
  }

  return (
    <div>
      {/* Filter bar */}
      <div
        style={{
          display: "flex",
          gap: 10,
          marginBottom: 12,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        {" "}
        <select
          value={filterTier}
          onChange={(e) => setFilterTier(e.target.value)}
          style={{
            padding: "10px 12px",
            background: D.bg,
            border: `1px solid ${D.border}`,
            borderRadius: 8,
            color: D.text,
            fontSize: 14,
          }}
        >
          {" "}
          <option value="all">All Tiers</option>{" "}
          <option value="Platinum">Platinum</option>{" "}
          <option value="Gold">Gold</option>{" "}
          <option value="Silver">Silver</option>{" "}
          <option value="Bronze">Bronze</option>{" "}
          <option value="One-Time">One-Time</option>{" "}
          <option value="none">No Plan</option>{" "}
        </select>{" "}
        <select
          value={filterStage}
          onChange={(e) => setFilterStage(e.target.value)}
          style={{
            padding: "10px 12px",
            background: D.bg,
            border: `1px solid ${D.border}`,
            borderRadius: 8,
            color: D.text,
            fontSize: 14,
          }}
        >
          {" "}
          <option value="all">All Stages</option>{" "}
          <option value="active_customer">Active</option>{" "}
          <option value="new_lead">New Lead</option>{" "}
          <option value="estimate_sent">Estimate Sent</option>{" "}
          <option value="at_risk">At Risk</option>{" "}
          <option value="churned">Churned</option>{" "}
        </select>{" "}
        <div style={{ fontSize: 14, color: D.muted }}>
          {loading
            ? "Loading customers…"
            : `${stats.mapped} mapped · ${stats.notLocated} not on the map yet · ${stats.noAddress} no address`}
          {!loading && Number(total) > customers.length
            ? ` · Showing ${customers.length} of ${total} customers`
            : ""}
        </div>
        {/* Legend */}
        <div
          style={{
            display: "flex",
            gap: 10,
            marginLeft: "auto",
            fontSize: 14,
            color: D.muted,
          }}
        >
          {Object.entries(TIER_PIN_COLORS).map(([tier, color]) => (
            <span
              key={tier}
              style={{ display: "flex", alignItems: "center", gap: 4 }}
            >
              {" "}
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: "50%",
                  background: color,
                  border: "1px solid #fff3",
                }}
              />
              {tier}
            </span>
          ))}
        </div>{" "}
      </div>
      {/* Map container */}
      <div
        style={{
          position: "relative",
          borderRadius: 12,
          overflow: "hidden",
          border: `1px solid ${D.border}`,
        }}
      >
        {" "}
        <div ref={mapRef} style={{ width: "100%", height: 600 }} />
        {/* Selected customer card */}
        {selectedPin && (
          <div
            style={{
              position: "absolute",
              bottom: 16,
              left: 16,
              right: 16,
              maxWidth: 360,
              background: D.card,
              borderRadius: 12,
              padding: 16,
              border: `1px solid ${D.border}`,
              boxShadow: "0 4px 20px rgba(0,0,0,0.4)",
            }}
          >
            {" "}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              {" "}
              <div>
                {" "}
                <div
                  style={{ fontSize: 15, fontWeight: 700, color: D.heading }}
                >
                  {selectedPin.firstName} {selectedPin.lastName}
                </div>{" "}
                <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                  {selectedPin.address} {selectedPin.city}
                </div>{" "}
                <div style={{ fontSize: 14, color: D.muted }}>
                  {selectedPin.phone}
                </div>
                {selectedPin.tier && selectedPin.tier !== 'Commercial' && selectedPin.tier !== 'One-Time' && (
                  <div
                    style={{
                      fontSize: 14,
                      color: TIER_PIN_COLORS[selectedPin.tier] || D.teal,
                      fontWeight: 500,
                      marginTop: 4,
                    }}
                  >
                    WaveGuard {selectedPin.tier}
                  </div>
                )}
              </div>{" "}
              <div style={{ display: "flex", gap: 6 }}>
                {" "}
                <button
                  onClick={() => onSelect(selectedPin)}
                  style={{
                    padding: "6px 12px",
                    background: D.teal,
                    color: "#fff",
                    border: "none",
                    borderRadius: 6,
                    fontSize: 14,
                    fontWeight: 500,
                    cursor: "pointer",
                  }}
                >
                  View
                </button>{" "}
                <button
                  onClick={() => setSelectedPin(null)}
                  style={{
                    padding: "6px 8px",
                    background: "transparent",
                    color: D.muted,
                    border: `1px solid ${D.border}`,
                    borderRadius: 6,
                    fontSize: 14,
                    cursor: "pointer",
                  }}
                >
                  ×
                </button>{" "}
              </div>{" "}
            </div>{" "}
          </div>
        )}
      </div>{" "}
    </div>
  );
}

export { CustomerMap };
export default CustomerMap;
