import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { turnOn, turnOff } from '../utils/repeatedApprovers.js';

// ─────────────────────────────────────────────────────────────────────────────
// RFX workflow — the same approver is not allowed in two stages (steps from the
// user, 2026-12-23):
//   Org Settings → Applications → QuoteRequest → "Prevent Repeated Approvers" ON
//   → publish → clone any RFX and submit → approve stage 1 → reassign stage 2 to
//   the same person → refused → setting OFF → publish.
//
// The setting is shared by all of UAT and breaks every other RFX approval while it
// is on, so this suite never runs beside another: a full run starts it when all
// the other suites have finished (playwright.config.js). What guarantees the
// setting is turned off again is described in utils/repeatedApprovers.js.
// ─────────────────────────────────────────────────────────────────────────────

const APPROVER = 'NSEF Support Admin';

test.describe('RFX — repeated approvers', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    // Always, pass or fail — in its own page, so a broken test page cannot stop it.
    test.afterAll(async ({ browser }) => {
        test.setTimeout(900000);
        const page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1600, height: 950 } });
        try { await turnOff(page, data.login); } finally { await page.close(); }
    });

    test('An approver of one RFX stage cannot be assigned to another stage @EdgeCase @RFX @Workflow @RepeatedApprover', async ({ page }) => {
        test.setTimeout(600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });

        await a.openApp(data);
        await turnOn(page, data.login);

        // Any RFX will do as the source; one past approval always offers Clone.
        await a.openApp(data);
        await a.hoverSourcingTab();
        await a.clickQuoteRequestMenu();
        const row = page.locator('tbody tr').filter({ hasText: /Awarded|Quoted|Released/ }).first();
        await row.waitFor({ state: 'visible', timeout: 120000 });
        await row.locator('a').first().click();
        await page.waitForURL(/\/quote-requests\/\d+/, { timeout: 120000 });
        await a.cloneRfxAndSubmit(data);

        // Stage 1, as NSEF Support Admin.
        if (!(await a._waitForApproveButton({ maxReloads: 2, tag: 'RFX stage 1' }))) {
            await a.reassignWorkflowApprover('Reassigned for automated testing', 'RFX stage 1');
            expect(await a._waitForApproveButton({ maxReloads: 3, tag: 'RFX stage 1' }), `${APPROVER} could not get stage 1`).toBe(true);
        }
        await a._clickApproveWithComments('Approved by automation');
        expect(await a._isSourcingPendingApproval(120000), 'the RFX should be waiting at stage 2').toBe(true);

        // Stage 2 → the same person: refused, with the reason.
        const messages = await a.reassignApproverExpectingRefusal(APPROVER, 'Repeated approver check');
        expect(messages.join(' | '), 'the reassign should be refused with the reason')
            .toMatch(new RegExp(`Cannot reassign\\s*[:-]\\s*${APPROVER} (is )?already present in different stage of this workflow`, 'i'));

        // And nothing changed: had it gone through, Approve would now be offered to us.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await a.waitForCappDetailLoaded('RFX after the refusal');
        expect(await a._isSourcingPendingApproval(120000), 'the RFX should still be Pending Approval').toBe(true);
        expect(await a._waitForApproveButton({ maxReloads: 0, tag: 'RFX stage 2' }), `${APPROVER} was given stage 2 despite the refusal`).toBe(false);
    });
});
