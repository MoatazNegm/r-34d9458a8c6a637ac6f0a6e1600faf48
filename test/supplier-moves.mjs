// Run: node test/supplier-moves.mjs   (made-up data only)
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { regions, run, reply } from '../harness/regions.mjs';
import * as stock from '../shared/supplierStock.js';
import * as moves from '../shared/supplierMoves.js';

const { takeForPart, giveBack, removeReceived, reversePart, receivedSupplier, receiveFromLine } = moves;
const R = regions(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server-moves.js'));
const lib = { ...stock, ...moves };
const suppliers = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }];
const names = { A: 'Alpha', B: 'Beta' };

// stock record from a figure and lots given as {A: 3, B: 5, U: 2} (U = unrecorded)
const lot = (k, q) => ({ supplierId: k === 'U' ? null : k, supplierName: names[k] || '', quantity: q, reserved: 0 });
const entries = (spec) => Object.entries(spec).map(([k, q]) => ({ supplierId: k === 'U' ? null : k, supplierName: names[k] || '', quantity: q }));
const rec = (figure, spec, more = {}) => ({ id: 'inv1', quantityInStock: figure, supplierLots: Object.entries(spec || {}).map(([k, q]) => lot(k, q)), ...more });
const asSpec = (list) => Object.fromEntries((list || []).map(l => [l.supplierId === null ? 'U' : l.supplierId, l.quantity]));
const check = (item, figure, spec, label) => {
    assert.equal(item.quantityInStock, figure, `${label}: figure`);
    assert.deepEqual(asSpec(stock.lotsOf(item)), spec, `${label}: lots`);
};
let count = 0;
const scenario = (name, fn) => { try { fn(); count++; } catch (e) { console.error('FAILED: ' + name); throw e; } };

scenario('take for a part and give back', () => {
    const item = rec(8, { A: 3, B: 5 }), part = { supplierId: 'B' };
    assert.deepEqual(asSpec(takeForPart(item, part, 4)), { A: 3, B: 1 });
    check(item, 4, { B: 4 }, 'taken');
    takeForPart(item, part, 1);
    assert.deepEqual(part.takenSupplierLots.map(e => [e.supplierId, e.quantity]), [['A', 3], ['B', 2]]);
    giveBack(item, part, 6, { id: 'B', name: 'Beta' });   // 1 not on record, then B 2, A 3
    check(item, 9, { A: 3, B: 6 }, 'given back');
    assert.equal('takenSupplierLots' in part, false);
});

scenario('viaWarehouse takes the own lot first; never below 0', () => {
    const item = rec(8, { A: 3, B: 5 }), part = { supplierId: 'B', viaWarehouse: true };
    takeForPart(item, part, 6);
    assert.deepEqual(part.takenSupplierLots.map(e => [e.supplierId, e.quantity]), [['B', 5], ['A', 1]]);
    const low = rec(-3, {}), p = {};
    assert.deepEqual(takeForPart(low, p, 2), []);
    assert.equal(low.quantityInStock, -3);
    assert.equal('takenSupplierLots' in p, false);
});

scenario('table 1: reversals', () => {
    const rows = [
        [-3, {}, 'A', 5, 5, { A: 5 }, 2, { A: 2 }],
        [10, { B: 10 }, 'X', 5, 0, null, 5, { B: 5 }],
        [13, { B: 10, U: 3 }, 'X', 5, 0, null, 8, { B: 8 }],
        [15, { B: 10, U: 5 }, 'X', 5, 0, null, 10, { B: 10 }],
        [10, { B: 10 }, 'X', 5, 5, { U: 5 }, 10, { B: 10 }],
        [8, { A: 3, B: 5 }, 'X', 4, 0, null, 4, { B: 4 }],
        [10, { A: 5, B: 5 }, 'B', 4, 0, null, 6, { A: 5, B: 1 }],
        [10, { B: 10 }, 'A', 5, 0, null, 5, { B: 5 }],
    ];
    rows.forEach(([figure, lots, supplierId, receivedQty, consumedQty, taken, after, afterLots], i) => {
        const item = rec(figure, lots), part = { supplierId, receivedQty, consumedQty, ...(taken ? { takenSupplierLots: entries(taken) } : {}) };
        reversePart(item, part);
        check(item, after, afterLots, 'row ' + (i + 1));
    });
    const item = rec(2, { U: 2 });
    removeReceived(item, 'X', 5);
    check(item, -3, {}, 'removeReceived X 5');
});

