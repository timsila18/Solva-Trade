"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export function WorkspaceNavLink({ href, children }: { href: string; children: ReactNode }) {
  const path = usePathname();
  const current = path === href;
  const inSection = current || path?.startsWith(`${href}/`);
  return <Link href={href} prefetch={false} aria-current={current ? "page" : undefined} onClick={(event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const menu = event.currentTarget.closest("details");
    if (menu) menu.open = false;
  }} className={`flex min-h-10 items-center justify-between gap-2 rounded-md px-3 py-2 text-sm font-medium ${inSection ? "bg-blue-700 text-white" : "text-blue-50 hover:bg-white/10"}`}>
    {children}
  </Link>;
}
