// Short names for products on a stop's one-line rows, by the exact catalog name (owner 2026-12-23). The product's own sheet
// shows the full name. A product not listed here shows its full name.
export const FIELD_NAMES = {
  "Acelepryn Insecticide": "Acelepryn",
  "Advion Insect Granule": "Advion Granule",
  "Artavia 2 SC (Azoxy)": "Artavia 2 SC",
  "Atticus Antapex WSG": "Antapex",
  "Blindside Herbicide": "Blindside",
  "Celsius WG": "Celsius",
  "Certainty Turf Herbicide": "Certainty",
  "Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide": "Dimension 2EW",
  "Dismiss 64 oz": "Dismiss",
  "Dispatch Sprayable Wetting Agent": "Dispatch",
  "Dylox 6.2 G Granular Insecticide": "Dylox 6.2 G",
  "Headway Fungicide": "Headway",
  "LESCO 24-0-11 with PolyPlus OPTI": "LESCO 24-0-11",
  "LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer": "LESCO 44-0-0",
  "LESCO 90/10 Nonionic Surfactant": "90/10 Surfactant",
  "LESCO Crosscheck Plus": "Crosscheck",
  "LESCO Nutra-TECH T&O Micronutrient Package": "Nutra-TECH Micros",
  "LESCO Stonewall 0.37% 18-0-10": "Stonewall 18-0-10",
  "Suprado Insecticide": "Suprado",
  "Taurus SC": "Taurus",
  "Tetrino Insecticide": "Tetrino",
  "Topchoice Granular Insecticide": "Topchoice",
};

export const fieldName = (name) => (Object.hasOwn(FIELD_NAMES, name) ? FIELD_NAMES[name] : name);
