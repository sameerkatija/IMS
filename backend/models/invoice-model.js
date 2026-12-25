const prisma = require("../config/prisma");
const stockModel = require("./stock-model");
const ledgerModel = require("./ledger-model");
const glModel = require("./gl-model");
const fifoCostModel = require("./fifo-cost-model");
const systemModel = require("./system-model");
const { generateDocNumber } = require("../config/doc-number");

/**
 * Validates invoice header constraints (customer, credit limits, salesman, item uniqueness, costs).
 */
async function validateInvoiceData(tx, { customerId, salesmanId, saleType, discount = 0, transportDiscount = 0, paidAmount = 0, creditApplied = 0, documentStatus = "POSTED", items }) {
  // 1. Validate customer exists (if customerId is provided) and check credit limits
  if (customerId) {
    const customers = await tx.$queryRaw`
      SELECT * FROM "Customer" 
      WHERE id = ${customerId} 
      FOR UPDATE
    `;
    const customer = customers[0];
    if (!customer) {
      const error = new Error("Customer not found.");
      error.statusCode = 404;
      throw error;
    }
    if (!customer.isActive) {
      const error = new Error("Customer is inactive.");
      error.statusCode = 400;
      throw error;
    }

    if (creditApplied > 0) {
      const availableCredit = customer.balance < 0 ? Math.abs(Number(customer.balance)) : 0;
      if (creditApplied > availableCredit) {
        const error = new Error(`Applied credit (${creditApplied}) cannot exceed customer's available credit (${availableCredit}).`);
        error.statusCode = 400;
        throw error;
      }
    }
  } else {
    if (creditApplied > 0) {
      const error = new Error("Customer is required when applying credit.");
      error.statusCode = 400;
      throw error;
    }
  }

  // 2. Validate salesman exists and is active (if salesmanId is provided)
  if (salesmanId) {
    const salesman = await tx.salesman.findUnique({ where: { id: salesmanId } });
    if (!salesman) {
      const error = new Error("Salesman not found.");
      error.statusCode = 404;
      throw error;
    }
    if (!salesman.isActive) {
      const error = new Error("Cannot assign invoice to an inactive salesman.");
      error.statusCode = 400;
      throw error;
    }
  }

  // 3. Validate items
  const seenProductIds = new Set();
  for (const item of items) {
    if (seenProductIds.has(item.productId)) {
      const error = new Error(`Duplicate product ID ${item.productId} in items. Each product can only appear once per invoice.`);
      error.statusCode = 400;
      throw error;
    }
    seenProductIds.add(item.productId);
  }

  let subtotal = 0;
  let totalCost = 0;
  let totalItemDiscounts = 0;
  const productsMap = {};

  for (const item of items) {
    const product = await tx.product.findUnique({ where: { id: item.productId } });
    if (!product) {
      const error = new Error(`Product with ID ${item.productId} not found.`);
      error.statusCode = 404;
      throw error;
    }
    if (!product.isActive) {
      const error = new Error(`Product with ID ${item.productId} is inactive.`);
      error.statusCode = 400;
      throw error;
    }
    productsMap[item.productId] = product;

    const unitPrice = item.unitPrice !== undefined && item.unitPrice !== null ? item.unitPrice : Number(product.sellingPrice);
    subtotal += item.quantity * unitPrice;
    totalItemDiscounts += Number(item.discount || 0);
    totalCost += item.quantity * Number(product.weightedAvgCost);
  }

  // 4. Calculate invoice totals
  const finalDiscount = discount + totalItemDiscounts;
  const total = subtotal - finalDiscount;
  if (total < totalCost) {
    const error = new Error(`Invoice discount is too high. Invoice total after standard discount (Rs. ${total.toFixed(2)}) cannot go below the total cost price of the items (Rs. ${totalCost.toFixed(2)}).`);
    error.statusCode = 400;
    throw error;
  }

  if (transportDiscount < 0) {
    const error = new Error("Transport discount cannot be negative.");
    error.statusCode = 400;
    throw error;
  }

  if (transportDiscount > total) {
    const error = new Error(`Transport discount (Rs. ${transportDiscount.toFixed(2)}) cannot exceed the invoice total (Rs. ${total.toFixed(2)}).`);
    error.statusCode = 400;
    throw error;
  }

  const netPayable = total - transportDiscount;

  if (paidAmount < 0) {
    const error = new Error("Paid amount cannot be negative.");
    error.statusCode = 400;
    throw error;
  }

  if (creditApplied < 0) {
    const error = new Error("Applied credit cannot be negative.");
    error.statusCode = 400;
    throw error;
  }

  if (paidAmount + creditApplied > netPayable) {
    const error = new Error("Sum of paid amount and credit applied cannot exceed net payable amount.");
    error.statusCode = 400;
    throw error;
  }

  const validatedItems = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const product = productsMap[item.productId];
    const unitPrice = item.unitPrice !== undefined && item.unitPrice !== null ? item.unitPrice : Number(product.sellingPrice);
    const itemDiscount = Math.round(Math.max(0, Number(item.discount || 0)) * 100) / 100;
    const itemSubtotal = item.quantity * unitPrice;

    // Item totalPrice reflects strictly this item's own discount (never reduced by invoice-level Extra Disc)
    const itemTotalPrice = Math.round((itemSubtotal - itemDiscount) * 100) / 100;

    validatedItems.push({
      productId: item.productId,
      quantity: item.quantity,
      unitPrice,
      costPriceAtSale: Number(product.weightedAvgCost),
      discountType: item.discountType || null,
      discountValue: item.discountValue !== undefined && item.discountValue !== null ? Number(item.discountValue) : 0,
      discountAmount: itemDiscount,
      totalPrice: itemTotalPrice,
      product,
    });
  }

  const balanceDue = Math.max(0, total - transportDiscount - paidAmount - creditApplied);

  if (documentStatus === "POSTED") {
    if (saleType === "CREDIT" && !customerId) {
      const error = new Error("Customer is required for credit sales.");
      error.statusCode = 400;
      throw error;
    }

    if (balanceDue > 0 && !customerId) {
      const error = new Error("Customer is required when there is an outstanding balance due.");
      error.statusCode = 400;
      throw error;
    }
    if (saleType === "CASH" && balanceDue > 0) {
      const error = new Error("Cash sales must be paid in full upon confirmation.");
      error.statusCode = 400;
      throw error;
    }
  }

  const status = (paidAmount + creditApplied + transportDiscount) >= total ? "PAID" : ((paidAmount + creditApplied + transportDiscount) > 0 ? "PARTIALLY_PAID" : "UNPAID");

  return {
    subtotal,
    headerDiscount: Number(discount || 0),
    totalItemDiscounts,
    finalDiscount,
    total,
    transportDiscount,
    netPayable,
    balanceDue,
    status,
    validatedItems,
  };
}

