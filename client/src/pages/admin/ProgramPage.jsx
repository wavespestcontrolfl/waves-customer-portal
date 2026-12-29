// admin-ui-standard: v1
// The Program tab of Schedule (owner 2026-12-29): what goes down, by service and month, to look up while someone asks. The same for the
// office and a technician. The products, amounts and limits come from server/services/program-by-month.js.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import KeptRoom from '../../components/KeptRoom';
import ProductPhoto from '../../components/ProductPhoto';
import SheetRows, { InfoSheet, OpenRow, RowCard } from '../../components/protocols/SheetRows';
import { ActionFeedback, Card, CardBody, Tab, TabList, Tabs, UiSurface } from '../../components/ui';
import useKeptRead from '../../hooks/useKeptRead';
import { adminFetch } from '../../lib/adminFetch';
import { useLargePhoto } from '../../lib/productPhotos';
import { staffProductName } from '../../lib/staff-product-name';
import { etDateString } from '../../lib/timezone';

const SERVICES = [{ key: 'lawn', label: 'Lawn' }, { key: 'trees', label: 'Trees' }, { key: 'pest', label: 'Pest' }, { key: 'mosquito', label: 'Mosquito' }];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const readProgram = () => adminFetch('/admin/protocols/by-month').then((res) => {
  if (!res.ok) throw Object.assign(new Error(), { status: res.status });
  return res.json();
});

const LargePicture = ({ url }) => <Card><CardBody className="flex justify-center"><ProductPhoto url={useLargePhoto(url)} size={220} /></CardBody></Card>;

// The amount with what it is per, which the list says once in its heading, then any other way it is measured.
function amountLines({ value, amount = [], per }) {
  if (per && /^\d[^%]*$/.test(value)) return [`${value} ${per}`, ...amount];
  return amount.length ? amount : [value];
}

function Product({ row, picture, onClose }) {
  return (
    <InfoSheet title={staffProductName(row.name).both} note={row.note} onClose={onClose}>
      {picture && <LargePicture url={picture} />}
      <SheetRows title="When" lines={[row.when]} />
      <SheetRows title="Amount" lines={amountLines(row)} />
      <SheetRows title="How" lines={row.how || []} />
      <SheetRows title="Do not use" lines={row.stop || []} />
      <SheetRows title="Limits" lines={row.limits || []} />
      <SheetRows title="Tell the customer" lines={row.tell || []} />
    </InfoSheet>
  );
}

function Visit({ visit, pictures, onOpen }) {
  return visit.sections.map(({ title, rows }) => (
    <RowCard key={title} title={title}>
      {rows.map((row) => (
        <OpenRow key={`${row.name} ${row.note}`} picture={<span className="block h-14 w-14 shrink-0"><ProductPhoto url={pictures[row.name]} size={56} /></span>}
          name={staffProductName(row.name).both} note={row.note} value={row.value} onOpen={() => onOpen({ ...row, per: title.match(/per .*/)?.[0] })} />
      ))}
    </RowCard>
  ));
}

// The month asked for, else today's, else the first kind of visit.
const pick = (visits, asked) => [asked, MONTHS[Number(etDateString().slice(5, 7)) - 1]].map((key) => visits.find((visit) => visit.key === key)).find(Boolean) || visits[0];

export default function ProgramPage({ renderHubHeader }) {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(null);
  const { value, error, reread } = useKeptRead('program:by-month', readProgram, { anyWidth: true });
  // Lawn is left out while its program is off (GATE_LAWN_V13).
  const services = value ? SERVICES.filter(({ key }) => value.services.some((service) => service.key === key)) : SERVICES;
  const view = (services.find(({ key }) => key === params.get('view')) || services[0]).key;
  const visits = value?.services.find(({ key }) => key === view)?.visits;
  const visit = visits && pick(visits, params.get('month'));
  const go = (name) => (key) => setParams((had) => {
    const next = new URLSearchParams(had);
    next.set(name, key);
    return next;
  }, { replace: true });
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({ secondarySections: services, secondaryActiveKey: view, onSecondaryChange: go('view'), secondaryAriaLabel: 'Service' })}
      <KeptRoom id={`program|${view}`} waiting={!visit}>
        <div className="mx-auto w-full min-w-0 max-w-[720px] space-y-5">
          {error && <ActionFeedback error onRetry={reread}>{value ? 'Program is not up to date.' : 'Could not load Program.'}</ActionFeedback>}
          {visit && <>
            <Tabs value={visit.key} onValueChange={go('month')} variant="section">
              <TabList scrollable aria-label={MONTHS.includes(visit.key) ? 'Month' : 'Visit'}>{visits.map(({ key }) => <Tab key={key} value={key}>{key}</Tab>)}</TabList>
            </Tabs>
            <Visit visit={visit} pictures={value.pictures} onOpen={setOpen} />
          </>}
        </div>
      </KeptRoom>
      {open && <Product row={open} picture={value?.pictures[open.name]} onClose={() => setOpen(null)} />}
    </UiSurface>
  );
}
