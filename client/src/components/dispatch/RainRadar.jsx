// admin-ui-standard: v1
// Rain on Board's map: the radar over it from the start, and a button that takes it off, as heavy rain hides the roads. The picture is the national weather radar as Iowa State
// University serves it (mesonet.agron.iastate.edu, free and public, a new one every 5 minutes, no promise that it is up).
import { useCallback, useEffect, useState } from 'react';
import { useClock } from '../../pages/admin/board/whereabouts';
import { cn } from '../ui';

const RADAR = 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913';
const NEW_EVERY = 5 * 60000;
const TILE = 256;

// Google's own picture layer does not say when a picture fails, so this makes them itself. Each is asked for twice.
function radarLayer(picture, onFail) {
  const getTile = ({ x, y }, zoom, doc) => {
    const tile = Object.assign(doc.createElement('img'), { alt: '', width: TILE, height: TILE, referrerPolicy: 'no-referrer' });
    tile.style.opacity = '0.55';
    const ask = (time) => { tile.src = `${RADAR}/${zoom}/${x}/${y}.png?t=${picture}-${time}`; };
    tile.onerror = () => { tile.onerror = onFail; ask(2); };
    ask(1);
    return tile;
  };
  return { tileSize: new window.google.maps.Size(TILE, TILE), maxZoom: 22, name: 'Rain', getTile, releaseTile: (tile) => { tile.onerror = null; } };
}

function Radar({ map, onFail }) {
  const picture = Math.floor(useClock() / NEW_EVERY);
  useEffect(() => {
    const layers = map.overlayMapTypes;
    const layer = radarLayer(picture, onFail);
    layers.push(layer);
    return () => layers.removeAt(layers.getArray().indexOf(layer));
  }, [map, picture, onFail]);
  return null;
}

/** Old rain is never left on the map: when the radar does not load it goes off and says so, and Rain asks again. */
export default function RainRadar({ map }) {
  const [rain, setRain] = useState('on');
  const fail = useCallback(() => setRain((now) => (now === 'on' ? 'failed' : now)), []);
  const on = rain === 'on';
  return (
    <>
      {on && <Radar map={map} onFail={fail} />}
      <div className="pointer-events-none absolute inset-x-2 top-2 flex items-center justify-end gap-2 text-14">
        {rain === 'failed' && <span role="alert" className="rounded-md bg-white px-2 py-1 font-medium text-alert-fg shadow-md">The radar did not load.</span>}
        <button type="button" aria-pressed={on} onClick={() => setRain(on ? 'off' : 'on')}
          className={cn('pointer-events-auto h-11 rounded-md border-0 px-4 font-semibold shadow-md u-focus-ring', on ? 'bg-waves-blue-deeper text-white' : 'bg-white text-zinc-900')}>
          Rain
        </button>
      </div>
    </>
  );
}
