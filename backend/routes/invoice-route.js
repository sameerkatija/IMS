const express = require("express");
const router = express.Router();
const invoiceController = require("../controllers/invoice-controller");
const validate = require("../middlewares/zod-schema-validator");
const { createInvoiceSchema, updateInvoiceSchema, adminEditInvoiceSchema, voidInvoiceSchema } = require("../config/zod-schema");

// Create sales invoice (DRAFT or POSTED)
router.post("/", validate(createInvoiceSchema), invoiceController.createInvoice);

// Get list of invoices
router.get("/", invoiceController.listInvoices);

// Get detailed info of a single invoice
router.get("/:id", invoiceController.getInvoiceById);

// Update a DRAFT invoice
router.put("/:id", validate(updateInvoiceSchema), invoiceController.updateInvoice);

// Option A: Admin edit for a POSTED invoice (requires supervisor secret key)
router.put("/:id/admin-edit", validate(adminEditInvoiceSchema), invoiceController.adminEditInvoice);

// Option B: Void / cancel a POSTED invoice (requires supervisor secret key)
router.post("/:id/void", validate(voidInvoiceSchema), invoiceController.voidInvoice);

// Confirm and lock a DRAFT invoice (makes it immutable)
router.post("/:id/confirm", invoiceController.confirmInvoice);

// Delete an unconfirmed DRAFT invoice
router.delete("/:id", invoiceController.deleteDraftInvoice);

module.exports = router;
