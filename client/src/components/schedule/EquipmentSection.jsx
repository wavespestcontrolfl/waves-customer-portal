// admin-ui-standard: v1
// A visit's equipment, the same in the Brief and in an SOP. A piece with steps opens them with a tap (server/config/equipment-steps.js).
import { useState } from 'react';
import ProductPhoto from '../ProductPhoto';
import SheetRows, { InfoSheet, OpenRow, RowCard } from '../protocols/SheetRows';
import { Section, gearPicture } from './SlideParts';
import { Slide } from './SlideRow';

/** How to run one piece of equipment, over the screen it was tapped on. */
export function StepsSheet({ item, layer, onClose }) {
  return (
    <InfoSheet title={item.name} note={item.flow} layer={layer} onClose={onClose}>
      {item.steps.map(({ title, rows, lines, ordered }) => (rows
        ? <RowCard key={title} title={title}>{rows.map(([name, value]) => <OpenRow key={name} name={name} value={value} />)}</RowCard>
        : <SheetRows key={title} title={title} lines={lines} ordered={ordered} />))}
    </InfoSheet>
  );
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
