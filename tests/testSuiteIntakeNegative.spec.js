import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';

// ─────────────────────────────────────────────────────────────────────────────
// Intake Negative — negative & edge cases for the Intake create page.
//
// Uses the shared NSEF login (nsefsupport@demo.com) via the nsef-setup project
// (auth.nsef.json), same as the NSEF happy-paths suite.
//
// Confirmed behaviour of the Intake create page on an invalid Submit:
//   • It does NOT navigate away or fire a toast.
//   • It stays on /intakes/create and shows per-section "N errors!" badges
//     (e.g. Header Details "19 errors!", Item Details "1 error!").
//   • Expanding a section reveals red-bordered fields + "<field> is empty" text.
//   • Line-item Qty/Price inputs strip the minus sign and non-numeric chars.
// ─────────────────────────────────────────────────────────────────────────────

// ── Shared helper: login + navigate to a fresh Intake create page ────────────
// freshCxo: tests that SUBMIT an intake link it to a CXO, and a CXO already used
// by another intake must never be reused (QA, 2026-12-15) — so they first create
// and release their own CXO, which the intake form then picks up from savedCxo.
async function loginAndOpenIntakeCreate(page, { freshCxo = false } = {}) {
    const a = new NSEFoundationActions(page);
    await page.setViewportSize({ width: 1800, height: 900 });

    await a.openApp(data);
    if (freshCxo) {
        test.setTimeout(test.info().timeout + 900000);   // + 15 min for the CXO
        await a.createFreshReleasedCxo(data, 'IntakeNeg');
    }

    await a.clickIntakeTab();
    await a.clickCreateIntake();
    await a.assertIntakeCreatePage();
    await a.waitForCreatePageLoaded();

    return a;
}

