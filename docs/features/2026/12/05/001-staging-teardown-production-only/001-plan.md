# Plan: Tear down staging (herobids + traderton) and run on production only

Status: draft for owner review (2026-12-05). Nothing in this plan has been executed. While planning, only repo files were read. No terraform, ssh, hcloud or restic command was run.

Repos: herobids = `/Users/chinomso.ikwuagwu/dev_ai/herobids`, traderton = `/Users/chinomso.ikwuagwu/dev_ai/traderton`. Traderton paths below are relative to the traderton repo and prefixed `traderton:`.

## 1. Goal and decisions (owner, not reopened)

Run only production for both repos. Keep staging re-creatable later. Save about 6 servers and a 50 GB volume.

| # | Decision |
|---|---|
| D1 | No data migration, no archive, no dumps. Staging data is deleted, including the traderton staging data volume. |
| D2 | Only thing kept: staging user emails (`users.email` in the herobids staging DB), one per line, in a text file **outside both repos** (home dir, mode 600, never committed). Traderton holds no emails. |
| D3 | The fewer than 20 staging test users get a production link and sign up with the email login flow on openaidom.com. |
| D4 | Production is empty (pre-launch) and is left as is. No rebuild: it gains nothing. |
| D5 | Fixing traderton production backups is a prerequisite, per the owner. Staging is not destroyed before it is verified. Why it matters: production is empty today, but it holds the test users' data from the moment they are invited and is then the only environment. |

## 2. Findings from reading the repos (read-only)

