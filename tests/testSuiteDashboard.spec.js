import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { NSEFoundation_Locators as L } from '../pages/NSEFoundationLocators';
import data from '../pages/NSEFoundationData.json';

// ─────────────────────────────────────────────────────────────────────────────
// User's Dashboard
//
// Sheet scenarios:
//   22 clicking the Aerchain logo shows the V4 Dashboard
//   89 all pending-approval transactions appear under the My Pending Approval
//      view type
//   (92 / @S88 "CXO pending count matches between Dashboard and listing" was
//    REMOVED 2026-10-05 at QA's request - it had been skipping on the page cap.)
//   138 cancelling a transaction clears it from My Pending Approvals
//   139 the same, at any workflow stage / for all approvers
//
// The v4 root ("/") IS the dashboard. Its tab bar is rendered TWICE (desktop +
// mobile copies) — an XPath/text click can land on the inert copy and silently
// do nothing while still looking successful. Verified 2026-08-31: an XPath click
// left "All" active with 1586 rows; getByRole('tab', …) switched properly and
// the count fell to 164. Every tab switch here goes through getByRole.
// ─────────────────────────────────────────────────────────────────────────────

// Statuses that legitimately appear in a "pending my approval" queue. A record
// sitting here in a terminal state (Rejected / Cancelled / Completed) would mean
// the queue is not being cleared.
const PENDING_STATUSES = [
    'Pending Approval',
    // Since QA's workflow change of 2026-09-17 every invoice opens on a REVIEW
    // stage, so an invoice awaiting that review sits at "Pending Review" and
    // belongs in this queue - QA confirmed those transactions are displayed here
    // by design. Without it the test failed on a correctly-listed row
    // (Invoice-FNSE-26-448, full run of 2026-09-16).
    'Pending Review',
    'Pending Budget Approval',
    'Pending Amend Approval',
    'Pending Cancellation Approval',
    'Pending Inventory Approval',
    'To-review',
    'To-enrich',
    'Submitted',
];

// ── The one Cancelled CXO allowed in My Pending Approval (QA, 2026-12-07) ─────
//
// QA (2026-12-07): no Cancelled CXO other than CXO-FNSE-26-90 may be
// present. S133/S134 are about the cancel rule, so the test judges only
// Cancelled rows (Rejected rows belong to other scenarios). CXO-FNSE-26-90 is
// the single allowed exception. It is still logged on every run, and if it ever
// clears, the log says the exemption is unused and can be removed.
const KNOWN_STALE_PENDING = ['CXO-FNSE-26-90'];

/** Split rows into the ones we forgive and the ones that must fail. */
function partitionTerminalRows(rows) {
    // Match the whole code, so CXO-FNSE-26-90 never forgives CXO-FNSE-26-900.
    const isKnown = (r) => KNOWN_STALE_PENDING.some(code => r.startsWith(`${code} `));
    const exempt = rows.filter(isKnown);
    const unexpected = rows.filter(r => !isKnown(r));
    if (exempt.length) {
        console.log(`[DASH] tolerating ${exempt.length} known stale row(s): ${JSON.stringify(exempt)}`);
    } else {
        console.log('[DASH] no known stale rows present — the KNOWN_STALE_PENDING exemption is now unused and can be removed');
    }
    return { exempt, unexpected };
}

