import fs from 'fs';
import path from 'path';
import { test } from '@playwright/test';

// ─────────────────────────────────────────────────────────────────────────────
// Where the saved-record fixture lives, per worker.
//
// pages/NSEFoundationData.json holds the chain pointers (savedCxo … savedInvoice)
// that save*Code() writes and openSaved*() reads back. With several workers all
// writing that ONE file, a test opened another test's record: on the 2026-12-16
// rerun 12 tests opened the same PO-NSEFN-26-662 and two the same RFX-26-924.
//
// So under a parallel run each SPEC FILE gets its own copy:
//     .worker-data/NSEFoundationData.<spec>.spec.json
// seeded from the committed file the first time that spec asks for it.
// utils/globalSetup.js deletes .worker-data at the start of every run, so each
// run starts from the committed fixtures. A retry, in whatever worker, finds
// the same file and so the same chain records.
//
// With PW_WORKERS=1 everything uses the committed file directly, as before.
//
// The invoice-number counter is NOT per worker: the app rejects a duplicate
// invoice reference, so every worker mints from one counter kept in the
// committed file, under a cross-process lock (nextInvoiceNumber below).
// ─────────────────────────────────────────────────────────────────────────────

export const BASE_DATA_PATH = path.resolve('pages/NSEFoundationData.json');
export const WORKER_DATA_DIR = path.resolve('.worker-data');

/** True inside a test worker of a run with more than one worker. */
export function isParallelRun() {
    return Number(process.env.PW_WORKERS ?? 4) > 1
        && process.env.TEST_PARALLEL_INDEX !== undefined;
}

/** Write JSON so a concurrent reader never sees a half-written file. */
export function writeJsonAtomic(file, obj) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 4) + '\n', 'utf-8');
    fs.renameSync(tmp, file);
}

