// ─────────────────────────────────────────────────────────────────────────────
// "Prevent Repeated Approvers" on the QuoteRequest (RFX) workflow — turn it on
// for one test, and make sure it is OFF again whatever happens.
//
// The setting is shared by everyone on UAT, and while it is on every other RFX
// test breaks: they approve by reassigning NSEF Support Admin stage after stage.
// So four things turn it off (user, 2026-12-23):
//   1. the test itself (turnOff in afterAll, retried and re-read)
//   2. a detached watchdog, started BEFORE the setting is turned on. It acts when
//      the test's process dies (Ctrl+C, crash) or after WATCHDOG_MS
//   3. a LaunchAgent that acts at the next macOS login (power loss, restart)
//   4. the login setups, at the start of every run (ensureOffAtRunStart)
//
// 2 and 3 run from GUARD_DIR, a self-contained copy outside ~/Desktop: macOS does
// not let a LaunchAgent read the Desktop. GUARD_DIR and the LaunchAgent exist only
// while the setting may be on; disarm() deletes both once it is confirmed off.
//
// By hand:  node utils/repeatedApprovers.js status | off
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFile } from 'child_process';

const WORKFLOW_URL = 'https://nse-capp-diy-uat.aerchain.io/79/workflows';   // 79 = QuoteRequest
const LOGIN_URL = 'https://nse-auth-uat.aerchain.io/capp/login?refUrl=' + encodeURIComponent('https://nse-capp-v4-uat.aerchain.io/');
const GUARD_DIR = path.join(os.homedir(), '.nsef-repeated-approvers');
const MARKER = path.join(GUARD_DIR, 'setting-may-be-on.json');
const HEARTBEAT = path.join(GUARD_DIR, 'watchdog.pid');
const CREDS = path.join(GUARD_DIR, 'login.json');
const LOCK = path.join(os.homedir(), '.nsef-repeated-approvers.lock');
const LOG = path.join(os.homedir(), 'Library/Logs/nsef-repeated-approvers.log');
const AGENT = 'io.aerchain.nsef-repeated-approvers';
const PLIST = path.join(os.homedir(), `Library/LaunchAgents/${AGENT}.plist`);
const WATCHDOG_MS = Number(process.env.RA_WATCHDOG_MS || 15 * 60_000);
const T = 120000;
export const BY_HAND = 'Org Settings → Applications → QuoteRequest → Workflows → settings icon → '
    + 'turn off "Prevent Repeated Approvers" → Save → Proceed → Publish';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };
const log = (m) => console.log(`[RepeatedApprovers] ${m}`);

// ── The settings page ────────────────────────────────────────────────────────

/** Stages without the ids the server re-issues for every version. */
const plainStages = (stages) => JSON.stringify(stages, (k, v) => (/^(id|workflowId|createdAt|updatedAt)$/.test(k) ? undefined : v));

class WorkflowPage {
    constructor(page, login) {
        this.page = page;
        this.login = login;
        this.versions = null;
        this.details = {};
        // The page's own data: which version is live, and that version's settings.
        this.onResponse = async (r) => {
            if (r.request().method() !== 'GET' || !r.ok()) return;
            const one = r.url().match(/\/apps\/workflows\/(\d+)$/);
            const list = /\/apps\/79\/workflows\?type=APPROVER_ASSIGNMENT/.test(r.url());
            if (!one && !list) return;
            const body = await r.json().catch(() => null);
            if (!body?.data) return;
            if (list) this.versions = body.data; else this.details[one[1]] = body.data;
        };
        page.on('response', this.onResponse);
    }

    dispose() { this.page.off('response', this.onResponse); }

    btn(icon) { return this.page.locator(`button:has(svg.lucide-${icon})`).first(); }

    /** Load the Workflows page fresh and return { live, draft }. */
    async open() {
        this.versions = null;
        this.details = {};
        await this.page.goto(WORKFLOW_URL, { waitUntil: 'domcontentloaded', timeout: T });
        const email = this.page.locator('[placeholder="Enter your email"]');
        await this.btn('settings').or(email).first().waitFor({ state: 'visible', timeout: T });
        if (await email.isVisible()) {
            await this.page.goto(LOGIN_URL, { timeout: T });
            await email.fill(this.login.email);
            await this.page.locator('button:has-text("Continue")').click();
            const pw = this.page.locator('input[type="password"]');
            await pw.waitFor({ timeout: T });
            await pw.fill(this.login.password);
            await this.page.locator('button:has-text("Log In")').click();
            // Not waitForURL: the login address itself contains the app's address.
            await this.page.getByRole('button', { name: 'Open Settings' }).waitFor({ state: 'visible', timeout: T });
            await this.page.goto(WORKFLOW_URL, { waitUntil: 'domcontentloaded', timeout: T });
            await this.btn('settings').waitFor({ state: 'visible', timeout: T });
        }
        return this.read();
    }

