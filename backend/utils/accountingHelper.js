const prisma = require('../config/prisma');
const { evaluateFormula } = require('./accountingUtils');

/**
 * Ensure a ledger exists for a given name and group.
 * @param {Object} tx - Prisma transaction client (optional) or prisma instance
 * @param {string} name - Ledger name (e.g., "Customer Name")
 * @param {string} groupName - Account Group name (e.g., "Sundry Debtors")
 * @returns {Promise<Object>} - The Ledger object
 */
async function ensureLedger(tx, name, groupName) {
  const client = tx || prisma;

  // 1. Find the group first
  let group = await client.accountGroup.findFirst({
    where: { name: groupName }
  });

  if (!group) {
    const defaultGroupTypes = {
      'Sundry Debtors': 'ASSETS',
      'Sundry Creditors': 'LIABILITIES',
      'Sales Accounts': 'INCOME',
      'Purchase Accounts': 'EXPENSES',
      'Duties & Taxes': 'LIABILITIES',
      'Bank Accounts': 'ASSETS',
      'Cash-in-Hand': 'ASSETS',
      'Indirect Expenses': 'EXPENSES',
      'Direct Incomes': 'INCOME',
      'Stock-in-Hand': 'ASSETS',
      'Direct Expenses': 'EXPENSES',
      'Indirect Incomes': 'INCOME',
      'Fixed Assets': 'ASSETS',
      'Current Assets': 'ASSETS',
      'Current Liabilities': 'LIABILITIES',
      'Capital Account': 'LIABILITIES'
    };
    const groupType = defaultGroupTypes[groupName] || 'EXPENSES';

    try {
      group = await client.accountGroup.upsert({
        where: { name: groupName },
        update: {},
        create: {
          name: groupName,
          groupType: groupType
        }
      });
    } catch (err) {
      group = await client.accountGroup.findFirst({
        where: { name: groupName }
      });
    }
  }

  if (!group) {
    throw new Error(`Accounting Group '${groupName}' not found and could not be created. Please run seed script.`);
  }

  // 2. Find or Create Ledger
  // Note: Ledger names must be unique.
  const ledger = await client.ledger.upsert({
    where: { name: name },
    update: {}, // No update if exists
    create: {
      name: name,
      groupId: group.id,
      balanceType: group.groupType === 'ASSETS' || group.groupType === 'EXPENSES' ? 'DEBIT' : 'CREDIT',
      openingBalance: 0,
      description: `Auto-created for ${name}`
    }
  });

  return ledger;
}

/**
 * Create a specialized Voucher (Sales, Receipt, etc.) with Journal Entries
 * @param {Object} tx - Prisma Transaction Client
 * @param {Object} params - { type: 'SALES'|'RECEIPT', date: Date, amount: Float, narration: string, reference: string, createdBy: Int, branchId: Int }
 * @param {Array} entries - Array of { ledgerId: Int, type: 'DEBIT'|'CREDIT', amount: Float }
 */
async function postVoucher(tx, params, entries) {
  const { type, date, amount, narration, reference, createdBy, branchId } = params;

  const { generateVoucherNumber } = require('../services/dynamicPostingService');
  const voucherNumber = await generateVoucherNumber(tx, type);

  // Validate Totals
  const totalDebit = entries
    .filter(e => e.type === 'DEBIT')
    .reduce((sum, e) => sum + e.amount, 0);

  const totalCredit = entries
    .filter(e => e.type === 'CREDIT')
    .reduce((sum, e) => sum + e.amount, 0);

  // Allow small floating point diff
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    throw new Error(`Accounting Error: Dr (${totalDebit}) != Cr (${totalCredit}) in ${type}`);
  }

  const voucher = await tx.voucher.create({
    data: {
      voucherNumber,
      voucherType: type,
      date: date || new Date(),
      totalAmount: parseFloat(amount),
      narration,
      reference,
      status: 'POSTED',
      createdBy: createdBy || 1, // Default admin if null
      branchId: branchId ? parseInt(branchId) : null,
      entries: {
        create: entries.map(e => ({
          debitLedgerId: e.type === 'DEBIT' ? e.ledgerId : null,
          creditLedgerId: e.type === 'CREDIT' ? e.ledgerId : null,
          amount: parseFloat(e.amount),
          description: narration
        }))
      }
    }
  });

  return voucher;
}

