// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import { WavesFace } from '../WavesIcons';
import AskBarTools from '../admin/AskBarTools';
import DictationButton from '../tech/DictationButton';
import { Button, Card, Input, SearchInput, Switch, Tab, TabList, Tabs, cn } from '../ui';
import { lawnSizeText } from '../../lib/savedPropertyFacts';
import { SERVICE_GROUPS } from '../../lib/estimateServiceCatalog';
import { searchServices } from '../../lib/estimateSpeech';

export const RULES = 'divide-y divide-solid divide-x-0 divide-[var(--border-default)] overflow-hidden';
const PICK = 'block min-h-14 w-full px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring';
const REMOVE_WIDTH = 112;

export const Figure = ({ children }) => <span className="u-nums shrink-0 text-18 font-medium text-ink-primary">{children}</span>;

export function PickRow({ name, facts, onPick }) {
  return (
    <button type="button" className={PICK} onClick={onPick}>
      <span className="block text-16 font-medium text-ink-primary">{name}</span>
      {facts && <span className="mt-1 block text-14 text-ink-secondary">{facts}</span>}
    </button>
  );
}

const SPOKEN = { channel: 'search' };

// The Schedule search box, with its microphone inside. `children` is the list under it: always there
// with `listed`, otherwise only while the box is in use.
export function TalkBox({ label, value, onChange, onSay, onEnter, title, startOpen = false, listed = false, children }) {
  const [focused, setFocused] = useState(false);
  const [talking, setTalking] = useState(false);
  const input = useRef(null);
  // "Say it again" opens the box with its list.
  useEffect(() => { if (startOpen) input.current?.focus(); }, [startOpen]);
  const close = () => { setFocused(false); input.current?.blur(); };
  return (
    <div onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
      <div className={cn('ask-bar !mb-0', (focused || value) && 'ask-bar--active')}>
        <div className="ask-bar__line">
          <SearchInput
            ref={input}
            className="ask-bar__search"
            data-own-mic="true"
            aria-label={label}
            value={value}
            onFocus={() => setFocused(true)}
            onChange={(event) => { setFocused(true); onChange(event.target.value); }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') close();
              if (event.key === 'Enter' && value.trim()) { event.preventDefault(); onEnter(value.trim()); close(); }
            }}
          />
          {value && (
            <button type="button" aria-label="Clear search" className="ask-bar__quiet ask-bar__clear u-focus-ring" onClick={() => { onChange(''); input.current?.focus(); }}>
              <X size={18} aria-hidden />
            </button>
          )}
          <AskBarTools shown>
            <DictationButton size={38} title={title} dictationContext={SPOKEN} onActiveChange={setTalking} onAppend={(text) => { onSay(text); close(); }} />
          </AskBarTools>
        </div>
      </div>
      {/* A press keeps the box focused, so a tap on a row lands before the list closes. */}
      {(listed || focused || value) && !talking && <div className="mt-3" onMouseDown={(event) => event.preventDefault()}>{children(close)}</div>}
    </div>
  );
}

// The "About this home" note bar, without photos.
export function NoteBox({ labelledBy, value, maxLength, title, onChange, onSay }) {
  const input = useRef(null);
  useAutoGrowTextarea(input, value, 320);
  return (
    <div className={cn('ask-bar !mb-0', value && 'ask-bar--active')}>
      <div className="ask-bar__line">
        <WavesFace className="ask-bar__face" />
        <textarea ref={input} data-own-mic="true" className="ask-bar__input" rows={1} aria-labelledby={labelledBy} maxLength={maxLength} placeholder="Add a note" value={value} onChange={(event) => onChange(event.target.value)} />
        <AskBarTools shown><DictationButton size={38} title={title} onAppend={onSay} /></AskBarTools>
      </div>
    </div>
  );
}

const discountSize = (row) => (row.discount_type === 'percentage' ? `${Number(row.amount)}% off` : `$${Number(row.amount)} off`);

const inOrder = (rows) => [...rows].sort((a, b) => a.name.localeCompare(b.name));

function ServiceTicks({ rows, onList, onService }) {
  return (
    <div className={RULES}>
      {rows.map(({ key, name }) => (
        <label key={key} className="flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-3 text-16 font-medium text-ink-primary hover:bg-[var(--surface-hover)]">
          <span className="min-w-0 flex-1">{name}</span>
          <Switch aria-label={name} checked={onList.has(key)} onChange={() => onService(key)} />
        </label>
      ))}
    </div>
  );
}

