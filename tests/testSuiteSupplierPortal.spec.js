import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { SupplierPortalActions } from '../pages/SupplierPortalActions';
import data from '../pages/NSEFoundationData.json';
import { buildToGrnViaSapp } from '../pages/chainBuilders';
import { sappAuctionActions } from '../pages/auctionActions';

// ─────────────────────────────────────────────────────────────────────────────
// Supplier-Portal E2E — the full happy path, but the three supplier-facing
// actions are performed from the Supplier Portal (SAPP) instead of CAPP:
//
//   • Quote the RFX     → SAPP: Accept → Submit Quote → Commercial → Submit
//   • Create the GRN    → SAPP: Accept PO → Create → GRN   (lands Pending Review in CAPP)
//   • Create the Invoice→ SAPP: Create → Invoice          (lands Pending Review in CAPP)
//
// Everything else (CXO → Intake → Sourcing → Foreclose → Award → PR → PRC → PO →
// approvals → acknowledge) reuses NSEFoundationActions on CAPP. After each SAPP
// creation a CAPP user reviews the Pending-Review doc, then the normal workflow
// (approvals) runs until Inwarded / Pending Sync.
//
// Payments are intentionally excluded (known bug).
//
// Session: combined CAPP+SAPP storageState (auth.supplier.json) via supplier-setup.
// ─────────────────────────────────────────────────────────────────────────────

async function loginAndOpenCxoCreate(page) {
    const a = new NSEFoundationActions(page);
    await page.setViewportSize({ width: 1800, height: 900 });
    await a.openApp(data);
    await a.clickCxoTab();
    await a.assertCxoListingPage();
    await a.clickCreateCxo();
    await a.assertCxoCreatePage();
    return a;
}

async function loginAndOpenIntakeCreate(page) {
    const a = new NSEFoundationActions(page);
    await page.setViewportSize({ width: 1800, height: 900 });
    await a.openApp(data);
    await a.clickIntakeTab();
    await a.clickCreateIntake();
    await a.assertIntakeCreatePage();
    return a;
}

