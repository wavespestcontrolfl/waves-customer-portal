const SHORT_TOKEN_LENGTH = 12;
const FULL_TOKEN_RE = /^[a-f0-9]{32}$/;
const VANITY_TOKEN_RE = /-([a-f0-9]{12})$/;

function slugifyName(...parts) {
  const slug = parts
    .filter(Boolean)
    .join(' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'customer';
}

function tokenPrefix(token) {
  return String(token || '').slice(0, SHORT_TOKEN_LENGTH);
}

function projectReportPath({ firstName, lastName, sequence = 1, token }) {
  const fullToken = String(token || '').toLowerCase();
  if (!FULL_TOKEN_RE.test(fullToken)) return '';
  const base = slugifyName(firstName, lastName);
  const numbered = Number(sequence) > 1 ? `${base}-${Number(sequence)}` : base;
  return `/report/project/${numbered}-${tokenPrefix(fullToken)}`;
}

function extractProjectReportTokenLookup(segment) {
  const value = String(segment || '').toLowerCase();
  if (FULL_TOKEN_RE.test(value)) return { type: 'full', value };
  const match = VANITY_TOKEN_RE.exec(value);
  if (match) return { type: 'prefix', value: match[1] };
  return null;
}

async function projectReportSequence(db, project) {
  if (!project?.customer_id || !project?.id) return 1;
  try {
    const rows = await db('projects')
      .where({ customer_id: project.customer_id })
      .whereNotNull('report_token')
      .whereIn('status', ['sent', 'closed'])
      .orderByRaw('COALESCE(sent_at, created_at) asc')
      .orderBy('id', 'asc')
      .select('id');
    const index = rows.findIndex(row => String(row.id) === String(project.id));
    return index >= 0 ? index + 1 : rows.length + 1;
  } catch {
    return 1;
  }
}

async function projectReportPathForProject(db, project, customer = {}) {
  const token = project?.report_token;
  const sequence = await projectReportSequence(db, project);
  return projectReportPath({
    firstName: customer.first_name,
    lastName: customer.last_name,
    sequence,
    token,
  });
}

async function loadSentProjectIdsByCustomer(db, customerIds) {
  if (!customerIds.length) return { ok: true, byCustomer: new Map() };
  try {
    const rows = await db('projects')
      .whereIn('customer_id', customerIds)
      .whereNotNull('report_token')
      .whereIn('status', ['sent', 'closed'])
      .orderByRaw('COALESCE(sent_at, created_at) asc')
      .orderBy('id', 'asc')
      .select('id', 'customer_id');
    const byCustomer = new Map();
    for (const row of rows || []) {
      const key = String(row.customer_id);
      const list = byCustomer.get(key) || [];
      list.push(String(row.id));
      byCustomer.set(key, list);
    }
    return { ok: true, byCustomer };
  } catch {
    return { ok: false, byCustomer: new Map() };
  }
}

async function loadBatchProjectReportPaths(db, projects = []) {
  const result = new Map();
  const withToken = (projects || []).filter((p) => p?.report_token);
  if (!withToken.length) return result;

  const customerIds = [...new Set(
    withToken.filter((p) => p.customer_id && p.id).map((p) => p.customer_id),
  )];
  const { ok, byCustomer } = await loadSentProjectIdsByCustomer(db, customerIds);

  for (const project of withToken) {
    let sequence = 1;
    if (ok && project.customer_id && project.id) {
      const ids = byCustomer.get(String(project.customer_id)) || [];
      const index = ids.indexOf(String(project.id));
      sequence = index >= 0 ? index + 1 : ids.length + 1;
    }
    result.set(String(project.id), projectReportPath({
      firstName: project.first_name,
      lastName: project.last_name,
      sequence,
      token: project.report_token,
    }));
  }
  return result;
}

module.exports = {
  FULL_TOKEN_RE,
  SHORT_TOKEN_LENGTH,
  extractProjectReportTokenLookup,
  loadBatchProjectReportPaths,
  projectReportPath,
  projectReportPathForProject,
  projectReportSequence,
  slugifyName,
};
