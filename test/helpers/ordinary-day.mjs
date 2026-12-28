// Import this in a test file whose tests are NOT about dates, so the calendar cannot fail
// them. Every test in the file then runs on an ordinary weekday at noon Central: no
// holiday, no Dec 24 - Jan 2 no-email day, no texts-off day.
//
// Why (2026-12-28): GitHub's test run failed on every push from Dec 24, because tests that
// send a text or a drip email were running on the real date, inside the 2026 holiday break.
// Tests that ARE about holidays (no-email-days.test.mjs) set their own dates instead.
import { beforeEach, afterEach, mock } from 'node:test'

export const ORDINARY_DAY = new Date('2027-02-10T18:00:00Z')   // Wednesday, 12:00 PM CT

beforeEach(() => mock.timers.enable({ apis: ['Date'], now: ORDINARY_DAY }))
afterEach(() => mock.timers.reset())
