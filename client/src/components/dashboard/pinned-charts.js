// admin-ui-standard: v1
// The charts a person keeps on their Dashboard. The server keeps the query, not the numbers: every load runs it again.
import { adminFetch } from "../../utils/admin-fetch";

const URL = "/admin/dashboard/widgets";
const CHANGED = "waves:pinned-charts"; // the Waves AI bar pins while the Dashboard is open under it

// A folded answer that is opened again still knows its chart was pinned.
const kept = new WeakSet();
export const isPinned = (chart) => kept.has(chart);

export async function loadPinned() {
  const data = await adminFetch(URL);
  if (!Array.isArray(data?.widgets)) throw new Error("Pinned charts response is malformed.");
  return data.widgets;
}

export async function pinChart(chart) {
  const { spec, prompt } = chart;
  await adminFetch(URL, { method: "POST", body: JSON.stringify({ title: spec.title, prompt, sql: spec.sql, chartSpec: spec }) });
  kept.add(chart);
  window.dispatchEvent(new Event(CHANGED));
}

export const unpinChart = (id) => adminFetch(`${URL}/${id}`, { method: "DELETE" });

export function onPinned(listener) {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}
