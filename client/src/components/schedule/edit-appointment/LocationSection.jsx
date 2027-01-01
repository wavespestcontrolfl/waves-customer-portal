// admin-ui-standard: v1
import { Field, Select } from '../../ui';
import { VisitAddressAsk } from '../AddressAskBox';
import { EditSection } from './EditSection';

const optionText = (home) => [home.label, home.address_line1, home.address_line2, home.city, home.state, home.zip].filter(Boolean).join(', ');

function ServiceAddress({ street, city, state, known }) {
  // The state alone is only a default, never an address.
  if (!street && !city) return known ? <p className="m-0 text-14 text-ink-secondary">No address</p> : null;
  // The schedule sends the visit's address as one line, with the city and state already in it.
  const inStreet = Boolean(city) && street.toLowerCase().includes(`, ${city.toLowerCase()}`);
  return (
    <div className="break-words text-16 font-medium text-ink-primary">
      {street && <div>{street}</div>}
      {!inStreet && <div>{[city, state].filter(Boolean).join(', ')}</div>}
    </div>
  );
}

function AddressPicker({ homes, selectedId, onSelect, disabled, hasSeries }) {
  return (
    <div>
      <Field id="appointment-property" label="Service address">
        <Select value={selectedId} onChange={(event) => onSelect(event.target.value)} disabled={disabled}>
          <option value="">Keep current address</option>
          {homes.map((home) => <option key={home.id} value={home.id}>{optionText(home)}</option>)}
        </Select>
      </Field>
      {selectedId && (
        <p className="m-0 mt-2 text-14 text-ink-secondary">
          {hasSeries
            ? 'Saving changes the address of this appointment and all upcoming appointments in this plan, including ones created later.'
            : 'Saving changes this appointment’s address.'}
          {' Services grouped at the same stop stay together.'}
        </p>
      )}
    </div>
  );
}

// `homesLoad`: 'loading', 'error' or 'ready'. `ask` is passed to the "check this address" box as it is.
export function LocationSection({ address, homes, homesLoad, selectedId, onSelect, disabled, hasSeries, ask }) {
  return (
    <EditSection section="location" title="Location" className="order-2">
      <VisitAddressAsk {...ask} homes={homes} onUseHome={onSelect} />
      <ServiceAddress {...address} />
      {homesLoad === 'ready' && homes.length > 0 && (
        <AddressPicker homes={homes} selectedId={selectedId} onSelect={onSelect} disabled={disabled} hasSeries={hasSeries} />
      )}
      {homesLoad === 'loading' && <p className="m-0 text-14 text-ink-secondary">Loading addresses…</p>}
      {homesLoad === 'error' && <p role="alert" className="m-0 text-14 text-alert-fg">Saved addresses did not load. Reopen this appointment to try again.</p>}
    </EditSection>
  );
}
