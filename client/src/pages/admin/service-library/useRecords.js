import { useCallback, useEffect, useRef, useState } from "react";

// A list read from the server. `reload` answers with the rows, or with null when it has none to
// show: the read failed, or a newer one has started (two saves close together start two reads,
// and the older one may arrive last).
export default function useRecords(fetchAll, active = true) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const latestRead = useRef(0);

  const reload = useCallback(async () => {
    const read = ++latestRead.current;
    setLoading(true);
    let rows = null;
    let failure = "";
    try {
      rows = await fetchAll();
    } catch (problem) {
      failure = problem.message;
    }
    if (read !== latestRead.current) return null;
    if (rows) setRecords(rows);
    setError(failure);
    setLoading(false);
    return rows;
  }, [fetchAll]);
  useEffect(() => {
    if (active) reload();
  }, [active, reload]);

  // For an open editor: its row stays on screen, with what was typed in it, until the latest rows
  // are here. A failed read is the editor's to show.
  const refresh = async () => {
    const newest = latestRead.current;
    const rows = await fetchAll();
    if (newest === latestRead.current) setRecords(rows);
  };

  // A save answers with the saved row. It shows at once, also when the next read fails.
  const showSaved = (row) => setRecords((rows) => rows.map((r) => (r.id === row.id ? row : r)));

  return { records, loading, error, reload, refresh, showSaved };
}
