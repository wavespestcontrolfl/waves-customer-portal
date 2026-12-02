// Publish the 119 verified active used products (18 vetted Batch-1 + 101 verified active used field products)
// for the searchable /products-and-safety/ Rolodex, and attach internal SDS links on 2 active cleaners.
//
// Held off the public page by design:
//   - Atrazine 4L (19713-11, Restricted Use Pesticide) & ArborJet Tree-Age R10 (RUP)
//   - In2Care Mosquito Station (empty unit, no refill) & Chelated Liquid Iron (brand TBD)
//   - Atticus Talak 7.9 F & Advance Termite Bait Station
//   - Unused 96 bench chemicals, 14 other supplies/traps, and all inactive rows (active = false).
//
// Each active row is locked (FOR UPDATE) and only columns whose values differ are updated;
// every updated row writes one critical audit_log event with before/after metadata.
// down() is a documented no-op because products_catalog rows are admin-editable.

const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261202040000_products_public_rolodex_sync';
const AUDIT_ACTION = `migration:${MIGRATION}:catalog_sync`;
const LOG = '[20261202040000]';

const ITEMS = [
  {
    "name": "Armada 50 WDG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-142"
  },
  {
    "name": "Cyzmic CS",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-389"
  },
  {
    "name": "Demand CS",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1066",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely."
  },
  {
    "name": "Dispatch Sprayable Wetting Agent",
    "vis": "public"
  },
  {
    "name": "Drive XLR8 Post Emergent Liquid Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "7969-272"
  },
  {
    "name": "Heritage G",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1323"
  },
  {
    "name": "LESCO Crosscheck Plus",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-120"
  },
  {
    "name": "LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer",
    "vis": "public"
  },
  {
    "name": "LESCO Stonewall 0-0-7",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-89",
    "reentry_text": "Keep people and pets off treated areas until watered in and the lawn is dry."
  },
  {
    "name": "Medallion SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1448"
  },
  {
    "name": "Pillar G Intrinsic",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "7969-304"
  },
  {
    "name": "Scion Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-363"
  },
  {
    "name": "Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "81880-24"
  },
  {
    "name": "Summit Mosquito Dunk Tablets",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "6218-87"
  },
  {
    "name": "Termidor Foam",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "499-563"
  },
  {
    "name": "Topchoice Granular Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-36"
  },
  {
    "name": "Trelona ATBS Bait Station",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "499-557"
  },
  {
    "name": "Vendetta Plus",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "1021-2593"
  },
  {
    "name": "46-0-0 Urea Professional Fertilizer",
    "vis": "public",
    "active_ingredient": "Urea nitrogen (46-0-0)",
    "public_summary": "46-0-0 Urea Professional Fertilizer is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, deep green color.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "Acelepryn Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1489",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01489-20240111.pdf",
    "signal_word": "None",
    "public_summary": "Acelepryn Insecticide (18.4% Chlorantraniliprole) is a commercial-grade insecticide used where label directions support control of tropical sod webworms, fall armyworms, white grubs, billbugs.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Acelepryn Xtra",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1680",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01680-20230626.pdf",
    "signal_word": "Caution",
    "public_summary": "A targeted dual-active lawn insecticide (chlorantraniliprole + thiamethoxam) applied to control white grubs and turf-damaging insects, then watered into the soil.",
    "reentry_text": "Keep people and pets off treated areas until dry.",
    "pet_kid_guidance_text": "People and pets stay off the treated lawn until it has dried. Not applied to flowering plants, and not while bees are foraging."
  },
  {
    "name": "Adjourn SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91234-243",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091234-00243-20260929.pdf",
    "signal_word": "Caution",
    "public_summary": "Adjourn SC (Deltamethrin 4.75%) is a commercial-grade insecticide used where label directions support control of wolf spiders, american cockroaches, paper wasps, ghost ants.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Advion Evolution Cockroach Gel Bait",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1484",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01484-20240725.pdf",
    "signal_word": "Caution",
    "public_summary": "Advion Evolution Cockroach Gel Bait (Indoxacarb) is a commercial-grade insecticide used where label directions support control of german cockroaches, american cockroaches.",
    "reentry_text": "Secured inside locked tamper-resistant stations or targeted cracks and crevices inaccessible to children and pets.",
    "pet_kid_guidance_text": "Do not open, move, or disturb bait stations or crack-and-crevice placements; contact a veterinarian promptly if tamper-resistant stations are ever breached."
  },
  {
    "name": "Advion Fire Ant Bait",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1481",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01481-20200417.pdf",
    "signal_word": "Caution",
    "public_summary": "Advion Fire Ant Bait may be used for fire ant management where the label directions and local rules support treatment.",
    "reentry_text": "Dry granular bait broadcast outdoors; not watered in, and not applied indoors where children or pets have access.",
    "pet_kid_guidance_text": "Keep people and pets off treated areas until dust has settled and avoid disturbing bait granules."
  },
  {
    "name": "Advion Insect Granule",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1483",
    "verifiedLabelUrl": "https://assets.syngentapmp.com/pdf/labels/SCP1483AL1E1219.pdf",
    "signal_word": "Caution",
    "public_summary": "A small bait placed on the spots where mole crickets are tunneling. The crickets eat it and it controls them.",
    "reentry_text": "Dry granular bait broadcast outdoors; not watered in, and not applied indoors where children or pets have access.",
    "pet_kid_guidance_text": "Keep people and pets off treated areas until dust has settled and avoid disturbing bait granules."
  },
  {
    "name": "Anuew EZ Plant Growth Regulator",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "1001-92",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/001001-00092-20260417.pdf",
    "signal_word": "Caution",
    "sds_url": "https://www.cdms.telusagcg.com/ldat/mpIPS001.pdf",
    "public_summary": "Anuew EZ Plant Growth Regulator (Prohexadione calcium) is a commercial-grade plant growth regulator applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Arena 50 WDG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "59639-152",
    "verifiedLabelUrl": "https://www.cdms.telusagcg.com/ldat/ld8N9005.pdf",
    "signal_word": "Caution",
    "label_url": "https://www.cdms.telusagcg.com/ldat/ld8N9005.pdf",
    "expectedPriorLabelUrl": "https://www.cdms.net/ldat/ld8N9005.pdf",
    "sds_url": "https://www.cdms.telusagcg.com/ldat/mp8N9001.pdf",
    "public_summary": "Arena 50 WDG may be used as an insecticide rotation option when pest pressure, prior treatment response, label directions, and local rules support treatment.",
    "reentry_text": "Follow the product label and technician service report before re-entering treated areas.",
    "pet_kid_guidance_text": "Follow the product label and technician service report before re-entering treated areas."
  },
  {
    "name": "Artavia 2 SC (Azoxy)",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91234-74",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091234-00074-20260701.pdf",
    "signal_word": "Caution",
    "public_summary": "Artavia 2 SC (Azoxy) (Azoxystrobin) is a commercial-grade fungicide used where label directions support control of large patch, gray leaf spot, take-all root rot, fairy ring.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Atticus Antapex WSG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91234-401",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091234-00401-20251216.pdf",
    "signal_word": "Caution",
    "public_summary": "A low-dose perimeter and crack-and-crevice insecticide with a non-repellent active ingredient that insects carry back to the colony.",
    "reentry_text": "Children and pets are kept off treated surfaces until the spray has dried.",
    "pet_kid_guidance_text": "Children and pets stay off treated surfaces until dry; not applied to pets, and fish tanks are covered before any nearby interior application."
  },
  {
    "name": "Atticus Gunner",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91234-262",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091234-00262-20220705.pdf",
    "signal_word": "Warning",
    "public_summary": "Atticus Gunner (Propiconazole) is a commercial-grade fungicide used where label directions support control of large patch, gray leaf spot, dollar spot.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Bifen XTS",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-189",
    "verifiedLabelUrl": "https://www.controlsolutionsinc.com/hubfs/Specimen%20Labels/Specimen-BifenXTS-53883-189.pdf",
    "signal_word": "Warning",
    "public_summary": "Bifen XTS (Bifenthrin) is a commercial-grade insecticide used where label directions support control of ghost ants, big-headed ants, fire ants, mosquitoes.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Blindside Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-327",
    "verifiedLabelUrl": "https://bynder.envu.com/m/41196881a96d8876/original/Digital_FMC_Golf_Blindside_Label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "public_summary": "Blindside Herbicide (Sulfentrazone + Metsulfuron) is a commercial-grade herbicide used where label directions support control of dollarweed, doveweed, virginia buttonweed, yellow nutsedge.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Bloom City Clean Kelp",
    "vis": "public",
    "active_ingredient": "Kelp extract supplement",
    "public_summary": "Bloom City Clean Kelp is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "Blue Planet Nutrients Liquid Seaweed .3-.2-1",
    "vis": "public",
    "public_summary": "Blue Planet Nutrients Liquid Seaweed .3-.2-1 (Liquid seaweed (kelp) .3-.2-1) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "Bora-Care",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "64405-1",
    "verifiedLabelUrl": "https://nisuscorp.com/wp-content/uploads/download-manager-files/Bora-Care_Label.pdf",
    "signal_word": "Caution",
    "public_summary": "A naturally derived borate applied to bare structural wood during construction or repair. It soaks into the wood to protect it against termites, beetles, and decay fungi.",
    "reentry_text": "Treated areas are not occupied until the solution has absorbed into the wood.",
    "pet_kid_guidance_text": "A borate applied to wood, not to living or contact surfaces; areas are not occupied during application."
  },
  {
    "name": "BRANDT Indicate 5",
    "vis": "public",
    "public_summary": "BRANDT Indicate 5 (Acidifier / pH indicator) is a professional spray adjuvant and turf-support treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "Celsius WG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-141",
    "verifiedLabelUrl": "https://bynder.envu.com/m/65d25e1e68990f59/original/Digital_TO_Celsius-WG_label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "public_summary": "A selective weed control tolerated by Florida's warm-season lawns, including St. Augustine, so weeds can be treated without harming the turf.",
    "reentry_text": "People and pets are kept off treated areas until the sprays have dried.",
    "pet_kid_guidance_text": "People and pets stay off treated areas until sprays have dried."
  },
  {
    "name": "Certainty Turf Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "59639-226",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/059639-00226-20241107.pdf",
    "signal_word": "Caution",
    "public_summary": "Certainty Turf Herbicide (Sulfosulfuron) is a commercial-grade herbicide used where label directions support control of purple nutsedge, yellow nutsedge, green kyllinga.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Conserve SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "62719-291",
    "verifiedLabelUrl": "https://assets.greenbook.net/23-33-44-05-01-2023-Conserve_SC_-_label.pdf",
    "signal_word": "None",
    "public_summary": "Conserve SC (Spinosad) is a commercial-grade insecticide used where label directions support control of caterpillars, chilli thrips, tropical sod webworms.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Contrac Blox",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "12455-79",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/012455-00079-20200213.pdf",
    "signal_word": "Caution",
    "public_summary": "A rodent bait used only inside locked, tamper-resistant stations. It contains a bittering agent to deter accidental contact.",
    "reentry_text": "Always secured inside tamper-resistant stations wherever children, pets, or wildlife could reach it.",
    "pet_kid_guidance_text": "Always sealed inside a locked, tamper-resistant station, never loose. If a pet ever reaches bait, call a veterinarian at once — the antidote is vitamin K1."
  },
  {
    "name": "Cyper TC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-92",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/053883-00092-20250915.pdf",
    "signal_word": "Caution",
    "public_summary": "Cyper TC (Cypermethrin 25.4%) is a commercial-grade insecticide applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "62719-542",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/062719-00542-20210702.pdf",
    "signal_word": "Warning",
    "public_summary": "Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide (Dithiopyr) is a commercial-grade herbicide used where label directions support control of crabgrass (pre-emergent), goosegrass (pre-emergent), annual bluegrass (poa annua).",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Dismiss NXT",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-315",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/101563-00315-20260401.pdf",
    "signal_word": "Caution",
    "public_summary": "Dismiss NXT (Sulfentrazone + Carfentrazone-ethyl) is a commercial-grade herbicide used where label directions support control of yellow nutsedge, purple nutsedge, green kyllinga.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Dylox 420 SL T&O Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "5481-643-101563",
    "verifiedLabelUrl": "https://bynder.envu.com/m/61d7ead88257e440/original/Digital_TO_Dylox-420-SL_label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "public_summary": "Dylox 420 SL T&O Insecticide (Trichlorfon) is a commercial-grade insecticide used where label directions support control of tropical sod webworms, tawny mole crickets, white grubs.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Dylox 6.2 G Granular Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "5481-641-101563",
    "verifiedLabelUrl": "https://bynder.envu.com/m/4d2755b83329c8dd/original/Digital_TO_Dylox-6pt2-granular_label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "label_url": "https://bynder.envu.com/m/4d2755b83329c8dd/original/Digital_TO_Dylox-6pt2-granular_label_NA_US_EN.pdf",
    "expectedPriorLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000432-01308-20150120.pdf",
    "public_summary": "A granular insecticide for grubs and mole crickets. It is watered in so it reaches the root zone where they feed.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "Endurant PR Turf Colorant",
    "vis": "public",
    "active_ingredient": "Turf pigment colorant",
    "public_summary": "Endurant PR Turf Colorant is a professional spray adjuvant and turf-support treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "Espoma Organic Alfalfa Meal 2-0-2",
    "vis": "public",
    "active_ingredient": "Organic alfalfa meal (2-0-2)",
    "public_summary": "Espoma Organic Alfalfa Meal 2-0-2 is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "Fusilade II Post Emergent Liquid Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1084",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01084-20260715.pdf",
    "signal_word": "Caution",
    "public_summary": "Fusilade II Post Emergent Liquid Herbicide (Fluazifop-P-butyl) is a commercial-grade herbicide used where label directions support control of torpedograss, bed & border grassy weeds, annual grassy weeds, crabgrass.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "General Hydroponics AzaMax (azadirachtin 1.2%)",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91865-4",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091865-00004-20191219.pdf",
    "signal_word": "Caution",
    "public_summary": "General Hydroponics AzaMax (azadirachtin 1.2%) (Azadirachtin 1.2%) is a commercial-grade insecticide applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Gentrol Complete EC3",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "89459-119",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/089459-00119-20260204.pdf",
    "signal_word": "Warning",
    "public_summary": "Gentrol Complete EC3 (Lambda-cyhalothrin 1.5% + (S)-Hydroprene 1.5%) is a commercial-grade insect growth regulator used where label directions support control of german cockroaches.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Gravex 20 EW",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91234-283",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091234-00283-20221003.pdf",
    "signal_word": "Caution",
    "public_summary": "A fungicide for large patch, gray leaf spot and dollar spot. The grass absorbs it, so it protects the blades from the inside.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Headway Fungicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1216",
    "verifiedLabelUrl": "https://assets.syngenta-us.com/pdf/labels/SCP1216AL1G0216.pdf",
    "signal_word": "Caution",
    "public_summary": "Headway may be used for turf disease management where the label directions and local rules support treatment.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Headway G",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1378",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01378-20190816.pdf",
    "signal_word": "Caution",
    "public_summary": "A granular two-mode-of-action fungicide for turf and landscape disease, spread with a calibrated spreader.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "HexPro Termite Monitoring Baiting System",
    "vis": "public",
    "public_summary": "In-ground stations installed around the home and checked for termite activity. During the monitoring phase there is no pesticide in the ground — bait is added only if activity is found.",
    "reentry_text": "A sealed in-ground monitoring station; during monitoring there is no pesticide present.",
    "pet_kid_guidance_text": "A sealed in-ground station; no pesticide is present during monitoring."
  },
  {
    "name": "Hydretain Liquid",
    "vis": "public",
    "public_summary": "Hydretain Liquid (Hygroscopic and humectant blend) is a professional soil moisture or root-zone amendment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "In2Care Mosquito Station",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "91720-1",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/091720-00001-20220630.pdf",
    "signal_word": "Caution",
    "public_summary": "A water station that recruits mosquitoes, then uses them to spread a growth regulator to other breeding sites they visit — attacking larvae you cannot see.",
    "reentry_text": "An outdoor, professionally serviced water station; people and pets are kept from contacting the mix.",
    "pet_kid_guidance_text": "An outdoor, professionally serviced station; keep people and pets from contacting the liquid mix or disturbing the unit. Label warns against direct contact with foraging bees or fish-bearing water."
  },
  {
    "name": "Kontos Insecticide/Miticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-130",
    "verifiedLabelUrl": "https://bynder.envu.com/m/7fbbb81f7d92cf18/original/Digital_TO_Kontos_Label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "public_summary": "Kontos Insecticide/Miticide (Spirotetramat) is a commercial-grade insecticide used where label directions support control of aphids, ficus whitefly, spider mites, scale insects.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer",
    "vis": "public",
    "public_summary": "LESCO 0-0-18 Bio KMAG 1% Fe 1% Mg 1% Mn 2.17% S Organic Turf Granular Fertilizer (Potassium 0-0-18 + Fe/Mg/Mn/S) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting potassium deficiency, magnesium deficiency, micronutrient deficiency, root strength & stress tolerance.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize",
    "vis": "public",
    "public_summary": "LESCO 0-0-62 AM MOP Turfgrass Soluble Fertilize (Potassium chloride 0-0-62) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting potassium deficiency, root strength & stress tolerance.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer",
    "vis": "public",
    "public_summary": "A slow-release fertilizer with extra potassium. It feeds the lawn lightly and helps it handle cool, dry weather.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer",
    "vis": "public",
    "public_summary": "LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer (Nitrogen 20-0-0 + micros) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, slow-release feeding, micronutrient deficiency.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO 20-20-20 Soluble",
    "vis": "public",
    "public_summary": "LESCO 20-20-20 Soluble (20-20-20) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting balanced feeding, nitrogen green-up.",
    "reentry_text": "Keep people and pets off treated turf and ornamental areas until liquid applications have dried completely.",
    "pet_kid_guidance_text": "Applied in liquid form; keep people and pets off treated areas until sprays have dried completely."
  },
  {
    "name": "LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag",
    "vis": "public",
    "public_summary": "LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag (24-0-10 10%Cl) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, slow-release feeding, potassium root support.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 24-0-11 with PolyPlus OPTI",
    "vis": "public",
    "public_summary": "LESCO 24-0-11 with PolyPlus OPTI (24-0-11) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, color & density, potassium root support.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 24-2-11 50% NOS Plus BIO 6% Fe",
    "vis": "public",
    "public_summary": "LESCO 24-2-11 50% NOS Plus BIO 6% Fe (24-2-11 NOS BIO) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, iron chlorosis (yellowing turf), deep green color.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer",
    "vis": "public",
    "public_summary": "A slow-release nitrogen fertilizer. Its coating releases the feeding slowly over about 3 to 4 months, so the lawn keeps feeding into summer.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer",
    "vis": "public",
    "public_summary": "LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer (NPK 8-2-12 + micros) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO 90/10 Nonionic Surfactant",
    "vis": "public",
    "public_summary": "LESCO 90/10 Nonionic Surfactant (Nonionic surfactant) is a professional spray adjuvant and turf-support treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-96",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/010404-00096-20211110.pdf",
    "signal_word": "Caution",
    "public_summary": "LESCO Atrazine 0.92% 20-0-20 25% PolyPlus OPTI45 6% Fe Post-Emergent Herbicide Plus Fertilizer (Atrazine 0.92%) is a commercial-grade herbicide used where label directions support control of dollarweed, florida pusley, crabgrass (pre-emergent), spurge.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO Black Out 0-0-24 AM Spar-TECH",
    "vis": "public",
    "public_summary": "A potassium fertilizer with no nitrogen or phosphorus. Potassium helps the lawn handle cold and stress through the winter.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment",
    "vis": "public",
    "public_summary": "LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment (Humic acids, fulvic acids, MobilEX biostimulant) is a professional soil moisture or root-zone amendment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient",
    "vis": "public",
    "public_summary": "LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient (Chelated micronutrients) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting micronutrient deficiency, iron chlorosis (yellowing turf), deep green color.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Chelated Iron Plus",
    "vis": "public",
    "public_summary": "LESCO Chelated Iron Plus (Iron + N (foliar)) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting iron chlorosis (yellowing turf), deep green color.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-87",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/010404-00087-20250117.pdf",
    "signal_word": "Caution",
    "public_summary": "A granular weed barrier with fertilizer. The dithiopyr forms a barrier in the top layer of soil that stops crabgrass and other annual weeds from sprouting, and the 18-0-10 feeds the turf.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer",
    "vis": "public",
    "public_summary": "LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer (Potassium + iron + manganese + sulfur) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting potassium deficiency, iron chlorosis (yellowing turf), manganese deficiency, root strength & stress tolerance.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO Green Flo 6-0-0 10% Ca",
    "vis": "public",
    "public_summary": "LESCO Green Flo 6-0-0 10% Ca (6-0-0 10% Ca) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, calcium deficiency, color & density.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer",
    "vis": "public",
    "public_summary": "LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer (Potassium 0-0-26 + micros) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting potassium deficiency, root strength & stress tolerance, micronutrient deficiency.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer",
    "vis": "public",
    "public_summary": "LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer (Potassium 0-0-25 + sulfur) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting potassium deficiency, root strength & stress tolerance.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Moisture Manager",
    "vis": "public",
    "public_summary": "LESCO Moisture Manager (Humectants + non-ionic surfactant) is a professional soil moisture or root-zone amendment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer",
    "vis": "public",
    "public_summary": "A professional-grade liquid fertilizer feeding the documented turf or plants — supporting density, color, root development, and recovery.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Nutra-TECH T&O Micronutrient Package",
    "vis": "public",
    "public_summary": "A micronutrient feeding of iron, manganese, magnesium and zinc that deepens the lawn's green color without pushing extra top growth.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Spar-TECH 13-0-0",
    "vis": "public",
    "public_summary": "LESCO Spar-TECH 13-0-0 (13-0-0 6%Fe 1%Mn) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting nitrogen green-up, iron chlorosis (yellowing turf), manganese deficiency, deep green color.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Spar-TECH Micro Mix",
    "vis": "public",
    "public_summary": "LESCO Spar-TECH Micro Mix (2.5%Mg 0.05%Cu 1%Fe 1.3%Mn 0.05%Zn) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting micronutrient deficiency, iron chlorosis (yellowing turf), deep green color.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO Stonewall 0.37% 18-0-10",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-114",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/010404-00114-20200501.pdf",
    "signal_word": "Caution",
    "public_summary": "LESCO Stonewall 0.37% 18-0-10 (Prodiamine 0.37% + 18-0-10) is a commercial-grade herbicide used where label directions support control of crabgrass (pre-emergent), goosegrass (pre-emergent), annual bluegrass (poa annua).",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "10404-89",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/010404-00089-20200729.pdf",
    "signal_word": "Caution",
    "public_summary": "LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer (Prodiamine 0.43%) is a commercial-grade herbicide used where label directions support control of crabgrass (pre-emergent), goosegrass (pre-emergent), annual bluegrass (poa annua).",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1139-10404",
    "verifiedLabelUrl": "https://www.siteone.com/en/pdf/sdsPDF?resourceId=33935",
    "signal_word": "Caution",
    "public_summary": "A pre-emergent applied before weed seeds sprout, forming a barrier in the top layer of soil that stops crabgrass and other annual weeds from establishing.",
    "reentry_text": "No re-entry to treated turf until the spray has dried and the turf or soil is dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated areas until sprays have dried."
  },
  {
    "name": "LESCO T-Storm 2G Fungicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "228-631-10404",
    "verifiedLabelUrl": "https://assets.greenbook.net/L121562.pdf",
    "signal_word": "Caution",
    "public_summary": "LESCO T-Storm 2G Fungicide (Thiophanate-methyl 2.08%) is a commercial-grade fungicide used where label directions support control of large patch, dollar spot, gray leaf spot.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "228-626",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000228-00626-20250522.pdf",
    "signal_word": "Caution",
    "public_summary": "LESCO T-Storm Flowable Thiophanate-Methyl 46.2 Systemic Liquid Fungicide (Thiophanate-methyl 46.2%) is a commercial-grade fungicide used where label directions support control of large patch, dollar spot, gray leaf spot.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "LESCO Tracker Green Spray Indicator Dye",
    "vis": "public",
    "active_ingredient": "Spray indicator dye",
    "public_summary": "LESCO Tracker Green Spray Indicator Dye is a professional spray adjuvant and turf-support treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "LESCO-Wet Plus Nonionic Wetting Agent",
    "vis": "public",
    "active_ingredient": "Nonionic surfactant",
    "public_summary": "LESCO-Wet Plus Nonionic Wetting Agent is a professional spray adjuvant and turf-support treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "MGK Crossfire Bed Bug Concentrate",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "1021-2776",
    "verifiedLabelUrl": "https://mgk.com/product_docs/15603/ldEAI003.pdf",
    "signal_word": "None",
    "public_summary": "MGK Crossfire Bed Bug Concentrate (Clothianidin 4.00% + Metofluthrin 0.10% + Piperonyl Butoxide 10.00%) is a commercial-grade insecticide applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Peppermint Essential Oil (Mentha piperita)",
    "vis": "public",
    "public_summary": "Peppermint Essential Oil (Mentha piperita) is a botanical oil (Peppermint oil 100%) used for targeted pest and plant-care support where label and local conditions align.",
    "reentry_text": "Keep people and pets off treated surfaces until the application has dried.",
    "pet_kid_guidance_text": "Avoid direct contact while foliage or surfaces are wet; follow the technician service report for any site notes."
  },
  {
    "name": "Primo Maxx Plant Growth Regulator for Turf",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-937",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-00937-20151208.pdf",
    "signal_word": "Caution",
    "public_summary": "Primo Maxx Plant Growth Regulator for Turf (Trinexapac-ethyl) is a commercial-grade plant growth regulator applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Prodiamine 65 WDG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-429",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/053883-00429-20251124.pdf",
    "signal_word": "Caution",
    "public_summary": "Prodiamine 65 WDG (Prodiamine 65.0%) is a commercial-grade herbicide used where label directions support control of crabgrass (pre-emergent), goosegrass (pre-emergent), annual bluegrass (poa annua).",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Provoke Pro Professional Rat Attractant",
    "vis": "public",
    "active_ingredient": "Food-grade attractant (non-pesticidal bait)",
    "public_summary": "Non-pesticidal food-grade attractant gel placed inside secured rodent monitoring and trapping equipment.",
    "reentry_text": "Applied only inside closed stations or traps; no broadcast surface spray is applied.",
    "pet_kid_guidance_text": "All attractant placements sit inside enclosed stations or traps out of reach of children and pets."
  },
  {
    "name": "Quali-Pro Imidacloprid 2F T&O",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-514",
    "verifiedLabelUrl": "https://www.agrian.com/pdfs/Quali-Pro_IMIDACLOPRID_2F_Label.pdf",
    "signal_word": "Caution",
    "public_summary": "Quali-Pro Imidacloprid 2F T&O (Imidacloprid 21.8% (2 lb/gal)) is a commercial-grade insecticide used where label directions support control of white grubs, mole crickets, billbugs, chinch bugs (suppression).",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Quali-Pro T-Nex Plant Growth Regulator",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-353",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/053883-00353-20160419.pdf",
    "signal_word": "Caution",
    "public_summary": "Quali-Pro T-Nex Plant Growth Regulator (Trinexapac-ethyl 12.0%) is a commercial-grade plant growth regulator applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Recognition Post Emergent Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1658",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01658-20240216.pdf",
    "signal_word": "Caution",
    "public_summary": "Recognition Post Emergent Herbicide (Trifloxysulfuron-sodium 20.4% + metcamifen (safener)) is a commercial-grade herbicide used where label directions support control of purple nutsedge, yellow nutsedge, green kyllinga, dollarweed.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Roundup QuikPro SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "432-1532",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000432-01532-20160930.pdf",
    "signal_word": "Caution",
    "public_summary": "Roundup QuikPro SC (Glyphosate + Diquat + Indaziflam) is a commercial-grade herbicide used where label directions support control of non-selective weed control (spot treatment), driveway & sidewalk crack weeds, broadleaf weeds, annual grassy weeds.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Safari 20 SG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "86203-11-59639",
    "verifiedLabelUrl": "https://www.cdms.telusagcg.com/ldat/ldAC2000.pdf",
    "signal_word": "Caution",
    "label_url": "https://www.cdms.telusagcg.com/ldat/ldAC2000.pdf",
    "expectedPriorLabelUrl": "https://www.cdms.net/ldat/ldAC2000.pdf",
    "sds_url": "https://www.cdms.telusagcg.com/ldat/mpAC2005.pdf",
    "public_summary": "Safari 20 SG (Dinotefuran 20%) is a commercial-grade insecticide used where label directions support control of ficus whitefly, rugose spiraling whitefly, scale insects, mealybugs.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "81880-1-10163",
    "verifiedLabelUrl": "https://www.gowanco.com/sites/default/files/2022-09/Sedgehammer%2081880-1-10163%20%2802-R0621EPA%29.pdf",
    "signal_word": "Caution",
    "public_summary": "Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide (Halosulfuron-methyl) is a commercial-grade herbicide used where label directions support control of purple nutsedge, yellow nutsedge, green kyllinga, rice flatsedge.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Sequestar 6% Fe EDDHA Soluble Micronutrient",
    "vis": "public",
    "public_summary": "Sequestar 6% Fe EDDHA Soluble Micronutrient (6% Fe (EDDHA chelate)) is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs targeting iron chlorosis (yellowing turf), deep green color.",
    "reentry_text": "Keep people and pets off treated areas until watered in and treated turf or soil is dry.",
    "pet_kid_guidance_text": "Applied as a soluble iron solution or drench; keep people and pets off treated turf and soil until watered in and completely dry."
  },
  {
    "name": "Snapshot 2.5TG",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "62719-175",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/062719-00175-20230811.pdf",
    "signal_word": "Caution",
    "public_summary": "Snapshot 2.5TG (Trifluralin + Isoxaben) is a commercial-grade herbicide used where label directions support control of landscape bed weeds (pre-emergent), chamberbitter, spurge, crabgrass (pre-emergent).",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "SpeedZone Southern",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "2217-1031",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/002217-01031-20240809.pdf",
    "signal_word": "Caution",
    "sds_url": "https://www.greenbook.net/api/products/64015/documents/32562/download",
    "public_summary": "SpeedZone Southern (2,4-D + 2,4-DP-p (dichlorprop-p) + Dicamba + Carfentrazone-ethyl) is a commercial-grade herbicide used where label directions support control of dollarweed, clover, spurge, chickweed.",
    "reentry_text": "Keep people and pets off treated areas until dry.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "SUPERthrive Foliage-Pro 9-3-6",
    "vis": "public",
    "active_ingredient": "Liquid plant nutrient (9-3-6)",
    "public_summary": "SUPERthrive Foliage-Pro 9-3-6 is a professional turf and ornamental nutrient treatment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Follow the technician service report; keep people and pets off treated areas until liquid applications dry.",
    "pet_kid_guidance_text": "Keep people and pets off treated lawn and landscape surfaces until dry, and follow any watering instructions on your service report."
  },
  {
    "name": "Suspend Polyzone",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-143",
    "verifiedLabelUrl": "https://bynder.envu.com/m/5044cd9c36d9212a/original/Digital_PPM_Suspend-PolyZone_label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "label_url": "https://bynder.envu.com/m/5044cd9c36d9212a/original/Digital_PPM_Suspend-PolyZone_label_NA_US_EN.pdf",
    "expectedPriorLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000432-01514-20160920.pdf",
    "public_summary": "Suspend Polyzone (Deltamethrin 4.75%) is a commercial-grade insecticide used where label directions support control of ghost ants, big-headed ants, american cockroaches, wolf spiders.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Syngenta Archer Insect Growth Regulator",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1111",
    "verifiedLabelUrl": "https://assets.syngentapmp.com/pdf/labels/SCP1111AL1F1015.pdf",
    "signal_word": "Caution",
    "public_summary": "Syngenta Archer Insect Growth Regulator (Pyriproxyfen 1.3%) is a commercial-grade insect growth regulator applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Talstar XTRA Granular Insecticide (Verge)",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-388",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/101563-00388-20260612.pdf",
    "signal_word": "Caution",
    "public_summary": "Talstar XTRA Granular Insecticide (Verge) (Bifenthrin 0.20% + Zeta-Cypermethrin 0.05%) is a commercial-grade insecticide used where label directions support control of fire ants, fleas, ticks.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "Taurus SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-279",
    "verifiedLabelUrl": "https://www.controlsolutionsinc.com/hubfs/Specimen%20Labels/Specimen-Taurus%20SC-53883-279.pdf",
    "signal_word": "Caution",
    "public_summary": "Taurus SC (Fipronil) is a commercial-grade termiticide used where label directions support control of ghost ants, big-headed ants, crazy ants, white-footed ants.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Tekko Pro IGR",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "53883-335",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/053883-00335-20250522.pdf",
    "signal_word": "Caution",
    "public_summary": "A growth regulator rather than a nerve toxin: it interrupts the insect life cycle so eggs and larvae never develop into biting adults. Used in the mosquito and flea programs.",
    "reentry_text": "Pets are removed before application; children and pets stay off treated areas until the spray has dried.",
    "pet_kid_guidance_text": "A growth regulator that targets insect development. Pets are out during application and off surfaces until dry; it is labeled for use in pet resting areas as part of a flea program."
  },
  {
    "name": "Termidor SC",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "7969-210",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/007969-00210-20240430.pdf",
    "signal_word": "Caution",
    "public_summary": "The professional standard for liquid termite treatment. Applied into the soil around and beneath the foundation to create a treated zone termites cannot detect.",
    "reentry_text": "Residents, children, and pets are kept out of the immediate area during application and until sprays have dried.",
    "pet_kid_guidance_text": "Applied into soil and beneath slabs, not to living-space surfaces. Not applied to playground equipment or pet quarters, and not used in bee hives."
  },
  {
    "name": "Tetrino Insecticide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "101563-196",
    "verifiedLabelUrl": "https://bynder.envu.com/m/47659f0e684fa02/original/Digital_TO_Tetrino_Label_NA_US_EN.pdf",
    "signal_word": "Caution",
    "label_url": "https://bynder.envu.com/m/47659f0e684fa02/original/Digital_TO_Tetrino_Label_NA_US_EN.pdf",
    "expectedPriorLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/101563-00196-20240827.pdf",
    "public_summary": "Tetrino Insecticide (Tetraniliprole) is a commercial-grade insecticide used where label directions support control of southern chinch bugs, tropical sod webworms, fall armyworms, white grubs.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "The Andersons 17-0-3 Fertilizer with Grubout Plus",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "228-610-9198",
    "verifiedLabelUrl": "https://assets.theandersons.com/m/769d028ced11dbd9/original/10007777_17-0-3-GrubOut-Plus-pdf.pdf",
    "signal_word": "Caution",
    "public_summary": "The Andersons 17-0-3 Fertilizer with Grubout Plus (Imidacloprid 0.20% + Lambda-cyhalothrin 0.04%) is a commercial-grade insecticide used where label directions support control of white grubs, chinch bugs, mole crickets, billbugs.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "The Andersons Humic DG",
    "vis": "public",
    "active_ingredient": "Humic & fulvic acids",
    "public_summary": "The Andersons Humic DG is a professional soil moisture or root-zone amendment selected for Southwest Florida soil, color, and stress needs.",
    "reentry_text": "Keep people and pets off treated turf until granules are watered in per label directions and the lawn is dry.",
    "pet_kid_guidance_text": "Sweep granules off walkways and keep people and pets off treated turf until watered in and completely dry."
  },
  {
    "name": "Thuricide BT Caterpillar Control",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "70051-106-829",
    "verifiedLabelUrl": "https://southernag.com/wp-content/uploads/2020/06/THURICIDE-LABEL-.pdf",
    "signal_word": "Caution",
    "public_summary": "Thuricide BT Caterpillar Control (Bacillus thuringiensis subsp. kurstaki strain SA-12 98.35%) is a commercial-grade insecticide used where label directions support control of bagworms, fall webworms, tent caterpillars, cabbage loopers.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Tim-bor Professional Insecticide and Fungicide",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "64405-8",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/064405-00008-20190531.pdf",
    "signal_word": "Caution",
    "public_summary": "Tim-bor Professional Insecticide and Fungicide (Disodium Octaborate Tetrahydrate 98%) is a commercial-grade insecticide used where label directions support control of drywood termites, subterranean termites, wood-boring beetles, wood decay fungi.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Tomcat Bait Chunx with Bromethalin",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "12455-132",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/012455-00132-20150807.pdf",
    "signal_word": "Caution",
    "public_summary": "Tomcat Bait Chunx with Bromethalin (Bromethalin 0.01%) is a commercial-grade rodenticide bait applied strictly per EPA label directions and site conditions.",
    "reentry_text": "Secured inside locked tamper-resistant stations or targeted cracks and crevices inaccessible to children and pets.",
    "pet_kid_guidance_text": "Do not open, move, or disturb bait stations or crack-and-crevice placements; contact a veterinarian promptly if tamper-resistant stations are ever breached."
  },
  {
    "name": "Velista",
    "vis": "public",
    "isPesticide": true,
    "expectedEpa": "100-1534",
    "verifiedLabelUrl": "https://www3.epa.gov/pesticides/chem_search/ppls/000100-01534-20240418.pdf",
    "signal_word": "Caution",
    "public_summary": "Velista (Penthiopyrad) is a commercial-grade fungicide used where label directions support control of large patch, gray leaf spot, dollar spot.",
    "reentry_text": "Keep people and pets off treated areas until sprays have dried completely.",
    "pet_kid_guidance_text": "Follow the product label and technician service report: keep children, pets, and uncovered pet bowls clear until treated surfaces dry."
  },
  {
    "name": "Verdana Organic Cold-Pressed Neem Oil",
    "vis": "public",
    "public_summary": "Verdana Organic Cold-Pressed Neem Oil is a botanical oil (Cold-pressed neem oil (Azadirachta indica)) used for targeted pest and plant-care support where label and local conditions align.",
    "reentry_text": "Keep people and pets off treated surfaces until the application has dried.",
    "pet_kid_guidance_text": "Avoid direct contact while foliage or surfaces are wet; follow the technician service report for any site notes."
  },
  {
    "name": "Sodium hypochlorite 12.5% (liquid chlorine)",
    "vis": "portal",
    "epa_reg_number": "N/A",
    "signal_word": "Danger",
    "sds_url": "https://docs.alliancechemical.com/sds/sodium-hypochlorite-12-5/pdf"
  },
  {
    "name": "Harris 30% Vinegar Concentrate",
    "vis": "portal",
    "epa_reg_number": "N/A",
    "signal_word": "Danger",
    "sds_url": "https://pfharris.com/mwdownloads/download/link/id/2445"
  }
];