/**
 * Get configured ledger ID for a specific transaction role.
 * Falls back to hardcoded defaults if not configured in TransactionPosting.
 * @param {Object} tx - Prisma Transaction Client
 * @param {string} transactionType - e.g. 'SALES'
 * @param {string} role - e.g. 'MAIN_ACCOUNT'
 * @param {string} defaultLedgerName - Fallback name
 * @param {string} defaultGroupName - Fallback group
 * @returns {Promise<Object>} - Ledger object
 */
async function getLedgerByRole(tx, transactionType, role, defaultLedgerName, defaultGroupName) {
  const client = tx || prisma;

  const setup = await client.transactionPosting.findUnique({
    where: {
      transactionType_role: {
        transactionType,
        role
      }
    },
    include: { ledger: true }
  });

  if (setup && setup.ledger) {
    // Return setup with ledger attached
    return {
      id: setup.ledger.id,
      name: setup.ledger.name,
      ledger: setup.ledger,
      targetTable: setup.targetTable,
      postingMethod: setup.postingMethod,
      amountField: setup.amountField,
      customFormula: setup.customFormula
    };
  }

  // Fallback to ensuring the default ledger exists
  const ledger = await ensureLedger(tx, defaultLedgerName, defaultGroupName);
  return {
    id: ledger.id,
    name: ledger.name,
    ledger: ledger,
    postingMethod: 'SUM',
    amountField: null,
    customFormula: null
  };
}

// evaluateFormula moved to accountingUtils.js to break circular dependency

const { postTransaction } = require('../services/dynamicPostingService');

/**
 * Centralized logic for Sale posting.
 */
