-- Container orders: the order tracker (Multi functional, Spartan Pro, Spares, Attachments) moved into the stock app.
-- Each order is one JSON document in app_docs under the collection 'orders'. Only change: allow that collection.
-- Staff and the supplier passcode can both add and edit orders; only staff can delete them (checked in api/db.js).

CREATE OR REPLACE FUNCTION app_write(p_op text, p_col text, p_id text, p_data jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cur jsonb; doc jsonb;
BEGIN
  IF p_col NOT IN ('stock','out','incoming','extra','parts','log','orders') THEN
    RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Unknown collection.'); END IF;
  IF p_id IS NULL OR p_id !~ '^[A-Za-z0-9_.~:@+-]{1,200}$' THEN
    RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Bad document id.'); END IF;

  IF p_op = 'delete' THEN
    DELETE FROM app_docs WHERE collection = p_col AND id = p_id;
    RETURN jsonb_build_object('ok', true, 'ver', app_bump());
  END IF;

  IF p_op NOT IN ('set','update') THEN
    RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Unknown operation.'); END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Document must be an object.'); END IF;

  doc := p_data;
  IF p_op = 'update' THEN
    SELECT body INTO cur FROM app_docs WHERE collection = p_col AND id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Document does not exist.'); END IF;
    doc := app_merge(cur, p_data);
  END IF;
  IF octet_length(doc::text) > 262144 THEN
    RETURN jsonb_build_object('error', 'invalid_argument', 'message', 'Document too large.'); END IF;

  INSERT INTO app_docs (collection, id, body) VALUES (p_col, p_id, doc)
    ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now();
  RETURN jsonb_build_object('ok', true, 'ver', app_bump());
END $$;