/**
 * Posts stock deductions, customer payments, ledger entries, and GL journal entries atomically for a confirmed invoice.
 */
async function postInvoiceFinancialsAndStock(tx, invoice, validatedItems, { customerId, saleType, total, netPayable, transportDiscount, paidAmount, creditApplied, createdById }) {
  const invoiceNo = invoice.invoiceNo;

  // 1. Deduct stock for all items and consume from FIFO cost layers
  let totalFIFOCogs = 0;
  for (const item of validatedItems) {
    await stockModel.adjustStock(
      {
        productId: item.productId,
        quantity: item.quantity,
        type: "OUT",
        referenceType: "INVOICE",
        referenceId: invoice.id,
        description: `Invoice ${invoiceNo}`,
        createdById,
      },
      tx
    );

    // Consume from FIFO cost layers
    const fifoResult = await fifoCostModel.consumeFIFOCost(
      {
        productId: item.productId,
        quantity: item.quantity,
      },
      tx
    );

    // Update InvoiceItem with exact FIFO unit cost at sale
    await tx.invoiceItem.updateMany({
      where: {
        invoiceId: invoice.id,
        productId: item.productId,
      },
      data: {
        costPriceAtSale: fifoResult.effectiveUnitCostAtSale,
      },
    });

    totalFIFOCogs += fifoResult.totalCOGS;
  }

  // 2. Upfront payment recording
  let upfrontPayment = null;
  if (paidAmount > 0 && customerId) {
    upfrontPayment = await tx.customerPayment.create({
      data: {
        customerId,
        amount: paidAmount,
        paymentDate: invoice.invoiceDate,
        description: `Cash paid upfront for Invoice ${invoiceNo}`,
        createdById,
        allocations: {
          create: [
            {
              invoiceId: invoice.id,
              amountAllocated: paidAmount,
            },
          ],
        },
      },
    });
  }

  // 3. Customer Ledger Entries
  if (customerId) {
    if (saleType === "CREDIT") {
      const ledgerDebit = total;
      if (ledgerDebit > 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId,
            debit: ledgerDebit,
            credit: 0,
            referenceType: "INVOICE",
            referenceId: invoice.id,
            description: `Credit sale for Invoice ${invoiceNo}`,
          },
          tx
        );
      }

      if (transportDiscount > 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId,
            debit: 0,
            credit: transportDiscount,
            referenceType: "INVOICE",
            referenceId: invoice.id,
            description: `Transport discount allowance for Invoice ${invoiceNo}`,
          },
          tx
        );
      }

      if (paidAmount > 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId,
            debit: 0,
            credit: paidAmount,
            referenceType: "PAYMENT",
            referenceId: upfrontPayment ? upfrontPayment.id : invoice.id,
            description: `Cash payment upfront for Invoice ${invoiceNo}`,
          },
          tx
        );
      }
    } else if (saleType === "CASH" && creditApplied > 0) {
      await ledgerModel.recordCustomerLedgerEntry(
        {
          customerId,
          debit: creditApplied,
          credit: 0,
          referenceType: "INVOICE",
          referenceId: invoice.id,
          description: `Store credit applied to Cash Invoice ${invoiceNo}`,
        },
        tx
      );
    }
  }

  // 4. Transport expense record
  if (transportDiscount > 0) {
    const expenseCategoryName = "Transport";
    const expCategory = await tx.expenseCategory.upsert({
      where: { name: expenseCategoryName },
      update: {},
      create: { name: expenseCategoryName },
    });

    await tx.expense.create({
      data: {
        categoryId: expCategory.id,
        amount: transportDiscount,
        expenseDate: invoice.invoiceDate,
        description: `Transport expense for Invoice ${invoiceNo}`,
        createdById,
      },
    });
  }

  // 5. Post GL Journal Entries
  const totalCOGS = Math.round(totalFIFOCogs * 100) / 100;
  const glEntries = [];

  if (saleType === "CREDIT") {
    const arAmount = Math.round((netPayable - paidAmount - creditApplied) * 100) / 100;
    if (arAmount > 0) {
      glEntries.push({ code: "1100", debit: arAmount, credit: 0, description: `AR for Invoice ${invoiceNo}` });
    }
    if (paidAmount > 0) {
      glEntries.push({ code: "1000", debit: paidAmount, credit: 0, description: `Cash received upfront for Invoice ${invoiceNo}` });
    }
    if (creditApplied > 0) {
      glEntries.push({ code: "2100", debit: creditApplied, credit: 0, description: `Store credit applied to Invoice ${invoiceNo}` });
    }
  } else {
    const cashReceived = Math.round((netPayable - creditApplied) * 100) / 100;
    if (cashReceived > 0) {
      glEntries.push({ code: "1000", debit: cashReceived, credit: 0, description: `Cash for Invoice ${invoiceNo}` });
    }
    if (creditApplied > 0) {
      glEntries.push({ code: "2100", debit: creditApplied, credit: 0, description: `Store credit applied to Invoice ${invoiceNo}` });
    }
  }
  glEntries.push({ code: "4000", debit: 0, credit: total, description: `Sales Revenue for Invoice ${invoiceNo}` });

  if (transportDiscount > 0) {
    glEntries.push({ code: "6000", debit: transportDiscount, credit: 0, description: `Transport discount expense for Invoice ${invoiceNo}` });
  }

  if (totalCOGS > 0) {
    glEntries.push({ code: "5000", debit: totalCOGS, credit: 0, description: `COGS for Invoice ${invoiceNo}` });
    glEntries.push({ code: "1300", debit: 0, credit: totalCOGS, description: `Inventory asset reduction for Invoice ${invoiceNo}` });
  }

  await glModel.postGLJournalEntries(
    glEntries,
    { referenceType: "INVOICE", referenceId: invoice.id, createdById, entryDate: invoice.invoiceDate },
    tx
  );
}

