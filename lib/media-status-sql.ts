// i is a scoped media item. Creation grants govern work in progress. They
// do not delete earlier publications or revoke the member's own downloads.
export const mediaProgressSql = `CASE WHEN i.status='pending' OR (i.status='failed' AND i.media_failure IS NULL) THEN CASE
  WHEN NOT EXISTS (SELECT FROM profiles rules WHERE rules.id=i.profile_id
    AND (i.kind<>'pdf' OR rules.allow_workspace)
    AND (i.origin IS DISTINCT FROM 'web' OR rules.allow_web)
    AND ((i.origin IS DISTINCT FROM 'generated' AND i.edit_request->>'kind' IS DISTINCT FROM 'photo_pdf')
      OR rules.allow_images)) THEN 'blocked'
  WHEN i.status='failed' THEN NULL
  WHEN i.media_draft IS NOT NULL AND NOT i.media_reviewed THEN 'review'
  WHEN i.lease_until>now() OR i.media_generation_started THEN 'running'
  ELSE 'queued' END END`;

// The enclosing query owns the visible turn (alias t). A direct item has
// that turn's ID. Never substitute a different output or a same-title item.
export const directMediaStatusSql = `(SELECT jsonb_build_object('kind',i.kind,'status',i.status,
    'failure',i.media_failure,'progress',${mediaProgressSql})
  FROM family_items i WHERE i.profile_id=t.profile_id AND i.id=t.id
    AND i.kind IN ('image','pdf') AND i.status<>'deleting' AND NOT i.private_google)`;

export const directMediaReceiptSql = `t.tool_outcomes @> jsonb_build_array(jsonb_build_object('artifactId',t.id))`;
