import 'dotenv/config';
import { defineConfig } from '@playwright/test';

// Workers inherit this, so pages/fixturePath.js knows whether to isolate.
process.env.PW_WORKERS = process.env.PW_WORKERS ?? '4';

// testSuiteRfxRepeatedApprover changes a UAT-wide setting that breaks every other
// RFX approval, so it must never run beside another suite. In a FULL run it is the
// `teardown` of the login projects: Playwright starts it once every suite that
// depends on them has finished, passed or failed. When particular files or tests
// are asked for it is an ordinary project, so it only runs if it was asked for.
// testSuiteBudgetShortClose (S60) shares that last slot: it checks exact changes in
// the Actual Spend of the budget every other suite also spends from.
// Decided once, in the main process; workers inherit the answer.
const NARROWING = /^(-g|--grep|--grep-invert|--project|--last-failed|--only-changed|--shard|--test-list|--no-deps|--ui.*|-G)(=|$)/;
const testArgs = process.argv.slice(process.argv.indexOf('test') + 1);
process.env.PW_FULL_RUN = process.env.PW_FULL_RUN ?? (process.argv.includes('test')
  && !testArgs.some(a => NARROWING.test(a) || /(spec|setup|tests\/|testSuite)/.test(a)) ? '1' : '0');
const LAST = process.env.PW_FULL_RUN === '1';
const teardown = LAST ? { teardown: 'run-last' } : {};

