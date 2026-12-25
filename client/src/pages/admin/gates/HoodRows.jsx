// admin-ui-standard: v1
// Neighborhoods as one card of rows, each opening its pop-up (owner 2026-12-24). With `onAdd` a row offers its first entrance instead.
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { Button } from '../../../components/ui';
import { homesOf } from './gateWords';

export default function HoodRows({ title, hoods, onOpen, onAdd }) {
  if (!hoods.length) return null;
  const tapped = ({ id, name }) => (onAdd ? { action: <Button aria-label={`Add to ${name}`} onClick={() => onAdd(id)}>Add</Button> } : { onOpen: () => onOpen(id) });
  return (
    <RowCard title={title}>
      {hoods.map((hood) => <OpenRow key={hood.id} name={hood.name} note={homesOf(hood)} {...tapped(hood)} />)}
    </RowCard>
  );
}
