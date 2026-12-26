// admin-ui-standard: v1
// New asks which neighborhood the entrance is in; that one's pop-up then opens on its boxes.
import { InfoSheet } from '../../../components/protocols/SheetRows';
import HoodSearch from './HoodSearch';

export default function NewEntrance({ onPick, onClose }) {
  return (
    <InfoSheet title="New entrance" onClose={onClose}>
      <section aria-label="Neighborhood" className="space-y-3">
        <h3 className="m-0 text-18 font-medium text-zinc-900">Neighborhood</h3>
        <HoodSearch label="Neighborhood" onPick={onPick} />
      </section>
    </InfoSheet>
  );
}
