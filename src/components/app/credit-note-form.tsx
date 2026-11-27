"use client";

import { useState } from "react";
import { FileText } from "lucide-react";
import { completeProcessAction } from "@/app/(app)/actions";

type Option = { id: string; label: string };
const input = "mt-2 min-h-11 w-full rounded-md border border-slate-300 bg-white px-3 text-sm";
const label = "min-w-0 text-sm font-semibold text-slate-700";

export function CreditNoteForm({ customers, invoices, products }: {
  customers: Option[];
  invoices: { id: string; customerId: string | null; number: string }[];
  products: Option[];
}) {
  const [query, setQuery] = useState("");
  const [customerId, setCustomerId] = useState("");
  const customer = customers.find((item) => item.id === customerId);
  const available = invoices.filter((invoice) => invoice.customerId === customerId);
  return <form action={completeProcessAction} className="mt-4 grid items-end gap-3 rounded-md bg-slate-50 p-4 sm:grid-cols-2 xl:grid-cols-4">
    {Object.entries({ module: "Sales", process: "Customer Returns", document: "Credit Note", intent: "Submitted", returnTo: "/sales#credit-note", next: "Back to Sales", field_customer: customer?.label ?? "", field_credit_required: "Yes" }).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
    <div className={label}>
      <label htmlFor="credit-note-customer">Customer</label>
      <input type="search" aria-label="Search credit note customer" placeholder="Search customer" value={query} onChange={(event) => setQuery(event.target.value)} className={input} />
      <select id="credit-note-customer" required value={customerId} onChange={(event) => { setCustomerId(event.target.value); setQuery(""); }} className={input}>
        <option value="">Select customer</option>
        {customers.filter((item) => item.id === customerId || item.label.toLowerCase().includes(query.trim().toLowerCase())).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </div>
    <label className={label}>Original invoice<select key={customerId} name="field_invoice" required disabled={!customerId} className={input}>
      <option value="">{!customerId ? "Select customer first" : available.length ? "Select invoice" : "No invoices found"}</option>
      {available.map((invoice) => <option key={invoice.id} value={invoice.number}>{invoice.number}</option>)}
    </select></label>
    <label className={label}>Product<select name="field_product" required className={input}><option value="">Select product</option>{products.map((item) => <option key={item.id}>{item.label}</option>)}</select></label>
    <label className={label}>Returned quantity<input name="field_return_quantity" type="number" min="0.01" step="0.01" required className={input} /></label>
    <label className={label}>Credit per unit (KES)<input name="field_unit_price" type="number" min="0.01" step="0.01" required className={input} /></label>
    <label className={`${label} xl:col-span-2`}>Reason<input name="field_reason" required maxLength={200} className={input} /></label>
    <button type="submit" disabled={!available.length} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-[var(--solva-blue-700)] px-4 text-sm font-semibold text-white disabled:opacity-50"><FileText className="h-4 w-4" aria-hidden="true" /> Generate Credit Note</button>
  </form>;
}
