import { expect } from '@playwright/test';
import { waitForEditorFocus, serverToday, waitForInvoiceExtraction, answerBlankRetention, trackNetwork, waitForNetworkQuiet } from './waitHelpers';
import { NSEFoundation_Locators as L } from './NSEFoundationLocators';
import { intakeCreate_Locators as IL } from './allLocators';
import { PDFParse } from 'pdf-parse';
import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import { fixturePath, nextInvoiceNumber } from './fixturePath';
import { v3ListingActions } from './v3ListingActions';
import listingData from './V3ListingData.json';

// Audit Logs (Org Settings) steps wait up to 60s each — slow-network tolerance.
const AUDIT_WAIT = 60000;

// ─────────────────────────────────────────────────────────────────────────────
// NSEFoundationActions
// Covers: Login → CXO create → (Direct PO → GRN → Invoice → Workflow)
// ─────────────────────────────────────────────────────────────────────────────

export class NSEFoundationActions {

    constructor(page, { dataPath = null } = {}) {
        this.page = page;
        // Per-instance fixture file. Defaults to the shared
        // pages/NSEFoundationData.json; a chain that must not collide with a
        // concurrently running chain (parallel workers all rewrite savedCxo …
        // savedInvoice and the invoice-number counter) passes its own copy.
        this.dataPath = dataPath;
        fs.mkdirSync('screenshots', { recursive: true });
        // Start counting XHR/fetch traffic now, so _quiet() sees requests that a
        // click fires before the wait is even called.
        try { trackNetwork(page.context()); } catch { /* not a real Page (unit use) */ }
    }

    /** Wait until the page stops talking to the server (see waitHelpers.js).
     *  Never throws; replaces fixed sleeps after Submit / Approve / reload. */
    async _quiet(tag = '', page = this.page) {
        return waitForNetworkQuiet(page, { tag });
    }

    /** Absolute path of the fixture file this instance reads and writes. */
    _dataPath() {
        return this.dataPath ?? fixturePath();
    }

    async takeScreenshot(name) {
        const timestamp = Date.now();
        await this.page.screenshot({
            path: `screenshots/nsef_${name}_${timestamp}.png`,
            fullPage: true,
        });
    }

    // ── Login ─────────────────────────────────────────────────────────────────

    async navigateToApp(data) {
        // Go directly to the auth login page (app URL redirects here anyway)
        const authUrl = `https://nse-auth-uat.aerchain.io/capp/login?refUrl=${encodeURIComponent(data.loginUrl + '/')}`;
        await this.page.goto(authUrl);
        await this.page.waitForSelector(L.loginEmailField, { timeout: 120000 });
    }

    async fillLoginEmail(data) {
        await this.page.locator(L.loginEmailField).fill(data.login.email);
    }

    async clickLoginContinue() {
        await this.page.locator(L.loginContinueBtn).click();
        await this.page.waitForSelector(L.loginPasswordField, { timeout: 120000 });
    }

    async fillLoginPassword(data) {
        await this.page.locator(L.loginPasswordField).fill(data.login.password);
    }

    async clickLoginSubmit() {
        await this.page.locator(L.loginSubmitBtn).click();
        await this.page.waitForURL(/nse-capp-v4-uat\.aerchain\.io/, { timeout: 120000 });
    }

    async assertLoggedIn() {
        await expect(this.page).toHaveURL(/nse-capp-v4-uat\.aerchain\.io/, { timeout: 120000 });
    }

    /**
     * Open the app, reusing a stored session when present. Navigates straight to
     * the app URL: if a saved storageState authenticated us, the dashboard loads;
     * otherwise the app redirects to the login form and we sign in. This lets the
     * suites share one up-front login (auth.nsef.json) instead of logging in per
     * test, while still working if run without the stored state.
     */
    async openApp(data) {
        // The app root routinely takes longer than the config's 15s
        // navigationTimeout under a headed run — it was the single biggest
        // source of spurious failures on 2026-08-31, surfacing as whatever
        // assertion happened to run next. `domcontentloaded` (not the default
        // `load`) plus an explicit budget keeps this from failing tests for
        // reasons that have nothing to do with what they assert.
        await this.page.goto(`${data.loginUrl}/`, {
            waitUntil: 'domcontentloaded',
            timeout: 120000,
        });
        const emailField = this.page.locator(L.loginEmailField);
        if (await emailField.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
            await this.fillLoginEmail(data);
            await this.clickLoginContinue();
            await this.fillLoginPassword(data);
            await this.clickLoginSubmit();
        }
        await this.assertLoggedIn();
        // Let the post-login dashboard fully render before navigating onward.
        await this.page.waitForLoadState('networkidle').catch(() => {});
        await this.page.locator('tbody tr td').first()
            .waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
        await this.page.waitForTimeout(500);
    }

    // ── Navigation ────────────────────────────────────────────────────────────

    async clickCxoTab() {
        await this.page.locator(`xpath=${L.cxoTab}`).click();
        // Wait for the CXO listing to appear (Create CXO button is unique to this page)
        await this.page.waitForSelector(L.createCxoBtn, { timeout: 120000 });
    }

    async assertCxoListingPage() {
        await expect(this.page).toHaveURL(/\/cxos/, { timeout: 120000 });
    }

    async clickCreateCxo() {
        await this.page.locator(L.createCxoBtn).click();
        await this.page.waitForURL(/\/cxos\/create/, { timeout: 120000 });
    }

    async assertCxoCreatePage() {
        await expect(this.page).toHaveURL(/\/cxos\/create/, { timeout: 120000 });
    }

    /** Sections load asynchronously after navigation — wait until the full
     *  template is rendered before interacting (else an early Submit fires no
     *  validation and section badges never appear). Section titles are
     *  <textarea>s whose value is the section name. */
    async waitForCreatePageLoaded() {
        await this.page.waitForLoadState('networkidle').catch(() => {});
        // page.waitForFunction(pageFunction, arg, options) — the options object
        // MUST be the third argument. Passed second it lands in `arg`, is handed
        // to the browser as the callback's parameter, and the wait silently falls
        // back to the config actionTimeout (5s). That is what failed scenario 1
        // on 2026-09-10: "waitForFunction: Timeout 5000ms exceeded" on a create
        // page that simply had not finished rendering.
        await this.page.waitForFunction(() => {
            const vals = [...document.querySelectorAll('textarea')].map(t => (t.value || '').trim());
            return vals.includes('Header Details') && vals.includes('Suggested Suppliers');
        }, null, { timeout: 120000 });
        await this.page.waitForTimeout(500);
    }

    // ── CXO Form – Title & Summary ────────────────────────────────────────────

    async fillCxoTitle(data) {
        await this.page.locator(L.cxoTitle).click();
        await this.page.locator(L.cxoTitle).fill(data.cxo.title);
    }

    async fillCxoSummary(data) {
        await this.page.locator(L.cxoSummary).click();
        await this.page.locator(L.cxoSummary).fill(data.cxo.summary);
    }

    // ── Expand all sections at once ───────────────────────────────────────────

    async expandAllSections() {
        // Click the expand-all toggle (CSS locator — icon-anchored, not xpath)
        await this.page.locator(L.cxoExpandAllSections).click();
        await this.page.waitForTimeout(1000);
    }

    // ── Generic dropdown helper ───────────────────────────────────────────────

    async _selectDropdown(triggerXpath, optionText, { attempts = 4 } = {}) {
        // RETRY UNTIL THE FIELD ACTUALLY SHOWS A SELECTION - the same contract
        // selectIntakeCXOType has always had, brought to the CXO form (QA, 2026-09-17).
        //
        // The old version clicked once after a fixed 600ms and never checked. When the
        // option list re-renders under the click - routine while the app is slow - the
        // click dies with "element was detached from the DOM, retrying", Playwright
        // re-tries THAT ONE stale handle until the action timeout, and the field is
        // left unset. That is how scenario P012 lost a 20-minute run on 2026-09-17,
        // 20s of retries on Expense Nature = "Non-CSR Process" before any invoice
        // existed.
        //
        // The re-check is deliberately NEGATIVE: retry only while the trigger still
        // reads its placeholder. Demanding the trigger contain optionText would fail
        // every field whose trigger renders a shortened label, converting selections
        // that work today into failures.
        const trigger = this.page.locator(`xpath=${triggerXpath}`).first();
        const placeholder = t => !t || /^(select( an option)?|choose|-|\u2014)$/i.test(t.trim());

        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                await trigger.click();
                await this.page.waitForTimeout(600);
                await this.page.getByRole('option', { name: optionText, exact: true })
                    .or(this.page.getByRole('option').filter({ hasText: optionText }))
                    .first()
                    .click();
                // Let the menu unmount before reading the trigger back.
                await this.page.waitForFunction(
                    () => document.querySelectorAll('[role="option"]').length === 0,
                    null, { timeout: 3000 }).catch(() => {});
            } catch (e) {
                if (attempt === attempts) {
                    throw new Error(`could not select "${optionText}" after ${attempts} attempts: `
                        + (e.message || '').split('\n')[0]);
                }
                console.log(`[DD] "${optionText}" click failed (attempt ${attempt}/${attempts}) - retrying`);
                await this.page.keyboard.press('Escape').catch(() => {});
                await this.page.waitForTimeout(600);
                continue;
            }

            const shown = (await trigger.innerText().catch(() => '')).trim();
            if (!placeholder(shown)) {
                if (attempt > 1) console.log(`[DD] "${optionText}" selected on attempt ${attempt} (shows "${shown}")`);
                await this.page.waitForTimeout(300);
                return;
            }
            if (attempt === attempts) {
                throw new Error(`"${optionText}" did not stick: the field still reads "${shown}" `
                    + `after ${attempts} attempts`);
            }
            console.log(`[DD] "${optionText}" did not stick (attempt ${attempt}/${attempts}) - retrying`);
            await this.page.waitForTimeout(600);
        }
    }

    // Dropdown anchored to its row container to avoid cross-section matches
    async _selectNativeDropdown(label, optionText) {
        const xpath = `//*[contains(normalize-space(text()),'${label}')]/ancestor::div[contains(@class,'border-b')][1]//button[@role='combobox']`;
        const trigger = this.page.locator(`xpath=${xpath}`).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await trigger.click();
        await this.page.waitForTimeout(600);
        await this.page.getByRole('option', { name: optionText, exact: true })
            .or(this.page.getByRole('option').filter({ hasText: optionText }))
            .first()
            .click();
        await this.page.waitForTimeout(300);
    }

    // ── Header Details ────────────────────────────────────────────────────────

    async selectCxoCompany() {
        // Only one option — select the first available
        await this.page.locator(`xpath=${L.cxoCompany}`).click();
        await this.page.waitForTimeout(600);
        // Options render in a Radix UI portal — use getByRole for reliability
        await this.page.getByRole('option').first().click();
        await this.page.waitForTimeout(300);
    }

    async selectCxoDepartment(data) {
        await this._selectDropdown(L.cxoDepartment, data.cxo.department);
    }

    async selectCxoFunction(data) {
        await this._selectDropdown(L.cxoFunction, data.cxo.function);
    }

    // Currency is no longer selectable — the app pre-fills it and renders the
    // combobox disabled, so clicking it can never succeed. Assert the pre-filled
    // value matches the expected currency instead.
    async selectCxoCurrency(data) {
        const field = this.page.locator(`xpath=${L.cxoCurrency}`).first();
        await expect(field).toBeDisabled();
        await expect(field).toHaveText(data.cxo.currency, { timeout: 120000 });
    }

    async selectCxoType(data) {
        await this._selectDropdown(L.cxoType, data.cxo.cxoType);
    }

    async selectCxoTransactionFlowType(data) {
        await this._selectDropdown(L.cxoTransactionFlow, data.cxo.transactionFlowType);
    }

    async selectCxoExpenseNature(data) {
        await this._selectDropdown(L.cxoExpenseNature, data.cxo.expenseNature);
    }

    // ── Calendar date picker ──────────────────────────────────────────────────

    async _pickDate(dateStr) {
        // dateStr: "YYYY-MM-DD"
        const [year, month, day] = dateStr.split('-').map(Number);
        const MONTHS = ['January','February','March','April','May','June',
                        'July','August','September','October','November','December'];
        const SHORT  = ['Jan','Feb','Mar','Apr','May','Jun',
                        'Jul','Aug','Sep','Oct','Nov','Dec'];

        await this.page.waitForTimeout(600);

        let reached = false;
        for (let attempt = 0; attempt < 48; attempt++) {
            const captionText = await this.page.evaluate(({ longs, shorts }) => {
                const pattern = new RegExp('(' + [...longs, ...shorts].join('|') + ')\\s+\\d{4}');
                const walker  = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
                let node;
                while ((node = walker.nextNode())) {
                    const t = (node.textContent || '').trim();
                    if (t.length < 30 && pattern.test(t)) return t;
                }
                return null;
            }, { longs: MONTHS, shorts: SHORT });

            if (!captionText) { await this.page.waitForTimeout(300); continue; }

            const [mPart, yPart] = captionText.trim().split(/\s+/);
            const curMonth = MONTHS.indexOf(mPart) !== -1 ? MONTHS.indexOf(mPart) + 1
                           : SHORT.indexOf(mPart) !== -1  ? SHORT.indexOf(mPart) + 1
                           : -1;
            const curYear = parseInt(yPart);

            const totalTarget  = year * 12 + month;
            const totalCurrent = curYear * 12 + curMonth;
            const diff         = totalTarget - totalCurrent;

            if (diff === 0) { reached = true; break; }
            // The month arrows are re-rendered as the calendar animates, so a click
            // can die with "element is not stable" inside the 5s action timeout even
            // though the picker is perfectly healthy - that is how scenario S66/S122
            // lost a run on 2026-09-17, on the CXO form before any invoice existed.
            // The caption is re-read every pass, so a swallowed click simply costs one
            // more iteration of a loop that is already bounded at 48.
            const arrow = diff > 0
                ? this.page.locator('button').filter({ hasText: /^›$|next/i }).or(
                    this.page.locator('[aria-label*="next"], [aria-label*="Next"]'))
                : this.page.locator('button').filter({ hasText: /^‹$|prev/i }).or(
                    this.page.locator('[aria-label*="prev"], [aria-label*="Prev"]'));
            try {
                await arrow.first().click({ timeout: 10000 });
            } catch (e) {
                console.log(`[DATE] month arrow click failed (${captionText} -> ${dateStr}), retrying`);
                await this.page.waitForTimeout(400);
            }
            await this.page.waitForTimeout(300);
        }

        // Never pick a day out of the wrong month. Falling through to the day click
        // after 48 failed navigations would silently set a WRONG DATE, which is worse
        // than failing: the transaction is created and every later assertion is
        // measured against it.
        if (!reached) {
            throw new Error(`date picker never reached ${dateStr} after 48 navigation attempts`);
        }

        // Click the day
        // The calendar also shows greyed days of the previous/next month, so a bare
        // "first 29" can be Nov 29 on a December page (past + disabled → the click
        // does nothing and the field stays empty; RFX submit then shows "Commercial
        // Bid Due Date is empty" — lost EC062 on 2026-12-21). Skip outside/disabled.
        const days = this.page.locator(`xpath=//td[normalize-space()='${day}'] | //button[@name='day'][normalize-space()='${day}']`);
        let dayBtn = days.first();
        for (let i = 0, n = await days.count(); i < n; i++) {
            const skip = await days.nth(i).evaluate(el => [el, el.parentElement, el.querySelector('button')]
                .filter(Boolean).some(e => e.disabled || e.getAttribute('aria-disabled') === 'true'
                    || e.hasAttribute('data-outside') || e.hasAttribute('data-disabled')
                    // real class tokens only — Tailwind variants like "disabled:opacity-50" sit on every day
                    || String(e.className).split(/\s+/).some(t => !t.includes(':') && /outside|disabled/i.test(t))));
            if (!skip) { dayBtn = days.nth(i); break; }
        }
        await dayBtn.click();
        await this.page.waitForTimeout(400);
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(300);
    }

    // ── Basic Information ─────────────────────────────────────────────────────

    async fillCxoStartDate(data) {
        // Click the "Select date" trigger for Start Date
        const trigger = this.page.locator(`xpath=(//*[contains(normalize-space(text()),'Start Date')]/following::*[contains(text(),'Select date') or @placeholder='Select date'])[1]`);
        await trigger.click();
        await this._pickDate(serverToday());   // Start Date = test execution date (user, 2026-12-21)
    }

    async fillCxoEndDate(data) {
        const trigger = this.page.locator(`xpath=(//*[contains(normalize-space(text()),'End Date')]/following::*[contains(text(),'Select date') or @placeholder='Select date'])[1]`);
        await trigger.click();
        await this._pickDate(data.cxo.endDate);
    }

    async selectCxoTypeOfProcurement(data) {
        await this._selectNativeDropdown('Type of Procurement', data.cxo.typeOfProcurement);
    }

    async selectCxoFinancialYear(data) {
        await this._selectNativeDropdown('Financial Year', data.cxo.financialYear);
    }

    // ── Particulars of Procurement ────────────────────────────────────────────

    async selectExistingApplications(data) {
        await this._selectNativeDropdown('existing applications', data.cxo.existingApplications);
    }

    async selectBusinessOrCompliance(data) {
        await this._selectNativeDropdown('business requirement or compliance', data.cxo.businessOrCompliance);
    }

    async fillMinimumCommitmentPeriod(data) {
        const input = this.page.locator(`xpath=//*[contains(normalize-space(text()),'Minimum Commitment period')]/ancestor::div[contains(@class,'border-b')][1]//textarea`);
        await input.fill(data.cxo.minimumCommitmentPeriod);
    }

    async selectCloudExposure(data) {
        await this._selectNativeDropdown('cloud exposure', data.cxo.cloudExposure);
    }

    async selectMeitYVendors(data) {
        await this._selectNativeDropdown('MeitY', data.cxo.meitYVendors);
    }

    async fillDetailsOtherAgency(data) {
        const input = this.page.locator(`xpath=//*[contains(normalize-space(text()),'Details of any other agency')]/ancestor::div[contains(@class,'border-b')][1]//textarea`);
        await input.fill(data.cxo.detailsOtherAgency);
    }

    async selectSebiOutsourcingCircular(data) {
        await this._selectNativeDropdown("outsourcing circular", data.cxo.sebiOutsourcingCircular);
    }

    async fillNatureOfDataShared(data) {
        const input = this.page.locator(`xpath=//*[contains(normalize-space(text()),'nature of data being shared')]/ancestor::div[contains(@class,'border-b')][1]//textarea`);
        await input.fill(data.cxo.natureOfDataShared);
    }

    // ── Previous FYs Purchase Order ───────────────────────────────────────────
    // A 3-column table: row 1 = PO values (number), row 2 = PO numbers (text),
    // row 3 = remarks. All 9 cells count toward the section's "N errors!" badge.
    // The section is absent on tenants that have not rolled it out, so skip then.

    async fillPreviousFyPurchaseOrder(data) {
        const po = data.cxo.previousFyPo ?? {
            values: ['100000', '90000', '80000'],
            numbers: ['PO-AUTO-FY1', 'PO-AUTO-FY2', 'PO-AUTO-FY3'],
            remarks: 'Automation',
        };
        const table = this.page.locator('table').filter({ hasText: 'Last year PO Value' }).first();
        if (!(await table.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) {
            console.log('[CXO] No "Previous FYs Purchase Order" section — skipping');
            return;
        }
        const values = table.getByPlaceholder('Enter a number');
        const numbers = table.getByPlaceholder('Enter text');
        const remarks = table.locator('tr').filter({ hasText: 'Remarks' }).getByRole('textbox');
        for (let i = 0; i < 3; i++) {
            await values.nth(i).fill(po.values[i]);
            await numbers.nth(i).fill(po.numbers[i]);
            await remarks.nth(i).fill(po.remarks);
        }
    }

    async selectRpwdCompliance(data) {
        await this._selectNativeDropdown('RPwD', data.cxo.rpwdCompliance);
    }

    // ── Item Details – Line Item ───────────────────────────────────────────────

    async clickAddRow() {
        // The Item Details "Add row" is the first "Add row" span AFTER the Item Details textarea
        await this.page.evaluate(() => {
            const itemTa = [...document.querySelectorAll('textarea')].find(t => t.value === 'Item Details');
            const spans  = [...document.querySelectorAll('span')].filter(s => s.textContent?.trim() === 'Add row');
            function pos(n) {
                let i = 0;
                const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
                while (w.nextNode()) { if (w.currentNode === n) return i; i++; }
                return -1;
            }
            const taPos = pos(itemTa);
            const target = spans.find(s => pos(s) > taPos);
            if (target) target.click();
        });
        await this.page.waitForTimeout(600);
        await this.page.waitForSelector('[data-index="0"]', { timeout: 120000 });
    }

    // ── Internal: click a cell, wait for its input to become active ────────────

    async _clickCell(cellSelector) {
        const cell = this.page.locator(cellSelector);
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(400);
        return cell;
    }

    // ── Cell popup helpers ───────────────────────────────────────────────────
    // When a cell is clicked, a React portal popup opens at <body> level.
    // The input/select is in the popup, not inside the cell div.

    async _fillTextCell(cellSelector, value) {
        const cell = this.page.locator(cellSelector);
        await cell.click(); // Playwright internally scrolls into view
        await this.page.waitForTimeout(400);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(value);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    async _fillNumberCell(cellSelector, value) {
        const cell = this.page.locator(cellSelector);
        await cell.click(); // Playwright internally scrolls into view
        await this.page.waitForTimeout(500);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(value);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    async _selectCellOption(cellSelector, optionText) {
        const cell = this.page.locator(cellSelector);

        for (let attempt = 0; attempt < 3; attempt++) {
            // Open the dropdown (dblclick, up to 2 tries)
            let dropdownOpen = false;
            for (let openTry = 0; openTry < 2; openTry++) {
                await cell.dblclick();
                await this.page.waitForTimeout(500);
                const searchBox = this.page.locator('input[placeholder="Search..."]');
                const opts = this.page.getByRole('option');
                if (await searchBox.count() > 0 || await opts.count() > 0) {
                    dropdownOpen = true;
                    break;
                }
                await this.page.keyboard.press('Escape');
                await this.page.waitForTimeout(300);
            }

            if (!dropdownOpen) continue;

            // Click exact match, or search then click
            const option = this.page.getByRole('option', { name: optionText, exact: true });
            if (await option.count() > 0) {
                await option.first().click();
            } else {
                const searchInput = this.page.locator('input[placeholder="Search..."]').first();
                if (await searchInput.count() > 0 && await searchInput.isVisible()) {
                    await searchInput.fill(optionText);
                    await this.page.waitForTimeout(400);
                    const filteredOpt = this.page.getByRole('option').filter({ hasText: optionText }).first();
                    if (await filteredOpt.count() > 0) {
                        await filteredOpt.click();
                    } else {
                        await this.page.keyboard.press('Escape');
                        await this.page.waitForTimeout(300);
                        continue;
                    }
                } else {
                    await this.page.keyboard.press('Escape');
                    await this.page.waitForTimeout(300);
                    continue;
                }
            }

            // Wait for dropdown to dismiss
            await this.page.waitForFunction(
                () => document.querySelectorAll('[role="option"]').length === 0,
                { timeout: 3000 }
            ).catch(() => {});

            // Confirm the value is visible in the cell before proceeding
            try {
                await expect(cell).toContainText(optionText, { timeout: 60000 });
                return;
            } catch {
                // Value didn't land — retry the whole selection
                await this.page.waitForTimeout(300);
            }
        }
    }

    // ── Line Item fill methods ────────────────────────────────────────────────

    async fillItemName(data) {
        await this._fillTextCell(L.itemNameCell, data.lineItem.name);
    }

    async fillItemQty(data) {
        await this._fillNumberCell(L.itemQtyCell, data.lineItem.quantity);
    }

    async fillItemSuggestedPrice(data) {
        await this._fillNumberCell(L.itemSuggestedPriceCell, data.lineItem.suggestedPrice);
    }

    async fillItemProjectName(data) {
        await this._selectCellOption(L.itemProjectNameCell, data.lineItem.projectName);
    }

    async fillItemVertical(data) {
        await this._selectCellOption(L.itemVerticalCell, data.lineItem.vertical);
    }

    async fillItemGlAccount(data) {
        await this._selectCellOption(L.itemGlAccountCell, data.lineItem.glAccount);
    }

    async fillItemProfitCenter(data) {
        await this._selectCellOption(L.itemProfitCenterCell, data.lineItem.profitCenter);
    }

    async fillItemCostCenter(data) {
        await this._selectCellOption(L.itemCostCenterCell, data.lineItem.costCenter);
    }

    async fillItemSebiCategorization(data) {
        await this._selectCellOption(L.itemSebiCategorizationCell, data.lineItem.sebiCategorization);
    }

    async fillItemSubSegment(data) {
        await this._selectCellOption(L.itemSubSegmentCell, data.lineItem.subSegment);
    }

    async fillItemProjectCategory(data) {
        await this._selectCellOption(L.itemProjectCategoryCell, data.lineItem.projectCategory);
    }

    async fillItemNatureOfExpense(data) {
        await this._selectCellOption(L.itemNatureOfExpenseCell, data.lineItem.natureOfExpense);
    }

    // ── Suggested Suppliers ───────────────────────────────────────────────────

    async fillPotentialSuppliers(data) {
        const value = data.cxo.potentialSuppliers ?? '1';
        const input = this.page.locator('[id="JVRDbrb3k7HmgWKmyjk93"]');
        await input.scrollIntoViewIfNeeded();
        await input.click();
        await input.fill(value);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    // ── Purchase Business Case ────────────────────────────────────────────────

    async fillDetailsOfItemsServices(data) {
        const input = this.page.locator(
            `xpath=//*[contains(normalize-space(text()),'Details of Items')]/following::textarea[1] | //*[contains(normalize-space(text()),'Details of Items')]/following::input[@type='text'][1]`
        ).first();
        if (!(await input.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await input.scrollIntoViewIfNeeded();
        await input.click();
        await input.fill(data.purchaseBusinessCase.detailsOfItems);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    async fillNecessityOfPurchase(data) {
        const input = this.page.locator(
            `xpath=//*[contains(normalize-space(text()),'Necessity of the purchase')]/following::textarea[1] | //*[contains(normalize-space(text()),'Necessity of the purchase')]/following::input[@type='text'][1]`
        ).first();
        if (!(await input.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await input.scrollIntoViewIfNeeded();
        await input.click();
        await input.fill(data.purchaseBusinessCase.necessityOfPurchase);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    async selectEmergencyProcurement(data) {
        await this._selectNativeDropdown('Emergency Procurement', data.purchaseBusinessCase.emergencyProcurement);
    }

    async fillDeliveryTimeline(data) {
        const trigger = this.page.locator(
            `xpath=//*[contains(normalize-space(text()),'Delivery timelines')]/following::button[contains(normalize-space(.),'Select date')][1]`
        ).first();
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(data.purchaseBusinessCase.deliveryTimeline);
    }

    /** BRF is sometimes not auto-populated from Vertical (UAT 2026-10 has flipped
     *  both ways): the cell is then a mandatory "Select budget item" combobox.
     *  Keep a value UAT filled in itself; otherwise double-click the cell to show
     *  the combobox and pick the budget item the budget tests are built around. */
    async selectItemBrf(data) {
        const cell = this.page.locator(L.itemBrfCell);
        await cell.scrollIntoViewIfNeeded();
        await this.page.waitForTimeout(1500);
        if ((await cell.textContent() ?? '').includes(data.expectedBrfValue)) return;
        await cell.dblclick();
        const trigger = this.page.getByRole('combobox').filter({ hasText: 'Select budget item' }).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.click();
        await this.page.getByRole('option', { name: data.expectedBrfValue, exact: true }).first().click();
        await this.page.waitForTimeout(500);
    }

    async assertBrfAutoPopulated(data) {
        // BRF auto-populates when Vertical = "Legal". Was a fixed 3s; now waits
        // (up to 10s) for the value itself, then checks exactly as before.
        const cell = this.page.locator(L.itemBrfCell);
        await expect(cell).toContainText(data.expectedBrfValue, { timeout: 10000 }).catch(() => {});
        await cell.scrollIntoViewIfNeeded();
        const cellText = await cell.textContent();
        if (cellText?.includes(data.expectedBrfValue)) {
            console.log(`✓ BRF auto-populated: "${cellText?.trim()}"`);
        } else {
            console.log(`ℹ BRF field is "${cellText?.trim() || 'empty'}" — expected "${data.expectedBrfValue}"`);
        }
    }

    // ── Submit ────────────────────────────────────────────────────────────────

    async clickSubmit() {
        // Click the top-level Submit button
        await this.page.locator(L.submitBtn).first().click();
        await this.page.waitForTimeout(2000);

        // A "Workflow Summary" confirmation popup appears and must be submitted.
        //
        // It is rendered only AFTER the server analyses the approval conditions
        // ("Conditions Analysed" → Expense Nature, CXO Total Value), and on the
        // CXO form that took longer than the old 5s window. Observed 2026-09-07:
        // the modal was ON SCREEN at failure time while the caller had already
        // moved on to polling for a URL change, so the CXO never submitted and
        // the whole chain died at its first step.
        //
        // Polls for the dialog OR an early navigation, so nothing is wasted on
        // flows where no popup appears at all.
        const confirm = this.page.locator(`xpath=${L.workflowSummarySubmitBtn}`).first();
        const startUrl = this.page.url();
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            if (await confirm.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false)) {
                await confirm.click();
                await this.page.waitForTimeout(2500);
                // The dialog closing is the only proof the confirmation was taken.
                await this.page.locator(`xpath=//div[@role='dialog']`).first()
                    .waitFor({ state: 'hidden', timeout: 20000 }).catch(() => {});
                console.log('[Submit] Workflow Summary confirmed');
                return;
            }
            if (this.page.url() !== startUrl) return;   // submitted without a popup
            await this.page.waitForTimeout(1000);
        }
        console.log('[Submit] no Workflow Summary popup appeared within 30s');
    }

    async assertCxoSubmittedSuccessfully() {
        await expect(this.page).not.toHaveURL(/\/cxos\/create/, { timeout: 120000 });
    }

    // ── Validation / negative-path helpers ────────────────────────────────────

    /** Click Submit WITHOUT handling the success popup — for invalid forms that
     *  are expected to be rejected, so the test can assert toasts/badges. */
    async clickSubmitExpectingError() {
        await this.page.locator(L.submitBtn).first().click();
        await this.page.waitForTimeout(800);
    }

    async assertStillOnCreatePage() {
        await expect(this.page).toHaveURL(/\/cxos\/create/);
    }

    /** Assert a validation toast containing the given text appears. */
    async assertToast(text) {
        await expect(this.page.getByText(text, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
    }

    /** Locator for the per-section "N errors!" badges (one leaf <span> per flagged
     *  section). Scoped to <span> so the wrapping <div> (same text) isn't double-counted. */
    errorBadges() {
        return this.page.locator('span').filter({ hasText: L.cxoErrorBadgeRegex });
    }

    /** Assert at least one "N errors!" badge is showing on the form. */
    async assertAnyErrorBadgeVisible() {
        await expect(this.errorBadges().first()).toBeVisible({ timeout: 120000 });
    }

    /** Assert the form shows exactly `n` section error badges. */
    async assertErrorBadgeCount(n) {
        await this.errorBadges().first().waitFor({ state: 'visible', timeout: 120000 });
        await expect(this.errorBadges()).toHaveCount(n);
    }

    /** Read the numeric error count from every section badge, in document order. */
    async getErrorBadgeCounts() {
        const loc = this.errorBadges();
        await loc.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        const n = await loc.count();
        const counts = [];
        for (let i = 0; i < n; i++) {
            const t = (await loc.nth(i).textContent())?.trim() || '';
            const m = t.match(/\d+/);
            counts.push(m ? parseInt(m[0], 10) : 0);
        }
        return counts;
    }

    /** Form-control fields showing the invalid (red) border after an invalid submit. */
    redBorderedFields() {
        return this.page.locator(L.cxoRedBorderField);
    }

    /** Assert unfilled mandatory fields show the red border (≥ `min` of them) and
     *  the "<field> is empty" helper messages. Requires sections expanded first. */
    async assertMandatoryFieldsHaveRedBorder(min = 6) {
        await this.redBorderedFields().first().waitFor({ state: 'visible', timeout: 120000 });
        const n = await this.redBorderedFields().count();
        expect(n, 'red-bordered mandatory field count').toBeGreaterThanOrEqual(min);
        await expect(this.page.getByText(L.cxoFieldEmptyMsgRegex).first())
            .toBeVisible({ timeout: 120000 });
    }

    /** Assert the "Please enter the title" toast does NOT fire after submit. */
    async assertTitleToastAbsent() {
        await expect(this.page.getByText(L.cxoTitleRequiredToast, { exact: false }))
            .toHaveCount(0, { timeout: 120000 });
    }

    async clickCancel() {
        await this.page.locator(L.cancelBtn).first().click();
        await this.page.waitForTimeout(1000);
        // A "Leave without saving" / discard confirmation may appear
        const leave = this.page.getByRole('button', { name: /Leave|Discard|Yes|Confirm/i }).first();
        if (await leave.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
            await leave.click();
            await this.page.waitForTimeout(800);
        }
    }

    // ── Title edge-case helpers ────────────────────────────────────────────────

    async typeTitle(value) {
        await this.page.locator(L.cxoTitle).click();
        await this.page.locator(L.cxoTitle).fill(value);
        await this.page.waitForTimeout(300);
    }

    /** Read back the title value (handles input/textarea or contenteditable). */
    async getTitleValue() {
        const el = this.page.locator(L.cxoTitle).first();
        const v = await el.inputValue().catch(() => null);
        if (v !== null) return v;
        return (await el.textContent().catch(() => '')) ?? '';
    }

    // ── Qty edge-case helpers (Item Details) ───────────────────────────────────

    /** Type a value into the (already-added) row's Qty cell and read back what the
     *  input actually accepted, BEFORE committing with Tab. Used to verify the
     *  field rejects negatives / accepts decimals. */
    async typeItemQtyAndRead(value) {
        const cell = this.page.locator(L.itemQtyCell);
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(400);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(value);
        await this.page.waitForTimeout(300);
        // Read the focused input's value directly — robust to inline vs portal inputs
        const accepted = await this.page.evaluate(() => {
            const el = document.activeElement;
            return el && 'value' in el ? el.value : null;
        });
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
        return accepted;
    }

    // ── Shared workflow-approval helpers (CXO + award) ────────────────────────

    /** Click Approve → fill comments (if the modal appears) → confirm → reload. */
    async _clickApproveWithComments(comments = 'Approved by automation') {
        await this.page.locator(`xpath=${L.approveBtn}`).first().click();
        const commentsField = this.page.locator(L.approveCommentsField);
        if (await commentsField.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await commentsField.fill(comments);
            await this.page.locator(`xpath=${L.approveBtnConfirm}`).click();
            // was a fixed 2s: let the approve request land before reloading
            await commentsField.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        }
        await this._quiet('approve');
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this._quiet('approve: reload');
    }

    /** Wait for the Approve button, reloading up to `maxReloads` times if stale.
     *  Returns true if it appeared. Stops early if `stopWhen()` resolves true. */
    /**
     * Wait for a header Approve button, reloading between attempts.
     *
     * perAttemptMs was 4000, which is a race on a slow UAT: these detail pages
     * routinely take longer than that to render their header actions after a
     * reload, so the helper reports "not visible" on a page that DOES offer
     * Approve. Measured 2026-09-10 — scenario 1's chain B gave up on
     * PO-NSEFN-26-252 after 5 such attempts (having already approved stages 1
     * and 2 on the same PO); opening that PO by hand minutes later showed it
     * still Pending Approval with Approve right there in the header.
     *
     * 12s per attempt costs nothing when the button is present (waitFor returns
     * as soon as it appears) and only slows the genuinely-absent case, where the
     * caller falls through to reassigning the approver anyway.
     */
    async _waitForApproveButton({ maxReloads = 5, tag = 'Workflow', stopWhen = null,
        selector = L.approveBtn, perAttemptMs = 12000 } = {}) {
        const approveBtn = this.page.locator(`xpath=${selector}`).first();
        for (let attempt = 0; attempt <= maxReloads; attempt++) {
            if (await approveBtn.waitFor({ state: 'visible', timeout: perAttemptMs }).then(() => true).catch(() => false)) {
                return true;
            }
            if (stopWhen && await stopWhen()) return false;
            if (attempt < maxReloads) {
                console.log(`[${tag}] Approve button not visible for ${perAttemptMs / 1000}s — reloading (${attempt + 1}/${maxReloads})...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await this._quiet(`${tag}: approve-button reload`);
            }
        }
        return false;
    }

    /** More → Reassign Workflow Approver → NSEF Support Admin → reason → Submit.
     *  Generic across CXO/award (same v4 header More menu). */
    async reassignWorkflowApprover(reason = 'Reassigned for automated testing', tag = 'Workflow') {
        // IL.intakeMoreBtn is the EXACT "More" actions trigger. L.rfxMoreBtn is a
        // contains(.,'More') match, which on these detail pages also hits the
        // header "More info" button — clicking that opens no menu, so the reassign
        // silently found no options. Exact first, contains only as a fallback.
        // Opening the dialog is retried once: the dialog sometimes renders its
        // shell without the approver picker inside it, which used to end the
        // whole chain. Observed 2026-09-10 on INT-FNSE-26-438 — "Reassign picker
        // never rendered (1 dialog(s) on page)" — where a reload and a second
        // open would very likely have found it, since the SAME step reassigned
        // fine on the previous run.
        const openReassignDialog = async () => {
            await this.waitForCappDetailLoaded(tag);
            let moreBtn = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
            if (!(await moreBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
                moreBtn = this.page.locator(`xpath=${L.rfxMoreBtn}`).first();
            }
            if (!(await moreBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
                console.log(`[${tag}] No More button — cannot reassign.`);
                return false;
            }
            await moreBtn.click();
            await this.page.waitForTimeout(800);

            const opt = this.page.locator(`xpath=${L.reassignApproverOption}`).first();
            if (!(await opt.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
                console.log(`[${tag}] Reassign option not available.`);
                await this.page.keyboard.press('Escape').catch(() => {});
                return false;
            }
            await opt.click();
            // was a fixed 1.5s: the dialog loads its approver list
            await this.page.locator('[role="dialog"]').first()
                .waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
            await this._quiet(`${tag}: reassign dialog`);
            return true;
        };

        const userDropdownSel = this.page.locator(`xpath=${L.reassignUserDropdown}`).first();
        const comboSel = this.page.locator(
            `xpath=//div[@role='dialog']//input[contains(@placeholder,'Select Approver')]`).first();

        let picker = null;
        for (let attempt = 1; attempt <= 2 && picker === null; attempt++) {
            if (!(await openReassignDialog())) return false;
            if (await userDropdownSel.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                picker = userDropdownSel;
            } else if (await comboSel.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
                picker = comboSel;
            } else if (attempt === 1) {
                const dialogs = await this.page.locator('[role="dialog"]').count();
                console.log(`[${tag}] Reassign picker never rendered (${dialogs} dialog(s) on page) `
                    + '— reloading and reopening the dialog (attempt 2/2)...');
                await this.page.keyboard.press('Escape').catch(() => {});
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await this.page.waitForTimeout(2500);
            }
        }

        // The approver picker differs by document type: CXO/Intake/RFX use an
        // aria-haspopup dropdown button with [data-value] options; the Invoice
        // reassign dialog uses a combobox ("New Reassign Approver", placeholder
        // "Select Approver as Replacement") with <li role=option> options. Try the
        // dropdown first, then fall back to the combobox.
        //
        // CONTRACT: this method RETURNS FALSE when the reassign cannot be done —
        // every caller is written that way ("Reassign unavailable — stopping
        // approval loop"). It used to return false for a missing More button and
        // a missing menu option but THROW here if the picker never rendered,
        // which took the whole chain down with an opaque 8s locator timeout deep
        // inside a helper. Observed 2026-09-03 on CXO-5778: More → Reassign
        // Workflow Approver opened NO dialog at all (the failure snapshot
        // contains no dialog node), and the throw aborted a 45-minute chain.
        // Failing soft here lets the caller stop with a message that names the
        // real problem instead.
        if (picker === null) {
            const dialogs = await this.page.locator('[role="dialog"]').count();
            console.log(`[${tag}] Reassign picker never rendered (${dialogs} dialog(s) on page) — cannot reassign.`);
            await this.page.keyboard.press('Escape').catch(() => {});
            return false;
        }
        await picker.click({ force: true });
        await this.page.waitForTimeout(700);
        const adminOpt = this.page.locator(L.reassignAdminOption)
            .or(this.page.locator(`xpath=//li[@role='option'][normalize-space(.)='NSEF Support Admin']`))
            .first();
        if (!(await adminOpt.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false))) {
            console.log(`[${tag}] "NSEF Support Admin" is not an option in the reassign picker — cannot reassign.`);
            await this.page.keyboard.press('Escape').catch(() => {});
            return false;
        }
        await adminOpt.click();
        await this.page.waitForTimeout(400);

        const reasonField = this.page.locator(`xpath=${L.reassignReasonField}`).first();
        if (!(await reasonField.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) {
            console.log(`[${tag}] Reassign dialog has no reason field — cannot reassign.`);
            await this.page.keyboard.press('Escape').catch(() => {});
            return false;
        }
        await reasonField.fill(reason);
        await this.page.locator(`xpath=${L.reassignSubmitBtn}`).first().click();
        console.log(`[${tag}] Workflow approver reassigned to NSEF Support Admin`);
        // was fixed 2.5s + 2s: let the reassign land, then let the reloaded page load
        await reasonField.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        await this._quiet(`${tag}: reassign`);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this._quiet(`${tag}: reassign reload`);
        return true;
    }

    // ── CXO Approval Workflow ─────────────────────────────────────────────────

    async _isCxoReleased(timeout = 3000) {
        return await this.page.locator(`xpath=${L.cxoReleasedStatus}`).first()
            .waitFor({ state: 'visible', timeout: timeout }).then(() => true, () => false);
    }

    async approveAllStages(comments = 'Approved by automation') {
        // Each round: stop when Released. Otherwise find Approve (reloading if
        // stale); if it never shows, reassign approver to NSEF Support Admin and
        // retry. Then approve.
        const maxStages = 10;
        for (let i = 0; i < maxStages; i++) {
            if (await this._isCxoReleased(1500)) {
                console.log(`[CXO] Status Released after ${i} approval(s).`);
                return;
            }

            let visible = await this._waitForApproveButton({
                tag: 'CXO',
                stopWhen: () => this._isCxoReleased(1000),
            });

            if (!visible) {
                if (await this._isCxoReleased(1000)) {
                    console.log(`[CXO] Status Released after ${i} approval(s).`);
                    return;
                }
                console.log('[CXO] Approve button missing — reassigning approver to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'CXO'))) {
                    console.log('[CXO] Reassign unavailable — stopping approval loop.');
                    break;
                }
                visible = await this._waitForApproveButton({ tag: 'CXO', stopWhen: () => this._isCxoReleased(1000) });
                if (!visible) {
                    console.log('[CXO] Still no Approve button after reassign — stopping.');
                    break;
                }
            }

            console.log(`[CXO] Approving stage ${i + 1}...`);
            await this._clickApproveWithComments(comments);

            if (await this._isCxoReleased(3000)) {
                console.log(`[CXO] Status Released after ${i + 1} approval(s).`);
                return;
            }
        }
    }

    async assertCxoStatusReleased() {
        await expect(this.page.locator(`xpath=${L.cxoReleasedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    /** End-to-end: fill every mandatory CXO section, Submit, approve all stages
     *  until Released, then persist the code (savedCxo) for downstream linking.
     *  Mirrors the CXO happy-path test so suites needing a released CXO up front
     *  (e.g. an intake that links a CXO) can set one up in a single call.
     *  Assumes the CXO create page is already open (clickCreateCxo + assert). */
    async createAndReleaseCxo(data) {
        await this.fillAllCxoSections(data);

        // Submit → approve until Released → persist code
        await this.clickSubmit();
        await this.assertCxoSubmittedSuccessfully();
        await this.approveAllStages('Approved by automation');
        await this.assertCxoStatusReleased();
        await this.saveCxoCode();
    }

    /** Create and release a brand-new CXO for THIS test, from wherever the app is
     *  (logged in). Rule (QA, 2026-12-15): a CXO already turned into an Intake or
     *  used for a CXO invoice must never be reused by another test — it may be
     *  fully consumed — so every test that links a CXO makes its own. Writes
     *  savedCxo, so the Intake / Non-PO helpers that read it pick this one up.
     *  @returns {Promise<string>} the new CXO code */
    async createFreshReleasedCxo(data, tag = 'CXO') {
        await this.clickCxoTab();
        await this.assertCxoListingPage();
        await this.clickCreateCxo();
        await this.assertCxoCreatePage();
        await this.createAndReleaseCxo(data);
        const code = this.getSavedCxoCode();
        console.log(`[${tag}] fresh CXO for this test → ${code}`);
        return code;
    }

    /** Fill every mandatory CXO create-form section (title, header, basic info,
     *  particulars, business case, one line item, suggested suppliers) and wait
     *  for the auto-populated BRF. Leaves the form filled and ready to Submit
     *  (→ workflow) or Save (→ Draft). Assumes the create page is already open. */
    async fillAllCxoSections(data) {
        await this.waitForCreatePageLoaded();
        await this.expandAllSections();

        // Title & Summary
        await this.fillCxoTitle(data);
        await this.fillCxoSummary(data);

        // Header Details
        await this.selectCxoCompany();
        await this.selectCxoDepartment(data);
        await this.selectCxoFunction(data);
        await this.selectCxoCurrency(data);
        await this.selectCxoType(data);
        await this.selectCxoTransactionFlowType(data);
        await this.selectCxoExpenseNature(data);

        // Previous FYs Purchase Order (added to the UAT form 2026-10)
        await this.fillPreviousFyPurchaseOrder(data);

        // Basic Information
        await this.fillCxoStartDate(data);
        await this.fillCxoEndDate(data);
        await this.selectCxoTypeOfProcurement(data);
        await this.selectCxoFinancialYear(data);

        // Particulars of Procurement
        await this.selectExistingApplications(data);
        await this.selectBusinessOrCompliance(data);
        await this.fillMinimumCommitmentPeriod(data);
        await this.selectCloudExposure(data);
        await this.selectMeitYVendors(data);
        await this.fillDetailsOtherAgency(data);
        await this.selectSebiOutsourcingCircular(data);
        await this.fillNatureOfDataShared(data);
        await this.selectRpwdCompliance(data);

        // Purchase Business Case
        await this.fillDetailsOfItemsServices(data);
        await this.fillNecessityOfPurchase(data);
        await this.selectEmergencyProcurement(data);
        await this.fillDeliveryTimeline(data);

        // Item Details — one line item
        await this.clickAddRow();
        await this.fillItemName(data);
        await this.fillItemQty(data);
        await this.fillItemSuggestedPrice(data);
        await this.fillItemProjectName(data);
        await this.fillItemVertical(data);
        await this.fillItemGlAccount(data);
        await this.fillItemProfitCenter(data);
        await this.fillItemCostCenter(data);
        await this.fillItemSebiCategorization(data);
        await this.fillItemSubSegment(data);
        await this.fillItemProjectCategory(data);
        await this.fillItemNatureOfExpense(data);

        // Suggested Suppliers
        await this.fillPotentialSuppliers(data);

        await this.selectItemBrf(data);
        await this.assertBrfAutoPopulated(data);
    }

    // ── CXO – Save as Draft / Submit to Pending Approval ──────────────────────

    /** Fill all sections, then Save (NOT Submit) → the CXO is created in Draft
     *  status without entering the approval workflow. Lands on the CXO overview.
     *  Persists the code (savedCxo) for reference. */
    async createCxoDraft(data) {
        await this.fillAllCxoSections(data);

        const saveBtn = this.page.locator(L.cxoSaveDraftBtn).first();
        await saveBtn.waitFor({ state: 'visible', timeout: 120000 });
        await saveBtn.click();
        // Save (no workflow submit) → "…saved successfully" toast → the app
        // navigates to the CXO overview with the status badge showing Draft.
        await this.page.waitForURL(/\/cxos\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.page.waitForTimeout(2000);
        console.log('[CXO] Saved as Draft → overview');
        await this.saveCxoCode();
    }

    /** Fill all sections, then Submit through the Workflow-Summary popup → the CXO
     *  enters the approval workflow at Pending Approval. Lands on the CXO
     *  overview. Persists the code (savedCxo). */
    async createAndSubmitCxo(data) {
        await this.fillAllCxoSections(data);

        await this.clickSubmit();
        await this.assertCxoSubmittedSuccessfully();
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.page.waitForTimeout(2000);
        console.log('[CXO] Submitted → Pending Approval');
        await this.saveCxoCode();
    }

    // ── CXO – Reject (from the pending-approval page) ─────────────────────────
    // Mirrors rejectIntake: the header Reject button opens a reject dialog with a
    // comments textarea; the dialog's Reject stays disabled until a comment is
    // entered. If the Reject button is missing (step assigned to another
    // approver) we reassign to NSEF Support Admin and retry, same as approvals.
    async rejectCxo(reason = 'Rejected by automation') {
        const rejectBtn = this.page.locator(`xpath=${IL.intakeRejectBtn}`).first();

        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt++) {
            await this.page.waitForTimeout(1500);
            if (await rejectBtn.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { ready = true; break; }
            if (attempt < 2) {
                console.log(`[CXO] Reject button not visible — reloading (${attempt + 1}/2)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }
            if (attempt === 2) {
                console.log('[CXO] Reassigning approver to NSEF Support Admin so Reject is available...');
                await this.reassignWorkflowApprover('Reassigned for automated testing', 'CXO');
                continue;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        await rejectBtn.waitFor({ state: 'visible', timeout: 120000 });
        await rejectBtn.click();

        const comments = this.page.locator(IL.intakeApproveComments).first();
        await comments.waitFor({ state: 'visible', timeout: 120000 });
        await comments.fill(reason);

        const confirm = this.page.locator(`xpath=${IL.intakeRejectConfirm}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log('[CXO] Reject submitted');
        await this.page.waitForTimeout(2000);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    // ── CXO – Status assertions ───────────────────────────────────────────────

    async assertCxoStatusDraft() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusDraft}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    async assertCxoStatusRejected() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusRejected}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    async assertCxoStatusPendingApproval() {
        await expect(this.page.locator(`xpath=${IL.cxoStatusPendingApproval}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── CXO – Mark Processed (More dropdown, Released CXOs) ────────────────────
    // On a Released CXO the More menu exposes "Process" (the CXO wording for Mark
    // Processed). It opens a "Process CXO" dialog with a mandatory reason; on
    // Submit the CXO status becomes Processed. The dialog's reason field + Submit
    // are the same shape as intake's, so those locators are reused.

    async markCxoProcessed(reason = 'Marked processed by automation') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.cxoProcessOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const reasonField = this.page.locator(`xpath=${IL.intakeMarkProcessedReason}`).first();
        await reasonField.waitFor({ state: 'visible', timeout: 120000 });
        await reasonField.fill(reason);
        await this.page.waitForTimeout(400);
        await this.page.locator(`xpath=${IL.intakeMarkProcessedSubmit}`).first().click();
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
        console.log('[CXO] Mark Processed submitted');
    }

    async assertCxoStatusProcessed() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusProcessed}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── CXO – Cancel (More dropdown, Released CXOs) ────────────────────────────
    // On a Released CXO the More menu exposes "Cancel". It opens a "Cancel CXO"
    // dialog with a mandatory reason; on Submit the status becomes Cancelled. The
    // reason field + Submit share the same shape as the Process dialog.

    async cancelCxo(reason = 'Cancelled by automation') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.cxoCancelOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const reasonField = this.page.locator(`xpath=${IL.intakeMarkProcessedReason}`).first();
        await reasonField.waitFor({ state: 'visible', timeout: 120000 });
        await reasonField.fill(reason);
        await this.page.waitForTimeout(400);
        await this.page.locator(`xpath=${IL.intakeMarkProcessedSubmit}`).first().click();
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
        console.log('[CXO] Cancel submitted');
    }

    async assertCxoStatusCancelled() {
        await expect(this.page.locator(`xpath=${IL.cxoStatusCancelled}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── CXO – Regenerate / Download Document (More dropdown) ──────────────────
    // The CXO detail page shares the generic v4 header More menu (same as intake),
    // so Regenerate/Download Document reuse the generic menu-item locators. The
    // regenerate toast wording is matched leniently (…regenerated successfully).

    async regenerateCxoDocument() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const option = this.page.locator(`xpath=${IL.intakeRegenerateDocOption}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();
        await expect(this.page.getByText(/regenerated successfully/i).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[CXO] Document regenerated');
        await this.page.waitForTimeout(1000);
    }

    /** More → Download Document → capture the downloaded PDF and return its text.
     *  Same mechanism as the intake download (presigned S3 URL → PDF → pdf-parse). */
    async downloadCxoDocumentText() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const option = this.page.locator(`xpath=${IL.intakeDownloadDocOption}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });

        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout: 120000 }),
            option.click(),
        ]);
        const filePath = await download.path();
        const suggested = download.suggestedFilename();
        console.log(`[CXO] Downloaded document: ${suggested}`);

        const buf = fs.readFileSync(filePath);
        const parser = new PDFParse({ data: buf });
        const res = await parser.getText();
        return { text: res.text || '', filename: suggested };
    }

    /** Download the CXO PDF and verify (a) the Status line shows the expected
     *  status (case-insensitive, separator-insensitive) and (b) every value in
     *  `expectedFields` appears. Mirrors assertIntakeDocumentStatusAndFields. */
    async assertCxoDocumentStatusAndFields(expectedStatus, expectedFields = []) {
        const { text, filename } = await this.downloadCxoDocumentText();

        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        const idx = lines.findIndex(l => l === 'Status');
        const docStatus = idx >= 0 ? lines[idx + 1] : '(no Status label found)';
        console.log(`[CXO] PDF "${filename}" → Status: "${docStatus}"`);

        const norm = s => (s || '').toUpperCase().replace(/[\s_-]+/g, ' ').trim();
        expect(norm(docStatus), `PDF status should be "${expectedStatus}"`)
            .toBe(norm(expectedStatus));

        for (const value of expectedFields) {
            expect(text, `PDF should display field value "${value}"`).toContain(value);
        }
        return { text, docStatus };
    }

    // ── CXO – Clone (More dropdown, any CXO) ──────────────────────────────────

    /** More → Clone → the pre-filled clone form (/cxos/{id}/clone) → Submit
     *  through the Workflow-Summary popup. This template's clone comes fully
     *  populated (title, dates, sections, one line item) and valid, so it
     *  submits as-is; the new clone lands on its own overview at Pending
     *  Approval. Reuses clickSubmit() (which handles the Workflow-Summary popup,
     *  same as CXO create). The caller then approves to Released. */
    async cloneCxo() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first(); // generic header More
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);

        const cloneOpt = this.page.locator(`xpath=${IL.intakeCloneOption}`).first();
        await cloneOpt.waitFor({ state: 'visible', timeout: 120000 });
        await cloneOpt.click();

        await this.page.waitForURL(/\/cxos\/[^\/]+\/clone/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);

        // Pre-filled and valid → submit as-is (handles the Workflow-Summary popup).
        await this.clickSubmit();
        await expect(this.page).toHaveURL(/\/cxos\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForTimeout(1000);
        console.log('[CXO] Clone submitted → new CXO on overview');
    }

    // ── CXO – Amend (More dropdown, Released CXOs) ────────────────────────────

    /** More → Amend (Released CXO) → editable pre-filled form (/cxos/{id}/amend)
     *  → make a real edit (append " Amended" to the title) → Submit → fill the
     *  mandatory "Reason for amend" in the Workflow-Summary popup → popup Submit.
     *  The CXO returns to its overview at Pending Approval; the caller approves
     *  to Released. Same CXO id (amend edits in place, unlike Clone). */
    async amendCxo(data, { onFormOpen = null } = {}) {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first(); // generic header More
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);

        const amendOpt = this.page.locator(`xpath=${IL.intakeAmendOption}`).first();
        await amendOpt.waitFor({ state: 'visible', timeout: 120000 });
        await amendOpt.click();

        await this.page.waitForURL(/\/cxos\/[^\/]+\/amend/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        if (onFormOpen) await onFormOpen();

        // Make a real edit so the amend is meaningful — append to the title.
        const current = await this.getTitleValue();
        const newTitle = `${current} Amended`;
        await this.typeTitle(newTitle);
        await this.page.waitForTimeout(500);
        this.lastAmendTitle = newTitle; // exposed so callers can assert it in Audit Logs

        // Submit → Workflow-Summary popup with a mandatory "Reason for amend".
        await this.page.locator(L.submitBtn).first().click();
        await this.page.waitForTimeout(2000);

        const reason = this.page.locator(`xpath=${IL.cxoAmendReasonField}`).first();
        await reason.waitFor({ state: 'visible', timeout: 120000 });
        await reason.fill('Amended by automation');
        await this.page.waitForTimeout(500);

        const popupSubmit = this.page.locator(`xpath=${IL.cxoAmendPopupSubmit}`).first();
        await expect(popupSubmit).toBeEnabled({ timeout: 120000 });
        await popupSubmit.click();
        await expect(this.page).toHaveURL(/\/cxos\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForTimeout(1000);
        console.log('[CXO] Amend submitted → overview (Pending Approval)');
        return newTitle;
    }

    // ── CXO – Audit Logs (More dropdown) ──────────────────────────────────────

    /** More → Audit Logs → wait for the dialog and return its text content.
     *  The dialog lists field-level change history (or "No audit logs available"
     *  when nothing is recorded). */
    async openCxoAuditLogs() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first(); // generic header More
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);

        const opt = this.page.locator(`xpath=${IL.intakeAuditLogsOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const dialog = this.page.locator(`xpath=${IL.auditLogsDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1200);
        const text = (await dialog.innerText()) ?? '';
        console.log(`[CXO] Audit Logs opened — content:\n${text.slice(0, 600)}`);
        return text;
    }

    /** Assert the Audit Logs record the amend: the dialog is NOT empty and shows
     *  each expected string (e.g. the changed title). Opens the dialog itself. */
    async assertCxoAuditLogContains(texts = []) {
        const body = await this.openCxoAuditLogs();
        expect(body, 'Audit Logs should not be empty after an amend')
            .not.toContain(IL.auditLogsEmptyMsg);
        for (const t of texts) {
            expect(body, `Audit Logs should record the amend change "${t}"`).toContain(t);
        }
        // Close the dialog.
        const dialog = this.page.locator(`xpath=${IL.auditLogsDialog}`).first();
        const close = dialog.getByRole('button', { name: /Close/i }).first();
        if (await close.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await close.click();
        else await this.page.keyboard.press('Escape');
    }

    // ── Intake Tab Navigation ─────────────────────────────────────────────────

    async clickIntakeTab() {
        const tab = this.page.locator(`xpath=//button[@data-slot="tabs-trigger"][contains(normalize-space(.),"Intake")]`);
        await tab.waitFor({ state: 'visible', timeout: 120000 });
        await tab.click();
        await this.page.waitForSelector('[href="/intakes/create"]', { timeout: 120000 });
    }

    async clickCreateIntake() {
        await this.page.locator('[href="/intakes/create"]').click();
        await this.page.waitForURL(/\/intakes\/create/, { timeout: 120000 });
    }

    async assertIntakeCreatePage() {
        await expect(this.page).toHaveURL(/\/intakes\/create/, { timeout: 120000 });
    }

    // ── Intake Template + Setup ───────────────────────────────────────────────

    async selectIntakeTemplate() {
        const trigger = this.page.locator(`xpath=(//button[@role='combobox'])[1]`).first();
        await trigger.click();
        await this.page.waitForTimeout(500);
        const preferred = this.page.getByRole('option', { name: 'NSE - Intake + CXO', exact: true });
        if (await preferred.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await preferred.click();
        } else {
            await this.page.getByRole('option').first().click();
        }
        await this.page.waitForTimeout(800);
    }

    async closeAskAieraIfVisible() {
        const btn = this.page.locator(`xpath=(//div[contains(@class,'flex gap')]/button)[5]`).first();
        await btn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        if (!(await btn.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false))) return;
        await btn.click();
        await this.page.waitForTimeout(500);
    }

    async expandIntakeSections() {
        // Single click on button[1] expands all sections globally
        const btn = this.page.locator(`xpath=(//div[contains(@class,'flex gap')]/button)[1]`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        await this.page.waitForTimeout(800);
    }

    // ── Intake Header Details ─────────────────────────────────────────────────

    async fillIntakeTitle(data) {
        await this.page.locator(IL.intakeTitle).fill(data.intake.title);
    }

    async fillIntakeSummary(data) {
        await this.page.locator(IL.intakeSummary).fill(data.intake.summary);
    }

    async selectIntakeEntityTest2() {
        const el = this.page.locator(IL.intakeEntityTest2).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.click();
        const opt = this.page.locator(IL.intakeEntityTest2Opt).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
    }

    async selectIntakeCompany1() {
        const el = this.page.locator(IL.intakeCompany1).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        let selected = false;
        while (!selected) {
            await this._openDropdown(el, { hasSearch: false });
            const opt = this.page.locator(IL.intakeCompanyOpt).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            const optText = (await opt.textContent() ?? '').trim();
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText(optText, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeCompany2() {
        const el = this.page.locator(IL.intakeCompany2).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        let selected = false;
        while (!selected) {
            await this._openDropdown(el, { hasSearch: false });
            const opt = this.page.locator(IL.intakeCompanyOpt).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            const optText = (await opt.textContent() ?? '').trim();
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText(optText, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeDepartment(data) {
        const trigger = this.page.locator(IL.intakeDepartment).first();
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: true });
            const searchBox = this.page.locator(IL.intakeDepartmentSearch).last();
            await searchBox.waitFor({ state: 'visible', timeout: 120000 });
            await searchBox.fill(data.intake.department);
            await this.page.waitForTimeout(400);
            const opt = this.page.locator(IL.intakeDepartmentOpt).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.department, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeExpenseNatureApproval(data) {
        const trigger = this.page.locator(IL.intakeExpenseNatureApproval).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: false });
            const opt = this.page.locator(`[role="option"] [title="${data.intake.expenseNatureApproval}"]`).first();
            if (await opt.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await opt.click();
            } else {
                const fallback = this.page.locator(IL.intakeExpenseNatureApprovalOpt).first();
                if (await fallback.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                    await fallback.click({ timeout: 120000 });
                } else {
                    await this.page.keyboard.press('Escape');
                    await this.page.waitForTimeout(300);
                    continue;
                }
            }
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.expenseNatureApproval, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    // Currency is no longer selectable — the app pre-fills it and renders the
    // combobox disabled, so the old open-dropdown-and-pick loop could never
    // succeed (and, being unbounded, spun until the test timed out). Assert the
    // pre-filled value instead.
    async selectIntakeCurrency(data) {
        const trigger = this.page.locator(IL.intakeCurrency).first();
        await expect(trigger).toBeDisabled();
        await expect(trigger).toContainText(data.intake.currency, { timeout: 120000 });
    }

    async selectIntakeFunction(data) {
        const trigger = this.page.locator(IL.intakeFunction).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: true });
            const searchBox = this.page.locator('[placeholder="Search..."]').last();
            await searchBox.waitFor({ state: 'visible', timeout: 120000 });
            await searchBox.fill(data.intake.function);
            const opt = this.page.locator(`[role="option"] [title="${data.intake.function}"]`).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.function, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeVertical(data) {
        const trigger = this.page.locator(IL.intakeVertical).first();
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: true });
            const searchBox = this.page.locator('[placeholder="Search..."]').last();
            await searchBox.waitFor({ state: 'visible', timeout: 120000 });
            await searchBox.fill(data.intake.vertical);
            const opt = this.page.locator(`[role="option"] [title="${data.intake.vertical}"]`).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.vertical, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeNatureOfExpense(data) {
        const trigger = this.page.locator(IL.intakeNatureOfExpense).first();
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: false });
            const opt = this.page.locator(`[role="option"] [title="${data.intake.natureOfExpense}"]`).first();
            if (await opt.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await opt.click();
            } else {
                const fallback = this.page.locator(IL.intakeNatureOfExpenseOpt).first();
                if (await fallback.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                    await fallback.click({ timeout: 120000 });
                } else {
                    await this.page.keyboard.press('Escape');
                    await this.page.waitForTimeout(300);
                    continue;
                }
            }
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.natureOfExpense, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    // ── Intake – Header fields: Project Name, GL Account, Profit/Cost Center, SEBI, Sub Seg, Project Cat ──

    async selectIntakeProjectName() {
        const el = this.page.locator(IL.intakeProjectName).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        let selected = false;
        while (!selected) {
            await this._openDropdown(el, { hasSearch: true });
            const searchBox = this.page.locator('[placeholder="Search..."]').last();
            await searchBox.waitFor({ state: 'visible', timeout: 120000 });
            await searchBox.fill('NA');
            await this.page.waitForTimeout(500);
            let opt = this.page.locator(`[role="option"] [title="NA"]`).first();
            if (!(await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) {
                opt = this.page.locator(`[role="option"][title="NA"]`).first();
            }
            if (!(await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) {
                await this.page.keyboard.press('Escape');
                await this.page.waitForTimeout(300);
                continue;
            }
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText('NA', { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    // Clicks a trigger until the dropdown opens (search box or options become visible)
    async _openDropdown(trigger, { hasSearch = true } = {}) {
        for (let i = 0; i < 5; i++) {
            await trigger.click();
            const indicator = hasSearch
                ? this.page.locator('[placeholder="Search..."]').last()
                : this.page.locator('[role="option"]').first();
            if (await indicator.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) return;
            await this.page.waitForTimeout(300);
        }
    }

    async _selectNADropdown(el) {
        let selected = false;
        while (!selected) {
            await this._openDropdown(el, { hasSearch: true });
            const searchBox = this.page.locator('[placeholder="Search..."]').last();
            await searchBox.waitFor({ state: 'visible', timeout: 120000 });
            await searchBox.fill('NA');
            await this.page.waitForTimeout(500);
            let opt = this.page.locator(`[role="option"] [title="NA"]`).first();
            if (!(await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) {
                opt = this.page.locator(`[role="option"][title="NA"]`).first();
            }
            if (!(await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) {
                await this.page.keyboard.press('Escape');
                await this.page.waitForTimeout(300);
                continue;
            }
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText('NA', { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeGLAccount() {
        const el = this.page.locator(IL.intakeGLAccount).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
    }

    async selectIntakeProfitCenter() {
        const el = this.page.locator(IL.intakeProfitCenter).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
    }

    async selectIntakeCostCenter() {
        const el = this.page.locator(IL.intakeCostCentre).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
        
    }

    async selectIntakeSEBICategorization() {
        const el = this.page.locator(IL.intakeSEBIcategorization).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
    }

    async selectIntakeSubSegment() {
        const el = this.page.locator(IL.intakeSubSegment).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
    }

    async selectIntakeProjectCategory() {
        const el = this.page.locator(IL.intakeProjectCategory).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await this._selectNADropdown(el);
        await this.page.waitForTimeout(1000); // wait for BRF No. to auto-populate after project category
    }

    async selectIntakeCXOType(data) {
        const trigger = this.page.locator(IL.intakeCXOtype).first();
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: false });
            const opt = this.page.locator(`[role="option"] [title="${data.intake.cxoType}"]`).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(data.intake.cxoType, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    /** Intake create form: the CXO Transaction options that match `code`
     *  (searching for it), without selecting anything. */
    async getIntakeCxoOptions(code) {
        const trigger = this.page.locator(IL.intakeCXOtransaction).first();
        // The create form opens with every section collapsed (and Aiera open).
        if (!await trigger.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            await this.closeAskAieraIfVisible().catch(() => {});
            await this.expandIntakeSections();
        }
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await this._openDropdown(trigger, { hasSearch: true });
        await this.page.locator(IL.intakeCXOtransactionSearch).last().fill(code);
        await this.page.waitForTimeout(3000);
        const opts = (await this.page.locator('xpath=//div[@role="option"]').allInnerTexts())
            .map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
        await this.page.keyboard.press('Escape');
        console.log(`[Intake] CXO options for "${code}" → ${JSON.stringify(opts)}`);
        return opts;
    }

    /** Intake create form: searching the CXO field for {code} must END on "No option
     *  found". The text is awaited, and re-read after a pause, so a list that is
     *  merely slow to load cannot pass as "not offered". */
    async assertIntakeCxoNotOffered(code) {
        const trigger = this.page.locator(IL.intakeCXOtransaction).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await this._openDropdown(trigger, { hasSearch: true });
        await this.page.locator(IL.intakeCXOtransactionSearch).last().fill(code);
        const none = this.page.getByText('No option found', { exact: false }).first();
        const offered = this.page.getByRole('option').filter({ hasText: code });
        await expect(none.or(offered.first()).first(), `the CXO search for ${code} never settled`).toBeVisible({ timeout: 120000 });
        await this.page.waitForTimeout(5000);
        expect(await offered.count(), `${code} is still offered to a new Intake`).toBe(0);
        await expect(none, `no "No option found" for ${code}`).toBeVisible({ timeout: 120000 });
        console.log(`[Intake] CXO search for "${code}" → "No option found"`);
    }

    /** Released Intake › More › Cancel → reason → Submit (same dialog as CXO). */
    async cancelIntake(reason = 'Cancelled by automation') {
        await this.cancelCxo(reason);
    }

    async selectIntakeCXOTransaction(data) {
        // Read the CXO code fresh from disk — the imported `data` object is stale
        // when the CXO create test rewrote the JSON earlier in this same run.
        const cxoCode = this.getSavedCxoCode();
        const trigger = this.page.locator(IL.intakeCXOtransaction).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: true });
            const searchBox = this.page.locator(IL.intakeCXOtransactionSearch).last();
            await searchBox.fill(cxoCode);
            await this.page.waitForTimeout(800);
            const opt = this.page.locator(`xpath=(//div[@role='option'])[1]`).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(cxoCode, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
    }

    /** BRF No. no longer auto-populates from the linked CXO (UAT 2026-10): it is a
     *  mandatory "Select budget item" combobox, and an empty one blocks Submit with
     *  "1 error!" on Header Details — the Process Request dialog never opens. Keep a
     *  value UAT filled in itself; otherwise pick the CXO's budget item. */
    async assertIntakeBRFAutoPopulated(data) {
        const brfValue = data?.expectedBrfValue ?? 'Dont Touch';
        const brfEl = this.page.locator(IL.intakeBRFNo).first();
        if (!(await brfEl.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await brfEl.scrollIntoViewIfNeeded().catch(() => {});
        const text = (await brfEl.textContent().catch(() => '') ?? '').trim();
        if (text && !text.includes('Select budget item')) {
            console.log(`BRF No. value: "${text}"`);
            return;
        }
        await brfEl.click();
        await this.page.getByRole('option', { name: brfValue, exact: true }).first().click();
        await expect(brfEl, `BRF No. did not take "${brfValue}"`).toContainText(brfValue, { timeout: 120000 });
        console.log(`BRF No. was empty — selected "${brfValue}"`);
    }

    // ── Intake – Generic first-option helper ─────────────────────────────────

    async _selectFirstOptionByLabel(labelFragment) {
        const trigger = this.page.locator(
            `xpath=(//*[contains(normalize-space(.),'${labelFragment}')]/following::*[@role='combobox'])[1]`
        ).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await trigger.scrollIntoViewIfNeeded();
        for (let attempt = 0; attempt < 3; attempt++) {
            await trigger.click();
            const opt = this.page.locator(`xpath=(//div[@role='option'])[1]`).first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            await this.page.waitForTimeout(200);
            const optText = (await opt.textContent() ?? '').trim();
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(optText, { timeout: 120000 }); return; } catch { await this.page.waitForTimeout(300); }
        }
    }

    // ── Intake – Basic Information ────────────────────────────────────────────

    async fillIntakeContractStartDate(data) {
        const trigger = this.page.locator(IL.intakeContractStartDate).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) return;
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(serverToday());   // = CXO start: test execution date
        // _pickDate already presses Escape — no second Escape here (would close the form)
        await this.page.waitForTimeout(400);
    }

    async fillIntakeContractEndDate(data) {
        const trigger = this.page.locator(IL.intakeContractEndDate).first();
        if (!(await trigger.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) return;
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(data.cxo.endDate);
        // _pickDate already presses Escape — no second Escape here (would close the form)
        await this.page.waitForTimeout(400);
    }

    async selectIntakePurchaseRelatedServices() {
        await this._selectFirstOptionByLabel('Purchase Related Services');
    }

    async selectIntakeSingleVendorProcurement() {
        await this._selectFirstOptionByLabel('Single Vendor Procurement');
    }

    async selectIntakeTypeOfProcurement(data) {
        const el = this.page.locator(IL.intakeTypeOfProcurement).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        for (let attempt = 0; attempt < 3; attempt++) {
            await el.click();
            const opt = this.page.locator(`[title="${data.cxo.typeOfProcurement}"]`).first();
            if (await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                await opt.click();
            } else {
                await this.page.locator(IL.intakeTypeOfProcurementOpt).first().click();
            }
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText(data.cxo.typeOfProcurement, { timeout: 120000 }); return; } catch { await this.page.waitForTimeout(300); }
        }
    }

    async selectIntakeFinancialYear(data) {
        const el = this.page.locator(IL.intakeFinancialYear).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        for (let attempt = 0; attempt < 3; attempt++) {
            await el.click();
            const opt = this.page.locator(`[title="${data.cxo.financialYear}"]`).first();
            if (await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                await opt.click();
            } else {
                await this.page.locator(IL.intakeFinancialYearOpt).first().click();
            }
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(el).toContainText(data.cxo.financialYear, { timeout: 120000 }); return; } catch { await this.page.waitForTimeout(300); }
        }
    }

    // ── Intake – Particulars of Procurement ──────────────────────────────────

    async selectIntakeCXOAppInfra() {
        await this._selectFirstOptionByLabel('existing applications');
    }

    async selectIntakeCXOBizReq() {
        await this._selectFirstOptionByLabel('business requirement or compliance');
    }

    async selectIntakeCXOMinCommit() {
        await this._selectFirstOptionByLabel('minimum commitment');
    }

    async selectIntakeCXOMeitY() {
        await this._selectFirstOptionByLabel('MeitY');
    }

    async selectIntakeCXONSEDataTransfer() {
        await this._selectFirstOptionByLabel('transfer or sharing of NSE data');
    }

    async selectIntakeCXORPwD() {
        await this._selectFirstOptionByLabel('Rights of Persons with Disabilities');
    }

    // ── Intake – Business Objective rich text ─────────────────────────────────

    async fillIntakeBusinessObjectiveRichText(data) {
        const el = this.page.locator(IL.intakeBusinessObjectiveRichText).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await el.click();
        await this.page.waitForTimeout(300);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('Control+a');
        await this.page.keyboard.type(data.intake.businessObjective);
    }

    // ── Intake – Purchase Business Case ───────────────────────────────────────

    async fillIntakeBusinessObjectivePurchase(data) {
        const el = this.page.locator(IL.intakeBusinessObjectivePurchase).first();
        if (!(await el.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false))) return;
        await el.scrollIntoViewIfNeeded();
        await el.click({ force: true });
        await el.clear();
        await el.fill(data.intake.businessObjective);
    }

    // Reuse CXO purchase business case methods — same form fields
    // fillDetailsOfItemsServices(), fillNecessityOfPurchase(), selectEmergencyProcurement(), fillDeliveryTimeline()

    // ── Intake – Line Item Grid ───────────────────────────────────────────────

    async addIntakeLineRow() {
        await this.page.locator(IL.intakeAddLineRow).click();
        await this.page.waitForTimeout(600);
    }

    /**
     * The intake line-item grid, grouped into ROWS by vertical position.
     *
     * Every intake cell locator in allLocators is an ABSOLUTE page-scoped index
     * — intakeItemName is "(…)[1]", Qty "[2]", Delivery Address "[4]" — which has
     * two fatal problems for a multi-row intake:
     *   · they all address row 1, so a second fill just overwrites the first;
     *   · the indices SHIFT. Measured 2026-09-23 with two rows on screen, row 1
     *     actually occupied [4]…[17] and the old "[4]" pointed at the UOM column
     *     (clicking it offered ["EA","NOS","LTR"…], unit codes, not addresses).
     *     Selecting an item collapses the Description cell and shifts the row again.
     * An earlier attempt at fixed row-2 offsets (intakeItemName1 … nth=16-21) is
     * commented out in allLocators — guessing offsets did not survive.
     *
     * Grouping by bounding-box top gives the row structure directly and survives
     * both shifts: cells on the same y are one row, ordered left to right.
     */
    async readIntakeGridRows() {
        const cells = await this.page.evaluate(() => {
            const sel = 'div.w-full.h-full.flex.items-center';
            return [...document.querySelectorAll(sel)].map((c, i) => {
                const r = c.getBoundingClientRect();
                return { i: i + 1, top: Math.round(r.top), left: Math.round(r.left),
                         text: (c.innerText || '').replace(/\s+/g, ' ').trim() };
            });
        });
        // A line-item row is any y shared by several cells; the toolbar and header
        // sit alone or in pairs, so require at least 5 to count as a data row.
        const byTop = new Map();
        for (const c of cells) {
            if (!byTop.has(c.top)) byTop.set(c.top, []);
            byTop.get(c.top).push(c);
        }
        const rows = [...byTop.entries()]
            .filter(([, cs]) => cs.length >= 5)
            .sort((a, b) => a[0] - b[0])
            .map(([top, cs]) => ({ top, cells: cs.sort((a, b) => a.left - b.left) }));
        console.log(`[Intake] grid: ${rows.length} line-item row(s)`);
        rows.forEach((r, n) => console.log(`[Intake]   row ${n + 1}: `
            + r.cells.map(c => `x${c.left}[${c.i}]${c.text ? '=' + c.text.slice(0, 18) : ''}`).join(' ')));
        return rows;
    }

    /** Click one cell of the line-item grid, addressed by 1-based row and column.
     *  Re-reads the grid each call so a shift between steps cannot misdirect it. */
    async clickIntakeCell(row, col, tag = 'Intake') {
        const rows = await this.readIntakeGridRows();
        const r = rows[row - 1];
        if (!r) throw new Error(`[${tag}] line-item row ${row} does not exist (grid has ${rows.length})`);
        const c = r.cells[col - 1];
        if (!c) throw new Error(`[${tag}] row ${row} has no column ${col} `
            + `(row holds ${r.cells.length} cells: ${JSON.stringify(r.cells.map(x => x.text))})`);
        const sel = 'div.w-full.h-full.flex.items-center';
        await this.page.locator(sel).nth(c.i - 1).scrollIntoViewIfNeeded().catch(() => {});
        await this.page.locator(sel).nth(c.i - 1).click({ timeout: 120000 });
        await this.page.waitForTimeout(800);
        return c;
    }

    /** Intake line-item column positions as OFFSETS from the row's leftmost cell,
     *  derived from the absolute run (330/381/581/781/981/1181/1381/1581).
     *
     *  Offsets FROM THE ITEM CELL, not absolutes and not from "#".
     *
     *  The grid scrolls HORIZONTALLY as later columns are filled, and the "#"
     *  column is PINNED — it stays at x330 while everything else slides. So:
     *    · absolute x is meaningless once scrolled (item measured x381, then x-399);
     *    · "leftmost cell" flips from "#" to Item when it scrolls, shifting every
     *      offset by 51 and silently mis-targeting by one column.
     *  The scrollable columns keep a constant 200px pitch relative to each other,
     *  so the Item cell is the one stable anchor. Verified in both states:
     *    unscrolled  item 381  qty 781  delivery 1181  billing 1381
     *    scrolled    item -399 qty   1  delivery  401  billing  601
     *
     *  Column ORDER is not usable either: before a row carries an item the "#" cell
     *  reports a left that sorts it into the middle of the row. */
    static INTAKE_COL = {
        item: 0, desc: 200, qty: 400, uom: 600,
        deliveryAddress: 800, billingAddress: 1000, price: 1200, total: 1400,
    };

    /** Click a line-item cell by ROW and COLUMN X. Re-reads the grid first, so a
     *  layout that shifted between steps cannot misdirect the click. */
    async clickIntakeCellByX(row, x, tag = 'Intake') {
        const rows = await this.readIntakeGridRows();
        const r = rows[row - 1];
        if (!r) throw new Error(`[${tag}] line-item row ${row} does not exist (grid has ${rows.length})`);
        // Anchor on the ITEM cell — the leftmost cell that is not the pinned "#".
        const scrollable = r.cells.filter(c => c.text.trim() !== String(row));
        const base = Math.min(...(scrollable.length ? scrollable : r.cells).map(c => c.left));
        const want = base + x;
        let best = null;
        for (const c of r.cells) {
            const d = Math.abs(c.left - want);
            if (best === null || d < best.d) best = { c, d };
        }
        if (!best || best.d > 40) {
            throw new Error(`[${tag}] no cell at offset +${x} (x=${want}, row base ${base}) on row `
                + `${row}. Row holds: ${JSON.stringify(r.cells.map(c => `x${c.left}:${c.text.slice(0, 20)}`))}`);
        }
        const sel = 'div.w-full.h-full.flex.items-center';
        await this.page.locator(sel).nth(best.c.i - 1).scrollIntoViewIfNeeded().catch(() => {});
        await this.page.locator(sel).nth(best.c.i - 1).click({ timeout: 120000 });
        await this.page.waitForTimeout(900);
        return best.c;
    }

    /**
     * Choose WHICH intake line items the next Process action applies to —
     * scenario 83 converts line 1 to one RFX and line 2 to another.
     *
     * Mapped live 2026-09-23 on a released two-line intake: the overview carries
     * one checkbox per line plus a select-all at index 0, and ALL of them start
     * CHECKED. So converting a single line means UNCHECKING the others, not
     * checking the one wanted — starting from "nothing selected" would be wrong.
     *
     * `wanted` is 1-based line numbers. Each toggle is verified, and the select-all
     * box is never touched directly: clicking it cascades to every row.
     */
    async selectIntakeLineItems(wanted, tag = 'Intake') {
        const box = (i) => this.page.locator('input[type=checkbox], [role=checkbox]').nth(i);
        const count = await this.page.locator('input[type=checkbox], [role=checkbox]').count();
        const lines = count - 1;                        // index 0 is select-all
        if (lines < 1) throw new Error(`[${tag}] no line-item checkboxes on the intake (found ${count})`);

        const state = async (i) => await this.page.locator('input[type=checkbox], [role=checkbox]')
            .nth(i).evaluate(el => el.checked ?? el.getAttribute('aria-checked') === 'true');

        for (let line = 1; line <= lines; line++) {
            const want = wanted.includes(line);
            if (await state(line) === want) continue;
            await box(line).click({ force: true });
            await this.page.waitForTimeout(700);
            const got = await state(line);
            if (got !== want) {
                throw new Error(`[${tag}] could not set line ${line} to ${want ? 'selected' : 'cleared'} `
                    + `— it reads ${got}`);
            }
        }
        const final = [];
        for (let line = 1; line <= lines; line++) if (await state(line)) final.push(line);
        console.log(`[${tag}] line items selected: ${JSON.stringify(final)} of ${lines}`);
        if (JSON.stringify(final) !== JSON.stringify(wanted)) {
            throw new Error(`[${tag}] wanted lines ${JSON.stringify(wanted)} but ${JSON.stringify(final)} `
                + 'are selected');
        }
        return final;
    }

    /** The row's Item Name cell: leftmost cell that is not the row-number cell.
     *  Works on an empty row, where the measured column x's do not yet apply. */
    async clickIntakeItemCell(row, tag = 'Intake') {
        const rows = await this.readIntakeGridRows();
        const r = rows[row - 1];
        if (!r) throw new Error(`[${tag}] line-item row ${row} does not exist (grid has ${rows.length})`);
        const candidates = r.cells.filter(c => c.text.trim() !== String(row));
        const cell = candidates[0] ?? r.cells[0];
        const sel = 'div.w-full.h-full.flex.items-center';
        await this.page.locator(sel).nth(cell.i - 1).scrollIntoViewIfNeeded().catch(() => {});
        await this.page.locator(sel).nth(cell.i - 1).click({ timeout: 120000 });
        await this.page.waitForTimeout(900);
        console.log(`[${tag}] row ${row} item cell = [${cell.i}] at x${cell.left}`);
        return cell;
    }

    /**
     * Fill ANY intake line-item row — scenario 83 needs a second row that differs
     * from the first ONLY by delivery address.
     *
     * `addressIndex` is 0-based into the Delivery Address dropdown, so row 1 can
     * take option 0 and row 2 option 1. fillIntakeLineItem always takes option 0,
     * which is why it cannot express this scenario on its own.
     */
    async fillIntakeLineItemRow(data, { row = 1, qty = null, addressIndex = 0, billingIndex = 0, addressName = null, billingName = null, tag = 'Intake' } = {}) {
        const C = NSEFoundationActions.INTAKE_COL;
        const lineQty = String(qty ?? data.intake.itemQty);

        // The ITEM cell is resolved STRUCTURALLY, not by x. The measured column
        // positions only hold once a row carries an item: on an EMPTY row the cells
        // lay out differently, so an x-match against 381 misses and the Product Name
        // box never opens — the fill then times out 20s later pointing at nothing.
        // On any row the item cell is the leftmost one that is not the "#" cell.
        await this.clickIntakeItemCell(row, tag);
        await this.page.locator('[placeholder="Product Name"]').fill(data.intake.itemName);
        await this.page.waitForTimeout(1200);
        const nameOpt = this.page
            .locator(`[role="option"] [title="${data.intake.itemNameOption}"]`).first();
        if (await nameOpt.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) await nameOpt.click();
        else await this.page.getByRole('option').first().click();
        await this.page.waitForTimeout(1500);

        await this.clickIntakeCellByX(row, C.qty, tag);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(lineQty);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(800);

        await this.clickIntakeCellByX(row, C.deliveryAddress, tag);
        await this.page.waitForTimeout(1500);
        const addrOpts = this.page.locator('[role="option"]');
        const addrCount = await addrOpts.count();
        if (addressName) addressIndex = await this._optionIndexByName(addrOpts, addressName, `${tag}] delivery`);
        if (addrCount <= addressIndex) {
            throw new Error(`[${tag}] delivery address option ${addressIndex} was asked for but only `
                + `${addrCount} are offered: ${JSON.stringify(await addrOpts.allInnerTexts())}`);
        }
        const chosenAddress = (await addrOpts.nth(addressIndex).innerText()).replace(/\s+/g, ' ').trim();
        await addrOpts.nth(addressIndex).click();
        await this.page.waitForTimeout(900);
        console.log(`[${tag}] row ${row} delivery address -> "${chosenAddress}"`);

        // Billing and Price go through the KEYBOARD, exactly as fillIntakeLineItem
        // does. Clicking those cells does not work here: after the delivery address
        // is chosen the grid advances into edit mode and the cell div sits under the
        // editor, so a click on it waits out the full timeout even though the cell
        // was located correctly (verified — the row showed x1381[24] present while
        // the click timed out).
        await this.page.keyboard.press('Tab');
        await this.page.keyboard.press('Enter');
        await this.page.waitForTimeout(1200);
        const bilOpts = this.page.locator('[role="option"]');
        await bilOpts.first().waitFor({ state: 'visible', timeout: 120000 });
        const bilCount = await bilOpts.count();
        if (billingName) billingIndex = await this._optionIndexByName(bilOpts, billingName, `${tag}] billing`);
        if (bilCount <= billingIndex) {
            throw new Error(`[${tag}] billing address option ${billingIndex} was asked for but only `
                + `${bilCount} are offered: ${JSON.stringify(await bilOpts.allInnerTexts())}`);
        }
        const chosenBilling = (await bilOpts.nth(billingIndex).innerText()).replace(/\s+/g, ' ').trim();
        await bilOpts.nth(billingIndex).click();
        await this.page.waitForTimeout(900);
        console.log(`[${tag}] row ${row} billing address -> "${chosenBilling}"`);

        await this.page.keyboard.press('Tab');
        await this.page.keyboard.press('Enter');
        await this.page.waitForTimeout(800);
        await this.page.keyboard.type(data.intake.itemSuggestedPrice);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(1200);
        console.log(`[${tag}] row ${row} filled: qty ${lineQty} @ ${data.intake.itemSuggestedPrice}`);
        return chosenAddress;
    }

    /** 0-based index of the first dropdown option whose text contains `name`
     *  (case- and space-insensitive). Throws listing what IS offered. */
    async _optionIndexByName(opts, name, tag = 'Option') {
        const norm = (t) => t.replace(/\s+/g, ' ').trim().toLowerCase();
        const texts = (await opts.allInnerTexts()).map(norm);
        const i = texts.findIndex(t => t.includes(norm(name)));
        if (i < 0) throw new Error(`[${tag} option "${name}" is not offered: ${JSON.stringify(texts)}`);
        return i;
    }

    /** Fill the intake's single line-item row. `qty` overrides the fixture
     *  quantity — scenarios 1 and 6 split one CXO across two intakes, so the
     *  row is not always the fixture's full 100. */
    async fillIntakeLineItem(data, { qty = null } = {}) {
        const lineQty = String(qty ?? data.intake.itemQty);
        // Item Name — click cell, search "Manpower", select "Manpower (T&M)"
        await this.page.locator(IL.intakeItemName).click();
        await this.page.locator(IL.intakeItemNameSearch).fill(data.intake.itemName);
        await this.page.waitForTimeout(600);
        const nameOpt = this.page.locator(`[role="option"] [title="${data.intake.itemNameOption}"]`).first();
        if (await nameOpt.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await nameOpt.click();
        } else {
            await this.page.getByRole('option').first().click();
        }
        await this.page.waitForTimeout(800);

        // QTY — click cell, type the quantity via keyboard, Tab to confirm
        await this.page.locator(IL.intakeItemQty).click();
        await this.page.waitForTimeout(500);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(lineQty);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(500);

        // Delivery Address — click cell, select first option
        await this.page.locator(IL.intakeItemDelAdd).click();
        const delOpt = this.page.locator(IL.intakeItemDelAddOpt).first();
        await delOpt.waitFor({ state: 'visible', timeout: 120000 });
        await delOpt.click();
        await this.page.waitForTimeout(500);

        // Billing Address — Tab from delivery address, Enter to open, select first option
        await this.page.keyboard.press('Tab');
        await this.page.keyboard.press('Enter');
        await this.page.waitForTimeout(500);
        const bilOpt = this.page.locator(IL.intakeItemBilAddOpt).first();
        await bilOpt.waitFor({ state: 'visible', timeout: 120000 });
        await bilOpt.click();
        await this.page.waitForTimeout(500);

        // Suggested Price — Tab from billing address, Enter to open, type price
        await this.page.keyboard.press('Tab');
        await this.page.keyboard.press('Enter');
        await this.page.waitForTimeout(500);
        await this.page.keyboard.type(data.intake.itemSuggestedPrice);
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(800);

        // Assert Total = QTY × Suggested Price
        const totalInput = this.page.locator("xpath=//label[contains(.,'Total')]/following::input[1]").first();
        await totalInput.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        if (await totalInput.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false)) {
            const totalStr = await totalInput.inputValue();
            const numericTotal = parseFloat(totalStr.replace(/,/g, ''));
            const expected = parseInt(lineQty) * parseInt(data.intake.itemSuggestedPrice);
            console.log(`[Intake] Total: "${totalStr}" (expected: ${expected})`);
            expect(numericTotal).toBe(expected);
        }
    }

    // ── Intake – Potential Suppliers ──────────────────────────────────────────

    async fillIntakePotentialSuppliers(data) {
        const input = this.page.locator(IL.intakePotentialSuppliers).first();
        if (!(await input.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) return;
        await input.scrollIntoViewIfNeeded();
        await input.click();
        await input.fill(data.intake.potentialSuppliers ?? '1');
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(300);
    }

    // ── Intake – Submit ───────────────────────────────────────────────────────

    async submitIntake() {
        await this.page.locator(IL.intakeSubmit).first().click();
        await this.page.waitForTimeout(2000);
    }

    // ── Intake – Submission Popup (Proceed → Purchaser → Final Submit) ────────

    async completeIntakeSubmissionPopup() {
        // Step 1: Proceed through Workflow Summary.
        //
        // "Process Request — Step 1 of 2" renders its shell FIRST and loads the
        // workflow summary into it afterwards, keeping Proceed disabled until the
        // body arrives. Waiting only for :visible then clicking gives the click
        // the config's 5s actionTimeout to find an enabled button, which is not
        // always enough — scenario 1's chain B died exactly there on 2026-09-09,
        // on a dialog still showing its spinner. Wait for ENABLED instead.
        const proceedBtn = this.page.locator(IL.intakeProceed).first();
        await proceedBtn.waitFor({ state: 'visible', timeout: 120000 });
        await expect(proceedBtn, 'the Process Request dialog never enabled Proceed — it either '
            + 'never finished loading, or the intake failed validation')
            .toBeEnabled({ timeout: 120000 });
        await proceedBtn.click();
        await this.page.waitForTimeout(1500);

        // Step 2: Purchaser assignment. WAIT for it - isVisible() does not wait
        // (its timeout is ignored), so a step that rendered late was skipped,
        // leaving "Select Users" empty and the final Submit disabled (S59 run
        // 2026-10-05 #2).
        const dropdown = this.page.locator(IL.intakePurAsignDropdown).first();
        if (await dropdown.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)) {
            await dropdown.scrollIntoViewIfNeeded();
            await dropdown.click({ force: true });
            await this.page.waitForTimeout(600);
            const adminOpt = this.page.locator(IL.intakepurAsignOpt).first();
            await adminOpt.waitFor({ state: 'visible', timeout: 120000 });
            await adminOpt.click();
            await this.page.waitForTimeout(400);
        }

        // Step 3: Final Submit
        const finalSubmit = this.page.locator(IL.intakeFinalSubmit).first();
        await finalSubmit.waitFor({ state: 'visible', timeout: 120000 });
        await this._submitIntakeAndAwaitOverview(finalSubmit);
        await this.page.waitForTimeout(1000);
    }

    /** Click the intake dialog's final Submit and wait for /overview.
     *
     *  A REFUSED submit is detected rather than waited out. The server answers
     *  400 within a second (e.g. "CXO CXO-FNSE-26-1517 amount is consumed" — an
     *  intake may never exceed what is left on its CXO), the app shows that
     *  reason as a toast at the bottom right for a few seconds, and the dialog
     *  simply stays open. Previously the test then waited 2 min for /overview and
     *  failed with an unhelpful URL mismatch (16/18 Dec "hang on Creating…").
     *
     *  On refusal this reads the toast FROM THE PAGE and throws an Error with
     *  `refused: true` and `reason` (the toast text) — expectIntakeRefused()
     *  turns that into a pass for tests that expect the refusal. */
    async _submitIntakeAndAwaitOverview(finalSubmit) {
        const writes = [];
        const onReq = (r) => { if (r.method() !== 'GET') writes.push({ r, t0: Date.now(), status: 'pending' }); };
        let rejected = null;
        let signalRejected;
        const rejectedSeen = new Promise(res => { signalRejected = res; });
        const onDone = async (r) => {
            const w = writes.find(x => x.r === r); if (!w) return;
            const resp = await r.response().catch(() => null);
            w.status = resp ? resp.status() : 'no response'; w.ms = Date.now() - w.t0;
            if (resp && resp.status() >= 400) {
                w.body = (await resp.text().catch(() => '')).slice(0, 1500);
                if (/\/intakes\b/.test(r.url()) && !rejected) { rejected = w; signalRejected(); }
            }
        };
        const onFail = (r) => { const w = writes.find(x => x.r === r); if (w) { w.status = `failed: ${r.failure()?.errorText}`; w.ms = Date.now() - w.t0; } };
        this.page.on('request', onReq); this.page.on('requestfinished', onDone); this.page.on('requestfailed', onFail);
        const clickedAt = Date.now();
        const describeWrites = () => JSON.stringify(writes.map(w => ({
            req: `${w.r.method()} ${w.r.url().replace(/^https?:\/\/[^/]+/, '')}`,
            status: w.status, ms: w.ms ?? Date.now() - w.t0, body: w.body })));
        try {
            await finalSubmit.click();
            const outcome = await Promise.race([
                this.page.waitForURL(/overview/, { timeout: 120000 }).then(() => 'created'),
                rejectedSeen.then(() => 'refused'),
            ]).catch(() => 'timeout');

            if (outcome === 'created') {
                console.log(`[Intake] /overview reached ${Math.round((Date.now() - clickedAt) / 1000)}s after Submit`);
                return;
            }
            if (outcome === 'refused') {
                let serverReason = '';
                try { serverReason = JSON.parse(rejected.body).reason || ''; } catch { serverReason = rejected.body || ''; }
                // The UI evidence: the toast the user sees (bottom right).
                const toast = this.page.locator('[data-sonner-toast], [role="status"], [role="alert"], li[data-type]')
                    .filter({ hasText: serverReason ? serverReason.slice(0, 40) : /./ }).first();
                const uiText = await toast.waitFor({ state: 'visible', timeout: 15000 })
                    .then(() => toast.innerText().then(t => t.trim()), () => '');
                await this.takeScreenshot('intake_submit_refused').catch(() => {});
                console.log(`[Intake] submit REFUSED ${Math.round((Date.now() - clickedAt) / 1000)}s after Submit — `
                    + `toast: "${uiText || '(not caught)'}" | server ${rejected.status}: ${serverReason}`);
                const err = new Error(`[Intake] submit refused: ${uiText || serverReason}`);
                err.refused = true;
                err.reason = uiText || serverReason;
                err.uiText = uiText;
                throw err;
            }
            console.log(`[Intake] submit did not reach /overview within ${Math.round((Date.now() - clickedAt) / 1000)}s. `
                + `Write requests after Submit: ${describeWrites()}`);
            await expect(this.page).toHaveURL(/overview/, { timeout: 1000 });
        } finally {
            this.page.off('request', onReq); this.page.off('requestfinished', onDone); this.page.off('requestfailed', onFail);
        }
    }

    /** Run an intake submit flow that MUST be refused, and return the refusal
     *  text the user saw (the toast). Fails if the intake was created instead. */
    async expectIntakeRefused(flow, tag = 'Intake') {
        const outcome = await flow().then(() => ({ created: true }), e => (e && e.refused ? e : Promise.reject(e)));
        expect(outcome.created, `[${tag}] the intake was CREATED (${this.page.url()}) but should have been refused`)
            .not.toBe(true);
        expect(outcome.uiText, `[${tag}] the refusal toast was not shown to the user (server said: ${outcome.reason})`)
            .toBeTruthy();
        console.log(`[${tag}] refused as expected: "${outcome.uiText}"`);
        return outcome.uiText;
    }

    // ── Intake – Approval Workflow ────────────────────────────────────────────

    async approveIntakeUntilReleased(data, comments = 'Approved by automation') {
        const maxIter = 15;
        let noActionStreak = 0;
        for (let i = 0; i < maxIter; i++) {
            await this._quiet('intake approval');

            // Check Released/Active
            const released = await this.page.locator(`xpath=${L.cxoReleasedStatus}`)
                .first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false);
            if (released) {
                console.log(`[Intake] Status Released/Active after ${i} step(s).`);
                break;
            }

            // Approve
            const approveBtn = this.page.locator(IL.intakeApprove1).first();
            if (await approveBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
                noActionStreak = 0;
                console.log(`[Intake] Approving stage ${i + 1}...`);
                await approveBtn.click();
                const cf = this.page.locator(IL.intakeApproveComments);
                await cf.waitFor({ state: 'visible', timeout: 120000 });
                await cf.fill(comments);
                await this.page.locator(IL.intakeAppSubmit).click();
                // was a fixed 1.5s: let the approve land before reloading
                await cf.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
                await this._quiet('intake approve');
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }

            // Review — open edit page, re-fill mandatory fields, submit
            const reviewBtn = this.page.locator(IL.intakeReview).first();
            if (await reviewBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                noActionStreak = 0;
                console.log(`[Intake] Handling Review step ${i + 1}...`);
                await reviewBtn.click();
                await this.page.waitForLoadState('domcontentloaded');
                await this.page.waitForTimeout(1500);
                // Re-fill fields that get cleared on the review edit page
                await this.selectIntakePurchaseRelatedServices();
                await this.fillIntakeContractStartDate(data);
                await this.fillIntakeContractEndDate(data);
                await this.selectIntakeSingleVendorProcurement();
                await this.selectIntakeTypeOfProcurement(data);
                await this.selectIntakeFinancialYear(data);
                await this.selectIntakeCXOAppInfra();
                await this.selectIntakeCXOBizReq();
                await this.selectIntakeCXOMinCommit();
                await this.selectIntakeCXOMeitY();
                await this.selectIntakeCXONSEDataTransfer();
                await this.selectIntakeCXORPwD();
                await this.fillIntakeBusinessObjectiveRichText(data);
                await this.fillIntakeBusinessObjectivePurchase(data);
                await this.fillDetailsOfItemsServices(data);
                await this.fillNecessityOfPurchase(data);
                await this.fillDeliveryTimeline(data);
                // Submit the review
                const submitBtn = this.page.locator(IL.intakeSubmit).first();
                if (await submitBtn.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
                    await submitBtn.click();
                    await this.page.waitForTimeout(2000);
                    // Handle re-submission popup if it appears
                    const popup = this.page.locator('[role="dialog"]').first();
                    if (await popup.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                        await this.completeIntakeSubmissionPopup().catch(() => {});
                    }
                }
                await this.page.waitForURL(/overview/, { timeout: 20000 }).catch(() => {});
                await this.page.waitForTimeout(2000);
                continue;
            }

            // Acknowledge
            const ackBtn = this.page.locator(IL.intakeAccept).first();
            if (await ackBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                noActionStreak = 0;
                console.log(`[Intake] Clicking Acknowledge/Accept step ${i + 1}...`);
                await ackBtn.click();
                await this.page.waitForTimeout(1500);
                const cf = this.page.locator(IL.intakeApproveComments);
                if (await cf.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                    await cf.fill(comments);
                    const confirmBtn = this.page.locator(`xpath=(//button[normalize-space(text())='Accept' or normalize-space(text())='Approve'])[2]`).first();
                    if (await confirmBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await confirmBtn.click();
                }
                await this.page.waitForTimeout(1500);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }

            // No action button — the page state may be stale, or the step is
            // assigned to a different approver. Reload-retry first, then reassign
            // the workflow approver to NSEF Support Admin before giving up.
            // Reassign is attempted TWICE, with reloads in between, because the
            // reassign dialog itself is flaky (see reassignWorkflowApprover). A
            // single failed attempt used to end the chain here even though the
            // intake was merely awaiting a different approver — scenario 1,
            // 2026-09-10, INT-FNSE-26-438 stuck Pending Approval with only
            // Recall in the header.
            noActionStreak++;
            if (noActionStreak === 3 || noActionStreak === 6) {
                console.log(`[Intake] Still no action button — reassigning approver to NSEF Support Admin `
                    + `(attempt ${noActionStreak === 3 ? 1 : 2}/2)...`);
                if (await this.reassignWorkflowApprover('Reassigned for automated testing', 'Intake')) {
                    continue;
                }
                if (noActionStreak === 6) {
                    console.log(`[Intake] No action button visible at step ${i + 1} after retries — stopping.`);
                    break;
                }
                continue;
            }
            if (noActionStreak <= 6) {
                console.log(`[Intake] No action button at step ${i + 1} — reloading (${noActionStreak}/6)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }
            console.log(`[Intake] No action button visible at step ${i + 1} after retries — stopping.`);
            break;
        }
    }

    async assertIntakeStatusReleased() {
        await expect(this.page.locator(`xpath=${L.cxoReleasedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── Intake – Full create + submit (reusable) ──────────────────────────────
    // Mirrors the NSEF happy-path "Create Intake" steps. Leaves the intake on its
    // overview page in Pending Approval. Used by negative flows (Reject/Recall)
    // that need a freshly-submitted intake without re-typing the whole form.
    async createAndSubmitIntake(data, { qty = null } = {}) {
        await this.closeAskAieraIfVisible();
        await this.expandIntakeSections();

        await this.fillIntakeTitle(data);
        await this.fillIntakeSummary(data);
        await this.selectIntakeCompany1();
        await this.selectIntakeCompany2();
        await this.selectIntakeDepartment(data);
        await this.selectIntakeExpenseNatureApproval(data);
        await this.selectIntakeCurrency(data);
        await this.selectIntakeFunction(data);
        await this.selectIntakeVertical(data);
        await this.selectIntakeProjectName();
        await this.selectIntakeNatureOfExpense(data);
        await this.selectIntakeGLAccount();
        await this.selectIntakeProfitCenter();
        await this.selectIntakeCostCenter();
        await this.selectIntakeSEBICategorization();
        await this.selectIntakeSubSegment();
        await this.selectIntakeProjectCategory();
        await this.selectIntakeCXOType(data);
        await this.selectIntakeCXOTransaction(data);
        await this.assertIntakeBRFAutoPopulated(data);

        await this.addIntakeLineRow();
        await this.fillIntakeLineItem(data, { qty });
        await this.fillIntakePotentialSuppliers(data);

        await this.submitIntake();
        await this.completeIntakeSubmissionPopup();
    }

    // ── Intake – Reject (from the pending-approval page) ──────────────────────
    // The header Reject button opens a "Reject Intake ..." dialog with a comments
    // textarea; the dialog's Reject button stays disabled until a comment is
    // entered. If the Reject button is missing (step assigned to another
    // approver) we reassign to NSEF Support Admin and retry, same as approvals.
    async rejectIntake(reason = 'Rejected by automation') {
        const rejectBtn = this.page.locator(IL.intakeRejectBtn).first();

        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt++) {
            await this.page.waitForTimeout(1500);
            if (await rejectBtn.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { ready = true; break; }
            if (attempt < 2) {
                console.log(`[Intake] Reject button not visible — reloading (${attempt + 1}/2)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }
            if (attempt === 2) {
                console.log('[Intake] Reassigning approver to NSEF Support Admin so Reject is available...');
                await this.reassignWorkflowApprover('Reassigned for automated testing', 'Intake');
                continue;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        await rejectBtn.waitFor({ state: 'visible', timeout: 120000 });
        await rejectBtn.click();

        // Reject dialog → comments (shares the approve-comments placeholder)
        const comments = this.page.locator(IL.intakeApproveComments).first();
        await comments.waitFor({ state: 'visible', timeout: 120000 });
        await comments.fill(reason);

        const confirm = this.page.locator(`xpath=${IL.intakeRejectConfirm}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log('[Intake] Reject submitted');
        await this.page.waitForTimeout(2000);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    async assertIntakeStatusRejected() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusRejected}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── Intake – Recall (from the pending-approval page) ──────────────────────
    // Header Recall opens a "Recall Intake Transaction" dialog (same shape as
    // Reject); confirm is disabled until a comment is typed. After recall the
    // status flips to Draft. Same approver-reassign fallback as rejectIntake.
    async recallIntake(reason = 'Recalled by automation') {
        const recallBtn = this.page.locator(IL.intakeRecallBtn).first();

        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt++) {
            await this.page.waitForTimeout(1500);
            if (await recallBtn.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { ready = true; break; }
            if (attempt < 2) {
                console.log(`[Intake] Recall button not visible — reloading (${attempt + 1}/2)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }
            if (attempt === 2) {
                console.log('[Intake] Reassigning approver to NSEF Support Admin so Recall is available...');
                await this.reassignWorkflowApprover('Reassigned for automated testing', 'Intake');
                continue;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        await recallBtn.waitFor({ state: 'visible', timeout: 120000 });
        await recallBtn.click();

        const comments = this.page.locator(IL.intakeApproveComments).first();
        await comments.waitFor({ state: 'visible', timeout: 120000 });
        await comments.fill(reason);

        const confirm = this.page.locator(`xpath=${IL.intakeRecallConfirm}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log('[Intake] Recall submitted');
        await this.page.waitForTimeout(2000);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    async assertIntakeStatusDraft() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusDraft}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── Intake – Edit a recalled Draft and resubmit ───────────────────────────
    // Opens the Draft's editable form (Edit), tweaks the title so the edit is
    // real, then submits through the usual Workflow-Summary popup → back to
    // Pending Approval, re-triggering the approval workflow.
    async editAndResubmitDraftIntake(data, { onFormOpen = null } = {}) {
        // A Draft has no header Edit button — open it from the More dropdown.
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const editOption = this.page.locator(`xpath=${IL.intakeEditOption}`).first();
        await editOption.waitFor({ state: 'visible', timeout: 120000 });
        await editOption.click();
        await this.page.waitForURL(/\/intakes\/[^\/]+\/edit/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        await this.closeAskAieraIfVisible().catch(() => {});
        if (onFormOpen) await onFormOpen();

        // Make a genuine edit — append to the document title.
        const title = this.page.locator(IL.intakeTitle).first();
        await title.waitFor({ state: 'visible', timeout: 120000 });
        await title.click();
        const current = await title.inputValue().catch(() => '');
        await title.fill(`${current || data.intake.title} - recalled edit`);
        await this.page.waitForTimeout(500);

        await this.submitIntake();
        await this.completeIntakeSubmissionPopup();
    }

    // ── Intake – Workflow Stages (More → Workflow Stages) ─────────────────────
    // Opens the slide-over "Workflow Steps" panel which lists each workflow run
    // as "Workflow N". A re-triggered workflow shows up as a new entry, so the
    // distinct "Workflow N" count increases after a recall + resubmit.
    async openWorkflowStages() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const option = this.page.locator(`xpath=${IL.intakeWorkflowStagesOption}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();
        await this.page.locator(`xpath=${IL.intakeWorkflowStepsPanelTitle}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(800);
    }

    /** Distinct count of "Workflow N" runs shown in the Workflow Steps panel. */
    async getWorkflowCount() {
        return await this.page.evaluate(() => {
            const set = new Set();
            document.querySelectorAll('*').forEach(e => {
                const t = (e.textContent || '').trim();
                if (/^Workflow\s+\d+$/.test(t)) set.add(t);
            });
            return set.size;
        });
    }

    async closeWorkflowStages() {
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(500);
    }

    /** With the Workflow Steps panel open: assert every workflow run is shown as
     *  Inactive and none is Active — the expected state right after a Recall (the
     *  intake is back in Draft, so its workflow runs are deactivated). The
     *  step-level "Pending" inside a run is not a workflow-level status. */
    async assertWorkflowsInactive() {
        const counts = await this.page.evaluate(() => {
            const set = new Set();
            document.querySelectorAll('*').forEach(e => {
                const t = (e.textContent || '').trim();
                if (/^Workflow\s+\d+$/.test(t)) set.add(t);
            });
            const leaf = s => [...document.querySelectorAll('*')]
                .filter(e => e.children.length === 0 && (e.textContent || '').trim() === s).length;
            return { workflows: set.size, inactive: leaf('Inactive'), active: leaf('Active') };
        });
        console.log(`[Recall] Draft workflow states — runs:${counts.workflows} inactive:${counts.inactive} active:${counts.active}`);
        expect(counts.workflows, 'workflow runs present in panel').toBeGreaterThanOrEqual(1);
        expect(counts.inactive, 'every workflow run should be Inactive on a recalled Draft')
            .toBeGreaterThanOrEqual(counts.workflows);
        expect(counts.active, 'no workflow run should be Active on a recalled Draft').toBe(0);
    }

    // ── Intake – Regenerate / Download Document (More dropdown) ────────────────

    /** More → Regenerate Document → assert the success toast. */
    async regenerateIntakeDocument() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const option = this.page.locator(`xpath=${IL.intakeRegenerateDocOption}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();
        await expect(this.page.getByText(IL.intakeRegenerateToast, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[Intake] Document regenerated');
        await this.page.waitForTimeout(1000);
    }

    /** More → Download Document → capture the downloaded PDF and return its text.
     *  The app fetches a presigned S3 URL and downloads a PDF; Playwright's
     *  download event captures it. The PDF is parsed with pdf-parse. */
    async downloadIntakeDocumentText() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const option = this.page.locator(`xpath=${IL.intakeDownloadDocOption}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });

        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout: 120000 }),
            option.click(),
        ]);
        const filePath = await download.path();
        const suggested = download.suggestedFilename();
        console.log(`[Intake] Downloaded document: ${suggested}`);

        const buf = fs.readFileSync(filePath);
        const parser = new PDFParse({ data: buf });
        const res = await parser.getText();
        return { text: res.text || '', filename: suggested };
    }

    /** Download the intake PDF and verify (a) the Status line shows the expected
     *  status (case-insensitive) and (b) every value in `expectedFields` appears.
     *  In the PDF the status is the line right after a "Status" label, in caps. */
    async assertIntakeDocumentStatusAndFields(expectedStatus, expectedFields = []) {
        const { text, filename } = await this.downloadIntakeDocumentText();

        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        const idx = lines.findIndex(l => l === 'Status');
        const docStatus = idx >= 0 ? lines[idx + 1] : '(no Status label found)';
        console.log(`[Intake] PDF "${filename}" → Status: "${docStatus}"`);

        // Normalise case and separators: the PDF prints "PENDING-APPROVAL" while
        // the UI uses "Pending Approval" — treat space/underscore/hyphen alike.
        const norm = s => (s || '').toUpperCase().replace(/[\s_-]+/g, ' ').trim();
        expect(norm(docStatus), `PDF status should be "${expectedStatus}"`)
            .toBe(norm(expectedStatus));

        for (const value of expectedFields) {
            expect(text, `PDF should display field value "${value}"`).toContain(value);
        }
        return { text, docStatus };
    }

    // ── Intake – Clone (More dropdown) ────────────────────────────────────────

    /** Read the visible intake code (e.g. "INT-FNSE-26-133") from the page. */
    async getCurrentIntakeCode() {
        const bodyText = (await this.page.locator('body').textContent()) ?? '';
        const m = bodyText.match(/INT-FNSE-\d+-\d+/);
        return m ? m[0] : null;
    }

    /** More → Clone → the pre-filled clone form → Submit → complete the
     *  Workflow-Summary popup. This template's clone has no empty date fields,
     *  so it submits as-is. Leaves the NEW (cloned) intake on its overview. */
    /** Intake view › More › Clone, stopping on the pre-filled clone form. */
    async openIntakeCloneForm() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        await this.page.locator(`xpath=${IL.intakeCloneOption}`).first().click({ timeout: 120000 });
        await this.page.waitForURL(/\/intakes\/[^\/]+\/clone/, { timeout: 120000 });
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(2000);
        await this.closeAskAieraIfVisible().catch(() => {});
    }

    /** Text of the intake form's CXO Transaction picker. */
    async readIntakeCxoField() {
        const trigger = this.page.locator(IL.intakeCXOtransaction).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        return (await trigger.innerText()).replace(/\s+/g, ' ').trim();
    }

    /** A Released CXO whose budget is fully used (Consumed = Value, nothing
     *  pending), picked by its numbers rather than by position. { code, url } or null. */
    async findFullyConsumedCxo(maxRows = 20) {
        await this.page.goto(`https://nse-capp-v4-uat.aerchain.io/cxos`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(() => document.querySelectorAll('tbody tr a[href*="/cxos/"]').length > 0, null, { timeout: 120000 });
        const rows = await this.page.evaluate(() => [...document.querySelectorAll('tbody tr')]
            .map(r => ({ text: r.innerText.replace(/\s+/g, ' '), href: r.querySelector('a[href*="/cxos/"]')?.getAttribute('href') }))
            .filter(r => r.href && /Released/.test(r.text)));
        for (const r of rows.slice(0, maxRows)) {
            const url = `https://nse-capp-v4-uat.aerchain.io${r.href}`;
            await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await this.page.waitForTimeout(6000);
            const b = await this.readPendingBudgetRow({ close: true }).catch(() => null);
            const code = (r.text.match(/CXO-[A-Z0-9-]+\d+(\/\d+)?/) || [])[0];
            if (b && (b.empty || (b.pending === 0 && b.consumed > 0 && b.consumed >= b.transactionValue))) {
                if (b.empty) {
                    // "No pending budget" can also mean fully reverted — re-check isn't possible
                    // from this dialog, so only accept rows whose figures prove consumption.
                    continue;
                }
                console.log(`[CXO] fully consumed: ${code} ${JSON.stringify(b)}`);
                return { code, url };
            }
        }
        return null;
    }

    async cloneIntake() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const cloneOpt = this.page.locator(`xpath=${IL.intakeCloneOption}`).first();
        await cloneOpt.waitFor({ state: 'visible', timeout: 120000 });
        await cloneOpt.click();

        await this.page.waitForURL(/\/intakes\/[^\/]+\/clone/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        await this.closeAskAieraIfVisible().catch(() => {});

        await this.submitIntakeViaWorkflowPopup();
    }

    /** Submit a pre-filled intake form (clone / amend) through the Workflow-
     *  Summary popup. Step 2 (Purchaser Assignment) starts empty, so its Submit
     *  is disabled until a purchaser is chosen. Crucially, after picking the
     *  purchaser the people-picker overlay must be dismissed (Escape) — if left
     *  open it intercepts the final Submit click and the popup never closes. */
    async submitIntakeViaWorkflowPopup() {
        await this.submitIntake();

        // Amend submissions add a mandatory "Reason for amend" field at the top
        // of the Workflow-Summary popup; Proceed stays disabled until it's set.
        const reasonField = this.page.locator(
            "xpath=(//*[contains(normalize-space(.),'Reason for amend')]/following::*[self::input or self::textarea])[1]"
        ).first();
        if (await reasonField.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
            await reasonField.fill('Amended by automation');
            await this.page.waitForTimeout(500);
        }

        const proceed = this.page.locator(IL.intakeProceed).first();
        await proceed.waitFor({ state: 'visible', timeout: 120000 });
        await proceed.click();
        await this.page.waitForTimeout(1500);

        const finalSubmit = this.page.locator(IL.intakeFinalSubmit).first();
        await finalSubmit.waitFor({ state: 'visible', timeout: 120000 });

        // Assign a purchaser when the Submit is still disabled (picker empty).
        if (!(await finalSubmit.isEnabled().catch(() => false))) {
            const dropdown = this.page.locator(IL.intakePurAsignDropdown).first();
            await dropdown.click({ force: true });
            await this.page.waitForTimeout(600);
            const adminOpt = this.page.locator(IL.intakepurAsignOpt).first();
            await adminOpt.waitFor({ state: 'visible', timeout: 120000 });
            await adminOpt.click();
            await this.page.waitForTimeout(400);
            // Dismiss the people-picker overlay so it doesn't eat the Submit click.
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(500);
        }

        await this._submitIntakeAndAwaitOverview(finalSubmit);
        await this.page.waitForTimeout(1000);
        console.log('[Intake] Submitted via workflow popup');
    }

    // ── Intake – Amend (More dropdown, Released intakes) ──────────────────────

    /** Change the (already-populated) line item's Qty cell to `newQty`. On the
     *  pre-filled amend/edit grid the Description stays a separate editable cell,
     *  so Qty is the 3rd inline-editable cell (intakeItemQtyEmptyRow = [3]), not
     *  the 2nd (which is Description). */
    async changeIntakeLineItemQty(newQty) {
        const cell = this.page.locator(IL.intakeItemQtyEmptyRow).first();
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(400);
        // ControlOrMeta+a → real select-all inside the focused input (on macOS a
        // plain Control+a moves to line start, prepending instead of replacing).
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.press('Delete');
        await this.page.keyboard.type(String(newQty));
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(500);
    }

    /** More → Amend (Released intake) → editable pre-filled form → change the
     *  line-item qty, append "automation amended" to the title → submit through
     *  the workflow popup. Leaves the intake in its amend-approval state. */
    /** Intake view › More › Amend, landing on the amend form — or null when Amend
     *  is not offered at all (returns the More menu's items instead). */
    async openIntakeAmendForm() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(1000);
        const amendOpt = this.page.locator(`xpath=${IL.intakeAmendOption}`).first();
        if (!await amendOpt.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            const items = (await this.page.locator('[role="menuitem"]').allInnerTexts()).map(t => t.trim());
            await this.page.keyboard.press('Escape');
            console.log(`[Amend] no Amend in More: ${JSON.stringify(items)}`);
            return { offered: false, items };
        }
        const disabled = await amendOpt.evaluate(el => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled'));
        if (disabled) { await this.page.keyboard.press('Escape'); return { offered: false, items: ['Amend (disabled)'] }; }
        await amendOpt.click();
        await this.page.waitForURL(/\/intakes\/[^\/]+\/amend/, { timeout: 120000 });
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(2000);
        await this.closeAskAieraIfVisible().catch(() => {});
        await this.expandIntakeSections().catch(() => {});
        return { offered: true };
    }

    /** On an intake form: try to set row `row`'s Qty to `value`. Returns
     *  { before, after, editable } — editable is false when the cell would not
     *  take the new value. */
    async tryEditIntakeRowQty(row, value) {
        const C = NSEFoundationActions.INTAKE_COL;
        // Find the Qty cell ONCE and keep its element index. Positions are useless
        // after the first click: it scrolls the grid sideways and Qty then sits
        // under the pinned "#" column (same x), so a re-read by x returned the row
        // number and a double-click hit "#" (EC062 run, 2026-12-21). The "#" cell is
        // the row's lowest DOM index; leave it out when measuring from Item.
        const rows = await this.readIntakeGridRows();
        const r = rows[row - 1];
        if (!r) throw new Error(`[Amend] line-item row ${row} does not exist (grid has ${rows.length})`);
        const numI = Math.min(...r.cells.map(c => c.i));
        const scrollable = r.cells.filter(c => c.i !== numI);
        const base = Math.min(...scrollable.map(c => c.left));
        const qc = scrollable.find(c => Math.abs(c.left - (base + C.qty)) < 40);
        if (!qc) throw new Error(`[Amend] no Qty cell on row ${row}: ${JSON.stringify(r.cells.map(c => `x${c.left}:${c.text}`))}`);
        const cell = this.page.locator('div.w-full.h-full.flex.items-center').nth(qc.i - 1);
        const read = async () => ((await cell.innerText().catch(() => '')) || '').replace(/,/g, '').trim();

        const before = await read();
        // On the AMEND grid a single click leaves focus on <body>; a double-click
        // opens the Qty input on an editable line and does nothing on a locked
        // (RFX-converted) one (probed live on INT-FNSE-26-1507, 2026-12-21).
        // Aim at the cell's right edge, clear of the pinned "#" column.
        await cell.scrollIntoViewIfNeeded().catch(() => {});
        const box = await cell.boundingBox();
        await cell.dblclick({ position: { x: Math.max(5, (box?.width ?? 40) - 15), y: (box?.height ?? 20) / 2 } });
        const focused = await waitForEditorFocus(this.page).then(() => true, () => false);
        if (focused) {
            await this.page.keyboard.press('ControlOrMeta+a');
            await this.page.keyboard.type(String(value));
            await this.page.keyboard.press('Tab');
            await this.page.waitForTimeout(1200);
        }
        const after = await read();
        const editable = parseFloat(after) === parseFloat(value) && parseFloat(after) !== parseFloat(before);
        console.log(`[Amend] row ${row} qty ${before} → tried ${value} → ${after} (editor opened: ${focused}, editable: ${editable})`);
        return { before, after, editable };
    }

    async amendIntake(data, newQty = '150', { onFormOpen = null } = {}) {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const amendOpt = this.page.locator(`xpath=${IL.intakeAmendOption}`).first();
        await amendOpt.waitFor({ state: 'visible', timeout: 120000 });
        await amendOpt.click();

        await this.page.waitForURL(/\/intakes\/[^\/]+\/amend/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        await this.closeAskAieraIfVisible().catch(() => {});
        if (onFormOpen) await onFormOpen();

        // Change the line item quantity.
        await this.changeIntakeLineItemQty(newQty);

        // Append "automation amended" to the title.
        const title = this.page.locator(IL.intakeTitle).first();
        await title.click();
        const current = await title.inputValue().catch(() => '');
        await title.fill(`${current || data.intake.title} automation amended`);
        await this.page.waitForTimeout(500);

        await this.submitIntakeViaWorkflowPopup();
        console.log('[Amend] Amend submitted');
    }

    /** The Intake code shown in the view-page header, with any amend suffix
     *  ("INT-FNSE-26-1175" or "INT-FNSE-26-1175/1"). */
    async readIntakeViewCode() {
        let code = null;
        for (let i = 0; i < 24 && !code; i++) {
            const text = await this.page.locator('body').innerText().catch(() => '');
            code = (text.match(/\bINT-[A-Z0-9-]*\d+(?:\/\d+)?/) || [])[0] || null;
            if (!code) await this.page.waitForTimeout(5000);
        }
        if (!code) throw new Error('[Amend] no Intake code found on the view page');
        return code;
    }

    /** After the n-th amend: the header reads "<baseCode>/n" and the Code field
     *  "INTK-<baseCode>/n" (seen live 2026-12-08 on INT-FNSE-26-1175/1). */
    async assertIntakeAmendSuffix(baseCode, n) {
        const expected = `${baseCode}/${n}`;
        const header = this.page.getByText(expected, { exact: true }).first();
        await expect(header, `Intake code after amend #${n}`).toBeVisible({ timeout: 120000 });
        await expect(this.page.getByText(`INTK-${expected}`, { exact: true }).first(),
            `Code field after amend #${n}`).toBeVisible({ timeout: 120000 });
        console.log(`[Amend] amend #${n} → Intake code ${expected}`);
    }

    /** With the Workflow Steps panel open: assert at least one workflow run is
     *  shown as Completed (the amend workflow after it has been approved). */
    async assertWorkflowCompleted() {
        const counts = await this.page.evaluate(() => {
            const leaf = s => [...document.querySelectorAll('*')]
                .filter(e => e.children.length === 0 && (e.textContent || '').trim() === s).length;
            return { completed: leaf('Completed'), active: leaf('Active'), pending: leaf('Pending'), inactive: leaf('Inactive') };
        });
        console.log(`[Amend] Workflow states — completed:${counts.completed} active:${counts.active} pending:${counts.pending} inactive:${counts.inactive}`);
        expect(counts.completed, 'amend workflow should show Completed').toBeGreaterThanOrEqual(1);
    }

    /** More → Audit Logs → wait for the change table (Change | From | To). */
    async openIntakeAuditLogs() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.intakeAuditLogsOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        // The Audit Logs panel renders a table with a "Change"/"From"/"To" header.
        await this.page.getByText('Audit Logs', { exact: true }).first()
            .waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    /** With the Audit Logs panel open, assert the amend's title (subject) and
     *  line-item Qty changes are recorded as From → To rows. */
    async assertAuditLogShowsAmendChanges(data, oldQty, newQty) {
        const txt = await this.page.locator('body').innerText();
        const newTitle = `${data.intake.title} automation amended`;
        console.log(`[Amend] Audit log — has new title:${txt.includes(newTitle)} has qty ${oldQty}->${newQty}:${new RegExp(`Qty\\s+${oldQty}\\s+${newQty}`).test(txt)}`);

        // Subject change recorded (To column holds the amended title).
        expect(txt, 'audit log should record the subject/title change').toContain('automation amended');
        // Qty change recorded as "<item> - Qty  <old>  <new>".
        expect(txt, `audit log should record the Qty change ${oldQty} → ${newQty}`)
            .toMatch(new RegExp(`Qty\\s+${oldQty}\\s+${newQty}`));
    }

    async closeIntakeAuditLogs() {
        const closeBtn = this.page.getByRole('button', { name: /^Close$/ }).first();
        if (await closeBtn.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await closeBtn.click();
        else await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(400);
    }

    // ── Intake – Reassign Purchaser (More dropdown, Released intakes) ─────────

    /** More → Reassign Purchaser → wait for the popup. */
    async openReassignPurchaser() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.intakeReassignPurchaserOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        await this.page.locator(`xpath=${IL.intakeReassignAddTrigger}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(800);
    }

    /** Open the "Select purchasers to add" multi-select and tick the option rows
     *  at `indices` (option[0] is "Select All", users start at 1). Returns the
     *  selected user names. Closes the list (Escape) since it overlays the form. */
    async _selectAddPurchasers(indices) {
        await this.page.locator(`xpath=${IL.intakeReassignAddTrigger}`).first().click();
        await this.page.waitForTimeout(1000);
        const opts = this.page.locator('[role="option"]');
        const names = [];
        for (const i of indices) {
            const name = (await opts.nth(i).textContent())?.trim();
            names.push(name);
            await opts.nth(i).click();
            await this.page.waitForTimeout(300);
        }
        await this.page.keyboard.press('Escape'); // close the list (overlays reason/Reassign)
        await this.page.waitForTimeout(600);
        return names;
    }

    async _fillReasonAndReassign(reason) {
        await this.page.locator(IL.intakeReassignReason).first().fill(reason);
        await this.page.waitForTimeout(400);
        await this.page.locator(`xpath=${IL.intakeReassignConfirm}`).first().click();
        await expect(this.page.getByText(IL.intakeReassignToast, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        await this.page.waitForTimeout(1500);
    }

    /** Reassignment #1: add the first two available purchasers. Returns their names. */
    async reassignPurchaserAddTwo(reason) {
        await this.openReassignPurchaser();
        const names = await this._selectAddPurchasers([1, 2]);
        await this._fillReasonAndReassign(reason);
        console.log('[Reassign] Added purchasers:', JSON.stringify(names));
        return names;
    }

    /** Reassignment #2: open the Replace-Purchaser dropdown, assert the
     *  previously-added users are listed, replace the first one, add a new
     *  purchaser, then reassign. */
    async reassignPurchaserReplace(reason, previousNames) {
        await this.openReassignPurchaser();

        // Open the Replace Purchaser dropdown and verify the previous purchasers.
        await this.page.locator(`xpath=${IL.intakeReassignReplaceTrigger}`).first().click();
        await this.page.waitForTimeout(1000);
        const replaceOpts = await this.page.evaluate(() =>
            [...document.querySelectorAll('[role="option"]')].map(o => (o.textContent || '').trim()).filter(Boolean));
        console.log('[Reassign] Replace dropdown options:', JSON.stringify(replaceOpts));
        for (const nm of previousNames) {
            expect(replaceOpts.some(o => o.includes(nm)),
                `Replace dropdown should list previously-added purchaser "${nm}"`).toBe(true);
        }
        // Replace the first previously-added purchaser. The Replace dropdown is a
        // single-select and auto-closes on pick — only Escape if it's still open
        // (an unconditional Escape would close the whole popup instead).
        await this.page.locator('[role="option"]').filter({ hasText: previousNames[0] }).first().click();
        await this.page.waitForTimeout(500);
        if (await this.page.locator('[role="option"]').first().waitFor({ state: 'visible', timeout: 500 }).then(() => true, () => false)) {
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(400);
        }

        // Add a new purchaser (a different option) and reassign. Return its name.
        const newNames = await this._selectAddPurchasers([3]);
        await this._fillReasonAndReassign(reason);
        console.log('[Reassign] Replace reassignment done — new purchaser:', JSON.stringify(newNames));
        return newNames[0];
    }

    /** Reopen Reassign Purchaser, open the Replace dropdown and assert the given
     *  (newly-added) purchaser is now listed there, then cancel out. Confirms the
     *  previous replace reassignment took effect. */
    async verifyReplaceDropdownHasUser(expectedName) {
        await this.openReassignPurchaser();
        await this.page.locator(`xpath=${IL.intakeReassignReplaceTrigger}`).first().click();
        await this.page.waitForTimeout(1000);
        const opts = await this.page.evaluate(() =>
            [...document.querySelectorAll('[role="option"]')].map(o => (o.textContent || '').trim()).filter(Boolean));
        console.log('[Reassign] Replace dropdown after replace:', JSON.stringify(opts));
        expect(opts.some(o => o.includes(expectedName)),
            `Replace dropdown should now list the newly-added purchaser "${expectedName}"`).toBe(true);
        // Close the dropdown, then cancel the popup.
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(400);
        const cancel = this.page.locator(`xpath=//*[@role='dialog']//button[normalize-space(text())='Cancel']`).first();
        if (await cancel.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await cancel.click();
        await this.page.waitForTimeout(800);
    }

    // ── Intake – Reassign User (More dropdown, Released intakes) ──────────────

    /** More → Reassign User → "Select a user" → pick a user → close the list →
     *  reason → Submit. Returns { name, toast } for assertions/logging. */
    async reassignUser(reason = 'Reassigned user by automation') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.intakeReassignUserOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const trigger = this.page.locator(`xpath=${IL.intakeReassignUserTrigger}`).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.click();
        await this.page.waitForTimeout(1000);

        const options = this.page.locator('[role="option"]');
        const name = (await options.first().textContent())?.trim();
        await options.first().click();
        await this.page.waitForTimeout(500);
        // Single-select usually auto-closes; only Escape if the list is still open.
        if (await options.first().waitFor({ state: 'visible', timeout: 500 }).then(() => true, () => false)) {
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(400);
        }

        await this.page.locator(IL.intakeReassignUserReason).first().fill(reason);
        await this.page.waitForTimeout(400);
        await this.page.locator(`xpath=${IL.intakeReassignUserSubmit}`).first().click();
        await expect(this.page.getByText(IL.intakeReassignUserToast, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        await this.page.waitForTimeout(1000);
        console.log(`[ReassignUser] reassigned to "${name}" — toast confirmed`);
        return { name };
    }

    // ── Intake – Mark Processed (More dropdown, Released intakes) ─────────────

    /** More → Mark Processed → fill the reason → Submit → status becomes Processed. */
    async markIntakeProcessed(reason = 'Marked processed by automation') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.intakeMarkProcessedOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const reasonField = this.page.locator(`xpath=${IL.intakeMarkProcessedReason}`).first();
        await reasonField.waitFor({ state: 'visible', timeout: 120000 });
        await reasonField.fill(reason);
        await this.page.waitForTimeout(400);
        await this.page.locator(`xpath=${IL.intakeMarkProcessedSubmit}`).first().click();
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
        console.log('[MarkProcessed] submitted');
    }

    async assertIntakeStatusProcessed() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusProcessed}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── Revert Pending Budget (More dropdown, Released CXOs) ──────────────────
    // Lives on the parent CXO. The pending-budget row opens PRE-SELECTED with its
    // Rollback Value pre-filled to the full Pending Value, so a full revert only
    // needs Remarks + Submit. Same header More menu as the intake, so this works
    // on either module's overview page.

    /** More → Revert Pending Budget → (optionally override the amount in the
     *  Rollback Value cell) → fill Remarks → Submit. With `amount` null the
     *  pre-filled full Pending Value is used (revert everything). Throws if the
     *  dialog reports nothing is pending, which the test should surface. */
    async revertPendingBudget({ amount = null, remarks = 'Reverted by automation' } = {}) {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);

        const opt = this.page.locator(`xpath=${IL.intakeRevertBudgetOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const dialog = this.page.locator(`xpath=${IL.revertBudgetDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(600);

        // Guard: nothing to revert → fail loudly (setup problem, not a pass).
        if (await dialog.getByText(IL.revertBudgetEmptyMsg, { exact: false })
                .waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
            throw new Error('[RevertBudget] Dialog shows "No pending budget to revert" — the released CXO has no pending budget.');
        }

        // The single budget row (has the Rollback Value input) — opens pre-ticked.
        const row = this.page.locator(`xpath=${IL.revertBudgetRow}`).first();
        await row.waitFor({ state: 'visible', timeout: 120000 });
        const checkbox = row.locator(`xpath=${IL.revertBudgetRowCheckbox}`).first();
        if ((await checkbox.getAttribute('aria-checked').catch(() => null)) === 'false') {
            await checkbox.click().catch(() => {});
        }

        const rollback = row.locator(`xpath=${IL.revertBudgetRollbackInput}`).first();
        await rollback.waitFor({ state: 'visible', timeout: 120000 });
        // Only override the pre-filled full amount when an explicit amount is given.
        if (amount != null) {
            await rollback.click();
            await rollback.fill(String(amount));
            await this.page.waitForTimeout(300);
        }
        const revertedAmount = (await rollback.inputValue().catch(() => '')) || String(amount ?? '');
        console.log(`[RevertBudget] Rollback Value = ${revertedAmount}`);

        // Remarks (required).
        const remarksField = this.page.locator(`xpath=${IL.revertBudgetRemarks}`).first();
        await remarksField.waitFor({ state: 'visible', timeout: 120000 });
        await remarksField.fill(remarks);
        await this.page.waitForTimeout(300);

        // Submit — enabled once a row is selected, amount set, and remarks entered.
        const submit = this.page.locator(`xpath=${IL.revertBudgetSubmit}`).first();
        await expect(submit).toBeEnabled({ timeout: 120000 });
        await submit.click();
        await this.page.waitForTimeout(2500);
        console.log(`[RevertBudget] Submitted revert of ${revertedAmount} with remarks "${remarks}"`);
        // Dialog closes on success.
        await dialog.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
        return revertedAmount;
    }

    /**
     * Open More → Revert Pending Budget on a CXO and READ the budget row without
     * submitting anything, as {transactionValue, consumed, reverted, pending}
     * (numbers, commas stripped) — or {empty:true} when the dialog reports
     * "No pending budget to revert".
     *
     * Scenario 2 needs this to prove the CXO is PARTIALLY consumed before the
     * revert: budget is consumed at AWARD, so a CXO whose intake is merely
     * released still reads Consumed 0 / Pending <full value> (verified live
     * 2026-09-09 on CXO-FNSE-26-390 and -391). Leaves the dialog OPEN so the
     * caller can go on to revert; pass {close:true} to dismiss it.
     */
    async readPendingBudgetRow({ close = false } = {}) {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const opt = this.page.locator(`xpath=${IL.intakeRevertBudgetOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();

        const dialog = this.page.locator(`xpath=${IL.revertBudgetDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(800);

        const empty = await dialog.getByText(IL.revertBudgetEmptyMsg, { exact: false })
            .waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false);
        if (empty) {
            console.log('[RevertBudget] dialog reports: no pending budget to revert');
            if (close) await this._closeRevertBudgetDialog(dialog);
            return { empty: true };
        }

        // Row layout: Budget Item Code | Transaction Value | Consumed Value |
        // Reverted Value | Pending Value | Rollback Value(input).
        const row = this.page.locator(`xpath=${IL.revertBudgetRow}`).first();
        await row.waitFor({ state: 'visible', timeout: 120000 });
        const cells = (await row.locator('td').allInnerTexts())
            .map(t => t.replace(/\s+/g, ' ').trim());
        const num = (t) => {
            const cleaned = (t || '').replace(/[^\d.-]/g, '');
            return cleaned === '' ? null : parseFloat(cleaned);
        };
        // Anchor on the LAST cell (Rollback input) and count back, so a leading
        // checkbox column — present here — cannot shift every field by one.
        const rollbackValue = num(await row.locator(`xpath=${IL.revertBudgetRollbackInput}`)
            .first().inputValue().catch(() => ''));
        const tail = cells.slice(-5);
        const out = {
            empty: false,
            raw: cells,
            transactionValue: num(tail[0]),
            consumed: num(tail[1]),
            reverted: num(tail[2]),
            pending: num(tail[3]),
            rollbackValue,
        };
        console.log(`[RevertBudget] transaction=${out.transactionValue} consumed=${out.consumed} `
            + `reverted=${out.reverted} pending=${out.pending} rollback=${out.rollbackValue}`);
        if (close) await this._closeRevertBudgetDialog(dialog);
        return out;
    }

    /**
     * More → Revert Pending Budget and try the bad inputs WITHOUT reverting
     * anything that sticks (EC-033). Observed 2026-12-10: above-pending is clamped
     * to the pending value, the minus sign is stripped, 0 is refused on Submit with
     * "Rollback value must be greater than 0 for all selected items", and an
     * unticked item disables Submit. Returns what each attempt did; leaves the
     * dialog closed.
     */
    async checkRevertDialogValidation() {
        const before = await this.readPendingBudgetRow();
        expect(before.empty, 'CXO has no pending budget to test the revert dialog with').toBeFalsy();
        const dialog = this.page.locator(`xpath=${IL.revertBudgetDialog}`).first();
        const row = this.page.locator(`xpath=${IL.revertBudgetRow}`).first();
        const input = row.locator(`xpath=${IL.revertBudgetRollbackInput}`).first();
        const submit = this.page.locator(`xpath=${IL.revertBudgetSubmit}`).first();
        await this.page.locator(`xpath=${IL.revertBudgetRemarks}`).first().fill('EC-033 validation check');

        const typed = async (v) => { await input.fill(String(v)); await this.page.waitForTimeout(800); return input.inputValue(); };
        const out = { pending: before.pending };
        out.overPending = await typed(before.pending + 1);
        out.negative = await typed(-5);

        await typed(0);
        await submit.click();
        const msg = this.page.getByText('Rollback value must be greater than 0', { exact: false }).first();
        out.zeroRefused = await msg.waitFor({ state: 'visible', timeout: 60000 }).then(() => true, () => false);
        out.zeroDialogStillOpen = await dialog.isVisible();

        await typed(1);
        await row.locator(`xpath=${IL.revertBudgetRowCheckbox}`).first().click();
        await this.page.waitForTimeout(800);
        out.submitEnabledUnticked = await submit.isEnabled();
        console.log(`[RevertBudget] validation → ${JSON.stringify(out)}`);
        await this._closeRevertBudgetDialog(dialog);
        return out;
    }

    async _closeRevertBudgetDialog(dialog) {
        const cancel = dialog.getByRole('button', { name: /Cancel|Close/i }).first();
        if (await cancel.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await cancel.click();
        else await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(600);
    }

    /** Re-open Revert Pending Budget and assert the full pending budget is gone
     *  ("No pending budget to revert") — proving the revert persisted. */
    async assertPendingBudgetReverted() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        await this.page.locator(`xpath=${IL.intakeRevertBudgetOption}`).first().click();

        const dialog = this.page.locator(`xpath=${IL.revertBudgetDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await expect(dialog.getByText(IL.revertBudgetEmptyMsg, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[RevertBudget] Verified: no pending budget remains after revert');
        // Close the dialog.
        const cancel = dialog.getByRole('button', { name: /Cancel|Close/i }).first();
        if (await cancel.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await cancel.click();
        else await this.page.keyboard.press('Escape');
    }

    // ── Intake – Activity Log (clock icon) ────────────────────────────────────

    async openActivityLog() {
        const clock = this.page.locator(`xpath=${IL.intakeActivityLogBtn}`).first();
        await clock.waitFor({ state: 'visible', timeout: 120000 });
        await clock.click();
        await this.page.locator(`xpath=${IL.intakeActivityLogTitle}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1200);
    }

    /** Assert the Activity Log contains each of the given strings (e.g. the two
     *  distinct reassignment reasons → proves both events were captured). */
    async assertActivityLogContains(texts) {
        const log = await this.page.locator('body').innerText();
        console.log('[Reassign] Activity Log (first 1200 chars):\n' + log.slice(log.indexOf('Activity Log'), log.indexOf('Activity Log') + 1200));
        for (const t of texts) {
            expect(log, `Activity Log should capture "${t}"`).toContain(t);
        }
    }

    // ── Intake – Negative / validation helpers ────────────────────────────────
    // The Intake create page does NOT navigate or toast on an invalid Submit.
    // Instead it stays on /intakes/create and renders:
    //   • per-section "N errors!" badges (e.g. Header Details "19 errors!")
    //   • once a section is expanded, red-bordered fields + "<field> is empty" text

    /** Click Submit WITHOUT handling the Workflow-Summary popup — for invalid
     *  forms that are expected to be rejected, so the test can assert badges. */
    async submitIntakeExpectingError() {
        await this.page.locator(IL.intakeSubmit).first().click();
        await this.page.waitForTimeout(1200);
    }

    async assertStillOnIntakeCreatePage() {
        await expect(this.page).toHaveURL(/\/intakes\/create/);
    }

    /** Assert the Workflow-Summary submission popup did NOT open (i.e. the
     *  invalid Submit was blocked client-side). */
    async assertNoIntakeSubmissionPopup() {
        await this.page.waitForTimeout(600);
        const proceed = this.page.locator(IL.intakeProceed).first();
        const open = await proceed.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false);
        expect(open, 'Workflow-Summary submission popup should not open').toBe(false);
    }

    /** Assert the given section shows its "N errors!" badge. Takes the first
     *  error badge that follows the section title, which is that section's own
     *  badge (un-flagged sections render no badge). */
    async assertIntakeSectionErrorBadge(section) {
        const badge = this.page.locator(
            `xpath=(//*[normalize-space(text())=${JSON.stringify(section)}]/following::span[contains(normalize-space(.),'error') and contains(normalize-space(.),'!')])[1]`
        ).first();
        await expect(badge).toBeVisible({ timeout: 120000 });
    }

    /** Intake mandatory dropdowns flagged invalid render a red (destructive)
     *  border on their trigger button — note this is a plain <button>, not the
     *  role="combobox" the CXO form uses. */
    intakeRedBorderedFields() {
        return this.page.locator('button[class*="border-destructive"]');
    }

    /** With the sections expanded, assert ≥ `min` mandatory fields show the red
     *  border AND ≥ `min` "<field> is empty" helper messages are visible. */
    async assertIntakeMandatoryFieldsFlagged(min = 15) {
        await this.intakeRedBorderedFields().first().waitFor({ state: 'visible', timeout: 120000 });
        const reds = await this.intakeRedBorderedFields().count();
        expect(reds, 'red-bordered mandatory fields').toBeGreaterThanOrEqual(min);
        const empties = this.page.getByText(/is empty$/i);
        const emptyCount = await empties.count();
        expect(emptyCount, '"<field> is empty" messages').toBeGreaterThanOrEqual(min);
        console.log(`[IntakeNeg] ${reds} red-bordered fields, ${emptyCount} "is empty" messages`);
    }

    // ── Intake – Title edge-case helpers ──────────────────────────────────────

    /** Replace the document title with `value` and read back what the textarea
     *  actually stored. */
    async typeIntakeTitle(value) {
        const el = this.page.locator(IL.intakeTitle).first();
        await el.click();
        await el.fill('');
        await el.fill(value);
        await this.page.waitForTimeout(300);
    }

    async getIntakeTitleValue() {
        return await this.page.locator(IL.intakeTitle).first().inputValue();
    }

    // ── Intake – Line-item numeric edge-case helpers ──────────────────────────

    /** Type into the (already-added) row's inline Qty editor and read back what
     *  it accepted BEFORE committing — used to prove the field strips the minus
     *  sign / non-numeric chars and accepts decimals while typing. Discards the
     *  edit (Escape) so the cell is left untouched for the next call. */
    async typeIntakeQtyAndRead(value) {
        return await this._typeNumericCellAndRead(IL.intakeItemQtyEmptyRow, value);
    }

    /** Same as above for the Suggested Price cell. */
    async typeIntakePriceAndRead(value) {
        return await this._typeNumericCellAndRead(IL.intakeItemSuggPrice, value);
    }

    async _typeNumericCellAndRead(cellLocator, value) {
        const cell = this.page.locator(cellLocator).first();
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(500);
        // Select any existing (committed) content, then type the new value so the
        // field's numeric masking applies to each keystroke.
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('Control+a');
        await this.page.keyboard.type(value);
        await this.page.waitForTimeout(300);
        // Read what the inline editor accepted BEFORE committing.
        const accepted = await this.page.evaluate(() => {
            const el = document.activeElement;
            return el && 'value' in el ? el.value : null;
        });
        // Commit with Tab (NOT Escape). Tab leaves the cell showing its value so a
        // subsequent click re-opens the editor reliably — Escape can leave the
        // cell in a state where the next click fails to re-enter edit mode.
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(400);
        return accepted;
    }

    /** Click Cancel on the create form, dismissing any "leave without saving"
     *  confirmation, then confirm the create page was left. */
    async cancelIntakeCreate() {
        await this.page.locator(L.cancelBtn).first().click();
        await this.page.waitForTimeout(1000);
        const leave = this.page.getByRole('button', { name: /Leave|Discard|Yes|Confirm|Ok/i }).first();
        if (await leave.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
            await leave.click();
            await this.page.waitForTimeout(800);
        }
        await expect(this.page).not.toHaveURL(/\/intakes\/create/, { timeout: 120000 });
    }

    // ── Save Intake code for downstream steps ────────────────────────────────

    async saveIntakeCode() {
        const url = this.page.url();

        const bodyText = await this.page.locator('body').textContent() ?? '';
        const codeMatch = bodyText.match(/INT[A-Z0-9\-]*\d+/i);
        const intakeCode = codeMatch ? codeMatch[0].trim() : null;

        const urlMatch = url.match(/\/intakes\/([^\/\?#]+)/);
        const intakeId = urlMatch ? urlMatch[1] : null;

        const displayCode = intakeCode || intakeId || 'unknown';

        console.log(`[Intake] Saving Intake code: ${displayCode}  |  URL: ${url}`);

        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedIntake = {
            code: displayCode,
            id:   intakeId,
            url:  url,
        };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');

        console.log(`[Intake] Saved to NSEFoundationData.json → savedIntake.code = "${displayCode}"`);
        return displayCode;
    }

    // ── Save CXO code for downstream steps ───────────────────────────────────

    async saveCxoCode() {
        const url = this.page.url();

        // Try to find a displayed CXO code on the page (e.g. "CXONSEF-00001")
        const bodyText = await this.page.locator('body').textContent() ?? '';
        const codeMatch = bodyText.match(/CXO[A-Z0-9\-]*\d+/i);
        const cxoCode = codeMatch ? codeMatch[0].trim() : null;

        // Extract numeric/UUID ID from the URL  e.g. /cxos/123  or /cxos/uuid-here
        const urlMatch = url.match(/\/cxos\/([^\/\?#]+)/);
        const cxoId = urlMatch ? urlMatch[1] : null;

        const displayCode = cxoCode || cxoId || 'unknown';

        console.log(`[CXO] Saving CXO code: ${displayCode}  |  URL: ${url}`);

        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedCxo = {
            code: displayCode,
            id:   cxoId,
            url:  url,
        };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');

        console.log(`[CXO] Saved to NSEFoundationData.json → savedCxo.code = "${displayCode}"`);
        return displayCode;
    }

    // ── Intake Listing → open saved Intake → Process → Send for Sourcing ─────

    // Reads savedIntake.code fresh from disk (the imported data object is stale
    // when the create test ran earlier in the same session and rewrote the JSON)
    getSavedIntakeCode() {
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        const code = current.savedIntake?.code;
        if (!code || code === 'unknown') {
            throw new Error('No savedIntake.code in NSEFoundationData.json — run the Intake create test first.');
        }
        return code;
    }

    // Reads savedCxo.code fresh from disk (the imported data object is stale
    // when the CXO create test ran earlier in the same session and rewrote the
    // JSON — using `data.savedCxo.code` selects the PREVIOUS run's CXO).
    getSavedCxoCode() {
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        const code = current.savedCxo?.code;
        if (!code || code === 'unknown') {
            throw new Error('No savedCxo.code in NSEFoundationData.json — run the CXO create test first.');
        }
        return code;
    }

    // Reads savedRequisition fresh from disk (same staleness reason as above)
    getSavedRequisition() {
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        const saved = current.savedRequisition;
        if (!saved?.url) {
            throw new Error('No savedRequisition in NSEFoundationData.json — run the Award test first.');
        }
        return saved;
    }

    // Reads savedSourcingEvent fresh from disk (same staleness reason as above)
    getSavedSourcingEvent() {
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        const saved = current.savedSourcingEvent;
        if (!saved?.code || saved.code === 'unknown') {
            throw new Error('No savedSourcingEvent.code in NSEFoundationData.json — run the Sourcing event test first.');
        }
        return saved;
    }

    async openSavedIntakeFromListing() {
        const code = this.getSavedIntakeCode();
        console.log(`[Intake] Searching listing for saved intake: ${code}`);

        // Reveal the hidden search input, search for the code
        const searchInput = this.page.locator(L.intakeListingSearchInput);
        if (!(await searchInput.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false))) {
            await this.page.locator(L.intakeListingSearchIcon).first().click();
            await searchInput.waitFor({ state: 'visible', timeout: 120000 });
        }
        await searchInput.fill(code);
        await searchInput.press('Enter');
        await this.page.waitForTimeout(2000);

        // Click the row whose Code column matches
        const row = this.page.locator(`xpath=${L.intakeRowByCode(code)}`).first();
        await row.waitFor({ state: 'visible', timeout: 120000 });
        const codeLink = row.locator('td:first-child a').first();
        if (await codeLink.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
            await codeLink.click();
        } else {
            await row.locator('td').first().click();
        }

        await this.page.waitForURL(/\/intakes\/[^\/]+/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        console.log(`[Intake] Opened intake ${code} → ${this.page.url()}`);
        return code;
    }

    async clickIntakeProcess() {
        const btn = this.page.locator(L.intakeProcessBtn).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        console.log('[Intake] Clicked Process button');
        await this.page.waitForTimeout(1500);
    }

    async clickSendForSourcing() {
        const option = this.page.locator(L.intakeSendForSourcingOption).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();
        console.log('[Intake] Clicked Send for Sourcing');
        await this.page.waitForTimeout(2000);
    }

    // ── New Sourcing Event page ───────────────────────────────────────────────

    async expandSourcingSections() {
        const btn = this.page.locator(`xpath=${L.sourcingExpandAllBtn}`);
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        console.log('[Sourcing] Expanded all sections');
        await this.page.waitForTimeout(1000);
    }

    // ── Sourcing Event — Event Information fields ─────────────────────────────

    async selectSourcingPaymentTerms() {
        const trigger = this.page.locator(`xpath=${L.sourcingPaymentTerms}`).first();
        await trigger.scrollIntoViewIfNeeded();
        let selected = false;
        while (!selected) {
            await this._openDropdown(trigger, { hasSearch: false });
            const opt = this.page.locator('[role="option"]').first();
            await opt.waitFor({ state: 'visible', timeout: 120000 });
            const optText = (await opt.textContent() ?? '').trim();
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(optText, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
        console.log('[Sourcing] Payment Terms selected');
    }

    /** A sourcing date that is never in the past. The fixture held fixed dates
     *  (technical bid due 2026-12-14) and on that day the server refused every
     *  RFX with 400 "Technical bid due date cannot be in the past" — and the UI
     *  showed nothing, the Workflow Summary just stayed open. Use the fixture
     *  date only while it is at least `daysAhead` days off, else today+daysAhead. */
    _sourcingDate(fixtureDate, daysAhead, { sameYear = false } = {}) {
        const d = new Date(`${serverToday()}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + daysAhead);
        // Same day, NEXT year (user, 2026-12-21) — except the auction flow, which
        // needs test-execution dates: it passes sameYear and gets today+daysAhead.
        if (sameYear) return d.toISOString().slice(0, 10);
        d.setUTCFullYear(d.getUTCFullYear() + 1);
        const min = d.toISOString().slice(0, 10);
        return fixtureDate && fixtureDate >= min ? fixtureDate : min;
    }

    async fillSourcingExpectedDeliveryDate(data, opts = {}) {
        const trigger = this.page.locator(`xpath=${L.sourcingExpectedDeliveryDate}`).first();
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(this._sourcingDate(data.sourcing.expectedDeliveryDate, 30, opts));
        console.log('[Sourcing] Expected Delivery Date filled');
    }

    async fillSourcingCommercialBidDueDate(data, opts = {}) {
        const trigger = this.page.locator(`xpath=${L.sourcingCommercialBidDueDate}`).first();
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(this._sourcingDate(data.sourcing.commercialBidDueDate, 8, opts));
        console.log('[Sourcing] Commercial Bid Due Date filled');
    }

    async fillSourcingTechnicalBidDueDate(data, opts = {}) {
        const trigger = this.page.locator(`xpath=${L.sourcingTechnicalBidDueDate}`).first();
        await trigger.scrollIntoViewIfNeeded();
        await trigger.click();
        await this._pickDate(this._sourcingDate(data.sourcing.technicalBidDueDate, 7, opts));
        console.log('[Sourcing] Technical Bid Due Date filled');
    }

    // ── Sourcing Event — Supplier Selection ───────────────────────────────────

    async addSourcingSupplier(data) {
        const addBtn = this.page.locator(`xpath=${L.sourcingAddSupplierBtn}`).first();
        await addBtn.scrollIntoViewIfNeeded();
        await addBtn.click();

        // Popup → search for the supplier
        const search = this.page.locator(`xpath=${L.sourcingSupplierSearch}`).first();
        await search.waitFor({ state: 'visible', timeout: 120000 });
        await search.fill(data.sourcing.supplierSearch);
        await this.page.waitForTimeout(1500);

        // Select the displayed option
        const option = this.page.locator(`xpath=${L.sourcingSupplierOption(data.sourcing.supplierSearch)}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();

        // Submit inside the popup
        const submit = this.page.locator(`xpath=${L.sourcingSupplierPopupSubmit}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log(`[Sourcing] Supplier "${data.sourcing.supplierSearch}" added`);
        await this.page.waitForTimeout(1500);
    }

    /**
     * Click the sourcing form's Submit and STOP at the Workflow Summary dialog.
     *
     * submitSourcingEvent() clicks Submit and immediately confirms the dialog,
     * which is right for building a chain and useless for scenario 18, where two
     * tabs must both sit on an OPEN dialog before either commits. Splitting the
     * two halves is what makes the race controllable.
     */
    async openSourcingWorkflowSummary() {
        const btn = this.page.locator(`xpath=${L.sourcingSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        const dlgSubmit = this.page.locator(
            `xpath=//*[@role='dialog']//button[normalize-space(.)='Submit']`).first();
        await dlgSubmit.waitFor({ state: 'visible', timeout: 120000 });
        console.log('[Sourcing] Workflow Summary open, holding at Submit');
    }

    /**
     * Commit the Workflow Summary. Returns what happened rather than throwing on
     * a refusal: in scenario 18 the LOSER of the race is expected to be rejected,
     * and an exception there would hide the message we are trying to read.
     */
    async clickWorkflowSummarySubmit(tag = '') {
        const dlgSubmit = this.page.locator(
            `xpath=//*[@role='dialog']//button[normalize-space(.)='Submit']`).first();
        const visible = await dlgSubmit.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
        if (!visible) {
            console.log(`[Sourcing]${tag} no Workflow Summary Submit to click`);
            return { clicked: false, reason: 'dialog not open' };
        }
        const enabled = await dlgSubmit.isEnabled().catch(() => null);
        try {
            await dlgSubmit.click({ timeout: 10000 });
            console.log(`[Sourcing]${tag} Workflow Summary Submit clicked (enabled=${enabled})`);
            return { clicked: true, enabled };
        } catch (e) {
            const why = e.message.split('\n')[0];
            console.log(`[Sourcing]${tag} Workflow Summary Submit click FAILED: ${why}`);
            return { clicked: false, enabled, reason: why };
        }
    }

    async submitSourcingEvent() {
        const btn = this.page.locator(`xpath=${L.sourcingSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        console.log('[Sourcing] Clicked Submit');

        // "Process Request" confirmation modal → Submit
        const confirmBtn = this.page.locator(`xpath=//div[@role='dialog']//button[normalize-space(.)='Submit']`).first();
        await confirmBtn.waitFor({ state: 'visible', timeout: 120000 });
        await confirmBtn.click();
        console.log('[Sourcing] Confirmed Process Request popup');
        // was a fixed 3s: popup closes, then the RFX save finishes
        await confirmBtn.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        await this._quiet('sourcing submit');
    }

    async _isSourcingPendingApproval(timeout = 3000) {
        return await this.page.locator(`xpath=${L.rfxPendingApprovalBadge}`).first()
            .waitFor({ state: 'visible', timeout: timeout }).then(() => true, () => false);
    }

    /**
     * Confirm the RFX has really LEFT Pending Approval, rather than inferring it
     * from a badge that has not rendered yet.
     *
     * The header is re-rendered after each approval, so there is a window where
     * no status badge exists at all. `!_isSourcingPendingApproval()` reads that
     * window as "approved" and the approval loop exits with the RFX still
     * pending — measured 2026-09-09: approveSourcingUntilReleased logged
     * "RFX live (not Pending Approval) after 1 approval(s)" for RFX-26-280,
     * which was still Pending Approval minutes later, and the chain then failed
     * at "Submit Quote not visible" with no clue as to why.
     *
     * So require a POSITIVE reading: reload, and only accept "left pending" when
     * some other status chip is actually on the page.
     */
    async _confirmSourcingLeftPendingApproval() {
        for (let i = 0; i < 3; i++) {
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(2500);
            if (await this._isSourcingPendingApproval(3000)) return false;
            const chip = await this.readV4StatusChip({ timeoutMs: 15000 }).catch(() => '');
            if (chip && chip !== 'Pending Approval') {
                console.log(`[Sourcing] confirmed status "${chip}" — no longer Pending Approval`);
                return true;
            }
            console.log(`[Sourcing] no status chip rendered yet — re-checking (${i + 1}/3)...`);
        }
        console.log('[Sourcing] could not read any status chip; treating as STILL pending');
        return false;
    }

    // After "Send for Sourcing" submit, the RFX header shows a "Pending Approval"
    // badge plus a direct Approve button (same shape as the CXO flow). It only
    // goes live (suppliers can Submit Quote) once approved. Mirror the CXO pattern:
    // each round, stop when no longer Pending Approval; otherwise find Approve
    // (reloading if stale), and if it never shows, reassign the approver to NSEF
    // Support Admin and retry, then approve.
    async approveSourcingUntilReleased(comments = 'Approved by automation') {
        const maxStages = 10;
        for (let i = 0; i < maxStages; i++) {
            if (!(await this._isSourcingPendingApproval(2000))
                    && await this._confirmSourcingLeftPendingApproval()) {
                console.log(`[Sourcing] RFX live (not Pending Approval) after ${i} approval(s).`);
                return;
            }

            let visible = await this._waitForApproveButton({
                tag: 'Sourcing',
                stopWhen: async () => !(await this._isSourcingPendingApproval(1000)),
            });

            if (!visible) {
                if (!(await this._isSourcingPendingApproval(1000))) {
                    console.log(`[Sourcing] RFX live after ${i} approval(s).`);
                    return;
                }
                console.log('[Sourcing] Approve button missing — reassigning approver to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'Sourcing'))) {
                    console.log('[Sourcing] Reassign unavailable — stopping approval loop.');
                    break;
                }
                visible = await this._waitForApproveButton({
                    tag: 'Sourcing',
                    stopWhen: async () => !(await this._isSourcingPendingApproval(1000)),
                });
                if (!visible) {
                    console.log('[Sourcing] Still no Approve button after reassign — stopping.');
                    break;
                }
            }

            console.log(`[Sourcing] Approving stage ${i + 1}...`);
            await this._clickApproveWithComments(comments);
        }
    }

    // ── Quote Request (RFX) — navigation ──────────────────────────────────────

    async hoverSourcingTab() {
        const tab = this.page.locator(`xpath=${L.sourcingNavTab}`).first();
        await tab.waitFor({ state: 'visible', timeout: 120000 });
        await tab.hover();
        await this.page.waitForTimeout(800);
    }

    async clickQuoteRequestMenu() {
        const item = this.page.locator(`xpath=${L.quoteRequestMenuItem}`).first();
        await item.waitFor({ state: 'visible', timeout: 120000 });
        await item.click();
        await this.page.waitForURL(/\/quote-requests/, { timeout: 120000 });
        // Listing shows a "Checking permissions..." loader before rendering
        await this.page.locator('table').first().waitFor({ state: 'visible', timeout: 120000 });
        console.log('[Quote] On Quote Request listing page');
    }

    async openSavedSourcingEventFromListing() {
        const { code } = this.getSavedSourcingEvent();
        console.log(`[Quote] Searching quote requests for: ${code}`);

        const searchInput = this.page.locator(`xpath=${L.quoteRequestSearchInput}`).first();
        await searchInput.waitFor({ state: 'visible', timeout: 120000 });
        await searchInput.fill(code);
        await searchInput.press('Enter');
        await this._quiet('RFX search'); // was a fixed 2s: let the search results land

        // Click the matching row
        const row = this.page.locator(`xpath=${L.quoteRequestRowByCode(code)}`).first();
        await row.waitFor({ state: 'visible', timeout: 120000 });
        const link = row.locator('a').first();
        if (await link.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
            await link.click();
        } else {
            await row.locator('td').first().click();
        }

        await this.page.waitForURL(/\/quote-requests\/[^\/]+/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        console.log(`[Quote] Opened sourcing event ${code} → ${this.page.url()}`);
        return code;
    }

    // ── RFX — Submit Commercial Quote ─────────────────────────────────────────

    async clickSupplierSubmitQuote() {
        const btn = this.page.locator(`xpath=${L.rfxSubmitQuoteBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        console.log('[Quote] Clicked Submit Quote on supplier');
        await this.page.waitForTimeout(800);
    }

    async clickCommercialQuoteOption() {
        const opt = this.page.locator(`xpath=${L.rfxCommercialQuoteOption}`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        console.log('[Quote] Selected Commercial Quote');
        await this.page.waitForTimeout(2500);
    }

    /**
     * Select one or more currencies in the Event Information "Currencies" field.
     *
     * This is what makes scenario 20 provable at all: the base-currency toggle
     * can only change a figure when the quote currency differs from the base
     * currency. An RFX restricted to INR (the base) can never show a conversion,
     * so the RFX must be created allowing INR *and* USD, then quoted in USD.
     *
     * The control is a multi-select, so the menu stays open between picks and
     * each wanted currency is clicked in turn. Selection state renders as a
     * lucide-check, not aria-selected, so the result is verified by the trigger
     * label changing rather than by reading aria.
     *
     * @param {string[]} currencies e.g. ['INR - Indian Rupee', 'USD - US Dollar']
     */
    async selectSourcingCurrencies(currencies) {
        const trigger = this.page.locator(`xpath=${L.sourcingCurrenciesField}`).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.scrollIntoViewIfNeeded();
        const before = (await trigger.innerText().catch(() => '')).trim();

        // The options TOGGLE. The field is pre-populated with the transaction's
        // currency (INR), so clicking INR blindly DESELECTS it and the RFX ends
        // up USD-only — observed live 2026-09-04: 'INR - Indian Rupee' -> 'USD -
        // US Dollar' when both were asked for. So click only what is missing,
        // judged from the trigger label rather than aria-selected (which reads
        // "false" even for the selected row).
        const already = c => before.includes(c) || before.includes(c.split(' - ')[0]);
        const toClick = currencies.filter(c => !already(c));
        const kept = currencies.filter(already);
        if (kept.length) console.log(`[SOURCING] already selected, not re-clicking: ${kept.join(', ')}`);

        if (toClick.length) {
            await trigger.click();
            await this.page.waitForTimeout(800);

            for (const currency of toClick) {
                const search = this.page.locator('[placeholder="Search..."]').last();
                if (await search.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
                    await search.fill(currency.split(' - ')[0]);
                    await this.page.waitForTimeout(500);
                }
                const opt = this.page.locator(`xpath=${L.currencyMultiOption(currency)}`).first();
                await opt.waitFor({ state: 'visible', timeout: 120000 });
                await opt.click();
                await this.page.waitForTimeout(500);
            }
        }

        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(600);
        const after = (await trigger.innerText().catch(() => '')).trim();
        console.log(`[SOURCING] Currencies: "${before}" -> "${after}" (wanted ${currencies.join(', ')})`);

        // The trigger summarises rather than listing every pick, so three shapes
        // all mean success (all observed or plausible on this widget):
        //   "INR - Indian Rupee\n+1"  → first item plus N more  ← what it actually renders
        //   "2 selected"               → a bare count
        //   "INR - Indian Rupee, USD"  → the full list
        const codes = currencies.map(c => c.split(' - ')[0]);
        const listsAll = codes.every(code => after.includes(code));
        const countsAll = new RegExp(`\\b${codes.length}\\b`).test(after);
        // "+N" means N MORE beyond the one shown, so the total is 1 + N.
        const plus = after.match(/\+\s*(\d+)/);
        const plusAll = !!plus && (1 + Number(plus[1])) >= codes.length;
        if (!listsAll && !countsAll && !plusAll) {
            throw new Error(
                `Currencies field shows "${after}" — expected all of ${codes.join(', ')}. `
                + `The options toggle, so a currency that was already selected must not be re-clicked.`);
        }
        return { before, after };
    }

    async selectQuotePreferredCurrency(data, currencyOverride = null) {
        // Override lets a multi-currency RFX be quoted in USD without mutating
        // the shared fixture (see the shared-fixture hazard note in the repo).
        const wanted = currencyOverride || data.sourcing.preferredCurrency;
        const trigger = this.page.locator(`xpath=${L.quotePreferredCurrency}`).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.scrollIntoViewIfNeeded();
        let selected = false;
        while (!selected) {
            await trigger.click();
            await this.page.waitForTimeout(500);
            // Some currency dropdowns have a search box, some don't
            const searchBox = this.page.locator('[placeholder="Search..."]').last();
            if (await searchBox.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
                await searchBox.fill(wanted);
                await this.page.waitForTimeout(400);
            }
            const opt = this.page.locator(`xpath=//div[@role='option'][contains(normalize-space(.),'${wanted}')]`).first();
            if (!(await opt.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false))) {
                await this.page.keyboard.press('Escape');
                await this.page.waitForTimeout(300);
                continue;
            }
            await opt.click();
            await this.page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 0, { timeout: 3000 }).catch(() => {});
            try { await expect(trigger).toContainText(wanted, { timeout: 120000 }); selected = true; } catch { await this.page.waitForTimeout(300); }
        }
        console.log(`[Quote] Preferred Currency set to ${wanted}`);
    }

    async fillQuoteUnitRate(data) {
        // Editable cell in the quote item grid — click to activate, then type.
        // Verify the value actually landed; retry if the grid swallowed the input.
        const cell = this.page.locator(L.quoteUnitRateCell).first();
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.scrollIntoViewIfNeeded();

        for (let attempt = 0; attempt < 3; attempt++) {
            await cell.click();
            await this.page.waitForTimeout(500);
            await waitForEditorFocus(this.page);
            await this.page.keyboard.type(data.sourcing.unitRate);
            await this.page.keyboard.press('Tab');
            await this.page.waitForTimeout(800);

            const cellText = (await cell.textContent() ?? '').replace(/[,\s]/g, '');
            if (cellText.includes(data.sourcing.unitRate)) {
                console.log(`[Quote] Unit Rate filled: ${data.sourcing.unitRate}`);
                return;
            }
            console.log(`[Quote] Unit Rate not registered (cell shows "${cellText}") — retrying...`);
        }
        throw new Error(`Unit Rate "${data.sourcing.unitRate}" was not entered into the quote grid`);
    }

    async submitQuote() {
        const btn = this.page.locator(`xpath=${L.quoteSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        console.log('[Quote] Clicked Submit Quote');

        // Confirmation popup, if any
        const confirmBtn = this.page.locator(`xpath=//div[@role='dialog']//button[contains(normalize-space(.),'Submit') or normalize-space(.)='Confirm' or normalize-space(.)='Yes']`).first();
        if (await confirmBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await confirmBtn.click();
            console.log('[Quote] Confirmed quote submission popup');
        }

        // Wait for the quote form to actually close (submission processed and
        // navigated back to the RFX view) before any status checks/reloads —
        // reloading the form mid-submission cancels it
        const formBtn = this.page.locator(`xpath=${L.quoteSubmitBtn}`).first();
        await formBtn.waitFor({ state: 'hidden', timeout: 60000 })
            .then(() => console.log('[Quote] Quote form closed — submission processed'))
            .catch(() => console.log('[Quote] Quote form still open after 45s'));
        await this.page.waitForTimeout(2000);
    }

    async assertSourcingStatusQuoted() {
        // Status may need a reload to reflect.
        //
        // The reload is GUARDED: submitting the quote leaves the app mid-navigation
        // back to the RFX view, and a reload issued into that window dies with
        // "page.reload: net::ERR_ABORTED; maybe frame was detached?" — which killed
        // scenario 1 on 2026-09-10 right after a quote that had in fact succeeded.
        // Every reload in this file sits in a retry/refresh context with a re-check
        // after it, so a failed reload should cost one iteration, never the chain.
        // The expect() below is still the real assertion.
        for (let i = 0; i < 4; i++) {
            const quoted = await this.page.locator(`xpath=${L.quotedStatusBadge}`).first()
                .waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
            if (quoted) {
                console.log('[Quote] Sourcing status is Quoted');
                return;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(2000);
        }
        await expect(this.page.locator(`xpath=${L.quotedStatusBadge}`).first()).toBeVisible({ timeout: 120000 });
    }

    // ── RFX — Reject during the approval workflow ─────────────────────────────
    // A submitted sourcing event sits at Pending Approval with a header Reject
    // button (same v4 header as CXO/Intake). The reject dialog needs a comment
    // before its Reject confirm enables. If the Reject button is missing (step
    // assigned to another approver) reassign to NSEF Support Admin and retry.
    async rejectRfx(reason = 'Rejected by automation') {
        const rejectBtn = this.page.locator(`xpath=${IL.intakeRejectBtn}`).first();

        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt++) {
            await this.page.waitForTimeout(1500);
            if (await rejectBtn.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { ready = true; break; }
            if (attempt < 2) {
                console.log(`[RFX] Reject button not visible — reloading (${attempt + 1}/2)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                continue;
            }
            if (attempt === 2) {
                console.log('[RFX] Reassigning approver to NSEF Support Admin so Reject is available...');
                await this.reassignWorkflowApprover('Reassigned for automated testing', 'RFX');
                continue;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        await rejectBtn.waitFor({ state: 'visible', timeout: 120000 });
        await rejectBtn.click();

        const comments = this.page.locator(IL.intakeApproveComments).first();
        await comments.waitFor({ state: 'visible', timeout: 120000 });
        await comments.fill(reason);

        const confirm = this.page.locator(`xpath=${IL.intakeRejectConfirm}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log('[RFX] Reject submitted');
        await this.page.waitForTimeout(2000);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    async assertSourcingStatusRejected() {
        await expect(this.page.locator(`xpath=${IL.intakeStatusRejected}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── RFX — Edit a Rejected RFX and resubmit ────────────────────────────────
    // A Rejected RFX is editable via More → Edit (it drops back to an editable
    // Draft form, pre-filled with the prior values). Resubmitting re-triggers the
    // approval workflow; the caller then approves it to live/Released.
    async editAndResubmitRejectedRfx() {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const editOpt = this.page.locator(`xpath=//*[@role='menuitem'][normalize-space(.)='Edit']`).first();
        await editOpt.waitFor({ state: 'visible', timeout: 120000 });
        await editOpt.click();

        await this.page.waitForURL(/\/quote-requests\/[^\/]+\/edit/, { timeout: 15000 }).catch(() => {});
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForTimeout(2500);

        // The form is pre-filled and valid → resubmit as-is (Submit + the
        // "Process Request" confirmation popup, same as a fresh sourcing event).
        await this.submitSourcingEvent();
        await this.page.waitForTimeout(2000);
        console.log('[RFX] Rejected RFX edited & resubmitted → Pending Approval');
    }

    async assertSourcingStatusReleased() {
        // A live/approved RFX no longer shows the Pending Approval badge; its
        // header status reads Released (accept Live/Active/Published as synonyms).
        await expect(this.page.locator(
            `xpath=//*[normalize-space(text())='Released' or normalize-space(text())='Live' or normalize-space(text())='Active' or normalize-space(text())='Published']`
        ).first()).toBeVisible({ timeout: 120000 });
    }

    // ── RFX — More → Foreclose ────────────────────────────────────────────────

    async forecloseRfx(data) {
        // More dropdown
        const moreBtn = this.page.locator(`xpath=${L.rfxMoreBtn}`).first();
        await moreBtn.waitFor({ state: 'visible', timeout: 120000 });
        await moreBtn.click();
        await this.page.waitForTimeout(800);

        // Foreclose option — absent when the RFX is already foreclosed (re-runs)
        const foreclose = this.page.locator(`xpath=${L.rfxForecloseOption}`).first();
        if (!(await foreclose.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false))) {
            console.log('[Award] Foreclose option not available — already foreclosed, skipping.');
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(500);
            return;
        }
        await foreclose.click();
        console.log('[Award] Clicked Foreclose');
        await this.page.waitForTimeout(1000);

        // Reason → Submit
        const reason = this.page.locator(`xpath=${L.rfxForecloseReasonField}`).first();
        await reason.waitFor({ state: 'visible', timeout: 120000 });
        await reason.fill(data.sourcing.forecloseReason);

        const submit = this.page.locator(`xpath=${L.rfxForecloseSubmitBtn}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log('[Award] Foreclose submitted');
        // was a fixed 3s: dialog closes, then the foreclose finishes
        await submit.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        await this._quiet('foreclose');
    }

    // ── RFX — Award flow ──────────────────────────────────────────────────────

    async clickAnalysisTab() {
        // The Analysis tab content can hang on its loading spinner — wait for
        // the Award button to render, reloading and re-clicking the tab if stuck
        for (let attempt = 0; attempt < 3; attempt++) {
            const tab = this.page.locator(`xpath=${L.rfxAnalysisTab}`).first();
            await tab.waitFor({ state: 'visible', timeout: 120000 });
            await tab.click();
            await this.page.waitForTimeout(2000);

            const rendered = await this.page.locator(`xpath=${L.rfxAwardBtn}`).first()
                .waitFor({ state: 'visible', timeout: 30000 })
                .then(() => true).catch(() => false);
            if (rendered) {
                console.log('[Award] On Analysis tab');
                return;
            }
            console.log(`[Award] Analysis tab stuck loading — reloading (${attempt + 1}/3)...`);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        throw new Error('Analysis tab content did not load (Award button never appeared)');
    }

    async clickAwardButton() {
        const btn = this.page.locator(`xpath=${L.rfxAwardBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        console.log('[Award] Clicked Award');
        await this._quiet('award form'); // was a fixed 2s: the award form loads its quantities
    }

    async fillAllocatedQuantity() {
        // Read the Pending Awarded Quantity from the table, type it into the
        // Allocated Quantity cell (grid-style: click → type → Tab → verify)
        const pendingCell = this.page.locator(L.awardPendingQtyCell).first();
        await pendingCell.waitFor({ state: 'visible', timeout: 120000 });
        const pendingText = (await pendingCell.textContent() ?? '').trim();
        const qty = String(parseFloat(pendingText.replace(/[^\d.]/g, '')));
        console.log(`[Award] Pending Awarded Quantity: "${pendingText}" → entering ${qty}`);

        const cell = this.page.locator(L.awardAllocatedQtyCell).first();
        await cell.scrollIntoViewIfNeeded();
        for (let attempt = 0; attempt < 3; attempt++) {
            await cell.click();
            await this.page.waitForTimeout(500);
            await waitForEditorFocus(this.page);
            await this.page.keyboard.type(qty);
            await this.page.keyboard.press('Tab');
            await this.page.waitForTimeout(800);

            const cellText = (await cell.textContent() ?? '').replace(/[,\s]/g, '');
            if (cellText.includes(qty)) {
                console.log(`[Award] Allocated quantity filled: ${qty}`);
                return;
            }
            console.log(`[Award] Allocated qty not registered (cell shows "${cellText}") — retrying...`);
        }
        throw new Error('Allocated Quantity was not entered into the award grid');
    }

    /** Award EVERY line: fill each row's Allocated Quantity with its Pending
     *  Awarded Quantity. fillAllocatedQuantity only does row 1, which left a
     *  two-line RFX "Partially Awarded" (EC-093, 2026-12-11). Returns the count. */
    async fillAllocatedQuantityAllRows() {
        const pending = this.page.locator(L.awardPendingQtyCell);
        await pending.first().waitFor({ state: 'visible', timeout: 120000 });
        const n = await pending.count();
        let filled = 0;
        for (let i = 0; i < n; i++) {
            const qty = String(parseFloat(((await pending.nth(i).textContent()) ?? '').replace(/[^\d.]/g, '')));
            const cell = this.page.locator(L.awardAllocatedQtyCell).nth(i);
            // The grid can hold a HIDDEN extra copy of a row (EC093, 2026-12-18:
            // 2 real rows filled, then scrollIntoView waited 60s on an invisible
            // 3rd). Skip a cell that never becomes visible once real rows are done.
            // The real rows come first; the hidden copies follow (EC093 rerun: 2 real,
            // then 15+ hidden). So the first hidden cell after a filled row ends the
            // list — waiting on each hidden one cost 15s apiece.
            const visible = await cell.waitFor({ state: 'visible', timeout: filled > 0 ? 3000 : 15000 })
                .then(() => true, () => false);
            if (!visible && filled > 0) {
                console.log(`[Award] row ${i + 1}+: allocated-qty cells are hidden (not real rows) — ${filled} real row(s) filled`);
                break;
            }
            await cell.scrollIntoViewIfNeeded();
            let ok = false;
            for (let attempt = 0; attempt < 3 && !ok; attempt++) {
                await cell.click();
                await this.page.waitForTimeout(500);
                await waitForEditorFocus(this.page);
                await this.page.keyboard.type(qty);
                await this.page.keyboard.press('Tab');
                await this.page.waitForTimeout(800);
                ok = ((await cell.textContent()) ?? '').replace(/[,\s]/g, '').includes(qty);
            }
            if (!ok) throw new Error(`Allocated Quantity was not entered on award row ${i + 1}`);
            console.log(`[Award] row ${i + 1}: allocated ${qty}`);
            filled++;
        }
        return filled;
    }

    // ── Award justification fields (sheet scenario 21) ───────────────────────
    //
    // Resolve a section row by its LABEL and return its internal row index. The
    // label sits in that row's `_product` cell. Never use the visible "#" column:
    // on RFX 1468 "Initial Quote Remarks" displayed as #11 but its cells are
    // cell_12_*, so a number read off the screen addresses the wrong row.
    /**
     * Dump everything about the New Award page's attachment section.
     *
     * Scenario 59 needs to upload into 4 attachment fields there, and the page
     * is the same one-big-grid layout as the justification rows (see
     * awardRowLabelCells) - so the fields may be grid ROWS, or a separate
     * attachments block like SAPP's, or plain file inputs. Guessing costs a
     * ~6 min chain build per wrong guess, so the first run reports the truth.
     */
    /**
     * Scroll the award page (and its inner scroller) to the bottom so the
     * virtualised rows below the fold actually mount.
     *
     * This is not cosmetic: before scrolling the page exposes 6 file inputs and
     * ONE "Attachments" row, which reads as a single multi-file control. After
     * scrolling it exposes 21 inputs and the real Attachment section -
     * Commercial Comparison / Vendor Quotes / Justification / Others (verified
     * live 2026-09-11). Enumerating without scrolling describes a page that has
     * not finished existing.
     */
    async scrollAwardPageToBottom(passes = 14) {
        for (let i = 0; i < passes; i++) {
            await this.page.evaluate(() => {
                window.scrollBy(0, window.innerHeight * 0.9);
                const sc = [...document.querySelectorAll('*')]
                    .filter(e => e.scrollHeight > e.clientHeight + 80 && e.clientHeight > 200)
                    .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
                if (sc) sc.scrollTop += sc.clientHeight * 0.9;
            });
            await this.page.waitForTimeout(800);
        }
        await this.page.waitForTimeout(2000);
    }

    /**
     * Award grid rows that actually hold a file input, as {row, label}.
     *
     * Resolving by label ALONE is unsafe here: the award page has TWO rows
     * called "Justification" - a text row in the main grid and an attachment row
     * in the Attachment section - so findAwardRowByLabel('Justification') would
     * match whichever came first and upload into the wrong place.
     */
    async listAwardAttachmentRows() {
        const rows = await this.page.evaluate(() => {
            const out = [];
            for (const td of document.querySelectorAll('td[id$="_product"]')) {
                const idx = td.id.match(/cell_(\d+)_/)?.[1];
                if (!idx) continue;
                const inputs = document.querySelectorAll(`td[id^="cell_${idx}_"] input[type=file]`).length;
                if (!inputs) continue;
                out.push({ row: idx, label: (td.innerText || '').replace(/\s+/g, ' ').trim(), inputs });
            }
            return out;
        });
        console.log(`[Award] attachment rows: ${JSON.stringify(rows)}`);
        return rows;
    }

    /**
     * Upload one file into a named award attachment field.
     *
     * Each such row carries 5 inputs - one real and four in ZERO-WIDTH mirror
     * cells (the quirk documented on awardRowLabelCells). setInputFiles works on
     * the hidden input directly, verified live, so there is no file-chooser
     * dance here; the assertion is the cell's own count text, because the page
     * never renders the filename.
     */
    async uploadAwardAttachment(label, filePath) {
        const rows = await this.listAwardAttachmentRows();
        const match = rows.find(r => r.label.toLowerCase() === label.toLowerCase());
        if (!match) {
            throw new Error(`[Award] no attachment field "${label}". Fields present: `
                + JSON.stringify(rows.map(r => r.label)));
        }
        const input = this.page.locator(`td[id^="cell_${match.row}_"] input[type=file]`).first();

        // The cell flips to "Upload 1 File" IMMEDIATELY, while the real upload is
        // still in flight: the app presigns (POST helpers/generate-upload-url)
        // and then PUTs the bytes to S3, which lands 3-6s later. Waiting a flat
        // 3.5s and asserting on that optimistic label is why run 3 submitted an
        // award that ended up holding "No files" - the label lied, and the test
        // believed it. Wait for the S3 PUT itself.
        const putDone = this.page.waitForResponse(
            r => r.request().method() === 'PUT' && /amazonaws\.com/.test(r.url()),
            { timeout: 120000 });
        await input.setInputFiles(filePath, { timeout: 120000 });
        const put = await putDone;
        expect(put.status(), `the S3 upload for "${label}" returned ${put.status()}`)
            .toBeLessThan(300);
        await this.page.waitForTimeout(1500);

        const cellText = await this.page.evaluate((r) => {
            const c = [...document.querySelectorAll(`td[id^="cell_${r}_"]`)]
                .find(x => x.getBoundingClientRect().width > 0 && x.querySelector('input[type=file]'));
            return c ? (c.innerText || '').replace(/\s+/g, ' ').trim() : '';
        }, match.row);

        expect(cellText, `"${label}" should report an uploaded file after setInputFiles; `
            + `the cell reads "${cellText}"`).toMatch(/\d+\s*File/i);
        console.log(`[Award] ${label} <- ${path.basename(filePath)} (cell now "${cellText}")`);
        return cellText;
    }

    /**
     * Which of `names` appear anywhere on the current page, after scrolling so
     * virtualised content mounts. Used to prove the award's attachments carried
     * through to the PR and the PRC.
     */
    /**
     * Look for `names` across every tab of a detail page, scrolling each.
     *
     * Scenario 59's PR/PRC pages are v3 and split across Overview / Process /
     * Transactions, so a body scan of whichever tab happens to be open proves
     * nothing about the others.
     */
    /**
     * Attachment sections on a v3 detail page (PR / PRC), as {label, value}.
     *
     * Filenames are NOT usable as evidence here: the award grid, the award
     * detail page and the PR all render a COUNT ("1 File") or an empty state
     * ("No Attachments.", "No Attachment Added") and never the filename -
     * verified live 2026-09-11. Four scenario-59 runs asserted on filenames and
     * so could not have passed whatever the app did.
     */
    async readAttachmentSections() {
        await this.scrollAwardPageToBottom(10);
        const sections = await this.page.evaluate(() => {
            const out = [];
            const RE = /(award attachment|justification att|attachments?)\b/i;
            for (const e of document.querySelectorAll('div,section,p,td')) {
                if (e.children.length > 4) continue;
                const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
                if (!t || t.length > 200 || !RE.test(t)) continue;
                out.push(t);
            }
            return [...new Set(out)];
        });
        const counts = await this.page.evaluate(() =>
            (document.body.innerText.match(/\d+\s*Files?\b/g) || []));
        console.log(`[Attach] ${this.page.url()}\n  sections: ${JSON.stringify(sections)}\n  counts: ${JSON.stringify(counts)}`);
        return { sections, counts, hasAny: counts.length > 0 };
    }

    /**
     * Every attachment field on a v3 detail page, as {label, value, index} -
     * one entry per OCCURRENCE, duplicates included.
     *
     * Duplicate labels are the point. The award grid carries two rows called
     * "Justification" (a text row and the attachment row), and QA reports the PR
     * carries TWO "Justification Att." fields (2026-09-11). Anything that
     * resolves a field by label alone reads whichever comes first - so a
     * carry-forward that landed in the second one looks missing, and a
     * whole-page "any files?" check hides the difference entirely.
     */
    /**
     * For each expected field label, the attachment value shown beside it:
     * a count ("1 File") or an empty state ("No Attachments.").
     *
     * Targeted by label rather than by scanning for attachment-ish elements: the
     * previous version exact-matched element text and returned [] on a PR whose
     * sections a manual probe could plainly see, because the DOM nests the label
     * and its value differently per page. This climbs a few levels from the
     * label to find whichever of the two it sits with.
     *
     * Labels differ between pages - the award calls it "Justification", the PR
     * calls it "Justification Att." (QA, 2026-09-11) - so callers pass the list
     * that belongs to the page they are on.
     */
    async readAttachmentFieldValues(labels) {
        await this.scrollAwardPageToBottom(10);
        const rows = await this.page.evaluate((wanted) => {
            const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
            const VALUE = /(\d+\s*Files?\b)|No Attachments?\.?|No Attachment Added|No files/i;
            const out = [];
            for (const label of wanted) {
                let value = null, ctx = null;
                const cands = [...document.querySelectorAll('div,td,p,span,label')]
                    .filter(e => {
                        const t = norm(e.innerText).toLowerCase();
                        return t.startsWith(label.toLowerCase()) && t.length < 300;
                    })
                    .sort((a, b) => norm(a.innerText).length - norm(b.innerText).length);
                for (const e of cands) {
                    let n = e;
                    for (let k = 0; k < 4 && n; k++, n = n.parentElement) {
                        const t = norm(n.innerText);
                        // The value must be ADJACENT to the label. Without this
                        // cap the climb reaches a page-level container and
                        // matches an empty state (or a count) belonging to some
                        // other field entirely - observed 2026-09-11, where
                        // "Commercial Comparison" was reported "No Attachments."
                        // from a block beginning "Company National Stock
                        // Exchange Foundation Subject ...". That reads as a
                        // finding and is noise.
                        if (t.length > 220) break;
                        const m = t.match(VALUE);
                        if (m) { value = m[0]; ctx = t.slice(0, 140); break; }
                    }
                    if (value) break;
                }
                out.push({ label, value, ctx });
            }
            return out;
        }, labels);
        console.log(`[Attach] ${this.page.url()}\n  ${rows.map(r => `${r.label} = ${r.value ?? 'NOT FOUND'}`).join('\n  ')}`);
        return rows;
    }

    async readAttachmentFields() {
        await this.scrollAwardPageToBottom(10);
        const fields = await this.page.evaluate(() => {
            const LABEL = /^(award attachment|justification att\.?|commercial comparison|vendor quotes|justification|others|attachments?)$/i;
            const out = [];
            for (const e of document.querySelectorAll('div,td,p,span')) {
                if (e.children.length > 2) continue;
                const label = (e.innerText || '').replace(/\s+/g, ' ').trim();
                if (!LABEL.test(label)) continue;
                // the value is the nearest following text that states a count or
                // an empty state
                let value = '';
                const scope = e.parentElement?.innerText || '';
                const m = scope.replace(/\s+/g, ' ')
                    .match(/(\d+\s*Files?\b|No Attachments?\.?|No Attachment Added|No files)/i);
                if (m) value = m[1];
                out.push({ label, value });
            }
            // de-dup identical label+value pairs that come from nested wrappers,
            // but KEEP genuine repeats by numbering them
            const seen = new Map();
            return out.map(o => {
                const k = `${o.label}||${o.value}`;
                const n = (seen.get(k) ?? 0);
                seen.set(k, n + 1);
                return { ...o, occurrence: n };
            }).filter(o => o.occurrence === 0 || o.value);
        });
        console.log(`[Attach] fields on ${this.page.url()}:\n  ${JSON.stringify(fields)}`);
        return fields;
    }

    async findFilenamesAcrossTabs(names, { tabs = ['Overview', 'Process', 'Transactions'] } = {}) {
        const seen = new Set();
        for (const tabName of tabs) {
            const tab = this.page.locator(
                `xpath=//*[@role='tab' or @data-slot='tabs-trigger'][normalize-space(.)='${tabName}']`).first();
            if (await tab.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                await tab.click().catch(() => {});
                await this.page.waitForTimeout(3500);
            } else {
                continue;
            }
            const hits = await this.findFilenamesOnPage(names);
            hits.forEach(h => seen.add(h));
            if (seen.size === names.length) break;
        }
        const found = [...seen];
        console.log(`[Attach] across tabs -> ${found.length}/${names.length}: ${JSON.stringify(found)}`);
        return found;
    }

    async findFilenamesOnPage(names) {
        await this.scrollAwardPageToBottom(10);
        const body = await this.page.evaluate(() => document.body.innerText);
        const found = names.filter(n => body.includes(n));
        console.log(`[Attach] on ${this.page.url()} -> found ${found.length}/${names.length}: ${JSON.stringify(found)}`);

        // Finding nothing is ambiguous: wrong page, not-yet-mounted content, or a
        // page that shows a COUNT instead of filenames (the award page does
        // exactly that). Report what attachment-ish content IS there so the next
        // run is informed rather than another blind guess.
        if (!found.length) {
            const diag = await this.page.evaluate(() => ({
                fileishLinks: [...document.querySelectorAll('a')]
                    .map(e => (e.innerText || '').trim())
                    .filter(t => /\.(pdf|png|jpe?g|xlsx?|docx?|csv|txt)$/i.test(t)).slice(0, 10),
                attachText: [...new Set([...document.querySelectorAll('*')]
                    .filter(e => !e.children.length && /attach|upload|\bfiles?\b/i.test(e.innerText || ''))
                    .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()))].slice(0, 15),
                tabs: [...document.querySelectorAll('[role="tab"],[data-slot="tabs-trigger"]')]
                    .map(e => (e.innerText || '').trim()).filter(Boolean).slice(0, 12),
            }));
            console.log(`[Attach] nothing matched — page diagnostics: ${JSON.stringify(diag)}`);
        }
        return found;
    }

    async dumpAwardAttachmentSection() {
        const info = await this.page.evaluate(() => {
            const txt = (e) => (e.innerText || '').replace(/\s+/g, ' ').trim();
            return {
                url: location.href,
                gridRowLabels: [...document.querySelectorAll('td[id$="_product"]')]
                    .map(td => txt(td)).filter(Boolean),
                fileInputs: [...document.querySelectorAll('input[type=file]')].map(i => ({
                    id: i.id || null, name: i.name || null, accept: i.accept || null,
                    hidden: !(i.offsetWidth || i.offsetHeight),
                    parentClass: String(i.parentElement?.className || '').slice(0, 80),
                })),
                attachishClasses: [...new Set([...document.querySelectorAll('[class*="attach" i]')]
                    .map(e => String(e.className).slice(0, 90)))].slice(0, 12),
                attachishText: [...new Set([...document.querySelectorAll('*')]
                    .filter(e => !e.children.length && /attach|upload|browse|drag/i.test(txt(e)))
                    .map(e => txt(e)))].slice(0, 20),
                buttons: [...new Set([...document.querySelectorAll('button')]
                    .map(b => txt(b)).filter(t => t && t.length < 40))].slice(0, 30),
            };
        });
        console.log('[Award] attachment section dump:\n' + JSON.stringify(info, null, 1));
        return info;
    }

    /** New Award page › Notes (the box at the very bottom, below the grid and
     *  attachments). Resolved by its "Notes" label, not by position, then
     *  verified to hold the text. */
    async fillAwardNotes(text) {
        await this.scrollAwardPageToBottom();
        const info = await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('')
                .replace(/[*:]/g, '').trim();
            const labels = [...document.querySelectorAll('body *')].filter(e => vis(e) && /^notes$/i.test(own(e)));
            for (const lab of labels.reverse()) {           // bottom-most "Notes" first
                let box = lab;
                for (let up = 0; up < 6 && box; up++, box = box.parentElement) {
                    const ed = [...box.querySelectorAll('[contenteditable="true"], textarea')].find(vis);
                    if (ed) { ed.setAttribute('data-qa-award-notes', '1'); return { ok: true, tag: ed.tagName }; }
                }
            }
            return { ok: false, labels: labels.length,
                near: [...document.querySelectorAll('body *')].map(own).filter(t => /note/i.test(t)).slice(0, 15) };
        });
        if (!info.ok) throw new Error(`[Award] Notes editor not found: ${JSON.stringify(info)}`);

        const ed = this.page.locator('[data-qa-award-notes="1"]').first();
        await ed.scrollIntoViewIfNeeded();
        await ed.click();
        await this.page.keyboard.insertText(text);
        await this.page.waitForTimeout(1000);
        const got = info.tag === 'TEXTAREA' ? await ed.inputValue() : await ed.innerText();
        expect(got, 'award Notes did not take the text').toContain(text);
        console.log(`[Award] Notes filled (${info.tag}): "${text}"`);
    }

    /** Does the current page carry `text`? Checks the whole DOM (textContent, so
     *  collapsed-but-mounted sections count) plus input/textarea values, and logs
     *  what sits next to the page's "Notes" label for the record. */
    async pageHasNotes(text, tag) {
        await this.page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
        await this.page.waitForTimeout(3000);
        const r = await this.page.evaluate((want) => {
            const own = e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('')
                .replace(/[*:]/g, '').trim();
            const values = [...document.querySelectorAll('input, textarea')].map(e => e.value || '').join(' ');
            const has = (document.body.textContent || '').includes(want) || values.includes(want);
            const notes = [];
            for (const lab of [...document.querySelectorAll('body *')].filter(e => /^notes$/i.test(own(e)))) {
                let box = lab.parentElement;
                for (let up = 0; up < 4 && box && (box.innerText || '').trim().length <= 6; up++) box = box.parentElement;
                notes.push(((box && box.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 160));
            }
            return { has, notes };
        }, text);
        console.log(`[${tag}] ${this.page.url()} → notes text present: ${r.has}; Notes field(s): ${JSON.stringify(r.notes)}`);
        return r.has;
    }

    async findAwardRowByLabel(label) {
        const row = await this.page.evaluate((wanted) => {
            for (const td of document.querySelectorAll('td[id$="_product"]')) {
                const text = (td.innerText || '').replace(/\s+/g, ' ').trim();
                if (text.toLowerCase() === wanted.toLowerCase())
                    return td.id.match(/cell_(\d+)_/)?.[1] ?? null;
            }
            return null;
        }, label);
        if (!row) {
            const seen = await this.page.evaluate(() =>
                [...document.querySelectorAll('td[id$="_product"]')]
                    .map(td => (td.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean));
            throw new Error(`[Award] no award row labelled "${label}". Rows present: ${JSON.stringify(seen)}`);
        }
        return row;
    }

    /**
     * Type `text` into the value cell of the award row labelled `label`.
     *
     * The cell is click-to-edit. Two mechanisms are handled because the grid uses
     * both: some cells mount a real input/textarea on click, others take raw
     * keystrokes against the focused cell (the same shape as
     * fillAllocatedQuantity). insertText is used rather than keyboard.type - 300
     * characters typed one keystroke at a time is minutes of wall clock.
     *
     * A cell that accepts NEITHER is a hard failure, not a silent skip: on a
     * QUOTED (not yet foreclosed) RFX these cells are read-only and keystrokes
     * land on document.body, which is exactly how a "filled" justification could
     * be reported for an empty field (observed 2026-09-07 on RFX-26-251).
     */
    async fillAwardRowValue(label, text) {
        const row = await this.findAwardRowByLabel(label);
        const cell = this.page.locator(L.awardRowValueCell(row)).first();
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(1200);

        // Preferred: an editor mounted inside the cell.
        const editor = cell.locator('input, textarea, [contenteditable="true"]').first();
        if (await editor.count()) {
            await editor.fill(text).catch(async () => {
                await editor.click();
                await this.page.keyboard.insertText(text);
            });
        } else {
            // Fallback: raw keystrokes into whatever the click focused.
            const focused = await this.page.evaluate(() => document.activeElement?.tagName || '');
            if (/^(BODY|HTML)$/.test(focused)) {
                throw new Error(`[Award] clicking "${label}" focused <${focused}> - the cell is not editable. `
                    + 'On a Quoted RFX these cells are read-only; the award form must be reached after FORECLOSE.');
            }
            await this.page.keyboard.insertText(text);
        }
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(1500);

        // Verify it actually landed - the cell renders the value (truncated).
        const shown = (await cell.innerText().catch(() => '') || '').replace(/\s+/g, ' ').trim();
        const head = text.slice(0, 25);
        if (!shown.includes(head.slice(0, 15))) {
            throw new Error(`[Award] "${label}" did not accept the text. Cell now reads "${shown.slice(0, 80)}"`);
        }
        console.log(`[Award] "${label}" filled with ${text.length} chars (cell shows "${shown.slice(0, 40)}…")`);
        return row;
    }

    /**
     * Hover the value cell of `label` and prove the WHOLE text is reachable.
     *
     * Asserts three things, per QA (2026-09-07):
     *   1. the reveal contains the full string that was entered - the terminal
     *      marker proves nothing was ellipsised away;
     *   2. the reveal actually OVERFLOWS its box (scrollHeight > clientHeight or
     *      scrollWidth > clientWidth) - otherwise "scrollable" is vacuous;
     *   3. it really scrolls - scrollTop/scrollLeft moves when driven.
     *
     * The reveal mechanism is not assumed. Tooltip/popover roots, a title
     * attribute and the cell's own overflow are each tried, and if none carries
     * the text the error DUMPS what hover produced instead of guessing.
     */
    /**
     * Hover the value cell of `label` and prove the WHOLE text is reachable.
     *
     * Measured live 2026-09-07 with a 300-char value in Remarks:
     *   · the cell's truncating child reports scrollWidth 2018 vs clientWidth 709
     *     — so the value IS clipped and hover is genuinely needed;
     *   · the hover tooltip carries all 300 characters;
     *   · that tooltip reports scrollHeight 141 == clientHeight 141 — it WRAPS the
     *     text and needs no scrolling at this length.
     *
     * So the assertions are: the reveal carries the complete string, and the cell
     * is actually truncated (otherwise "hover shows the full text" is vacuous —
     * it would be visible anyway). Scrollability is checked only where the reveal
     * really overflows, and reported either way rather than assumed: demanding
     * overflow on a tooltip that wraps would fail correct behaviour.
     *
     * The tooltip is picked as the SHORTEST node containing the value. Nested
     * containers accumulate their children's text (601 and 902 chars were seen
     * for the same 300-char value), so "first match" measures the wrong box.
     */
    async assertAwardRowHoverShowsFullText(label, expected) {
        const row = await this.findAwardRowByLabel(label);
        const cell = this.page.locator(L.awardRowValueCell(row)).first();
        await cell.scrollIntoViewIfNeeded();

        // Is the value clipped in the cell? Measured BEFORE hovering.
        const clipped = await this.page.evaluate(({ rowIdx, want }) => {
            const c = document.querySelector(`td[id^="cell_${rowIdx}_"][id$="::price"]`);
            if (!c) return null;
            let best = null;
            for (const n of [c, ...c.querySelectorAll('*')]) {
                if (!(n.innerText || '').includes(want)) continue;
                const over = n.scrollWidth > n.clientWidth || n.scrollHeight > n.clientHeight;
                if (over) best = { sW: n.scrollWidth, cW: n.clientWidth, sH: n.scrollHeight, cH: n.clientHeight,
                                   cls: String(n.className || '').slice(0, 40) };
            }
            return best;
        }, { rowIdx: row, want: expected });

        await cell.hover();
        await this.page.waitForTimeout(2500);

        const hit = await this.page.evaluate(({ sel, want, rowIdx }) => {
            const cands = [];
            for (const el of document.querySelectorAll(sel)) cands.push({ how: 'tooltip', el });
            const c = document.querySelector(`td[id^="cell_${rowIdx}_"][id$="::price"]`);
            if (c) for (const n of [c, ...c.querySelectorAll('*')]) cands.push({ how: 'cell', el: n });
            // Prefer a VISIBLE node inside a tooltip root. "Shortest text match"
            // alone picked the wrong box: on 2026-09-07 it chose a collapsed
            // tooltip wrapper for Remarks (scrollHeight 18 / clientHeight 1) and
            // the <td> itself for Initial Quote Remarks, so the scroll metrics
            // described neither visible tooltip.
            const visible = (el) => el.offsetParent !== null && el.clientHeight > 1 && el.clientWidth > 1;
            const scored = cands
                .map(x => ({ how: x.how, el: x.el, text: (x.el.innerText || x.el.textContent || '') }))
                .filter(x => x.text.includes(want))
                .map(x => ({ ...x, vis: visible(x.el) }));
            const withText = [
                ...scored.filter(x => x.how === 'tooltip' && x.vis).sort((a, b) => a.text.length - b.text.length),
                ...scored.filter(x => x.how === 'tooltip').sort((a, b) => a.text.length - b.text.length),
                ...scored.filter(x => x.vis).sort((a, b) => a.text.length - b.text.length),
                ...scored.sort((a, b) => a.text.length - b.text.length),
            ];
            if (!withText.length) {
                return { none: true, sample: cands.slice(0, 10).map(x => ({ how: x.how,
                    len: (x.el.innerText || '').length, cls: String(x.el.className || '').slice(0, 40) })) };
            }
            const w = withText[0];
            const titleAttr = c?.getAttribute('title') || c?.querySelector('[title]')?.getAttribute('title') || null;
            return { none: false, how: w.how, len: w.text.length, exact: w.text.trim() === want,
                     cls: String(w.el.className || '').slice(0, 40), hasTitle: !!titleAttr,
                     sH: w.el.scrollHeight, cH: w.el.clientHeight, sW: w.el.scrollWidth, cW: w.el.clientWidth };
        }, { sel: L.hoverRevealCandidates, want: expected, rowIdx: row });

        if (hit.none) {
            throw new Error(`[Award] hovering "${label}" revealed nothing containing the full ${expected.length}-char value.\n`
                + `What hover produced: ${JSON.stringify(hit.sample, null, 1)}`);
        }

        const overflows = hit.sH > hit.cH || hit.sW > hit.cW;
        let scrolled = null;
        if (overflows) {
            scrolled = await this.page.evaluate(({ sel, want }) => {
                for (const el of document.querySelectorAll(sel)) {
                    for (const n of [el, ...el.querySelectorAll('*')]) {
                        if (!(n.innerText || '').includes(want)) continue;
                        if (n.scrollHeight > n.clientHeight) { n.scrollTop = n.scrollHeight; return { axis: 'y', moved: n.scrollTop > 0 }; }
                        if (n.scrollWidth > n.clientWidth) { n.scrollLeft = n.scrollWidth; return { axis: 'x', moved: n.scrollLeft > 0 }; }
                    }
                }
                return { axis: null, moved: false };
            }, { sel: L.hoverRevealCandidates, want: expected });
        }

        console.log(`[Award] "${label}": reveal via ${hit.how} (${hit.cls}) — ${hit.len} chars`
            + `, exact=${hit.exact}, box ${hit.sH}/${hit.cH}h ${hit.sW}/${hit.cW}w`
            + `, cell clipped=${clipped ? `${clipped.sW}/${clipped.cW}w ${clipped.sH}/${clipped.cH}h` : 'NO'}`
            + `, reveal overflows=${overflows}${scrolled ? ` scrolled=${JSON.stringify(scrolled)}` : ''}`);

        return { how: hit.how, fullText: hit.len >= expected.length, exact: hit.exact,
                 cellClipped: !!clipped, clipped, overflows, scrolled };
    }

    /**
     * Assert the PO code shown on the current page is the RIGHT one (scenario 117).
     *
     * Checks presence AND correctness: every PO-NSEF… string on the page must be
     * the expected code. Presence alone would pass while a page displayed some
     * other PO's number, which is precisely what this scenario is about.
     */
    async assertPoCodeVisible(poCode, where = 'page') {
        // Scans RENDERED TEXT *and* FIELD VALUES. innerText alone was not enough:
        // on the Invoice creation page the PO code lives only in an input's value
        // (id mui-74794), which innerText and textContent both omit, so the page
        // was reported as showing no PO code at all (2026-09-07).
        const seen = await this.page.evaluate(() => {
            const re = /PO-[A-Z]+-\d+-\d+/g;
            const out = new Set();
            const eat = (s) => { for (const m of (s || '').matchAll(re)) out.add(m[0]); };
            eat(document.body.innerText);
            for (const f of document.querySelectorAll('input, textarea')) eat(f.value);
            return [...out];
        });
        if (!seen.includes(poCode)) {
            throw new Error(`[S117] ${where}: expected PO code ${poCode} is NOT displayed. `
                + `PO codes on the page: ${JSON.stringify(seen)}`);
        }
        const wrong = seen.filter(c => c !== poCode);
        if (wrong.length) {
            throw new Error(`[S117] ${where}: shows PO code(s) that are not ${poCode}: ${JSON.stringify(wrong)}`);
        }
        console.log(`[S117] ${where}: PO code ${poCode} displayed correctly`);
    }

    // ── Duplicate invoice reference (sheet scenarios 126 / 127) ──────────────

    /** Fill the Invoice Number with an EXACT value instead of the auto-bumped one. */
    async fillInvoiceNumberExactly(value) {
        // Two shapes. On the CREATE page the field is found by label proximity. On
        // the REVIEW EDIT page (/invoices/<id>/edit) the label-proximity xpath can
        // resolve to a different control, so fall back to the id — which there is
        // "Invoice Number-<random suffix>", hence a PREFIX match.
        let num = this.page.locator(`xpath=${L.invoiceNumberInput}`).first();
        const usable = await num.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)
            && !await num.isDisabled().catch(() => false);
        if (!usable) {
            num = this.page.locator(L.nonPoLabelledField('Invoice Number')).first();
            await num.waitFor({ state: 'visible', timeout: 120000 });
            console.log('[INV] Invoice Number addressed by id prefix (review edit page shape)');
        }
        await num.fill(String(value));
        await this.page.waitForTimeout(600);
        // The form must keep it as typed, or the check runs on another reference.
        await expect(num).toHaveValue(String(value));
        console.log(`[INV] Invoice Number set to "${value}" (deliberate duplicate)`);
    }

    /**
     * The supplier invoice number that an EXISTING invoice actually holds.
     *
     * NOT invoice.invoiceNumber from the data file: that is the number last
     * GENERATED, and every refused submit bumps it, so it drifts away from any
     * real invoice. Observed 2026-09-07 — after two refused runs it read
     * INV-AUTO-113, a number no invoice held, and the app correctly answered
     * "Invoice has PASSED duplicate validation". Reading it off the saved
     * invoice's own page makes the collision real by construction.
     */
    /**
     * Reference ("INV-…") of the OLDEST ACTIVE invoice of `supplierName` on the
     * first listing page - for scenario 126's deliberate duplicate. Not the newest:
     * that one can belong to a test still running in another worker, which may
     * cancel or reject it at any moment.
     *
     * The app only treats a reference as taken while its invoice is live. Reusing
     * the saved invoice's number broke whenever that invoice had been cancelled by
     * an earlier test (full run 2026-10-06: Invoice-FNSE-26-694, cancelled by the
     * cancel-GRN test, so there was no duplicate to catch). Replayed against an
     * active invoice the app refused it with "Invoice has failed duplicate
     * validation. Please refer to Invoice-FNSE-26-726".
     */
    async readActiveInvoiceReference(data, supplierName) {
        await this.page.goto('https://nse-capp-uat.aerchain.io/invoices',
            { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(() => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 });
        await this.page.waitForTimeout(2000);
        const hit = await this.page.evaluate((supplier) => {
            const heads = [...document.querySelectorAll('thead th')].map(t => t.innerText.trim());
            const col = (n) => heads.indexOf(n);
            const [cCode, cSup, cStatus, cRef] = [col('Code'), col('Supplier Name'), col('Status'), col('Reference')];
            // Pending-review IS submitted (Capp Review workflow stage) — keep it.
            const dead = /^(cancel|reject|draft)/i;
            for (const tr of [...document.querySelectorAll('tbody tr')].reverse()) {
                const td = [...tr.querySelectorAll('td')].map(x => (x.innerText || '').trim());
                if (!td[cSup]?.includes(supplier.slice(0, 15))) continue;
                if (dead.test(td[cStatus] || '') || !/^INV-/.test(td[cRef] || '')) continue;
                return { code: td[cCode], status: td[cStatus], reference: td[cRef] };
            }
            return null;
        }, supplierName);
        if (!hit) throw new Error(`[INV] no active invoice of "${supplierName}" on the first listing page`);
        console.log(`[INV] active invoice ${hit.code} (${hit.status}) holds reference "${hit.reference}"`);
        return hit.reference;
    }

    async readSavedInvoiceNumber(data) {
        await this.openSavedInvoice(data);
        // POLL. The detail page renders its fields late, and a single read raced it
        // — the same settle race that made the review page's More button look
        // absent (both seen 2026-09-08). One-shot reads on this app are a bug.
        let num = null;
        for (let i = 0; i < 12; i++) {
            num = await this.page.evaluate(() => {
                const m = (document.body.innerText || '').match(/INV-[A-Z0-9]+-\d+/);
                return m ? m[0] : null;
            });
            if (num) break;
            await this.page.waitForTimeout(2500);
        }
        if (!num) throw new Error('[INV] could not read an invoice number off the saved invoice page '
            + `after 30s (url: ${this.page.url()})`);
        console.log(`[INV] saved invoice holds invoice number "${num}"`);
        return num;
    }

    /**
     * Submit an invoice that MUST be refused for a duplicate reference.
     *
     * Returns the validation text. Two ways this app refuses things, both handled:
     * an explicit message, or a SILENT block that simply leaves the form in place
     * (the known pattern here — a 2nd invoice on a partially consumed PO stays on
     * /invoices/new with no error in the DOM). A silent block is reported as such
     * rather than being dressed up as a validation, and a submit that SUCCEEDS is a
     * hard failure — that is the bug this scenario is looking for.
     */
    // ── Subject character limit at the review stage (sheet scenario 127) ─────
    //
    // QA 2026-09-08: the real limit is 250 characters, NOT the 240 the sheet says.
    // Checked in the SAME review-edit visit as the duplicate reference (126b) —
    // set an over-long Subject, assert the limit validation, restore the original
    // Subject, then go on to the duplicate. One Pending-Review invoice covers both.

    /** Current Subject on the invoice edit page. Prefix-matched: the id is
     *  "Subject-<random suffix>", regenerated on every render. */
    async readInvoiceSubject() {
        const inp = this.page.locator(L.nonPoLabelledField('Subject')).first();
        await inp.waitFor({ state: 'visible', timeout: 120000 });
        const v = (await inp.inputValue().catch(() => '')).trim();
        console.log(`[INV] Subject currently ${JSON.stringify(v.slice(0, 60))}`
            + (v.length > 60 ? ` (${v.length} chars)` : ''));
        return v;
    }

    /** Set Subject and VERIFY it stuck.
     *
     *  Re-resolves the locator on every attempt: after a failed submit the form
     *  re-renders and the id's random suffix is REGENERATED, so a handle taken
     *  before the error points at a detached node. Observed 2026-09-08 — the fill
     *  reported "set to 25 characters" while a read-back still returned the old
     *  255-character value, because the two had hold of different elements. */
    async fillInvoiceSubject(value) {
        const want = String(value);
        for (let i = 1; i <= 4; i++) {
            const inp = this.page.locator(L.nonPoLabelledField('Subject')).first();
            await inp.waitFor({ state: 'visible', timeout: 120000 });
            await inp.click({ timeout: 8000 }).catch(() => {});
            await inp.fill('').catch(() => {});
            await inp.fill(want).catch(() => {});
            await inp.blur().catch(() => {});
            await this.page.waitForTimeout(1500);
            const got = (await this.page.locator(L.nonPoLabelledField('Subject')).first()
                .inputValue().catch(() => '')).trim();
            if (got === want.trim()) {
                console.log(`[INV] Subject set to ${want.length} characters (attempt ${i}, verified)`);
                return;
            }
            console.log(`[INV] Subject did not stick on attempt ${i} — wanted ${want.length} chars, `
                + `field holds ${got.length}; re-resolving`);
        }
        throw new Error(`[INV] could not set Subject to ${want.length} characters after 4 attempts`);
    }

    /** Text of the topmost visible dialog, whitespace-collapsed. */
    async _topDialogText() {
        const dlgs = this.page.locator(`xpath=//div[@role='dialog']`);
        const n = await dlgs.count().catch(() => 0);
        for (let i = n - 1; i >= 0; i--) {
            if (await dlgs.nth(i).isVisible().catch(() => false)) {
                return ((await dlgs.nth(i).innerText().catch(() => '')) || '')
                    .replace(/\s+/g, ' ').trim();
            }
        }
        return '';
    }

    /**
     * Click a button inside the open dialog and VERIFY it did something.
     *
     * Written 2026-09-08 after three separate dialog buttons were clicked
     * "successfully" while the dialog sat unchanged — the SAPP Approvers Submit,
     * the Validations Proceed, and the Workflow Summary Submit. A click that logs
     * fine and changes nothing is worse than a failure, because the run then
     * misattributes the consequence: the Workflow Summary case was about to be
     * recorded as "the app does not validate the subject limit".
     *
     * Returns true once the dialog's text changes or the button disappears.
     */
    async clickDialogButtonVerified(label, { attempts = 4, settleMs = 6000, tag = 'INV' } = {}) {
        const xp = `//div[@role='dialog']//button[normalize-space(.)='${label}']`
            + ` | //div[contains(@class,'MuiDialog')]//button[normalize-space(.)='${label}']`;
        for (let i = 1; i <= attempts; i++) {
            const all = this.page.locator(`xpath=${xp}`);
            const n = await all.count().catch(() => 0);
            let btn = null;
            for (let k = 0; k < n; k++) {
                if (await all.nth(k).isVisible().catch(() => false)) { btn = all.nth(k); break; }
            }
            if (!btn) {
                console.log(`[${tag}] "${label}" no longer present — treating as done`);
                return true;
            }
            const before = await this._topDialogText();
            // Diagnostics: a swallowed click and a DISABLED button look identical in
            // the log otherwise, and they mean very different things.
            const st = await btn.evaluate(el => ({
                disabled: !!el.disabled,
                aria: el.getAttribute('aria-disabled'),
                pe: getComputedStyle(el).pointerEvents,
                cls: (el.className || '').toString().slice(0, 80),
                box: (b => b && { w: Math.round(b.width), h: Math.round(b.height) })(el.getBoundingClientRect()),
            })).catch(() => null);
            console.log(`[${tag}] "${label}" state: ${JSON.stringify(st)}`);
            await btn.scrollIntoViewIfNeeded().catch(() => {});
            // Plain click first so Playwright waits for actionability; force only as
            // a fallback, because a forced click on a not-yet-ready button is
            // precisely what gets swallowed.
            await btn.click({ timeout: 8000 }).catch(async () => {
                await btn.click({ force: true }).catch(() => {});
            });
            await this.page.waitForTimeout(settleMs);
            const after = await this._topDialogText();
            if (after !== before) {
                console.log(`[${tag}] "${label}" clicked (attempt ${i}) — dialog advanced`);
                return true;
            }
            console.log(`[${tag}] "${label}" clicked (attempt ${i}) but the dialog did not change`);
        }
        console.log(`[${tag}] "${label}" never advanced the dialog after ${attempts} attempts`);
        return false;
    }

    /**
     * Submit the review edit page with an over-long Subject and report whether the
     * 250-character limit is enforced.
     *
     * THE FULL GAUNTLET, per QA 2026-09-08 — the limit is checked at the LAST step,
     * not the first:
     *
     *     Submit  ->  "Validations" dialog   -> Proceed
     *             ->  Workflow Summary popup -> Submit
     *             ->  the subject validation appears HERE
     *
     * An earlier version stopped at the Validations dialog, saw only "Invoice has
     * passed duplicate validation" and wrongly concluded the limit was unenforced.
     * That dialog only ever reports the duplicate check.
     *
     * PRECONDITION SAFETY: an over-long Subject is expected to be REFUSED, which
     * leaves the invoice in Pending Review for the duplicate half of the flow. If
     * it is instead ACCEPTED, the invoice submits out of Review and that
     * precondition is gone — reported explicitly as `consumed`, because the next
     * assertion in the flow would then fail for an unrelated reason.
     */
    async submitInvoiceExpectingSubjectLimitRejection({ settleMs = 8000 } = {}) {
        const LIMIT_RE = /(\b250\b|\b240\b).{0,60}(char|limit)|(char|limit).{0,60}(\b250\b|\b240\b)|exceed|too long|maximum length|subject.{0,40}(long|limit|char)/i;

        const scan = () => this.page.evaluate((src) => {
            const re = new RegExp(src, 'i');
            const hits = [];
            for (const dlg of document.querySelectorAll('[role="dialog"], [class*="MuiDialog"]')) {
                const t = (dlg.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && re.test(t)) hits.push(t.slice(0, 300));
            }
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t && t.length < 300 && re.test(t)) hits.push(t);
            }
            const errish = [];
            for (const el of document.querySelectorAll(
                '[class*="error"], [class*="helper"], [role="alert"], [class*="Mui-error"]')) {
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t) errish.push(t.slice(0, 160));
            }
            return { hits: [...new Set(hits)], errish: [...new Set(errish)].slice(0, 12) };
        }, LIMIT_RE.source);

        const held = (await this.page.locator(L.nonPoLabelledField('Subject')).first()
            .inputValue().catch(() => '')).length;
        const dialogText = async () => (await this.page.locator(`xpath=${L.muiDialog}`).last()
            .innerText().catch(() => '') || '').replace(/\s+/g, ' ').trim();

        // (1) a client-side cap would already be visible, before any round trip.
        let found = await scan();
        if (found.hits.length) {
            console.log(`[INV] subject limit reported INLINE: ${JSON.stringify(found.hits)}`);
            return { enforced: true, inline: true, consumed: false, messages: found.hits, heldChars: held };
        }

        // (2) Submit -> Validations dialog.
        await this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first()
            .click({ timeout: 20000 }).catch(() => {});
        await this.page.waitForTimeout(settleMs);
        console.log(`[INV] after Submit, dialog says: ${JSON.stringify((await dialogText()).slice(0, 200))}`);

        // (3) Proceed past the Validations dialog.
        const proceed = this.page.locator(`xpath=${L.dialogProceedBtn2}`).first();
        if (await proceed.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            await this.clickDialogButtonVerified('Proceed', { tag: 'INV', settleMs: 5000 });
        } else {
            console.log('[INV] no Proceed button appeared after Submit');
        }

        // (4) Workflow Summary popup -> Submit. THIS is where the limit is reported.
        const wfSubmit = this.page.locator(`xpath=${L.workflowSummarySubmitBtn}`).last();
        if (await wfSubmit.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            console.log(`[INV] workflow popup says: ${JSON.stringify((await dialogText()).slice(0, 200))}`);
            // CLICK ONCE, THEN POLL. The message is TRANSIENT and the Workflow
            // Summary dialog does NOT change when it appears — so
            // clickDialogButtonVerified is the wrong tool here: it read "dialog
            // unchanged" as "click swallowed", clicked three more times, and by the
            // time anything scanned the page the message had auto-dismissed. That is
            // how a validation QA can see by eye got recorded as "the 250-char limit
            // is not enforced" (2026-09-08). Retrying is unsafe too — each click is a
            // real submit attempt.
            await wfSubmit.scrollIntoViewIfNeeded().catch(() => {});
            await wfSubmit.click({ timeout: 10000 })
                .catch(async () => { await wfSubmit.click({ force: true }).catch(() => {}); });
            console.log('[INV] Workflow Summary -> Submit (once); polling for the validation');

            for (let i = 0; i < 100; i++) {          // ~25s at 250ms
                found = await scan();
                if (found.hits.length) {
                    console.log(`[INV] validation caught ~${((i * 250) / 1000).toFixed(1)}s after the click`);
                    break;
                }
                await this.page.waitForTimeout(250);
            }
        } else {
            console.log('[INV] no Workflow Summary Submit appeared');
        }

        if (!found || !found.hits.length) found = await scan();
        const stillOnEdit = /\/invoices\/\d+\/edit/.test(this.page.url());

        if (found.hits.length) {
            console.log(`[INV] subject limit REFUSED at the final submit: ${JSON.stringify(found.hits)}`);
            // Clear whatever dialog is carrying the message so the caller can go on
            // to restore the Subject and run the duplicate half.
            const mc = this.page.locator(`xpath=${L.dialogMakeChangesBtn}`).first();
            if (await mc.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) await mc.click().catch(() => {});
            else await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.waitForTimeout(2500);
            return { enforced: true, inline: false, consumed: false, messages: found.hits, heldChars: held };
        }

        const finalDialog = await dialogText();
        console.log(`[INV] NO subject-limit validation after Proceed + Workflow Submit. `
            + `Field held ${held} chars; still on edit page: ${stillOnEdit}; `
            + `dialog: ${JSON.stringify(finalDialog.slice(0, 240))}; `
            + `error-shaped text: ${JSON.stringify(found.errish)}`);
        return { enforced: false, inline: false, consumed: !stillOnEdit, messages: [],
                 heldChars: held, dialogText: finalDialog, errish: found.errish, url: this.page.url() };
    }

    async submitInvoiceExpectingDuplicateRejection(
        { settleMs = 9000, formUrlRe = /\/invoices\/new/ } = {}) {
        const before = this.page.url();
        await this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first().click({ timeout: 120000 });
        await this.page.waitForTimeout(settleMs);

        const found = await this.page.evaluate(() => {
            // Must mean FAILURE. A bare /duplicate/ also matches the SUCCESS dialog
            // "Invoice has passed duplicate validation", which scored a clean
            // submit as a refusal (2026-09-07).
            const re = /failed duplicate validation|duplicate (invoice|reference|entry)|already (exists|exist|used|present)|same (reference|invoice number)|must be unique/i;
            const passed = /passed duplicate validation/i;
            const hits = [];
            // DIALOGS FIRST, read whole. The message is NOT a leaf node: the app
            // renders "Invoice has failed duplicate validation. Please refer to
            // <a>Invoice-FNSE-26-367</a>", so the element carrying the word
            // "duplicate" HAS a child and a leaf-only scan skips it while the leaf
            // itself is just the invoice code. That is exactly how a working
            // validation was first mis-reported as a silent refusal (2026-09-07).
            for (const dlg of document.querySelectorAll('[role="dialog"], [class*="MuiDialog"]')) {
                const t = (dlg.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && re.test(t) && !passed.test(t)) hits.push(t.slice(0, 300));
            }
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t && t.length < 300 && re.test(t) && !passed.test(t)) hits.push(t);
            }
            // Anything error-shaped, for diagnosis when nothing matched.
            const errish = [];
            for (const el of document.querySelectorAll('[class*="error"], [class*="helper"], [role="alert"], [class*="Mui-error"]')) {
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t) errish.push(t.slice(0, 160));
            }
            const passedShown = [...document.querySelectorAll('[role="dialog"], [class*="MuiDialog"]')]
                .some(d => passed.test(d.innerText || ''));
            return { hits: [...new Set(hits)], errish: [...new Set(errish)].slice(0, 12), passedShown };
        });
        // The Validations popup saying "passed duplicate validation" keeps us on the
        // form, which used to be scored as a silent refusal (2026-12-11).
        if (!found.hits.length && found.passedShown) {
            throw new Error('[INV] the duplicate invoice number was ACCEPTED — the Validations popup says '
                + '"Invoice has passed duplicate validation".');
        }

        // Parameterised: the SAME refusal has to be recognised on the review edit
        // page (/invoices/<id>/edit), not just the create page, for scenario 126(b).
        const stillOnForm = formUrlRe.test(this.page.url());
        if (found.hits.length) {
            console.log(`[INV] duplicate reference REFUSED with: ${JSON.stringify(found.hits)}`);
            return { refused: true, silent: false, messages: found.hits };
        }
        if (stillOnForm) {
            console.log(`[INV] duplicate reference refused SILENTLY — still on ${this.page.url()}, `
                + `no message. Error-shaped text on the page: ${JSON.stringify(found.errish)}`);
            return { refused: true, silent: true, messages: [], errish: found.errish };
        }
        throw new Error('[INV] the duplicate invoice number was ACCEPTED — the invoice submitted and left '
            + `/invoices/new (now ${this.page.url()}). Expected a duplicate-reference validation.`);
    }

    /**
     * Submit an invoice whose quantity exceeds the PO (or the PO's remaining)
     * balance, and report how the app refused it — sheet scenario 128.
     *
     * Modelled on submitInvoiceExpectingDuplicateRejection, and for the same
     * reason: this app refuses some submits with NO text in the DOM at all, so
     * "no message" must be reported as a distinct outcome rather than mistaken
     * for a pass. Three outcomes:
     *   { refused: true,  silent: false }  validation message found  ← wanted
     *   { refused: true,  silent: true  }  refused, clean DOM        ← app gap
     *   throws                              ACCEPTED — the limit is not enforced
     *
     * The wording of the real validation was not known when this was written, so
     * the pattern is deliberately broad and every error-shaped string on the page
     * is captured in `errish` for the log. Once a live run shows the actual text,
     * tighten `re` to that message.
     */
    async submitInvoiceExpectingQtyRejection(
        { settleMs = 9000, formUrlRe = /\/invoices\/(new|\d+\/edit)/ } = {}) {
        await this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first().click({ timeout: 120000 });
        await this.page.waitForTimeout(settleMs);

        // Some refusals surface behind the same two popups a good submit shows.
        for (const sel of [L.invoiceValidationProceedBtn, L.invoiceWorkflowSummarySubmitBtn]) {
            const b = this.page.locator(`xpath=${sel}`).first();
            if (await b.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                await b.click().catch(() => {});
                await this.page.waitForTimeout(3000);
            }
        }

        const found = await this.page.evaluate(() => {
            const re = /exceed|more than|greater than|cannot be (more|greater)|remaining|balance|available (qty|quantity)|invalid quantity|quantity .*(exceed|available)/i;
            const hits = [];
            for (const dlg of document.querySelectorAll('[role="dialog"], [class*="MuiDialog"]')) {
                const t = (dlg.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && re.test(t)) hits.push(t.slice(0, 300));
            }
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t && t.length < 300 && re.test(t)) hits.push(t);
            }
            const errish = [];
            for (const el of document.querySelectorAll('[class*="error"], [class*="helper"], [role="alert"], [class*="Mui-error"], [class*="toast"], [class*="Toast"]')) {
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (t) errish.push(t.slice(0, 200));
            }
            return { hits: [...new Set(hits)], errish: [...new Set(errish)].slice(0, 15) };
        });

        const stillOnForm = formUrlRe.test(this.page.url());
        if (found.hits.length) {
            console.log(`[INV] over-qty REFUSED with: ${JSON.stringify(found.hits)}`);
            return { refused: true, silent: false, messages: found.hits, errish: found.errish };
        }
        if (stillOnForm) {
            console.log(`[INV] over-qty refused SILENTLY — still on ${this.page.url()}, no matching message. `
                + `Error-shaped text on the page: ${JSON.stringify(found.errish)}`);
            return { refused: true, silent: true, messages: [], errish: found.errish };
        }
        throw new Error('[INV] the over-quantity invoice was ACCEPTED — it submitted and left the form '
            + `(now ${this.page.url()}). Expected a quantity/balance validation.`);
    }

    async submitWorkflowSummary() {
        const btn = this.page.locator(`xpath=${L.workflowSummarySubmitBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        console.log('[Award] Workflow Summary submitted');
        // was a fixed 3s: popup closes, then the submit finishes
        await btn.waitFor({ state: 'hidden', timeout: 30000 }).catch(() => {});
        await this._quiet('workflow summary');
    }

    // Opens Workflow Stages, reads the OVERALL workflow badge (not per-stage
    // statuses — completed stages also say "Completed"), closes by clicking outside.
    // The popup sometimes opens empty while its data loads — close and reopen.
    async _isWorkflowCompleted(tag = 'Award') {
        for (let attempt = 0; attempt < 4; attempt++) {
            const stagesBtn = this.page.locator(`xpath=${L.workflowStagesBtn}`).first();
            // RELOAD-AND-RETRY, not a bare wait. The loop below already recovers
            // from a popup that opens empty, but until 2026-09-21 a slow-rendering
            // BUTTON had no recovery at all: on the S60 run the 20s wait expired on
            // the award page and took the whole chain build down with it
            // (chainBuilders.js:128), before the scenario read a single budget.
            // The app does render it — it just needs another paint, exactly like
            // _waitForApproveButton assumes.
            const btnVisible = await stagesBtn.waitFor({ state: 'visible', timeout: 20000 })
                .then(() => true).catch(() => false);
            if (!btnVisible) {
                console.log(`[${tag}] Workflow Stages button not visible after 20s — reloading (${attempt + 1}/4)...`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await this.page.waitForTimeout(3000);
                continue;
            }
            await stagesBtn.click();
            await this._quiet(`${tag}: workflow stages`); // was a fixed 1.5s: popup loads its data

            const badge = this.page.locator(`xpath=${L.workflowOverallStatusBadge}`).first();
            const hasData = await badge.waitFor({ state: 'visible', timeout: 8000 })
                .then(() => true).catch(() => false);

            if (!hasData) {
                console.log(`[${tag}] Workflow Stages popup is empty — closing and reopening (${attempt + 1}/4)...`);
                await this.page.mouse.click(5, 500);
                await this.page.waitForTimeout(2000);
                continue;
            }

            const statusText = (await badge.textContent() ?? '').trim();
            const completed = /completed/i.test(statusText);

            // Close the popup by clicking outside it. Was a fixed 1s; now returns
            // as soon as the popup is gone, never later than the old 1s.
            await this.page.mouse.click(5, 500);
            await badge.waitFor({ state: 'hidden', timeout: 1000 }).catch(() => {});

            console.log(`[${tag}] Workflow Stages → overall status: "${statusText}" → ${completed ? 'Completed' : 'NOT completed'}`);
            return completed;
        }
        throw new Error('Workflow Stages never became readable — button never rendered, or the popup never loaded its data');
    }

    async completeAwardApprovals(comments = 'Approved by automation') {
        // Each round: read the OVERALL status in Workflow Stages. Only "Completed"
        // ends the loop (the badge shows e.g. "Active" otherwise — never
        // "Not Completed"). Anything else → look for Approve; if no Approve
        // button, reassign to NSEF Support Admin, then approve.
        const maxRounds = 12;
        for (let round = 0; round < maxRounds; round++) {
            if (await this._isWorkflowCompleted()) return;

            let visible = await this._waitForApproveButton({ maxReloads: 1, tag: 'Award' });
            if (!visible) {
                console.log('[Award] No Approve button — reassigning approver to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'Award'))) {
                    throw new Error('Award workflow: Approve missing and reassign unavailable');
                }
                visible = await this._waitForApproveButton({ maxReloads: 2, tag: 'Award' });
                if (!visible) throw new Error('Award workflow: Approve still missing after reassign');
            }

            console.log(`[Award] Approving (round ${round + 1})...`);
            await this._clickApproveWithComments(comments);
        }
        throw new Error('Award workflow did not reach Completed status');
    }

    /** Every visible action on the current page (buttons, menu items, links).
     *  Used to report what an award page ACTUALLY offers when an expected
     *  control is missing, instead of a bare locator timeout. */
    async listPageActions() {
        return await this.page.evaluate(() => {
            const els = [...document.querySelectorAll('button,[role="menuitem"],a')]
                .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
                .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim())
                .filter(t => t && t.length < 40);
            return [...new Set(els)];
        });
    }

    /**
     * Reject an award while it is in its approval workflow (sheet scenario 7).
     *
     * Mirrors rejectIntake: v4 header Reject → comments → the dialog's own
     * Reject, which stays disabled until a comment is typed. The award workflow
     * often assigns its first stage to another user (completeAwardApprovals hits
     * this too), so if Reject is absent the approver is reassigned to NSEF
     * Support Admin and it retries once.
     */
    async rejectAward(reason = 'Rejected by automation') {
        const rejectBtn = this.page.locator(`xpath=${IL.intakeRejectBtn}`).first();

        let ready = await rejectBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false);
        if (!ready) {
            console.log('[Award] Reject not visible — reassigning approver to NSEF Support Admin...');
            await this.reassignWorkflowApprover('Reassigned for automated testing', 'Award').catch(() => false);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(2500);
            ready = await rejectBtn.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false);
        }
        if (!ready) {
            throw new Error('[Award] no Reject control on the award page. Actions present: '
                + JSON.stringify(await this.listPageActions()));
        }
        await rejectBtn.click();

        const comments = this.page.locator(IL.intakeApproveComments).first();
        await comments.waitFor({ state: 'visible', timeout: 120000 });
        await comments.fill(reason);

        const confirm = this.page.locator(`xpath=${IL.intakeRejectConfirm}`).first();
        await expect(confirm).toBeEnabled({ timeout: 120000 });
        await confirm.click();
        console.log(`[Award] Reject submitted ("${reason}")`);
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(2000);
    }

    /**
     * Cancel an award from the v4 header More menu (sheet scenario 7), with the
     * mandatory reason. Same dialog shape as CXO/intake cancel.
     */
    async cancelAward(reason = 'Cancelled by automation') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(800);

        const opt = this.page.locator(`xpath=${IL.cxoCancelOption}`).first();
        if (!(await opt.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false))) {
            const items = await this.page.evaluate(() =>
                [...document.querySelectorAll('[role="menuitem"]')].map(e => (e.innerText || '').trim()));
            throw new Error('[Award] no Cancel in the award More menu. Menu items: '
                + JSON.stringify(items));
        }
        await opt.click();

        // The "Cancel Award" dialog is award-specific — NOT the CXO/intake
        // shape. Confirm is "Cancel Award"; "Keep Award" sits next to it as the
        // dismiss, so targeting the wrong button silently keeps the award.
        // Reason is a mandatory textarea. Verified live 2026-09-10.
        const dialog = this.page.locator(`xpath=${L.awardCancelDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });

        const reasonField = this.page.locator(`xpath=${L.awardCancelReason}`).first();
        await reasonField.waitFor({ state: 'visible', timeout: 120000 });
        await reasonField.fill(reason);
        await this.page.waitForTimeout(400);

        const confirm = this.page.locator(`xpath=${L.awardCancelConfirm}`).first();
        await expect(confirm, 'the Cancel Award confirm never enabled — is the reason required?')
            .toBeEnabled({ timeout: 120000 });
        await confirm.click();
        console.log(`[Award] Cancel submitted ("${reason}")`);
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(2000);
    }

    /**
     * The AWARD's own status, read from the RFX → Awards tab.
     *
     * Do NOT scan the award detail page for a status word: it renders the parent
     * RFX's badge AND a per-line-item Status column, both of which say "Awarded"
     * on an award that is actually Rejected. Verified 2026-09-10 —
     * AWD-FNSE-26-198 read "Awarded" on its own page while the Awards tab
     * correctly showed "Status: Rejected" with "Requisition: -".
     *
     * Navigates to the Awards tab of the saved RFX, so it works from anywhere.
     * Returns { status, requisition, code }.
     */
    async readAwardSummary({ navigate = true } = {}) {
        // navigate:false reads the page we are ALREADY on — the award's back
        // arrow lands on this very Awards view, so the flow under test does not
        // need (and QA does not do) a separate navigation to check the status.
        if (navigate) {
            const rfx = this.getSavedSourcingEvent();
            const id = (rfx.url || '').match(/quote-requests\/(\d+)/)?.[1] ?? rfx.id;
            const cfg = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
            await this.page.goto(`${cfg.loginUrl}/quote-requests/${id}/awards`,
                { waitUntil: 'domcontentloaded' });
            await this.page.waitForTimeout(3000);
        }

        // Wait for the summary block itself before reading fields, so a slow
        // render costs one wait rather than one-per-label.
        await this.page.locator(`xpath=${L.awardsTabLabel('Award Code')}`).first()
            .waitFor({ state: 'visible', timeout: 30000 })
            .catch(() => console.log('[Award] "Award Code:" never rendered on ' + this.page.url()));

        // textContent() MUST carry its own short timeout. Without one it inherits
        // the spec's actionTimeout (20s here), so a label that is not on the page
        // costs 20s per iteration — 10 iterations x 3 labels is ~10 minutes of a
        // browser sitting motionless, which is exactly how this looked on
        // 2026-09-10 before it was spotted from the screen.
        const valueOf = async (label) => {
            const el = this.page.locator(`xpath=${L.awardsTabValueFor(label)}`).first();
            for (let i = 0; i < 8; i++) {
                const txt = (await el.textContent({ timeout: 1500 }).catch(() => '') ?? '').trim();
                if (txt) return txt;
                await this.page.waitForTimeout(1000);
            }
            console.log(`[Award] no value found for "${label}:" on ${this.page.url()}`);
            return '';
        };
        const summary = {
            code: await valueOf('Award Code'),
            requisition: await valueOf('Requisition'),
            status: await valueOf('Status'),
        };
        console.log(`[Award] ${summary.code}: status="${summary.status}" requisition="${summary.requisition}"`);
        return summary;
    }

    async clickAwardBackArrow() {
        const back = this.page.locator(`xpath=${L.awardBackArrow}`).first();
        if (await back.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await back.click();
            console.log('[Award] Clicked back button beside award code');
            await this.page.waitForTimeout(2000);
            return;
        }

        // Cancelling an award redirects to the RFX's Awards view by itself —
        // verified 2026-09-11 on AWD-FNSE-26-201 (RFX-26-298): the award-code
        // <h1> the back arrow hangs off is gone, and "Award Code:" is already
        // on screen with Status "Cancelled". Waiting 15s for an arrow that the
        // app has legitimately removed cost the whole scenario-7 run, so
        // "already there" counts as done.
        const onAwardsView = /\/quote-requests\/\d+\/awards/.test(this.page.url())
            && await this.page.locator(`xpath=${L.awardsTabLabel('Award Code')}`)
                .first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
        if (onAwardsView) {
            console.log('[Award] already on the Awards view — no back arrow to click');
            return;
        }

        // Neither on an award page nor on the Awards view: the caller's
        // assumption about where we are is wrong, so fail loudly.
        throw new Error('[Award] no back arrow and not on the Awards view — on '
            + this.page.url() + '. Actions present: '
            + JSON.stringify(await this.listPageActions()));
    }

    async isRfxAwarded() {
        return await this.page.locator(`xpath=${L.awardedStatusBadge}`).first()
            .waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    }

    async assertSourcingStatusAwarded() {
        await expect(this.page.locator(`xpath=${L.awardedStatusBadge}`).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[Award] Sourcing status is Awarded');
    }

    async clickAwardsTab() {
        const tab = this.page.locator(`xpath=${L.rfxAwardsTab}`).first();
        await tab.waitFor({ state: 'visible', timeout: 120000 });
        await tab.click();
        await this.page.waitForTimeout(2000);
    }

    async waitForRequisitionCode() {
        // PR is created asynchronously — the Requisition field shows "Processing"
        // until it exists. Reload the current page every 30s until the code shows.
        const maxAttempts = 10; // ~5 minutes
        for (let i = 0; i < maxAttempts; i++) {
            const link = this.page.locator(`xpath=${L.requisitionCodeLink}`).first();
            if (await link.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                const text = (await link.textContent() ?? '').trim();
                // Any code counts (e.g. "PR-DRAFT") — only "Processing" means wait
                if (text && !/processing/i.test(text)) {
                    console.log(`[Award] Requisition code displayed: ${text}`);
                    return text;
                }
                console.log(`[Award] Requisition field shows "${text}" — reloading in 30s (${i + 1}/${maxAttempts})...`);
            } else {
                console.log(`[Award] Requisition field not visible yet — reloading in 30s (${i + 1}/${maxAttempts})...`);
            }
            await this.page.waitForTimeout(30000);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        throw new Error('Requisition code did not appear after waiting');
    }

    async openRequisitionAndSaveCode() {
        const link = this.page.locator(`xpath=${L.requisitionCodeLink}`).first();
        await link.waitFor({ state: 'visible', timeout: 120000 });
        const linkText = (await link.textContent() ?? '').trim();

        // Requisition opens in a new tab
        const [newPage] = await Promise.all([
            this.page.context().waitForEvent('page', { timeout: 120000 }),
            link.click(),
        ]);
        await newPage.waitForLoadState('domcontentloaded');
        await this._quiet('PR tab', newPage); // was a fixed 3s: the PR page loads its code
        const url = newPage.url();
        console.log(`[Award] Requisition "${linkText}" opened in new tab → ${url}`);

        // Prefer the real PR code rendered on the requisition page (the field on
        // the award page may just say "PR-DRAFT")
        let code = linkText;
        const bodyText = await newPage.locator('body').textContent().catch(() => '') ?? '';
        const codeMatch = bodyText.match(/PR[A-Z0-9\-\/]*\d+/i);
        if (codeMatch) code = codeMatch[0].trim();

        const urlMatch = url.match(/\/(?:purchase-requisitions?|requisitions?|prs?)\/([^\/\?#]+)/i);
        const reqId = urlMatch ? urlMatch[1] : null;

        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedRequisition = {
            code: code,
            id:   reqId,
            url:  url,
        };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        console.log(`[Award] Saved to NSEFoundationData.json → savedRequisition.code = "${code}"`);
        return code;
    }

    // ── Requisition (PR) — edit → submit ──────────────────────────────────────

    async openSavedRequisition(data) {
        const { url, code } = this.getSavedRequisition();
        console.log(`[PR] Opening saved requisition ${code} → ${url}`);
        await this.page.goto(url, { waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(3000);

        // The PR lives on the non-v4 capp domain — the v4 session may or may not
        // carry. If redirected to the auth login, re-login tolerantly: each step
        // (email, password) may be skipped when SSO logs in automatically.
        if (/nse-auth-uat\.aerchain\.io/.test(this.page.url())) {
            console.log('[PR] Redirected to login for capp domain — logging in again...');
            const emailField = this.page.locator(L.loginEmailField).first();
            if (await emailField.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await emailField.fill(data.login.email);
                await this.page.locator(L.loginContinueBtn).click();
            }
            const pwField = this.page.locator(L.loginPasswordField).first();
            if (await pwField.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) {
                await pwField.fill(data.login.password);
                await this.page.locator(L.loginSubmitBtn).click();
            } else {
                console.log('[PR] Password step skipped (SSO) — continuing.');
            }
        }

        await this.page.waitForURL(/\/requisitions\/\d+/, { timeout: 120000 });
        await this._quiet('PR page'); // was a fixed 3s
        console.log(`[PR] On requisition page: ${this.page.url()}`);
    }

    async clickPrEdit() {
        const btn = this.page.locator(`xpath=${L.prEditBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        console.log('[PR] Clicked Edit');
        await this.page.waitForURL(/\/edit/, { timeout: 120000 });
        // MUI edit form takes a while to fully render
        await this.page.locator(L.prEffectiveFromInput).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(2000);
        console.log('[PR] Edit page loaded');
    }

    // react-datepicker: open calendar from input, navigate months, click day
    async _pickReactDate(input, dateStr) {
        const [year, month, day] = dateStr.split('-').map(Number);
        const MONTHS = ['January','February','March','April','May','June',
                        'July','August','September','October','November','December'];
        await input.scrollIntoViewIfNeeded();
        await input.click();
        const cal = this.page.locator('.react-datepicker').last();
        await cal.waitFor({ state: 'visible', timeout: 120000 });

        for (let i = 0; i < 36; i++) {
            const caption = (await this.page.locator('.react-datepicker__current-month').last().textContent() ?? '').trim();
            const [mName, yStr] = caption.split(/\s+/);
            const diff = (year * 12 + month) - (parseInt(yStr) * 12 + MONTHS.indexOf(mName) + 1);
            if (diff === 0) break;
            await this.page.locator(diff > 0
                ? '.react-datepicker__navigation--next'
                : '.react-datepicker__navigation--previous').last().click();
            await this.page.waitForTimeout(300);
        }

        await this.page.locator(
            `.react-datepicker__day--${String(day).padStart(3, '0')}:not(.react-datepicker__day--outside-month)`
        ).last().click();
        await this.page.waitForTimeout(800);
    }

    async fillPrEffectiveFromDate() {
        // Effective from date = script execution date (today)
        const now = new Date();
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        await this._pickReactDate(this.page.locator(L.prEffectiveFromInput).first(), today);
        console.log(`[PR] Effective from date filled with today: ${today}`);
    }

    async fillPrEffectiveToDate(data) {
        await this._pickReactDate(this.page.locator(L.prEffectiveToInput).first(), data.requisition.effectiveToDate);
        console.log('[PR] Effective to date filled');
    }

    async selectPrPurchaseType(data) {
        const input = this.page.locator(L.prPurchaseTypeInput).first();
        await input.scrollIntoViewIfNeeded();
        await input.click();
        await this.page.waitForTimeout(800);
        const option = this.page.locator(L.prAutocompleteOption)
            .filter({ hasText: data.requisition.purchaseType }).first();
        if (await option.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await option.click();
        } else {
            await this.page.locator(L.prAutocompleteOption).first().click();
        }
        await this.page.waitForTimeout(500);
        await expect(input).toHaveValue(/.+/, { timeout: 120000 });
        console.log(`[PR] Purchase Type selected: ${await input.inputValue()}`);
    }

    /** PR edit › Inward Required radio by value ("1" Yes / "0" No) and
     *  Inward Matching Criterion by value ("quantity" / "value"). Throws with the
     *  values actually offered when the wanted one is not there. */
    async selectPrRadio(groupId, value, label) {
        const group = this.page.locator(`div[id="${groupId}"]`).first();
        await group.scrollIntoViewIfNeeded();
        const radio = group.locator(`input[type="radio"][value="${value}"]`).first();
        if (!await radio.count()) {
            const offered = await group.locator('input[type="radio"]').evaluateAll(els => els.map(e => e.value));
            throw new Error(`[PR] ${groupId} has no radio "${value}" — offered ${JSON.stringify(offered)}`);
        }
        await radio.check({ force: true });
        await this.page.waitForTimeout(500);
        console.log(`[PR] ${groupId} → ${label}`);
    }
    async selectPrInwardRequiredNo() { await this.selectPrRadio('Inward Required', '0', 'No'); }
    async selectPrInwardMatchingValue() { await this.selectPrRadio('Inward Matching Criterion', 'value', 'Value'); }

    async selectPrInwardRequiredYes() {
        const radio = this.page.locator(L.prInwardRequiredYes).first();
        await radio.scrollIntoViewIfNeeded();
        await radio.check({ force: true });
        console.log('[PR] Inward Required → Yes');
        await this.page.waitForTimeout(500);
    }

    async selectPrInwardMatchingQuantity() {
        const radio = this.page.locator(L.prInwardMatchQuantity).first();
        await radio.scrollIntoViewIfNeeded();
        await radio.check({ force: true });
        console.log('[PR] Inward Matching Criterion → Quantity');
        await this.page.waitForTimeout(500);
    }

    async submitPr() {
        const btn = this.page.locator(`xpath=${L.prSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        console.log('[PR] Clicked Submit');

        // "Approvers" popup → Submit (waitFor actually blocks; isVisible(timeout)
        // does not — it returns immediately before the popup renders)
        const popupSubmit = this.page.locator(
            `xpath=//div[contains(@class,'MuiDialog-root')]//button[normalize-space(.)='Submit']`
        ).first();
        const appeared = await popupSubmit.waitFor({ state: 'visible', timeout: 15000 })
            .then(() => true).catch(() => false);
        if (appeared) {
            await popupSubmit.click();
            console.log('[PR] Confirmed Approvers popup');
            await popupSubmit.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
        } else {
            console.log('[PR] Approvers popup did not appear');
        }
        await this._quiet('PR submit'); // was a fixed 4s
    }

    /** PR edit page › Submit when the PR is worth more than its CXO has left:
     *  the submit must be stopped with a budget message (EC-059). Returns the
     *  message; closes the popup without creating anything. */
    async submitPrExpectingBudgetExceeded() {
        const btn = this.page.locator(`xpath=${L.prSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();
        const dialog = this.page.locator('xpath=//div[contains(@class,"MuiDialog-root")]').filter({ visible: true }).last();
        const budgetText = this.page.getByText(/budget/i).filter({ visible: true }).first();
        await Promise.race([
            dialog.waitFor({ state: 'visible', timeout: 120000 }),
            budgetText.waitFor({ state: 'visible', timeout: 120000 }),
        ]).catch(() => {});
        await this.page.waitForTimeout(3000);
        const text = ((await dialog.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
        const msgs = (await this.page.getByText(/budget/i).filter({ visible: true }).allInnerTexts())
            .map(t => t.replace(/\s+/g, ' ').trim()).filter(t => t.length < 300);
        console.log(`[PR] submit over budget → dialog "${text.slice(0, 300)}" | budget texts ${JSON.stringify(msgs)}`);
        const popupSubmit = dialog.locator('xpath=.//button[normalize-space(.)="Submit"]').first();
        const submitEnabled = await popupSubmit.isEnabled().catch(() => false);
        const discard = dialog.locator('xpath=.//button[normalize-space(.)="Discard" or normalize-space(.)="Cancel" or @aria-label="close"]').first();
        if (await discard.isVisible().catch(() => false)) await discard.click();
        else await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(1500);
        return { dialog: text, messages: msgs, submitEnabled };
    }

    async assertPrSubmitted() {
        await expect(this.page.locator(`xpath=${L.prSubmittedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[PR] Requisition status is Submitted');
    }

    // Reload the PR page every `intervalMs` until its status badge shows `status`.
    // After submit the PR auto-progresses: Submitted → Processed (PRC auto-created)
    // → Completed (PO auto-created).
    // `status` may be a string OR an array of acceptable statuses; returns the
    // one that matched. PASS AN ARRAY WHEN WAITING FOR AN INTERMEDIATE STATE:
    // "Processed" is transient, and if the backend hops to Completed between two
    // 10s polls, waiting on "Processed" alone never matches and burns all 60
    // attempts on a PR that is already past it — measured 2026-09-10, 54 polls
    // for "Processed" while PR-NSEFN-26-167 sat there Completed.
    async waitForPrStatus(status, { intervalMs = 10000, maxAttempts = 60 } = {}) {
        const wanted = Array.isArray(status) ? status : [status];
        const label = wanted.join('" or "');
        for (let i = 0; i < maxAttempts; i++) {
            for (const s of wanted) {
                const badge = this.page.locator(`xpath=${L.prStatusBadge(s)}`).first();
                if (await badge.isVisible().catch(() => false)) {
                    console.log(`[PR] Status is "${s}".`);
                    return s;
                }
            }
            console.log(`[PR] Status not "${label}" yet — reloading in ${intervalMs / 1000}s (${i + 1}/${maxAttempts})...`);
            await this.page.waitForTimeout(intervalMs);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        throw new Error(`PR status did not reach "${label}" after ${maxAttempts} reloads`);
    }

    // Save the real PR code (e.g. PR-NSEFN-26-43) now that it replaced PR-DRAFT
    async saveRequisitionCode() {
        const url = this.page.url();
        const bodyText = await this.page.locator('body').textContent() ?? '';
        const codeMatch = bodyText.match(/PR-[A-Z0-9\-]*\d+/i);
        const code = codeMatch ? codeMatch[0].trim() : null;
        if (!code) throw new Error('PR code not found on the requisition page');

        const urlMatch = url.match(/\/requisitions?\/([^\/\?#]+)/i);
        const reqId = urlMatch ? urlMatch[1] : null;

        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedRequisition = { code, id: reqId, url };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        console.log(`[PR] Saved to NSEFoundationData.json → savedRequisition.code = "${code}"`);
        return code;
    }

    // ── Save Sourcing Event code for downstream steps ─────────────────────────

    async saveSourcingEventCode() {
        // Wait for the created event page to actually load — the post-submit
        // navigation can be slow, and saving before the RFX code is displayed
        // would store nothing useful for the downstream tests
        await this.page.waitForURL(/\/quote-requests\/\d+/, { timeout: 120000 });

        let eventCode = null;
        for (let i = 0; i < 18; i++) { // up to ~90s
            const bodyText = await this.page.locator('body').textContent() ?? '';
            const codeMatch = bodyText.match(/SNEV-RFX[A-Z0-9\-]*\d+/i) || bodyText.match(/RFX[A-Z0-9\-]*\d+/i);
            if (codeMatch) { eventCode = codeMatch[0].trim(); break; }
            console.log(`[Sourcing] RFX code not displayed yet — waiting (${i + 1}/18)...`);
            await this.page.waitForTimeout(5000);
        }
        if (!eventCode) {
            throw new Error('RFX code never appeared on the created sourcing event page — not saving');
        }

        const url = this.page.url();
        const urlMatch = url.match(/\/(?:quote-requests|sourcing(?:-events)?|events|rfx)\/([^\/\?#]+)/i);
        const eventId = urlMatch ? urlMatch[1] : null;
        const displayCode = eventCode;

        console.log(`[Sourcing] Saving Sourcing Event code: ${displayCode}  |  URL: ${url}`);

        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedSourcingEvent = {
            code: displayCode,
            id:   eventId,
            url:  url,
        };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');

        console.log(`[Sourcing] Saved to NSEFoundationData.json → savedSourcingEvent.code = "${displayCode}"`);
        return displayCode;
    }

    // ── Completed PR → PO → GRN (convert to GRN, approve until Inwarded) ───────

    async clickPrTransactionsTab() {
        const tab = this.page.locator(`xpath=${L.prTransactionsTab}`).first();
        await tab.waitFor({ state: 'visible', timeout: 120000 });
        await tab.click();
        await this.page.waitForTimeout(2000);
        console.log('[PR] Opened Transactions tab');
    }

    async expandPrConversionsSection() {
        const header = this.page.locator(`xpath=${L.prConversionsSection}`).first();
        await header.waitFor({ state: 'visible', timeout: 120000 });
        await header.scrollIntoViewIfNeeded();
        await header.click();
        await this.page.waitForTimeout(1500);
        console.log('[PR] Expanded Conversions section');
    }

    async openPrcFromConversions() {
        const link = this.page.locator(`xpath=${L.prcCodeLink}`).first();
        await link.waitFor({ state: 'visible', timeout: 120000 });
        const code = (await link.textContent() ?? '').trim();
        await link.click();
        await this.page.waitForTimeout(2500);
        console.log(`[PRC] Opened ${code} (Requisition Conversion View)`);
        return code;
    }

    /** Requisition Conversion View: one group per (delivery, billing) address
     *  pair, each with its own "POs(N)". Hover EVERY group and collect its PO
     *  codes, without opening any. EC093 (2026-12-22): a PR with two address
     *  pairs showed two groups, POs(1) each — reading only the first undercounted. */
    async readConversionPoCodes(tag = 'PRC') {
        const counts = this.page.locator(`xpath=${L.conversionPoCountLink}`);
        await counts.first().waitFor({ state: 'visible', timeout: 120000 });
        const groups = [];
        for (let g = 0; g < await counts.count(); g++) {
            const c = counts.nth(g);
            await c.scrollIntoViewIfNeeded();
            const label = (await c.innerText()).replace(/\s+/g, ' ').trim();
            let codes = [];
            for (let attempt = 0; attempt < 4 && !codes.length; attempt++) {
                await c.hover().catch(() => {});
                await this.page.waitForTimeout(2000);
                codes = [...new Set((await this.page.locator(`xpath=${L.poCodeLink}`).filter({ visible: true }).allInnerTexts())
                    .map(t => t.trim()).filter(t => /^PO-NSEF/.test(t)))];
            }
            groups.push({ label, codes });
            await this.page.mouse.move(5, 5);
            await this.page.waitForTimeout(1500);
        }
        const all = [...new Set(groups.flatMap(x => x.codes))];
        console.log(`[${tag}] conversion view: ${groups.length} group(s) ${JSON.stringify(groups)} → ${all.length} PO(s)`);
        return { count: all.length, codes: all, groups };
    }

    // Hover "POs(N)" in the Requisition Conversion View → click the PO code in the
    // revealed popover → PO opens in a NEW TAB. Switches this.page to the new tab
    // (sized to match) so all subsequent PO/GRN actions run there.
    async openPoFromConversionViewInNewTab() {
        const poCount = this.page.locator(`xpath=${L.conversionPoCountLink}`).first();
        await poCount.waitFor({ state: 'visible', timeout: 120000 });
        await poCount.scrollIntoViewIfNeeded();

        // Hover the "POs(N)" value to reveal the popover holding the PO code link.
        // React tooltips can ignore Playwright's synthetic hover, so retry and fall
        // back to dispatching real mouseover/mouseenter events on the element.
        const poLink = this.page.locator(`xpath=${L.poCodeLink}`).first();
        let revealed = false;
        for (let attempt = 0; attempt < 4 && !revealed; attempt++) {
            await poCount.hover().catch(() => {});
            await this.page.waitForTimeout(1200);
            revealed = await poLink.waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false);
            if (!revealed) {
                await poCount.evaluate((el) => {
                    for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
                        el.dispatchEvent(new MouseEvent(type, { bubbles: true }));
                    }
                }).catch(() => {});
                await this.page.waitForTimeout(1200);
                revealed = await poLink.waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false);
            }
        }
        await poLink.waitFor({ state: 'visible', timeout: 120000 });
        const poCode = (await poLink.textContent() ?? '').trim();

        const [newPage] = await Promise.all([
            this.page.context().waitForEvent('page', { timeout: 120000 }),
            poLink.click(),
        ]);
        await newPage.waitForLoadState('domcontentloaded');
        // Keep the new tab the same size as the main one (user requirement)
        await newPage.setViewportSize({ width: 1800, height: 900 });
        await this._quiet('PO tab', newPage); // was a fixed 3s

        this.prPage = this.page;   // keep a handle to the PR tab
        this.page = newPage;       // operate on the PO tab from here on
        await this.page.waitForURL(/\/purchase-orders\/\d+/, { timeout: 120000 });
        const url = this.page.url();
        console.log(`[PO] Opened ${poCode} in new tab → ${url}`);

        // Save PO code/url for potential downstream (Invoice) steps
        const idMatch = url.match(/\/purchase-orders\/(\d+)/);
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedPurchaseOrder = { code: poCode || null, id: idMatch ? idMatch[1] : null, url };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        return poCode;
    }

    // Shared PO/GRN approval: header Approve → notes modal → confirm → reload.
    async _approveWithNotes(comments = 'Approved by automation', tag = 'PO') {
        await this.page.locator(`xpath=${L.poApproveBtn}`).first().click();
        const notes = this.page.locator(`xpath=${L.poApproveNotesField}`).first();
        await notes.waitFor({ state: 'visible', timeout: 120000 });
        await notes.fill(comments);
        await this.page.locator(`xpath=${L.poApproveConfirmBtn}`).first().click();
        console.log(`[${tag}] Approved a stage`);
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(2500);
    }

    // Approve the PO through all stages until the "Create" dropdown appears
    // (status → Submitted). Reassigns approver to NSEF Support Admin if Approve
    // disappears before completion (same pattern as CXO/award).
    // ── PO Recall (sheet scenario 65) ────────────────────────────────────────
    //
    // Recall is offered ONLY while the PO is Pending Approval — see the locator
    // note. So this must run on a chain built with { approvePo: false }.

    /** The status word shown on the PO detail page. */
    async readPoStatus() {
        for (let i = 0; i < 10; i++) {
            const t = (await this.page.locator('body').innerText().catch(() => '')) || '';
            // "Rejected" MUST be in here: it is where Recall actually lands the PO
            // (QA, 2026-09-08). Leaving it out made a successful recall read as a
            // null status for 15 polls, and the test failed while the app was right
            // — PO-NSEFN-26-222 was sitting in Rejected the whole time.
            const m = t.match(
                /pending[-\s]?approval|pending[-\s]?sync|Rejected|Recalled|Submitted|In-progress|Draft|Completed|Cancelled/i);
            if (m) return m[0].trim();
            await this.page.waitForTimeout(2000);
        }
        return null;
    }

    /** Items in the PO's More menu, left OPEN for the caller to act on. */
    async openPoMoreMenu() {
        const more = this.page.locator(`xpath=${L.v3MoreBtn}`).first();
        // 30s: this page renders its header actions late — the same settle race
        // that made the invoice More button look absent (2026-09-08).
        await more.waitFor({ state: 'visible', timeout: 120000 });
        for (let attempt = 1; attempt <= 3; attempt++) {
            await more.click({ timeout: 10000 }).catch(() => {});
            await this.page.waitForTimeout(2000);
            const items = (await this.page.locator(`xpath=${L.anyV3MenuItem}`)
                .allInnerTexts().catch(() => [])).map(t => t.trim()).filter(Boolean);
            if (items.length) {
                console.log(`[PO] More menu: ${JSON.stringify(items)}`);
                return items;
            }
            console.log(`[PO] More menu did not open (attempt ${attempt})`);
        }
        return [];
    }

    /**
     * Recall a Pending-Approval PO and assert the status it actually reaches.
     *
     * TWO CORRECTIONS from QA, 2026-09-08:
     *   1. Recall opens a popup with a MANDATORY REASON — submitting without one
     *      is refused silently. A first attempt clicked the dialog's button with
     *      no reason and the PO sat at Pending Approval through 15 polls, which
     *      read exactly like "Recall does nothing".
     *   2. The end status is REJECTED, not the Draft the sheet's wording says.
     *      Same class of sheet error as scenario 127's "240" (really 250).
     *
     * Polls for Rejected but reports whatever it actually settles on, so a future
     * behaviour change is described rather than just failing as a timeout.
     */
    async recallPoWithReason(reason = 'Recalled by automation') {
        const status = await this.readPoStatus();
        if (!/pending[-\s]?approval/i.test(status || '')) {
            throw new Error(`[PO] Recall needs a Pending-Approval PO, but this one reads `
                + `"${status}". Build the chain with { approvePo: false }.`);
        }
        const items = await this.openPoMoreMenu();
        if (!items.some(t => /^recall$/i.test(t))) {
            throw new Error(`[PO] no "Recall" in the More menu of a Pending-Approval PO. `
                + `Menu was ${JSON.stringify(items)}`);
        }
        await this.page.locator(`xpath=${L.v3MenuItem('Recall')}`).first().click({ timeout: 120000 });
        console.log('[PO] Recall clicked — expecting the reason popup');
        await this.page.waitForTimeout(4000);

        // The reason field. Same dialog shape as Foreclose / Cancel, so the
        // locator is shared rather than re-guessed.
        const reasonField = this.page.locator(`xpath=${L.rfxForecloseReasonField}`).first();
        if (!await reasonField.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false)) {
            throw new Error('[PO] the Recall reason popup never appeared — QA confirmed one is '
                + `required. Dialog currently reads: ${JSON.stringify(await this._topDialogText())}`);
        }
        await reasonField.fill(reason);
        console.log(`[PO] recall reason entered: ${JSON.stringify(reason)}`);
        await this.page.waitForTimeout(800);

        // Submit it. The button has carried more than one label in this app, so
        // try the plausible ones and VERIFY the dialog actually moved.
        let submitted = false;
        for (const label of ['Submit', 'Recall', 'Confirm', 'Yes', 'Proceed']) {
            const btn = this.page.locator(
                `xpath=//div[@role='dialog']//button[normalize-space(.)='${label}']`).first();
            if (!await btn.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) continue;
            submitted = await this.clickDialogButtonVerified(label, { tag: 'PO', settleMs: 6000 });
            if (submitted) break;
        }
        if (!submitted) {
            console.log('[PO] WARNING: no reason-popup button visibly advanced the dialog — '
                + 'continuing to the status poll anyway');
        }

        for (let i = 0; i < 15; i++) {
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(5000);
            const now = await this.readPoStatus();
            console.log(`[PO] status after recall (poll ${i + 1}): ${now}`);
            if (/rejected|draft/i.test(now || '')) return now;
        }
        throw new Error('[PO] the PO never left Pending Approval after Recall + reason. Expected '
            + 'Rejected (QA, 2026-09-08).');
    }

    async approvePoUntilSubmitted(comments = 'Approved by automation') {
        const createReady = async (t = 1000) =>
            await this.page.locator(`xpath=${L.poCreateBtn}`).first().waitFor({ state: 'visible', timeout: t }).then(() => true, () => false);

        // RELOAD BEFORE GIVING UP ON APPROVE — this loop used to check Approve
        // once with a 4s budget and, on a miss, go straight to reassigning the
        // approver, never refreshing the page. A newly created PO renders its
        // header actions late, and a reassignment only surfaces Approve after a
        // reload, so the fallback could never recover: scenario 1 on 2026-09-10
        // reassigned 5x, threw "PO did not reach approved/Submitted", and the
        // failure screenshot showed PO-NSEFN-26-246 Pending Approval with the
        // Approve button plainly visible. _waitForApproveButton reloads and
        // re-polls, which is what the Intake/RFX/CXO loops have always done.
        for (let i = 0; i < 10; i++) {
            if (await createReady()) {
                console.log(`[PO] Approvals complete (Create available) after ${i} approval(s).`);
                return;
            }

            let visible = await this._waitForApproveButton({
                tag: 'PO',
                selector: L.poApproveBtn,
                stopWhen: createReady,
            });

            if (!visible) {
                if (await createReady()) {
                    console.log(`[PO] Approvals complete (Create available) after ${i} approval(s).`);
                    return;
                }
                console.log('[PO] Approve missing — reassigning approver to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'PO'))) {
                    console.log('[PO] Reassign unavailable — stopping approval loop.');
                    break;
                }
                visible = await this._waitForApproveButton({
                    tag: 'PO',
                    selector: L.poApproveBtn,
                    stopWhen: createReady,
                });
                if (!visible) {
                    console.log('[PO] Still no Approve button after reassign — stopping.');
                    break;
                }
            }

            console.log(`[PO] Approving stage ${i + 1}...`);
            await this._approveWithNotes(comments, 'PO');
        }
        if (!(await createReady())) throw new Error('PO did not reach approved/Submitted (Create) state');
    }

    async clickPoCreateGrn() {
        // WAIT for Create before clicking. openSavedPurchaseOrder navigates afresh
        // and this v3 page renders its header actions late, so the bare click ran
        // into the 5s default actionTimeout — scenario 1, 2026-09-10, right after
        // "Approvals complete (Create available)" had already proved the button
        // exists on the pre-navigation page.
        const createBtn = this.page.locator(`xpath=${L.poCreateBtn}`).first();
        await createBtn.waitFor({ state: 'visible', timeout: 120000 });
        await createBtn.click();
        await this.page.waitForTimeout(800);
        const grn = this.page.locator(`xpath=${L.poCreateGrnOption}`).first();
        await grn.waitFor({ state: 'visible', timeout: 120000 });
        await grn.click();
        console.log('[GRN] Create → GRN clicked');
        await this.page.waitForTimeout(1500);
    }

    async submitSelectPoItemsPopup() {
        const submit = this.page.locator(`xpath=${L.selectPoItemsSubmitBtn}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        // Submit renders disabled until the dialog's PO-item grid has loaded its
        // (pre-selected) rows — a slow grid otherwise reads as a click timeout.
        await expect(submit).toBeEnabled({ timeout: 120000 });
        await submit.click();
        console.log('[GRN] Submitted Select PO Items popup');
        await this.page.waitForURL(/\/inward/, { timeout: 120000 });
        await this.page.waitForTimeout(2500);
        console.log(`[GRN] On Create GRN page: ${this.page.url()}`);
    }

    async fillGrnGeneralDetails(data) {
        const inv = this.page.locator(`xpath=${L.grnInvoiceNumberInput}`).first();
        await inv.waitFor({ state: 'visible', timeout: 120000 });
        await inv.fill(data.grn.invoiceNumber);
        await this.page.locator(`xpath=${L.grnDeliveryChallanInput}`).first().fill(data.grn.deliveryChallan);
        console.log('[GRN] Filled Invoice Number + Delivery challan');
    }

    async fillGrnDocumentDetails(data) {
        await this.page.locator(`xpath=${L.grnDeliveryNoteRefInput}`).first().fill(data.grn.deliveryNoteReference);

        // Document Date = test execution date (today). This is a react-datepicker
        // (same widget as the PR dates) — open it and CLICK the day; typing leaves
        // the value unparsed. Reuse the shared _pickReactDate helper.
        const today = serverToday();   // UTC "today" - see serverToday()
        await this._pickReactDate(this.page.locator(L.grnDocumentDateInput).first(), today);
        const dateVal = await this.page.locator(L.grnDocumentDateInput).first().inputValue().catch(() => '');
        console.log(`[GRN] Filled Delivery Note Reference + Document Date (${today} → "${dateVal}")`);

        // "Default GRN - Value" (Value-matched POs) also asks for Function,
        // Department and Expense Nature; the quantity template has none of them.
        for (const [label, value] of [['Function', data.cxo.function], ['Department', data.cxo.department],
                                      ['Expense Nature', data.cxo.expenseNature]]) {
            const field = this.page.locator(L.nonPoFieldById(label)).filter({ visible: true });
            if (!await field.count()) continue;
            if ((await field.first().inputValue().catch(() => '')).trim()) continue;
            await this._selectAcById(label, value, { exact: false });
            console.log(`[GRN] ${label} → "${value}"`);
        }
    }

    // Verify the GRN line item's Received quantity matches the PO Quantity.
    // The Line Items grid is an AG Grid with pinned columns, so cells are split
    // across containers — read them by stable col-id (line_items_po_quantity /
    // line_items_received), scoped to the grid that holds the PO Quantity header.
    /**
     * Set the GRN's Received qty on line 0 — a PARTIAL receipt.
     *
     * Needed by sheet scenario 13 (GRN 50 vs invoice 100 -> Disputed): the GRN
     * otherwise defaults to the full PO quantity, which is what
     * assertGrnReceivedMatchesPoQty checks for the happy path.
     *
     * Mirrors _invoiceQtyOps: AG-grid cells silently ignore keystrokes when the
     * grid is not in edit mode, so never trust one attempt, and the clear uses
     * ControlOrMeta+a — plain Control+a does not select the cell contents on macOS.
     */
    /** PO view › Create: every menu item with its enabled state, e.g.
     *  [{ label: 'GRN', disabled: false }, …]. Closes the menu again. */
    async readPoCreateMenu() {
        const btn = this.page.locator(`xpath=${L.poCreateBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        await this.page.waitForTimeout(1500);
        const items = await this.page.locator('[role="menuitem"]').filter({ visible: true }).evaluateAll(els => els.map(e => ({
            label: (e.innerText || '').trim(),
            disabled: e.getAttribute('aria-disabled') === 'true' || e.classList.contains('Mui-disabled') || e.hasAttribute('disabled')
                // The app greys an unavailable option by text colour ALONE: aria-disabled stays
                // "false" and the click does nothing (PO-NSEFN-26-750/753, 2026-12-23).
                // Greyed = alpha 0.25, enabled = 0.87.
                || Number((getComputedStyle(e).color.match(/^rgba\([^)]*,\s*([\d.]+)\)$/) || [])[1] ?? 1) < 0.5,
        })));
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(800);
        console.log(`[PO] Create menu → ${JSON.stringify(items)}`);
        return items;
    }

    /** Every action the PO view offers: header buttons plus the More menu. */
    async readPoActions() {
        const header = (await this.page.locator('button').filter({ visible: true }).allInnerTexts()).map(t => t.trim()).filter(Boolean);
        const more = this.page.locator('xpath=//button[contains(normalize-space(.),"More")]').first();
        let menu = [];
        if (await more.isVisible().catch(() => false)) {
            await more.click();
            await this.page.waitForTimeout(1500);
            menu = (await this.page.locator('[role="menuitem"]').filter({ visible: true }).allInnerTexts()).map(t => t.trim());
            await this.page.keyboard.press('Escape');
        }
        console.log(`[PO] actions → header ${JSON.stringify(header)} | More ${JSON.stringify(menu)}`);
        return { header, menu };
    }

    /** GRN form Submit when it must be refused: stays off /inwards/<id>.
     *  Returns { refused, messages }. Discards any Workflow Summary it opened. */
    async submitGrnExpectingRefusal() {
        const submit = this.page.locator(`xpath=${L.grnSubmitBtn}`).first();
        await submit.scrollIntoViewIfNeeded().catch(() => {});
        await submit.click();
        await this.page.waitForTimeout(3000);
        const wfSubmit = this.page.locator(`xpath=${L.grnWorkflowSummarySubmitBtn}`).first();
        if (await wfSubmit.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            await wfSubmit.click();
        }
        const created = await this.page.waitForURL(/\/inwards\/\d+/, { timeout: 30000 }).then(() => true, () => false);
        const messages = await this.page.evaluate(() => [...document.querySelectorAll('[role=alert], [class*="Snackbar"], [class*="toast"], [role=dialog], [class*="error"]')]
            .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8));
        console.log(`[GRN] submit expecting refusal → created=${created} messages=${JSON.stringify(messages)}`);
        return { refused: !created, messages, url: this.page.url() };
    }

    async setGrnReceivedQty(qty) {
        const cell = this.page.locator(`xpath=${L.grnReceivedCell}`).first();
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        const read = async () => {
            const txt = (await cell.textContent().catch(() => '')) ?? '';
            const m = txt.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
            return m ? String(parseFloat(m[0])) : '';
        };
        for (let i = 1; i <= 3; i++) {
            await cell.scrollIntoViewIfNeeded().catch(() => {});
            await cell.dblclick();
            await this.page.waitForTimeout(500);
            const editor = cell.locator('input').first();
            if (await editor.count().catch(() => 0)) {
                await editor.fill(String(qty)).catch(() => {});
            } else {
                await waitForEditorFocus(this.page);
                await this.page.keyboard.press('ControlOrMeta+a');
                await this.page.keyboard.press('Delete');
                await this.page.keyboard.type(String(qty));
            }
            await this.page.keyboard.press('Enter');
            await this.page.waitForTimeout(900);
            const now = await read();
            if (now === String(qty)) {
                console.log(`[GRN] Received set to ${qty} (cell reads "${now}")`);
                return;
            }
            console.log(`[GRN] Received did not stick (cell reads "${now}") — retry ${i}/3`);
        }
        throw new Error(`[GRN] could not set Received to ${qty}`);
    }

    /** The status word on an invoice detail page. */
    async readInvoiceStatus() {
        for (let i = 0; i < 10; i++) {
            const t = (await this.page.locator('body').innerText().catch(() => '')) || '';
            const m = t.match(
                /disputed|pending[-\s]?review|pending[-\s]?approval|pending[-\s]?sync|accounted|rejected|cancelled|draft|to-review|to-enrich/i);
            if (m) return m[0].trim();
            await this.page.waitForTimeout(2000);
        }
        return null;
    }

    /** Poll the invoice detail page until its status matches, reloading each time.
     *  Returns the status seen, or throws with what it actually settled on. */
    async waitForInvoiceStatus(re, { polls = 12, tag = 'INV' } = {}) {
        let last = null;
        for (let i = 1; i <= polls; i++) {
            last = await this.readInvoiceStatus();
            console.log(`[${tag}] invoice status (poll ${i}): ${last}`);
            if (re.test(last || '')) return last;
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(5000);
        }
        throw new Error(`[${tag}] the invoice never reached ${re} — it settled on "${last}"`);
    }

    async assertGrnReceivedMatchesPoQty() {
        await this.page.locator(`xpath=${L.grnLineItemColHeader('PO Quantity')}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        const result = await this.page.evaluate(() => {
            const norm = s => s.replace(/\*|f\(x\)/g, '').trim();
            const poqHeader = [...document.querySelectorAll('[role="columnheader"]')]
                .find(h => norm(h.textContent) === 'PO Quantity');
            const grid = poqHeader && poqHeader.closest('[role="grid"]');
            if (!grid) return null;
            const headers = [...grid.querySelectorAll('.ag-header-cell[col-id]')];
            const colId = (label) => {
                const h = headers.find(x => norm(x.textContent) === label);
                return h && h.getAttribute('col-id');
            };
            const cellVal = (label) => {
                const id = colId(label);
                if (!id) return null;
                const c = grid.querySelector(`.ag-row[row-index="0"] [col-id="${id}"]`);
                if (!c) return null;
                const inp = c.querySelector('input');
                return (inp ? inp.value : c.textContent).trim();
            };
            return { poQty: cellVal('PO Quantity'), received: cellVal('Received') };
        });
        if (!result || result.poQty == null || result.received == null) {
            throw new Error(`Could not read PO Quantity / Received from line items: ${JSON.stringify(result)}`);
        }
        const poQty = parseFloat(result.poQty);
        const received = parseFloat(result.received);
        console.log(`[GRN] Line item — PO Quantity=${poQty}, Received=${received}`);
        expect(received).toBe(poQty);
    }

    async submitGrn() {
        const submit = this.page.locator(`xpath=${L.grnSubmitBtn}`).first();
        await submit.scrollIntoViewIfNeeded().catch(() => {});
        await submit.click();
        console.log('[GRN] Clicked Submit');

        // "Workflow Summary" popup → Submit (approvers pre-populated). Scoped to the
        // dialog so it doesn't collide with the page header's Submit.
        await this.page.waitForTimeout(2000);
        const wfSubmit = this.page.locator(`xpath=${L.grnWorkflowSummarySubmitBtn}`).first();
        const appeared = await wfSubmit.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
        if (appeared) {
            await wfSubmit.click();
            console.log('[GRN] Confirmed Workflow Summary popup');
        } else {
            console.log('[GRN] Workflow Summary popup did not appear');
        }
        await this.page.waitForURL(/\/inwards\/\d+/, { timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log(`[GRN] GRN created → ${this.page.url()}`);
    }

    // Approve the GRN (Stock Inward) until status = Inwarded.
    async approveGrnUntilInwarded(comments = 'Approved by automation') {
        const inwarded = async (t = 1500) =>
            await this.page.locator(`xpath=${L.grnInwardedStatus}`).first().waitFor({ state: 'visible', timeout: t }).then(() => true, () => false);

        for (let i = 0; i < 10; i++) {
            if (await inwarded()) {
                console.log(`[GRN] Status Inwarded after ${i} approval(s).`);
                return;
            }
            const approveVisible = await this.page.locator(`xpath=${L.poApproveBtn}`).first()
                .waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
            if (approveVisible) {
                console.log(`[GRN] Approving stage ${i + 1}...`);
                await this._approveWithNotes(comments, 'GRN');
            } else {
                if (await inwarded()) return;
                // Don't conclude "no Approve" from one 4s probe. This page renders its
                // header actions LATE — the same race documented on the invoice detail
                // page — and on 2026-09-16 a GRN that had passed two stages reported
                // Approve missing AND "Reassign option not available", i.e. neither
                // control had mounted yet, and the chain died one step from Inwarded.
                // Reload once and look again before falling back to a reassign.
                console.log('[GRN] Approve not visible — reloading and re-checking...');
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await this.page.waitForTimeout(6000);
                if (await inwarded()) {
                    console.log(`[GRN] Status Inwarded after ${i} approval(s) (seen after reload).`);
                    return;
                }
                const approveAfterReload = await this.page.locator(`xpath=${L.poApproveBtn}`).first()
                    .waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false);
                if (approveAfterReload) {
                    console.log(`[GRN] Approve appeared after reload — approving stage ${i + 1}...`);
                    await this._approveWithNotes(comments, 'GRN');
                    continue;
                }
                console.log('[GRN] Approve still missing — reassigning approver to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'GRN'))) break;
            }
        }
        if (!(await inwarded())) throw new Error('GRN did not reach Inwarded status');
    }

    async assertGrnInwarded() {
        await expect(this.page.locator(`xpath=${L.grnInwardedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[GRN] Status is Inwarded');
    }

    async saveGrnCode() {
        const url = this.page.url();
        const bodyText = await this.page.locator('body').textContent() ?? '';
        const m = bodyText.match(/INW-[A-Z0-9\-]*\d+/i);
        const code = m ? m[0].trim() : null;
        const idMatch = url.match(/\/inwards\/(\d+)/);
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedGrn = { code, id: idMatch ? idMatch[1] : null, url };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        console.log(`[GRN] Saved to NSEFoundationData.json → savedGrn.code = "${code}"`);
        return code;
    }

    // ── PO → Invoice (create, match the PO's GRN, approve until Pending Sync) ──

    // Open the saved PO directly (re-login on the capp domain if redirected).
    /** `po` ({ code, url }) opens that PO instead of the saved one, without
     *  touching the shared data file. */
    async openSavedPurchaseOrder(data, po = null) {
        const fresh = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        const { url, code } = po ?? fresh.savedPurchaseOrder;
        console.log(`[PO] Opening saved PO ${code} → ${url}`);
        await this.page.goto(url, { waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(3000);

        if (/nse-auth-uat\.aerchain\.io/.test(this.page.url())) {
            console.log('[PO] Redirected to login for capp domain — logging in again...');
            const emailField = this.page.locator(L.loginEmailField).first();
            if (await emailField.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await emailField.fill(data.login.email);
                await this.page.locator(L.loginContinueBtn).click();
            }
            const pwField = this.page.locator(L.loginPasswordField).first();
            if (await pwField.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) {
                await pwField.fill(data.login.password);
                await this.page.locator(L.loginSubmitBtn).click();
            } else {
                console.log('[PO] Password step skipped (SSO) — continuing.');
            }
        }

        await this.page.waitForURL(/\/purchase-orders\/\d+/, { timeout: 120000 });
        await this.page.waitForTimeout(2000);
        console.log(`[PO] On PO page: ${this.page.url()}`);
    }

    async clickPoCreateInvoice() {
        // Same late-rendering Create action as clickPoCreateGrn — wait, don't
        // rely on the 5s default actionTimeout.
        const createBtn = this.page.locator(`xpath=${L.poCreateBtn}`).first();
        await createBtn.waitFor({ state: 'visible', timeout: 120000 });
        await createBtn.click();
        await this.page.waitForTimeout(800);
        const inv = this.page.locator(`xpath=${L.poCreateInvoiceOption}`).first();
        await inv.waitFor({ state: 'visible', timeout: 120000 });
        await inv.click();
        console.log('[INV] Create → Invoice clicked');
        await this.page.waitForTimeout(1500);
    }

    async submitSelectPoItemsForInvoice() {
        const submit = this.page.locator(`xpath=${L.selectPoItemsSubmitBtn}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log('[INV] Submitted Select PO Items popup');
        await this.page.waitForTimeout(1500);
    }

    async confirmInvoiceCreation() {
        const proceed = this.page.locator(`xpath=${L.confirmInvoiceProceedBtn}`).first();
        await proceed.waitFor({ state: 'visible', timeout: 120000 });
        await proceed.click();
        console.log('[INV] Proceeded Confirm Invoice Creation');
        await this.page.waitForURL(/\/invoices\/new/, { timeout: 120000 });
        await this.page.waitForTimeout(2500);
        console.log(`[INV] On Create Invoice page: ${this.page.url()}`);
    }

    async uploadInvoiceDocument(data) {
        const input = this.page.locator(L.invoiceUploadInput).first();
        const filePath = path.resolve(data.invoice.documentPath);
        await input.setInputFiles(filePath);
        console.log(`[INV] Uploaded invoice document: ${filePath}`);
        // PO invoices may arrive with the template preset, so the form is ready
        // when Invoice Number shows (what fillInvoiceDetails waits for next).
        await waitForInvoiceExtraction(this.page, { tag: 'INV', ready: this.page.locator(`xpath=${L.invoiceNumberInput}`).first() });
    }

    // Bump the stored invoice number by 1 (e.g. INV-AUTO-001 → INV-AUTO-002) and
    // persist it back to NSEFoundationData.json. The app rejects duplicate invoice
    // numbers, so every run must use a fresh one.
    _nextInvoiceNumber() {
        // One counter for every worker (see pages/fixturePath.js); the minted
        // number is also written into this instance's own fixture file.
        const next = nextInvoiceNumber(this._dataPath());
        console.log(`[INV] Invoice number minted: ${next}`);
        return next;
    }

    async fillInvoiceDetails(data) {
        // Use a fresh, incremented invoice number each run (duplicate check in app)
        const invoiceNumber = this._nextInvoiceNumber();
        const num = this.page.locator(`xpath=${L.invoiceNumberInput}`).first();
        await num.waitFor({ state: 'visible', timeout: 120000 });
        await num.fill(invoiceNumber);
        // Invoice Date = today as the SERVER sees it (UTC) - see serverToday().
        const today = serverToday();
        await this._pickReactDate(this.page.locator(L.invoiceDateInput).first(), today);
        console.log(`[INV] Filled Invoice Number (${invoiceNumber}) + Invoice Date (${today})`);
    }

    // MUI Autocomplete: click field → click the "No" option
    async _selectAutocompleteNo(fieldXpath, label) {
        const field = this.page.locator(`xpath=${fieldXpath}`).first();
        await field.scrollIntoViewIfNeeded();
        await field.click();
        await this.page.waitForTimeout(700);
        const no = this.page.locator(`xpath=${L.autocompleteNoOption}`).first();
        await no.waitFor({ state: 'visible', timeout: 120000 });
        await no.click();
        await this.page.waitForTimeout(500);
        console.log(`[INV] ${label} → No`);
    }

    async setInvoiceGeneralDetailsNo() {
        await this._selectAutocompleteNo(L.invoicePeriodBasedField, 'Period based Invoicing');
        await this._selectAutocompleteNo(L.invoiceExtraBillingField, 'Extra billing');
        await this.selectInvoiceYesNo('Is Retention Required', 'No');
    }

    // FIX → Item Matching popup → Add GRN (the PO's GRN) → Submit
    //
    // `reselect` — the GRN is ALREADY ticked in the Add GRN multi-select when the
    // popup is reopened on a rejected invoice's edit form, so the first click
    // DESELECTS it and the invoice resubmits unmatched. The option's selected state
    // drives the clicking where the DOM exposes it; where it doesn't, this flag is
    // the fallback (click twice: off → on, leaving it matched again).
    async matchGrnInItemMatching({ reselect = false } = {}) {
        const fix = this.page.locator(`xpath=${L.invoiceFixBtn}`).first();
        await fix.scrollIntoViewIfNeeded();
        await fix.click();
        console.log('[INV] Clicked FIX → Item Matching');
        await this.page.waitForTimeout(2000);

        // GRN created for this PO
        const fresh = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        const grnCode = fresh.savedGrn && fresh.savedGrn.code;

        const addGrn = this.page.locator(`xpath=${L.itemMatchingAddGrnField}`).first();
        await addGrn.waitFor({ state: 'visible', timeout: 120000 });
        await addGrn.click();
        await this.page.waitForTimeout(1000);
        const opt = grnCode
            ? this.page.locator(`xpath=${L.itemMatchingGrnOption(grnCode)}`).first()
            : this.page.locator(`xpath=//li[@role='option'][contains(normalize-space(.),'INW-')]`).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });

        // 'true' / 'false' when the option reports its state, null when it doesn't.
        const selectedState = async () => {
            const aria = await opt.getAttribute('aria-selected').catch(() => null);
            if (aria === 'true' || aria === 'false') return aria === 'true';
            const cls = (await opt.getAttribute('class').catch(() => null)) ?? '';
            if (/Mui-selected/.test(cls)) return true;
            const box = opt.locator(`input[type='checkbox']`).first();
            if (await box.count().catch(() => 0)) return await box.isChecked().catch(() => null);
            return null;
        };

        const before = await selectedState();
        const clicks = before === null ? (reselect ? 2 : 1) : 4; // known state → click until ticked
        for (let i = 0; i < clicks; i++) {
            await opt.click();
            await this.page.waitForTimeout(800);
            if (before !== null && await selectedState() === true) break;
        }
        const after = await selectedState();
        if (after === false) {
            throw new Error(`[INV] GRN ${grnCode || '(first)'} stayed deselected in Item Matching — it would resubmit unmatched.`);
        }
        console.log(`[INV] Selected GRN ${grnCode || '(first)'} in Item Matching`
            + ` (was ${before === null ? 'state-unknown' : before ? 'already ticked' : 'unticked'})`);

        // Close the multi-select dropdown by clicking the dialog heading, then Submit
        await this.page.locator(`xpath=(//div[@role='dialog']//*[contains(normalize-space(text()),'Item Matching')])[1]`)
            .first().click({ force: true }).catch(() => {});
        await this.page.waitForTimeout(500);
        const submit = this.page.locator(`xpath=${L.itemMatchingSubmitBtn}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log('[INV] Submitted Item Matching');
        await this.page.waitForTimeout(2000);
    }

    async submitInvoice() {
        // Header Submit (no popup open yet → the only visible Submit)
        const submit = this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first();
        await submit.scrollIntoViewIfNeeded().catch(() => {});
        await submit.click();
        console.log('[INV] Clicked Submit (create page)');
        await this.page.waitForTimeout(1500);

        // "Validations" popup → Proceed
        const proceed = this.page.locator(`xpath=${L.invoiceValidationProceedBtn}`).first();
        if (await proceed.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)) {
            await proceed.click();
            console.log('[INV] Proceeded Validations popup');
        } else {
            console.log('[INV] Validations popup did not appear');
        }
        await this.page.waitForTimeout(2000);

        // "Workflow Summary" popup → Submit (verified to actually close)
        await this._confirmInvoiceWorkflowSummary('INV');
        // Must land on the invoice detail page. The old /\/invoices\/\d+/ pattern
        // also matched /invoices/<id>/edit, so a submit that never left the edit
        // form was logged as a success and failed much later instead.
        await this.page.waitForURL(/\/invoices\/\d+(?:$|\/(?!edit))/, { timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log(`[INV] Invoice submitted → ${this.page.url()}`);
    }

    /** Clear the invoice REVIEW stage, the first stage of every invoice workflow
     *  since QA's change of 2026-09-17: the header offers Review + Reject and NO
     *  Approve, and the invoice reads "Pending Review" until the review is
     *  submitted. Review opens the invoice in EDIT mode; submitting it there runs
     *  the same Validations -> Workflow Summary dialogs as a create submit and
     *  hands the invoice on to the approval stages.
     *
     *  Returns true when a review gate was found AND cleared, false when there was
     *  none to clear, so a caller can treat it as "did I just make progress?".
     *  It deliberately does not throw on a missing gate: most invoices reach this
     *  helper already past review.
     *
     *  This was invisible until 2026-09-17: approveInvoiceUntilPendingSync spun its
     *  full 12 iterations looking for an Approve button that the review stage never
     *  shows, then died on the test timeout with a screenshot of a still-loading
     *  page - which read as app slowness rather than a workflow change. */
    /**
     * Clear the review gate. `rematchGrn` re-applies FIX → Item Matching → GRN on
     * the review EDIT form before submitting.
     *
     * Needed for the 2nd and subsequent invoices against the same PO/GRN (QA,
     * 2026-09-22): the existing match does not survive into the review form, and
     * submitting without re-matching is refused SILENTLY — the page simply stays
     * on /invoices/<id>/edit with nothing in the DOM. Identical symptom to the
     * reject-edit path, where editInvoiceLowerQtyAndSubmit already re-matches for
     * the same reason. `qty` is re-asserted after the match, because Item Matching
     * pushes the GRN's matched qty back into the row.
     */
    async submitInvoiceReviewStage(tag = 'INV', { rematchGrn = false, qty = null } = {}) {
        const review = this.page.locator(`xpath=${L.invoiceReviewBtn}`).first();
        if (!(await review.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) return false;

        await review.scrollIntoViewIfNeeded().catch(() => {});
        await review.click();
        console.log(`[${tag}] Review stage → opening the invoice in edit mode`);
        await this.page.waitForURL(/\/invoices\/\d+\/edit/, { timeout: 30000 }).catch(() => {});
        if (!/\/invoices\/\d+\/edit/.test(this.page.url())) {
            console.log(`[${tag}] Review did not open the edit page (${this.page.url()})`);
            return false;
        }
        await this.page.waitForTimeout(2500);
        await answerBlankRetention(this.page, tag);

        if (rematchGrn) {
            await this.matchGrnInItemMatching();
            if (qty != null) await this.ensureInvoiceQty(qty);
            console.log(`[${tag}] Re-matched the GRN on the review form`);
        }

        const submit = this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        console.log(`[${tag}] Submitted the review`);
        await this.page.waitForTimeout(1500);

        // Same two dialogs as a create submit. Proceed matches "Proceed Anyway" too.
        const proceed = this.page.locator(`xpath=${L.invoiceValidationProceedBtn}`).first();
        if (await proceed.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)) {
            await proceed.click();
            console.log(`[${tag}] Proceeded Validations popup (review)`);
        }
        await this.page.waitForTimeout(1500);
        await this._confirmInvoiceWorkflowSummary(`${tag} review`);

        // Back on the detail page the header should now carry the approval actions.
        await this.page.waitForURL(/\/invoices\/\d+(?:$|\/(?!edit))/, { timeout: 60000 }).catch(() => {});
        await this.page.waitForTimeout(3000);

        // STILL on /edit means the review submit was REFUSED, not cleared. This
        // used to `return true` regardless, and the caller's approval loop reads
        // that as progress — so a silently refused review was re-submitted six
        // times over ~10 minutes, logging "Review stage cleared" each pass while
        // the URL never changed (observed 2026-09-22, Invoice-FNSE-26-542, the
        // 2nd invoice against a partially-consumed PO, error-context DOM clean).
        // Returning false lets the caller stop and report honestly instead.
        if (/\/invoices\/\d+\/edit/.test(this.page.url())) {
            console.log(`[${tag}] Review submit was REFUSED — still on ${this.page.url()} with no error in the DOM`);
            return false;
        }

        console.log(`[${tag}] Review stage cleared → ${this.page.url()}`);
        return true;
    }

    // Approve the invoice through all stages until it reaches "Pending Sync".
    // After the final approval the Approve button disappears and the status flips
    // to "Pending Sync" — the terminal state for this test. (It only becomes
    // "Accounted" after an external acknowledgement, which is out of scope.)
    async approveInvoiceUntilPendingSync(comments = 'Approved by automation', { acceptSyncFailed = true } = {}) {
        // An approved invoice settles on Pending Sync OR Sync Failed, and BOTH are
        // acknowledgeable through to Accounted — QA rule, 2026-09-09. Measured the
        // same day: Invoice-FNSE-26-388 finished approvals on Sync Failed, the ack
        // POST returned 200 {"success":true}, and the invoice went to Accounted
        // with "+ Payment" offered.
        //
        // Hence the default is true. It used to be false, which made every caller
        // that did not opt in throw "Invoice did not reach Pending Sync status" on
        // an invoice that was perfectly ackable — scenario 1 died exactly that way.
        // Pass { acceptSyncFailed: false } only for a test whose POINT is that the
        // invoice must reach Pending Sync specifically.
        const pendingSync = async (t = 1500) => {
            if (await this.page.locator(`xpath=${L.invoicePendingSyncStatus}`).first()
                    .waitFor({ state: 'visible', timeout: t }).then(() => true, () => false)) return true;
            if (!acceptSyncFailed) return false;
            return await this.page.locator(`xpath=${L.invoiceSyncFailedStatus}`).first()
                .waitFor({ state: 'visible', timeout: t }).then(() => true, () => false);
        };
        const pendingApproval = async (t = 1500) =>
            await this.page.locator(`xpath=${L.invoicePendingApprovalStatus}`).first().waitFor({ state: 'visible', timeout: t }).then(() => true, () => false);

        // A SINGLE 4s probe is not enough on this page. The v3 invoice detail view
        // renders its header actions and status badge late — heavier than the PO
        // page because of the line-item grid — so a bare isVisible check missed
        // both the Approve button AND the Pending Approval badge on most passes.
        // Scenario 1 on 2026-09-10 burned all 12 iterations logging "No Approve
        // button and not Pending Approval" while the failure screenshot showed
        // Invoice-FNSE-26-404 Pending Approval with Approve right there in the
        // header (it did find it on pass 5, which is what gives the timing away).
        // _waitForApproveButton reloads and re-polls, exactly as the PO loop now
        // does.
        for (let i = 0; i < 12; i++) {
            if (await pendingSync()) {
                console.log(`[INV] Status Pending Sync after ${i} approval(s).`);
                return;
            }
            // REVIEW STAGE FIRST. Since 2026-09-17 every invoice workflow opens on a
            // review gate that shows Review + Reject and no Approve, so hunting for
            // Approve here would burn all 12 iterations against a button that cannot
            // exist yet. Clearing the gate is progress, so retry the iteration.
            if (await this.submitInvoiceReviewStage('INV')) continue;
            const approveVisible = await this._waitForApproveButton({
                tag: 'INV',
                selector: L.poApproveBtn,
                stopWhen: pendingSync,
            });
            if (approveVisible) {
                console.log(`[INV] Approving stage ${i + 1}...`);
                await this._approveWithNotes(comments, 'INV');
                continue;
            }
            if (await pendingSync()) {
                console.log(`[INV] Status Pending Sync after ${i} approval(s).`);
                return;
            }
            // No Approve button. If still Pending Approval, the approver isn't us —
            // reassign and retry. Otherwise the badge may be mid-transition; reload.
            if (await pendingApproval(4000)) {
                console.log('[INV] Approve missing while Pending Approval — reassigning to NSEF Support Admin...');
                if (!(await this.reassignWorkflowApprover('Reassigned for automated testing', 'INV'))) break;
                continue;
            }
            console.log('[INV] No Approve button and not Pending Approval — reloading to re-check status...');
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        if (!(await pendingSync())) {
            throw new Error(acceptSyncFailed
                ? 'Invoice reached neither Pending Sync nor Sync Failed'
                : 'Invoice did not reach Pending Sync status');
        }
    }

    /** Assert the invoice has settled somewhere acknowledgeable: Pending Sync or
     *  Sync Failed (QA rule, 2026-09-09 — the ack applies to both). Returns which.
     *  `strict:true` demands Pending Sync, for a test about that state itself. */
    async assertInvoicePendingSync({ strict = false } = {}) {
        if (strict) {
            await expect(this.page.locator(`xpath=${L.invoicePendingSyncStatus}`).first())
                .toBeVisible({ timeout: 120000 });
            console.log('[INV] Status is Pending Sync');
            return 'Pending Sync';
        }
        return await this.assertInvoiceReadyForAck();
    }

    async saveInvoiceCode() {
        // POLL for the code, the same way saveSourcingEventCode does. A single
        // read here is a race against the invoice page painting: on the S131 run
        // of 2026-09-21 the invoice was created fine (/invoices/1224) but the
        // scrape came back null, that null was WRITTEN TO THE FIXTURE, and the
        // test died two lines later on an empty code. Worse, a null in
        // savedInvoice silently poisons acknowledgeInvoice(), which would POST
        // EXPENSE_RECORD_NO: null. Never persist a null — throw instead.
        let code = null;
        for (let i = 0; i < 12; i++) { // up to ~60s
            const bodyText = await this.page.locator('body').textContent() ?? '';
            const m = bodyText.match(/Invoice-[A-Z0-9\-]*\d+/i);
            if (m) { code = m[0].trim(); break; }
            console.log(`[INV] Invoice code not displayed yet — waiting (${i + 1}/12)...`);
            await this.page.waitForTimeout(5000);
        }
        const url = this.page.url();
        if (!code) {
            throw new Error(`Invoice code never appeared on ${url} — not saving`);
        }

        const idMatch = url.match(/\/invoices\/(\d+)/);
        const dataPath = this._dataPath();
        const current = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
        current.savedInvoice = { code, id: idMatch ? idMatch[1] : null, url };
        fs.writeFileSync(dataPath, JSON.stringify(current, null, 4), 'utf-8');
        console.log(`[INV] Saved to NSEFoundationData.json → savedInvoice.code = "${code}"`);
        return code;
    }

    // ── External acknowledgement (invoice → Accounted) ─────────────────────────

    /**
     * POST the invoice acknowledgement to the external API so a Pending Sync
     * invoice flips to "Accounted". EXPENSE_RECORD_NO = saved invoice code and
     * response_body_reference = the invoice number, both read fresh from disk so
     * they match the invoice the last flow created. The X-API-Key is read from
     * the NSEF_INVOICE_ACK_KEY env var (.env) — never hardcoded.
     */
    async acknowledgeInvoice(data) {
        const fresh = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        const expenseRecordNo = fresh.savedInvoice?.code;
        const responseBodyRef = fresh.invoice?.invoiceNumber;
        // Prefer the env var (.env) but fall back to the committed data key so the
        // test runs without local .env setup.
        const apiKey = process.env.NSEF_INVOICE_ACK_KEY || data.invoice.ackApiKey;
        if (!apiKey) throw new Error('Invoice ack API key missing (NSEF_INVOICE_ACK_KEY env or invoice.ackApiKey)');
        if (!expenseRecordNo) throw new Error('savedInvoice.code missing — run the invoice flow first');

        const payload = {
            transactionData: {
                EXPENSE_RECORD_NO: expenseRecordNo,
                success: true,
                operation: 'create',
                response_body_reference: responseBodyRef,
                templateId: data.invoice.ackTemplateId ?? 1233,
            },
        };
        console.log(`[ACK] POST ${data.invoice.ackUrl} → EXPENSE_RECORD_NO="${expenseRecordNo}", response_body_reference="${responseBodyRef}"`);
        // Retry transient transport failures. The ack is a single POST at the very
        // end of a ~20 minute chain, so losing it to one flaky socket throws away
        // the whole run — which is exactly what happened on 2026-09-10
        // ("apiRequestContext.post: read ETIMEDOUT" on Invoice-FNSE-26-408, an
        // invoice that acked fine moments later). Retrying is safe: the ack is
        // idempotent per EXPENSE_RECORD_NO.
        // A 502/503/504 from the gateway is transient too (2026-12-11: "503 Service
        // Unavailable" on Invoice-FNSE-26-1260 cost a whole advance chain), so those
        // are retried as well, 30s apart.
        let resp;
        const ATTEMPTS = 6;
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
            try {
                resp = await this.page.request.post(data.invoice.ackUrl, {
                    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
                    data: payload,
                    timeout: 60000,
                });
                if (![502, 503, 504].includes(resp.status()) || attempt === ATTEMPTS) break;
                console.log(`[ACK] POST attempt ${attempt} got HTTP ${resp.status()} — retrying in 30s...`);
            } catch (e) {
                const why = String(e).split('\n')[0];
                if (attempt === ATTEMPTS) throw new Error(`[ACK] POST failed after ${ATTEMPTS} attempts — ${why}`);
                console.log(`[ACK] POST attempt ${attempt} failed (${why}) — retrying in 30s...`);
            }
            await this.page.waitForTimeout(30000);
        }
        const body = await resp.text().catch(() => '');
        console.log(`[ACK] Response ${resp.status()}: ${body.slice(0, 300)}`);
        expect(resp.ok(), `Ack API returned ${resp.status()}: ${body}`).toBeTruthy();
        await this.page.waitForTimeout(2000); // let the backend apply the status change
        return resp;
    }

    /** Open the invoice created by the last flow (capp domain — re-login if redirected). */
    async openSavedInvoice(data) {
        const fresh = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        const { url, code } = fresh.savedInvoice;
        console.log(`[INV] Opening saved invoice ${code} → ${url}`);
        await this.page.goto(url, { waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(3000);

        if (/nse-auth-uat\.aerchain\.io/.test(this.page.url())) {
            console.log('[INV] Redirected to login for capp domain — logging in again...');
            const emailField = this.page.locator(L.loginEmailField).first();
            if (await emailField.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await emailField.fill(data.login.email);
                await this.page.locator(L.loginContinueBtn).click();
            }
            const pwField = this.page.locator(L.loginPasswordField).first();
            if (await pwField.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) {
                await pwField.fill(data.login.password);
                await this.page.locator(L.loginSubmitBtn).click();
            }
        }
        await this.page.waitForURL(/\/invoices\/\d+/, { timeout: 120000 });
        await this.page.waitForTimeout(2000);
        console.log(`[INV] On invoice page: ${this.page.url()}`);
    }

    /** Assert the invoice status is "Accounted" (reload-retry — the flip can lag the ack). */
    /** Read every status chip currently rendered on an old-capp detail page.
     *  Used to report what state a doc is ACTUALLY in when a precondition fails. */
    async _readDocStatusChips() {
        const known = ['Draft', 'Pending Approval', 'Approved', 'Rejected', 'Cancelled',
            'Accounted', 'Pending Sync', 'Sync Failed', 'Completed', 'Inwarded',
            'Released', 'Processed', 'Partially Processed', 'Recalled'];
        return await this.page.evaluate((known) => {
            const out = new Set();
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.innerText || '').trim();
                if (known.includes(t)) out.add(t);
            }
            return [...out];
        }, known);
    }

    /** Assert an old-capp doc's header status reads `status`, tolerating the late
     *  chip render with a few reloads. On a miss it reports the status the page
     *  DOES show — a wrong-state precondition otherwise surfaces only as an
     *  opaque "element is not enabled" timeout further down the test. */
    async assertCappDocStatus(status, tag = 'DOC') {
        const chip = this.page.locator(`xpath=//*[normalize-space(text())='${status}']`).first();
        for (let i = 0; i < 4; i++) {
            if (await chip.waitFor({ state: 'visible', timeout: 2500 }).then(() => true, () => false)) {
                console.log(`[${tag}] Status is ${status}`);
                return;
            }
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(2500);
        }
        throw new Error(`[${tag}] expected status "${status}" but the page shows ` +
            JSON.stringify(await this._readDocStatusChips()));
    }

    async assertInvoiceAccounted() {
        const accounted = async (t = 2000) =>
            await this.page.locator(`xpath=${L.invoiceAccountedStatus}`).first().waitFor({ state: 'visible', timeout: t }).then(() => true, () => false);
        for (let i = 0; i < 6; i++) {
            if (await accounted(2000)) { console.log('[INV] Status is Accounted'); return; }
            console.log(`[INV] Not Accounted yet — reloading (${i + 1}/6)...`);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        await expect(this.page.locator(`xpath=${L.invoiceAccountedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
    }

    // ── Invoice payment ────────────────────────────────────────────────────────

    /** Read the "Invoice Amount" from the invoice Overview as a number (₹ 2,00,000.00 → 200000). */
    /**
     * Read the invoice's Invoice Amount.
     *
     * The page renders "₹ 0.00" placeholders and fills them a moment later, so a
     * single reading can capture 0 — which then gets typed into Paid Amount as a
     * zero payment. Observed 2026-09-10 on Invoice-FNSE-26-408, an invoice
     * genuinely worth ₹1,00,000. A zero invoice is never valid in this flow, so
     * poll until a non-zero figure appears and fail loudly if it never does,
     * rather than silently paying nothing.
     */
    async readInvoiceAmount({ timeoutMs = 30000 } = {}) {
        const el = this.page.locator(`xpath=${L.invoiceAmountValue}`).first();
        await el.waitFor({ state: 'visible', timeout: 120000 });
        const deadline = Date.now() + timeoutMs;
        let amount = 0;
        let seen = '';
        while (Date.now() < deadline) {
            seen = (await el.textContent().catch(() => '')) ?? '';
            amount = parseFloat(seen.replace(/[₹,\s]/g, ''));
            if (Number.isFinite(amount) && amount > 0) {
                console.log(`[INV] Invoice Amount = ${amount}`);
                return amount;
            }
            await this.page.waitForTimeout(1000);
        }
        throw new Error(`[INV] Invoice Amount never became non-zero (last read "${seen.trim()}") `
            + '— paying 0 would silently create a meaningless payment');
    }

    // ── Invoice payment through the integration inbound API ─────────────────────

    /**
     * POST a payment for an Accounted invoice to the inbound payment API
     * (/payment/create), the way the ERP does. `paidAmount` is the gross amount
     * (line_items_paid_amount) and `tdsAmount` the TDS withheld (tdsAdj); the app
     * should show TDS Deducted = tdsAmount and Paid Amount = paidAmount - tdsAmount.
     *
     * Single attempt on purpose: this CREATES a payment, so a retry after a
     * timeout whose request did land would book the payment twice.
     */
    async createInvoicePaymentViaApi(data, args) {
        const r = await this.postInvoicePaymentViaApi(data, args);
        expect(r.ok, `Payment API returned ${r.status}: ${r.body}`).toBeTruthy();
        // A 2xx is not enough: these APIs answer 200 with success:0/false on a
        // business rejection.
        if (r.rejected) throw new Error(`[PAY-API] payment rejected: ${r.body}`);
        return r.json;
    }

    /**
     * Same POST as createInvoicePaymentViaApi, but never throws on a refusal:
     * returns { status, ok, json, body, rejected } so negative cases (overpayment,
     * a repeated UTR) can assert on what the API said. rejected = non-2xx, or a
     * 2xx carrying success:false/0.
     */
    async postInvoicePaymentViaApi(data, { invoiceCode, paidAmount, tdsAmount = 0, utr, paymentDate }) {
        const apiKey = process.env.NSEF_INVOICE_ACK_KEY || data.invoice.ackApiKey;
        const url = data.invoice.paymentApiUrl;
        if (!apiKey) throw new Error('Inbound API key missing (NSEF_INVOICE_ACK_KEY env or invoice.ackApiKey)');
        if (!url) throw new Error('invoice.paymentApiUrl missing in NSEFoundationData.json');
        if (!invoiceCode) throw new Error('invoice code missing — run the invoice flow first');

        // API date format is MM-DD-YYYY; paymentDate comes in as YYYY-MM-DD.
        const [y, m, d] = paymentDate.split('-');
        const payload = {
            transactionData: {
                items: [{
                    line_items_invoice: invoiceCode,
                    invoiceType: 'PO/Invoice',
                    line_items_paid_amount: paidAmount,
                    tdsAdj: tdsAmount,
                    advAdj: 0,
                    line_items_actual_amount: String(paidAmount),
                    line_items_due_amount: 0,
                    line_items_transaction_number: utr,
                }],
                source: 'Oracle',
                remarks: 'Automation Purpose',
                currency: 'INR',
                reference: null,
                templateId: String(data.invoice.paymentTemplateId ?? 444),
                general_details_paid_amount: paidAmount,
                general_details_utr: utr,
                general_details_payment_date: `${m}-${d}-${y}`,
                general_details_payment_mode: 'other',
                aggregate_section_total_amount: String(paidAmount),
            },
        };
        console.log(`[PAY-API] POST ${url} → ${JSON.stringify(payload)}`);
        const resp = await this.page.request.post(url, {
            headers: {
                'accept': 'application/json',
                'content-type': 'application/json; charset=UTF-8',
                'x-api-key': apiKey,
            },
            data: payload,
            timeout: 120000,
        });
        const body = await resp.text().catch(() => '');
        console.log(`[PAY-API] Response ${resp.status()}: ${body.slice(0, 500)}`);
        let json = null;
        try { json = JSON.parse(body); } catch { /* non-JSON body */ }
        const rejected = !resp.ok() || (json && (json.success === false || json.success === 0));
        return { status: resp.status(), ok: resp.ok(), json, body: body.slice(0, 500), rejected: !!rejected };
    }

    /**
     * The invoice listing's "Payment Status" cell for `invoiceCode` (blank until
     * a payment lands). Searches the listing by code and polls, because the
     * inbound payment is applied asynchronously. Returns '' if the row or the
     * column is not found before the deadline; `ready` decides when to stop early.
     */
    async readInvoicePaymentStatus(invoiceCode, { timeoutMs = 180000, ready = s => !!s, status = 'Accounted' } = {}) {
        // The v3 invoice listing leaves Accounted invoices out of its default view
        // and its search (2026-12-11: Invoice-FNSE-26-1246 searched → "No data"),
        // so filter Status=<status> first — the same way S81 finds them.
        const deadline = Date.now() + timeoutMs;
        let payStatus = '';
        for (let i = 1; ; i++) {
            const listing = new v3ListingActions(this.page, listingData.modules.invoice);
            await listing.navigateToListingPage(listingData.baseUrl);
            await listing.waitForListingPageLoad(120000);
            await listing.applyColumnFilter('Status', status);
            const search = this.page.locator('xpath=//input[contains(@placeholder,"Search")]').first();
            if (await search.isVisible().catch(() => false)) {
                await search.fill(invoiceCode);
                await this.page.waitForTimeout(5000);
            }
            await this.page.waitForFunction(
                code => [...document.querySelectorAll('tbody tr')].some(r => r.innerText.includes(code)),
                invoiceCode, { timeout: 60000 },
            ).catch(() => {});
            payStatus = await this.page.evaluate(code => {
                const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
                const ci = ths.findIndex(h => h.startsWith('Payment Status'));
                const row = [...document.querySelectorAll('tbody tr')].find(r => r.innerText.includes(code));
                if (ci < 0) return '<no Payment Status column>';
                if (!row) return '';
                const td = row.querySelectorAll('td')[ci];
                const text = ((td || {}).textContent || '').trim();
                if (text) return text;
                // The column is an icon: <span class="progress-in-progress|progress-completed|…">.
                const icon = td?.querySelector('[class*="progress-"]');
                const state = (icon?.className.match(/progress-([a-z-]+)/) || [])[1] || '';
                return { 'in-progress': 'Partial', 'completed': 'Paid' }[state] || (state ? `icon:${state}` : '');
            }, invoiceCode);
            console.log(`[PAY] ${invoiceCode} listing (Status=${status}) Payment Status = "${payStatus}"`);
            if (ready(payStatus) || Date.now() > deadline) return payStatus;
            await this.page.waitForTimeout(10000);
        }
    }

    /**
     * Read money figures off the invoice header by label, e.g. Invoice Amount,
     * TDS Deducted, Paid Amount. Returns { label: { text, value } } where value
     * is the parsed number (₹ 1,50,000.00 → 150000) or NaN if unreadable.
     */
    /** Invoice view: the text shown after each label (first non-empty leaf
     *  within the next few), e.g. { Department: 'Premises' }. */
    async readInvoiceFiguresText(labels) {
        await this.page.getByText('General Details').first().waitFor({ state: 'visible', timeout: 120000 }).catch(() => {});
        return this.page.evaluate((labels) => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const leaves = [...document.querySelectorAll('body *')].filter(e => !e.children.length && vis(e));
            const out = {};
            for (const label of labels) {
                const i = leaves.findIndex(e => txt(e).replace(/:\s*$/, '') === label);
                const val = i < 0 ? null : leaves.slice(i + 1, i + 4).find(e => txt(e));
                out[label] = val ? txt(val) : null;
            }
            return out;
        }, labels);
    }

    async readInvoiceFigures(labels) {
        const raw = await this.page.evaluate((labels) => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const norm = s => s.replace(/:\s*$/, '').toLowerCase();
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const leaves = [...document.querySelectorAll('body *')].filter(e => !e.children.length && vis(e));
            const out = {};
            for (const label of labels) {
                const i = leaves.findIndex(e => norm(txt(e)) === label.toLowerCase());
                if (i < 0) { out[label] = null; continue; }
                const val = leaves.slice(i + 1, i + 6).find(e => /\d/.test(txt(e)));
                out[label] = val ? txt(val) : '';
            }
            return out;
        }, labels);
        const res = {};
        for (const label of labels) {
            const text = raw[label];
            res[label] = { text, value: text == null ? NaN : parseFloat(text.replace(/[^\d.\-]/g, '')) };
        }
        console.log(`[INV] figures → ${JSON.stringify(raw)}`);
        return res;
    }

    /**
     * Reload the invoice until the payment shows (TDS Deducted and Paid Amount
     * both non-zero), then return the figures. The inbound payment is applied
     * asynchronously, so the first view after the POST can still show zeros.
     */
    async waitForInvoicePaymentFigures(timeoutMs = 180000, {
        labels = ['Invoice Amount', 'TDS Deducted', 'Paid Amount'],
        ready = f => f['TDS Deducted'].value > 0 && f['Paid Amount'].value > 0,
    } = {}) {
        const deadline = Date.now() + timeoutMs;
        let figs;
        for (let i = 1; ; i++) {
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.locator(`xpath=${L.invoiceAmountValue}`).first()
                .waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
            await this.page.waitForTimeout(3000);
            figs = await this.readInvoiceFigures(labels);
            if (ready(figs)) return figs;
            if (Date.now() > deadline) break;
            console.log(`[INV] payment not reflected yet — reloading (${i})...`);
            await this.page.waitForTimeout(10000);
        }
        return figs;
    }

    /** Open the "Converting to Payment" drawer via the + Payment button. */
    async clickAddPayment() {
        await this.page.locator(`xpath=${L.invoiceAddPaymentBtn}`).first().click();
        await this.page.locator(`xpath=${L.paymentDrawerHeading}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1000);
    }

    /** Fill the payment form: Paid Amount, a unique UTR, and the payment date. */
    async fillPaymentForm(amount, utr, dateStr) {
        await this.page.locator(L.paymentPaidAmountInput).first().fill(String(amount));
        await this.page.locator(L.paymentUtrInput).first().fill(utr);
        await this._pickReactDate(this.page.locator(L.paymentDateInput).first(), dateStr);
        console.log(`[PAY] Paid Amount=${amount}, UTR=${utr}, Payment Date=${dateStr}`);
    }

    /** Read the line item's "Actual Amount" in the payment drawer as a number. */
    async getPaymentActualAmount() {
        const cell = this.page.locator(L.paymentActualAmountCell).first();
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        // The cell renders before the grid fills it — wait for a number, not just visibility.
        const read = async () => parseFloat(((await cell.textContent()) ?? '').replace(/[₹,\s]/g, ''));
        await expect.poll(read, { timeout: 120000 }).not.toBeNaN();
        return read();
    }

    async submitPayment() {
        await this.page.locator(`xpath=${L.paymentSubmitBtn}`).first().click();
    }

    /** Assert a (transient) success toast appears right after submitting the payment. */
    async assertPaymentSuccessToast() {
        const toast = this.page.locator(L.paymentSuccessToast).filter({ hasText: /\S/ }).first();
        await expect(toast).toBeVisible({ timeout: 120000 });
        console.log(`[PAY] Success message: ${((await toast.textContent()) ?? '').trim().slice(0, 120)}`);
    }

    /** Accounted invoice view › + Payment → amount, UTR, today → Submit, through
     *  the UI drawer (no API). Returns { accepted, messages }: accepted when the
     *  success toast shows; otherwise the drawer's messages and the drawer is
     *  closed. */
    async payInvoiceViaUi(amount, utr) {
        const add = this.page.locator(`xpath=${L.invoiceAddPaymentBtn}`).first();
        if (!await add.waitFor({ state: 'visible', timeout: 60000 }).then(() => true, () => false)) {
            console.log('[PAY] the invoice offers no + Payment');
            return { accepted: false, messages: ['no + Payment button on the invoice'] };
        }
        await this.clickAddPayment();
        await this.fillPaymentForm(amount, utr, serverToday());
        await this.submitPayment();
        const toast = this.page.locator(L.paymentSuccessToast).filter({ hasText: /\S/ }).first();
        const accepted = await toast.waitFor({ state: 'visible', timeout: 60000 }).then(() => true, () => false);
        const messages = await this.page.evaluate(() => [...document.querySelectorAll('[role=alert], [class*="Snackbar"], [class*="error"], [class*="helper"], [role=dialog]')]
            .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(t => t && t.length < 300).slice(0, 10));
        console.log(`[PAY] UI payment ${amount} / ${utr} → accepted=${accepted} messages=${JSON.stringify(messages)}`);
        if (!accepted) {
            const cancel = this.page.locator('xpath=//button[normalize-space(.)="Cancel"]').filter({ visible: true }).last();
            if (await cancel.isVisible().catch(() => false)) await cancel.click(); else await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(1500);
        }
        return { accepted, messages };
    }

    async openInvoiceTransactionsTab() {
        await this.page.locator(`xpath=${L.invoiceTransactionsTab}`).first().click();
        await this.page.waitForTimeout(1500);
    }

    /** Assert the Payments table lists our payment (by UTR) with status Completed. */
    async assertPaymentCompleted(utr) {
        await expect(this.page.getByText(utr, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        await expect(this.page.locator(`xpath=${L.paymentCompletedStatus}`).first())
            .toBeVisible({ timeout: 120000 });
        console.log(`[PAY] Payment ${utr} shows status Completed`);
    }

    // ── Org Settings › User Management (Tracks — department access) ────────────
    // VERIFIED against the live UAT env (2026-07-07). The v4 top-bar gear opens
    // Org Settings in a NEW TAB on the admin subdomain
    // (nse-capp-admin-uat.aerchain.io). We keep a handle to the original v4
    // dashboard tab (`this.dashboardPage`) and switch `this.page` to the admin
    // tab for the User-Management steps, then close the admin tab and switch
    // back for the "home → dashboard" step.

    /** Click the v4 top-bar gear ("Open Settings"). Org Settings opens in a NEW
     *  browser tab — capture it and make it the active page. */
    async clickOrgSettings() {
        const context = this.page.context();
        this.dashboardPage = this.page; // remember the v4 dashboard tab
        const gear = this.page.locator(L.orgSettingsGearBtn).first();
        await gear.waitFor({ state: 'visible', timeout: 120000 });
        const [adminPage] = await Promise.all([
            context.waitForEvent('page', { timeout: 120000 }),
            gear.click({ timeout: 120000 }),
        ]);
        await adminPage.waitForLoadState('domcontentloaded', { timeout: 120000 });
        await adminPage.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
        this.page = adminPage; // subsequent steps run on the admin tab
        console.log('[ADMIN] Opened Org Settings (new tab)');
    }

    /** Expand the "User Management" accordion in the admin sidebar. */
    async clickUserManagement() {
        const heading = this.page.locator(`xpath=${L.adminUserMgmtHeading}`).first();
        await heading.waitFor({ state: 'visible', timeout: 120000 });
        await heading.click();
        // Wait for the revealed "Users" child link to appear
        await this.page.locator(`xpath=${L.adminUsersLink}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        console.log('[ADMIN] Expanded User Management');
    }

    async clickUsers() {
        await this.page.locator(`xpath=${L.adminUsersLink}`).first().click();
        await this.page.waitForURL(/\/user-management\/users/, { timeout: 120000 });
        // Wait for the users table to render
        await this.page.locator('table tbody tr').first()
            .waitFor({ state: 'visible', timeout: 120000 });
        console.log('[ADMIN] Opened Users list');
    }

    /** Open a user record by its display name — clicking the row opens the
     *  "Update User" drawer. The drawer is a MUI modal with a full-viewport
     *  backdrop, so once open the row is no longer clickable; never blindly
     *  re-click. Wait generously for the drawer; retry only after Escaping any
     *  backdrop. */
    async openUserByName(name) {
        const row = this.page.locator(`xpath=${L.adminUserRowByName(name)}`).first();
        const drawer = this.page.getByRole('heading', { name: 'Update User' });
        await row.waitFor({ state: 'visible', timeout: 120000 });
        await row.click();
        if (await drawer.waitFor({ state: 'visible', timeout: 12000 }).then(() => true, () => false)) {
            console.log(`[ADMIN] Opened user "${name}" (Update User drawer)`);
            return;
        }
        // Retry once: clear any stray backdrop first so the row is clickable again.
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(500);
        await row.click();
        await drawer.waitFor({ state: 'visible', timeout: 120000 });
        console.log(`[ADMIN] Opened user "${name}" (Update User drawer, retry)`);
    }

    /** Adjust the "Full Access" checkbox beside "Select Department", exercising
     *  the Update flow. Behaviour depends on the box's initial state (dictated):
     *   • Initially UNCHECKED → check → Update → uncheck → Update, then close the
     *     drawer. (Leaves it unchecked & saved, having exercised Update twice.)
     *   • Initially CHECKED → just uncheck; the caller then closes the settings
     *     tab (no Update / drawer close needed).
     *  Either way the caller follows with clickHomeIcon() + waitForUserDashboard(). */
    async handleDepartmentFullAccess() {
        const box = this.page.locator(`xpath=${L.fullAccessCheckboxFor('Select Department')}`).first();
        await box.waitFor({ state: 'attached', timeout: 120000 });
        const startedChecked = await box.isChecked();

        if (!startedChecked) {
            console.log('[ADMIN] Dept Full Access started UNCHECKED → check→Update→uncheck→Update');
            await this._setDeptFullAccess(box, true);   // check
            await this.clickUpdate();
            await this._setDeptFullAccess(box, false);  // uncheck
            await this.clickUpdate();
            await this.closeUserPanel();
        } else {
            console.log('[ADMIN] Dept Full Access started CHECKED → uncheck, then close settings tab');
            await this._setDeptFullAccess(box, false);  // uncheck; caller closes the tab
        }
    }

    /** Set the given checkbox to `checked` (click only if the state differs). */
    async _setDeptFullAccess(box, checked) {
        if ((await box.isChecked()) !== checked) {
            await box.click();
        }
        if (checked) await expect(box).toBeChecked({ timeout: 120000 });
        else         await expect(box).not.toBeChecked({ timeout: 120000 });
    }

    async clickUpdate() {
        await this.page.locator(`xpath=${L.updateBtn}`).first().click();
        // Confirm the save landed
        await expect(this.page.getByText(L.userUpdatedToast, { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        console.log('[ADMIN] Clicked Update — "User updated successfully"');
    }

    /** Close the "Update User" drawer via its cross (X) icon. */
    async closeUserPanel() {
        await this.page.locator(L.panelCloseIcon).first().click();
        await this.page.getByRole('heading', { name: 'Update User' })
            .waitFor({ state: 'hidden', timeout: 120000 });
        console.log('[ADMIN] Closed user drawer');
    }

    /** "Home" given the new-tab reality: close the Org Settings tab and return
     *  to the still-open v4 dashboard tab. */
    async clickHomeIcon() {
        if (this.dashboardPage && this.page !== this.dashboardPage) {
            await this.page.close();
            this.page = this.dashboardPage;
            await this.page.bringToFront();
        }
        console.log('[ADMIN] Returned to v4 dashboard tab');
    }

    /** Wait until the user dashboard has rendered ("User's Dashboard" heading). */
    async waitForUserDashboard() {
        await this.page.waitForLoadState('networkidle').catch(() => {});
        await expect(this.page.getByText("User's Dashboard", { exact: false }).first())
            .toBeVisible({ timeout: 120000 });
        await this.page.locator('tbody tr td').first()
            .waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
        console.log('[ADMIN] User dashboard displayed');
    }

    // ── Org Settings › Others › Audit logs (Tracks — export) ───────────────────
    // Runs on the admin tab opened by clickOrgSettings(). "Audit logs" navigates
    // that same tab to the v3 /audit-logs page.

    /** Expand the "Others" accordion in the admin sidebar. */
    async clickOthers() {
        const heading = this.page.locator(`xpath=${L.adminOthersHeading}`).first();
        await heading.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await heading.click({ timeout: AUDIT_WAIT });
        await this.page.locator(`xpath=${L.adminAuditLogsLink}`).first()
            .waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        console.log('[ADMIN] Expanded Others');
    }

    async clickAuditLogs() {
        await this.page.locator(`xpath=${L.adminAuditLogsLink}`).first().click({ timeout: AUDIT_WAIT });
        await this.page.waitForURL(/\/audit-logs/, { timeout: AUDIT_WAIT });
        await this.page.locator(L.auditDateRangeInputs).first()
            .waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await this.page.waitForLoadState('networkidle', { timeout: AUDIT_WAIT }).catch(() => {});
        console.log('[AUDIT] Opened Audit Logs');
    }

    /** Local-date YYYY-MM-DD (matches the picker's td[title]). */
    _ymd(d) {
        const z = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
    }

    /** Click a day in the open range-picker dropdown, paging months in
     *  `direction` ('prev' | 'next') until the cell is rendered. After each page
     *  turn it waits for the month header to change, so a slow redraw can't make
     *  the loop skip past the target month. */
    async _pickAuditDay(ymd, direction) {
        const dd = this.page.locator(L.auditPickerDropdown);
        const navBtn = direction === 'prev'
            ? dd.locator(L.auditPickerPrevMonth).first()
            : dd.locator(L.auditPickerNextMonth).last();
        const header = dd.locator(L.auditPickerHeaderView).first();
        for (let i = 0; i < 24; i++) {
            const cell = dd.locator(L.auditPickerCell(ymd));
            if (await cell.count()) { await cell.first().click({ timeout: AUDIT_WAIT }); return; }
            const before = await header.innerText({ timeout: AUDIT_WAIT });
            await navBtn.click({ timeout: AUDIT_WAIT });
            await expect(header).not.toHaveText(before, { timeout: AUDIT_WAIT });
        }
        throw new Error(`[AUDIT] Date ${ymd} not found in the range picker`);
    }

    /** Set the Audit Logs date range to (from → to). The inputs are readonly,
     *  so both dates are picked from the calendar. */
    async setAuditDateRange(from, to) {
        const [fromYmd, toYmd] = [this._ymd(from), this._ymd(to)];
        const inputs = this.page.locator(L.auditDateRangeInputs);
        await inputs.first().click({ timeout: AUDIT_WAIT });
        await this.page.locator(L.auditPickerDropdown).waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await this._pickAuditDay(fromYmd, 'prev');
        await this._pickAuditDay(toYmd, 'next');
        await expect(inputs.nth(0)).toHaveValue(fromYmd, { timeout: AUDIT_WAIT });
        await expect(inputs.nth(1)).toHaveValue(toYmd, { timeout: AUDIT_WAIT });
        await this.page.waitForLoadState('networkidle', { timeout: AUDIT_WAIT }).catch(() => {});
        console.log(`[AUDIT] Date range set: ${fromYmd} → ${toYmd}`);
    }

    /** Apply the chosen range. Changing the range leaves Export disabled until
     *  Generate Report is clicked (QA, 2026-12-07) - the release run of
     *  2026-12-04 failed waiting for Export because this step was missing. */
    async clickAuditGenerateReport() {
        await this.page.locator(`xpath=${L.auditGenerateReportBtn}`).first().click({ timeout: AUDIT_WAIT });
        await this.page.waitForLoadState('networkidle', { timeout: AUDIT_WAIT }).catch(() => {});
        console.log('[AUDIT] Clicked Generate Report');
    }

    /** Click "Export Data to Excel", save the download and assert the workbook
     *  has a header row plus at least one data row. Returns the data row count. */
    async exportAuditLogsAndVerifyExcel(testInfo) {
        const btn = this.page.locator(L.auditExportBtn).first();
        await expect(btn).toBeEnabled({ timeout: AUDIT_WAIT });
        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout: AUDIT_WAIT }),
            btn.click({ timeout: AUDIT_WAIT }),
        ]);
        const name = download.suggestedFilename();
        expect(name, 'export should be an .xlsx file').toMatch(/\.xlsx$/i);
        const file = testInfo.outputPath(name);
        await download.saveAs(file);
        console.log(`[AUDIT] Downloaded ${name}`);

        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(file);
        const ws = wb.worksheets[0];
        expect(ws, 'workbook should contain a sheet').toBeTruthy();
        const header = ws.getRow(1).values.filter(v => v != null).map(String);
        expect(header).toEqual(expect.arrayContaining(['Date', 'Updated By', 'Module']));
        const dataRows = ws.actualRowCount - 1;
        expect(dataRows, 'exported audit log should contain data rows').toBeGreaterThan(0);
        console.log(`[AUDIT] Excel has ${dataRows} data row(s); header: ${header.join(', ')}`);
        return dataRows;
    }

    /** Over-limit range: export is disabled, hovering it shows the 3-month
     *  tooltip, and clicking it does not download anything. */
    async verifyAuditExportBlockedOverLimit() {
        await expect(this.page.locator(L.auditExportBtn).first()).toBeDisabled({ timeout: AUDIT_WAIT });
        await this.page.locator(L.auditExportDisabledWrap).first().hover({ timeout: AUDIT_WAIT });
        await expect(this.page.locator(L.auditVisibleTooltip)
            .filter({ hasText: L.auditExportLimitTooltip }).first()).toBeVisible({ timeout: AUDIT_WAIT });
        console.log(`[AUDIT] Tooltip shown: "${L.auditExportLimitTooltip}"`);

        // Short window on purpose: this proves NO download happens, so waiting
        // the full 60s would only slow the test down.
        const downloaded = await Promise.all([
            this.page.waitForEvent('download', { timeout: 8000 }),
            this.page.locator(L.auditExportBtn).first().click({ force: true, timeout: AUDIT_WAIT }),
        ]).then(() => true, () => false);
        expect(downloaded, 'no file should download for a range over 3 months').toBe(false);
    }

    // ═════════════════════════════════════════════════════════════════════════
    // BUDGET TRANSFER (internal) — Budgets › {budget} › More › Transfer Budget
    // Every step allows AUDIT_WAIT (60s) for slow networks.
    // ═════════════════════════════════════════════════════════════════════════

    /** V4 → V3 Home → Modules panel → find "budget" → Budgets listing. */
    async openBudgetsModule() {
        if (!/nse-capp-uat\.aerchain\.io/.test(this.page.url())) await this.clickV3Home();
        // Own toggle loop: openModulesPanel() treats any visible "Invoices" as an
        // open panel, but budget detail pages have an "Invoices" card.
        const find = this.page.locator(L.v3ModulesFindSelect).first();
        const toggle = this.page.locator(L.v3ModulesToggle).first();
        await toggle.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        for (let attempt = 1; attempt <= 4; attempt++) {
            if (await find.isVisible()) break;
            await toggle.click({ timeout: AUDIT_WAIT }).catch(() => {});
            if (await find.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) break;
        }
        await find.click({ timeout: AUDIT_WAIT });
        await this.page.keyboard.type('budget');
        const opt = this.page.locator(L.v3ModulesFindOption('Budgets')).first();
        await opt.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await opt.click();
        await expect(this.page).toHaveURL(/\/budgets(\?|$)/, { timeout: AUDIT_WAIT });
        await this.page.locator(L.budgetListSearch).waitFor({ state: 'visible', timeout: AUDIT_WAIT });
    }

    /** Search the listing by name and open the budget's detail page. */
    async openBudgetByName(name) {
        const search = this.page.locator(L.budgetListSearch);
        await search.fill(name, { timeout: AUDIT_WAIT });
        await search.press('Enter');
        const row = this.page.locator('tbody tr').filter({ hasText: name }).first();
        await row.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await row.locator('td').nth(1).click({ timeout: AUDIT_WAIT });
        await this.page.waitForURL(/\/budgets\/\d+/, { timeout: AUDIT_WAIT });
        await this._waitForBudgetItems();
        console.log(`[BUDGET] opened "${name}" → ${this.page.url()}`);
    }

    async _waitForBudgetItems() {
        await this.page.locator('a[href^="/budget-items/"]').first()
            .waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await this.page.waitForLoadState('networkidle', { timeout: AUDIT_WAIT }).catch(() => {});
    }

    /** { 'item 1': 1000000, ... } from the BUDGET ITEMS AG Grid. Name sits in the
     *  pinned-left columns and Actual Budget in the centre ones — two separate
     *  row containers — so pair them by the rows' row-index. */
    async readBudgetItemTotals() {
        const totals = await this.page.evaluate(() => {
            const byIdx = sel => Object.fromEntries([...document.querySelectorAll(`${sel} .ag-row`)]
                .map(r => [r.getAttribute('row-index'), r]));
            const left = byIdx('.ag-pinned-left-cols-container');
            const centre = byIdx('.ag-center-cols-container');
            const out = {};
            for (const [i, row] of Object.entries(left)) {
                const name = row.querySelector('a[href^="/budget-items/"]')?.innerText.trim();
                const cell = centre[i]?.querySelector('.ag-cell'); // first centre column = Actual Budget
                if (!name || !cell) return { error: `row ${i}: name=${name} amountCell=${!!cell}` };
                out[name] = Number(cell.innerText.replace(/[^\d.]/g, ''));
            }
            return Object.keys(out).length ? out : { error: 'no budget item rows' };
        });
        expect(totals.error, 'budget items grid could not be read').toBeUndefined();
        console.log(`[BUDGET] item totals ${JSON.stringify(totals)}`);
        return totals;
    }

    /** Reload the detail page so totals reflect the latest transfer. */
    async reloadBudget() {
        await this.page.reload({ waitUntil: 'domcontentloaded', timeout: AUDIT_WAIT });
        await this._waitForBudgetItems();
    }

    /** Open the Activity Timeline drawer, count entries matching `re`, close it.
     *  Counting (not just finding) matters: earlier runs leave identical entries. */
    async countTimelineEntries(re, label) {
        await this.page.locator(L.budgetTimelineIcon).first().click({ timeout: AUDIT_WAIT });
        const drawer = this.page.locator(L.budgetTimelineDrawer).last();
        await drawer.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        await drawer.getByText(/Budget (created|approved)/).first()
            .waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        // Entries render after the drawer opens (a baseline once read 0, then 3
        // moments later). Let the timeline request finish (slow network: up to
        // 60s), then only count once the text has stopped changing.
        await this.page.waitForLoadState('networkidle', { timeout: AUDIT_WAIT }).catch(() => {});
        let text = await drawer.innerText();
        for (let i = 0; i < 20; i++) {
            await this.page.waitForTimeout(1500);
            const again = await drawer.innerText();
            if (again === text) break;
            text = again;
        }
        const count = (text.match(new RegExp(re.source, 'g')) || []).length;
        await this.page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'hidden', timeout: AUDIT_WAIT }).catch(async () => {
            await drawer.locator('.ant-drawer-close').click().catch(() => {});
        });
        console.log(`[BUDGET] timeline "${label}" entries: ${count}`);
        return count;
    }

    /** Slow network: the new entry can lag the transfer, so reopen the timeline
     *  until the count reaches `expected` (up to 60s). */
    async waitForTimelineEntries(re, label, expected) {
        await expect.poll(() => this.countTimelineEntries(re, label), {
            message: `Activity Timeline should log "${label}" (${expected} entries)`,
            timeout: AUDIT_WAIT,
            intervals: [2000, 5000],
        }).toBeGreaterThanOrEqual(expected);
    }

    // Timeline wording, read live 2026-11-17:
    //   internal  "Budget Transfer: Moved 200000.00 from item 1 (803) to item 2 (804) within OPX-…"
    //   sender    "Budget Transfer: Transferred 200000.00 from item 1 (803) to item 1 (805) of <target code>"
    //   receiver  "Budget Transfer: Received 200000.00 from item 1 (803) of <source code> to item 1 (805)"
    static _esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    static internalTransferRe(fromItem, toItem) {
        const e = NSEFoundationActions._esc;
        return new RegExp(`Budget Transfer: Moved [\\d.,]+ from ${e(fromItem)} \\(\\d+\\) to ${e(toItem)} \\(\\d+\\)`);
    }
    static sentTransferRe(fromItem, toItem, targetCode) {
        const e = NSEFoundationActions._esc;
        return new RegExp(`Budget Transfer: Transferred [\\d.,]+ from ${e(fromItem)} \\(\\d+\\) to ${e(toItem)} \\(\\d+\\) of ${e(targetCode)}`);
    }
    static receivedTransferRe(fromItem, toItem, sourceCode) {
        const e = NSEFoundationActions._esc;
        return new RegExp(`Budget Transfer: Received [\\d.,]+ from ${e(fromItem)} \\(\\d+\\) of ${e(sourceCode)} to ${e(toItem)} \\(\\d+\\)`);
    }

    async countTransferTimelineEntries(fromItem, toItem) {
        return this.countTimelineEntries(NSEFoundationActions.internalTransferRe(fromItem, toItem), `${fromItem} → ${toItem}`);
    }

    async waitForTransferTimelineEntries(fromItem, toItem, expected) {
        await this.waitForTimelineEntries(NSEFoundationActions.internalTransferRe(fromItem, toItem), `${fromItem} → ${toItem}`, expected);
    }

    /** More › Transfer Budget › Internal; in {fromItem}'s split pick TO={toItem},
     *  type the amount, Submit Transfer. */
    async internalBudgetTransfer(fromItem, toItem, amount) {
        await this._budgetTransfer({ fromItem, toItem, amount });
    }

    /** More › Transfer Budget › External › target budget; in {fromItem}'s split
     *  pick TO={toItem} (an item of the TARGET budget), amount, Submit Transfer. */
    async externalBudgetTransfer(targetBudget, fromItem, toItem, amount) {
        await this._budgetTransfer({ targetBudget, fromItem, toItem, amount });
    }

    async _budgetTransfer({ targetBudget, fromItem, toItem, amount }) {
        await this.page.locator(L.budgetMoreBtn).first().click({ timeout: AUDIT_WAIT });
        await this.page.locator(L.budgetOpenMenu).last()
            .getByText(L.budgetTransferMenuItem, { exact: true }).click({ timeout: AUDIT_WAIT });
        const modal = this.page.locator(L.budgetTransferModal).last();
        await modal.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        if (!targetBudget) {
            await modal.locator(L.budgetTransferInternal).check({ timeout: AUDIT_WAIT });
        } else {
            await modal.locator(L.budgetTransferExternal).check({ timeout: AUDIT_WAIT });
            await modal.locator(L.budgetTransferTarget).first().click({ timeout: AUDIT_WAIT });
            const opt = this.page.locator(L.budgetTransferTargetOpt).filter({ hasText: ` - ${targetBudget} (` }).first();
            await opt.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
            await opt.click();
        }

        const card = modal.locator(L.budgetTransferCard).filter({
            has: this.page.locator('div').getByText(fromItem, { exact: true }),
        }).first();
        await card.waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        // The TO field is an ant-select since Dec 2026 (it was a native <select>):
        // its options exist only once it is opened.
        const toField = card.locator('.ant-select').first();
        await toField.click({ timeout: AUDIT_WAIT });
        const options = this.page.locator(L.budgetTransferTargetOpt);
        await options.first().waitFor({ state: 'visible', timeout: AUDIT_WAIT });
        const texts = (await options.allInnerTexts()).map(t => t.trim());
        console.log(`[BUDGET] TO options for ${fromItem}: ${JSON.stringify(texts)}`);
        const index = texts.findIndex(t => t === toItem || t.startsWith(`${toItem} (`));
        expect(index, `"${fromItem}" split has no TO option for "${toItem}" in ${JSON.stringify(texts)}`)
            .toBeGreaterThanOrEqual(0);
        await options.nth(index).click({ timeout: AUDIT_WAIT });
        await expect(toField, 'the TO field did not take the chosen item').toContainText(toItem, { timeout: AUDIT_WAIT });
        await card.locator('input[type="number"]').fill(String(amount), { timeout: AUDIT_WAIT });

        const submit = modal.locator(L.budgetTransferSubmit);
        await expect(submit).toBeEnabled({ timeout: AUDIT_WAIT });
        await submit.click();
        await modal.waitFor({ state: 'hidden', timeout: AUDIT_WAIT });
        console.log(`[BUDGET] transferred ${amount} ${fromItem} → ${targetBudget ? `${targetBudget} / ` : ''}${toItem}`);
    }

    /** Self-heal for the external test: `item` should be equal in both budgets.
     *  If an earlier run died between the two transfers, move the surplus back.
     *  Leaves the page on budgetA. */
    async rebalanceItemAcrossBudgets(budgetA, budgetB, item) {
        await this.openBudgetsModule(); await this.openBudgetByName(budgetB);
        const b = (await this.readBudgetItemTotals())[item];
        await this.openBudgetsModule(); await this.openBudgetByName(budgetA);
        const a = (await this.readBudgetItemTotals())[item];
        if (a === b) return;
        const diff = Math.abs(a - b) / 2;
        console.log(`[BUDGET] rebalancing leftover state: ${diff} of ${item} → ${a > b ? budgetB : budgetA}`);
        if (a > b) {
            await this.externalBudgetTransfer(budgetB, item, item, diff);
            await this.reloadBudget();
        } else {
            await this.openBudgetsModule(); await this.openBudgetByName(budgetB);
            await this.externalBudgetTransfer(budgetA, item, item, diff);
            await this.openBudgetsModule(); await this.openBudgetByName(budgetA);
        }
    }

    /** Self-heal: if a previous run died mid-way, move the difference back so
     *  both items are equal again before the test starts. */
    async rebalanceBudgetItems(itemA, itemB) {
        const t = await this.readBudgetItemTotals();
        if (t[itemA] === t[itemB]) return;
        const target = (t[itemA] + t[itemB]) / 2;
        const [from, to] = t[itemA] > t[itemB] ? [itemA, itemB] : [itemB, itemA];
        console.log(`[BUDGET] rebalancing leftover state: ${t[from] - target} ${from} → ${to}`);
        await this.internalBudgetTransfer(from, to, t[from] - target);
        await this.reloadBudget();
    }

    // ═════════════════════════════════════════════════════════════════════════
    // REJECT → EDIT → RESUBMIT helpers (testSuiteallmodulesrejectedit)
    //
    // Shared pattern across modules: a document is Rejected during its approval
    // workflow, re-opened from the header More dropdown ("Edit"), its line-item
    // quantity is lowered, " reject edit" is appended to the title/subject, and
    // it is resubmitted — which must re-trigger a fresh approval workflow (a new
    // "Workflow N" entry in the Workflow Steps panel).
    //
    // NOTE: the PR/PO/PRC helpers below touch UI not previously automated; their
    // selectors are provisional and may need tightening after a live run.
    // ═════════════════════════════════════════════════════════════════════════

    /** Snapshot the number of distinct "Workflow N" runs (open the panel, read,
     *  close). Used to assert a resubmit added a new workflow run. */
    async snapshotWorkflowCount() {
        await this.openWorkflowStages();
        const n = await this.getWorkflowCount();
        await this.closeWorkflowStages();
        console.log(`[RejectEdit] Workflow runs currently: ${n}`);
        return n;
    }

    /** Assert the Workflow Steps panel now shows MORE runs than `previous` — i.e.
     *  the resubmit re-triggered a new approval workflow. */
    async assertNewWorkflowTriggered(previous) {
        await this.openWorkflowStages();
        const now = await this.getWorkflowCount();
        await this.closeWorkflowStages();
        console.log(`[RejectEdit] Workflow runs before=${previous} after=${now}`);
        expect(now, 'resubmit after reject should trigger a new workflow run')
            .toBeGreaterThan(previous);
        return now;
    }

    // ── CXO reject → edit → resubmit ──────────────────────────────────────────

    /** Overwrite the (already-added) CXO line-item Qty cell with a new value. */
    async changeCxoLineItemQty(newQty) {
        const cell = this.page.locator(L.itemQtyCell).first();
        await cell.scrollIntoViewIfNeeded();
        await cell.click();
        await this.page.waitForTimeout(400);
        // ControlOrMeta+a → real select-all inside the focused input (on macOS a
        // plain Control+a is "move to line start", which prepends instead of
        // replacing → e.g. 100 became 5100).
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.press('Delete');
        await this.page.keyboard.type(String(newQty));
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(500);
        console.log(`[CXO] Line-item qty changed to ${newQty}`);
    }

    /** Rejected CXO → More → Edit → editable form (/cxos/{id}/edit) → lower qty,
     *  append " reject edit" to the title → Submit (handles the Workflow-Summary
     *  popup). Leaves the CXO on its overview at Pending Approval; caller then
     *  verifies a new workflow was triggered. Returns the new title. */
    async editAndResubmitRejectedCxo(data, newQty = '5') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const editOpt = this.page.locator(`xpath=${IL.intakeEditOption}`).first();
        await editOpt.waitFor({ state: 'visible', timeout: 120000 });
        await editOpt.click();

        await this.page.waitForURL(/\/cxos\/[^\/]+\/edit/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);

        await this.changeCxoLineItemQty(newQty);

        const current = await this.getTitleValue();
        const newTitle = `${current} reject edit`;
        await this.typeTitle(newTitle);
        await this.page.waitForTimeout(500);

        await this.clickSubmit();
        await expect(this.page).toHaveURL(/\/cxos\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForTimeout(1500);
        console.log(`[CXO] Rejected CXO edited & resubmitted → title="${newTitle}"`);
        return newTitle;
    }

    // ── Intake reject → edit → resubmit ───────────────────────────────────────

    /** Rejected intake → More → Edit → editable form (/intakes/{id}/edit) → lower
     *  qty, append " reject edit" to the title → resubmit through the intake
     *  submission popup. Returns the new title. */
    async editAndResubmitRejectedIntake(data, newQty = '5') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const editOpt = this.page.locator(`xpath=${IL.intakeEditOption}`).first();
        await editOpt.waitFor({ state: 'visible', timeout: 120000 });
        await editOpt.click();

        await this.page.waitForURL(/\/intakes\/[^\/]+\/edit/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        await this.closeAskAieraIfVisible().catch(() => {});

        await this.changeIntakeLineItemQty(newQty);

        const title = this.page.locator(IL.intakeTitle).first();
        await title.click();
        const current = await title.inputValue().catch(() => '');
        const newTitle = `${current || data.intake.title} reject edit`;
        await title.fill(newTitle);
        await this.page.waitForTimeout(500);

        await this.submitIntake();
        await this.completeIntakeSubmissionPopup();
        console.log(`[Intake] Rejected intake edited & resubmitted → title="${newTitle}"`);
        return newTitle;
    }

    // ── RFX reject → edit → lower qty → resubmit ──────────────────────────────

    /** Rejected RFX → More → Edit → editable Draft form → lower the line-item qty,
     *  append " reject edit" to the title → resubmit the sourcing event. The RFX
     *  qty cell reuses the intake qty-cell pattern. */
    async editAndResubmitRejectedRfxLowerQty(newQty = '5') {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);
        const editOpt = this.page.locator(`xpath=//*[@role='menuitem'][normalize-space(.)='Edit']`).first();
        await editOpt.waitFor({ state: 'visible', timeout: 120000 });
        await editOpt.click();

        await this.page.waitForURL(/\/quote-requests\/[^\/]+\/edit/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForTimeout(2500);

        // Lower the quantity (best-effort: reuse the intake qty-cell overwrite).
        await this.changeIntakeLineItemQty(newQty).catch(
            () => console.log('[RFX] qty cell not editable on RFX edit form — skipping'));

        // Append " reject edit" to the title if a title field is present.
        const title = this.page.locator(IL.intakeTitle).first();
        if (await title.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            const current = await title.inputValue().catch(() => '');
            await title.fill(`${current} reject edit`);
            await this.page.waitForTimeout(500);
        }

        await this.submitSourcingEvent();
        await this.page.waitForTimeout(2000);
        console.log(`[RFX] Rejected RFX edited (qty→${newQty}) & resubmitted`);
    }

    /**
     * On the New Sourcing event form (Intake → Process → Send For Sourcing),
     * overwrite the item grid's Quantity so the RFX converts only PART of the
     * intake — sheet scenario 6 converts 50 of an intake's 100.
     *
     * The cell is click-to-edit: clicking mounts an <input> pre-filled with the
     * intake quantity ("100.00"). ControlOrMeta+a is required rather than
     * Control+a — on macOS a plain Control+a moves the caret to line start and
     * the new digits are PREPENDED, silently converting 100 → 50100.
     * Verified live 2026-09-09 on intake 2250: 100.00 → 50.00.
     */
    /**
     * Every error the page is currently showing: toasts, inline red text, and
     * any open dialog. Used where the QUESTION is whether the app complained at
     * all, and where it complained - not where a specific message is expected.
     */
    /**
     * Start recording every toast/alert the page raises, from now until read.
     *
     * collectVisibleErrors() SNAPSHOTS the DOM, which cannot see a message that
     * has already faded. Scenario 17 chased that for five runs: the app does
     * show a quantity error on submit (confirmed on screen by QA, 2026-09-11),
     * but the toast was gone by the time the snapshot ran, so the run reported
     * "no error" and came within one commit of filing a false defect.
     *
     * A MutationObserver catches each toast as it is inserted, so transient
     * messages survive to be asserted on. Note a full page navigation wipes the
     * log - restart it after one if the flow navigates.
     */
    async startErrorRecorder() {
        await this.page.evaluate(() => {
            const SEL = '[role="status"],[role="alert"],[class*="toast"],[data-sonner-toast],[class*="Toastify"]';
            window.__errLog = [];
            // A date picker's month labels ("September 2026", ...) match one of the
            // toast selectors on this app, so they are filtered out here rather
            // than left to trip a future assertion.
            const NOISE = /^(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}$/i;
            const push = (t) => {
                t = (t || '').replace(/\s+/g, ' ').trim();
                if (!t || t.length <= 2 || NOISE.test(t)) return;
                if (!window.__errLog.includes(t)) window.__errLog.push(t);
            };
            const scan = (root) => {
                if (!root || root.nodeType !== 1) return;
                if (root.matches?.(SEL)) push(root.innerText);
                root.querySelectorAll?.(SEL).forEach(e => push(e.innerText));
            };
            scan(document.body);
            window.__errMo?.disconnect();
            window.__errMo = new MutationObserver(muts => {
                for (const m of muts) m.addedNodes?.forEach(scan);
                scan(document.body);
            });
            window.__errMo.observe(document.body, { childList: true, subtree: true });
        });
        console.log('[ERR] recorder started');
    }

    /** Everything the recorder has seen since startErrorRecorder(). */
    async readRecordedErrors() {
        const log = await this.page.evaluate(() => window.__errLog || []);
        if (log.length) console.log(`[ERR] recorded: ${JSON.stringify(log)}`);
        return log;
    }

    async collectVisibleErrors() {
        return await this.page.evaluate(() => ({
            toasts: [...document.querySelectorAll('[role="status"],[role="alert"],[class*="toast"]')]
                .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8),
            // Error-styled TEXT only. An earlier version matched on the class
            // alone and picked up the "Cancel" BUTTON, whose destructive styling
            // uses the same tokens - scenario 17 then reported a guard the app
            // does not have and passed on a false positive (2026-09-11).
            // Controls are excluded, and so is anything that reads like a label.
            inline: [...document.querySelectorAll('*')]
                .filter(e => !e.children.length
                    && /text-red|text-destructive|error/i.test(String(e.className || ''))
                    && !e.closest('button,[role="button"],a,[role="menuitem"],label'))
                .map(e => (e.innerText || '').trim())
                .filter(t => t.length > 3 && t.length < 300
                    && !/^(cancel|close|delete|remove|submit|clear|reset|back)$/i.test(t))
                .slice(0, 10),
            dialog: (document.querySelector('[role="dialog"]')?.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
        }));
    }

    /**
     * Type a quantity into the sourcing grid and report what happened, WITHOUT
     * asserting the value took (sheet scenario 17).
     *
     * setSourcingLineItemQty asserts the cell now holds the typed value, which
     * is right when lowering a qty (scenario 6) and wrong when the whole point
     * is that the app should REFUSE the value: the helper would fail on its own
     * assertion and tell us nothing about the app's error handling.
     */
    async attemptSourcingLineItemQty(qty, rowIndex = 0) {
        const cell = this.page.locator(L.sourcingItemQtyCell).nth(rowIndex);
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.scrollIntoViewIfNeeded();
        const before = (await cell.innerText().catch(() => '')).trim();

        await cell.click();
        await this.page.waitForTimeout(500);
        const focused = await this.page.evaluate(() => document.activeElement?.tagName || '');
        if (/^(BODY|HTML)$/.test(focused)) {
            throw new Error(`[RFX] clicking the Quantity cell focused <${focused}> — the sourcing grid is not editable here`);
        }

        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.press('Delete');
        await this.page.keyboard.type(String(qty));
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(2500);

        const after = (await cell.innerText().catch(() => '')).replace(/[,\s]/g, '');
        const accepted = new RegExp(`^${qty}(\\.0+)?$`).test(after);
        const errors = await this.collectVisibleErrors();
        console.log(`[RFX] attempted qty ${before} → ${qty}: cell now "${after}" (accepted=${accepted})`);
        if (errors.toasts.length || errors.inline.length || errors.dialog) {
            console.log(`[RFX] errors on screen: ${JSON.stringify(errors)}`);
        }
        return { before, after, accepted, errors };
    }

    async setSourcingLineItemQty(qty, rowIndex = 0) {
        const cell = this.page.locator(L.sourcingItemQtyCell).nth(rowIndex);
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.scrollIntoViewIfNeeded();
        const before = (await cell.innerText().catch(() => '')).trim();

        await cell.click();
        await this.page.waitForTimeout(500);

        // The click must have mounted an editor. If focus stayed on <body> the
        // grid is read-only and a "lowered" qty would be a silent no-op.
        const focused = await this.page.evaluate(() => document.activeElement?.tagName || '');
        if (/^(BODY|HTML)$/.test(focused)) {
            throw new Error(`[RFX] clicking the Quantity cell focused <${focused}> — the sourcing grid is not editable here`);
        }

        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.press('Delete');
        await this.page.keyboard.type(String(qty));
        await this.page.keyboard.press('Tab');
        await this.page.waitForTimeout(1200);

        const after = (await cell.innerText().catch(() => '')).replace(/[,\s]/g, '');
        expect(after, `sourcing line qty should have changed from ${before} to ${qty}`)
            .toMatch(new RegExp(`^${qty}(\\.0+)?$`));
        console.log(`[RFX] Sourcing line qty ${before} → ${after}`);
        return after;
    }

    /** After a re-convertible intake's Process → Send for Sourcing lands on the
     *  New Sourcing event page: expand the sections and assert the (lowered)
     *  line-item qty shows in the Item Table. The qty may render as a grid-cell
     *  text node or an input value, so check both. */
    async assertSourcingLineItemQty(qty) {
        await this.expandSourcingSections().catch(() => {});
        await this.page.waitForTimeout(1500);
        await this.assertQtyVisibleOnPage(qty, 'RFX', 'sourcing line item');
    }

    /** Assert `qty` appears somewhere on the current page — as a grid-cell / text
     *  node OR an input value — tolerating trailing decimals ("50.00"), units
     *  ("50 Nos") and thousands separators. */
    async assertQtyVisibleOnPage(qty, tag = 'Qty', where = 'page') {
        const q = String(qty);
        const found = await this.page.evaluate((val) => {
            const re = new RegExp(`(^|[^\\d])${val}(\\.0+)?([^\\d]|$)`);
            const norm = s => (s || '').replace(/,/g, '').trim();
            const textHit = [...document.querySelectorAll('*')]
                .some(e => e.children.length === 0 && re.test(norm(e.textContent)));
            const inputHit = [...document.querySelectorAll('input, textarea')]
                .some(i => re.test(norm(i.value)));
            return textHit || inputHit;
        }, q);
        expect(found, `${where} should show the qty ${q}`).toBeTruthy();
        console.log(`[${tag}] Verified qty ${q} shown in the ${where}`);
    }

    // ═════════════════════════════════════════════════════════════════════════
    // GRN + Invoice reject → edit → lower qty (old capp domain) — PROVISIONAL
    // ═════════════════════════════════════════════════════════════════════════

    /** Diagnostic: log every editable field (id / name / placeholder / value) and
     *  every button caption on the page — used to discover selectors for UI not
     *  yet automated (old-capp GRN/Invoice reject + edit forms). */
    async dumpEditableFields(tag = 'DUMP') {
        const info = await this.page.evaluate(() => {
            const inputs = [...document.querySelectorAll('input, textarea, [contenteditable="true"]')]
                .map(e => ({
                    id: e.id || '', name: e.getAttribute('name') || '',
                    ph: e.getAttribute('placeholder') || '', type: e.getAttribute('type') || e.tagName,
                    val: (e.value ?? e.textContent ?? '').toString().slice(0, 30),
                }))
                .filter(x => x.id || x.name || x.ph || x.val);
            const buttons = [...document.querySelectorAll('button')]
                .map(b => (b.textContent || '').trim()).filter(Boolean).slice(0, 50);
            return { inputs: inputs.slice(0, 50), buttons };
        });
        console.log(`[${tag}] editable fields:\n` + JSON.stringify(info.inputs, null, 1));
        console.log(`[${tag}] buttons: ${JSON.stringify(info.buttons)}`);
        return info;
    }

    /** Reject a document currently in an old-capp approval workflow (GRN / Invoice):
     *  header Reject → notes → confirm. Reassigns the approver to NSEF Support
     *  Admin and retries if Reject isn't available (same pattern as approvals). */
    async rejectCappDoc(reason = 'Rejected by automation', tag = 'DOC') {
        // Wait for the V3 header toolbar to render FIRST. Without this the Non-PO
        // invoice page is still on its spinner, so Reject *and* the More menu used
        // to reassign the approver both look absent and the retry loop below burns
        // out against an unrendered page ("No More button — cannot reassign",
        // 2026-08-25). Verified live: on a rendered page this user is the creator,
        // gets no Reject, and reassigning the workflow approver to itself makes
        // both Reject and Approve appear.
        const rejectBtn = this.page.locator(`xpath=${L.cappRejectBtn}`).first();
        let ready = false;
        for (let attempt = 0; attempt < 5 && !ready; attempt++) {
            // Re-wait EVERY pass: each reload below drops the toolbar back to blank,
            // so checking straight after one sees no Reject and no More and the
            // reassign fallback misfires on an empty page (buttons: []).
            await this.waitForCappDetailLoaded(tag);
            if (await rejectBtn.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { ready = true; break; }
            if (attempt === 2) {
                console.log(`[${tag}] Reject missing — reassigning approver to NSEF Support Admin...`);
                await this.reassignWorkflowApprover('Reassigned for automated testing', tag).catch(() => {});
            } else {
                console.log(`[${tag}] Reject not visible — reloading (${attempt + 1})`);
                await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            }
            await this.page.waitForTimeout(1500);
        }
        if (!ready) {
            console.log(`[${tag}] Reject still not found — dumping buttons for discovery`);
            await this.dumpEditableFields(`${tag}-DETAIL`);
        }
        await rejectBtn.waitFor({ state: 'visible', timeout: 120000 });
        await rejectBtn.click();

        const notes = this.page.locator(`xpath=${L.poApproveNotesField}`).first();
        if (await notes.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) await notes.fill(reason);

        const confirm = this.page.locator(`xpath=${L.cappRejectConfirmBtn}`).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click();
        console.log(`[${tag}] Reject submitted`);
        await this.page.waitForTimeout(2500);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(1500);
    }

    /** Old-capp detail pages can sit on the app spinner long after the reject →
     *  reload (the Invoice one especially). Wait for the header toolbar to
     *  render — "More" is always there — reloading if it stays blank. */
    async waitForCappDetailLoaded(tag = 'DOC') {
        for (let attempt = 0; attempt < 3; attempt++) {
            const rendered = await this.page.locator(`xpath=${IL.intakeMoreBtn}`).first()
                .waitFor({ state: 'visible', timeout: 30000 })
                .then(() => true).catch(() => false);
            if (rendered) return true;
            console.log(`[${tag}] Detail page still on the spinner — reloading (${attempt + 1})`);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        console.log(`[${tag}] Detail page never rendered its header toolbar`);
        return false;
    }

    /** Open the edit form of a rejected old-capp doc (GRN/Invoice). The header
     *  exposes the edit as an unlabelled pencil icon (img[alt='Edit']); there is
     *  no text "Edit" button and More holds only "Reassign User". Tries the icon,
     *  then a text Edit, then More → Edit. Dumps buttons if none is found.
     *  Returns true when an edit was opened. */
    async openCappEditForm(tag = 'DOC') {
        await this.waitForCappDetailLoaded(tag);
        const iconBtn = this.page.locator(`xpath=${L.cappEditIconBtn}`).first();
        if (await iconBtn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            await iconBtn.click();
            await this.page.waitForTimeout(2500);
            console.log(`[${tag}] Opened edit via header pencil icon`);
            return true;
        }
        const editBtn = this.page.locator(`xpath=${L.cappEditBtn}`).first();
        if (await editBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await editBtn.click();
            await this.page.waitForTimeout(2500);
            return true;
        }
        // Fall back to the More dropdown → Edit.
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        if (await more.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await more.click();
            await this.page.waitForTimeout(700);
            const editOpt = this.page.locator(`xpath=${IL.intakeEditOption}`).first();
            if (await editOpt.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
                await editOpt.click();
                await this.page.waitForTimeout(2500);
                console.log(`[${tag}] Opened edit via More → Edit`);
                return true;
            }
            console.log(`[${tag}] More opened but no Edit option — dumping`);
            // Dismiss the popover: its backdrop otherwise intercepts every later
            // click/dblclick and the real failure surfaces as a bogus timeout.
            await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.waitForTimeout(500);
        }
        console.log(`[${tag}] Edit not found (icon, text or More) — dumping`);
        await this.dumpEditableFields(`${tag}-DETAIL`);
        return false;
    }

    /** Rejected GRN → Edit → lower the Received qty (AG-grid cell), annotate the
     *  Invoice Number with " reject edit" → resubmit. */
    /**
     * Rejected PO -> edit -> lower the line quantity -> submit (sheet scenario 12).
     *
     * The PO edit form is UNMAPPED: unlike the GRN and Invoice equivalents there
     * is no known qty cell and no submitPo helper, so this dumps the form when
     * its guesses miss rather than failing blind. A ~16 min chain per attempt
     * makes information the valuable output of the first run.
     */
    /**
     * Click the invoice Workflow Summary dialog's Submit and CONFIRM the dialog
     * closed, re-clicking up to twice if it did not.
     *
     * A click that reported success but left the dialog open was the commonest
     * full-run failure: 9 of 19 on 2026-10-01, and reject-edit > Invoice on
     * 2026-10-05, where the log read "Confirmed Workflow Summary popup" while the
     * screenshot still showed the dialog with Submit untouched. The test then
     * died 30s later waiting for the invoice page. Returns false when the popup
     * never appeared (some submits skip it).
     */
    async _confirmInvoiceWorkflowSummary(tag) {
        const dialog = this.page.locator('xpath=//*[@role="dialog"][.//*[normalize-space()="Workflow Summary"]]')
            .filter({ visible: true }).first();
        if (!(await dialog.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false))) {
            console.log(`[${tag}] Workflow Summary popup did not appear`);
            return false;
        }
        const submit = dialog.locator('xpath=.//button[normalize-space(.)="Submit"]').filter({ visible: true }).first();
        for (let attempt = 1; attempt <= 3; attempt++) {
            await expect(submit, 'Workflow Summary Submit never became enabled').toBeEnabled({ timeout: 120000 });
            await submit.click();
            if (await dialog.waitFor({ state: 'hidden', timeout: 15000 }).then(() => true, () => false)) {
                console.log(`[${tag}] Confirmed Workflow Summary popup${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
                return true;
            }
            console.log(`[${tag}] Workflow Summary still open after Submit (attempt ${attempt}) — clicking again`);
        }
        throw new Error(`[${tag}] Workflow Summary dialog did not close after 3 Submit clicks`);
    }

    async editPoLowerQtyAndSubmit(newQty = '50') {
        // The edit affordance can lag the reject's re-render - reload and retry.
        let opened = await this.openCappEditForm('PO');
        for (let attempt = 0; !opened && attempt < 2; attempt++) {
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(6000);
            opened = await this.openCappEditForm('PO');
        }
        if (!opened) throw new Error(`[PO] could not open the edit form on the rejected PO (${this.page.url()})`);

        // Fill the cell's own editor input. Blind keystrokes after a fixed wait
        // left the cell EMPTY whenever the editor opened late (slow UAT), and
        // Submit was then silently blocked by validation.
        const cell = this.page.locator(`xpath=${L.poQuantityCell}`).first();
        await cell.scrollIntoViewIfNeeded();
        await cell.dblclick();
        await cell.locator('input').first().fill(String(newQty));
        await this.page.keyboard.press('Enter');
        await expect(cell, 'PO quantity did not take the new value').toHaveText(new RegExp(`^\\s*${newQty}(\\.0+)?\\s*$`));
        console.log(`[PO] quantity lowered to ${newQty}`);

        // Submit, then confirm the Workflow Summary dialog (visible buttons only -
        // the page also holds hidden "Submit" buttons).
        await this.page.locator(`xpath=//button[normalize-space(.)='Submit']`)
            .filter({ visible: true }).first().click();
        await this.page.locator(`xpath=//*[@role='dialog']//button[normalize-space(.)='Submit']`)
            .filter({ visible: true }).first().click({ timeout: 120000 });
        console.log('[PO] edit submitted');
        await this.page.waitForTimeout(5000);
    }

    /** Column headers of every ag-grid on the page, with their col-ids. */
    async dumpGridColumns(tag = 'GRID') {
        const cols = await this.page.evaluate(() => [...document.querySelectorAll('[role="columnheader"]')]
            .map(h => ({ text: (h.innerText || '').replace(/\s+/g, ' ').trim(),
                         colId: h.getAttribute('col-id') })).filter(c => c.text).slice(0, 30));
        console.log(`[${tag}] grid columns: ${JSON.stringify(cols)}`);
        return cols;
    }

    /**
     * Everything the Requisition Conversion View offers, with button COLOURS.
     * Scenario 12 turns on "Convert to PO" being blue (i.e. enabled/primary)
     * once the reject-edit frees quantity, so the actual computed colour is
     * recorded rather than assumed - a live PRC with no spare qty shows no such
     * button at all (verified 2026-09-11 on PRC-NSEFN-26-165).
     */
    /**
     * Expand the Rate Contract ("RC") section of the Requisition Conversion View.
     *
     * The "Convert to PO" button lives INSIDE this section and does not exist in
     * the DOM until it is expanded - a collapsed view offers only
     * More / Overview / Process / Transactions, which is how scenario 12's first
     * run concluded there was no such button (verified 2026-09-11).
     */
    async expandPrcRateContractSection() {
        const rc = this.page.locator(`xpath=//*[normalize-space(text())="Rate Contract"]`).first();
        await rc.waitFor({ state: 'visible', timeout: 120000 });
        await rc.scrollIntoViewIfNeeded();
        await rc.click();
        await this.page.waitForTimeout(3500);
        console.log('[PRC] Rate Contract (RC) section expanded');
    }

    /**
     * The requisition's "Process" TAB — sheet scenario 147.
     *
     * It is a TAB (role=tab, id=nav-tab-1), NOT a button, and it is DISABLED while
     * the PR is already consumed by a live PRC. Probed live 2026-09-23 on
     * PR-NSEFN-26-241: Mui-disabled, and a click waits out the full timeout with
     * "element is not enabled". That disabled→enabled flip is exactly what 147 is
     * about, so it is read rather than blindly clicked.
     */
    async readPrProcessTab() {
        const info = await this.page.evaluate(() => {
            const el = [...document.querySelectorAll('button,[role="tab"]')]
                .find(b => (b.innerText || '').replace(/\s+/g, ' ').trim() === 'Process');
            if (!el) return null;
            return { disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true'
                        || /Mui-disabled/.test((el.className || '').toString()),
                     role: el.getAttribute('role') };
        });
        console.log(`[PR] Process tab: ${JSON.stringify(info)}`);
        return info;
    }

    /** Click the Process tab once it is enabled. */
    async clickPrProcessTab(tag = 'PR') {
        const tab = this.page.locator('xpath=//*[self::button or @role="tab"][normalize-space(.)="Process"]').first();
        await tab.waitFor({ state: 'visible', timeout: 120000 });
        await tab.click({ timeout: 120000 });
        await this.page.waitForTimeout(4000);
        console.log(`[${tag}] opened the Process tab -> ${this.page.url()}`);
    }

    /**
     * Process tab → "Convert to" dropdown → the awarded supplier → Convert.
     *
     * UNMAPPED WHEN WRITTEN: this surface only exists once a PR is re-processable,
     * which in this tenant means after its PRC has been cancelled — a state that
     * did not exist to probe. So each control is tried by several plausible shapes
     * and, when none matches, every control on the page is dumped rather than
     * failing with a bare "not found". Tighten once a live run shows the real DOM.
     */
    async convertPrToAwardedSupplier(tag = 'PR') {
        // (1) the "Convert to" dropdown
        const dropdown = this.page.locator(
            'xpath=//*[self::button or @role="combobox" or @role="button"]'
            + '[contains(normalize-space(.),"Convert to") or contains(normalize-space(.),"Convert To")]').first();
        if (!await dropdown.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            throw new Error(`[${tag}] no "Convert to" control on the Process tab. `
                + `Page offers: ${JSON.stringify(await this._dumpControls())} (url: ${this.page.url()})`);
        }
        await dropdown.click();
        await this.page.waitForTimeout(2500);

        // (2) the awarded-supplier option. The label is the SUPPLIER NAME, so match
        //     the option list rather than a fixed string where possible.
        const options = await this.page.evaluate(() =>
            [...document.querySelectorAll('[role="option"],[role="menuitem"],li')]
                .map(o => (o.innerText || '').replace(/\s+/g, ' ').trim())
                .filter(t => t && t.length < 80));
        console.log(`[${tag}] Convert-to options: ${JSON.stringify(options.slice(0, 15))}`);
        // Mapped live 2026-09-23: the dropdown offers exactly
        //   ["Bulk PO", "Direct PO", "PO with awarded supplier"]
        // so the exact label is preferred and the loose matches are kept only as a
        // fallback for a future relabel.
        const wanted = options.find(o => o === 'PO with awarded supplier')
            ?? options.find(o => /awarded supplier/i.test(o))
            ?? options.find(o => /supplier/i.test(o));
        if (!wanted) {
            throw new Error(`[${tag}] the "Convert to" dropdown offered no options. `
                + `Page offers: ${JSON.stringify(await this._dumpControls())}`);
        }
        await this.page.locator('xpath=//*[@role="option" or @role="menuitem" or self::li]'
            + `[normalize-space(.)=${JSON.stringify(wanted)}]`).first().click();
        console.log(`[${tag}] Convert to -> ${JSON.stringify(wanted)}`);
        await this.page.waitForTimeout(2500);

        // (3) Convert
        const convert = this.page.locator(
            'xpath=//button[normalize-space(.)="Convert" or normalize-space(.)="Convert to PR"]').first();
        if (!await convert.waitFor({ state: 'visible', timeout: 12000 }).then(() => true, () => false)) {
            throw new Error(`[${tag}] no Convert button after picking ${JSON.stringify(wanted)}. `
                + `Page offers: ${JSON.stringify(await this._dumpControls())}`);
        }
        await convert.click();
        await this.page.waitForTimeout(5000);
        console.log(`[${tag}] clicked Convert -> ${this.page.url()}`);
        return wanted;
    }

    /** Every actionable control on the page — the diagnostic the unmapped helpers
     *  above fall back to, so one live run maps what guessing could not. */
    async _dumpControls() {
        return await this.page.evaluate(() => ({
            buttons: [...document.querySelectorAll('button')]
                .map(b => (b.innerText || '').replace(/\s+/g, ' ').trim()
                    || `[title]${b.getAttribute('title') || ''}`).filter(Boolean).slice(0, 30),
            tabs: [...document.querySelectorAll('[role="tab"]')]
                .map(t => (t.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean),
            options: [...document.querySelectorAll('[role="option"],[role="menuitem"]')]
                .map(o => (o.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 20),
            comboboxes: document.querySelectorAll('[role="combobox"]').length,
        }));
    }

    /** The Convert to PO button's state and computed colour, or null if absent. */
    async readConvertToPoButton() {
        const info = await this.page.evaluate(() => {
            const b = [...document.querySelectorAll('button')]
                .find(x => /^convert to po$/i.test((x.innerText || '').trim()));
            if (!b) return null;
            const cs = getComputedStyle(b);
            return { disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
                     bg: cs.backgroundColor, color: cs.color };
        });
        console.log(`[PRC] Convert to PO: ${JSON.stringify(info)}`);
        return info;
    }

    /** Click Convert to PO and land on the "Converting to PO" form. */
    async clickConvertToPo() {
        await this.page.locator(`xpath=//button[normalize-space(.)="Convert to PO"]`).first().click();
        await this.page.waitForURL(/\/requisition-conversion\/\d+\/newPo/, { timeout: 120000 });
        await this.page.waitForTimeout(5000);
        console.log(`[PRC] Convert to PO -> ${this.page.url()}`);
    }

    async dumpConversionViewControls(tag = 'PRC') {
        const info = await this.page.evaluate(() => ({
            url: location.href,
            sections: [...new Set([...document.querySelectorAll('*')]
                .filter(e => e.children.length <= 3)
                .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim())
                .filter(t => t && t.length < 70 && /\bRC\b|rate contract|conversion|convert/i.test(t)))].slice(0, 20),
            buttons: [...document.querySelectorAll('button,a[role="button"]')].map(b => {
                const cs = getComputedStyle(b); const r = b.getBoundingClientRect();
                return { text: (b.innerText || '').replace(/\s+/g, ' ').trim(),
                         disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
                         bg: cs.backgroundColor, color: cs.color, w: Math.round(r.width) };
            }).filter(b => b.text && b.w > 0).slice(0, 30),
        }));
        console.log(`[${tag}] conversion view:\n${JSON.stringify(info, null, 1)}`);
        return info;
    }

    async editGrnReceivedLowerQtyAndSubmit(newQty = '50') {
        if (!await this.openCappEditForm('GRN')) {
            throw new Error('[GRN] Could not open the edit form on the rejected GRN — see the field/button dump above.');
        }
        await this.page.waitForTimeout(500);

        // Lower the Received qty in the AG-grid cell (double-click → edit → type).
        const cell = this.page.locator(`xpath=${L.grnReceivedCell}`).first();
        if (await cell.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            await cell.scrollIntoViewIfNeeded();
            await cell.dblclick();
            await this.page.waitForTimeout(400);
            await waitForEditorFocus(this.page);
            await this.page.keyboard.press('ControlOrMeta+a');
            await this.page.keyboard.press('Delete');
            await this.page.keyboard.type(String(newQty));
            await this.page.keyboard.press('Enter');
            console.log(`[GRN] Received qty lowered to ${newQty}`);
        } else {
            console.log('[GRN] Received cell not found — dumping');
            await this.dumpEditableFields('GRN-EDIT');
        }
        await this.page.waitForTimeout(500);

        // Annotate the Invoice Number field with " reject edit".
        const inv = this.page.locator(`xpath=${L.grnInvoiceNumberInput}`).first();
        if (await inv.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            const cur = await inv.inputValue().catch(() => '');
            await inv.fill(`${cur} reject edit`);
            console.log('[GRN] Invoice Number annotated with " reject edit"');
        }
        await this.page.waitForTimeout(500);

        await this.submitGrn();
    }

    /** Open the saved PO → Create → GRN → Select PO Items, and assert the reduced
     *  qty is available for creating a new GRN. */
    async assertPoQtyAvailableForGrn(qty, data) {
        await this.openSavedPurchaseOrder(data);
        await this.clickPoCreateGrn();
        await this.page.waitForTimeout(1500);
        await this.assertQtyVisibleOnPage(qty, 'GRN', 'Select PO Items (qty available for GRN)');
    }

    /** Rejected Invoice → Edit → lower the qty (AG-grid cell), annotate the invoice
     *  number with " reject edit" → resubmit. */
    /** Handles for the invoice qty AG-grid cell (line_items_quantity), shared by
     *  the CREATE Invoice page and the rejected-invoice EDIT form. Returns the
     *  cell plus cellQty() (what it currently displays) and setQty() (type the
     *  value and confirm it stuck). `tag` only labels the dump if the cell is
     *  missing. */
    async _invoiceQtyOps(newQty, tag = 'INV-EDIT') {
        // Invoice qty lives in its own AG-grid column (line_items_quantity).
        const cell = this.page.locator(`xpath=${L.invoiceQtyCell}`).first();
        if (!await cell.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            console.log(`[INV] Qty cell not found on invoice ${tag} — dumping`);
            await this.dumpEditableFields(tag);
            // Resubmitting at the original qty leaves nothing for the downstream
            // "reduced qty available" check and fails far from the real cause.
            throw new Error('[INV] Invoice qty cell (line_items_quantity) not found.');
        }

        // What the cell currently displays, digits only ("50.000" → "50").
        const cellQty = async () => {
            const txt = (await cell.textContent().catch(() => '')) ?? '';
            const m = txt.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
            return m ? String(parseFloat(m[0])) : '';
        };

        // Type into the cell and confirm it stuck. The keystrokes silently no-op if
        // the grid isn't ready for editing, so never trust a single attempt.
        const setQty = async () => {
            for (let i = 0; i < 3; i++) {
                await cell.scrollIntoViewIfNeeded();
                await cell.dblclick();
                await this.page.waitForTimeout(500);
                const editor = cell.locator('input').first();
                if (await editor.count().catch(() => 0)) {
                    await editor.fill(String(newQty)).catch(() => {});
                } else {
                    await waitForEditorFocus(this.page);
                    await this.page.keyboard.press('ControlOrMeta+a');
                    await this.page.keyboard.press('Delete');
                    await this.page.keyboard.type(String(newQty));
                }
                await this.page.keyboard.press('Enter');
                await this.page.waitForTimeout(800);
                const now = await cellQty();
                if (now === String(newQty)) {
                    console.log(`[INV] Qty lowered to ${newQty} (cell reads "${now}")`);
                    return true;
                }
                console.log(`[INV] Qty did not stick (cell reads "${now}") — retrying (${i + 1}/3)`);
            }
            return false;
        };

        return { cell, cellQty, setQty };
    }

    /** Set the qty on the CREATE Invoice page. A 2nd invoice against a partially
     *  consumed PO defaults to the FULL PO qty, which the app then refuses to
     *  submit SILENTLY (stays on /invoices/new, no error in the DOM), so it must
     *  be lowered to the PO's remaining balance before Submit. */
    async setInvoiceQty(newQty) {
        const { setQty } = await this._invoiceQtyOps(newQty, 'INV-CREATE');
        if (!await setQty()) {
            throw new Error(`[INV] Could not set the invoice qty to ${newQty} on the create page.`);
        }
        await this.page.waitForTimeout(500);
    }

    /** Item Matching can push the GRN's matched qty back into the row, so confirm
     *  the qty survived and re-apply it if it was overwritten. */
    async ensureInvoiceQty(newQty) {
        const { cellQty, setQty } = await this._invoiceQtyOps(newQty, 'INV-CREATE');
        const now = await cellQty();
        if (now === String(newQty)) return;
        console.log(`[INV] Item Matching reset the qty to "${now}" — re-applying ${newQty}`);
        if (!await setQty()) {
            throw new Error(`[INV] Invoice qty reverted to "${now}" after Item Matching and could not be re-set.`);
        }
    }

    async editInvoiceLowerQtyAndSubmit(newQty = '50') {
        if (!await this.openCappEditForm('INV')) {
            throw new Error('[INV] Could not open the edit form on the rejected Invoice — see the field/button dump above.');
        }
        await this.page.waitForTimeout(500);

        const { cellQty, setQty } = await this._invoiceQtyOps(newQty, 'INV-EDIT');

        if (!await setQty()) {
            throw new Error(`[INV] Could not set the invoice qty to ${newQty} — the cell kept its original value.`);
        }
        await this.page.waitForTimeout(500);

        // Lowering the qty breaks the existing GRN match, so the invoice must be
        // re-matched (FIX → Item Matching → GRN) before it can be resubmitted —
        // without this the Submit silently leaves the form on /invoices/<id>/edit.
        // The GRN is still ticked here from the original submit, hence reselect.
        await this.matchGrnInItemMatching({ reselect: true });
        await this.page.waitForTimeout(500);

        // Re-matching can push the GRN's matched qty back into the row, so confirm
        // the lowered qty survived and re-apply it if it was overwritten.
        const afterMatch = await cellQty();
        if (afterMatch !== String(newQty)) {
            console.log(`[INV] Item Matching reset the qty to "${afterMatch}" — re-applying ${newQty}`);
            if (!await setQty()) {
                throw new Error(`[INV] Invoice qty reverted to "${afterMatch}" after Item Matching and could not be re-set.`);
            }
        }

        await this.submitInvoice();
    }


    /** Reopen a REJECTED invoice, re-match its GRN and resubmit at the SAME qty.
     *
     *  editInvoiceLowerQtyAndSubmit cannot be reused for this: it calls setQty()
     *  unconditionally and throws "the cell kept its original value" when the new
     *  qty equals the old one — which is precisely the case here, because the
     *  reject-edit cycle in scenario 116 must not disturb the 10-per-invoice split
     *  that consumes the PO exactly.
     *
     *  The GRN re-match is still required. Rejecting breaks the existing match, and
     *  an unmatched invoice submits SILENTLY back to /invoices/<id>/edit with no
     *  error — the same signature as the qty bug, so it is easy to misread. The GRN
     *  is already ticked on a reopened edit form, hence reselect.
     */
    async editInvoiceResubmitSameQty(qty, data, tag = 'INV') {
        // RE-OPEN THE INVOICE FIRST. Rejecting navigates AWAY from it — observed
        // 2026-09-15, run 1: after "[INV] Reject submitted" the browser sat on the
        // PRC page ("Requisition Conversion View", Pending-approval), so the header
        // pencil opened the PRC's edit form and the FIX button was rightly absent.
        // The wrong-page navigation looked exactly like a bad locator. The reject
        // path here routinely takes the approver-reassign recovery, which is what
        // moves the page.
        await this.openSavedInvoice(data);

        if (!await this.openCappEditForm('INV')) {
            throw new Error('[INV] Could not open the edit form on the rejected Invoice — see the field/button dump above.');
        }
        await this.page.waitForTimeout(500);

        // Re-match the GRN. FIX is TOLERATED AS ABSENT: on an edit that does not
        // change the qty the existing match can survive the reject, leaving nothing
        // to fix. Its absence is logged rather than assumed, because an invoice that
        // resubmits genuinely unmatched goes to Disputed instead of failing loudly.
        // The probe gets its own timeout — the edit grid mounts well after the form,
        // and the config's 5s actionTimeout is what expired in run 1.
        const fix = this.page.locator(`xpath=${L.invoiceFixBtn}`).first();
        if (await fix.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            await this.matchGrnInItemMatching({ reselect: true });
            await this.page.waitForTimeout(500);
            // Item Matching can push the GRN's matched qty back into the row.
            // ensureInvoiceQty is a no-op when the cell already reads `qty`.
            await this.ensureInvoiceQty(qty);
        } else {
            console.log(`[${tag}] No FIX button on the edit form — the GRN match survived the reject, nothing to re-match.`);
        }

        await this.submitInvoice();
        console.log(`[${tag}] Resubmitted the rejected invoice at qty ${qty}`);
    }

    /** Open the Transactions tab on whatever CAPP document is on screen.
     *
     *  Mirrors openCxoTransactionsTab rather than using a single xpath: the tab
     *  renders an icon before its label, so normalize-space(text()) reads the
     *  leading whitespace node and never matches, and the tab strip mounts late.
     */
    async openPoTransactionsTab() {
        const tabs = this.page.locator(`xpath=//*[normalize-space(.)="Transactions"]`);
        let n = 0;
        for (let waited = 0; waited < 30000; waited += 1000) {
            n = await tabs.count();
            if (n > 0) {
                let anyVisible = false;
                for (let i = 0; i < n && !anyVisible; i++) {
                    anyVisible = await tabs.nth(i).isVisible().catch(() => false);
                }
                if (anyVisible) break;
            }
            await this.page.waitForTimeout(1000);
        }
        for (let i = 0; i < n; i++) {
            const t = tabs.nth(i);
            if (!await t.isVisible().catch(() => false)) continue;
            await t.click({ timeout: 15000 }).catch(() => {});
            await this.page.waitForTimeout(4000);
            console.log(`[PO] opened PO Transactions tab (match ${i + 1}/${n})`);
            return;
        }
        throw new Error(`[PO] no visible "Transactions" tab among ${n} matches`);
    }

    /** Every invoice code listed in the open Transactions tab, IN ORDER and WITH
     *  repeats preserved — a duplicate DB entry is exactly a repeat, so
     *  de-duplicating here would delete the finding this scenario exists to make.
     */
    async readPoTransactionInvoiceCodes() {
        const codes = await this.page.evaluate(() => {
            const seen = [];
            // Row-scoped rather than a body-wide regex: a body scrape also picks up
            // the code in a toast or breadcrumb and inflates the count.
            const rows = document.querySelectorAll('tr,[role="row"],[data-slot="table-row"]');
            for (const r of rows) {
                const txt = (r.innerText || '').trim();
                const m = txt.match(/Invoice-[A-Z0-9-]*\d+/gi);
                if (m) seen.push(...m);
            }
            return seen;
        });
        console.log(`[PO] Transactions tab lists ${codes.length} invoice row(s): ${JSON.stringify(codes)}`);
        return codes;
    }

    /** Open the saved PO → Create → Invoice, and assert the reduced qty is
     *  available for creating a new Invoice. */
    async assertPoQtyAvailableForInvoice(qty, data) {
        await this.openSavedPurchaseOrder(data);
        await this.clickPoCreateInvoice();
        await this.page.waitForTimeout(1500);
        await this.assertQtyVisibleOnPage(qty, 'INV', 'Select PO Items (qty available for Invoice)');
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Non-PO ("CXO") Invoice — §4 of the NSE Customer Flow Document
    //
    // CXO → direct Invoice: no Intake, no RFX, no PO. The only invoice type that
    // consumes budget straight from the CXO, so it is where the §2.4 parent-check
    // ceiling is enforced.
    //
    // Route: this flow LEAVES V4 for the V3 Ant app —
    //   nse-capp-v4-uat → Home → nse-capp-uat/home → Modules → /invoices
    // The V3 shell is Ant (spans/divs, not buttons); the invoice form is MUI, and
    // the in-grid Product editor is Ant again. All selectors below were captured
    // live on 2026-08-19.
    // ═════════════════════════════════════════════════════════════════════════

    _ac(label) {
        return this.page.locator(`xpath=${L.muiAcInputFor(label)}`).first();
    }

    // ── Supplier block / unblock (v3 supplier view › More) ──────────────────
    // Only ever on the spare supplier HG HF Test 001 (id 30485), and every block
    // is undone (user, 2026-12-10). The Block dialog is "Reason for Blocking
    // Supplier" with an alert naming the open POs, a Remarks textarea and
    // Cancel / Submit.

    async openSupplier(id) {
        await this.page.goto(`https://nse-capp-uat.aerchain.io/suppliers/${id}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.locator('xpath=//button[normalize-space(.)="Overview"]').first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(3000);
    }

    async _supplierMoreItems() {
        await this.page.locator('xpath=//button[contains(normalize-space(.),"More")]').first().click({ timeout: 120000 });
        await this.page.waitForTimeout(1500);
        return (await this.page.locator('[role="menuitem"]').filter({ visible: true }).allInnerTexts()).map(t => t.trim());
    }

    /** More › Block|Unblock → remarks → Submit. Returns the dialog's text (the
     *  Block one carries the open-PO alert). */
    async _supplierBlockAction(id, action, reason) {
        await this.openSupplier(id);
        const items = await this._supplierMoreItems();
        expect(items, `More menu on supplier ${id} has no "${action}"`).toContain(action);
        await this.page.locator(`xpath=//*[@role="menuitem"][normalize-space(.)="${action}"]`).first().click();
        const dialog = this.page.locator('[role="dialog"]').filter({ visible: true }).last();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
        const text = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
        await dialog.locator('textarea').first().fill(reason);
        await dialog.locator('xpath=.//button[normalize-space(.)="Submit"]').click();
        await dialog.waitFor({ state: 'hidden', timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log(`[SUP] ${action} supplier ${id} — dialog: "${text.slice(0, 200)}"`);
        return text;
    }

    async blockSupplier(id, reason = 'Blocked by automation') { return this._supplierBlockAction(id, 'Block', reason); }
    async unblockSupplier(id, reason = 'Unblocked by automation') { return this._supplierBlockAction(id, 'Unblock', reason); }

    /** True when the supplier's More menu offers Unblock (i.e. it is blocked). */
    async isSupplierBlocked(id) {
        await this.openSupplier(id);
        const items = await this._supplierMoreItems();
        await this.page.keyboard.press('Escape');
        return items.includes('Unblock');
    }

    /** Safety net: unblock if a previous run died between block and unblock. */
    async ensureSupplierUnblocked(id) {
        if (await this.isSupplierBlocked(id)) {
            console.log(`[SUP] supplier ${id} was left blocked — unblocking`);
            await this.unblockSupplier(id, 'Unblocked by automation (left blocked by an earlier run)');
        }
    }

    /** Non-PO invoice form: the Supplier options matching `search` (nothing selected). */
    async nonPoSupplierOptions(search) {
        const inp = await this._resolveVisible(L.nonPoFieldById('Supplier'), 'Supplier');
        const current = await inp.inputValue().catch(() => '');
        await inp.click();
        await inp.fill(String(search));
        const opts = this.page.locator(L.muiAcOption);
        for (let w = 0; w < 15000 && await opts.count() === 0; w += 500) await this.page.waitForTimeout(500);
        await this.page.waitForTimeout(1000);
        const texts = (await opts.allInnerTexts()).map(t => t.trim()).filter(Boolean);
        await this.page.keyboard.press('Escape');
        console.log(`[NONPO] Supplier was "${current}"; options for "${search}" → ${JSON.stringify(texts)}`);
        return { current, options: texts };
    }

    async _acOptions(label) {
        const inp = this._ac(label);
        await inp.waitFor({ state: 'visible', timeout: 120000 });
        await inp.click();
        await this.page.waitForTimeout(1200);
        const opts = await this.page.locator(L.muiAcOption).allInnerTexts().catch(() => []);
        return opts.map(o => o.trim()).filter(Boolean);
    }

    /** Pick `value` from the autocomplete labelled `label` (typing to filter first —
     *  these lists are long). No value ⇒ take the first option. */
    async _selectFromAc(label, value = null, { exact = true } = {}) {
        const inp = this._ac(label);
        await inp.waitFor({ state: 'visible', timeout: 120000 });
        await inp.click();
        await this.page.waitForTimeout(800);
        if (value) {
            await inp.fill(value);
            await this.page.waitForTimeout(1500);
        }
        const options = this.page.locator(L.muiAcOption);
        await options.first().waitFor({ state: 'visible', timeout: 120000 });
        const target = value
            ? (exact
                ? options.filter({ hasText: new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first()
                : options.filter({ hasText: value }).first())
            : options.first();
        const picked = (await target.innerText().catch(() => '')).trim();
        await target.click();
        await this.page.waitForTimeout(1500);
        console.log(`[NONPO] ${label} → "${picked}"`);
        return picked;
    }

    // ── Navigation: V4 → V3 → Invoices → + Create Invoice ────────────────────

    /** Click "Home" in the top bar — this crosses to the V3 domain, which renders
     *  noticeably slower than V4, so wait for the Ant header, not just the URL. */
    async clickV3Home() {
        await this.page.locator(`xpath=${L.v3HomeLink}`).first().click();
        await this.page.waitForURL(/nse-capp-uat\.aerchain\.io/, { timeout: 120000 });
        await this.page.locator(L.v3ModulesToggle).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
        console.log(`[NONPO] V3 home → ${this.page.url()}`);
    }

    /** Open the all-modules panel (Ant appstore icon).
     *  The V3 shell hydrates lazily, so a click that lands too early is swallowed —
     *  and because the control is a TOGGLE, a blind second click would close a panel
     *  that did open. Check before re-clicking. */
    async openModulesPanel() {
        const toggle = this.page.locator(L.v3ModulesToggle).first();
        const invoices = this.page.locator(`xpath=${L.v3ModuleInvoices}`).first();
        await toggle.waitFor({ state: 'visible', timeout: 120000 });

        for (let attempt = 1; attempt <= 4; attempt++) {
            if (await invoices.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) {
                await this.page.waitForTimeout(800);
                return;
            }
            await toggle.click({ timeout: 15000 }).catch(() => {});
            if (await invoices.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
                await this.page.waitForTimeout(800);
                console.log(`[NONPO] modules panel opened (attempt ${attempt})`);
                return;
            }
            console.log(`[NONPO] modules panel not open yet (attempt ${attempt}) — retrying`);
            await this.page.waitForTimeout(2500);
        }
        throw new Error('[NONPO] Modules panel never revealed the Invoices entry after 4 attempts');
    }

    /** Click "Invoices" in the panel. Several nodes carry that exact text (recently
     *  visited, the group heading, the child link) and the heading is not navigable,
     *  so try each until the URL actually changes. */
    async openInvoiceModule() {
        const links = this.page.locator(`xpath=${L.v3ModuleInvoices}`);
        const n = await links.count();
        if (n === 0) throw new Error('[NONPO] No "Invoices" entry in the modules panel');
        for (let i = 0; i < n; i++) {
            await links.nth(i).click({ timeout: 10000 }).catch(() => {});
            const ok = await this.page.waitForURL(/\/invoices(\?|$|\/)/, { timeout: 15000 })
                .then(() => true).catch(() => false);
            if (ok) {
                await this.page.waitForLoadState('networkidle').catch(() => {});
                await this.page.waitForTimeout(2000);
                console.log(`[NONPO] invoice listing → ${this.page.url()} (match ${i + 1}/${n})`);
                return;
            }
        }
        throw new Error(`[NONPO] Clicked all ${n} "Invoices" nodes but never reached /invoices`);
    }

    async clickCreateNewInvoice() {
        await this.page.locator(`xpath=${L.invoiceCreateNewBtn}`).first().click();
        await this.page.waitForURL(/\/invoices\/new/, { timeout: 120000 });
        await this.page.locator(`xpath=${L.nonPoUploadDropzoneText}`)
            .first().waitFor({ state: 'visible', timeout: 120000 });
        console.log('[NONPO] on /invoices/new (upload dropzone shown)');
    }

    /** Composite: dashboard → Home → Modules → Invoices → + Create Invoice.
     *  Re-entrant: negative tests call this again after a submit, when the V4 shell's
     *  "Home" link is gone. `direct` skips the shell walk entirely and loads
     *  /invoices/new — needed for a SECOND invoice, where the previous form's state
     *  stopped the Templates picker from appearing. */
    async openNonPoInvoiceCreatePage({ direct = false } = {}) {
        if (direct) {
            await this.page.goto('https://nse-capp-uat.aerchain.io/invoices/new');
            await this.page.waitForLoadState('networkidle').catch(() => {});
            await this.page.locator(`xpath=${L.nonPoUploadDropzoneText}`)
                .first().waitFor({ state: 'visible', timeout: 120000 });
            console.log('[NONPO] loaded /invoices/new directly');
            return;
        }
        if (!/nse-capp-uat\.aerchain\.io/.test(this.page.url())) {
            await this.clickV3Home();
        }
        const viaPanel = await this.openModulesPanel()
            .then(() => this.openInvoiceModule())
            .then(() => true)
            .catch((e) => {
                console.log(`[NONPO] modules-panel route unavailable (${e.message.split('\n')[0]}) — using the listing URL`);
                return false;
            });
        if (!viaPanel) {
            await this.page.goto('https://nse-capp-uat.aerchain.io/invoices');
            await this.page.waitForLoadState('networkidle').catch(() => {});
            await this.page.waitForTimeout(2500);
        }
        await this.clickCreateNewInvoice();
    }

    // ── The progressive form ─────────────────────────────────────────────────

    /** Upload the invoice document. The form is PROGRESSIVE — only the dropzone
     *  renders until a document is attached. Extraction time varies a lot and it
     *  occasionally does not start, so allow a long wait and retry the attach once.
     *  Uses a locator timeout because a waitForFunction timeout gets clamped by the
     *  file-scoped default. */
    async uploadNonPoInvoiceDocument(data) {
        const filePath = path.resolve(data.invoice.documentPath);
        await this.page.locator(L.invoiceUploadInput).first().setInputFiles(filePath);
        console.log(`[NONPO] attached ${filePath}`);
        await waitForInvoiceExtraction(this.page, { tag: 'NONPO', ready: this.page.locator(L.nonPoTemplateInput).first() });
    }

    /** Choose the CXO invoice template. Options seen: "RC Invoice",
     *  "PO Invoice NSEF", "CXO Template (Dev)", "NSEF Credit Note". */
    // ── Credit notes (user's steps, 2026-12-10): Invoice create → upload →
    // "NSEF Credit Note" template → pick the Accounted parent in "Select Invoice"
    // beside the template → everything (dimensions, line) populates from it.

    async openCreditNoteForm(data, parentCode) {
        await this.openNonPoInvoiceCreatePage({ direct: true });
        await this.uploadNonPoInvoiceDocument(data);
        await this.selectNonPoTemplate({ ...data, nonPoInvoice: { ...data.nonPoInvoice, template: 'NSEF Credit Note' } });
        const picker = this.page.locator('xpath=//label[normalize-space(.)="Select Invoice"]/following::input[1]').first();
        await picker.waitFor({ state: 'visible', timeout: 120000 });
        await picker.click();
        await picker.fill(parentCode);
        const opt = this.page.locator(L.muiAcOption).filter({ hasText: parentCode }).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        // The parent's data streams in; wait for the line to land.
        await this.page.getByText('Grand Total').first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(6000);
        // A credit note needs its own number, not the parent's.
        await this._fillTextById('Invoice Number', this._nextInvoiceNumber());
        console.log(`[CN] credit note form on ${parentCode}`);
    }

    /** Field values on the credit note form by label/id prefix. */
    async readFormFieldValues(labels) {
        const out = {};
        for (const label of labels) {
            const inp = this.page.locator(L.nonPoLabelledField(label)).first();
            out[label] = (await inp.inputValue().catch(() => '')).trim();
        }
        return out;
    }

    async setCreditNoteQty(qty) {
        await this._setGridCell(L.nonPoGridColIds.quantity, qty);
        await this.page.waitForTimeout(2000);
    }

    async selectNonPoTemplate(data) {
        const name = data.nonPoInvoice.template;
        const inp = this.page.locator(L.nonPoTemplateInput).first();
        await inp.waitFor({ state: 'visible', timeout: 120000 });
        await inp.click();
        await this.page.waitForTimeout(1000);
        await this.page.locator(L.muiAcOption).filter({ hasText: name }).first().click();
        await this.page.waitForTimeout(4000); // template choice re-renders the form
        console.log(`[NONPO] template → "${name}"`);
    }

    /** Expand the form's sections. They are MUI Accordions: fields inside a
     *  collapsed one are present and enabled but carry visibility:hidden via
     *  MuiCollapse, so Playwright rightly refuses to act on them. The header is a
     *  TOGGLE, so read aria-expanded and only click when needed. */
    async expandNonPoSections() {
        for (const title of ['General Details', 'Additional Details', 'Invoice Details', 'Line Items']) {
            const header = this.page.locator(`xpath=//*[normalize-space(text())="${title}"]`).first();
            if (!await header.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) continue;
            const summary = this.page.locator(
                `xpath=//*[normalize-space(text())="${title}"]/ancestor-or-self::*[@aria-expanded][1]`
            ).first();
            const expanded = await summary.getAttribute('aria-expanded').catch(() => null);
            if (expanded === 'true') {
                console.log(`[NONPO] section "${title}" already expanded`);
                continue;
            }
            await header.click({ timeout: 8000 }).catch(() => {});
            await this.page.waitForTimeout(800);
            if (await summary.getAttribute('aria-expanded').catch(() => null) === 'false') {
                await header.click({ timeout: 8000 }).catch(() => {});
                await this.page.waitForTimeout(800);
            }
            console.log(`[NONPO] expanded section "${title}"`);
        }
        await this.page.waitForTimeout(1000);
    }

    /** Resolve a control to the VISIBLE match. Two traps, both observed: the same id
     *  can appear more than once (so .first() may grab a hidden twin), and sections
     *  are accordions (so a field can be present but collapsed). */
    async _resolveVisible(selector, label) {
        const all = this.page.locator(selector);
        const firstVisible = async () => {
            const n = await all.count();
            for (let i = 0; i < n; i++) {
                if (await all.nth(i).isVisible().catch(() => false)) return all.nth(i);
            }
            return null;
        };
        let el = await firstVisible();
        if (el) return el;
        await this.expandNonPoSections();
        el = await firstVisible();
        if (el) return el;
        throw new Error(
            `[NONPO] "${label}" has ${await all.count()} match(es) but none visible, even ` +
            'after expanding the form sections.');
    }

    /** Pick a value from an autocomplete addressed by its id (= its visible label). */
    async _selectAcById(label, value = null, { exact = true, waitEnabledMs = 0 } = {}) {
        const inp = await this._resolveVisible(L.nonPoFieldById(label), label);
        // Some fields start disabled and are enabled by an earlier selection —
        // Currency only becomes editable once a Supplier is chosen.
        for (let waited = 0; waited < waitEnabledMs && await inp.isDisabled().catch(() => false); waited += 1000) {
            await this.page.waitForTimeout(1000);
        }
        if (await inp.isDisabled().catch(() => false)) {
            const existing = await inp.inputValue().catch(() => '');
            console.log(`[NONPO] ${label} is disabled (system-populated) → "${existing}" — skipped`);
            return existing;
        }
        await inp.scrollIntoViewIfNeeded().catch(() => {});
        await inp.click();
        await this.page.waitForTimeout(600);
        if (value) await inp.fill(String(value));

        // These lists load asynchronously and several cascade off the dimensions
        // chosen before them, so a fixed pause is not enough — a 1.2s wait made
        // "Project Category" intermittently report zero options. Poll, and re-open
        // the picker once before concluding it is genuinely empty.
        const opts = this.page.locator(L.muiAcOption);
        const pollForOptions = async (ms) => {
            for (let waited = 0; waited < ms; waited += 500) {
                if (await opts.count() > 0) return true;
                await this.page.waitForTimeout(500);
            }
            return false;
        };
        let n = 0;
        if (await pollForOptions(15000)) {
            n = await opts.count();
        } else {
            await inp.click();
            if (value) await inp.fill(String(value));
            if (await pollForOptions(10000)) n = await opts.count();
        }
        if (n === 0) {
            throw new Error(`[NONPO] "${label}" offered no options${value ? ` for "${value}"` : ''}`);
        }

        // MUI filters by SUBSTRING, so a short value silently matches the wrong row —
        // "NA" matches "Ma(na)ged/Hosting services", which broke the budget
        // combination and left BRF empty. Require an exact match when a value was
        // asked for; only take the first option when it wasn't.
        let target = opts.first();
        if (value) {
            const texts = (await opts.allInnerTexts()).map(t => t.trim());
            const want = String(value).toLowerCase();
            let idx = texts.findIndex(t => t.toLowerCase() === want);
            if (idx === -1 && !exact) idx = texts.findIndex(t => t.toLowerCase().includes(want));
            if (idx === -1) {
                throw new Error(
                    `[NONPO] "${label}" has no option exactly equal to "${value}". ` +
                    `Options offered: ${JSON.stringify(texts.slice(0, 15))}`);
            }
            target = opts.nth(idx);
        }
        const picked = (await target.innerText()).trim();
        await target.click();
        await this.page.waitForTimeout(700);
        console.log(`[NONPO] ${label} → "${picked}"`);
        return picked;
    }

    async _fillTextById(label, value) {
        const inp = await this._resolveVisible(L.nonPoTextById(label), label);
        await inp.scrollIntoViewIfNeeded().catch(() => {});
        await inp.fill(String(value));
        console.log(`[NONPO] ${label} → "${value}"`);
    }

    /** For a mandatory field that may be auto-populated by an earlier selection:
     *  wait briefly for it to become enabled, then set it only if still empty. A
     *  field that filled itself is left alone (overwriting a supplier-derived value
     *  would be wrong); one that stays disabled and empty is reported. */
    async _selectIfEmptyAndEnabled(label, value = null) {
        const inp = await this._resolveVisible(L.nonPoFieldById(label), label);
        for (let waited = 0; waited < 15000; waited += 1000) {
            if (!await inp.isDisabled().catch(() => false)) break;
            if ((await inp.inputValue().catch(() => '')).trim()) break;
            await this.page.waitForTimeout(1000);
        }
        const existing = (await inp.inputValue().catch(() => '')).trim();
        if (existing) {
            console.log(`[NONPO] ${label} already set → "${existing}"`);
            return existing;
        }
        if (await inp.isDisabled().catch(() => false)) {
            console.log(`[NONPO] WARNING: mandatory "${label}" is disabled and empty — cannot be set`);
            return '';
        }
        return await this._selectAcById(label, value || null, { exact: !!value });
    }

    /** Select the CXO at the invoice header. Defaults to the CXO this run created
     *  (savedCxo, read fresh from disk — the imported data object is stale once
     *  createAndReleaseCxo() rewrote the JSON). */
    async selectNonPoCxo(code = null) {
        return await this._selectFromAc(L.nonPoCxoLabel, code || this.getSavedCxoCode());
    }

    /** The CXO codes currently offered — used to assert that only Submitted CXOs
     *  with available value are selectable (§4 Step 2). */
    async getSelectableCxoCodes() {
        const opts = await this._acOptions(L.nonPoCxoLabel);
        await this.page.keyboard.press('Escape');
        return opts;
    }

    /** Additional Details → the budget-defining dimension combination.
     *  MUST be set before BRF - Description offers anything: the budget list is the
     *  intersection of the user's dimension access and the CXO's budget (§4 Step 3),
     *  so a mismatched combination yields an empty list. Values mirror the CXO line
     *  item so the same BRF resolves. */
    async fillNonPoBudgetCombination(data, { natureLabel = 'Nature of Expense (budget level)' } = {}) {
        const li = data.lineItem;
        await this._selectAcById('Department', data.cxo.department);
        await this._selectAcById('Function', data.cxo.function);
        await this._selectAcById('Expense Nature (for approval triggers)', data.cxo.expenseNature);
        await this._selectAcById('Project Name', li.projectName);
        await this._selectAcById('Vertical', li.vertical);
        // The Advance form spells it "(Budget level)" — ids are exact, so callers pass it.
        await this._selectAcById(natureLabel, li.natureOfExpense);
        await this._selectAcById('GL Account', li.glAccount);
        await this._selectAcById('Profit Center', li.profitCenter);
        await this._selectAcById('Cost Center', li.costCenter);
        await this._selectAcById('SEBI Categorization', li.sebiCategorization);
        await this._selectAcById('Sub Segment', li.subSegment);
        await this._selectAcById('Project Category', li.projectCategory);
        console.log('[NONPO] budget combination set');
    }

    /** Select the single header-level budget item. Does NOT auto-populate from the
     *  CXO, and ships DISABLED until the dimension combination resolves. */
    async selectNonPoBrf(data) {
        const inp = this.page.locator(L.nonPoBrfInput).first();
        await inp.waitFor({ state: 'attached', timeout: 120000 });
        if (await inp.isDisabled().catch(() => false)) {
            await inp.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
            if (await inp.isDisabled().catch(() => false)) {
                throw new Error(
                    '[NONPO] "BRF - Description" is still disabled — the dimension ' +
                    'combination has not resolved to a budget item. Call ' +
                    'fillNonPoBudgetCombination() first and check the values match ' +
                    'the CXO line item.');
            }
        }
        await inp.click();
        await this.page.waitForTimeout(1500);
        const opts = this.page.locator(L.muiAcOption);
        const n = await opts.count();
        if (n === 0) {
            throw new Error(
                '[NONPO] No BRF options. Per §4 the budget list is the intersection ' +
                'of the user dimension combination and the CXO budget — check the ' +
                'dimension fields are set and the CXO carries a matching budget item.');
        }
        const picked = (await opts.first().innerText()).trim();
        await opts.first().click();
        await this.page.waitForTimeout(1500);
        console.log(`[NONPO] BRF → "${picked}" (of ${n} options)`);
        return picked;
    }

    /** Invoice Details. Field states verified from the form's accessibility tree:
     *    editable → Supplier, Subject, Invoice Number, Invoice Date, Delivery Address
     *    disabled → Company, Billing Address, Supplier/Customer Tax Number
     *  Supplier goes FIRST: the auto-populated fields derive from it, and Payment
     *  Spoc/Terms and Currency only become settable afterwards (§12.3 maps a Payment
     *  SPOC per supplier — picking a SPOC first filtered the supplier list). */
    async fillNonPoInvoiceDetails(data, { supplier = null, deliveryAddress = null } = {}) {
        const inv = data.nonPoInvoice;
        await this._selectAcById('Supplier', supplier || data.sourcing.supplierSearch, { exact: false });
        await this._fillTextById('Subject', inv.subject);
        // Duplicate invoice numbers are rejected, so take a fresh one each run.
        await this._fillTextById('Invoice Number', this._nextInvoiceNumber());

        const dateInput = this.page.locator(L.nonPoDateByPh('Enter Invoice Date')).first();
        await this._pickReactDate(dateInput, inv.invoiceDate);

        // No override → first address offered (the long-standing behaviour). S113
        // names one, because the address's SEZ flag is what decides IGST vs CGST+SGST.
        await this._selectAcById('Delivery Address', deliveryAddress, { exact: false });
        await this._selectAcById('Currency', inv.currency, { waitEnabledMs: 15000 });
        await this._selectIfEmptyAndEnabled('Payment Spoc', inv.paymentSpoc);
        await this._selectIfEmptyAndEnabled('Payment Terms', inv.paymentTerms);
        await this.selectInvoiceYesNo('Is Goods/Services Received', inv.goodsServicesReceived);
        // "Yes" makes the GRN/SRN Attachment mandatory.
        if (inv.goodsServicesReceived === 'Yes') await this.uploadNonPoGrnAttachment(data);
        await this.selectInvoiceYesNo('Is Retention Required', inv.retentionRequired);

        this.nonPoAutoFilled = await this.reportNonPoAutoFilled(['Company', 'Billing Address']);
        console.log('[NONPO] invoice details filled');
    }

    /** Answer a mandatory Yes/No dropdown on the invoice form: "Is Goods/Services
     *  Received" (Non-PO only, UAT build of 2026-12-24) and "Is Retention Required"
     *  (PO and Non-PO, first seen 2026-12-30). Found by accessible name. "Yes" also accepts a plain "Y", the
     *  style RPT Flag uses. */
    async selectInvoiceYesNo(label, value) {
        const field = this.page.getByRole('textbox', { name: label }).filter({ visible: true }).first();
        await field.scrollIntoViewIfNeeded();
        await field.click();
        const opts = this.page.locator(L.muiAcOption);
        await opts.first().waitFor({ state: 'visible', timeout: 120000 });
        const texts = (await opts.allInnerTexts()).map(t => t.trim());
        const want = value.toLowerCase();
        const idx = texts.findIndex(t => [want, want[0]].includes(t.toLowerCase()));
        expect(idx, `"${label}" has no "${value}" option. Offered: ${JSON.stringify(texts)}`)
            .toBeGreaterThanOrEqual(0);
        await opts.nth(idx).click();
        await expect(field, `"${label}" did not keep the chosen answer`).toHaveValue(texts[idx]);
        console.log(`[INV] ${label} → "${texts[idx]}"`);
    }

    /** Attach the invoice PDF as the GRN/SRN Attachment. The form has several file
     *  inputs, so this one is scoped to its own field. */
    async uploadNonPoGrnAttachment(data) {
        const filePath = path.resolve(data.invoice.documentPath);
        const field = this.page.locator('.header-field-wrapper').filter({ hasText: 'GRN/SRN Attachment' }).first();
        await field.locator('input[type=file]').setInputFiles(filePath);
        // The field shows a paper-clip badge with the file count, not the file name.
        await expect(field.locator('.MuiBadge-root').first(), 'the GRN/SRN Attachment field does not show 1 uploaded file')
            .toHaveText('1');
        console.log(`[NONPO] GRN/SRN Attachment → ${path.basename(filePath)}`);
    }

    // ── Vendor Type / RPT FLag autopopulation (sheet scenarios 73-80) ────────
    //
    // Verified live 2026-09-08 on the NSEF Credit Note template: with no supplier
    // both fields are blank; choosing "HG Automation SUPP (FNSE-26-2993)" fills
    // Vendor Type="IT" and RPT FLag="N". They sit in a collapsed accordion and
    // their ids carry a random suffix — see nonPoLabelledField for the full trap
    // list. On the PO Invoice template the Supplier picker is DISABLED (the PO
    // supplies it), so both fields are already populated on arrival.

    /** Read the three supplier-derived flags. Never fills — they are disabled by
     *  design. Expands the accordions first, else every value reads as absent. */
    async readVendorRptFlags() {
        await this.expandNonPoSections();
        const read = async (label) => {
            // Case-insensitive: the app spelt the label "RPT FLag" until Dec 2026
            // and now spells it "RPT Flag" — an exact match read the field as
            // absent on every template (16/18 Dec runs).
            const loc = this.page.locator(`[id="${label}" i], [id^="${label}-" i]`);
            if (!await loc.count().then(n => n > 0).catch(() => false)) return null;
            for (let i = 0; i < 8; i++) {
                const v = (await loc.first().inputValue().catch(() => '')).trim();
                if (v) return v;
                await this.page.waitForTimeout(1000);
            }
            return '';
        };
        const flags = {
            vendorType: await read('Vendor Type'),
            rptFlag:    await read('RPT Flag'),
            msme:       await read('MSME vendor?'),
        };
        console.log(`[VENDORRPT] Vendor Type=${JSON.stringify(flags.vendorType)} `
            + `RPT FLag=${JSON.stringify(flags.rptFlag)} MSME=${JSON.stringify(flags.msme)}`);
        return flags;
    }

    /** Pick a supplier on a template whose Supplier picker is enabled (Credit Note,
     *  CXO Template). Returns the option text actually chosen so the test can
     *  report which supplier drove the autopopulation. */
    async selectNonPoSupplier(name) {
        const inp = this.page.locator(L.nonPoSupplierInput).first();
        await inp.waitFor({ state: 'visible', timeout: 120000 });
        if (await inp.isDisabled().catch(() => false)) {
            throw new Error(`[VENDORRPT] the Supplier picker is disabled on this template — `
                + 'it is driven by the PO, so do not try to choose one');
        }
        // Invoice extraction may already have picked a supplier (seen 2026-12-08:
        // "HG HF Test 001"). Clear it first, then pick the option that MATCHES
        // `name` — the first option can still be the pre-selected supplier.
        const before = (await inp.inputValue().catch(() => '')).trim();
        if (before) console.log(`[VENDORRPT] supplier pre-filled by extraction: "${before}"`);
        await inp.click();
        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.press('Backspace');
        await this.page.waitForTimeout(1000);
        await inp.pressSequentially(name, { delay: 50 });
        const opt = this.page.locator(L.muiAcOption, { hasText: name }).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 })
            .catch(() => { throw new Error(`[VENDORRPT] no supplier option matched "${name}"`); });
        const chosen = (await opt.innerText().catch(() => name)).replace(/\n/g, ' | ').trim();
        await opt.click();
        await this.page.waitForTimeout(8000); // the choice triggers the autopopulate fetch
        const now = (await inp.inputValue().catch(() => '')).trim();
        if (!now.includes(name)) {
            throw new Error(`[VENDORRPT] Supplier field reads "${now}" after choosing "${chosen}"`);
        }
        console.log(`[VENDORRPT] supplier -> "${now}"`);
        return now;
    }

    /** True when the Supplier picker is present but disabled (the PO-driven case). */
    async isNonPoSupplierLocked() {
        const inp = this.page.locator(L.nonPoSupplierInput).first();
        if (!await inp.count().then(n => n > 0).catch(() => false)) return false;
        return await inp.isDisabled().catch(() => false);
    }

    /** Mandatory-but-disabled fields, populated by the app from the CXO + supplier.
     *  Reported, not asserted — failing on an assumption about fill timing would
     *  mask the real behaviour. */
    async reportNonPoAutoFilled(labels) {
        const values = {};
        for (const label of labels) {
            const inp = this.page.locator(L.nonPoFieldById(label)).first();
            let value = '';
            for (let i = 0; i < 6; i++) {
                value = (await inp.inputValue().catch(() => '')).trim();
                if (value) break;
                await this.page.waitForTimeout(1000);
            }
            values[label] = value;
            console.log(value
                ? `[NONPO] auto-filled ${label} = "${value}"`
                : `[NONPO] WARNING: mandatory field "${label}" is disabled AND empty — submission may be blocked`);
        }
        return values;
    }

    /** WORKAROUND for a known app bug (reported by NSE QA 2026-08-19, dev fixing):
     *  clicking "Add Item" CLEARS the mandatory Currency field. The wipe blocks
     *  submission silently — no validation message, no API call; Submit throws
     *  "Cannot read properties of undefined (reading 'exchangeRate')" internally.
     *  Remove this call once the fix lands; it becomes a no-op either way. */
    async reapplyFieldsClearedByAddItem(data) {
        const inv = data.nonPoInvoice;
        for (const [label, value] of [
            ['Currency', inv.currency],
            ['Payment Spoc', inv.paymentSpoc],
            ['Payment Terms', inv.paymentTerms],
        ]) {
            const inp = this.page.locator(L.nonPoFieldById(label)).first();
            if (!await inp.count().then(n => n > 0).catch(() => false)) continue;
            if ((await inp.inputValue().catch(() => '')).trim()) continue;
            console.log(`[NONPO] KNOWN BUG: "${label}" was cleared by Add Item — re-applying`);
            if (await inp.isDisabled().catch(() => false)) {
                console.log(`[NONPO] WARNING: "${label}" is blank AND disabled after Add Item — cannot re-apply`);
                continue;
            }
            await this._selectAcById(label, value || null, { exact: !!value });
        }
    }

    // ── Line items (AG grid) ─────────────────────────────────────────────────

    /** Add one line item. */
    async addNonPoLineItem(data, { qty, price } = {}) {
        const C = L.nonPoGridColIds;
        await this.page.locator(L.nonPoAddItemBtn).first().click();
        await this.page.waitForTimeout(1500);

        await this._setGridProduct(data.intake.itemName, data.intake.itemNameOption);
        await this._setGridCell(C.quantity, qty ?? data.nonPoInvoice.fullQty);
        await this._setGridCell(C.price, price ?? data.nonPoInvoice.fullPrice);
        await this.page.waitForTimeout(2000);

        // Read the row back: an AG-grid edit that never committed leaves the cell
        // blank and would silently invoice zero.
        const readCell = async (colId) =>
            (await this.page.locator(`xpath=${L.nonPoGridCell(colId)}`).first()
                .innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        const row = {
            product: await readCell(C.product),
            uom: await readCell(C.uom),
            quantity: await readCell(C.quantity),
            price: await readCell(C.price),
            amount: await readCell(C.amount),
        };
        console.log(`[NONPO] line item row → ${JSON.stringify(row)}`);
        for (const [k, v] of Object.entries({ product: row.product, quantity: row.quantity, price: row.price })) {
            if (!v) throw new Error(`[NONPO] line item "${k}" did not commit — grid cell is empty. Row: ${JSON.stringify(row)}`);
        }

        await this.reapplyFieldsClearedByAddItem(data);
        return row;
    }

    /** Select the line-item Product from the item master.
     *  NSE forbids free-text products (§5.5), so the option MUST be clicked —
     *  typing + Enter leaves raw text, the row stays invalid, and Submit then fails
     *  client-side with no error and no API call. The editor is an ANT AutoComplete,
     *  so options are .ant-select-item-option in a body-level portal, not MUI. */
    async _setGridProduct(typed, wanted = null) {
        const cell = this.page.locator(`xpath=${L.nonPoGridCell(L.nonPoGridColIds.product)}`).first();
        await cell.scrollIntoViewIfNeeded().catch(() => {});
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.dblclick();

        const input = this.page.locator(L.nonPoProductEditorInput).first();
        await input.waitFor({ state: 'visible', timeout: 120000 });
        await input.fill(String(typed));

        const opts = this.page.locator(L.nonPoAntOption);
        await opts.first().waitFor({ state: 'visible', timeout: 25000 }).catch(() => {});
        const texts = (await opts.allInnerTexts()).map(t => t.trim()).filter(Boolean);
        if (!texts.length) {
            throw new Error(`[NONPO] Product search "${typed}" returned no options from the item master`);
        }
        let idx = 0;
        if (wanted) {
            const want = String(wanted).toLowerCase();
            const exact = texts.findIndex(t => t.toLowerCase() === want);
            idx = exact !== -1 ? exact : texts.findIndex(t => t.toLowerCase().includes(want));
            if (idx === -1) {
                throw new Error(`[NONPO] Product "${wanted}" not among options: ${JSON.stringify(texts.slice(0, 10))}`);
            }
        }
        await opts.nth(idx).click();
        await this.page.waitForTimeout(2500);
        console.log(`[NONPO] Product → "${texts[idx]}" (searched "${typed}", ${texts.length} options)`);

        // NOTE: UOM does NOT auto-populate here. §5.5's "UOM auto-populates and
        // locks" is documented for Intake; on this template the cell keeps its
        // "Enter UOM" placeholder even after a real master item is selected.
        await this._setGridUomIfEmpty();
        return texts[idx];
    }

    /** Fill the line-item UOM if it still shows its placeholder. The editor type is
     *  not fixed (Ant select or plain input), so handle both. */
    async _setGridUomIfEmpty(fallback = 'Nos') {
        const uomCell = this.page.locator(`xpath=${L.nonPoGridCell(L.nonPoGridColIds.uom)}`).first();
        const current = (await uomCell.innerText().catch(() => '')).trim();
        if (current && !/^enter uom$/i.test(current)) {
            console.log(`[NONPO] UOM already set → "${current}"`);
            return current;
        }
        await uomCell.dblclick();
        await this.page.waitForTimeout(1200);
        for (const opts of [this.page.locator(L.nonPoAntOption), this.page.locator(L.muiAcOption)]) {
            if (await opts.count() > 0 && await opts.first().isVisible().catch(() => false)) {
                const picked = (await opts.first().innerText()).trim();
                await opts.first().click();
                await this.page.waitForTimeout(1200);
                console.log(`[NONPO] UOM → "${picked}" (from option list)`);
                return picked;
            }
        }
        await waitForEditorFocus(this.page);
        await this.page.keyboard.type(String(fallback), { delay: 60 });
        await this.page.waitForTimeout(1000);
        const late = this.page.locator(L.nonPoAntOption);
        if (await late.count() > 0 && await late.first().isVisible().catch(() => false)) {
            const picked = (await late.first().innerText()).trim();
            await late.first().click();
            console.log(`[NONPO] UOM → "${picked}" (after typing "${fallback}")`);
        } else {
            await this.page.keyboard.press('Enter');
            console.log(`[NONPO] UOM typed → "${fallback}"`);
        }
        await this.page.waitForTimeout(1200);
        return (await uomCell.innerText().catch(() => '')).trim();
    }

    /** Type into one AG-grid cell. Cells commit on Enter; on macOS the clear
     *  shortcut must be ControlOrMeta+a (Control+a alone does not select). */
    async _setGridCell(colId, value) {
        const cell = this.page.locator(`xpath=${L.nonPoGridCell(colId)}`).first();
        await cell.scrollIntoViewIfNeeded().catch(() => {});
        await cell.waitFor({ state: 'visible', timeout: 120000 });
        await cell.dblclick();
        await this.page.waitForTimeout(600);
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('ControlOrMeta+a').catch(() => {});
        await this.page.keyboard.type(String(value), { delay: 60 });
        await this.page.waitForTimeout(1200);
        await this.page.keyboard.press('Enter');
        await this.page.waitForTimeout(600);
    }

    // ── Totals ───────────────────────────────────────────────────────────────

    /** Parse an Indian-formatted amount, including the abbreviated forms this UI
     *  uses: "2.00L" = 200000, "1.5Cr" = 15000000, "20K" = 20000. Takes the LAST
     *  number, since the label precedes the value. */
    _parseIndianAmount(text, label = 'amount') {
        const matches = [...String(text).matchAll(/([\d,]+(?:\.\d+)?)\s*(Cr|L|K)?\b/gi)];
        if (!matches.length) throw new Error(`[NONPO] no number in "${label}" text: "${text}"`);
        const [, num, unit] = matches[matches.length - 1];
        const mult = { cr: 1e7, l: 1e5, k: 1e3 }[(unit || '').toLowerCase()] ?? 1;
        return parseFloat(num.replace(/,/g, '')) * mult;
    }

    /** Read a value off the totals strip. The label and its amount are separate
     *  nodes at no fixed depth, so walk up from the label until an ancestor holds a
     *  number. */
    async readNonPoTotal(label = 'Grand Total') {
        const value = await this.page.evaluate((label) => {
            const leaf = [...document.querySelectorAll('*')]
                .find(e => !e.children.length && (e.innerText || '').trim() === label);
            if (!leaf) return { error: 'label not found' };
            let n = leaf;
            for (let i = 0; i < 5 && n; i++, n = n.parentElement) {
                const t = (n.innerText || '').replace(/\s+/g, ' ').trim();
                if (/[\d]/.test(t)) return { raw: t.slice(0, 120) };
            }
            return { error: 'no number near label', raw: (leaf.parentElement?.innerText || '').slice(0, 120) };
        }, label);
        if (value.error) {
            throw new Error(`[NONPO] could not read "${label}": ${value.error} (raw ${JSON.stringify(value.raw || '')})`);
        }
        const parsed = this._parseIndianAmount(value.raw, label);
        console.log(`[NONPO] ${label} = ${parsed}  (raw "${value.raw}")`);
        return parsed;
    }

    async assertNonPoGrandTotal(expected) {
        expect(await this.readNonPoTotal('Grand Total')).toBeCloseTo(Number(expected), 2);
    }

    // ── Advances (v3 /advances): create → review → Accounted → payment → Paid ──
    //
    // Walked by hand on UAT 2026-11-19 (Advance-FNSE-26-73 on CXO-FNSE-26-1092):
    //   • Create drawer: selecting the CXO fills nothing — every field is set here.
    //   • Over the CXO value, Submit opens the Workflow Summary with "Budget Amount
    //     is exceeded. Please Contact Budget User." and its Submit DISABLED.
    //   • Within it → "Advances Submitted successfully", status Pending-review.
    //     Review opens /advances/<id>/edit; its Submit → "Advances Updated
    //     successfully" and the advance is Accounted (no approvals, no ack).
    //   • "+ Payment" → "Converting to Payment" drawer → "PAYMENT Submitted
    //     successfully" → Paid.

    async openAdvanceCreateDrawer() {
        await this.page.goto(L.advanceListUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.locator(`xpath=${L.advanceCreateBtn}`).first().click({ timeout: 120000 });
        await this.page.locator(`xpath=${L.advanceDrawer}`).filter({ visible: true }).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(2000);
        console.log('[ADV] Create Advance drawer open');
    }

    /** Header of the Create Advance drawer. `amount` goes into the header Amount;
     *  the line item carries the same value (addAdvanceLineItem). */
    async fillAdvanceHeader(data, cxoCode, amount) {
        await this._selectFromAc(L.nonPoCxoLabel, cxoCode);
        // Company / Tax numbers derive from the supplier, so it goes first.
        await this._selectAcById('Supplier', data.sourcing.supplierSearch, { exact: false });
        await this.page.waitForTimeout(2000);
        await this.setAdvanceAmount(amount);
        await this._pickReactDate(this.page.locator(L.advanceRequestDate).first(), serverToday());
        await this._selectIfEmptyAndEnabled('Billing Address');
        await this.fillNonPoBudgetCombination(data, { natureLabel: 'Nature of Expense (Budget level)' });
        // BRF resolves from the combination on its own; pick only if it did not.
        await this._selectIfEmptyAndEnabled('BRF - Description');
        await this._selectIfEmptyAndEnabled('DeliveryAddress');
        await this._selectIfEmptyAndEnabled('Payment Spoc');
        await this._selectIfEmptyAndEnabled('Payment Terms');
        console.log(`[ADV] header filled for ${cxoCode}, amount ${amount}`);
    }

    /** Row 0 cell of the grid under `root`, scrolled into the DOM. The drawer
     *  grid is ~300px wide and AG-grid only renders columns in view, so a cell
     *  off to the right does not exist until the grid is scrolled sideways. */
    async _revealGridCell(colId, root = '') {
        const cell = this.page.locator(
            `xpath=${root}//div[@role='grid']//div[contains(@class,'ag-row')][@row-index='0']//div[@col-id='${colId}']`).first();
        const hScroll = this.page.locator(
            `xpath=${root}//div[@role='grid']//div[contains(@class,'ag-body-horizontal-scroll-viewport')]`).first();
        for (const left of [null, 0, 300, 600, 900, 1200, 5000]) {
            if (left !== null) await hScroll.evaluate((el, x) => { el.scrollLeft = x; }, left).catch(() => {});
            await this.page.waitForTimeout(400);
            if (await cell.count()) return cell;
        }
        throw new Error(`[ADV] grid column "${colId}" never rendered under ${root || 'page'}`);
    }

    /** Type into a (possibly off-screen) grid cell and check it committed. */
    async _setRevealedGridCell(colId, value, root = '') {
        const cell = await this._revealGridCell(colId, root);
        await cell.dblclick();
        await waitForEditorFocus(this.page);
        await this.page.keyboard.press('ControlOrMeta+a');
        await this.page.keyboard.type(String(value), { delay: 40 });
        await this.page.keyboard.press('Enter');
        await expect(cell, `grid cell ${colId} did not take ${value}`)
            .toHaveText(new RegExp(`^\\s*${String(value)}(\\.0+)?\\s*$`), { timeout: 120000 });
    }

    /** Line item on the advance: the intake item, qty, price. */
    async addAdvanceLineItem(data, { qty, price }) {
        const root = L.advanceDrawer;
        await this.page.locator(`xpath=${root}//button[contains(@class,"add-item-button")]`).first().click();
        await this.page.waitForTimeout(1500);
        await this._revealGridCell('line_items_product', root);
        await this._setGridProduct(data.intake.itemName, data.intake.itemNameOption);
        await this._setRevealedGridCell('line_items_quantity', qty, root);
        await this._setRevealedGridCell('line_items_product_price', price, root);
        console.log(`[ADV] line item ${data.intake.itemNameOption} × ${qty} @ ${price}`);
    }

    // ── PO advance (Create ▾ → Request Advance on the PO page) ────────────────

    getSavedPurchaseOrder() {
        return JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8')).savedPurchaseOrder;
    }

    /** PO page › Create ▾ › Request Advance → the advance drawer, pre-tied to the PO. */
    async clickPoRequestAdvance() {
        const createBtn = this.page.locator(`xpath=${L.poCreateBtn}`).first();
        await createBtn.waitFor({ state: 'visible', timeout: 120000 });
        await createBtn.click();
        await this.page.waitForTimeout(800);
        const opt = this.page.getByRole('menuitem', { name: /request advance/i }).first();
        await opt.waitFor({ state: 'visible', timeout: 120000 });
        await opt.click();
        await this.page.locator(`xpath=${L.advanceDrawer}`).filter({ visible: true }).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log(`[ADV] PO Create → Request Advance → drawer open (${this.page.url()})`);
    }

    /** Header of a PO advance: Amount, Request Date today, then the three pickers. */
    async fillPoAdvanceHeader(amount) {
        await this.setAdvanceAmount(amount);
        await this._pickReactDate(this.page.locator(L.advanceRequestDate).first(), serverToday());
        await this._selectIfEmptyAndEnabled('DeliveryAddress');
        await this._selectIfEmptyAndEnabled('Payment Spoc');
        await this._selectIfEmptyAndEnabled('Payment Terms');
        console.log(`[ADV] PO advance header: amount ${amount}, request date ${serverToday()}`);
    }

    /** Every rendered row-0 cell of the drawer grid as {colId: text}, scrolling the
     *  grid sideways because AG-grid only mounts the columns in view. */
    async _drawerGridRow0() {
        const root = L.advanceDrawer;
        const hScroll = this.page.locator(
            `xpath=${root}//div[@role='grid']//div[contains(@class,'ag-body-horizontal-scroll-viewport')]`)
            .filter({ visible: true }).first();
        const out = {};
        for (const left of [0, 300, 600, 900, 1200, 1500, 5000]) {
            await hScroll.evaluate((el, x) => { el.scrollLeft = x; }, left).catch(() => {});
            await this.page.waitForTimeout(400);
            const cells = await this.page.locator(
                `xpath=${root}//div[@role='grid']//div[contains(@class,'ag-row')][@row-index='0']//div[@col-id]`)
                .filter({ visible: true }).evaluateAll(els => els.map(e => [e.getAttribute('col-id'), (e.innerText || '').trim()]));
            for (const [k, v] of cells) out[k] = v;
        }
        return out;
    }

    /** Line price 2000 → `price`; the line Amount beside it must recompute to `expectedAmount`. */
    async setPoAdvanceLinePrice(price, expectedAmount) {
        console.log(`[ADV] line before: ${JSON.stringify(await this._drawerGridRow0())}`);
        await this._setRevealedGridCell('line_items_product_price', price, L.advanceDrawer);
        await this.page.waitForTimeout(1500);
        const row = await this._drawerGridRow0();
        console.log(`[ADV] line after price ${price}: ${JSON.stringify(row)}`);
        const key = Object.keys(row).find(k => /amount/i.test(k) && !/paid|price|tax/i.test(k));
        expect(key, `no line Amount column among ${Object.keys(row)}`).toBeTruthy();
        expect(Number(row[key].replace(/[^\d.]/g, '')), `line ${key} after price ${price}`).toBe(expectedAmount);
        console.log(`[ADV] line ${key} = ${row[key]}`);
    }

    /** Submit the drawer through the Workflow Summary. */
    async submitPoAdvance() {
        await this._clickVisibleSubmit();
        await this._confirmInvoiceWorkflowSummary('ADV');
        await expect(this.page.getByText('Advances Submitted successfully').first()).toBeVisible({ timeout: 120000 });
        console.log('[ADV] PO advance submitted');
    }

    /** All Modules › Advances, open the advance carrying `poCode`: the top row
     *  when it is ours, otherwise whichever row shows the PO code. Skips codes in
     *  `exclude` (an earlier advance on the same PO). Returns { id, code }. */
    async openAdvanceForPo(poCode, exclude = []) {
        // All Modules › Advances, as a user does; the URL is the fallback when the
        // panel's entry does not navigate.
        await this.openModulesPanel().catch(e => console.log(`[ADV] modules panel: ${e.message}`));
        const entries = this.page.locator('xpath=//*[normalize-space(text())="Advances"]');
        let onList = false;
        for (let i = 0; i < await entries.count() && !onList; i++) {
            await entries.nth(i).click({ timeout: 10000 }).catch(() => {});
            onList = await this.page.waitForURL(/\/advances(\?|$)/, { timeout: 10000 }).then(() => true, () => false);
        }
        if (!onList) {
            console.log('[ADV] Advances entry did not navigate — opening the listing URL');
            await this.page.goto(L.advanceListUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        }
        const rows = this.page.locator('xpath=//tbody/tr');
        await rows.first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(2000);
        const texts = await rows.evaluateAll(trs => trs.map(t => (t.innerText || '').replace(/\s+/g, ' ')));
        const idx = texts.findIndex(t => t.includes(poCode) && !exclude.some(c => t.includes(c)));
        console.log(`[ADV] listing row 1: "${texts[0]?.slice(0, 160)}" → our PO ${poCode} at row ${idx + 1}`);
        expect(idx, `no advance row for ${poCode} on the listing's first page`).toBeGreaterThanOrEqual(0);
        await rows.nth(idx).locator('xpath=./td[1]//a').first().click();
        await this.page.waitForURL(/\/advances\/\d+$/, { timeout: 120000 });
        await expect(this.page.getByText(poCode, { exact: true }).first()).toBeVisible({ timeout: 120000 });
        const id = this.page.url().match(/\/advances\/(\d+)/)[1];
        const code = (await this.page.getByText(/^Advance-[A-Z]+-\d+-\d+$/).first().innerText()).trim();
        console.log(`[ADV] opened ${code} (id ${id}) on ${poCode}`);
        return { id, code };
    }

    /** Advance view page › click the PO code → the PO page (same or new tab). */
    async openPoFromAdvance(poCode) {
        const link = this.page.getByText(poCode, { exact: true }).first();
        const popup = this.page.context().waitForEvent('page', { timeout: 8000 }).catch(() => null);
        await link.click();
        const newPage = await popup;
        if (newPage) {
            await newPage.waitForLoadState('domcontentloaded');
            await newPage.setViewportSize({ width: 1800, height: 900 });
            this.page = newPage;
        }
        await this.page.waitForURL(/\/purchase-orders\/\d+/, { timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log(`[ADV] ${poCode} opened from the advance → ${this.page.url()}`);
    }

    /** Header Amount and the line price move together. */
    async setAdvanceAmount(amount, { line = false } = {}) {
        await this.page.locator(L.advanceAmountInput).filter({ visible: true }).first().fill(String(amount));
        if (line) await this._setRevealedGridCell('line_items_product_price', amount, L.advanceDrawer);
    }

    async _clickVisibleSubmit() {
        await this.page.locator(`xpath=${L.visibleSubmitBtn}`).filter({ visible: true }).first().click();
    }

    _workflowSummaryDialog() {
        return this.page.locator('xpath=//*[@role="dialog"][.//*[normalize-space()="Workflow Summary"]]')
            .filter({ visible: true }).first();
    }

    /** Over the CXO value: the Workflow Summary must carry the budget message with
     *  its Submit disabled. Discards, leaving the drawer open for a correction. */
    async assertAdvanceBudgetExceeded() {
        await this._clickVisibleSubmit();
        const dialog = this._workflowSummaryDialog();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await expect(dialog.getByText(L.advanceBudgetExceeded).first()).toBeVisible({ timeout: 120000 });
        await expect(dialog.locator('xpath=.//button[normalize-space(.)="Submit"]')).toBeDisabled({ timeout: 120000 });
        console.log(`[ADV] blocked: "${L.advanceBudgetExceeded}" (Workflow Summary Submit disabled)`);
        await dialog.locator('xpath=.//button[normalize-space(.)="Discard"]').click();
        await dialog.waitFor({ state: 'hidden', timeout: 120000 });
    }

    /** Submit the drawer through the Workflow Summary and open the new advance.
     *  The create call returns nothing usable in the UI, so take the listing's
     *  newest row and prove it is ours by its CXO. Returns { id, code }. */
    async submitAdvanceAndOpen(cxoCode) {
        await this._clickVisibleSubmit();
        await this._confirmInvoiceWorkflowSummary('ADV');
        await expect(this.page.getByText('Advances Submitted successfully').first()).toBeVisible({ timeout: 120000 });

        // The listing re-renders after the toast; reading row 1 straight away
        // returned the PREVIOUS advance's code (run of 2026-11-19). Reload, then
        // take the code from the opened advance itself, not from the row.
        await this.page.goto(L.advanceListUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        const link = this.page.locator(`xpath=${L.advanceFirstRowLink}`).first();
        await link.waitFor({ state: 'visible', timeout: 120000 });
        await link.click();
        await this.page.waitForURL(/\/advances\/\d+$/, { timeout: 120000 });
        await expect(this.page.getByText(cxoCode, { exact: true }).first()).toBeVisible({ timeout: 120000 });
        const id = this.page.url().match(/\/advances\/(\d+)/)[1];
        const code = (await this.page.getByText(/^Advance-[A-Z]+-\d+-\d+$/).first().innerText()).trim();
        console.log(`[ADV] created ${code} (id ${id}) on ${cxoCode}`);
        return { id, code };
    }

    /** PO › Create › Request Advance for `amount` (PO line qty `qty`, so the line
     *  price is amount/qty) and submit it. Returns nothing; find it afterwards
     *  with openAdvanceForPo. */
    async requestPoAdvance(amount, qty = 100) {
        await this.clickPoRequestAdvance();
        await this.fillPoAdvanceHeader(amount);
        await this.setPoAdvanceLinePrice(amount / qty, amount);
        await this.submitPoAdvance();
    }

    /** Same request, but the server must refuse it. The drawer only resets on a
     *  refusal (no message on screen, seen 2026-12-10), so the proof is the
     *  create call's own answer: 4xx / success:0. Returns the server's reason. */
    async requestPoAdvanceExpectingRefusal(amount, qty = 100) {
        await this.clickPoRequestAdvance();
        await this.fillPoAdvanceHeader(amount);
        await this.setPoAdvanceLinePrice(amount / qty, amount);
        const created = this.page.waitForResponse(
            r => /\/advances\/v2/.test(r.url()) && r.request().method() === 'POST', { timeout: 120000 });
        await this._clickVisibleSubmit();
        await this._workflowSummaryDialog().waitFor({ state: 'visible', timeout: 120000 });
        await this._workflowSummaryDialog().locator('xpath=.//button[normalize-space(.)="Submit"]').click();
        const resp = await created;
        const body = await resp.text().catch(() => '');
        let json = null;
        try { json = JSON.parse(body); } catch { /* non-JSON */ }
        console.log(`[ADV] over-ceiling request → ${resp.status()} ${body.slice(0, 300)}`);
        expect(!resp.ok() || json?.success === 0 || json?.success === false,
            `advance of ${amount} over the PO value was accepted: ${resp.status()} ${body.slice(0, 300)}`).toBe(true);
        await this.page.keyboard.press('Escape').catch(() => {});
        return json?.reason ?? body;
    }

    /** Advance view › Cancel. Only offered while Accounted (user, 2026-12-10). */
    async cancelAdvance(reason = 'Cancelled by automation') {
        await this.page.locator('xpath=//button[normalize-space(.)="Cancel"]').first().click({ timeout: 120000 });
        await this._confirmCancelDialog(reason);
        console.log('[ADV] advance cancelled');
    }

    /** Cancel with an empty "Cancellation Notes": Confirm must not go through —
     *  the dialog stays open. Closes it with the X afterwards. */
    async assertAdvanceCancelNeedsReason() {
        await this.page.locator('xpath=//button[normalize-space(.)="Cancel"]').first().click({ timeout: 120000 });
        const dialog = this.page.locator('[role="dialog"]').filter({ hasText: 'Cancellation Notes' }).last();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        await dialog.locator('xpath=.//button[normalize-space(.)="Confirm"]').click();
        await this.page.waitForTimeout(5000);
        await expect(dialog, 'Confirm with no reason should leave the dialog open').toBeVisible();
        await dialog.locator('button[aria-label="close"]').click();
        await dialog.waitFor({ state: 'hidden', timeout: 120000 });
        console.log('[ADV] cancel without a reason was refused');
    }

    /** The advance view offers no Cancel (Paid / utilised advances). */
    async assertAdvanceHasNoCancel(id) {
        await this.page.goto(`${L.advanceListUrl}/${id}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.locator('xpath=//button[normalize-space(.)="Overview"]').first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(3000);
        await expect(this.page.locator('xpath=//button[normalize-space(.)="Cancel"]')).toHaveCount(0);
    }

    async assertAdvanceStatus(id, status) {
        await expect(async () => {
            await this.page.goto(`${L.advanceListUrl}/${id}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await expect(this.page.locator(`xpath=${L.advanceStatus(status)}`).first()).toBeVisible({ timeout: 120000 });
        }).toPass({ timeout: 120000 });
        console.log(`[ADV] advance ${id} is ${status}`);
    }

    /** Review → edit form → Submit. Moves Pending-review → Accounted. */
    async reviewAdvance() {
        await this.page.locator(`xpath=${L.invoiceReviewBtn}`).first().click({ timeout: 120000 });
        await this.page.waitForURL(/\/advances\/\d+\/edit/, { timeout: 120000 });
        // The form renders empty and fills in later; submitting before that flags
        // every field as mandatory (2026-12-30).
        for (const name of ['Company', 'Supplier', 'Payment Spoc']) {
            await expect(this.page.getByRole('textbox', { name: `* ${name}`, exact: true }).first(),
                `the advance's ${name} never loaded on the Review form`).toHaveValue(/\S/, { timeout: 120000 });
        }
        await this.page.waitForTimeout(2000);
        await this._clickVisibleSubmit();
        // No Workflow Summary on this build; confirm it if one appears.
        if (await this._workflowSummaryDialog().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await this._confirmInvoiceWorkflowSummary('ADV');
        }
        await expect(this.page.getByText('Advances Updated successfully').first()).toBeVisible({ timeout: 120000 });
        console.log('[ADV] review submitted');
    }

    /** "+ Payment" → Converting to Payment. Paid amount goes in the header AND on
     *  the advance's line (col line_items_paid_amount). */
    async payAdvance(amount) {
        await this.page.locator(`xpath=${L.advancePaymentBtn}`).first().click({ timeout: 120000 });
        const drawer = this.page.locator(`xpath=${L.advanceDrawer}`).filter({ visible: true }).first();
        await drawer.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(2000);
        await this.page.locator(L.advancePaidAmountInput).filter({ visible: true }).first().fill(String(amount));
        await this.page.locator(L.advanceUtrInput).filter({ visible: true }).first().fill(`UTR${Date.now()}`);
        await this._pickReactDate(this.page.locator(L.advancePaymentDate).first(), serverToday());
        await this._setRevealedGridCell('line_items_paid_amount', amount, L.advanceDrawer);
        await drawer.locator(`xpath=.${L.visibleSubmitBtn}`).filter({ visible: true }).first().click();
        await expect(this.page.getByText('PAYMENT Submitted successfully').first()).toBeVisible({ timeout: 120000 });
        console.log(`[ADV] payment of ${amount} submitted`);
    }

    /** Invoice › General Details › Advance: tick `code` in the Select Advances
     *  dialog and Save. Only works once a line item exists — before that, Save is
     *  refused with "Advances used amount can not exceed Invoice Amount". */
    /** Invoice › General Details › Advance: open "Select Advances" and return the
     *  dialog's text WITHOUT ticking anything (or '' when the field is not there). */
    async readInvoiceAdvanceChoices() {
        const field = this.page.locator(`xpath=${L.invoiceAdvanceField}`).first();
        if (!await field.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            console.log('[ADV] invoice has no Advance field');
            return '';
        }
        await field.scrollIntoViewIfNeeded();
        await field.click({ force: true });
        const dialog = this.page.locator(`xpath=${L.invoiceAdvanceDialog}`).first();
        if (!await dialog.waitFor({ state: 'visible', timeout: 30000 }).then(() => true, () => false)) return '';
        await this.page.waitForTimeout(3000);
        const text = (await dialog.innerText()).replace(/\s*\n\s*/g, ' | ');
        await this.page.keyboard.press('Escape');
        console.log(`[ADV] Select Advances offers → ${text}`);
        return text;
    }

    /** Create Advance drawer: set the Currency picker (e.g. "USD"). */
    async setAdvanceCurrency(currency) {
        await this._selectAcById('Currency', currency, { exact: false });
    }

    async selectInvoiceAdvance(code) {
        const field = this.page.locator(`xpath=${L.invoiceAdvanceField}`).first();
        await field.scrollIntoViewIfNeeded();
        await field.click({ force: true }); // the visible box is the form control, not the input
        const dialog = this.page.locator(`xpath=${L.invoiceAdvanceDialog}`).first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        const box = dialog.locator(`xpath=${L.invoiceAdvanceCheckbox(code)}`).first();
        await box.waitFor({ state: 'attached', timeout: 120000 });
        if (!(await box.isChecked())) await box.click();
        await this.page.waitForTimeout(1000);
        console.log(`[ADV] Select Advances → ${(await dialog.innerText()).replace(/\s*\n\s*/g, ' | ')}`);
        await dialog.locator('xpath=.//button[normalize-space()="Save"]').click();
        await dialog.waitFor({ state: 'hidden', timeout: 120000 });
        const shown = await this.page.locator(L.invoiceAdvanceInput).first().inputValue();
        expect(shown, 'Advance field did not take the selection').toMatch(/1 advance selected/);
        console.log(`[ADV] invoice Advance → "${shown}"`);
    }

    /** Submit a CXO invoice with NO advance selected while one is available: the
     *  app stops with a popup saying an advance is available for selection.
     *  Click "Make Changes" and prove we are back on the unsaved create form. */
    async submitInvoiceExpectingAdvancePrompt() {
        const submit = this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first();
        await submit.scrollIntoViewIfNeeded().catch(() => {});
        await submit.click();
        console.log('[ADV] Clicked Submit with no advance selected');

        const makeChanges = this.page.getByRole('button', { name: /make changes/i }).filter({ visible: true }).first();
        await makeChanges.waitFor({ state: 'visible', timeout: 120000 });
        const dialog = this.page.locator('[role="dialog"], .MuiDialog-root, [role="alertdialog"]')
            .filter({ has: makeChanges }).last();
        const text = (await dialog.innerText().catch(() => '')).replace(/\s*\n\s*/g, ' | ');
        console.log(`[ADV] advance popup → ${text}`);
        expect(text, 'popup should say an advance is available').toMatch(/advance/i);

        await makeChanges.click();
        await makeChanges.waitFor({ state: 'hidden', timeout: 120000 });
        await this.page.waitForTimeout(1500);
        expect(this.page.url(), 'Make Changes should keep us on the create form')
            .not.toMatch(/\/invoices\/\d+(?:$|\/(?!edit))/);
        console.log('[ADV] Make Changes → back on the invoice form');
    }

    // ── Tax split on the invoice detail page (scenario 113, SEZ) ─────────────
    //
    // Below the line items sits a summary AG grid (probed 2026-09-25 on /invoices/1225):
    // rows "Sub Total", "Tax total", "Total", "Deductible Tax", col-ids
    // information / po/grn / invoice / variance / tolerance. The "Tax total" cell
    // carries a MUI chevron svg (path "M16.59 8.59…") that expands the breakdown.
    // On a zero-tax invoice the click adds nothing, and no taxed invoice existed in
    // UAT to probe, so the reader collects BOTH the grid rows and any stray GST
    // text that appears after the click, and logs all of it.

    /** Read every row of the summary grid as { info, cells{col-id: text} }. The
     *  grid can split a row across pinned/centre containers, so merge by row-index
     *  within the grid that owns the "Tax total" cell. */
    async _readInvoiceSummaryRows() {
        return await this.page.evaluate(() => {
            const cell = [...document.querySelectorAll('.ag-cell[col-id="information"]')]
                .find(c => /^Tax total/i.test((c.innerText || '').trim()));
            if (!cell) return null;
            const root = cell.closest('.ag-root-wrapper') || cell.closest('.ag-root') || document;
            const byIdx = new Map();
            for (const r of root.querySelectorAll('.ag-row')) {
                const idx = r.getAttribute('row-index');
                const cells = byIdx.get(idx) || {};
                r.querySelectorAll('.ag-cell').forEach(c => {
                    cells[c.getAttribute('col-id')] = (c.innerText || '').replace(/\s+/g, ' ').trim();
                });
                byIdx.set(idx, cells);
            }
            return [...byIdx.entries()]
                .sort((a, b) => Number(a[0]) - Number(b[0]))
                .map(([idx, cells]) => ({ idx, info: cells.information || '', cells }))
                .filter(r => Object.keys(r.cells).length);
        });
    }

    /** Scroll to the summary grid and click the "Tax total" down arrow. Does NOT
     *  touch Review — scenario 113 reads the split while the invoice sits in
     *  Pending Review. Returns { rows, gstLines }. */
    async expandInvoiceTaxTotal(tag = 'S113') {
        const taxCell = this.page.locator('.ag-cell[col-id="information"]', { hasText: /^Tax total/ }).first();
        await taxCell.waitFor({ state: 'attached', timeout: 120000 });
        await taxCell.scrollIntoViewIfNeeded().catch(() => {});
        await this.page.waitForTimeout(1500);
        const before = await this._readInvoiceSummaryRows();
        console.log(`[${tag}] summary rows BEFORE expand → ${JSON.stringify(before)}`);

        const arrow = taxCell.locator('svg').first();
        if (await arrow.count().catch(() => 0)) await arrow.click();
        else await taxCell.click();
        console.log(`[${tag}] clicked the Tax total down arrow`);

        const gstText = async () => await this.page.evaluate(() => {
            const out = new Set();
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length > 3) continue;
                const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
                if (t && t.length < 120 && /\b(C|S|I|UT)GST\b/i.test(t)) out.add(t);
            }
            return [...out];
        });
        let rows = before, gstLines = [];
        for (let waited = 0; waited < 10000; waited += 1000) {
            await this.page.waitForTimeout(1000);
            rows = await this._readInvoiceSummaryRows();
            gstLines = await gstText();
            if ((rows?.length || 0) > (before?.length || 0) || gstLines.length) break;
        }
        console.log(`[${tag}] summary rows AFTER expand → ${JSON.stringify(rows)}`);
        console.log(`[${tag}] GST text on page → ${JSON.stringify(gstLines)}`);
        return { rows: rows || [], gstLines };
    }

    /** Assert which GST components carry the tax.
     *  @param mode 'CGST_SGST' (non-SEZ, intra-state) or 'IGST' (SEZ)
     *  @param taxable line value before tax; rate the line tax % (28).
     *  A component counts as "applied" only with a non-zero amount — a breakdown
     *  that lists all three with the unused ones at ₹0.00 must not fail the check. */
    async assertInvoiceTaxSplit(mode, { taxable, rate = 28, tag = 'S113' } = {}) {
        const { rows, gstLines } = await this.expandInvoiceTaxTotal(tag);
        const amountOf = (text) => { try { return this._parseIndianAmount(text); } catch { return null; } };

        const components = {};
        for (const name of ['CGST', 'SGST', 'IGST', 'UTGST']) {
            const re = new RegExp(`\\b${name}\\b`, 'i');
            const row = rows.find(r => re.test(r.info));
            let amount = null, source = null;
            if (row) {
                amount = amountOf(row.cells.invoice ?? '');
                source = `row ${JSON.stringify(row.cells)}`;
            } else {
                const line = gstLines.find(l => re.test(l));
                if (line) {
                    // Strip the "(14%)" rate so it is not read as the amount.
                    amount = amountOf(line.replace(/\(?\s*\d+(?:\.\d+)?\s*%\s*\)?/g, ''));
                    source = `text "${line}"`;
                }
            }
            components[name] = { amount, source };
        }
        const taxTotalRow = rows.find(r => /^Tax total/i.test(r.info));
        const taxTotal = taxTotalRow ? amountOf(taxTotalRow.cells.invoice ?? '') : null;
        console.log(`[${tag}] GST components → ${JSON.stringify(components)}; Tax total (invoice) = ${taxTotal}`);

        const applied = n => (components[n].amount ?? 0) > 0.001;
        const dump = `rows=${JSON.stringify(rows)} gstText=${JSON.stringify(gstLines)}`;
        const expectedTotal = taxable != null ? taxable * rate / 100 : null;

        if (expectedTotal != null && taxTotal != null) {
            expect(taxTotal, `Tax total should be ${rate}% of ${taxable}. ${dump}`).toBeCloseTo(expectedTotal, 0);
        }
        if (mode === 'CGST_SGST') {
            expect(applied('CGST') && applied('SGST'),
                `non-SEZ address: expected tax split into CGST + SGST. ${dump}`).toBeTruthy();
            expect(applied('IGST'), `non-SEZ address: IGST must not be charged. ${dump}`).toBeFalsy();
            if (expectedTotal != null) {
                expect(components.CGST.amount).toBeCloseTo(expectedTotal / 2, 0);
                expect(components.SGST.amount).toBeCloseTo(expectedTotal / 2, 0);
            }
        } else if (mode === 'IGST') {
            expect(applied('IGST'), `SEZ address: expected tax charged as IGST. ${dump}`).toBeTruthy();
            expect(applied('CGST') || applied('SGST'),
                `SEZ address: CGST/SGST must not be charged. ${dump}`).toBeFalsy();
            if (expectedTotal != null) expect(components.IGST.amount).toBeCloseTo(expectedTotal, 0);
        } else {
            throw new Error(`[${tag}] unknown tax mode "${mode}"`);
        }
        console.log(`[${tag}] tax split verified as ${mode}`);
        return { components, taxTotal };
    }

    // ── Submit / assertions ──────────────────────────────────────────────────

    /** Submit a Non-PO invoice that is EXPECTED to be refused.
     *
     *  submitInvoice() is built for the happy path: it walks the Validations popup,
     *  then the Workflow Summary popup, then waits for navigation. A refused invoice
     *  reaches none of those, so that helper hangs on a dialog that never appears.
     *
     *  Per NSE QA a budget breach is reported in the WORKFLOW SUMMARY POPUP, only
     *  after Proceed — and there can be more than one Proceed in the chain. So click
     *  through each, re-reading the dialog after every click, stopping as soon as a
     *  budget message appears. Never requires navigation.
     *  @returns {Promise<{url: string, messages: string[], dialogText: string}>} */
    async submitNonPoInvoiceExpectingRejection({ settleMs = 8000 } = {}) {
        await this.page.locator(`xpath=${L.invoiceSubmitBtn}`).first().click({ timeout: 120000 });
        console.log('[NONPO] clicked Submit (expecting rejection)');

        const dialog = this.page.locator(`xpath=${L.muiDialog}`).last();
        const readDialog = async () =>
            (await dialog.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

        let dialogText = '';
        for (let step = 1; step <= 3; step++) {
            const current = await readDialog();
            if (current) {
                dialogText = current;
                console.log(`[NONPO] dialog (step ${step}) → "${current.slice(0, 220)}"`);
                if (/budget/i.test(current)) break;
            }
            const proceed = this.page.locator(`xpath=${L.invoiceValidationProceedBtn}`).first();
            const dialogSubmit = this.page.locator(`xpath=${L.invoiceWorkflowSummarySubmitBtn}`).first();
            let clicked = false;
            if (await proceed.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
                await proceed.click().catch(() => {});
                console.log(`[NONPO] clicked Proceed (step ${step})`);
                clicked = true;
            } else if (await dialogSubmit.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                await dialogSubmit.click().catch(() => {});
                console.log(`[NONPO] clicked the dialog Submit (step ${step})`);
                clicked = true;
            }
            if (!clicked) {
                console.log(`[NONPO] nothing left to click (step ${step})`);
                break;
            }
            await this.page.waitForTimeout(6000);
        }
        dialogText = (await readDialog()) || dialogText;
        await this.page.waitForTimeout(settleMs);

        const messages = await this.page.evaluate(() => {
            const out = new Set();
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.innerText || '').trim();
                if (t && t.length < 160 &&
                    /error|exceed|insufficient|not available|budget|mandat|requir|invalid|fail/i.test(t)) {
                    out.add(t);
                }
            }
            return [...out];
        });
        const url = this.page.url();
        console.log(`[NONPO] after Submit → ${url}`);
        console.log(`[NONPO] on-screen messages → ${JSON.stringify(messages.slice(0, 12))}`);
        return { url, messages, dialogText };
    }

    /** Budget ceiling breach (§2.4). The breach is reported inside the Workflow
     *  Summary popup, so search that text as well as the page. On a miss, fail WITH
     *  both, so one run pins the real wording. */
    async assertBudgetExceeded(observed = null) {
        const messages = observed?.messages ?? await this.page.evaluate(() => {
            const out = new Set();
            for (const el of document.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.innerText || '').trim();
                if (t && t.length < 160) out.add(t);
            }
            return [...out];
        });
        const haystack = [observed?.dialogText || '', ...messages];
        const hit = haystack.find(m =>
            /budget/i.test(m) && /exceed|insufficient|not available|no available|limit|over/i.test(m));
        if (!hit) {
            throw new Error(
                '[NONPO] no budget-exceeded message found.\n  Workflow Summary popup: ' +
                JSON.stringify((observed?.dialogText || '(not captured)').slice(0, 300)) +
                '\n  Page messages: ' + JSON.stringify(messages.slice(0, 25)));
        }
        console.log(`[NONPO] budget ceiling enforced → "${hit}"`);
        return hit;
    }

    /** After an empty Submit the app renders "<Field> is Mandatory" helper texts and
     *  an "Atleast one row is required" toast for the grid. */
    async assertNonPoMandatoryErrorsShown() {
        const helpers = this.page.locator(`xpath=${L.nonPoMandatoryHelperText}`);
        await expect(helpers.first()).toBeVisible({ timeout: 120000 });
        const texts = (await helpers.allInnerTexts()).map(t => t.trim()).filter(Boolean);
        console.log(`[NONPO] mandatory errors: ${JSON.stringify(texts.slice(0, 12))}`);
        // Invoice extraction fills Supplier (from the document's GST — HG HF Test 001),
        // Subject, Invoice Number, Invoice Date and Currency on upload (2026-12-08),
        // so only the fields it cannot fill still raise "is Mandatory".
        for (const field of ['Company', 'Delivery Address', 'Billing Address']) {
            expect(texts.join(' | ')).toContain(`${field} is Mandatory`);
        }
        return texts;
    }

    // ── CXO linkage verification ─────────────────────────────────────────────

    /** Open a CXO overview by code. */
    async openCxoByCode(code) {
        const current = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        const saved = current.savedCxo || {};
        if (saved.code === code && saved.url) {
            await this.page.goto(saved.url);
        } else {
            await this.page.goto(`${current.loginUrl}/cxos`);
            await this.page.waitForLoadState('domcontentloaded').catch(() => {});
            await this.page.locator(`xpath=//*[normalize-space(text())="${code}"]`).first()
                .click({ timeout: 120000 });
        }
        await this.page.waitForURL(/\/cxos\/[^\/]+\/overview/, { timeout: 60000 }).catch(() => {});
        await this.page.waitForLoadState('networkidle').catch(() => {});
        await this.page.waitForTimeout(3000);
        console.log(`[NONPO] CXO overview → ${this.page.url()}`);
    }

    /** Open the CXO's Transactions tab. */
    async openCxoTransactionsTab() {
        // normalize-space(text()) reads only the FIRST text node — the tab renders an
        // icon before its label, so that node is whitespace and never matches.
        const tabs = this.page.locator(`xpath=//*[normalize-space(.)="Transactions"]`);
        let n = 0;
        for (let waited = 0; waited < 30000; waited += 1000) {
            n = await tabs.count();
            if (n > 0) {
                let anyVisible = false;
                for (let i = 0; i < n && !anyVisible; i++) {
                    anyVisible = await tabs.nth(i).isVisible().catch(() => false);
                }
                if (anyVisible) break;
            }
            await this.page.waitForTimeout(1000);
        }
        for (let i = 0; i < n; i++) {
            const t = tabs.nth(i);
            if (!await t.isVisible().catch(() => false)) continue;
            await t.click({ timeout: 15000 }).catch(() => {});
            await this.page.waitForTimeout(4000);
            console.log(`[NONPO] opened CXO Transactions tab (match ${i + 1}/${n})`);
            return;
        }
        throw new Error(`[NONPO] no visible "Transactions" tab among ${n} matches`);
    }

    /** Verify the CXO records the downstream invoice.
     *  NOTE: the CXO overview does NOT expose a consumed/available figure — only
     *  "CXO Total Value" (verified live). So consumption is verified structurally
     *  here, and behaviourally by the Budget Exceeded tests. */
    async assertCxoListsInvoice(invoiceCode) {
        await this.openCxoTransactionsTab();
        const row = this.page.locator(`xpath=//*[contains(normalize-space(.),"${invoiceCode}")]`).first();
        await expect(row, `CXO Transactions tab should list invoice ${invoiceCode}`)
            .toBeVisible({ timeout: 120000 });
        console.log(`[NONPO] CXO Transactions tab lists ${invoiceCode}`);
    }

    getSavedInvoiceCode() {
        const fresh = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        return fresh.savedInvoice?.code;
    }

    /** List the actions available on the current invoice — reports precisely what
     *  exists when an expected control is missing. */
    async _listInvoiceActions() {
        return await this.page.evaluate(() => {
            const btns = [...document.querySelectorAll('button,[role="menuitem"],a')]
                .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
                .map(e => (e.innerText || '').trim())
                .filter(t => t && t.length < 40);
            return [...new Set(btns)];
        });
    }

    /** Reject the invoice. PROVISIONAL: there is no header "Reject" on a Non-PO
     *  invoice (actions are ["Settle Advances", "More", ...]), so it falls back to
     *  the More menu; the real steps are still to be confirmed by NSE QA. */
    async rejectInvoice(reason = 'Rejected by automation') {
        let btn = this.page.locator(`xpath=//button[normalize-space(.)="Reject"]`).first();
        if (!await btn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            const more = this.page.locator(`xpath=//button[contains(normalize-space(.),"More")]`).first();
            if (!await more.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
                throw new Error('[NONPO] neither "Reject" nor "More" on the invoice. Available actions: ' +
                    JSON.stringify(await this._listInvoiceActions()));
            }
            await more.click();
            await this.page.waitForTimeout(1500);
            btn = this.page.locator(`xpath=//*[@role="menuitem"][normalize-space(.)="Reject"]`).first();
            if (!await btn.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
                throw new Error('[NONPO] no "Reject" under More. Menu shows: ' +
                    JSON.stringify(await this._listInvoiceActions()));
            }
        }
        await btn.click();
        const box = this.page.locator('textarea').last();
        await box.fill(reason);
        await this.page.locator(`xpath=//div[@role="dialog"]//button[normalize-space(.)="Reject"]`)
            .first().click({ timeout: 120000 });
        await this.page.waitForTimeout(3000);
        console.log('[NONPO] invoice rejected');
    }

    /** Cancel the invoice (More → Cancel + mandatory reason). PROVISIONAL. */
    /**
     * Recall an invoice that is still Pending Approval, so it can be cancelled.
     *
     * WHY THIS IS NEEDED: a Pending-Approval invoice has NO Cancel action at all.
     * Its actions are `Settle Advances · More · Overview · Transactions ·
     * Match Line Item`, and More holds `Reassign Workflow Approver ·
     * Reassign User · Recall · Download Document · Regenerate Document`.
     * Cancel only appears once the invoice is Rejected or Accounted.
     *
     * Recall is the cheap route there: its dialog states outright
     * "Transaction will be kept in Rejected Status", and after confirming, the
     * status reads Rejected and a top-level Cancel button appears.
     * Verified live 2026-09-03 on Invoice-FNSE-26-363.
     *
     * NOTE the dialog's own buttons are `Cancel` / `Recall` — "Cancel" there
     * DISMISSES the dialog, so it must not be confused with the invoice's
     * Cancel action.
     */
    async recallInvoice(reason = 'Recalled by automation') {
        const more = this.page.locator(`xpath=//button[normalize-space()="More"]`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(1500);

        const item = this.page.locator(`xpath=//li[@role="menuitem"][normalize-space()="Recall"]`).first();
        if (!(await item.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false))) {
            console.log('[INV] no Recall action — invoice is probably not Pending Approval.');
            await this.page.keyboard.press('Escape').catch(() => {});
            return false;
        }
        await item.click();
        await this.page.waitForTimeout(3000);

        const dialog = this.page.locator('[class*="MuiDialog-root"]').first();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        const notes = dialog.locator('textarea').first();
        if (await notes.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) await notes.fill(reason);

        // Match the dialog's confirm button EXACTLY — a loose /Recall/ match also
        // hits the heading text, and /Cancel/ would dismiss the dialog instead.
        await dialog.locator('button').filter({ hasText: /^(Recall|Confirm)$/ }).first().click();
        await this.page.waitForTimeout(8000);
        await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await this.page.waitForTimeout(6000);
        console.log(`[INV] recalled (now expected Rejected) — reason "${reason}"`);
        return true;
    }

    /**
     * Cancel a Purchase Order — sheet scenario 146.
     *
     * Modelled on cancelInvoice: this app puts Cancel in the header toolbar for
     * some states and under "More" for others, so both are tried before giving up.
     * Which one a REJECTED PO uses was not observable up front — no rejected PO
     * existed in the tenant to probe, and the PRC/PO states that do exist
     * (In Progress, Completed) offer no Cancel at all — so the failure path lists
     * every action the page actually offers rather than just reporting "not found".
     *
     * The dialog closing is the only proof the cancel was accepted; a validation
     * refusal leaves it open, which _confirmCancelDialog surfaces as a timeout.
     */
    /** Cancel a PO. Thin wrapper — the polling lives in _cancelViaHeaderOrMore,
     *  which the PRC cancel (scenario 147) reuses unchanged. */
    async cancelPurchaseOrder(reason = 'Cancelled by automation', tag = 'PO') {
        return await this._cancelViaHeaderOrMore(reason, tag, 'purchase order');
    }

    /** Cancel a PRC from its Requisition Conversion View — sheet scenario 147.
     *  Same toolbar shape and the same repaint lag as the PO, so it shares the
     *  polling rather than re-learning it. */
    async cancelPrc(reason = 'Cancelled by automation', tag = 'PRC') {
        return await this._cancelViaHeaderOrMore(reason, tag, 'PRC');
    }

    async _cancelViaHeaderOrMore(reason, tag, what) {
        // POLL WITH RELOADS. The first live run failed here with "no Cancel action"
        // while the diagnostic dump — taken ~20s later on the SAME page — listed a
        // "Cancel" button. Probing the rejected PO afterwards confirmed the button
        // is visible, enabled, and matched by this exact xpath (1 match). So it was
        // never a locator problem: the toolbar had simply not repainted into the
        // Rejected state yet, and an 8s window closed before it did.
        //
        // rejectCappDoc learned the same lesson ("Re-wait EVERY pass: each reload
        // drops the toolbar back to blank"), so this mirrors it.
        const header = () => this.page.locator(`xpath=//button[normalize-space(.)="Cancel"]`).first();
        const more = () => this.page.locator(`xpath=//button[contains(normalize-space(.),"More")]`).first();

        for (let attempt = 1; attempt <= 6; attempt++) {
            if (await header().waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
                await header().click();
                await this._confirmCancelDialog(reason);
                console.log(`[${tag}] ${what} cancelled (header button, attempt ${attempt})`);
                return;
            }
            if (await more().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                await more().click();
                await this.page.waitForTimeout(1800);
                const item = this.page
                    .locator(`xpath=//*[@role="menuitem"][normalize-space(.)="Cancel"]`).first();
                if (await item.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
                    await item.click();
                    await this._confirmCancelDialog(reason);
                    console.log(`[${tag}] ${what} cancelled (More menu, attempt ${attempt})`);
                    return;
                }
                // Close the menu again so the next pass sees a clean toolbar.
                await this.page.keyboard.press('Escape').catch(() => {});
                await this.page.waitForTimeout(800);
            }
            console.log(`[${tag}] no Cancel yet (attempt ${attempt}/6) — reloading and re-waiting`);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(6000);
        }

        const actions = await this.page.evaluate(() => ({
            buttons: [...document.querySelectorAll('button')]
                .map(b => (b.innerText || '').replace(/\s+/g, ' ').trim()
                    || `[title]${b.getAttribute('title') || ''}`).filter(Boolean).slice(0, 25),
            menuitems: [...document.querySelectorAll('[role="menuitem"]')]
                .map(i => (i.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean),
        }));
        throw new Error(`[${tag}] no Cancel action on the ${what} after 6 passes — neither in the `
            + `header nor under More. The page offers: ${JSON.stringify(actions)} (url: ${this.page.url()})`);
    }

    /** Confirm the PO reached Cancelled. Polls: the status chip repaints after the
     *  cancel POST settles, and a single read raced it. */
    async assertPoCancelled(tag = 'PO') {
        return await this.assertDocCancelled(tag, 'purchase order');
    }

    async assertDocCancelled(tag = 'DOC', what = 'document') {
        for (let i = 0; i < 10; i++) {
            const txt = (await this.page.locator('body').innerText().catch(() => '') || '')
                .replace(/\s+/g, ' ');
            if (/\bCancelled\b/.test(txt)) {
                console.log(`[${tag}] ${what} status is Cancelled`);
                return true;
            }
            await this.page.waitForTimeout(2500);
            await this.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await this.page.waitForTimeout(3000);
        }
        const chips = await this._readDocStatusChips().catch(() => []);
        throw new Error(`[${tag}] the ${what} never showed Cancelled — status chips: `
            + `${JSON.stringify(chips)} (url: ${this.page.url()})`);
    }

    async cancelInvoice(reason = 'Cancelled by automation') {
        // Cancel sits in the header toolbar on some states (seen on a Rejected /
        // Accounted invoice) and under More on others — try the header first,
        // otherwise this throws "no Cancel under More" while the button is on screen.
        const headerBtn = this.page.locator(`xpath=//button[normalize-space(.)="Cancel"]`).first();
        if (await headerBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
            await headerBtn.click();
            await this._confirmCancelDialog(reason);
            console.log('[NONPO] invoice cancelled (header button)');
            return;
        }
        const more = this.page.locator(`xpath=//button[contains(normalize-space(.),"More")]`).first();
        if (!await more.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            throw new Error('[NONPO] no "More" menu on the invoice. Available actions: ' +
                JSON.stringify(await this._listInvoiceActions()));
        }
        await more.click();
        await this.page.waitForTimeout(1500);
        const item = this.page.locator(`xpath=//*[@role="menuitem"][normalize-space(.)="Cancel"]`).first();
        if (!await item.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            throw new Error('[NONPO] no "Cancel" item under More. Menu shows: ' +
                JSON.stringify(await this._listInvoiceActions()));
        }
        await item.click();
        await this._confirmCancelDialog(reason);
        console.log('[NONPO] invoice cancelled (More menu)');
    }

    /** Fill the mandatory reason and confirm the cancel dialog.
     *  Everything is scoped to the dialog: a page-wide `textarea` lookup picked up
     *  the wrong (hidden) box, so "Cancellation Notes" stayed empty, Confirm was
     *  refused by validation, and the cancel silently did nothing while the caller
     *  logged success (2026-08-25 — the doc stayed Rejected). The dialog closing is
     *  therefore the only proof the cancel was accepted. */
    async _confirmCancelDialog(reason) {
        const dialog = this.page.locator('[role="dialog"]').last();
        await dialog.waitFor({ state: 'visible', timeout: 120000 });
        const notes = dialog.locator('textarea').first();
        if (await notes.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
            await notes.fill(reason);
        }
        await dialog.locator('button')
            // PO wording added 2026-09-23 for scenario 146. Additive only — the
            // invoice labels are untouched, and a bare "Cancel" is deliberately NOT
            // matched: on these dialogs that is the DISMISS button.
            .filter({ hasText: /^(Confirm|Submit|Yes|Cancel Invoice|Cancel PO|Cancel Purchase Order|Cancel Order)$/ })
            .first().click({ timeout: 120000 });
        await dialog.waitFor({ state: 'hidden', timeout: 120000 });
        await this.page.waitForTimeout(2500);
    }

    /** Terminal check before acking: Pending Sync, or (in UAT) Sync Failed.
     *  Returns and logs which, so a change in environment behaviour is visible.
     *
     *  Both states are ackable. Originally written for Non-PO invoices, but PO
     *  invoices land on Sync Failed too — measured 2026-09-09, when scenario 1's
     *  two PO invoices (Invoice-FNSE-26-388 / -390) both finished approvals on
     *  Sync Failed. Acking 388 from that state returned 200 and the invoice went
     *  straight to Accounted with "+ Payment" offered, so the distinction does
     *  not affect the flow. What proves the invoice is really settled is the
     *  post-ack assertInvoiceAccounted(), not which of the two it passed through.
     */
    async assertInvoiceReadyForAck(tag = 'INV') {
        const sync = this.page.locator(`xpath=${L.invoicePendingSyncStatus}`).first();
        const failed = this.page.locator(`xpath=${L.invoiceSyncFailedStatus}`).first();
        if (await sync.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            console.log(`[${tag}] invoice status = Pending Sync`);
            return 'Pending Sync';
        }
        if (await failed.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            console.log(`[${tag}] invoice status = Sync Failed (seen in UAT — ack still applies)`);
            return 'Sync Failed';
        }
        const chips = await this._readDocStatusChips().catch(() => []);
        throw new Error(`[${tag}] invoice is neither Pending Sync nor Sync Failed `
            + `— status chips on the page: ${JSON.stringify(chips)}`);
    }

    /** Back-compat alias for the Non-PO callers. */
    async assertNonPoInvoiceReadyForAck() {
        return await this.assertInvoiceReadyForAck('NONPO');
    }

    // ── v4 detail-page "More" dropdown + Transactions tab ─────────────────────
    //
    // CXO, Intake and RFX all render the same shadcn/radix header on the v4 app,
    // so these helpers are module-agnostic. The CXO-named wrappers below are
    // kept because existing tests call them.
    //
    // Radix marks an unavailable item with aria-disabled="true" + data-disabled.
    // Do NOT test for a "disabled" substring in className — every item's
    // Tailwind class list contains `data-[disabled]:` utilities, so that check
    // is always true.

    async openV4MoreMenu() {
        const items = this.page.locator(`xpath=${L.anyCxoMenuItem}`);
        if (await items.first().isVisible().catch(() => false)) return;
        await this.page.locator(`xpath=${L.cxoMoreButton}`).first().click();
        await items.first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(400);
    }

    async closeV4MoreMenu() {
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(400);
    }

    /** Labels of every item currently in the v4 "More" dropdown. */
    async getV4MoreMenuItems() {
        await this.openV4MoreMenu();
        const items = this.page.locator(`xpath=${L.anyCxoMenuItem}`);
        const n = await items.count();
        const out = [];
        for (let i = 0; i < n; i++) out.push(((await items.nth(i).innerText()) ?? '').trim());
        return out;
    }

    /**
     * true = present but disabled, false = present and enabled,
     * null = not in the menu at all. The three states matter: some actions are
     * DISABLED once unavailable (CXO Cancel) while others are REMOVED entirely
     * (Intake Cancel once Processed), and a test that conflates them proves
     * nothing.
     */
    async isV4MenuItemDisabled(label) {
        const item = this.page.locator(`xpath=${L.cxoMenuItem(label)}`).first();
        if (await item.count() === 0) return null;
        const aria = await item.getAttribute('aria-disabled');
        const data = await item.getAttribute('data-disabled');
        return aria === 'true' || data !== null;
    }

    /** Is a header action button (e.g. "Process") rendered on this page? */
    async hasV4HeaderButton(label) {
        return (await this.page.locator(`xpath=//button[normalize-space()="${label}"]`).count()) > 0;
    }

    /**
     * Read a v4 Transactions tab. Each linked-transaction group is its own
     * heading + table, so a single row count across the page would conflate
     * them.
     */
    async readV4TransactionSections(headings) {
        await this.page.waitForTimeout(1500);
        return this.page.evaluate((wanted) => {
            const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
            const sections = {};
            for (const heading of wanted) {
                const h = [...document.querySelectorAll('*')]
                    .filter(e => e.children.length === 0 && norm(e.textContent) === heading)[0];
                if (!h) { sections[heading] = null; continue; }
                let host = h;
                for (let i = 0; i < 8 && host; i++) {
                    if (host.querySelector('table')) break;
                    host = host.parentElement;
                }
                const table = host && host.querySelector('table');
                const rows = table ? [...table.querySelectorAll('tbody tr')] : [];
                sections[heading] = {
                    present: true,
                    rowCount: rows.length,
                    codes: rows.map(r => norm((r.querySelectorAll('td')[1] || {}).textContent)).filter(Boolean),
                    emptyText: table ? norm(table.textContent).slice(0, 120) : '',
                };
            }
            return sections;
        }, headings);
    }

    // ── CXO wrappers (sheet scenarios 3 & 8) ──────────────────────────────────

    async openCxoMoreMenu()  { return this.openV4MoreMenu(); }
    async closeCxoMoreMenu() { return this.closeV4MoreMenu(); }
    async getCxoMoreMenuItems() {
        const items = this.page.locator(`xpath=${L.anyCxoMenuItem}`);
        const n = await items.count();
        const out = [];
        for (let i = 0; i < n; i++) out.push(((await items.nth(i).innerText()) ?? '').trim());
        return out;
    }
    async isCxoMenuItemDisabled(label) { return this.isV4MenuItemDisabled(label); }

    async assertCxoMenuItemDisabled(label) {
        const state = await this.isV4MenuItemDisabled(label);
        if (state === null) throw new Error(`[CXO] "${label}" is not present in the More menu`);
        expect(state, `[CXO] expected "${label}" to be disabled`).toBeTruthy();
        console.log(`[CXO] More → "${label}" is disabled, as expected`);
    }

    async assertCxoMenuItemEnabled(label) {
        const state = await this.isV4MenuItemDisabled(label);
        if (state === null) throw new Error(`[CXO] "${label}" is not present in the More menu`);
        expect(state, `[CXO] expected "${label}" to be enabled`).toBeFalsy();
    }

    async readCxoTransactionSections() {
        return this.readV4TransactionSections(['Linked Intakes', 'Linked Non-PO Invoices']);
    }

    async assertCxoTransactionsTabStructure() {
        const s = await this.readCxoTransactionSections();
        expect(s['Linked Intakes'], 'Linked Intakes section missing').not.toBeNull();
        expect(s['Linked Non-PO Invoices'], 'Linked Non-PO Invoices section missing').not.toBeNull();
        console.log(`[CXO] Transactions → intakes=${s['Linked Intakes'].rowCount}, non-PO invoices=${s['Linked Non-PO Invoices'].rowCount}`);
        return s;
    }

    // ── Intake Transactions tab (sheet scenario 9) ────────────────────────────

    /** Open an intake straight from its id, bypassing the listing. */
    async openIntakeById(id, tab = 'overview') {
        const cfg = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        await this.page.goto(`${cfg.loginUrl}/intakes/${id}/${tab}`, { waitUntil: 'domcontentloaded' });
        await this.page.waitForTimeout(3500);
    }

    /** Status chip text on an intake/CXO overview (e.g. "Processed").
     *
     *  `timeoutMs` polls until a chip actually renders. Without it a caller that
     *  reads immediately after a navigation gets "" from a half-drawn page —
     *  which then passes any `not.toBe('SomeStatus')` assertion vacuously
     *  (observed 2026-09-09 in scenario 6, where the chip read "" and the real
     *  status went unchecked). */
    async readV4StatusChip({ timeoutMs = 0 } = {}) {
        const known = ['Draft', 'Pending Approval', 'Released', 'Processed', 'Partially Processed',
                       'Rejected', 'Cancelled', 'Awarded', 'Quoted'];
        const readOnce = async () => {
            const lines = (await this.page.locator('body').innerText().catch(() => ''))
                .split('\n').map(t => t.trim());
            return lines.find(t => known.includes(t)) ?? '';
        };
        const deadline = Date.now() + timeoutMs;
        let chip = await readOnce();
        while (!chip && Date.now() < deadline) {
            await this.page.waitForTimeout(1000);
            chip = await readOnce();
        }
        return chip;
    }

    async readIntakeTransactionSections() {
        return this.readV4TransactionSections(
            ['Linked Requisitions', 'Linked Negotiations', 'Linked Quote Requests'],
        );
    }

    async assertIntakeTransactionsTabStructure() {
        const s = await this.readIntakeTransactionSections();
        for (const key of ['Linked Requisitions', 'Linked Negotiations', 'Linked Quote Requests']) {
            expect(s[key], `${key} section missing`).not.toBeNull();
        }
        console.log(`[INTAKE] Transactions → requisitions=${s['Linked Requisitions'].rowCount}, negotiations=${s['Linked Negotiations'].rowCount}, quote requests=${s['Linked Quote Requests'].rowCount}`);
        return s;
    }

    // ── Activity Log panel (sheet scenarios 35-37) ────────────────────────────

    /** Open the Activity Log sheet from any v4 detail page. */
    async openActivityLogPanel() {
        await this.page.locator(`xpath=${L.activityLogButton}`).first().click();
        await this.page.locator(`xpath=${L.activityLogPanel}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
    }

    async closeActivityLogPanel() {
        const x = this.page.locator(`xpath=${L.activityLogCloseBtn}`).first();
        if (await x.count() > 0) await x.click().catch(() => {});
        else await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(600);
    }

    async activityLogEntryCount() {
        return this.page.locator(`xpath=${L.activityLogEntries}`).count();
    }

    /**
     * Download one artefact from an open Activity Log panel.
     *
     * @param {'Download Activities'|'Download Comments'} label
     *
     * Two traps here, both verified live 2026-08-31:
     *  - The download control is a DROPDOWN TRIGGER. Clicking it only opens a
     *    menu; the actual export needs a second click on the menu item.
     *  - The file is built in the browser (Blob → <a download>) and fires NO
     *    network request, so Playwright's `download` event is the only signal —
     *    waiting on a response would hang until the test times out.
     */
    async downloadActivityLogItem(label, moduleTag = 'v4') {
        const trigger = this.page.locator(`xpath=${L.activityLogDownloadBtn}`).first();
        await trigger.waitFor({ state: 'visible', timeout: 120000 });
        await trigger.click();

        const item = this.page.locator(`xpath=${L.activityLogDownloadItem(label)}`).first();
        await item.waitFor({ state: 'visible', timeout: 120000 });

        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout: 120000 }),
            item.click(),
        ]);

        const name = download.suggestedFilename();
        fs.mkdirSync('downloads', { recursive: true });
        const target = `downloads/activity_${moduleTag}_${label.replace(/\s+/g, '_')}_${Date.now()}_${name}`;
        await download.saveAs(target);
        const size = fs.statSync(target).size;
        expect(size, `"${label}" download ("${name}") is empty`).toBeGreaterThan(0);
        console.log(`[ACTIVITY] ${moduleTag} → ${label}: ${name} (${size} bytes)`);
        return { name, path: target, size };
    }

    /**
     * Is the Activity Log's add-comment field present on this transaction?
     *
     * Commenting is state-dependent, NOT universal: an AWARDED RFX renders the
     * panel with the filter chips and feed but no textarea at all (confirmed
     * live 2026-09-04 on RFX-26-243 / 1458 — the panel had zero inputs). So the
     * comment precondition has to be probed, not assumed, or the RFX case fails
     * on a by-design restriction and looks like a bug.
     */
    async hasActivityLogCommentField() {
        const box = this.page.locator(`xpath=${L.activityLogCommentInput}`).first();
        return box.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false);
    }

    /**
     * Add a comment in an open Activity Log panel and confirm it landed.
     *
     * Precondition for the Comments export, NOT a cosmetic extra: with no
     * comments on the transaction the "Download Comments" file is named
     * ActivityTimeline_undefined_<ts>.xlsx, because the export has no
     * conversation to name itself after. Once a comment exists the same export
     * comes back as ActivityTimeline_Conversations_<ts>.xlsx. That is the whole
     * reason the "undefined" filename was mistaken for a defect (sheet 35-37,
     * retracted by QA 2026-09-04).
     *
     * The blue right-arrow send button ships DISABLED and enables only when the
     * textarea is non-empty, so this waits for enabled instead of clicking
     * straight after fill().
     *
     * @param {string} text comment body
     * @returns {Promise<string>} the text that was posted
     */
    async addActivityLogComment(text = `Automation comment ${Date.now()}`) {
        const box = this.page.locator(`xpath=${L.activityLogCommentInput}`).first();
        await box.waitFor({ state: 'visible', timeout: 120000 });
        await box.click();
        await box.fill(text);

        const send = this.page.locator(`xpath=${L.activityLogCommentSendBtn}`).first();
        await expect(send, 'comment send button never enabled after typing').toBeEnabled({ timeout: 120000 });
        await send.click();

        // The feed re-renders in place; wait for the posted body to show up
        // rather than a fixed sleep, so a slow save cannot race the download.
        const posted = this.page.locator(`xpath=${L.activityLogPanel}`)
            .first()
            .getByText(text, { exact: false });
        await posted.first().waitFor({ state: 'visible', timeout: 20000 })
            .catch(() => { throw new Error(`comment "${text}" did not appear in the Activity Log feed after send`); });

        await this.page.waitForTimeout(800);
        console.log(`[ACTIVITY] comment posted: "${text}"`);
        return text;
    }

    /** Labels offered by the Activity Log download dropdown. */
    async getActivityDownloadOptions() {
        await this.page.locator(`xpath=${L.activityLogDownloadBtn}`).first().click();
        await this.page.waitForTimeout(1200);
        const items = this.page.locator(`xpath=//*[@role="menuitem"]`);
        const n = await items.count();
        const out = [];
        for (let i = 0; i < n; i++) {
            if (await items.nth(i).isVisible().catch(() => false)) {
                out.push(((await items.nth(i).innerText()) ?? '').trim());
            }
        }
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(400);
        return out;
    }

    // ── RFX Analysis tab (sheet scenarios 23, 25, 26, 27, 30) ─────────────────

    async openRfxAnalysisTab() {
        await this.page.locator(`xpath=${L.rfxAnalysisTabBtn}`).first().click();
        await this.page.waitForURL(/\/analysis/, { timeout: 30000 }).catch(() => {});
        await this.page.locator(`xpath=${L.analysisBaseCurrencySwitch}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
    }

    async getAnalysisSwitchState(label) {
        const sw = this.page.locator(`xpath=${L.analysisSwitch(label)}`).first();
        await sw.waitFor({ state: 'visible', timeout: 120000 });
        return sw.getAttribute('data-state');   // 'checked' | 'unchecked'
    }

    async toggleAnalysisSwitch(label) {
        const before = await this.getAnalysisSwitchState(label);
        await this.page.locator(`xpath=${L.analysisSwitch(label)}`).first().click();
        await this.page.waitForTimeout(2500);
        const after = await this.getAnalysisSwitchState(label);
        expect(after, `"${label}" switch did not change state`).not.toBe(before);
        return { before, after };
    }

    /** Every currency amount rendered on the analysis grid, in document order. */
    async readAnalysisAmounts() {
        return this.page.evaluate(() => {
            const t = document.body.innerText;
            return (t.match(/[₹$€£]\s?[\d,]+(?:\.\d+)?/g) || []);
        });
    }

    /** Currency symbols currently shown on the analysis grid. */
    async readAnalysisCurrencySymbols() {
        const amounts = await this.readAnalysisAmounts();
        return [...new Set(amounts.map(a => a.trim()[0]))];
    }

    async getAnalysisDownloadOptions() {
        await this.page.locator(`xpath=${L.analysisDownloadBtn}`).first().click();
        await this.page.waitForTimeout(1500);
        const items = this.page.locator(`xpath=//*[@role="menuitem"]`);
        const n = await items.count();
        const out = [];
        for (let i = 0; i < n; i++) {
            if (await items.nth(i).isVisible().catch(() => false)) {
                out.push(((await items.nth(i).innerText()) ?? '').trim());
            }
        }
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(500);
        return out;
    }

    /**
     * Download one export from the Analysis tab's download dropdown.
     * Like the Activity Log export this is produced client-side, so the
     * `download` event is the only signal.
     */
    async downloadAnalysisFile(label) {
        await this.page.locator(`xpath=${L.analysisDownloadBtn}`).first().click();
        const item = this.page.locator(`xpath=${L.analysisDownloadItem(label)}`).first();
        await item.waitFor({ state: 'visible', timeout: 120000 });

        const [download] = await Promise.all([
            this.page.waitForEvent('download', { timeout: 120000 }),
            item.click(),
        ]);

        const name = download.suggestedFilename();
        fs.mkdirSync('downloads', { recursive: true });
        const target = `downloads/rfx_analysis_${label.replace(/\s+/g, '_')}_${Date.now()}_${name}`;
        await download.saveAs(target);
        const size = fs.statSync(target).size;
        expect(size, `"${label}" download ("${name}") is empty`).toBeGreaterThan(0);
        console.log(`[ANALYSIS] ${label} → ${name} (${size} bytes)`);
        return { name, path: target, size };
    }

    /**
     * Attempt an Analysis export and report what actually happened.
     *
     * Not every export is available on every RFX: "Download Benchmarks" returns
     * HTTP 400 with {"success":0,"reason":"No benchmark fields configured for
     * download"} when the RFX has no benchmark fields — and the UI shows NOTHING
     * for it (verified live on RFX-26-231, 2026-08-31). So a plain
     * waitForEvent('download') just hangs until timeout, telling you nothing
     * about why.
     *
     * Races the download event against the API response so the caller can tell
     * "worked", "legitimately unavailable" and "broken" apart.
     *
     * @returns {{ok:true, file:{name,path,size}} | {ok:false, status:number, reason:string}}
     */
    async tryDownloadAnalysisFile(label) {
        await this.page.locator(`xpath=${L.analysisDownloadBtn}`).first().click();
        const item = this.page.locator(`xpath=${L.analysisDownloadItem(label)}`).first();
        await item.waitFor({ state: 'visible', timeout: 120000 });

        const downloadP = this.page.waitForEvent('download', { timeout: 45000 })
            .then(d => ({ kind: 'download', d })).catch(() => null);
        const failureP = this.page.waitForResponse(
            r => /excel-download|download/i.test(r.url()) && !r.ok(),
            { timeout: 45000 },
        ).then(r => ({ kind: 'failure', r })).catch(() => null);

        await item.click();
        const result = await Promise.race([
            downloadP,
            failureP,
            new Promise(r => setTimeout(() => r(null), 47000)),
        ]);

        if (result && result.kind === 'download') {
            const name = result.d.suggestedFilename();
            fs.mkdirSync('downloads', { recursive: true });
            const target = `downloads/rfx_analysis_${label.replace(/\s+/g, '_')}_${Date.now()}_${name}`;
            await result.d.saveAs(target);
            const size = fs.statSync(target).size;
            console.log(`[ANALYSIS] ${label} → ${name} (${size} bytes)`);
            return { ok: true, file: { name, path: target, size } };
        }

        if (result && result.kind === 'failure') {
            let reason = '';
            try { reason = (await result.r.json())?.reason ?? ''; } catch { /* non-JSON body */ }
            console.log(`[ANALYSIS] ${label} → HTTP ${result.r.status()} "${reason}"`);
            return { ok: false, status: result.r.status(), reason };
        }

        return { ok: false, status: 0, reason: 'no download and no error response' };
    }

    /** Any user-visible toast / alert text currently on screen. */
    async readVisibleToasts() {
        return this.page.evaluate(() => {
            const sel = '[class*=oast],[class*=nackbar],[role=status],[role=alert]';
            return [...document.querySelectorAll(sel)]
                .map(e => (e.textContent || '').trim())
                .filter(t => t && t.length < 300);
        });
    }

    async getAnalysisViewTypes() {
        await this.page.locator(`xpath=${L.analysisViewTypeBtn}`).first().click();
        await this.page.waitForTimeout(1500);
        const items = this.page.locator(`xpath=//*[@role="menuitem"] | //*[@role="option"]`);
        const n = await items.count();
        const out = [];
        for (let i = 0; i < n; i++) {
            if (await items.nth(i).isVisible().catch(() => false)) {
                out.push(((await items.nth(i).innerText()) ?? '').trim());
            }
        }
        await this.page.keyboard.press('Escape');
        await this.page.waitForTimeout(500);
        return out.filter(Boolean);
    }

    /** Open the inline Compare panel (it is NOT a dialog). */
    async openAnalysisCompare() {
        await this.page.locator(`xpath=${L.analysisCompareBtn}`).first().click();
        await this.page.locator(`xpath=${L.analysisCompareNote}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1000);
    }

    // ── Save → edit → submit during creation (sheet scenarios 14-18) ──────────

    /**
     * Fill the Intake create form and Save it as a Draft (no workflow submit).
     * Mirrors createCxoDraft. Lands on the intake overview and persists the code.
     */
    /**
     * Every header field on the intake create page, with NO line row added.
     * Extracted from createIntakeDraft/createAndSubmitIntake so scenario 10 can
     * build a header and let Bulk Upload supply the lines - those two callers
     * used to inline this identical block and both still behave exactly as before.
     */
    async fillIntakeHeaderFields(data) {
        await this.fillIntakeTitle(data);
        await this.fillIntakeSummary(data);
        await this.selectIntakeCompany1();
        await this.selectIntakeCompany2();
        await this.selectIntakeDepartment(data);
        await this.selectIntakeExpenseNatureApproval(data);
        await this.selectIntakeCurrency(data);
        await this.selectIntakeFunction(data);
        await this.selectIntakeVertical(data);
        await this.selectIntakeProjectName();
        await this.selectIntakeNatureOfExpense(data);
        await this.selectIntakeGLAccount();
        await this.selectIntakeProfitCenter();
        await this.selectIntakeCostCenter();
        await this.selectIntakeSEBICategorization();
        await this.selectIntakeSubSegment();
        await this.selectIntakeProjectCategory();
        await this.selectIntakeCXOType(data);
        await this.selectIntakeCXOTransaction(data);
    }

    // ── Intake Bulk Upload (sheet scenario 10) ───────────────────────────────

    async openIntakeBulkUpload() {
        const btn = this.page.locator(`xpath=${L.intakeBulkUploadBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });
        await btn.click();
        const dlg = this.page.locator(`xpath=//*[@role='dialog']`).first();
        await dlg.waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1200);
        console.log('[BULK] Bulk Upload dialog open');
    }

    /**
     * Download Template. Saved under downloads/ like every other download in
     * this suite. Verified to fire a real download event, but the race with
     * 'page' is kept because this app opens a tab instead often enough that a
     * bare waitForEvent('download') would hang for the full timeout and report
     * a working feature as broken (same trap as scenario 91).
     */
    async downloadIntakeTemplate() {
        const btn = this.page.locator(`xpath=${L.bulkDownloadTemplateBtn}`).first();
        await btn.waitFor({ state: 'visible', timeout: 120000 });

        const ctx = this.page.context();
        const race = Promise.race([
            this.page.waitForEvent('download', { timeout: 120000 }).then(d => ({ kind: 'download', d })),
            ctx.waitForEvent('page', { timeout: 120000 }).then(pg => ({ kind: 'tab', pg })),
        ]);
        await btn.click();
        const r = await race.catch(() => ({ kind: 'neither' }));
        if (r.kind !== 'download') {
            throw new Error(`[BULK] Download Template produced "${r.kind}", not a download`
                + (r.kind === 'tab' ? ` (tab: ${r.pg.url()})` : ''));
        }

        const name = r.d.suggestedFilename();
        fs.mkdirSync('downloads', { recursive: true });
        const target = `downloads/intake_template_${Date.now()}_${name}`;
        await r.d.saveAs(target);
        const size = fs.statSync(target).size;
        expect(size, `the downloaded template "${name}" is empty`).toBeGreaterThan(0);
        console.log(`[BULK] template downloaded: ${name} (${size} bytes) -> ${target}`);
        return target;
    }

    /**
     * Upload a filled template. Goes through the file chooser (see the locator
     * note - the dialog's own input[type=file] is inert), then waits for the
     * app's streaming /intakes/excel-upload response to finish. That response is
     * NDJSON-ish progress frames ending in a "complete" frame; response.text()
     * resolves only once the stream closes, which is exactly the signal that the
     * rows have been parsed and pushed into the grid.
     */
    async uploadIntakeBulkFile(filePath) {
        const respP = this.page.waitForResponse(
            r => /\/intakes\/excel-upload/.test(r.url()) && r.request().method() === 'POST',
            { timeout: 180000 });

        const chooserP = this.page.waitForEvent('filechooser', { timeout: 120000 });
        await this.page.locator(`xpath=${L.bulkUploadFileBtn}`).first().click();
        const chooser = await chooserP;
        await chooser.setFiles(filePath);
        console.log(`[BULK] file handed to the chooser: ${filePath}`);

        const resp = await respP;
        const body = await resp.text().catch(() => '');
        expect(resp.status(), 'excel-upload did not return 2xx').toBeLessThan(300);
        if (!/"type"\s*:\s*"complete"/.test(body)) {
            throw new Error('[BULK] excel-upload never emitted a "complete" frame. '
                + `status=${resp.status()} tail=${body.slice(-300).replace(/\s+/g, ' ')}`);
        }
        console.log('[BULK] excel-upload completed');
        await this.page.waitForTimeout(4000);
    }

    /**
     * Count the line-item rows in the VIRTUALISED grid.
     *
     * Counting mounted cells is wrong - only ~31 of 100 rows exist in the DOM at
     * any time, so a DOM count reports 31 and fails a working feature. Instead
     * scroll the grid's own container to the bottom, collecting the narrow
     * serial-number column as it goes, and report the highest serial seen.
     */
    async countIntakeLineItemRows() {
        return await this.page.evaluate(async () => {
            const scrollers = [...document.querySelectorAll('*')]
                .filter(e => e.scrollHeight > e.clientHeight + 60 && e.clientHeight > 150);
            const target = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
            if (!target) return { max: 0, count: 0, note: 'no scroll container found' };

            const seen = new Set();
            const harvest = () => [...document.querySelectorAll('td,div')].forEach(e => {
                const t = (e.innerText || '').trim();
                if (/^\d{1,4}$/.test(t) && +t > 0 && +t <= 2000 && e.clientWidth < 70) seen.add(+t);
            });

            target.scrollTop = 0;
            await new Promise(r => setTimeout(r, 250));
            for (let i = 0; i < 80; i++) {
                harvest();
                if (target.scrollTop + target.clientHeight >= target.scrollHeight - 5) break;
                target.scrollTop += target.clientHeight * 0.8;
                await new Promise(r => setTimeout(r, 300));
            }
            harvest();
            const arr = [...seen].sort((a, b) => a - b);
            return { max: arr[arr.length - 1] ?? 0, count: arr.length };
        });
    }

    async assertIntakeLineItemCount(expected) {
        const { max, count } = await this.countIntakeLineItemRows();
        console.log(`[BULK] grid serials -> highest ${max}, distinct ${count} (expected ${expected})`);
        expect(max, `the grid's highest line-item serial should be ${expected}`).toBe(expected);
        expect(count, `the grid should hold ${expected} distinct line-item serials`).toBe(expected);
    }

    async createIntakeDraft(data) {
        await this.closeAskAieraIfVisible();
        await this.expandIntakeSections();

        await this.fillIntakeTitle(data);
        await this.fillIntakeSummary(data);
        await this.selectIntakeCompany1();
        await this.selectIntakeCompany2();
        await this.selectIntakeDepartment(data);
        await this.selectIntakeExpenseNatureApproval(data);
        await this.selectIntakeCurrency(data);
        await this.selectIntakeFunction(data);
        await this.selectIntakeVertical(data);
        await this.selectIntakeProjectName();
        await this.selectIntakeNatureOfExpense(data);
        await this.selectIntakeGLAccount();
        await this.selectIntakeProfitCenter();
        await this.selectIntakeCostCenter();
        await this.selectIntakeSEBICategorization();
        await this.selectIntakeSubSegment();
        await this.selectIntakeProjectCategory();
        await this.selectIntakeCXOType(data);
        await this.selectIntakeCXOTransaction(data);

        await this.addIntakeLineRow();
        await this.fillIntakeLineItem(data);
        await this.fillIntakePotentialSuppliers(data);

        const save = this.page.locator(`xpath=${L.v4SaveDraftBtn}`).first();
        await save.waitFor({ state: 'visible', timeout: 120000 });
        await save.click();

        await this.page.waitForURL(/\/intakes\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.page.waitForTimeout(2500);
        console.log('[INTAKE] Saved as Draft → overview');
        await this.saveIntakeCode();
    }

    /**
     * Draft CXO → More → Edit → change the title → Submit.
     *
     * A Draft has no header Edit button; the action lives in the More dropdown,
     * same as the rejected-CXO path.
     */
    async editDraftCxoAndSubmit(suffix = ' - draft edit', { onFormOpen = null } = {}) {
        const more = this.page.locator(`xpath=${IL.intakeMoreBtn}`).first();
        await more.waitFor({ state: 'visible', timeout: 120000 });
        await more.click();
        await this.page.waitForTimeout(600);

        const editOpt = this.page.locator(`xpath=${IL.intakeEditOption}`).first();
        await editOpt.waitFor({ state: 'visible', timeout: 120000 });
        await editOpt.click();

        await this.page.waitForURL(/\/cxos\/[^\/]+\/edit/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.waitForCreatePageLoaded().catch(() => {});
        await this.page.waitForTimeout(1500);
        if (onFormOpen) await onFormOpen();

        const current = await this.getTitleValue();
        const newTitle = `${current}${suffix}`;
        await this.typeTitle(newTitle);
        await this.page.waitForTimeout(500);

        await this.clickSubmit();
        await expect(this.page).toHaveURL(/\/cxos\/[^\/]+\/overview/, { timeout: 120000 });
        await this.page.waitForTimeout(2000);
        console.log(`[CXO] Draft edited & submitted → title="${newTitle}"`);
        return newTitle;
    }

    // ── Summary carry-forward (CXO / Intake / RFX) ────────────────────────────
    //
    // The "Summary of the document" textarea is the same control on the CXO,
    // Intake and RFX create / edit / amend forms. On every overview it renders
    // as a "Transaction Summary" card whose next line is the summary text
    // (verified live on RFX-26-752, 2026-12-02).

    /** Assert the open create/edit/amend form's summary field holds `expected`. */
    async assertFormSummary(expected) {
        await expect(this.page.locator(L.cxoSummary).first())
            .toHaveValue(expected, { timeout: 120000 });
    }

    /** Assert the overview's "Transaction Summary" card shows `expected`. */
    async assertOverviewSummary(expected) {
        await expect.poll(async () => {
            const body = await this.page.locator('body').innerText().catch(() => '');
            const m = body.match(/Transaction Summary\s*\n+([^\n]*)/);
            return m ? m[1].trim() : null;
        }, { message: 'overview Transaction Summary', timeout: 120000 }).toBe(expected);
    }

    /** New Sourcing event form: replace the summary (pre-filled from the intake). */
    async fillSourcingSummary(text) {
        const f = this.page.locator(L.cxoSummary).first();
        await f.waitFor({ state: 'visible', timeout: 120000 });
        console.log(`[Sourcing] summary pre-filled with "${await f.inputValue().catch(() => '')}"`);
        await f.fill(text);
        await this.page.waitForTimeout(300);
    }

    /** Released RFX → More → Amend (/quote-requests/{id}/amend) → Submit, filling
     *  "Reason for amend" if the Workflow-Summary popup asks for it → overview. */
    async amendRfx({ onFormOpen = null } = {}) {
        await this.page.locator(`xpath=${L.rfxMoreBtn}`).first().click({ timeout: 120000 });
        await this.page.locator('[role="menuitem"]', { hasText: /^\s*Amend\s*$/ }).first()
            .click({ timeout: 120000 });
        await this.page.waitForURL(/\/quote-requests\/[^\/]+\/amend/, { timeout: 120000 });
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.page.locator(L.cxoSummary).first().waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(1500);
        if (onFormOpen) await onFormOpen();

        const btn = this.page.locator(`xpath=${L.sourcingSubmitBtn}`).first();
        await btn.scrollIntoViewIfNeeded();
        await btn.click();

        const reason = this.page.locator(`xpath=${IL.cxoAmendReasonField}`).first();
        if (await reason.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            await reason.fill('Amended by automation');
        }
        // Unlike the first submit, the amend popup leaves every workflow step's
        // approver empty ("Select Users"), and Submit stays disabled until each
        // is set. Same people-picker as the intake's purchaser assignment.
        const pickers = this.page.getByRole('dialog').getByRole('combobox').filter({ hasText: 'Select Users' });
        // The Steps list renders after the reason box; wait for it before counting.
        await pickers.first().waitFor({ state: 'visible', timeout: 120000 }).catch(() => {});
        console.log(`[RFX] amend popup: ${await pickers.count()} empty approver step(s)`);
        const admin = this.page.locator(
            '[data-value="NSEF Support Admin"], [role="option"]:has-text("NSEF Support Admin")').first();
        for (let i = 0; i < 10 && await pickers.count(); i++) {
            await pickers.first().click();
            if (!await admin.waitFor({ state: 'visible', timeout: 30000 }).then(() => true, () => false)) {
                const opts = await this.page.locator('[role="option"], [data-value]').allInnerTexts();
                throw new Error(`[RFX amend] "NSEF Support Admin" not offered; options: ${JSON.stringify(opts.slice(0, 20))}`);
            }
            await admin.click();
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(800);
        }
        const dlgSubmit = this.page.locator(`xpath=${IL.cxoAmendPopupSubmit}`).first();
        await expect(dlgSubmit).toBeEnabled({ timeout: 120000 });
        await dlgSubmit.click();
        await expect(this.page).toHaveURL(/\/quote-requests\/[^\/]+\/overview/, { timeout: 120000 });
        await this._quiet('rfx amend');
        console.log('[RFX] Amend submitted');
    }

    /** Is a Save-as-draft control present on the current create page? */
    async hasSaveDraftButton() {
        return (await this.page.locator(`xpath=${L.v4SaveDraftBtn}`).count()) > 0;
    }

    // ── User's Dashboard (sheet scenarios 22, 89, 92) ─────────────────────────

    async openDashboard(data) {
        await this.page.goto(`${data.loginUrl}/`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.locator(`xpath=${L.dashboardHeading}`).first()
            .waitFor({ state: 'visible', timeout: 120000 });
        await this.page.waitForTimeout(2000);
    }

    /**
     * Switch a v4 tab by accessible role.
     *
     * The dashboard and listings render their tab bar twice (desktop + mobile).
     * A plain XPath/text match can resolve the inert copy and silently do
     * nothing, which is exactly how a "My Pending Approval" click left the All
     * tab active while still looking like it had worked.
     */
    async clickV4Tab(name) {
        await this.page.getByRole('tab', { name, exact: true }).first().click();
        await this.page.waitForTimeout(4000);
    }

    async getActiveV4TabNames() {
        return this.page.evaluate(() =>
            [...document.querySelectorAll('[data-slot="tabs-trigger"]')]
                .filter(t => t.getAttribute('data-state') === 'active')
                .map(t => (t.textContent || '').trim()));
    }

    /** Total row count from the "Showing X – Y of Z entries" footer. */
    async getListingTotalEntries() {
        const info = this.page.locator(`xpath=${L.dashboardPaginationInfo}`).first();
        await info.waitFor({ state: 'visible', timeout: 120000 });
        const text = (await info.innerText()) ?? '';
        const m = text.match(/of\s+([\d,]+)\s+entries/i);
        return m ? parseInt(m[1].replace(/,/g, ''), 10) : null;
    }

    /** Rows on the current dashboard page: {code, type, status}. */
    async readDashboardRows() {
        return this.page.evaluate(() => {
            const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
            const ths = [...document.querySelectorAll('th')].map(t => norm(t.textContent));
            const idx = (label) => ths.findIndex(h => h.startsWith(label));
            const ci = idx('Code'), ti = idx('Transaction Type'), si = idx('Status');
            return [...document.querySelectorAll('tbody tr')].map(r => {
                const td = r.querySelectorAll('td');
                return {
                    code:   ci >= 0 ? norm((td[ci] || {}).textContent) : '',
                    type:   ti >= 0 ? norm((td[ti] || {}).textContent) : '',
                    status: si >= 0 ? norm((td[si] || {}).textContent) : '',
                };
            });
        });
    }

    // ── Listing "pending approval" view (sheet scenario 131) ─────────────────
    //
    // A rejected transaction must no longer sit in the approver's queue. Scoped
    // to CXO / PO / Invoice on QA's instruction (2026-09-08): probed live, those
    // are the only three modules that HAVE such a view. GRN's /inwards listing
    // shows no approval text at all, and Intake and RFX offer only "All".
    //
    // TWO SHAPES, and the label is NOT the same in both:
    //   CXO      (v4)  role=tab   "My Pending Approval"
    //   Invoice  (v3)  plain text "My Pending Approval"
    //   PO       (v3)  plain text "Pending My Approval"   <- word order differs
    // Matching "My Pending Approval" everywhere would silently find nothing on
    // the PO listing.

    /** Load a listing and switch to its pending-approval view. */
    async openPendingApprovalView(url, label, tag = 'LIST') {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        // These listings render late; waiting on rows is far more reliable than a
        // fixed sleep — an under-waited probe reported the v3 tabs as absent
        // entirely (2026-09-08).
        await this.page.waitForSelector('tbody tr, .MuiTab-root, [data-slot="tabs-trigger"]',
            { timeout: 90000 }).catch(() => {});
        // Was a fixed 10s. Now: wait for the view's own label to render, then for
        // the listing's first load to finish — clicking the view while that load
        // is still in flight could let it overwrite the filtered list.
        await this.page.getByRole('tab', { name: label, exact: true })
            .or(this.page.locator(`xpath=//*[normalize-space(text())="${label}"]`))
            .first().waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
        await this._quiet(`${tag}: listing`);

        const byRole = this.page.getByRole('tab', { name: label, exact: true }).first();
        if (await byRole.count().catch(() => 0) && await byRole.isVisible().catch(() => false)) {
            await byRole.click();
            console.log(`[${tag}] switched to "${label}" (role=tab)`);
        } else {
            const el = this.page.locator(`xpath=//*[normalize-space(text())="${label}"]`).first();
            if (!await el.waitFor({ state: 'visible', timeout: 30000 }).then(() => true, () => false)) {
                throw new Error(`[${tag}] the listing at ${url} offers no "${label}" view`);
            }
            await el.click({ force: true });
            console.log(`[${tag}] switched to "${label}" (text match)`);
        }
        await this.page.waitForTimeout(9000);
    }

    /** Every transaction code on the current listing, across pages. */
    async listingCodesAcrossPages(maxPages = 15, tag = 'LIST') {
        const codes = [];
        for (let i = 0; i < maxPages; i++) {
            const page = await this.page.evaluate(() => {
                const norm = t => (t || '').replace(/\s+/g, ' ').trim();
                return [...document.querySelectorAll('tbody tr')]
                    .map(r => norm((r.querySelectorAll('td')[0] || {}).textContent))
                    .filter(Boolean);
            });
            codes.push(...page);
            const next = this.page.getByRole('button', { name: 'Next' }).first();
            if (!await next.count().catch(() => 0)) break;
            if (await next.isDisabled().catch(() => true)) break;
            await next.click();
            await this.page.waitForTimeout(3500);
        }
        console.log(`[${tag}] ${codes.length} code(s) in this view across pages`);
        return codes;
    }

    /**
     * Status of the row whose Code cell is `code`, on the CURRENT grid, walking
     * pages until it is found. Returns the status string, or null if the code
     * never appears in this view.
     *
     * One helper serves the v4 dashboard AND the v3 module listings because both
     * render a <th> header row over <tbody> rows — the same shape
     * readDashboardRows and findInvoiceWithStatus already depend on.
     *
     * Null is a MEANINGFUL result, not just a miss: asking a pending-approval
     * view for a rejected code and getting null is the assertion that the queue
     * was cleared. So absence is returned, never thrown.
     *
     * The v3 listings expose no pagination at all (probed live, 2026-09-08: no
     * Next, no pager, no "Showing X of Z"), so there the walk stops after one
     * page of 20 — which is sound only because those listings are newest-first
     * and these codes are seconds old. If v3 ever gains a pager, this widens on
     * its own.
     */
    async findRowStatusByCode(code, { maxPages = 15, tag = 'LIST' } = {}) {
        for (let i = 0; i < maxPages; i++) {
            const hit = await this.page.evaluate((wanted) => {
                const norm = t => (t || '').replace(/\s+/g, ' ').trim();
                const ths = [...document.querySelectorAll('th')].map(t => norm(t.textContent));
                const si = ths.findIndex(h => h.startsWith('Status'));
                if (si === -1) return null;
                for (const r of document.querySelectorAll('tbody tr')) {
                    const td = r.querySelectorAll('td');
                    const cells = [...td].map(c => norm(c.textContent));
                    // The code cell often carries a suffix (version chip, supplier
                    // name), so an exact match alone is too strict — but a bare
                    // startsWith is too loose: "Invoice-FNSE-26-534" would then
                    // also match "Invoice-FNSE-26-5341". Require the character
                    // after the code to be a genuine boundary.
                    const matches = c => c === wanted
                        || (c.startsWith(wanted) && !/[A-Za-z0-9]/.test(c.charAt(wanted.length)));
                    if (!cells.some(matches)) continue;
                    return norm((td[si] || {}).textContent);
                }
                return null;
            }, code);

            if (hit !== null) {
                console.log(`[${tag}] ${code} found on page ${i + 1} — status "${hit}"`);
                return hit;
            }

            const next = this.page.getByRole('button', { name: 'Next' }).first();
            if (!await next.count().catch(() => 0)) break;
            if (await next.isDisabled().catch(() => true)) break;
            await next.click();
            await this.page.waitForTimeout(3500);
        }
        console.log(`[${tag}] ${code} is not present in this view`);
        return null;
    }

    /**
     * Walk every page of the CURRENT listing and return rows whose status is
     * terminal — a record that can no longer be approved has no business
     * sitting in a "My Pending Approval" queue.
     *
     * Each page is read only once it has really loaded: after Next, wait until
     * the "Showing X – Y of Z entries" footer moves on and the rows carry codes.
     * A fixed 3s wait used to read half-loaded pages on a slow UAT and skip them
     * (seen 2026-12-07). At the end the rows read must add up to Z, so a skipped
     * page fails loudly instead of passing on missing data.
     */
    async findTerminalStatusRowsAcrossPages() {
        const TERMINAL = ['Cancelled', 'Rejected', 'Amend Rejected', 'Budget Rejected', 'Completed', 'Processed'];
        const info = this.page.locator(`xpath=${L.dashboardPaginationInfo}`).first();
        const footer = async () => ((await info.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
        const readRows = () => this.page.evaluate(() => {
            const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
            const ths = [...document.querySelectorAll('th')].map(t => norm(t.textContent));
            const si = ths.findIndex(h => h.startsWith('Status'));
            return [...document.querySelectorAll('tbody tr')].map(r => {
                const td = r.querySelectorAll('td');
                return {
                    code:   norm((td[0] || {}).textContent),
                    status: si >= 0 ? norm((td[si] || {}).textContent) : '',
                };
            });
        });
        // A page is loaded when the table holds exactly the rows the footer
        // promises ("Showing X – Y" → Y-X+1), every row has a code, and the first
        // code is not the previous page's (the footer updates before the rows do).
        const waitForRows = async (prevFirst = null) => {
            const shown = await footer();
            const r = shown.match(/Showing\s+([\d,]+)\s*[–-]\s*([\d,]+)/i);
            const expected = r ? parseInt(r[2].replace(/,/g, ''), 10) - parseInt(r[1].replace(/,/g, ''), 10) + 1 : null;
            await this.page.waitForFunction(({ expected, prevFirst }) => {
                const rows = [...document.querySelectorAll('tbody tr')];
                if (!rows.length) return false;
                if (expected !== null && rows.length !== expected) return false;
                const codes = rows.map(r => ((r.querySelector('td') || {}).textContent || '').replace(/\s+/g, ' ').trim());
                if (codes.some(c => !c)) return false;
                return prevFirst === null || codes[0] !== prevFirst;
            }, { expected, prevFirst }, { timeout: 120000 });
        };

        await info.waitFor({ state: 'visible', timeout: 120000 });
        await waitForRows();
        const m = (await footer()).match(/of\s+([\d,]+)\s+entries/i);
        const total = m ? parseInt(m[1].replace(/,/g, ''), 10) : null;

        const found = [];
        let read = 0;
        for (let pageNo = 1; ; pageNo++) {
            const rows = await readRows();
            read += rows.length;
            for (const r of rows) {
                if (TERMINAL.includes(r.status)) found.push(`${r.code} (${r.status})`);
            }
            const shown = await footer();
            console.log(`[DASH] page ${pageNo}: ${rows.length} row(s) — "${shown}"`);
            const t = shown.match(/of\s+([\d,]+)\s+entries/i);
            if (t && total !== null && parseInt(t[1].replace(/,/g, ''), 10) !== total) {
                throw new Error(`[DASH] the listing total changed from ${total} to ${t[1]} mid-walk — a tab or filter was still applying when reading began`);
            }

            const next = this.page.getByRole('button', { name: 'Next' }).first();
            if (await next.count() === 0) break;
            if (await next.isDisabled().catch(() => true)) break;
            await next.click();
            // Wait for the footer to move on to the next range, then for the rows.
            await expect.poll(footer, { timeout: 120000, message: `page ${pageNo + 1} never loaded` })
                .not.toBe(shown);
            await waitForRows(rows[0] ? rows[0].code : null);
        }

        if (total !== null && read !== total) {
            throw new Error(`[DASH] read ${read} row(s) across the pages but the listing says ${total} entries — a page was skipped or not loaded`);
        }
        console.log(`[DASH] read all ${read} of ${total} entries`);
        return found;
    }

    // ── Invoice acknowledgement rules (sheet scenarios 115, 116) ──────────────

    /**
     * Call the invoice ack API for an ARBITRARY invoice code and return the
     * outcome WITHOUT asserting success.
     *
     * acknowledgeInvoice() asserts a 2xx because the happy path expects one.
     * Scenarios 115/116 need the opposite: proof that a Cancelled or Rejected
     * invoice is refused. A refusal can arrive either as a non-2xx OR as HTTP
     * 200 carrying success:0 — this app does both — so the caller gets the
     * status, the parsed success flag and the reason.
     */
    async tryAcknowledgeInvoiceCode(data, expenseRecordNo, responseBodyRef = null) {
        const apiKey = process.env.NSEF_INVOICE_ACK_KEY || data.invoice.ackApiKey;
        if (!apiKey) throw new Error('Invoice ack API key missing');

        const payload = {
            transactionData: {
                EXPENSE_RECORD_NO: expenseRecordNo,
                success: true,
                operation: 'create',
                response_body_reference: responseBodyRef ?? data.invoice.invoiceNumber,
                templateId: data.invoice.ackTemplateId ?? 1233,
            },
        };
        const resp = await this.page.request.post(data.invoice.ackUrl, {
            headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
            data: payload,
        });
        const text = await resp.text().catch(() => '');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON body */ }

        const result = {
            status: resp.status(),
            ok: resp.ok(),
            success: json?.success,
            reason: json?.reason ?? json?.message ?? '',
            body: text.slice(0, 400),
        };
        console.log(`[ACK] ${expenseRecordNo} → HTTP ${result.status} success=${result.success} reason="${result.reason}"`);
        return result;
    }

    /**
     * Read an invoice's status from its detail page.
     *
     * POLLS rather than waiting a fixed interval: on the first navigation of a
     * run the v3 detail page can still be rendering after 5s, and a single read
     * then returns "" — which looked like "the invoice is not Cancelled" and
     * failed a test for a reason that had nothing to do with the invoice
     * (2026-08-31).
     */
    async readInvoiceStatusByPath(hrefPath, timeout = 45000) {
        const KNOWN = ['Draft', 'Pending-approval', 'Pending Approval', 'Rejected', 'Cancelled',
                       'Pending-sync', 'Pending Sync', 'Accounted', 'Sync-failed', 'Disputed',
                       'To-review', 'To-enrich', 'Submitted', 'Completed', 'Partially Processed'];

        await this.page.goto(`https://nse-capp-uat.aerchain.io${hrefPath}`, {
            waitUntil: 'domcontentloaded', timeout: 120000,
        });

        const deadline = Date.now() + timeout;
        for (;;) {
            const status = await this.page.evaluate((known) => {
                const lines = document.body.innerText.split('\n').map(t => t.trim());
                return lines.find(t => known.includes(t)) ?? '';
            }, KNOWN);
            if (status) return status;
            if (Date.now() > deadline) return '';
            await this.page.waitForTimeout(1500);
        }
    }

    /** First invoice on the listing whose Status matches, as {code, href}. */
    async findInvoiceWithStatus(statusPattern) {
        await this.page.goto('https://nse-capp-uat.aerchain.io/invoices', {
            waitUntil: 'domcontentloaded', timeout: 120000,
        });
        await this.page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await this.page.waitForTimeout(1500);
        return this.page.evaluate((pattern) => {
            const re = new RegExp(pattern, 'i');
            const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
            const si = ths.findIndex(h => h.startsWith('Status'));
            if (si === -1) return null;
            for (const r of document.querySelectorAll('tbody tr')) {
                const td = r.querySelectorAll('td');
                if (!re.test(((td[si] || {}).textContent || '').trim())) continue;
                const a = r.querySelector('a');
                if (a) return {
                    code: ((td[0] || {}).textContent || '').trim(),
                    href: a.getAttribute('href'),
                    status: ((td[si] || {}).textContent || '').trim(),
                };
            }
            return null;
        }, statusPattern);
    }

    // ── CXO clone reference rules (sheet scenarios 107, 108) ──────────────────

    /** First CXO on the listing whose Status matches, as {code, href, status}. */
    async findCxoWithStatus(statusPattern) {
        const cfg = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        await this.page.goto(`${cfg.loginUrl}/cxos`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await this.page.waitForTimeout(1500);
        return this.page.evaluate((pattern) => {
            const re = new RegExp(`^${pattern}$`, 'i');
            const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
            const si = ths.findIndex(h => h.startsWith('Status'));
            if (si === -1) return null;
            for (const r of document.querySelectorAll('tbody tr')) {
                const td = r.querySelectorAll('td');
                const status = ((td[si] || {}).textContent || '').trim();
                if (!re.test(status)) continue;
                const a = r.querySelector('a');
                if (a) return { code: ((td[0] || {}).textContent || '').trim(), href: a.getAttribute('href'), status };
            }
            return null;
        }, statusPattern);
    }

    /** Open a CXO and start a clone; lands on /cxos/{id}/clone. */
    async startCxoClone(hrefPath) {
        const cfg = JSON.parse(fs.readFileSync(this._dataPath(), 'utf-8'));
        await this.page.goto(`${cfg.loginUrl}${hrefPath}/overview`, {
            waitUntil: 'domcontentloaded', timeout: 120000,
        });
        await this.page.waitForTimeout(4000);

        await this.page.locator(`xpath=${L.cxoMoreButton}`).first().click();
        const clone = this.page.locator(`xpath=${L.cxoMenuItem('Clone')}`).first();
        await clone.waitFor({ state: 'visible', timeout: 120000 });
        await clone.click();

        await this.page.waitForURL(/\/clone/, { timeout: 120000 });
        await this.page.waitForTimeout(4000);
    }

    /**
     * Submit the open clone form untouched and report what happened.
     *
     * Returns { created, url, toasts } — `created` is true when the app
     * navigated to a NEW cxo id, which is the only reliable signal: the success
     * toast is transient and a blocked submit leaves you on /clone.
     */
    async submitCloneUnchanged(maxAttempts = 3) {
        const before = this.page.url();
        const submit = () => this.page.getByRole('button', { name: 'Submit', exact: true }).first().click();

        let toasts = [];
        // The first Submit click frequently does nothing visible on this form —
        // it appears to run validation / expand sections — and only a second
        // click actually posts. Observed by hand: click 1 left the page on
        // /clone with no toast; click 2 produced "CXO request created
        // successfully". The same two-click quirk affects the PR item panel.
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            await submit();
            for (let i = 0; i < 8; i++) {
                const found = await this.readVisibleToasts();
                if (found.length) toasts = [...new Set([...toasts, ...found])];
                if (!/\/clone/.test(this.page.url())) break;
                await this.page.waitForTimeout(1000);
            }
            if (!/\/clone/.test(this.page.url())) break;
            await this.page.waitForTimeout(1500);
        }

        const after = this.page.url();
        const created = !/\/clone/.test(after) && /\/cxos\/\d+/.test(after);
        console.log(`[CLONE] ${before} -> ${after} | created=${created} | toasts=${JSON.stringify(toasts)}`);
        return { created, url: after, toasts };
    }


    // ── RFX supplier reminders (sheet scenario 34) ────────────────────────────

    /**
     * Open the newest RFX whose Status is one of `statuses`.
     * Returns { code, url } or null when the first listing page has none.
     */
    async openRfxWithStatus(statuses, baseUrl) {
        await this.page.goto(`${baseUrl}/quote-requests`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await this.page.waitForTimeout(1200);

        const hit = await this.page.evaluate((wanted) => {
            const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
            const si = ths.indexOf('Status');
            if (si === -1) return null;
            for (const r of [...document.querySelectorAll('tbody tr')]) {
                const tds = r.querySelectorAll('td');
                const st = ((tds[si] || {}).textContent || '').trim();
                if (!wanted.includes(st)) continue;
                const a = r.querySelector('a');
                if (!a) continue;
                return { code: ((tds[0] || {}).textContent || '').trim(), href: a.getAttribute('href'), status: st };
            }
            return null;
        }, statuses);

        if (hit) {
            await this.page.goto(`${baseUrl}${hit.href}/overview`, { waitUntil: 'domcontentloaded', timeout: 120000 });
            await this.page.waitForTimeout(3000);
            return hit;
        }
        return null;
    }

    /**
     * openRfxWithStatus, but PAGING THROUGH THE WHOLE LISTING (QA, 2026-09-21).
     *
     * The single-page version parked scenario 31 in the 2026-09-16 full run
     * ("no Released or Quoted RFX on the first listing page") — the listing is
     * sorted newest-first and the qualifying RFXs had simply scrolled past
     * page 1. Returns null only when no page holds one.
     */
    async openRfxWithStatusAcrossPages(statuses, baseUrl, { maxPages = 25, tag = 'RFX' } = {}) {
        await this.page.goto(`${baseUrl}/quote-requests`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await this.page.waitForTimeout(1200);

        for (let p = 1; p <= maxPages; p++) {
            const hit = await this.page.evaluate((wanted) => {
                const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
                const si = ths.indexOf('Status');
                if (si === -1) return null;
                for (const r of [...document.querySelectorAll('tbody tr')]) {
                    const tds = r.querySelectorAll('td');
                    const st = ((tds[si] || {}).textContent || '').trim();
                    if (!wanted.includes(st)) continue;
                    const a = r.querySelector('a');
                    if (!a) continue;
                    return { code: ((tds[0] || {}).textContent || '').trim(), href: a.getAttribute('href'), status: st };
                }
                return null;
            }, statuses);

            if (hit) {
                console.log(`[${tag}] ${JSON.stringify(statuses)} found on page ${p}: ${hit.code} (${hit.status})`);
                await this.page.goto(`${baseUrl}${hit.href}/overview`, { waitUntil: 'domcontentloaded', timeout: 120000 });
                await this.page.waitForTimeout(3000);
                return hit;
            }

            // v4 listing control, same as listingCodesAcrossPages. NOTE: the v3
            // listings use a different pager entirely (see v3DetailActions
            // .goToNextListingPage) — do not copy this one there.
            const next = this.page.getByRole('button', { name: 'Next' }).first();
            if (!await next.count().catch(() => 0)) break;
            if (await next.isDisabled().catch(() => true)) break;
            await next.click();
            await this.page.waitForTimeout(3000);
        }
        console.log(`[${tag}] no ${JSON.stringify(statuses)} RFX on any listing page`);
        return null;
    }

    async hasBulkReminderButton() {
        return (await this.page.getByRole('button', { name: /Bulk Reminder/i }).count()) > 0;
    }

    /**
     * Click Bulk Reminder and return the HTTP status of the send.
     * The app shows no toast, so the API call is the only observable signal.
     */
    async clickBulkReminder() {
        const resp = this.page.waitForResponse(
            r => /send-reminder-to-all-suppliers/.test(r.url()),
            { timeout: 120000 },
        );
        await this.page.getByRole('button', { name: /Bulk Reminder/i }).first().click();
        const r = await resp;
        await this.page.waitForTimeout(1500);
        return r.status();
    }

    // ── RFX → Convert to Auction (sheet scenario 32) ──────────────────────────

    /**
     * "Convert to Auction" only appears once a QUOTED RFX has been FORECLOSED.
     * Confirmed on UAT 2026-09-01: RFX-26-233 (Quoted, not foreclosed) offers
     * Foreclose and no auction option, while RFX-26-222 (quoted then
     * foreclosed) offers Convert to Auction and no Foreclose.
     */
    async hasV4MenuItem(label) {
        await this.openV4MoreMenu();
        const items = await this.getV4MoreMenuItems();
        return items.some(t => new RegExp(label, 'i').test(t));
    }

    async clickV4MenuItem(label) {
        const item = this.page.getByRole('menuitem', { name: new RegExp(label, 'i') }).first();

        // Opening the menu is not reliable on a freshly navigated page: the
        // More button renders before the page finishes hydrating, so the first
        // click can be swallowed and the item never appears. Retry the OPEN
        // rather than waiting longer on an item that was never rendered.
        let opened = false;
        for (let attempt = 1; attempt <= 3 && !opened; attempt++) {
            await this.openV4MoreMenu().catch(() => {});
            opened = await item.waitFor({ state: 'visible', timeout: 10000 })
                .then(() => true).catch(() => false);
            if (!opened) {
                await this.page.keyboard.press('Escape').catch(() => {});
                await this.page.waitForTimeout(1500);
            }
        }
        if (!opened) throw new Error(`More menu never offered "${label}"`);

        await item.click({ timeout: 120000 });
        await this.page.waitForTimeout(2000);
    }

    /**
     * Confirm the Convert to Auction dialog. Its confirm button repeats the
     * dialog title, so it must be picked by ROLE inside the dialog — a text
     * match alone also hits the heading.
     */
    async confirmConvertToAuction() {
        const dialog = this.page.getByRole('dialog').filter({ hasText: /Convert to Auction/i }).first();
        await expect(dialog).toBeVisible({ timeout: 120000 });

        // The confirm button starts DISABLED (pointer-events:none, opacity .5)
        // until at least one line item is selected.
        //
        // Tick each checkbox at most ONCE. An earlier version clicked with
        // Playwright and then "fell back" to a DOM click when the button had
        // not enabled yet — which simply toggled the box straight back off, so
        // the confirm never enabled and it looked like the control was broken.
        const confirmEnabled = async () => this.page.evaluate(() => {
            const d = [...document.querySelectorAll('[role=dialog]')]
                .filter(e => e.offsetWidth > 100)[0];
            if (!d) return false;
            const b = [...d.querySelectorAll('button')]
                .find(x => (x.innerText || '').trim() === 'Convert to Auction');
            return !!b && !b.disabled;
        });

        const boxes = dialog.getByRole('checkbox');
        await expect(boxes.first()).toBeVisible({ timeout: 120000 });
        const n = await boxes.count();

        for (let i = 0; i < n; i++) {
            if (await confirmEnabled()) break;
            const box = boxes.nth(i);
            if ((await box.getAttribute('aria-checked')) === 'true') continue;

            await box.click({ timeout: 10000 }).catch(() => {});
            await this.page.waitForTimeout(900);

            // Only fall back to a DOM click if the box is STILL unchecked —
            // never on top of a successful tick.
            if ((await box.getAttribute('aria-checked')) !== 'true') {
                await this.page.evaluate((idx) => {
                    const d = [...document.querySelectorAll('[role=dialog]')]
                        .filter(e => e.offsetWidth > 100)[0];
                    const cb = d && d.querySelectorAll('[role=checkbox]')[idx];
                    if (cb) cb.click();
                }, i);
                await this.page.waitForTimeout(900);
            }
        }

        const ready = await confirmEnabled();
        console.log(`[Auction] confirm enabled = ${ready}`);
        if (!ready) throw new Error('Convert to Auction stayed disabled — no line item could be selected');


        const resp = this.page.waitForResponse(
            r => /auction/i.test(r.url()) && r.request().method() !== 'GET',
            { timeout: 60000 },
        ).catch(() => null);

        const confirm = dialog.getByRole('button', { name: /^Convert to Auction$/i }).first();
        await confirm.waitFor({ state: 'visible', timeout: 120000 });
        await confirm.click({ timeout: 120000 });
        const r = await resp;
        await this.page.waitForTimeout(4000);
        return r ? r.status() : null;
    }

    /** All RFX rows on the first listing page whose Status is in `statuses`. */
    async listRfxByStatus(statuses, baseUrl) {
        await this.page.goto(`${baseUrl}/quote-requests`, { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForFunction(
            () => document.querySelectorAll('tbody tr').length > 0,
            null, { timeout: 120000 },
        );
        await this.page.waitForTimeout(1200);
        return this.page.evaluate((wanted) => {
            const ths = [...document.querySelectorAll('th')].map(t => (t.textContent || '').trim());
            const si = ths.indexOf('Status');
            const out = [];
            for (const r of [...document.querySelectorAll('tbody tr')]) {
                const tds = r.querySelectorAll('td');
                const st = ((tds[si] || {}).textContent || '').trim();
                const a = r.querySelector('a');
                if (wanted.includes(st) && a) {
                    out.push({ code: ((tds[0] || {}).textContent || '').trim(), href: a.getAttribute('href'), status: st });
                }
            }
            return out;
        }, statuses);
    }

    // ── RFX clone → 2 suppliers → quote both → foreclose (sheet scenario 32) ──
    //
    // QA (2026-09-01) asked for scenario 32 to run on data it creates itself
    // rather than hunting for an already-foreclosed RFX, so the test cannot
    // silently skip when UAT happens to hold none.

    /** addSourcingSupplier, but for an explicitly named supplier. */
    async addSourcingSupplierNamed(name) {
        // Do NOT expandSourcingSections() here: on the clone form that TOGGLES
        // the already-open sections shut and hides the date fields. Just scroll
        // the Add Supplier control into view.
        const addBtn = this.page.locator(`xpath=${L.sourcingAddSupplierBtn}`).first();
        await addBtn.waitFor({ state: 'visible', timeout: 120000 });
        await addBtn.scrollIntoViewIfNeeded();
        await addBtn.click();

        const search = this.page.locator(`xpath=${L.sourcingSupplierSearch}`).first();
        await search.waitFor({ state: 'visible', timeout: 120000 });
        await search.fill(name);
        await this.page.waitForTimeout(2000);

        const option = this.page.locator(`xpath=${L.sourcingSupplierOption(name)}`).first();
        await option.waitFor({ state: 'visible', timeout: 120000 });
        await option.click();

        const submit = this.page.locator(`xpath=${L.sourcingSupplierPopupSubmit}`).first();
        await submit.waitFor({ state: 'visible', timeout: 120000 });
        await submit.click();
        await this.page.waitForTimeout(2000);
        console.log(`[Sourcing] Supplier "${name}" added`);
    }

    /** How many supplier rows still offer "Submit Quote". */
    async countPendingQuotes() {
        return this.page.locator(`xpath=${L.rfxSubmitQuoteBtn}`).count();
    }

    /** Surrogate-quote whichever supplier row is next in line. */
    async quoteNextSupplier(data) {
        await this.clickSupplierSubmitQuote();
        await this.clickCommercialQuoteOption();
        await this.selectQuotePreferredCurrency(data);
        await this.fillQuoteUnitRate(data);
        await this.submitQuote();
        await this.page.waitForTimeout(2500);
    }

    /**
     * More → Clone on the RFX currently open, fill the bid dates the clone
     * does not carry over, add `extraSupplier`, and submit.
     * Returns the cloned RFX's overview URL.
     */
    async cloneRfxAddSupplierAndSubmit(data, extraSupplier) {
        await this.clickV4MenuItem('Clone');
        await this.page.waitForURL(/\/quote-requests\/\d+\/clone/, { timeout: 120000 });
        await this.page.waitForTimeout(5000);

        // The clone drops the BID dates (the originals are in the past) but
        // carries the expected delivery date on the line items, so that field
        // is not always rendered on the clone form — treat it as optional
        // rather than failing the whole flow on a field the clone did not need.
        await this.fillSourcingCommercialBidDueDate(data);
        await this.fillSourcingTechnicalBidDueDate(data);
        await this.fillSourcingExpectedDeliveryDate(data)
            .catch(() => console.log('[Sourcing] Expected Delivery Date not present on clone — carried over'));

        await this.addSourcingSupplierNamed(extraSupplier);

        // submitSourcingEvent already handles the Process Request popup. Do NOT
        // wait for an /overview URL here: the clone can land on a different
        // route and the wait then burns 60s before failing on a submit that
        // actually succeeded. Settle, then report wherever it landed.
        await this.submitSourcingEvent();
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
        await this.page.waitForTimeout(6000);
        const url = this.page.url();
        console.log(`[Sourcing] Clone landed on ${url}`);
        return url;
    }

    /**
     * Clone the RFX currently open, unchanged apart from the bid dates (the clone
     * drops them), and submit it. Leaves the page on the new RFX; returns its URL.
     */
    async cloneRfxAndSubmit(data) {
        await this.clickV4MenuItem('Clone');
        await this.page.waitForURL(/\/quote-requests\/\d+\/clone/, { timeout: 120000 });
        await this.page.waitForTimeout(5000);
        await this.fillSourcingCommercialBidDueDate(data);
        await this.fillSourcingTechnicalBidDueDate(data);
        await this.submitSourcingEvent();
        await this.page.waitForURL(u => /\/quote-requests\/\d+/.test(u.pathname) && !/\/clone/.test(u.pathname), { timeout: 120000 });
        await this.waitForCappDetailLoaded('RFX clone');
        console.log(`[Sourcing] clone submitted → ${this.page.url()}`);
        return this.page.url();
    }

    /**
     * More → Reassign Workflow Approver → `approver` → reason → Reassign, when the
     * app must refuse it. Returns every message shown (a toast can vanish quickly,
     * so text is collected from the click on, not read once at the end).
     */
    async reassignApproverExpectingRefusal(approver, reason) {
        await this.waitForCappDetailLoaded('Reassign');
        await this.clickV4MenuItem('Reassign Workflow Approver');
        const picker = this.page.locator(`xpath=${L.reassignUserDropdown}`).first();
        await picker.waitFor({ state: 'visible', timeout: 120000 });
        await this._quiet('reassign dialog');
        await picker.click();
        await this.page.locator(`[data-value="${approver}"]`).first().click({ timeout: 120000 });
        await this.page.locator(`xpath=${L.reassignReasonField}`).first().fill(reason);

        await this.page.evaluate(() => {
            const seen = window.__messages = new Set();
            const sel = '[data-sonner-toast], [role="alert"], [role="status"], [role="alertdialog"], [class*="toast" i]';
            const grab = () => document.querySelectorAll(sel).forEach(e => {
                const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
                if (t) seen.add(t);
            });
            new MutationObserver(grab).observe(document.body, { childList: true, subtree: true, characterData: true });
        });
        await this.page.locator(`xpath=${L.reassignSubmitBtn}`).first().click();
        await this.page.waitForFunction(() => window.__messages.size > 0, null, { timeout: 60000 }).catch(() => {});
        await this.page.waitForTimeout(1500);
        const messages = await this.page.evaluate(() => [...window.__messages]);
        console.log(`[Reassign] messages after Reassign: ${JSON.stringify(messages)}`);
        return messages;
    }

    // ── Double-submit protection (sheet scenario 113) ─────────────────────────

    /**
     * Submit a filled CXO create form, clicking the workflow popup's Submit
     * TWICE in quick succession, and report every create request the app made.
     *
     * A user double-clicking must not produce two transactions. Counting the
     * POSTs is the only reliable way to see that: the UI shows one overview
     * either way, so a duplicate would be silently created behind it.
     *
     * Returns EVERY non-GET call so the caller can both assert and diagnose.
     * The create itself is `POST /api/capp/v4/transactions/` — verified live
     * 2026-09-01. The submit also fires budget-items/validate-items and
     * workflow/stages/eligible-users, which are NOT creates; counting all
     * non-GET traffic would report a passing app as broken.
     */
    async submitCxoTwiceAndCountCreates() {
        const calls = [];
        const listener = (resp) => {
            const req = resp.request();
            if (req.method() !== 'GET') {
                calls.push({ method: req.method(), url: resp.url(), status: resp.status() });
            }
        };
        this.page.on('response', listener);

        await this.page.locator(L.submitBtn).first().click();
        await this.page.waitForTimeout(2000);

        const popupSubmit = this.page.locator(
            'div[role="dialog"] button:has-text("Submit"), [class*="modal"] button:has-text("Submit"), [class*="dialog"] button:has-text("Submit")',
        ).first();

        if (await popupSubmit.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
            // Two clicks as fast as the page allows — the second is the one a
            // real double-click would land.
            await popupSubmit.click({ timeout: 15000 }).catch(() => {});
            await popupSubmit.click({ timeout: 3000 }).catch(() => {});
        }

        await this.page.waitForTimeout(8000);
        this.page.off('response', listener);
        return calls;
    }

    // ── RFX Extend Deadline (sheet scenario 36) ───────────────────────────────
    //
    // Quoting closes when the Quote Deadline passes: the supplier row then shows
    // neither "Submit Quote" nor "Update Quote". Extending the deadline reopens
    // it. Verified live 2026-09-02 on RFX-26-233 — deadline 2026-08-31 (past),
    // no quote action; after extending to 2026-09-25 the row offered
    // "Update Quote" again.
    //
    // The dialog carries TWO date triggers whose label is their current value,
    // and Update stays disabled until a date really changes. The calendar itself
    // renders in a Radix popper OUTSIDE the dialog, and it opens on the CURRENT
    // MONTH regardless of the deadline being months away — days before today are
    // disabled, everything from today on (including dates EARLIER than the
    // current deadline) is selectable.

    /** The Quote Deadline printed in the RFX header, e.g. "2026-09-25, 05:44 PM". */
    async readRfxQuoteDeadline() {
        return this.page.evaluate(() => {
            const t = [...document.body.innerText.split('\n')].map(x => x.trim()).filter(Boolean);
            const i = t.findIndex(x => /^Quote Deadline:$/.test(x));
            return i === -1 ? null : t[i + 1];
        });
    }

    /** How many supplier rows still offer a quote action (Submit or Update). */
    async countRfxQuoteActions() {
        return this.page.locator(`xpath=${L.rfxQuoteActionBtn}`).count();
    }

    /** Foreclosed RFXs lose "Foreclose" from More and gain "Convert to Auction". */
    async isRfxForeclosed() {
        await this.openV4MoreMenu();
        const items = await this.getV4MoreMenuItems();
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.waitForTimeout(800);
        return !items.some(t => /^Foreclose$/i.test(t.trim()));
    }

    /**
     * Extend both deadlines to `day` of the month the calendar opens on, then
     * submit with `remarks`. Returns the HTTP status of the save — the app shows
     * no toast, so the API call is the only reliable signal.
     */
    async extendRfxDeadline(day, remarks = 'Extended by automation') {
        await this.page.locator(`xpath=${L.rfxExtendDeadlineBtn}`).first().click();
        await this.page.waitForTimeout(3000);

        const dateBtns = this.page.locator(`xpath=${L.extendDeadlineDateBtns}`);
        const n = await dateBtns.count();
        if (!n) throw new Error('Extend Deadlines dialog exposed no date triggers');

        for (let i = 0; i < n; i++) {
            await dateBtns.nth(i).click();
            await this.page.waitForTimeout(1800);

            // `.last()` because the leading greyed-out days of the previous month
            // repeat the same numbers as the tail of this one.
            const cell = this.page.locator(`xpath=${L.datePickerDay(day)}`).last();
            await cell.waitFor({ state: 'visible', timeout: 120000 });
            if (await cell.isDisabled()) throw new Error(`day ${day} is not selectable`);
            await cell.click();
            await this.page.waitForTimeout(1500);

            // The popper overlays the dialog — leaving it open swallows the next
            // date-trigger click (full run 2026-10-06: its month nav intercepted
            // the 2nd trigger for 30s) or the Update click. Escape, then CONFIRM it
            // closed, retrying, instead of assuming one Escape did it.
            const popper = this.page.locator(`xpath=${L.datePickerPopper}`).filter({ visible: true });
            for (let k = 0; k < 3 && await popper.count(); k++) {
                await this.page.keyboard.press('Escape');
                await popper.first().waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
            }
            if (await popper.count()) throw new Error('the date picker did not close after 3 Escapes');
            await this.page.waitForTimeout(500);
        }

        await this.page.locator(`xpath=${L.extendDeadlineRemarks}`).first().fill(remarks);
        await this.page.waitForTimeout(500);

        const update = this.page.locator(`xpath=${L.extendDeadlineUpdateBtn}`).first();
        if (await update.isDisabled()) throw new Error('Update stayed disabled — no deadline change registered');

        const saved = this.page.waitForResponse(
            r => /update-deadlines-for-quote/.test(r.url()) && r.request().method() === 'POST',
            { timeout: 120000 },
        );
        await update.click();
        const resp = await saved;
        const status = resp.status();
        console.log(`[RFX] update-deadlines-for-quote → ${status} ${(await resp.text().catch(() => '')).slice(0, 120)}`);
        await this.page.waitForTimeout(6000);
        return status;
    }


    // ── RFX Evaluation (sheet scenario 35) ────────────────────────────────────
    //
    // QA (2026-09-02): the Evaluation is added DURING the Intake → RFX
    // conversion; the supplier then answers that section while quoting, and only
    // after the quote + foreclose can the evaluator score the answers.
    //
    // The Create Evaluation dialog is identical on the conversion page and on an
    // RFX that has not been quoted yet: an #label input and four Radix
    // comboboxes in a FIXED ORDER — Section, Assigned Users, Rating Type,
    // Approval Type. Each combobox's visible text is its current value, so after
    // the first pick it can no longer be found by its placeholder; index is the
    // only stable handle. Do NOT press Escape after choosing: a single-select
    // closes itself, and the stray Escape closes the whole dialog with it.

    /** Close a dropdown popper still hanging over the dialog, if there is one. */
    async _closeStrayPopper() {
        if (await this.page.locator('[data-radix-popper-content-wrapper]').count() > 0) {
            await this.page.keyboard.press('Escape');
            await this.page.waitForTimeout(900);
        }
    }

    /** Choose `text` in the `idx`-th combobox of the Create Evaluation dialog. */
    async _pickEvaluationOption(idx, text) {
        // The Assigned Users control is a MULTI-select: its cmdk popper stays
        // open after a pick and then intercepts the click on the next trigger.
        // It is a Radix popper, not a [role=listbox], so that is what to look
        // for. One Escape closes just the popper; a second would close the whole
        // dialog, so never send it blind.
        await this._closeStrayPopper();
        const combo = this.page.locator(`xpath=${L.evalCombos}`).nth(idx);
        await combo.waitFor({ state: 'visible', timeout: 120000 });
        await combo.click();
        await this.page.waitForTimeout(1800);

        const option = this.page.locator('[role="option"]').filter({ hasText: text }).first();
        if (!await option.count()) {
            const all = await this.page.locator('[role="option"]').allInnerTexts();
            throw new Error(`Evaluation option "${text}" not offered — got ${JSON.stringify(all)}`);
        }
        await option.click();
        await this.page.waitForTimeout(1800);
    }

    /**
     * Add an Evaluation from the conversion page / RFX overview.
     * Returns the label used, so the test can find the card again later.
     */
    async addRfxEvaluation({ label, section, evaluator, ratingType = 'Rating', approvalType = 'Any Approver' }) {
        const addBtn = this.page.locator(`xpath=${L.rfxAddEvaluationBtn}`).first();
        await addBtn.scrollIntoViewIfNeeded();
        await addBtn.click();
        await this.page.waitForTimeout(3500);
        await expect(this.page.locator(`xpath=${L.evalCreateDialog}`).first()).toBeVisible({ timeout: 120000 });

        await this.page.locator(`xpath=${L.evalLabelInput}`).first().fill(label);
        await this._pickEvaluationOption(0, section);
        await this._pickEvaluationOption(1, evaluator);
        await this._pickEvaluationOption(2, ratingType);
        await this._pickEvaluationOption(3, approvalType);

        await this._closeStrayPopper();

        const create = this.page.locator(`xpath=${L.evalCreateBtn}`).first();
        await create.click();
        await this.page.waitForTimeout(4000);
        console.log(`[Eval] Created evaluation "${label}" on section "${section}" (${ratingType} / ${approvalType} / ${evaluator})`);
        return label;
    }


    // ── Quote form — questionnaire (sheet scenario 35, step 3) ────────────────
    //
    // Every question in a Technical section renders as a Radix combobox reading
    // "Select an option", with Yes / No behind it. Verified live 2026-09-02 on
    // RFX-26-220: 4 questions across "RFP T&C - Letter of Commitment" and
    // "Delivery Lead Time - Letter of Commitment", all answered by this loop.
    //
    // They must be answered before the quote is submitted — an unanswered
    // section leaves nothing for the evaluator to score afterwards.

    /** Answer every unanswered question on the quote form. Returns the count. */
    async answerQuoteQuestions(answer = 'Yes') {
        let answered = 0;
        for (let guard = 0; guard < 20; guard++) {
            const open = this.page.locator('button[role="combobox"]', { hasText: /^Select an option$/ });
            if (!await open.count()) break;

            const first = open.first();
            await first.scrollIntoViewIfNeeded();
            await first.click();
            await this.page.waitForTimeout(1500);

            const choice = this.page.locator('[role="option"]', { hasText: new RegExp(`^${answer}$`) }).first();
            if (await choice.count()) {
                await choice.click();
                answered++;
            } else {
                // Not a Yes/No question — leave it and stop, rather than looping
                // forever on a control this helper cannot fill.
                await this.page.keyboard.press('Escape');
                break;
            }
            await this.page.waitForTimeout(1500);
        }
        console.log(`[Quote] Answered ${answered} question(s) with "${answer}"`);
        return answered;
    }

    // ── Evaluations tab — scoring (sheet scenario 35, steps 5-6) ──────────────
    //
    // Confirmed by QA and reproduced live 2026-09-02 on RFX-26-236:
    //   expand the card → Evaluate → for EACH answer: hover it, click the star,
    //   type a reason, click that answer's tick → then the tick on the header
    //   line beside the evaluation name, which submits the whole thing.
    //
    // The mechanics that make this hard to drive, all learned the hard way:
    //  · The stars EXIST ONLY WHILE THE ANSWER CELL IS HOVERED and are rendered
    //    in an overlay, so they have to be read off the page after the hover
    //    rather than located inside the cell.
    //  · The widget tracks pointer MOVEMENT — glide across the stars before
    //    clicking; a teleporting click can be ignored.
    //  · Per-answer ticks save NOTHING to the server. The ratings are held in
    //    the browser and the header tick POSTs them in one go to
    //    /quote-requests/<id>/evaluations/<evalId>. Watching for a request after
    //    each answer is therefore misleading.
    //  · A scored answer STILL SHOWS ITS ANSWER TEXT ("Yes"), so "which answers
    //    are left" cannot be read from the text — that mistake made an earlier
    //    version re-rate row 1 forever and never reach rows 2 and 3, leaving the
    //    header tick with an incomplete evaluation to submit, which it ignores.
    //    Iterate the table rows BY INDEX; the marker for an already-scored
    //    answer is a `lucide-user-round-check` icon in the cell.
    //  · The comment popover overlaps the row below and hides its text, which is
    //    another reason not to count by text.
    //
    // Once submitted: status → Completed, every answer cell turns green
    // (background rgb(230,243,229), text rgb(3,135,0)) and picks up the
    // user-round-check icon, and the Activity Log records
    // "Evaluation has been submitted by <user>".

    /** Expand the evaluation card with the given label. */
    async openEvaluationCard(label) {
        const card = this.page.locator('button').filter({ hasText: label }).first();
        await card.waitFor({ state: 'visible', timeout: 120000 });
        // Only click if it is collapsed — clicking an open card closes it.
        if (!await this.page.locator('table tbody tr').count()) {
            await card.click();
            await this.page.waitForTimeout(4000);
        }
    }

    /** The status chip printed next to an evaluation's label. */
    async readEvaluationStatus(label) {
        return this.page.evaluate((lbl) => {
            const t = document.body.innerText.split('\n').map(x => x.trim()).filter(Boolean);
            const i = t.indexOf(lbl);
            return i === -1 ? null : t[i + 1];
        }, label);
    }

    /**
     * Row indexes whose answer has NO rating saved against it.
     *
     * The only trustworthy marker is the `user-round-check` icon the app adds to
     * a scored cell (it also turns the cell green). Everything else lies:
     *  · the answer TEXT ("Yes") stays put whether the row is scored or not, and
     *  · hovering an UNSCORED row still renders all five stars filled — verified
     *    on RFX-26-235, whose answer 1 has no rating at all yet hovers "FFFFF".
     */
    async _unscoredRowIndexes() {
        return this.page.evaluate(() => {
            const out = [];
            [...document.querySelectorAll('table tbody tr')].forEach((r, i) => {
                const tds = [...r.querySelectorAll('td')];
                if (!tds.length) return;
                if (!tds[tds.length - 1].querySelector('svg.lucide-user-round-check')) out.push(i);
            });
            return out;
        });
    }

    /** Answer cells the app has painted green, i.e. the ones that were scored. */
    async countGreenAnswers() {
        return this.page.evaluate(() => [...document.querySelectorAll('table tbody tr')]
            .filter(r => {
                const tds = [...r.querySelectorAll('td')];
                if (!tds.length) return false;
                const m = getComputedStyle(tds[tds.length - 1]).backgroundColor
                    .match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
                if (!m) return false;
                const [r0, g0, b0] = [+m[1], +m[2], +m[3]];
                return g0 > r0 && g0 > b0;          // a green tint, whatever the exact shade
            }).length);
    }

    /** Put the card into scoring mode. Reads "Re-evaluate" once it has a score. */
    async _enterScoringMode() {
        const btn = this.page.getByRole('button', { name: /^(Re-)?evaluate$/i }).first();
        if (await btn.count()) {
            await btn.click();
            await this.page.waitForTimeout(6000);
            return true;
        }
        return false;
    }

    /**
     * Rate ONE answer row. Returns true only once the star click is confirmed.
     *
     * The confirmation is the comment popover: it opens if and only if the star
     * actually registered. Without that check a swallowed first click passes
     * silently, the header tick then submits an incomplete set, and the
     * evaluation lands on "Partially Completed" — exactly what happened to
     * answer 1 of RFX-26-235 on 2026-09-02.
     */
    async _rateAnswerRow(rowIndex, stars, reason) {
        for (let attempt = 1; attempt <= 3; attempt++) {
            const tds = this.page.locator('xpath=//table//tbody/tr').nth(rowIndex).locator('td');
            const cell = tds.nth(await tds.count() - 1);
            await cell.scrollIntoViewIfNeeded();
            const box = await cell.boundingBox();
            if (!box) return false;

            // Approach from off-cell so the hover is a real enter event, then
            // hover the answer text rather than the cell centre (the centre sits
            // under the star overlay itself).
            await this.page.mouse.move(10, 10);
            await this.page.waitForTimeout(500);
            await this.page.mouse.move(box.x + 25, box.y + box.height / 2);
            await this.page.waitForTimeout(2000);

            // Keep only the stars belonging to THIS row — the overlay is drawn
            // outside the <td>, so an unrelated row's strip would otherwise do.
            const starBoxes = await this.page.evaluate(({ top, bottom }) =>
                [...document.querySelectorAll('svg.lucide-star')]
                    .map(s => { const r = s.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })
                    .filter(p => p.y >= top && p.y <= bottom),
                { top: box.y - 10, bottom: box.y + box.height + 10 });

            if (starBoxes.length < stars) {
                console.log(`[Eval] row ${rowIndex + 1}: only ${starBoxes.length} stars on hover (try ${attempt})`);
                continue;
            }

            for (const s of starBoxes) {
                await this.page.mouse.move(s.x, s.y);
                await this.page.waitForTimeout(150);
            }
            await this.page.mouse.click(starBoxes[stars - 1].x, starBoxes[stars - 1].y);

            const comment = this.page.getByPlaceholder('Leave a comment...').first();
            const opened = await comment.waitFor({ state: 'visible', timeout: 8000 })
                .then(() => true).catch(() => false);
            if (!opened) {
                console.log(`[Eval] row ${rowIndex + 1}: star click did not take (try ${attempt})`);
                await this.page.keyboard.press('Escape').catch(() => {});
                await this.page.waitForTimeout(1200);
                continue;
            }

            const cb = await comment.boundingBox();
            await this.page.mouse.click(cb.x + 40, cb.y + cb.height / 2);
            await waitForEditorFocus(this.page);
            await this.page.keyboard.type(`${reason} (answer ${rowIndex + 1})`);
            await this.page.waitForTimeout(700);

            const tick = await this._tickBelowHeader();
            if (!tick) {
                console.log(`[Eval] row ${rowIndex + 1}: no confirm tick (try ${attempt})`);
                continue;
            }
            await this.page.mouse.click(tick.x, tick.y);
            await this.page.waitForTimeout(3000);
            console.log(`[Eval] row ${rowIndex + 1} rated ${stars}/5`);
            return true;
        }
        return false;
    }

    /**
     * Score every answer of `label` and submit. Self-healing: after the header
     * tick it RELOADS and re-reads which answers the server actually kept, and
     * rates any that were dropped, up to `passes` times. That is what stops a
     * single swallowed click leaving the evaluation "Partially Completed".
     */
    async evaluateRfxEvaluation(label, { stars = 5, reason = 'Rated by automation', passes = 3 } = {}) {
        let saveStatus = null;
        let scored = 0;
        let missedRows = [];

        for (let pass = 1; pass <= passes; pass++) {
            await this.openEvaluationCard(label);

            const pending = await this._unscoredRowIndexes();
            const total = await this.page.locator('table tbody tr').count();
            console.log(`[Eval] pass ${pass}: ${pending.length} of ${total} answer(s) unscored`);
            if (!pending.length) break;

            await this._enterScoringMode();

            missedRows = [];
            for (const rowIndex of pending) {
                if (await this._rateAnswerRow(rowIndex, stars, reason)) scored++;
                else missedRows.push(rowIndex + 1);
            }
            if (missedRows.length) {
                console.log(`[Eval] pass ${pass}: could not rate answer(s) ${JSON.stringify(missedRows)}`);
            }

            const header = await this._tickOnHeaderLine();
            if (header) {
                const saved = this.page.waitForResponse(
                    r => /\/evaluations\/\d+/.test(r.url()) && r.request().method() !== 'GET',
                    { timeout: 60000 },
                ).catch(() => null);
                await this.page.mouse.click(header.x, header.y);
                const resp = await saved;
                if (resp) saveStatus = resp.status();
                await this.page.waitForTimeout(7000);
            }

            // Re-read the truth from the server before deciding to stop.
            await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
            await this.page.waitForTimeout(8000);
        }

        await this.openEvaluationCard(label);
        const result = {
            scored,
            saveStatus,
            missedRows,
            unscored: (await this._unscoredRowIndexes()).map(i => i + 1),
            status: await this.readEvaluationStatus(label),
            greenAnswers: await this.countGreenAnswers(),
            totalAnswers: await this.page.locator('table tbody tr').count(),
        };
        console.log(`[Eval] ${JSON.stringify(result)}`);
        return result;
    }

    /** The tick inside an answer's rating popover (below the card header). */
    async _tickBelowHeader() {
        return this.page.evaluate(() => {
            const b = [...document.querySelectorAll('button')]
                .filter(x => x.querySelector('svg.lucide-check') && x.getBoundingClientRect().y > 340);
            if (!b.length) return null;
            const r = b[b.length - 1].getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
    }

    /** The tick on the evaluation's header line — submits the evaluation. */
    async _tickOnHeaderLine() {
        return this.page.evaluate(() => {
            const b = [...document.querySelectorAll('button')].filter(x =>
                x.querySelector('svg.lucide-check')
                && x.getBoundingClientRect().y < 340
                && x.getBoundingClientRect().x > 1000);
            if (!b.length) return null;
            const r = b[0].getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
    }

    /** Lines of the RFX Activity Log panel. */
    async readRfxActivityTimeline() {
        await this.openActivityLogPanel();
        const lines = await this.page.locator(`xpath=${L.activityLogPanel}`).first().innerText();
        await this.closeActivityLogPanel();
        return lines.split('\n').map(s => s.trim()).filter(Boolean);
    }


    // ── RFX — Cancel after foreclosure (sheet scenario 98) ────────────────────
    //
    // A foreclosed RFX keeps "Cancel" in its More menu (verified live 2026-09-02:
    // a foreclosed RFX offers Audit Logs · Amend · Workflow Stages · Clone ·
    // Regenerate/Download Document · Convert to Auction · Reassign User · Cancel,
    // with Foreclose gone). The dialog is the same reason + Submit shape as
    // Foreclose.

    /** Is this RFX foreclosed? Foreclosed ones lose "Foreclose" from More. */
    async rfxOffersForeclose() {
        const moreBtn = this.page.locator(`xpath=${L.rfxMoreBtn}`).first();
        await moreBtn.waitFor({ state: 'visible', timeout: 120000 });
        await moreBtn.click();
        await this.page.waitForTimeout(1500);
        const items = (await this.page.locator('[role="menuitem"]').allInnerTexts())
            .map(t => t.trim());
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.waitForTimeout(700);
        return { items, hasForeclose: items.some(t => /^Foreclose$/i.test(t)) };
    }

    /** More → Cancel → reason → Submit. Returns the menu items seen. */
    async cancelRfx(reason = 'Cancelled by automation') {
        const moreBtn = this.page.locator(`xpath=${L.rfxMoreBtn}`).first();
        await moreBtn.waitFor({ state: 'visible', timeout: 120000 });
        await moreBtn.click();
        await this.page.waitForTimeout(1500);

        const cancel = this.page.locator(`xpath=${L.rfxCancelOption}`).first();
        await cancel.waitFor({ state: 'visible', timeout: 120000 });
        await cancel.click();
        await this.page.waitForTimeout(2500);

        const field = this.page.locator(`xpath=${L.rfxForecloseReasonField}`).first();
        await field.waitFor({ state: 'visible', timeout: 120000 });
        await field.fill(reason);
        await this.page.waitForTimeout(600);

        const submit = this.page.locator(`xpath=${L.rfxForecloseSubmitBtn}`).first();
        await submit.click();
        console.log('[RFX] Cancel submitted');
        await this.page.waitForTimeout(6000);
    }

    /** The status chip in the RFX header. */
    async readRfxStatus() {
        return this.page.evaluate(() => {
            const t = document.body.innerText.split('\n').map(s => s.trim()).filter(Boolean);
            const i = t.findIndex(x => /^RFX-\d/.test(x));
            return i === -1 ? null : t[i + 1];
        });
    }


    // ═════════════════════════════════════════════════════════════════════════
    // SCENARIO 58 — tax at the supplier review stage, qty change at the CAPP
    // review stage, and what that does to the workflow.
    //
    // Flow: SAPP creates a PO invoice at qty 70 -> CAPP supplier review adds an
    // 18% line-item tax -> submit triggers the CAPP workflow -> at the CAPP
    // review stage the qty is raised 70 -> 100 -> submit must REJECT the
    // in-flight workflow and start a fresh one.
    // ═════════════════════════════════════════════════════════════════════════

    /** Current qty in the invoice line-item grid, digits only ("70.000" -> "70").
     *  Used to prove the 70 survived Item Matching before the tax is added — the
     *  match step can push the GRN's own qty back into the row. */
    async readInvoiceLineQty() {
        const cell = this.page.locator(`xpath=${L.invoiceQtyCell}`).first();
        if (!await cell.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) return null;
        const txt = (await cell.textContent().catch(() => '')) ?? '';
        const m = txt.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
        return m ? String(parseFloat(m[0])) : '';
    }

    /** Pick a tax from the line-item TAX dropdown (col-id line_items_tax).
     *  `needle` matches the option text, so '18' picks whatever the tenant calls
     *  its 18% code. The editor is a portal-rendered select, so the option is
     *  matched in the open dropdown rather than inside the cell; a double-click
     *  opens it, with a single click as the fallback because AG cell editors
     *  differ by column type. Verified by reading the tax and net-tax-% cells
     *  back — a silent no-op here would leave nothing for the workflow assertion
     *  to observe and fail far from the cause. */
    /** Every col-id in line-item row 0 with the text it displays. The invoice grid
     *  has more tax-ish columns than the sheet implies (tax, net_tax_percentage,
     *  tax_value), so when a pick does not show up this says exactly which column
     *  moved instead of guessing. */
    async readInvoiceRow0Cells() {
        return await this.page.evaluate(() => {
            const row = document.querySelector("[role='grid'] .ag-row[row-index='0']")
                     || document.querySelector("[role='grid'] [row-index='0']");
            if (!row) return null;
            const out = {};
            row.querySelectorAll('[col-id]').forEach(c => {
                out[c.getAttribute('col-id')] = (c.textContent || '').replace(/\s+/g, ' ').trim();
            });
            return out;
        });
    }

    /** Full structure of every line-item grid on the page: its header texts and,
     *  per AG container (pinned-left / center / pinned-right), the row-0 cells keyed
     *  by col-id. Needed because this grid PINS columns: row-index 0 exists once per
     *  container, so a single "row 0" read returns only the pinned slice (observed
     *  2026-09-16: just ag-Grid-AutoColumn + line_items_product, with quantity and
     *  tax living in the centre container). */
    async readInvoiceGrids() {
        return await this.page.evaluate(() => {
            const grids = [...document.querySelectorAll("[role='grid']")];
            return grids.map((g, gi) => {
                const headers = [...g.querySelectorAll("[role='columnheader']")]
                    .map(h => (h.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
                const containers = ['.ag-pinned-left-cols-container',
                                    '.ag-center-cols-container',
                                    '.ag-pinned-right-cols-container'];
                const parts = {};
                for (const sel of containers) {
                    const c = g.querySelector(sel);
                    if (!c) continue;
                    const row = c.querySelector("[row-index='0']");
                    if (!row) continue;
                    const cells = {};
                    row.querySelectorAll('[col-id]').forEach(cell => {
                        cells[cell.getAttribute('col-id')] =
                            (cell.textContent || '').replace(/\s+/g, ' ').trim();
                    });
                    parts[sel.replace('.ag-', '').replace('-cols-container', '')] = cells;
                }
                if (!Object.keys(parts).length) {
                    const row = g.querySelector("[row-index='0']");
                    if (row) {
                        const cells = {};
                        row.querySelectorAll('[col-id]').forEach(cell => {
                            cells[cell.getAttribute('col-id')] =
                                (cell.textContent || '').replace(/\s+/g, ' ').trim();
                        });
                        parts.unpinned = cells;
                    }
                }
                return { grid: gi, headers, parts };
            });
        });
    }

    /** Open the line-item tax cell's editor and report what it actually is: the
     *  cell's own markup plus every dropdown portal now on screen with its options.
     *  The tax column is the one field on this grid whose editor type was never
     *  established, and an unscoped option match can silently click a list that
     *  belongs to some other control. */
    async probeTaxEditor(tag = 'S58-PROBE') {
        const cell = this.page.locator(
            ".ag-center-cols-container [row-index='0'] [col-id='line_items_tax']").first();
        await cell.scrollIntoViewIfNeeded().catch(() => {});
        const before = await cell.innerHTML().catch(() => '(no cell)');
        await cell.dblclick().catch(() => {});
        await this.page.waitForTimeout(1500);
        const info = await this.page.evaluate(() => {
            const vis = (e) => {
                const r = e.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
            };
            const cell = document.querySelector(
                ".ag-center-cols-container [row-index='0'] [col-id='line_items_tax']");
            const editors = cell
                ? [...cell.querySelectorAll('input, select, textarea, [contenteditable="true"], [role="combobox"]')]
                    .map(e => ({ tag: e.tagName, cls: e.className, role: e.getAttribute('role') || '',
                                 ph: e.getAttribute('placeholder') || '' }))
                : [];
            const portals = [...document.querySelectorAll(
                    '.ant-select-dropdown, [role="listbox"], .MuiPopover-root, .MuiMenu-root, .ag-popup')]
                .filter(vis)
                .map(d => ({
                    cls: d.className.slice(0, 120),
                    options: [...d.querySelectorAll(
                        '.ant-select-item-option, [role="option"], li, .ag-list-item')]
                        .map(o => (o.textContent || '').trim()).filter(Boolean).slice(0, 25),
                }));
            return { cellHtml: cell ? cell.innerHTML.slice(0, 600) : '(no cell)', editors, portals };
        });
        console.log(`[${tag}] tax cell BEFORE dblclick: ${JSON.stringify(before.slice(0, 300))}`);
        console.log(`[${tag}] tax editor probe → ${JSON.stringify(info, null, 1)}`);
        return info;
    }

    /** Put a tax on invoice line-item row 0.
     *
     *  The editor is an ant-select in MULTIPLE mode (probed live 2026-09-16:
     *  `ant-select-multiple ant-select-allow-clear ant-select-show-search`,
     *  identificationkey="line_items_tax", type="taxes"), and its options are
     *  "28%", "12%", "5%", "18%" plus several "exempt" entries.
     *
     *  Two consequences drove this implementation:
     *   - A multi-select does NOT close on pick, so the value only reaches the cell
     *     when the AG editor stops. Escape REVERTS it (the pick read back as "-" on
     *     the first attempt) and a click on the page background is absorbed by the
     *     dropdown overlay, so the commit is Tab, then a neighbouring cell as backup.
     *   - The option list must be scoped to the dropdown this cell opened. An
     *     unscoped `contains(.,'18')` can match a list belonging to some other
     *     control entirely, which looks like success and changes nothing. */
    async setInvoiceLineTax(needle = '18%', tag = 'S58') {
        const CELL   = ".ag-center-cols-container [row-index='0'] [col-id='line_items_tax']";
        const NEIGH  = ".ag-center-cols-container [row-index='0'] [col-id='line_items_uom']";
        const POPUP  = '.ant-select-dropdown:not(.ant-select-dropdown-hidden)';
        const cell   = this.page.locator(CELL).first();

        if (!await cell.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
            console.log(`[${tag}] tax cell (col-id line_items_tax) not on this grid — dumping`);
            console.log(`[${tag}] grids → ${JSON.stringify(await this.readInvoiceGrids())}`);
            throw new Error('[S58] Invoice line-item tax cell (line_items_tax) not found.');
        }

        const readTax = async () =>
            ((await cell.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();

        let picked = null;
        for (let attempt = 1; attempt <= 3 && !picked; attempt++) {
            await cell.scrollIntoViewIfNeeded().catch(() => {});
            await cell.dblclick().catch(() => {});
            await this.page.waitForTimeout(1200);

            const popup = this.page.locator(POPUP).first();
            if (!await popup.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                console.log(`[${tag}] tax dropdown did not open (attempt ${attempt})`);
                await this.page.keyboard.press('Tab').catch(() => {});
                continue;
            }

            // Exact option first ("18%"), then a contains fallback — "18" alone would
            // also match an id-like "13"/"14" entry in this list.
            const exact   = popup.locator('.ant-select-item-option', { hasText: new RegExp(`^\\s*${needle.replace('%', '\\%')}\\s*$`) }).first();
            const loose   = popup.locator('.ant-select-item-option', { hasText: needle }).first();
            const target  = (await exact.count().catch(() => 0)) ? exact : loose;

            if (!await target.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) {
                const offered = await popup.locator('.ant-select-item-option')
                    .allInnerTexts().catch(() => []);
                console.log(`[${tag}] "${needle}" not offered (attempt ${attempt}); `
                    + `options=${JSON.stringify(offered)}`);
                await this.page.keyboard.press('Tab').catch(() => {});
                continue;
            }
            picked = (await target.innerText().catch(() => '')).trim();
            await target.click();
            await this.page.waitForTimeout(1000);
        }
        if (!picked) {
            await this.probeTaxEditor(`${tag}-tax-fail`);
            throw new Error(`[S58] Could not pick a tax matching "${needle}".`);
        }

        // Commit. Tab closes the multi-select AND stops the AG editor; if the cell
        // still reads empty, clicking a neighbouring cell in the same grid is the
        // fallback that commits without leaving the grid.
        await this.page.keyboard.press('Tab').catch(() => {});
        await this.page.waitForTimeout(2000);
        let tax = await readTax();
        if (!tax || tax === '-') {
            console.log(`[${tag}] tax still "${tax}" after Tab — committing via a neighbour cell`);
            await this.page.locator(NEIGH).first().click().catch(() => {});
            await this.page.waitForTimeout(2000);
            tax = await readTax();
        }

        const row = await this.readInvoiceRow0Cells();
        const grids = await this.readInvoiceGrids();
        const centre = (grids?.[0]?.parts?.center) || {};
        console.log(`[${tag}] tax picked "${picked}" → tax cell="${tax}"`);
        console.log(`[${tag}] centre row → ${JSON.stringify(centre)}`);

        const landed = String(tax).includes(needle.replace('%', ''))
            || Object.entries(centre).some(([k, v]) =>
                   /tax/i.test(k) && v && v !== '-' && v.includes(needle.replace('%', '')));
        expect(landed,
            `the ${needle} tax was picked ("${picked}") but the row does not carry it — tax cell `
            + `reads "${tax}". Full centre row: ${JSON.stringify(centre)}. Nothing changed on the `
            + `invoice, so the workflow re-trigger this scenario checks would have no cause.`)
            .toBeTruthy();
        return { picked, tax, centre, row };
    }

    /** What the OLD-CAPP (v3) invoice page offers for viewing the approval
     *  workflow. openWorkflowStages() drives the v4 intake surface (More →
     *  Workflow Stages) and times out here, so the v3 entry point has to be found
     *  before the scenario-58 end-state can be asserted at all. */
    async probeWorkflowSurface(tag = 'S58-WF') {
        const info = await this.page.evaluate(() => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const buttons = [...document.querySelectorAll('button, [role="button"]')]
                .filter(vis).map(txt).filter(Boolean).slice(0, 60);
            const tabs = [...document.querySelectorAll('[role="tab"], .MuiTab-root, .ant-tabs-tab')]
                .filter(vis).map(txt).filter(Boolean).slice(0, 30);
            const workflowish = [...document.querySelectorAll('*')]
                .filter(e => !e.children.length && /workflow/i.test(txt(e)))
                .map(e => ({ text: txt(e).slice(0, 80), tag: e.tagName,
                             cls: (e.className || '').toString().slice(0, 60) }))
                .slice(0, 25);
            const runLabels = [...document.querySelectorAll('*')]
                .filter(e => !e.children.length && /^Workflow\s+\d+$/.test(txt(e)))
                .map(txt);
            return { url: location.href, buttons, tabs, workflowish, runLabels };
        });
        console.log(`[${tag}] workflow surface → ${JSON.stringify(info, null, 1)}`);

        // The v3 invoice page hides its approval history behind the Overview tab and
        // the More menu; dump both rather than assume either carries it.
        const dumpStageish = async (where) => {
            const found = await this.page.evaluate(() => {
                const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
                const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
                const KEY = /(stage|approv|rejected|\bactive\b|workflow|pending on|level)/i;
                return [...document.querySelectorAll('*')]
                    .filter(e => !e.children.length && vis(e) && KEY.test(txt(e)))
                    .map(txt).filter(t => t.length < 90)
                    .filter((t, i, arr) => arr.indexOf(t) === i)
                    .slice(0, 45);
            });
            console.log(`[${tag}] ${where} stage-ish text → ${JSON.stringify(found)}`);
        };
        await dumpStageish('current view');

        const more = this.page.locator(`xpath=${L.moreBtn}`).first();
        if (await more.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
            await more.click().catch(() => {});
            await this.page.waitForTimeout(1200);
            const items = await this.page
                .locator('[role="menuitem"], .MuiMenuItem-root, li[role="option"]')
                .allInnerTexts().catch(() => []);
            console.log(`[${tag}] More menu → ${JSON.stringify(items.map(x => x.trim()).filter(Boolean))}`);
            await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.waitForTimeout(600);
        }
        for (const tabName of ['Overview', 'Transactions']) {
            const tab = this.page.locator(`xpath=//*[@role='tab'][normalize-space(.)='${tabName}']`
                + ` | //button[normalize-space(.)='${tabName}']`).first();
            if (await tab.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
                await tab.click().catch(() => {});
                await this.page.waitForTimeout(2500);
                await dumpStageish(`${tabName} tab`);
            }
        }
        return info;
    }

    /** Exhaustive hunt for an invoice approval-history surface: scroll the page to
     *  trigger lazy sections, click every collapsed accordion/section header, then
     *  dump ALL section headers and every stage-ish string regardless of
     *  visibility. A visible-only probe called this absent once already, and a
     *  collapsed accordion is exactly what that misses. */
    async huntInvoiceWorkflowSurface(tag = 'S58-HUNT') {
        // Scroll to the bottom in steps so anything lazy mounts.
        for (let i = 0; i < 6; i++) {
            await this.page.evaluate(() => window.scrollBy(0, window.innerHeight));
            await this.page.waitForTimeout(700);
        }
        const headers = await this.page.evaluate(() => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            return [...document.querySelectorAll(
                'h1,h2,h3,h4,h5,h6,.MuiAccordionSummary-content,[class*="accordion"],'
                + '[class*="Accordion"],[class*="section-title"],[class*="panel-title"],'
                + '.ant-collapse-header,summary')]
                .map(txt).filter(t => t && t.length < 70)
                .filter((t, i, a) => a.indexOf(t) === i).slice(0, 60);
        });
        console.log(`[${tag}] section headers → ${JSON.stringify(headers)}`);

        // Click anything that looks collapsed.
        const clickable = this.page.locator(
            '.MuiAccordionSummary-root, .ant-collapse-header, [aria-expanded="false"], summary');
        const n = Math.min(await clickable.count().catch(() => 0), 25);
        console.log(`[${tag}] collapsed candidates: ${n}`);
        for (let i = 0; i < n; i++) {
            await clickable.nth(i).click({ timeout: 2500 }).catch(() => {});
            await this.page.waitForTimeout(350);
        }
        await this.page.waitForTimeout(2000);

        const found = await this.page.evaluate(() => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const all = [...document.querySelectorAll('*')].filter(e => !e.children.length);
            const runs = all.map(txt).filter(t => /^Workflow\s+\d+$/.test(t));
            const statuses = all.map(txt)
                .filter(t => /^(Active|Rejected|Completed|Inactive|Pending|Approved)$/i.test(t));
            const stageish = all.map(txt)
                .filter(t => /(stage|approval|rejected|workflow|pending on|level \d)/i.test(t))
                .filter(t => t.length < 90)
                .filter((t, i, a) => a.indexOf(t) === i).slice(0, 50);
            return { runs, statuses, stageish };
        });
        console.log(`[${tag}] after expanding → ${JSON.stringify(found, null, 1)}`);
        return found;
    }

    /** Dump EVERY clickable in the invoice header, including icon-only ones.
     *  The earlier probe mapped textContent and dropped empties, so an icon button
     *  ("See Workflow Stages", which QA confirmed sits beside Review) could not
     *  appear in its output at all. */
    async probeHeaderControls(tag = 'S58-HDR') {
        const info = await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            return [...document.querySelectorAll('button, [role="button"], a[class*="btn"], svg[class*="lucide"]')]
                .filter(vis)
                .map(e => {
                    const r = e.getBoundingClientRect();
                    const svg = e.querySelector('svg');
                    return {
                        tag: e.tagName,
                        text: txt(e).slice(0, 40),
                        aria: e.getAttribute('aria-label') || '',
                        title: e.getAttribute('title') || e.querySelector('[title]')?.getAttribute('title') || '',
                        dataTip: e.getAttribute('data-tooltip') || e.getAttribute('data-testid') || '',
                        cls: (e.className || '').toString().slice(0, 70),
                        svgCls: svg ? (svg.getAttribute('class') || '').slice(0, 60) : '',
                        xy: `${Math.round(r.x)},${Math.round(r.y)}`,
                    };
                })
                .filter(b => b.y !== undefined || true)
                .slice(0, 70);
        });
        console.log(`[${tag}] header controls → ${JSON.stringify(info, null, 1)}`);

        // The header icons carry no text, aria-label, title or svg class, so identify
        // them by their markup (img src / alt) and by hover tooltip.
        const icons = await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            return [...document.querySelectorAll('button')]
                .filter(vis)
                .filter(b => Math.abs(b.getBoundingClientRect().y - 74) < 30)
                .map(b => {
                    const r = b.getBoundingClientRect();
                    const img = b.querySelector('img');
                    return {
                        x: Math.round(r.x),
                        text: (b.textContent || '').trim().slice(0, 20),
                        imgAlt: img ? (img.getAttribute('alt') || '') : '',
                        imgSrc: img ? (img.getAttribute('src') || '').split('/').pop().slice(0, 60) : '',
                        html: b.innerHTML.replace(/\s+/g, ' ').slice(0, 160),
                    };
                });
        });
        console.log(`[${tag}] header row icons → ${JSON.stringify(icons, null, 1)}`);
        return { info, icons };
    }

    /** Hover each text-less header icon and report the tooltip it shows, so the
     *  "See Workflow Stages" control can be identified by what the app calls it
     *  rather than by screen position. */
    async identifyHeaderIcons(tag = 'S58-TIP') {
        const buttons = this.page.locator('button').filter({ hasText: /^$/ });
        const n = Math.min(await buttons.count().catch(() => 0), 30);
        const found = [];
        for (let i = 0; i < n; i++) {
            const b = buttons.nth(i);
            const box = await b.boundingBox().catch(() => null);
            if (!box || Math.abs(box.y - 74) > 30) continue;
            await b.hover().catch(() => {});
            await this.page.waitForTimeout(900);
            const tip = await this.page.evaluate(() => {
                const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
                const t = [...document.querySelectorAll(
                    '[role="tooltip"], .MuiTooltip-tooltip, .ant-tooltip-inner, [class*="tooltip"]')]
                    .filter(vis).map(e => (e.textContent || '').trim()).filter(Boolean);
                return t[0] || '';
            });
            found.push({ x: Math.round(box.x), tooltip: tip });
            console.log(`[${tag}] icon @x=${Math.round(box.x)} → tooltip ${JSON.stringify(tip)}`);
        }
        return found;
    }

    /** Open the invoice's "See Workflow Stages" panel (old-CAPP v3).
     *
     *  The control is an ICON-ONLY MUI button sitting between Review and More. It
     *  carries no text, aria-label, title or svg class, and its only distinctive
     *  classes are styled-component hashes (sc-ekulBa) that change on rebuild — so
     *  it is identified by its HOVER TOOLTIP, which is the app's own name for it.
     *  The button after Review in DOM order is tried first as the fast path. */
    async openInvoiceWorkflowStages(tag = 'S58-WF') {
        const headerIcons = this.page.locator('button').filter({ hasText: /^$/ });
        const n = Math.min(await headerIcons.count().catch(() => 0), 40);

        const tooltipOf = async (btn) => {
            await btn.hover().catch(() => {});
            await this.page.waitForTimeout(800);
            return await this.page.evaluate(() => {
                const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
                const t = [...document.querySelectorAll(
                    '[role="tooltip"], .MuiTooltip-tooltip, .ant-tooltip-inner, [class*="tooltip"]')]
                    .filter(vis).map(e => (e.textContent || '').trim()).filter(Boolean);
                return t[0] || '';
            });
        };

        let target = null, seen = [];
        for (let i = 0; i < n; i++) {
            const b = headerIcons.nth(i);
            const box = await b.boundingBox().catch(() => null);
            if (!box || box.y > 200) continue;          // header row only
            const tip = await tooltipOf(b);
            seen.push(`${Math.round(box.x)}:${tip || '-'}`);
            if (/workflow/i.test(tip)) { target = b; break; }
        }
        if (!target) {
            console.log(`[${tag}] no "See Workflow Stages" icon found; header icons → ${seen.join(', ')}`);
            throw new Error('[S58] "See Workflow Stages" control not found on the invoice header.');
        }
        await target.click();
        await this.page.waitForTimeout(3000);
        console.log(`[${tag}] opened See Workflow Stages`);
        return true;
    }

    /** Text of every visible leaf on the page — the basis for a before/after diff
     *  around a click, which is how a panel that renders inline (no dialog role) is
     *  located without guessing at its container class. */
    async _visibleLeafText() {
        return await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            return [...document.querySelectorAll('*')]
                .filter(e => !e.children.length && vis(e))
                .map(txt).filter(Boolean);
        });
    }

    /** Dump whatever the workflow-stages panel renders, so the stage rows and their
     *  status wording can be read before anything is asserted against them. */
    async dumpWorkflowPanel(tag = 'S58-WF') {
        const info = await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const panel = [...document.querySelectorAll(
                '[role="dialog"], .MuiDialog-root, .MuiDrawer-root, .ant-drawer, .ant-modal')]
                .filter(vis).pop();
            const scope = panel || document.body;
            const lines = [...scope.querySelectorAll('*')]
                .filter(e => !e.children.length && vis(e))
                .map(txt).filter(Boolean)
                .filter((t, i, a) => a.indexOf(t) === i)
                .slice(0, 120);
            return { hasPanel: !!panel, panelCls: panel ? panel.className.slice(0, 80) : '', lines };
        });
        console.log(`[${tag}] panel → ${JSON.stringify(info, null, 1)}`);
        return info;
    }

    /** Parse the invoice's "Workflow Steps" panel into runs and their stage rows.
     *
     *  Probed live 2026-09-16. The panel renders INLINE (no dialog/drawer role) and
     *  its leaf text arrives in DOM order as:
     *
     *      "Workflow Steps", "Workflow 1", "Active",
     *      "1", "Completed", "1", "Sep 16, 2026",
     *      "2", "In progress", "1",
     *      "3", "Pending", "1",  ...  "7", "Skipped", "1"
     *
     *  So a stage row is a sequence NUMBER immediately followed by a stage status,
     *  and the trailing "1" is an approver count, not a status. Two wording traps:
     *  the RUN says "Active" while the CURRENT STAGE says "In progress", and the
     *  panel shows no stage NAMES at all — only sequence numbers — so stages are
     *  identified by position, which is the order QA configured (1 = supplier
     *  review, 2 = CAPP review, then the remaining CAPP stages). */
    async readInvoiceWorkflowState(tag = 'S58-WF') {
        const state = await this.page.evaluate(() => {
            const RUN_ST   = ['Active', 'Rejected', 'Completed', 'Inactive', 'Cancelled'];
            const STAGE_ST = ['Completed', 'In progress', 'In Progress', 'Pending',
                              'Skipped', 'Rejected', 'Approved'];
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();

            const head = [...document.querySelectorAll('*')]
                .find(e => !e.children.length && vis(e) && txt(e) === 'Workflow Steps');
            if (!head) return { open: false, runs: [] };

            // Smallest ancestor that holds the whole panel.
            let box = head;
            for (let i = 0; i < 10 && box.parentElement; i++) {
                box = box.parentElement;
                const t = txt(box);
                if (/Workflow\s+\d+/.test(t) && /(Pending|Completed|In progress)/i.test(t)) break;
            }

            const tokens = [...box.querySelectorAll('*')]
                .filter(e => !e.children.length && vis(e))
                .map(txt).filter(Boolean);

            const runs = [];
            for (let i = 0; i < tokens.length; i++) {
                const t = tokens[i];
                if (/^Workflow\s+\d+$/.test(t)) {
                    const status = RUN_ST.includes(tokens[i + 1]) ? tokens[i + 1] : null;
                    runs.push({ name: t, n: parseInt(t.split(/\s+/)[1], 10), status, stages: [] });
                    continue;
                }
                if (/^\d{1,2}$/.test(t) && runs.length) {
                    const next = tokens[i + 1];
                    if (STAGE_ST.includes(next)) {
                        runs[runs.length - 1].stages.push({ seq: parseInt(t, 10), status: next });
                        i += 1;
                    }
                }
            }
            return { open: true, runs, tokens };
        });

        if (!state.open) {
            console.log(`[${tag}] Workflow Steps panel is not open`);
            return state;
        }
        const render = state.runs.map(r =>
            `${r.name}=${r.status ?? '?'} [${r.stages.map(s => `${s.seq}:${s.status}`).join(' ')}]`
        ).join(' | ');
        console.log(`[${tag}] workflow state → ${render}`);
        return state;
    }

    /** Dismiss the Workflow Steps panel.
     *
     *  It is an inline overlay with no reachable dismiss: Escape does nothing, the
     *  toggle icon is unreadable while it is up (every header tooltip goes blank,
     *  and the icons shift position), and an outside click is swallowed. Verified
     *  2026-09-16 across three attempts each. So the panel is cleared by RELOADING
     *  the invoice page, which is also how the review-validation suite escapes a
     *  stuck Workflow Summary modal. Leaves the invoice on its detail page with a
     *  clickable header. */
    async dismissInvoiceWorkflowStages(tag = 'S58-WF') {
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.waitForTimeout(800);
        if (!(await this.readInvoiceWorkflowState(tag)).open) {
            console.log(`[${tag}] panel closed on Escape`);
            return true;
        }
        const m = this.page.url().match(/^(https?:\/\/[^/]+)\/invoices\/(\d+)/);
        if (!m) {
            console.log(`[${tag}] cannot reload — unexpected url ${this.page.url()}`);
            return false;
        }
        await this.page.goto(`${m[1]}/invoices/${m[2]}`,
            { waitUntil: 'domcontentloaded', timeout: 120000 });
        await this.page.waitForTimeout(10000);
        const open = (await this.readInvoiceWorkflowState(tag)).open;
        console.log(`[${tag}] panel cleared by reload (still open: ${open})`);
        return !open;
    }

    /** Status + money off the invoice detail header. Used to prove whether an edit
     *  at the review stage actually PERSISTED: this app has a history of silent
     *  submit blocks, and a workflow that looks unchanged could equally mean the
     *  submit was refused without a message. qty 70 -> 1,40,000 + 18% = 1,65,200;
     *  qty 100 -> 2,00,000 + 18% = 2,36,000, so the amount alone settles it. */
    async readInvoiceMoneySnapshot(tag = 'S58') {
        const snap = await this.page.evaluate(() => {
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const leaves = [...document.querySelectorAll('*')].filter(e => !e.children.length && vis(e));
            const after = (label) => {
                const i = leaves.findIndex(e => txt(e) === label);
                return i >= 0 ? (txt(leaves[i + 1]) || '') : '';
            };
            const status = ['Pending Review', 'Pending Approval', 'Approved', 'Accounted',
                            'Rejected', 'Cancelled', 'Disputed', 'Draft']
                .find(st => leaves.some(e => txt(e) === st)) || '';
            return {
                status,
                invoiceAmount: after('Invoice Amount'),
                taxes: after('Taxes'),
            };
        });
        console.log(`[${tag}] invoice header → ${JSON.stringify(snap)}`);
        return snap;
    }

    /** Re-match the GRN after the invoice qty is changed at a review stage.
     *
     *  Changing the qty makes the invoice amount disagree with what the GRN has
     *  already consumed, and the submit is refused with:
     *    "ValidationError: GRN consumption mismatch - invoice amount has changed.
     *     Please re-match GRN before submitting"
     *  The Line Items toolbar on the edit page carries a primary button with a
     *  GearFix icon (label FIX) that performs that re-match. It is matched on the
     *  icon attribute first because the visible label sits next to an <img>, so a
     *  leaf-text search for "FIX" does not find it. */
    async fixGrnMatchAfterQtyChange(tag = 'S58') {
        const byIcon = this.page.locator('button[icon*="GearFix"]').first();
        const byText = this.page.locator('button:has-text("FIX")').first();
        const fix = (await byIcon.count().catch(() => 0)) ? byIcon : byText;

        if (!await fix.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
            const btns = await this.page.locator('button').allInnerTexts().catch(() => []);
            console.log(`[${tag}] no FIX / GearFix button on the edit page; buttons=`
                + JSON.stringify(btns.map(b => b.replace(/\s+/g, ' ').trim())
                    .filter(Boolean).slice(0, 30)));
            throw new Error('[S58] Could not find the FIX control to re-match the GRN.');
        }
        await fix.scrollIntoViewIfNeeded().catch(() => {});
        await fix.click();
        console.log(`[${tag}] clicked FIX to re-match the GRN`);
        await this.page.waitForTimeout(3000);

        // Whatever it opens, report it and confirm it.
        const dlg = await this.page.evaluate(() => {
            const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const txt = e => (e.textContent || '').replace(/\s+/g, ' ').trim();
            const d = [...document.querySelectorAll('[role="dialog"], .MuiDialog-root, .ant-modal')]
                .filter(vis).pop();
            if (!d) return null;
            return {
                text: txt(d).slice(0, 300),
                buttons: [...d.querySelectorAll('button')].filter(vis)
                    .map(txt).filter(Boolean),
            };
        });
        console.log(`[${tag}] after FIX → ${JSON.stringify(dlg)}`);

        if (dlg) {
            for (const label of ['Match', 'Submit', 'Proceed', 'Confirm', 'Save', 'Yes', 'OK']) {
                const b = this.page.locator(`[role="dialog"] button, .MuiDialog-root button`)
                    .filter({ hasText: new RegExp(`^\\s*${label}\\s*$`, 'i') }).first();
                if (await b.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
                    await b.click().catch(() => {});
                    console.log(`[${tag}] FIX dialog → ${label}`);
                    await this.page.waitForTimeout(2500);
                    break;
                }
            }
        }
        const row = await this.readInvoiceGrids();
        console.log(`[${tag}] centre row after FIX → `
            + JSON.stringify(row?.[0]?.parts?.center ?? {}));
        return true;
    }

    /** Open the panel (if needed) and read it. */
    async getInvoiceWorkflowState(tag = 'S58-WF') {
        let state = await this.readInvoiceWorkflowState(tag);
        if (!state.open) {
            await this.openInvoiceWorkflowStages(tag);
            state = await this.readInvoiceWorkflowState(tag);
        }
        return state;
    }

    /** Step 13 — after the 18% tax is submitted at the supplier review stage, the
     *  CAPP workflow must be running: stage 1 (supplier review) Completed, stage 2
     *  (CAPP review) In progress, and the stages after it still Pending. */
    async assertTaxTriggeredCappWorkflow(tag = 'S58') {
        const state = await this.getInvoiceWorkflowState(tag);
        expect(state.open, 'the Workflow Steps panel did not open, so the workflow the tax '
            + 'triggered cannot be verified').toBeTruthy();
        expect(state.runs.length,
            'adding the tax at supplier review should have created a workflow run')
            .toBeGreaterThanOrEqual(1);

        // By STATUS, never by position: the panel renumbers its runs so that neither
        // "last in the DOM" nor "highest number" is the current one.
        const render = state.runs.map(r =>
            `${r.name}=${r.status ?? '?'} [${r.stages.map(st => `${st.seq}:${st.status}`).join(' ')}]`
        ).join(' | ');
        const active = state.runs.filter(r => r.status === 'Active');
        expect(active.length,
            `exactly one run should be Active after the tax submit — got ${render}`).toBe(1);
        const run = active[0];
        const shown = `${run.name}=${run.status} [${run.stages.map(s => `${s.seq}:${s.status}`).join(' ')}] `
            + `(all runs: ${render})`;
        expect(run.stages.length,
            `the run should list its stages — got ${shown}`).toBeGreaterThanOrEqual(2);

        const s1 = run.stages.find(s => s.seq === 1);
        const s2 = run.stages.find(s => s.seq === 2);
        expect(s1?.status,
            `stage 1 (supplier review) should be Completed once the tax was submitted — got ${shown}`)
            .toBe('Completed');
        expect(String(s2?.status).toLowerCase(),
            `stage 2 (CAPP review) should be the stage now in progress — got ${shown}`)
            .toBe('in progress');
        const later = run.stages.filter(s => s.seq > 2);
        expect(later.some(s => s.status === 'Pending'),
            `the stages after CAPP review should still be Pending — got ${shown}`).toBeTruthy();
        console.log(`[${tag}] step 13 OK — ${shown}`);
        return state;
    }

    /** Step 15 — after the qty is changed at the CAPP review stage and resubmitted,
     *  the in-flight workflow must be REJECTED and a fresh one started.
     *
     *  Observed live 2026-09-16, and the reason this does not read the runs
     *  positionally: the panel's numbering is NOT chronological. Before the change
     *  there was one run, "Workflow 1" = Active. After it the panel showed
     *
     *      Workflow 1=Active [2:In progress 3:Pending ... 7:Skipped] | Workflow 2=Rejected []
     *
     *  i.e. the NEW run keeps the label "Workflow 1" and the superseded one is
     *  renumbered to "Workflow 2", so "highest number" and "last in the DOM" are
     *  both the OLD run. The runs are therefore identified BY STATUS.
     *
     *  Note also that the new run starts at stage 2: the supplier review is not
     *  replayed, the workflow resumes at the CAPP review stage — which is what QA
     *  specified ("new workflow will be triggered with the capp review again"). */
    async assertWorkflowRejectedAndNewActive({ tag = 'S58', expectRuns = null } = {}) {
        const state = await this.getInvoiceWorkflowState(tag);
        const render = state.runs.map(r =>
            `${r.name}=${r.status ?? '?'} [${r.stages.map(st => `${st.seq}:${st.status}`).join(' ')}]`
        ).join(' | ');

        expect(state.open,
            'the Workflow Steps panel did not open, so the re-trigger cannot be verified').toBeTruthy();
        expect(state.runs.length,
            `the qty change should have left TWO runs — the rejected one and its replacement. `
            + `Panel shows ${state.runs.length}: ${render}`).toBeGreaterThanOrEqual(2);
        if (expectRuns !== null) {
            expect(state.runs.length, `expected exactly ${expectRuns} runs — got ${render}`)
                .toBe(expectRuns);
        }

        const active   = state.runs.filter(r => r.status === 'Active');
        const rejected = state.runs.filter(r => r.status === 'Rejected');

        expect(active.length,
            `exactly one run should be Active after the resubmit — got ${render}`).toBe(1);
        expect(rejected.length,
            `the superseded run should be Rejected once the qty changed at the CAPP review `
            + `stage — got ${render}`).toBeGreaterThanOrEqual(1);

        // The replacement resumes at the CAPP review stage, not at the supplier review.
        const s2 = active[0].stages.find(st => st.seq === 2);
        if (s2) {
            expect(String(s2.status).toLowerCase(),
                `the new run should be back at the CAPP review stage (2) — got ${render}`)
                .toBe('in progress');
        }
        console.log(`[${tag}] step 15 OK — active=${active[0].name}, `
            + `rejected=${rejected.map(r => r.name).join(',')} | ${render}`);
        return state.runs;
    }

}
