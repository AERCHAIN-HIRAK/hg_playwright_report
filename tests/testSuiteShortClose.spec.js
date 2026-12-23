import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { v3DetailActions } from '../pages/v3DetailActions';
import v3data from '../pages/V3ListingData.json';
import nsefData from '../pages/NSEFoundationData.json';
import { buildToPoViaCapp } from '../pages/chainBuilders';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// PO Short Close — S62, S63, EC101
//
//   S62: a PO can be Short Closed after a partial-quantity GRN
//   S63: a PO can be Short Closed after a partial-quantity GRN AND a
//        partial-quantity invoice
//
// QA (2026-09-01): "PO can be short closed if partial quantity GRN is created
// and partial quantity invoice also". The Short Close button sits in the PO
// header while the PO is In Progress (part of it received). Confirmed by the
// user 2026-12-22 on PO-NSEFN-26-780: GRN 50 of 100 + invoice 50 → "In Progress".
//
// Each test BUILDS its own PO (user, 2026-12-22). The old S62 scanned UAT for a
// leftover partly-received PO and skipped once those were used up (18 Dec), and it
// never made the invoice S63 asks for.
// ─────────────────────────────────────────────────────────────────────────────

const PO_QTY = Number(nsefData.intake.itemQty);   // 100
const HALF = Math.floor(PO_QTY / 2);               // 50

/** CXO → … → PO (approved) → GRN for HALF → Inwarded. Leaves `a` on the PO tab. */
async function buildHalfReceivedPo(a, tag) {
    await a.openApp(nsefData);
    await buildToPoViaCapp(a, nsefData);
    await a.openSavedPurchaseOrder(nsefData);
    await a.clickPoCreateGrn();
    await a.submitSelectPoItemsPopup();
    await a.fillGrnGeneralDetails(nsefData);
    await a.fillGrnDocumentDetails(nsefData);
    await a.setGrnReceivedQty(HALF);
    await a.submitGrn();
    await a.saveGrnCode();
    await a.approveGrnUntilInwarded('Approved by automation');
    await a.assertGrnInwarded();
    console.log(`[${tag}] PO of ${PO_QTY} received ${HALF} (GRN Inwarded)`);
}

/** Short close the saved PO and assert the undelivered balance is closed. */
async function shortCloseAndAssert(a, tag) {
    const po = new v3DetailActions(a.page, v3data.modules.purchaseOrder);
    await a.openSavedPurchaseOrder(nsefData);
    await po.waitForDetailLoaded();
    expect(await po.hasShortCloseButton(), `[${tag}] a half-received PO should offer Short Close`).toBeTruthy();
    const header = await po.readHeaderStatus();
    console.log(`[${tag}] PO status before short close: "${header}"`);
    expect(header, `[${tag}] a half-received PO should be In Progress`).toMatch(/in[- ]progress/i);
    const before = await po.getShortClosedQty();
    const status = await po.shortClosePo(`${tag} short close by automation`);
    console.log(`[${tag}] short close responded ${status}`);
    if (status !== null) expect(status, `short close returned HTTP ${status}`).toBeLessThan(400);

    // Assert on the LINE ITEMS: the header status can legitimately stay as it was
    // after a short close (PO-NSEFN-26-209).
    await a.page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
    await po.waitForDetailLoaded();
    await a.page.waitForTimeout(6000);
    const after = await po.getShortClosedQty();
    console.log(`[${tag}] short-closed qty ${before} → ${after}`);
    expect(after - before, `[${tag}] the unreceived ${PO_QTY - HALF} should be short closed`).toBe(PO_QTY - HALF);
    expect(await po.hasShortCloseButton(), `[${tag}] Short Close is still offered after the short close`).toBeFalsy();
}