// Helper: extract raw user note if description is packed JSON
function extractUserNote(description) {
  if (!description) return "";
  if (typeof description === "string" && description.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(description);
      if (parsed && typeof parsed === "object" && "itemDiscounts" in parsed) {
        return parsed.note || "";
      }
    } catch {}
  }
  return description;
}

// Helper: pack user description and item discount metadata without altering DB schema
function packDescription(userDescription, items) {
  const cleanNote = extractUserNote(userDescription);
  const itemDiscounts = (items || [])
    .filter((it) => it.discountType)
    .map((it) => ({
      productId: Number(it.productId),
      discountType: it.discountType,
      discountValue: it.discountValue !== undefined ? Number(it.discountValue) : undefined,
    }));

  if (itemDiscounts.length === 0) {
    return cleanNote || null;
  }

  return JSON.stringify({
    note: cleanNote || "",
    itemDiscounts,
  });
}

// Helper: unpack item discount metadata (prefers real DB columns, falls back to legacy description JSON)
function unpackInvoiceData(invoice) {
  if (!invoice) return invoice;
  let note = invoice.description;
  const legacyItemDiscountsMap = {};

  if (invoice.description && typeof invoice.description === "string" && invoice.description.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(invoice.description);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.itemDiscounts)) {
        note = parsed.note || null;
        parsed.itemDiscounts.forEach((d) => {
          legacyItemDiscountsMap[d.productId] = d;
        });
      }
    } catch {}
  }

  let computedItemDiscSum = 0;
  const items = (invoice.items || []).map((item) => {
    const legacy = legacyItemDiscountsMap[item.productId];
    const discountType = item.discountType || (legacy ? legacy.discountType : undefined);
    const hasColValue = item.discountValue !== null && item.discountValue !== undefined && Number(item.discountValue) > 0;
    const discountValue = hasColValue
      ? Number(item.discountValue)
      : (legacy && legacy.discountValue !== undefined ? Number(legacy.discountValue) : undefined);

    const qty = Number(item.quantity || 0);
    const unitP = Number(item.unitPrice || 0);
    const lineGross = qty * unitP;

    let discountAmount = item.discountAmount !== null && item.discountAmount !== undefined
      ? Number(item.discountAmount)
      : 0;

    if (discountAmount === 0 && legacy) {
      if (discountType === "%" && discountValue > 0) {
        discountAmount = Math.round(((lineGross * discountValue) / 100) * 100) / 100;
      } else if (discountType === "PER_PIECE" && discountValue > 0) {
        discountAmount = Math.round((qty * discountValue) * 100) / 100;
      } else if (discountType === "PKR" && discountValue > 0) {
        discountAmount = Math.round(discountValue * 100) / 100;
      }
    }

    computedItemDiscSum += discountAmount;

    return {
      ...item,
      discountType,
      discountValue,
      discountAmount,
    };
  });

  const colHeaderDiscount = invoice.headerDiscount !== null && invoice.headerDiscount !== undefined
    ? Number(invoice.headerDiscount)
    : 0;
  const headerDiscount = colHeaderDiscount > 0
    ? colHeaderDiscount
    : Math.max(0, Math.round((Number(invoice.discount || 0) - computedItemDiscSum) * 100) / 100);

  return {
    ...invoice,
    description: note,
    headerDiscount,
    items,
  };
}

/**
 * Creates a sales invoice transaction atomically.
 * Supports documentStatus: "DRAFT" or "POSTED".
 */