const NON_VIS_COLUMNS = [
  'epa_reg_number',
  'signal_word',
  'active_ingredient',
  'public_summary',
  'reentry_text',
  'pet_kid_guidance_text',
  'label_url',
  'sds_url',
];
const ALL_CANDIDATE_COLUMNS = [
  'customer_visibility',
  'content_status',
  'approved_for_public_page',
  ...NON_VIS_COLUMNS,
];

function targetDataFields(item) {
  const out = {};
  for (const col of NON_VIS_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(item, col)) {
      out[col] = item[col];
    }
  }
  return out;
}

const hasText = (val) => Boolean(val && String(val).trim());
const SAFE_CLAIM_RE = /\b(?:safe|safely|pet[-\s]?safe|child[-\s]?safe|kid[-\s]?safe|family[-\s]?safe|harmless|risk[-\s]?free|non[-\s]?toxic|epa[-\s]?approved)\b/i;
const FIXED_TIME_RE = /\b(?:\d+|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty|sixty|half\s+an?|an?)\s*(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?)\b/i;

function hasCompliantSafetyCopy(merged) {
  const fields = [
    merged.public_summary,
    merged.customer_safety_summary,
    merged.reentry_text,
    merged.pet_kid_guidance_text,
  ];
  return fields.every((val) => !hasText(val) || (!SAFE_CLAIM_RE.test(val) && !FIXED_TIME_RE.test(val)));
}

