import { test, expect } from '@playwright/test';
import { NSEFoundationActions } from '../pages/NSEFoundationActions';
import { SupplierPortalActions } from '../pages/SupplierPortalActions';
import { auctionActions, sappAuctionActions } from '../pages/auctionActions';
import data from '../pages/NSEFoundationData.json';
import { snapshotFixtures, restoreFixtures } from '../pages/fixtureGuard';

// ─────────────────────────────────────────────────────────────────────────────
// Supplier block edge cases (edge-case sheet 2026-12-08):
//   EC-075  supplier blocked AFTER being invited to an RFX → cannot quote
//   EC-151  blocking a supplier with open POs warns about them
//   EC-055  a blocked supplier is not offered on a Non-PO invoice
//
// Only the spare supplier HG HF Test 001 (id 30485, SAPP nsehg01@mail.com) is
// ever blocked, and it is ALWAYS unblocked again (user, 2026-12-10): the last
// test unblocks it, afterAll unblocks it if a step failed, and the NSEF login
// setup unblocks it if a run died before either could. Other suites use it —
// invoice PDF extraction pre-selects it and it is S2 in the Auction flows.
// ─────────────────────────────────────────────────────────────────────────────

const SUPPLIER_ID = 30485;
const SUPPLIER = 'HG HF Test 001';
const SUPPLIER_LOGIN = 'nsehg01@mail.com';