async function processSalePosting(tx, sale, userId) {
  const { invoiceNumber, totalAmount, paidAmount, paymentMethod, saleDate, customer, taxAmount, subTotal } = sale;
  const grandTotal = parseFloat(String(totalAmount || 0));
  const isReturn = sale.isReturn === true;

  if (!grandTotal || grandTotal === 0) {
    console.warn('Sale totalAmount is 0, skipping accounting posting.');
    return;
  }

  // 1. Dynamic Posting for the Sale itself (if configured in TransactionPosting)
  let dynamicPosted = false;
  try {
    const dynamicResult = await postTransaction(tx, 'SALES', sale, userId, invoiceNumber, `Sales Invoice #${invoiceNumber}`);
    if (dynamicResult) {
      dynamicPosted = true;
    }
  } catch (err) {
    console.warn('Dynamic posting for SALES failed or incomplete, using fallback posting:', err.message);
  }

  // 2. If dynamic posting was not executed (e.g. no rules), use robust fallback posting
  if (!dynamicPosted) {
    let customerName = 'Walk-in Customer';
    if (customer && customer.name) {
      customerName = customer.name;
    } else if (sale.customerId) {
      const cust = await tx.customer.findUnique({ where: { id: parseInt(sale.customerId) } });
      if (cust && cust.name) customerName = cust.name;
    }

    const customerLedger = await ensureLedger(tx, customerName, 'Sundry Debtors');
    const salesLedger = await ensureLedger(tx, 'Sales Account', 'Sales Accounts');

    const entries = [];
    const tax = parseFloat(String(taxAmount || 0));
    const sub = parseFloat((grandTotal - tax).toFixed(2));
    const isReturn = sale.isReturn === true;

    if (isReturn) {
      const returnLedger = await ensureLedger(tx, 'Sales Return Account', 'Sales Accounts');
      entries.push({ ledgerId: returnLedger.id, type: 'DEBIT', amount: sub });
      if (tax > 0) {
        const halfTax = parseFloat((tax / 2).toFixed(2));
        const otherHalf = parseFloat((tax - halfTax).toFixed(2));
        const cgstLedger = await ensureLedger(tx, 'Output CGST', 'Duties & Taxes');
        const sgstLedger = await ensureLedger(tx, 'Output SGST', 'Duties & Taxes');
        entries.push({ ledgerId: cgstLedger.id, type: 'DEBIT', amount: halfTax });
        entries.push({ ledgerId: sgstLedger.id, type: 'DEBIT', amount: otherHalf });
      }
      entries.push({ ledgerId: customerLedger.id, type: 'CREDIT', amount: grandTotal });

      await postVoucher(tx, {
        type: 'JOURNAL',
        date: saleDate ? new Date(saleDate) : new Date(),
        amount: grandTotal,
        narration: `Sales Return Credit Note for #${invoiceNumber}${sale.originalInvoice ? ` (Orig: ${sale.originalInvoice})` : ''}`,
        reference: invoiceNumber,
        createdBy: userId,
        branchId: sale.branchId
      }, entries);

      // If refund was paid out in cash/bank for this return
      const refAmt = parseFloat(String(sale.refundAmount || 0));
      if (refAmt > 0) {
        const refundPayments = (sale.payments && sale.payments.length > 0)
          ? sale.payments
          : await tx.payment.findMany({ where: { saleId: sale.id, type: 'payment' } });

        if (refundPayments && refundPayments.length > 0) {
          const refundEntries = [];
          let totalRefundAmt = 0;
          for (const p of refundPayments) {
            const pAmt = parseFloat(String(p.amount || 0));
            if (pAmt <= 0) continue;
            const pMeth = p.method || 'Cash';
            let role = 'CASH';
            let defaultLedger = 'Cash';
            let defaultGroup = 'Cash-in-Hand';
            if (pMeth.toLowerCase().includes('online') || pMeth.toLowerCase().includes('bank') || pMeth.toLowerCase().includes('card') || pMeth.toLowerCase().includes('upi')) {
              role = 'BANK';
              defaultLedger = 'Bank Account';
              defaultGroup = 'Bank Accounts';
            }
            const assetLedger = await getLedgerByRole(tx, 'PAYMENT', role, defaultLedger, defaultGroup);
            refundEntries.push({ ledgerId: assetLedger.id, type: 'CREDIT', amount: pAmt });
            totalRefundAmt += pAmt;
          }
          if (refundEntries.length > 0) {
            refundEntries.unshift({ ledgerId: customerLedger.id, type: 'DEBIT', amount: totalRefundAmt });
            await postVoucher(tx, {
              type: 'PAYMENT',
              date: saleDate ? new Date(saleDate) : new Date(),
              amount: totalRefundAmt,
              narration: `Refund for Return Credit Note #${invoiceNumber}`,
              reference: invoiceNumber,
              createdBy: userId,
              branchId: sale.branchId
            }, refundEntries);
          }
        } else {
          let role = 'CASH';
          let defaultLedger = 'Cash';
          let defaultGroup = 'Cash-in-Hand';
          const payMethod = sale.paymentMethod || 'Cash';
          if (payMethod.toLowerCase().includes('online') || payMethod.toLowerCase().includes('bank') || payMethod.toLowerCase().includes('card') || payMethod.toLowerCase().includes('upi')) {
            role = 'BANK';
            defaultLedger = 'Bank Account';
            defaultGroup = 'Bank Accounts';
          }
          const assetLedger = await getLedgerByRole(tx, 'PAYMENT', role, defaultLedger, defaultGroup);
          await postVoucher(tx, {
            type: 'PAYMENT',
            date: saleDate ? new Date(saleDate) : new Date(),
            amount: refAmt,
            narration: `Refund for Return Credit Note #${invoiceNumber}`,
            reference: invoiceNumber,
            createdBy: userId,
            branchId: sale.branchId
          }, [
            { ledgerId: customerLedger.id, type: 'DEBIT', amount: refAmt },
            { ledgerId: assetLedger.id, type: 'CREDIT', amount: refAmt }
          ]);
        }
      }
    } else {
      entries.push({ ledgerId: customerLedger.id, type: 'DEBIT', amount: grandTotal });

      if (tax > 0) {
        entries.push({ ledgerId: salesLedger.id, type: 'CREDIT', amount: sub });
        const halfTax = parseFloat((tax / 2).toFixed(2));
        const otherHalf = parseFloat((tax - halfTax).toFixed(2));
        const cgstLedger = await ensureLedger(tx, 'Output CGST', 'Duties & Taxes');
        const sgstLedger = await ensureLedger(tx, 'Output SGST', 'Duties & Taxes');
        entries.push({ ledgerId: cgstLedger.id, type: 'CREDIT', amount: halfTax });
        entries.push({ ledgerId: sgstLedger.id, type: 'CREDIT', amount: otherHalf });
      } else {
        entries.push({ ledgerId: salesLedger.id, type: 'CREDIT', amount: grandTotal });
      }

      const voucherNarration = sale.voucherCode ? ` [Voucher: ${sale.voucherCode} Discount: ${sale.voucherDiscount}]` : '';
      await postVoucher(tx, {
        type: 'SALES',
        date: saleDate ? new Date(saleDate) : new Date(),
        amount: grandTotal,
        narration: `Sales Invoice #${invoiceNumber}${voucherNarration}`,
        reference: invoiceNumber,
        createdBy: userId,
        branchId: sale.branchId
      }, entries);
    }
  }

  // 3. Handle Receipt if paid (for regular sales / exchanges)
  const paid = parseFloat(String(paidAmount || 0));
  if (!isReturn && paid > 0) {
    let customerName = 'Walk-in Customer';
    if (customer && customer.name) {
      customerName = customer.name;
    } else if (sale.customerId) {
      const cust = await tx.customer.findUnique({ where: { id: parseInt(sale.customerId) } });
      if (cust && cust.name) customerName = cust.name;
    }
    const customerLedger = await ensureLedger(tx, customerName, 'Sundry Debtors');

    const receiptPayments = (sale.payments && sale.payments.length > 0)
      ? sale.payments
      : await tx.payment.findMany({ where: { saleId: sale.id, type: 'receipt' } });

    if (receiptPayments && receiptPayments.length > 0) {
      const receiptEntries = [];
      let totalReceiptAmt = 0;
      for (const p of receiptPayments) {
        const pAmt = parseFloat(String(p.amount || 0));
        if (pAmt <= 0) continue;
        const pMeth = p.method || 'Cash';
        let role = 'CASH';
        let defaultLedger = 'Cash';
        let defaultGroup = 'Cash-in-Hand';
        if (pMeth.toLowerCase().includes('online') || pMeth.toLowerCase().includes('bank') || pMeth.toLowerCase().includes('card') || pMeth.toLowerCase().includes('upi')) {
          role = 'BANK';
          defaultLedger = 'Bank Account';
          defaultGroup = 'Bank Accounts';
        }
        const assetLedger = await getLedgerByRole(tx, 'PAYMENT', role, defaultLedger, defaultGroup);
        receiptEntries.push({ ledgerId: assetLedger.id, type: 'DEBIT', amount: pAmt });
        totalReceiptAmt += pAmt;
      }
      if (receiptEntries.length > 0) {
        receiptEntries.push({ ledgerId: customerLedger.id, type: 'CREDIT', amount: totalReceiptAmt });
        await postVoucher(tx, {
          type: 'RECEIPT',
          date: saleDate ? new Date(saleDate) : new Date(),
          amount: totalReceiptAmt,
          narration: `Payment for #${invoiceNumber}`,
          reference: invoiceNumber,
          createdBy: userId,
          branchId: sale.branchId
        }, receiptEntries);
      }
    } else {
      const payMethod = paymentMethod || 'Cash';
      let role = 'CASH';
      let defaultLedger = 'Cash';
      let defaultGroup = 'Cash-in-Hand';

      if (payMethod.toLowerCase().includes('online') || payMethod.toLowerCase().includes('bank') || payMethod.toLowerCase().includes('card') || payMethod.toLowerCase().includes('upi')) {
        role = 'BANK';
        defaultLedger = 'Bank Account';
        defaultGroup = 'Bank Accounts';
      }

      const assetLedger = await getLedgerByRole(tx, 'PAYMENT', role, defaultLedger, defaultGroup);

      await postVoucher(tx, {
        type: 'RECEIPT',
        date: saleDate ? new Date(saleDate) : new Date(),
        amount: paid,
        narration: `Payment for #${invoiceNumber}`,
        reference: invoiceNumber,
        createdBy: userId,
        branchId: sale.branchId
      }, [
        { ledgerId: assetLedger.id, type: 'DEBIT', amount: paid },
        { ledgerId: customerLedger.id, type: 'CREDIT', amount: paid }
      ]);
    }
  }
}