### Herobids staging
- `infra/hetzner/staging.tfvars`: server `herobids-staging`, `agent_node_count = 2`, `agent_caps_node_count = 2`, no `backups`, no `browser_node_count`. Postgres and Redis live on the control plane root disk. No separate volume.
- State: S3 key `herobids/staging/terraform.tfstate`, workspace `staging`, per-env data dir `.terraform-envs/staging` (AGENTS.md, lessons #21).
- `scripts/destroy.sh` already exists (`infra/hetzner/scripts/destroy.sh`): explicit `--env` required, workspace guard, temporary `zz_destroy_override.tf` lifts `prevent_destroy` on `hcloud_server.default` (the only resource with `prevent_destroy = true`, `main.tf` L233), `plan -destroy` preview, typed confirmation, keeps the empty workspace. Offline test: `infra/hetzner/scripts/tests/test-provision-destroy.sh`.
- Gap: it does not stop the control-plane autoscaler units (`nomad-autoscale`, `nomad-scale-in`, `nomad-placement-failure-watcher`, each with a `.timer`, see `converge-control-plane.sh` L286). They run terraform on the control plane against the same S3 state, so a scale-out mid-destroy can create nodes or hold the state lock.
- `provision-staging.sh` (plan by default, `--apply` to apply) exists and stays useful for re-creation.
- Production (`production.tfvars`) has `backups = true`, `browser_node_count = 1`, own SSH key `herobids_deploy_key_prod`, server `herobids-production`. No key in `.env.production` or `.env.ops.production` mentions staging. `TRADERTON_BOUNDARY_URL` there is `https://api.traderton.com`. The four `TRADERTON_BOUNDARY_*` values are identical in `.env.production` and `.env.staging` (shared HMAC creds, harmless once staging is gone, see risks).

### Traderton
- `traderton: infra/hetzner/main.tf`: one cx23 server, firewall, ssh key, `hcloud_volume.data` (50 GB, `prevent_destroy = true`), attachment. Resource addresses are literally `hcloud_server.staging`, `hcloud_volume.data` etc. for every env (documented in `docs/setup.md`). State key `traderton/<env>/terraform.tfstate`.
- There is **no destroy script**. `plan-apply.sh` does `workspace select || workspace new`, so it must not be reused for teardown.
- **Backups are hard-coded to staging**, and the problem is wider than the owner's list:
  - `backup.sh`: marker `/etc/traderton-staging/host-marker`, message "Not a staging host".
  - `backup-health.sh`: same marker.
  - `backup-job.sh`: `--env-file .env.staging` (three times) and `restic ... --tag traderton-staging` (backup and forget).
  - `backup-alert.sh`: default `ALERT_FROM=traderton-staging@localhost`, subject and body say "staging", log lines say "Staging backup".
  - `traderton-backup.service`, `traderton-backup-alert.service`, `traderton-backup-health.service`: `WorkingDirectory` / `ExecStart` under `/opt/traderton/staging`, descriptions say staging.
  - `traderton-backup.timer`, `traderton-backup-health.timer`: descriptions only.
  - **`traderton-data.service`**: `ExecStart=/opt/traderton/staging/mount-data.sh`. `docker-data.conf` makes `docker.service` `Requires=traderton-data.service`. `deploy-on-host.sh` runs `systemctl enable --now traderton-data.service` under `set -e`. On a host where `/opt/traderton/staging` does not exist this should fail, and the deploy should abort. Production is healthy, so either something on the prod host works around it (symlink, stray `/opt/traderton/staging` directory, manual edit) or my reading is wrong. Phase 0 step 0.1 must settle this before any change.
  - `deploy-on-host.sh` installs all of these unchanged on every env.
- Other backup gaps that make "backups work on prod" unproven:
  - No `.env.backup` exists in `traderton: infra/hetzner/` locally. `scripts/deploy.sh` uploads it only `if [[ -f ... ]]`, and `deploy-on-host.sh` does not check for it. Production may have none.
  - It is a single file name for both envs. Uploading the staging file to prod would point prod at the staging restic repo.
  - Nothing in the repo runs `restic init`. The repo must have been initialised by hand, or the first `restic backup` fails.
  - `check-backup-success.sh` alerts only when the marker is older than 36 h. Alerts need `ALERT_TO` and a working sendmail on the host.
  - No restore procedure is documented. A backup that was never restored is unproven.
- Tests that pin the staging strings and must change: `traderton: infra/hetzner/tests/test_backup_alerts.py` (hostname, marker path, subject text, unit path), `tests/offline-guards.sh` (checks Caddyfile.staging, `deploy-on-host.sh --confirm-staging`), `tests/terraform-env-isolation.sh` (stub has no `destroy`).
- Related bug reports to cross-check before editing: `traderton: docs/bug-reports/2026/09/25/004-*` and `005-*` (backup health, future marker), `2026/10/08/001-*` (per-env TF_DATA_DIR).

### Other staging touchpoints (code and docs, grep results)
- `scripts/shell/tests/run-extra-tests.sh`: tier 6 uses `--env "${HEROBIDS_ENV:-staging}"` for `autoscale-smoke-test.sh` and `autoscale-capacity-trigger-test.sh`. `CADDY_BASE_URL` defaults to `https://staging.openaidom.com`. `HEROBIDS_ENV` can arrive from an exported variable or a sourced env file.
- `autoscale-smoke-test.sh`, `autoscale-capacity-trigger-test.sh`, `autoscale-agent-trigger-test.sh`: default `--env staging`, and the latter two say "run only in staging". Production is accepted today.
- `caddy-routing-smoke-test.sh`: `BASE_URL` defaults to staging.
- `scripts/shell/ops/start-stopped-agents.sh` (default env staging) and `download-eval-reports.sh` (staging URL): low risk, they just fail against a dead host.
- `infra/hetzner/scripts/_ssh_opts.sh` defaults `HEROBIDS_ENV` to **production** when `--env` is omitted (README "Selecting an environment"). `reset.sh` and `reset-and-run.sh` wipe Postgres and Redis and are reachable against production (production-notes §4).
- Docs that describe staging as live: `infra/hetzner/README.md`, `docs/runbooks/smoke-test-staging.md`, `docs/runbooks/useful-commands.md` (hard-coded staging IPs), `.github/skills/*` (evaluate-agent, test-agent-trading, trading-boundary-ops), traderton `README.md` and `infra/hetzner/docs/setup.md`.
- `infra/hetzner/docs/runbooks/production-notes.md` §5 says traderton production does not exist. Verified live: `api.traderton.com` returns 200. Wrong, fix it.

## 3. Ordered phases

Every destructive step needs explicit owner approval when it is executed. Each lists what can go wrong and whether it can be undone. Gates are hard stops.

### [DONE] Phase 0. Fix, deploy and verify traderton production backups (prerequisite)
Status 2026-12-05: 0.1 DONE (finding below), 0.2/0.3/0.2b DONE and committed in traderton (3ee5de8, fc66408). **Owner decision 2026-12-05: backups use plain AWS S3 for both staging and production, no restic anywhere.** Implemented in traderton 4ec6d4c (S3 upload through a pinned `amazon/aws-cli` docker image, object-size verification before the success marker, retention by S3 lifecycle rule, `BACKUP_S3_URI` must be lowercase `s3://`, end in `/<env>`). Where this section below says "restic", read "S3 backup": `RESTIC_REPOSITORY` is now `BACKUP_S3_URI`, `restic snapshots` is `aws s3 ls`, and `traderton-<env>` snapshot tags are the `s3://bucket/.../<env>/` prefix. Commits are not pushed; the owner pushes and deploys traderton. 0.4 needs the owner to create the bucket, a backup-only IAM user, and `.env.backup.production` (see `infra/hetzner/docs/restore-backup.md`).

**0.1 Confirm the current state, read-only on the production host** (ssh with the production key, `~/.ssh/traderton_deploy_production_key`, via `_ssh_opts.sh` after `TRADERTON_ENV=production`; no changes):
- `ls -la /opt/traderton/ /etc/traderton-*/` (is there a staging path or symlink on the prod host?)
- `systemctl status traderton-data.service docker.service`, `systemctl cat traderton-backup.service`
- `systemctl list-timers | grep traderton`
- `journalctl -u traderton-backup.service -u traderton-backup-health.service -n 100 --no-pager`
- `ls -l /srv/traderton/backup-last-success`, `ls -l /opt/traderton/production/.env.backup` (existence, mode, owner only; do not print contents)
- `which restic sendmail`

Outcome: a one-paragraph finding appended to this plan and to the bug report in 0.2. Gate: do not edit code until it states whether backups and `traderton-data.service` are broken today and why.

**0.1 finding (read-only, 2026-12-05, production host `traderton-production`, 2.31.19.195): backups have never worked on production, and there is a latent reboot risk.**
- The installed units are the staging-hard-coded ones. `/opt/traderton/staging` does not exist on the host (the files live in `/opt/traderton/production`), so every unit fails with `status=203/EXEC`.
- `traderton-data.service` fails each time it is triggered (Dec 3, 4, 5). The volume is nevertheless mounted: `/dev/sdb` at `/srv/traderton`, ext4, with a `nofail` fstab entry, because `deploy-on-host.sh` also runs `./mount-data.sh` directly. Postgres bind-mounts `/srv/traderton/postgres`, 78 MB used. Today's data is on the volume.
- Latent risk: `docker-data.conf` makes `docker.service` `Requires=traderton-data.service`. Docker is running now only because it started before the unit was installed. After a reboot, Docker would very likely refuse to start and the whole production stack would stay down. Fix before anything else.
- Backups: `traderton-backup.timer` last ran Dec 5 03:15 and failed with "Dependency failed" (the data unit). `traderton-backup-health.timer` fails hourly with 203/EXEC. `/srv/traderton/backup-last-success` does not exist. `/opt/traderton/production/.env.backup` does not exist. No snapshot has ever been taken. `restic` is installed, `sendmail`/`mail` are not, so alert emails cannot be sent either (alerts fall back to syslog).
- Staging does not have this problem because its path really is `/opt/traderton/staging`.
- Consequence for the plan: G0 additionally needs production restic credentials (`.env.backup.production`) and a repository, which the owner must supply (see section 8), and a mail path or an accepted syslog-only alert.

**0.2 Code fix in traderton** (commits in section 6). Design, kept small:
- New `traderton: infra/hetzner/backup-env.sh` (sourced, not executed). `resolve_traderton_env` finds exactly one `/etc/traderton-*/host-marker`, derives `env` from it, requires `hostname -s == traderton-${env}` and `env` in `staging|production`, and exports `TRADERTON_ENV`. No marker or more than one: fail closed with a clear message.
- `backup.sh`, `backup-health.sh`, `backup-job.sh`, `backup-alert.sh` source it, then use `.env.${TRADERTON_ENV}`, restic tag `traderton-${TRADERTON_ENV}`, default `ALERT_FROM=traderton-${TRADERTON_ENV}@localhost`, and "Traderton ${TRADERTON_ENV} backup ${kind}" in subject, body and log lines. `backup-alert.sh` may run before the env file is sourced, so it must call `resolve_traderton_env` first and tolerate a missing `.env.backup` as it does now.
- Retention stays per tag: `restic forget --tag traderton-${TRADERTON_ENV} --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`.
- Units become templates with a `@ENV@` placeholder (paths and descriptions): `traderton-data.service`, `traderton-backup.service`, `traderton-backup-alert.service`, `traderton-backup-health.service`, and both timers. `deploy-on-host.sh` renders them with `sed "s/@ENV@/${env}/g"` into `/etc/systemd/system/` instead of `install -m 0644 file`, and does the same for `docker-data.conf` only if it needs the env (it does not). Keep `Requires=traderton-data.service` and `Before=docker.service` unchanged (offline-guards greps for them).
- `deploy-on-host.sh` also fails early when `.env.backup` is missing or not root-owned mode 600, with a clear message (a deploy that enables a timer that cannot work is worse than a failed deploy). Default: hard fail (see section 8).
- `scripts/deploy.sh`: add `backup-env.sh` to `RUNTIME_FILES`. Prefer `.env.backup.<env>` locally and upload it as `.env.backup` on the host. Fall back to `.env.backup` with a warning. Reason: the single local file can silently send prod backups to the staging repo. New env file variant means AGENTS.md rules apply: add a committed `.example` twin and a `!.env.backup.*.example` un-ignore in `.gitignore` (check the current patterns first).
- Document `restic init` once per repository and one restic repo prefix per env (for example `.../traderton/staging`, `.../traderton/production`), so pruning staging later is a prefix delete, not a shared-repo operation.
- Add `traderton: infra/hetzner/docs/restore-backup.md` (or a section in `setup.md`): list snapshots by tag, restore latest to a temp dir, `pg_restore` into a scratch container, verify row counts, delete scratch.

**0.3 Tests (offline, no cloud):**
- `tests/test_backup_alerts.py`: run each case for both `staging` and `production` (marker path, hostname, subject, unit path, tag), plus new cases: no marker, two markers, hostname mismatch all fail closed; `backup-job.sh` uses the env-specific env file and tag (check via a stubbed `restic` and `docker`).
- `tests/offline-guards.sh`: replace staging-only greps for the backup units with placeholder checks; add a guard that fails if `traderton-staging`, `/opt/traderton/staging`, `.env.staging` or "Not a staging host" appear in the backup scripts or unit templates; add `backup-env.sh` to the `bash -n` list; keep the `Requires=traderton-data.service` / `Before=docker.service` greps; add a render check (`sed` the templates for both envs, assert no `@ENV@` is left and the paths match).
- Run the commands in section 7.

**0.4 Deploy to production and verify** (owner approval; production change, restarts the boundary container only if the release SHA changes; production is empty, so no data is at risk and it can be done at any time):
- Push, wait for CI, `bash scripts/deploy.sh --env production` from `traderton: infra/hetzner` (uses `terraform_output` read-only).
- On the prod host (read-only except the one backup run and its scratch files):
  - `systemctl list-timers | grep traderton` shows `traderton-backup.timer` and `traderton-backup-health.timer`, units point at `/opt/traderton/production`.
  - `systemctl start traderton-backup.service`, then `journalctl -u traderton-backup.service` clean, `ls -l /srv/traderton/backup-last-success` has a fresh mtime.
  - `restic snapshots --tag traderton-production` (source `.env.backup` into the shell, do not echo it) lists a new snapshot. No snapshot with the production tag was there before.
  - Test restore: `restic restore latest --tag traderton-production --target /srv/traderton/restore-test`, start a scratch Postgres container matching the compose Postgres major version, `pg_restore` the dump, count rows in a table or two, then remove the container and `/srv/traderton/restore-test`.
  - `systemctl start traderton-backup-health.service` exits 0. Optionally trigger `backup-alert.sh failed` once to prove mail delivery (this sends one real email to `ALERT_TO`; say so before doing it).
- Gate G0: all four checks pass. If any fails, fix before Phase 3. Rollback for the deploy: redeploy the previous SHA with `--release-sha`.

### [DONE] Phase 1. Export staging user emails (non-destructive) — DONE 2026-12-05

Done: 14 emails exported to `~/herobids-staging-user-emails-2026-12-05.txt` (mode 600, outside both repos). Verified: line count equals `select count(*) from users` (14), every line contains `@`, no blank lines, no duplicates. Optional step 5 (admin/seed account check) was not done. G1 is met except the owner's off-machine backup of the file. The steps below are kept as the record of what was run.

Run from the herobids repo. Staging must still be up.
1. Resolve the staging control plane IP without touching Terraform: `dig +short staging.openaidom.com` (or the Hetzner console). Avoid `terraform output` here, it is not needed.
2. Set the env **before** sourcing the helper (see warning in `docs/runbooks/useful-commands.md`):
   ```sh
   export HEROBIDS_ENV=staging
   source infra/hetzner/scripts/_ssh_opts.sh   # resolves herobids_deploy_key from staging.tfvars
   ```
3. Read-only query (same pattern as `production-notes.md` §6), output to a file outside the repos:
   ```sh
   umask 077
   OUT="$HOME/herobids-staging-user-emails-2026-12-05.txt"
   ssh ${SSH_OPTS} root@<staging-ip> \
     'cd /opt/herobids && docker compose $(compose_files) exec -T postgres psql -U herobids -d herobids -Atc "select email from users order by created_at"' > "$OUT"
   ```
   (`compose_files` expands to `-f docker-compose.yaml -f /opt/herobids/docker-compose.staging.yaml`. Write that out literally in the ssh command, the function does not exist on the server.) `users.email` is `NOT NULL UNIQUE` (`packages/db/src/schema/users.ts`), so no null filter is needed.
4. Verify: `wc -l "$OUT"` equals `select count(*) from users` run the same way; every line contains `@`; no blank lines; `sort | uniq -d` is empty; `ls -l "$OUT"` shows mode 600 and a path outside both repos; `git -C <repo> status` in both repos shows nothing new.
5. Optional, stdout only (do not write to file): `select email, is_admin, created_at from users where is_admin` to spot seed or admin accounts. Remove operator and seed accounts from the file by hand if the owner wants. Ask before dropping any line.
- Gate G1: file exists, count matches. Back it up on the owner's own device. It is the only thing surviving the teardown.
- Risk: the file is PII. Mitigation: outside the repos, mode 600, delete after the invites are sent.

### [DONE] Phase 2. Freeze staging
Owner approval (mutates staging only; reversible with `systemctl enable --now`, and moot once destroyed).
1. Confirm nobody is mid-deploy: check `ps` for `deploy.sh`/`push.sh` locally, and on the control plane `pgrep -af 'terraform|scale-out|scale-in|capacity'` and `systemctl list-timers | grep nomad`.
2. Stop the autoscaler so nodes cannot be re-provisioned mid-destroy:
   ```sh
   ssh ${SSH_OPTS} root@<staging-ip> 'systemctl disable --now nomad-autoscale.timer nomad-scale-in.timer nomad-placement-failure-watcher.timer && systemctl stop nomad-autoscale.service nomad-scale-in.service nomad-placement-failure-watcher.service; systemctl list-timers | grep nomad || echo "no nomad timers"; pgrep -af terraform || echo "no terraform running"'
   ```
3. Gate G2: no nomad timers, no terraform process. If a run was in flight, wait for it to finish. Never use `-lock=false` or `force-unlock` without owner approval.

### [DONE] Phase 3. Destroy herobids staging
Destroy herobids first. It depends on traderton staging, not the other way round.
1. Pre-check environment: `env | grep -E '^(HEROBIDS_ENV|TF_)'` (an inherited `TF_WORKSPACE` is already unset by the script, but look). Note `.terraform-envs/staging` is the only data dir that will be used.
2. Pre-check the target list read-only in the Hetzner console or `hcloud server list -l environment=staging`: expect `herobids-staging` plus 2 agents and 2 agent-caps nodes. Nothing named `herobids-production*` may be in the set.
3. Run (no `--yes`, so the typed confirmation applies):
   ```sh
   cd infra/hetzner
   scripts/destroy.sh --env staging --var-file staging.tfvars --backend-env-file .env.backend
   ```
   Read the `plan -destroy` preview before typing `staging`. Gate: every resource in the preview is a staging resource (`herobids-staging*`, subnet/network of the staging workspace); none contain `production`. Abort (answer anything but `staging`) otherwise.
4. Verify afterwards:
   - Hetzner console or `hcloud server list`: no servers, networks, firewalls or ssh keys labelled `environment=staging` or named `herobids-staging*`. Production still has its control plane, agent, agent-caps and browser nodes.
   - `curl -s -o /dev/null -w '%{http_code}\n' https://openaidom.com/health` is 200.
   - Production state untouched: `terraform_output -raw server_ipv4` (read-only helper) still returns the production IP. Do not run any other terraform command against production.
   - `git status` in herobids shows no stray `zz_destroy_override.tf` (the script removes it on exit).
- Cannot be undone: servers and their disks are deleted. Staging data is gone by design (D1). Re-creation is Phase 6.
- Failure modes: a stale state lock (wait, or ask for approval before force-unlock); partial destroy (rerun the same command, it is idempotent for what remains); a Hetzner network still attached (rerun).

### [DONE] Phase 4. Add traderton `destroy.sh`, then destroy traderton staging
Status 2026-12-05: 4.1 and 4.1b DONE and committed in traderton (95ca599, fa707ff; not pushed). 4.2 (the real destroy) PENDING, blocked on G0 and Phase 3, needs owner approval.
**4.1 Code** (new `traderton: infra/hetzner/scripts/destroy.sh`, mirrors herobids):
- `--env staging|production` is **required**, no default. Do not source `_ssh_opts.sh` (it defaults `TRADERTON_ENV` to staging). Validate against `^(staging|production)$`. `--help` always works.
- Flags: `--var-file`, `--backend-env-file` (default `.env.terraform`), `--yes`, `--i-understand-this-is-production` (required for `--env production`).
- Source the backend file, then `unset TF_WORKSPACE TF_CLI_ARGS TF_CLI_ARGS_init TF_CLI_ARGS_workspace TF_CLI_ARGS_plan TF_CLI_ARGS_destroy`, `export TF_DATA_DIR=".terraform-envs/<env>"`, `rm -f "$TF_DATA_DIR/environment"`.
- `init -reconfigure` with key `traderton/<env>/terraform.tfstate` first, then `workspace select <env>` only (never `workspace new`; missing workspace exits "nothing to destroy"), then `workspace show` must equal `<env>`.
- Extra guard: the var file defaults to `<env>.tfvars`, must exist, and must contain `environment = "<env>"`. This stops `--env production --var-file staging.tfvars` (the resource addresses are `*.staging` in every env, so the address cannot protect you).
- Temporary `zz_destroy_override.tf` sets `prevent_destroy = false` on `hcloud_volume.data`, removed by a `trap` on EXIT/INT/TERM. Re-init after writing it, as herobids does.
- `plan -destroy` preview, expected 5 resources: ssh key, firewall, server, volume `traderton-<env>-data`, volume attachment. Print a bold warning that the data volume (Postgres and Redis) is deleted permanently.
- Confirmation: type the env name, then type the volume name `traderton-<env>-data` (data loss deserves the second prompt). `--yes` skips both and is allowed for staging only.
- Keep the empty workspace and S3 state key (re-create works with `plan-apply.sh --env staging`).
- Check `traderton: infra/hetzner/.gitignore` and add `zz_destroy_override.tf` if herobids ignores it.
- Tests: extend `tests/terraform-env-isolation.sh` (its stub needs `destroy`, and `plan -destroy` handling, and should record whether the override file exists at destroy time) with cases: no `--env` fails with no terraform calls; `--env production` without ack refuses; `--env staging --yes` runs only in `.terraform-envs/staging`, init is the first call and uses the staging key, no `workspace new`, destroy runs once with the override present, override gone after; missing workspace exits non-zero and never calls destroy; var-file with the wrong `environment` is refused; inherited `TF_WORKSPACE` never reaches terraform. Extend `tests/offline-guards.sh`: add `scripts/destroy.sh` to the `bash -n` list and grep for `workspace select`, absence of `workspace new`, `prevent_destroy = false`, `--i-understand-this-is-production`.
- Docs: `traderton: infra/hetzner/README.md` table row and `docs/setup.md` "Teardown" section.
- Gate G4: tests green, owner reviewed the script.

**4.2 Run** (owner approval, after G0 and Phase 3):
```sh
cd /Users/chinomso.ikwuagwu/dev_ai/traderton/infra/hetzner
bash scripts/destroy.sh --env staging --var-file staging.tfvars --backend-env-file .env.terraform
```
- Preview must show exactly the 5 staging resources, volume `traderton-staging-data`. Production state key `traderton/production/terraform.tfstate` is never initialised in this run.
- Verify: `https://api.staging.traderton.com/health` no longer answers; Hetzner shows no `traderton-staging*` server, volume, firewall or ssh key; `https://api.traderton.com/health` is 200; the production host still has its volume attached.
- Cannot be undone: the data volume and its contents are deleted (D1). The server's root disk goes too.

### [SKIPPED BY OWNER, STILL OPEN] Phase 5. External cleanup (outside Terraform)
Hand-off items if there is no local access. Do these after Phases 3 and 4 so staging is not mid-use.

| Item | Where | Notes |
|---|---|---|
| Route 53 A (and AAAA) records for `staging.openaidom.com`, `staging.traderton.com`, `api.staging.traderton.com` | AWS Route 53 console (`traderton.com` is on Route 53; check the `openaidom.com` zone with `dig NS openaidom.com +short`) | Dangling records pointing at freed Hetzner IPs are a takeover risk. Do this immediately, not later. Reversible (records are recreated in Phase 6). |
| Staging Telegram bot webhook | Telegram API `deleteWebhook` with the staging bot token (`OpenAIdomStagingBot`, `TELEGRAM_BOT_TOKEN` in `.env.staging`) | Optional: revoke the bot token in BotFather if the bot will not be reused. Keep the bot if staging will return, it just needs `setWebhook` again. |
| Stripe test-mode and Creem test webhook endpoints that point at `staging.openaidom.com` | Stripe and Creem dashboards | Remove or disable. They would otherwise retry against a dead host. |
| OAuth redirect URIs for staging | Google console for `GOOGLE_CLIENT_ID` (same client in both envs, per owner) | Cosmetic. Remove only the staging URIs. Do not touch production URIs. |
| S3 backups under `s3://<bucket>/.../staging/` | Backup bucket | Owner said no archive. List the staging prefix with `aws s3 ls`, confirm the `.../production/` prefix has a verified backup (G0), then delete only the staging prefix (versioned bucket: also delete versions or let the lifecycle rule expire them). Run only after G0. Destructive, cannot be undone. |
| Hetzner Primary IP quota | Console | Freed automatically (2 per server). Nothing to do, just note it. |
| Any staging-only objects not in Terraform | SES verified identities, S3/object-storage buckets for uploads | Unknown, see section 8. List before closing the work. |

### [DONE] Phase 6. Keep staging re-creatable
Do **not** delete: `infra/hetzner/staging.tfvars`, `.env.staging`, `.env.eval.staging`, `.env.ops.staging` (herobids); `infra/hetzner/staging.tfvars`, `.env.staging` (traderton); the S3 keys `herobids/staging/terraform.tfstate` and `traderton/staging/terraform.tfstate`; the empty Terraform workspaces (`destroy.sh` already preserves them). All are gitignored local config or empty state with no data.

Housekeeping after teardown (local, gitignored files, safe): blank the dead `NOMAD_TOKEN=` in herobids `.env.staging` and `NOMAD_ACL_TOKEN=` in `.env.backend` only if `.env.backend` is staging-only (`reprovision-runbook.md` step 2; tokens are per env, check which file holds which before editing).

Add `infra/hetzner/docs/runbooks/recreate-staging.md` (herobids) with this recipe. Staging starts empty: no users, agents, connections, history.
1. Traderton first (herobids staging depends on it): `plan-apply.sh --env staging` (workspace exists), create `.env.backup.staging`, DNS A records for `api.staging.traderton.com` and `staging.traderton.com` to the new IP, `scripts/deploy.sh --env staging`, then `curl https://api.staging.traderton.com/health/ready`.
2. Herobids: `infra/hetzner/scripts/provision-staging.sh` (plan) then `--apply`, or `scripts/provision.sh --env staging --var-file staging.tfvars --backend-env-file .env.backend`; clear `NOMAD_TOKEN`; `scripts/setup-nomad.sh --env staging`; `deploy.sh --env staging --env-file .env.staging`; DNS A record for `staging.openaidom.com`; `scripts/smoke-test.sh --env staging`.
3. Re-register webhooks (Telegram `setWebhook`, Stripe test, Creem test) and OAuth redirect URIs. Follow `reprovision-runbook.md` for the ordered steps.

### [DONE] Phase 7. Guardrails, code and docs after teardown
Status 2026-12-05: 7a (guardrail code, tests, `recreate-staging.md`) DONE and committed in herobids (c0bf0056). 7b (docs that say staging is not provisioned, traderton docs, optional explicit `--env` for reset scripts) PENDING until the teardown has actually happened.
Herobids code commits (they can land before Phase 3, nothing depends on teardown):
- New helper `scripts/shell/tests/_require-staging.sh` with `require_staging_target`:
  - Fail closed (exit 2) when `HEROBIDS_ENV=production`, whether passed by `--env`, exported in the shell, or sourced from an env file such as `.env.ops.production`. No override flag.
  - Fail closed when `API_BASE_URL` or `BASE_URL` / `CADDY_BASE_URL` host is `openaidom.com` or `www.openaidom.com` (production hosts), so tiers that create users and agents cannot be pointed at prod by accident.
  - Fail clearly (exit 3, distinct code) when the staging stack does not exist: `dig +short staging.openaidom.com` empty, or `GET https://staging.openaidom.com/health` not 200. Message: "Staging is not provisioned (torn down 2026-12). See infra/hetzner/docs/runbooks/recreate-staging.md."
- Source it from `autoscale-smoke-test.sh`, `autoscale-capacity-trigger-test.sh`, `autoscale-agent-trigger-test.sh` (right after `parse_env_flag`), `caddy-routing-smoke-test.sh`, and call it in `run-extra-tests.sh` before tier 6 (and for the production-host check before tiers 3 to 5). Update header comments ("default staging" and "Run only in staging").
- Scope decision for the owner: `autoscale-smoke-test.sh` without `--destructive` is read-only and could be allowed on production. The owner asked for refusal, so refuse all three. `infra/hetzner/scripts/smoke-test.sh --env production` already covers read-only production checks.
- Tests: new `infra/hetzner/scripts/tests/test-require-staging.sh` (production via flag, via exported env, via sourced env file, via `BASE_URL`: all refuse; staging missing: exit 3 with the message; staging present (stubbed `dig` and `curl`): passes). `run-all.sh` picks up `test-*.sh` by glob, so no registration is needed.
- Billing smoke tests (`billing-webhook-smoke-test.sh`, `billing-creem-cancel-upgrade-smoke-test.sh`) need test-mode Stripe/Creem keys, which exist only in staging. They cannot run against production (`NODE_ENV=production` refuses mock billing). The first runs against the local stack with the mock provider, the second is manual. Document this in both scripts' headers, in `run-extra-tests.sh` "Known skips", and in the recreate-staging runbook.
- Optional, flagged as a **scope decision** (separate commit, only with owner approval): require an explicit `--env` (or exported `HEROBIDS_ENV`) for the destructive `reset.sh` and `reset-and-run.sh`. Today omitting `--env` means production, and with staging gone a forgotten flag is the likeliest way to wipe production data. `destroy.sh` already has this guard inline (L45 to L60). With three users, extract `require_explicit_env` into `_ssh_opts.sh` and use it in all three. Keep the default-to-production behaviour for non-destructive scripts (`push.sh`, `logs.sh`, `deploy.sh`) because they are what you want against the only live env. Test in `test-provision-destroy.sh` style.
- Optional: `start-stopped-agents.sh` and `download-eval-reports.sh` default to staging. Change the default to "required" so they do not silently target a dead host. Low priority.

Docs (herobids):
- `infra/hetzner/README.md`: environment and workspace tables mark staging "not provisioned since 2026-12-05, re-create with recreate-staging.md"; keep the "Selecting an environment" text, and note which scripts require an explicit `--env`.
- `docs/runbooks/smoke-test-staging.md`: banner at top: staging is not currently provisioned.
- `docs/runbooks/useful-commands.md`: staging IPs and staging examples marked stale.
- `infra/hetzner/docs/runbooks/production-notes.md` §5: replace "Traderton has no production deployment" with the current state (`api.traderton.com` and `traderton.com` live, `traderton: infra/hetzner/production.tfvars`); keep the verification advice. Add a short "no pre-prod environment" section (below).
- `infra/hetzner/docs/auto-scaling/lessons-learnt.md`: add #23 on this teardown (autoscaler must be stopped first, traderton backups were staging-only, `traderton-data.service` path).
- `.github/skills/*` that name staging as the target: add the note, or re-point to production where read-only.
- Herobids and traderton `CHANGELOG.md` per repo habit if applicable.

Docs (traderton): `README.md` and `infra/hetzner/README.md` env tables, `docs/setup.md` (mark staging not provisioned, teardown section, per-env backup file, restore), bug report `docs/bug-reports/2026/12/05/001-backup-units-hard-coded-to-staging.md` (use the repo's bug-report format; include the Phase 0.1 finding).

**No pre-prod rehearsal environment after this.** Replace it with:
- Local docker compose stack plus `scripts/shell/tests/run-all-tests.sh --e2e` and `run-extra-tests.sh` tiers 1 to 5 before every deploy.
- Deploy during low usage, one service at a time (`push.sh`), and run `infra/hetzner/scripts/smoke-test.sh --env production` right after.
- Keep the agents' risk defaults and `liveRollout` disabled (paper trading). Do not widen either until a rehearsal environment exists again.
- Anything that needs new infrastructure (Terraform, cloud-init, autoscaler) should be rehearsed by re-creating staging first (cost is a few euros per day while it is up).

### [OWNER] Phase 8. Communicate with the test users
Owner sends these, not the agent.
1. New link: the email list from Phase 1 gets the production URL, and one line that they enter their email on openaidom.com and receive a login link (D3).
2. Warn that production has **live** Stripe and Creem billing keys. They must not purchase. Confirm new accounts land on the free plan before inviting (`users.plan_id` defaults to `free`). Mention that billing in prod is real.
3. `liveRollout` is disabled by default, so trading is paper. Say it, so nobody expects live trading.
4. Telegram users must `/start` the production bot again.
5. Everything from staging is gone (agents, connections, history). They start empty.
6. Before sending, verify: the production SES sender is out of the sandbox (a test email to an address that is not verified arrives), and the Google OAuth client allows the production redirect URI (same `GOOGLE_CLIENT_ID` in both envs, so the staging URIs removed in Phase 5 must not have included the production ones).
7. After the invites, delete the emails file.

### [PARTIAL] Phase 9. Final verification checklist
- [ ] `https://openaidom.com/health` is 200 and `https://api.traderton.com/health/ready` is 200; `https://traderton.com` loads.
- [ ] Hetzner: nothing labelled `environment=staging` and nothing named `herobids-staging*` or `traderton-staging*` among servers, volumes, firewalls, networks, ssh keys. Production resources all present (read-only console or `hcloud ... list`).
- [ ] `dig +short staging.openaidom.com staging.traderton.com api.staging.traderton.com` returns nothing.
- [ ] Production Terraform shows no change caused by this work. Prefer the read-only `terraform_output` helper (per-env data dir). A `terraform plan` against production is allowed only with owner approval: it reads the S3 state and takes the lock but writes no state. Never run `apply`, `workspace new`, or anything against a made-up workspace (AGENTS.md).
- [ ] Traderton production backups: timers listed, last-success marker fresh, `traderton-production` snapshot exists, test restore succeeded (G0).
- [ ] Emails file present, line count matches, mode 600, outside both repos, not in `git status` of either repo.
- [ ] Staging config files and the S3 state keys still exist (Phase 6 list).
- [ ] No lingering `zz_destroy_override.tf` in either repo.
- [ ] Cost saving recorded in the PR or commit notes: 5 herobids servers plus 1 traderton server plus the 50 GB volume, from the Hetzner console price list (not estimated here).

## 4. Risk table

| Risk | Impact | Mitigation |
|---|---|---|
| Wrong-env destroy (staging command hits production) | Production data lost | `--env` required (no default) in both scripts; workspace-match guard; var file must declare the same `environment`; typed env name; production needs an ack flag; per-env `TF_DATA_DIR`; pre/post checks with the Hetzner listing. |
| Autoscaler fights the destroy | Nodes re-created mid-destroy, orphans, state lock held | Phase 2 stops and disables the three timers and confirms no terraform process before Phase 3. |
| `prevent_destroy` handling | Destroy fails, or someone edits `main.tf` and forgets to restore it | Temporary override file only, removed by `trap`; `main.tf` never edited; check for leftover override files (Phase 9). |
| Shared `.env.backend` and S3 backend | A terraform command writes state for the wrong key | Only `destroy.sh` and the read-only `terraform_output`; no `output`/`init` against invented workspaces; no `-lock=false`. |
| Traderton `.env.backup` shared between envs | Prod backs up into the staging restic repo, or pruning staging deletes prod snapshots | Per-env `.env.backup.<env>`; per-env repo prefix; per-tag retention; staging prune only after G0 and after listing prod snapshots. |
| Backups appear healthy but are not | Real data loss later | G0 requires a fresh snapshot and a test restore, not just a green timer. |
| Prod depends on something staging-only | Prod breaks after teardown | Grep found no staging key in `.env.production` / `.env.ops.production`. Before Phase 3 also check on the prod host (`/opt/herobids/.env`, `docker-compose.prod.yaml`, `config/production.yaml`, Caddy) for any `staging` host, and that prod's Nomad, S3 state and deploy keys are its own. |
| HMAC creds shared between envs (`TRADERTON_BOUNDARY_*` equal in both herobids env files) and VAPID secrets | None once staging is gone, since the other side no longer exists. If staging returns, a leaked staging secret would also unlock prod. | Generate fresh staging secrets in the recreate recipe. Optionally rotate prod secrets before launch. |
| Dangling DNS | Subdomain takeover when Hetzner reuses the IP | Phase 5 deletes the three records immediately after destroy. |
| Test users buy something on prod | Real charges | Phase 8 warning plus free-plan check. |
| Emails file leaks | PII exposure | Outside repos, mode 600, delete after use. |
| Test guards missing, someone runs destructive autoscale tests on prod | Prod nodes churned | Phase 7 fail-closed helper with tests. |
| No rehearsal environment | Prod outages from untested changes | Section 3, Phase 7 replacement practices. |
| Deploy of the backup fix itself | Boundary restart | Production is empty; redeploy the previous SHA to roll back. |

## 5. Files to change

Traderton (`/Users/chinomso.ikwuagwu/dev_ai/traderton`):
- New: `infra/hetzner/backup-env.sh`, `infra/hetzner/scripts/destroy.sh`, `infra/hetzner/docs/restore-backup.md` (or a `setup.md` section), `docs/bug-reports/2026/12/05/001-backup-units-hard-coded-to-staging.md`, `.env.backup.<env>` example twin (name per the AGENTS.md convention).
- Modify: `infra/hetzner/backup.sh`, `backup-job.sh`, `backup-alert.sh`, `backup-health.sh`, `traderton-backup.service`, `traderton-backup-alert.service`, `traderton-backup-health.service`, `traderton-backup.timer`, `traderton-backup-health.timer`, `traderton-data.service`, `deploy-on-host.sh`, `scripts/deploy.sh`, `.env.backup.example`, `.gitignore`, `tests/test_backup_alerts.py`, `tests/offline-guards.sh`, `tests/terraform-env-isolation.sh`, `README.md`, `infra/hetzner/README.md`, `infra/hetzner/docs/setup.md`.
- Unchanged on purpose: `main.tf`, `plan-apply.sh`, `staging.tfvars`, `production.tfvars`, `.env.staging`.

Herobids (`/Users/chinomso.ikwuagwu/dev_ai/herobids`):
- New: `scripts/shell/tests/_require-staging.sh`, `infra/hetzner/scripts/tests/test-require-staging.sh`, `infra/hetzner/docs/runbooks/recreate-staging.md`, this plan.
- Modify: `scripts/shell/tests/run-extra-tests.sh`, `autoscale-smoke-test.sh`, `autoscale-capacity-trigger-test.sh`, `autoscale-agent-trigger-test.sh`, `caddy-routing-smoke-test.sh`, `billing-webhook-smoke-test.sh` and `billing-creem-cancel-upgrade-smoke-test.sh` (headers), `infra/hetzner/README.md`, `docs/runbooks/smoke-test-staging.md`, `docs/runbooks/useful-commands.md`, `infra/hetzner/docs/runbooks/production-notes.md`, `infra/hetzner/docs/auto-scaling/lessons-learnt.md`, `.github/skills/*` where they name staging.
- Optional (owner decision): `infra/hetzner/scripts/_ssh_opts.sh`, `reset.sh`, `reset-and-run.sh`, `destroy.sh` (use the shared helper), `scripts/shell/ops/start-stopped-agents.sh`, `download-eval-reports.sh`.
- Unchanged on purpose: `staging.tfvars`, `.env.staging`, `.env.eval.staging`, `.env.ops.staging`, `config/staging.yaml`, `docker-compose.staging.yaml`, `Caddyfile.staging`, `provision-staging.sh`, the staging tests (`staging-config-validation.test.ts`, `test-provision-staging.sh`). They are what makes re-creation possible.

## 6. Commit split (atomic, one logical change each)

Traderton:
1. `fix(infra): derive backup env from the host marker instead of hard-coding staging` (scripts, unit templates, `deploy-on-host.sh`, `deploy.sh`, tests, `.env.backup` example).
2. `docs: bug report for staging-only backup units and restore procedure`.
3. `feat(infra): add env-guarded destroy.sh with prevent_destroy override` (script plus tests).
4. `docs(infra): mark staging not provisioned, document teardown`.

Herobids:
1. `docs: plan for staging teardown and production-only operation` (this file).
2. `test: fail closed when destructive staging tests target production or a missing stack` (helper, wiring, tests).
3. Optional: `fix(infra): require explicit --env for reset scripts`.
4. `docs: staging not provisioned, recreate runbook, production-notes and lessons update`.

Order of execution: traderton 1 and 2, deploy and verify (G0), herobids 2 any time, then Phases 1 to 3, traderton 3, Phase 4 run, Phase 5, herobids and traderton docs commits (traderton 4, herobids 4), Phases 8 and 9.

## 7. Test and verification commands

Herobids (AGENTS.md, from the repo root unless noted):
```sh
pnpm lint
pnpm test                                       # only if TypeScript files changed; this plan changes shell and docs
bash infra/hetzner/scripts/tests/run-all.sh     # includes test-provision-destroy.sh and the new test-require-staging.sh
bash infra/hetzner/scripts/tests/test-provision-destroy.sh
bash -n scripts/shell/tests/_require-staging.sh scripts/shell/tests/run-extra-tests.sh
scripts/shell/tests/run-extra-tests.sh --dry-run --all   # prints the plan only, starts nothing
```
Traderton:
```sh
pnpm lint
terraform -chdir=infra/hetzner fmt -check
terraform -chdir=infra/hetzner validate -no-color     # needs a local init -backend=false with an existing provider cache; never a remote init
terraform -chdir=infra/hetzner test -no-color
bash infra/hetzner/tests/offline-guards.sh
bash infra/hetzner/tests/terraform-env-isolation.sh
python3 -m unittest discover -s infra/hetzner/tests -p 'test_*.py'
```
Live checks (read-only except where Phase 0.4 and Phases 2 to 5 say otherwise) are listed in the phases and in Phase 9. Visual verification is not needed. Nothing here changes UI.

## 8. Unknowns and questions

Unknown until checked (none were verifiable without ssh):
1. Whether traderton production backups and `traderton-data.service` are failing today, and how prod gets past the hard-coded `/opt/traderton/staging/mount-data.sh` (Phase 0.1).
2. Whether `/opt/traderton/production/.env.backup` exists on the prod host, which restic repository it points at, and whether the repo was ever `restic init`ed.
3. Whether staging and production share one restic repository (decides the staging prune in Phase 5).
4. Whether the host can send mail (`sendmail`, `ALERT_TO`) so alerts actually arrive.
5. Whether `hcloud` CLI is installed and authenticated locally, and whether there is local Route 53 access (else Phase 5 DNS is a hand-off).
6. Staging-only objects outside Terraform: SES identities, object storage buckets, GitHub deploy keys, Telegram bot, CI secrets. List them before closing.
7. Whether any production config references a staging host that grep could not see (Caddy, compose overlay, DB rows). Phase 3 pre-check on the prod host.
8. Whether prod SES is out of the sandbox and Google OAuth allows the production redirect (Phase 8 step 6).
9. Production `terraform_output` and Hetzner listing for the "nothing changed on prod" check need credentials the planner did not use.

Defaults taken in this plan (no decision needed; the owner can override at review):
- `deploy-on-host.sh` hard-fails when `.env.backup` is missing.
- Backups use a per-env `.env.backup.<env>` and a per-env restic prefix.
- The autoscale smoke tests refuse production, including the read-only one.
- `reset.sh` and `reset-and-run.sh` require an explicit `--env`, as a separate optional commit.

Out of scope: the herobids on-host `pg_dump` cron and production rebuilds. If Phase 0.1 shows `traderton-data.service` cannot be fixed by a redeploy, raise it then.

## Outstanding Issues

Saved from code reviews. No CRITICAL or HIGH issues are outstanding. Grouped by item.

### Phase 0.2/0.3 (traderton per-env backups) — review 1
Items M1 to M4 are tracked as plan item **0.2b** below and must be fixed before the production deploy (0.4).
- **M1 (MEDIUM) Retention probably never prunes.** `backup-job.sh` runs `restic forget --tag ... --prune` while the backup path is a random `mktemp -d`, so restic's default grouping (`host,paths`) puts every snapshot in its own group. Fix: `--group-by host,tags` (or a stable path). Unit-test the argument string. Real proof comes from Phase 0.4.
- **M2 (MEDIUM) `scripts/deploy.sh` falls back to a shared `.env.backup` with only a warning.** Remove the fallback for production, or require an explicit `--allow-shared-backup-env`. Offline test with stubbed `terraform_output`/`scp`.
- **M3 (MEDIUM) Repo-isolation guard is deploy-time and negative-only.** Add a shared `assert_repository_for_env` in `backup-env.sh`, call it from deploy and from `backup.sh`, and require the repo to end in `/<env>` (or `/<env>/`). Tests for both envs plus trailing-slash and case variants.
- **M4 (MEDIUM) `render_unit` is non-atomic.** `sed ... > /etc/systemd/system/...` truncates the destination first. Render to a temp file, then `install`. Check the source exists. Unit-test with a missing source.
- L1 (LOW) Backup units are installed only after the boundary readiness gate, so a failed deploy leaves the old units. Consider installing them earlier.
- L2 (LOW) `backup-alert.sh` should log via `logger` if `backup-env.sh` is missing. Deploy reads `RESTIC_REPOSITORY` with raw `sed` while the scripts `source` the file, so a later reassignment could differ.
- L3 (LOW) `mount-data.sh` runs `mkfs.ext4 -F` when `blkid` fails for any reason. Skip mkfs unless blkid exits 0 or 2 with empty output. Pre-existing, but now runs on production at every boot.
- L4 (LOW) Test gaps: no `mount-data.sh` idempotence test on an already-mounted volume; some offline-guards checks are text greps; mode/owner checks use `stat` mocks.
- L5 (LOW) `docs/restore-backup.md`: note that restore needs `RESTIC_PASSWORD` and the S3 keys (via `source .env.backup`), and mention the retention fix.

### New plan items added by the coordinator
- **[PENDING] 0.2b** Address M1 to M4 and, where cheap, L2, L3 and L4 in the traderton repo (offline, with tests). Then re-review.
- **[PENDING] 0.4-pre** Production host needs `.env.backup.production` (restic repo URL ending in `/production`, `RESTIC_PASSWORD`, S3 keys, alert settings) and a mail path or an accepted syslog-only alert. The owner must supply the restic repository and credentials (see section 8). The 0.1 finding shows no such file exists on the host.

### Item 0.2b (rework of M1 to M4, L2 to L5) — DONE — review 2 (no CRITICAL/HIGH)
M1 to M4 and L2 to L5 from review 1 are fixed and committed in traderton. L1 (install backup units before the readiness gate) was deliberately skipped: it changes deploy ordering and failure semantics. Remaining:
- **M-1 (MEDIUM)** `mount-data.sh` aborts on a transient `blkid`/`wipefs` failure and `traderton-data.service` is `Type=oneshot` with no retry, so Docker would stay down until an operator intervenes (safer than the old reformat-on-error). Consider a 3-try retry of the `blkid` probe. Otherwise it is a documented operator action.
- **M-2 (MEDIUM)** `render_unit` is fail-safe (never truncates an installed unit when the template is missing or `sed` fails) but not crash-atomic, since `install` rewrites the destination. Either rename the comments and docs to "fail-safe render" or install to a temp name in `/etc/systemd/system` and `mv -f`.
- **M-3 (MEDIUM)** `assert_repository_for_env` rejects only an exact other-env path segment, so a prefix like `s3:https://h/staging-backups/traderton/production` passes. The `/<env>` suffix is the real guard. Note the trade-off in the docs or add a substring warning.
- L-1 Case-insensitive suffix match accepts `.../PRODUCTION` although S3 keys are case-sensitive.
- L-2 The deploy-time subshell read ignores `set -e` inside `$(...) ||`, so it can disagree with the run-time read. It fails closed at run time.
- L-3 A syntax error in `.env.backup` is hidden behind a generic "Could not read" message.
- L-4 `blkid ... 2>/dev/null` hides the reason for a failure.
- L-5 The tests mock `blkid`/`wipefs`. Do one manual check on a scratch volume. No test covers a `sed` failure inside `render_unit` or `blkid` exit 2 with output.

### Item 4.1 (traderton `scripts/destroy.sh`) — review 3 (no CRITICAL/HIGH)
Wrong-env risk is contained by design (state key, workspace and `TF_DATA_DIR` all come from `--env`, no `workspace new`, override removed by trap). Items D1, D2, D3, D4, D5 are tracked as plan item **4.1b** and must be fixed before the real run (4.2).
- **D1 (MEDIUM)** Also pass `-var "environment=${ENVIRONMENT}"` to `plan -destroy` and `destroy`, and `unset TF_VAR_environment` after sourcing the backend file. The grep guard on the var file can be fooled by a nested key or a comment.
- **D2 (MEDIUM)** Preview and destroy are separate plans. Use `plan -destroy -out=<mode 600 file under TF_DATA_DIR>` then apply that exact plan, or programmatically assert the volume name and a count of 5 before prompting. Remove the plan file in the trap.
- **D3 (MEDIUM)** A stale `zz_destroy_override.tf` (SIGKILL/power loss) would silently disable the volume's `prevent_destroy` on later runs. `destroy.sh` should warn on a leftover file at start and `plan-apply.sh` should refuse to run if it exists.
- **D4 (MEDIUM)** An explicit `--backend-env-file` that does not exist is silently ignored. Error when passed explicitly, tolerate only a missing default.
- **D5 (MEDIUM)** Tests never assert the `-var-file`/`-var` arguments that reach terraform, nor guard-evasion var files (nested key, comment) or `TF_VAR_environment` leakage. The wrong-var-file and missing-var-file cases do not assert zero terraform calls.
- D6 (MEDIUM, optional) A token for the wrong Hetzner project can drop resources from state on refresh and leave them running orphaned. Add a post-destroy `state list` empty check.
- LOW: offline-guards greps are string presence only; `--help` test checks exit code only; `TF_CLI_ARGS_plan/_destroy` unset is untested; SIGHUP not trapped.

### Item 4.1b (destroy.sh hardening D1 to D6) — DONE — review 4 (no CRITICAL/HIGH)
D1 to D6 are implemented and committed in traderton. The saved-plan flow was reviewed against real Terraform semantics (override present at plan time, `apply <plan>` takes no `-var`). The expected resource count of 5 matches `main.tf`. Not verified until the real run (4.2): real `terraform show -json` shape against a real destroy plan, and `state list` on the real backend. Remaining, all deferred:
- **M1 (MEDIUM)** After a partially failed destroy (or a resource deleted by hand) the next run sees fewer than 5 deletions and aborts with "wrong state", so it cannot finish a teardown. Print the actual count and addresses and document manual recovery, or add an `--expect-count N` flag.
- **M2 (MEDIUM)** The test stub does not fail `plan -destroy` when the override file is missing, and does not reject `-var` on `apply <plan>`. A regression that moves the override write after the plan would pass the tests.
- **M3 (MEDIUM)** If `state list` shows leftovers after destroy, the script only warns and exits 0 with "Teardown complete". Exit non-zero and print the banner only when state is empty.
- LOW: expected count of 5 is hard-coded (add an offline-guards check against `main.tf`); SIGINT is untested; `plan_matches_expectation` hides `terraform show` stderr; docs could mention manual recovery.
- **Operator note for 4.2:** check `state list` is empty and that the Hetzner volume `traderton-staging-data` is gone after the run, whatever the script prints.

### Item 7a (guardrails code + recreate-staging runbook) — DONE — review 5 and 6
Review 5 found a HIGH denylist bypass (fixed: allowlist with host normalisation, 150 test assertions) plus MEDIUMs (`--help` substring skip, runbook claims, `--all` aborting when staging is missing; all fixed). Review 6 found no CRITICAL/HIGH. Remaining LOW:
- `run-extra-tests.sh --dry-run` exits before the production guard (harmless: no services start).
- `recreate-staging.md` hardcodes `/Users/chinomso.ikwuagwu/dev_ai/traderton/infra/hetzner`; use a repo-relative or placeholder path.
- Known gap (documented in `_require-staging.sh`): standalone tier scripts (`agent-trade-test.sh`, `bot-trade-test.sh`, `connection-cycle-test.sh`, etc.) accept a production `API_BASE_URL` when run directly. `run-extra-tests.sh` guards the tiered path.
- The autoscale scripts call `refuse_production_target` twice (redundant but cheap).
- Pre-existing, not ours: `billing-webhook-smoke-test.sh` fails `bash -n` at HEAD; `run-extra-tests.sh` aborts with exit 2 when `~/.npmrc` has no `_authToken` line (grep under `set -e`/`pipefail`).
- Still pending in Phase 7 (after the teardown): docs that say staging is not provisioned (README tables, `smoke-test-staging.md` banner, `useful-commands.md`, `production-notes.md` section 5, lessons-learnt #23, `.github/skills/*`), the optional explicit `--env` for `reset.sh`/`reset-and-run.sh`, and the traderton docs.

### Item 0.2c (restic replaced by AWS S3) — DONE — review 7 (no CRITICAL/HIGH)
Committed in traderton as 4ec6d4c. Review MEDIUMs were fixed in the same commit (uppercase `S3://`, multiple trailing slashes, restore doc step 1, `docker pull` of the aws-cli image in `deploy-on-host.sh` before any unit is installed). Remaining:
- LOW: the aws-cli image is pinned by tag (`2.32.29`), not by digest.
- LOW: `docker pull` runs before `mount-data.sh` and the docker data-root unit. On production the Docker root is still `/var/lib/docker`, so this is harmless; move the pull after `systemctl enable --now traderton-data.service` if that ever matters.
- LOW: `cloud-init.sh.tftpl` still installs the unused `restic` package (left alone on purpose: editing it would force a VM replacement because `user_data` is immutable). Remove it the next time the VM is replaced.
- Not verified until Phase 0.4 on the real host: a real S3 upload with the IAM policy, the `amazon/aws-cli` image pull from Docker Hub on the host, the bucket lifecycle rule, and a real restore.
- Owner actions for 0.4: create the bucket (versioning and SSE-S3 on, lifecycle rule expiring objects under each env prefix after about 35 days and aborting incomplete multipart uploads), create a dedicated backup-only IAM user (policy JSON is in `docs/restore-backup.md`), write `.env.backup.production` with `BACKUP_S3_URI=s3://<bucket>/traderton/production`, the keys and region, and make sure Terraform-state credentials are not reused.

### Item 0.2d (S3 bucket + backup IAM user created by Terraform) — DONE — review 8 (no CRITICAL/HIGH)
Committed in traderton. Owner decision: setup stays automated, no manual AWS steps. `infra/hetzner/main.tf` now provisions (per env, flag `backup_bucket_enabled`): bucket `traderton-<env>-backups` (versioned, SSE-S3, public access blocked, TLS-only policy, lifecycle expiry of `backup_retention_days` + 1 day for versions, delete-marker cleanup, `prevent_destroy`), a backup-only IAM user and access key. `scripts/deploy.sh` generates `.env.backup.<env>` from the Terraform outputs when it is missing. Bucket names were checked free with an anonymous HTTP request (`NoSuchBucket` for both). Staging is not given a bucket (`backup_bucket_enabled = false` in the local `staging.tfvars`) so `destroy.sh` keeps its 5-resource check; a recreated staging flips the flag.
- **Production apply (owner runs `bash plan-apply.sh --env production`):** the plan must show 9 AWS adds (bucket, public-access-block, versioning, SSE, lifecycle, TLS-only policy, IAM user, IAM user policy, access key) and NO hcloud changes. Abort if anything is changed or destroyed. Not verified against real AWS: that the `.env.terraform` key has bucket and IAM create rights (the owner says it does), and that bucket creation in the state region succeeds.
- **Region caveat:** backups default to the Terraform state bucket's region (`TF_BACKEND_REGION`) unless `BACKUP_AWS_REGION` is set. Hetzner `fsn1` is in Germany, so an EU region is faster and cheaper if the state bucket is elsewhere.
- **Secret in state:** the IAM access key is in the Terraform state (S3). The state bucket must stay private and encrypted. The key is backup-only (no delete).
- Remaining LOW: `destroy.sh` will always refuse a production/staging plan that contains the backup bucket (by design; empty and remove the bucket deliberately); `production.tfvars` is gitignored so the explicit `backup_bucket_enabled = true` is local only; the temp-file trap was added to `deploy.sh`; no checks against real AWS permissions yet.
- **Deploy order for the owner:** (1) `bash plan-apply.sh --env production` (review, approve); (2) `bash scripts/deploy.sh --env production` (generates `.env.backup.production`, pre-pulls the aws-cli image, installs the fixed units). Optional: add `ALERT_*` values to `.env.backup.production` afterwards and redeploy.

### Item 0.4 (production backup verification) — IN PROGRESS, G0 not yet met (2026-12-05)
The owner ran `plan-apply.sh --env production` and `scripts/deploy.sh --env production`. Verified on the production host (release `df2f78d9`):
- Units are the fixed, production-rendered ones (`traderton-backup.timer`, `traderton-backup-health.timer`, `traderton-data.service` active and enabled; `docker.service` active). The reboot risk from the 0.1 finding is gone.
- `.env.backup` is root-owned mode 600, generated with `BACKUP_S3_URI=s3://traderton-production-backups/...`, the aws-cli image is pulled, health service runs clean and production is healthy (`/health/ready` 200).
- **Bug found by running the service for real:** `backup-job.sh` used `docker compose`, which fails under systemd with `required variable BOUNDARY_IMAGE is missing` (those variables are only exported by `deploy-on-host.sh`). So the original job could never have worked, on staging either. Fixed in traderton `1717bcb` (plain `docker ps/exec/cp`, empty-file checks before any upload).
- Manual run with placeholder variables (proves everything except the fixed line): dump and rdb uploaded to `s3://traderton-production-backups/traderton/production/20261205T153904Z/` (postgres.dump 1.68 MB, redis.rdb 38 KB), `head-object` shows `AES256`, success marker written. Test restore into a scratch `postgres:16`: 38 tables, row counts equal the live database (`venue_accounts` 14, `decisions` 0, `bots` 0). Scratch container and files removed.
- Observation for the owner: traderton production already holds 14 `venue_accounts` rows, so "production is empty" is only true for herobids users; it was not changed.
- **G0 still needs:** the owner pushes and deploys traderton `1717bcb`, then `systemctl start traderton-backup.service` must succeed on its own (no manual variables), write a fresh marker and a second object set in S3.

### Item 0.4 — DONE, G0 MET (2026-12-05 16:14 UTC)
Traderton `1717bcb` (via release `56104013`) is deployed. On the production host the nightly path now works with no manual variables: `systemctl start traderton-backup.service` exited 0, `backup-last-success` advanced, a second object set `traderton/production/20261205T161422Z/` (postgres.dump 1.68 MB, redis.rdb 38 KB) is in S3 next to the first, `traderton-backup-health.service` exits 0, no leftover temp files, production `/health/ready` is 200. Restore to a scratch Postgres was verified earlier (row counts equal the live DB).
- **Staging independence check (read-only, herobids production host):** `.env` has `NODE_ENV=production`, `TRADERTON_BOUNDARY_URL=https://api.traderton.com`, its own `NOMAD_ADDR` (private network) and its own autoscale credentials; no value in `.env`, the compose files or Caddyfile mentions staging; `config/default.yaml` mentions staging only in comments. Production does not depend on staging.
- **Phases 2 to 5 are unblocked** but each destructive step still needs explicit owner approval at execution time.

### Phases 2, 3, 4.2 — DONE (2026-12-05, owner approved stages 1 to 3, skipped stage 4)
- **Phase 2:** staging autoscaler timers disabled and stopped; no terraform or scale processes were running.
- **Phase 3:** `scripts/destroy.sh --env staging` destroyed 11 herobids staging resources (control plane `herobids-staging`, 1 agent, 1 browser node, private network and subnet, two firewalls, ssh key). The preview was reviewed first: every resource was staging, no production name appeared, IPs matched the staging control plane. There were no agent-caps nodes in state.
- **Phase 4.2:** traderton `destroy.sh --env staging` destroyed 5 resources (server, firewall, ssh key, data volume `traderton-staging-data`, attachment) after its own plan check (exactly 5 deletes, expected volume). Override and plan files were removed.
- **Verified afterwards:** the three staging hosts return nothing and the two staging IPs time out on ssh; production (`openaidom.com/health`, `api.traderton.com/health/ready`, `traderton.com`) is 200; no leftover `zz_destroy_override.tf` or `destroy.tfplan`; `staging.tfvars` and `.env.staging` still exist in both repos; the staging workspaces and S3 state keys were kept by design.
- **INCIDENT:** after the destroy, `~/herobids-staging-user-emails-2026-12-05.txt` (14 staging emails, the only copy) could not be found: not in the home directory, Trash, Spotlight or local snapshots. It was verified present right after the export. No script in either repo deletes files under `$HOME`, and none of the commands run during the teardown removed it; the cause is unknown. The staging database no longer exists. The emails must come from the owner's own off-machine copy or another source.
- **Not done (stage 4, skipped by the owner):** Route 53 records for `staging.openaidom.com`, `staging.traderton.com`, `api.staging.traderton.com` (dangling records are a subdomain-takeover risk), the staging Telegram webhook, the Stripe and Creem test webhooks, OAuth redirect URIs, and `traderton-staging-backups`/leftover AWS objects (none were created, staging had no bucket).
- **Still pending:** Phase 7b docs (staging "not provisioned" banners, README tables, `production-notes.md` section 5, lessons-learnt, traderton docs), Phase 8 (owner's invites), Phase 9 final checklist.

### Phase 7b (docs and explicit --env) — DONE (2026-12-05)
Committed: herobids `6318cebb`, traderton `940363c`. Staging "not provisioned" docs, `production-notes.md` section 5 corrected, no-pre-prod section, lessons-learnt 23, skills notes, CHANGELOGs. `require_explicit_env` (reset.sh, reset-and-run.sh, destroy.sh, start-stopped-agents.sh) refuses a value that was only defaulted by sourcing `_ssh_opts.sh`; `reset-and-run.sh` env file now follows `--env`; ops scripts accept `production`. Review found no CRITICAL/HIGH; its MEDIUMs were fixed.

### What is still open (2026-12-05)
- **Owner:** delete DNS for `staging.openaidom.com` (A and AAAA), `staging.traderton.com`, `api.staging.traderton.com`. Webhooks and OAuth redirect URIs are deliberately kept so staging can be re-created. Phase 8 invites (live Stripe/Creem warning, Telegram `/start`, SES sandbox check, Google OAuth production redirect check). Confirm the 14 `venue_accounts` rows in traderton production. Push the herobids commits. The staging emails file was moved by the owner.
- **Phase 9 not verifiable here:** no `hcloud` CLI, so a console look for anything labelled `environment=staging` is still needed; a read-only production `terraform plan` was not run.
- **Low-priority follow-ups:** `cloud-init.sh.tftpl` still installs the unused `restic` package (editing it forces a VM replacement); `destroy.sh` partial-destroy handling and `state list` exit code; aws-cli image pinned by tag not digest; standalone tier test scripts accept a production `API_BASE_URL`.
