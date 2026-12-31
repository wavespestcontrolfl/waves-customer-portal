// admin-ui-standard: v1
import { formatETDateOnly } from "../../lib/timezone";

// What free public records say about each home (server/services/property-county-facts.js). A fact the office already
// has on file is left out, and so is one that is not known. Read only.

const WALLS = { CBS: "Block", WOOD_FRAME: "Wood frame", BRICK: "Brick", METAL: "Metal", MIXED: "Block and wood" };
const FOUNDATIONS = { SLAB: "Slab", CRAWLSPACE: "Crawl space", RAISED: "Raised", BASEMENT: "Basement" };
const ROOFS = { TILE: "Tile", SHINGLE: "Shingle", METAL: "Metal", FLAT: "Flat" };
const WATER = { LAKE_ADJACENT: "Lake or pond", CANAL_ADJACENT: "Canal", WETLAND_ADJACENT: "Wetland" };

const amount = (value, unit) => value && `${Number(value).toLocaleString("en-US")} ${unit}`;
// The county's own words when they are not one of ours: "CONCRETE TILE" reads "Concrete tile".
const words = (value, map) => value && (map[value] || `${value[0].toUpperCase()}${value.slice(1).toLowerCase().replaceAll("_", " ")}`);
const day = (value) => formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" });

function permitText({ poolPermit, openPoolPermit }) {
  if (poolPermit?.issuedAt) return `${day(poolPermit.issuedAt)}${poolPermit.status === "Closed" ? ", closed" : ""}`;
  return openPoolPermit && "Open";
}

export function publicRecordRows(home, onFile = {}) {
  const floors = home.stories && `${home.stories} ${Number(home.stories) === 1 ? "floor" : "floors"}`;
  return [
    ["Home", [amount(home.homeSqft, "sq ft"), floors].filter(Boolean).join(", ")],
    ["Around the home", amount(home.linearFt, "ft")],
    ["Lot size", !onFile.lot && amount(home.lotSqft, "sq ft")],
    ["Paved", amount(home.pavedSqft, "sq ft")],
    ["Units", home.units > 1 && home.units],
    ["Built", home.yearBuilt],
    ["Walls", words(home.wallType, WALLS)],
    ["Foundation", words(home.foundation, FOUNDATIONS)],
    ["Roof", words(home.roofType, ROOFS)],
    ["Pool", !onFile.pool && home.pool && "Yes"],
    ["Pool permit", permitText(home)],
    ["Water within 50 ft", words(home.waterType, WATER)],
    ["Flood zone", home.floodRisk && home.floodZone],
  ].filter(([, value]) => value);
}

export default function HomePublicRecord({ homes = [], onFile, SectionTitle }) {
  const shown = homes.map((home) => ({ home, rows: publicRecordRows(home, home.isPrimary ? onFile : {}) })).filter(({ rows }) => rows.length);
  if (!shown.length) return null;
  return (
    <section aria-label="Public record" className="mt-4 first:mt-0">
      <SectionTitle>Public record</SectionTitle>
      {shown.map(({ home, rows }) => (
        <div key={home.propertyId} className="mb-4 last:mb-0">
          {homes.length > 1 && <div className="py-1 text-14 font-medium text-zinc-900">{home.address}</div>}
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 py-1 text-14 border-b border-hairline border-zinc-200">
              <span className="text-ink-secondary">{label}</span>
              <span className="text-right text-zinc-900 u-nums">{value}</span>
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}
