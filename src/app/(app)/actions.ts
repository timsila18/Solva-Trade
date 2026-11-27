"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getActiveBusinessId } from "@/lib/tenant";
import { mapWithConcurrency } from "@/lib/map-with-concurrency";

type SupabaseWorkspaceClient = ReturnType<typeof createSupabaseAdminClient> | Awaited<ReturnType<typeof createSupabaseServerClient>>;

function safeText(value: FormDataEntryValue | null, fallback: string) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || fallback;
}

function documentFieldParams(formData: FormData) {
  const params = new URLSearchParams();
  for (const [key, value] of formData.entries()) {
    if (key === "field_payment_pin" || !key.startsWith("field_") || typeof value !== "string" || !value.trim()) continue;
    const fieldKey = key.slice("field_".length);
    const label = safeText(formData.get(`label_${fieldKey}`), fieldKey.replaceAll("_", " "));
    params.append(`field_${fieldKey}`, value.trim());
    params.append(`label_${fieldKey}`, label);
  }
  return params;
}

function appendGeneratedDocumentField(params: URLSearchParams, key: string, label: string, value: string | null | undefined) {
  if (!value) return;
  params.set(`field_${key}`, value);
  params.set(`label_${key}`, label);
}

function generatedReferencePrefix(moduleName: string, processName: string, documentName: string) {
  const combined = `${moduleName} ${processName} ${documentName}`.toLowerCase();
  if (combined.includes("quotation")) return { key: "quotation_number", label: "Quotation number", prefix: "QUO" };
  if (combined.includes("sales order")) return { key: "sales_order_number", label: "Sales order number", prefix: "SO" };
  if (combined.includes("invoice")) return { key: "invoice_number", label: "Invoice number", prefix: "INV" };
  if (combined.includes("receipt")) return { key: "receipt_number", label: "Receipt number", prefix: "RCT" };
  if (combined.includes("credit note")) return { key: "credit_note_number", label: "Credit note number", prefix: "CRN" };
  if (combined.includes("debit note")) return { key: "debit_note_number", label: "Debit note number", prefix: "DBN" };
  if (combined.includes("requisition")) return { key: "requisition_number", label: "Requisition number", prefix: "REQ" };
  if (combined.includes("purchase order")) return { key: "po_number", label: "PO number", prefix: "PO" };
  if (combined.includes("goods received") || combined.includes("grn")) return { key: "grn_number", label: "GRN number", prefix: "GRN" };
  if (combined.includes("supplier bill")) return { key: "bill_number", label: "Bill number", prefix: "BILL" };
  if (combined.includes("payment")) return { key: "payment_number", label: "Payment number", prefix: "PAY" };
  if (combined.includes("expense")) return { key: "expense_number", label: "Expense number", prefix: "EXP" };
  if (combined.includes("claim")) return { key: "claim_number", label: "Claim number", prefix: "CLM" };
  if (combined.includes("voucher") || combined.includes("petty cash")) return { key: "voucher_number", label: "Voucher number", prefix: "VCH" };
  if (combined.includes("transfer")) return { key: "transfer_number", label: "Transfer number", prefix: "TRF" };
  if (combined.includes("adjustment")) return { key: "adjustment_number", label: "Adjustment number", prefix: "ADJ" };
  if (combined.includes("count")) return { key: "count_number", label: "Count number", prefix: "CNT" };
  if (combined.includes("delivery run")) return { key: "run_number", label: "Run number", prefix: "RUN" };
  if (combined.includes("loading sheet")) return { key: "loading_sheet_number", label: "Loading sheet number", prefix: "LOAD" };
  if (combined.includes("reconciliation")) return { key: "reconciliation_number", label: "Reconciliation number", prefix: "REC" };
  if (combined.includes("owner transaction")) return { key: "transaction_number", label: "Transaction number", prefix: "OWN" };
  if (combined.includes("staff advance")) return { key: "advance_number", label: "Advance number", prefix: "ADV" };
  return { key: "document_number", label: "Document number", prefix: "DOC" };
}

function generateWorkflowReference(moduleName: string, processName: string, documentName: string) {
  const config = generatedReferencePrefix(moduleName, processName, documentName);
  return {
    ...config,
    value: `${config.prefix}-${Date.now().toString().slice(-8)}`,
  };
}

function getField(formData: FormData, key: string) {
  const value = formData.get(`field_${key}`);
  return typeof value === "string" ? value.trim() : "";
}

function getNumber(formData: FormData, key: string) {
  const number = Number(getField(formData, key).replace(/,/g, ""));
  return Number.isFinite(number) ? number : 0;
}

function getBoolean(formData: FormData, key: string) {
  return getField(formData, key).toLowerCase() === "yes";
}

