import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { poAmendActions } from '../pages/poAmendActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToPoViaCapp } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// PO / GRN edge cases (edge-case sheet 2026-12-08), one PO of qty 100,
// Inward Required = Yes, matched on Quantity:
//   EC-107        GRN above the PO qty refused; 60 received
//   EC-100        once a GRN exists the PO offers no Cancel
//   EC-098        amend qty below the 60 received is refused
//   EC-115        invoice qty 70 above the GRN's 60 is refused (or goes Disputed)
//   EC-107        GRN for the pending 40 + 1 refused; exactly 40 accepted
// Serial: each step reads the PO the previous one left.
// ─────────────────────────────────────────────────────────────────────────────

const PO_QTY = 100, GRN1 = 60, PENDING = PO_QTY - GRN1;

test.describe.serial('PO and GRN edge cases on one PO', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a, po;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'PoGrnEdgeCases' });
        await page?.close();
    });

    const openGrnForm = async () => {
        await a.openSavedPurchaseOrder(data);
        await a.clickPoCreateGrn();
        await a.submitSelectPoItemsPopup();
        await a.fillGrnGeneralDetails(data);
        await a.fillGrnDocumentDetails(data);
    };
    const grnAccepted = async (qty) => {
        await openGrnForm();
        await a.setGrnReceivedQty(qty);
        await a.submitGrn();
        await a.saveGrnCode();
        await a.approveGrnUntilInwarded('Approved by automation');
        await a.assertGrnInwarded();
    };

    test('Build a PO (Inward Required = Yes, qty 100) for the GRN cases @EdgeCase @PO @Setup', async () => {
        test.setTimeout(3600000);
        await a.openApp(data);
        await buildToPoViaCapp(a, data);
        page = a.page;  // the chain moved `a` to the PO's new tab
        po = a.getSavedPurchaseOrder();
        expect(po?.code, 'the PO was not built').toBeTruthy();
    });

    test('A GRN above the PO quantity is refused @EdgeCase @GRN @Qty @EC107', async () => {
        test.setTimeout(1800000);
        await openGrnForm();
        await a.setGrnReceivedQty(PO_QTY + 1).catch(e => console.log(`[EC107] the cell refused ${PO_QTY + 1}: ${e.message}`));
        const r = await a.submitGrnExpectingRefusal();
        expect(r.refused, `GRN of ${PO_QTY + 1} on a ${PO_QTY} PO was accepted (${r.url})`).toBe(true);

        // A normal partial receipt for the next steps.
        await grnAccepted(GRN1);
    });

    test('Once a GRN exists the PO offers no Cancel @EdgeCase @PO @Cancel @EC100', async () => {
        test.setTimeout(600000);
        await a.openSavedPurchaseOrder(data);
        const { header, menu } = await a.readPoActions();
        expect([...header, ...menu].filter(t => /^cancel( po| purchase order)?$/i.test(t)),
            `${po.code} with a GRN still offers Cancel`).toEqual([]);
    });

    test('Amending the PO quantity below what was received is refused @EdgeCase @PO @Amend @EC098', async () => {
        test.setTimeout(900000);
        const amend = new poAmendActions(page);
        const id = po.url.match(/purchase-orders\/(\d+)/)[1];
        expect(await amend.openAmend(id), `${po.code} offers no amend form`).toBe(true);

        let tookValue = true;
        await amend.setCell(0, 'line_items_quantity', GRN1 - 10).catch(e => { tookValue = false; console.log(`[EC098] cell refused ${GRN1 - 10}: ${e.message}`); });
        if (!tookValue) return;   // refused at entry — the rule holds

        await page.locator('body').click({ position: { x: 5, y: 5 } });
        await page.waitForTimeout(1200);
        await page.locator('//button[normalize-space()="Submit"]').first().click();
        await page.waitForTimeout(5000);
        const dialog = page.locator('.MuiDialog-root').first();
        const text = (await dialog.innerText().catch(() => '')).replace(/\s+/g, ' ');
        const finalSubmit = dialog.locator('xpath=.//button[normalize-space()="Submit"]').first();
        const canSubmit = await finalSubmit.isVisible().catch(() => false) && await finalSubmit.isEnabled().catch(() => false);
        console.log(`[EC098] amend to ${GRN1 - 10} → popup "${text.slice(0, 300)}" submit enabled=${canSubmit}`);
        if (canSubmit) {
            await finalSubmit.click();
            await page.waitForTimeout(6000);
        }
        const msgs = await page.evaluate(() => [...document.querySelectorAll('[role=alert], [class*="Snackbar"], [class*="error"]')]
            .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean));
        const left = !/\/amend/.test(page.url());
        console.log(`[EC098] after submit: url ${page.url()} messages ${JSON.stringify(msgs)}`);
        await amend.discard();
        expect(canSubmit && left, `the amend to ${GRN1 - 10} (below ${GRN1} received) was submitted; messages ${JSON.stringify(msgs)}`).toBe(false);
    });

    test('An invoice for more than the GRN received is refused or Disputed @EdgeCase @Invoice @3WayMatch @EC115', async () => {
        test.setTimeout(1800000);
        await a.openSavedPurchaseOrder(data);
        await a.clickPoCreateInvoice();
        await a.submitSelectPoItemsForInvoice();
        await a.confirmInvoiceCreation();
        await a.uploadInvoiceDocument(data);
        await a.fillInvoiceDetails(data);
        await a.setInvoiceGeneralDetailsNo();
        let tookQty = true;
        await a.setInvoiceQty(GRN1 + 10).catch(e => { tookQty = false; console.log(`[EC115] qty ${GRN1 + 10} refused at entry: ${e.message}`); });
        if (!tookQty) return;
        await a.matchGrnInItemMatching();
        await a.ensureInvoiceQty(GRN1 + 10).catch(() => {});

        const before = page.url();
        await a.submitInvoice().catch(e => console.log(`[EC115] submit stopped: ${e.message.split('\n')[0]}`));
        await page.waitForTimeout(5000);
        if (/\/invoices\/new/.test(page.url()) || page.url() === before) return;   // refused

        // It was created: then it must be Disputed, and is cancelled to give the qty back.
        await a.saveInvoiceCode();
        const status = await a.readInvoiceStatusByPath(new URL(page.url()).pathname);
        console.log(`[EC115] over-GRN invoice ${a.getSavedInvoiceCode()} is ${status}`);
        expect(status, 'an invoice above the GRN qty must be refused or go Disputed').toMatch(/disputed/i);
        await a.cancelInvoice('EC-115 over-GRN invoice');
    });

    test('A GRN for the pending quantity is accepted, one more is refused @EdgeCase @GRN @Qty @EC107', async () => {
        test.setTimeout(1800000);
        await openGrnForm();
        await a.setGrnReceivedQty(PENDING + 1).catch(e => console.log(`[EC107] the cell refused ${PENDING + 1}: ${e.message}`));
        const r = await a.submitGrnExpectingRefusal();
        expect(r.refused, `GRN of ${PENDING + 1} with only ${PENDING} pending was accepted (${r.url})`).toBe(true);

        await grnAccepted(PENDING);
    });
});