/**
 * Centralized logic for Purchase posting.
 * Uses hardcoded Dr/Cr logic so it works even if TransactionPosting DB rules are missing.
 */
async function processPurchasePosting(tx, purchase, userId) {
  const reference = purchase.invoiceNumber || `PUR-${purchase.id}`;
  const { paymentMethod, purchaseDate, supplier } = purchase;
  const totalAmount = parseFloat(String(purchase.totalAmount || 0));

  if (!totalAmount || totalAmount === 0) {
    console.warn('Purchase totalAmount is 0, skipping accounting posting.');
    return;
  }

  // 1. Resolve ledgers
  const purchaseLedger = await ensureLedger(tx, 'Purchase Account', 'Purchase Accounts');
  const supplierLedger = supplier
    ? await ensureLedger(tx, supplier.name, 'Sundry Creditors')
    : await ensureLedger(tx, 'Sundry Creditors (General)', 'Sundry Creditors');

  // 2. Separate base purchase amount and tax amount
  const taxAmount = parseFloat(String(purchase.taxAmount || 0));
  const subTotal = parseFloat(String(purchase.subTotal || 0));
  const baseAmount = subTotal > 0 ? subTotal : (taxAmount > 0 ? totalAmount - taxAmount : totalAmount);

  const entries = [];

  if (taxAmount > 0) {
    const taxLedger = await ensureLedger(tx, 'Tax Account', 'Duties & Taxes');
    entries.push({ ledgerId: purchaseLedger.id, type: 'DEBIT', amount: baseAmount });
    entries.push({ ledgerId: taxLedger.id, type: 'DEBIT', amount: taxAmount });
    entries.push({ ledgerId: supplierLedger.id, type: 'CREDIT', amount: totalAmount });
  } else {
    entries.push({ ledgerId: purchaseLedger.id, type: 'DEBIT', amount: totalAmount });
    entries.push({ ledgerId: supplierLedger.id, type: 'CREDIT', amount: totalAmount });
  }

  // 3. Post Purchase Voucher
  const mainNarration = `${paymentMethod || 'Credit'} Purchase Bill #${reference}`;
  await postVoucher(tx, {
    type: 'PURCHASE',
    date: purchaseDate || new Date(),
    amount: totalAmount,
    narration: mainNarration,
    reference: reference,
    createdBy: userId,
    branchId: purchase.branchId
  }, entries);

  // 3. If Payment is not Credit, also settle the Supplier Ledger (Cr Bank/Cash, Dr Supplier)
  const isSettled = paymentMethod && paymentMethod.toUpperCase() !== 'CREDIT';

  if (isSettled) {
    let paymentLedger;
    const methodUpper = paymentMethod.toUpperCase();
    if (methodUpper.includes('CASH')) {
      paymentLedger = await getLedgerByRole(tx, 'PAYMENT', 'CASH', 'Cash', 'Cash-in-Hand');
    } else {
      paymentLedger = await getLedgerByRole(tx, 'PAYMENT', 'BANK', 'Bank Account', 'Bank Accounts');
    }

    await postVoucher(tx, {
      type: 'PAYMENT',
      date: purchaseDate || new Date(),
      amount: totalAmount,
      narration: `${paymentMethod} Settlement for Bill #${reference}`,
      reference: reference,
      createdBy: userId,
      branchId: purchase.branchId
    }, [
      { ledgerId: supplierLedger.id, type: 'DEBIT', amount: totalAmount },
      { ledgerId: paymentLedger.id, type: 'CREDIT', amount: totalAmount }
    ]);
  }
}

