import { Button } from "../../../components/ui";

// The buttons under an edit form. When someone else has saved the record since it was opened,
// the only way on is to load their copy: an old edit can mean something else on it
// (50 typed for dollars, on a discount that is now a percentage).
// Without onSave, the main button submits the form around it.
export default function SaveActions({ outdated, onLoadLatest, label, onSave, saving, disabled, onCancel }) {
  return (
    <div className="ui-record-actions">
      {outdated ? (
        <Button onClick={onLoadLatest} loading={saving}>
          Load the latest
        </Button>
      ) : (
        <Button type={onSave ? "button" : "submit"} onClick={onSave} loading={saving} disabled={disabled}>
          {label}
        </Button>
      )}
      {onCancel && (
        <Button variant="ghost" onClick={onCancel} disabled={saving && !outdated}>
          Cancel
        </Button>
      )}
    </div>
  );
}