// Serial: each step depends on the previous one (Sourcing mints the RFX, SAPP
// quotes it, Award forecloses+awards it, …). If any step fails, the rest are
// skipped — so a failed quote never lets the Award step foreclose an un-quoted RFX.
test.describe.serial('Supplier Portal Happy Path', () => {

    // ── 1. CXO ────────────────────────────────────────────────────────────────
    test('Create CXO with all mandatory fields → Submit → Released @Supplier @CXO', async ({ page }) => {
        test.setTimeout(300000);
        const a = await loginAndOpenCxoCreate(page);

        await a.expandAllSections();
        await a.fillCxoTitle(data);
        await a.fillCxoSummary(data);
        await a.selectCxoCompany();
        await a.selectCxoDepartment(data);
        await a.selectCxoFunction(data);
        await a.selectCxoCurrency(data);
        await a.selectCxoType(data);
        await a.selectCxoTransactionFlowType(data);
        await a.selectCxoExpenseNature(data);
        await a.fillPreviousFyPurchaseOrder(data);
        await a.fillCxoStartDate(data);
        await a.fillCxoEndDate(data);
        await a.selectCxoTypeOfProcurement(data);
        await a.selectCxoFinancialYear(data);
        await a.selectExistingApplications(data);
        await a.selectBusinessOrCompliance(data);
        await a.fillMinimumCommitmentPeriod(data);
        await a.selectCloudExposure(data);
        await a.selectMeitYVendors(data);
        await a.fillDetailsOtherAgency(data);
        await a.selectSebiOutsourcingCircular(data);
        await a.fillNatureOfDataShared(data);
        await a.selectRpwdCompliance(data);
        await a.fillDetailsOfItemsServices(data);
        await a.fillNecessityOfPurchase(data);
        await a.selectEmergencyProcurement(data);
        await a.fillDeliveryTimeline(data);
        await a.clickAddRow();
        await a.fillItemName(data);
        await a.fillItemQty(data);
        await a.fillItemSuggestedPrice(data);
        await a.fillItemProjectName(data);
        await a.fillItemVertical(data);
        await a.fillItemGlAccount(data);
        await a.fillItemProfitCenter(data);
        await a.fillItemCostCenter(data);
        await a.fillItemSebiCategorization(data);
        await a.fillItemSubSegment(data);
        await a.fillItemProjectCategory(data);
        await a.fillItemNatureOfExpense(data);
        await a.fillPotentialSuppliers(data);
        await a.assertBrfAutoPopulated(data);
        await a.clickSubmit();
        await a.assertCxoSubmittedSuccessfully();
        await a.approveAllStages('Approved by automation');
        await a.assertCxoStatusReleased();
        await a.saveCxoCode();
    });

    // ── 2. Intake ───────────────────────────────────────────────────────────────
    test('Create Intake → fill all → Submit → Released @Supplier @Intake', async ({ page }) => {
        test.setTimeout(300000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.closeAskAieraIfVisible();
        await a.expandIntakeSections();
        await a.fillIntakeTitle(data);
        await a.fillIntakeSummary(data);
        await a.selectIntakeCompany1();
        await a.selectIntakeCompany2();
        await a.selectIntakeDepartment(data);
        await a.selectIntakeExpenseNatureApproval(data);
        await a.selectIntakeCurrency(data);
        await a.selectIntakeFunction(data);
        await a.selectIntakeVertical(data);
        await a.selectIntakeProjectName();
        await a.selectIntakeNatureOfExpense(data);
        await a.selectIntakeGLAccount();
        await a.selectIntakeProfitCenter();
        await a.selectIntakeCostCenter();
        await a.selectIntakeSEBICategorization();
        await a.selectIntakeSubSegment();
        await a.selectIntakeProjectCategory();
        await a.selectIntakeCXOType(data);
        await a.selectIntakeCXOTransaction(data);
        await a.assertIntakeBRFAutoPopulated();
        await a.addIntakeLineRow();
        await a.fillIntakeLineItem(data);
        await a.fillIntakePotentialSuppliers(data);
        await a.submitIntake();
        await a.completeIntakeSubmissionPopup();
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();
    });

    // ── 3. Sourcing ──────────────────────────────────────────────────────────────
    test('Open Intake → Process → Send for Sourcing → RFX live @Supplier @Sourcing', async ({ page }) => {
        test.setTimeout(180000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        await a.clickIntakeProcess();
        await a.clickSendForSourcing();
        await a.expandSourcingSections();
        await a.selectSourcingPaymentTerms();
        await a.fillSourcingCommercialBidDueDate(data);
        await a.fillSourcingTechnicalBidDueDate(data);
        await a.fillSourcingExpectedDeliveryDate(data);
        await a.addSourcingSupplier(data);
        await a.submitSourcingEvent();
        await a.approveSourcingUntilReleased();
        await a.saveSourcingEventCode();
    });

    // ── 4. [SAPP] Quote the RFX ──────────────────────────────────────────────────
    test('[SAPP] Quote the RFX → Accept → Commercial Quote → Submit @Supplier @SAPP @Quote', async ({ page }) => {
        test.setTimeout(300000);
        const s = new SupplierPortalActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });

        await s.openRfxListing();
        await s.openSavedRfxFromListing();
        await s.takeScreenshot('rfx_opened');

        await s.acceptRfx();
        await s.takeScreenshot('rfx_accepted');

        await s.submitCommercialQuote();
        await s.takeScreenshot('rfx_quote_submitted');

        await s.assertRfxQuoted();
        await s.takeScreenshot('rfx_quoted');
    });

    // ── 5. Award (foreclose → award → PR created) ─────────────────────────────────
    // EC-074 (edge-case sheet): the supplier never sees the buyer's internal
    // fields — GL / cost / profit centre, budget and BRF — on the SAPP RFX, nor
    // in any Excel the page offers. (Email is out: Gmail 2FA.)
    test('The SAPP RFX hides internal GL, budget and BRF fields from the supplier @EdgeCase @Supplier @SAPP @RFX @Visibility @EC074', async ({ page }, testInfo) => {
        test.setTimeout(300000);
        const s = new SupplierPortalActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await s.openRfxListing();
        await s.openSavedRfxFromListing();
        await page.waitForTimeout(8000);
        const INTERNAL = /GL Account|Profit Center|Cost Center|SEBI Categorization|BRF|Budget|Dont Touch|Nature of Expense/i;
        const body = await page.locator('body').innerText();
        const leaks = body.split('\n').map(l => l.trim()).filter(l => INTERNAL.test(l));
        console.log(`[EC074] internal-looking lines on the SAPP RFX: ${JSON.stringify(leaks)}`);
        expect(leaks, 'internal buyer fields are visible to the supplier').toEqual([]);

        const dl = page.locator('button:has(img[alt="Export"]), button:has-text("Download"), button:has-text("Export")').first();
        if (await dl.isVisible().catch(() => false)) {
            const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), dl.click()]);
            const file = testInfo.outputPath(download.suggestedFilename());
            await download.saveAs(file);
            const ExcelJS = (await import('exceljs')).default;
            const wb = new ExcelJS.Workbook();
            await wb.xlsx.readFile(file);
            const cells = [];
            wb.eachSheet(ws => ws.eachRow(r => r.eachCell(c => cells.push(String(c.value ?? '')))));
            const excelLeaks = cells.filter(c => INTERNAL.test(c));
            console.log(`[EC074] ${download.suggestedFilename()}: ${cells.length} cells, internal ${JSON.stringify(excelLeaks)}`);
            expect(excelLeaks, 'internal buyer fields are in the supplier\'s RFX Excel').toEqual([]);
        } else {
            console.log('[EC074] the SAPP RFX page offers no Excel download');
        }
    });

    test('Award the RFX → foreclose → auto-created PR @Supplier @Award', async ({ page }) => {
        test.setTimeout(600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        await a.hoverSourcingTab();
        await a.clickQuoteRequestMenu();
        await a.openSavedSourcingEventFromListing();
        await a.forecloseRfx(data);
        await a.clickAnalysisTab();
        await a.clickAwardButton();
        await a.fillAllocatedQuantity();
        await a.clickAwardButton();
        await a.submitWorkflowSummary();
        await a.completeAwardApprovals('Approved by automation');
        await a.clickAwardBackArrow();
        await a.waitForRequisitionCode();
        await a.openRequisitionAndSaveCode();
    });

    // ── 6. PR edit → submit ────────────────────────────────────────────────────────
    test('PR edit → submit → Submitted @Supplier @PR', async ({ page }) => {
        test.setTimeout(300000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        await a.openSavedRequisition(data);
        await a.clickPrEdit();
        await a.fillPrEffectiveFromDate();
        await a.fillPrEffectiveToDate(data);
        await a.selectPrPurchaseType(data);
        await a.selectPrInwardRequiredYes();
        await a.selectPrInwardMatchingQuantity();
        await a.submitPr();
        await a.assertPrSubmitted();
        await a.saveRequisitionCode();
    });

    // ── 7. PR → PRC → PO ─────────────────────────────────────────────────────────
    test('Submitted PR → PRC (Processed) → PO (Completed) @Supplier @PRC @PO', async ({ page }) => {
        test.setTimeout(900000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        await a.openSavedRequisition(data);
        await a.waitForPrStatus('Processed');
        await a.waitForPrStatus('Completed');
    });

    // ── 8. PO approve → [SAPP] Accept PO → [CAPP] Create GRN → Inwarded ────────────
    // GRN is a buyer-side action: the SAPP supplier Create menu offers only
    // Invoice / Request Advance (no GRN), so the goods receipt is created in CAPP.
    // The supplier still accepts the PO in SAPP first.
    test('PO approve → [SAPP] Accept PO → [CAPP] Create GRN → Inwarded @Supplier @SAPP @GRN', async ({ page }) => {
        test.setTimeout(900000);
        const a = new NSEFoundationActions(page);
        const s = new SupplierPortalActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        // CAPP: open the PO (via PR → PRC conversion) and approve it so it is sent
        // to the supplier. openPoFromConversionViewInNewTab saves savedPurchaseOrder.
        await a.openSavedRequisition(data);
        await a.clickPrTransactionsTab();
        await a.expandPrConversionsSection();
        await a.openPrcFromConversions();
        await a.openPoFromConversionViewInNewTab();
        await a.approvePoUntilSubmitted('Approved by automation');
        await a.takeScreenshot('po_approved_for_supplier');

        // SAPP: the PO now shows as Submitted → the supplier Accepts it.
        await s.openPoListing();
        await s.openSavedPoFromListing();
        await s.acceptPo();
        await s.takeScreenshot('sapp_po_accepted');

        // CAPP: the buyer creates the GRN (Stock Inward) against the PO, then
        // approves the Stock Inward workflow until Inwarded.
        await a.openSavedPurchaseOrder(data);
        await a.clickPoCreateGrn();
        await a.submitSelectPoItemsPopup();
        await a.takeScreenshot('grn_create_page');
        await a.fillGrnGeneralDetails(data);
        await a.fillGrnDocumentDetails(data);
        await a.assertGrnReceivedMatchesPoQty();
        await a.takeScreenshot('grn_filled');
        await a.submitGrn();
        await a.saveGrnCode();
        await a.approveGrnUntilInwarded('Approved by automation');
        await a.assertGrnInwarded();
        await a.takeScreenshot('grn_inwarded');
    });

    // ── 9. [SAPP] Create Invoice → [CAPP] review → approve until Pending Sync ──────
    test('[SAPP] Create Invoice for PO → [CAPP] review → Pending Sync @Supplier @SAPP @Invoice', async ({ page }) => {
        test.setTimeout(900000);
        const a = new NSEFoundationActions(page);
        const s = new SupplierPortalActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        // SAPP: open the PO → Accept → Create → Invoice → fill the form → Submit.
        // The invoice lands in CAPP as Pending Review; createInvoiceFromPo saves
        // savedInvoice (code + CAPP url) so the CAPP steps below open the right one.
        await s.openPoListing();
        await s.openSavedPoFromListing();
        await s.acceptPo();
        await s.createInvoiceFromPo(data);
        await s.takeScreenshot('sapp_invoice_created');

        // CAPP: open the invoice, review the Pending-Review doc, then approve the
        // workflow until Pending Sync.
        await a.openSavedInvoice(data);
        await s.reviewAndSubmitPendingReview('INV');
        await a.approveInvoiceUntilPendingSync('Approved by automation');
        await a.assertInvoicePendingSync();
        await a.takeScreenshot('invoice_pending_sync');
    });

    // EC-124 (edge-case sheet): an invoice created on SAPP carries the PO's
    // BRF Description (a bug fixed 2026-07-21 — regression guard).
    test('A SAPP-created invoice carries the PO\'s BRF Description @EdgeCase @Supplier @SAPP @Invoice @BRF @EC124', async ({ page }) => {
        test.setTimeout(300000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        await a.openSavedPurchaseOrder(data);
        const poBrf = (await a.readInvoiceFiguresText(['BRF - Description']))['BRF - Description'];
        await a.openSavedInvoice(data);
        const invBrf = (await a.readInvoiceFiguresText(['BRF - Description']))['BRF - Description'];
        console.log(`[EC124] PO BRF "${poBrf}" | SAPP invoice BRF "${invBrf}"`);
        expect(poBrf, 'the PO shows no BRF Description').toBeTruthy();
        expect(invBrf, 'the SAPP-created invoice lost the PO\'s BRF Description').toBe(poBrf);
    });

    // ── 10. Acknowledge → Accounted ───────────────────────────────────────────────
    test('Acknowledge the Pending Sync invoice via API → Accounted @Supplier @Ack', async ({ page }) => {
        test.setTimeout(180000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });

        await a.acknowledgeInvoice(data);
        await a.openSavedInvoice(data);
        await a.assertInvoiceAccounted();
        await a.takeScreenshot('invoice_accounted');
    });

    // Payments intentionally excluded — known payment-creation bug.
});

// ── Edge cases (sheet 2026-12-08) on the supplier portal ─────────────────────

// EC-118: an invoice the supplier raised on SAPP is rejected in CAPP with
// remarks; the supplier must see those remarks on SAPP.
test.describe.serial('SAPP invoice rejected with remarks', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });
    const REMARKS = `EC-118 rejected: wrong invoice date ${Date.now() % 100000}`;

    test('Rejection remarks reach the supplier on SAPP @EdgeCase @Supplier @SAPP @Invoice @Reject @EC118', async ({ page }) => {
        test.setTimeout(3600000);
        const a = new NSEFoundationActions(page);
        const s = new SupplierPortalActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        await buildToGrnViaSapp(a, s, data);

        await s.openPoListing();
        await s.openSavedPoFromListing();
        await s.createInvoiceFromPo(data);
        const code = a.getSavedInvoiceCode();

        await a.openApp(data);
        await a.openSavedInvoice(data);
        await a.rejectCappDoc(REMARKS, 'EC118');

        await s.openSappModule('Invoices');
        const search = page.getByPlaceholder(/Search with Code/i).first();
        await search.fill(code);
        await page.waitForTimeout(5000);
        await page.locator('tbody tr', { hasText: code }).first().locator('a, td').first().click();
        await page.waitForTimeout(10000);
        const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
        console.log(`[EC118] SAPP view of ${code}: ${body.slice(0, 600)}`);
        expect(body, `the supplier cannot see the rejection remarks on ${code}`).toContain(REMARKS);
    });
});

