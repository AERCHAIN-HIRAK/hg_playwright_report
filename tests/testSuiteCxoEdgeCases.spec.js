import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { NSEFoundation_Locators as L } from '../pages/NSEFoundationLocators';
import { budgetSpendActions } from '../pages/budgetSpendActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// CXO edge cases (edge-case sheet 2026-12-08):
//   EC-016  everything filled but the Title → blocked on the Title
//   EC-033  Revert Pending Budget refuses bad amounts; a partial revert works
//   EC-005  Pending = Value − Consumed − Reverted after a revert and a cancelled child
//   EC-026  a CXO whose only child is cancelled can be cancelled; budget released
//   EC-031  amending twice gives the code /1 then /2
//   EC-032  a Processed CXO is not offered to new Intakes / Non-PO invoices,
//           but its unused budget can still be reverted by hand
//
// Already covered elsewhere, not repeated here: EC-025 (Cancel disabled while a
// child is active — testSuiteNsefCXOtest) and the consumed leg of EC-005
// (Pending = Value − Consumed after a PR submit — testSuiteCxoRevertPartialBudget).
// ─────────────────────────────────────────────────────────────────────────────

// Parent budget of the "Dont Touch" item these CXOs draw on (see S149).
const BUDGET_URL = process.env.S149_BUDGET_URL || 'https://nse-capp-uat.aerchain.io/budgets/369';
const CXO_VALUE = parseFloat(data.lineItem.quantity) * parseFloat(data.lineItem.suggestedPrice);

let dataSnapshot = null;
test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });
test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'CxoEdgeCases' }); });

async function openCxoCreate(a) {
    await a.openApp(data);
    await a.clickCxoTab();
    await a.assertCxoListingPage();
    await a.clickCreateCxo();
    await a.assertCxoCreatePage();
    await a.waitForCreatePageLoaded();
}

test.describe('CXO edge cases', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('Everything filled except the Title is blocked on the Title @EdgeCase @CXO @Negative @EC016', async ({ page }) => {
        test.setTimeout(600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await openCxoCreate(a);
        await a.fillAllCxoSections(data);
        await a.typeTitle('');
        await a.clickSubmitExpectingError();
        await a.assertToast(L.cxoTitleRequiredToast);
        await a.assertStillOnCreatePage();
    });
});

// ── EC-180: unusual text survives the round trip ─────────────────────────────
test.describe('CXO title text', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('Hindi, emoji and &<>" in a title show unchanged on the page and the listing @EdgeCase @CXO @Text @EC180', async ({ page }) => {
        test.setTimeout(900000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        const TAG = `ec180-${Date.now() % 100000}`;
        const TITLE = `HG स्वचालन परीक्षण 🚀✅ & <b>bold</b> "q" ${TAG}`;
        await openCxoCreate(a);
        await a.createCxoDraft({ ...data, cxo: { ...data.cxo, title: TITLE } });

        // View page: the exact text, rendered as text (no <b> element made from it).
        await expect(page.getByText(TITLE, { exact: true }).first(), 'title on the CXO page').toBeVisible({ timeout: 120000 });
        expect(await page.locator('b', { hasText: 'bold' }).count(), 'the title\'s <b> was rendered as HTML').toBe(0);

        // Listing: the row for this CXO carries the same text.
        await a.clickCxoTab();
        await a.assertCxoListingPage();
        // Drafts are not in the default "All" tab, only under "Draft" (user,
        // 2026-12-14). A draft has no CXO code yet (getSavedCxoCode held the page
        // id, 7917, on 2026-12-11), so find the row by the title's unique tag.
        await a.clickV4Tab('Draft');
        expect(await a.getActiveV4TabNames(), 'the Draft tab did not become active').toContain('Draft');
        const row = page.locator('tbody tr', { hasText: TAG }).first();
        await expect(row, `the draft titled …${TAG} is not on the first listing page`).toBeVisible({ timeout: 120000 });
        expect((await row.innerText()).replace(/\s+/g, ' '), 'title in the CXO listing').toContain(TITLE.replace(/\s+/g, ' '));
    });
});