const deliver = (item, quantity) => {
    const part = { source: 'STOCK', inventoryItemId: 'inv1', quantity, consumedQty: 0 };
    const order = { items: [{ id: 'l1', productionType: 'TRADING', deliveredQty: 0, shippedQty: quantity, components: [part] }] };
    run(`for (const dItem of items) {\n${R.r20}`, { ...lib, order, db: { inventory: [item], suppliers }, items: [{ itemId: 'l1', qty: quantity }],
        deliveredRecItems: [], deliveryDetails: [], isStockOrder: () => false });
    assert.equal(part.consumedQty, quantity);
    return part;
};

scenario('table 2: delivery (r20) and the reversal afterwards', () => {
    const rows = [
        [5, { A: 3, B: 2 }, 1, { B: 1 }, { A: 3, B: 1 }, 5, { A: 3, B: 2 }],
        [1, { A: 1 }, -3, {}, { A: 1 }, 1, { A: 1 }],
        [2, { A: 1, U: 1 }, -2, {}, { A: 1, U: 1 }, 2, { A: 1, U: 1 }],
        [1, { U: 1 }, -3, {}, { U: 1 }, 1, { U: 1 }],
        [0, {}, -4, {}, {}, 0, {}],
        [-3, {}, -7, {}, {}, -3, {}],
    ];
    rows.forEach(([figure, lots, after, afterLots, taken, back, backLots], i) => {
        const item = rec(figure, lots), part = deliver(item, 4);
        check(item, after, afterLots, `row ${i + 1} delivery`);
        assert.deepEqual(asSpec(part.takenSupplierLots), taken, `row ${i + 1} taken`);
        reversePart(item, part);
        check(item, back, backLots, `row ${i + 1} reversal`);
    });
    const item = rec(1, { A: 1 }), part = deliver(item, 4);
    stock.receiveLot(item, suppliers[1], 2);
    check(item, -1, {}, 'received in between');
    reversePart(item, part);
    check(item, 3, { U: 2, A: 1 }, 'reversal after a receipt');
    const up = rec(-3, {});
    stock.receiveLot(up, suppliers[0], 4);
    check(up, 1, { A: 1 }, 'receipt from below zero');
});

scenario('decimal quantities come out exactly', () => {
    const item = rec(0.3, { A: 0.1, B: 0.2 }), part = {};
    takeForPart(item, part, 0.1 + 0.2);
    check(item, 0, {}, 'take 0.3');
    giveBack(item, part, 0.3);
    check(item, 0.3, { A: 0.1, B: 0.2 }, 'give 0.3');
    const low = rec(0.1, { U: 0.1 }), p = deliver(low, 0.3);
    assert.equal(low.quantityInStock, -0.2);
    reversePart(low, p);
    check(low, 0.1, { U: 0.1 }, 'delivery 0.3 reversed');
    const line = rec(0, {}), parts = [{ supplierId: 'A', receivedQty: 0.1 }, { supplierId: 'B', receivedQty: 0.2 }];
    receiveFromLine(line, suppliers, parts, 0.3);
    check(line, 0.3, { A: 0.1, B: 0.2 }, 'two decimal sources');
});

scenario('a cancelled part and a part that received nothing are no source', () => {
    const parts = [null, { supplierId: 'B', status: 'CANCELLED', receivedQty: 5, takenSupplierLots: entries({ B: 1 }) },
        { supplierId: 'B', status: 'ORDERED', receivedQty: 0, quantity: 5 }, { supplierId: 'B', viaWarehouse: true, receivedQty: 5 },
        { supplierId: 'B', source: 'STOCK', receivedQty: 5 }, { supplierId: 'A', status: 'RECEIVED', quantity: 5 }];
    const item = rec(0, {});
    receiveFromLine(item, suppliers, parts, 5);
    check(item, 5, { A: 5 }, 'only A');
    receiveFromLine(item, suppliers, undefined, 1);
    check(item, 6, { A: 5, U: 1 }, 'no parts');
    assert.equal(receivedSupplier(suppliers, parts[1]), null);
    assert.equal(receivedSupplier(suppliers, parts[2]), null);
    assert.equal(receivedSupplier(suppliers, parts[4]), null);
    assert.equal(receivedSupplier(suppliers, { supplierId: 'A', receivedQty: 1, allocatedFromStockOrderId: 'o' }), null);
    assert.equal(receivedSupplier(suppliers, { supplierId: 'X', receivedQty: 1 }), null);
    assert.deepEqual(receivedSupplier(suppliers, parts[5]), { id: 'A', name: 'Alpha' });
});

