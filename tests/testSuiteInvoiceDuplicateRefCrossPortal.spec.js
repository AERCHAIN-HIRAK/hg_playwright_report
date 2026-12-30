import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { SupplierPortalActions } from '../pages/SupplierPortalActions';
import { buildToGrnViaSapp } from '../pages/chainBuilders';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import fs from 'fs';
import path from 'path';
import { fixturePath } from '../pages/fixturePath';

// ─────────────────────────────────────────────────────────────────────────────
// Duplicate invoice reference ACROSS PORTALS — sheet scenarios 143 and 144
//
//   143  duplicate reference validation when a Supplier Portal Invoice is edited
//        with an existing reference number
//   144  duplicate reference validation ACROSS supplier-created and buyer-created
//        invoices
//
// BOTH IN ONE FLOW, per QA 2026-09-23:
//
//   1. On the SAPP create form, enter an ALREADY-USED reference  -> validation
//   2. Replace it with a fresh reference                          -> invoice created
//   3. At the CAPP supplier-review step, enter the SAME duplicate -> validation
//
// Step 1 covers the creation side and step 3 the EDIT side (143); the duplicate
// itself is a BUYER-created invoice's reference, which is what makes both halves
// cross-portal (144) rather than a supplier-vs-supplier collision.
//
// THE DUPLICATE IS PINNED, not read off whatever savedInvoice happens to hold.
// A dynamic read makes the collision a moving target — every run collides with a
// different invoice, so a refusal can never be compared between runs; the same
// lesson S126b recorded on 2026-09-21. INV-AUTO-20800 is Invoice-FNSE-26-553, a
// CAPP PO invoice created by the S123 run on 2026-09-22 and carried to Accounted
// (its ack POST is in scratch_s123_run3.log). Override with S143_DUPLICATE if
// that record is ever retired.
//
// Lives in supplier-tests because it needs the COMBINED capp+sapp session
// (auth.supplier.json): the SAPP leg creates, the CAPP leg reviews.
//
// ── PRECONDITION: a PO owned by the portal supplier, Inward Required = Yes,
//    with an Inwarded GRN and NO invoice yet.
//
// The test BUILDS this PO itself (~18 min from CXO). It used to scan the SAPP
// listing for any un-invoiced PO, but with parallel workers such a PO can belong
// to a test that is still running: on 2026-12-24 it invoiced S60's PO and both
// tests failed. Nothing on the PO says who is using it, so the scan was removed.
//
// ── MERGED WITH S126(b) / S127 (2026-11-24) ─────────────────────────────────
// testSuiteInvoiceReviewValidation built its own SAPP chain just to reach a
// Pending-Review SAPP invoice and run two review-edit checks on it. This flow
// already makes exactly that invoice, so the checks now run here, SERIALLY:
//   1  S144/S143  SAPP create: buyer reference refused, fresh one creates invoice
//   2  S127       review edit: 255-char Subject refused (form then discarded)
//   3  S126/S143  review re-entry: buyer reference refused on the edit
//
// S143_PO_CODE + S143_PO_ID pin a specific, unused PO and skip the chain build.
//
// Re-using data.savedPurchaseOrder is NOT an option: a
// PO that already carries an invoice hits the known "2nd invoice sends the full
// PO qty" bug, whose symptom is indistinguishable from a validation refusal
// (S126b, 2026-09-08). The adopted PO must be invoice-free.
// ─────────────────────────────────────────────────────────────────────────────

const DATA_PATH = fixturePath();
const CAPP_BASE = 'https://nse-capp-uat.aerchain.io';

/** Point savedPurchaseOrder at a ready-made PO so the SAPP and CAPP helpers —
 *  all of which read it off disk — operate on it. Restored by the fixture guard. */
function adoptPurchaseOrder(code, id) {
    const current = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8'));
    current.savedPurchaseOrder = { code, id, url: `${CAPP_BASE}/purchase-orders/${id}` };
    fs.writeFileSync(DATA_PATH, JSON.stringify(current, null, 4) + '\n', 'utf-8');
    console.log(`[S143] adopted ${code} (id ${id}) as savedPurchaseOrder`);
}

/** Row-0 line-item cells of the CAPP PO page, keyed by AG Grid col-id.
 *  The grid PINS columns, so row-index 0 exists once per container and a single
 *  read returns only the pinned slice — merge all three. Col-ids captured live
 *  2026-09-23: line_items_quantity / _inward_quantity / _invoice_quantity. */
async function readPoLineRow(page) {
    return await page.evaluate(() => {
        const g = document.querySelector("[role='grid']");
        if (!g) return null;
        const cells = {};
        for (const sel of ['.ag-pinned-left-cols-container', '.ag-center-cols-container',
                           '.ag-pinned-right-cols-container']) {
            const row = g.querySelector(`${sel} [row-index='0']`);
            if (!row) continue;
            row.querySelectorAll('[col-id]').forEach(c => {
                cells[c.getAttribute('col-id')] = (c.textContent || '').replace(/\s+/g, ' ').trim();
            });
        }
        return cells;
    });
}

