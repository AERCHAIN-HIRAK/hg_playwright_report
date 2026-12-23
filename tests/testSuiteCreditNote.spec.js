import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToGrnViaCapp, buildInvoiceToPendingSync } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// Credit notes (edge-case sheet 2026-12-08), on a PO invoice of ₹2,00,000 that
// this suite takes to Accounted itself (a fresh parent, so no earlier credit
// note has already used up part of it):
//   EC-128  a credit note on an Accounted invoice is allowed; its dimensions
//           come from the parent
//   EC-127  a credit note above the invoice amount is refused, and so is one
//           that takes several credit notes past it
// Steps from the user (2026-12-10): Invoice create → upload → "NSEF Credit
// Note" template → pick the Accounted invoice beside the template → check the
// populated data → Submit.
// ─────────────────────────────────────────────────────────────────────────────

const DIMENSIONS = ['Department', 'Function', 'Vertical', 'Nature of Expense (budget level)',
    'GL Account', 'Profit Center', 'Cost Center', 'Project Name', 'SEBI Categorization'];

test.describe.serial('Credit notes on an Accounted invoice', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a, parent, parentAmount;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'CreditNote' });
        await page?.close();
    });

    const submitExpectingRefusal = async (what) => {
        const r = await a.submitNonPoInvoiceExpectingRejection();
        expect(r.url, `${what} was created (${r.url}); messages ${JSON.stringify(r.messages)}`).toMatch(/\/invoices\/new/);
        return r;
    };

    test('A credit note can be raised on an Accounted invoice and copies its dimensions @EdgeCase @CreditNote @EC128', async () => {
        test.setTimeout(3600000);
        await a.openApp(data);
        await buildToGrnViaCapp(a, data);
        await buildInvoiceToPendingSync(a, data);
        page = a.page;  // the chain moved `a` to the PO's new tab
        await a.acknowledgeInvoice(data);
        await a.openSavedInvoice(data);
        await a.assertInvoiceAccounted();
        parent = a.getSavedInvoiceCode();
        parentAmount = await a.readInvoiceAmount();
        const parentDims = await a.readInvoiceFiguresText(DIMENSIONS);

        // Credit note for 30 of the 100 units.
        await a.openCreditNoteForm(data, parent);
        const cnDims = await a.readFormFieldValues(DIMENSIONS);
        console.log(`[EC128] parent ${parent} dims ${JSON.stringify(parentDims)} | CN ${JSON.stringify(cnDims)}`);
        for (const d of DIMENSIONS) {
            expect(cnDims[d], `credit note ${d} should be the parent's "${parentDims[d]}"`).toBe(parentDims[d]);
        }
        await a.setCreditNoteQty('30');
        await a.submitInvoice();
        // a.page, not page: the chain moved `a` to the PO's new tab, so `page` is
        // left on the PR (2026-12-11 — the CN was created as /invoices/1615).
        expect(a.page.url(), 'the credit note on an Accounted invoice was not created').toMatch(/\/invoices\/\d+/);
    });

    test('A credit note above the invoice amount is refused, alone or with others @EdgeCase @CreditNote @EC127', async () => {
        test.setTimeout(1800000);
        // Alone: 101 units = more than the whole invoice.
        await a.openCreditNoteForm(data, parent);
        await a.setCreditNoteQty('101');
        await submitExpectingRefusal(`a credit note of 101 units on a ${parentAmount} invoice`);

        // Together: 30 units are already credited, 80 more would make 110.
        await a.openCreditNoteForm(data, parent);
        await a.setCreditNoteQty('80');
        await submitExpectingRefusal('a second credit note taking the total past the invoice');
    });
});