/**
 * Validate and resolve branch filtering for accounting reports and operations.
 * Enforces strict user authorization:
 * - If user is bound to a branch (req.user.branchId is set):
 *     - Only permitted to access their assigned branch.
 *     - Requesting another branch returns 403 Forbidden.
 *     - Requesting 'all' resolves safely to their assigned branch.
 * - If user is global admin (req.user.role === 'admin' && !req.user.branchId):
 *     - Can request any specific branch or 'all' (consolidated).
 * @param {Object} req - Express request
 * @param {string|number} requestedBranchId - Query param branchId
 * @returns {Promise<Object>} { branchId, isConsolidated, activeBranch, branches, branchFilter }
 */
async function resolveBranchFilter(req, requestedBranchId) {
  // Normalize requestedBranchId against object passing, undefined, null, or stringified objects
  if (typeof requestedBranchId === 'object' && requestedBranchId !== null) {
    requestedBranchId = requestedBranchId.id || requestedBranchId.value || requestedBranchId.branchId || null;
  }
  if (
    requestedBranchId === '[object Object]' ||
    requestedBranchId === 'undefined' ||
    requestedBranchId === 'null' ||
    requestedBranchId === '' ||
    requestedBranchId === undefined
  ) {
    requestedBranchId = null;
  }

  const user = req.user || {};
  const allBranches = await prisma.branch.findMany({
    where: { isActive: true },
    select: { id: true, name: true, currencyCode: true, currencySymbol: true },
    orderBy: { id: 'asc' }
  });

  // User restricted to a specific branch
  if (user.branchId) {
    const parsedRequested = requestedBranchId ? parseInt(requestedBranchId) : null;
    if (parsedRequested && !isNaN(parsedRequested) && parsedRequested !== user.branchId) {
      const err = new Error('Access denied: You do not have permission to access another branch');
      err.status = 403;
      throw err;
    }
    const userBranch = allBranches.find(b => b.id === user.branchId) || null;
    return {
      branchId: user.branchId,
      isConsolidated: false,
      activeBranch: userBranch,
      branches: userBranch ? [userBranch] : [],
      branchFilter: { branchId: user.branchId }
    };
  }

  // Global Admin
  if (!requestedBranchId || requestedBranchId === 'all') {
    return {
      branchId: null,
      isConsolidated: true,
      activeBranch: null,
      branches: allBranches,
      branchFilter: {}
    };
  }

  const parsedId = parseInt(requestedBranchId);
  if (isNaN(parsedId)) {
    return {
      branchId: null,
      isConsolidated: true,
      activeBranch: null,
      branches: allBranches,
      branchFilter: {}
    };
  }

  const targetBranch = allBranches.find(b => b.id === parsedId);
  if (!targetBranch) {
    const err = new Error('Branch not found');
    err.status = 404;
    throw err;
  }

  return {
    branchId: parsedId,
    isConsolidated: false,
    activeBranch: targetBranch,
    branches: allBranches,
    branchFilter: { branchId: parsedId }
  };
}