function matchesReviewedLabel(merged, item, row) {
  if (!item.verifiedLabelUrl) return true;
  if (!row || !Object.prototype.hasOwnProperty.call(item, 'label_url')) {
    return merged.label_url === item.verifiedLabelUrl;
  }
  const current = row.label_url ?? null;
  if (current === item.verifiedLabelUrl) return true;
  return item.expectedPriorLabelUrl !== undefined && current === item.expectedPriorLabelUrl;
}

function isEligibleForPublic(merged, item = {}, row = null) {
  const petCopy = merged.pet_kid_guidance_text || merged.customer_safety_summary;
  if (![merged.public_summary, merged.reentry_text, petCopy].every(hasText)) return false;
  if (!hasCompliantSafetyCopy(merged)) return false;

  const epa = String(merged.epa_reg_number || '').trim();
  const hasEpa = Boolean(epa && epa.toLowerCase() !== 'n/a');
  if (item.expectedEpa && epa !== item.expectedEpa) return false;
  if (item.isPesticide && !hasEpa) return false;
  if ((item.isPesticide || hasEpa) && ![merged.signal_word, merged.label_url, merged.sds_url].every(hasText)) {
    return false;
  }
  return matchesReviewedLabel(merged, item, row);
}

function targetFieldsFor(item) {
  const isPublic = item.vis === 'public';
  return {
    customer_visibility: isPublic ? 'public' : 'portal_only',
    content_status: isPublic ? 'approved_for_public' : 'approved_for_portal',
    approved_for_public_page: isPublic,
    ...targetDataFields(item),
  };
}

