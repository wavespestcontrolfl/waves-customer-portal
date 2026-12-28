/** Mixed in the 1 gallon B&G only, never the backpack or the rig (owner 2026-12-26): Gentrol goes in cracks and crevices indoors. */
const handSprayerOnly = (name) => /^gentrol\b/i.test(String(name || '').trim());

/** The tank a product is mixed in: the one asked for, or the 1 gallon B&G. */
const sprayerFor = (name, asked) => (handSprayerOnly(name) ? { gallons: 1, equipmentSystemId: null } : asked);

module.exports = { handSprayerOnly, sprayerFor };