scenario('two possible sources = unrecorded; one supplier with more = that one; booked entries are lowered', () => {
    const two = rec(0, {}), parts = [{ supplierId: 'A', receivedQty: 3 }, { takenSupplierLots: entries({ B: 3 }) }];
    receiveFromLine(two, suppliers, parts, 4);
    check(two, 4, { U: 4 }, 'two sources');
    assert.equal(parts[1].takenSupplierLots[0].quantity, 3);
    receiveFromLine(two, suppliers, parts, 6);
    check(two, 10, { U: 4, A: 3, B: 3 }, 'exact');
    assert.equal('takenSupplierLots' in parts[1], false);

    const one = rec(0, {}), own = [{ supplierId: 'B', receivedQty: 3, takenSupplierLots: entries({ B: 2 }) }];
    receiveFromLine(one, suppliers, own, 4);
    check(one, 4, { B: 4 }, 'one supplier');
    assert.equal('takenSupplierLots' in own[0], false);

    const alloc = rec(0, {}), al = [{ supplierId: 'A', receivedQty: 5, allocatedFromStockOrderId: 'o', takenSupplierLots: entries({ B: 2 }) }];
    receiveFromLine(alloc, suppliers, al, 5);
    check(alloc, 5, { B: 2, U: 3 }, 'allocated');
});

const cancel = (item, part) => run(R.r14, { ...lib, db: { inventory: [item], suppliers },
    order: { status: 'IN_PRODUCTION', items: [{ components: [{ inventoryItemId: 'inv1', ...part }] }] }, compReservedQty: () => null });

scenario('region r14 with a record below zero', () => {
    const item = rec(-3, {});
    cancel(item, { status: 'CONSUMED', supplierId: 'A', receivedQty: 5, consumedQty: 5, takenSupplierLots: entries({ A: 5 }) });
    check(item, 2, { A: 2 }, 'r14');
    const low = rec(-4, {});
    cancel(low, { status: 'RECEIVED', supplierId: 'A', receivedQty: 5, consumedQty: 0 });
    check(low, -4, {}, 'nothing leaves when below zero before');
});

const r13 = (db) => run(R.r13 + '\nreturn { updateInventoryItem, transferReceivedItemsToFreeStock };',
    { ...lib, db, consumedPoPartsOf: () => [], isStockOrder: () => false });

scenario('region r13 with a record below zero', () => {
    const item = rec(-3, {}, { description: 'bolt', sku: 'bolt' }), db = { inventory: [item], suppliers };
    const f = r13(db), comp = { inventoryItemId: 'inv1', supplierId: 'A', description: 'bolt', quantity: 4 };
    f.updateInventoryItem(db, comp, 'RECEIVE', { internalOrderNumber: 'O1' });
    check(item, 1, { A: 1 }, 'receipt of 4');
    assert.equal(comp.stockBooked, 4);
    f.updateInventoryItem(db, comp, 'RECEIVE', {}, -4);
    check(item, -3, {}, 'receipt lowered');
    assert.equal(comp.stockBooked, 0);

    f.transferReceivedItemsToFreeStock({ items: [{ productionType: 'TRADING', description: 'bolt', orderNumber: 'bolt', hubReceivedQty: 5,
        components: [{ supplierId: 'B', receivedQty: 5, status: 'ORDERED', description: 'other' }] }] }, { ...db }, 'test', 'u');
    check(item, 2, { B: 2 }, 'hub units on the existing record');
});

scenario('region r13: new records', () => {
    const db = { inventory: [], suppliers }, f = r13(db);
    f.transferReceivedItemsToFreeStock({ items: [{ productionType: 'TRADING', description: 'hub thing', hubReceivedQty: 2,
        components: [{ supplierId: 'B', takenSupplierLots: entries({ A: 2 }) }] }] }, db, 'test', 'u');
    check(db.inventory[0], 2, { A: 2 }, 'new hub record');
    const comp = { supplierId: 'B', description: 'gear', receivedQty: 3, status: 'RECEIVED', takenSupplierLots: entries({ A: 1 }) };
    f.transferReceivedItemsToFreeStock({ items: [{ components: [comp] }] }, db, 'test', 'u');
    check(db.inventory[1], 3, { B: 2, A: 1 }, 'released part');
    assert.equal(comp.receivedQty, 0);
});

scenario('region r01: receipt of a stock order', () => {
    const item = rec(-3, {}), db = { inventory: [item], suppliers };
    const h = run(R.r01 + '\nreturn handleStockReceipts;', { ...lib, isStockOrder: () => true });
    const order = (productionType, supplierId) => ({ items: [{ id: 'l', productionType, components: [{ id: 'c', status: 'RECEIVED', inventoryItemId: 'inv1', quantity: 4, supplierId }] }] });
    h(null, order('TRADING', 'A'), db);
    check(item, 1, { A: 1 }, 'part supplier');
    h(null, order('OUTSOURCING', 'A'), db);
    check(item, 5, { A: 1, U: 4 }, 'outsourcing');
    h(null, order('TRADING', 'X'), db);
    check(item, 9, { A: 1, U: 8 }, 'not on the list');
});

