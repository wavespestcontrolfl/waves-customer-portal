// admin-ui-standard: v1
//
// The notice the home gets, as the form's answers fill it in: "Preview sticker" on the WDO form, and the sticker with
// its certificate on the slab form. Loaded on the first tap: it draws with the customer report page.
import React from 'react';
import { CertificateOfCompliance, StickerBlank, TermiteNoticeSticker, stickerDate } from '../../pages/ProjectReportViewPage';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { WAVES_ADDRESS_LINE, WAVES_FDACS_LICENSE_NUMBER } from '../../constants/business';
import { Button, Sheet, SheetBody, SheetHeader, UiSurface } from '../ui';

// Paper: the same in dark mode.
const { surface, text: navy, softBorder } = CUSTOMER_SURFACE;
const PAPER = { background: surface, color: navy, borderColor: softBorder };
const BAR = { background: navy, color: surface };

// Section 482.226, F.S.: the inspection notice posted at the home. It says inspected, never treated.
function WdoInspectionNotice({ findings, inspector, date }) {
  return (
    <div data-testid="wdo-inspection-notice" className="overflow-hidden rounded-[16px] border border-solid" style={PAPER}>
      <div className="p-5" style={BAR}>
        <p className="m-0 font-semibold">Waves Pest Control, LLC</p>
        <p className="m-0 mt-1 text-22 font-medium">Notice of WDO Inspection</p>
        <p className="m-0 mt-2">FDACS Lic. {WAVES_FDACS_LICENSE_NUMBER}</p>
      </div>
      <div className="grid gap-5 p-5">
        <StickerBlank label="Date of WDO inspection" value={date} />
        <StickerBlank label="Inspector" value={inspector} />
        <StickerBlank label="Property" value={findings.property_address} />
        <StickerBlank label="Posted at" value={findings.notice_location} />
        <p className="m-0">This property was inspected for wood-destroying organisms. This notice is not a record of treatment.</p>
        <p className="m-0 font-semibold">Only the property owner may remove this notice.</p>
      </div>
      <div className="p-5" style={BAR}>{WAVES_ADDRESS_LINE}</div>
    </div>
  );
}

export default function StickerSheet({ certificate, findings, projectDate, customerName, inspector, onClose }) {
  const date = stickerDate(projectDate);
  const title = certificate ? 'Sticker and certificate' : 'WDO sticker';
  return (
    <Sheet open onClose={onClose} layer={210} width="lg" className="admin-shell-v2" ariaLabel={title}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col text-14 text-zinc-900">
        <SheetHeader className="gap-2">
          <h2 className="m-0 text-18 font-semibold">{title}</h2>
          <Button variant="ghost" onClick={onClose}>Close</Button>
        </SheetHeader>
        <SheetBody>
          {certificate ? (
            <>
              <TermiteNoticeSticker findings={findings} projectDateLabel={date} />
              <CertificateOfCompliance findings={findings} customerName={customerName} projectDateLabel={date} />
            </>
          ) : <WdoInspectionNotice {...{ findings, inspector, date }} />}
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