test.describe('SAPP listings', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    // EC-154: a supplier working with several NSE entities sees an Entity column,
    // with a filter, on its listings. nsehg01@mail.com is on NSEIL and NSEF.
    test('A multi-entity supplier sees an Entity column with a filter @EdgeCase @Supplier @SAPP @Entity @EC154', async ({ browser }) => {
        test.setTimeout(300000);
        const sapp = await sappAuctionActions.login(browser, 'nsehg01@mail.com');
        const page = sapp.page;
        const s = new SupplierPortalActions(page);
        try {
            for (const module of ['Purchase Orders', 'Invoices']) {
                await s.openSappModule(module).catch(() => s.openSappModule(module.replace(/s$/, '')));
                await page.waitForTimeout(5000);
                const heads = (await page.locator('thead th').allInnerTexts()).map(h => h.trim());
                console.log(`[EC154] ${module} columns: ${JSON.stringify(heads)}`);
                // SAPP labels the NSE entity column "Customer" (NSEIL / National Stock Exchange ...).
                const i = heads.findIndex(h => /entity|customer/i.test(h));
                expect(i, `${module} listing has no Entity/Customer column`).toBeGreaterThanOrEqual(0);
                const cells = await page.locator(`tbody tr td:nth-child(${i + 1})`).allInnerTexts();
                const entities = new Set(cells.map(c => c.trim().split(/\s|-/)[0]).filter(Boolean));
                console.log(`[EC154] ${module} entities on page 1: ${JSON.stringify([...entities])}`);
                expect(entities.size, `${module} listing shows only one entity`).toBeGreaterThanOrEqual(2);
                const th = page.locator('thead th').nth(i);
                // The funnel is an icon image/span, not an svg/button (2026-12-11).
                const filter = th.locator('img, svg, button, [role="button"], [class*="filter"], [class*="anticon"]').first();
                expect(await filter.count(), `${module} Entity column has no filter`).toBeGreaterThan(0);
            }
        } finally { await sapp.close(); }
    });
});