/** Spec file currently running (or being loaded) in this process, or null. */
function currentSpecFile() {
    try {
        const file = test.info().file;
        if (file) return file;
    } catch { /* not inside a test or hook */ }
    // Module-level code in a spec (const DATA_PATH = fixturePath()) runs while
    // the spec is being imported: its file is on the call stack.
    const m = (new Error().stack || '').match(/([^\s(]*\/tests\/[^\s():]+\.(?:spec|setup)\.js)/);
    return m ? m[1].replace(/^file:\/\//, '') : null;
}

/**
 * Absolute path of the fixture file the current test should read and write.
 *
 * Keyed by SPEC FILE, not by worker: a failed test is retried in whichever
 * worker is free, and the retry must find its own chain's saved records. A spec
 * file's tests never run in two workers at once (fullyParallel is off), so a
 * per-spec copy can't be written concurrently either.
 */
export function fixturePath() {
    if (!isParallelRun()) return BASE_DATA_PATH;
    const spec = currentSpecFile();
    const key = spec
        ? path.basename(spec).replace(/\.js$/, '')
        : `worker${process.env.TEST_PARALLEL_INDEX}`;
    const file = path.join(WORKER_DATA_DIR, `NSEFoundationData.${key}.json`);
    if (!fs.existsSync(file)) {
        fs.mkdirSync(WORKER_DATA_DIR, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.copyFileSync(BASE_DATA_PATH, tmp);
        fs.renameSync(tmp, file);
        console.log(`[fixture] ${key} uses ${path.relative(process.cwd(), file)}`);
    }
    return file;
}

// ── Cross-process lock (mkdir is atomic) ─────────────────────────────────────

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function lockDir(name) {
    fs.mkdirSync(WORKER_DATA_DIR, { recursive: true });
    return path.join(WORKER_DATA_DIR, `${name}.lock`);
}

/** Remove a lock whose owner process is gone or that is older than maxAgeMs. */
function clearStaleLock(dir, maxAgeMs) {
    try {
        const owner = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf-8'));
        let alive = true;
        try { process.kill(owner, 0); } catch { alive = false; }
        const age = Date.now() - fs.statSync(dir).mtimeMs;
        if (!alive || age > maxAgeMs) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // pid not written yet (owner is mid-acquire) — leave it, unless ancient.
        try {
            if (Date.now() - fs.statSync(dir).mtimeMs > maxAgeMs) fs.rmSync(dir, { recursive: true, force: true });
        } catch { /* gone already */ }
    }
}

function tryAcquire(dir, maxAgeMs) {
    try {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
        return true;
    } catch {
        clearStaleLock(dir, maxAgeMs);
        return false;
    }
}

/** Run fn() while holding a short synchronous lock shared by all workers. */
export function withLockSync(name, fn, { maxAgeMs = 30_000 } = {}) {
    const dir = lockDir(name);
    while (!tryAcquire(dir, maxAgeMs)) sleepSync(50);
    try { return fn(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Async version for long critical sections (e.g. a budget measuring window). */
export async function withLock(name, fn, { maxAgeMs = 20 * 60_000, tag = name } = {}) {
    const dir = lockDir(name);
    const started = Date.now();
    let logged = false;
    while (!tryAcquire(dir, maxAgeMs)) {
        if (!logged && Date.now() - started > 5000) {
            console.log(`[lock:${tag}] waiting for another worker to release "${name}"`);
            logged = true;
        }
        await new Promise((r) => setTimeout(r, 1000));
    }
    if (logged) console.log(`[lock:${tag}] acquired "${name}" after ${Math.round((Date.now() - started) / 1000)}s`);
    try { return await fn(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ── Invoice-number counter (global, monotonic) ───────────────────────────────

const bump = (prev) => {
    const m = String(prev).match(/^(.*?)(\d+)$/);
    return m ? m[1] + String(parseInt(m[2], 10) + 1).padStart(m[2].length, '0') : `${prev}-1`;
};
const trailingNum = (v) => {
    const m = String(v ?? '').match(/(\d+)\s*$/);
    return m ? parseInt(m[1], 10) : -1;
};

/**
 * Mint the next invoice reference, unique across all workers and runs.
 * The counter lives in the committed file; the minted number is also written
 * into `instanceFile` (the caller's own fixture), because later steps read
 * invoice.invoiceNumber back as "the reference this chain's invoice carries"
 * (the ack API sends it as response_body_reference).
 */
export function nextInvoiceNumber(instanceFile = fixturePath()) {
    const next = withLockSync('invoice-counter', () => {
        const base = JSON.parse(fs.readFileSync(BASE_DATA_PATH, 'utf-8'));
        base.invoice = base.invoice || {};
        // A chain-private copy may carry a seed AHEAD of the shared counter
        // (testSuiteCxoTwoIntakePayments reserves ranges); never mint below it.
        let prev = base.invoice.invoiceNumber || 'INV-AUTO-000';
        if (instanceFile !== BASE_DATA_PATH) {
            try {
                const own = JSON.parse(fs.readFileSync(instanceFile, 'utf-8')).invoice?.invoiceNumber;
                if (trailingNum(own) > trailingNum(prev) && fs.existsSync(instanceFile)
                    && !instanceFile.startsWith(WORKER_DATA_DIR)) prev = own;
            } catch { /* no own file */ }
        }
        const n = bump(prev);
        base.invoice.invoiceNumber = n;
        writeJsonAtomic(BASE_DATA_PATH, base);
        return n;
    });
    if (instanceFile !== BASE_DATA_PATH) {
        const own = JSON.parse(fs.readFileSync(instanceFile, 'utf-8'));
        own.invoice = own.invoice || {};
        own.invoice.invoiceNumber = next;
        fs.writeFileSync(instanceFile, JSON.stringify(own, null, 4), 'utf-8');
    }
    return next;
}

// ── Records other workers are using right now ────────────────────────────────

/**
 * Codes and ids of the records OTHER workers currently hold in their saved*
 * pointers, i.e. records another test is in the middle of driving.
 *
 * A test that picks an existing record from a listing and CHANGES it (cancel,
 * pay, amend …) must skip these: S81 could otherwise cancel the invoice that
 * another worker's chain is about to pay, failing both tests.
 */
export function recordsInUseElsewhere() {
    const inUse = new Set();
    if (!fs.existsSync(WORKER_DATA_DIR)) return inUse;
    const own = isParallelRun() ? fixturePath() : null;
    // Worker files at the top level, plus chain-private copies one level down
    // (testSuiteCxoTwoIntakePayments).
    const files = [];
    for (const e of fs.readdirSync(WORKER_DATA_DIR, { withFileTypes: true })) {
        const p = path.join(WORKER_DATA_DIR, e.name);
        if (e.isFile() && e.name.endsWith('.json')) files.push(p);
        else if (e.isDirectory() && !e.name.endsWith('.lock')) {
            for (const g of fs.readdirSync(p)) if (g.endsWith('.json')) files.push(path.join(p, g));
        }
    }
    for (const file of files) {
        if (file === own) continue;
        let d;
        try { d = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { continue; }
        for (const [k, v] of Object.entries(d)) {
            if (!k.startsWith('saved') || !v || typeof v !== 'object') continue;
            if (v.code) inUse.add(String(v.code));
            if (v.id) inUse.add(String(v.id));
        }
    }
    return inUse;
}
