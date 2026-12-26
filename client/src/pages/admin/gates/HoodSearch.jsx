// admin-ui-standard: v1
import { adminFetch } from '../../../utils/admin-fetch';
import PickSearch from './PickSearch';
import { homesOf } from './gateWords';

// Every active neighborhood, also one that has no home and no entrance yet.
const findHoods = (words) => adminFetch(`/admin/neighborhood-access?q=${encodeURIComponent(words)}&limit=8&picker=1`);
const find = async (words) => (await findHoods(words)).neighborhoods;
const rowOf = (hood) => ({ name: hood.name, note: [hood.county, homesOf(hood)].filter(Boolean).join(', ') });

/** Finds a neighborhood by its name. */
export default function HoodSearch({ none = 'No neighborhood matches.', ...rest }) {
  return <PickSearch find={find} rowOf={rowOf} none={none} {...rest} />;
}