async function createInvoice({
  customerId,
  salesmanId,
  saleType = "CASH",
  invoiceDate,
  discount = 0,
  transportDiscount = 0,
  paidAmount = 0,
  creditApplied = 0,
  documentStatus = "POSTED",
  description,
  items,
  createdById,
}) {
  return prisma.$transaction(async (tx) => {
    const postingDate = invoiceDate ? new Date(invoiceDate) : new Date();
    await systemModel.verifyPeriodNotClosed(postingDate, tx);

    const {
      subtotal,
      headerDiscount,
      finalDiscount,
      total,
      netPayable,
      balanceDue,
      status,
      validatedItems,
    } = await validateInvoiceData(tx, {
      customerId,
      salesmanId,
      saleType,
      discount,
      transportDiscount,
      paidAmount,
      creditApplied,
      documentStatus,
      items,
    });

    // Check stock if posting immediately
    if (documentStatus === "POSTED") {
      for (const item of validatedItems) {
        if (item.product.stockQuantity < item.quantity) {
          const error = new Error(`Cannot post invoice: Insufficient stock for ${item.product.name}. Available: ${item.product.stockQuantity} pcs, Requested: ${item.quantity} pcs.`);
          error.statusCode = 400;
          throw error;
        }
      }
    }

    // Generate unique sequential invoice number
    const invoiceNo = await generateDocNumber(tx, "invoice", "INV");

    // Create the Invoice record
    const invoice = await tx.invoice.create({
      data: {
        invoiceNo,
        customerId,
        salesmanId,
        saleType,
        invoiceDate: postingDate,
        subtotal,
        discount: finalDiscount,
        headerDiscount,
        transportDiscount,
        total,
        paidAmount,
        creditApplied,
        balanceDue,
        status,
        documentStatus,
        description: extractUserNote(description) || null,
        createdById,
      },
    });

    // Save line items
    for (const item of validatedItems) {
      await tx.invoiceItem.create({
        data: {
          invoiceId: invoice.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          costPriceAtSale: item.costPriceAtSale,
          discountType: item.discountType,
          discountValue: item.discountValue,
          discountAmount: item.discountAmount,
          totalPrice: item.totalPrice,
        },
      });
    }

    // If POSTED immediately, execute financial and stock movements
    if (documentStatus === "POSTED") {
      await postInvoiceFinancialsAndStock(tx, invoice, validatedItems, {
        customerId,
        saleType,
        total,
        netPayable,
        transportDiscount,
        paidAmount,
        creditApplied,
        createdById,
      });
    }

    return unpackInvoiceData(invoice);
  });
}

/**
 * Updates an unconfirmed DRAFT invoice.
 * If documentStatus is set to POSTED, confirms and posts the invoice.
 */
async function updateInvoice(id, {
  customerId,
  salesmanId,
  saleType = "CASH",
  invoiceDate,
  discount = 0,
  transportDiscount = 0,
  paidAmount = 0,
  creditApplied = 0,
  documentStatus = "DRAFT",
  description,
  items,
}, createdById) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.invoice.findUnique({
      where: { id: Number(id) },
      include: { items: true },
    });

    if (!existing) {
      const error = new Error("Invoice not found.");
      error.statusCode = 404;
      throw error;
    }

    // Strictly enforce immutability on confirmed invoices
    if (existing.documentStatus === "POSTED") {
      const error = new Error("Invoice is confirmed and immutable. Confirmed invoices cannot be edited.");
      error.statusCode = 400;
      throw error;
    }

    const postingDate = invoiceDate ? new Date(invoiceDate) : existing.invoiceDate;
    await systemModel.verifyPeriodNotClosed(postingDate, tx);

    const {
      subtotal,
      headerDiscount,
      finalDiscount,
      total,
      netPayable,
      balanceDue,
      status,
      validatedItems,
    } = await validateInvoiceData(tx, {
      customerId: customerId !== undefined ? customerId : existing.customerId,
      salesmanId: salesmanId !== undefined ? salesmanId : existing.salesmanId,
      saleType: saleType || existing.saleType,
      discount,
      transportDiscount,
      paidAmount,
      creditApplied,
      documentStatus,
      items,
    });

    if (documentStatus === "POSTED") {
      for (const item of validatedItems) {
        if (item.product.stockQuantity < item.quantity) {
          const error = new Error(`Cannot post invoice: Insufficient stock for ${item.product.name}. Available: ${item.product.stockQuantity} pcs, Requested: ${item.quantity} pcs.`);
          error.statusCode = 400;
          throw error;
        }
      }
    }

    // Delete existing line items
    await tx.invoiceItem.deleteMany({
      where: { invoiceId: Number(id) },
    });

    // Update Invoice header
    const updatedInvoice = await tx.invoice.update({
      where: { id: Number(id) },
      data: {
        customerId: customerId !== undefined ? customerId : existing.customerId,
        salesmanId: salesmanId !== undefined ? salesmanId : existing.salesmanId,
        saleType: saleType || existing.saleType,
        invoiceDate: postingDate,
        subtotal,
        discount: finalDiscount,
        headerDiscount,
        transportDiscount,
        total,
        paidAmount,
        creditApplied,
        balanceDue,
        status,
        documentStatus: documentStatus || "DRAFT",
        description: description !== undefined
          ? (extractUserNote(description) || null)
          : (extractUserNote(existing.description) || null),
      },
    });

    // Recreate line items
    for (const item of validatedItems) {
      await tx.invoiceItem.create({
        data: {
          invoiceId: updatedInvoice.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          costPriceAtSale: item.costPriceAtSale,
          discountType: item.discountType,
          discountValue: item.discountValue,
          discountAmount: item.discountAmount,
          totalPrice: item.totalPrice,
        },
      });
    }

    // If confirmed now, post financials and stock
    if (documentStatus === "POSTED") {
      await postInvoiceFinancialsAndStock(tx, updatedInvoice, validatedItems, {
        customerId: updatedInvoice.customerId,
        saleType: updatedInvoice.saleType,
        total,
        netPayable,
        transportDiscount,
        paidAmount,
        creditApplied,
        createdById: createdById || updatedInvoice.createdById,
      });
    }

    return unpackInvoiceData(updatedInvoice);
  });
}

/**
 * Confirms a DRAFT invoice and makes it immutable.
 */
