// admin-ui-standard: v1
// A visit's equipment, the same in the Brief and in an SOP. A piece with steps opens them with a tap (server/config/equipment-steps.js).
import { useState } from 'react';
import ProductPhoto from '../ProductPhoto';
import SheetRows, { InfoSheet, OpenRow, RowCard } from '../protocols/SheetRows';
import { Section, gearPicture } from './SlideParts';
import { Slide } from './SlideRow';

function StepsSheet({ item, layer, onClose }) {
  return (
    <InfoSheet title={item.name} layer={layer} onClose={onClose}>
      {item.steps.map(({ title, rows, lines, ordered }) => (rows
        ? <RowCard key={title} title={title}>{rows.map(([name, value]) => <OpenRow key={name} name={name} value={value} />)}</RowCard>
        : <SheetRows key={title} title={title} lines={lines} ordered={ordered} />))}
    </InfoSheet>
  );
}

/** For a card that lists its own equipment: what a row's tap opens, or nothing without steps, and the page once it is open. */
export function useEquipmentSteps(steps = {}, layer) {
  const [open, setOpen] = useState(null);
  const opens = (key, name) => steps[key] && (() => setOpen({ name, steps: steps[key] }));
  return [opens, open && <StepsSheet item={open} layer={layer} onClose={() => setOpen(null)} />];
}

// A tap on a piece with steps opens them, so only one without steps enlarges its picture.
const pictureOf = (item) => (item.photo && !item.steps ? <ProductPhoto url={item.photo} size={96} enlarge={item.name} /> : gearPicture(item));

export default function EquipmentSection({ gear, layer }) {
  const [open, setOpen] = useState(null);
  if (!gear?.length) return null;
  return (
    <>
      <Section title="Equipment">
        {gear.map((item) => <Slide key={item.key} picture={pictureOf(item)} name={item.name} note={item.note || item.flow} onOpen={item.steps && (() => setOpen(item))} />)}
      </Section>
      {open && <StepsSheet item={open} layer={layer} onClose={() => setOpen(null)} />}
    </>
  );
}
