// EXTRACT of a large file. Only the marked regions are real; edit inside them only, keep the marker lines.
// Everything else of the file exists unchanged around them (do not redefine names used but not shown here).
// Put your import lines in the region "imports"; the names of the libraries are used as they are (no renaming).

// ==== BEGIN imports ====
// ==== END imports ====

// ==== BEGIN r01 (reserve-and-receipts) ====
const reconcileInventory = (oldOrder, newOrder, db) => {
    keepUsedAllocUnits(oldOrder, newOrder, db); // v1.0001336 (ERP-1336-C1)
    settleLeavingEntries(oldOrder, newOrder, db); // v1.0001343 (ERP-STOCKCANCEL-DELIVERED-ENTRY): money of an in-transit entry that left the order
    const inventoryUpdates = new Map(); // inventoryId -> quantityDelta

    const getReservedMap = (order) => {
        const map = new Map();
        if (!order) return map;
        (order.items || []).forEach(item => {
            partListOf(item).forEach(comp => { // ERP-NULL-PART (G5): parts that are not a list reserve nothing
                const q = compReservedQty(order, comp); // v1.0001345 (O1): the rule moved to compReservedQty (unchanged), the hard delete uses it too
                if (q !== null) map.set(comp.inventoryItemId, (map.get(comp.inventoryItemId) || 0) + q);
            });
        });
        return map;
    };

    // R24: a rejected/cancelled order already released its reservations at the rejection; do not release them again on reopen.
    const wasRejected = !!(oldOrder && oldOrder.status === OrderStatus.REJECTED);
    const oldMap = wasRejected ? new Map() : getReservedMap(oldOrder);
    const newMap = (wasRejected && newOrder && newOrder.status === OrderStatus.REJECTED) ? new Map() : getReservedMap(newOrder);

    // Find all unique IDs
    const allIds = new Set([...oldMap.keys(), ...newMap.keys()]);

    allIds.forEach(id => {
        const oldQty = oldMap.get(id) || 0;
        const newQty = newMap.get(id) || 0;
        const delta = newQty - oldQty;
        if (delta !== 0) inventoryUpdates.set(id, delta);
    });

    // ERP-1334-NONCRIT (a): released PO units a raise takes back are reserved again (a lowering gives them back), see releasedTakeBacks
    let tookBack = false;
    releasedTakeBacks(oldOrder, newOrder).forEach(({ invId, d }) => {
        const invItem = (db.inventory || []).find(inv => inv.id === invId);
        if (!invItem) return;
        const st = Number(invItem.quantityInStock) || 0, rs = Number(invItem.quantityReserved) || 0;
        invItem.quantityReserved = Number((d > 0 ? Math.max(rs, Math.min(st, rs + d)) : Math.max(0, rs + d)).toFixed(3));
        tookBack = true;
    });
    // Apply updates to db.inventory
    if (inventoryUpdates.size > 0 && db.inventory) {
        inventoryUpdates.forEach((delta, id) => {
            const invItem = db.inventory.find(inv => inv.id === id);
            if (invItem) {
                // v1.0001196: a reservation is never negative (a release function that already freed the stock must not be released a second time)
                // ERP-CONSUME-NORESERVE (coder consume): an odd stored reservation (text, object) is read as a number, so a text "6" is not
                // joined as text ("6"+2 = "62") and an object does not become NaN (stored as null); a number reads exactly as before
                invItem.quantityReserved = Math.max(0, (Number(invItem.quantityReserved) || 0) + delta);
                console.log(`[Inventory] Reconciled ${invItem.sku}: Delta ${delta}, New Reserved: ${invItem.quantityReserved}`);
            }
        });
        return true;
    }
    return tookBack;
};

// (Global updateInventoryItem definition removed - moved to dispatch-action scope)

// --- INVENTORY HELPERS ---
// (Duplicate updateInventoryItem definition removed)

