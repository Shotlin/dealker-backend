# Backend deployment — 2026-11-26

Approved: deploy the current backend working tree, run migration 237, and toggle a demo vendor product off and on for persistence testing. Preserve the server's custom Compose and environment files.

Plan: save current server source and image IDs locally; sync tracked backend files and migration 237 without deleting remote files or overwriting server configuration, secrets or uploads; build api and worker using the existing custom Compose file; apply only 237 transactionally and record it in _migrations; recreate api and worker; check readiness and the demo vendor's saved setting.

Rollback: restore the saved source from /tmp/dealker-backend-rollback-20261126 and rebuild and recreate api and worker with the original custom Compose configuration; the previous image tags are no longer present. Migration 237 is additive; retain its columns and data during a code rollback. Reversing database changes requires a separate decision because dropping the columns would destroy any exchange settings saved since deployment. Do not restore or alter database data without approval.

Pre-deploy: live API readiness HTTP 200. npm run lint passed; npm test failed (missing environment variables and other test failures). Local HEAD 46bfbb27500eb5f55a7f9e276d260dca732d13de plus uncommitted exchange changes.

Result: migration 237 applied transactionally and recorded. API and worker rebuilt and recreated; both healthy. Readiness HTTP 200. Tracked deployed files match local checksums; server Compose checksum unchanged. Demo vendor Logitech M220 exchange: off and on persisted across GET reloads (PATCH/GET HTTP 200); original on restored. Local web proxy lacks WebSocket support; iOS not checked.

Current image IDs: API `sha256:eb84049e73f87eff3b843171ff500bfd10df985bdc23cdfdb667e5d17221360b`, worker `sha256:efd9210071264cdc6376199ad6e49b9da6fcce86277ab9f00ababec42335ca68`. The previous image tags are no longer listed; rollback requires rebuilding the locally saved source.

Rollback commands, if separately needed: `rsync -azc --exclude=/docker-compose.prod.yml --exclude=/deploy --exclude=/uploads --exclude=/private-uploads --exclude=/.env* -e "ssh -i $HOME/Downloads/dealkr.pem" /tmp/dealker-backend-rollback-20261126/ ubuntu@52.63.86.195:/opt/dealker/app/`, then on the server `cd /opt/dealker/app && sudo docker compose --env-file deploy/production/infra.env -f docker-compose.prod.yml build api worker && sudo docker compose --env-file deploy/production/infra.env -f docker-compose.prod.yml up -d --no-deps api worker`. The additive database migration remains in place.
