import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// EC-059 — an Intake worth more than what is left on its CXO is REFUSED, in every
// flow. Confirmed by QA 2026-12-18: the server answers 400 and the user sees the
// toast "CXO <code> amount is consumed" at the bottom right; the dialog stays
// open and no intake is created. The flows the user listed are all covered here,
// each on its own fresh CXO: direct create, amend, recalled-draft edit, and
// reject-edit.
//
// HISTORY: until Dec 2026 the app ACCEPTED an over-value intake and only blocked
// its PR at submit; this file then asserted acceptance plus a PR-level budget
// stop. That PR test was removed (2026-12-18) — with the intake refused, no
// over-value PR can be reached any more.
//
// The fifth flow they named, "CXO" (amend the CXO down after the intake
// exists), is NOT automated: a CXO cannot be amended once it has a child
// (user's own rule, 2026-12-09). Raised with the user instead.
// ─────────────────────────────────────────────────────────────────────────────

const CXO_VALUE = parseFloat(data.lineItem.quantity) * parseFloat(data.lineItem.suggestedPrice);   // 200000
const PRICE = parseFloat(data.intake.itemSuggestedPrice);                                         // 2000
const OVER_QTY = String(Math.ceil((CXO_VALUE * 1.5) / PRICE));                                    // 150 → 300000
const BASE_QTY = '100';

test.describe('Intake above the CXO value', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
    });
    test.afterAll(async () => {
        restoreFixtures(dataSnapshot, { tag: 'IntakeOverCxoValue' });
        await page?.close();
    });

    // Each test makes its own CXO: the one from test 1 already carries an intake,
    // and a used CXO must never be reused by another test (QA, 2026-12-15).
    const newIntake = async (qty) => {
        await a.openApp(data);
        await a.createFreshReleasedCxo(data, 'EC059');
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
        await a.createAndSubmitIntake(data, { qty });
    };

    const REFUSAL = /amount is consumed/i;

    test('An Intake created straight over the CXO value is refused @EdgeCase @Intake @Budget @EC059', async () => {
        test.setTimeout(2700000);
        await a.openApp(data);
        await a.createFreshReleasedCxo(data, 'EC059');
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
        const msg = await a.expectIntakeRefused(() => a.createAndSubmitIntake(data, { qty: OVER_QTY }), 'EC059 create');
        expect(msg, 'the refusal should say the CXO amount is consumed').toMatch(REFUSAL);
    });

    test('Amending an Intake up past the CXO value is refused @EdgeCase @Intake @Amend @Budget @EC059', async () => {
        test.setTimeout(2700000);
        await newIntake(BASE_QTY);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        const msg = await a.expectIntakeRefused(() => a.amendIntake(data, OVER_QTY), 'EC059 amend');
        expect(msg, 'the refusal should say the CXO amount is consumed').toMatch(REFUSAL);
    });

    test('Editing a recalled draft Intake up past the CXO value is refused @EdgeCase @Intake @Draft @Budget @EC059', async () => {
        test.setTimeout(2700000);
        await newIntake(BASE_QTY);
        await a.recallIntake('EC-059 recall to edit');
        await a.assertIntakeStatusDraft();
        const msg = await a.expectIntakeRefused(
            () => a.editAndResubmitDraftIntake(data, { onFormOpen: () => a.changeIntakeLineItemQty(OVER_QTY) }),
            'EC059 draft edit');
        expect(msg, 'the refusal should say the CXO amount is consumed').toMatch(REFUSAL);
    });

    test('Editing a rejected Intake up past the CXO value is refused @EdgeCase @Intake @Reject @Budget @EC059', async () => {
        test.setTimeout(2700000);
        await newIntake(BASE_QTY);
        await a.rejectIntake('EC-059 reject to edit');
        await a.assertIntakeStatusRejected();
        const msg = await a.expectIntakeRefused(() => a.editAndResubmitRejectedIntake(data, OVER_QTY), 'EC059 reject edit');
        expect(msg, 'the refusal should say the CXO amount is consumed').toMatch(REFUSAL);
    });
});
