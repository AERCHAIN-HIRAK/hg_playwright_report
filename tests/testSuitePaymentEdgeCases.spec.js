import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToGrnViaCapp, buildInvoiceToPendingSync } from '../pages/chainBuilders';
import { NSEFoundation_Locators as L } from '../pages/NSEFoundationLocators';

// ─────────────────────────────────────────────────────────────────────────────
// Payment edge cases (edge-case sheet 2026-12-08) on one Accounted PO invoice.
// Every payment goes through the UI (+ Payment drawer) — user, 2026-12-10: no
// API-driven tests. The one API call left is the invoice ACKNOWLEDGEMENT, which
// has no UI (it is how EBS reports back) and which EC-171 is about.
//
//   EC-171  acknowledged twice        → the second ack changes nothing
//   EC-129  part payment              → Payment Status partial
//   EC-131  the same UTR entered again → not counted twice
//   EC-129  the rest                  → Payment Status Paid
//   EC-130  a payment above the invoice → refused
// Serial: each step needs the invoice in the state the previous one left.
// ─────────────────────────────────────────────────────────────────────────────

test.describe.serial('Payment edge cases on one Accounted invoice', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a;
    let invoiceCode, invoiceAmount, half, partUtr;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'PaymentEdgeCases' });
        await page?.close();
    });

    const paidAmount = async () => {
        await a.openSavedInvoice(data);
        return (await a.readInvoiceFigures(['Paid Amount']))['Paid Amount'].value;
    };
    const pay = async (amount, utr) => {
        await a.openSavedInvoice(data);
        return a.payInvoiceViaUi(amount, utr);
    };

    test('Acknowledging the same invoice twice changes nothing the second time @EdgeCase @Payment @Ack @EC171', async () => {
        test.setTimeout(3600000); // 60 min — CXO → GRN → invoice chain
        await a.openApp(data);
        await buildToGrnViaCapp(a, data);
        await buildInvoiceToPendingSync(a, data);
        page = a.page;  // the chain moved `a` to the PO's new tab
        invoiceCode = a.getSavedInvoiceCode();

        await a.acknowledgeInvoice(data);
        await a.openSavedInvoice(data);
        await a.assertInvoiceAccounted();
        invoiceAmount = await a.readInvoiceAmount();
        half = Math.round(invoiceAmount / 2);

        const again = await a.tryAcknowledgeInvoiceCode(data, invoiceCode);
        console.log(`[EC171] second ack → HTTP ${again.status} success=${again.success} "${again.reason}"`);
        await a.openSavedInvoice(data);
        await a.assertInvoiceAccounted();
        expect(await paidAmount(), 'a repeated ack must not book anything').toBe(0);
    });

    test('A part payment leaves the invoice partly paid @EdgeCase @Payment @EC129', async () => {
        test.setTimeout(600000);
        partUtr = 'UTR' + Date.now() + 'PART';
        const r = await pay(half, partUtr);
        expect(r.accepted, `part payment of ${half} refused: ${JSON.stringify(r.messages)}`).toBe(true);

        const status = await a.readInvoicePaymentStatus(invoiceCode, { ready: s => /partial/i.test(s) });
        expect(status, 'Payment Status after a part payment').toMatch(/partial/i);
        await a.openSavedInvoice(data);
        const figs = await a.waitForInvoicePaymentFigures(180000, {
            labels: ['Paid Amount'], ready: f => f['Paid Amount'].value > 0,
        });
        expect(figs['Paid Amount'].value, 'Paid Amount after the part payment').toBe(half);
    });

    test('Entering the same UTR again is not counted twice @EdgeCase @Payment @EC131', async () => {
        test.setTimeout(600000);
        const r = await pay(half, partUtr);
        console.log(`[EC131] repeated UTR ${partUtr} → accepted=${r.accepted} ${JSON.stringify(r.messages)}`);
        await page.waitForTimeout(60000);
        expect(await paidAmount(), 'a repeated UTR must not add to Paid Amount').toBe(half);
    });

    test('Paying the rest marks the invoice Paid @EdgeCase @Payment @EC129', async () => {
        test.setTimeout(600000);
        const rest = invoiceAmount - half;
        const r = await pay(rest, 'UTR' + Date.now() + 'REST');
        expect(r.accepted, `remaining payment of ${rest} refused: ${JSON.stringify(r.messages)}`).toBe(true);

        const status = await a.readInvoicePaymentStatus(invoiceCode, { ready: s => /^paid$/i.test(s) });
        expect(status, 'Payment Status after the full amount is paid').toMatch(/^paid$/i);
        await a.openSavedInvoice(data);
        const figs = await a.waitForInvoicePaymentFigures(180000, {
            labels: ['Paid Amount'], ready: f => f['Paid Amount'].value >= invoiceAmount,
        });
        expect(figs['Paid Amount'].value, 'Paid Amount after paying the rest').toBe(invoiceAmount);
    });

    // Last: on the now fully paid invoice any further payment is above what is
    // owed. Earlier, the API accepted ₹2,00,001 on a ₹2,00,000 invoice
    // (Payment-FNSE-26-164); this checks the UI.
    //
    // How the UI refuses it (QA, 2026-12-18): the + Payment button is greyed
    // out, clicking it does nothing, and hovering it shows "No Balance Pending
    // for this Invoice". The old version tried to fill a payment form and timed
    // out on the disabled button — the app was refusing correctly all along.
    test('A payment above the invoice amount is refused @EdgeCase @Payment @EC130', async () => {
        test.setTimeout(600000);
        await a.openSavedInvoice(data);
        const add = page.locator(`xpath=${L.invoiceAddPaymentBtn}`).first();
        await expect(add, 'the fully paid invoice should still show the + Payment button (greyed out)')
            .toBeVisible({ timeout: 120000 });
        await expect(add, '+ Payment must be disabled once nothing is owed').toBeDisabled();

        // A disabled button gets no pointer events, so hover its wrapper — that
        // is where the tooltip lives.
        await add.locator('xpath=..').hover({ force: true });
        await expect(page.getByText(/No Balance Pending for this Invoice/i).first(),
            'hovering the greyed-out Payment button should explain why')
            .toBeVisible({ timeout: 30000 });

        // A click does nothing.
        await add.click({ force: true }).catch(() => {});
        await page.waitForTimeout(2000);
        await expect(page.locator('[role="dialog"]').filter({ hasText: /payment/i }),
            'clicking the disabled Payment button must not open a payment form').toHaveCount(0);
        expect(await paidAmount(), 'Paid Amount must not go above the invoice amount').toBe(invoiceAmount);
    });
});