/**
 * Build a lookup map of AccountGroup id -> { group, ancestorNames: Set<string>, ancestorTypes: Set<string> }
 * so sub-groups inherit eligibility from their parent groups.
 */
function buildGroupHierarchyMap(groups) {
  const byId = new Map((groups || []).map(g => [g.id, g]));
  const hierarchyMap = new Map();

  for (const group of groups || []) {
    const ancestorNames = new Set();
    const ancestorTypes = new Set();
    const visited = new Set();
    let current = group;

    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      if (current.name) ancestorNames.add(current.name.trim().toLowerCase());
      if (current.groupType) ancestorTypes.add(current.groupType.trim().toUpperCase());
      current = current.parentId ? byId.get(current.parentId) : null;
    }

    hierarchyMap.set(group.id, { group, ancestorNames, ancestorTypes });
  }

  return hierarchyMap;
}

const RECEIPT_DEBIT_GROUP_NAMES = new Set(['cash-in-hand', 'bank accounts']);
const RECEIPT_EXCLUDED_CREDIT_GROUPS = new Set(['cash-in-hand', 'bank accounts', 'stock-in-hand']);
const RECEIPT_EXCLUDED_CREDIT_LEDGER_NAMES = new Set(['stock-in-hand']);

/**
 * Determine if a ledger is eligible for a Receipt Voucher on the given side ('DEBIT' | 'CREDIT')
 * using AccountGroup hierarchy, groupType, and TransactionPosting rules.
 */
