// admin-ui-standard: v1
// Homes the directory could not place. A person picks the neighborhood (owner 2026-10-26); nothing links them by itself.
import { useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button } from '../../../components/ui';
import useOneAtATime from '../../../hooks/useOneAtATime';
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import HoodSearch from './HoodSearch';
import { reason } from './gateWords';

const askHomes = () => adminFetch('/admin/neighborhood-access/unplaced');
const askNone = async () => ({ homes: [] });
// The county's own community has no id yet: the server finds it under any spelling, or adds it.
const placeHome = (propertyId, { id, name, county }) => adminFetch(`/admin/neighborhood-access/properties/${propertyId}/neighborhood`, {
  method: 'PUT', body: JSON.stringify(id ? { neighborhoodId: id } : { create: { name, county } }),
});

const says = ({ customerName, address, zip, countyLot }) => [customerName, address, zip, countyLot?.community, countyLot?.county].join(' ').toLowerCase();

/** The homes to place that `words` name, as a list of the page (useOfficeList). They are read only when `wanted`. */
export function useHomesToPlace(words, version, wanted = true) {
  const list = useOfficeList(wanted ? askHomes : askNone, version);
  return { ...list, homes: (list.data?.homes || []).filter((home) => says(home).includes(words.toLowerCase())) };
}

// One of two reasons puts a home here: the county has its lot under another ZIP, or its customer saved a gate code.
const whyOf = ({ zip, countyLot }) => (countyLot ? `ZIP ${countyLot.zip} at the county, ${zip || 'none'} here` : 'Its gate code shows only for this customer');

function PlaceHome({ home: { propertyId, customerName, address, countyLot }, onDone, onClose }) {
  const [hood, setHood] = useState(countyLot?.community ? { name: countyLot.community, county: countyLot.county } : null);
  const [state, setState] = useState({}); // { busy, failed }
  const once = useOneAtATime();
  const pick = (picked) => { setState({}); setHood(picked); };
  const place = () => once(async () => {
    setState({ busy: true });
    try {
      await placeHome(propertyId, hood);
      await onDone();
    } catch (error) {
      setState({ failed: `Not placed. ${reason(error)}` });
    }
  });
  return (
    <InfoSheet title={customerName || 'Customer'} note={address} onClose={onClose}>
      <fieldset disabled={Boolean(state.busy)} className="m-0 min-w-0 space-y-5 border-0 p-0">
        {hood && (
          <div className="space-y-3">
            <RowCard><OpenRow name={hood.name} note={hood.county && `${hood.county} County`} /></RowCard>
            <p className="m-0">Its gate codes will show at this home.</p>
            {state.failed && <ActionFeedback error>{state.failed}</ActionFeedback>}
            <Button className="w-full" loading={Boolean(state.busy)} onClick={place}>Place</Button>
          </div>
        )}
        <section aria-label="Neighborhood" className="space-y-3">
          <h3 className="m-0 text-18 font-medium text-zinc-900">{hood ? 'Another neighborhood' : 'Neighborhood'}</h3>
          <HoodSearch key={hood?.id} label="Neighborhood" onPick={pick} />
        </section>
      </fieldset>
    </InfoSheet>
  );
}

/** `onChanged` reads the lists again after a home was placed. */
export default function HomesToPlace({ homes, onChanged }) {
  const [open, setOpen] = useState(null);
  // The answer for a home that was closed early leaves the one that is open now alone.
  const placed = async () => { await onChanged(); setOpen((now) => (now === open ? null : now)); };
  return (
    <>
      {homes.length > 0 && (
        <RowCard title="Homes to place" className="mb-5 break-inside-avoid">
          {homes.map((home) => (
            <OpenRow key={home.propertyId} name={home.customerName || 'Customer'} to={`/admin/customers?customerId=${home.customerId}`}
              note={<>{home.address}<span className="block">{whyOf(home)}</span></>}
              action={<Button aria-label={`Place ${home.address || home.customerName}`} onClick={() => setOpen(home)}>Place</Button>} />
          ))}
        </RowCard>
      )}
      {open && <PlaceHome key={open.propertyId} home={open} onDone={placed} onClose={() => setOpen(null)} />}
    </>
  );
}
