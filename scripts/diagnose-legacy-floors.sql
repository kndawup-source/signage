-- Read only. No credential columns. Legacy numeric groups are kept intact to preserve inherited playlists.
SELECT s.name AS hospital,g.name AS group_name,g.kind,g.floor_number,
 CASE WHEN btrim(g.name) ~ '^[1-9][0-9]?$' THEN btrim(g.name)::integer ELSE NULL END AS legacy_numeric_floor,
 count(r.id) AS tv_count,string_agg(r.name,', ' ORDER BY r.name,r.id) AS tv_names
FROM public.signage_groups g JOIN public.sites s ON s.id=g.site_id
LEFT JOIN public.rooms r ON r.site_id=g.site_id AND r.group_id=g.id
WHERE g.floor_number IS NULL OR g.floor_number=0
GROUP BY s.name,g.id,g.name,g.kind,g.floor_number ORDER BY s.name,g.name;
-- Same-name TVs are distinct when their room IDs differ; do not merge automatically.
SELECT s.name AS hospital,r.group_id,g.floor_number,r.name,count(*) AS tv_count
FROM public.rooms r JOIN public.sites s ON s.id=r.site_id LEFT JOIN public.signage_groups g ON g.id=r.group_id AND g.site_id=r.site_id
GROUP BY s.name,r.group_id,g.floor_number,r.name HAVING count(*)>1 ORDER BY s.name,r.name;