function buildDesiredFields(item, row) {
  const desired = targetDataFields(item);
  if (item.vis !== 'public') {
    desired.customer_visibility = 'portal_only';
    desired.content_status = 'approved_for_portal';
    desired.approved_for_public_page = false;
    return { desired, eligible: true };
  }
  const merged = { ...row, ...desired };
  if (!isEligibleForPublic(merged, item, row)) {
    return { desired, eligible: false };
  }
  desired.customer_visibility = 'public';
  desired.content_status = 'approved_for_public';
  desired.approved_for_public_page = true;
  return { desired, eligible: true };
}

function computeRowPatch(row, item, availableCols, desired, nowVal) {
  const patch = {};
  const before = {};
  const after = {};
  for (const [col, nextVal] of Object.entries(desired)) {
    if (!availableCols.has(col) || row[col] === nextVal) continue;
    patch[col] = nextVal;
    before[col] = row[col] ?? null;
    after[col] = nextVal;
  }
  const effectiveLabelUrl = patch.label_url ?? row.label_url;
  const labelVerified = Boolean(
    item.verifiedLabelUrl &&
    availableCols.has('label_verified_at') &&
    effectiveLabelUrl === item.verifiedLabelUrl &&
    (row.label_verified_at == null || (patch.label_url && row.label_url !== item.verifiedLabelUrl))
  );
  if (labelVerified) {
    patch.label_verified_at = nowVal;
    before.label_verified_at = row.label_verified_at ?? null;
    after.label_verified_at = 'now';
  }
  return { patch, before, after };
}

