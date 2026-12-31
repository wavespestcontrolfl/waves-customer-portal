// Which logo in client/public/brands belongs to which vendor. Add a brand with
// one file and one line here; public/brands/README.md records each source.
// [file, website hosts, other names it goes by]
const BRANDS = [
  ["a-to-z-lawn-supply.png", ["atozlawnsupply.com"], ["A to Z Lawn Supply"]],
  ["amazon.ico", ["amazon.com"], ["Amazon", "Amazon Business"]],
  ["bwi.ico", ["bwicompanies.com"], ["BWI", "BWI Companies"]],
  ["chemical-warehouse.png", ["chemicalwarehouse.com"], ["Chemical Warehouse"]],
  ["diy-pest-control.png", ["diypestcontrol.com"], ["DIY Pest Control"]],
  ["costco.svg", ["costco.com"], ["Costco", "Costco Business"]],
  ["domyown.jpg", ["domyown.com"], ["DoMyOwn", "Do My Own"]],
  ["ewing.ico", ["ewingirrigation.com", "ewingoutdoorsupply.com"], ["Ewing", "Ewing Outdoor Supply", "Ewing Irrigation"]],
  ["foremost-hat.png", ["foremosthat.com"], ["Foremost Hat"]],
  ["forestry-distributing.ico", ["forestrydistributing.com"], ["Forestry Distributing"]],
  ["gci-turf-academy.png", ["gciturfacademy.com"], ["GCI Turf Academy"]],
  ["gemplers.png", ["gemplers.com"], ["Gemplers"]],
  ["geoponics.ico", ["geoponicscorp.com"], ["Geoponics"]],
  ["golf-course-lawn-store.png", ["golfcourselawn.store"], ["Golf Course Lawn Store"]],
  ["helena.png", ["helenaagri.com"], ["Helena", "Helena Agri-Enterprises"]],
  ["home-depot.ico", ["homedepot.com"], ["Home Depot", "The Home Depot"]],
  ["intermountain-turf.jpg", ["intermountainturf.com"], ["Intermountain Turf"]],
  ["jiffy.jpg", ["jiffy.com"], ["Jiffy", "Jiffy.com"]],
  ["keystone-pest-solutions.ico", ["keystonepestsolutions.com"], ["Keystone Pest Solutions"]],
  ["mypestwarehouse.jpg", ["mypestwarehouse.com"], ["MyPestWarehouse", "My Pest Warehouse"]],
  ["ninja-patches.png", ["ninjapatches.com"], ["Ninja Patches"]],
  ["ninja-transfers.png", ["ninjatransfers.com"], ["Ninja Transfers"]],
  ["pest-control-superstore.png", ["pestcontrolsuperstore.com"], ["Pest Control Superstore"]],
  ["reinders.png", ["reinders.com"], ["Reinders"]],
  ["seed-world-usa.png", ["seedworldusa.com"], ["Seed World USA", "Seed World"]],
  ["seedbarn.png", ["seedbarn.com"], ["SeedBarn"]],
  ["siteone.jpg", ["siteone.com"], ["SiteOne", "SiteOne Landscape Supply"]],
  ["solutions-pest-lawn.ico", ["solutionsstores.com"], ["Solutions Pest & Lawn", "Solutions Stores"]],
  ["sprinklerjet.png", ["sprinklerjet.com"], ["SprinklerJet"]],
  ["sticker-mule.png", ["stickermule.com"], ["Sticker Mule"]],
  ["target-specialty.png", ["target-specialty.com"], ["Target Specialty Products"]],
  ["veseris.png", ["veseris.com"], ["Veseris"]],
  ["walmart.ico", ["walmart.com"], ["Walmart", "Walmart Business"]],
  ["webstaurantstore.png", ["webstaurantstore.com"], ["WebstaurantStore", "Webstaurant Store"]],
];

const nameKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const byName = new Map(BRANDS.flatMap(([file, , names]) => names.map((name) => [nameKey(name), file])));

function hostOf(website) {
  const text = String(website || "").trim();
  if (!text) return "";
  try {
    return new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// The website decides first, then the exact name. Never a partial name: "Target"
// the store is not Target Specialty Products.
export function brandLogo({ name, website } = {}) {
  const host = hostOf(website);
  const byHost = host && BRANDS.find(([, hosts]) => hosts.some((h) => host === h || host.endsWith(`.${h}`)));
  const file = byHost ? byHost[0] : byName.get(nameKey(name));
  return file ? `/brands/${file}` : null;
}
