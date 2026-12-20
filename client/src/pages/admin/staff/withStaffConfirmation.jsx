// admin-ui-standard: v1
import { useConfirmDialog } from "../../../components/ui/ConfirmDialog";

// Keep dialog rendering outside the legacy tab styles. Mount one host per
// tab so leaving that tab cancels its pending question.
export function withStaffConfirmation(Tab) {
  return function StaffTabWithConfirmation(props) {
    const [confirm, dialog] = useConfirmDialog();
    return (
      <>
        <Tab {...props} confirm={confirm} />
        {dialog}
      </>
    );
  };
}
