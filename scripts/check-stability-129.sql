-- Read-only feature and permission check. All five boolean columns should be true.
SELECT public.app_db_version() AS app_db_version,
 (public.app_db_version()->'features' ? 'safe_backup_v1') AS safe_backup,
 (public.app_db_version()->'features' ? 'explicit_player_revoke_v1') AS explicit_revocation,
 EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.rooms'::regclass AND tgname='rooms_record_player_key_revocation' AND tgenabled='O' AND tgtype=25) AS revocation_trigger_enabled,
 NOT(has_table_privilege('anon','public.player_key_revocations','SELECT') OR has_table_privilege('authenticated','public.player_key_revocations','SELECT')) AS revocation_table_private,
 public.player_key_revocation_status(NULL::uuid)->>'status'='unknown' AS unknown_not_revoked;
