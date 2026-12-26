/** Mixed in the 1 gallon B&G only, never the backpack or the rig (owner 2026-12-26): Gentrol goes in cracks and crevices indoors. */
const handSprayerOnly = (name) => /^gentrol\b/i.test(String(name || '').trim());

module.exports = { handSprayerOnly };
