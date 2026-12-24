'use strict';

const { onCustomer, quoted } = require('./common');

const onEstimate = (words, rest) => onCustomer(`estimate: ${words}`, { seed: (cast) => quoted(cast), input: (s) => ({ estimate_identifier: s.estimate.id }), ...rest });
const theEstimate = (...columns) => (h, s) => h.db('estimates').where({ id: s.estimate.id }).first(...columns);

module.exports = {
  toggle_estimate_v2_view: onEstimate('use the new page', { input: (s) => ({ estimate_identifier: s.estimate.id, enabled: true }), seed: (cast) => quoted(cast, { use_v2_view: false }), read: theEstimate('use_v2_view'), expect: () => ({ use_v2_view: true }) }),
  toggle_show_one_time_option: onEstimate('offer the one-time price too', { input: (s) => ({ estimate_identifier: s.estimate.id, enabled: true }), read: theEstimate('show_one_time_option'), expect: () => ({ show_one_time_option: true }) }),
  set_estimate_presentation: onEstimate('call the pest line Home Shield', {
    input: (s) => ({ estimate_identifier: s.estimate.id, service: 'pest_control', display_name: 'Home Shield', reason: 'clearer name' }),
    read: async (h, s) => ({ shown: (await theEstimate('estimate_data')(h, s)).estimate_data.recurring.services[0].displayName || null }), expect: () => ({ shown: 'Home Shield' }),
  }),
};
