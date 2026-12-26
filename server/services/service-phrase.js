/**
 * How a customer message names the services of one stop (owner 2026-12-26 "Shouldn't it say services?"):
 * one service keeps its catalog name; several read "Quarterly Pest Control, Monthly Lawn Care and Tree & Shrub Care services".
 */
const short = (name) => name.replace(/ Service$/, '');

/** The distinct names, in order. A name another one already contains is the same service said twice. */
function distinctNames(candidates) {
  const parts = [];
  for (const raw of candidates) {
    const label = String(raw || '').trim();
    const lower = label.toLowerCase();
    // 'service' is the smsServiceLabel fallback placeholder, not a real
    // component — merging it produces "service & Quarterly Pest Control".
    if (!label || lower === 'service') continue;
    // Same containment semantics the pairwise merge had: skip a candidate an
    // existing part already covers; a candidate that covers existing parts
    // replaces them.
    if (parts.some((part) => part.toLowerCase().includes(lower))) continue;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (lower.includes(parts[i].toLowerCase())) parts.splice(i, 1);
    }
    parts.push(label);
  }
  return parts;
}

/** Each service on its own, as the appointment page lists them. */
const shortNames = (names) => distinctNames(names).map(short);

function servicesPhrase(names) {
  if (names.length < 2) return names[0] || '';
  const list = names.map(short);
  const last = list.pop();
  return `${list.join(', ')} and ${/service$/i.test(last) ? `${last}s` : `${last} services`}`;
}

/** "… services with Waves is booked" → "are booked". Any other wording an admin saved is left alone. */
function agreeWithServices(body, label) {
  if (!body || !/services$/i.test(label || '')) return body;
  return [' is ', ' with Waves is '].reduce((text, verb) => text.replace(`${label}${verb}`, () => `${label}${verb.replace('is', 'are')}`), body);
}

/** The emails say "Your {service_type} visit is …": the names alone, since it is one visit. */
const servicesForVisitSentence = (label) => String(label || '').replace(/ services$/, '').replace(/-Services$/, '-Service');

module.exports = { distinctNames, shortNames, servicesPhrase, agreeWithServices, servicesForVisitSentence };
