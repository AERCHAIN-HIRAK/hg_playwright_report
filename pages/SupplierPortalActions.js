import { expect } from '@playwright/test';
import { serverToday, waitForInvoiceExtraction, answerBlankRetention } from './waitHelpers';
import { SupplierPortal_Locators as S } from './SupplierPortalLocators';
import fs from 'fs';
import ExcelJS from 'exceljs';
import path from 'path';
import { fixturePath, nextInvoiceNumber } from './fixturePath';

// ─────────────────────────────────────────────────────────────────────────────
// SupplierPortalActions
// Drives the NSE Supplier Portal (SAPP) for the three supplier-facing steps of
// the E2E flow:
//   1. Quote an RFX  : Accept → Submit Quote → Commercial → fill Unit Rate → Submit
//   2. Create a GRN  : open PO → Accept → Create → GRN → fill → Submit (Pending Review in CAPP)
//   3. Create Invoice: open PO → Create → Invoice → fill → Submit (Pending Review in CAPP)
//
// The CAPP-side steps (review the Pending-Review GRN/Invoice, approvals, award,
// PR, acknowledge, …) are handled by NSEFoundationActions. Both portals share one
// combined session (auth.supplier.json) — capp + sapp cookies coexist on
// `.aerchain.io`.
// ─────────────────────────────────────────────────────────────────────────────

export class SupplierPortalActions {

    constructor(page) {
        this.page = page;
        fs.mkdirSync('screenshots', { recursive: true });
    }

    async takeScreenshot(name) {
        await this.page.screenshot({
            path: `screenshots/sapp_${name}_${Date.now()}.png`,
            fullPage: true,
        });
    }

    // ── Data helpers (read fresh from disk each time) ───────────────────────────
    _data() {
        return JSON.parse(fs.readFileSync(fixturePath(), 'utf-8'));
    }
    getSupplierConfig() {
        return this._data().supplierPortal;
    }
    getSavedSourcingEvent() {
        return this._data().savedSourcingEvent;
    }
    getSavedPurchaseOrder() {
        return this._data().savedPurchaseOrder;
    }

    // ── Login ───────────────────────────────────────────────────────────────────

    async navigateToSappLogin() {
        const cfg = this.getSupplierConfig();
        await this.page.goto(`${cfg.authUrl}?`);
        await this.page.waitForSelector(S.loginEmailField, { timeout: 120000 });
    }

    async fillLoginAndSubmit() {
        const cfg = this.getSupplierConfig();
        await this.page.locator(S.loginEmailField).fill(cfg.login.email);
        await this.page.locator(S.loginPasswordField).fill(cfg.login.password);
        await this.page.locator(`xpath=${S.loginSubmitBtn}`).click();
        // Match the HOST: the failing auth URL carries "nse-sapp-uat.aerchain.io"
        // inside its ?refUrl= query, so a plain URL regex passed while still on login.
        await this.page.waitForURL(u => /^nse-sapp(-v4)?-uat\.aerchain\.io$/.test(u.hostname), { timeout: 120000 });
    }

    async assertLoggedIn() {
        await expect(this.page).toHaveURL(/nse-sapp(-v4)?-uat\.aerchain\.io/, { timeout: 120000 });
    }

    /**
     * Log into SAPP once. Used by the combined setup and as a safety net inside
     * tests when the stored session is missing.
     */
    async login() {
        await this.navigateToSappLogin();
        await this.fillLoginAndSubmit();
        await this.assertLoggedIn();
        await this.page.waitForLoadState('networkidle').catch(() => {});
    }

