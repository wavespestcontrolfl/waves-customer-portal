// admin-ui-standard: v1
// Neighborhoods as one card of rows, each opening its pop-up (owner 2026-12-24). Under Missing each offers its first entrance instead.
import { useCallback } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { Button } from '../../../components/ui';
import useOfficeList, { readPages } from '../followUps/useOfficeList';
import HomesToPlace, { useHomesToPlace } from './HomesToPlace';
import ListState from './ListState';
import { gatesPath, homesOf } from './gateWords';

/** `words` are a customer's, an address or a neighborhood's name; `filter` is needs_confirm or missing_codes. */
export function readHoods({ words, filter, own }) {
  const asked = new URLSearchParams({ ...(words && { q: words }), ...(filter && { filter }) }).toString();
  return readPages(`${gatesPath(own)}${asked && `?${asked}`}`, ['neighborhoods']);
}

/** `onOpen(id, adding)` opens one, on the boxes of a new entrance with `adding`. A search also finds the homes that are in none yet.
 *  The lists are read again when `version` goes up. `own` is a technician's: the neighborhoods on their route now. */
export default function HoodList({ missing = false, own = false, words, version, onOpen }) {
  const list = useOfficeList(useCallback(() => readHoods({ words, filter: missing && 'missing_codes', own }), [words, missing, own]), version);
  const unplaced = useHomesToPlace(words, version, Boolean(words) && !missing && !own);
  const hoods = list.data?.neighborhoods || [];
  const tapped = ({ id, name }) => (missing ? { action: <Button aria-label={`Add to ${name}`} onClick={() => onOpen(id, true)}>Add</Button> }
    : { onOpen: () => onOpen(id) });
  // The office's whole list has nothing to say when it is empty.
  const nothing = own ? 'No neighborhood on your route now.' : missing && 'No neighborhood is missing a code.';
  return (
    <>
      <ListState lists={[list, unplaced]} any={hoods.length + unplaced.homes.length > 0} none={words ? 'Nothing matches.' : nothing} />
      {hoods.length > 0 && (
        <RowCard title={missing ? 'No code' : 'Neighborhoods'} className="mb-5">
          {hoods.map((hood) => <OpenRow key={hood.id} name={hood.name} note={own ? hood.county && `${hood.county} County` : homesOf(hood)} {...tapped(hood)} />)}
        </RowCard>
      )}
      <HomesToPlace homes={unplaced.homes} onChanged={() => Promise.all([list.read(), unplaced.read()])} />
    </>
  );
}
