import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const code = ts.transpileModule(readFileSync("src/app/(app)/actions.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function submit({ user, businessId, receipt, workflowError }) {
  const state = { rpcCalls: 0, workflowWrites: 0, location: "" };
  const client = {
    auth: { getUser: async () => ({ data: { user } }) },
    from(table) {
      assert.notEqual(table, "warehouses", "Payment must not require a dispatch warehouse");
      const q = { select: () => q, eq: () => q, order: () => q, limit: () => q,
        maybeSingle: async () => ({ data: { id: table === "branches" ? "branch-a" : "member-a" } }),
        insert: async (record) => {
          if (table === "workflow_records") {
            state.workflowWrites++;
            assert.equal(record.branch_id, "branch-a");
            assert.equal(record.source_record_id, "receipt-a");
            if (workflowError) return { error: { message: "workflow unavailable" } };
          }
          return { error: null };
        },
      };
      return q;
    },
    rpc: async () => { state.rpcCalls++; return { data: receipt, error: null }; },
  };
  const exports = {};
  const imports = {
    "next/navigation": { redirect: (location) => { state.location = location; } },
    "next/cache": { revalidatePath() {} },
    "@/lib/supabase/admin": { createSupabaseAdminClient: () => client },
    "@/lib/supabase/server": { createSupabaseServerClient: async () => client },
    "@/lib/tenant": { getActiveBusinessId: async () => businessId },
    "@/lib/map-with-concurrency": {},
  };
  vm.runInNewContext(code, { exports, require: (name) => imports[name], URLSearchParams, FormData, console: { warn() {} } });
  const form = new FormData();
  for (const [key, value] of Object.entries({ module: "Sales", process: "Customer Payments", document: "Sales Receipt", intent: "Submitted", field_invoice_id: "invoice-a", field_amount: "50" })) form.set(key, value);
  await exports.completeProcessAction(form);
  return { ...state, params: new URL(state.location, "https://example.test").searchParams };
}

const user = { id: "user-a", app_metadata: {} };
const expired = await submit({ user: null, businessId: "business-a" });
assert.match(expired.params.get("error"), /session has expired/);
assert.equal(expired.rpcCalls, 0);
const noWorkspace = await submit({ user });
assert.match(noWorkspace.params.get("error"), /No active business/);
assert.equal(noWorkspace.rpcCalls, 0);
const unverified = await submit({ user, businessId: "business-a", receipt: {} });
assert.match(unverified.params.get("error"), /could not be verified/);
assert.equal(unverified.workflowWrites, 0);
const posted = await submit({ user, businessId: "business-a", receipt: { paymentId: "receipt-a" }, workflowError: true });
assert.equal(posted.params.get("error"), null);
assert.equal(posted.params.get("paymentId"), "receipt-a");
assert.equal(posted.rpcCalls, 1);
assert.equal(posted.workflowWrites, 1);
console.log("ok - expired sessions and unverified payments fail clearly; posted payments survive supplemental workflow failures");
