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

/** A customer's several jobs of one day, said as a count: "3 services" (owner 2026-12-28 "Yes."). */
const countedServices = (count) => `${count} services`;
const isCounted = (label) => /^\d+ services$/.test(label || '');
const withWaves = (label) => label.replace(' services', ' Waves services');

/** What an invoice was for, to the customer: the count its title carries when it bills a day's linked jobs, else its service. */
const invoiceServiceName = (invoice) => (isCounted(invoice?.title) ? invoice.title : invoice?.service_type);

/**
 * "take care of your Quarterly Pest Control service", "… of your 3 services": a concrete type reads naturally, and an invoice
 * with none says "your recent service".
 */
function invoiceServicePhrase(invoice) {
  const name = invoiceServiceName(invoice);
  if (isCounted(name)) return `your ${name}`;
  return name ? `your ${name} service` : 'your recent service';
}

/**
 * "… services with Waves is booked" → "are booked"; a count reads "your 3 Waves services", not "your Waves 3 services visit".
 * Any other wording an admin saved is left alone.
 */
function agreeWithServices(body, label) {
  if (!body || !/services$/i.test(label || '')) return body;
  if (isCounted(label)) {
    const said = withWaves(label);
    return body.replaceAll(`Waves ${label} visit`, said).replaceAll(`Waves ${label}`, said)
      .replaceAll(`${said} is `, `${said} are `).replaceAll(`${label} with Waves is `, `${label} with Waves are `);
  }
  return [' is ', ' with Waves is '].reduce((text, verb) => text.replace(`${label}${verb}`, () => `${label}${verb.replace('is', 'are')}`), body);
}

/** The emails say "Your {service_type} visit is …": the names alone, since it is one visit. */
const servicesForVisitSentence = (label) => (isCounted(label) ? withWaves(label)
  : String(label || '').replace(/ services$/, '').replace(/-Services$/, '-Service'));

/** The email twin of a count: a block's "{{service_type}} visit is" reads "3 Waves services are". Any other service: unchanged. */
function blocksForCount(blocks, serviceType) {
  if (!/^\d+ Waves services$/.test(serviceType || '') || !Array.isArray(blocks)) return blocks;
  const reword = (text) => text.replace(/(\{\{\s*service_type\s*\}\}) visit is\b/g, '$1 are').replace(/(\{\{\s*service_type\s*\}\}) visit\b/g, '$1');
  return blocks.map((block) => (typeof block?.content === 'string' ? { ...block, content: reword(block.content) } : block));
}

module.exports = {
  distinctNames, shortNames, servicesPhrase, agreeWithServices, servicesForVisitSentence, countedServices, invoiceServiceName, invoiceServicePhrase,
  blocksForCount,
};
