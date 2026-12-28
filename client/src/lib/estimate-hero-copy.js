import { estimateCopyFor } from './estimate-copy';

export function cityFromAddress(address) {
  const m = /,\s*([^,]+),\s*FL\b/i.exec(String(address || ''));
  return m ? m[1].trim() : null;
}

export function longDayLabel(ymd) {
  if (!ymd) return null;
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

// Fills {city} from the service address and {date} from the first open slot (owner
// 2026-07-06). An unknown value drops its whole clause: a guessed "tomorrow" could
// contradict the time list, and "your city" would read as a mistake.
export function fillHeroTokens(text, { city, firstSlotDate }) {
  if (!text) return null;
  const day = longDayLabel(firstSlotDate);
  const withCity = city
    ? text.replace(/\{city\}/g, city)
    : text
      .replace(/\s+in \{city\}/gi, '')
      .replace(/\{city\}\s+home/gi, 'home')
      .replace(/\s*\{city\}\s*/g, ' ')
      .replace(/ {2,}/g, ' ');
  return day
    ? withCity.replace(/\{date\}/g, day)
    : withCity.replace(/\s*as soon as \{date\}/gi, '').replace(/\{date\}/g, 'soon');
}

// The words on the Waves AI card: the quoted one-time service's own, then the glass
// pack's, then the server's, then the service category's. Numbers and photos stay.
export function intelligenceForPage(intelligence, { serviceCategory, oneTimeCopy, glassPack, tokens }) {
  if (!intelligence) return null;
  const category = estimateCopyFor(serviceCategory);
  const words = oneTimeCopy?.aiTitle ? oneTimeCopy : { ...glassPack, aiTitle: fillHeroTokens(glassPack?.aiTitle, tokens) };
  const own = words.aiTitle ? { title: words.aiTitle, body: words.aiBody } : intelligence;
  return {
    ...intelligence,
    eyebrow: intelligence.eyebrow || category.aiEyebrow,
    title: own.title || category.aiTitle,
    body: own.body || category.aiBody,
  };
}