async function confirmInvoice(id, createdById) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.invoice.findUnique({
      where: { id: Number(id) },
      include: {
        items: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!existing) {
      const error = new Error("Invoice not found.");
      error.statusCode = 404;
      throw error;
    }

    if (existing.documentStatus === "POSTED") {
      const error = new Error("Invoice is already confirmed.");
      error.statusCode = 400;
      throw error;
    }

    await systemModel.verifyPeriodNotClosed(existing.invoiceDate, tx);

    // Verify stock availability
    for (const item of existing.items) {
      if (item.product.stockQuantity < item.quantity) {
        const error = new Error(`Cannot confirm invoice: Insufficient stock for ${item.product.name}. Available: ${item.product.stockQuantity} pcs, Requested: ${item.quantity} pcs.`);
        error.statusCode = 400;
        throw error;
      }
    }

    const validatedItems = existing.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      costPriceAtSale: Number(item.product.weightedAvgCost),
      totalPrice: Number(item.totalPrice),
      product: item.product,
    }));

    const total = Number(existing.total);
    const transportDiscount = Number(existing.transportDiscount || 0);
    const netPayable = total - transportDiscount;
    const paidAmount = Number(existing.paidAmount || 0);
    const creditApplied = Number(existing.creditApplied || 0);

    // Update documentStatus to POSTED
    const confirmedInvoice = await tx.invoice.update({
      where: { id: Number(id) },
      data: {
        documentStatus: "POSTED",
      },
    });

    // Post financials and stock
    await postInvoiceFinancialsAndStock(tx, confirmedInvoice, validatedItems, {
      customerId: existing.customerId,
      saleType: existing.saleType,
      total,
      netPayable,
      transportDiscount,
      paidAmount,
      creditApplied,
      createdById: createdById || existing.createdById,
    });

    return confirmedInvoice;
  });
}

/**
 * Deletes an unconfirmed DRAFT invoice.
 */
async function deleteDraftInvoice(id) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.invoice.findUnique({
      where: { id: Number(id) },
    });

    if (!existing) {
      const error = new Error("Invoice not found.");
      error.statusCode = 404;
      throw error;
    }

    if (existing.documentStatus === "POSTED") {
      const error = new Error("Confirmed invoices cannot be deleted.");
      error.statusCode = 400;
      throw error;
    }

    await tx.invoiceItem.deleteMany({
      where: { invoiceId: Number(id) },
    });

    await tx.invoice.delete({
      where: { id: Number(id) },
    });

    return { id: Number(id), invoiceNo: existing.invoiceNo };
  });
}

/**
 * OPTION A: Admin Invoice Correction / Edit for POSTED invoices.
 * Requires supervisor secret key.
 * Atomically adjusts stock, replaces line items, recalculates totals,
 * posts ledger adjustment for the delta, and refreshes GL entries.
 */
