import { useState } from 'react';
import {
  Car,
  CheckCircle2,
  ClipboardList,
  Clock,
  Flag,
  CloudRain,
  DollarSign,
  Droplets,
  MapPin,
  SprayCan,
  Thermometer,
  Timer,
  Wind,
} from 'lucide-react';
import { fmtMoney } from '../../lib/money';
import { cn } from '../ui';
import { useFinishTime } from './dayFacts';
import { workLabel } from './rangeTotals';
import './phoneSchedule.css';

export const SPRAY_STATUS_LABEL = {
  GO: 'Go',
  HOLD: 'Hold',
  'CHECK WIND': 'Check wind',
  UNKNOWN: 'Unknown',
};

function sprayTone(sprayStatus) {
  if (sprayStatus === 'HOLD') return 'alert';
  if (sprayStatus === 'CHECK WIND') return 'caution';
  return 'default';
}

function weatherStatusItems(weather) {
  if (!weather) return [];
  const items = [{
    id: 'temp',
    Icon: Thermometer,
    label: weather.weatherTemp == null ? 'Weather unavailable' : `${weather.weatherTemp}°F`,
    tone: 'default',
  }];
  if (weather.windSpeed != null) {
    items.push({ id: 'wind', Icon: Wind, label: `${weather.windSpeed} mph`, tone: 'default' });
  }
  if (weather.rainProbability != null) {
    items.push({ id: 'rain', Icon: Droplets, label: `${weather.rainProbability}% rain`, tone: 'default' });
  }
  if (weather.sprayStatus != null) {
    items.push({
      id: 'spray',
      Icon: SprayCan,
      label: `Spray: ${SPRAY_STATUS_LABEL[weather.sprayStatus] || weather.sprayStatus}`,
      tone: sprayTone(weather.sprayStatus),
    });
  }
  for (const [zone, chance] of weather.zoneRainAlerts || []) {
    const zoneName = weather.zoneLabels?.[zone] || zone;
    items.push({
      id: `zone-${zone}`,
      Icon: CloudRain,
      label: `${zoneName} ${chance}%`,
      title: `${zoneName}: ${chance}% chance of rain`,
      tone: chance >= 50 ? 'alert' : 'caution',
    });
  }
  return items;
}

function routeStatusItems(totals) {
  if (!totals) return [];
  const doneCount = Number(totals.doneCount) || 0;
  const leftCount = Number(totals.leftCount) || 0;
  const openHoursCount = Number(totals.openHoursCount) || 0;
  const items = [
    {
      id: 'done',
      Icon: CheckCircle2,
      label: `${doneCount} done`,
      tone: 'default',
    },
    { id: 'left', Icon: MapPin, label: `${leftCount} left`, tone: 'default' },
  ];
  if (openHoursCount > 0) {
    items.push({
      id: 'open',
      Icon: Clock,
      label: `${openHoursCount} open ${openHoursCount === 1 ? 'hr' : 'hrs'}`,
      tone: 'default',
    });
  }
  if (totals.driveLabel) {
    items.push({ id: 'drive', Icon: Car, label: `${totals.driveLabel} driving`, tone: 'default' });
  }
  return items;
}

// The rest of the desktop totals row.
function planStatusItems({ range, finishTime } = {}) {
  if (!range?.totalCount) return [];
  const items = [
    { id: 'visits', Icon: ClipboardList, label: `${range.totalCount} ${range.totalCount === 1 ? 'service' : 'services'}` },
    { id: 'planned', Icon: Timer, label: workLabel(range.totalMin) },
    finishTime && { id: 'eta', Icon: Flag, label: `ETA ${finishTime}` },
    { id: 'revenue', Icon: DollarSign, label: `${fmtMoney(range.revenue)} revenue` },
  ];
  return items.filter(Boolean).map((item) => ({ ...item, tone: 'default' }));
}

export function buildStatusItems({ weather, totals, plan } = {}) {
  return [...weatherStatusItems(weather), ...routeStatusItems(totals), ...planStatusItems(plan)];
}

export function StatusItem({ item }) {
  const { Icon } = item;
  return (
    <span
      className={cn(
        'schedule-status-item u-nums',
        item.tone === 'alert' && 'schedule-status-item--alert text-alert-fg',
        item.tone === 'caution' && 'schedule-status-item--caution text-amber-700',
      )}
      title={item.title}
    >
      {Icon && <Icon size={15} strokeWidth={1.9} aria-hidden="true" className="schedule-status-item__icon" />}
      <span>{item.label}</span>
    </span>
  );
}

// Desktop centered single-line weather bar with uniform font and icons on every item.
export function ScheduleStatusBar({ weather, hidden = false }) {
  if (hidden) return null;
  const items = buildStatusItems({ weather });
  if (!items.length) return null;
  return (
    <div
      data-testid="schedule-weather-bar"
      className="schedule-status-bar -mx-4 md:-mx-6 mb-3 md:mb-4 bg-white border-y border-hairline border-zinc-200 px-4 md:px-6 py-2 flex items-center justify-center gap-5 overflow-x-auto whitespace-nowrap"
    >
      {items.map((item) => <StatusItem key={item.id} item={item} />)}
    </div>
  );
}

// One line of facts in a continuously scrolling seamless loop. Pauses while
// held/hovered and degrades to horizontal swipe under prefers-reduced-motion.
export function StatusTicker({ items, label }) {
  const [paused, setPaused] = useState(false);
  if (!items.length) return null;
  const durationSec = Math.max(18, Math.round(items.length * 3.4));
  const pause = () => setPaused(true);
  const resume = () => setPaused(false);
  const handleKeyDown = (event) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    setPaused((current) => !current);
  };
  return (
    <div
      className="schedule-status-ticker u-focus-ring"
      data-status-ticker="true"
      data-paused={paused ? 'true' : undefined}
      role="region"
      aria-label={label}
      tabIndex={0}
      onPointerDown={pause}
      onPointerUp={resume}
      onPointerCancel={resume}
      onPointerLeave={resume}
      onKeyDown={handleKeyDown}
      onBlur={resume}
    >
      <div
        className="schedule-status-ticker__track"
        style={{ '--ticker-duration': `${durationSec}s` }}
      >
        <div className="schedule-status-ticker__group" data-ticker-primary="true">
          {items.map((item) => <StatusItem key={item.id} item={item} />)}
        </div>
        <div
          className="schedule-status-ticker__group schedule-status-ticker__clone"
          aria-hidden="true"
          data-ticker-clone="true"
        >
          {items.map((item) => <StatusItem key={`${item.id}-clone`} item={item} />)}
        </div>
      </div>
    </div>
  );
}

// Mobile Day ticker: weather and route totals in one loop.
export default function ScheduleStatusTicker({ weather, totals, plan }) {
  const finishTime = useFinishTime(plan);
  return <StatusTicker items={buildStatusItems({ weather, totals, plan: { ...plan, finishTime } })} label="Day weather and route summary" />;
}
