import { test, expect } from '@playwright/test';
import { supplierActions } from '../pages/supplierActions';

// ─────────────────────────────────────────────────────────────────────────────
// Supplier edge cases (edge-case sheet 2026-12-08):
//   EC-149  re-entering HG Automation SUPP's name is warned as a
//           possible duplicate — and NOTHING is created (user, 2026-12-10: no
//           second supplier with those details may exist afterwards). Every
//           supplier write is aborted at the network for these tests.
//
// EC-150 (invalid KYC → Verification Failed) was REMOVED 2026-12-18 at QA's
// request: KYC verification is enabled only in Production, not on UAT, so the
// test has nothing to check here.
// ─────────────────────────────────────────────────────────────────────────────

const EXISTING = { name: 'HG Automation SUPP' };

test.describe('Supplier duplicate check', () => {

    test.use({ actionTimeout: 60000, navigationTimeout: 120000 });

    test('Re-entering an existing supplier name is warned as a possible duplicate @EdgeCase @Supplier @Duplicate @EC149', async ({ page }) => {
        test.setTimeout(600000);
        await page.setViewportSize({ width: 1800, height: 900 });
        const s = new supplierActions(page);
        const aborted = await s.guardSupplierWrites();
        const text = await s.submitCreateExpectingDuplicateWarning({
            name: EXISTING.name, email: `hgdup${Date.now() % 1000000}@mail.com` });
        expect(text, 'no duplicate warning for an existing supplier name').toMatch(/duplicate/i);
        expect(text, 'the warning should name the existing supplier').toContain(EXISTING.name);
        expect(aborted, 'a supplier write was attempted').toEqual([]);
    });
});
