import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { completeProcessAction } from "@/app/(app)/actions";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getActiveBusinessId } from "@/lib/tenant";

async function loadInvoice(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const db = await createSupabaseServerClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return null;
  const businessId = (await getActiveBusinessId()) || user.app_metadata?.active_business_id;
  if (typeof businessId !== "string") return null;
  const { data, error } = await db.from("sales_invoices")
    .select("business_id,invoice_number,customers(customer_name),sales_invoice_items(id,invoice_quantity,unit_price,products(product_name,sku))")
    .eq("id", id).eq("business_id", businessId).in("status", ["posted", "partially_paid", "paid", "overdue"]).maybeSingle();
  if (error) throw error;
  return data;
}

function first<T>(value: T | T[] | null): T | undefined {
  return Array.isArray(value) ? value[0] : value ?? undefined;
}

export default async function InvoiceCreditNotePage({ params, searchParams }: {
  params: Promise<{ invoiceId: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { invoiceId } = await params;
  const invoice = await loadInvoice(invoiceId);
  if (!invoice) notFound();
  const back = `/sales/credit-note/${invoiceId}`;
  const customer = first(invoice.customers)?.customer_name || "Walk-in customer";
  const error = (await searchParams).error;

  async function generate(form: FormData) {
    "use server";
    const current = await loadInvoice(invoiceId);
    const item = current?.sales_invoice_items.find((row) => row.id === form.get("item"));
    const quantity = Number(form.get("quantity"));
    const reason = String(form.get("reason") ?? "").trim();
    if (!current || !item || !Number.isFinite(quantity) || quantity <= 0 || quantity > Number(item.invoice_quantity) || !reason || reason.length > 200) {
      redirect(`${back}?error=invalid`);
    }
    const payload = new FormData();
    const product = first(item.products);
    for (const [key, value] of Object.entries({
      module: "Sales", process: "Customer Returns", document: "Credit Note", intent: "Submitted", returnTo: back, next: "Back to credit note",
      field_invoice: current.invoice_number, field_customer: first(current.customers)?.customer_name || "Walk-in customer",
      field_product: product?.product_name || "Invoice item", field_sku: product?.sku || "", field_return_quantity: String(quantity),
      field_unit_price: String(item.unit_price), field_reason: reason, field_credit_required: "Yes",
    })) payload.set(key, String(value ?? ""));
    await completeProcessAction(payload);
  }

  const field = "mt-2 block min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-sm";
  return <section className="rounded-lg border border-slate-200 bg-white p-5">
    <Link href="/sales#credit-note" className="text-sm font-semibold text-blue-700">Back to Sales</Link>
    <h1 className="mt-3 text-xl font-semibold">Create Credit Note</h1>
    <p className="mt-2 text-sm">{customer} · {invoice.invoice_number}</p>
    <p className="mt-2 text-sm text-slate-600">Document only. Invoice balances and stock are not updated.</p>
    {error ? <p role="alert" className="mt-3 text-sm text-red-700">Choose an invoice item, enter a quantity no greater than the quantity sold, and provide a reason.</p> : null}
    {invoice.sales_invoice_items.length ? <form action={generate} className="mt-4 grid gap-3 rounded-md bg-slate-50 p-4 sm:grid-cols-3">
      <label className="min-w-0 text-sm font-semibold">Invoice item<select name="item" required defaultValue={invoice.sales_invoice_items.length === 1 ? invoice.sales_invoice_items[0].id : ""} className={field}>
        <option value="">Select item</option>
        {invoice.sales_invoice_items.map((item) => <option key={item.id} value={item.id}>{first(item.products)?.product_name || "Invoice item"} · {item.invoice_quantity} sold · KES {item.unit_price}</option>)}
      </select></label>
      <label className="text-sm font-semibold">Returned quantity<input name="quantity" type="number" min="0.01" step="0.01" required className={field} /></label>
      <label className="text-sm font-semibold">Reason<input name="reason" maxLength={200} required className={field} /></label>
      <button type="submit" className="min-h-11 rounded-md bg-blue-700 px-4 text-sm font-semibold text-white sm:col-span-3 sm:justify-self-end">Generate Credit Note</button>
    </form> : <p className="mt-4 text-sm">No invoice items are available.</p>}
  </section>;
}
