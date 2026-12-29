-- A saved picture inserted by the app needs image access in addition to
-- project access. An ordinary member upload can have the same name and
-- contents. Preserve this distinction across retries and clarifications.
ALTER TABLE public.chat_files ADD COLUMN requires_images boolean NOT NULL DEFAULT false;

-- Recover existing inputs by explicit links. A filename alone cannot
-- distinguish a member's upload from an automatically attached illustration.
UPDATE public.chat_files f SET requires_images=true
  FROM public.turns t
  WHERE t.id=f.turn_id AND t.profile_id=f.profile_id AND NOT f.output AND f.position=0
    AND t.origin_turn_id IS NOT NULL AND t.asset_ref IS NOT NULL
    AND (EXISTS (SELECT FROM public.family_items i WHERE i.profile_id=t.profile_id
          AND i.kind='image' AND t.asset_ref='media:'||i.id)
      OR EXISTS (SELECT FROM public.chat_files s WHERE s.profile_id=t.profile_id
          AND s.name ~* '[.](png|jpe?g|webp)$' AND t.asset_ref='file:'||s.id));

UPDATE public.turns t SET checkpoint_images=true WHERE EXISTS (
    SELECT FROM public.chat_files f WHERE f.profile_id=t.profile_id AND f.turn_id=t.id AND f.requires_images);

UPDATE public.turns t SET status='cancelled' FROM public.profiles p
  WHERE p.id=t.profile_id AND NOT p.allow_images AND t.checkpoint_images
    AND t.status IN ('pending','running');
