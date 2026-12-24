// client/src/components/tech/RoutedFastSheet.jsx
//
// A one-screen completion sheet as Today and Dispatch open it for a schedule row
// (the lawn re-service and termite treatment sheets, and lawn on Dispatch). Closed while `row` is null.
// Finishing or leaving for the full form closes the sheet first, then hands the
// host the row it was for. Details (`onViewDetails`) opens over the sheet, which
// stays mounted (`suspended`) so its entries survive (owner 2026-10-09).
export default function RoutedFastSheet({ sheet: Sheet, row, setRow, sheetService, holdFields, onCompleted, onFullForm, ...sheetProps }) {
  if (!row) return null;
  const leaveTo = (next) => (result) => {
    setRow(null);
    next(row, result);
  };
  return (
    <Sheet
      key={row.id}
      service={{ ...sheetService(row), ...holdFields?.(row) }}
      // One gate for every sheet's voice fill: only an exact true turns it on.
      voiceFillEnabled={row.fastCompleteVoiceFillEnabled === true}
      onCompleted={leaveTo(onCompleted)}
      onFullForm={leaveTo(onFullForm)}
      {...sheetProps}
    />
  );
}