// --- STOCK REPLENISHMENT LOGIC ---
const handleStockReceipts = (oldOrder, newOrder, db) => {
    if (!isStockOrder(newOrder) || !newOrder.items) return;

    (newOrder.items || []).forEach(item => {
        (item.components || []).forEach(comp => {
            if (comp == null) return; // ERP-NULL-PART round 2 (G1): a null part is skipped and kept as stored
            // Find corresponding component in old order to detect status change
            // If new order (oldOrder is null), checks if status is already RECEIVED (unlikely but possible)
            const oldComp = oldOrder
                ? (oldOrder.items.find(i => i.id === item.id)?.components || []).find(c => c != null && c.id === comp.id)
                : null;

            const oldStatus = oldComp ? oldComp.status : 'NEW';

            // Trigger on transition to RECEIVED
            // v1.0001345 round 2: a drained part (DEPLETED) whose status comes back is no new receipt (its units were booked when received);
            // before, k3 DEPLETED -> STOCKED with 2 back (1 received, 1 never delivered) booked 1 unit that does not exist
            if (['RECEIVED', 'STOCKED'].includes(comp.status) && !['RECEIVED', 'STOCKED', 'DEPLETED'].includes(oldStatus) && comp.inventoryItemId) {
                const invItem = (db.inventory || []).find(inv => inv.id === comp.inventoryItemId);
                if (invItem) {
                    const qty = Math.max(0, (Number(comp.quantity) || 0) - (Number(comp.stockBooked) || 0));
                    comp.stockBooked = Number(comp.quantity) || 0;
                    const cost = Number(comp.unitCost) || 0;

                    invItem.quantityInStock = (Number(invItem.quantityInStock) || 0) + qty;
                    invItem.lastCost = cost; // Update valuation

                    console.log(`[Stock Replenishment] Added ${qty} to ${invItem.sku}. New Stock: ${invItem.quantityInStock}. Cost updated to ${cost}.`);

                    if (!newOrder.logs) newOrder.logs = [];
                    newOrder.logs.push(createAuditLog(
                        `[AUTO] Stock Replenishment: ${qty} units of ${invItem.sku} added to Free Stock. Valuation updated to ${cost}.`,
                        newOrder.status,
                        'System'
                    ));
                }
            }
        });
    });
};

// ==== END r01 ====

// ==== BEGIN r02 (completion-consume) ====
        // [AUTO] Manufacturing Complete Logic
        if (order.status === OrderStatus.MANUFACTURING_COMPLETED) {
            const leftUnmanufactured = [];
            (order.items || []).forEach(item => {
                item.status = 'Manufactured';
                (item.components || []).forEach(comp => {
                    if (!isPartObject(comp)) return; // v1.0001318 (ERP-TRADING-PLAINPART-400 sweep): a null, plain-value or list part is skipped, stored as it is
                    // v1.0001334 (ERP-MFG-COMPLETE-UNBOUGHT-PARTS): a part never bought (no issued supplier PO) or CANCELLED keeps its status
                    // (no AP, no supplier ledger, no input VAT, no report cost); the stock auto-consume below is unchanged
                    if (keepsStatusAtCompletion(comp)) leftUnmanufactured.push(comp);
                    else if (comp.status !== OrderStatus.MANUFACTURED) {
                        comp.status = 'Manufactured';
                        comp.statusUpdatedAt = new Date().toISOString();
                    }

                    // AUTO-CONSUME any remaining STOCK components that missed the start trigger or were added later
                    if (comp.inventoryItemId && db.inventory && comp.source !== 'CONSUMED') {
                        const invItem = db.inventory.find(inv => inv.id === comp.inventoryItemId);
                        if (invItem) {
                            const consumedQty = Math.max(0, (comp.quantity || 0) - (comp.consumedQty || 0));
                            const currentStock = invItem.quantityInStock !== undefined ? invItem.quantityInStock : (invItem.quantity || 0);

                            invItem.quantityInStock = Math.max(0, currentStock - consumedQty);
                            // quantityReserved will be handled by reconcileInventory side-effect
                            if (invItem.quantity !== undefined) delete invItem.quantity;
                            comp.consumedQty = comp.quantity || 0;
                            
                            comp.source = 'CONSUMED';
                            console.log(`[Inventory] [AUTO_MFG_FINISH] Consumed ${consumedQty} of ${invItem.sku}.`);
                        }
                    }
                });
            });
            logPartsLeftUnmanufactured(order, leftUnmanufactured);
        }
