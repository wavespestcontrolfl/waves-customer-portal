// admin-ui-standard: v1
// The charts a person keeps on their Dashboard. The server keeps the query, not the numbers: every load runs it again.
import { adminFetch } from "../../utils/admin-fetch";

const URL = "/admin/dashboard/widgets";
const CHANGED = "waves:pinned-charts"; // the Waves AI bar pins while the Dashboard is open under it

const changed = () => window.dispatchEvent(new Event(CHANGED));

// An answer knows its chart is pinned, folded and opened again too, until that pin is taken off.
const pins = new WeakMap(); // the answer's chart, and its pin's id
const removed = new Set();
export const isPinned = (chart) => pins.has(chart) && !removed.has(pins.get(chart));

export async function loadPinned() {
  const data = await adminFetch(URL);
  if (!Array.isArray(data?.widgets)) throw new Error("Pinned charts response is malformed.");
  return data.widgets;
}

export async function pinChart(chart) {
  const { spec, prompt } = chart;
  const { widget } = await adminFetch(URL, { method: "POST", body: JSON.stringify({ title: spec.title, prompt, sql: spec.sql, chartSpec: spec }) });
  pins.set(chart, widget.id);
  changed();
}

export async function unpinChart(id) {
  await adminFetch(`${URL}/${id}`, { method: "DELETE" });
  removed.add(id);
  changed();
}

export function onPinned(listener) {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}
