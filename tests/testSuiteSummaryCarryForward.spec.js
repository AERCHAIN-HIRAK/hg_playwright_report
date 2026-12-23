import { test } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import fs from 'fs';
import path from 'path';
import { fixturePath } from '../pages/fixturePath';

// ─────────────────────────────────────────────────────────────────────────────
// Summary carry-forward: CXO → Intake → RFX
//
// The "Summary of the document" entered on each module must survive every
// later step on that record — save as draft, edit, submit, amend, amend
// submit — and never vanish. One test per module, run serially on ONE chain:
// the Intake is created on this run's CXO and the RFX converted from this
// run's Intake.
//
// Each module gets its own run-unique summary, so a carried-forward value can
// never be mistaken for a fresh one (the RFX form pre-fills its summary from
// the intake, and the fixture's default summary is shared by every chain).
//
// RFX has no Save-as-draft (see testSuiteSaveEditSubmit), so its steps start
// at submit. Amend is offered as soon as the RFX is Released.
// ─────────────────────────────────────────────────────────────────────────────

const DATA_FILE = fixturePath();
const stamp = Date.now();
const SUMMARY = {
    cxo:    `HG CXO summary ${stamp}`,
    intake: `HG Intake summary ${stamp}`,
    rfx:    `HG RFX summary ${stamp}`,
};
const d = {
    ...data,
    cxo:    { ...data.cxo,    summary: SUMMARY.cxo },
    intake: { ...data.intake, summary: SUMMARY.intake },
};

test.describe.serial('Summary carry-forward CXO → Intake → RFX', () => {

    test.describe.configure({ timeout: 1800000 });

    // createCxoDraft / createIntakeDraft / save*Code rewrite the shared fixture.
    // Tests 2 and 3 need this run's pointers, so restore only once at the end.
    let fixtureSnapshot;
    test.beforeAll(() => { fixtureSnapshot = fs.readFileSync(DATA_FILE, 'utf-8'); });
    test.afterAll(() => { fs.writeFileSync(DATA_FILE, fixtureSnapshot); });

    test('CXO: summary survives save → edit → submit → amend → amend submit @Summary @CXO', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(d);

        await a.clickCxoTab();
        await a.assertCxoListingPage();
        await a.clickCreateCxo();
        await a.assertCxoCreatePage();
        await a.waitForCreatePageLoaded();

        // Save as draft
        await a.createCxoDraft(d);
        await a.assertCxoStatusDraft();
        await a.assertOverviewSummary(SUMMARY.cxo);

        // Edit (form pre-filled) → Submit
        await a.editDraftCxoAndSubmit(' - draft edit', {
            onFormOpen: () => a.assertFormSummary(SUMMARY.cxo),
        });
        await a.assertCxoStatusPendingApproval();
        await a.assertOverviewSummary(SUMMARY.cxo);
        await a.approveAllStages('Approved by automation');
        await a.assertCxoStatusReleased();

        // Amend (form pre-filled) → amend submit → approve
        await a.amendCxo(d, { onFormOpen: () => a.assertFormSummary(SUMMARY.cxo) });
        await a.assertOverviewSummary(SUMMARY.cxo);
        await a.approveAllStages('Approved by automation');
        await a.assertCxoStatusReleased();
        await a.assertOverviewSummary(SUMMARY.cxo);
        await a.saveCxoCode();
    });

    test('Intake: summary survives save → edit → submit → amend → amend submit @Summary @Intake', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(d);

        // Created on the CXO from test 1 (savedCxo is read from disk).
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();

        // Save as draft
        await a.createIntakeDraft(d);
        await a.assertIntakeStatusDraft();
        await a.assertOverviewSummary(SUMMARY.intake);

        // Edit (form pre-filled) → Submit → approve
        await a.editAndResubmitDraftIntake(d, {
            onFormOpen: () => a.assertFormSummary(SUMMARY.intake),
        });
        await a.assertOverviewSummary(SUMMARY.intake);
        await a.approveIntakeUntilReleased(d, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        const baseCode = await a.readIntakeViewCode();

        // Amend (form pre-filled) → amend submit → approve
        // Amend DOWN (100 → 80): an amend that raises the intake past its ₹2,00,000
        // CXO is refused with "CXO … amount is consumed" (QA, 2026-12-18); it was 150.
        await a.amendIntake(d, '80', { onFormOpen: () => a.assertFormSummary(SUMMARY.intake) });
        await a.assertOverviewSummary(SUMMARY.intake);
        await a.approveIntakeUntilReleased(d, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.assertIntakeAmendSuffix(baseCode, 1);
        await a.assertOverviewSummary(SUMMARY.intake);
        await a.saveIntakeCode();
    });

    test('RFX: summary survives submit → amend → amend submit @Summary @RFX', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(d);

        // Convert this run's intake → RFX with its own summary.
        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        await a.clickIntakeProcess();
        await a.clickSendForSourcing();
        await a.expandSourcingSections();
        await a.fillSourcingSummary(SUMMARY.rfx);
        await a.selectSourcingPaymentTerms();
        await a.fillSourcingCommercialBidDueDate(d);
        await a.fillSourcingTechnicalBidDueDate(d);
        await a.fillSourcingExpectedDeliveryDate(d);
        await a.addSourcingSupplier(d);
        await a.submitSourcingEvent();
        await a.assertOverviewSummary(SUMMARY.rfx);
        await a.approveSourcingUntilReleased();
        await a.saveSourcingEventCode();
        await a.assertOverviewSummary(SUMMARY.rfx);

        // Amend (form pre-filled) → amend submit → approve
        await a.amendRfx({ onFormOpen: () => a.assertFormSummary(SUMMARY.rfx) });
        await a.assertOverviewSummary(SUMMARY.rfx);
        await a.approveSourcingUntilReleased();
        await a.assertSourcingStatusReleased();
        await a.assertOverviewSummary(SUMMARY.rfx);
    });
});
