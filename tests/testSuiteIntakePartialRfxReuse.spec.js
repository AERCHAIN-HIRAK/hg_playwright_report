import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { buildRfxToForeclose, buildAwardToPrSubmitted } from '../pages/chainBuilders';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// Partial RFX conversion, then the intake is closed — scenario 6
//
//   Sheet wording: "after partially processing an Intake … and marking the Intake
//   as Processed, the remaining CXO amount is correctly reusable."
//
// QA RULING 2026-12-18 (overrides the sheet): marking an intake Processed counts
// its UNCONVERTED amount as CONSUMED. So on a ₹2,00,000 CXO with intake 1 = 100,
// only 50 sent to RFX → PR, and intake 1 then marked Processed, the CXO has
// nothing left: a new intake for the other 50 is refused with the toast
// "CXO <code> amount is consumed". Verified on CXO-FNSE-26-1528 and -1533.
//
// The test therefore checks:
//   1. after a 50-of-100 conversion the intake reads "Partially Processed"
//      (not "Processed"), and
//   2. after Mark Processed, a second intake for the remaining 50 is refused.
//
// Until 2026-12-18 step 2 expected the second intake to go through to a PR.
// ─────────────────────────────────────────────────────────────────────────────

const INTAKE1_QTY = 100;   // the intake carries the CXO's full quantity
const RFX1_QTY = 50;       // …but only half of it is converted to the RFX
const INTAKE2_QTY = 50;    // the unconverted half, asked for again — refused

let dataSnapshot = null;

test.describe('Intake — partial RFX conversion, then the intake is closed', () => {

    test.beforeAll(() => { dataSnapshot = snapshotFixtures(); });

    // Two full chains rewrite savedCxo … savedRequisition, which other suites
    // read as fixtures. Restore them; the UAT records themselves remain.
    test.afterAll(() => { restoreFixtures(dataSnapshot, { tag: 'S6' }); });

    test('half an intake is converted to an RFX, the intake is closed, and the CXO\'s '
        + 'unconverted half counts as consumed (a new intake for it is refused) @Intake @RFX @Budget @S6 @Slow',
        async ({ page }) => {
            test.setTimeout(3_600_000); // 60 min — one CXO-to-PR chain, then a refused intake

            const a = new NSEFoundationActions(page);
            await page.setViewportSize({ width: 1800, height: 900 });
            await a.openApp(data);

            // ── Chain 1: CXO → intake (100) → RFX for only 50 → quote → foreclose.
            await buildRfxToForeclose(a, data, { intakeQty: INTAKE1_QTY, rfxQty: RFX1_QTY });
            const cxoCode = a.getSavedCxoCode();
            const intake1 = a.getSavedIntakeCode();
            console.log(`[S6] CXO ${cxoCode} | intake 1 ${intake1} (qty ${INTAKE1_QTY}, RFX qty ${RFX1_QTY})`);
            await a.takeScreenshot('s6_chain1_foreclosed');

            // Award → PR → edit → submit. The submit consumes 50 × 2,000 of the CXO.
            const pr1 = await buildAwardToPrSubmitted(a, data);
            console.log(`[S6] chain 1 PR submitted: ${pr1}`);
            await a.takeScreenshot('s6_chain1_pr_submitted');

            // ── Intake 1 has only half of it converted, so it should NOT be closed
            //    yet. Read the chip rather than assuming — this is the state that
            //    makes "Mark Processed" meaningful.
            await a.openApp(data);
            await a.clickIntakeTab();
            await a.openSavedIntakeFromListing();
            // Wait for the chip: read immediately after the navigation it comes back
            // "" from a half-drawn page, and "" would satisfy the not.toBe below
            // without checking anything (that is exactly what happened on the
            // 2026-09-09 run).
            const statusBeforeClose = await a.readV4StatusChip({ timeoutMs: 30000 });
            console.log(`[S6] ${intake1} status after a 50-of-100 conversion: "${statusBeforeClose}"`);
            expect(statusBeforeClose, `no status chip rendered on ${intake1} — the assertion below `
                + 'would pass vacuously').toBeTruthy();
            expect(statusBeforeClose,
                `${intake1} converted only ${RFX1_QTY} of ${INTAKE1_QTY}, so it should still be open `
                + '(Partially Processed / Released) — a fully Processed intake would mean the partial '
                + 'conversion consumed the whole line').not.toBe('Processed');

            // ── More → Mark Processed → the intake closes with its other 50 unused.
            await a.markIntakeProcessed('Closing the partially converted intake (automation, scenario 6)');
            await a.assertIntakeStatusProcessed();
            await a.takeScreenshot('s6_intake1_marked_processed');

            // ── A SECOND intake on the SAME CXO for the remaining 50 is REFUSED.
            //    QA 2026-12-18: marking an intake Processed counts its unconverted
            //    amount as CONSUMED, so the CXO has nothing left. The user sees the
            //    toast "CXO <code> amount is consumed". (Until 2026-12-18 this test
            //    expected the remaining half to be reusable.)
            await a.clickIntakeTab();
            await a.clickCreateIntake();
            await a.assertIntakeCreatePage();
            await a.waitForCreatePageLoaded();
            const msg = await a.expectIntakeRefused(
                () => a.createAndSubmitIntake(data, { qty: INTAKE2_QTY }), 'S6 second intake');
            expect(msg, `a new intake on ${cxoCode} after ${intake1} was marked Processed should be refused`)
                .toMatch(/amount is consumed/i);
            await a.takeScreenshot('s6_second_intake_refused');
        });

});