    /**
     * Open a SAPP page, reusing the stored session. If the login form appears we
     * sign in, then navigate to the requested app URL.
     * @param {string} url absolute SAPP url (shell or v4)
     */
    async openSappPage(url) {
        await this.page.goto(url, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        // Wait for EITHER outcome: the login form (session missing/expired) or the
        // SAPP app itself. A fixed 5s look for the form missed a slow redirect to
        // the auth page, so the test carried on unauthenticated (2026-11-19).
        const emailField = this.page.locator(S.loginEmailField);
        // "In the app" must hold for 3 checks running, so a SAPP page that is about
        // to redirect to the auth host is not mistaken for a live session.
        let needsLogin = false, inApp = 0;
        for (let waited = 0; waited < 60000 && inApp < 3; waited += 1000) {
            if (await emailField.isVisible().catch(() => false)) { needsLogin = true; break; }
            const host = new URL(this.page.url()).hostname;
            const rendered = await this.page.locator('body').innerText()
                .then(t => t.trim().length > 50).catch(() => false);
            inApp = /^nse-sapp(-v4)?-uat\.aerchain\.io$/.test(host) && rendered ? inApp + 1 : 0;
            await this.page.waitForTimeout(1000);
        }
        if (needsLogin) {
            // The redirect lands on .../sapp/login?refUrl=https://nse-sapp-uat...,
            // and logging in THERE fails. Drop the refUrl: log in on the bare
            // auth URL (navigateToSappLogin), then go back to the requested page.
            await this.login();
            await this.page.goto(url, { timeout: 120000 });
            await this.page.waitForLoadState('domcontentloaded');
        }
        await this.page.waitForLoadState('networkidle').catch(() => {});
        await this.page.waitForTimeout(1000);
    }

    // ── RFX / Sourcing (v4) ─────────────────────────────────────────────────────

    async openRfxListing() {
        const cfg = this.getSupplierConfig();
        await this.openSappPage(`${cfg.rfxUrl}/supplier-quote-requests`);
    }

    /**
     * Open the saved RFX from the listing. The listing search box lives outside
     * <main> and may be hidden behind an icon, so searching is best-effort — the
     * freshly-created RFX sorts to the top, making its row link directly clickable.
     */
    async openSavedRfxFromListing() {
        const { code } = this.getSavedSourcingEvent();
        console.log(`[SAPP RFX] Opening ${code}`);
        const search = this.page.locator(`xpath=${S.rfxSearchInput}`).first();
        if (await search.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await search.fill(code).catch(() => {});
            await search.press('Enter').catch(() => {});
            await this.page.waitForTimeout(2000);
        } else {
            console.log('[SAPP RFX] Search box not present — clicking row link directly');
        }

        const link = this.page.locator(`xpath=${S.rfxRowLinkByCode(code)}`).first();
        await link.waitFor({ state: 'visible', timeout: 120000 });
        await link.click();
        await this.page.waitForURL(/\/supplier-quote-requests\/\d+/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        console.log(`[SAPP RFX] Opened ${code} → ${this.page.url()}`);
        return code;
    }

    /**
     * Accept the RFX. Accept enables only once the detail (and its linked CXO
     * transaction) finishes loading; a permanently-disabled button means the
     * backend never returned that data. Accepting opens a Terms & Conditions
     * dialog: tick the agreement checkbox, then click the dialog's Accept button.
     */
    async acceptRfx() {
        const btn = this.page.locator(`xpath=${S.rfxAcceptBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.scrollIntoViewIfNeeded();
        let enabled = false;
        for (let i = 0; i < 15; i++) {
            if (!(await btn.isDisabled().catch(() => true))) { enabled = true; break; }
            await this.page.waitForTimeout(1000);
        }
        if (!enabled) {
            throw new Error('[SAPP RFX] Accept button stayed disabled after 15s — RFX detail did not load (check backend 404s on the linked transaction)');
        }
        await btn.click();
        console.log('[SAPP RFX] Clicked Accept');

        // Terms & Conditions dialog.
        const dialog = this.page.locator(`xpath=${S.dialogRoot}`).first();
        if (await dialog.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            const checkbox = dialog.locator('[role=checkbox], input[type=checkbox]').first();
            if (await checkbox.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                await checkbox.click();
                console.log('[SAPP RFX] Agreed to Terms & Conditions');
            }
            const accept = this.page.locator(`xpath=${S.dialogAcceptBtn}`).first();
            await accept.waitFor({ state: 'visible', timeout: 120000 });
            for (let i = 0; i < 6 && await accept.isDisabled().catch(() => true); i++) {
                await this.page.waitForTimeout(500);
            }
            await accept.click();
            console.log('[SAPP RFX] Confirmed Accept');
        }

        // Accepted state → the "Submit Quote" button becomes available.
        await this.page.locator(`xpath=${S.rfxSubmitQuoteBtn}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1000);
    }

    /**
     * From the accepted RFX: Submit Quote → Commercial (navigates to the quote
     * form) → set Preferred Currency (exchange rate auto-fills) → fill Unit Rate →
     * Submit Quote → confirm. Every step asserts; nothing is silently skipped.
     */
    async submitCommercialQuote() {
        const data = this._data();

        const submitQuote = this.page.locator(`xpath=${S.rfxSubmitQuoteBtn}`).first();
        await submitQuote.waitFor({ state: 'visible', timeout: 120000 });
        await submitQuote.scrollIntoViewIfNeeded();
        await submitQuote.click();
        console.log('[SAPP RFX] Clicked Submit Quote');

        const commercial = this.page.locator(`xpath=${S.rfxCommercialQuoteOption}`).first();
        await commercial.waitFor({ state: 'visible', timeout: 120000 });
        await commercial.click();
        console.log('[SAPP RFX] Selected Commercial');
        await this.page.waitForURL(/\/quote\?type=commercial/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForTimeout(1500);

        await this._setPreferredCurrency(data.sourcing.preferredCurrency);
        await this._fillUnitRate(data.sourcing.unitRate);

        const submit = this.page.locator(`xpath=${S.rfxQuoteSubmitBtn}`).first();
        await submit.scrollIntoViewIfNeeded();
        await submit.click();
        console.log('[SAPP RFX] Clicked Submit Quote (form)');

        // "Select Submission Type" confirmation dialog.
        const confirm = this.page.locator(`xpath=${S.dialogPrimaryBtn}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log('[SAPP RFX] Confirmed submission');
        await this.page.waitForTimeout(3000);
    }

    /**
     * Select the Preferred Currency on the quote form. Once set, the Transaction
     * Currency Exchange Rate auto-fills (=1 when it matches the transaction
     * currency) and stays disabled, so it needs no input.
     */
    async _setPreferredCurrency(currency) {
        const trigger = this.page.locator(`xpath=${S.rfxPreferredCurrencyTrigger}`).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this.page.waitForTimeout(800);

        const search = this.page.locator(`xpath=${S.rfxCurrencySearch}`).last();
        if (await search.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
            await search.fill(currency);
            await this.page.waitForTimeout(500);
        }
        const opt = this.page.locator(`xpath=${S.rfxCurrencyOption(currency)}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        console.log(`[SAPP RFX] Preferred Currency = ${currency}`);
        await this.page.waitForTimeout(1000);
    }

    /**
     * Fill the Unit Rate — a click-to-edit cell in a custom flexbox grid. Cells
     * carry a per-ROW id (not per-cell), so a cell can't be addressed by selector;
     * instead resolve the row-1 cell whose horizontal span contains the "Unit Rate"
     * column-header centre, tag it in-page, then click the element (Playwright
     * scrolls it into view, sidestepping the item table's horizontal scrollbar).
     */
    async _fillUnitRate(rate) {
        await this.page.getByText(S.rfxUnitRateHeader, { exact: true }).first()
            .waitFor({ state: 'visible', timeout: 120000 });

        const tagged = await this.page.evaluate((headerText) => {
            const norm = (s) => (s || '').trim();
            const header = [...document.querySelectorAll('*')]
                .find((e) => norm(e.textContent) === headerText && e.children.length <= 2);
            if (!header) return false;
            const hr = header.getBoundingClientRect();
            const hcx = hr.left + hr.width / 2;
            const cells = [...document.querySelectorAll('[id^="cell_"]')];
            if (!cells.length) return false;
            const minTop = Math.min(...cells.map((c) => c.getBoundingClientRect().top));
            const row1 = cells.filter((c) => Math.abs(c.getBoundingClientRect().top - minTop) < 8);
            const target = row1.find((c) => {
                const r = c.getBoundingClientRect();
                return hcx >= r.left && hcx <= r.right;
            });
            if (!target) return false;
            target.setAttribute('data-qa-unitrate', '1');
            return true;
        }, S.rfxUnitRateHeader).catch(() => false);
        if (!tagged) throw new Error('[SAPP RFX] Could not locate the Unit Rate cell in the item grid');

        const cell = this.page.locator('[data-qa-unitrate="1"]').first();
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(500);
        // The cell renders an inline input on focus; fall back to keyboard typing.
        const input = cell.locator(`${S.rfxQuoteEditInput}`).first();
        if ((await input.count()) && await input.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
            await input.fill(rate);
        } else {
            await this.page.keyboard.type(rate);
        }
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(1000);

        // Verify it registered (the grid renders it as e.g. "2,000.000").
        const bare = rate.replace(/[,\s]/g, '');
        const ok = await this.page.evaluate((b) => {
            return [...document.querySelectorAll('div,td,span,input')].some((e) => {
                const t = (e.textContent || e.value || '').replace(/[,\s]/g, '');
                return t.includes(b + '.') || t === b;
            });
        }, bare).catch(() => false);
        if (!ok) throw new Error(`[SAPP RFX] Unit Rate ${rate} did not register in the grid`);
        console.log(`[SAPP RFX] Unit Rate = ${rate}`);
    }

    async assertRfxQuoted() {
        for (let i = 0; i < 4; i++) {
            if (await this.page.locator(`xpath=${S.rfxQuotedStatusBadge}`).first()
                .waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                console.log('[SAPP RFX] Status = Quoted');
                return;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' });
            await this.page.waitForTimeout(2000);
        }
        throw new Error('RFX did not reach Quoted status');
    }

    // ── PO (shell) ──────────────────────────────────────────────────────────────

    async openPoListing() {
        const cfg = this.getSupplierConfig();
        await this.openSappPage(`${cfg.shellUrl}/purchase-orders`);
    }

    /**
     * Search the PO listing for the saved PO code and open its detail page.
     */
    async openSavedPoFromListing() {
        const { code } = this.getSavedPurchaseOrder();
        console.log(`[SAPP PO] Searching for ${code}`);
        const search = this.page.locator(`xpath=${S.poSearchInput}`).first();
        if (await search.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            await search.fill(code);
            await search.press('Enter');
            await this.page.waitForTimeout(2000);
        }
        const cell = this.page.locator(`xpath=${S.poCodeText(code)}`).first();
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.click();
        await this.page.waitForURL(/\/purchase-orders\/\d+/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        console.log(`[SAPP PO] Opened ${code} → ${this.page.url()}`);
        return code;
    }

    /**
     * Accept a freshly-created (Submitted) PO. The SAPP shell PO page is heavy and
     * slow, so poll well past a single timeout before concluding it is already
     * accepted (an accepted PO shows only "Create", no "Accept"/"Regret"). Accept
     * opens a "Please confirm and accept this Purchase Order" dialog whose button
     * reads "Accept" — not matched by the generic dialogPrimaryBtn.
     */
    async acceptPo() {
        const btn = this.page.locator(`xpath=${S.poAcceptBtn}`).first();
        const create = this.page.locator(`xpath=${S.poCreateBtn}`).first();

        let visible = false;
        for (let i = 0; i < 8; i++) {
            if (await btn.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) { visible = true; break; }
            // Only conclude "already accepted" once the page has actually rendered
            // its actions (Create present) without an Accept button.
            if (await create.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false)) {
                console.log('[SAPP PO] Create present, no Accept — PO already accepted');
                return;
            }
            await this.page.waitForTimeout(2000);
        }
        if (!visible) {
            throw new Error('[SAPP PO] Neither Accept nor Create rendered — PO page did not load');
        }

        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        console.log('[SAPP PO] Clicked Accept');

        // Confirmation dialog → "Accept" (fall back to the generic primary button).
        const dialog = this.page.locator(`xpath=${S.dialogRoot}`).first();
        if (await dialog.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
            const accept = this.page.locator(`xpath=${S.dialogAcceptBtn}`).first();
            const confirm = (await accept.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))
                ? accept
                : this.page.locator(`xpath=${S.dialogPrimaryBtn}`).first();
            await confirm.click();
            console.log('[SAPP PO] Confirmed Accept');
        }
        // Wait for the accepted state (Accept button gone, Create available).
        await create.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
    }

    async openPoCreateMenu(itemName) {
        const create = this.page.locator(`xpath=${S.poCreateBtn}`).first();
        await create.waitFor({ state: 'visible', timeout: 120000 });
        await create.click();
        await this.page.waitForTimeout(800);
        const item = this.page.locator(`xpath=${S.poCreateMenuItem(itemName)}`).first();
        await item.waitFor({ state: 'visible', timeout: 120000 });
        await item.click();
        console.log(`[SAPP PO] Create → ${itemName}`);
        await this.page.waitForTimeout(2000);
    }

    // GRN + Invoice create-form filling are intentionally left as focused helpers
    // to be completed/healed on the first live chained run (see spec TODOs).
    async createGrnFromPo() {
        await this.openPoCreateMenu('GRN');
        // Select-PO-items popup → Create GRN page → fill received qty → Submit.
        const dialogSubmit = this.page.locator(`xpath=${S.dialogPrimaryBtn}`).first();
        if (await dialogSubmit.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await dialogSubmit.click();
            await this.page.waitForTimeout(2000);
        }
        const submit = this.page.locator(`xpath=${S.grnSubmitBtn}`).last();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log('[SAPP GRN] Submitted GRN (→ Pending Review in CAPP)');
        const confirm = this.page.locator(`xpath=${S.dialogPrimaryBtn}`).first();
        if (await confirm.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await confirm.click();
        }
        await this.page.waitForTimeout(2500);
    }

    // Create an invoice from an accepted PO on the SAPP side. The supplier flow is:
    // Create → Invoice → "Select PO Items" (Submit) → "Confirm Invoice Creation"
    // (Proceed) → the /invoices/new form. The form has required fields that MUST be
    // filled or Submit silently fails validation (no invoice is created): Invoice
    // Number, Invoice Date (= test execution date), Period based Invoicing? (No),
    // Extra billing (No), and an uploaded document. Submit then clears a
    // "Validations" (Proceed) and an "Approvers" (Submit) popup, landing on
    // /invoices/{id}. The invoice appears in CAPP under the SAME numeric id (only
    // the domain differs), in "Pending Review", so we save a CAPP url for the
    // downstream review/approve steps. Returns the saved invoice code.
    /** `opts.beforeSubmit` runs with the filled /invoices/new form still open,
     *  before the Submit gauntlet — scenario 58 uses it to set the line qty to 70
     *  (the form defaults to the PO's full qty). */
    /** `opts.duplicateFirst` (scenarios 143/144) runs a REFUSAL rehearsal before the
     *  real submit: the Invoice Number is set to an already-used reference, Submit
     *  is clicked, the Validations popup is read, and "Make Changes" returns to the
     *  still-filled form where the fresh number is restored. The outcome is left on
     *  `this.duplicateAttempts` (one per reference given) — the return value stays the created invoice code
     *  so existing callers are unaffected. The duplicate is NEVER submitted through,
     *  even if the app wrongly passes it, so a failing app cannot create a colliding
     *  invoice as a side effect of the test. */
    async createInvoiceFromPo(data, { beforeSubmit = null, duplicateFirst = [] } = {}) {
        await this.openPoCreateMenu('Invoice');

        // "Select PO Items" dialog → Submit.
        const selectSubmit = this.page.locator(`xpath=${S.dialogPrimaryBtn}`).first();
        if (await selectSubmit.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await selectSubmit.click();
            console.log('[SAPP Invoice] Submitted "Select PO Items" dialog');
            await this.page.waitForTimeout(1500);
        }

        // Optional "Confirm Invoice Creation" dialog (items already invoiced) → Proceed.
        const proceed = this.page.locator(`xpath=${S.dialogProceedBtn}`).first();
        if (await proceed.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await proceed.click();
            console.log('[SAPP Invoice] Confirmed "Confirm Invoice Creation" → Proceed');
        }
        await this.page.waitForURL(/\/invoices\/new/, { timeout: 120000 });
        await this.page.waitForTimeout(1500);

        // ── Upload FIRST: extraction overwrites Invoice Number and Invoice Date
        // with the PDF's own values (an old number → duplicate refusal, S58;
        // a July date → "older than 45 days", S143 — 2026-12-21). ──
        const num = this.page.locator(`xpath=${S.invoiceNumberInput}`).first();
        await num.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.locator(S.invoiceUploadInput).first()
            .setInputFiles(path.resolve(data.invoice.documentPath));
        await this.page.waitForTimeout(3000); // let the document upload register
        // Form is already open here; just answer an "Extraction Failed" with Retry.
        await waitForInvoiceExtraction(this.page, { tag: 'SAPP Invoice' });
        // Extraction lands asynchronously and can arrive well after the 15s quiet
        // window above on slow UAT (2026-12-21: our number was overwritten by the
        // PDF's "GJ8027900443" after we filled it). Wait until it has written the
        // Invoice Number before filling over it.
        const extractedBy = Date.now() + 5 * 60000;
        let extracted = '';
        while (Date.now() < extractedBy) {
            extracted = (await num.inputValue().catch(() => '')).trim();
            if (extracted) break;
            await this.page.waitForTimeout(2000);
        }
        console.log(`[SAPP Invoice] extraction filled Invoice Number = "${extracted || '(nothing in 5 min)'}"`);
        await this.page.waitForTimeout(3000);

        // ── Then fill the required form fields over whatever was extracted ──
        const invoiceNumber = this._nextInvoiceNumber();
        await num.fill(invoiceNumber);
        await this._pickTodayInvoiceDate();
        await this._selectInvoiceNo(S.invoicePeriodBasedField, 'Period based Invoicing');
        await this._selectInvoiceNo(S.invoiceExtraBillingField, 'Extra billing');
        await this.page.waitForTimeout(5000); // anything late would overwrite now
        const gotNum = (await num.inputValue().catch(() => '')).trim();
        if (gotNum !== invoiceNumber) throw new Error(
            `[SAPP Invoice] Invoice Number holds "${gotNum}" after filling "${invoiceNumber}"`);
        console.log(`[SAPP Invoice] Filled form (Invoice Number=${invoiceNumber}, date=today, Period/Extra=No, document uploaded)`);

        if (beforeSubmit) {
            // Pass THIS page explicitly. NSEFoundationActions swaps its own
            // this.page to a new tab mid-chain ("operate on the PO tab from here
            // on"), so a caller's `a` is no longer on the SAPP form — an edit made
            // through it lands on a stale tab and silently does nothing.
            await beforeSubmit(this.page);
            await this.page.waitForTimeout(800);
        }

        this.duplicateAttempts = [];
        for (const reference of duplicateFirst) {
            this.duplicateAttempts.push(await this._attemptDuplicateReference(reference, invoiceNumber));
        }

        // ── Submit → "Validations" (Proceed) → "Approvers" (Submit) ──
        // The document upload can still be processing right after setInputFiles,
        // leaving Submit a no-op; the Invoice Date label also overlays its input.
        // Retry the forced Submit click until the "Validations" popup appears.
        const submitBtn = this.page.locator(`xpath=${S.invoiceSubmitBtn}`).last();
        const validationsProceed = this.page.locator(`xpath=${S.dialogProceedBtn}`).first();
        let validationsShown = false;
        for (let i = 0; i < 5; i++) {
            await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
            await submitBtn.click({ force: true }).catch(() => {});
            console.log(`[SAPP Invoice] Clicked Submit (attempt ${i + 1})`);
            if (await validationsProceed.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
                validationsShown = true;
                break;
            }
            await this.page.waitForTimeout(2000);
        }
        if (validationsShown) {
            // A DISABLED Proceed is the app's refusal (e.g. failed duplicate
            // validation) — say what the popup says instead of timing out on it
            // (S58, 2026-12-18: 2 min on a disabled button, no reason logged).
            await this.page.waitForTimeout(1500);
            if (await validationsProceed.isDisabled().catch(() => false)) {
                const txt = await this.page.locator('xpath=//div[@role="dialog"]').last().innerText().catch(() => '');
                await this.takeScreenshot('sapp_validations_blocked').catch(() => {});
                throw new Error('[SAPP Invoice] Validations popup BLOCKS the invoice (Proceed disabled): '
                    + JSON.stringify(txt.replace(/\s+/g, ' ').slice(0, 400)));
            }
            await validationsProceed.click();
            console.log('[SAPP Invoice] Validations popup → Proceed');
        }
        await this.page.waitForTimeout(1500);

        // The Approvers dialog's Submit is the last gate. Observed 2026-09-08: a
        // single click can leave the dialog standing — still reading "Invoice looks
        // good to proceed. Click Submit." — and no invoice is created, so the old
        // fire-once-then-waitForURL timed out with nothing to diagnose from. Click
        // until the dialog actually detaches, logging what it still says, then give
        // the create POST a realistic budget.
        const approversSubmit = this.page.locator(`xpath=${S.dialogSubmitBtn}`).last();
        // Record write requests + toasts from here, so a refused create (a 4xx
        // with the reason only in a short-lived toast — as with intakes) is
        // reported with its reason rather than as a 2-min waitForURL timeout.
        const writes = [];
        const onDone = async (r) => {
            if (r.method() === 'GET') return;
            const resp = await r.response().catch(() => null);
            if (resp && resp.status() >= 400) {
                writes.push(`${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, '')} → ${resp.status()}: `
                    + (await resp.text().catch(() => '')).slice(0, 400));
            }
        };
        this.page.on('requestfinished', onDone);
        const toasts = [];
        const toastPoll = setInterval(async () => {
            const t = await this.page.locator('[data-sonner-toast], [role="alert"], [role="status"]')
                .allInnerTexts().catch(() => []);
            for (const x of t.map(v => v.trim()).filter(Boolean)) if (!toasts.includes(x)) toasts.push(x);
        }, 500);
        for (let i = 0; i < 4; i++) {
            const shown = await approversSubmit
                .waitFor({ state: 'visible', timeout: i === 0 ? 15000 : 3000 }).then(() => true, () => false);
            if (!shown) break;
            await approversSubmit.scrollIntoViewIfNeeded().catch(() => {});
            await approversSubmit.click({ force: true }).catch(() => {});
            console.log(`[SAPP Invoice] Approvers popup → Submit (attempt ${i + 1})`);
            const gone = await approversSubmit
                .waitFor({ state: 'hidden', timeout: 20000 }).then(() => true).catch(() => false);
            if (gone) {
                console.log('[SAPP Invoice] Approvers dialog closed');
                break;
            }
            const txt = await this.page.locator('xpath=//div[@role="dialog"]').last()
                .innerText().catch(() => '');
            console.log('[SAPP Invoice] dialog still open: '
                + JSON.stringify(txt.replace(/\s+/g, ' ').slice(0, 160)));
        }
        try {
            await this.page.waitForURL(/\/invoices\/\d+$/, { timeout: 120000 });
        } catch (e) {
            console.log(`[SAPP Invoice] NOT created. Refused writes: ${JSON.stringify(writes)} | toasts seen: ${JSON.stringify(toasts)}`);
            throw e;
        } finally {
            clearInterval(toastPoll);
            this.page.off('requestfinished', onDone);
        }
        await this.page.waitForTimeout(3000);
        console.log(`[SAPP Invoice] Invoice created → ${this.page.url()}`);

        return this._saveInvoiceCodeAsCapp();
    }

    // ── Invoice form helpers ────────────────────────────────────────────────────

    // Bump the persisted invoice number by 1 (the app rejects duplicates) and save.
    _nextInvoiceNumber() {
        const next = nextInvoiceNumber(fixturePath());
        console.log(`[SAPP Invoice] Invoice number minted: ${next}`);
        return next;
    }

    /**
     * Rehearse the duplicate-reference refusal on the SAPP create form, then put
     * the fresh number back — sheet scenarios 143 (a Supplier Portal invoice
     * carrying an already-used reference) and 144 (that reference belonging to a
     * BUYER-created invoice, which is what makes the check cross-portal).
     *
     * The Validations popup IS this app's duplicate check: a clean submit renders
     * "Validations / Invoice has passed duplicate validation / Make Changes /
     * Proceed" (captured verbatim in the CAPP non-PO run log). A duplicate should
     * therefore render the FAILED wording in the same popup, naming the invoice it
     * collided with.
     *
     * Four outcomes, deliberately distinguished — mirrors
     * submitInvoiceExpectingDuplicateRejection, and for the same reason: this app
     * refuses some submits with nothing in the DOM at all, and "no message" is a
     * finding, not a pass.
     *   { refused: true,  silent: false }  validation shown            <- wanted
     *   { refused: true,  silent: true  }  refused, nothing rendered   <- app gap
     *   { refused: false, passed: true  }  popup says PASSED           <- the defect
     *   { refused: false }                 no refusal detected
     *
     * The duplicate is never carried through the submit: whatever the outcome, the
     * form is restored to `freshNumber` before returning, so a broken app cannot
     * create a colliding invoice as a side effect of running this test.
     */
    async _attemptDuplicateReference(duplicate, freshNumber) {
        console.log(`[SAPP Invoice] duplicate rehearsal - setting reference to "${duplicate}"`);
        const num = this.page.locator(`xpath=${S.invoiceNumberInput}`).first();
        await num.fill(String(duplicate));
        await this.page.waitForTimeout(800);
        await expect(num).toHaveValue(String(duplicate));   // kept as typed, letter case included

        const submitBtn = this.page.locator(`xpath=${S.invoiceSubmitBtn}`).last();
        const dialog = this.page.locator('xpath=//div[@role="dialog"]').last();
        let dialogText = '';
        for (let i = 0; i < 4; i++) {
            await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
            await submitBtn.click({ force: true }).catch(() => {});
            console.log(`[SAPP Invoice] duplicate rehearsal - Submit (attempt ${i + 1})`);
            await this.page.waitForTimeout(4500);
            dialogText = ((await dialog.innerText().catch(() => '')) || '')
                .replace(/\s+/g, ' ').trim();
            if (dialogText) break;
        }

        // Same failure vocabulary the CAPP helper uses. `passed` must be excluded
        // explicitly: a bare /duplicate/ also matches the SUCCESS wording, which is
        // exactly how a clean submit was once scored as a refusal (2026-09-07).
        const failRe = /failed duplicate validation|duplicate (invoice|reference|entry)|already (exists|exist|used|present)|same (reference|invoice number)|must be unique/i;
        const passRe = /passed duplicate validation/i;

        const scan = await this.page.evaluate(() => {
            const errish = [];
            for (const el of document.querySelectorAll(
                '[class*="error"], [class*="helper"], [role="alert"], [class*="Mui-error"], [class*="toast"], [class*="Toast"]')) {
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t) errish.push(t.slice(0, 200));
            }
            return { errish: [...new Set(errish)].slice(0, 15), url: location.href };
        });

        const passed = passRe.test(dialogText);
        const failedInDialog = failRe.test(dialogText) && !passed;
        const failedInline = !dialogText && scan.errish.some(t => failRe.test(t));
        const stillOnForm = /\/invoices\/new/.test(this.page.url());
        const collided = (dialogText.match(/Invoice-[A-Z]+-\d+-\d+/) || [])[0] || null;

        let out;
        if (failedInDialog || failedInline) {
            out = {
                refused: true, silent: false, passed: false,
                messages: failedInDialog ? [dialogText.slice(0, 300)]
                    : scan.errish.filter(t => failRe.test(t)),
                collided, dialogText, errish: scan.errish,
            };
            console.log(`[SAPP Invoice] duplicate REFUSED with: ${JSON.stringify(out.messages)}`);
        } else if (passed) {
            out = {
                refused: false, silent: false, passed: true, messages: [dialogText.slice(0, 300)],
                collided: null, dialogText, errish: scan.errish,
            };
            console.log('[SAPP Invoice] duplicate was PASSED by the Validations popup - the app did not '
                + `detect the collision: ${JSON.stringify(dialogText.slice(0, 200))}`);
        } else if (stillOnForm) {
            out = {
                refused: true, silent: true, passed: false, messages: [],
                collided: null, dialogText, errish: scan.errish,
            };
            console.log('[SAPP Invoice] duplicate refused SILENTLY - still on /invoices/new with no '
                + `message. Error-shaped text: ${JSON.stringify(scan.errish)}`);
        } else {
            out = {
                refused: false, silent: false, passed: false, messages: [],
                collided: null, dialogText, errish: scan.errish, url: this.page.url(),
            };
            console.log(`[SAPP Invoice] duplicate rehearsal inconclusive - now on ${this.page.url()}, `
                + `dialog: ${JSON.stringify(dialogText.slice(0, 200))}`);
        }

        // ── Recover the form and restore the fresh number ──
        // "Make Changes" is the popup's own way back to the still-filled form; it is
        // present on BOTH the passed and failed variants, so this works whichever
        // way the app answered.
        const makeChanges = this.page.locator(`xpath=${S.dialogMakeChangesBtn}`).first();
        if (await makeChanges.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await makeChanges.click().catch(() => {});
            console.log('[SAPP Invoice] Validations popup -> Make Changes (back to the form)');
            await this.page.waitForTimeout(2500);
        } else if (dialogText) {
            await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.waitForTimeout(1500);
        }

        // Restore, and VERIFY it stuck: leaving the duplicate in place would make the
        // caller's submit fail for this rehearsal's reason rather than creating the
        // invoice the rest of the scenario needs.
        for (let i = 1; i <= 3; i++) {
            const num = this.page.locator(`xpath=${S.invoiceNumberInput}`).first();
            await num.fill(String(freshNumber)).catch(() => {});
            await this.page.waitForTimeout(1000);
            const got = (await num.inputValue().catch(() => '')).trim();
            if (got === String(freshNumber)) {
                console.log(`[SAPP Invoice] reference restored to "${freshNumber}" (attempt ${i}, verified)`);
                return out;
            }
            console.log(`[SAPP Invoice] reference did not stick on attempt ${i} - field holds "${got}"`);
        }
        throw new Error(`[SAPP Invoice] could not restore the invoice reference to "${freshNumber}" after `
            + 'the duplicate rehearsal - refusing to submit with the duplicate still in the field');
    }

    // Invoice Date = today. The picker opens on the current month (SAPP uses
    // month/year dropdowns, not nav arrows), so just click today's day. The MUI
    // label overlays the input, so the opening click must be forced.
    async _pickTodayInvoiceDate() {
        // The day the SERVER calls today (UTC) - see serverToday(). Its
        // "future dated" check refuses IST-today between 00:00 and 05:30 IST.
        const today = serverToday();                       // YYYY-MM-DD
        const [yy, mm, d] = today.split('-');
        const want = `${d}/${mm}/${yy}`;
        const dd = d.padStart(3, '0'); // react-datepicker day class is 3-digit
        const input = this.page.locator(S.invoiceDateInput).first();
        await input.scrollIntoViewIfNeeded();
        const read = async () => (await input.inputValue().catch(() => '')).trim();

        // Document extraction pre-fills the PDF's date (July 2026), and the picker
        // opens on the field's CURRENT month - so clicking today's day number
        // landed on 21 July ("older than 45 days", 2026-12-21). Clear the field
        // first so the picker opens on today's month.
        for (let attempt = 1; attempt <= 3; attempt++) {
            await input.click({ force: true });
            await input.press('ControlOrMeta+a').catch(() => {});
            await input.press('Backspace').catch(() => {});
            await this.page.waitForTimeout(500);
            if (attempt < 3) {
                // Pick from the (now today-month) calendar.
                await this.page.keyboard.press('Escape').catch(() => {});
                await input.click({ force: true });
                const cal = this.page.locator('.react-datepicker').last();
                await cal.waitFor({ state: 'visible', timeout: 120000 });
                await this.page.locator(`.react-datepicker__day--${dd}.react-datepicker__day--today, `
                    + `.react-datepicker__day--${dd}:not(.react-datepicker__day--outside-month)`).first().click();
            } else {
                // Last resort: type it.
                await input.pressSequentially(want, { delay: 50 });
                await input.press('Enter').catch(() => {});
            }
            await this.page.waitForTimeout(800);
            const got = await read();
            console.log(`[SAPP Invoice] Invoice Date attempt ${attempt} → "${got}"`);
            if (got === want) {
                await this.page.keyboard.press('Escape').catch(() => {});
                console.log(`[SAPP Invoice] Invoice Date set to today (${got})`);
                return;
            }
        }
        throw new Error(`[SAPP Invoice] Invoice Date holds "${await read()}", expected today "${want}"`);
    }

    // MUI Autocomplete: click the field, then pick the "No" option.
    async _selectInvoiceNo(fieldXpath, label) {
        const field = this.page.locator(`xpath=${fieldXpath}`).first();
        await field.scrollIntoViewIfNeeded();
        await field.click();
        await this.page.waitForTimeout(700);
        const no = this.page.locator(`xpath=${S.autocompleteNoOption}`).first();
        await no.waitFor({ state: 'visible', timeout: 120000 });
        await no.click();
        await this.page.waitForTimeout(500);
        console.log(`[SAPP Invoice] ${label} → No`);
    }

    // Capture the freshly-created invoice's code + id from the SAPP detail page and
    // persist it with a CAPP url (same id, capp domain) so the CAPP-side review and
    // approval steps (openSavedInvoice → reviewAndSubmitPendingReview → approve)
    // open the correct invoice.
    async _saveInvoiceCodeAsCapp() {
        const url = this.page.url();
        const id = (url.match(/\/invoices\/(\d+)/) || [])[1] || null;
        const bodyText = (await this.page.locator('body').textContent()) ?? '';
        const code = (bodyText.match(/Invoice-[A-Z0-9\-]*\d+/i) || [])[0]?.trim() || null;

        const dataPath = fixturePath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        // Derive the CAPP base from an existing capp reference (avoids hardcoding).
        const cappBase = (current.savedPurchaseOrder?.url || 'https://nse-capp-uat.aerchain.io')
            .match(/^https?:\/\/[^/]+/)[0];
        const cappUrl = id ? `${cappBase}/invoices/${id}` : url;

        current.savedInvoice = { code, id, url: cappUrl };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        console.log(`[SAPP Invoice] Saved savedInvoice.code="${code}", CAPP url=${cappUrl}`);
        return code;
    }

    // ── CAPP-side review of a SAPP-created invoice ──────────────────────────────
    // A SAPP-created invoice lands in CAPP as "Pending Review" with no direct
    // Review button. The buyer must: (1) reassign the workflow approver to a
    // controllable user (NSEF Support Admin) — this unlocks the Review/Reject
    // actions; (2) match the invoice line items to the PO's GRN (Inward Required
    // POs); (3) Review → the invoice opens in edit mode, where BRF - Description is
    // carried forward from the PO — then Submit clears the "Validations" (Proceed)
    // and "Approvers" (Submit) popups, moving the invoice into Pending Approval.

    /**
     * Take a Pending-Review SAPP invoice (currently open in CAPP) into the approval
     * workflow. Returns true when it submits the review.
     */
    /**
     * Steps (1)-(3) only: leave the invoice OPEN on its review edit page
     * (/invoices/<id>/edit) without submitting.
     *
     * Split out of reviewAndSubmitPendingReview so the review edit page can be
     * driven by tests that must change a field and expect the submit to be
     * REFUSED — sheet scenario 126(b) (duplicate reference entered at review)
     * and 127 (subject character limit). QA confirmed 2026-09-08 that creating
     * the invoice from SAPP is what triggers the Review stage, and that the
     * validation itself is exercised from CAPP during that review. This is the
     * only route to a Review-stage invoice: a CAPP-created PO invoice goes
     * straight to Pending Approval.
     *
     * Returns true when the edit page is open.
     */
    async openPendingReviewEditPage(tag = 'INV', { reassign = true, matchGrn = true } = {}) {
        // (0) REVIEW FIRST. The reassign below is a workaround for a Review action
        //     that is not yet offered — but when Review IS already on the page it is
        //     pure cost, and worse, a page that offers no More button strands the
        //     whole helper before it ever looks for Review.
        //
        //     That is what failed S126/S127 three times (2026-09-21): the invoice
        //     was sitting in pending-review exactly as intended, yet the run logged
        //     "No More button" and gave up, reporting "the SAPP invoice did not reach
        //     Pending Review" — which the saved page snapshot disproves.
        //
        //     submitInvoiceReviewStage (NSEFoundationActions) has always done it this
        //     way: click Review, land on /invoices/<id>/edit, no reassign at all. It
        //     cleared this same gate twice on 2026-09-21 — the SupplierPortal chain
        //     (Invoice-FNSE-26-516) and the S60 solo run. Both locators are the same
        //     `//button[.='Review']`, so the only difference was the order.
        //     MATCHING STILL RUNS FIRST when the caller asked for it — callers rely
        //     on its side effect, not just on reaching the edit page, so the direct
        //     attempt must not be allowed to skip it.

        // (1) Match invoice line items to the PO's GRN. Skipped on a re-entry —
        //     matching pushes the GRN's own qty back into the row, which would
        //     silently undo a deliberately partial qty.
        if (matchGrn) await this._matchInvoiceLineItemToGrn(tag);

        // (2) Review, straight away.
        if (await this._openReviewEditPage(tag, 'direct')) return true;

        // (3) Only now fall back: reassign the workflow approver → NSEF Support
        //     Admin (unlocks Review). Skipped for a SECOND review gate (scenario
        //     58): the approver is already the admin by then, and re-reassigning a
        //     stage that is mid-workflow is not what the scenario is testing.
        if (!reassign) {
            console.log(`[${tag}] Review not offered and reassign disabled — giving up`);
            return false;
        }
        console.log(`[${tag}] Review not offered up front — falling back to reassign`);
        await this._reassignInvoiceApprover(tag);

        // (4) Review → edit page.
        return await this._openReviewEditPage(tag, 'after reassign');
    }

    /** Click Review and confirm /invoices/<id>/edit opened. Shared by the direct
     *  attempt and the post-reassign retry so both behave identically. */
    async _openReviewEditPage(tag = 'INV', when = 'direct') {
        const review = this.page.locator(`xpath=${S.invReviewBtn}`).first();
        if (!(await review.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
            console.log(`[${tag}] No Review button (${when})`);
            return false;
        }
        await review.scrollIntoViewIfNeeded();
        await review.click();
        console.log(`[${tag}] Clicked Review (${when}) → opening invoice in edit mode`);
        await this.page.waitForURL(/\/invoices\/\d+\/edit/, { timeout: 20000 }).catch(() => {});
        await this.page.waitForTimeout(2500);
        const open = /\/invoices\/\d+\/edit/.test(this.page.url());
        console.log(`[${tag}] review edit page ${open ? 'open' : 'NOT open'} (${this.page.url()})`);
        if (open) await answerBlankRetention(this.page, tag);
        return open;
    }

    async reviewAndSubmitPendingReview(tag = 'INV') {
        if (!await this.openPendingReviewEditPage(tag)) return false;
        return await this.submitReviewEdit(tag);
    }

    /** Submit whatever is on the review EDIT page: Submit → Validations (Proceed)
     *  → Approvers (Submit). Split out of reviewAndSubmitPendingReview so a caller
     *  can edit the form in between — scenario 58 adds a tax, then later changes
     *  the qty, before submitting. */
    async submitReviewEdit(tag = 'INV') {
        // Log whatever the app puts on screen during the submit. A review submit that
        // is REFUSED can look identical to one that succeeded — the dialogs are
        // clicked through either way — so the messages are the only way to tell a
        // silent block from a validation the caller should act on.
        const sayWhatIsOnScreen = async (when) => {
            const seen = await this.page.evaluate(() => {
                const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
                const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
                const boxes = [...document.querySelectorAll(
                    '[role="dialog"], .MuiDialog-root, .MuiAlert-root, .ant-message,'
                    + ' .ant-notification, .Toastify__toast, [class*="toast"], [class*="error"]')]
                    .filter(vis).map(e => txt(e).slice(0, 220)).filter(Boolean);
                return [...new Set(boxes)];
            });
            if (seen.length) console.log(`[${tag}] on screen (${when}) → ${JSON.stringify(seen)}`);
        };

        // Submit the review. BRF - Description now carries forward from the PO, so
        // the form is valid; retry the forced click until the Validations popup shows.
        const submit = this.page.locator(`xpath=${S.invoiceSubmitBtn}`).first();
        const proceed = this.page.locator(`xpath=${S.dialogProceedBtn}`).first();
        let shown = false;
        for (let i = 0; i < 5; i++) {
            await submit.scrollIntoViewIfNeeded().catch(() => {});
            await submit.click({ force: true }).catch(() => {});
            console.log(`[${tag}] Clicked review Submit (attempt ${i + 1})`);
            if (await proceed.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) { shown = true; break; }
            await this.page.waitForTimeout(2000);
        }
        await sayWhatIsOnScreen('after Submit clicks');
        if (shown) {
            await proceed.click();
            console.log(`[${tag}] Validations popup → Proceed`);
            await this.page.waitForTimeout(1500);
            await sayWhatIsOnScreen('after Proceed');
            const approvers = this.page.locator(`xpath=${S.dialogSubmitBtn}`).last();
            if (await approvers.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
                await approvers.click();
                console.log(`[${tag}] Approvers popup → Submit`);
            }
        }
        await this.page.waitForTimeout(3000);
        await sayWhatIsOnScreen('after final Submit');
        console.log(`[${tag}] url after submit: ${this.page.url()}`);
        return true;
    }

    // More → Reassign Workflow Approver → NSEF Support Admin → reason → Reassign.
    async _reassignInvoiceApprover(tag = 'INV') {
        // 30s, not 8s. The invoice detail page renders its header actions LATE:
        // on 2026-09-08 this logged "No More button" on Invoice-FNSE-26-376 and
        // skipped the reassign that unlocks Review, yet probing the same invoice
        // moments later showed More · Overview · Transactions · Match Line Item
        // all present. It was a race against page settle, not a missing action.
        //
        // 2026-09-21: do NOT add reloads here. A 3x30s reload-retry was tried and
        // removed the same day — on Invoice-FNSE-26-526 the saved page snapshot
        // showed the header offers Comments · Match Line Item · Download All and a
        // DISABLED Edit, with no More button at all. The control is absent, not
        // slow, so re-painting costs 90s and changes nothing. Callers now try the
        // Review action BEFORE reaching this reassign fallback.
        const more = this.page.locator(`xpath=${S.moreBtn}`).first();
        if (!(await more.waitFor({ state: 'visible', timeout: 30000 }).then(() => true, () => false))) {
            console.log(`[${tag}] No More button after 30s — cannot reassign approver`);
            return false;
        }
        await more.click();
        await this.page.waitForTimeout(800);
        const opt = this.page.locator(`xpath=${S.reassignApproverOption}`).first();
        if (!(await opt.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) {
            console.log(`[${tag}] Reassign option not available`);
            await this.page.keyboard.press('Escape').catch(() => {});
            return false;
        }
        await opt.click();
        await this.page.waitForTimeout(1500);

        // Open the "New Reassign Approver" combobox and pick NSEF Support Admin.
        const field = this.page.locator(`xpath=${S.reassignApproverField}`).first();
        await field.waitFor({ state: 'visible', timeout: 120000 });
        await field.click({ force: true });
        await this.page.waitForTimeout(800);
        const admin = this.page.locator(`xpath=${S.reassignAdminOption}`).first();
        await admin.waitFor({ state: 'visible', timeout: 120000 });
        await admin.click();
        await this.page.waitForTimeout(500);

        const reason = this.page.locator(`xpath=${S.reassignReasonField}`).first();
        if (await reason.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
            await reason.fill('Reassigned for automated testing');
        }
        await this.page.locator(`xpath=${S.reassignSubmitBtn}`).first().click();
        console.log(`[${tag}] Workflow approver reassigned to NSEF Support Admin`);
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(3000);
        return true;
    }

    // Match Line Item → Item Matching dialog → Add the PO's GRN → Submit.
    async _matchInvoiceLineItemToGrn(tag = 'INV') {
        const match = this.page.locator(`xpath=${S.invMatchLineItemBtn}`).first();
        if (!(await match.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
            console.log(`[${tag}] No Match Line Item button — skipping GRN match`);
            return false;
        }
        await match.click();
        await this.page.waitForTimeout(2000);

        const grnCode = this._data().savedGrn?.code;
        const addGrn = this.page.locator(`xpath=${S.itemMatchingAddGrnField}`).first();
        if (await addGrn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            await addGrn.click();
            await this.page.waitForTimeout(1000);
            // Prefer the chain's own GRN, but FALL BACK to whatever GRN the picker
            // offers. The exact-code lookup alone is wrong whenever savedGrn is not
            // the GRN of THIS invoice's PO — which is any run against an invoice the
            // current chain did not build (2026-09-08: savedGrn INW-NSEFN-26-113 vs
            // an invoice on PO-NSEFN-26-221, so the option never appeared and an 8s
            // waitFor took the test down).
            const anyGrn = this.page.locator(
                `xpath=//li[@role='option'][contains(normalize-space(.),'INW-')]`).first();
            let opt = grnCode
                ? this.page.locator(`xpath=${S.itemMatchingGrnOption(grnCode)}`).first()
                : anyGrn;
            let picked = grnCode || '(first)';
            if (!await opt.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
                const offered = await this.page.locator(`xpath=//li[@role='option']`)
                    .allInnerTexts().catch(() => []);
                console.log(`[${tag}] GRN "${grnCode}" not offered — options: ${JSON.stringify(offered.slice(0, 8))}`);
                opt = anyGrn;
                picked = '(fallback: first INW-)';
                if (!await opt.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                    console.log(`[${tag}] no GRN option at all — leaving Item Matching unmatched`);
                    await this.page.keyboard.press('Escape').catch(() => {});
                    await this.page.waitForTimeout(1000);
                    return false;
                }
            }
            await opt.click();
            console.log(`[${tag}] Added GRN ${picked} in Item Matching`);
            await this.page.waitForTimeout(800);
            // Close the dropdown by clicking the dialog heading.
            await this.page.locator(`xpath=${S.itemMatchingHeading}`).first().click({ force: true }).catch(() => {});
            await this.page.waitForTimeout(500);
        }
        // FAIL SOFT, like _reassignInvoiceApprover. This dialog has more than one
        // shape: on a SAPP invoice whose PO carries a matching GRN it offers an
        // "Add GRN" picker and a Submit, but on Invoice-FNSE-26-376 (2026-09-08,
        // criteria = Quantity, PO-NSEFN-26-221) it rendered as a read-only
        // Invoice-vs-PO comparison with NEITHER — only an X. The old hard 10s
        // waitFor then threw and took the whole test down at a point where there
        // may be nothing to match at all. Report what the dialog offered and let
        // the caller decide; the Review button is the real gate.
        const submit = this.page.locator(`xpath=${S.dialogSubmitBtn}`).last();
        if (!await submit.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            const txt = await this.page.locator('xpath=//div[@role="dialog"]').last()
                .innerText().catch(() => '');
            console.log(`[${tag}] Item Matching dialog offers no Submit — nothing to match. `
                + `Dialog said: ${JSON.stringify(txt.replace(/\s+/g, ' ').slice(0, 200))}`);
            await this.page.locator('xpath=//div[@role="dialog"]//button[@aria-label="close" '
                + 'or normalize-space(.)="×" or contains(@class,"close")]')
                .first().click({ force: true }).catch(() => {});
            await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.waitForTimeout(1500);
            return false;
        }
        await submit.click();
        console.log(`[${tag}] Submitted Item Matching`);
        await this.page.waitForTimeout(2500);
        return true;
    }

    // ── Shell modules + Payments export (Tracks, 2026-11-19) ───────────────────

    /** Shell home → Modules → Find Modules "<name>" → open it. */
    async openSappModule(name, { timeout = 60000 } = {}) {
        await this.openSappPage(this.getSupplierConfig().shellUrl);
        await this.page.locator(`xpath=${S.modulesToggle}`).first().click({ timeout });
        const search = this.page.locator(S.findModulesInput).filter({ visible: true }).first();
        await search.click({ timeout });
        await search.fill(name);
        await this.page.locator(S.findModulesOption).filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) })
            .first().click({ timeout });
        await this.page.locator(S.listingFirstRowCells).first().waitFor({ state: 'visible', timeout });
        console.log(`[SAPP] ${name} → ${this.page.url()}`);
    }

    /** First listing row as { column header: cell text }. */
    async readFirstListingRow() {
        const headers = (await this.page.locator(S.listingHeaderCells).allInnerTexts()).map(t => t.trim());
        const cells = (await this.page.locator(S.listingFirstRowCells).allInnerTexts()).map(t => t.trim());
        const row = Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? '']));
        console.log(`[SAPP] first listing row → ${JSON.stringify(row)}`);
        return row;
    }

    /** Click the top-right Export icon, save the .xlsx, return its first sheet as
     *  { file, header: string[], rows: object[] } keyed by header. */
    async exportListingToExcel(testInfo, { timeout = 60000 } = {}) {
        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout }),
            this.page.locator(S.exportIconBtn).first().click({ timeout }),
        ]);
        const name = download.suggestedFilename();
        expect(name, 'export should be an .xlsx file').toMatch(/\.xlsx$/i);
        const file = testInfo.outputPath(name);
        await download.saveAs(file);

        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(file);
        const ws = wb.worksheets[0];
        const header = ws.getRow(1).values.slice(1).map(v => String(v ?? '').trim());
        const rows = [];
        ws.eachRow((r, i) => {
            if (i === 1) return;
            const v = r.values.slice(1);
            rows.push(Object.fromEntries(header.map((h, k) => [h, v[k]])));
        });
        console.log(`[SAPP] ${name}: ${rows.length} data row(s); columns: ${header.join(', ')}`);
        return { file, header, rows };
    }

}
