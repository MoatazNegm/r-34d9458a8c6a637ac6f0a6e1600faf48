// Stock moves for order parts that keep the supplier of every unit. Imports only from ./supplierStock.js.
import { receiveLot, takeLots, returnLots, syncLots, lotQuantity, supplierRef } from './supplierStock.js';

const n3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
const key = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v));
const stored = (item) => n3(item.quantityInStock !== undefined ? item.quantityInStock : item.quantity);
const sum = (list) => n3((list || []).reduce((t, e) => t + (Number(e && e.quantity) || 0), 0));
const setFigure = (item, figure) => { item.quantityInStock = n3(figure); delete item.quantity; };
const hasReceipt = (part) => ['RECEIVED', 'STOCKED'].includes(part.status);

const dropUsedUp = (part) => {
    if (!Array.isArray(part.takenSupplierLots)) return;
    part.takenSupplierLots = part.takenSupplierLots.filter(e => e && n3(e.quantity) > 0);
    if (!part.takenSupplierLots.length) delete part.takenSupplierLots;
};

// takes from stock for a part (never below 0) and records on the part from whom; returns what was taken now
export function takeForPart(item, part, qty) {
    if (item.quantity !== undefined) setFigure(item, stored(item));
    let left = n3(qty);
    const taken = [];
    const own = key(part.supplierId);
    if (part.viaWarehouse && own !== null) {
        const n = Math.min(left, lotQuantity(item, own));
        if (n > 0) { taken.push(...takeLots(item, n, own)); left = n3(left - n); }
    }
    taken.push(...takeLots(item, left));
    taken.forEach(t => {
        const list = part.takenSupplierLots || (part.takenSupplierLots = []);
        const at = list.findIndex(e => key(e.supplierId) === key(t.supplierId));
        const before = at < 0 ? 0 : list.splice(at, 1)[0].quantity;
        list.push({ supplierId: t.supplierId, supplierName: t.supplierName, quantity: n3(before + t.quantity) });
    });
    return taken;
}

// a delivery: the figure falls by the full quantity (below zero too), units leave the lots only as far as there are any
export function takeForDelivery(item, part, qty) {
    const rest = n3(qty - sum(takeForPart(item, part, qty)));
    if (rest > 0) { setFigure(item, stored(item) - rest); syncLots(item); }
}

// gives units back: first the ones not on record (from `other`), then the recorded ones, the last taken first
export function giveBack(item, part, qty, other = null) {
    const recorded = sum(part.takenSupplierLots);
    receiveLot(item, other, n3(n3(qty) - recorded));
    const back = Math.min(n3(qty), recorded);
    if (back > 0) returnLots(item, part.takenSupplierLots, back);
    dropUsedUp(part);
}

// a receipt is taken back: that supplier's lot, then the unrecorded lot, then the others in list order
export function removeReceived(item, supplierId, qty) {
    let left = n3(qty);
    if (!(left > 0)) return;
    [key(supplierId), null].forEach(id => {
        const n = Math.min(left, lotQuantity(item, id));
        if (n > 0) { takeLots(item, n, id); left = n3(left - n); }
    });
    if (left > 0) { setFigure(item, stored(item) - left); syncLots(item); }
}

// reverses a received part: the used units come back, then the receipt leaves (no more than was in stock before)
export function reversePart(item, part) {
    const before = stored(item);
    giveBack(item, part, part.consumedQty);
    removeReceived(item, part.supplierId, Math.min(n3(part.receivedQty), Math.max(0, before)));
}

// {id, name} of the supplier of a part that really received units, else null
export function receivedSupplier(suppliers, part) {
    if (!part || part.status === 'CANCELLED' || part.source === 'STOCK' || part.allocatedFromStockOrderId) return null;
    if (!(n3(part.receivedQty) > 0) && !hasReceipt(part)) return null;
    return supplierRef(suppliers, part.supplierId);
}

// units of an order line come into stock: booked to their suppliers only when the line's parts say so for certain
export function receiveFromLine(item, suppliers, parts, qty) {
    const wanted = n3(qty);
    if (!(wanted > 0)) return;
    const sources = [];
    (parts || []).forEach(part => {
        if (!part || part.status === 'CANCELLED' || part.viaWarehouse || part.source === 'STOCK') return;
        const taken = (part.takenSupplierLots || []).filter(e => e && n3(e.quantity) > 0);
        taken.forEach(entry => {
            const supplier = key(entry.supplierId) === null ? null
                : supplierRef(suppliers, entry.supplierId) || { id: entry.supplierId, name: entry.supplierName };
            sources.push({ supplier, quantity: n3(entry.quantity), part, entry });
        });
        let received = n3(part.receivedQty);
        if (!(received > 0)) received = hasReceipt(part) && !part.releasedToStockQty ? n3(part.quantity) : 0;
        const allocated = !!part.allocatedFromStockOrderId;
        if (allocated) received = n3(received - sum(taken));
        if (received > 0) sources.push({ supplier: allocated ? null : supplierRef(suppliers, part.supplierId), quantity: received, part });
    });

    const total = sum(sources);
    const idOf = (s) => (s.supplier ? key(s.supplier.id) : null);
    const oneSupplier = sources.every(s => idOf(s) === idOf(sources[0]));
    if (total !== wanted && !(total > wanted && oneSupplier)) { receiveLot(item, null, wanted); return; }

    if (total === wanted) {
        sources.forEach(s => {
            receiveLot(item, s.supplier, s.quantity);
            if (s.entry) { s.entry.quantity = 0; dropUsedUp(s.part); }
        });
        return;
    }
    // more sources than units, all of one supplier: the entries taken from stock are used up first, so they cannot be given back again
    receiveLot(item, sources[0].supplier, wanted);
    let left = wanted;
    sources.filter(s => s.entry).forEach(s => {
        const n = Math.min(left, s.quantity);
        left = n3(left - n);
        s.entry.quantity = n3(s.entry.quantity - n);
        dropUsedUp(s.part);
    });
}