// ── EC-177: the session dies while a form is being filled ───────────────────
// Simulated by deleting this browser context's cookies and storage (agreed with
// the user, 2026-12-10). Only this test's own context is affected.
test.describe('Session expiry mid-form', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('Saving after the session has expired warns the user instead of failing silently @EdgeCase @CXO @Session @EC177', async ({ page, context }) => {
        test.setTimeout(600000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await openCxoCreate(a);
        await a.fillAllCxoSections(data);

        await context.clearCookies();
        await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} });

        const saveBtn = page.locator(L.cxoSaveDraftBtn).first();
        await saveBtn.click();
        const warned = page.getByText(/session|expired|log ?in again|sign ?in|unauthori[sz]ed|not authenticated/i).first();
        const outcome = await Promise.race([
            page.waitForURL(/auth|login/i, { timeout: 120000 }).then(() => 'login page'),
            warned.waitFor({ state: 'visible', timeout: 120000 }).then(async () => `message: ${(await warned.innerText()).trim()}`),
            page.waitForURL(/\/cxos\/[^/]+\/overview/, { timeout: 120000 }).then(() => 'saved'),
        ]).catch(() => 'nothing');
        console.log(`[EC177] save after the session was cleared → ${outcome} (${page.url()})`);
        await a.takeScreenshot('cxo_ec177_session_expired');
        // "saved" is not a loss (the app still held a live token); only a save
        // that neither lands, warns nor redirects loses the user's work silently.
        expect(outcome, 'with the session gone the save neither landed, warned, nor sent the user to log in').not.toBe('nothing');
    });
});

// ── EC-033 → EC-005 → EC-026 on one CXO ─────────────────────────────────────
test.describe.serial('CXO revert, formula and cancel on one CXO', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    const PARTIAL = 10.55;   // a decimal, partial revert
    let page, a, cxoUrl;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => { await page?.close(); });

    const openCxo = async () => {
        await page.goto(cxoUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
    };
    const expectFormula = (b, tag) => {
        const expected = b.transactionValue - (b.consumed || 0) - (b.reverted || 0);
        expect(b.pending, `${tag}: Pending = Value ${b.transactionValue} − Consumed ${b.consumed} − Reverted ${b.reverted}`)
            .toBeCloseTo(expected, 2);
    };

    test('Revert Pending Budget refuses bad amounts; a partial decimal revert goes through @EdgeCase @CXO @RevertBudget @EC033', async () => {
        test.setTimeout(1200000);
        await openCxoCreate(a);
        await a.createAndReleaseCxo(data);
        cxoUrl = page.url();

        const v = await a.checkRevertDialogValidation();
        expect(Number(v.overPending), 'an amount above pending is cut back to the pending value').toBe(v.pending);
        expect(Number(v.negative), 'the minus sign is not accepted').toBeGreaterThanOrEqual(0);
        expect(v.zeroRefused, 'a rollback of 0 is refused with a message').toBe(true);
        expect(v.submitEnabledUnticked, 'Submit with no item ticked').toBe(false);

        await openCxo();
        await a.revertPendingBudget({ amount: PARTIAL, remarks: 'EC-033 partial decimal revert' });
        const after = await a.readPendingBudgetRow({ close: true });
        expect(after.reverted, 'reverted after the partial revert').toBeCloseTo(PARTIAL, 2);
        expect(after.pending, 'pending after the partial revert').toBeCloseTo(CXO_VALUE - PARTIAL, 2);
    });

    test('Pending stays Value − Consumed − Reverted through a revert and a cancelled child @EdgeCase @CXO @Budget @EC005', async () => {
        test.setTimeout(1800000);
        await openCxo();
        expectFormula(await a.readPendingBudgetRow({ close: true }), 'after the partial revert');

        // A child Intake on this CXO, released, then cancelled.
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
        await a.createAndSubmitIntake(data, { qty: 50 });
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();
        await a.cancelIntake('EC-005 cancelled child');
        await a.assertCxoStatusCancelled();   // same status chip on the intake page

        await openCxo();
        const b = await a.readPendingBudgetRow({ close: true });
        expectFormula(b, 'after the cancelled child');
        expect(b.pending, 'a cancelled child holds nothing').toBeCloseTo(CXO_VALUE - PARTIAL, 2);
    });

    test('A CXO whose only child is cancelled can be cancelled, releasing its budget @EdgeCase @CXO @Cancel @Budget @EC026', async () => {
        test.setTimeout(1800000);
        const bs = new budgetSpendActions(page);
        await openCxo();
        const pending = (await a.readPendingBudgetRow({ close: true })).pending;
        const before = await bs.readEstimatedSpendAt(BUDGET_URL, 'EC026-before');

        await openCxo();
        await a.openCxoMoreMenu();
        await a.assertCxoMenuItemEnabled('Cancel');
        await a.closeCxoMoreMenu();
        await a.cancelCxo('EC-026 all children cancelled');
        await a.assertCxoStatusCancelled();

        const after = await bs.waitForEstimatedSpend(BUDGET_URL, before - pending, { tag: 'EC026-after' });
        expect(after.settled, `Estimated Spend should fall by the CXO's pending ${pending} from ${before}; `
            + `observed ${JSON.stringify(after.seen)}`).toBeTruthy();
    });
});

