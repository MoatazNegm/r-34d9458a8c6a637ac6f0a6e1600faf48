// STAND-IN, do not edit: a short version of a library that is written elsewhere, so that this part runs alone.
// It keeps quantities per supplier right but leaves `reserved` at 0. Signatures and results are the final ones.
const n3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
const key = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v));
const stored = (item) => n3(item.quantityInStock !== undefined ? item.quantityInStock : item.quantity);
const total = (lots) => n3(lots.reduce((t, l) => t + l.quantity, 0));
const save = (item, lots, figure) => { item.quantityInStock = figure; delete item.quantity; item.supplierLots = lots.filter(l => l.quantity > 0); };

// copy of the lots; a record without lots has one unrecorded lot; stock at or below zero has none
export function lotsOf(item) {
    const lots = (item.supplierLots || []).map(l => ({ ...l, reserved: 0 }));
    let diff = n3(Math.max(0, stored(item)) - total(lots));
    if (diff > 0) {
        const lot = lots.find(l => l.supplierId === null);
        if (lot) lot.quantity = n3(lot.quantity + diff); else lots.push({ supplierId: null, supplierName: '', quantity: diff, reserved: 0 });
    }
    lots.forEach(l => { const n = Math.min(l.quantity, Math.max(0, -diff)); l.quantity = n3(l.quantity - n); diff = n3(diff + n); });
    return lots.filter(l => l.quantity > 0);
}
// supplier = {id, name} or null (unrecorded). Starts from the stored figure, also below zero: -3 and +8 = 5 in stock, a lot of 5
export function receiveLot(item, supplier, qty) {
    if (!(n3(qty) > 0)) return;
    const lots = lotsOf(item), figure = n3(stored(item) + n3(qty)), id = supplier ? supplier.id : null;
    const add = Math.min(n3(qty), Math.max(0, figure));
    const lot = lots.find(l => key(l.supplierId) === key(id));
    if (lot) lot.quantity = n3(lot.quantity + add); else lots.push({ supplierId: id, supplierName: supplier ? supplier.name : '', quantity: add, reserved: 0 });
    save(item, lots, figure);
}
// returns [{supplierId, supplierName, quantity}]; supplierId undefined = any lot (never below 0; a figure below zero stays),
// null = the unrecorded lot; with an id or null it throws (with errorAr) and changes nothing when that lot is too small
export function takeLots(item, qty, supplierId) {
    let left = n3(qty);
    if (!(left > 0)) return [];
    const lots = lotsOf(item), from = supplierId === undefined ? lots : lots.filter(l => key(l.supplierId) === key(supplierId));
    if (supplierId !== undefined && total(from) < left) throw Object.assign(new Error('Refused: that lot is too small; nothing was changed.'), { errorAr: 'مرفوض: لا تكفي كمية هذا المورد؛ لم يتغير شيء.' });
    if (!from.length) return [];
    const out = [];
    from.forEach(l => { const n = Math.min(l.quantity, left); if (n > 0) { l.quantity = n3(l.quantity - n); left = n3(left - n); out.push({ supplierId: l.supplierId, supplierName: l.supplierName, quantity: n }); } });
    save(item, lots, total(lots));
    return out;
}
// gives units back, last taken first; lowers the quantities in `taken` (used-up entries are removed); returns how many came back
export function returnLots(item, taken, qty) {
    if (!Array.isArray(taken)) return 0;
    let left = qty === undefined ? Infinity : n3(qty), back = 0;
    for (let i = taken.length - 1; i >= 0 && left > 0; i--) {
        const n = Math.min(n3(taken[i].quantity), left);
        receiveLot(item, taken[i].supplierId === null ? null : { id: taken[i].supplierId, name: taken[i].supplierName }, n);
        taken[i].quantity = n3(taken[i].quantity - n); left = n3(left - n); back = n3(back + n);
        if (!(taken[i].quantity > 0)) taken.splice(i, 1);
    }
    return back;
}
// restores the lots after a direct change of the figure; adds no field to a record without lots
export function syncLots(item) { if (item && Array.isArray(item.supplierLots)) item.supplierLots = lotsOf(item); }
// what one lot holds (null = unrecorded); 0 when there is none
export function lotQuantity(item, supplierId) { return total(lotsOf(item).filter(l => key(l.supplierId) === key(supplierId))); }
// {id, name} as the server's list has it; null when the id is empty or not on the list
export function supplierRef(suppliers, id) { const s = key(id) === null ? null : (suppliers || []).find(x => x && String(x.id) === String(id)); return s ? { id: s.id, name: String(s.name || '') } : null; }
// null when the supplier is on the list, else the 400 reply {error, errorAr}
export function supplierRefusal(suppliers, id) { return supplierRef(suppliers, id) ? null : { error: 'Refused: a known supplier (supplierId) is required to add stock; nothing was changed.', errorAr: 'مرفوض: يجب تحديد مورد معروف لإضافة مخزون؛ لم يتغير شيء.' }; }