async function adminEditInvoice(id, {
  customerId,
  salesmanId,
  saleType,
  invoiceDate,
  discount,
  transportDiscount,
  paidAmount,
  creditApplied,
  description,
  items,
  secretKey,
  editReason,
}, createdById) {
  const env = require("../config/env");
  if (secretKey !== env.registrationSecret && secretKey !== env.superAdminKey) {
    const error = new Error("Invalid authorization secret key.");
    error.statusCode = 403;
    throw error;
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.invoice.findUnique({
      where: { id: Number(id) },
      include: { items: true, salesReturns: true },
    });

    if (!existing) {
      const error = new Error("Invoice not found.");
      error.statusCode = 404;
      throw error;
    }

    if (existing.documentStatus === "VOIDED") {
      const error = new Error("Cannot edit a VOIDED invoice.");
      error.statusCode = 400;
      throw error;
    }

    if ((existing.salesReturns || []).length > 0 || Number(existing.returnedAmount || 0) > 0) {
      const error = new Error("Cannot edit an invoice with recorded sales returns.");
      error.statusCode = 400;
      throw error;
    }

    const postingDate = invoiceDate ? new Date(invoiceDate) : existing.invoiceDate;
    await systemModel.verifyPeriodNotClosed(postingDate, tx);

    const finalCustomerId = customerId !== undefined ? customerId : existing.customerId;
    const finalSalesmanId = salesmanId !== undefined ? salesmanId : existing.salesmanId;
    const finalSaleType = saleType || existing.saleType;

    // Validate new data & line items
    const {
      subtotal,
      headerDiscount,
      finalDiscount,
      total,
      netPayable,
      balanceDue,
      status,
      validatedItems,
    } = await validateInvoiceData(tx, {
      customerId: finalCustomerId,
      salesmanId: finalSalesmanId,
      saleType: finalSaleType,
      discount,
      transportDiscount,
      paidAmount: paidAmount !== undefined ? paidAmount : existing.paidAmount,
      creditApplied: creditApplied !== undefined ? creditApplied : existing.creditApplied,
      documentStatus: "POSTED",
      items,
    });

    // 1 & 2. Delta-based Stock & FIFO Cost Layer Adjustments
    const oldItemsMap = new Map();
    for (const oldItem of existing.items) {
      oldItemsMap.set(oldItem.productId, oldItem);
    }
    const newProductIds = new Set(validatedItems.map((it) => it.productId));

    // A) Restore removed items completely (stock + FIFO)
    for (const oldItem of existing.items) {
      if (!newProductIds.has(oldItem.productId)) {
        await stockModel.adjustStock(
          {
            productId: oldItem.productId,
            quantity: oldItem.quantity,
            type: "IN",
            referenceType: "INVOICE",
            referenceId: existing.id,
            description: `Removed item restored - Admin Edit on Invoice ${existing.invoiceNo}`,
            createdById,
          },
          tx
        );

        await fifoCostModel.restoreFIFOCost(
          {
            productId: oldItem.productId,
            quantity: oldItem.quantity,
            unitCost: oldItem.costPriceAtSale,
            receivedDate: new Date(),
          },
          tx
        );
      }
    }

    // B) Process unchanged, modified, and newly added items using exact delta
    let totalFIFOCogs = 0;
    for (const newItem of validatedItems) {
      const oldItem = oldItemsMap.get(newItem.productId);

      if (!oldItem) {
        // Newly added item: deduct full newQty
        const currentProduct = await tx.product.findUnique({ where: { id: newItem.productId } });
        if (!currentProduct || currentProduct.stockQuantity < newItem.quantity) {
          const avail = currentProduct ? currentProduct.stockQuantity : 0;
          const error = new Error(`Insufficient stock for ${currentProduct ? currentProduct.name : 'product'}. Available: ${avail} pcs, Requested: ${newItem.quantity} pcs.`);
          error.statusCode = 400;
          throw error;
        }

        await stockModel.adjustStock(
          {
            productId: newItem.productId,
            quantity: newItem.quantity,
            type: "OUT",
            referenceType: "INVOICE",
            referenceId: existing.id,
            description: `Invoice ${existing.invoiceNo} (Added item)`,
            createdById,
          },
          tx
        );

        const fifoResult = await fifoCostModel.consumeFIFOCost(
          { productId: newItem.productId, quantity: newItem.quantity },
          tx
        );
        newItem.costPriceAtSale = fifoResult.effectiveUnitCostAtSale;
        totalFIFOCogs += fifoResult.totalCOGS;
      } else {
        const oldQty = Number(oldItem.quantity);
        const newQty = Number(newItem.quantity);
        const oldCost = Number(oldItem.costPriceAtSale || 0);
        const delta = newQty - oldQty;

        if (delta === 0) {
          // Quantity unchanged: zero stock movements, zero FIFO changes
          newItem.costPriceAtSale = oldCost;
          totalFIFOCogs += oldQty * oldCost;
        } else if (delta > 0) {
          // Quantity increased: deduct only the positive delta
          const currentProduct = await tx.product.findUnique({ where: { id: newItem.productId } });
          if (!currentProduct || currentProduct.stockQuantity < delta) {
            const avail = currentProduct ? currentProduct.stockQuantity : 0;
            const error = new Error(`Insufficient stock for ${currentProduct ? currentProduct.name : 'product'}. Available: ${avail} pcs, Additional needed: ${delta} pcs.`);
            error.statusCode = 400;
            throw error;
          }

          await stockModel.adjustStock(
            {
              productId: newItem.productId,
              quantity: delta,
              type: "OUT",
              referenceType: "INVOICE",
              referenceId: existing.id,
              description: `Invoice ${existing.invoiceNo} (Qty adjusted +${delta})`,
              createdById,
            },
            tx
          );

          const fifoResult = await fifoCostModel.consumeFIFOCost(
            { productId: newItem.productId, quantity: delta },
            tx
          );
          const blendedCOGS = (oldQty * oldCost) + fifoResult.totalCOGS;
          newItem.costPriceAtSale = Math.round((blendedCOGS / newQty) * 10000) / 10000;
          totalFIFOCogs += blendedCOGS;
        } else {
          // Quantity decreased: restore only the freed quantity
          const reduceQty = Math.abs(delta);
          await stockModel.adjustStock(
            {
              productId: newItem.productId,
              quantity: reduceQty,
              type: "IN",
              referenceType: "INVOICE",
              referenceId: existing.id,
              description: `Invoice ${existing.invoiceNo} (Qty adjusted -${reduceQty})`,
              createdById,
            },
            tx
          );

          await fifoCostModel.restoreFIFOCost(
            {
              productId: newItem.productId,
              quantity: reduceQty,
              unitCost: oldCost,
              receivedDate: new Date(),
            },
            tx
          );

          newItem.costPriceAtSale = oldCost;
          totalFIFOCogs += newQty * oldCost;
        }
      }
    }

    // 3. Delete old InvoiceItems and recreate with new items
    await tx.invoiceItem.deleteMany({ where: { invoiceId: existing.id } });
    for (const newItem of validatedItems) {
      await tx.invoiceItem.create({
        data: {
          invoiceId: existing.id,
          productId: newItem.productId,
          quantity: newItem.quantity,
          unitPrice: newItem.unitPrice,
          costPriceAtSale: newItem.costPriceAtSale,
          discountType: newItem.discountType,
          discountValue: newItem.discountValue,
          discountAmount: newItem.discountAmount,
          totalPrice: newItem.totalPrice,
        },
      });
    }

    // 4. Customer Ledger Adjustment (Only if CREDIT sale)
    if (finalCustomerId && finalSaleType === "CREDIT") {
      const oldNetCharge = Number(existing.total) - Number(existing.transportDiscount || 0);
      const newNetCharge = Number(total) - Number(transportDiscount || 0);
      const delta = Math.round((newNetCharge - oldNetCharge) * 100) / 100;

      if (delta > 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId: finalCustomerId,
            debit: delta,
            credit: 0,
            referenceType: "INVOICE",
            referenceId: existing.id,
            description: `Correction: ${editReason || "Item adjustment"} on Invoice ${existing.invoiceNo}`,
          },
          tx
        );
      } else if (delta < 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId: finalCustomerId,
            debit: 0,
            credit: Math.abs(delta),
            referenceType: "INVOICE",
            referenceId: existing.id,
            description: `Correction: ${editReason || "Item adjustment"} on Invoice ${existing.invoiceNo}`,
          },
          tx
        );
      }
    }

    // 5. Replace General Ledger entries cleanly
    await tx.gLJournalEntry.deleteMany({
      where: { referenceType: "INVOICE", referenceId: existing.id },
    });

    const totalCOGS = Math.round(totalFIFOCogs * 100) / 100;
    const glEntries = [];
    if (finalSaleType === "CREDIT") {
      const arAmount = Math.round((netPayable - Number(paidAmount !== undefined ? paidAmount : existing.paidAmount) - Number(creditApplied !== undefined ? creditApplied : existing.creditApplied)) * 100) / 100;
      if (arAmount > 0) {
        glEntries.push({ code: "1100", debit: arAmount, credit: 0, description: `AR for Invoice ${existing.invoiceNo}` });
      }
      if (Number(paidAmount !== undefined ? paidAmount : existing.paidAmount) > 0) {
        glEntries.push({ code: "1000", debit: Number(paidAmount !== undefined ? paidAmount : existing.paidAmount), credit: 0, description: `Cash received upfront for Invoice ${existing.invoiceNo}` });
      }
      if (Number(creditApplied !== undefined ? creditApplied : existing.creditApplied) > 0) {
        glEntries.push({ code: "2100", debit: Number(creditApplied !== undefined ? creditApplied : existing.creditApplied), credit: 0, description: `Store credit applied to Invoice ${existing.invoiceNo}` });
      }
    } else {
      const cashReceived = Math.round((netPayable - Number(creditApplied !== undefined ? creditApplied : existing.creditApplied)) * 100) / 100;
      if (cashReceived > 0) {
        glEntries.push({ code: "1000", debit: cashReceived, credit: 0, description: `Cash for Invoice ${existing.invoiceNo}` });
      }
      if (Number(creditApplied !== undefined ? creditApplied : existing.creditApplied) > 0) {
        glEntries.push({ code: "2100", debit: Number(creditApplied !== undefined ? creditApplied : existing.creditApplied), credit: 0, description: `Store credit applied to Invoice ${existing.invoiceNo}` });
      }
    }
    glEntries.push({ code: "4000", debit: 0, credit: total, description: `Sales Revenue for Invoice ${existing.invoiceNo}` });

    if (Number(transportDiscount || 0) > 0) {
      glEntries.push({ code: "6000", debit: Number(transportDiscount), credit: 0, description: `Transport discount expense for Invoice ${existing.invoiceNo}` });
    }

    if (totalCOGS > 0) {
      glEntries.push({ code: "5000", debit: totalCOGS, credit: 0, description: `COGS for Invoice ${existing.invoiceNo}` });
      glEntries.push({ code: "1300", debit: 0, credit: totalCOGS, description: `Inventory asset reduction for Invoice ${existing.invoiceNo}` });
    }

    await glModel.postGLJournalEntries(
      glEntries,
      { referenceType: "INVOICE", referenceId: existing.id, createdById, entryDate: postingDate },
      tx
    );

    // 6. Update Invoice record (store audit trail in correctionNotes, never in printable description)
    const baseNote = extractUserNote(description !== undefined ? description : existing.description) || "";
    const timestamp = new Date().toISOString();
    const auditEntry = `[${timestamp}] ${editReason || "Admin edited"}`;
    const prevCorrectionNotes = existing.correctionNotes || "";
    const nextCorrectionNotes = prevCorrectionNotes ? `${prevCorrectionNotes}\n${auditEntry}` : auditEntry;

    const updated = await tx.invoice.update({
      where: { id: existing.id },
      data: {
        customerId: finalCustomerId,
        salesmanId: finalSalesmanId,
        saleType: finalSaleType,
        invoiceDate: postingDate,
        subtotal,
        discount: finalDiscount,
        headerDiscount,
        transportDiscount: Number(transportDiscount || 0),
        total,
        paidAmount: Number(paidAmount !== undefined ? paidAmount : existing.paidAmount),
        creditApplied: Number(creditApplied !== undefined ? creditApplied : existing.creditApplied),
        balanceDue,
        status,
        documentStatus: "POSTED",
        description: baseNote || null,
        correctionNotes: nextCorrectionNotes,
      },
    });

    return unpackInvoiceData(updated);
  });
}