test.describe('Intake Negative', () => {

    // ── Empty / mandatory-field validation ───────────────────────────────────

    test('Submit empty intake → blocked on create page with section error badges @IntakeNegative @Validation', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.submitIntakeExpectingError();

        // Stays on the create page — no navigation, no submission popup.
        await a.assertStillOnIntakeCreatePage();
        await a.assertNoIntakeSubmissionPopup();

        // Both mandatory sections are flagged.
        await a.assertAnyErrorBadgeVisible();
        await a.assertIntakeSectionErrorBadge('Header Details');
        await a.assertIntakeSectionErrorBadge('Item Details');

        await a.takeScreenshot('intake_neg_empty_submit');
    });

    test('Empty submit → expanded sections show red borders + "is empty" messages @IntakeNegative @Validation', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.submitIntakeExpectingError();
        await a.expandIntakeSections();

        // ~17 mandatory header fields are flagged red with "<field> is empty".
        await a.assertIntakeMandatoryFieldsFlagged(15);

        await a.takeScreenshot('intake_neg_mandatory_flagged');
    });

    test('Title + summary only → still blocked (mandatory fields missing) @IntakeNegative @Validation', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.fillIntakeTitle(data);
        await a.fillIntakeSummary(data);

        await a.submitIntakeExpectingError();

        await a.assertStillOnIntakeCreatePage();
        await a.assertIntakeSectionErrorBadge('Header Details');

        await a.takeScreenshot('intake_neg_title_only');
    });

    // ── Title field edge cases ───────────────────────────────────────────────

    test('Whitespace-only title is treated as empty @IntakeNegative @Title', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.typeIntakeTitle('        ');
        const value = await a.getIntakeTitleValue();

        // The title holds only whitespace → semantically empty.
        expect(value.trim(), 'whitespace-only title should be semantically empty').toBe('');

        // And it does not let an otherwise-empty form through.
        await a.submitIntakeExpectingError();
        await a.assertStillOnIntakeCreatePage();
        await a.assertIntakeSectionErrorBadge('Header Details');
    });

    test('Very long title is accepted without breaking the form @IntakeNegative @Title', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        const longTitle = 'A'.repeat(600);
        await a.typeIntakeTitle(longTitle);
        const value = await a.getIntakeTitleValue();

        // Field stored a non-empty value, capped at most at what we typed, and
        // the create page is still intact (no crash / navigation).
        expect(value.length).toBeGreaterThan(0);
        expect(value.length).toBeLessThanOrEqual(longTitle.length);
        await a.assertStillOnIntakeCreatePage();

        await a.takeScreenshot('intake_neg_long_title');
    });

    test('Special characters / HTML in title are stored literally @IntakeNegative @Title', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        // No alert/dialog is triggered — this is plain text in a <textarea>.
        const special = `<b>x</b> & "quotes" 'apos' #@%* — 日本語`;
        await a.typeIntakeTitle(special);
        const value = await a.getIntakeTitleValue();

        expect(value, 'title should store the special characters verbatim').toBe(special);
        await a.assertStillOnIntakeCreatePage();

        await a.takeScreenshot('intake_neg_special_title');
    });

    // ── Line-item (Item Details) numeric edge cases ──────────────────────────

    test('Line-item Qty rejects negatives, accepts decimals @IntakeNegative @LineItem', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        // Item Details is collapsed by default — expand so the grid + Add row render.
        await a.expandIntakeSections();
        await a.addIntakeLineRow();

        // Negative sign is stripped → positive number kept.
        const neg = await a.typeIntakeQtyAndRead('-5');
        expect(neg, 'minus sign should be stripped').not.toContain('-');
        expect(neg).toBe('5');

        // Decimal point is accepted while typing.
        const dec = await a.typeIntakeQtyAndRead('3.75');
        expect(dec, 'decimal should be accepted in the editor').toContain('.');

        await a.takeScreenshot('intake_neg_qty_edge');
    });

    test('Line-item Qty rejects zero / non-numeric only input @IntakeNegative @LineItem', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        // Item Details is collapsed by default — expand so the grid + Add row render.
        await a.expandIntakeSections();
        await a.addIntakeLineRow();

        // Pure-alphabetic input leaves the field empty (nothing accepted).
        const alpha = await a.typeIntakeQtyAndRead('abc');
        expect(alpha, 'pure letters should leave Qty empty').toBe('');

        // Zero is accepted by the input but is not a valid Qty — submitting an
        // otherwise-empty row keeps the Item Details section flagged.
        await a.typeIntakeQtyAndRead('0');
        await a.submitIntakeExpectingError();
        await a.assertStillOnIntakeCreatePage();
        await a.assertIntakeSectionErrorBadge('Item Details');

        await a.takeScreenshot('intake_neg_qty_zero');
    });

    test('Line-item Suggested Price rejects negative values @IntakeNegative @LineItem', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        // Item Details is collapsed by default — expand so the grid + Add row render.
        await a.expandIntakeSections();
        await a.addIntakeLineRow();

        const neg = await a.typeIntakePriceAndRead('-100');
        expect(neg, 'minus sign should be stripped from Price').not.toContain('-');
        if (neg) expect(neg).toBe('100');

        await a.takeScreenshot('intake_neg_price_negative');
    });

    // ── Reject (from the pending-approval page) ──────────────────────────────

    test('Create + submit intake → Reject with reason → status Rejected @IntakeNegative @Reject', async ({ page }) => {
        test.setTimeout(300000); // 5 min — full create + submit + reject

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Build a fresh intake and submit it so it lands in Pending Approval.
        await a.createAndSubmitIntake(data);
        await a.takeScreenshot('intake_neg_submitted_for_reject');

        // Reject it from the pending-approval page with a reason.
        await a.rejectIntake('Rejected by automation');

        // Status flips to Rejected.
        await a.assertIntakeStatusRejected();
        await a.takeScreenshot('intake_neg_rejected');
    });

    // ── Recall → Draft → edit → resubmit → new workflow ──────────────────────

    test('Create + submit → Recall → Draft → edit → resubmit re-triggers the workflow @IntakeNegative @Recall', async ({ page }) => {
        test.setTimeout(420000); // 7 min — create + submit + recall + edit + resubmit + verify

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Build a fresh intake and submit it → Pending Approval.
        await a.createAndSubmitIntake(data);
        await a.takeScreenshot('intake_neg_submitted_for_recall');

        // Baseline: how many workflow runs after the first submit (expect 1).
        await a.openWorkflowStages();
        const beforeCount = await a.getWorkflowCount();
        console.log(`[Recall] Workflow runs after first submit: ${beforeCount}`);
        await a.closeWorkflowStages();

        // Recall from the pending-approval page → status becomes Draft.
        await a.recallIntake('Recalled by automation');
        await a.assertIntakeStatusDraft();
        await a.takeScreenshot('intake_neg_recalled_draft');

        // Before editing: the recalled Draft's workflow runs must all show
        // Inactive (none Active) in the Workflow Stages panel.
        await a.openWorkflowStages();
        await a.assertWorkflowsInactive();
        await a.takeScreenshot('intake_neg_draft_workflows_inactive');
        await a.closeWorkflowStages();

        // Edit the draft and resubmit → back to Pending Approval.
        await a.editAndResubmitDraftIntake(data);
        await a.takeScreenshot('intake_neg_resubmitted');

        // A new workflow run was triggered → the Workflow Steps count increased.
        await a.openWorkflowStages();
        const afterCount = await a.getWorkflowCount();
        console.log(`[Recall] Workflow runs after resubmit: ${afterCount}`);
        expect(afterCount, 'resubmitting a recalled draft should add a new workflow run')
            .toBeGreaterThan(beforeCount);
        await a.takeScreenshot('intake_neg_workflow_retriggered');
    });

    // ── More dropdown: Regenerate Document → Download Document (per status) ────
    // Flow per status: reach the status → Regenerate Document → refresh →
    // Download Document → parse the PDF → assert the Status line and that the
    // header field values are displayed correctly.

    // Field values that must render in every intake PDF (from the shared data).
    const DOC_FIELDS = [
        data.intake.title,           // Subject
        'Premises',                  // Department
        'Non-CSR Process',           // Expense Nature
        'INR - Indian Rupee',        // Currency
        'Legal',                     // Function / Vertical
        'Opex',                      // Nature of expense
        'Non-Financial',             // CXO Type
    ];

    test('Pending Approval: Regenerate → Download → PDF shows correct status + fields @IntakeNegative @Document', async ({ page }) => {
        test.setTimeout(300000);
        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        await a.createAndSubmitIntake(data); // → Pending Approval

        await a.regenerateIntakeDocument();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);

        await a.assertIntakeDocumentStatusAndFields('Pending Approval', DOC_FIELDS);
        await a.takeScreenshot('intake_doc_pending_approval');
    });

    test('Rejected: Regenerate → Download → PDF shows correct status + fields @IntakeNegative @Document', async ({ page }) => {
        test.setTimeout(360000);
        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        await a.createAndSubmitIntake(data);
        await a.rejectIntake('Rejected by automation'); // → Rejected

        await a.regenerateIntakeDocument();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);

        await a.assertIntakeDocumentStatusAndFields('Rejected', DOC_FIELDS);
        await a.takeScreenshot('intake_doc_rejected');
    });

    test('Draft: Regenerate → Download → PDF shows correct status + fields @IntakeNegative @Document', async ({ page }) => {
        test.setTimeout(360000);
        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        await a.createAndSubmitIntake(data);
        await a.recallIntake('Recalled by automation'); // → Draft
        await a.assertIntakeStatusDraft();

        await a.regenerateIntakeDocument();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);

        await a.assertIntakeDocumentStatusAndFields('Draft', DOC_FIELDS);
        await a.takeScreenshot('intake_doc_draft');
    });

    test('Released: Regenerate → Download → PDF shows correct status + fields @IntakeNegative @Document', async ({ page }) => {
        test.setTimeout(600000); // 10 min — full approval to Released
        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation'); // → Released
        await a.assertIntakeStatusReleased();

        await a.regenerateIntakeDocument();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);

        await a.assertIntakeDocumentStatusAndFields('Released', DOC_FIELDS);
        await a.takeScreenshot('intake_doc_released');
    });

    // ── More dropdown: Clone ──────────────────────────────────────────────────
    // Clone creates a brand-new intake pre-filled from the source (this template
    // has no empty date fields). Submitting it triggers a fresh approval workflow;
    // the clone's Workflow Stages shows only its own new workflows, not the
    // source's. We then approve the clone through to Released.

    test('Clone an intake → new intake → submit → approve to Released → only its own new workflows @IntakeNegative @Clone', async ({ page }) => {
        test.setTimeout(600000); // 10 min — source create + clone + full approval

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Source intake → Pending Approval, at HALF the CXO value (50 × ₹2,000 =
        // ₹1,00,000). The clone copies it, so both together fill the ₹2,00,000 CXO
        // exactly. A full-value source left no room: the clone was refused with
        // "CXO … amount is consumed" (2026-12-18) — an intake can never exceed
        // what is left on its CXO.
        await a.createAndSubmitIntake(data, { qty: '50' });
        const sourceCode = await a.getCurrentIntakeCode();
        console.log(`[Clone] Source intake: ${sourceCode}`);
        await a.takeScreenshot('intake_clone_source');

        // Clone → a fully pre-filled new intake → submit (no date fields to fill).
        await a.cloneIntake();
        const cloneCode = await a.getCurrentIntakeCode();
        console.log(`[Clone] Cloned intake: ${cloneCode}`);
        expect(cloneCode, 'clone must be a brand-new intake with a different code').not.toBe(sourceCode);
        await a.takeScreenshot('intake_clone_created');

        // The clone's own (newly-triggered) approval workflow → approve to Released.
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();

        // Workflow Stages on the clone shows only its own new workflow run(s).
        await a.openWorkflowStages();
        const wfCount = await a.getWorkflowCount();
        console.log(`[Clone] Clone workflow runs displayed: ${wfCount}`);
        expect(wfCount, 'clone should display its own newly-triggered workflow(s)').toBeGreaterThanOrEqual(1);
        await a.closeWorkflowStages();

        await a.takeScreenshot('intake_clone_released');
    });

    // ── More dropdown: Amend (Released intake) ────────────────────────────────
    // Amend is available once an intake is Released. It opens an editable
    // pre-filled form; we change the line-item qty and the title, submit, then
    // complete the amend approval workflow and confirm it shows Completed.

    test('Amend a Released intake → change qty + title → submit → complete workflow → Workflow Stages Completed, code gets /1 then /2 @IntakeNegative @Amend', async ({ page }) => {
        test.setTimeout(1500000); // 25 min — create + approve to Released + two amends, each approved

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Get an intake to Released (Amend is only offered on Released intakes).
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.takeScreenshot('intake_amend_source_released');
        const baseCode = await a.readIntakeViewCode();

        // Amend → LOWER qty + append title → submit → amend workflow triggered.
        // Down, not up: the intake already uses the whole ₹2,00,000 CXO, and any
        // amend that raises qty or price is refused with "CXO … amount is
        // consumed" (QA, 2026-12-18). It used to go 100 → 150 → 200.
        await a.amendIntake(data, '80');
        await a.takeScreenshot('intake_amend_submitted');

        // Complete the amend approval workflow.
        await a.approveIntakeUntilReleased(data, 'Approved by automation');

        // The code now carries the amend count: <code>/1.
        await a.assertIntakeAmendSuffix(baseCode, 1);

        // Workflow Stages shows the amend workflow as Completed.
        await a.openWorkflowStages();
        await a.assertWorkflowCompleted();
        await a.closeWorkflowStages();
        await a.takeScreenshot('intake_amend_completed');

        // Audit Logs records the amend changes (subject + line-item Qty) as From → To.
        await a.openIntakeAuditLogs();
        await a.assertAuditLogShowsAmendChanges(data, '100', '80');
        await a.takeScreenshot('intake_amend_audit_logs');
        await a.closeIntakeAuditLogs();

        // Second amend → approve → the code reads <code>/2.
        await a.amendIntake(data, '60');
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeAmendSuffix(baseCode, 2);
        await a.takeScreenshot('intake_amend_second');
    });

    // ── More dropdown: Reassign Purchaser (Released intake) ───────────────────
    // Reassign #1: add two purchasers (multi-select → reason → Reassign → toast).
    // Reassign #2: Replace Purchaser dropdown lists the previously-added users;
    // replace one + add a new purchaser. Then the Activity Log (clock icon) must
    // capture both reassignment events (verified via their distinct reasons).

    test('Reassign Purchaser on a Released intake → add two, then replace → Activity Log captures both @IntakeNegative @Reassign', async ({ page }) => {
        test.setTimeout(600000); // 10 min — create + approve to Released + 2 reassignments

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Reassign Purchaser is only offered on Released intakes.
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();

        // Reassignment #1 — add two purchasers.
        const added = await a.reassignPurchaserAddTwo('Reassign add by automation');
        await a.takeScreenshot('intake_reassign_added');

        // Reassignment #2 — Replace dropdown shows the added users; replace one +
        // add a new purchaser. Returns the newly-added purchaser's name.
        const replacedWith = await a.reassignPurchaserReplace('Reassign replace by automation', added);
        await a.takeScreenshot('intake_reassign_replaced');

        // Reopen → the Replace dropdown now lists the newly-added purchaser.
        await a.verifyReplaceDropdownHasUser(replacedWith);

        // Activity Log (clock icon) must capture both reassignments (add + replace).
        await a.openActivityLog();
        await a.assertActivityLogContains(['Reassign add by automation', 'Reassign replace by automation']);
        await a.takeScreenshot('intake_reassign_activity_log');
    });

    // ── More dropdown: Reassign User (Released intake) ────────────────────────
    // Reassign User → "Select a user" → pick a user → reason → Submit → toast
    // "Intake request reassigned successfully".

    test('Reassign User on a Released intake → select user + reason → Submit @IntakeNegative @ReassignUser', async ({ page }) => {
        test.setTimeout(600000); // 10 min — create + approve to Released + reassign user

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Reassign User is only offered on Released intakes.
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();

        // Reassign the intake to a user (asserts the success toast internally).
        await a.reassignUser('Reassigned user by automation');
        await a.takeScreenshot('intake_reassign_user_done');

        // Activity Log (clock icon) must capture the user reassignment.
        await a.openActivityLog();
        await a.assertActivityLogContains(['Reassigned user by automation']);
        await a.takeScreenshot('intake_reassign_user_activity_log');
    });

    // ── More dropdown: Mark Processed (Released intake) ───────────────────────
    // Mark Processed → reason → Submit → status becomes Processed; the Activity
    // Log records "Intake marked processed by ..." (the reason itself isn't logged).

    test('Mark Processed on a Released intake → status Processed → Activity Log captures it @IntakeNegative @MarkProcessed', async ({ page }) => {
        test.setTimeout(600000); // 10 min — create + approve to Released + mark processed

        const a = await loginAndOpenIntakeCreate(page, { freshCxo: true });

        // Mark Processed is only offered on Released intakes.
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();

        // More → Mark Processed → reason → Submit → status Processed.
        await a.markIntakeProcessed('Marked processed by automation');
        await a.assertIntakeStatusProcessed();
        await a.takeScreenshot('intake_mark_processed');

        // Activity Log captures the mark-processed action.
        await a.openActivityLog();
        await a.assertActivityLogContains(['Intake marked processed']);
        await a.takeScreenshot('intake_mark_processed_activity_log');
    });

    // ── Cancel ───────────────────────────────────────────────────────────────

    test('Cancel a partially-filled intake discards and leaves the create page @IntakeNegative @Cancel', async ({ page }) => {
        test.setTimeout(120000);
        const a = await loginAndOpenIntakeCreate(page);

        await a.fillIntakeTitle(data);
        await a.fillIntakeSummary(data);

        await a.cancelIntakeCreate();

        // cancelIntakeCreate already asserts we left /intakes/create.
        await a.takeScreenshot('intake_neg_cancelled');
    });


});

