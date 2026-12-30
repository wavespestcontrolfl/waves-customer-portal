// admin-ui-standard: v1
import { Button, buttonStyles, Select, useConfirmDialog } from '../ui';
import FollowThroughCards from '../follow-through/FollowThroughCards';
import RescheduleProposalCards from '../follow-through/RescheduleProposalCards';
import usePromiseEnding from '../follow-through/usePromiseEnding';
import { useCanAccessCalls } from '../../hooks/useStaffCallAccess';

const ui = {
  Card: ({ children }) => <article className="rounded-md border-hairline border-zinc-300 bg-white p-4 space-y-2 text-14 text-ink-primary">{children}</article>,
  Text: ({ children, tone }) => <p className={`text-14 leading-relaxed ${tone === 'alert' ? 'text-alert-fg' : tone === 'muted' ? 'text-ink-secondary' : tone === 'title' ? 'font-medium text-ink-primary' : 'text-ink-primary'}`}>{children}</p>,
  Button: ({ secondary: _fieldLook, quiet, ...props }) => <Button {...props} density="comfortable" variant={quiet ? 'ghost' : 'primary'} />,
  Select: (props) => <Select {...props} density="comfortable" className="max-w-full" />,
  Link: (props) => <a {...props} className={buttonStyles({ density: 'comfortable', className: 'no-underline' })} />,
};

export default function AdminFollowThroughCards(props) {
  // The admin shell also serves technician logins (Promises tab, dashboard).
  const openCall = useCanAccessCalls();
  const [confirm, confirmDialog] = useConfirmDialog();
  const [end, endingDialog] = usePromiseEnding();
  return <>
    <RescheduleProposalCards ui={ui} pollMs={props.pollMs} openCall={openCall} onOpenCount={props.onProposalCount} confirm={confirm} />
    <FollowThroughCards {...props} ui={ui} openCall={openCall} end={end} />
    {confirmDialog}
    {endingDialog}
  </>;
}
