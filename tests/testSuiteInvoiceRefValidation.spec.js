import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import fs from 'fs';
import { fixturePath } from '../pages/fixturePath';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildToGrnViaCapp } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// Invoice reference validation — CAPP only
//
// Sheet scenarios:
//   126  duplicate Invoice reference numbers are validated
//   127  the subject character limit (240) is validated
//
// QA (2026-09-07): the flow must be CAPP only — PO Invoice or CXO Invoice — NOT
// the supplier portal. There are two moments to check:
//   (a) AT CREATION  — entering an already-used reference is refused;
//   (b) AT THE REVIEW STAGE — create with a unique reference, then in review
//       (which is the invoice EDIT page) enter an already-used reference and it
//       is refused. 127 belongs to this same edit page.
//
// THIS FILE COVERS (a) ONLY. See the note on (b) at the bottom.
//
// Why the old blocker was wrong: it recorded "no invoice in this tenant can be
// edited" after looking for an Edit action and Draft/Parked invoices. The edit
// surface is reached through the REVIEW action, which that probe never tried.
//
// Builds its OWN fresh PO (CXO → … → PO → GRN) every run. It used to pin
// PO-NSEFN-26-410, but an invoice inherits the PO start date into a locked
// "Effective from date (PO start date)" field that may not be older than 45 days.
// The pinned PO (start 06/10/2026) crossed that line on 2026-11-20, and the
// 2026-12-04 release run was refused for the DATE before the duplicate check
// ever ran. Any fixed PO expires the same way, so the PO must be new.
// The duplicate number is read off an ACTIVE invoice of the same supplier, so
// it is a guaranteed collision rather than a hardcoded guess.
//
// Nothing is created: the submit is expected to be REFUSED. If it is ever
// accepted the test fails loudly, because that is the defect this looks for.
// ─────────────────────────────────────────────────────────────────────────────

