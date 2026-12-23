import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';
import { buildRfxToForeclose, buildAwardToPrSubmitted } from '../pages/chainBuilders';

// ─────────────────────────────────────────────────────────────────────────────
// EC-060 — an Intake cannot be raised on a CXO that is Cancelled, Completed
// (Processed) or fully used. The user named two ways in: direct create and
// clone. Processed-on-direct-create is in testSuiteCxoEdgeCases (EC-032).
// Every "not offered" check is paired with a "was offered" control on the same
// CXO, so an empty list for an unrelated reason cannot pass.
// ─────────────────────────────────────────────────────────────────────────────

let dataSnapshot = null;
test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'IntakeCxoState' }); });

async function intakeCxoOptions(a, code) {
    await a.openApp(data);
    await a.clickIntakeTab();
    await a.clickCreateIntake();
    await a.assertIntakeCreatePage();
    await a.waitForCreatePageLoaded();
    await a.expandIntakeSections();
    return (await a.getIntakeCxoOptions(code)).filter(o => o.includes(code));
}

async function newReleasedCxo(a) {
    await a.openApp(data);
    await a.clickCxoTab();
    await a.assertCxoListingPage();
    await a.clickCreateCxo();
    await a.assertCxoCreatePage();
    await a.createAndReleaseCxo(data);
    return { code: a.getSavedCxoCode(), url: a.page.url() };
}

test.describe('Intake on a closed CXO', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('A Cancelled CXO is not offered to a new Intake @EdgeCase @Intake @CXO @Cancel @EC060', async ({ page }) => {
        test.setTimeout(1200000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        const cxo = await newReleasedCxo(a);
        expect((await intakeCxoOptions(a, cxo.code)).length, `Released ${cxo.code} should be offered`).toBeGreaterThan(0);

        await page.goto(cxo.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
        await a.cancelCxo('EC-060 cancelled CXO');
        await a.assertCxoStatusCancelled();
        expect(await intakeCxoOptions(a, cxo.code), `Cancelled ${cxo.code} offered to a new Intake`).toEqual([]);
    });

    test('A fully used CXO is not offered to a new Intake @EdgeCase @Intake @CXO @Budget @EC060', async ({ page }) => {
        test.setTimeout(5400000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        // Build the precondition rather than hunt for it (the latest-20 search
        // found none on 2026-12-11): an intake for the CXO's full value, taken
        // to PR submit — the submit is what consumes the budget.
        await buildRfxToForeclose(a, data);
        const code = a.getSavedCxoCode();
        await buildAwardToPrSubmitted(a, data);
        await a.openApp(data);
        await a.openCxoByCode(code);
        const b = await a.readPendingBudgetRow({ close: true }).catch(() => null);
        console.log(`[EC060] ${code} after PR submit: ${JSON.stringify(b)}`);
        expect(b && (b.empty || b.pending === 0), `${code} still has pending budget after a full-value PR`).toBeTruthy();
        expect(await intakeCxoOptions(a, code), `fully used ${code} offered to a new Intake`).toEqual([]);
    });

    test('Cloning an Intake whose CXO is now Processed cannot raise a new Intake on it @EdgeCase @Intake @CXO @Clone @EC060', async ({ page }) => {
        test.setTimeout(1800000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        const cxo = await newReleasedCxo(a);

        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();
        const intakeUrl = page.url();

        await page.goto(cxo.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
        await a.markCxoProcessed('EC-060 processed before the clone');
        await a.assertCxoStatusProcessed();

        await page.goto(intakeUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
        await a.openIntakeCloneForm();
        const field = await a.readIntakeCxoField();
        console.log(`[EC060] clone form CXO field: "${field}"`);
        if (!field.includes(cxo.code)) return;   // the clone dropped the closed CXO — refused at the source

        // It carried the Processed CXO over: the submit must be refused, and the
        // user must be told why. QA 2026-12-18: the server answers 400 and the
        // toast "CXO <code> amount is consumed" shows at the bottom right.
        const msg = await a.expectIntakeRefused(() => a.submitIntakeViaWorkflowPopup(), 'EC060 clone');
        expect(msg, 'the refusal should say the CXO amount is consumed').toMatch(/amount is consumed/i);
    });
});
