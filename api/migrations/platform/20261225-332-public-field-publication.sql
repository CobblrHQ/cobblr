ALTER TABLE orgs ADD COLUMN portal_published_fields jsonb;
ALTER TABLE calendar_feeds ADD COLUMN published_fields jsonb;

ALTER TABLE orgs ADD COLUMN publication_bootstrap jsonb;

WITH native AS (
  SELECT o.id AS org_id, e.id AS kind, e.fields, e.module_name
    FROM orgs o
    JOIN org_modules m ON m.org_id = o.id
    JOIN entity_kinds e ON e.module_name = m.module_name
  UNION ALL
  SELECT i.org_id, i.instance_name || ':item', e.fields, e.module_name
    FROM workspace_module_instances i
    JOIN entity_kinds e ON e.module_name = i.module_name AND e.is_primary = true
   WHERE i.is_default = false
), names AS (
  SELECT org_id, kind,
    COALESCE((SELECT jsonb_agg(label) FROM jsonb_array_elements(COALESCE(native.fields, '[]'::jsonb)) f CROSS JOIN LATERAL (VALUES (f->>'name'), ((f->>'name') || '_label')) labels(label)), '[]'::jsonb)
      || '["kind","id","name","title","subtitle","detailUrl","image_path","instance","created_at","updated_at","location_name"]'::jsonb
      || CASE WHEN module_name = 'inventory' THEN '["expires_on"]'::jsonb ELSE '[]'::jsonb END AS fields
  FROM native
), catalogs AS (
  SELECT org_id, jsonb_object_agg(kind, fields) AS kinds FROM names GROUP BY org_id
)
UPDATE orgs o SET publication_bootstrap = jsonb_build_object(
  'kinds', COALESCE((SELECT kinds FROM catalogs WHERE org_id = o.id), '{}'::jsonb)
    || '{"platform:loan-calendar":["due_back"],"core-maintenance:calendar":["scheduled_at","address"]}'::jsonb,
  'custom_ids', COALESCE((SELECT jsonb_agg(d.id::text) FROM module_field_defs d WHERE d.org_id = o.id), '[]'::jsonb)
);
