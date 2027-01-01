// admin-ui-standard: v1
import AdminLink from '../../admin/AdminLink';
import HomeNoteSection from '../../../pages/tech/HomeNoteSection';
import { formatPhone } from '../../../lib/formatPhone';
import { buttonStyles } from '../../ui';
import { CardSetupButton } from '../AppointmentDialogs';
import { canSendCardRequest, describeCardRequestState } from '../cardLinkStatus';
import { EditSection } from './EditSection';

const TEXT_LINK = 'inline-flex min-h-[44px] items-center text-14 text-[color:var(--waves-ocean)] no-underline u-focus-ring';
const BLOCK = 'border-t border-hairline border-zinc-200 pt-4';
const HEADING = 'm-0 text-14 font-medium text-ink-primary';

function historyDate(value, time) {
  if (!value) return '';
  const [year, month, day] = String(value).split('T')[0].split('-').map(Number);
  const dateText = new Date(Date.UTC(year, month - 1, day, 12)).toLocaleDateString('en-US', {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
  });
  const clock = String(time || '').match(/^(\d{1,2}):(\d{2})/);
  if (!clock) return dateText;
  const hour = parseInt(clock[1], 10);
  return `${dateText}, ${hour % 12 || 12}:${clock[2]} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function Contact({ phone, email, profileHref }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col items-start">
        {phone && <a href={`tel:${phone}`} className={TEXT_LINK}>{formatPhone(phone)}</a>}
        {email && <a href={`mailto:${email}`} className={`${TEXT_LINK} break-all`}>{email}</a>}
      </div>
      {profileHref && (
        <AdminLink href={profileHref} aria-label="Customer details" className={buttonStyles({ density: 'comfortable', className: 'shrink-0' })}>
          Details
        </AdminLink>
      )}
    </div>
  );
}

function CardLinkState({ cardLink, customer }) {
  const state = cardLink.notice || describeCardRequestState(cardLink.info);
  const canSend = !cardLink.notice && canSendCardRequest(cardLink.info);
  return <>
    {state && <p className={`m-0 mt-1 text-14 ${state.tone === 'bad' ? 'text-alert-fg' : 'text-ink-secondary'}`}>{state.text}</p>}
    {canSend && <CardSetupButton key={cardLink.key} customer={customer} busy={cardLink.sending} onSend={cardLink.onSend} />}
  </>;
}

function Cards({ cards, profileHref, confirmLeave, children }) {
  return (
    <div className="border-t border-hairline border-zinc-200 pt-2">
      <div className="flex min-h-[44px] items-center justify-between gap-3">
        <h3 className={HEADING}>Cards</h3>
        {/* The customer enters a card through the Auto Pay link, which lives in Documents. */}
        {profileHref && <AdminLink href={`${profileHref}&tab=contracts`} confirmLeave={confirmLeave} className={`${TEXT_LINK} font-medium`}>Add card</AdminLink>}
      </div>
      {cards.slice(0, 2).map((card, i) => (
        <p key={card.id || i} className="m-0 mb-1 text-14 text-ink-primary">
          {card.method_type === 'ach' ? 'Bank account' : 'Card'} ending in {card.last_four || '----'}
        </p>
      ))}
      {children}
    </div>
  );
}

function History({ rows, visitId, statusLabel }) {
  return (
    <div className={BLOCK}>
      <h3 className={HEADING}>History</h3>
      <ul className="m-0 mt-3 list-none space-y-3 p-0">
        {rows.map((row) => {
          const current = row.id === visitId;
          return (
            <li key={row.id} aria-current={current || undefined} className={`text-14 text-ink-primary ${current ? 'font-semibold' : ''}`}>
              <div>{row.service_type || row.serviceType || 'Service'}</div>
              <div className={current ? '' : 'text-ink-secondary'}>
                {[historyDate(row.scheduled_date, row.window_start), row.status && statusLabel(row.status)].filter(Boolean).join(' · ')}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// `load`: 'loading', 'failed' or 'ready'. Cards and history come from that one read.
export function CustomerSection({ customerId, customer, name, phone, email, load, cards, cardLink, history, visitId, statusLabel, request, confirmLeave }) {
  const profileHref = customerId ? `/admin/customers?customerId=${encodeURIComponent(customerId)}` : '';
  return (
    <aside className="order-2 min-w-0 self-start md:sticky md:top-[88px] md:order-1">
      <EditSection title={name}>
        <Contact phone={phone} email={email} profileHref={profileHref} />
        {customerId && <HomeNoteSection request={request} path={`/admin/customers/${encodeURIComponent(customerId)}/home-note`} />}
        {customer.crmNotes && <p className="m-0 whitespace-pre-wrap break-words text-14 text-ink-secondary">{customer.crmNotes}</p>}
        {load === 'failed' && <p role="alert" className="m-0 text-14 text-alert-fg">Cards and history did not load. Reopen this appointment to try again.</p>}
        <Cards cards={cards} profileHref={profileHref} confirmLeave={confirmLeave}>
          <CardLinkState cardLink={cardLink} customer={customer} />
        </Cards>
        {load === 'loading' && !history.length && <p className={`m-0 text-14 text-ink-secondary ${BLOCK}`}>Loading history…</p>}
        {history.length > 0 && <History rows={history} visitId={visitId} statusLabel={statusLabel} />}
      </EditSection>
    </aside>
  );
}
