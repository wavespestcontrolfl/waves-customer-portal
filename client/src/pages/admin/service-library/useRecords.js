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

  // A save answers with the saved row. It shows at once, also when the next read fails.
  const showSaved = (row) => {
    const { id } = row;
    setRecords((rows) => rows.map((r) => (r.id === id ? row : r)));
  };

  return { records, loading, error, reload, showSaved };
}
