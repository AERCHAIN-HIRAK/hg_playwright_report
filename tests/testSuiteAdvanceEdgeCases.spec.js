import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToPoViaCapp } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// PO advance edge cases (edge-case sheet 2026-12-08), all on ONE PO of
// qty 100 × ₹2,000 = ₹2,00,000:
//
//   A1 ₹50,000  → Accounted → cancel needs a reason (EC-142) → Cancelled
//   A2 ₹60,000 + A3 ₹1,40,000 = the PO value exactly → accepted, +₹1 refused (EC-135)
//   A2 paid → no Cancel on a Paid advance (EC-142)
//   GRN 100 → invoice 1 qty 20 (₹40,000) → only the PAID A2 is drawn (EC-137),
//            A2 Partially Utilised, A3 untouched (EC-138)
//   A3 paid → invoice 2 qty 80 (₹1,60,000) draws A2's ₹20,000 + A3's ₹1,40,000 (EC-139)
//   EC-144 (cancel an advance-settled invoice) REMOVED 2026-12-18: per QA, an
//   invoice with any paid amount — advance adjustment, direct payment or TDS —
//   offers no Cancel, so the scenario cannot occur.
//
// Serial: every step needs the state the previous one left.
// ─────────────────────────────────────────────────────────────────────────────

test.describe.serial('PO advance edge cases on one PO', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    const PO_VALUE = 200000, PRICE = 2000;
    const A1 = 50000, A2 = 60000, A3 = PO_VALUE - A2;   // A2 + A3 = PO value
    const INV1_QTY = 20, INV2_QTY = 80;

    let dataSnapshot = null;
    let page, a, poCode;
    const adv = {};          // name → { id, code }

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'AdvanceEdgeCases' });
        await page?.close();
    });

    /** Request an advance on the PO, open it, review it to Accounted. */
    const advanceToAccounted = async (name, amount) => {
        await a.openSavedPurchaseOrder(data);
        await a.requestPoAdvance(amount);
        adv[name] = await a.openAdvanceForPo(poCode, Object.values(adv).map(x => x.code));
        await a.reviewAdvance();
        await a.assertAdvanceStatus(adv[name].id, 'Accounted');
    };

    /** PO invoice for `qty` against the full GRN, taken to Accounted. */
    const invoiceToAccounted = async (qty, n) => {
        await a.openSavedPurchaseOrder(data);
        await a.clickPoCreateInvoice();
        await a.submitSelectPoItemsForInvoice();
        await a.confirmInvoiceCreation();
        await a.uploadInvoiceDocument(data);
        await a.fillInvoiceDetails(data);
        await a.setInvoiceGeneralDetailsNo();
        await a.setInvoiceQty(qty);
        await a.matchGrnInItemMatching();
        await a.ensureInvoiceQty(qty);
        await a.submitInvoice();
        await a.saveInvoiceCode();
        const cleared = await a.submitInvoiceReviewStage('ADV-EC', { rematchGrn: n > 1, qty });
        expect(cleared, `invoice ${n} could not clear the review stage`).toBeTruthy();
        await a.approveInvoiceUntilPendingSync('Approved by automation', { acceptSyncFailed: true });
        await a.assertInvoiceReadyForAck();
        await a.acknowledgeInvoice(data);
        await a.openSavedInvoice(data);
        await a.assertInvoiceAccounted();
        const figs = await a.waitForInvoicePaymentFigures(180000, {
            labels: ['Invoice Amount', 'Paid Amount'], ready: f => f['Paid Amount'].value > 0,
        });
        console.log(`[ADV-EC] invoice ${n} ${a.getSavedInvoiceCode()}: ${JSON.stringify(figs)}`);
        return figs;
    };

    test('An Accounted advance can be cancelled only with a reason @EdgeCase @Advance @EC142', async () => {
        test.setTimeout(3600000); // 60 min — CXO → PO chain, then one advance
        await a.openApp(data);
        await buildToPoViaCapp(a, data);
        page = a.page;  // the chain moved `a` to the PO's new tab
        poCode = a.getSavedPurchaseOrder().code;

        await advanceToAccounted('A1', A1);
        await a.assertAdvanceCancelNeedsReason();
        await a.cancelAdvance('Edge case EC-142: cancel while Accounted');
        await a.assertAdvanceStatus(adv.A1.id, 'Cancelled');
    });

    test('Advances may add up to the PO value exactly, not a rupee more @EdgeCase @Advance @EC135', async () => {
        test.setTimeout(1800000);
        // A1 is Cancelled, so it must not count toward the ceiling.
        await advanceToAccounted('A2', A2);
        await advanceToAccounted('A3', A3);

        await a.openSavedPurchaseOrder(data);
        const reason = await a.requestPoAdvanceExpectingRefusal(1);
        expect(String(reason), 'refusal should name the PO value').toMatch(/exceeds PO value/i);
    });

    test('A Paid advance offers no Cancel @EdgeCase @Advance @EC142', async () => {
        test.setTimeout(900000);
        await a.assertAdvanceStatus(adv.A2.id, 'Accounted');
        await a.payAdvance(A2);
        await a.assertAdvanceStatus(adv.A2.id, 'Paid');
        await a.assertAdvanceHasNoCancel(adv.A2.id);
    });

    test('An invoice draws only on PAID advances, not Accounted ones @EdgeCase @Advance @EC137', async () => {
        test.setTimeout(3600000);
        // Full GRN once; both invoices match against it.
        await a.openSavedPurchaseOrder(data);
        await a.clickPoCreateGrn();
        await a.submitSelectPoItemsPopup();
        await a.fillGrnGeneralDetails(data);
        await a.fillGrnDocumentDetails(data);
        await a.assertGrnReceivedMatchesPoQty();
        await a.submitGrn();
        await a.saveGrnCode();
        await a.approveGrnUntilInwarded('Approved by automation');
        await a.assertGrnInwarded();

        const figs = await invoiceToAccounted(INV1_QTY, 1);
        expect(figs['Paid Amount'].value, 'invoice 1 paid from the Paid advance A2 only')
            .toBe(INV1_QTY * PRICE);
        await a.assertAdvanceStatus(adv.A3.id, 'Accounted');   // unpaid A3 untouched
    });

    test('An invoice smaller than the advance leaves it Partially Utilised @EdgeCase @Advance @EC138', async () => {
        test.setTimeout(600000);
        await a.assertAdvanceStatus(adv.A2.id, 'Partially_utilised');
    });

    test('One invoice draws on two advances, one advance spans two invoices @EdgeCase @Advance @EC139', async () => {
        test.setTimeout(3600000);
        await a.assertAdvanceStatus(adv.A3.id, 'Accounted');
        await a.payAdvance(A3);
        await a.assertAdvanceStatus(adv.A3.id, 'Paid');

        const figs = await invoiceToAccounted(INV2_QTY, 2);
        // A2 has ₹20,000 left after invoice 1, A3 ₹1,40,000 → exactly invoice 2.
        expect(figs['Paid Amount'].value, 'invoice 2 paid from A2\'s remainder plus A3')
            .toBe(INV2_QTY * PRICE);
        await a.assertAdvanceStatus(adv.A2.id, 'Utilised');
        await a.assertAdvanceStatus(adv.A3.id, 'Utilised');
    });

});

