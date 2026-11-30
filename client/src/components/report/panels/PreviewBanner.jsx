// The banner every preview carries: nothing on this page reached the customer.
export default function PreviewBanner() {
  return (
    <div
      role="status"
      data-report-preview-banner=""
      style={{
        // viewport-fit=cover: in an installed iOS PWA the status bar / notch sits over top: 0.
        position: 'sticky', top: 0, zIndex: 1000, padding: 'calc(10px + env(safe-area-inset-top, 0px)) 16px 10px', textAlign: 'center',
        background: '#FFF4CC', color: '#5C4400', borderBottom: '1px solid #E5C95C',
        fontSize: 14, fontWeight: 600,
      }}
    >
      Preview — not sent to the customer
      <div style={{ fontWeight: 400, marginTop: 2 }}>Products, findings and technician notes appear once the visit is completed.</div>
    </div>
  );
}
