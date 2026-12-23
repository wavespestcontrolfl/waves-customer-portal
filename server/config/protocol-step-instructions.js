/**
 * What a technician reads on a stop for a protocol step that protocols.json words as finished work.
 *
 * protocols.json keeps the finished wording: a completed visit records it, and the customer report reads it as proof of the
 * work ("Swept eaves, …": services/service-report/pest-report-expectations.js). Before the work it must read as something to
 * do, so the stop's procedure (job-card.js) shows these words instead. Keyed by the exact line; any other line shows as written.
 */
const INSTRUCTIONS = new Map([
  ['Treated exterior perimeter band', 'Treat the exterior perimeter band'],
  ['Applied repellent solution with surfactant to perimeter', 'Apply repellent solution with surfactant to the perimeter'],
  ['Applied non-repellent to foundation (1 ft up + 1 ft out; 1-in pin stream at openings) + crack & crevice',
    'Apply non-repellent to the foundation (1 ft up + 1 ft out; 1-in pin stream at openings) + crack & crevice'],
  ['Treated interior cracks & crevices (activity present)', 'Treat interior cracks & crevices (only if activity is present)'],
  ['Swept eaves, window frames, door frames, and lanai', 'Sweep eaves, window frames, door frames, and lanai'],
  ['Applied WDG or granular bait in landscape beds (targeted non-routine bed baiting only)',
    'Apply WDG or granular bait in landscape beds (targeted non-routine bed baiting only)'],
  ['Placed insect monitoring glue boards in garage or utility areas (never for rodents)',
    'Place insect monitoring glue boards in garage or utility areas (never for rodents)'],
  ['Documented moisture, exclusion, or sanitation conditions', 'Document moisture, exclusion, or sanitation conditions'],
]);

const asInstruction = (line) => INSTRUCTIONS.get(line) || line;

module.exports = { INSTRUCTIONS, asInstruction };
