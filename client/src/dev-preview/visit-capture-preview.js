// DEV HARNESS — Video and Photos in the Complete service previews: `?capture=on` offers both, `?capture=photos` Photos alone.
// A pretend read of whatever is picked; `?capture=limit` answers that the month's AI money is used up.
const MODE = new URLSearchParams(window.location.search).get('capture');
const room = (color, shape) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="${color}"/>${shape}</svg>`)}`;
const PICTURES = {
  Attic: room('#a98f6c', '<path d="M0 480 320 90 640 480" fill="#6f5a3f"/><rect x="270" y="380" width="110" height="46" fill="#1f2937"/>'),
  Garage: room('#cbd5e1', '<rect y="360" width="640" height="120" fill="#94a3b8"/><rect x="70" y="350" width="110" height="46" fill="#1f2937"/>'),
  'By the AC': room('#8fb573', '<rect x="250" y="120" width="230" height="230" fill="#e5e7eb"/><rect x="110" y="340" width="110" height="46" fill="#1f2937"/>'),
};
const PINS = [{ cx: 0.45, cy: 0.42 }, { cx: 0.6, cy: 0.55 }, null];
const PLACES = Object.keys(PICTURES).map((name, i) => ({ name, frame: i + 1, pin: PINS[i] }));

// `slots`: the sheet's named photos; `map`: the photo pins go on, for a sheet with a map.
export function withVisitCapture(request, { note, slots = [], map = null }) {
  const read = {
    id: 'read-1', status: 'ready', note, heard: true, map, places: map ? PLACES : [],
    pictures: slots.map((slot, i) => ({ slot, frame: i + 1, caption: '' })),
    stills: Object.fromEntries(Object.values(PICTURES).map((picture, i) => [i + 1, picture])),
  };
  return async (path, options = {}) => {
    if (!path.includes('/visit-captures/')) return request(path, options);
    if (path.includes('/captures/')) return { capture: read };
    if (options.method === 'POST') {
      await new Promise((done) => { setTimeout(done, 900); });
      if (MODE === 'limit') throw Object.assign(new Error('This month’s limit for AI reading is used up. Fill in the form by hand.'), { status: 409 });
      return { capture: path.endsWith('/photos') ? read : { id: 'read-1', status: 'waiting' } };
    }
    return MODE ? { enabled: true, video: MODE !== 'photos', pictures: Object.fromEntries(Object.values(PICTURES).map((picture, i) => [`t${i + 1}`, picture])) } : { enabled: false };
  };
}