test.describe("User's Dashboard", () => {

    test.describe.configure({ timeout: 240000 });

    // The Aerchain logo's href is NOT the dashboard — it mirrors the current URL
    // (verified 2026-08-31: /cxos → href="/cxos", /intakes → href="/intakes",
    // /cxos/5744/overview → href="/cxos/5744/overview"). Navigation is driven by
    // the click handler, not the href, and it DOES reach the dashboard — so the
    // attribute is misleading but the behaviour is correct. Do not "fix" this
    // test by asserting the href.
    test('Aerchain logo opens the V4 Dashboard @Dashboard @Navigation @S19', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        // Navigate away first, so returning to the dashboard is a real change.
        await page.goto(`${data.loginUrl}/cxos`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForTimeout(3000);
        expect(page.url()).toContain('/cxos');

        const logoHref = await page.locator(`xpath=${L.aerchainLogo}/ancestor::a[1]`)
            .first().getAttribute('href');
        console.log(`[DASH] logo href on /cxos = ${logoHref}`);

        await page.locator(`xpath=${L.aerchainLogo}`).first().click();
        await page.waitForTimeout(4000);

        expect(page.url(),
            `logo click did not reach the dashboard (its href was "${logoHref}")`)
            .toMatch(/nse-capp-v4-uat\.aerchain\.io\/?$/);
        await expect(page.locator(`xpath=${L.dashboardHeading}`).first()).toBeVisible();
    });

    test('My Pending Approval shows only pending transactions @Dashboard @S85', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);
        await a.openDashboard(data);

        const allTotal = await a.getListingTotalEntries();

        await a.clickV4Tab('My Pending Approval');
        expect(await a.getActiveV4TabNames()).toContain('My Pending Approval');

        const pendingTotal = await a.getListingTotalEntries();
        expect(pendingTotal, 'no pending-approval transactions listed').toBeGreaterThan(0);

        // The pending queue is a subset of everything — if the tab did not
        // actually filter, these would be equal.
        expect(pendingTotal,
            `My Pending Approval (${pendingTotal}) is not a subset of All (${allTotal}) — the tab did not filter`)
            .toBeLessThan(allTotal);

        const rows = await a.readDashboardRows();
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) {
            expect(PENDING_STATUSES,
                `${r.code} (${r.type}) is in My Pending Approval with a non-pending status "${r.status}"`)
                .toContain(r.status);
        }
        console.log(`[DASH] All=${allTotal}, My Pending Approval=${pendingTotal}`);
    });

    // ── Sheet scenarios 138 / 139 ─────────────────────────────────────────────
    // "Cancelling a transaction removes it from the approver's My Pending
    // Approvals list", and the broader "at any workflow stage / for all
    // approvers" form of the same rule.
    //
    // Only Cancelled CXOs are judged. CXO-FNSE-26-90 is the one Cancelled CXO
    // QA allows here (see KNOWN_STALE_PENDING); any other Cancelled CXO fails.
    //
    // 139 is covered only for the CXO module and the logged-in approver;
    // proving "all approvers" needs a second approver account.
    test('no Cancelled CXO other than CXO-FNSE-26-90 remains in My Pending Approval @Dashboard @S133 @S134', async ({ page }) => {
        const a = new NSEFoundationActions(page);
        await page.setViewportSize({ width: 1800, height: 900 });
        await a.openApp(data);

        await page.goto(`${data.loginUrl}/cxos`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        // The tab switch is slow: right after the click the footer still shows the
        // All tab's total (1198 vs 94 on 2026-12-07). Wait for it to change first.
        const allFooter = await page.locator(`xpath=${L.dashboardPaginationInfo}`).first().innerText({ timeout: 120000 });
        await a.clickV4Tab('My Pending Approval');
        await expect.poll(() => page.locator(`xpath=${L.dashboardPaginationInfo}`).first().innerText(),
            { timeout: 120000, message: 'the My Pending Approval tab never applied' }).not.toBe(allFooter);

        const terminal = await a.findTerminalStatusRowsAcrossPages();
        const cancelled = terminal.filter(r => r.endsWith('(Cancelled)'));
        console.log(`[DASH] Cancelled CXOs in My Pending Approval: ${JSON.stringify(cancelled)}`);
        const { unexpected } = partitionTerminalRows(cancelled);

        expect(unexpected,
            `these CXOs are Cancelled but still sit in My Pending Approval (only CXO-FNSE-26-90 is allowed): ${JSON.stringify(unexpected)}`)
            .toEqual([]);
    });
});