// ── EC-031 → EC-032 on one CXO ──────────────────────────────────────────────
test.describe.serial('CXO amend suffix, then Process', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let page, a, baseCode, cxoUrl;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => { await page?.close(); });

    test('Amending a CXO twice gives its code /1 then /2 @EdgeCase @CXO @Amend @EC031', async () => {
        test.setTimeout(2400000);
        await openCxoCreate(a);
        await a.createAndReleaseCxo(data);
        baseCode = a.getSavedCxoCode().replace(/\/\d+$/, '');
        cxoUrl = page.url();

        for (const n of [1, 2]) {
            await a.amendCxo(data);
            await a.approveAllStages('Approved by automation');
            await a.assertCxoStatusReleased();
            await expect(page.getByText(`${baseCode}/${n}`, { exact: true }).first(),
                `CXO code after amend #${n}`).toBeVisible({ timeout: 120000 });
            console.log(`[EC031] amend #${n} → ${baseCode}/${n}`);
        }
    });

    test('A Processed CXO is not offered to new Intakes, yet its budget can still be reverted @EdgeCase @CXO @Process @EC032', async () => {
        test.setTimeout(1800000);
        const intakeOptions = async () => {
            await a.clickIntakeTab();
            await a.clickCreateIntake();
            await a.assertIntakeCreatePage();
            await a.waitForCreatePageLoaded();
            return (await a.getIntakeCxoOptions(baseCode)).filter(o => o.includes(baseCode));
        };
        // Control: while Released the CXO IS offered, so "not offered" later is
        // down to Process and nothing else.
        expect((await intakeOptions()).length, `Released ${baseCode} should be offered to a new Intake`).toBeGreaterThan(0);

        await page.goto(cxoUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
        await a.markCxoProcessed('EC-032 processed with unused value');
        await a.assertCxoStatusProcessed();

        // No auto-reversal: the unused value is still pending, and a manual
        // revert still works.
        const b = await a.readPendingBudgetRow({ close: true });
        expect(b.pending, 'Process must not auto-revert the unused value').toBeCloseTo(CXO_VALUE, 2);
        await a.revertPendingBudget({ amount: 1, remarks: 'EC-032 manual rollback after Process' });
        const after = await a.readPendingBudgetRow({ close: true });
        expect(after.reverted, 'manual rollback after Process').toBeCloseTo(1, 2);

        // New Intake: the Processed CXO is not in the CXO Transaction list.
        expect(await intakeOptions(), `Processed ${baseCode} offered to a new Intake`).toEqual([]);
    });
});

// ── EC-032, Non-PO leg: a Processed Non-PO CXO is not offered to an invoice ──
test.describe('CXO Process — Non-PO invoice', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('A Processed Non-PO CXO is not offered to a new Non-PO invoice @EdgeCase @CXO @Process @NonPO @EC032', async ({ page }) => {
        test.setTimeout(1200000);
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        const nonPoData = { ...data, cxo: { ...data.cxo, transactionFlowType: 'Non-PO Based' } };
        await openCxoCreate(a);
        await a.createAndReleaseCxo(nonPoData);
        const code = a.getSavedCxoCode();
        const cxoUrl = page.url();
        const offered = async () => {
            await a.openNonPoInvoiceCreatePage({ direct: true });
            await a.uploadNonPoInvoiceDocument(data);
            await a.selectNonPoTemplate(data);
            await a.expandNonPoSections();
            return (await a.getSelectableCxoCodes()).filter(c => c.includes(code));
        };
        // Control: while Released it IS offered.
        expect((await offered()).length, `Released ${code} should be offered to a Non-PO invoice`).toBeGreaterThan(0);

        await a.openApp(data);
        await page.goto(cxoUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(8000);
        await a.markCxoProcessed('EC-032 processed with unused value');
        await a.assertCxoStatusProcessed();

        expect(await offered(), `Processed ${code} offered to a Non-PO invoice`).toEqual([]);
    });
});
