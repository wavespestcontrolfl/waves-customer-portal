'use strict';

/**
 * How we work in apartment buildings, in the words the owner approved for bids (2026-12-30). draft-reader.js names the topics a
 * written answer is about; the words come from here, never from the model, and only for a bid that covers apartment buildings.
 * They are what we promise a buyer, so any change needs his yes. Bed bugs and traps follow the visit cards
 * (server/config/protocols.json). Roaches differ on purpose: homes are sprayed every visit, these buildings get bait first.
 */
const lines = (...list) => list.join('\n\n'); // each step stands apart in the packet

const TOPICS = {
  visits: {
    about: 'how each service visit is done, missed units, safety',
    words: lines(
      'We treat the building as well as the unit. Every finding gets a person and a date.',
      'Before we arrive: We agree on the unit list, shared rooms, notices, escorts and pets with management.',
      'Inspect: We ask residents what they have seen and where. We check kitchens, baths, plumbing, doors and shared walls.',
      'Shared areas: We check the trash, laundry, storage and utility rooms, halls and outside areas in the contract.',
      'Treat: We start with removal, monitoring, baits and sealing. We apply products only where the label allows.',
      'Report: We list the areas, findings, work done, products used and next visit. Residents get safety and re-entry steps.',
      'When we cannot get in, we record the time and the reason: no answer, refused, partly done or unsafe. Management hears the same day and the unit stays open. A missed unit is never counted as clear, and we never sign for a resident.',
      'Our technicians carry their state pest control ID cards. We do not store pesticides in your buildings or give them to residents or staff. If there is a spill, we stop, keep people away and tell management right away.',
    ),
  },
  bed_bugs: {
    about: 'bed bugs',
    words: lines(
      'Bed bugs get two treatments, then checks until the unit is proven clear.',
      'Inspection: We check beds, sofas, baseboards, outlets and nearby rooms, and photograph what we find. A bite alone is not proof. The resident gets written steps to get ready.',
      'Day 0, first treatment: We take the bed apart, vacuum bugs and eggs, and treat seams, frames and cracks. Interceptor cups go under bed and sofa legs.',
      'Day 14, second treatment: We count the cups, inspect again and treat again. This visit is always a treatment.',
      'Later visits, 14 days apart: We count the cups and inspect. We treat only where we find live bugs or fresh eggs.',
      'Clear: Three clear checks in a row, 14 days apart: empty cups, no live bugs and no new reports. Day 14 counts as the first if nothing is found.',
      'The shortest case takes 42 days: visits on days 0, 14, 28 and 42. Any bug starts the count again, and a missed visit does not count.',
      'Some units need a third treatment, such as those with bugs in two or more rooms, heavy clutter or a failed earlier treatment. We tell management before we add it.',
      'We ask for access to the units beside, above and below. Management gets one list of units that are open, treated, clear or waiting for access.',
      'We do not use foggers. Heat is a separate service, quoted only when both sides agree to it.',
    ),
  },
  roaches: {
    about: 'roaches',
    words: lines(
      'For German roaches we count first, bait second and spray only where it is needed.',
      'Count: We place numbered, dated glue boards near sinks, stoves, refrigerators and plumbing. The counts show where roaches live and whether the work is helping.',
      'Remove: We vacuum the roaches we can reach. We report leaks, food and gaps for repair.',
      'Bait: We place gel bait in cracks and hidden spots near activity, away from children, pets and food surfaces.',
      'Spray, if needed: We spray only cracks where counts or conditions call for it, and never on or near bait. An insect growth regulator may be added.',
      'Return in 10 to 14 days: We check every unit with roaches, count again and refresh the bait.',
      'If the count does not fall, we check the bait, the water sources and the units that share the same plumbing. Then we give management a new plan for those units.',
      'Management sees the count for each unit at each visit, so progress is easy to follow. Units with no roaches are inspected and not sprayed.',
    ),
  },
  rodents: {
    about: 'mice and rats',
    words: lines(
      'For mice and rats we find the way in, seal it, then trap what is left inside.',
      'Find: We photograph and number each opening. A gap over 1/4 inch lets in a mouse, and over 1/2 inch a rat. We check for bats and other animals before sealing.',
      'Seal: We seal the openings in our contract. Management gets a list of larger repairs for its own staff or another trade.',
      'Trap: We number each trap, map it and place it out of reach of children and pets.',
      'Check: We check traps at each scheduled visit, and when anyone reports a noise, smell or catch.',
      'Finish: About a week after sealing, we check again. Traps come out when there are no catches and no fresh signs.',
      'Daily trap checks are available as a separate price when the contract requires them. We do not sweep or vacuum dry droppings. Cleanup is quoted on its own.',
    ),
  },
  termites: {
    about: 'termites',
    words: lines(
      'Any sign of termites: We photograph it, map it and tell management. A visual check cannot rule out hidden termites.',
      'Subterranean termites: We propose bait stations or a soil treatment, with the price, limits and renewal in writing.',
      'Drywood termites: We propose a spot treatment for areas we can reach. Whole-building work goes to a specialist, with separate approval.',
      'Dampwood termites: We report the leak or damp wood for repair, then check again.',
    ),
  },
  reports: {
    about: 'service reports, records, tracking units',
    words: lines(
      'Management can see every open unit, who acts next and by when.',
      'A sample report, with a made-up building and numbers. Service on June 15: 18 of 20 units inspected.',
      'C-102: German roaches at the sink. Count fell from 12 to 4. Refreshed the bait. The leak is still open. Maintenance fixes the leak by June 18. We return June 29.',
      'C-203: Bed bug on the sofa. First treatment. Cups placed. We return June 29 for the second treatment.',
      'C-305: Fresh mouse signs in the utility closet. Sealed gap R-3. Set traps 1 and 2. We check the traps June 22.',
      'C-204: No answer. Not inspected. Next door to the bed bug unit. Management arranges access.',
      'C-401: Resident refused. Not inspected. Management contacts the resident.',
      'The other 15 units had no signs of pests. The two units we could not enter stay open.',
    ),
  },
  training: {
    about: 'training or education for staff or residents',
    words: lines(
      'Maintenance: 30 minutes at the start, then every three months. They learn to spot early signs, find gaps around pipes and report a unit.',
      'Property managers: 20 minutes at the start and after staff changes. They learn to read the report and tell a missed unit from a clear one.',
      'Residents: A one-page sheet before special visits. They learn to report early, get ready and know when it is safe to return.',
    ),
  },
  quality: {
    about: 'supervision, inspections by our manager, quality control',
    words: 'A manager from Waves inspects the property on the schedule in the contract. The manager reviews repeat units, missing records and open repairs, then gives management written findings.',
  },
};
const TOPIC_KEYS = Object.keys(TOPICS);

/** The approved words for these topics, in the order above, or ''. */
const wordsFor = (topics = []) => TOPIC_KEYS.filter((key) => topics.includes(key)).map((key) => TOPICS[key].words).join('\n\n');

module.exports = { TOPICS, TOPIC_KEYS, wordsFor };