async function hasTables(knex, tables) {
  for (const table of tables) {
    if (!(await knex.schema.hasTable(table))) return false;
  }
  return true;
}

exports.up = async function up(knex) {
  if (!(await hasTables(knex, ['products_catalog', 'audit_log']))) return;

  const availableCols = new Set();
  for (const col of [...ALL_CANDIDATE_COLUMNS, 'label_verified_at', 'customer_safety_summary']) {
    if (await knex.schema.hasColumn('products_catalog', col)) availableCols.add(col);
  }

  let updated = 0;
  let ineligible = 0;
  const missing = [];
  const selectCols = Array.from(new Set(['id', 'name', ...availableCols]));

  for (const item of ITEMS) {
    const matchWhere = item.expectedEpa
      ? { name: item.name, active: true, epa_reg_number: item.expectedEpa }
      : { name: item.name, active: true };
    const rows = await knex('products_catalog').where(matchWhere).select(...selectCols).forUpdate();

    if (rows.length > 1) throw new Error(`${LOG} ambiguous active rows (${rows.length}) for "${item.name}"`);
    if (rows.length === 0) {
      missing.push(item.name);
      continue;
    }

    const row = rows[0];
    const { desired, eligible } = buildDesiredFields(item, row);
    if (!eligible) {
      ineligible += 1;
      console.log(`${LOG} skipped all updates for "${item.name}": merged row failed eligibility checks`);
      continue;
    }

    const { patch, before, after } = computeRowPatch(row, item, availableCols, desired, knex.fn.now());
    if (Object.keys(patch).length === 0) continue;

    patch.updated_at = knex.fn.now();
    await knex('products_catalog').where({ id: row.id }).update(patch);
    await recordAuditEvent({
      actor_type: 'system',
      action: AUDIT_ACTION,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, name: item.name, before, after },
      critical: true,
      trx: knex,
    });
    updated += 1;
  }

  console.log(`${LOG} products rolodex sync: updated=${updated}, ineligible=${ineligible}, skipped=${missing.length}`);
};

// Documented no-op: products_catalog rows are admin-editable after deployment.
exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
exports.AUDIT_ACTION = AUDIT_ACTION;
exports.ITEMS = ITEMS;
exports.targetFieldsFor = targetFieldsFor;
exports.isEligibleForPublic = isEligibleForPublic;