const num = (v) => parseFloat(String(v ?? '').replace(/,/g, '')) || 0;

let dataSnapshot = null;

test.describe.serial('Invoice — duplicate reference across portals + review-stage validations (S143/S144 + S126/S127, one chain)', () => {

    // Shared across the serial steps. The invoice itself is handed over through
    // savedInvoice in the fixture file (restored in afterAll).
    const duplicate = process.env.S143_DUPLICATE || 'INV-AUTO-20800';
    let originalSubject = null;

    test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
    test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'S143+S126' }); });

    test('a buyer-created reference is refused on the SAPP create form, then a fresh one creates the invoice '
        + '@Invoice @Validation @Supplier @S143 @S144',
        async ({ page }) => {
            // ~20 min normally; up to ~50 on a slow UAT.
            test.setTimeout(3600000);

            const a = new NSEFoundationActions(page);
            const s = new SupplierPortalActions(page);
            await page.setViewportSize({ width: 1800, height: 900 });
            await a.openApp(data);

            console.log(`[S143] duplicate (buyer-created) reference = "${duplicate}"`);

            // ── (1) PRECONDITION ────────────────────────────────────────────────
            const pinned = process.env.S143_PO_CODE && process.env.S143_PO_ID
                ? { code: process.env.S143_PO_CODE, id: process.env.S143_PO_ID }
                : null;
            if (!pinned) {
                console.log('[S143] building the full chain from CXO (~18 min)');
                await buildToGrnViaSapp(a, s, data);
            } else {
                adoptPurchaseOrder(pinned.code, pinned.id);

                // A pinned pair can be stale, and sending every step below at the wrong PO
                // would surface much later as an unrelated-looking refusal.
                await a.openSavedPurchaseOrder(data);
                const poText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
                expect(poText,
                    `CAPP /purchase-orders/${pinned.id} does not show ${pinned.code} — the id is `
                    + 'stale; clear S143_PO_CODE/S143_PO_ID')
                    .toContain(pinned.code);
                // NUMERIC, not textual — the PO page renders no invoice code even when
                // the line is fully invoiced (see readPoLineRow).
                const row = await readPoLineRow(page) || {};
                expect(num(row.line_items_invoice_quantity),
                    `${pinned.code} already has invoiced quantity — the "2nd invoice sends the full PO `
                    + 'qty" bug would masquerade as a validation refusal')
                    .toBe(0);

                // SAPP accepts the PO (a no-op if it is already accepted).
                await s.openPoListing();
                await s.openSavedPoFromListing();
                await s.acceptPo();

                // GRN is buyer-side — the SAPP Create menu offers no GRN.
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
            }

            // ── (2) SAPP: duplicate refused, then created with a fresh reference ─
            await s.openPoListing();
            await s.openSavedPoFromListing();
            // The same reference in small letters is tried as well: until CS-2579
            // (Dec 2026) the supplier form compared references case-sensitively.
            const references = [duplicate, duplicate.toLowerCase()];
            expect(references[1], `"${duplicate}" has no capital letters to change`).not.toBe(duplicate);
            const invoiceCode = await s.createInvoiceFromPo(data, { duplicateFirst: references });
            expect(s.duplicateAttempts.length, 'the duplicate rehearsal did not run').toBe(references.length);

            for (const [i, attempt] of s.duplicateAttempts.entries()) {
                // S144 — the app must refuse a reference held by a BUYER-created invoice
                // when a SUPPLIER creates one. If it passes, the cross-portal check does
                // not exist, which is precisely what this scenario is here to find out.
                expect(attempt.refused,
                    `the SAPP create form ACCEPTED "${references[i]}" although the buyer-created invoice `
                    + `holds ${duplicate}. Validations popup said: ${JSON.stringify(attempt.dialogText ?? '')}`)
                    .toBeTruthy();
                // A silent block is a finding, not a pass: the scenario asks whether a
                // validation is DISPLAYED.
                expect(attempt.silent,
                    `"${references[i]}" was refused SILENTLY on the SAPP create form — no validation was shown. `
                    + `Error-shaped text: ${JSON.stringify(attempt.errish ?? [])}`)
                    .toBeFalsy();
                // Naming the collided invoice is what makes the message actionable, and it
                // proves the app matched the RIGHT invoice rather than rejecting on any
                // duplicate-ish condition.
                expect(attempt.messages.join(' '),
                    `the SAPP validation names no existing invoice: ${JSON.stringify(attempt.messages)}`)
                    .toMatch(/Invoice-[A-Z]+-\d+-\d+/);
                console.log(`[S144] SAPP creation refused "${references[i]}"`
                    + (attempt.collided ? ` — collided with ${attempt.collided}` : ''));
            }

            expect(invoiceCode,
                'the fresh reference did not produce an invoice, so there is nothing to review')
                .toBeTruthy();
            const built = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8'));
            console.log(`[S143] SAPP invoice created → ${built.savedInvoice?.code} `
                + `(id ${built.savedInvoice?.id}) — expected Pending Review in CAPP`);
        });

    // ── Scenario 127 (was testSuiteInvoiceReviewValidation, merged 2026-11-24) ─
    //   "the subject character limit is validated when an Invoice is edited and
    //    submitted with more than 240 characters"
    // THE LIMIT IS 250, NOT 240 (QA, 2026-09-08), so 255 characters are sent — 5
    // over the real cap, rather than 241 which is UNDER it. Runs BEFORE the
    // duplicate check and is then discarded by re-entering review, so the duplicate
    // check is not polluted by a second, unrelated validation still on screen.
    test('at CAPP review: an over-long Subject is refused @Invoice @Validation @Review @S127',
        async ({ page }) => {
            test.setTimeout(1200000); // 20 min

            const a = new NSEFoundationActions(page);
            const s = new SupplierPortalActions(page);
            await page.setViewportSize({ width: 1800, height: 900 });
            await a.openApp(data);

            await a.openSavedInvoice(data);
            s.page = a.page;
            const onEdit = await s.openPendingReviewEditPage('S127');
            expect(onEdit,
                'the review edit page never opened — the SAPP invoice did not reach Pending Review, '
                + 'so the review-stage checks have no surface to test').toBeTruthy();

            originalSubject = await a.readInvoiceSubject();
            const overLong = 'HG Automation subject limit check '.padEnd(255, 'X').slice(0, 255);
            expect(overLong.length, 'the probe string must exceed the 250-char cap').toBe(255);
            await a.fillInvoiceSubject(overLong);

            const subj = await a.submitInvoiceExpectingSubjectLimitRejection();
            expect(subj.enforced,
                `a ${subj.heldChars}-character Subject was NOT validated against the 250-char limit, even `
                + `after Proceed and the Workflow Summary submit. Last dialog: `
                + `${JSON.stringify(subj.dialogText ?? '')}; error-shaped text: `
                + `${JSON.stringify(subj.errish ?? [])}; url: ${subj.url ?? ''}`)
                .toBeTruthy();
            // If the over-long Subject had been accepted the invoice would have left
            // Pending Review, and the duplicate check below would fail for a reason
            // that has nothing to do with duplicate references.
            expect(subj.consumed,
                'the over-long Subject was accepted and the invoice submitted out of Pending Review — '
                + 'the precondition for the duplicate check is gone')
                .toBeFalsy();
            console.log(`[S127] subject-limit validation shown${subj.inline ? ' (inline)' : ''}: `
                + JSON.stringify(subj.messages));
        });

    // ── Scenarios 126(b) + 143 (edit side) ───────────────────────────────────
    //   126  duplicate reference validated when an existing invoice is edited
    //   143  …when a Supplier Portal invoice is edited at review
    // One check satisfies both: the SAPP invoice, at CAPP review, gets the pinned
    // buyer-created reference. S126 used to pin INV-AUTO-20787 on its own chain;
    // both pins are buyer-created Accounted invoices, so S143's is used.
    test('at CAPP review: the buyer-created reference is refused on the edit '
        + '@Invoice @Validation @Review @Supplier @S126 @S143',
        async ({ page }) => {
            test.setTimeout(1200000); // 20 min

            const a = new NSEFoundationActions(page);
            const s = new SupplierPortalActions(page);
            await page.setViewportSize({ width: 1800, height: 900 });
            await a.openApp(data);

            // RE-ENTER review rather than continuing the S127 page: after its refused
            // submit the Workflow Summary popup stays open and the form behind it is
            // inert (S126b, 2026-09-08). A fresh entry discards the 255-char value.
            await a.openSavedInvoice(data);
            s.page = a.page;
            // matchGrn:false — on a RE-entry, Item Matching re-clicks the already
            // selected GRN, which DESELECTS it, and an unmatched invoice is then
            // refused for its own reason with no duplicate message (2026-09-21).
            const reEntered = await s.openPendingReviewEditPage('S126+S143', { matchGrn: false });
            expect(reEntered, 'could not re-enter the review edit page').toBeTruthy();
            if (originalSubject != null) {
                expect(await a.readInvoiceSubject(),
                    're-entering review did not restore the original Subject, so the duplicate check '
                    + 'would run on a still-invalid form')
                    .toBe(originalSubject);
            }

            await a.fillInvoiceNumberExactly(duplicate);
            const second = await a.submitInvoiceExpectingDuplicateRejection({
                formUrlRe: /\/invoices\/\d+\/edit/,
            });

            expect(second.refused,
                'the duplicate reference was ACCEPTED when editing the Supplier Portal invoice at review '
                + '— the validation is missing on the edit path').toBeTruthy();
            expect(second.silent,
                'the duplicate was refused SILENTLY at CAPP review — no validation message was shown. '
                + `Error-shaped text: ${JSON.stringify(second.errish ?? [])}`)
                .toBeFalsy();
            // Naming the collided invoice proves the app matched the RIGHT invoice.
            expect(second.messages.join(' '),
                `the review validation names no existing invoice: ${JSON.stringify(second.messages)}`)
                .toMatch(/Invoice-[A-Z]+-\d+-\d+/);

            console.log(`[S126+S143] review-edit refused the duplicate: ${JSON.stringify(second.messages)}`);
        });
});