function isLedgerEligibleForReceipt(ledger, side, groupHierarchyMap, postingRules = []) {
  if (!ledger || ledger.isActive === false) return false;

  const normalizedSide = String(side || '').toUpperCase();
  const groupInfo = groupHierarchyMap.get(ledger.groupId);
  const ancestorNames = groupInfo?.ancestorNames || new Set(
    ledger.group?.name ? [ledger.group.name.trim().toLowerCase()] : []
  );
  const ancestorTypes = groupInfo?.ancestorTypes || new Set(
    ledger.group?.groupType ? [ledger.group.groupType.trim().toUpperCase()] : []
  );

  // Check explicit TransactionPosting rules first
  const matchingRule = (postingRules || []).find(rule => {
    if (rule.ledgerId !== ledger.id) return false;
    const txType = String(rule.transactionType || '').toUpperCase();
    const ruleSide = String(rule.side || '').toUpperCase();
    const ruleRole = String(rule.role || '').toUpperCase();

    if (normalizedSide === 'DEBIT') {
      return (
        (txType === 'RECEIPT' && ruleSide === 'DEBIT') ||
        ((txType === 'RECEIPT' || txType === 'PAYMENT') && ['CASH', 'BANK', 'RECEIPT_DEBIT', 'DEPOSIT'].includes(ruleRole))
      );
    }

    if (normalizedSide === 'CREDIT') {
      return txType === 'RECEIPT' && ruleSide === 'CREDIT';
    }

    return false;
  });

  if (matchingRule) return true;

  if (normalizedSide === 'DEBIT') {
    // Destination Account (Debit): Cash-in-Hand, Bank Accounts, or their sub-groups
    for (const name of ancestorNames) {
      if (RECEIPT_DEBIT_GROUP_NAMES.has(name)) return true;
    }
    return false;
  }

  if (normalizedSide === 'CREDIT') {
    // Source / Income Account (Credit):
    // Exclude Cash/Bank (belongs in Contra) and Stock-in-Hand (inventory)
    for (const name of ancestorNames) {
      if (RECEIPT_EXCLUDED_CREDIT_GROUPS.has(name)) return false;
    }
    if (RECEIPT_EXCLUDED_CREDIT_LEDGER_NAMES.has(String(ledger.name || '').trim().toLowerCase())) {
      return false;
    }

    // Allow Income, Equity/Capital, Liabilities (Loans, Creditors, Duties & Taxes, Current Liabilities),
    // Sundry Debtors, and applicable Assets (Current Assets / Fixed Assets)
    if (
      ancestorTypes.has('INCOME') ||
      ancestorTypes.has('EQUITY') ||
      ancestorTypes.has('LIABILITIES') ||
      ancestorNames.has('capital account') ||
      ancestorNames.has('sundry debtors') ||
      ancestorNames.has('current assets') ||
      ancestorNames.has('fixed assets')
    ) {
      return true;
    }

    return false;
  }

  return false;
}

