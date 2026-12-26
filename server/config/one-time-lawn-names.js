/**
 * What a one-time lawn visit is called, by what it treats (owner 2026-12-26: "one-time weed control, one-time fertilization,
 * one-time lawn pest control, one-time lawn fungus", named like the other services). "Lawn" stays in all four: the readers that
 * sort work by its name need it. The estimate, the booked visit, the Schedule and the job card all use these.
 */
const LAWN_PEST_CONTROL = 'One-Time Lawn Pest Control Service';
const NAMES = Object.freeze({
  weed: 'One-Time Lawn Weed Control Service',
  fertilizer: 'One-Time Lawn Fertilization Service',
  pest: LAWN_PEST_CONTROL,
  fungicide: 'One-Time Lawn Fungus Control Service',
});
const UNPICKED_NAME = 'One-Time Lawn Care Service';

// The services list's own entry for each (owner 2026-12-26). A visit nobody picked a treatment for, and every visit booked before
// the weed, fertilization and fungus entries existed, is the general one.
const UNPICKED_KEY = 'lawn_care_one_time';
const LAWN_PEST_KEY = 'lawn_pest_knockdown';
const KEYS = Object.freeze({
  weed: 'lawn_weed_one_time', fertilizer: 'lawn_fertilization_one_time', pest: LAWN_PEST_KEY, fungicide: 'lawn_fungus_one_time',
});
const ONE_TIME_LAWN_KEYS = Object.freeze([UNPICKED_KEY, ...Object.values(KEYS)]);
// The insect visit has rules of its own in several places; the general entry and the other three are always handled alike.
const GENERAL_LAWN_KEYS = Object.freeze(ONE_TIME_LAWN_KEYS.filter((key) => key !== LAWN_PEST_KEY));

// How stored estimates spell them: the price engine writes `fert`, a lead's draft `fertilizer`.
const STORED = Object.freeze({ weed: 'weed', fert: 'fertilizer', fertilizer: 'fertilizer', fertilization: 'fertilizer', pest: 'pest', fungicide: 'fungicide' });

// The insect visit's names: its own, and "Lawn Pest Knockdown" on work sold before the rename. `is` reads one whole name, so a
// combined stop ("... + Mosquito Control Service") is never taken for the lawn part alone; `mentions` finds it inside other text.
const LAWN_PEST = 'lawn\\s+pest\\s+knockdown|one[-\\s]?time\\s+lawn\\s+pest\\s+control';
const LAWN_PEST_NAME = new RegExp(`^\\s*(?:${LAWN_PEST})(?:\\s+service)?\\s*$`, 'i');
const LAWN_PEST_MENTION = new RegExp(`\\b(?:${LAWN_PEST})\\b`, 'i');

const lawnTreatment = (stored) => STORED[String(stored || '').trim().toLowerCase()] || null;
const lawnTreatmentName = (stored) => NAMES[lawnTreatment(stored)] || null;
/** The services-list key of a stored treatment; the general entry when none was picked. */
const lawnTreatmentKey = (stored) => KEYS[lawnTreatment(stored)] || UNPICKED_KEY;
/** What a services-list key treats, or null for the general entry and any other service. */
const treatmentOfLawnKey = (key) => Object.keys(KEYS).find((treatment) => KEYS[treatment] === key) || null;
const isLawnPestName = (name) => LAWN_PEST_NAME.test(String(name || ''));
const mentionsLawnPest = (text) => LAWN_PEST_MENTION.test(String(text || ''));
const isOneTimeLawnName = (name) => isLawnPestName(name) || Object.values(NAMES).some((known) => known.toLowerCase() === String(name || '').trim().toLowerCase());

module.exports = {
  ONE_TIME_LAWN_NAMES: Object.freeze(Object.values(NAMES)), LAWN_PEST_CONTROL, UNPICKED_NAME, ONE_TIME_LAWN_KEYS, GENERAL_LAWN_KEYS, UNPICKED_KEY, LAWN_PEST_KEY,
  lawnTreatment, lawnTreatmentName, lawnTreatmentKey, treatmentOfLawnKey, isLawnPestName, mentionsLawnPest, isOneTimeLawnName,
};
