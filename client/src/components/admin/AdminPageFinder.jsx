// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { Pin, Sparkles, X } from 'lucide-react';
import { Button, Dialog, DialogHeader, DialogTitle, SearchInput, UiSurface } from '../ui';
import { getStaffDeviceDataEpoch } from '../../lib/adminAuth';
import useAdminNavigation from '../../hooks/useAdminNavigation';
import { searchAdminWorkspacePages } from '../../config/adminNavigation';
import { WorkspaceLink } from './AdminWorkspaceNavigation';
import AdminCustomerFinder from './AdminCustomerFinder';

function SearchScopes({ scopes, active, onChange }) {
  if (scopes.length < 2) return null;
  return <div role="group" aria-label="Search in" className="u-scroll-strip mt-2 flex gap-1 rounded-xl bg-zinc-100 p-1">
    {scopes.map(({ id, label }) => (
      <button key={id} type="button" aria-pressed={id === active} onClick={() => onChange(id)}
        className={`min-h-11 min-w-11 grow shrink-0 whitespace-nowrap cursor-pointer appearance-none border-0 rounded-lg px-2 text-14 font-medium u-focus-ring ${id === active ? 'bg-[var(--waves-ice)] text-[var(--waves-ocean)] shadow-sm' : 'bg-transparent text-ink-secondary hover:bg-white'}`}>
        {label}
      </button>
    ))}
  </div>;
}

function searchScopes(groups) {
  const ids = new Set(groups.flatMap((group) => group.items.map((item) => item.id)));
  const scopes = [{ id: 'customers', label: ids.has('customers') ? 'People & pages' : 'Pages' }];
  if (ids.has('schedule')) scopes.push({ id: 'services', label: 'Visits' });
  if (ids.has('pipeline')) scopes.push({ id: 'estimates', label: 'Quotes' });
  return { scopes, canSearchCustomers: ids.has('customers') };
}

export default function AdminPageFinder(props) {
  const { accountId, role } = useAdminNavigation();
  const owner = JSON.stringify([accountId, role, getStaffDeviceDataEpoch()]);
  return <Finder key={owner} {...props} />;
}

function handleSearchKey(event, pages, links) {
  if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    links()[0]?.focus();
  }
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const page = pages?.querySelector('a');
  if (page) page.click();
  else event.currentTarget.blur();
}

function Finder({ onClose, onAsk, onNavigate }) {
  // Only the latest successful query per category, discarded when Search closes.
  const [recent] = useState(() => new Map());
  const { groups, pinnedItems, togglePin } = useAdminNavigation();
  const [query, setQuery] = useState('');
  const inputRef = useRef(null);
  const resultsRef = useRef(null);
  const pagesRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  const [selected, setSelected] = useState('customers');
  const { scopes, canSearchCustomers } = searchScopes(groups);
  const scope = scopes.some(({ id }) => id === selected) ? selected : 'customers';
  const showPages = scope === 'customers';
  const searchDescription = showPages
    ? (canSearchCustomers ? 'Name, address, phone or page' : 'Search pages or old names…')
    : 'Name, address or phone';
  const results = showPages ? searchAdminWorkspacePages(groups, query) : [];
  if (!query.trim()) results.sort((a, b) => Number(pinnedItems.some((item) => item.id === b.id)) - Number(pinnedItems.some((item) => item.id === a.id)));
  const links = () => Array.from(resultsRef.current?.querySelectorAll('a') || []);
  const finishNavigate = () => { onClose(); onNavigate?.(); };
  return <UiSurface density="comfortable">
    <Dialog open onClose={onClose} layer={9999} className="h-full sm:max-h-[680px]"
      style={{ top: 'var(--vv-offset-top, 0px)', bottom: 'auto', height: 'calc(var(--admin-vh, 100%) - var(--vv-offset-top, 0px))' }}>
      <DialogHeader className="max-md:!py-2">
        <div className="mb-2 flex items-center gap-2">
          <DialogTitle>Search Waves</DialogTitle>
          <Button variant="primary" onClick={onAsk} className="min-h-11 shrink-0 max-md:flex-1 max-md:!px-2 md:ml-auto"><Sparkles size={18} aria-hidden />Ask Waves</Button>
          <Button variant="ghost" onClick={onClose} aria-label="Close page search" className="min-h-11 min-w-11 !px-3"><X size={18} aria-hidden /></Button>
        </div>
        <SearchInput ref={inputRef} aria-label="Search pages"
          aria-description={searchDescription}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            if (resultsRef.current) resultsRef.current.scrollTop = 0;
          }} onKeyDown={(event) => handleSearchKey(event, pagesRef.current, links)} />
        <SearchScopes scopes={scopes} active={scope} onChange={(id) => {
          setSelected(id);
          if (resultsRef.current) resultsRef.current.scrollTop = 0;
          if (query.trim().length < 2) inputRef.current?.focus();
          else inputRef.current?.blur();
        }} />
      </DialogHeader>
      <div ref={resultsRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2" onKeyDown={(event) => {
        const index = links().indexOf(event.target);
        if (index < 0 || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const targets = links();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? targets.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + targets.length) % targets.length;
        targets[next]?.focus();
      }}>
        <ul ref={pagesRef} aria-label="Pages" className="m-0 list-none p-0">
          {results.map((item) => {
            const pinned = pinnedItems.some((pin) => pin.id === item.id);
            const Icon = item.icon;
            return <li key={item.id} className="flex items-center gap-1">
              <WorkspaceLink item={item} source="palette" className="!py-2" onNavigate={finishNavigate}>
                <Icon size={18} className="shrink-0" aria-hidden />
                <span className="min-w-0 flex-1"><span className="block text-14 font-medium">{item.label}</span><span className="block text-14 font-normal text-zinc-500">{item.groupLabel}</span></span>
              </WorkspaceLink>
              <Button variant="ghost" className="min-h-11 min-w-11 shrink-0 !px-3" aria-label={`${pinned ? 'Unpin' : 'Pin'} ${item.label}`} aria-pressed={pinned}
                disabled={!pinned && pinnedItems.length >= 3} onClick={() => togglePin(item.id)} title={!pinned && pinnedItems.length >= 3 ? 'Unpin a page to add another' : undefined}>
                <Pin size={18} aria-hidden fill={pinned ? 'currentColor' : 'none'} />
              </Button>
            </li>;
          })}
        </ul>
        {(!showPages || canSearchCustomers) && <AdminCustomerFinder key={JSON.stringify([scope, query.trim()])}
          recent={recent} scope={scope} query={query.trim()} onSelect={finishNavigate} />}
        {showPages && results.length === 0 && <p role="status" className="px-2 text-14 text-zinc-500 peer-has-[ul]:hidden">No pages match.</p>}
      </div>
      <div className="shrink-0 border-t border-zinc-200 px-4 py-2 text-center">
        <span role="status" className="text-14 text-zinc-500">{showPages ? `${pinnedItems.length} of 3 pinned` : scope === 'services' ? 'Today and later' : 'Excludes archived quotes'}</span>
      </div>
    </Dialog>
  </UiSurface>;
}
