// MuscleIQ stock: push a shared stock item's database figure to every live Shopify variant mapped to it.
// Why: Blackout (MIQ-FM20-BO) and Colour Fleck Plain Black (MIQ-FM20-CF-BLK) are the same mat (item BLACKPLAIN).
// Shopify counts each variant separately, so without this it would let both sell the full stock.
//
// Called by the trigger stock_items_shopify_sync (any current_stock change on an item listed in
// app_settings.shopify_sync_items: orders, stock takes, manual edits), or by hand:
//   POST .../functions/v1/shopify-stock-sync?key=<app_settings.stock_sync_token>  body {"item_code":"BLACKPLAIN"}
// The database is the master: the figure is read fresh from stock_items, never taken from the request.
//
// Which variants (variant_mapping):
//   shopify_sync = false  -> left alone, stays manual in Shopify.
//   sync_mode = 'set'     -> Shopify available = floor(stock / qty_deduct_per_sale), never below 0.
//   sync_mode = 'cap'     -> Shopify keeps its hand-set figure, but it is lowered to that figure when it is smaller.
//                            Never raised. Used for bundles (e.g. TRIBENCH bundles) whose other parts are managed by hand,
//                            so all listings together can't sell more of the item than the stock app has.
// Variants no longer on Shopify, or untracked, are skipped.
//
// Needs edge function secrets SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET (a Dev Dashboard app installed on the
// store with read_products, read_inventory, write_inventory). Until they are set, calls are logged as
// "not configured" and nothing is sent to Shopify. Every call writes a row to shopify_sync_log.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const API = "2026-10";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function setting(key: string): Promise<string | null> {
  const { data, error } = await sb.from("app_settings").select("value").eq("key", key).maybeSingle();
  if (error) throw error;
  return data?.value ?? null;
}
async function log(item_code: string, stock: number | null, result: string, detail: unknown = null) {
  await sb.from("shopify_sync_log").insert({ item_code, stock, result, detail });
}
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Client credentials grant: token valid 24h, cached while the function instance is warm.
let tok: { value: string; until: number } | null = null;
async function accessToken(shop: string, id: string, secret: string): Promise<string> {
  if (tok && Date.now() < tok.until) return tok.value;
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("token " + r.status + " " + JSON.stringify(j));
  tok = { value: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 300) * 1000 };
  return tok.value;
}
async function gql(shop: string, token: string, query: string, variables: unknown) {
  const r = await fetch(`https://${shop}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.errors) throw new Error("graphql " + r.status + " " + JSON.stringify(j.errors ?? j));
  return j.data;
}

type Row = { variant: string; sku: string; inventoryItemId: string; mode: string; current: number | null; quantity: number };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  let item_code = "";
  try {
    const expected = await setting("stock_sync_token");
    const key = new URL(req.url).searchParams.get("key") ?? "";
    if (!expected || !same(key, expected)) return json({ ok: false, error: "forbidden" }, 403);

    const body = await req.json().catch(() => ({}));
    item_code = String(body.item_code ?? "").trim();
    if (!item_code) return json({ ok: false, error: "no item_code" }, 400);

    const { data: item, error: e1 } = await sb.from("stock_items").select("current_stock").eq("item_code", item_code).maybeSingle();
    if (e1) throw e1;
    if (!item) { await log(item_code, null, "unknown item"); return json({ ok: false, error: "unknown item" }, 404); }
    const stock = Number(item.current_stock) || 0;

    const id = Deno.env.get("SHOPIFY_CLIENT_ID"), secret = Deno.env.get("SHOPIFY_CLIENT_SECRET");
    if (!id || !secret) { await log(item_code, stock, "not configured"); return json({ ok: true, skipped: "not configured" }); }
    const shop = await setting("shopify_shop"), location = await setting("shopify_location_id");
    if (!shop || !location) { await log(item_code, stock, "not configured", { shop, location }); return json({ ok: true, skipped: "no shop/location" }); }

    const { data: maps, error: e2 } = await sb.from("variant_mapping").select("shopify_variant_id, qty_deduct_per_sale, sync_mode").eq("item_code", item_code).eq("shopify_sync", true);
    if (e2) throw e2;
    const per = new Map<string, { q: number; mode: string }>();
    for (const m of maps ?? []) per.set(String(m.shopify_variant_id).trim(), { q: Math.max(1, Number(m.qty_deduct_per_sale) || 1), mode: m.sync_mode === "cap" ? "cap" : "set" });
    if (!per.size) { await log(item_code, stock, "no mapped variants"); return json({ ok: true, skipped: "no mapped variants" }); }

    const token = await accessToken(shop, id, secret);
    const ids = [...per.keys()].map((v) => "gid://shopify/ProductVariant/" + v);
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const d = await gql(shop, token,
        `query($ids:[ID!]!, $loc:ID!){ nodes(ids:$ids){ ... on ProductVariant { legacyResourceId sku inventoryItem { id tracked inventoryLevel(locationId:$loc){ quantities(names:["available"]){ name quantity } } } } } }`,
        { ids: ids.slice(i, i + 100), loc: location });
      for (const n of d.nodes ?? []) {
        if (!n || !n.inventoryItem || !n.inventoryItem.tracked) continue; // deleted or untracked variant
        const m = per.get(String(n.legacyResourceId)) ?? { q: 1, mode: "set" };
        const allowed = Math.max(0, Math.floor(stock / m.q));
        const q = n.inventoryItem.inventoryLevel?.quantities?.find((x: { name: string }) => x.name === "available");
        const current = q ? Number(q.quantity) : null;
        // cap: only lower a hand-set figure, never raise it
        const quantity = m.mode === "cap" ? (current === null ? allowed : Math.min(current, allowed)) : allowed;
        rows.push({ variant: String(n.legacyResourceId), sku: n.sku, inventoryItemId: n.inventoryItem.id, mode: m.mode, current, quantity });
      }
    }
    if (!rows.length) { await log(item_code, stock, "no live variants"); return json({ ok: true, skipped: "no live variants" }); }

    const changes = rows.filter((r) => r.current === null || r.quantity !== r.current);
    if (!changes.length) { await log(item_code, stock, "synced", { variants: rows, changed: 0 }); return json({ ok: true, item_code, stock, variants: rows, changed: 0 }); }

    const d = await gql(shop, token,
      `mutation($input: InventorySetQuantitiesInput!, $k: String!){ inventorySetQuantities(input:$input) @idempotent(key:$k) { inventoryAdjustmentGroup { changes { name delta } } userErrors { code field message } } }`,
      { k: crypto.randomUUID(), input: { name: "available", reason: "correction", referenceDocumentUri: "miq-stock://sync/" + item_code,
        quantities: changes.map((f) => ({ inventoryItemId: f.inventoryItemId, locationId: location, quantity: f.quantity, changeFromQuantity: null })) } });
    const errs = d.inventorySetQuantities?.userErrors ?? [];
    await log(item_code, stock, errs.length ? "shopify error" : "synced", { variants: rows, changed: changes.length, errors: errs });
    return json({ ok: errs.length === 0, item_code, stock, variants: rows, changed: changes.length, errors: errs });
  } catch (e) {
    console.error("sync failed", item_code, e);
    try { await log(item_code || "?", null, "error", { error: String(e) }); } catch { /* ignore */ }
    return json({ ok: false, error: "sync failed" }, 500);
  }
});
