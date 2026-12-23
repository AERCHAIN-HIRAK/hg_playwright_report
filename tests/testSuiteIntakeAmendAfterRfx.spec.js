import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// Amending an Intake that already has an RFX (edge-case sheet 2026-12-08):
//   EC-063 / EC-062 (partly converted)  line 1 sent to an RFX → on Amend that
//          line is locked, line 2 can still change, and the amend goes through
//   EC-062 (fully converted)            line 2 sent too → nothing can be amended
// Rule from the user (2026-12-10): a line item already converted cannot be amended.
// ─────────────────────────────────────────────────────────────────────────────

const ROW_QTY = 50;

test.describe.serial('Intake amend after RFX conversion', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 950 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'IntakeAmendAfterRfx' });
        await page?.close();
    });

    /** Convert only `line` of the saved intake to an RFX, released. `checkbox` is
     *  the line's position among the overview's checkboxes: a line already in an
     *  RFX has none, so once line 1 is converted line 2 is the 1st checkbox. */
    const convertLine = async (line, checkbox = line) => {
        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        await a.selectIntakeLineItems([checkbox], 'EC062');
        await a.clickIntakeProcess();
        await a.clickSendForSourcing();
        await a.expandSourcingSections();
        await a.selectSourcingPaymentTerms();
        await a.fillSourcingCommercialBidDueDate(data);
        await a.fillSourcingTechnicalBidDueDate(data);
        await a.fillSourcingExpectedDeliveryDate(data);
        await a.addSourcingSupplier(data);
        await a.submitSourcingEvent();
        await a.saveSourcingEventCode();
        await a.approveSourcingUntilReleased();
    };

    test('After one line goes to an RFX, Amend locks that line but not the other @EdgeCase @Intake @Amend @RFX @EC063 @EC062', async () => {
        test.setTimeout(3600000);
        await a.openApp(data);

        // CXO → Intake with two lines → Released.
        await a.clickCxoTab();
        await a.assertCxoListingPage();
        await a.clickCreateCxo();
        await a.assertCxoCreatePage();
        await a.createAndReleaseCxo(data);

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
        await a.fillIntakeLineItem(data, { qty: ROW_QTY });
        await a.addIntakeLineRow();
        await page.waitForTimeout(1500);
        await a.fillIntakeLineItemRow(data, { row: 2, qty: ROW_QTY, addressIndex: 0, tag: 'EC062' });
        await a.fillIntakePotentialSuppliers(data);
        await a.submitIntake();
        await a.completeIntakeSubmissionPopup();
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();

        // Line 1 only → RFX.
        await convertLine(1);

        // Amend: line 1 locked, line 2 editable, and the amend goes through.
        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        const form = await a.openIntakeAmendForm();
        expect(form.offered, `Amend not offered on a partly converted intake: ${JSON.stringify(form.items)}`).toBe(true);
        await a.expandIntakeSections();   // the amend form opens with every section collapsed
        // Try a LOWER qty: the two lines already fill the ₹2,00,000 CXO, so a raise
        // could never be submitted ("CXO … amount is consumed", QA 2026-12-18) and
        // would muddle "is the line editable" with "does it fit the CXO".
        const line1 = await a.tryEditIntakeRowQty(1, ROW_QTY - 10);
        const line2 = await a.tryEditIntakeRowQty(2, ROW_QTY - 10);
        expect(line1.editable, `the converted line 1 took a new qty (${line1.before} → ${line1.after})`).toBe(false);
        expect(line2.editable, `the unconverted line 2 would not take a new qty (${line2.before} → ${line2.after})`).toBe(true);
        await a.submitIntakeViaWorkflowPopup();
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
    });

    test('Once every line is in an RFX, no line can be amended @EdgeCase @Intake @Amend @RFX @EC062', async () => {
        test.setTimeout(1800000);
        await convertLine(2, 1);   // line 1 is already in an RFX → only line 2 has a checkbox

        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        const form = await a.openIntakeAmendForm();
        if (!form.offered) {
            console.log(`[EC062] fully converted intake offers no Amend: ${JSON.stringify(form.items)}`);
            return;   // refusing the amend outright satisfies the rule
        }
        await a.expandIntakeSections();   // the amend form opens with every section collapsed
        for (const row of [1, 2]) {
            const r = await a.tryEditIntakeRowQty(row, ROW_QTY + 20);
            expect(r.editable, `converted line ${row} took a new qty (${r.before} → ${r.after})`).toBe(false);
        }
    });
});