    async _until(fn, what, ms = T) {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
            const v = await fn();
            if (v) return v;
        }
        throw new Error(`QuoteRequest workflow page: ${what} after ${ms / 1000}s`);
    }

    async read() {
        await this._until(() => this.versions, 'the version list did not load');
        const live = this.versions.find(v => v.status === 'PUBLISHED');
        const draft = this.versions.find(v => v.status === 'DRAFT') || null;
        if (!live) throw new Error('QuoteRequest has no published workflow version');
        // The page opens on the draft when there is one; pick the live version.
        if (draft) await this.show(live);
        const d = await this._until(() => this.details[live.id], `v${live.version} did not load`);
        return { live: { ...live, on: d.configuration?.preventRepeatedApprovers === true, stages: d.stages }, draft };
    }

    async show(v) {
        const current = this.page.locator('button', { hasText: 'Workflow Version' }).first();
        await current.waitFor({ state: 'visible', timeout: T });
        if (new RegExp(`v${v.version}\\b`).test(await current.innerText())) return;
        await current.click();
        await this.page.locator('.MuiPopover-paper').getByText(`v${v.version}`, { exact: true }).first().click({ timeout: T });
        await this._until(async () => new RegExp(`v${v.version}\\b`).test(await current.innerText()), `could not switch to v${v.version}`);
        await this.page.waitForTimeout(1500);
    }

    /** settings icon → toggle → click outside → Save → Proceed. Creates a draft. */
    async saveDraft(on) {
        await this.btn('settings').click({ timeout: T });
        const label = this.page.getByText('Prevent Repeated Approvers', { exact: true });
        await label.waitFor({ state: 'visible', timeout: T });
        const sw = label.locator('xpath=following-sibling::*//input[@type="checkbox"]');
        if (await sw.isChecked() !== on) await sw.click({ force: true });
        if (await sw.isChecked() !== on) throw new Error(`the toggle did not turn ${on ? 'on' : 'off'}`);
        await this.page.mouse.click(400, 800);
        await label.waitFor({ state: 'hidden', timeout: T });

        const before = this.versions;
        await this.btn('save').click({ timeout: T });
        await this.page.getByRole('button', { name: 'Proceed', exact: true }).click({ timeout: T });
        const draft = await this._until(() => this.versions !== before
            && this.versions.find(v => v.status === 'DRAFT' && !before.some(b => b.id === v.id)), 'Save created no draft');
        await this.closeSuccessPopup();
        const d = await this._until(() => this.details[draft.id], 'the new draft did not load');
        if ((d.configuration?.preventRepeatedApprovers === true) !== on) throw new Error('the draft was saved with the wrong setting');
        return { ...draft, stages: d.stages };
    }

    /** The ✕ on the "saved" message. It also goes away by itself. */
    async closeSuccessPopup() {
        const x = this.page.locator('.Toastify__close-button, [role="alert"] button, .MuiSnackbar-root button').first();
        if (await x.waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await x.click().catch(() => {});
    }

    /** Publish → comment → Publish, on the draft being shown. */
    async publish(comment) {
        await this.page.getByRole('button', { name: 'Publish', exact: true }).first().click({ timeout: T });
        await this.page.getByText('Publish Workflow', { exact: true }).waitFor({ state: 'visible', timeout: T });
        await this.page.locator('textarea:visible').last().fill(comment);
        const done = this.page.waitForResponse(r => r.request().method() !== 'GET' && r.request().method() !== 'OPTIONS'
            && /\/workflows\//.test(r.url()), { timeout: T });
        await this.page.getByRole('button', { name: 'Publish', exact: true }).last().click({ timeout: T });
        const r = await done;
        if (!r.ok()) throw new Error(`publish returned HTTP ${r.status()}`);
        await this.closeSuccessPopup();
    }

    async discardDraft() {
        await this.page.getByRole('button', { name: 'Discard', exact: true }).first().click({ timeout: T });
        const confirm = this.page.getByRole('button', { name: /^(Discard|Proceed|Confirm|Yes)$/ }).last();
        await this.page.waitForTimeout(1500);
        if (await confirm.isVisible().catch(() => false)) await confirm.click().catch(() => {});
        await this.page.waitForTimeout(3000);
    }
}

/** Is the setting live right now? */
export async function readSetting(page, login) {
    const w = new WorkflowPage(page, login);
    try { return await w.open(); } finally { w.dispose(); }
}

async function setSetting(page, login, on, comment) {
    const w = new WorkflowPage(page, login);
    try {
        let s = await w.open();
        if (s.live.on !== on) {
            // Saving replaces the draft, so never do that to one somebody else left —
            // except to turn the setting off, which matters more.
            if (s.draft && on) throw new Error(`the QuoteRequest workflow has an unpublished draft v${s.draft.version} by `
                + `${s.draft.User?.name}; publish or discard it first, turning the setting on would overwrite it`);
            if (s.draft) log(`draft v${s.draft.version} will be replaced to turn the setting off`);
            const draft = await w.saveDraft(on);
            if (plainStages(draft.stages) !== plainStages(s.live.stages)) {
                if (on) throw new Error('saving changed the workflow stages as well, not publishing it');
                log('WARNING: the stages of the new version differ from the live one');
            }
            await w.publish(comment);
            s = await w.open();
        }
        if (s.live.on !== on) throw new Error(`the setting is still ${s.live.on ? 'ON' : 'off'} after publishing`);
        log(`Prevent Repeated Approvers is ${on ? 'ON' : 'OFF'} (live version v${s.live.version})`);
        return s;
    } finally { w.dispose(); }
}

// ── One change at a time (test, watchdog, login setups) ──────────────────────

async function withLock(fn) {
    for (;;) {
        try { fs.mkdirSync(LOCK); fs.writeFileSync(path.join(LOCK, 'pid'), String(process.pid)); break; } catch {
            const pid = Number(readJson(path.join(LOCK, 'pid')));
            let age = 0;
            try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { continue; }
            if ((pid && !alive(pid)) || age > 20 * 60_000) fs.rmSync(LOCK, { recursive: true, force: true });
            else await sleep(1000);
        }
    }
    try { return await fn(); } finally { fs.rmSync(LOCK, { recursive: true, force: true }); }
}

// ── Layer 2 + 3: arm before turning on, disarm once confirmed off ────────────

async function arm(login) {
    disarm();
    fs.mkdirSync(path.join(GUARD_DIR, 'node_modules'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    const guard = path.join(GUARD_DIR, 'guard.mjs');
    fs.copyFileSync(path.resolve('utils/repeatedApprovers.js'), guard);   // no import.meta: Playwright cannot load it
    const core = path.resolve('node_modules/playwright-core');
    fs.cpSync(core, path.join(GUARD_DIR, 'node_modules/playwright-core'), { recursive: true });
    fs.writeFileSync(CREDS, JSON.stringify({ email: login.email, password: login.password }), { mode: 0o600 });
    const id = `${Date.now()}-${process.pid}`;
    fs.writeFileSync(MARKER, JSON.stringify({ id, ownerPid: process.pid, armedAt: new Date().toISOString(), deadline: Date.now() + WATCHDOG_MS }));

    // At the next login: use this Node, or whichever is installed by then.
    const sh = `N='${process.execPath}'; [ -x "$N" ] || N="$(command -v node)"; exec "$N" '${guard}' recover`;
    const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${AGENT}</string>
<key>ProgramArguments</key><array><string>/bin/zsh</string><string>-lc</string><string>${xml(sh)}</string></array>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${xml(LOG)}</string>
<key>StandardErrorPath</key><string>${xml(LOG)}</string>
</dict></plist>
`);

    const out = fs.openSync(LOG, 'a');
    spawn(process.execPath, [guard, 'watch', id], { detached: true, stdio: ['ignore', out, out], cwd: os.homedir(), env: { HOME: os.homedir(), PATH: process.env.PATH } }).unref();
    fs.closeSync(out);
    for (const end = Date.now() + 20000; Date.now() < end; await sleep(200)) {
        const pid = Number(readJson(HEARTBEAT));
        if (pid && alive(pid)) { log(`watchdog running (pid ${pid}), restart check installed`); return; }
    }
    disarm();
    throw new Error('the watchdog did not start, so the setting was NOT turned on');
}

/** Only call when the setting is confirmed off. */
function disarm() {
    fs.rmSync(MARKER, { force: true });   // first: this is what stops the watchdog
    fs.rmSync(PLIST, { force: true });
    fs.rmSync(GUARD_DIR, { recursive: true, force: true });
}

// ── What the test and the login setups call ──────────────────────────────────

export async function turnOn(page, login) {
    await withLock(async () => {
        const s = await readSetting(page, login);
        if (s.live.on) throw new Error('Prevent Repeated Approvers is already on; someone else may be using it');
        await arm(login);
        log('turning Prevent Repeated Approvers ON — until "is OFF" appears below, it affects everyone on UAT');
        await setSetting(page, login, true, 'Automation: ON for the repeated approver test');
    });
}

/** Turn it off and confirm by re-reading. Throws only after `tries` attempts. */
export async function turnOff(page, login, { tries = 3 } = {}) {
    let last;
    for (let i = 1; i <= tries; i++) {
        try {
            await withLock(async () => {
                const mine = fs.existsSync(MARKER);
                const s = await setSetting(page, login, false, 'Automation: OFF after the repeated approver test');
                // Stopped between Save and Publish: our own unpublished draft is left.
                if (s.draft && mine) {
                    const w = new WorkflowPage(page, login);
                    try { await w.open(); await w.show(s.draft); await w.discardDraft(); } catch (e) { log(`leftover draft not discarded: ${e.message}`); } finally { w.dispose(); }
                }
                disarm();
            });
            return;
        } catch (e) {
            last = e;
            log(`could not confirm OFF (attempt ${i}/${tries}): ${e.message.split('\n')[0]}`);
            await sleep(5000);
        }
    }
    throw new Error(`"Prevent Repeated Approvers" MAY STILL BE ON for RFX on UAT. The watchdog keeps trying; `
        + `to do it by hand: ${BY_HAND}. Last error: ${last.message}`);
}

/** Layer 4: every run starts by making sure the setting is off. */
export async function ensureOffAtRunStart(page, login) {
    let s;
    try { s = await readSetting(page, login); } catch (e) {
        if (!fs.existsSync(MARKER)) { log(`could not read the setting at the start of the run: ${e.message.split('\n')[0]}`); return; }
        s = { live: { on: true } };
    }
    if (s.live.on || fs.existsSync(MARKER)) {
        log('the setting was left on (or a check was interrupted) — turning it off before the run');
        await turnOff(page, login);
    }
}

// ── Command line: watchdog, restart check, and by hand ───────────────────────

function notify(msg) {
    execFile('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(msg)} with title "NSE tests: RFX approver setting"`], () => {});
}

async function withBrowser(login, fn) {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ headless: true });
    try { return await fn(await browser.newPage({ viewport: { width: 1600, height: 950 } })); } finally { await browser.close(); }
}

