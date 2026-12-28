// admin-ui-standard: v1
import { useMemo } from 'react';
import { adminFetch } from '../../../utils/admin-fetch';
import PickSearch from './PickSearch';
import { homesOf } from './gateWords';

// Every active neighborhood, also one that has no home and no entrance yet. The few that are shown are of `county` when one is asked
// for: names of another county must not fill the list.
const findHoods = (words, county) => adminFetch(`/admin/neighborhood-access?q=${encodeURIComponent(words)}&limit=8&picker=1${county ? `&county=${encodeURIComponent(county)}` : ''}`);
const rowOf = (hood) => ({ name: hood.name, note: [hood.county, homesOf(hood)].filter(Boolean).join(', ') });

/** Finds a neighborhood by its name, in one `county` when it is given. */
export default function HoodSearch({ none = 'No neighborhood matches.', county, ...rest }) {
  const find = useMemo(() => async (words) => (await findHoods(words, county)).neighborhoods, [county]);
  return <PickSearch find={find} rowOf={rowOf} none={none} {...rest} />;
}
