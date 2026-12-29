# How the quarterly tax estimate is worked out

Taxes, Reports, Filings shows an estimated quarterly payment. The screen says only "Rough estimate. Check it with your CPA before you pay." This is the method behind it. The code is `computeQuarterlyEstimate` in `server/services/pnl-report.js`.

- It is not the IRS Form 2210 annualized-income worksheet, which uses periods ending in March, May, August and December and factors of 4, 2.4, 1.5 and 1.
- Income tax is a flat 22% federal bracket. There is no standard deduction and no QBI deduction.
- Self-employment tax is 15.3% on 92.35% of net earnings. Half of it is deducted before income tax.
- Net income is revenue so far this year without the sales tax collected, less deductible expenses. It is scaled up to a full year by the calendar months elapsed.
- The yearly tax is spread evenly: one quarter of it is due by Q1, two by Q2, three by Q3 and all of it by Q4.
- Federal estimated payments (1040-ES) marked Paid on the filing calendar, up to that quarter, are taken off.
- Card processing fees so far this year are subtracted with the other expenses. Equipment depreciation is a whole-year figure, so it comes off after the income is scaled up to a full year.
