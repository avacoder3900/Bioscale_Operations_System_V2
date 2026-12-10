import mongoose from 'mongoose';
import { rogSessionSchema } from './rog-session.js';
import { purchaseOrderSchema } from './purchase-order.js';
import { supplierSchema } from './supplier.js';
import { receivingLotSchema } from './receiving-lot.js';
import { partSpecSchema } from './part-spec.js';

/**
 * ROG test mode. The same four record shapes as live receiving, kept in their
 * own throwaway collections so a test session can never be mistaken for, or
 * mixed into, real receiving. Test lots are NOT in receiving_lots, so nothing
 * else in BIMS (lot history, lot scan checks, inventory) can see them.
 */
export const RogTestSession = mongoose.models.RogTestSession
	|| mongoose.model('RogTestSession', rogSessionSchema, 'rog_test_sessions');

export const RogTestPurchaseOrder = mongoose.models.RogTestPurchaseOrder
	|| mongoose.model('RogTestPurchaseOrder', purchaseOrderSchema, 'rog_test_purchase_orders');

export const RogTestSupplier = mongoose.models.RogTestSupplier
	|| mongoose.model('RogTestSupplier', supplierSchema, 'rog_test_suppliers');

export const RogTestLot = mongoose.models.RogTestLot
	|| mongoose.model('RogTestLot', receivingLotSchema, 'rog_test_lots');

/** Specs uploaded during a test never reach the real part specs. */
export const RogTestPartSpec = mongoose.models.RogTestPartSpec
	|| mongoose.model('RogTestPartSpec', partSpecSchema, 'rog_test_part_specs');
