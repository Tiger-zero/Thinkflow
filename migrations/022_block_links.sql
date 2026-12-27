-- Keep the page and fragment together. A block ID on a different page
-- must not match merely because a paragraph also links to the target page.
-- The existing linked_pages GIN index selects candidate source rows.
ALTER TABLE blocks ADD COLUMN linked_blocks text[] NOT NULL DEFAULT '{}';

-- Expand only pages which already have internal references. Read the same
-- committed live projection used by reindex, including uncheckpointed edits.
WITH sources AS MATERIALIZED (
    SELECT DISTINCT page_id FROM blocks WHERE cardinality(linked_pages)>0
), links AS (
    SELECT p.id AS source, lower(node #>> '{attrs,id}') AS block,
           lower(mark #>> '{attrs,href}') AS href
    FROM sources s JOIN pages p ON p.id=s.page_id
    JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
    LEFT JOIN live_documents d ON d.page_id=p.id
    CROSS JOIN LATERAL jsonb_path_query(coalesce(d.pending,v.doc),
        '$.** ? (@.type == "paragraph" || @.type == "heading" || @.type == "footnote")') node
    CROSS JOIN LATERAL jsonb_path_query(node,'$.content[*].marks[*] ? (@.type == "link")') mark
    WHERE (mark #>> '{attrs,href}') ~ '^/p/[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}#b-[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
), grouped AS (
    SELECT source,block,array_agg(DISTINCT href COLLATE "C" ORDER BY href COLLATE "C") AS destinations
    FROM links GROUP BY source,block
)
UPDATE blocks b SET linked_blocks=g.destinations
FROM grouped g WHERE b.page_id=g.source AND b.id::text=g.block;
