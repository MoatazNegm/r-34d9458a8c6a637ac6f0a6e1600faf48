# Data and interface contract (fixed; another part of the work relies on it)

## Stored data (all new fields optional; old records load unchanged)
- stock record: `supplierLots?: {supplierId: string|null, supplierName: string, quantity: number, reserved: number}[]`
  Server owned. Absent = the whole stock has no recorded supplier. When present: one entry per supplierId
  (`null` = no supplier recorded, supplierName ''), sum(quantity) = quantityInStock,
  sum(reserved) = min(quantityReserved, quantityInStock), reserved <= quantity, never negative, 3 decimals.
- `openingLots[]` entries gain `supplierId`, `supplierName` (old entries have none).
- order part (component): `takenSupplierLots?: {supplierId, supplierName, quantity}[]`: what was taken from stock
  for this part and from whom. Server owned.

## Library `shared/supplierStock.js` (ES module, pure)
- `lotsOf(item)` -> copy of the lots; with no `supplierLots`, one unrecorded lot holding all of quantityInStock
  (empty array when stock is 0).
- `receiveLot(item, supplier /* {id,name} | null */, qty)`: raises quantityInStock and that supplier's lot.
  Stock already there without lots becomes the unrecorded lot first.
- `takeLots(item, qty, supplierId /* optional; null = unrecorded */)` -> `[{supplierId,supplierName,quantity}]`:
  lowers quantityInStock and lots (reserved units first, then list order). With supplierId only that lot; throws
  an Error (and changes nothing) when it does not hold qty. Without it, never below 0 stock.
- `returnLots(item, taken, qty /* default all */)`: gives stock back to the same suppliers (last taken first),
  raises quantityInStock, reduces the quantities in `taken` accordingly.
- `syncLots(item)`: restores the rules above after other code changed quantityInStock or quantityReserved
  directly (extra stock -> unrecorded lot, missing stock -> taken in list order). Does nothing and adds no field
  to a record that has no `supplierLots`.
A supplier's name is always taken from the server's supplier list, never from the request.

## Requests
- `POST /api/v1/inventory/opening-balance`: body gains `supplierId` (required, must exist) -> else 400, nothing
  changed. A second opening line for the same part is allowed for a different supplier; same supplier -> 409.
- `PUT .../opening-balance/:lineId`: may change `supplierId`; moving or lowering needs that supplier's lot to
  still hold the quantity, else 409. `DELETE`: removes from that supplier's lot, same rule.
  `GET`: each line shows supplierId and supplierName ('' for old lines).
- `POST /api/v1/inventory` with quantityInStock > 0: `supplierId` required (400). `PUT /api/v1/inventory/:id`
  raising quantityInStock: `supplierId` required (400). Client-sent `supplierLots` are ignored everywhere.
- `POST /api/v1/inventory/adjust`: delta > 0 needs `supplierId` (400); delta < 0 may name one (400 if its lot is
  too small).
- Stock list reply: records carry `supplierLots` as stored; each not-yet-arrived (incoming) entry carries the
  supplierId and supplierName of the purchase it comes from.
