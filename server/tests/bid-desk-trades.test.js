// Which trade a bid asks for. Pure: synthetic bids only.
const { tradesOf } = require('../services/bid-desk/trades');

test.each([
  ['the package decides over the project', { project_title: 'Sample Hotel - Pest-free Kitchen', package_name: 'Termite' }, ['termite']],
  ['two trades', { first_subject: 'Bid Request - Sample Diner Remodel - Termite / Pest Control' }, ['termite', 'pest']],
  ['federal pest title', { project_title: 'IDIQ Pest Management Services' }, ['pest']],
  ['lawn treatment', { first_subject: 'Request for Proposal: HOA Fertilization & Weed Control' }, ['lawn']],
  ['mole crickets are lawn', { first_subject: 'PR00-01 Mole Cricket Application' }, ['lawn']],
  ['tree and shrub', { project_title: 'Tree and Shrub Fertilization' }, ['tree_shrub']],
  ['mowing with our work keeps our work', { project_title: 'Mowing and Fertilization' }, ['lawn']],
  ['mowing', { project_title: 'Lot Mowing - Annual Contract' }, ['other']],
  ['landscape upkeep', { project_title: 'Right of Way Landscape Maintenance' }, ['other']],
  ['aerial spraying', { project_title: 'Mosquito Aerial Adulticide Application' }, ['other']],
  ['another trade as the package', { project_title: 'Sample Apartments', package_name: 'Access Control' }, ['other']],
  ['our package in an upkeep project', { project_title: 'Grounds Maintenance', package_name: 'Tree Care' }, ['tree_shrub']],
  ['an upkeep package in a pest project', { project_title: 'Pest Control Services', package_name: 'Mowing' }, ['other']],
  ['a general package in an upkeep project', { project_title: 'Lot Mowing', package_name: 'General Conditions' }, ['other']],
  ['upkeep in a subject', { first_subject: 'Bid Request - Lawn Maintenance' }, ['other']],
  ['aerial spraying in a subject', { first_subject: 'Bid Request - Aerial Mosquito Spraying' }, ['other']],
  ['aerial spraying beside our work', { project_title: 'Aerial Mosquito Spraying and Termite Control' }, ['termite']],
  ['tree care beside mowing', { project_title: 'Mowing and Tree Care' }, ['tree_shrub']],
  ['shrub trimming is upkeep', { project_title: 'Shrub Trimming' }, ['other']],
  ['a general package does not say', { project_title: 'Sample Cafe', package_name: 'General Conditions' }, []],
  ['another trade in a subject alone does not say', { first_subject: 'Site Concrete Clarification - Sample Cafe' }, []],
  ['our own name does not say', { first_subject: 'Bid Invite for Waves Pest Control: Sample Cafe' }, []],
  ['a place name does not say', { project_title: 'Oak Tree Apartments' }, []],
  ['artificial turf is not lawn care', { project_title: 'Artificial Turf Field' }, []],
  ['nothing on file', {}, []],
])('%s', (_name, bid, trades) => {
  expect(tradesOf(bid)).toEqual(trades);
});
