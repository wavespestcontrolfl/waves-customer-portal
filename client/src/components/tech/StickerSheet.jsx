// admin-ui-standard: v1
//
// The notice the home gets, as the form's answers fill it in: "Preview sticker" on the WDO form, and the sticker with
// its certificate on the slab form. Both are the termite protection notice; a WDO inspection fills in only its inspection
// date and address (owner 2026-12-30). Loaded on the first tap: it draws with the customer report page.
import React from 'react';
import { CertificateOfCompliance, StickerBlank, TermiteNoticeSticker, stickerDate } from '../../pages/ProjectReportViewPage';
import { CloseButton, Sheet, SheetBody, SheetHeader, UiSurface } from '../ui';

export default function StickerSheet({ certificate, findings, projectDate, customerName, onClose }) {
  const date = stickerDate(projectDate);
  const title = certificate ? 'Sticker and certificate' : 'WDO sticker';
  return (
    <Sheet open onClose={onClose} layer={210} width="lg" className="admin-shell-v2" ariaLabel={title}>
      <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col text-14 text-zinc-900">
        <SheetHeader className="gap-2">
          <h2 className="m-0 text-18 font-semibold">{title}</h2>
          <CloseButton onClick={onClose} />
        </SheetHeader>
        <SheetBody>
          {certificate ? (
            <>
              <TermiteNoticeSticker findings={findings} projectDateLabel={date} />
              <CertificateOfCompliance findings={findings} customerName={customerName} projectDateLabel={date} />
            </>
          ) : <TermiteNoticeSticker findings={{ treatment_address: findings.property_address }} firstBlank={<StickerBlank label="Date of WDO Inspection" value={date} />} />}
        </SheetBody>
      </UiSurface>
    </Sheet>
  );
}
