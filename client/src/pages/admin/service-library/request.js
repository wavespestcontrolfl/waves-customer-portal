import { adminFetch } from "../../../lib/adminFetch";
import { requestReason } from "../../../lib/requestReason";

// Reads the reply. A refusal becomes an error that keeps the server's reason and code, and what
// still uses a service the server would not archive.
export async function request(path, options) {
  const response = await adminFetch(path, options);
  if (response.ok) return response.json();
  const body = await response.json().catch(() => null);
  throw Object.assign(new Error(requestReason(body?.error, response.status, options?.method)), {
    code: body?.code,
    references: body?.references,
  });
}

// Every service, archived ones too, read 500 at a time.
export async function fetchCatalog() {
  const rows = [];
  for (;;) {
    const data = await request(`/admin/services?include_archived=true&limit=500&offset=${rows.length}`);
    const page = data.services || [];
    rows.push(...page);
    if (page.length === 0 || rows.length >= Number(data.total || rows.length)) return rows;
  }
}