// ═════════════════════════════════════════════════════════════════════════════
// Intake — Transactions tab + action availability by status
//
// Sheet scenario   5: "if Intake is processed then cancel button is disabled"
// Sheet scenario   9: "transactions created from Intake are displayed in the
//                      transaction tab of the Intake"
// Sheet scenario 120: "Process button is not displayed after Intake is
//                      processed with full quantity"
//
// Verified live 2026-08-31 by comparing a Released intake against a Processed
// one. IMPORTANT nuance for scenario 5: once an intake is Processed the Cancel
// action is REMOVED from the More menu entirely, not merely greyed out — unlike
// the CXO, where Cancel stays visible with aria-disabled="true". Each test
// therefore establishes the contrast (Released has it, Processed does not)
// rather than asserting a single page in isolation, which would pass even if
// the menu were empty for an unrelated reason.
// ═════════════════════════════════════════════════════════════════════════════
test.describe('Intake — Transactions tab & action availability', () => {

    test.describe.configure({ timeout: 180000 });

    const RELEASED_STATUSES  = ['Released'];
    const PROCESSED_STATUSES = ['Processed'];

    /** Find an intake in one of `statuses` from the listing; null when none. */
    async function findIntakeWithStatus(page, statuses) {
        await page.goto(`${data.loginUrl}/intakes`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await page.waitForTimeout(1500);
        return page.evaluate((wanted) => {
            const ths = [...document.querySelectorAll('th')];
            const si = ths.findIndex(t => (t.textContent || '').trim().startsWith('Status'));
            if (si === -1) return null;
            for (const r of document.querySelectorAll('tbody tr')) {
                const tds = r.querySelectorAll('td');
                const st = ((tds[si] || {}).textContent || '').trim();
                if (!wanted.includes(st)) continue;
                const a = r.querySelector('a');
                if (!a) continue;
                return { code: (tds[0].textContent || '').trim(), href: a.getAttribute('href'), status: st };
            }
            return null;
        }, statuses);
    }

    /** Every listed intake (first page) whose Status is one of `statuses`. */
    async function listIntakesWithStatus(page, statuses) {
        await page.goto(`${data.loginUrl}/intakes`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await page.waitForTimeout(1500);
        return page.evaluate((wanted) => {
            const ths = [...document.querySelectorAll('th')];
            const si = ths.findIndex(t => (t.textContent || '').trim().startsWith('Status'));
            if (si === -1) return [];
            const out = [];
            for (const r of document.querySelectorAll('tbody tr')) {
                const tds = r.querySelectorAll('td');
                const st = ((tds[si] || {}).textContent || '').trim();
                const a = r.querySelector('a');
                if (wanted.includes(st) && a) {
                    out.push({ code: (tds[0].textContent || '').trim(), href: a.getAttribute('href'), status: st });
                }
            }
            return out;
        }, statuses);
    }

    async function openApp(page) {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        return a;
    }

    test('Transactions tab lists the Intake\'s linked requisitions, negotiations and quote requests @Intake @Transactions', async ({ page }) => {
        test.setTimeout(240000);
        const a = await openApp(page);

        // Use a Processed intake that was CONVERTED (has downstream records), not
        // just the top Processed row. "Mark Processed" (test above) sets Processed
        // with NO transaction, and its intake then sits first in the listing - the
        // tab correctly shows "No Transactions Yet" and this test failed on it
        // (full runs 2026-10-01 and 2026-10-06, INT-FNSE-26-715).
        const candidates = await listIntakesWithStatus(page, PROCESSED_STATUSES);
        let target = null;
        for (const c of candidates.slice(0, 8)) {
            await a.openIntakeById(c.href.split('/').pop(), 'transactions');
            const empty = await page.getByText('No Transactions Yet').first()
                .waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
            if (!empty) { target = c; break; }
            console.log(`[INTAKE] ${c.code} is Processed with no transactions (marked, not converted) - skipping`);
        }
        expect(target, 'none of the first 8 Processed intakes has any linked transaction').not.toBeNull();
        console.log(`[INTAKE] using ${target.code}`);

        const sections = await a.assertIntakeTransactionsTabStructure();

        // A Processed intake must have produced at least one downstream
        // transaction, otherwise the tab is not reflecting reality.
        const total = sections['Linked Requisitions'].rowCount
                    + sections['Linked Negotiations'].rowCount
                    + sections['Linked Quote Requests'].rowCount;
        if (PROCESSED_STATUSES.includes(target.status)) {
            expect(total, `${target.code} is Processed but shows no linked transactions`)
                .toBeGreaterThan(0);
        }

        for (const key of Object.keys(sections)) {
            for (const code of sections[key].codes) expect(code.length).toBeGreaterThan(0);
        }
    });

    test('Process button and Cancel are available on a Released intake @Intake @Process @Baseline', async ({ page }) => {
        const a = await openApp(page);

        const released = await findIntakeWithStatus(page, RELEASED_STATUSES);
        test.skip(!released, 'no Released intake available to establish the baseline');

        await a.openIntakeById(released.href.split('/').pop());

        // Baseline for scenarios 5 + 120: both affordances exist BEFORE processing.
        expect(await a.hasV4HeaderButton('Process'),
            `${released.code} is Released but shows no Process button`).toBeTruthy();

        const items = await a.getV4MoreMenuItems();
        expect(items, `${released.code} More menu has no Cancel`).toContain('Cancel');
        expect(await a.isV4MenuItemDisabled('Cancel'),
            `${released.code} is Released — Cancel should be actionable`).toBeFalsy();
        await a.closeV4MoreMenu();
    });

    test('Processed intake no longer offers Cancel @Intake @Cancel @S5', async ({ page }) => {
        const a = await openApp(page);

        const processed = await findIntakeWithStatus(page, PROCESSED_STATUSES);
        test.skip(!processed, 'no Processed intake available');

        await a.openIntakeById(processed.href.split('/').pop());
        expect(await a.readV4StatusChip()).toBe('Processed');

        const items = await a.getV4MoreMenuItems();
        await a.closeV4MoreMenu();

        // The action is removed rather than disabled on this build — assert the
        // outcome (not cancellable) without over-fitting to either mechanism.
        const state = await a.isV4MenuItemDisabled('Cancel');
        const notCancellable = state === null || state === true;
        expect(notCancellable,
            `${processed.code} is Processed but Cancel is still actionable (menu: ${items.join(', ')})`)
            .toBeTruthy();
        console.log(`[INTAKE] ${processed.code} Processed → Cancel ${state === null ? 'absent' : 'disabled'}`);
    });

    test('Processed intake no longer shows the Process button @Intake @Process @S115', async ({ page }) => {
        const a = await openApp(page);

        const processed = await findIntakeWithStatus(page, PROCESSED_STATUSES);
        test.skip(!processed, 'no Processed intake available');

        await a.openIntakeById(processed.href.split('/').pop());
        expect(await a.readV4StatusChip()).toBe('Processed');

        expect(await a.hasV4HeaderButton('Process'),
            `${processed.code} is Processed but still shows a Process button`).toBeFalsy();

        // "Mark Processed" must be gone too — it is the menu equivalent.
        const items = await a.getV4MoreMenuItems();
        await a.closeV4MoreMenu();
        expect(items).not.toContain('Mark Processed');
    });
});