/**
 * OPTION B: Void / Cancel a POSTED invoice.
 * Requires supervisor secret key.
 * Restores stock, reverses customer ledger balance, posts reversing GL entries,
 * and marks the invoice as VOIDED.
 */
async function voidInvoice(id, { secretKey, reason }, createdById) {
  const env = require("../config/env");
  if (secretKey !== env.registrationSecret && secretKey !== env.superAdminKey) {
    const error = new Error("Invalid authorization secret key.");
    error.statusCode = 403;
    throw error;
  }

  return prisma.$transaction(async (tx) => {
    const invoice = await tx.invoice.findUnique({
      where: { id: Number(id) },
      include: {
        items: true,
        salesReturns: true,
      },
    });

    if (!invoice) {
      const error = new Error("Invoice not found.");
      error.statusCode = 404;
      throw error;
    }

    if (invoice.documentStatus === "VOIDED") {
      const error = new Error("Invoice is already voided.");
      error.statusCode = 400;
      throw error;
    }

    // Check if there are active sales returns
    const activeReturns = (invoice.salesReturns || []).length;
    if (activeReturns > 0 || Number(invoice.returnedAmount || 0) > 0) {
      const error = new Error("Cannot void an invoice with recorded sales returns. Please handle returns first.");
      error.statusCode = 400;
      throw error;
    }

    // Verify accounting period
    await systemModel.verifyPeriodNotClosed(invoice.invoiceDate, tx);

    const invoiceNo = invoice.invoiceNo;
    const customerId = invoice.customerId;
    const saleType = invoice.saleType;
    const total = Number(invoice.total || 0);
    const balanceDue = Number(invoice.balanceDue || 0);
    const paidAmount = Number(invoice.paidAmount || 0);
    const creditApplied = Number(invoice.creditApplied || 0);
    const transportDiscount = Number(invoice.transportDiscount || 0);

    // 1. Restore Stock for all line items
    for (const item of invoice.items) {
      await stockModel.adjustStock(
        {
          productId: item.productId,
          quantity: item.quantity,
          type: "IN",
          referenceType: "INVOICE",
          referenceId: invoice.id,
          description: `Restored stock - Voided Invoice ${invoiceNo}: ${reason}`,
          createdById,
        },
        tx
      );

      await fifoCostModel.restoreFIFOCost(
        {
          productId: item.productId,
          quantity: item.quantity,
          unitCost: item.costPriceAtSale,
          receivedDate: new Date(),
        },
        tx
      );
    }

    // 2. Reverse Customer Ledger
    if (customerId) {
      if (saleType === "CREDIT") {
        if (balanceDue > 0) {
          await ledgerModel.recordCustomerLedgerEntry(
            {
              customerId,
              debit: 0,
              credit: balanceDue,
              referenceType: "INVOICE",
              referenceId: invoice.id,
              description: `Voided Credit Invoice ${invoiceNo}: ${reason}`,
            },
            tx
          );
        }
        if (paidAmount > 0) {
          await ledgerModel.recordCustomerLedgerEntry(
            {
              customerId,
              debit: paidAmount,
              credit: 0,
              referenceType: "INVOICE",
              referenceId: invoice.id,
              description: `Cash refund for Voided Invoice ${invoiceNo}`,
            },
            tx
          );
        }
      } else if (saleType === "CASH" && creditApplied > 0) {
        await ledgerModel.recordCustomerLedgerEntry(
          {
            customerId,
            debit: 0,
            credit: creditApplied,
            referenceType: "INVOICE",
            referenceId: invoice.id,
            description: `Store credit restored for Voided Invoice ${invoiceNo}`,
          },
          tx
        );
      }
    }

    // 3. Post Reversing GL Journal Entries
    const totalCOGS = invoice.items.reduce((sum, item) => sum + (item.quantity * Number(item.costPriceAtSale || 0)), 0);
    const glEntries = [];

    if (total > 0) {
      glEntries.push({ code: "4000", debit: total, credit: 0, description: `Reversal of Sales Revenue for Voided Invoice ${invoiceNo}` });
    }

    if (saleType === "CREDIT") {
      if (balanceDue > 0) {
        glEntries.push({ code: "1100", debit: 0, credit: balanceDue, description: `AR reversal for Voided Invoice ${invoiceNo}` });
      }
      if (paidAmount > 0) {
        glEntries.push({ code: "1000", debit: 0, credit: paidAmount, description: `Cash refund for Voided Invoice ${invoiceNo}` });
      }
      if (creditApplied > 0) {
        glEntries.push({ code: "2100", debit: 0, credit: creditApplied, description: `Store credit reversal for Voided Invoice ${invoiceNo}` });
      }
    } else {
      const cashReceived = Math.round((total - transportDiscount - creditApplied) * 100) / 100;
      if (cashReceived > 0) {
        glEntries.push({ code: "1000", debit: 0, credit: cashReceived, description: `Cash refund for Voided Invoice ${invoiceNo}` });
      }
      if (creditApplied > 0) {
        glEntries.push({ code: "2100", debit: 0, credit: creditApplied, description: `Store credit restored for Voided Invoice ${invoiceNo}` });
      }
    }

    if (transportDiscount > 0) {
      glEntries.push({ code: "6000", debit: 0, credit: transportDiscount, description: `Transport expense reversal for Voided Invoice ${invoiceNo}` });
    }

    if (totalCOGS > 0) {
      glEntries.push({ code: "1300", debit: totalCOGS, credit: 0, description: `Inventory asset recovery for Voided Invoice ${invoiceNo}` });
      glEntries.push({ code: "5000", debit: 0, credit: totalCOGS, description: `COGS reversal for Voided Invoice ${invoiceNo}` });
    }

    if (glEntries.length > 0) {
      await glModel.postGLJournalEntries(
        glEntries,
        { referenceType: "INVOICE", referenceId: invoice.id, createdById, entryDate: new Date() },
        tx
      );
    }

    // 4. Update Invoice status
    const baseNote = extractUserNote(invoice.description) || "";
    const updated = await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        documentStatus: "VOIDED",
        balanceDue: 0,
        status: "PAID",
        description: packDescription(
          (baseNote ? `${baseNote} ` : "") + `[VOIDED: ${reason}]`,
          []
        ),
      },
    });

    return unpackInvoiceData(updated);
  });
}