// ==== END r02 ====

// ==== BEGIN r13 (stock-update-helper) ====

    // --- LOCAL HELPER TO FIX SCOPE ISSUES ---
    const updateInventoryItem = (db, comp, action, order, receiveQty) => {
        if (!db.inventory) db.inventory = [];
        // Try to find existing inventory item by ID (if linked) or Description/PartNumber
        let invItem = db.inventory.find(i => i.id === comp.inventoryItemId);
        if (!invItem) {
            invItem = db.inventory.find(i => (i.sku && i.sku === comp.componentNumber) || (i.description === comp.description));
        }
        if (action === 'RECEIVE') {
            const qtyToIncr = receiveQty !== undefined ? receiveQty : (comp.quantity || 0);
            if (!invItem) {
                invItem = {
                    id: `inv_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                    description: comp.description,
                    sku: comp.componentNumber || `SKU-${Date.now()}`,
                    quantityInStock: 0,
                    quantityReserved: 0,
                    category: 'Uncategorized',
                    unit: comp.unit || 'Unit',
                    lastCost: comp.unitCost || 0,
                    minStockLevel: 0,
                    lastUpdated: new Date().toISOString()
                };
                db.inventory.push(invItem);
            }
            comp.inventoryItemId = invItem.id;
            const currentStock = invItem.quantityInStock !== undefined ? invItem.quantityInStock : (invItem.quantity || 0);
            invItem.quantityInStock = currentStock + qtyToIncr;
            // R21 (C08): remember what was already booked to stock for this component, so handleStockReceipts
            // does not add the full quantity a second time when the component status becomes RECEIVED.
            comp.stockBooked = (Number(comp.stockBooked) || 0) + qtyToIncr;
            // Migrate legacy
            if (invItem.quantity !== undefined) delete invItem.quantity;
            invItem.lastCost = comp.unitCost || invItem.lastCost || 0;
            invItem.lastUpdated = new Date().toISOString();
            invItem.poNumber = comp.poNumber;
            invItem.orderRef = order.internalOrderNumber;
            if (!invItem.logs) invItem.logs = [];
            invItem.logs.push({
                timestamp: new Date().toISOString(),
                message: `Received ${qtyToIncr} ${comp.unit || invItem.unit || 'pcs'} from PO ${comp.poNumber || 'N/A'} (Order ${order.internalOrderNumber || order.customerReferenceNumber || 'N/A'})`,
                status: 'RECEIVED',
                user: 'System'
            });
            console.log(`[Inventory] Received: ${invItem.description}. Incoming: ${qtyToIncr}. Stock: ${invItem.quantityInStock}, Rsrv: ${invItem.quantityReserved}`);
        } else if (action === 'RELEASE') {
            if (invItem && (invItem.quantityReserved || 0) > 0) {
                invItem.quantityReserved = Math.max(0, (invItem.quantityReserved || 0) - (comp.quantity || 0));
                invItem.lastUpdated = new Date().toISOString();
                console.log(`[Inventory] Released Stock: ${invItem.description}. New Rsrv: ${invItem.quantityReserved}`);
            }
        }
    };

    // --- RELEASES RECEIVED ITEMS FROM CUSTOMER RESERVATION TO GENERAL WAREHOUSE COMPONENT STOCK ---
    const transferReceivedItemsToFreeStock = (order, db, reason, user, specificCompId = null) => {
        if (!db.inventory) db.inventory = [];

        (order.items || []).forEach(item => {
            // 1. Customer Trading Items received to Product Hub (move from Product Stock to Component Stock)
            const isTrading = item.productionType === 'TRADING';
            // v1.0001338 (ERP-1338-OLDER (a), stored stock): only hub units that sit on NO stock row go to free stock here. Units of a part
            // received through the warehouse (viaWarehouse: its received units, and the units an earlier revert-po / PO cancel already
            // released to free stock) and units of an own-stock part (source STOCK, its quantity) never left their stock row; the units
            // the customer received (deliveredQty) beyond what the delivery took off those parts' rows (consumedQty) left the hub. Before,
            // only the received units of warehouse parts (and with specificCompId only that part's) were taken off, so the cancel or
            // rollback of an own-stock trading line at the hub made a second stock row 'line <x>' with the units still on their own row
            // (made-up ORD-X1: total stock 142 -> 144), a delivered unit counted too, and a revert-po then the cancel did the same.
            // Shipped but not delivered units still return to free stock as before (model question, unchanged).
            const hubParts = (item.components || []).filter(c => isPartObject(c));
            const onStockRow = hubParts.reduce((a, c) => a + (c.viaWarehouse ? Math.max(0, Number(c.receivedQty) || 0) + Math.max(0, Number(c.releasedToStockQty) || 0)
                : (c.source === 'STOCK' ? Math.max(0, Number(c.quantity) || 0) : 0)), 0);
            const takenFromRows = hubParts.reduce((a, c) => a + ((c.viaWarehouse || c.source === 'STOCK') ? Math.max(0, Number(c.consumedQty) || 0) : 0), 0);
            const deliveredOffHub = Math.max(0, (Number(item.deliveredQty) || 0) - takenFromRows);
            const hubQty = Math.max(0, (Number(item.hubReceivedQty) || 0) - onStockRow - deliveredOffHub);
            if (isTrading && hubQty > 0 && (!specificCompId || (item.components || []).some(c => c != null && c.id === specificCompId))) {
                const sku = item.orderNumber || (item.components && item.components[0]?.componentNumber) || (item.components && item.components[0]?.supplierPartNumber) || `SKU-${Date.now()}`;
                const desc = item.description || (item.components && item.components[0]?.description) || 'Trading Item';
                const unit = item.unit || (item.components && item.components[0]?.unit) || 'pcs';
                const cost = (item.components && item.components[0]?.unitCost) || item.realCost || item.pricePerUnit || 0;

                let invItem = db.inventory.find(i => (i.sku && sku && i.sku.toLowerCase() === sku.toLowerCase()) || (i.description && desc && i.description.toLowerCase() === desc.toLowerCase()));
                if (invItem) {
                    invItem.quantityInStock = (Number(invItem.quantityInStock) || 0) + hubQty;
                    invItem.lastCost = cost || invItem.lastCost || 0;
                    invItem.lastUpdated = new Date().toISOString();
                    delete invItem.orderRef;
                    delete invItem.poNumber;
                } else {
                    invItem = {
                        id: `inv_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                        sku: sku,
                        description: desc,
                        quantityInStock: hubQty,
                        quantityReserved: 0,
                        category: 'Mechanical',
                        unit: unit,
                        lastCost: cost,
                        minStockLevel: 0,
                        lastUpdated: new Date().toISOString()
                    };
                    db.inventory.push(invItem);
                }

                if (!invItem.logs) invItem.logs = [];
                invItem.logs.push({
                    timestamp: new Date().toISOString(),
                    message: `Transferred ${hubQty} ${unit} from Product Hub (Customer Order ${order.internalOrderNumber || order.customerReferenceNumber || 'N/A'}) to General Component Stock due to ${reason}.`,
                    status: 'RELEASED_TO_STOCK',
                    user: user || 'System'
                });

                console.log(`[Inventory Transfer] Transferred Trading Product to Component Stock: ${desc} (${hubQty} ${unit}). New Stock: ${invItem.quantityInStock}`);
                item.hubReceivedQty = 0;
            }

            // 2. Manufacturing / Standard Components
            (item.components || []).forEach(comp => {
                if (comp == null) return; // ERP-NULL-PART (O1-money): a null part holds no received stock
                if (specificCompId && comp.id !== specificCompId) return;
                // v1.0001334 round 5 (C-NEW-4, ERP-CNEW4-REJECT-CONSUMED, money / stock): a consumed PO part (bought on a supplier PO, used up by
                // production, still owed: consumedPoPartsOf) has no unit in stock and none reserved (reconcileInventory reserves nothing for a
                // CONSUMED part; units production released went to free stock at the release). Nothing of it is released here: before, an order
                // cancel (or the reopen after it) took its received quantity off the stock row's reservation a second time (another order's
                // reserved units on the same row fell) and moved it to releasedToStockQty. Its receipt figures stay as they are.
                if (consumedPoPartsOf({ id: order.id, items: [{ components: [comp] }] }, db.orders || []).length) return;

                let receivedQty = Number(comp.receivedQty) || (['RECEIVED', 'STOCKED', 'RESERVED'].includes(comp.status) ? Number(comp.quantity) || 0 : 0);
                // v1.0001338 (ERP-1338-OLDER (b), stored stock): an own-stock part (source STOCK, linked to its stock row) reserves its
                // quantity less the used units whatever its status (reconcileInventory), so it is let go here in any status: before, an
                // own-stock part of a trading line moved to the hub ('Manufactured') kept its link, so the order cancel / rollback left its
                // units reserved for a cancelled order (made-up ORD-X1: stock gear 6 / 3 instead of 6 / 1; 5 / 2 instead of 5 / 1 after a
                // delivery), also after the reopen. Released once, by reconcileInventory after the action (ERP-1337-C4).
                if (!receivedQty && !specificCompId && comp.source === 'STOCK' && comp.inventoryItemId) receivedQty = Math.max(0, (Number(comp.quantity) || 0) - (Number(comp.consumedQty) || 0));
                // v1.0001217 (CX06): a received outsourced service (procurement part of an Outsourcing line) never entered the warehouse
                // (receive-component books no inventory for it), so it is not released to stock either: no inventory row, no stock
                // movement; its received quantity stays on the component (the supplier ledger keeps the delivered value).
                if (receivedQty > 0 && !isStockOrder(order) && item.productionType === 'OUTSOURCING' && comp.source !== 'STOCK') {
                    if (!order.logs) order.logs = [];
                    order.logs.push(createAuditLog(`Service receipt kept: ${receivedQty} ${comp.unit || 'period'} of ${comp.description} (PO: ${comp.poNumber || 'N/A'}) is a delivered service, not stock; nothing is moved to the warehouse (${reason}).`, order.status, user || 'System'));
                    return;
                }
                if (receivedQty > 0) {
                    let invItem = db.inventory.find(i => i.id === comp.inventoryItemId);
                    if (!invItem) {
                        invItem = db.inventory.find(i => (i.sku && comp.componentNumber && i.sku.toLowerCase() === comp.componentNumber.toLowerCase()) || (i.description && comp.description && i.description.toLowerCase() === comp.description.toLowerCase()));
                    }

                    if (invItem) {
                        // v1.0001337 (ERP-1337-C4, stored stock): the customer reservation is NOT taken off here. reconcileInventory (run
                        // by every dispatch action after the switch, with the order as it was before the action) releases exactly what the
                        // part held reserved, once: this part loses its stock link below, so it reserves nothing afterwards. Before, this
                        // line released it too (and reject-order a third time when the part named the row by description), so a rollback,
                        // a cancel or a PO revert freed units another order still held reserved on the same row (made-up ORD-A9 rollback:
                        // inA 3 / 3 -> 3 / 0, ORD-A1's 2 received brackets became free stock). It also released units that were never
                        // reserved (a part found only by description, a part bought for stock, units production already used).
                        invItem.lastCost = comp.unitCost || invItem.lastCost || 0;
                        invItem.lastUpdated = new Date().toISOString();
                        // Unlink from customer order
                        delete invItem.orderRef;
                        delete invItem.poNumber;
                    } else {
                        invItem = {
                            id: `inv_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                            sku: comp.componentNumber || comp.supplierPartNumber || `SKU-${Date.now()}`,
                            description: comp.description,
                            quantityInStock: receivedQty,
                            quantityReserved: 0,
                            category: 'Mechanical',
                            unit: comp.unit || 'pcs',
                            lastCost: comp.unitCost || 0,
                            minStockLevel: 0,
                            lastUpdated: new Date().toISOString()
                        };
                        db.inventory.push(invItem);
                    }

                    if (!invItem.logs) invItem.logs = [];
                    invItem.logs.push({
                        timestamp: new Date().toISOString(),
                        message: `Released from Customer Order ${order.internalOrderNumber || order.customerReferenceNumber || 'N/A'} (PO: ${comp.poNumber || 'N/A'}) to General Component Stock (${receivedQty} ${comp.unit || invItem.unit || 'pcs'}) due to ${reason}.`,
                        status: 'RELEASED_TO_STOCK',
                        user: user || 'System'
                    });

                    console.log(`[Inventory Release] Released Component to Free Stock: ${comp.description} (${receivedQty} ${comp.unit}). Stock: ${invItem.quantityInStock}, Rsrv: ${invItem.quantityReserved}`);
                    // The supplier delivered these goods: the supplier ledger keeps counting them as delivered.
                    comp.releasedToStockQty = (Number(comp.releasedToStockQty) || 0) + receivedQty;
                    comp.receivedQty = 0;
                    delete comp.inventoryItemId;
                }
            });
        });
    };
// ==== END r13 ====

// ==== BEGIN r14 (cancel-reverse) ====
                const hdRejected = order.status === OrderStatus.REJECTED || order.status === 'REJECTED';
                order.items.forEach(item => {
                    (item.components || []).forEach(comp => {
                        const invItem = (db.inventory || []).find(i => i.id === comp.inventoryItemId);
                        if (invItem) {
                            // v1.0001345 round 2: a taken-from-stock part gives back what it reserves as well (its quantity less the units
                            // production used, nothing for a cancelled order, which gave it back at the cancel). Before, it gave back its whole
                            // quantity: made-up ORD-E1 (3 of k6 from stock, 1 used, 2 reserved) released 3, taking 1 off another order's reservation.
                            { const resQ = hdRejected ? null : compReservedQty(order, comp);
                              if (resQ > 0) invItem.quantityReserved = Math.max(0, Number(((Number(invItem.quantityReserved) || 0) - resQ).toFixed(3))); }
                            if (comp.source === 'STOCK' && ['RESERVED', 'AVAILABLE'].includes(comp.status)) {
                                // released above
                            } else if (['RECEIVED', 'STOCKED', 'IN_STOCK', 'CONSUMED', 'Manufactured'].includes(comp.status) && !comp.allocatedFromStockOrderId) { // v1.0001345 (O2): see DELIVERED_BACK_F; round 2: no allocation entry (its used units stay used)
                                if (comp.receivedQty && comp.receivedQty > 0) {
                                    invItem.quantityInStock = Math.max(0, (invItem.quantityInStock || 0) - comp.receivedQty);
                                }
                                if (comp.consumedQty && comp.consumedQty > 0) {
                                    invItem.quantityInStock = (invItem.quantityInStock || 0) + comp.consumedQty;
                                }
                            }
                            invItem.lastUpdated = new Date().toISOString();
                        }
                    });
                });
// ==== END r14 ====

// ==== BEGIN r18 (manufacture) ====
            case 'register-manufacturing':
                if (!payload.itemId || payload.qty === undefined) throw new Error("Item ID and quantity required");
                const mItem = order.items.find(i => i.id === payload.itemId);
                if (!mItem) throw new Error("Item not found");

                const prevQty = mItem.manufacturedQty || 0;
                const targetQty = mItem.quantity;
                const maxMfg = Math.max(0, targetQty - prevQty);

                if (payload.qty > maxMfg) {
                    throw new Error(`Cannot manufacture ${payload.qty} units. Only ${maxMfg} units remaining to meet target.`);
                }

                const actualPayloadQty = payload.qty;
                if (actualPayloadQty <= 0) break;

                mItem.manufacturedQty = prevQty + actualPayloadQty;
                order.logs.push(createAuditLog(`Manufactured ${actualPayloadQty} ${mItem.unit} of ${mItem.description} (${mItem.manufacturedQty}/${targetQty})`, order.status, user));

                // R23 (C12): consume the components in proportion to what was manufactured (only what production uses)
                if (mItem.productionType === 'MANUFACTURING') {
                    const effQ = getItemEffectiveQty(mItem) || targetQty || 0;
                    (mItem.components || []).forEach(comp => {
                        if (!comp.inventoryItemId || comp.source === 'CONSUMED' || !db.inventory || comp.manualConsumption) return; // CX07: what the factory consumed by hand is final; no proportional top-up
                        const invItem = db.inventory.find(inv => inv.id === comp.inventoryItemId);
                        if (!invItem) return;
                        const wanted = Math.min(comp.quantity || 0, Number(((comp.quantity || 0) * Math.min(1, mItem.manufacturedQty / (effQ || 1))).toFixed(3)));
                        const delta = Number((wanted - (comp.consumedQty || 0)).toFixed(3));
                        if (delta > 0) {
                            const cur = invItem.quantityInStock !== undefined ? invItem.quantityInStock : (invItem.quantity || 0);
                            invItem.quantityInStock = Math.max(0, cur - delta);
                            if (invItem.quantity !== undefined) delete invItem.quantity;
                            comp.consumedQty = (comp.consumedQty || 0) + delta;
                            if (comp.consumedQty >= (comp.quantity || 0) - 0.0005) comp.source = 'CONSUMED';
                        }
                    });
                }

                // Component Release Logic: If fully manufactured and user confirmed release
                // R22 (C02): outsourced lines consume nothing from the factory, so there is nothing to release (it zeroed cost, COGS and profit).
                if (mItem.manufacturedQty >= targetQty && payload.confirmRelease && mItem.productionType !== 'OUTSOURCING') {
                    (mItem.components || []).forEach(comp => {
                        const allocated = comp.quantity || 0;
                        const consumed = comp.consumedQty || 0;
                        const remaining = Math.max(0, allocated - consumed);

                        if (remaining > 0) {
                            // R23 (C12): the unused part was never consumed, so it is still in stock; releasing it only drops
                            // the reservation (reconcileInventory does that when comp.quantity is reduced to the consumed part).
                            let releasedHere = false;
                            if ((comp.source === 'STOCK' && comp.inventoryItemId) ||
                                (comp.source === 'PROCUREMENT' && (comp.status === 'RESERVED' || ['RECEIVED', 'STOCKED'].includes(comp.status)))) {
                                releasedHere = true;
                            }
                            
                            // R21 (C02): adjust quantity only for components really released back to stock.
                            // Outsourced/other components have no consumption basis; zeroing them lost quantity, cost, COGS and profit.
                            if (releasedHere) {
                                // R31 (2026-10-22): order cost is everything dedicated to the order, consumed or reserved in stock for the same PO
                                if (!comp.costBasisQty) comp.costBasisQty = allocated;
// ==== END r18 ====

// ==== BEGIN r19 (consume) ====
                if (!cfcComp) throw new Error("Component not found");

                const cfcTotalAllocated = cfcComp.quantity || 0;
                const cfcAlreadyConsumed = cfcComp.consumedQty || 0;
                const cfcRemaining = Math.max(0, cfcTotalAllocated - cfcAlreadyConsumed);

                if (payload.qty > cfcRemaining) {
                    throw new Error(`Cannot consume ${payload.qty} units. Only ${cfcRemaining} units remaining in allocation.`);
                }
                const cfcConsumedQty = payload.qty;
                if (cfcConsumedQty <= 0) throw new Error("Quantity must be greater than zero");

                // Deduct from inventory
                if (cfcComp.inventoryItemId && db.inventory) {
                    const cfcInvItem = db.inventory.find(inv => inv.id === cfcComp.inventoryItemId);
                    if (cfcInvItem) {
                        const currentStock = cfcInvItem.quantityInStock !== undefined ? cfcInvItem.quantityInStock : (cfcInvItem.quantity || 0);
                        if (cfcConsumedQty > currentStock) {
                            throw new Error(`Insufficient stock for component ${cfcComp.description}. Available: ${currentStock}, Requested: ${cfcConsumedQty}`);
                        }
                        cfcInvItem.quantityInStock = Math.max(0, currentStock - cfcConsumedQty);
                        if (cfcInvItem.quantity !== undefined) delete cfcInvItem.quantity;
                        // ERP-CONSUME-NORESERVE (coder consume): a stock item with no reservation field (or null, '', text, object) counts as 0 reserved here, like the other inventory paths; before, this log line threw and the consume was refused with a raw script error
                        console.log(`[Inventory] [CONSUME_COMP] Consumed ${cfcConsumedQty.toFixed(2)} of ${cfcInvItem.sku}. InStock: ${cfcInvItem.quantityInStock.toFixed(2)}, Reserved: ${(Number(cfcInvItem.quantityReserved) || 0).toFixed(2)}`);
                    }
                }

                cfcComp.consumedQty = cfcAlreadyConsumed + cfcConsumedQty;
                cfcComp.manualConsumption = true;
                order.logs.push(createAuditLog(
                    `[Factory] Consumed ${cfcConsumedQty.toFixed(2)} units of ${cfcComp.description}. (${cfcComp.consumedQty.toFixed(2)}/${cfcTotalAllocated} total)`,
                    order.status,
                    user
                ));

                if (cfcComp.consumedQty >= cfcTotalAllocated) {
                    cfcComp.source = 'CONSUMED';
                }
                break;
// ==== END r19 ====

// ==== BEGIN r20 (delivery) ====
                    if (typeof dItem.qty === 'string') dItem.qty = Number(dItem.qty);
                    const oItem = order.items.find(i => i.id === dItem.itemId);
                    if (oItem && dItem.qty > 0) {
                        // ERP-1345-DELIVERY-HISTORY: an older line without an id gets its id now (the same form the order save gives it) and the
                        // delivery record names that id, so Delivery History still finds the line after the save.
                        if (!oItem.id) oItem.id = `item_${Date.now()}_${order.items.indexOf(oItem)}_${Math.random().toString(36).substr(2, 5)}`;
                        deliveredRecItems.push({ ...dItem, itemId: oItem.id });
                        const delivered = Number(oItem.deliveredQty) || 0;
                        const shipped = Number(oItem.shippedQty) || 0;

                        if (dItem.qty > (shipped - delivered)) {
                            throw new Error(`Cannot deliver ${dItem.qty} units of ${oItem.description}. Only ${shipped - delivered} units are in transit on a truck.`);
                        }

                        oItem.deliveredQty = delivered + dItem.qty;
                        // TR11: goods delivered from warehouse stock leave the warehouse (on hand and reserved fall)
                        if (oItem.productionType === 'TRADING' && !isStockOrder(order)) {
                            let leftToTake = dItem.qty;
                            (oItem.components || []).forEach(sc => {
                                if ((sc.source !== 'STOCK' && !sc.viaWarehouse) || !sc.inventoryItemId || leftToTake <= 0) return;
                                const take = Math.min(leftToTake, (sc.quantity || 0) - (sc.consumedQty || 0));
                                if (take <= 0) return;
                                const invS = (db.inventory || []).find(x => x.id === sc.inventoryItemId);
                                if (invS) invS.quantityInStock = (invS.quantityInStock !== undefined ? invS.quantityInStock : (invS.quantity || 0)) - take;
                                sc.consumedQty = (sc.consumedQty || 0) + take;
                                leftToTake -= take;
                            });
                        }
                        deliveryDetails.push(`${dItem.qty} ${oItem.unit} of ${oItem.description}`);
                    }
                }

                // ERP-1345-DELIVERY-HISTORY: the record lists only the lines really delivered (with their line id); no record when no line matched
// ==== END r20 ====