// Every service we offer, A to Z inside its group; the groups are a row to swipe. Typing searches all of them, and the
// discounts. What is on the estimate is switched on, and a tap takes it off.
export function ServiceList({ text, services, onList, discounts, onService, onDiscount }) {
  const [group, setGroup] = useState('Pest');
  if (!text.trim()) {
    const rows = inOrder(services.filter((service) => service.group === group).map((service) => ({ key: service.key, name: service.short || service.label })));
    return (
      <Tabs value={group} onValueChange={setGroup} variant="section">
        <TabList scrollable aria-label="Kinds of service">{SERVICE_GROUPS.map((name) => <Tab key={name} value={name}>{name}</Tab>)}</TabList>
        <Card className="overflow-hidden"><ServiceTicks rows={rows} onList={onList} onService={onService} /></Card>
      </Tabs>
    );
  }
  const found = searchServices(text, services);
  const deals = searchServices(text, discounts.map((row) => ({ label: row.name, row })));
  if (!found.length && !deals.length) return <Card><p className="m-0 px-4 py-3 text-16 text-ink-secondary">No service with that name</p></Card>;
  return (
    <Card className={RULES}>
      {found.length > 0 && <ServiceTicks rows={found.map((service) => ({ key: service.key, name: service.label }))} onList={onList} onService={onService} />}
      {deals.map(({ row }) => <DiscountPick key={row.discount_key} row={row} onDiscount={onDiscount} />)}
    </Card>
  );
}

// A customer or lead in the search: name and phone on one line, the address on the next.
export function PersonPick({ name, phone, facts, onPick }) {
  return (
    <button type="button" className="block min-h-12 w-full px-4 py-1.5 text-left hover:bg-[var(--surface-hover)] u-focus-ring" onClick={onPick}>
      <span className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-16 font-medium text-ink-primary">{name}</span>
        {phone && <span className="u-nums shrink-0 whitespace-nowrap text-14 text-ink-secondary">{phone}</span>}
      </span>
      {facts && <span className="block truncate text-14 text-ink-secondary">{facts}</span>}
    </button>
  );
}

export const DiscountPick = ({ row, onDiscount }) => <PickRow name={row.name} facts={discountSize(row)} onPick={() => onDiscount(row.discount_key)} />;

// Swipe left to show Remove, then tap it. The swipe is only a shortcut: `children` must be a row that opens with a
// tap or Enter (PricingRow) and holds its own Remove button, which is how a keyboard or a screen reader removes it.
export function SwipeRow({ name, onRemove, children }) {
  const start = useRef(null);
  const moved = useRef(false);
  const [shift, setShift] = useState(0);
  const end = () => {
    if (!start.current) return;
    start.current = null;
    setShift((now) => (now < -REMOVE_WIDTH / 2 ? -REMOVE_WIDTH : 0));
  };
  return (
    <div className="relative overflow-hidden">
      {shift < 0 && (
        <button type="button" aria-label={`Remove ${name}`} onClick={onRemove} style={{ width: REMOVE_WIDTH }}
          className="absolute inset-y-0 right-0 border-0 bg-[var(--waves-gold)] text-16 font-medium text-[var(--waves-gold-ink)] u-focus-ring">
          Remove
        </button>
      )}
      <div
        className="relative bg-[var(--surface-primary)]"
        style={{ transform: shift ? `translateX(${shift}px)` : undefined, touchAction: 'pan-y' }}
        onPointerDown={(event) => { start.current = { x: event.clientX, from: shift }; moved.current = false; }}
        onPointerMove={(event) => {
          if (!start.current || (event.pointerType === 'mouse' && !event.buttons)) return;
          const by = event.clientX - start.current.x;
          if (Math.abs(by) > 8) moved.current = true;
          if (moved.current) setShift(Math.max(-REMOVE_WIDTH, Math.min(0, start.current.from + by)));
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={end}
        // A swipe is not a tap on the row; a tap on a swiped row closes it.
        onClickCapture={(event) => { if (moved.current || shift) { event.stopPropagation(); event.preventDefault(); if (!moved.current) setShift(0); moved.current = false; } }}
      >
        {children}
      </div>
    </div>
  );
}

// One question with its answers. Prices and Send wait while one is open.
export function Ask({ title, question, answers = [], children }) {
  return (
    <div className="p-4" role="group" aria-label={question}>
      {title && <div className="mb-1 text-16 font-medium text-ink-primary">{title}</div>}
      <div className={title ? 'text-16 text-ink-primary' : 'text-16 font-medium text-ink-primary'}>{question}</div>
      {children}
      {answers.length > 0 && (
        <div className={`mt-3 grid gap-2 ${answers.length === 1 ? 'grid-cols-1' : answers.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {answers.map(({ label, onPick, exit }) => <Button key={label} variant={exit ? 'ghost' : 'primary'} className="min-h-[48px]" onClick={onPick}>{label}</Button>)}
        </div>
      )}
    </div>
  );
}

// The whole lawn, beside a question about part of it.
export const LawnSize = ({ sqFt, source }) => (sqFt > 0 ? <div className="mt-1 text-14 text-ink-secondary">Lawn: {lawnSizeText(sqFt, source)}</div> : null);

export function NumberAnswer({ label, start = '', zero = false, onSave }) {
  const [value, setValue] = useState(String(start || ''));
  const number = Number(value.replace(/,/g, ''));
  const good = value.trim() !== '' && Number.isInteger(number) && number >= (zero ? 0 : 1);
  return (
    <form className="mt-3 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (good) onSave(String(number)); }}>
      <Input aria-label={label} inputMode="numeric" className="min-h-[48px] flex-1" value={value} onChange={(event) => setValue(event.target.value)} />
      <Button type="submit" variant="primary" className="min-h-[48px]" disabled={!good}>Save</Button>
    </form>
  );
}
