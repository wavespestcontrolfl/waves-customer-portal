// admin-ui-standard: v1
import { useState } from "react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { useConfirmDialog } from "../../components/ui/ConfirmDialog";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { SmsTemplatesTabV2 } from "./CommunicationsTabsV2";

const TEXT_TAB = "templates";
const staysOnTextTemplates = (url) => new URLSearchParams(url.hash.replace(/^#/, "")).get("tab") === TEXT_TAB;

// Text templates with the Messages header, so every way off the screen asks
// before unsaved edits are lost.
export default function SmsTemplatesScreen({ navigation }) {
  const [unsaved, setUnsaved] = useState("");
  const [ask, dialog] = useConfirmDialog();
  useUnsavedLeaveGuard(Boolean(unsaved), undefined, { samePageKeepsWork: staysOnTextTemplates });
  const leaveTo = (go) => async (key) => {
    if (unsaved && key !== TEXT_TAB && !(await ask(`Discard unsaved changes to ${unsaved}?`, { confirmLabel: "Discard changes" }))) return;
    go(key);
  };
  return (
    <>
      {dialog}
      <AdminCommandHeader swipe
        {...navigation}
        onSectionChange={leaveTo(navigation.onSectionChange)}
        onSecondaryChange={leaveTo(navigation.onSecondaryChange)}
      />
      <SmsTemplatesTabV2 onUnsaved={setUnsaved} />
    </>
  );
}