test.describe('Purchase Order — Short Close', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('an In Progress PO (partial GRN) can be short closed @PO @ShortClose @S62', async ({ page }) => {
        test.setTimeout(5400000);
        const dataSnapshot = snapshotFixtures();
        try {
            await page.setViewportSize({ width: 1800, height: 900 });
            const a = new NSEFoundationActions(page);
            await buildHalfReceivedPo(a, 'S62');
            await shortCloseAndAssert(a, 'S62');
        } finally {
            restoreFixtures(dataSnapshot, { tag: 'ShortClose-S62' });
        }
    });

    test('a PO with a partial GRN and a partial invoice can be short closed @PO @ShortClose @Invoice @S63', async ({ page }) => {
        test.setTimeout(5400000);
        const dataSnapshot = snapshotFixtures();
        try {
            await page.setViewportSize({ width: 1800, height: 900 });
            const a = new NSEFoundationActions(page);
            await buildHalfReceivedPo(a, 'S63');

            // Partial invoice: HALF against the HALF GRN, through to Pending Sync.
            await a.openSavedPurchaseOrder(nsefData);
            await a.clickPoCreateInvoice();
            await a.submitSelectPoItemsForInvoice();
            await a.confirmInvoiceCreation();
            await a.uploadInvoiceDocument(nsefData);
            await a.fillInvoiceDetails(nsefData);
            await a.setInvoiceGeneralDetailsNo();
            await a.setInvoiceQty(HALF);
            await a.matchGrnInItemMatching();
            await a.ensureInvoiceQty(HALF);
            await a.submitInvoice();
            await a.saveInvoiceCode();
            const inv = a.getSavedInvoiceCode();
            expect(inv, 'the partial invoice produced no code').toBeTruthy();
            const cleared = await a.submitInvoiceReviewStage('S63', { rematchGrn: false, qty: HALF });
            expect(cleared, `${inv} could not clear the review stage`).toBeTruthy();
            await a.approveInvoiceUntilPendingSync('Approved by automation', { acceptSyncFailed: true });
            await a.assertInvoiceReadyForAck();
            console.log(`[S63] partial invoice ${inv} for ${HALF} is Pending Sync`);

            await shortCloseAndAssert(a, 'S63');
        } finally {
            restoreFixtures(dataSnapshot, { tag: 'ShortClose-S63' });
        }
    });

    // EC-101: after a short close the closed balance cannot be received — the
    // Create dropdown's GRN option is disabled (user, 2026-12-10). Built, not
    // searched for: a short-closed PO leaves In Progress, so the listing scan
    // found none (2026-12-11). PO → GRN for half → Short Close → Create menu.
    test('after a short close the GRN option is disabled in Create @EdgeCase @PO @ShortClose @GRN @EC101', async ({ page }) => {
        test.setTimeout(5400000);
        const dataSnapshot = snapshotFixtures();
        try {
            const a = new NSEFoundationActions(page);
            await page.setViewportSize({ width: 1800, height: 900 });
            await a.openApp(nsefData);
            await buildToPoViaCapp(a, nsefData);
            const po = new v3DetailActions(a.page, v3data.modules.purchaseOrder);  // the chain moved `a` to the PO's new tab
            const half = Math.floor(Number(nsefData.intake.itemQty) / 2);

            await a.openSavedPurchaseOrder(nsefData);
            await a.clickPoCreateGrn();
            await a.submitSelectPoItemsPopup();
            await a.fillGrnGeneralDetails(nsefData);
            await a.fillGrnDocumentDetails(nsefData);
            await a.setGrnReceivedQty(half);
            await a.submitGrn();
            await a.saveGrnCode();
            await a.approveGrnUntilInwarded('Approved by automation');
            await a.assertGrnInwarded();

            await a.openSavedPurchaseOrder(nsefData);
            await po.waitForDetailLoaded();
            expect(await po.hasShortCloseButton(), 'a half-received PO should offer Short Close').toBeTruthy();
            const status = await po.shortClosePo('EC-101 short close after a partial GRN');
            if (status !== null) expect(status, `short close returned HTTP ${status}`).toBeLessThan(400);
            await a.page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
            await po.waitForDetailLoaded();
            await a.page.waitForTimeout(6000);
            expect(await po.getShortClosedQty(), 'no short-closed qty after the short close').toBeGreaterThan(0);

            const menu = await a.readPoCreateMenu();
            const grn = menu.find(i => /grn|inward/i.test(i.label));
            console.log(`[EC101] Create menu after short close ${JSON.stringify(menu)}`);
            expect(grn, `Create menu has no GRN entry at all: ${JSON.stringify(menu)}`).toBeTruthy();
            expect(grn.disabled, 'the PO is short closed but GRN is still enabled').toBe(true);
        } finally {
            restoreFixtures(dataSnapshot, { tag: 'ShortClose-EC101' });
        }
    });
});