function getRawField(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function getRawNumber(formData: FormData, key: string) {
  const number = Number(getRawField(formData, key).replace(/,/g, ""));
  return Number.isFinite(number) ? number : 0;
}

function chunkArray<T>(items: T[], size = 100) {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function inclusiveVatAmount(inclusiveAmount: number, vatRate: number) {
  if (inclusiveAmount <= 0 || vatRate <= 0) return 0;
  return inclusiveAmount * (vatRate / (100 + vatRate));
}

function selectedLineIndexes(formData: FormData) {
  const count = getNumber(formData, "line_count");
  return Array.from({ length: count }, (_, index) => index).filter((index) => {
    const selected = getRawField(formData, `field_line_${index}_selected`);
    const productId = getRawField(formData, `field_line_${index}_product_id`);
    const quantity = getRawNumber(formData, `field_line_${index}_quantity`);
    return productId && quantity > 0 && (selected === "yes" || selected === "on");
  });
}

type SalesInvoiceLineInput = {
  index: number;
  productId: string;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxRate: number;
  taxAmount: number;
  lineSubtotal: number;
  lineTotal: number;
  sourceChoice: string;
};

function salesInvoiceLinesFromForm(formData: FormData): SalesInvoiceLineInput[] {
  const indexes = selectedLineIndexes(formData);
  if (indexes.length > 0) {
    return indexes.map((index) => {
      const quantity = getRawNumber(formData, `field_line_${index}_quantity`);
      const unitPrice = getRawNumber(formData, `field_line_${index}_unit_price`);
      const discount = getRawNumber(formData, `field_line_${index}_discount`);
      const taxRate = getRawNumber(formData, `field_line_${index}_tax_rate`);
      const lineInclusive = getRawNumber(formData, `field_line_${index}_line_total`) || Math.max(0, quantity * unitPrice - discount);
      const taxAmount = getRawNumber(formData, `field_line_${index}_tax_amount`) || inclusiveVatAmount(lineInclusive, taxRate);
      const lineSubtotal = getRawNumber(formData, `field_line_${index}_line_subtotal`) || Math.max(0, lineInclusive - taxAmount);
      const lineTotal = lineInclusive;
      return {
        index,
        productId: getRawField(formData, `field_line_${index}_product_id`),
        quantity,
        unitPrice,
        discount,
        taxRate,
        taxAmount,
        lineSubtotal,
        lineTotal,
        sourceChoice: getRawField(formData, `field_line_${index}_source_choice`) || "auto_fifo",
      };
    });
  }

  const quantity = getNumber(formData, "quantity") || getNumber(formData, "ordered_quantity");
  const unitPrice = getNumber(formData, "unit_price") || getNumber(formData, "price");
  const discount = getNumber(formData, "discount");
  const taxRate = getNumber(formData, "tax_rate") || getNumber(formData, "vat_rate");
  const lineTotal = getNumber(formData, "total") || Math.max(0, quantity * unitPrice - discount);
  const taxAmount = getNumber(formData, "tax") || inclusiveVatAmount(lineTotal, taxRate);
  const lineSubtotal = getNumber(formData, "subtotal") || Math.max(0, lineTotal - taxAmount);
  return [{
    index: 0,
    productId: getField(formData, "product_id"),
    quantity,
    unitPrice,
    discount,
    taxRate,
    taxAmount,
    lineSubtotal,
    lineTotal,
    sourceChoice: getField(formData, "sale_source_type") || "auto_fifo",
  }];
}

type GoodsReceivedLineInput = {
  index: number;
  productId: string;
  deliveredQuantity: number;
  rejectedQuantity: number;
  acceptedQuantity: number;
  unitCost: number;
  batch: string | null;
  expiryDate: string | null;
  directCost: number;
  localCost: number;
  sourceVariance: number;
};

function goodsReceivedLinesFromForm(formData: FormData, sourceType: string): GoodsReceivedLineInput[] {
  const indexes = selectedLineIndexes(formData);
  if (indexes.length > 0) {
    return indexes.map((index) => {
      const deliveredQuantity = getRawNumber(formData, `field_line_${index}_quantity`);
      const rejectedQuantity = getRawNumber(formData, `field_line_${index}_rejected_quantity`);
      const acceptedQuantity = Math.max(0, deliveredQuantity - rejectedQuantity);
      const unitCost = getRawNumber(formData, `field_line_${index}_unit_cost`);
      const directCost = getRawNumber(formData, `field_line_${index}_direct_reference_unit_cost`);
      const localCost = getRawNumber(formData, `field_line_${index}_local_reference_unit_cost`) || (sourceType !== "direct_supplier" ? unitCost : 0);
      return {
        index,
        productId: getRawField(formData, `field_line_${index}_product_id`),
        deliveredQuantity,
        rejectedQuantity,
        acceptedQuantity,
        unitCost,
        batch: getRawField(formData, `field_line_${index}_batch`) || null,
        expiryDate: getRawField(formData, `field_line_${index}_expiry_date`) || null,
        directCost,
        localCost,
        sourceVariance: localCost && directCost ? localCost - directCost : 0,
      };
    });
  }

  const deliveredQuantity = getNumber(formData, "received_quantity");
  const rejectedQuantity = getNumber(formData, "rejected_quantity");
  const acceptedQuantity = getNumber(formData, "accepted_quantity") || Math.max(0, deliveredQuantity - rejectedQuantity) || deliveredQuantity;
  const unitCost = getNumber(formData, "unit_cost");
  const directCost = getNumber(formData, "direct_reference_unit_cost");
  const localCost = getNumber(formData, "local_reference_unit_cost") || (sourceType !== "direct_supplier" ? unitCost : 0);
  return [{
    index: 0,
    productId: getField(formData, "product_id"),
    deliveredQuantity,
    rejectedQuantity,
    acceptedQuantity,
    unitCost,
    batch: getField(formData, "batch") || null,
    expiryDate: getField(formData, "expiry_date") || null,
    directCost,
    localCost,
    sourceVariance: localCost && directCost ? localCost - directCost : 0,
  }];
}

function normalizedLookup(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function fieldsPayload(formData: FormData) {
  const fields: Record<string, { label: string; value: string }> = {};
  for (const [key, value] of formData.entries()) {
    if (key === "field_payment_pin" || !key.startsWith("field_") || typeof value !== "string" || !value.trim()) continue;
    const fieldKey = key.slice("field_".length);
    fields[fieldKey] = {
      label: safeText(formData.get(`label_${fieldKey}`), fieldKey.replaceAll("_", " ")),
      value: value.trim(),
    };
  }
  return fields;
}

function statusFromIntent(intent: string) {
  const value = intent.toLowerCase();
  if (value.includes("draft")) return "draft";
  if (value.includes("validat") || value.includes("preview")) return "validated";
  if (value.includes("generat")) return "generated";
  if (value.includes("post") || value.includes("submit") || value.includes("saved")) return "posted";
  return "submitted";
}

function slugCode(value: string, fallback: string) {
  const code = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (code || fallback).slice(0, 60);
}

function productTypeValue(value: string) {
  const typeMap: Record<string, string> = {
    "stock item": "stock_item",
    service: "service",
    "non-stock item": "non_stock_item",
    "returnable packaging": "returnable_packaging",
    "raw material": "raw_material",
    "finished good": "finished_good",
    consumable: "consumable",
    "expense item": "expense_item",
    other: "other",
  };
  return typeMap[value.trim().toLowerCase()] ?? "stock_item";
}

function sourceTypeValue(value: string) {
  const sourceMap: Record<string, string> = {
    "direct supplier": "direct_supplier",
    direct_supplier: "direct_supplier",
    "local market": "local_market",
    "local market supplier": "local_market",
    local_market: "local_market",
    "spot purchase": "spot_purchase",
    spot_purchase: "spot_purchase",
    "alternative supplier": "alternative_supplier",
    alternative_supplier: "alternative_supplier",
    "tanzania supplier": "alternative_supplier",
    "tz supplier": "alternative_supplier",
    tz_supplier: "alternative_supplier",
    "emergency purchase": "emergency_purchase",
    emergency_purchase: "emergency_purchase",
    "opening stock": "opening_stock",
    opening_stock: "opening_stock",
  };
  return sourceMap[value.trim().toLowerCase()] ?? "direct_supplier";
}

async function findSupplierByName(admin: SupabaseWorkspaceClient, businessId: string, supplierName: string) {
  const code = supplierName.toLowerCase().includes("tz") || supplierName.toLowerCase().includes("tanzania") ? "TZ-SUP" : "";
  if (code) {
    const { data: byCode } = await admin
      .from("suppliers")
      .select("id, legal_name, trading_name")
      .eq("business_id", businessId)
      .eq("supplier_code", code)
      .limit(1)
      .maybeSingle();
    if (byCode) {
      return {
        id: String(byCode.id),
        name: String(byCode.trading_name || byCode.legal_name || supplierName),
      };
    }
  }

  const { data } = await admin
    .from("suppliers")
    .select("id, legal_name, trading_name")
    .eq("business_id", businessId)
    .eq("legal_name", supplierName)
    .limit(1)
    .maybeSingle();
  return data
    ? {
        id: String(data.id),
        name: String(data.trading_name || data.legal_name || supplierName),
      }
    : null;
}

async function sourceOverrideForSaleLine(
  lineChoice: string,
  defaultSourceOverride: string,
  defaultSupplierId: string | null,
  defaultSupplierName: string | null,
  resolveTzSupplier: () => ReturnType<typeof findSupplierByName>,
) {
  const choice = lineChoice && lineChoice !== "auto_fifo" ? lineChoice : defaultSourceOverride;
  if (!choice || choice === "auto_fifo") {
    return { sourceType: "", supplierId: null as string | null, supplierName: null as string | null };
  }

  if (choice === "tz_supplier") {
    const supplier = await resolveTzSupplier();
    return {
      sourceType: "alternative_supplier",
      supplierId: supplier?.id ?? defaultSupplierId,
      supplierName: supplier?.name ?? defaultSupplierName ?? "TZ Supplier",
    };
  }

  const sourceType = sourceTypeValue(choice);
  return {
    sourceType,
    supplierId: defaultSupplierId,
    supplierName: defaultSupplierName,
  };
}

async function insertSaleAllocationFallback(
  admin: SupabaseWorkspaceClient,
  input: {
    businessId: string;
    invoiceId: string;
    invoiceItemId: string;
    stockMovementId: string;
    productId: string;
    quantity: number;
    unitCost: number;
    saleUnitPrice: number;
    sourceType: string | null;
    supplierId: string | null;
    supplierName: string | null;
  },
) {
  const sourceType = input.sourceType || "unspecified";
  const unitCost = Number.isFinite(input.unitCost) ? input.unitCost : 0;
  const saleUnitPrice = Number.isFinite(input.saleUnitPrice) ? input.saleUnitPrice : 0;
  const { error } = await admin.from("sales_source_allocations").insert({
    business_id: input.businessId,
    sales_invoice_id: input.invoiceId,
    sales_invoice_item_id: input.invoiceItemId,
    stock_movement_id: input.stockMovementId,
    product_id: input.productId,
    source_type: sourceType,
    source_supplier_id: input.supplierId,
    source_supplier_name: input.supplierName,
    quantity: input.quantity,
    unit_cost: unitCost,
    total_cost: input.quantity * unitCost,
    sale_unit_price: saleUnitPrice,
    sale_value: input.quantity * saleUnitPrice,
    gross_profit: input.quantity * (saleUnitPrice - unitCost),
  });
  if (error) console.warn("Solva Trade fallback sale allocation skipped", error);
}

function supplierTypeValue(value: string) {
  const supplierMap: Record<string, string> = {
    manufacturer: "manufacturer",
    distributor: "distributor",
    wholesaler: "wholesaler",
    "farmer / producer": "farmer_producer",
    "farmer producer": "farmer_producer",
    farmer_producer: "farmer_producer",
    importer: "importer",
    "service provider": "service_provider",
    service_provider: "service_provider",
    contractor: "contractor",
    transporter: "transporter",
    "utility provider": "utility_provider",
    utility_provider: "utility_provider",
    "government entity": "government_entity",
    government_entity: "government_entity",
    individual: "individual",
    other: "other",
  };
  return supplierMap[value.trim().toLowerCase()] ?? "other";
}

function paymentTermsValue(value: string) {
  const termsMap: Record<string, string> = {
    cash: "cash",
    "net 7": "net_7",
    "net 14": "net_14",
    "net 30": "net_30",
    "net 60": "net_60",
    custom: "custom",
  };
  return termsMap[value.trim().toLowerCase()] ?? "net_30";
}

async function getWorkspaceContextForClient(client: SupabaseWorkspaceClient, userId: string, fallbackBusinessId?: string | null) {
  const businessId = (await getActiveBusinessId()) || fallbackBusinessId;
  if (!businessId) throw new Error("No active business was selected.");

  const [{ data: branch }, { data: warehouse }] = await Promise.all([client
    .from("branches")
    .select("id")
    .eq("business_id", businessId)
    .eq("active", true)
    .order("is_default", { ascending: false })
    .limit(1)
    .maybeSingle(),
    client
    .from("warehouses")
    .select("id")
    .eq("business_id", businessId)
    .eq("active", true)
    .eq("allow_sales_dispatch", true)
    .order("is_default", { ascending: false })
    .limit(1)
    .maybeSingle(),
  ]);
  if (!branch?.id) throw new Error("Set up a branch before posting transactions.");
  if (!warehouse?.id) throw new Error("Set up a sales warehouse before posting transactions.");

  return { businessId, branchId: branch.id as string, warehouseId: warehouse.id as string, userId };
}

async function getSettingsBusinessId(client: SupabaseWorkspaceClient, fallbackBusinessId?: string | null) {
  const businessId = (await getActiveBusinessId()) || fallbackBusinessId;
  if (!businessId) throw new Error("No active business was selected.");
  const { data } = await client
    .from("businesses")
    .select("id")
    .eq("id", businessId)
    .maybeSingle();
  if (!data?.id) throw new Error("That business was not found or you do not have access to edit it.");
  return businessId;
}

type SolvaRpcClient = SupabaseWorkspaceClient & {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
};

async function postSalesInvoice(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = createSupabaseAdminClient();
  const { businessId, branchId, warehouseId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  let customerId = getField(formData, "customer_id");
  const quickCustomerName = getField(formData, "customer_name");
  const lines = salesInvoiceLinesFromForm(formData);
  const transportCharge = getNumber(formData, "transport_charge");
  const otherCharge = getNumber(formData, "other_charge");
  if (transportCharge < 0 || otherCharge < 0) throw new Error("Additional sale charges cannot be negative.");
  const charges = transportCharge + otherCharge;
  const subtotal = lines.reduce((sum, line) => sum + line.lineSubtotal, 0) + charges;
  const tax = lines.reduce((sum, line) => sum + line.taxAmount, 0);
  const total = lines.reduce((sum, line) => sum + line.lineTotal, 0) + charges;
  const paid = getNumber(formData, "amount_paid") || getNumber(formData, "amount_received");
  const invoiceNumber = getField(formData, "invoice_number") || `INV-${Date.now().toString().slice(-8)}`;
  const invoiceDate = getField(formData, "invoice_date") || new Date().toISOString().slice(0, 10);
  const dueDate = getField(formData, "due_date") || invoiceDate;
  const saleSourceRaw = getField(formData, "sale_source_type");
  const saleSourceOverride = saleSourceRaw && saleSourceRaw !== "auto_fifo" ? sourceTypeValue(saleSourceRaw) : "";
  const saleSourceSupplierId = getField(formData, "sale_source_supplier_id") || null;
  let saleSourceSupplierName: string | null = null;

  if (!customerId && quickCustomerName) {
    const customerCode = `CUS-${Date.now().toString().slice(-6)}`;
    const { data: createdCustomer, error: customerError } = await admin
      .from("customers")
      .insert({
        business_id: businessId,
        branch_id: branchId,
        customer_code: customerCode,
        customer_name: quickCustomerName,
        customer_type: "business",
        default_payment_terms: "due_immediately",
        active: true,
        status: "active",
        created_by: userId,
      })
      .select("id")
      .single();
    if (customerError || !createdCustomer) throw new Error(customerError?.message ?? "Could not save the new customer.");
    customerId = String(createdCustomer.id);
  }

  if (!customerId) throw new Error("Select a saved customer or type the new customer name before submitting the sale.");
  if (!lines.length) throw new Error("Tick at least one product and enter the quantity sold.");
  for (const line of lines) {
    if (!line.productId || line.quantity <= 0) throw new Error("Every selected sale row needs a saved product and quantity.");
    if (line.unitPrice <= 0) throw new Error("Every selected sale row needs a selling price.");
  }

  const productIds = [...new Set(lines.map((line) => line.productId))];
  const { data: products } = await admin
    .from("products")
    .select("id, track_inventory, product_name, standard_cost")
    .eq("business_id", businessId)
    .in("id", productIds);
  const productsById = new Map((products ?? []).map((product) => [String(product.id), product]));
  for (const line of lines) {
    const product = productsById.get(line.productId);
    if (!product) throw new Error("One selected product was not found.");
  }

  const trackedProductIds = productIds.filter((productId) => productsById.get(productId)?.track_inventory);
  if (trackedProductIds.length) {
    const { data: balances, error: balancesError } = await admin
      .from("stock_balances")
      .select("product_id, available_quantity")
      .eq("business_id", businessId)
      .eq("branch_id", branchId)
      .eq("warehouse_id", warehouseId)
      .in("product_id", trackedProductIds);
    if (balancesError) throw new Error(`Could not check available stock. ${balancesError.message}`);

    const availableByProduct = new Map<string, number>();
    for (const balance of balances ?? []) {
      const productId = String(balance.product_id);
      availableByProduct.set(productId, (availableByProduct.get(productId) ?? 0) + Number(balance.available_quantity ?? 0));
    }
    const requiredByProduct = new Map<string, number>();
    for (const line of lines) {
      if (!productsById.get(line.productId)?.track_inventory) continue;
      requiredByProduct.set(line.productId, (requiredByProduct.get(line.productId) ?? 0) + line.quantity);
    }
    for (const [productId, required] of requiredByProduct) {
      const available = availableByProduct.get(productId) ?? 0;
      if (available < required) {
        throw new Error(`Insufficient stock for ${productsById.get(productId)?.product_name ?? "a selected product"}. Available: ${available}.`);
      }
    }
  }

  if (saleSourceSupplierId) {
    const { data: sourceSupplier } = await admin
      .from("suppliers")
      .select("legal_name, trading_name")
      .eq("business_id", businessId)
      .eq("id", saleSourceSupplierId)
      .maybeSingle();
    if (!sourceSupplier) throw new Error("Selected sale source supplier was not found.");
    saleSourceSupplierName = String(sourceSupplier.trading_name || sourceSupplier.legal_name || "");
  }

  const { data: invoice, error: invoiceError } = await admin
    .from("sales_invoices")
    .insert({
      business_id: businessId,
      branch_id: branchId,
      customer_id: customerId,
      invoice_number: invoiceNumber,
      invoice_date: invoiceDate,
      due_date: dueDate,
      status: "posted",
      delivery_status: "ready",
      subtotal,
      tax_total: tax,
      total_amount: total,
      transport_charge: transportCharge,
      other_charge: otherCharge,
      amount_paid: 0,
      balance_due: total,
      created_by: userId,
    })
    .select("id")
    .single();
  if (invoiceError || !invoice) throw new Error(invoiceError?.message ?? "Could not post the invoice.");

  const invoiceItems = lines.map((line) => ({
    business_id: businessId,
    invoice_id: invoice.id,
    product_id: line.productId,
    invoice_quantity: line.quantity,
    delivered_quantity: line.quantity,
    base_quantity: line.quantity,
    unit_price: line.unitPrice,
    tax_amount: line.taxAmount,
    line_total: line.lineTotal,
  }));
  const items: { id: string; product_id: string }[] = [];
  for (const chunk of chunkArray(invoiceItems)) {
    const { data: chunkItems, error: itemError } = await admin.from("sales_invoice_items").insert(chunk).select("id, product_id");
    if (itemError || !chunkItems?.length) {
      await admin.from("sales_invoices").delete().eq("business_id", businessId).eq("id", invoice.id);
      throw new Error(itemError?.message ?? "Could not post invoice items.");
    }
    items.push(...(chunkItems as { id: string; product_id: string }[]));
  }

  const trackedLines = lines
    .map((line, linePosition) => ({ line, linePosition, product: productsById.get(line.productId) }))
    .filter(({ product }) => product?.track_inventory);
  let tzSupplierPromise: ReturnType<typeof findSupplierByName> | undefined;
  const resolveTzSupplier = () => (tzSupplierPromise ??= findSupplierByName(admin, businessId, "TZ Supplier"));
  const preparedMovements = await Promise.all(
    trackedLines.map(async ({ line, linePosition, product }) => {
      const unitCost = Number(product?.standard_cost ?? 0);
      const lineSource = await sourceOverrideForSaleLine(line.sourceChoice, saleSourceOverride, saleSourceSupplierId, saleSourceSupplierName, resolveTzSupplier);
      const invoiceItem = items[linePosition] ?? items.find((item) => String(item.product_id) === line.productId);
      if (!invoiceItem?.id) throw new Error("Could not match a posted invoice item to its stock movement.");
      return { line, unitCost, lineSource, invoiceItem };
    }),
  );

  const movementPayloads = preparedMovements.map(({ line, unitCost, lineSource }) => ({
    business_id: businessId,
    branch_id: branchId,
    warehouse_id: warehouseId,
    product_id: line.productId,
    movement_type: "sale",
    direction: "out",
    quantity_base: line.quantity,
    display_quantity: line.quantity,
    unit_conversion_factor: 1,
    unit_cost: unitCost,
    total_cost: unitCost * line.quantity,
    reference_document_type: "sales_invoice",
    reference_document_id: invoice.id,
    reference_number: invoiceNumber,
    reason: "Sale submitted from Solva Trade workflow",
    source_type: lineSource.sourceType || "unspecified",
    source_supplier_id: lineSource.supplierId,
    source_supplier_name: lineSource.supplierName,
    created_by: userId,
  }));
  const movementWork: Array<(typeof preparedMovements)[number] & { movementId: string }> = [];
  if (movementPayloads.length) {
    const { data: movements, error: movementError } = await admin.from("stock_movements").insert(movementPayloads).select("id");
    if (movementError || movements?.length !== movementPayloads.length) {
      await admin.from("sales_invoices").delete().eq("business_id", businessId).eq("id", invoice.id);
      throw new Error(movementError?.message ?? "Could not post every stock movement for this sale. No invoice was saved.");
    }
    preparedMovements.forEach((prepared, index) => {
      movementWork.push({ ...prepared, movementId: String(movements[index].id) });
    });
  }

  await mapWithConcurrency(
    movementWork,
    8,
    async ({ line, unitCost, lineSource, invoiceItem, movementId }) => {
      const saleUnitPrice = line.quantity > 0 ? line.lineTotal / line.quantity : 0;
      const { error: allocationError } = await (admin as SolvaRpcClient).rpc("allocate_sale_fifo_source", {
        target_business_id: businessId,
        target_invoice_id: invoice.id,
        target_invoice_item_id: invoiceItem.id,
        target_stock_movement_id: movementId,
        target_product_id: line.productId,
        target_branch_id: branchId,
        target_warehouse_id: warehouseId,
        target_quantity: line.quantity,
        target_sale_unit_price: saleUnitPrice,
      });
      if (allocationError) {
        console.warn("Solva Trade FIFO sale allocation fell back", allocationError);
        await insertSaleAllocationFallback(admin, {
          businessId,
          invoiceId: String(invoice.id),
          invoiceItemId: String(invoiceItem.id),
          stockMovementId: movementId,
          productId: line.productId,
          quantity: line.quantity,
          unitCost,
          saleUnitPrice,
          sourceType: lineSource.sourceType || null,
          supplierId: lineSource.supplierId,
          supplierName: lineSource.supplierName,
        });
      } else if (lineSource.sourceType || lineSource.supplierId) {
        const { error: allocationSourceError } = await admin
          .from("sales_source_allocations")
          .update({
            source_type: lineSource.sourceType || "unspecified",
            source_supplier_id: lineSource.supplierId,
            source_supplier_name: lineSource.supplierName,
          })
          .eq("business_id", businessId)
          .eq("sales_invoice_id", invoice.id)
          .eq("sales_invoice_item_id", invoiceItem.id);
        if (allocationSourceError) console.warn("Solva Trade sale source override skipped", allocationSourceError);
      }
    },
  );

  const payment = paid > 0 ? await postCustomerPayment(formData, userId, fallbackBusinessId, invoice.id, paid) : null;
  return { invoiceId: String(invoice.id), invoiceNumber, paymentNumber: payment?.paymentNumber ?? null };
}

async function postCustomerPayment(
  formData: FormData,
  userId: string,
  fallbackBusinessId?: string | null,
  invoiceIdOverride?: string,
  amountOverride?: number,
) {
  const admin = createSupabaseAdminClient();
  const businessId = (await getActiveBusinessId()) || fallbackBusinessId;
  if (!businessId) throw new Error("No active business was selected.");
  const { data: membership, error: membershipError } = await admin.from("business_memberships")
    .select("id").eq("business_id", businessId).eq("user_id", userId).eq("active", true).limit(1).maybeSingle();
  if (membershipError) throw new Error("Could not verify access to this workspace. Please try again.");
  if (!membership) throw new Error("You do not have access to this workspace.");
  const { data: branch, error: branchError } = await admin.from("branches").select("id")
    .eq("business_id", businessId).eq("active", true).order("is_default", { ascending: false }).order("id").limit(1).maybeSingle();
  if (branchError) throw new Error("Could not load the payment branch. Please try again.");
  if (!branch) throw new Error("No active branch is available for this payment.");
  const branchId = String(branch.id);
  const invoiceId = invoiceIdOverride ?? getField(formData, "invoice_id");
  const customerId = getField(formData, "customer_id") || null;
  const collectionCustomerIds = getField(formData, "collection_customer_ids")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const collectionName = getField(formData, "collection_name");
  const amount = amountOverride ?? getNumber(formData, "amount");
  const paymentNumber = getField(formData, "payment_number") || `RCPT-${Date.now().toString().slice(-8)}`;
  const paymentDate = getField(formData, "payment_date") || new Date().toISOString();
  const methodCode =
    getField(formData, "payment_method")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "cash";

  const requiresOwnerPin = getField(formData, "require_owner_pin") === "1";
  if (requiresOwnerPin && getField(formData, "payment_pin") !== "2027") {
    throw new Error("Enter the owner PIN to confirm this payment and produce the receipt.");
  }
  if (!invoiceId && !customerId && !collectionCustomerIds.length) throw new Error("Select an unpaid invoice or customer account.");
  if (amount <= 0) throw new Error("Enter the amount received.");
  const requestKey =
    getField(formData, "payment_request_id") ||
    `payment:${invoiceId || customerId}:${amount.toFixed(2)}:${getField(formData, "reference") || paymentNumber}`;
  const { data, error } = collectionCustomerIds.length > 1
    ? await admin.rpc("post_customer_collection_atomic", {
        target_business_id: businessId,
        target_branch_id: branchId,
        target_customer_ids: collectionCustomerIds,
        target_collection_name: collectionName || getField(formData, "customer"),
        target_amount: amount,
        target_payment_number: paymentNumber,
        target_payment_date: paymentDate,
        target_method_code: methodCode,
        target_reference: getField(formData, "reference"),
        target_collected_by: userId,
        target_idempotency_key: requestKey,
      })
    : await admin.rpc("post_customer_payment_atomic", {
        target_business_id: businessId,
        target_branch_id: branchId,
        target_customer_id: customerId || collectionCustomerIds[0] || null,
        target_invoice_id: invoiceId || null,
        target_amount: amount,
        target_payment_number: paymentNumber,
        target_payment_date: paymentDate,
        target_method_code: methodCode,
        target_reference: getField(formData, "reference"),
        target_payer_name: getField(formData, "payer_name") || collectionName,
        target_collected_by: userId,
        target_idempotency_key: requestKey,
      });
  if (error) throw new Error(error.message);

  const result = (data ?? {}) as {
    paymentId?: string;
    paymentNumber?: string;
    amountReceived?: number | string;
    allocatedAmount?: number | string;
    allocations?: { invoiceId?: string; invoiceNumber?: string; amount?: number | string; balanceDue?: number | string }[];
  };
  if (!result.paymentId) throw new Error("The payment could not be verified. Check the invoice balance and payment history before trying again.");
  const allocations = Array.isArray(result.allocations) ? result.allocations : [];
  const remainingBalance = allocations.reduce((sum, allocation) => sum + Number(allocation.balanceDue ?? 0), 0);

  return {
    branchId,
    paymentId: String(result.paymentId ?? ""),
    paymentNumber: String(result.paymentNumber ?? paymentNumber),
    amountReceived: Number(result.amountReceived ?? amount),
    amountPaid: Number(result.allocatedAmount ?? amount),
    balanceDue: remainingBalance,
    totalAmount: Number(result.allocatedAmount ?? amount),
    paymentDate,
    allocations,
  };
}

export async function reverseSalesInvoiceAction(formData: FormData) {
  const invoiceId = safeText(formData.get("invoiceId"), "");
  const reason = safeText(formData.get("reason"), "Sale cancelled or entered by mistake.");
  const reversePin = safeText(formData.get("reverse_pin"), "");
  const params = new URLSearchParams({
    module: "Sales",
    process: "Invoice Reversal",
    document: "Credit Note",
    intent: "Reversed",
    returnTo: "/sales",
    next: "Back to sales",
  });

  try {
    if (!invoiceId) throw new Error("Open the invoice to reverse first.");
    if (reversePin !== "2027") throw new Error("Enter the owner reversal PIN to reverse this sale.");

    const supabase = await createSupabaseServerClient();
    const admin = createSupabaseAdminClient();
    const { data } = await supabase.auth.getUser();
    const user = data.user;
    const businessId =
      (await getActiveBusinessId()) ||
      (typeof user?.app_metadata?.active_business_id === "string" ? user.app_metadata.active_business_id : null);
    if (!user || !businessId) throw new Error("Sign in to reverse an invoice.");

    const { data: reversalData, error: reversalError } = await admin.rpc("reverse_sales_invoice_atomic", {
      target_business_id: businessId,
      target_invoice_id: invoiceId,
      target_user_id: user.id,
      target_reason: reason,
    });
    if (reversalError) throw new Error(reversalError.message);
    const reversal = (reversalData ?? {}) as {
      performed?: boolean;
      invoiceNumber?: string;
      reversalNumber?: string;
      stockMovements?: number;
      totalAmount?: number | string;
    };
    const reversalNumber = String(reversal.reversalNumber ?? `REV-${invoiceId}`);
    const invoiceNumber = String(reversal.invoiceNumber ?? invoiceId);
    if (!reversal.performed) throw new Error("This invoice has already been reversed.");
    revalidatePath("/dashboard");
    revalidatePath("/sales");
    revalidatePath("/sales/product-sales");

    const reversalForm = new FormData();
    reversalForm.set("module", "Sales");
    reversalForm.set("process", "Invoice Reversal");
    reversalForm.set("document", "Credit Note");
    reversalForm.set("intent", "Reversed");
    reversalForm.set("returnTo", "/sales");
    reversalForm.set("next", "Back to sales");
    reversalForm.set("field_invoice_number", invoiceNumber);
    reversalForm.set("label_invoice_number", "Original invoice");
    reversalForm.set("field_credit_note_number", reversalNumber);
    reversalForm.set("label_credit_note_number", "Reversal number");
    reversalForm.set("field_reason", reason);
    reversalForm.set("label_reason", "Reason");
    reversalForm.set("field_total", Number(reversal.totalAmount ?? 0).toFixed(2));
    reversalForm.set("label_total", "Reversed invoice amount");
    await persistWorkflowRecord(reversalForm, user.id, businessId, { table: "sales_invoices", id: invoiceId }, reversalNumber);

    params.set("invoiceId", invoiceId);
    appendGeneratedDocumentField(params, "invoice_number", "Original invoice", invoiceNumber);
    appendGeneratedDocumentField(params, "credit_note_number", "Reversal number", reversalNumber);
    appendGeneratedDocumentField(params, "reason", "Reason", reason);
    appendGeneratedDocumentField(params, "total", "Reversed invoice amount", Number(reversal.totalAmount ?? 0).toFixed(2));
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The invoice could not be reversed.");
  }

  redirect(`/action-complete?${params.toString()}`);
}

export async function updateGoodsReceivedNoteDetailsAction(formData: FormData) {
  const grnId = safeText(formData.get("grnId"), "");
  const receiptDate = safeText(formData.get("receipt_date"), "");
  const supplierDeliveryNoteNumber = safeText(formData.get("supplier_delivery_note_number"), "");
  const reason = safeText(formData.get("reason"), "Corrected receipt details.");
  const params = new URLSearchParams({
    module: "Purchasing",
    process: "GRN Detail Update",
    document: "Goods Received Note (GRN)",
    intent: "Updated",
    returnTo: "/purchases#grn-history",
    next: "Back to GRN History",
  });

  try {
    if (!grnId) throw new Error("Open the GRN history and choose the receipt to update.");

    const supabase = await createSupabaseServerClient();
    const admin = createSupabaseAdminClient();
    const { data } = await supabase.auth.getUser();
    const user = data.user;
    const businessId =
      (await getActiveBusinessId()) ||
      (typeof user?.app_metadata?.active_business_id === "string" ? user.app_metadata.active_business_id : null);
    if (!user || !businessId) throw new Error("Sign in to update a GRN.");

    const updatePayload: Record<string, string | null> = {
      supplier_delivery_note_number: supplierDeliveryNoteNumber || null,
      updated_at: new Date().toISOString(),
    };
    if (receiptDate) updatePayload.receipt_date = receiptDate;

    const { data: grn, error } = await admin
      .from("goods_received_notes")
      .update(updatePayload)
      .eq("business_id", businessId)
      .eq("id", grnId)
      .select("id, grn_number, receipt_date, supplier_delivery_note_number")
      .single();
    if (error || !grn) throw new Error(error?.message ?? "Could not update that GRN.");

    await admin.from("audit_logs").insert({
      business_id: businessId,
      user_id: user.id,
      action: "grn.details_updated",
      module: "Purchasing",
      entity_type: "goods_received_note",
      entity_id: grnId,
      new_value: {
        grn_number: grn.grn_number,
        receipt_date: grn.receipt_date,
        supplier_delivery_note_number: grn.supplier_delivery_note_number,
        reason,
      },
    });

    params.set("grnId", grnId);
    appendGeneratedDocumentField(params, "grn_number", "GRN number", String(grn.grn_number ?? grnId));
    appendGeneratedDocumentField(params, "received_date", "Received date", String(grn.receipt_date ?? ""));
    appendGeneratedDocumentField(params, "supplier_delivery_note_number", "Supplier delivery note number", String(grn.supplier_delivery_note_number ?? ""));
    appendGeneratedDocumentField(params, "reason", "Correction note", reason);
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The GRN details could not be updated.");
  }

  redirect(`/action-complete?${params.toString()}`);
}

export async function reverseGoodsReceivedNoteAction(formData: FormData) {
  const grnId = safeText(formData.get("grnId"), "");
  const reason = safeText(formData.get("reason"), "GRN entered by mistake or supplier delivery cancelled.");
  const params = new URLSearchParams({
    module: "Purchasing",
    process: "GRN Reversal",
    document: "Goods Received Note (GRN)",
    intent: "Reversed",
    returnTo: "/purchases#grn-history",
    next: "Back to GRN History",
  });

  try {
    if (!grnId) throw new Error("Open the GRN history and choose the receipt to reverse.");

    const supabase = await createSupabaseServerClient();
    const admin = createSupabaseAdminClient();
    const { data } = await supabase.auth.getUser();
    const user = data.user;
    const businessId =
      (await getActiveBusinessId()) ||
      (typeof user?.app_metadata?.active_business_id === "string" ? user.app_metadata.active_business_id : null);
    if (!user || !businessId) throw new Error("Sign in to reverse a GRN.");

    const { data: grn, error: grnError } = await admin
      .from("goods_received_notes")
      .select("id, business_id, branch_id, warehouse_id, supplier_id, grn_number, status, receipt_date")
      .eq("business_id", businessId)
      .eq("id", grnId)
      .maybeSingle();
    if (grnError) throw new Error(grnError.message);
    if (!grn) throw new Error("That GRN was not found in this business.");

    const status = String(grn.status ?? "").toLowerCase();
    if (status === "reversed" || status === "cancelled") throw new Error("This GRN has already been reversed or cancelled.");

    const { data: movements, error: movementLoadError } = await admin
      .from("stock_movements")
      .select("id, branch_id, warehouse_id, product_id, variant_id, batch_id, display_unit_id, quantity_base, display_quantity, unit_conversion_factor, unit_cost, total_cost")
      .eq("business_id", businessId)
      .eq("reference_document_type", "goods_received_note")
      .eq("reference_document_id", grnId)
      .eq("direction", "in");
    if (movementLoadError) throw new Error(movementLoadError.message);
    if (!movements?.length) throw new Error("No posted stock movements were found for this GRN.");

    const movementIds = movements.map((movement) => String(movement.id));
    const { data: layers, error: layerError } = await admin
      .from("fifo_cost_layers")
      .select("id, receipt_movement_id, original_quantity, remaining_quantity")
      .eq("business_id", businessId)
      .in("receipt_movement_id", movementIds);
    if (layerError) throw new Error(layerError.message);

    const layerByMovement = new Map((layers ?? []).map((layer) => [String(layer.receipt_movement_id), layer]));
    for (const movement of movements) {
      const layer = layerByMovement.get(String(movement.id));
      const received = Number(movement.quantity_base ?? 0);
      const remaining = Number(layer?.remaining_quantity ?? received);
      if (remaining + 0.000001 < received) {
        throw new Error("This GRN cannot be fully reversed because some of its stock has already been sold, transferred or used. Reverse the related stock usage first, then reverse this GRN.");
      }
    }

    const reversalNumber = `REV-${String(grn.grn_number || Date.now()).replace(/[^A-Za-z0-9-]+/g, "-")}`;
    const reversalMovements = movements.map((movement) => ({
      business_id: businessId,
      branch_id: movement.branch_id,
      warehouse_id: movement.warehouse_id,
      product_id: movement.product_id,
      variant_id: movement.variant_id,
      batch_id: movement.batch_id,
      display_unit_id: movement.display_unit_id,
      movement_type: "reversal",
      direction: "out",
      quantity_base: Number(movement.quantity_base ?? 0),
      display_quantity: Number(movement.display_quantity ?? movement.quantity_base ?? 0),
      unit_conversion_factor: Number(movement.unit_conversion_factor ?? 1) || 1,
      unit_cost: Number(movement.unit_cost ?? 0),
      total_cost: Number(movement.total_cost ?? 0),
      reference_document_type: "goods_received_note_reversal",
      reference_document_id: grnId,
      reference_number: reversalNumber,
      reason,
      notes: `Reversal of stock receipt ${movement.id} for GRN ${grn.grn_number}.`,
      movement_date: new Date().toISOString(),
      created_by: user.id,
      approval_status: "posted",
      reversal_reference_id: movement.id,
      is_reversal: true,
    }));

    const { error: reversalError } = await admin.from("stock_movements").insert(reversalMovements);
    if (reversalError) throw new Error(reversalError.message);

    const layerIds = (layers ?? []).map((layer) => String(layer.id)).filter(Boolean);
    if (layerIds.length) {
      const { error: closeLayersError } = await admin
        .from("fifo_cost_layers")
        .update({ remaining_quantity: 0, active: false, updated_at: new Date().toISOString() })
        .eq("business_id", businessId)
        .in("id", layerIds);
      if (closeLayersError) throw new Error(closeLayersError.message);
    }

    const { error: updateError } = await admin
      .from("goods_received_notes")
      .update({ status: "reversed", notes: reason, updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("id", grnId);
    if (updateError) throw new Error(updateError.message);

    const reversalForm = new FormData();
    reversalForm.set("module", "Purchasing");
    reversalForm.set("process", "GRN Reversal");
    reversalForm.set("document", "Goods Received Note (GRN)");
    reversalForm.set("intent", "Reversed");
    reversalForm.set("returnTo", "/purchases#grn-history");
    reversalForm.set("next", "Back to GRN History");
    reversalForm.set("field_grn_number", String(grn.grn_number ?? grnId));
    reversalForm.set("label_grn_number", "Original GRN");
    reversalForm.set("field_reversal_number", reversalNumber);
    reversalForm.set("label_reversal_number", "Reversal number");
    reversalForm.set("field_reason", reason);
    reversalForm.set("label_reason", "Reason");
    await persistWorkflowRecord(reversalForm, user.id, businessId, { table: "goods_received_notes", id: grnId }, reversalNumber);

    await admin.from("audit_logs").insert({
      business_id: businessId,
      user_id: user.id,
      action: "grn.reversed",
      module: "Purchasing",
      entity_type: "goods_received_note",
      entity_id: grnId,
      new_value: {
        grn_number: grn.grn_number,
        reversal_number: reversalNumber,
        reason,
        stock_movements_reversed: reversalMovements.length,
      },
    });

    params.set("grnId", grnId);
    appendGeneratedDocumentField(params, "grn_number", "Original GRN", String(grn.grn_number ?? grnId));
    appendGeneratedDocumentField(params, "reversal_number", "Reversal number", reversalNumber);
    appendGeneratedDocumentField(params, "reason", "Reason", reason);
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The GRN could not be reversed.");
  }

  redirect(`/action-complete?${params.toString()}`);
}

async function postGoodsReceived(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId, warehouseId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  let supplierId = getField(formData, "supplier_id");
  const grnNumber = getField(formData, "grn_number") || `GRN-${Date.now().toString().slice(-8)}`;
  const receiptDate = getField(formData, "received_date") || new Date().toISOString().slice(0, 10);
  const sourceType = sourceTypeValue(getField(formData, "source_type"));
  const lines = goodsReceivedLinesFromForm(formData, sourceType);
  const sourceReason = getField(formData, "source_reason") || null;

  if (!supplierId) {
    const supplierInput = normalizedLookup(getField(formData, "supplier") || getField(formData, "preferred_supplier"));
    if (supplierInput) {
      const { data: suppliers } = await admin
        .from("suppliers")
        .select("id, legal_name, trading_name, supplier_code, primary_phone")
        .eq("business_id", businessId)
        .limit(200);
      const match = (suppliers ?? []).find((supplier) =>
        [supplier.legal_name, supplier.trading_name, supplier.supplier_code, supplier.primary_phone]
          .filter(Boolean)
          .some((value) => normalizedLookup(String(value)) === supplierInput),
      );
      supplierId = match?.id ?? "";
    }
  }

  if (!supplierId) throw new Error("Choose the supplier from the saved supplier list before receiving stock.");
  if (!lines.length) throw new Error("Tick at least one delivered product and enter received quantity.");
  for (const line of lines) {
    if (!line.productId) throw new Error("Every selected receipt row needs a saved product.");
    if (line.acceptedQuantity <= 0) throw new Error("Every selected receipt row needs an accepted quantity greater than zero.");
    if (line.unitCost <= 0) throw new Error("Every selected receipt row needs a purchase unit cost.");
  }

  const { data: supplier } = await admin
    .from("suppliers")
    .select("legal_name, trading_name")
    .eq("business_id", businessId)
    .eq("id", supplierId)
    .maybeSingle();
  if (!supplier) throw new Error("Selected supplier was not found.");

  const productIds = [...new Set(lines.map((line) => line.productId))];
  const { data: products } = await admin
    .from("products")
    .select("id, product_name")
    .eq("business_id", businessId)
    .in("id", productIds);
  const productsById = new Map((products ?? []).map((product) => [String(product.id), product]));
  for (const line of lines) {
    if (!productsById.has(line.productId)) throw new Error("One selected product was not found.");
  }

  const supplierName = supplier.trading_name || supplier.legal_name;
  const firstDirectCost = lines.find((line) => line.directCost > 0)?.directCost ?? 0;
  const firstLocalCost = lines.find((line) => line.localCost > 0)?.localCost ?? 0;
  const firstVariance = lines.find((line) => line.sourceVariance !== 0)?.sourceVariance ?? 0;
  const { data: grn, error: grnError } = await admin
    .from("goods_received_notes")
    .insert({
      business_id: businessId,
      branch_id: branchId,
      supplier_id: supplierId,
      grn_number: grnNumber,
      supplier_delivery_note_number: getField(formData, "supplier_delivery_note_number") || null,
      receipt_date: receiptDate,
      warehouse_id: warehouseId,
      received_by: userId,
      status: "posted",
      source_type: sourceType,
      source_reason: sourceReason,
      direct_reference_unit_cost: firstDirectCost || null,
      local_reference_unit_cost: firstLocalCost || null,
      source_unit_cost_variance: firstVariance || null,
      notes: [
        sourceReason ? `Source reason: ${sourceReason}` : "",
        firstDirectCost ? `Direct reference cost: ${firstDirectCost}` : "",
        firstLocalCost ? `Local reference cost: ${firstLocalCost}` : "",
      ]
        .filter(Boolean)
        .join("; "),
      posted_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (grnError || !grn) throw new Error(grnError?.message ?? "Could not post the GRN.");

  const grnItems = lines.map((line) => ({
    business_id: businessId,
    grn_id: grn.id,
    product_id: line.productId,
    supplier_batch: line.batch,
    expiry_date: line.expiryDate,
    delivered_quantity: line.deliveredQuantity || line.acceptedQuantity,
    accepted_quantity: line.acceptedQuantity,
    rejected_quantity: line.rejectedQuantity,
    base_quantity: line.acceptedQuantity,
    unit_cost: line.unitCost,
    warehouse_id: warehouseId,
    quality_status: line.rejectedQuantity > 0 ? "accepted_with_issues" : "accepted",
    source_type: sourceType,
    direct_reference_unit_cost: line.directCost || null,
    local_reference_unit_cost: line.localCost || null,
    source_unit_cost_variance: line.sourceVariance || null,
    source_reason: sourceReason,
    notes: `Source: ${sourceType.replaceAll("_", " ")} via ${supplierName}`,
  }));
  for (const chunk of chunkArray(grnItems)) {
    const { error: itemError } = await admin.from("goods_received_note_items").insert(chunk);
    if (itemError) throw new Error(itemError.message);
  }

  const movements = lines.map((line) => ({
    business_id: businessId,
    branch_id: branchId,
    warehouse_id: warehouseId,
    product_id: line.productId,
    movement_type: "purchase_receipt",
    direction: "in",
    quantity_base: line.acceptedQuantity,
    display_quantity: line.acceptedQuantity,
    unit_conversion_factor: 1,
    unit_cost: line.unitCost,
    total_cost: line.unitCost * line.acceptedQuantity,
    reference_document_type: "goods_received_note",
    reference_document_id: grn.id,
    reference_number: grnNumber,
    reason: `Goods received from ${supplierName}`,
    notes: `Source: ${sourceType.replaceAll("_", " ")}. ${sourceReason ?? ""}`.trim(),
    source_type: sourceType,
    source_supplier_id: supplierId,
    source_supplier_name: supplierName,
    direct_reference_unit_cost: line.directCost || null,
    local_reference_unit_cost: line.localCost || null,
    source_unit_cost_variance: line.sourceVariance || null,
    source_reason: sourceReason,
    created_by: userId,
  }));
  for (const chunk of chunkArray(movements)) {
    const { error: movementError } = await admin.from("stock_movements").insert(chunk);
    if (movementError) throw new Error(movementError.message);
  }
  return { grnId: String(grn.id), grnNumber };
}

async function createCustomerRecord(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const name = getField(formData, "customer_name");
  if (!name) throw new Error("Enter the customer name.");
  const code = `CUS-${Date.now().toString().slice(-6)}`;
  const { data: customer, error } = await admin.from("customers").insert({
    business_id: businessId,
    branch_id: branchId,
    customer_code: code,
    customer_name: name,
    phone: getField(formData, "phone_number") || null,
    email: getField(formData, "email") || null,
    kra_pin: getField(formData, "kra_pin") || null,
    credit_limit: getNumber(formData, "credit_limit"),
    current_balance: getNumber(formData, "opening_balance"),
    default_payment_terms: getField(formData, "payment_agreement") || "due_immediately",
    created_by: userId,
  }).select("id, customer_code, customer_name").single();
  if (error || !customer) throw new Error(error?.message ?? "Could not save customer.");

  const townOrArea = getField(formData, "town_or_area");
  const deliveryRoute = getField(formData, "delivery_route");
  if (townOrArea || deliveryRoute) {
    const { error: addressError } = await admin.from("customer_addresses").insert({
      business_id: businessId,
      customer_id: customer.id,
      address_label: "Main",
      town: townOrArea || null,
      delivery_instructions: deliveryRoute ? `Preferred route: ${deliveryRoute}` : null,
      contact_person: name,
      contact_phone: getField(formData, "phone_number") || null,
      is_default: true,
      active: true,
    });
    if (addressError) throw new Error(addressError.message);
  }

  return {
    customerId: customer.id as string,
    customerCode: String(customer.customer_code ?? code),
    customerName: String(customer.customer_name ?? name),
  };
}

async function updateCustomerRecord(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const customerId = getField(formData, "customer_id");
  const name = getField(formData, "customer_name");
  if (!customerId) throw new Error("Select a saved customer before editing.");
  if (!name) throw new Error("Enter the customer name.");

  const { data: existing, error: existingError } = await admin
    .from("customers")
    .select("id, customer_code")
    .eq("business_id", businessId)
    .eq("id", customerId)
    .maybeSingle();
  if (existingError || !existing) throw new Error(existingError?.message ?? "Customer not found in this business.");

  const { data: customer, error } = await admin
    .from("customers")
    .update({
      branch_id: branchId,
      customer_name: name,
      phone: getField(formData, "phone_number") || null,
      email: getField(formData, "email") || null,
      kra_pin: getField(formData, "kra_pin") || null,
      credit_limit: getNumber(formData, "credit_limit"),
      current_balance: getNumber(formData, "opening_balance"),
      default_payment_terms: getField(formData, "payment_agreement") || "due_immediately",
      active: getField(formData, "customer_status") !== "Inactive",
      status: getField(formData, "customer_status") === "Inactive" ? "archived" : "active",
    })
    .eq("business_id", businessId)
    .eq("id", customerId)
    .select("id, customer_code, customer_name")
    .single();
  if (error || !customer) throw new Error(error?.message ?? "Could not update customer.");

  const townOrArea = getField(formData, "town_or_area");
  const deliveryRoute = getField(formData, "delivery_route");
  const addressPayload = {
    business_id: businessId,
    customer_id: customer.id,
    address_label: "Main",
    town: townOrArea || null,
    delivery_instructions: deliveryRoute ? `Preferred route: ${deliveryRoute}` : null,
    contact_person: name,
    contact_phone: getField(formData, "phone_number") || null,
    is_default: true,
    active: true,
  };

  const { data: address } = await admin
    .from("customer_addresses")
    .select("id")
    .eq("business_id", businessId)
    .eq("customer_id", customer.id)
    .eq("is_default", true)
    .maybeSingle();

  const { error: addressError } = address?.id
    ? await admin.from("customer_addresses").update(addressPayload).eq("business_id", businessId).eq("id", address.id)
    : await admin.from("customer_addresses").insert(addressPayload);
  if (addressError) throw new Error(addressError.message);

  return {
    customerId: customer.id as string,
    customerCode: String(customer.customer_code ?? existing.customer_code),
    customerName: String(customer.customer_name ?? name),
  };
}

async function createSupplierRecord(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId, warehouseId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const legalName = getField(formData, "legal_name");
  if (!legalName) throw new Error("Enter the supplier legal name.");

  const code = getField(formData, "supplier_code") || `SUP-${Date.now().toString().slice(-6)}`;
  const openingBalance = getNumber(formData, "opening_balance");
  const status = getBoolean(formData, "submit_for_approval") ? "pending_approval" : "approved";

  const { data: supplier, error: supplierError } = await admin
    .from("suppliers")
    .insert({
      business_id: businessId,
      supplier_type: supplierTypeValue(getField(formData, "supplier_type")),
      legal_name: legalName,
      trading_name: getField(formData, "trading_name") || null,
      supplier_code: code,
      kra_pin: getField(formData, "kra_pin") || null,
      vat_registered: getBoolean(formData, "vat_registered"),
      registration_number: getField(formData, "registration_number") || null,
      primary_phone: getField(formData, "primary_phone") || null,
      alternative_phone: getField(formData, "alternative_phone") || null,
      email: getField(formData, "email") || null,
      website: getField(formData, "website") || null,
      physical_address: getField(formData, "physical_address") || null,
      postal_address: getField(formData, "postal_address") || null,
      county: getField(formData, "county") || null,
      town: getField(formData, "town") || null,
      country: getField(formData, "country") || "Kenya",
      primary_contact_person: getField(formData, "primary_contact_person") || null,
      default_currency: "KES",
      default_payment_terms: paymentTermsValue(getField(formData, "payment_terms")),
      credit_limit_granted: getNumber(formData, "credit_limit"),
      default_receiving_branch_id: branchId,
      default_receiving_warehouse_id: warehouseId,
      active: true,
      on_hold: false,
      approved_supplier: status === "approved" || getBoolean(formData, "preferred_supplier"),
      supplier_category: getField(formData, "supplier_category") || null,
      status,
      notes: [
        getField(formData, "main_products") ? `Main products: ${getField(formData, "main_products")}` : "",
        getBoolean(formData, "requires_purchase_order") ? "Requires purchase order before supply." : "",
        getBoolean(formData, "bank_details_verified") ? "Bank details verified." : "",
        getField(formData, "notes"),
      ].filter(Boolean).join(" "),
      created_by: userId,
    })
    .select("id")
    .single();
  if (supplierError || !supplier) throw new Error(supplierError?.message ?? "Could not save supplier.");

  const contactName = getField(formData, "primary_contact_person") || legalName;
  if (contactName || getField(formData, "primary_phone") || getField(formData, "email")) {
    const { error } = await admin.from("supplier_contacts").insert({
      business_id: businessId,
      supplier_id: supplier.id,
      contact_name: contactName,
      job_title: getField(formData, "contact_title") || null,
      phone: getField(formData, "primary_phone") || null,
      alternative_phone: getField(formData, "alternative_phone") || null,
      email: getField(formData, "email") || null,
      contact_type: "primary",
      preferred_contact: true,
      notes: getField(formData, "contact_notes") || null,
    });
    if (error) throw new Error(error.message);
  }

  if (getField(formData, "physical_address") || getField(formData, "town") || getField(formData, "county")) {
    const { error } = await admin.from("supplier_addresses").insert({
      business_id: businessId,
      supplier_id: supplier.id,
      address_name: "Main receiving address",
      address_type: "receiving",
      physical_address: getField(formData, "physical_address") || null,
      town: getField(formData, "town") || null,
      county: getField(formData, "county") || null,
      country: getField(formData, "country") || "Kenya",
      contact_person: getField(formData, "primary_contact_person") || null,
      phone: getField(formData, "primary_phone") || null,
      delivery_instructions: getField(formData, "delivery_instructions") || null,
      is_default: true,
    });
    if (error) throw new Error(error.message);
  }

  if (openingBalance > 0) {
    const referenceNumber = `SOB-${Date.now().toString().slice(-8)}`;
    const { error: openingError } = await admin.from("supplier_opening_balances").insert({
      business_id: businessId,
      supplier_id: supplier.id,
      branch_id: branchId,
      reference_number: referenceNumber,
      document_date: new Date().toISOString().slice(0, 10),
      amount: openingBalance,
      balance_type: "outstanding_bill",
      notes: "Opening supplier balance captured during supplier setup.",
      approval_status: "approved",
      posted_at: new Date().toISOString(),
      created_by: userId,
    });
    if (openingError) throw new Error(openingError.message);

    const { error: transactionError } = await admin.from("supplier_transactions").insert({
      business_id: businessId,
      branch_id: branchId,
      supplier_id: supplier.id,
      transaction_type: "opening_balance",
      transaction_date: new Date().toISOString().slice(0, 10),
      reference_type: "supplier_opening_balance",
      reference_number: referenceNumber,
      credit_amount: openingBalance,
      currency: "KES",
      notes: "Opening amount owed to supplier.",
      created_by: userId,
    });
    if (transactionError) throw new Error(transactionError.message);

    await admin.from("supplier_balances").upsert({
      business_id: businessId,
      supplier_id: supplier.id,
      branch_id: branchId,
      currency: "KES",
      opening_balance: openingBalance,
      current_balance: openingBalance,
      updated_at: new Date().toISOString(),
    }, { onConflict: "business_id,supplier_id,branch_id,currency" });
  }
}

async function requireSignedInBusiness() {
  const supabase = await createSupabaseServerClient();
  const { data } = await supabase.auth.getUser();
  const user = data.user;
  const businessId =
    (await getActiveBusinessId()) ||
    (typeof user?.app_metadata?.active_business_id === "string" ? user.app_metadata.active_business_id : null);
  if (!user || !businessId) throw new Error("Sign in to manage this business record.");
  return { supabase, user, businessId };
}

export async function deleteCustomerAction(formData: FormData) {
  const customerId = safeText(formData.get("customerId"), "");
  const params = new URLSearchParams();

  try {
    if (!customerId) throw new Error("Choose a customer to delete.");
    const { supabase, user, businessId } = await requireSignedInBusiness();
    const { data: customer, error: customerError } = await supabase
      .from("customers")
      .select("id, customer_code, customer_name, current_balance")
      .eq("business_id", businessId)
      .eq("id", customerId)
      .maybeSingle();
    if (customerError || !customer) throw new Error(customerError?.message ?? "Customer not found in this business.");

    const { error } = await supabase
      .from("customers")
      .update({ active: false, status: "archived", updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("id", customerId);
    if (error) throw new Error(error.message);

    await supabase.from("audit_logs").insert({
      business_id: businessId,
      user_id: user.id,
      action: "customer.archived",
      module: "Customers",
      entity_type: "customer",
      entity_id: customerId,
      previous_value: customer,
      new_value: { active: false, status: "archived" },
    });

    params.set("deleted", "1");
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The customer could not be deleted.");
  }

  redirect(`/customers?${params.toString()}`);
}

export async function deleteSupplierAction(formData: FormData) {
  const supplierId = safeText(formData.get("supplierId"), "");
  const params = new URLSearchParams();

  try {
    if (!supplierId) throw new Error("Choose a supplier to delete.");
    const { supabase, user, businessId } = await requireSignedInBusiness();
    const { data: supplier, error: supplierError } = await supabase
      .from("suppliers")
      .select("id, supplier_code, legal_name, trading_name, status, active")
      .eq("business_id", businessId)
      .eq("id", supplierId)
      .maybeSingle();
    if (supplierError || !supplier) throw new Error(supplierError?.message ?? "Supplier not found in this business.");

    const { error } = await supabase
      .from("suppliers")
      .update({ active: false, status: "archived", archived_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("id", supplierId);
    if (error) throw new Error(error.message);

    await supabase.from("audit_logs").insert({
      business_id: businessId,
      user_id: user.id,
      action: "supplier.archived",
      module: "Suppliers",
      entity_type: "supplier",
      entity_id: supplierId,
      previous_value: supplier,
      new_value: { active: false, status: "archived" },
    });

    params.set("deleted", "1");
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The supplier could not be deleted.");
  }

  redirect(`/suppliers?${params.toString()}`);
}

export async function deleteProductAction(formData: FormData) {
  const productId = safeText(formData.get("productId"), "");
  const params = new URLSearchParams();

  try {
    if (!productId) throw new Error("Choose a product to delete.");
    const { supabase, user, businessId } = await requireSignedInBusiness();
    const { data: product, error: productError } = await supabase
      .from("products")
      .select("id, product_name, product_code, sku, active, archived")
      .eq("business_id", businessId)
      .eq("id", productId)
      .maybeSingle();
    if (productError || !product) throw new Error(productError?.message ?? "Product not found in this business.");

    const { error } = await supabase
      .from("products")
      .update({ active: false, archived: true, updated_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("id", productId);
    if (error) throw new Error(error.message);

    await supabase.from("audit_logs").insert({
      business_id: businessId,
      user_id: user.id,
      action: "product.archived",
      module: "Inventory",
      entity_type: "product",
      entity_id: productId,
      previous_value: product,
      new_value: { active: false, archived: true },
    });

    params.set("deleted", "1");
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The product could not be deleted.");
  }

  redirect(`/inventory/products?${params.toString()}`);
}

async function findFinanceAccountId(admin: SupabaseWorkspaceClient, businessId: string, value: string) {
  const account = value.trim();
  if (!account) return null;
  const { data } = await admin
    .from("finance_accounts")
    .select("id")
    .eq("business_id", businessId)
    .or(`account_name.ilike.${account},account_code.ilike.${account}`)
    .limit(1)
    .maybeSingle();
  return data?.id ?? null;
}

async function postFinanceWorkflow(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const processName = safeText(formData.get("process"), "Cash and Bank");
  const lower = processName.toLowerCase();

  if (lower === "financial accounts") {
    const accountName = getField(formData, "account_name");
    if (!accountName) throw new Error("Enter the financial account name.");
    const accountCode = getField(formData, "account_code") || `FIN-${Date.now().toString().slice(-6)}`;
    const { error } = await admin.from("finance_accounts").insert({
      business_id: businessId,
      branch_id: branchId,
      account_name: accountName,
      account_code: accountCode,
      account_type: slugCode(getField(formData, "account_type"), "cash"),
      currency: getField(formData, "currency") || "KES",
      institution_or_provider: getField(formData, "provider") || null,
      account_number_masked: getField(formData, "masked_account_number") || null,
      minimum_balance: getNumber(formData, "minimum_balance") || null,
      approval_threshold: getNumber(formData, "approval_threshold") || null,
      notes: getField(formData, "responsible_user") || null,
      active: true,
      created_by: userId,
    });
    if (error) throw new Error(error.message);
    return null;
  }

  if (lower === "expenses") {
    const expenseDate = getField(formData, "expense_date") || getField(formData, "date") || new Date().toISOString().slice(0, 10);
    const paidFrom = getField(formData, "paid_from") || getField(formData, "account");
    const financeAccountId = await findFinanceAccountId(admin, businessId, paidFrom);
    const lineCount = getNumber(formData, "expense_line_count");
    if (lineCount > 0) {
      const batchNumber = getField(formData, "expense_batch_number") || `EXP-${Date.now().toString().slice(-8)}`;
      const rows = Array.from({ length: lineCount }, (_, index) => {
        const selected = getRawField(formData, `field_line_${index}_selected`);
        const amountSpent = getRawNumber(formData, `field_line_${index}_amount`);
        const tax = getRawNumber(formData, `field_line_${index}_tax`);
        if ((selected !== "yes" && selected !== "on") || amountSpent <= 0) return null;
        const category = getRawField(formData, `field_line_${index}_category`) || "Office expense";
        const reference = getRawField(formData, `field_line_${index}_reference`);
        const notes = getRawField(formData, `field_line_${index}_notes`);
        const totalPaid = amountSpent;
        const netAmount = Math.max(0, amountSpent - tax);
        return {
          business_id: businessId,
          branch_id: branchId,
          expense_number: `${batchNumber}-${String(index + 1).padStart(2, "0")}`,
          expense_date: expenseDate,
          expense_category: category,
          payee: getRawField(formData, `field_line_${index}_payee`) || category,
          finance_account_id: financeAccountId,
          amount: netAmount,
          tax_amount: Math.min(tax, amountSpent),
          total_paid: totalPaid,
          description: [notes, reference ? `Ref: ${reference}` : "", paidFrom ? `Paid from: ${paidFrom}` : ""].filter(Boolean).join(" | ") || null,
          split_details: [{ paid_from: paidFrom || null, reference: reference || null, batch_number: batchNumber, line_number: index + 1 }],
          approval_status: "approved",
          posted_status: "posted",
          created_by: userId,
        };
      }).filter((row): row is NonNullable<typeof row> => Boolean(row));

      if (!rows.length) throw new Error("Tick at least one expense and enter the amount spent.");
      const { error } = await admin.from("expenses").insert(rows);
      if (error) throw new Error(error.message);
      return batchNumber;
    }

    const amount = getNumber(formData, "amount_spent") || getNumber(formData, "amount") || getNumber(formData, "total_paid");
    if (amount <= 0) throw new Error("Enter the expense amount.");
    const expenseNumber = getField(formData, "expense_number") || `EXP-${Date.now().toString().slice(-8)}`;
    const tax = getNumber(formData, "input_tax") || getNumber(formData, "tax");
    const totalPaid = getNumber(formData, "total_paid") || amount;
    const { error } = await admin.from("expenses").insert({
      business_id: businessId,
      branch_id: branchId,
      expense_number: expenseNumber,
      expense_date: expenseDate,
      expense_category: getField(formData, "category") || "General expense",
      payee: getField(formData, "payee") || "Not specified",
      finance_account_id: financeAccountId,
      amount: Math.max(0, totalPaid - tax),
      tax_amount: Math.min(tax, totalPaid),
      total_paid: totalPaid,
      description: getField(formData, "description") || getField(formData, "attachment") || (paidFrom ? `Paid from: ${paidFrom}` : null),
      approval_status: "approved",
      posted_status: "posted",
      created_by: userId,
    });
    if (error) throw new Error(error.message);
    return expenseNumber;
  }

  return null;
}

function accountClassValue(value: string) {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const allowed = new Set(["assets", "liabilities", "equity", "revenue", "cost_of_sales", "expenses", "other_income", "other_expenses"]);
  return allowed.has(normalized) ? normalized : "expenses";
}

async function postAccountingWorkflow(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const processName = safeText(formData.get("process"), "Accounting");
  const lower = processName.toLowerCase();

  if (lower === "accounting setup wizard") {
    const { error } = await admin.from("accounting_setup_progress").upsert({
      business_id: businessId,
      current_step: "activation_readiness",
      use_recommended_chart: getField(formData, "use_recommended_chart").toLowerCase() !== "no",
      readiness_checks: fieldsPayload(formData),
      saved_payload: fieldsPayload(formData),
      updated_at: new Date().toISOString(),
    }, { onConflict: "business_id" });
    if (error) throw new Error(error.message);
    return;
  }

  if (lower === "chart of accounts") {
    const accountCode = getField(formData, "account_code");
    const accountName = getField(formData, "account_name");
    if (!accountCode || !accountName) throw new Error("Enter account code and account name.");
    const accountClass = accountClassValue(getField(formData, "account_class"));
    const { error } = await admin.from("chart_of_accounts").insert({
      business_id: businessId,
      account_code: accountCode,
      account_name: accountName,
      description: getField(formData, "statement_section") || null,
      account_class: accountClass,
      account_type: getField(formData, "account_type") || accountClass,
      account_subtype: getField(formData, "cash_flow_category") || null,
      normal_balance: getField(formData, "normal_balance").toLowerCase().includes("credit") ? "credit" : "debit",
      is_control_account: getField(formData, "control_account").toLowerCase().includes("yes"),
      is_posting_account: !getField(formData, "posting_account").toLowerCase().includes("no"),
      financial_statement_section: getField(formData, "statement_section") || accountClass,
      created_by: userId,
    });
    if (error) throw new Error(error.message);
  }
}

async function postDistributionWorkflow(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId, warehouseId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const processName = safeText(formData.get("process"), "Distribution");
  if (processName.toLowerCase() !== "delivery runs") return null;

  const runNumber = getField(formData, "run_number") || `RUN-${Date.now().toString().slice(-8)}`;
  const { error } = await admin.from("delivery_runs").insert({
    business_id: businessId,
    branch_id: branchId,
    delivery_run_number: runNumber,
    delivery_date: getField(formData, "delivery_date") || new Date().toISOString().slice(0, 10),
    dispatch_warehouse_id: warehouseId,
    return_warehouse_id: warehouseId,
    vehicle_warehouse_id: warehouseId,
    run_type: "scheduled_delivery",
    priority: getField(formData, "priority") || "normal",
    status: "draft",
    approval_status: "draft",
    notes: [
      getField(formData, "route") ? `Route: ${getField(formData, "route")}` : "",
      getField(formData, "vehicle") ? `Vehicle: ${getField(formData, "vehicle")}` : "",
      getField(formData, "primary_driver") ? `Primary driver: ${getField(formData, "primary_driver")}` : "",
    ].filter(Boolean).join("; "),
    created_by: userId,
  });
  if (error) throw new Error(error.message);
  return runNumber;
}

async function updateBusinessPaymentDetails(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const businessId = await getSettingsBusinessId(admin, fallbackBusinessId);
  const paymentDetails = {
    payment_display_name: getField(formData, "payment_display_name"),
    paybill_number: getField(formData, "paybill_number"),
    paybill_account_number: getField(formData, "paybill_account_number"),
    till_number: getField(formData, "till_number"),
    pochi_la_biashara_phone: getField(formData, "pochi_la_biashara_phone"),
    send_money_phone: getField(formData, "send_money_phone"),
    cheque_payee: getField(formData, "cheque_payee"),
    contact_phone: getField(formData, "contact_phone"),
    whatsapp_number: getField(formData, "whatsapp_number"),
    bank_name: getField(formData, "bank_name"),
    bank_account_name: getField(formData, "bank_account_name"),
    updated_by: userId,
    updated_at: new Date().toISOString(),
  };
  const cleaned = Object.fromEntries(Object.entries(paymentDetails).filter(([, value]) => Boolean(value)));
  const { error } = await admin
    .from("businesses")
    .update({ payment_details: cleaned })
    .eq("id", businessId);
  if (error) throw new Error(error.message);
}

async function updateBusinessProfileDetails(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  void userId;
  const admin = await createSupabaseServerClient();
  const businessId = await getSettingsBusinessId(admin, fallbackBusinessId);
  const legalName = getField(formData, "legal_name");
  const tradingName = getField(formData, "trading_name") || legalName;
  if (!legalName && !tradingName) throw new Error("Enter the business name.");

  const update = {
    legal_name: legalName || tradingName,
    trading_name: tradingName || legalName,
    kra_pin: getField(formData, "kra_pin") || null,
    phone: getField(formData, "phone") || null,
    alternative_phone: getField(formData, "alternative_phone") || null,
    email: getField(formData, "email") || null,
    website: getField(formData, "website") || null,
    physical_address: getField(formData, "physical_address") || null,
    postal_address: getField(formData, "postal_address") || null,
    town: getField(formData, "town") || null,
    county: getField(formData, "county") || null,
    country: getField(formData, "country") || "Kenya",
    invoice_footer: getField(formData, "invoice_footer") || null,
    terms_and_conditions: getField(formData, "terms_and_conditions") || null,
    default_customer_message: getField(formData, "default_customer_message") || null,
    updated_at: new Date().toISOString(),
  };

  const { error } = await admin
    .from("businesses")
    .update(update)
    .eq("id", businessId);
  if (error) throw new Error(error.message);
}

async function persistWorkflowRecord(
  formData: FormData,
  userId: string,
  businessId: string,
  source?: { table: string; id?: string | null },
  generatedReference?: string,
  postedBranchId?: string,
) {
  const admin = await createSupabaseServerClient();
  const branchId = postedBranchId ?? (await getWorkspaceContextForClient(admin, userId, businessId)).branchId;
  const moduleName = safeText(formData.get("module"), "Solva Trade");
  const processName = safeText(formData.get("process"), "Business process");
  const documentName = safeText(formData.get("document"), processName);
  const intent = safeText(formData.get("intent"), "Completed");
  const reference = generatedReference ||
    getField(formData, "document_number") ||
    getField(formData, "reference") ||
    getField(formData, "invoice_number") ||
    getField(formData, "receipt_number") ||
    getField(formData, "grn_number") ||
    getField(formData, "po_number") ||
    getField(formData, "payment_number") ||
    getField(formData, "run_number") ||
    `WRK-${Date.now().toString().slice(-8)}`;

  const { error } = await admin.from("workflow_records").insert({
    business_id: businessId,
    branch_id: branchId,
    module_name: moduleName,
    process_name: processName,
    document_name: documentName,
    intent,
    status: statusFromIntent(intent),
    reference_number: reference,
    record_payload: {
      fields: fieldsPayload(formData),
      returnTo: safeText(formData.get("returnTo"), "/dashboard"),
      next: safeText(formData.get("next"), "Open Dashboard"),
    },
    source_table: source?.table ?? null,
    source_record_id: source?.id ?? null,
    created_by: userId,
  });
  if (error) throw new Error(error.message);
}

async function findUnitId(admin: SupabaseWorkspaceClient, businessId: string, value: string) {
  if (!value) return null;
  const { data } = await admin
    .from("units_of_measure")
    .select("id")
    .or(`business_id.is.null,business_id.eq.${businessId}`)
    .or(`name.ilike.${value},symbol.ilike.${value}`)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  return data?.id ?? null;
}

async function findOrCreateCategoryId(admin: SupabaseWorkspaceClient, businessId: string, userId: string, value: string) {
  const name = value.trim();
  if (!name) return null;
  const { data: existing } = await admin
    .from("product_categories")
    .select("id")
    .eq("business_id", businessId)
    .ilike("category_name", name)
    .limit(1)
    .maybeSingle();
  if (existing?.id) return existing.id;

  const { data: created } = await admin
    .from("product_categories")
    .insert({
      business_id: businessId,
      category_name: name,
      category_code: slugCode(name, `cat_${Date.now().toString().slice(-6)}`),
      created_by: userId,
    })
    .select("id")
    .single();
  return created?.id ?? null;
}

async function findOrCreateBrandId(admin: SupabaseWorkspaceClient, businessId: string, userId: string, value: string, manufacturer: string) {
  const name = value.trim();
  if (!name) return null;
  const { data: existing } = await admin
    .from("brands")
    .select("id")
    .eq("business_id", businessId)
    .ilike("brand_name", name)
    .limit(1)
    .maybeSingle();
  if (existing?.id) return existing.id;

  const { data: created } = await admin
    .from("brands")
    .insert({
      business_id: businessId,
      brand_name: name,
      brand_code: slugCode(name, `brand_${Date.now().toString().slice(-6)}`),
      manufacturer_or_owner: manufacturer || null,
      created_by: userId,
    })
    .select("id")
    .single();
  return created?.id ?? null;
}

async function createProductRecord(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const admin = await createSupabaseServerClient();
  const { businessId, branchId, warehouseId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const name = getField(formData, "product_name");
  if (!name) throw new Error("Enter the product name.");
  const productCode = getField(formData, "product_code") || `PRD-${Date.now().toString().slice(-6)}`;
  const productType = productTypeValue(getField(formData, "product_type"));
  const categoryId = await findOrCreateCategoryId(admin, businessId, userId, getField(formData, "category"));
  const brandId = await findOrCreateBrandId(admin, businessId, userId, getField(formData, "brand"), getField(formData, "manufacturer"));
  const baseUnitId = await findUnitId(admin, businessId, getField(formData, "base_stock_unit"));
  const purchaseUnitId = await findUnitId(admin, businessId, getField(formData, "purchase_unit"));
  const sellingUnitId = await findUnitId(admin, businessId, getField(formData, "selling_unit"));
  const tracksStock = !["service", "non_stock_item", "expense_item"].includes(productType) && getBoolean(formData, "track_inventory");
  const { data: product, error: productError } = await admin
    .from("products")
    .insert({
    business_id: businessId,
    product_name: name,
    short_name: getField(formData, "short_name") || null,
    product_code: productCode,
    sku: getField(formData, "sku") || null,
    barcode: getField(formData, "barcode") || null,
    description: getField(formData, "description") || null,
    category_id: categoryId,
    brand_id: brandId,
    manufacturer: getField(formData, "manufacturer") || null,
    base_unit_id: baseUnitId,
    purchase_unit_id: purchaseUnitId,
    selling_unit_id: sellingUnitId,
    product_type: productType,
    track_inventory: tracksStock,
    track_batches: getBoolean(formData, "track_batches"),
    track_expiry: getBoolean(formData, "track_expiry"),
    track_serial_numbers: getBoolean(formData, "track_serial_numbers"),
    track_returnable_packaging: getBoolean(formData, "track_returnable_packaging"),
    tax_category: getField(formData, "tax_category") || null,
    vat_status: getField(formData, "vat_treatment") || "VAT_STD",
    standard_cost: getNumber(formData, "standard_cost") || getNumber(formData, "opening_stock_unit_cost") || null,
    default_selling_price_placeholder: getNumber(formData, "selling_price_placeholder"),
    minimum_selling_price: getNumber(formData, "minimum_selling_price") || null,
    reorder_level: getNumber(formData, "reorder_level"),
    reorder_quantity: getNumber(formData, "reorder_quantity"),
    maximum_stock_level: getNumber(formData, "maximum_stock_level") || null,
    lead_time_days: getNumber(formData, "lead_time_days") || null,
    shelf_life_days: getNumber(formData, "shelf_life_days") || null,
    weight: getNumber(formData, "weight") || null,
    volume: getNumber(formData, "volume") || null,
    image_path: getField(formData, "product_image_url") || null,
    active: getField(formData, "product_status") !== "Inactive",
    created_by: userId,
  })
    .select("id")
    .single();
  if (productError || !product) throw new Error(productError?.message ?? "Could not save the product.");

  const packFactor = getNumber(formData, "units_per_purchase_pack");
  if (purchaseUnitId && baseUnitId && packFactor > 0 && purchaseUnitId !== baseUnitId) {
    const { error: packError } = await admin.from("product_pack_units").insert({
      business_id: businessId,
      product_id: product.id,
      from_unit_id: purchaseUnitId,
      to_unit_id: baseUnitId,
      conversion_factor: packFactor,
      purchase_enabled: true,
      sales_enabled: false,
      barcode: getField(formData, "pack_barcode") || null,
      sku: getField(formData, "pack_sku") || null,
      default_purchase_unit: true,
      default_sales_unit: false,
      created_by: userId,
    });
    if (packError) throw new Error(packError.message);
  }

  const openingQuantity = getNumber(formData, "opening_stock_quantity");
  if (getBoolean(formData, "create_opening_stock_after_save") && tracksStock && openingQuantity > 0) {
    const unitCost = getNumber(formData, "opening_stock_unit_cost") || getNumber(formData, "standard_cost");
    const { error: movementError } = await admin.from("stock_movements").insert({
      business_id: businessId,
      branch_id: branchId,
      warehouse_id: warehouseId,
      product_id: product.id,
      movement_type: "opening_stock",
      direction: "in",
      quantity_base: openingQuantity,
      display_quantity: openingQuantity,
      unit_conversion_factor: 1,
      unit_cost: unitCost,
      total_cost: unitCost * openingQuantity,
      reference_document_type: "product_setup",
      reference_document_id: product.id,
      reference_number: productCode,
      reason: "Opening stock created from product setup",
      created_by: userId,
    });
    if (movementError) throw new Error(movementError.message);
  }
}

async function updateProductRecord(formData: FormData, userId: string, fallbackBusinessId?: string | null) {
  const productId = safeText(formData.get("recordId"), "");
  if (!productId) throw new Error("Open a product before editing it.");

  const admin = await createSupabaseServerClient();
  const { businessId } = await getWorkspaceContextForClient(admin, userId, fallbackBusinessId);
  const { data: existing } = await admin
    .from("products")
    .select("id, product_code")
    .eq("business_id", businessId)
    .eq("id", productId)
    .maybeSingle();
  if (!existing?.id) throw new Error("That product was not found in this business.");

  const name = getField(formData, "product_name");
  if (!name) throw new Error("Enter the product name.");

  const productType = productTypeValue(getField(formData, "product_type"));
  const categoryId = await findOrCreateCategoryId(admin, businessId, userId, getField(formData, "category"));
  const brandId = await findOrCreateBrandId(admin, businessId, userId, getField(formData, "brand"), getField(formData, "manufacturer"));
  const baseUnitId = await findUnitId(admin, businessId, getField(formData, "base_stock_unit"));
  const purchaseUnitId = await findUnitId(admin, businessId, getField(formData, "purchase_unit"));
  const sellingUnitId = await findUnitId(admin, businessId, getField(formData, "selling_unit"));
  const tracksStock = !["service", "non_stock_item", "expense_item"].includes(productType) && getBoolean(formData, "track_inventory");

  const { error: productError } = await admin
    .from("products")
    .update({
      product_name: name,
      short_name: getField(formData, "short_name") || null,
      product_code: getField(formData, "product_code") || existing.product_code,
      sku: getField(formData, "sku") || null,
      barcode: getField(formData, "barcode") || null,
      description: getField(formData, "description") || null,
      category_id: categoryId,
      brand_id: brandId,
      manufacturer: getField(formData, "manufacturer") || null,
      base_unit_id: baseUnitId,
      purchase_unit_id: purchaseUnitId,
      selling_unit_id: sellingUnitId,
      product_type: productType,
      track_inventory: tracksStock,
      track_batches: getBoolean(formData, "track_batches"),
      track_expiry: getBoolean(formData, "track_expiry"),
      track_serial_numbers: getBoolean(formData, "track_serial_numbers"),
      track_returnable_packaging: getBoolean(formData, "track_returnable_packaging"),
      vat_status: getField(formData, "vat_treatment") || "VAT_STD",
      standard_cost: getNumber(formData, "standard_cost") || null,
      default_selling_price_placeholder: getNumber(formData, "selling_price_placeholder"),
      minimum_selling_price: getNumber(formData, "minimum_selling_price") || null,
      reorder_level: getNumber(formData, "reorder_level"),
      reorder_quantity: getNumber(formData, "reorder_quantity"),
      maximum_stock_level: getNumber(formData, "maximum_stock_level") || null,
      lead_time_days: getNumber(formData, "lead_time_days") || null,
      shelf_life_days: getNumber(formData, "shelf_life_days") || null,
      weight: getNumber(formData, "weight") || null,
      volume: getNumber(formData, "volume") || null,
      image_path: getField(formData, "product_image_url") || null,
      active: getField(formData, "product_status") !== "Inactive",
      updated_at: new Date().toISOString(),
    })
    .eq("business_id", businessId)
    .eq("id", productId);
  if (productError) throw new Error(productError.message);

  await admin
    .from("product_pack_units")
    .delete()
    .eq("business_id", businessId)
    .eq("product_id", productId)
    .eq("default_purchase_unit", true);

  const packFactor = getNumber(formData, "units_per_purchase_pack");
  if (purchaseUnitId && baseUnitId && packFactor > 0 && purchaseUnitId !== baseUnitId) {
    const { error: packError } = await admin.from("product_pack_units").insert({
      business_id: businessId,
      product_id: productId,
      from_unit_id: purchaseUnitId,
      to_unit_id: baseUnitId,
      conversion_factor: packFactor,
      purchase_enabled: true,
      sales_enabled: false,
      barcode: getField(formData, "pack_barcode") || null,
      sku: getField(formData, "pack_sku") || null,
      default_purchase_unit: true,
      default_sales_unit: false,
      created_by: userId,
    });
    if (packError) throw new Error(packError.message);
  }
}

export async function completeProcessAction(formData: FormData) {
  const moduleName = safeText(formData.get("module"), "Solva Trade");
  const processName = safeText(formData.get("process"), "Business process");
  const documentName = safeText(formData.get("document"), processName);
  const intent = safeText(formData.get("intent"), "Completed");
  const returnTo = safeText(formData.get("returnTo"), "/dashboard");
  const next = safeText(formData.get("next"), "Open Dashboard");
  const draftKey = safeText(formData.get("draftKey"), "");

  const params = new URLSearchParams({
    module: moduleName,
    process: processName,
    document: documentName,
    intent,
    returnTo,
    next,
  });
  if (draftKey) params.set("draftKey", draftKey);
  const usesSavedDocumentExport =
    (moduleName === "Sales" && processName === "Invoices") ||
    (moduleName === "Purchasing" && processName === "Goods Received Notes");
  if (!usesSavedDocumentExport) documentFieldParams(formData).forEach((value, key) => params.append(key, value));
  let generatedReference: string | undefined;
  let postedPayment: { paymentId: string; branchId: string } | undefined;

  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    const user = data.user;
    const businessId =
      (await getActiveBusinessId()) ||
      (typeof user?.app_metadata?.active_business_id === "string" ? user.app_metadata.active_business_id : null);

    if (!user) throw new Error("Your session has expired. Sign in again before resubmitting.");
    if (!businessId) throw new Error("No active business was selected. Open your workspace and try again.");

    if (user && businessId) {
      if (intent.toLowerCase().includes("submit") && moduleName === "Sales" && processName === "Invoices") {
        const result = await postSalesInvoice(formData, user.id, businessId);
        revalidatePath("/dashboard");
        revalidatePath("/sales");
        revalidatePath("/sales/product-sales");
        generatedReference = result.invoiceNumber;
        params.set("invoiceId", result.invoiceId);
        appendGeneratedDocumentField(params, "invoice_number", "Invoice number", result.invoiceNumber);
        appendGeneratedDocumentField(params, "receipt_number", "Receipt number", result.paymentNumber ?? result.invoiceNumber);
      }
      if (intent.toLowerCase().includes("submit") && moduleName === "Sales" && processName === "Customer Payments") {
        const result = await postCustomerPayment(formData, user.id, businessId);
        postedPayment = result;
        revalidatePath("/dashboard");
        revalidatePath("/sales");
        generatedReference = result.paymentNumber;
        params.set("paymentId", result.paymentId);
        appendGeneratedDocumentField(params, "payment_number", "Payment number", generatedReference);
        appendGeneratedDocumentField(params, "receipt_number", "Receipt number", generatedReference);
        appendGeneratedDocumentField(params, "amount_received", "Amount received", result.amountReceived.toFixed(2));
        appendGeneratedDocumentField(params, "amount_paid", "Amount paid", result.amountPaid.toFixed(2));
        appendGeneratedDocumentField(params, "total", "Total", result.totalAmount.toFixed(2));
        appendGeneratedDocumentField(params, "balance_due", "Balance due", result.balanceDue.toFixed(2));
        appendGeneratedDocumentField(params, "payment_status", "Payment status", result.balanceDue <= 0 ? "Paid" : "Part paid");
        appendGeneratedDocumentField(params, "payment_date", "Payment date", result.paymentDate);
        appendGeneratedDocumentField(
          params,
          "allocations",
          "Applied to",
          result.allocations
            .map((allocation) => `${allocation.invoiceNumber || allocation.invoiceId}: KES ${Number(allocation.amount ?? 0).toFixed(2)}`)
            .join("; "),
        );
      }
      if (moduleName === "Purchasing" && processName === "Goods Received Notes" && intent.toLowerCase().includes("posted")) {
        const result = await postGoodsReceived(formData, user.id, businessId);
        generatedReference = result.grnNumber;
        params.set("grnId", result.grnId);
        appendGeneratedDocumentField(params, "grn_number", "GRN number", result.grnNumber);
      }
      if (moduleName === "Customers" && processName === "New Customer") {
        const result = await createCustomerRecord(formData, user.id, businessId);
        generatedReference = result.customerCode;
        params.set("customerId", result.customerId);
        appendGeneratedDocumentField(params, "customer_code", "Customer code", result.customerCode);
        appendGeneratedDocumentField(params, "customer", "Customer", result.customerName);
      }
      if (moduleName === "Customers" && processName === "Edit Customer") {
        const result = await updateCustomerRecord(formData, user.id, businessId);
        generatedReference = result.customerCode;
        params.set("customerId", result.customerId);
        appendGeneratedDocumentField(params, "customer_code", "Customer code", result.customerCode);
        appendGeneratedDocumentField(params, "customer", "Customer", result.customerName);
      }
      if (moduleName === "Suppliers" && processName === "New Supplier") {
        await createSupplierRecord(formData, user.id, businessId);
      }
      if (moduleName === "Inventory" && processName === "New Product") {
        await createProductRecord(formData, user.id, businessId);
      }
      if (moduleName === "Inventory" && processName === "Edit Product") {
        await updateProductRecord(formData, user.id, businessId);
      }
      if (moduleName === "Cash and Bank") {
        generatedReference = (await postFinanceWorkflow(formData, user.id, businessId)) ?? generatedReference;
      }
      if (moduleName === "Accounting") {
        await postAccountingWorkflow(formData, user.id, businessId);
      }
      if (moduleName === "Distribution") {
        generatedReference = (await postDistributionWorkflow(formData, user.id, businessId)) ?? generatedReference;
      }
      if (moduleName === "Settings" && processName === "Payment Methods") {
        await updateBusinessPaymentDetails(formData, user.id, businessId);
      }
      if (moduleName === "Settings" && processName === "Business Profile") {
        await updateBusinessProfileDetails(formData, user.id, businessId);
      }
      if (generatedReference) {
        const reference = generatedReferencePrefix(moduleName, processName, documentName);
        appendGeneratedDocumentField(params, reference.key, reference.label, generatedReference);
      }
      if (!generatedReference) {
        const reference = generateWorkflowReference(moduleName, processName, documentName);
        generatedReference = reference.value;
        appendGeneratedDocumentField(params, reference.key, reference.label, reference.value);
      }
      try {
        await persistWorkflowRecord(formData, user.id, businessId, postedPayment ? { table: "customer_payments", id: postedPayment.paymentId } : undefined, generatedReference, postedPayment?.branchId);
      } catch (recordError) {
        if (!postedPayment) throw recordError;
        // The atomic payment already recorded its own audit and allocations.
        console.warn("Payment posted; supplemental workflow record failed", { paymentId: postedPayment.paymentId, error: recordError });
      }

      try {
        const admin = createSupabaseAdminClient();
        await admin.from("audit_logs").insert({
          business_id: businessId,
          user_id: user.id,
          action: intent,
          module: moduleName,
          entity_type: documentName,
          new_value: {
            process: processName,
            document: documentName,
            status: "posted",
            source: "workspace_submit",
            fields: Object.fromEntries(documentFieldParams(formData)),
          },
        });
      } catch (auditError) {
        console.warn("Solva Trade audit log skipped", auditError);
      }
    }
  } catch (error) {
    params.set("error", error instanceof Error ? error.message : "The process could not be completed.");
  }

  redirect(`/action-complete?${params.toString()}`);
}
