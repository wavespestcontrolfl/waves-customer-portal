// What an Inventory row reads: a short name with its brand under it (owner 2027-01-01), by the exact catalog name.
// For this list only, never saved on a product: the price check searches stores by the full name, and orders print the saved one.
import { fieldName } from "./field-names";

const UNIFORM = "Waves uniform";
export const ROW_NAMES = {
  "ASI 502 silicone sealant (10.2 oz)": ["Silicone sealant 502", "ASI"],
  "Advance Termite Inspection Cartridge (TIC)": ["Advance inspection cartridge", "BASF"],
  "Advance Termite Bait Station": ["Advance termite bait station", "BASF"],
  "Biokleen Bac-Out Carpet Stain + Odor Remover": ["Bac-Out stain and odor remover", "Biokleen"],
  "Bobibbi 3/16 x 1-1/4 in concrete screws": ["Concrete screws, 3/16 x 1-1/4 in", "Bobibbi"],
  "ChemArmor CR22 chemical gloves, 10/XL (pair)": ["Chemical gloves CR22, XL", "ChemArmor"],
  "DAP Alex Plus acrylic latex caulk, white (10.1 oz)": ["Alex Plus caulk, white", "DAP"],
  "DAP Concrete sealant, gray (tube)": ["Concrete sealant, gray", "DAP"],
  "Duct tape, gray (roll)": ["Duct tape, gray"],
  "EVO Express Rodent Bait Station": ["EVO Express rodent bait station", "Bell"],
  "Echo Power Blend 50:1 oil mix": ["2-cycle oil mix, 50:1", "Echo"],
  "Echo backpack blower replacement straps": ["Backpack blower straps", "Echo"],
  "GE Seal & Fill caulk (10 oz)": ["Seal & Fill caulk", "GE"],
  "GE Supreme Silicone sealant (black tube)": ["Supreme silicone sealant", "GE"],
  "GE all-purpose silicone, window and door (10.1 oz)": ["Window and door silicone", "GE"],
  "Goof Off Pro Strength remover (small can)": ["Pro Strength remover, small can", "Goof Off"],
  "Goof Off Pro Strength remover (spray can)": ["Pro Strength remover, spray", "Goof Off"],
  "Gorilla construction adhesive, clear (squeeze tube)": ["Construction adhesive, clear", "Gorilla"],
  "Great Stuff Gaps & Cracks foam (can)": ["Gaps & Cracks foam", "Great Stuff"],
  "Great Value Distilled White Vinegar": ["White vinegar", "Great Value"],
  "GreenHealth Peppermint Essential Oil (Mentha arvensis)": ["Peppermint oil", "GreenHealth"],
  "HP 67XL black ink cartridge": ["Black ink 67XL", "HP"],
  "Harris 30% Vinegar Concentrate": ["Vinegar concentrate, 30%", "Harris"],
  "HexPro Termite Monitoring Baiting System": ["HexPro termite station"],
  "LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer": ["Stonewall 15-0-15", "LESCO"],
  "Hitituto shoe covers, disposable": ["Shoe covers, disposable", "Hitituto"],
  "Homax Pro Grade wall texture, orange peel (25 oz)": ["Wall texture, orange peel", "Homax"],
  "JT Eaton Double Jeopardy Glue Board (72-pack)": ["Double Jeopardy glue board", "JT Eaton"],
  "Kirkland Signature 5W-30 Full Synthetic Motor Oil": ["Motor oil, 5W-30", "Kirkland Signature"],
  "LENOX oscillating multi-tool blades (pack)": ["Multi-tool blades", "LENOX"],
  "Loctite PL Marine Fast Cure adhesive sealant (tube)": ["PL Marine adhesive sealant", "Loctite"],
  "Loctite Power Grab Ultimate adhesive (tube)": ["Power Grab adhesive", "Loctite"],
  "Medtecs disposable coverall (hazmat suit)": ["Disposable coverall", "Medtecs"],
  "NewTest soil test kit": ["Soil test kit", "NewTest"],
  "Outpost rat bait station": ["Rat bait station", "Outpost"],
  "Pen+Gear #10 self-seal envelopes (250-count box)": ["Envelopes, #10 self-seal", "Pen+Gear"],
  "Pesticide application sign 4x5 (yard sign card)": ["Pesticide application sign"],
  "Pro-Pest Pantry Moth & Beetle Trap (2-pack)": ["Pantry moth and beetle trap", "Pro-Pest"],
  "RED WOLF 40A circuit breaker": ["Circuit breaker, 40A", "RED WOLF"],
  "RVBOATPAT 12V toggle switch": ["Toggle switch, 12V", "RVBOATPAT"],
  "RVMARINEPAT 12V bus bar 250A": ["Bus bar, 12V 250A", "RVMARINEPAT"],
  "Rain gauge 1.5 in (yellow, for customers)": ["Rain gauge, yellow"],
  "Red Devil duct sealant, gray": ["Duct sealant, gray", "Red Devil"],
  "Rhodes American steel wool, grade #0000": ["Steel wool, grade 0000", "Rhodes American"],
  "Rhodes American steel wool, grade #2": ["Steel wool, grade 2", "Rhodes American"],
  "Rhodes American steel wool, grade #3": ["Steel wool, grade 3", "Rhodes American"],
  "Rrina #10 x 1 in roofing screws": ["Roofing screws, #10 x 1 in", "Rrina"],
  "Ruibapa battery tie-down straps": ["Battery tie-down straps", "Ruibapa"],
  "Rust-Oleum self etching primer spray": ["Self etching primer spray", "Rust-Oleum"],
  "Rust-Oleum truck bed coating spray, black": ["Truck bed coating spray", "Rust-Oleum"],
  "SOCAR odor neutralizer refill": ["Odor neutralizer refill", "SOCAR"],
  "SYINE disposable coverall with hood, XL": ["Coverall with hood, XL", "SYINE"],
  "Salmut hardware cloth, 1/4 in mesh": ["Hardware cloth, 1/4 in mesh", "Salmut"],
  "Shirbly battery cable 4 AWG, red and black": ["Battery cable, 4 AWG", "Shirbly"],
  "Shirbly battery cable 8 AWG, red and black": ["Battery cable, 8 AWG", "Shirbly"],
  "Sod Pods St. Augustine Floratam Grass Plugs (64-count)": ["Floratam grass plugs", "Sod Pods"],
  "Sodium hypochlorite 12.5% (liquid chlorine)": ["Liquid chlorine, 12.5%"],
  "Sparta round duster head 9 in, blue": ["Round duster head, 9 in", "Sparta"],
  "Steelbinder metal roofing stitch screws #14 x 7/8 in": ["Stitch screws, #14 x 7/8 in", "Steelbinder"],
  "Super Glue gel, clear": ["Super Glue gel, clear"],
  "Swan 70% Isopropyl Alcohol": ["Isopropyl alcohol, 70%", "Swan"],
  "TCP Global painters spray socks": ["Painters spray socks", "TCP Global"],
  "Taurus SC": ["Taurus", "Control Solutions"],
  "Termite protection notice sticker 5.5x4": ["Termite notice sticker"],
  "Trelona ATBS Bait Station": ["Trelona bait station", "BASF"],
  "Trelona Compressed Termite Bait Cartridges": ["Trelona bait cartridges", "BASF"],
  "TruFuel 50:1 Pre-Mixed Fuel + Oil (2-cycle)": ["2-cycle fuel, 50:1", "TruFuel"],
  "Utopia mattress encasement, king": ["Mattress encasement, king", "Utopia"],
  "Utopia mattress encasement, queen": ["Mattress encasement, queen", "Utopia"],
  "VITEVER cobweb duster head (twist-on)": ["Cobweb duster head", "VITEVER"],
  "VOTMELL plumber's thread tape": ["Plumber's thread tape", "VOTMELL"],
  "Verdana Organic Cold-Pressed Neem Oil": ["Neem oil", "Verdana"],
  "Victor Expanded Trigger Rat Snap Trap": ["Rat snap trap", "Victor"],
  "Victor Mouse Snap Trap": ["Mouse snap trap", "Victor"],
  "Viton O-ring #330, 2-1/8 in": ["Viton O-ring #330", "Sterling Seal"],
  "Vulcan Blue Nitrile Gloves (box)": ["Nitrile gloves, blue", "Vulcan"],
  "WATERWICH 12V winch relay": ["Winch relay, 12V", "WATERWICH"],
  "WD-40 (spray can)": ["WD-40"],
  "WINL stainless hose clamps": ["Stainless hose clamps", "WINL"],
  "WORKPRO utility knife blades": ["Utility knife blades", "WORKPRO"],
  "Waves blank hat, Foremost 6526 perforated snapback": ["Blank hat, snapback", UNIFORM],
  "Waves iron-on print (DTF transfer)": ["Iron-on print", UNIFORM],
  "Waves mascot hat patch 2.25 in (PVC rubber)": ["Mascot hat patch", UNIFORM],
  "Waves shirt patch 2.5 in (full color)": ["Shirt patch", UNIFORM],
  "Waves uniform belt, blue (JUKMO Tactical Belt)": ["Belt, blue", UNIFORM],
  "Waves uniform pants, black, 36 x 34 (Modern Ambition 5-Pocket)": ["Black pants, 36 x 34", UNIFORM],
  "Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)": ["Long-sleeve polo, red, L", UNIFORM],
  "Waves uniform polo shirt, long sleeve, Rich Red, L, with logo (Port Authority K110LS)": ["Long-sleeve polo, rich red, L", UNIFORM],
  "Weasch 12V 40A relay kit": ["Relay kit, 12V 40A", "Weasch"],
  "Xerographic copy paper (ream)": ["Copy paper"],
  "YAGJIA copper mesh for rodent exclusion": ["Copper mesh", "YAGJIA"],
  "Yard sign stake 16in plastic (Blackburn)": ["Yard sign stake, 16 in", "Blackburn"],
  'Yard sign sticker 4x5 "Serviced by Waves"': ["Yard sign sticker"],
  "Zozen orange marking flags": ["Marking flags, orange", "Zozen"],
  "Zulu Supply bed bug interceptors": ["Bed bug interceptors", "Zulu Supply"],
};

