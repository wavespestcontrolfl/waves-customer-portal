import { DOC_FONT } from '../../../theme-doc';
import {
  formatDate,
  formatPressureIndex,
  lawnAssessmentBody,
  recommendedFinding,
} from './reportPanelUtils';

const FONT_BODY = DOC_FONT;

export default function SmsReportPreview({ data }) {
  const dynamicContext = data.dynamicContext || {};
  const aiSummary = dynamicContext.aiSummary;
  const isLawn = data.serviceLine === 'lawn' && data.lawnAssessment?.scores;
  const actionText = aiSummary?.recommendedNextStep?.text || recommendedFinding(data.findings || [])?.recommendation;
  const headline = isLawn
    ? (data.lawnAssessment.customerSummary || 'Lawn assessment is complete.')
    : (aiSummary?.headline || 'Service is complete.');
  const body = isLawn ? lawnAssessmentBody(data.lawnAssessment) : aiSummary?.body;
  return (
    <div className="sms-preview-page">
      <style>{`
        .sms-preview-page {
          width: 1200px;
          min-height: 1500px;
          background: #f7f7f7;
          color: #171717;
          font-family: ${FONT_BODY};
          padding: 72px;
          box-sizing: border-box;
        }
        .sms-preview-card {
          background: #fff;
          border: .5px solid #d4d4d4;
          border-radius: 8px;
          padding: 56px;
          min-height: 1356px;
          box-sizing: border-box;
          display: flex;
          flex-direction: column;
          gap: 36px;
        }
        .sms-preview-header {
          display: flex;
          align-items: center;
          gap: 18px;
          border-bottom: .5px solid #d4d4d4;
          padding-bottom: 28px;
        }
        .sms-preview-header img { height: 54px; }
        .sms-preview-kicker,
        .sms-preview-eyebrow {
          color: #525252;
          font-size: 24px;
          line-height: 1.2;
        }
        .sms-preview-date {
          margin-top: 8px;
          font-size: 28px;
        }
        .sms-preview-ai-summary h1 {
          margin: 14px 0 18px;
          font-size: 58px;
          line-height: 1.04;
          font-weight: 500;
          letter-spacing: 0;
        }
        .sms-preview-ai-summary p,
        .sms-preview-action p {
          margin: 0;
          color: #404040;
          font-size: 34px;
          line-height: 1.35;
        }
        .sms-preview-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 18px;
        }
        .sms-preview-tile,
        .sms-preview-action {
          border: .5px solid #d4d4d4;
          border-radius: 8px;
          padding: 28px;
        }
        .sms-preview-tile strong {
          display: block;
          margin-top: 14px;
          font-size: 34px;
          line-height: 1.2;
          font-weight: 500;
        }
        .sms-preview-tile span {
          display: block;
          margin-top: 12px;
          color: #525252;
          font-size: 24px;
        }
        .sms-preview-footer {
          margin-top: auto;
          border-top: .5px solid #d4d4d4;
          padding-top: 28px;
          color: #525252;
          font-size: 26px;
        }
      `}</style>
      <div className="sms-preview-card">
        <div className="sms-preview-header">
          <img src="/waves-logo.png" alt="" />
          <div>
            <div className="sms-preview-kicker">Waves service report</div>
            <div className="sms-preview-date">{formatDate(data.serviceDate)}</div>
          </div>
        </div>
        <div className="sms-preview-ai-summary">
          <div className="sms-preview-eyebrow">Waves AI summary</div>
          <h1>{headline}</h1>
          {body && <p>{body}</p>}
        </div>
        <div className="sms-preview-grid">
          <div className="sms-preview-tile">
            <div className="sms-preview-eyebrow">{isLawn ? 'Lawn health' : 'Pressure trend'}</div>
            <strong>
              {isLawn
                ? `${data.lawnAssessment.scores.overallScore ?? '-'}% overall`
                : dynamicContext.pressureTrend?.customerSummary || `${formatPressureIndex(data.pressureIndex)} pressure index`}
            </strong>
            {!isLawn && <span>Lower is better</span>}
          </div>
          <div className="sms-preview-tile">
            <div className="sms-preview-eyebrow">Ready to re-enter</div>
            <strong>{dynamicContext.reentry?.customerSummary || 'See report'}</strong>
          </div>
        </div>
        {actionText && (
          <div className="sms-preview-action">
            <div className="sms-preview-eyebrow">Recommended next step</div>
            <p>{actionText}</p>
          </div>
        )}
        <div className="sms-preview-footer">View full report from the link in this text.</div>
      </div>
    </div>
  );
}
