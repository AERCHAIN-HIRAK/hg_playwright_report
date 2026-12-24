import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { NSEFoundation_Locators as L } from '../pages/NSEFoundationLocators';
import { auctionActions } from '../pages/auctionActions';
import data from '../pages/NSEFoundationData.json';
import { buildAwardToPrSubmitted } from '../pages/chainBuilders';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// EC-093 — one RFX whose two lines carry different addresses.
// Corrected by the user 2026-12-22: the award makes ONE PR, not two (the old
// "two PRs" expectation was wrong). Line 1 uses Mumbai Exchange for delivery AND
// billing, line 2 uses sezBILLINGadd for both. The single PR is edited and
// submitted; the question is how many POs its auto-conversion creates.
// ─────────────────────────────────────────────────────────────────────────────

const ROW_QTY = 50;

test.describe('One RFX, two delivery + billing addresses → one PR → auto PO(s)', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
    test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'RfxTwoAddressAward' }); });

    test('One RFX with lines on two delivery + billing addresses → one PR → edit+submit → auto PO(s) @EdgeCase @RFX @Award @PR @PO @EC093', async ({ page }) => {
        test.setTimeout(3600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 950 });
        await a.openApp(data);

        await a.clickCxoTab();
        await a.assertCxoListingPage();
        await a.clickCreateCxo();
        await a.assertCxoCreatePage();
        await a.createAndReleaseCxo(data);

        // Intake: the same item on two lines that differ in BOTH delivery and billing
        // address (user, 2026-12-22: delivery alone gave one PR).
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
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
        await page.waitForTimeout(1500);
        await a.fillIntakeLineItemRow(data, { row: 1, qty: ROW_QTY, addressName: 'Mumbai', billingName: 'Mumbai', tag: 'EC093' });
        await a.addIntakeLineRow();
        await page.waitForTimeout(1500);
        await a.fillIntakeLineItemRow(data, { row: 2, qty: ROW_QTY, addressName: 'sezBILLINGadd', billingName: 'sezBILLINGadd', tag: 'EC093' });
        await a.fillIntakePotentialSuppliers(data);
        await a.submitIntake();
        await a.completeIntakeSubmissionPopup();
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();

        // BOTH lines into ONE RFX.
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

        // Quote both lines for the supplier, then foreclose.
        await a.openApp(data);
        await a.hoverSourcingTab();
        await a.clickQuoteRequestMenu();
        await a.openSavedSourcingEventFromListing();
        const price = Number(data.intake.itemSuggestedPrice);
        await new auctionActions(page).quoteRfxSupplier(a, data, 'HG Automation SUPP', [price, price]);
        await a.openApp(data);
        await a.hoverSourcingTab();
        await a.clickQuoteRequestMenu();
        await a.openSavedSourcingEventFromListing();
        await a.forecloseRfx(data);

        // Award the whole RFX → ONE auto PR → edit → submit.
        await a.clickAnalysisTab();
        await a.clickAwardButton();
        const rows = await a.fillAllocatedQuantityAllRows();
        expect(rows, 'the award grid should list both RFX lines').toBe(2);
        await a.clickAwardButton();
        await a.submitWorkflowSummary();
        await a.completeAwardApprovals('Approved by automation');
        await a.clickAwardBackArrow();
        await a.waitForRequisitionCode();
        await a.openRequisitionAndSaveCode();
        const prCode = await buildAwardToPrSubmitted(a, data, { skipAward: true });
        console.log(`[EC093] PR submitted → ${prCode}`);

        // The submitted PR auto-processes into PRC → PO(s).
        await a.waitForPrStatus(['Processed', 'Completed']);
        await a.waitForPrStatus('Completed');
        await a.openSavedRequisition(data);
        await a.clickPrTransactionsTab();
        await a.expandPrConversionsSection();
        const prcCount = await page.locator(`xpath=${L.prcCodeLink}`).count();
        const prcCodes = [...new Set((await page.locator(`xpath=${L.prcCodeLink}`).allInnerTexts()).map(t => t.trim()).filter(Boolean))];
        console.log(`[EC093] PR ${prCode} conversions: ${prcCount} PRC link(s) ${JSON.stringify(prcCodes)}`);
        await a.openPrcFromConversions();
        const { count, codes } = await a.readConversionPoCodes('EC093');
        console.log(`[EC093] RESULT — one RFX, two addresses → PR ${prCode} → ${count} auto PO(s): ${JSON.stringify(codes)}`);
        // Two addresses → two POs, confirmed as correct by QA on 2026-12-24.
        expect(count, 'the submitted PR should auto-create one PO per address').toBe(2);
    });
});
