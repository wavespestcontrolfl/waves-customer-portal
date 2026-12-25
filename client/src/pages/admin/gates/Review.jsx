// admin-ui-standard: v1
// What waits for the office on Gates (owner 2026-12-24): codes from messages, neighborhoods that may be on file twice, codes to
// confirm, homes to place.
import { useCallback, useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { Button } from '../../../components/ui';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import EntranceRow from './EntranceRow';
import HomesToPlace, { useHomesToPlace } from './HomesToPlace';
import { readHoods } from './HoodList';
import ListState from './ListState';
import { MergeCheck } from './MergeParts';
import MessageCodes, { useMessageCodes } from './MessageCodes';
import { homesOf, whyConfirm } from './gateWords';

const askTwice = () => adminFetch('/admin/neighborhood-access/merge-suggestions');

function SamePlace({ pair: { source, target }, onDone, onClose }) {
  return (
    <InfoSheet title="Same place?" onClose={onClose}>
      <RowCard>{[source, target].map((hood) => <OpenRow key={hood.id} name={hood.name} note={homesOf(hood)} />)}</RowCard>
      <MergeCheck source={source} target={target} onMerged={onDone} onDifferent={onDone} />
    </InfoSheet>
  );
}

/** `linkTo(id)` is the address of one neighborhood's pop-up. The lists are read again when `version` goes up. */
export default function Review({ words, version, linkTo }) {
  const [pair, setPair] = useState(null);
  const twice = useOfficeList(askTwice, version);
  const unsure = useOfficeList(useCallback(() => readHoods({ words, filter: 'needs_confirm' }), [words]), version);
  const unplaced = useHomesToPlace(words, version);
  const messages = useMessageCodes(words, version);
  const lists = [twice, unsure, unplaced, messages];
  const read = () => Promise.all(lists.map((list) => list.read()));
  // The answer to a pair that was closed early leaves the one that is open now alone.
  const settled = async () => { await read(); setPair((now) => (now === pair ? null : now)); };
  const named = ({ source, target }) => `${source.name} ${target.name}`.toLowerCase().includes(words.toLowerCase());
  const pairs = (twice.data?.suggestions || []).filter(named);
  const waiting = (unsure.data?.neighborhoods || []).flatMap((hood) => hood.entries.filter(whyConfirm).map((entry) => ({ hood, entry })));
  return (
    <>
      <ListState lists={lists} any={pairs.length + waiting.length + unplaced.homes.length + messages.codes.length > 0}
        none={words ? 'Nothing matches.' : 'Nothing to review.'} />
      <div className="lg:columns-2 lg:gap-6">
        <MessageCodes list={messages} onChanged={read} />
        {pairs.length > 0 && (
          <RowCard title="Possible duplicates" className="mb-5 break-inside-avoid">
            {pairs.map((each) => (
              <OpenRow key={`${each.source.id} ${each.target.id}`} name={each.source.name} note={each.target.name}
                action={<Button aria-label={`Review ${each.source.name} and ${each.target.name}`} onClick={() => setPair(each)}>Review</Button>} />
            ))}
          </RowCard>
        )}
        {waiting.length > 0 && (
          <RowCard title="Codes to confirm" className="mb-5 break-inside-avoid">
            {waiting.map(({ hood, entry }) => <EntranceRow key={entry.id} entry={entry} hood={hood} to={linkTo(hood.id)} onChanged={read} />)}
          </RowCard>
        )}
        <HomesToPlace homes={unplaced.homes} onChanged={read} />
      </div>
      {pair && <SamePlace pair={pair} onDone={settled} onClose={() => setPair(null)} />}
    </>
  );
}
