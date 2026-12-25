// admin-ui-standard: v1
// The Scoreboard tab of Schedule: the signed-in technician's own board (GATE_TECH_REWARDS_SCOREBOARD), its four views in the address.
// Nothing of it shows while they drive or are at a stop. Another view, month or person starts with every amount hidden.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PerkPopup } from '../../components/techRewards/ScoreboardGame';
import { ActionFeedback, Select, UiSurface } from '../../components/ui';
import useTechScoreboard from '../../hooks/useTechScoreboard';
import Earnings from './scoreboard/Earnings';
import Overview from './scoreboard/Overview';
import Reviews from './scoreboard/Reviews';
import Sales from './scoreboard/Sales';
import { pauseLine, scoreboardGreeting } from './scoreboard/words';

const VIEWS = ['Overview', 'Earnings', 'Sales', 'Reviews'].map((label) => ({ key: label.toLowerCase(), label }));
const PAGES = { overview: Overview, earnings: Earnings, sales: Sales, reviews: Reviews };

function MonthPick({ board, onPick }) {
  if (!(board.availableMonths?.length > 1)) return null;
  return (
    <div className="w-36 shrink-0">
      <Select aria-label="Scoreboard month" value={board.month} onChange={(event) => onPick(event.target.value)}>
        {board.availableMonths.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </div>
  );
}

function Board({ board, view, onMonth, onRefresh }) {
  const { technician } = board;
  const perk = board.game?.perks[0];
  const View = PAGES[view];
  return (
    <section aria-label={`Scoreboard for ${technician.name}`}>
      <div className="mb-5 flex items-center justify-between gap-3">
        <h2 className="m-0 min-w-0 break-words text-18 font-medium text-zinc-900">{scoreboardGreeting(technician.name)}</h2>
        <MonthPick board={board} onPick={onMonth} />
      </div>
      <View key={view} board={board} onPicked={onRefresh} />
      {perk && <PerkPopup key={perk.id} perk={perk} onClosed={onRefresh} />}
    </section>
  );
}

export default function ScoreboardPage({ renderHubHeader }) {
  const [params, setParams] = useSearchParams();
  const view = PAGES[params.get('view')] ? params.get('view') : 'overview';
  const setView = (next) => setParams((had) => {
    const kept = new URLSearchParams([...had].filter(([key]) => key !== 'view'));
    if (next !== 'overview') kept.set('view', next);
    return kept;
  }, { replace: true });
  const [month, setMonth] = useState('');
  const [asked, setAsked] = useState(0);
  const refresh = () => setAsked((count) => count + 1);
  const { status, scoreboard: board, error } = useTechScoreboard(month, asked);
  const paused = Boolean(board) && board.leanV3?.fieldPaused !== false;
  const views = { secondarySections: VIEWS, secondaryActiveKey: view, onSecondaryChange: setView, secondaryAriaLabel: 'Scoreboard view' };
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader(paused ? {} : views)}
      {status === 'loading' && <ActionFeedback>Loading</ActionFeedback>}
      {status === 'error' && <ActionFeedback error onRetry={refresh}>{error}</ActionFeedback>}
      {status === 'ready' && paused && <ActionFeedback onRetry={refresh}>{pauseLine(board.leanV3?.pauseReason)}</ActionFeedback>}
      {status === 'ready' && !paused && (
        <Board key={`${board.technician.id}:${board.month}`} board={board} view={view} onMonth={setMonth} onRefresh={refresh} />
      )}
    </UiSurface>
  );
}
