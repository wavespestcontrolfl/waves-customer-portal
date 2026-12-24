// admin-ui-standard: v1
// "Prepay next year?" on the last visit of a prepaid year (owner 2026-12-23: no visit follows it to ask on).
// GET/POST /admin/schedule/:id/prepaid-year. The server decides which visit asks; every other visit shows nothing.
// A termite plan or bond asks about renewing instead (owner 2026-12-24); ask.plan names it.
// A tap goes to the office's bell: it texts and charges nobody. The same box for the office and a technician.
import { useEffect, useState } from 'react';
import { adminFetch } from '../../lib/adminFetch';
import { formatETDateOnly } from '../../lib/timezone';
import { Button } from '../ui';

const S = {
  box: { border: '1px solid var(--border-default)', borderRadius: 14, background: 'var(--surface-primary)', color: 'var(--text-primary)', padding: '12px 14px', marginTop: 12, fontSize: 14, lineHeight: 1.45 },
  title: { fontSize: 16, fontWeight: 600, margin: 0 },
  answers: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 10 },
  saved: { display: 'flex', alignItems: 'center', gap: 12 },
};
const LABEL = { yes: 'Yes', no: 'No', unsure: 'Unsure' };
const usd = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const dayLabel = (day) => formatETDateOnly(day, { month: 'short', day: 'numeric' });

const titleOf = (ask) => (ask.plan ? `Renew ${ask.plan.toLowerCase()}` : 'Prepay next year');

function whatHappensNext(ask) {
  if (ask.plan && ask.answer === 'yes' && !ask.price) return 'Office sets up the renewal.';
  if (ask.plan && ask.answer === 'no') return `Office closes it out. It ends ${dayLabel(ask.yearEnds)}.`;
  if (ask.answer === 'yes') return ask.price ? `Office sends the ${usd(ask.price)} invoice.` : 'Office sends the invoice.';
  return ask.answer === 'no' ? 'Office follows up on pay per visit.' : `Office follows up before ${dayLabel(ask.yearEnds)}.`;
}

async function request(visitId, options) {
  const res = await adminFetch(`/admin/schedule/${visitId}/prepaid-year`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data.ask || null;
}

function Question({ ask, busy, onAnswer }) {
  const saves = ask.saves ? `, saves ${usd(ask.saves)}` : ' for the year';
  const price = ask.price ? `${usd(ask.price)}${saves}.` : 'Office will quote the price.';
  return (
    <>
      <h3 style={S.title}>{titleOf(ask)}?</h3>
      <div>{price} {ask.plan ? 'It' : 'This year'} ends {dayLabel(ask.yearEnds)}.</div>
      <div style={S.answers}>
        {Object.entries(LABEL).map(([answer, label]) => (
          <Button key={answer} variant="primary" density="touch" className="!min-h-12" disabled={busy} onClick={() => onAnswer(answer)}>{label}</Button>
        ))}
      </div>
    </>
  );
}

function Box({ visitId, onAnswered }) {
  const [ask, setAsk] = useState(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    // A failed read shows nothing: the office's bell still asks before the year ends.
    request(visitId).then((found) => { if (live) setAsk(found); }).catch(() => {});
    return () => { live = false; };
  }, [visitId]);
  const answer = async (value) => {
    setBusy(true);
    setError('');
    try {
      setAsk(await request(visitId, { method: 'POST', body: { answer: value } }));
      setChanging(false);
      onAnswered?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  if (!ask) return null;
  return (
    <section aria-label={titleOf(ask)} style={S.box}>
      {ask.answer && !changing ? (
        <div style={S.saved}>
          <div style={{ flex: 1 }}>
            <h3 style={S.title}>{titleOf(ask)}: {LABEL[ask.answer]}</h3>
            <div>{whatHappensNext(ask)}</div>
          </div>
          <Button variant="ghost" density="touch" onClick={() => setChanging(true)}>Change</Button>
        </div>
      ) : <Question ask={ask} busy={busy} onAnswer={answer} />}
      {error && <div role="alert" style={{ marginTop: 8, fontWeight: 600 }}>{error}</div>}
    </section>
  );
}

export default function PrepaidYearBox({ visitId, onAnswered }) {
  return visitId ? <Box key={visitId} visitId={visitId} onAnswered={onAnswered} /> : null;
}
