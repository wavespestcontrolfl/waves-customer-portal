// An edit form sends the `updated_at` of the copy it was opened with. A save typed on an older
// copy is refused, because an old edit can mean something else on the newer record: 50 typed for
// dollars, on a discount that is now a percentage.

function recordChanged(what) {
  return Object.assign(
    new Error(`This ${what} changed since you opened it. Check the latest values, then make your change again.`),
    { status: 409, code: 'record_changed' },
  );
}

// A request that leaves the copy out (a page that was open before this check) is not checked.
function assertCurrentCopy(what, row, opened) {
  if (opened === undefined) return;
  const openedAt = typeof opened === 'string' ? Date.parse(opened) : NaN;
  if (Number.isNaN(openedAt)) {
    throw Object.assign(new Error('expected_updated_at must be a date'), { status: 400 });
  }
  if (openedAt !== new Date(row.updated_at).getTime()) throw recordChanged(what);
}

// The `updated_at` for a write on this row: always a later one, even in the same millisecond.
function nextVersion(row) {
  return new Date(Math.max(Date.now(), new Date(row.updated_at ?? 0).getTime() + 1));
}

module.exports = { assertCurrentCopy, nextVersion, recordChanged };