/** Keep trying to turn the setting off until it is confirmed, for up to a day. */
async function recover(id = null) {
    const login = readJson(CREDS);
    const current = () => { const m = readJson(MARKER); return m && (!id || m.id === id); };
    for (let n = 1; current() && n <= 300; n++) {
        try {
            await withBrowser(login, p => turnOff(p, login, { tries: 1 }));
            notify('"Prevent Repeated Approvers" had been left on. It is now turned off.');
            return;
        } catch (e) {
            log(`${new Date().toISOString()} attempt ${n}: ${e.message}`);
            if (n === 1 || n % 12 === 0) notify(`Could not turn off "Prevent Repeated Approvers" yet, still trying. By hand: ${BY_HAND}`);
            await sleep(n < 5 ? 30_000 : 300_000);
        }
    }
}

async function main([cmd, arg]) {
    if (cmd === 'watch') {
        fs.writeFileSync(HEARTBEAT, String(process.pid));
        for (;; await sleep(2000)) {
            const m = readJson(MARKER);
            if (!m || m.id !== arg) return;                       // confirmed off, or a newer test took over
            const died = !alive(m.ownerPid);
            if (!died && Date.now() < m.deadline) continue;
            log(`${new Date().toISOString()} watchdog acting: ${died ? 'the test process is gone' : 'the test took too long'}`);
            return recover(arg);
        }
    }
    if (cmd === 'recover') { log(`${new Date().toISOString()} login check`); return recover(); }
    if (cmd === 'status' || cmd === 'off') {
        const { login } = JSON.parse(fs.readFileSync(path.resolve('pages/NSEFoundationData.json'), 'utf-8'));
        await withBrowser(login, async (p) => {
            if (cmd === 'off') return turnOff(p, login);
            const s = await readSetting(p, login);
            log(`Prevent Repeated Approvers is ${s.live.on ? 'ON' : 'OFF'} (live version v${s.live.version}${s.draft ? `, draft v${s.draft.version} exists` : ''})`);
        });
        return;
    }
    console.log('Usage: node utils/repeatedApprovers.js status | off');
}

if (process.argv[1] && /(repeatedApprovers\.js|guard\.mjs)$/.test(process.argv[1])) {
    main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
}

export const _test = { WorkflowPage, arm, disarm, MARKER, GUARD_DIR, PLIST, LOG };
