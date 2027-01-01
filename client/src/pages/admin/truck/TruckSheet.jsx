// admin-ui-standard: v1
// The sheet of the truck check, of the truck photos and of the insurance card, which has nothing to save: the truck's name, Save on top, and what to say while there is no truck.
import { ActionFeedback, Button, CloseButton, Sheet, SheetBody, SheetHeader, UiSurface } from '../../../components/ui';
import { useConfirmDialog } from '../../../components/ui/ConfirmDialog';
import { useUnsavedLeaveGuard } from '../../../hooks/useUnsavedLeaveGuard';

export const TITLE = 'm-0 text-18 font-medium text-ink-primary';

// What stands where the check goes while there is none.
function NoTruck({ kit }) {
  if (kit.loading) return <ActionFeedback>Loading</ActionFeedback>;
  if (kit.error) return <ActionFeedback error onRetry={kit.reload}>{kit.error}</ActionFeedback>;
  return <div className="text-ink-secondary">No truck is assigned to you.</div>;
}

// `unsaved`: the question asked before what is not saved is left behind, by the sheet's own X as by leaving the page.
// `kit`: the answer of useTruckKit. `children` is a function, called once there is a truck.
export default function TruckSheet({ title, kit, save = {}, preparing, onSave, onClose, unsaved, children }) {
  const ready = !kit.loading && !kit.error && Boolean(kit.data?.truck);
  // What is being saved is not left behind: a failure has to be seen.
  const [confirm, confirmDialog] = useConfirmDialog();
  const ask = async () => { if (!unsaved || await confirm(unsaved, { confirmLabel: 'Leave' })) onClose(); };
  const close = save.busy ? undefined : ask;
  useUnsavedLeaveGuard(Boolean(unsaved), unsaved || undefined);
  return (
    <Sheet open onClose={close} ariaLabel={title}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col">
        <SheetHeader>
          <div className="min-w-0">
            <h2 className="m-0 text-18 font-semibold text-ink-primary">{title}</h2>
            {kit.data?.truck && <div className="break-words text-14 text-ink-secondary">{kit.data.truck.name}</div>}
          </div>
          <CloseButton onClick={close} disabled={save.busy} />
        </SheetHeader>
        {ready && onSave && (
          // Save stays in reach while the list scrolls.
          <div className="shrink-0 space-y-3 bg-[var(--surface-page)] px-5 pb-2 pt-5">
            <Button className="w-full" loading={save.busy === true} disabled={preparing} onClick={onSave}>Save</Button>
            {save.error && <ActionFeedback error>{save.error}</ActionFeedback>}
          </div>
        )}
        <SheetBody className="bg-[var(--surface-page)]">{ready ? children() : <NoTruck kit={kit} />}</SheetBody>
        {confirmDialog}
      </UiSurface>
    </Sheet>
  );
}
