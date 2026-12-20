import '../index.css';
import '../styles/brand-tokens.css';
import '../styles/admin-waves.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import MobileDispatchList from '../components/schedule/MobileDispatchList';
import { etDateString } from '../lib/timezone';

document.documentElement.classList.add('admin-app');
document.body.style.margin = '0';
const today = etDateString();
const tech = { technicianId: 't1', technicianName: 'Sample Tech', scheduledDate: today };
const mk = (i, name, address, type, ws, we, status, extra = {}) => ({
  id: `s${i}`, customerId: `c${i}`, customerName: name, address, serviceType: type, serviceTypeDisplay: type,
  windowStart: ws, windowEnd: we, status, ...tech, ...extra,
});
const services = [
  mk(1, 'Sample Customer One', '100 Example Way, Bradenton, FL 34211', 'Quarterly Pest Control Service', '08:00', '09:00', 'completed'),
  mk(2, 'Maximiliana Longlastname-Hyphenated', '200 Example Trl, Parrish, FL 34219', 'Every 6 Weeks Lawn Care Service', '09:00', '10:00', 'completed', { prepaidAmount: 120 }),
  mk(3, 'Sample Customer Three', '300 Example Dr, Parrish, FL 34219', 'Quarterly Pest Control Service', '10:00', '11:00', 'completed'),
  mk(4, 'Sample Customer Four', '400 Example Ct, Parrish, FL 34219', 'Quarterly Pest Control Service', '11:00', '12:00', 'completed'),
  mk(5, 'Sample Customer Five', '500 Example Ln, Bradenton, FL 34211', 'Mosquito Service', '12:00', '13:00', 'completed'),
  mk(6, 'Sample Customer Six', '600 Example Rd, Bradenton, FL 34212', 'Quarterly Pest Control Service', '13:00', '15:00', 'confirmed'),
  mk(7, 'Sample Customer Seven', '700 Example Blvd, Lakewood Ranch, FL 34202', 'Every 6 Weeks Lawn Care Service', '15:00', '16:00', 'confirmed'),
];
const owed = new URLSearchParams(window.location.search).get('owed') ? (s) => s.id === 's4' : undefined;
const noop = () => {};
ReactDOM.createRoot(document.getElementById('root')).render(
  <MemoryRouter><div id="admin-main" className="admin-shell-v2" style={{ maxWidth: 430, margin: '0 auto', padding: '0 8px' }}>
    <MobileDispatchList mode="day" date={today} compactDay services={services} reminders={[]} scheduleBlocks={[]}
      technicians={[{ id: 't1', name: 'Sample Tech' }]} canAssign owesCompletion={owed}
      dayWeather={null} onEdit={noop} onReschedule={noop} onEnRoute={noop} onProtocol={noop} onViewAudit={noop}
      onMessage={noop} onOpenStopMenu={noop} onRefresh={noop} />
  </div></MemoryRouter>,
);