/**
 * Returns all invoices matching filters, ordered by creation date desc.
 */
async function getAllInvoices({ where, skip, take }) {
  const invoices = await prisma.invoice.findMany({
    where,
    skip,
    take,
    include: {
      customer: {
        select: {
          name: true,
        },
      },
      salesman: {
        select: {
          name: true,
        },
      },
      items: {
        select: {
          productId: true,
          quantity: true,
          unitPrice: true,
          costPriceAtSale: true,
          discountType: true,
          discountValue: true,
          discountAmount: true,
          totalPrice: true,
        },
      },
      _count: {
        select: {
          items: true,
        },
      },
      salesReturns: {
        select: {
          id: true,
          returnNo: true,
          totalAmount: true,
        },
      },
    },
    orderBy: {
      createdAt: "desc",
    },
  });
  return invoices.map(unpackInvoiceData);
}

/**
 * Counts total invoices matching criteria.
 */
function countInvoices(where) {
  return prisma.invoice.count({ where });
}

/**
 * Fetches a single invoice details including its line items (joined with product info) and customer.
 */
async function getInvoiceById(id) {
  const invoice = await prisma.invoice.findUnique({
    where: { id: Number(id) },
    include: {
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              size: true,
              barcode: true,
              stockQuantity: true,
              sellingPrice: true,
              costPrice: true,
              category: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      },
      customer: true,
      salesman: true,
      createdBy: {
        select: {
          name: true,
        },
      },
      salesReturns: {
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  size: true,
                },
              },
            },
          },
        },
      },
    },
  });
  return unpackInvoiceData(invoice);
}

module.exports = {
  createInvoice,
  updateInvoice,
  adminEditInvoice,
  voidInvoice,
  confirmInvoice,
  deleteDraftInvoice,
  getAllInvoices,
  countInvoices,
  getInvoiceById,
};