/**
 * Fetch AccountGroups and TransactionPosting rules needed for Receipt Voucher eligibility.
 */
async function getReceiptEligibilityContext(client) {
  const db = client || prisma;
  const [groups, postingRules] = await Promise.all([
    db.accountGroup.findMany({
      select: { id: true, name: true, groupType: true, parentId: true }
    }),
    db.transactionPosting.findMany({
      where: {
        transactionType: { in: ['RECEIPT', 'PAYMENT'] }
      },
      select: { transactionType: true, role: true, side: true, ledgerId: true }
    })
  ]);

  return {
    groupHierarchyMap: buildGroupHierarchyMap(groups),
    postingRules
  };
}

/**
 * Validate debit & credit ledgers for a Receipt Voucher against accounting rules.
 */
async function validateReceiptVoucherLedgers(client, debitLedgerId, creditLedgerId) {
  const db = client || prisma;
  const parsedDebitId = parseInt(debitLedgerId);
  const parsedCreditId = parseInt(creditLedgerId);

  if (!parsedDebitId || !parsedCreditId || isNaN(parsedDebitId) || isNaN(parsedCreditId)) {
    const err = new Error('Valid Destination (Debit) and Source (Credit) ledgers are required');
    err.status = 400;
    throw err;
  }

  if (parsedDebitId === parsedCreditId) {
    const err = new Error('Destination (Debit) and Source (Credit) accounts cannot be the same ledger');
    err.status = 400;
    throw err;
  }

  const [debitLedger, creditLedger, context] = await Promise.all([
    db.ledger.findUnique({ where: { id: parsedDebitId }, include: { group: true } }),
    db.ledger.findUnique({ where: { id: parsedCreditId }, include: { group: true } }),
    getReceiptEligibilityContext(db)
  ]);

  if (!debitLedger || !debitLedger.isActive) {
    const err = new Error('Selected Destination (Debit) ledger does not exist or is inactive');
    err.status = 400;
    throw err;
  }

  if (!creditLedger || !creditLedger.isActive) {
    const err = new Error('Selected Source (Credit) ledger does not exist or is inactive');
    err.status = 400;
    throw err;
  }

  if (!isLedgerEligibleForReceipt(debitLedger, 'DEBIT', context.groupHierarchyMap, context.postingRules)) {
    const err = new Error(`Ledger '${debitLedger.name}' (${debitLedger.group?.name || 'Unknown'}) is not an eligible receiving account for a Receipt Voucher`);
    err.status = 400;
    throw err;
  }

  if (!isLedgerEligibleForReceipt(creditLedger, 'CREDIT', context.groupHierarchyMap, context.postingRules)) {
    const err = new Error(`Ledger '${creditLedger.name}' (${creditLedger.group?.name || 'Unknown'}) is not an eligible source/credit account for a Receipt Voucher`);
    err.status = 400;
    throw err;
  }

  return { debitLedger, creditLedger };
}

module.exports = {
  ensureLedger,
  postVoucher,
  getLedgerByRole,
  evaluateFormula,
  processSalePosting,
  processPurchasePosting,
  resolveBranchFilter,
  buildGroupHierarchyMap,
  isLedgerEligibleForReceipt,
  getReceiptEligibilityContext,
  validateReceiptVoucherLedgers
};
