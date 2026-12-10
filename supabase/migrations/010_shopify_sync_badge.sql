-- Shopify stock sync: per-variant switch, and a "synced" count for the app's badge.
-- Items listed in app_settings.shopify_sync_items have their count pushed to Shopify by the
-- shopify-stock-sync edge function (trigger stock_items_shopify_sync). Only variant_mapping rows
-- with shopify_sync = true are pushed; false leaves that variant manual in Shopify.

alter table public.variant_mapping add column if not exists shopify_sync boolean not null default true;
-- set = Shopify available is set to the stock app figure; cap = hand-set Shopify figure is only lowered to it, never raised.
alter table public.variant_mapping add column if not exists sync_mode text not null default 'set' check (sync_mode in ('set','cap'));

CREATE OR REPLACE FUNCTION public.app_read(p_known bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v bigint; docs jsonb; items jsonb; cols jsonb; sync_list text[];
BEGIN
  SELECT ver INTO v FROM app_version WHERE only_row;
  IF p_known IS NOT NULL AND p_known = v THEN RETURN jsonb_build_object('ver', v, 'same', true); END IF;
  SELECT COALESCE(string_to_array(replace(value, ' ', ''), ','), '{}') INTO sync_list FROM app_settings WHERE key = 'shopify_sync_items';
  sync_list := COALESCE(sync_list, '{}');
  SELECT COALESCE(jsonb_object_agg(collection, d), '{}'::jsonb) INTO docs
    FROM (SELECT collection, jsonb_object_agg(id, body) AS d FROM app_docs GROUP BY collection) t;
  SELECT COALESCE(jsonb_object_agg(s.item_code, jsonb_build_object(
           'name', s.item_name, 'stock', s.current_stock, 'threshold', s.stock_threshold,
           'alert', s.alert_on, 'updated', s.last_updated, 'type', s.item_type,
           'decision', s.needs_decision, 'decision_since', s.decision_since,
           'collection', s.collection_id, 'hidden', s.hidden,
           'mapped', (SELECT count(DISTINCT m.shopify_variant_id) FROM variant_mapping m WHERE trim(m.item_code) = s.item_code),
           'synced', CASE WHEN s.item_code = ANY (sync_list)
                          THEN (SELECT count(DISTINCT m.shopify_variant_id) FROM variant_mapping m WHERE trim(m.item_code) = s.item_code AND m.shopify_sync)
                          ELSE 0 END,
           'capped', CASE WHEN s.item_code = ANY (sync_list)
                          THEN (SELECT count(DISTINCT m.shopify_variant_id) FROM variant_mapping m WHERE trim(m.item_code) = s.item_code AND m.shopify_sync AND m.sync_mode = 'cap')
                          ELSE 0 END,
           'per_sale', (SELECT jsonb_build_object('min', min(q), 'max', max(q), 'most', mode() WITHIN GROUP (ORDER BY q))
                          FROM (SELECT DISTINCT shopify_variant_id, qty_deduct_per_sale AS q FROM variant_mapping m
                                 WHERE trim(m.item_code) = s.item_code) mm),
           'incoming', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'qty', i.qty, 'arrive', i.arrive, 'note', i.note)
                                                   ORDER BY i.arrive NULLS LAST, i.id), '[]'::jsonb)
                          FROM item_incoming i WHERE i.item_code = s.item_code AND i.status = 'due'))), '{}'::jsonb)
    INTO items FROM stock_items s;
  SELECT COALESCE(jsonb_object_agg(c.id::text, jsonb_build_object('name', c.name, 'sort', c.sort)), '{}'::jsonb)
    INTO cols FROM item_collections c WHERE NOT c.archived;
  RETURN jsonb_build_object('ver', v, 'data', docs || jsonb_build_object('items', items, 'collections', cols));
END $function$;
