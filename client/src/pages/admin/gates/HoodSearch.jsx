// admin-ui-standard: v1
import { neighborhoodFinder } from '../../../lib/neighborhoodFinder';
import PickSearch from './PickSearch';
import { homesOf } from './gateWords';

const rowOf = (hood) => ({ name: hood.name, note: [hood.county, homesOf(hood)].filter(Boolean).join(', ') });

/** Finds a neighborhood by its name, in one `county` when it is given. */
export default function HoodSearch({ none = 'No neighborhood matches.', county, ...rest }) {
  return <PickSearch find={neighborhoodFinder(county)} rowOf={rowOf} none={none} {...rest} />;
}
