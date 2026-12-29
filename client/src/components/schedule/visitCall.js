import { callViaBridge } from '../admin/CallBridgeLink';
import { stopPhone } from './customerMessageHref';
import { callFromTechLine } from './techLineCall';

// Call on a visit, the same from its row and from its "Leave now" alert. Waves rings the office's or the technician's own
// phone first; each asks before it dials. Null when the visit has no phone.
export function visitCall(service, office) {
  const phone = stopPhone(service);
  if (!phone) return null;
  const name = String(service.customerName || '').trim();
  return () => (office ? callViaBridge(phone, name, undefined, service.customerId) : callFromTechLine(service, phone, name));
}