scenario('regions r02, r18, r19 take for the part', () => {
    const db = (item) => ({ inventory: [item], suppliers });
    let item = rec(3, { A: 1, B: 2 }), comp = { inventoryItemId: 'inv1', quantity: 5, consumedQty: 1 };
    run(R.r02, { ...lib, db: db(item), order: { status: 'MANUFACTURING_COMPLETED', items: [{ components: [comp] }] }, OrderStatus: { MANUFACTURING_COMPLETED: 'MANUFACTURING_COMPLETED' } });
    check(item, 0, {}, 'r02');
    assert.deepEqual(asSpec(comp.takenSupplierLots), { A: 1, B: 2 });
    assert.equal(comp.consumedQty, 5);

    item = rec(3, { A: 1, B: 2 }); comp = { inventoryItemId: 'inv1', quantity: 4 };
    const line = { id: 'l', quantity: 2, productionType: 'MANUFACTURING', components: [comp] };
    run(`switch ('register-manufacturing') {\n${R.r18}\n}}});}}`, { ...lib, db: db(item), payload: { itemId: 'l', qty: 1 }, order: { items: [line], logs: [] }, getItemEffectiveQty: () => 2 });
    check(item, 1, { B: 1 }, 'r18');
    assert.deepEqual(asSpec(comp.takenSupplierLots), { A: 1, B: 1 });

    item = rec(3, { A: 1, B: 2 }); comp = { inventoryItemId: 'inv1', quantity: 4 };
    run(`do {\n${R.r19}\n} while (false);`, { ...lib, db: db(item), payload: { qty: 2 }, cfcComp: comp, order: { logs: [] } });
    check(item, 1, { B: 1 }, 'r19');
    assert.deepEqual(asSpec(comp.takenSupplierLots), { A: 1, B: 1 });
});

// the stand-in always leaves reserved at 0; this syncLots also fills it as CONTRACT.md says, so a missing call shows
const syncReserved = (item) => {
    stock.syncLots(item);
    let left = Math.max(0, Math.min(Number(item.quantityReserved) || 0, item.quantityInStock));
    (item.supplierLots || []).forEach(l => { l.reserved = Math.min(l.quantity, left); left -= l.reserved; });
};

scenario('lots reserved figures after a reservation change (r01, r13, r14)', () => {
    const reserved = (item) => item.supplierLots.map(l => l.reserved);
    const held = () => { const item = rec(10, { A: 4, B: 6 }, { quantityReserved: 5 }); syncReserved(item); assert.deepEqual(reserved(item), [4, 1]); return item; };
    const scope = (item, more) => ({ ...lib, syncLots: syncReserved, db: { inventory: [item], suppliers }, ...more });

    let item = held();
    const takeBack = run(R.r01 + '\nreturn reconcileInventory;', scope(item, { releasedTakeBacks: () => [{ invId: 'inv1', d: -2 }], compReservedQty: () => null }));
    takeBack(null, null, { inventory: [item] });
    assert.deepEqual(reserved(item), [3, 0], 'r01 take-back');

    item = held();
    const reconcile = run(R.r01 + '\nreturn reconcileInventory;', scope(item, { releasedTakeBacks: () => [], compReservedQty: (order, c) => c.quantity }));
    reconcile({ items: [{ components: [{ inventoryItemId: 'inv1', quantity: 5 }] }] }, { items: [] }, { inventory: [item] });
    assert.deepEqual(reserved(item), [0, 0], 'r01 reconcile');

    item = held();
    const f = run(R.r13 + '\nreturn { updateInventoryItem };', scope(item));
    f.updateInventoryItem({ inventory: [item] }, { inventoryItemId: 'inv1', quantity: 5 }, 'RELEASE', {});
    assert.deepEqual(reserved(item), [0, 0], 'r13 RELEASE');

    item = held();
    run(R.r14, scope(item, { order: { status: 'IN_PRODUCTION', items: [{ components: [{ inventoryItemId: 'inv1', source: 'STOCK', status: 'RESERVED' }] }] }, compReservedQty: () => 3 }));
    assert.deepEqual(reserved(item), [2, 0], 'r14 release');
});

console.log(`ok: ${count} scenarios passed`);
