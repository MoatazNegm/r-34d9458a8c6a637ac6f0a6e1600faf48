# Task: keep the supplier when stock moves for an order part

Write the library `shared/supplierMoves.js` and use it in `server-moves.js`. `server-moves.js` is an extract: change it only
between BEGIN/END markers, with small calls into the libraries; import lines go into the region `imports`.
`shared/supplierStock.js` is a stand-in for a library written elsewhere: use it, do not edit it (read its comments; its
results are final except that it leaves `reserved` at 0). CONTRACT.md is fixed. The request part of it is done elsewhere.

Each region must run on its own: do not define a helper in one region (or in `imports`) and use it in another. Shared code
belongs in a library you write; otherwise repeat the call.

`suppliers` below is the server's list (`db.suppliers`). An "unrecorded" unit has `supplierId: null`.

## Library `shared/supplierMoves.js`
1. `takeForPart(item, part, qty)`: takes stock for an order part (never below 0; a stored figure below zero stays as it is) and
   adds what was taken to `part.takenSupplierLots`: one entry per supplier, the latest taken last. If `part.viaWarehouse` is
   true, the lot of the part's own `supplierId` is used first. Returns the list of what was taken now.
2. `giveBack(item, part, qty, other = null)`: gives units back to the suppliers in `part.takenSupplierLots`; units that are not on
   record there come back from `other` (`{id, name}`, or null = unrecorded). An empty `takenSupplierLots` is deleted.
   Order: FIRST the units that are not on record (the part of `qty` above the sum of `takenSupplierLots`), THEN the recorded ones, the
   last taken first. So below zero the units that are not on record fill the shortage, and a recorded supplier gets its units back as far
   as the figure is above zero.
3. `removeReceived(item, supplierId, qty)`: a receipt is taken back. One rule for every supplier, also one that is empty or not on
   the list: the stock figure falls by the full `qty` (it may go below zero, as today). Units leave in this order: the lot of
   `supplierId` if there is one, the unrecorded lot, then the other lots in list order. From 0 up the lots add up to the figure;
   below zero there are none. For the last step lower the figure and call `syncLots`: `takeLots` without a supplier takes
   reserved units first, which is not list order (the stand-in does not show this).
4. `reversePart(item, part)`: a received part is reversed. FIRST `part.consumedQty` units come back (`giveBack`), starting
   from the stored figure; THEN the receipt leaves (`removeReceived`): `part.receivedQty`, but no more than was in stock
   before the reversal (nothing if that was below zero).
5. `receivedSupplier(suppliers, part)`: the supplier `{id, name}` of a part that really received units, else null. Null for a
   part that is CANCELLED, has `source` 'STOCK', has `allocatedFromStockOrderId`, or received nothing (`receivedQty` not
   above 0 and status not RECEIVED or STOCKED).
6. `receiveFromLine(item, suppliers, parts, qty)`: `qty` units of an order line come into stock and nothing says who supplied them.
   Work out the sources from the parts of the line, skipping parts that are CANCELLED, `viaWarehouse` or `source` 'STOCK'.
   `parts` may be missing and may hold null: skip those.
   - each entry of a part's `takenSupplierLots` is a source with its supplier;
   - a part that received units is a source: `receivedQty`, or, if that is 0 and its status is RECEIVED or STOCKED and it has no
     `releasedToStockQty`, its `quantity`. Its supplier is the part's `supplierId` (not on the list = unrecorded). For a part with
     `allocatedFromStockOrderId` only what its `takenSupplierLots` does not cover counts, as unrecorded.
   If the sources add up to exactly `qty`, book each to its supplier. If they are more than `qty` and all of one supplier, book
   `qty` to that one. In every other case all `qty` units are unrecorded: never guess. Entries of `takenSupplierLots` that were
   booked are lowered (removed at 0), so that they can not be given back twice.

### Cases that must come out exactly so (A and B are on the list, X is not)
| before | action | in stock after | lots after |
|---|---|---|---|
| -3 | reverse a part of A: received 5, used 5 (taken from A) | 2 | A 2 |
| B 10 | reverse a part of X: received 5, used 0 | 5 | B 5 |
| B 10, unrecorded 3 | reverse a part of X: received 5, used 0 | 8 | B 8 |
| B 10, unrecorded 5 | reverse a part of X: received 5, used 0 | 10 | B 10 |
| B 10 | reverse a part of X: received 5, used 5 (taken from unrecorded) | 10 | B 10 |
| A 3, B 5 | reverse a part of X: received 4, used 0 | 4 | B 4 |
| A 5, B 5 | reverse a part of B: received 4, used 0 | 6 | A 5, B 1 |
| B 10 | reverse a part of A: received 5, used 0 | 5 | B 5 |
| unrecorded 2 | `removeReceived` X, 5 | -3 | none |

## Regions of `server-moves.js`
- r01, receipt of a stock order: book the units to the part's supplier (`supplierRef`; not on the list = unrecorded). A line with
  `productionType` 'OUTSOURCING' has no supplier: unrecorded.
- r02 (completion), r18 (manufacture), r19 (consume): take with `takeForPart`. All other fields stay as now.
- r20 (delivery): the figure falls by the full quantity that is taken there, exactly as now, below zero too. Units leave the lots,
  and are added to `takenSupplierLots`, only as far as there are any: take with `takeForPart`, then lower the figure by the rest (in
  the region, or in a function you add to your library). At or below zero there are no lots. `consumedQty` rises by the full
  quantity and all other fields stay, as now. See the table.
- r13, `updateInventoryItem` RECEIVE: a quantity above 0 is received from the part's supplier; one below 0 (a receipt that is
  lowered) goes through `removeReceived`. `stockBooked`, the log and the rest stay as now.
- r13, `transferReceivedItemsToFreeStock`: hub units (both the existing and the new stock record) through `receiveFromLine`; the new
  stock record of a released part through `giveBack` with `receivedSupplier` as `other`. A new record starts at 0 in stock.
- r14 (cancel-reverse): replace the two direct changes of the figure with `reversePart`. The conditions around them stay.

### Delivery (r20) of 4 from stock, and `reversePart` of that part afterwards (used 4, received 0)
| before | after the delivery: in stock, lots | added to `takenSupplierLots` | after the reversal: in stock, lots |
|---|---|---|---|
| A 3, B 2 | 1, B 1 | A 3, B 1 | 5, A 3 and B 2 |
| A 1 | -3, none | A 1 | 1, A 1 |
| A 1, unrecorded 1 | -2, none | A 1, unrecorded 1 | 2, A 1 and unrecorded 1 |
| unrecorded 1 | -3, none | unrecorded 1 | 1, unrecorded 1 |
| 0 | -4, none | nothing | 0, none |
| -3 | -7, none | nothing | -3, none |

In the second row 3 of the 4 units are not on record. They come back first and fill the shortage (-3 to 0); then the unit of A
comes back (0 to 1). If 2 units of B were received in between (-3 to -1), the same reversal gives 3 in stock: unrecorded 2, A 1.

Every path that adds starts from the stored figure, also below zero: -3 in stock and a receipt of 4 gives 1 with a lot of 1.
No stored record is lost or rewritten beyond this. Never guess a supplier.

## Success
`test/` holds at least 6 scenarios, all passing with `node test/<file>.mjs`: take for a part and give back; the two tables above;
a cancelled part and a part that received nothing are no source; two possible sources = unrecorded; region r14 and region r13
with a record below zero. `harness/regions.mjs` runs the text of a region (see its comments). List your import lines in your reply.
If a stock path needs code that is not in the extract, say so.
