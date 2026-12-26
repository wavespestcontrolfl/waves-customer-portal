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

// How stored estimates spell them: the price engine writes `fert`, a lead's draft `fertilizer`.
const STORED = Object.freeze({ weed: 'weed', fert: 'fertilizer', fertilizer: 'fertilizer', fertilization: 'fertilizer', pest: 'pest', fungicide: 'fungicide' });

// The insect visit's names: its own, and "Lawn Pest Knockdown" on work sold before the rename. `is` reads one whole name, so a
// combined stop ("... + Mosquito Control Service") is never taken for the lawn part alone; `mentions` finds it inside other text.
const LAWN_PEST = 'lawn\\s+pest\\s+knockdown|one[-\\s]?time\\s+lawn\\s+pest\\s+control';
const LAWN_PEST_NAME = new RegExp(`^\\s*(?:${LAWN_PEST})(?:\\s+service)?\\s*$`, 'i');
const LAWN_PEST_MENTION = new RegExp(`\\b(?:${LAWN_PEST})\\b`, 'i');

const lawnTreatment = (stored) => STORED[String(stored || '').trim().toLowerCase()] || null;
const lawnTreatmentName = (stored) => NAMES[lawnTreatment(stored)] || null;
const isLawnPestName = (name) => LAWN_PEST_NAME.test(String(name || ''));
const mentionsLawnPest = (text) => LAWN_PEST_MENTION.test(String(text || ''));
const isOneTimeLawnName = (name) => isLawnPestName(name) || Object.values(NAMES).some((known) => known.toLowerCase() === String(name || '').trim().toLowerCase());

module.exports = {
  ONE_TIME_LAWN_NAMES: Object.freeze(Object.values(NAMES)), LAWN_PEST_CONTROL, UNPICKED_NAME,
  lawnTreatment, lawnTreatmentName, isLawnPestName, mentionsLawnPest, isOneTimeLawnName,
};