// Serial: the letter-case test reuses the PO the first test built.
test.describe.serial('Invoice — reference validation (CAPP)', () => {

    // The chain rewrites savedCxo/savedPurchaseOrder/... in NSEFoundationData.json;
    // put them back so later suites still see their own records.
    let dataSnapshot = null;
    let duplicate = null;   // reference of an active invoice, shared by both tests
    let po = null;          // null = the PO the first test built and saved
    test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
    test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'S126' }); });

    /** Raise an otherwise valid invoice on the PO under `reference` and check the
     *  app refuses it with a message naming the invoice it collides with. */
    const expectReferenceRefused = async (a, reference, tag) => {
        await a.openSavedPurchaseOrder(data, po);
        await a.clickPoCreateInvoice();
        await a.submitSelectPoItemsForInvoice();
        await a.confirmInvoiceCreation();
        await a.uploadInvoiceDocument(data);

        // Fill the header NORMALLY first — fillInvoiceDetails does the Invoice
        // Number *and* the mandatory Invoice Date. Setting only the number left
        // the date empty, and the submit was then refused for "Invoice Date is
        // Mandatory" (observed 2026-09-07) — a refusal that has nothing to do
        // with the duplicate reference and would have been scored as one.
        await a.fillInvoiceDetails(data);
        await a.fillInvoiceNumberExactly(reference);
        await a.setInvoiceGeneralDetailsNo();
        // Match the GRN exactly as a normal invoice does, so the ONLY thing wrong
        // with this invoice is the duplicate reference — any other refusal would
        // be indistinguishable from the one this test is trying to observe.
        await a.matchGrnInItemMatching();

        const result = await a.submitInvoiceExpectingDuplicateRejection();

        expect(result.refused, `the duplicate reference "${reference}" was accepted`).toBeTruthy();
        // A silent block is a real finding, not a pass: the scenario says a
        // VALIDATION is displayed, so name it rather than letting it slide.
        expect(result.silent,
            `"${reference}" was refused SILENTLY — the invoice stayed on /invoices/new with no `
            + `validation message. Error-shaped text found: ${JSON.stringify(result.errish ?? [])}`)
            .toBeFalsy();
        // The message must name the invoice it collided with — that is what makes it
        // actionable, and it proves the app matched against the RIGHT invoice
        // rather than just rejecting on any duplicate-ish condition.
        expect(result.messages.join(' '),
            `the duplicate validation does not reference an existing invoice code: ${JSON.stringify(result.messages)}`)
            .toMatch(/Invoice-[A-Z]+-\d+-\d+/);
        console.log(`[${tag}] validation shown: ${JSON.stringify(result.messages)}`);
    };

    test('a duplicate Invoice reference is refused at creation @Invoice @Validation @S126', async ({ page }) => {
        test.setTimeout(60 * 60 * 1000); // 60 min — builds a full chain to a GRN first

        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        // Read the collision off the SAVED INVOICE itself, not the data file's
        // generated counter — see readSavedInvoiceNumber for why that counter lies.
        // ...and from an ACTIVE invoice of the same supplier: a cancelled invoice's
        // reference is free to reuse, so it is no duplicate (see the helper).
        // Read BEFORE the chain: it is cheap, and fails fast if none exists.
        duplicate = await a.readActiveInvoiceReference(data, data.sourcing.supplierSearch);

        // A fresh PO, received in full and with nothing invoiced. The submit below
        // is always REFUSED, so the PO is never consumed. S126_PO_CODE / S126_PO_ID
        // skip the build and reuse a known PO for a quick rerun — it must be under
        // 45 days old, have an Inwarded GRN and uninvoiced qty.
        if (process.env.S126_PO_CODE && process.env.S126_PO_ID) {
            po = { code: process.env.S126_PO_CODE,
                   url: `https://nse-capp-uat.aerchain.io/purchase-orders/${process.env.S126_PO_ID}` };
            // Item Matching looks for savedGrn, which belongs to another PO here;
            // without it the first GRN offered (this PO's own) is matched.
            const saved = JSON.parse(fs.readFileSync(fixturePath(), 'utf-8'));
            delete saved.savedGrn;
            fs.writeFileSync(fixturePath(), JSON.stringify(saved, null, 4) + '\n');
        } else {
            // readActiveInvoiceReference leaves us on a v3 invoice page; the chain
            // starts with the v4 CXO tab, which only exists on the app home.
            await a.openApp(data);
            await buildToGrnViaCapp(a, data);
        }
        console.log(`[S126] using PO ${po?.code ?? '(freshly built)'}, deliberately re-using invoice number "${duplicate}"`);

        // Create a second invoice against that PO, from CAPP.
        await expectReferenceRefused(a, duplicate, 'S126');
    });

    // CS-2579 (Dec 2026): the check compared references case-sensitively, so
    // 26MY-Adm-MH-H was accepted beside 26MY-ADM-MH-H and both were accounted.
    test('the same reference in different letter case is still refused as a duplicate @Invoice @Validation @CS2579', async ({ page }) => {
        test.setTimeout(20 * 60 * 1000);

        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        const recased = duplicate.toLowerCase();
        expect(recased, `"${duplicate}" has no capital letters, so there is no other letter case to try`)
            .not.toBe(duplicate);
        await expectReferenceRefused(a, recased, 'CS2579');
    });

    // ── (b) THE REVIEW-STAGE HALF — NOT YET AUTOMATED ────────────────────────
    //
    // 126(b) and 127 both need a CAPP invoice sitting in the REVIEW stage, whose
    // Review action opens /invoices/<id>/edit.
    //
    // Not written yet because the trigger is unconfirmed: the CAPP PO invoice this
    // repo builds goes straight to Pending Approval — verified 2026-09-07 on
    // Invoice-FNSE-26-367, whose approval loop reported "Pending Approval" and
    // never a review state. The only Pending-Review invoice found in the tenant
    // (Invoice-FNSE-26-361) is documented in SupplierPortalActions as the SAPP
    // route, which QA has ruled out for these scenarios.
    //
    // Sheet scenario 120 ("an Invoice is not auto-skipped from the Review stage")
    // suggests the Review stage EXISTS for CAPP invoices but auto-skips when the
    // assigned reviewer is the submitter — which is exactly the case for every
    // invoice this automation creates. Confirming that is the next step.
});
