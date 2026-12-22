// The review code a staff phone shows when no visit is open: /rv, plus the office nearest the phone (owner 2026-12-21).
// The position never leaves the phone. Only the office id goes in the link, and the server knows the four ids.
export const REVIEW_CODE_URL = 'https://portal.wavespestcontrol.com/rv';

// Office positions, the same as server/config/locations.js (reviewCode.test.js compares them).
export const REVIEW_OFFICES = [
  { id: 'bradenton', latitude: 27.4186, longitude: -82.4186 },
  { id: 'parrish', latitude: 27.5698, longitude: -82.4265 },
  { id: 'sarasota', latitude: 27.3333, longitude: -82.3736 },
  { id: 'venice', latitude: 27.0870, longitude: -82.4046 },
];
const MAX_MILES = 20; // the route's own limit
const MAX_ACCURACY_M = 8000; // a rougher fix (a computer on Wi-Fi) can name the wrong office
const WAIT_MS = 4000;

function milesBetween(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 7917.6 * Math.asin(Math.sqrt(h));
}

// Plain /rv (the scanning phone's own rough location) when there is no usable position.
export function reviewCodeUrl(coords) {
  if (!coords || !(coords.accuracy <= MAX_ACCURACY_M)) return REVIEW_CODE_URL;
  const [nearest] = REVIEW_OFFICES.map((office) => ({ id: office.id, miles: milesBetween(coords, office) }))
    .sort((a, b) => a.miles - b.miles);
  return nearest.miles <= MAX_MILES ? `${REVIEW_CODE_URL}?office=${nearest.id}` : REVIEW_CODE_URL;
}

// Never rejects and never waits longer than WAIT_MS: a customer is standing there.
export function currentReviewCodeUrl() {
  return new Promise((resolve) => {
    const answer = (coords) => { clearTimeout(timer); resolve(reviewCodeUrl(coords)); };
    const timer = setTimeout(answer, WAIT_MS);
    try {
      navigator.geolocation.getCurrentPosition((pos) => answer(pos.coords), () => answer(), { timeout: WAIT_MS, maximumAge: 300000 });
    } catch {
      answer();
    }
  });
}