test.describe.serial('Blocked supplier', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    let dataSnapshot = null;
    let page, a, rfxUrl, blockDialogText;

    test.beforeAll(async ({ browser }) => {
        dataSnapshot = snapshotFixtures();
        page = await browser.newPage({ storageState: 'auth.nsef.json', viewport: { width: 1800, height: 900 } });
        a = new NSEFoundationActions(page);
        await a.openApp(data);
        await a.ensureSupplierUnblocked(SUPPLIER_ID);
        // ensureSupplierUnblocked leaves us on the supplier's page — go back home.
        await a.openApp(data);
    });
    test.afterAll(async () => {
        try { await a.ensureSupplierUnblocked(SUPPLIER_ID); }
        finally {
            restoreFixtures(dataSnapshot, { tag: 'SupplierBlock' });
            await page?.close();
        }
    });

    test('A supplier blocked after being invited to an RFX cannot quote @EdgeCase @Supplier @Block @RFX @EC075', async ({ browser }) => {
        test.setTimeout(3600000);

        // CXO → Intake → RFX inviting our usual supplier AND the spare one.
        await a.clickCxoTab();
        await a.assertCxoListingPage();
        await a.clickCreateCxo();
        await a.assertCxoCreatePage();
        await a.createAndReleaseCxo(data);
        await a.clickIntakeTab();
        await a.clickCreateIntake();
        await a.assertIntakeCreatePage();
        await a.waitForCreatePageLoaded();
        await a.createAndSubmitIntake(data);
        await a.approveIntakeUntilReleased(data, 'Approved by automation');
        await a.assertIntakeStatusReleased();
        await a.saveIntakeCode();
        await a.clickIntakeTab();
        await a.openSavedIntakeFromListing();
        await a.clickIntakeProcess();
        await a.clickSendForSourcing();
        await a.expandSourcingSections();
        await a.selectSourcingPaymentTerms();
        await a.fillSourcingCommercialBidDueDate(data);
        await a.fillSourcingTechnicalBidDueDate(data);
        await a.fillSourcingExpectedDeliveryDate(data);
        await a.addSourcingSupplierNamed('HG Automation SUPP');
        await a.addSourcingSupplierNamed(SUPPLIER);
        await a.submitSourcingEvent();
        await a.saveSourcingEventCode();
        await a.approveSourcingUntilReleased();
        rfxUrl = page.url().replace(/\/(overview|evaluations|analysis|awards|transactions).*$/, '') + '/overview';

        // Block it now that it is invited.
        await a.openApp(data);
        blockDialogText = await a.blockSupplier(SUPPLIER_ID, 'EC-075 blocked after RFX invite');
        expect(await a.isSupplierBlocked(SUPPLIER_ID), `${SUPPLIER} should now be blocked`).toBe(true);

        // Supplier side ONLY (user, 2026-12-22): blocking is enforced on SAPP —
        // the blocked supplier cannot Accept the RFX there. Submit Quote is not
        // checked: it only appears after Accept, so a blocked Accept covers it. CAPP is NOT
        // checked: the buyer may still quote on the supplier's behalf from CAPP.
        const sapp = await sappAuctionActions.login(browser, SUPPLIER_LOGIN);
        const sp = sapp.page;
        try {
            const s = new SupplierPortalActions(sp);
            await s.openRfxListing();
            await s.openSavedRfxFromListing();

            // The RFX detail must actually be loaded, so a disabled Accept means
            // "blocked" and not "page never loaded". The SAPP page never shows the
            // RFX code (header = supplier name, title = intake subject), so wait
            // for its sections and the item table instead (RFX-26-1085, 2026-12-22).
            const rfxCode = s.getSavedSourcingEvent().code;
            await expect(sp.getByText('Event Information').first(), `SAPP ${rfxCode} detail did not load`)
                .toBeVisible({ timeout: 120000 });
            await expect(sp.getByText('Item Table').first(), `SAPP ${rfxCode} item table did not load`)
                .toBeVisible({ timeout: 120000 });
            const accept = sp.locator("xpath=//button[normalize-space()='Accept']").first();
            await accept.waitFor({ state: 'visible', timeout: 120000 });

            // Watch Accept for a full minute — it must never become clickable.
            let acceptEnabled = false;
            for (let t = 0; t < 30 && !acceptEnabled; t++) {
                acceptEnabled = !(await accept.isDisabled().catch(() => true));
                if (!acceptEnabled) await sp.waitForTimeout(2000);
            }
            const blockNote = ((await sp.locator('body').innerText()).match(/[^\n]*block[^\n]*/i) || [''])[0].trim();
            console.log(`[EC075] SAPP ${rfxCode} as ${SUPPLIER_LOGIN}: Accept enabled=${acceptEnabled}`
                + `${blockNote ? `, page says "${blockNote}"` : ''}`);
            await sp.screenshot({ path: test.info().outputPath('ec075-sapp-blocked.png'), fullPage: true }).catch(() => {});

            expect(acceptEnabled, `blocked ${SUPPLIER} can Accept ${rfxCode} on SAPP`).toBe(false);
        } finally {
            await sapp.close();
        }
    });

    test('Blocking a supplier with open POs warns about them @EdgeCase @Supplier @Block @EC151', async () => {
        test.setTimeout(300000);
        expect(blockDialogText, 'the block dialog text from the previous step').toBeTruthy();
        const m = blockDialogText.match(/has (\d+) open POs?/i);
        expect(m, `block dialog gave no open-PO warning: "${blockDialogText}"`).toBeTruthy();
        expect(Number(m[1]), 'open POs named in the warning').toBeGreaterThan(0);
    });

    test('A blocked supplier is not offered on a Non-PO invoice, and is again once unblocked @EdgeCase @Supplier @Block @NonPO @EC055', async () => {
        test.setTimeout(900000);
        const offered = async () => {
            await a.openNonPoInvoiceCreatePage({ direct: true });
            await a.uploadNonPoInvoiceDocument(data);
            await a.selectNonPoTemplate(data);
            await a.expandNonPoSections();
            return a.nonPoSupplierOptions(SUPPLIER);
        };

        const blocked = await offered();
        expect(blocked.options.filter(o => o.includes(SUPPLIER)), `blocked ${SUPPLIER} offered on a Non-PO invoice`).toEqual([]);
        expect(blocked.current, `blocked ${SUPPLIER} was pre-selected from the invoice document`).not.toContain(SUPPLIER);

        // Unblock — required at the end of every block test — and it comes back.
        await a.unblockSupplier(SUPPLIER_ID, 'EC-055 unblock after the test');
        expect(await a.isSupplierBlocked(SUPPLIER_ID), `${SUPPLIER} should be unblocked`).toBe(false);
        const unblocked = await offered();
        expect(unblocked.options.filter(o => o.includes(SUPPLIER)).length, `unblocked ${SUPPLIER} should be offered again`).toBeGreaterThan(0);
    });
});
