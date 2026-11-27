"use client";

import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";

type View = "pending" | "history" | "reports";
const ViewContext = createContext<View>("pending");
const reportAnchors = new Set(["sales-reports", "customer-sales-reports", "product-quantity-reports", "supplier-sales-reports", "vat-filing-report"]);
const tabAnchors = new Set(["pending-payment", "sales-history", "sales-reports"]);
function viewFromHash(): View | null {
  const hash = window.location.hash.slice(1);
  if (reportAnchors.has(hash)) return "reports";
  if (hash === "sales-history") return "history";
  if (hash === "pending-payment" || hash === "invoice-history" || hash === "credit-note") return "pending";
  return null;
}
function subscribe(callback: () => void) {
  window.addEventListener("hashchange", callback);
  return () => window.removeEventListener("hashchange", callback);
}

export function SalesTabs({ children, pendingCount, defaultView = "pending" }: { children: ReactNode; pendingCount: number; defaultView?: View }) {
  const active = useSyncExternalStore(subscribe, () => viewFromHash() ?? defaultView, () => defaultView);
  useEffect(() => {
    const scrollToTarget = () => {
      if (!viewFromHash()) return;
      requestAnimationFrame(() => {
        const anchor = window.location.hash.slice(1);
        if (tabAnchors.has(anchor)) window.scrollTo(0, 0);
        else document.getElementById(anchor)?.scrollIntoView();
      });
    };
    scrollToTarget();
    window.addEventListener("hashchange", scrollToTarget);
    return () => window.removeEventListener("hashchange", scrollToTarget);
  }, []);
  const links = [["pending", "pending-payment", `Pending payment (${pendingCount})`], ["history", "sales-history", "Sales History"], ["reports", "sales-reports", "Reports"]] as const;
  return <ViewContext.Provider value={active}>
    <nav aria-label="Sales views" className="sticky top-0 z-20 flex flex-wrap gap-x-5 border-b border-slate-200 bg-white px-3">
      {links.map(([view, anchor, label]) => <a key={view} href={`#${anchor}`} aria-current={active === view ? "location" : undefined} className={`flex min-h-11 items-center border-b-2 px-1 text-sm font-semibold ${active === view ? "border-blue-700 text-blue-700" : "border-transparent text-slate-600 hover:text-blue-700"}`}>{label}</a>)}
    </nav>
    {children}
  </ViewContext.Provider>;
}

export function SalesPanel({ view, children }: { view: View; children: ReactNode }) {
  const active = useContext(ViewContext);
  return <div hidden={active !== view} className="[&_section[id]]:scroll-mt-16">{children}</div>;
}
