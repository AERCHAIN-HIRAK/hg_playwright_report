import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToPoViaCapp } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// Inward Required / Inward Matching Criterion, both chosen at PR edit
// (user, 2026-12-09) — edge-case sheet 2026-12-08:
//   EC-103 (No)   a PO with Inward Required = No is invoiced without any GRN
//                 (the Yes half is in testSuitePoGrnEdgeCases)
//   EC-104        a Value-matched PO's invoice clears matching on its amount
//   EC-114        invoices on a Value-matched PO cannot add up past its value
// ─────────────────────────────────────────────────────────────────────────────

const PRICE = parseFloat(data.intake.itemSuggestedPrice);   // 2000
const PO_VALUE = 100 * PRICE;                               // 200000

let dataSnapshot = null;
test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'PoInwardMatching' }); });

/** PO › Create › Invoice form, filled up to Submit at `qty`. */
async function fillPoInvoice(a, qty, { matchGrn = true } = {}) {
    await a.openSavedPurchaseOrder(data);
    await a.clickPoCreateInvoice();
    await a.submitSelectPoItemsForInvoice();
    await a.confirmInvoiceCreation();
    await a.uploadInvoiceDocument(data);
    await a.fillInvoiceDetails(data);
    await a.setInvoiceGeneralDetailsNo();
    await a.setInvoiceQty(qty);
    if (matchGrn) {
        await a.matchGrnInItemMatching();
        await a.ensureInvoiceQty(qty);
    }
}

test.describe('Inward Required = No', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('A PO with Inward Required = No is invoiced without a GRN @EdgeCase @PO @Inward @Invoice @EC103', async ({ page }) => {
        test.setTimeout(3600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        await buildToPoViaCapp(a, data, { inwardRequired: 'No' });
        const po = a.getSavedPurchaseOrder();

        await a.openSavedPurchaseOrder(data);
        await expect(a.page.getByText('Inward Required', { exact: true }).first(), 'PO view has no Inward Required field').toBeVisible({ timeout: 120000 });
        const menu = await a.readPoCreateMenu();
        const invoice = menu.find(i => /invoice/i.test(i.label));
        expect(invoice && !invoice.disabled, `${po.code} (Inward = No) does not offer Invoice: ${JSON.stringify(menu)}`).toBe(true);

        await fillPoInvoice(a, '100', { matchGrn: false });
        await a.submitInvoice();
        await a.saveInvoiceCode();
        expect(a.page.url(), 'the invoice without a GRN was not created').toMatch(/\/invoices\/\d+/);
        console.log(`[EC103] ${po.code} invoiced without a GRN → ${a.getSavedInvoiceCode()}`);
    });
});

test.describe.serial('Inward Matching = Value', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let page, a;
    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => { await page?.close(); });

    test('An invoice on a Value-matched PO clears matching on its amount @EdgeCase @PO @Matching @Invoice @EC104', async () => {
        test.setTimeout(5400000);
        await a.openApp(data);
        await buildToPoViaCapp(a, data, { matching: 'value' });
        page = a.page;  // the chain moved `a` to the PO's new tab
        await a.openSavedPurchaseOrder(data);
        await expect(page.getByText(/^Value$/i).first(), 'the PO does not show Value as its matching criterion').toBeVisible({ timeout: 120000 });

        await a.clickPoCreateGrn();
        await a.submitSelectPoItemsPopup();
        await a.fillGrnGeneralDetails(data);
        await a.fillGrnDocumentDetails(data);
        await a.submitGrn();
        await a.saveGrnCode();
        await a.approveGrnUntilInwarded('Approved by automation');
        await a.assertGrnInwarded();

        // Invoice 1: 60 of 100 → ₹1,20,000, through review to Pending Sync.
        await fillPoInvoice(a, '60');
        await a.submitInvoice();
        await a.saveInvoiceCode();
        const cleared = await a.submitInvoiceReviewStage('EC104', { rematchGrn: false, qty: '60' });
        expect(cleared, 'the Value-matched invoice could not clear review').toBeTruthy();
        await a.approveInvoiceUntilPendingSync('Approved by automation', { acceptSyncFailed: true });
        await a.assertInvoiceReadyForAck();
    });

    test('Invoices on a Value-matched PO cannot add up past its value @EdgeCase @PO @Matching @Invoice @EC114', async () => {
        test.setTimeout(1800000);
        // Invoice 2: 50 more → ₹2,20,000 in all on a ₹2,00,000 PO.
        await fillPoInvoice(a, '50');
        const before = page.url();
        await a.submitInvoice().catch(e => console.log(`[EC114] submit stopped: ${e.message.split('\n')[0]}`));
        await page.waitForTimeout(6000);
        const created = /\/invoices\/\d+/.test(page.url()) && page.url() !== before;
        if (!created) return;   // refused at create

        // Created: the review stage must refuse it.
        await a.saveInvoiceCode();
        const cleared = await a.submitInvoiceReviewStage('EC114', { rematchGrn: true, qty: '50' });
        expect(cleared, `invoices totalling ${PO_VALUE + 20000} on a ${PO_VALUE} PO went through review`).toBeFalsy();
    });
});
