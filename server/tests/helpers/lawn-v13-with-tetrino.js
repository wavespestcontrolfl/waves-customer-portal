// The v13 recipe with the May Tetrino line it carried until owner 2027-01-01, for the tests of the May scouting code that still reads
// that line (GATE_LAWN_CHINCH_TETRINO_RATE, config/lawn-v13-chinch-rate.js). The live recipe names no Tetrino. They go together.
const recipe = structuredClone(jest.requireActual('../../config/lawn-protocol-v13.json'));
const LINE = "Tetrino Insecticide \u2014 0.367 fl oz per 1,000 sq ft, in 2 gal per 1,000 sq ft, optional after a recorded scouting decision: chinch bugs currently counted at the damaged edge, second product after Arena, or grubs with current observations plus a documented local peak adult-flight or egg-hatch indication; at least 25 ft from water, FlowZone #2 or #3; sunlight or last year's map alone is not enough";
for (const track of Object.values(recipe)) {
  const may = track.visits.find((visit) => visit.month === 'May');
  may.secondary = may.secondary.replace(/\nDylox 420 SL/, `\n${LINE}\nDylox 420 SL`);
}
module.exports = recipe;