// ── EC-141: an advance in another currency cannot be mapped ─────────────────
// A Non-PO advance raised in USD and paid, then a Non-PO invoice in INR for the
// same supplier: the USD advance must not be offered (user: USD advance + INR
// invoice is enough).
test.describe('Advance currency', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
    test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'AdvanceCurrency' }); });

    test('A USD advance is not offered on an INR invoice @EdgeCase @Advance @Currency @NonPO @EC141', async ({ page }) => {
        test.setTimeout(2400000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        const nonPoData = { ...data, cxo: { ...data.cxo, transactionFlowType: 'Non-PO Based' } };
        const AMOUNT = 1000;

        await a.openApp(data);
        await a.clickCxoTab();
        await a.assertCxoListingPage();
        await a.clickCreateCxo();
        await a.assertCxoCreatePage();
        await a.createAndReleaseCxo(nonPoData);
        const cxoCode = a.getSavedCxoCode();

        await a.openAdvanceCreateDrawer();
        await a.fillAdvanceHeader(data, cxoCode, AMOUNT);
        await a.setAdvanceCurrency('USD');
        await a.addAdvanceLineItem(data, { qty: 1, price: AMOUNT });
        const adv = await a.submitAdvanceAndOpen(cxoCode);
        await expect(page.getByText(/USD/).first(), `${adv.code} is not in USD`).toBeVisible({ timeout: 120000 });
        await a.reviewAdvance();
        await a.assertAdvanceStatus(adv.id, 'Accounted');
        await a.payAdvance(AMOUNT);
        await a.assertAdvanceStatus(adv.id, 'Paid');

        await a.openNonPoInvoiceCreatePage({ direct: true });
        await a.uploadNonPoInvoiceDocument(data);
        await a.selectNonPoTemplate(data);
        await a.expandNonPoSections();
        await a.selectNonPoCxo(cxoCode);
        await a.fillNonPoBudgetCombination(data);
        await a.selectNonPoBrf(data);
        await a.fillNonPoInvoiceDetails(data);   // currency INR
        await a.addNonPoLineItem(data, { qty: '1', price: String(AMOUNT) });
        const offered = await a.readInvoiceAdvanceChoices();
        expect(offered, `USD advance ${adv.code} is offered on an INR invoice`).not.toContain(adv.code);
    });
});

