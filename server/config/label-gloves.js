/**
 * Products whose label names a glove the disposable ones on the truck are not (owner 2026-12-28: "Yes, add the 14 mil gloves line";
 * ours are Vulcan nitrile, 4.5 mil). Read from each EPA stamped label's rule for whoever mixes or sprays, never its farm re-entry rule.
 * A label that asks for gloves of "any waterproof material" and gives no thickness is not here: the disposable ones do.
 * EPA number, without the distributor's part -> the gear key in visit-gear.js.
 */
// Nitrile is on the label's list, at 14 mil or more.
const NITRILE_14 = [
  '100-1084', // Fusilade II
  '91234-309', // Vendra II
  '74578-8', // Propizol
  '74578-10', '74578-12', // Tree-age G-4 and R10
  '100-1680', // Acelepryn Xtra
  '100-1448', // Medallion SC
  '7969-295', // Trinity
  '89442-35', // Azoxy 50WDG Select
  '53883-433', // Quali-Pro Mefenoxam 2 AQ
  '1001-92', // Anuew EZ
  '80697-4', // Tide Paclo 2SC (the 2024 EPA copy)
  '53883-310', // Quali-Pro Chlorothalonil 720 SFT (the 2024 EPA copy)
  '228-610', // GrubOut
  '64405-1', // Bora-Care: its label lists nitrile with no thickness; 14 mil is the owner's choice (2026-12-28)
];
// These labels list barrier laminate and not nitrile. The owner was told so and chose the blue disposable ones (2026-12-28: "replace it with
// the blue gloves"), so they are listed with no product under them: no screen says they meet the label.
const OWNER_CHOSE_BLUE = [
  '59639-96', // Distance IGR
  '91234-58', // Defiance IGR
  '53883-371', // Quali-Pro Abamectin 0.15 EC
  '53883-431', // Quali-Pro Myclobutanil 20EW T&O
  '62719-542', // Dimension 2EW
  '53883-500', // Dithiopyr 2EW
  '10404-43', // LESCO Three-Way
  '48813-1', // TriTek and SuffOil-X
  '8033-106', // TriStar 8.5 SL: its label does list nitrile, at 14 mil or more. Told that too, the owner took the green pair off it (2026-12-29)
];
const GLOVES = new Map([...NITRILE_14.map((epa) => [epa, 'nitrile_gloves_14']), ...OWNER_CHOSE_BLUE.map((epa) => [epa, 'gloves'])]);

// No line, the owner's call (2026-12-28), though each label asks for more than the disposable gloves: Taurus SC 53883-279, Termidor SC
// 7969-210, Navigator SC 93182-23, Certainty 59639-226, Drive XLR8 7969-272, Tetrino 432-1591 and 101563-196, Xonerate 101563-365 and 279-3621.
/** The gear key of the gloves to list for a product, or undefined for none. */
const labelGloves = (product) => GLOVES.get(String(product.epa_reg_number || '').trim().split('-').slice(0, 2).join('-'));

module.exports = { labelGloves };