export default defineConfig({

  testDir: './tests',

  // Clears the auction suite's saved state so its tests run instead of skipping.
  globalSetup: './utils/globalSetup.js',

  reporter: [
  ['html', { open: 'never' }],
  ['json', { outputFile: 'test-results/results.json' }],
  // A permanent per-run copy: test-results/ is wiped by the NEXT run, which
  // lost the 2026-10-06 full run's skip list to a follow-up rerun.
  ['json', { outputFile: `run-archive/results-${new Date().toISOString().replace(/[:.]/g, '-')}.json` }],
  ],

  // FOUR workers unless told otherwise (user decision 2026-12-18: 1 worker is
  // too slow). Parallel runs are safe because each worker reads and writes its
  // own copy of the saved-record fixture and the invoice counter is locked —
  // see pages/fixturePath.js. PW_WORKERS=1 goes back to the single shared file.
  workers: Number(process.env.PW_WORKERS ?? 4),

  // One automatic retry by default. A test that fails then passes is reported
  // as FLAKY, separate from FAILED (failed twice), so a single full run tells
  // timing noise from real failures without a second day of reruns.
  // PW_RETRIES=0 turns it off for local debugging.
  retries: Number(process.env.PW_RETRIES ?? 1),

  // Whole-test budget for tests that set none of their own. Chain specs set
  // theirs via test.describe.configure / test.setTimeout and keep it. 10 min
  // still covers several 2-min slow pages, but a hung test (Advance Payments
  // stalled silently on 2026-12-03) now costs 10 min instead of 30, x2 with the
  // retry. Was 30 min from 2026-11-26.
  timeout: 10 * 60 * 1000,

  // Auto-retrying assertions (expect(locator).toBeVisible(), etc.) keep
  // retrying for up to 2 min, so a slow page is not reported as a failure.
  // (Was 5s - too tight on a slow connection, 2026-11-26.)
  expect: {
    timeout: 120000,
  },

  use: {
    headless: false,
    // If a locator can't be acted on (not found / not actionable) within 2 min,
    // the action throws → the test is marked failed → artifacts below are
    // captured. 2 min tolerates a slow network yet still stops the "error page
    // shown but browser hangs open" case. (Was 5s until 2026-11-26.)
    actionTimeout: 120000,
    // Navigation gets a far bigger budget than a locator action. 5s was too tight
    // for this app's listing/base pages under a headed run: the whole-suite run on
    // 2026-08-25 lost two tests purely to `page.goto` expiring on
    // /intakes and on the base URL, before either test's real assertions ran.
    // `waitUntil: 'load'` waits for every subresource, so this must tolerate a
    // slow page, not just a slow server.
    // Raised 15s → 2 min on 2026-11-26: pages can take 40s-2min on a slow network.
    navigationTimeout: 120000,
    screenshot: 'only-on-failure',
    // PW_LIGHT=1 turns off video and trace capture. Both buffer for the WHOLE
    // test, and on a long headed run that is enough to get the process killed:
    // the 10-invoice scenario-116 run was OOM-killed by macOS at ~25 min on
    // 2026-09-15. Screenshots and the error-context DOM snapshot still survive,
    // and those are what actually diagnose failures here. Default is unchanged.
    video: process.env.PW_LIGHT ? 'off' : 'retain-on-failure',
    // Trace is OFF by default. On Playwright 1.58.2 the post-failure step that
    // merges the trace pieces into trace.zip never finishes: the worker sits idle
    // with the browser already closed until the whole-test timeout fires, then the
    // next test starts. Every failed test lost ~10 min this way (2026-12-03/04 runs),
    // and the trace.zip it left was truncated and unopenable anyway. Verified
    // 2026-12-07 on Dashboard S133. Video + screenshot + error-context.md still
    // cover failures. PW_TRACE=1 turns it back on (expect the stall).
    trace: process.env.PW_TRACE && !process.env.PW_LIGHT ? 'retain-on-failure' : 'off',
  },

  projects: [

    {
      name: 'setup',
      testMatch: /auth\.setup\.js/,
      ...teardown,
    },

    {
      name: 'tests',
      // Exclude the NSE Foundation + Supplier specs — they have their own login
      testMatch: /testSuite(?!NSEFhappyPATHS|CxoInvoice|NsefCXOtest|IntakeNegative|IntakeListing|NSETracksHotfixes|RFXtests|SupplierPortal|allmodulesrejectedit|InvoiceDisputed|ModuleListings|CrossModuleDocs|Requisition|ActivityTimeline|RFXAnalysis|SaveEditSubmit|Dashboard|SupplierOnboarding|PurchaseOrder|InvoiceAckRules|CxoClone|QaClarified|Reports|AuctionFlow|AllReports|ShortClose|DoubleSubmit|RfxEvaluation|InvoiceVendorRpt|PrEdit|PrcView|SupplierIfsc|GrnCancel|InvoiceMsme|PoAmendBudget|RfxCollab|InvoiceCancel|AdvancePayments|Attachments|InvoiceCancelGrn|AwardJustification|InvoiceRefValidation|RejectedNotPending|CxoRevertPartialBudget|IntakePartialRfxReuse|CxoTwoIntakePayments|AwardCancelReaward|IntakeBulkUpload|IntakeOverQtyRfx|IntakeDoubleTabRfx|AwardAttachmentCarry|PoRejectEditPrc|PrCloneBudget|BudgetShortClose|InvoiceTaxQtyWorkflow|InvoicePartialQtyMatching|InvoiceDuplicateRefCrossPortal|SupplierEditAccess|PoCancelPrcReconvert|CxoCancelBudgetRelease|IntakeTwoAddressRfx|SummaryCarryForward|PaymentEdgeCases|AdvanceEdgeCases|CxoEdgeCases|SupplierBlock|IntakeAmendAfterRfx|IntakeOverCxoValue|IntakeCxoState|PoGrnEdgeCases|PoInwardMatching|CreditNote|SupplierEdgeCases|RfxTwoAddressAward|RfxRepeatedApprover).*\.spec\.js/,
      use: {
        storageState: 'auth.json',
      },
      dependencies: ['setup'],
    },

    {
      name: 'nsef-setup',
      testMatch: /auth\.nsef\.setup\.js/,
      ...teardown,
    },

    {
      name: 'nsef-tests',
      testMatch: /testSuite(NSEFhappyPATHS|CxoInvoice|NsefCXOtest|IntakeNegative|IntakeListing|NSETracksHotfixes|RFXtests|allmodulesrejectedit|InvoiceDisputed|ModuleListings|CrossModuleDocs|Requisition|ActivityTimeline|RFXAnalysis|SaveEditSubmit|Dashboard|SupplierOnboarding|PurchaseOrder|InvoiceAckRules|CxoClone|QaClarified|Reports|AuctionFlow|AllReports|ShortClose|DoubleSubmit|RfxEvaluation|InvoiceVendorRpt|PrEdit|PrcView|SupplierIfsc|GrnCancel|InvoiceMsme|PoAmendBudget|RfxCollab|InvoiceCancel|AdvancePayments|Attachments|InvoiceCancelGrn|AwardJustification|InvoiceRefValidation|RejectedNotPending|CxoRevertPartialBudget|IntakePartialRfxReuse|CxoTwoIntakePayments|AwardCancelReaward|IntakeBulkUpload|IntakeOverQtyRfx|IntakeDoubleTabRfx|AwardAttachmentCarry|PoRejectEditPrc|PrCloneBudget|InvoicePartialQtyMatching|SupplierEditAccess|PoCancelPrcReconvert|CxoCancelBudgetRelease|IntakeTwoAddressRfx|SummaryCarryForward|PaymentEdgeCases|AdvanceEdgeCases|CxoEdgeCases|SupplierBlock|IntakeAmendAfterRfx|IntakeOverCxoValue|IntakeCxoState|PoGrnEdgeCases|PoInwardMatching|CreditNote|SupplierEdgeCases|RfxTwoAddressAward)\.spec\.js/,
      // Reuse the one-time NSEF login captured by nsef-setup.
      use: {
        storageState: 'auth.nsef.json',
      },
      dependencies: ['nsef-setup'],
    },

    // Invoice reject-edit RESUME helpers. Loaded only on demand: they start from
    // saved records a full run leaves in the wrong state, so in a full run they
    // could only skip or fail. See resumeRejectEditInvoice.spec.js.
    ...((process.env.RESUME === '1' || process.env.RESUME_GRN === '1') ? [{
      name: 'nsef-resume',
      testMatch: /resumeRejectEditInvoice\.spec\.js/,
      use: {
        storageState: 'auth.nsef.json',
      },
      dependencies: ['nsef-setup'],
    }] : []),

    {
      // One worker, files in alphabetical order: S60 (BudgetShortClose) first, then
      // RfxRepeatedApprover, which must stay last. Do not split these into two
      // chained teardown projects: Playwright 1.58 then silently runs neither.
      name: 'run-last',
      testMatch: /testSuite(BudgetShortClose|RfxRepeatedApprover)\.spec\.js/,
      workers: 1,
      use: {
        storageState: 'auth.nsef.json',
      },
      // Playwright does not allow a teardown project to have dependencies.
      ...(LAST ? {} : { dependencies: ['nsef-setup'] }),
    },

    {
      name: 'supplier-setup',
      testMatch: /auth\.supplier\.setup\.js/,
      ...teardown,
    },

    {
      name: 'supplier-tests',
      testMatch: /testSuite(SupplierPortal|InvoiceTaxQtyWorkflow|InvoiceDuplicateRefCrossPortal)\.spec\.js/,
      // Combined CAPP + SAPP session so both portals are authenticated.
      use: {
        storageState: 'auth.supplier.json',
      },
      dependencies: ['supplier-setup'],
    }

  ]

});