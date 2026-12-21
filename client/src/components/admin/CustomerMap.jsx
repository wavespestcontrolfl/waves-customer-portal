// admin-ui-standard: v1
// client/src/components/admin/CustomerMap.jsx
// Extracted from the retired V1 CustomersPage.jsx shared-utility module.
// Lazy-loaded by CustomersPageV2 for the Map view.
import { useState, useEffect, useRef, useMemo } from "react";
import { Button, Card, CardBody, Select } from "../ui";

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

const TIER_OPTIONS = [
  ["all", "All Tiers"],
  ["Platinum", "Platinum"],
  ["Gold", "Gold"],
  ["Silver", "Silver"],
  ["Bronze", "Bronze"],
  ["One-Time", "One-Time"],
  ["none", "No Plan"],
];
const STAGE_OPTIONS = [
  ["all", "All Stages"],
  ["active_customer", "Active"],
  ["new_lead", "New Lead"],
  ["estimate_sent", "Estimate Sent"],
  ["at_risk", "At Risk"],
  ["churned", "Churned"],
];

function mapCountsText({ loading, stats, shown, total }) {
  if (loading) return "Loading customers…";
  const counts = `${stats.mapped} mapped · ${stats.notLocated} not on the map yet · ${stats.noAddress} no address`;
  return Number(total) > shown ? `${counts} · Showing ${shown} of ${total} customers` : counts;
}

function MapNotice({ title, alert = false, children }) {
  return (
    <Card role={alert ? "alert" : undefined}>
      <CardBody className="p-10 text-center">
        {title && (
          <div className={`mb-1 text-16 font-medium ${alert ? "text-alert-fg" : "text-ink-primary"}`}>{title}</div>
        )}
        <div className="text-14 text-ink-secondary">{children}</div>
      </CardBody>
    </Card>
  );
}

function MapFilter({ label, options, value, onChange }) {
  return (
    <Select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map(([key, name]) => (
        <option key={key} value={key}>{name}</option>
      ))}
    </Select>
  );
}

// A pin colour is a Customers status colour (tier, then stage): it stays as it is in both themes.
function PinDot({ color }) {
  return <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full border-hairline border-zinc-300" style={{ background: color }} />;
}

function MapLegend() {
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-14 text-ink-secondary md:ml-auto" aria-label="Pin colours">
      {Object.entries(TIER_PIN_COLORS).map(([tier, color]) => (
        <li key={tier} className="flex items-center gap-1">
          <PinDot color={color} />
          {tier}
        </li>
      ))}
    </ul>
  );
}

function SelectedCustomerCard({ customer, onView, onClose }) {
  const showTier = customer.tier && customer.tier !== "Commercial" && customer.tier !== "One-Time";
  return (
    // Phones: at the top of the map, in view where the pin was tapped. Desktop: bottom left, as before.
    <Card className="absolute left-4 right-4 top-4 max-w-[360px] p-4 shadow-lg md:bottom-4 md:top-auto">
      <div className="text-16 font-medium text-ink-primary">
        {customer.firstName} {customer.lastName}
      </div>
      {/* The server's address line already ends with city, state and ZIP. */}
      <div className="mt-0.5 text-14 text-ink-secondary">{customer.address || customer.city}</div>
      <div className="text-14 text-ink-secondary">{customer.phone}</div>
      {showTier && (
        <div className="mt-1 flex items-center gap-1 text-14 font-medium text-ink-primary">
          <PinDot color={TIER_PIN_COLORS[customer.tier] || "#0A7EC2"} />
          WaveGuard {customer.tier}
        </div>
      )}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button variant="ghost" className="w-full" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" className="w-full" onClick={onView}>
          View
        </Button>
      </div>
    </Card>
  );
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
    return <MapNotice title="Map unavailable">Customer addresses are still available in the Directory.</MapNotice>;
  }

  if (mapError) {
    return (
      <MapNotice title="Map Error" alert>
        {mapError}
        <div className="mt-2">Ensure Maps JavaScript API is enabled in Google Cloud Console.</div>
      </MapNotice>
    );
  }

  if (!mapReady) return <MapNotice>Loading map...</MapNotice>;

  return (
    <div>
      <div className="mb-3 flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-3">
        <div className="grid grid-cols-2 gap-2 md:w-[360px]">
          <MapFilter label="Tier" options={TIER_OPTIONS} value={filterTier} onChange={setFilterTier} />
          <MapFilter label="Stage" options={STAGE_OPTIONS} value={filterStage} onChange={setFilterStage} />
        </div>
        <div className="text-14 text-ink-secondary">
          {mapCountsText({ loading, stats, shown: customers.length, total })}
        </div>
        <MapLegend />
      </div>
      <Card className="relative overflow-hidden">
        <div ref={mapRef} className="h-[min(600px,70vh)] w-full" />
        {selectedPin && (
          <SelectedCustomerCard
            customer={selectedPin}
            onView={() => onSelect(selectedPin)}
            onClose={() => setSelectedPin(null)}
          />
        )}
      </Card>
    </div>
  );
}

export { CustomerMap };
export default CustomerMap;
