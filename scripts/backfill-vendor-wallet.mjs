/**
 * One-time backfill: move sales money that already sits on the settlement side into the vendor wallets.
 *
 *   node scripts/backfill-vendor-wallet.mjs            # DRY RUN: prints what would move, changes nothing
 *   node scripts/backfill-vendor-wallet.mjs --apply    # does it
 *
 * Step 1 releases retail parcels that are READY (delivered after the switch-on date, return window over, not on hold).
 * Step 2 moves, per vendor, the settlement balance that is NOT waiting for a return window, bounded by that balance.
 * Safe to run twice: step 1 skips parcels already paid out, and step 2 uses the key backfill:v1:<vendor> (a second run
 * finds nothing left to move and the ledger key is unique). Vendors without an active owner are skipped and listed.
 */
import 'dotenv/config'
import { query } from '../src/config/database.js'
import { backfillVendor, releaseReadyParcels } from '../src/modules/vendor-wallet/vendor-money.js'

const apply = process.argv.includes('--apply')
const inr = (n) => `Rs ${Number(n).toFixed(2)}`

console.log(apply ? 'APPLYING' : 'DRY RUN (add --apply to move money)')
const parcels = await releaseReadyParcels({ dryRun: !apply })
console.log('Step 1, ready parcels:', JSON.stringify(parcels))

const { rows: vendors } = await query(`SELECT vendor_id FROM settlement_ledger GROUP BY vendor_id HAVING SUM(amount) > 0`)
let total = 0
let moved = 0
for (const { vendor_id } of vendors) {
  try {
    const r = await backfillVendor(vendor_id, { dryRun: !apply })
    if (r.amount > 0) console.log(`  vendor ${vendor_id}: ${apply ? 'moved' : 'would move'} ${inr(apply ? r.moved : r.amount)}`)
    total += r.amount
    moved += r.moved
  } catch (err) {
    console.log(`  vendor ${vendor_id}: FAILED ${err.message}`)
  }
}
console.log(`Step 2 total ${apply ? 'moved' : 'that would move'}: ${inr(apply ? moved : total)} across ${vendors.length} vendors with a positive balance`)
process.exit(0)