// A name that starts with one of these reads without it, and the brand goes underneath.
const LEADING_BRANDS = ["LESCO", "Quali-Pro", "Atticus", "Arborjet", "Alligare", "BASF", "BRANDT", "Corteva", "Envu", "Nufarm",
  "Southern Ag", "Espoma Organic", "The Andersons", "Andersons", "Syngenta", "Bloom City", "Blue Planet"];
// "Atticus, LLC" and "LESCO / SiteOne" read as their first name.
const maker = (text) => String(text || "").split(/,| \/| \(/)[0].trim();

// The company number that starts an EPA number. A third part is the company selling it under its own name.
const EPA_COMPANIES = {
  100: "Syngenta", 228: "Nufarm", 499: "BASF", 1001: "Nufarm", 1021: "MGK", 2217: "PBI-Gordon", 2724: "Zoecon", 6218: "Summit", 7969: "BASF",
  10163: "Gowan", 12455: "Bell", 53883: "Control Solutions", 59639: "Valent", 62719: "Corteva", 64405: "Nisus", 91234: "Atticus", 101563: "Envu",
};
const epaCompany = (number) => {
  const [company, , seller] = String(number || "").split("-");
  return EPA_COMPANIES[seller || company] || "";
};

const leadingBrand = (text) => LEADING_BRANDS.find((brand) => String(text || "").toLowerCase().startsWith(`${brand.toLowerCase()} `));

/** { title, brand } for an Inventory row. A short name saved on the product wins over the list here. */
export function inventoryRowName({ name, displayName, manufacturer, epaRegNumber }) {
  const [listed, listedBrand] = (Object.hasOwn(ROW_NAMES, name) && ROW_NAMES[name]) || [];
  const title = displayName || listed || fieldName(name);
  const leading = leadingBrand(title);
  if (leading) return { title: title.slice(leading.length + 1), brand: leading };
  const brand = listed ? listedBrand : leadingBrand(name) || maker(manufacturer) || epaCompany(epaRegNumber);
  return { title, brand: brand && !title.toLowerCase().includes(brand.toLowerCase()) ? brand : "" };
}
