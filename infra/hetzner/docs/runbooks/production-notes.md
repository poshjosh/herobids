# Production Notes

**Status:** living reference
**Date:** 2026-10-07 (updated 2026-12-05: staging torn down, traderton production live)

> **Staging is not provisioned since 2026-12-05.** Production is the only running environment. Staging-vs-production comparisons below describe staging as configured in `staging.tfvars` (kept) and as it will be when re-created via `recreate-staging.md`. See also "No pre-production environment" at the end of section 5.

This is not a full runbook — see `reprovision-runbook.md` for that. This page
collects the places where **production genuinely behaves differently from
staging**, not just different config values. Read this before running any
staging-oriented doc or script against production for the first time.

---

## 1. Private network and control-plane IP

Staging (when provisioned) and production use the **same** `/16` private network range.
They are separate Hetzner networks that are never connected, so the shared
range is harmless:

| Environment | Network CIDR | Subnet CIDR | Control-plane private IP | Agent-1 private IP |
|---|---|---|---|---|
| Staging (not provisioned) | `10.0.0.0/16` | `10.0.0.0/24` | `10.0.0.2` | `10.0.0.3` |
| Production | `10.0.0.0/16` | `10.0.0.0/24` | `10.0.0.2` | `10.0.0.3` |

The control-plane's private IP is Hetzner-auto-assigned (no explicit `ip =` in
`main.tf`'s `hcloud_server_network.control_plane` resource) — `.1` is the
subnet gateway, `.2` goes to the first attached server. This is convention,
not something pinned in Terraform; **confirm the actual IP after provisioning**
rather than assuming it:

```sh
TF_DATA_DIR=.terraform-envs/production terraform output -raw control_plane_private_ip   # authoritative (from infra/hetzner)
ssh root@<production-ip> 'ip -4 addr show enp7s0' # cross-check on the box
```

`NOMAD_ADDR`, `SHARED_REDIS_HOST`, `SHARED_POSTGRES_HOST` in `.env.production`
are static strings that must match whatever Hetzner actually assigned — they
do not update themselves on re-provision. `deploy.sh` now refuses to upload an
env file whose private-IP hosts don't match `terraform output`, so a stale
value fails fast at deploy time instead of silently timing out against Nomad.

## 2. SSH deploy keys differ by environment

Staging (not provisioned since 2026-12-05) and production use **different** SSH deploy keys:

| Environment | `ssh_public_key_path` (in `<env>.tfvars`) | Private key |
|---|---|---|
| Staging | `~/.ssh/herobids_deploy_key.pub` | `~/.ssh/herobids_deploy_key` |
| Production | `~/.ssh/herobids_deploy_key_prod.pub` | `~/.ssh/herobids_deploy_key_prod` |

**Historical bug (fixed 2026-10-07):** `scripts/_ssh_opts.sh`'s
`resolve_ssh_key()` used to check the generic `terraform.tfvars` *before*
`${HEROBIDS_ENV}.tfvars`. Since a `terraform.tfvars` with the staging key
exists in this repo, every script that relied on auto-detection
(`reset.sh`, `reset-and-run.sh`, `setup-nomad.sh`, etc.) silently used the
**staging** key for production commands. It happened to work when the
staging key was also authorized on the production server (both deploy keys
may be added to the same GitHub repo), masking the bug — but any script that
needed to resolve `HEROBIDS_SSH_KEY` for a *different* purpose (uploading the
right `tfvars`, matching `destroy.sh`'s expectations, etc.) was at risk.
Fixed by checking `${HEROBIDS_ENV}.tfvars` first. If you ever see a script
using an unexpected key, `source scripts/_ssh_opts.sh && parse_env_flag --env
<env>` and check `$HEROBIDS_SSH_KEY` directly before debugging further. See
`../auto-scaling/lessons-learnt.md` for the full writeup.

## 3. Scaling floor — production never scales to zero

> The Staging column is the configuration staging had before the 2026-12-05 teardown (`staging.tfvars` is kept).

| Setting | Staging | Production |
|---|---|---|
| `min_agent_nodes` | `0` (allowed to drain to zero) | `1` (never scale to zero) |
| `max_agent_nodes` | `3`–`5` | `9` |
| `agent_memory_reservation_mb` | `256` | `512` (accounts for pro-tier agent mix) |
| `scale_out_cooldown_seconds` | `120` (fast validation) | `300` (avoid cost flapping) |
| `scale_out_memory_threshold_pct` | `20`–`30` | `40` (more headroom for real users) |
| `scale_in_drain_deadline_seconds` | `600` | `900` (prod agents may take longer to drain) |
| `placement_failure_threshold` | `5` | `3` (more sensitive) |
| `placement_failure_cooldown_seconds` | `600` | `900` |
| `backups` (Hetzner automated server backups) | not set (off) | `true` |

Do not apply `-var="agent_node_count=0"` or set `min_agent_nodes=0` against
production — see `production.tfvars` for the authoritative values.

## 4. Destructive scripts have an extra confirmation gate

`reset.sh`, `reset-and-run.sh` and `destroy.sh` REQUIRE an explicit `--env`
(or an exported `HEROBIDS_ENV`) and exit before doing anything otherwise;
they no longer default to production. `--env` must be the first argument. An
`HEROBIDS_ENV` that only exists because a shell sourced `_ssh_opts.sh` (which
applies the production default and exports `HEROBIDS_ENV_SOURCE=default`) is
refused too, so ad-hoc `source _ssh_opts.sh` sessions cannot wipe production by
running `reset.sh` without `--env`. A deliberate `export HEROBIDS_ENV=staging`
still works. With staging gone, production is the
only target that exists, so a forgotten flag is the likeliest way to wipe it.

`reset.sh` and `reset-and-run.sh` prompt for confirmation on every
environment, but `reset-and-run.sh`'s second prompt requires typing the exact
phrase `I agree to delete active deployment` — this is deliberate friction,
not a bug, and it exists specifically because this script is just as
reachable against production as against staging and wipes Postgres + Redis
unconditionally. Treat a prompt like this as a hard stop: confirm you actually
want to destroy the target environment's data before typing the phrase, and
double check `$HEROBIDS_ENV`/the `--env` flag you passed.

There is no staging-only "safe mode" — the only thing distinguishing a
staging run from a production run (once staging exists again) is which `--env` flag and `--env-file` you
pass. Get a visual confirmation of the target (`echo $HEROBIDS_ENV`, check the
printed "Server:"/"Environment:" lines in the script's own banner) before
answering either prompt.

## 5. Traderton production dependency (critical — read before provisioning)

**As of 2026-12-05, Traderton production is live.** `api.traderton.com` (the
boundary API herobids calls) and `traderton.com` resolve and serve. The
infrastructure is defined in the **traderton repo** at
`infra/hetzner/production.tfvars` (one server, separate data volume). Nightly
backups go to the S3 bucket `traderton-production-backups` (the bucket is
created by traderton's Terraform). Traderton staging was torn down together
with herobids staging on 2026-12-05.

Earlier versions of this page (2026-10-07) said production did not exist.
That is no longer true, but still **verify before relying on it**: DNS and
infrastructure can change independently of this repo.

This matters because:
- `setup.md` Phase 0 lists `https://api.traderton.com/health/ready` as one of
  two acceptable preconditions to check — **do not treat that doc as evidence it
  exists**. Always verify with `dig +short api.traderton.com` and `curl
  --max-time 10 https://api.traderton.com/health/ready` before relying on it.
- Herobids production (`.env.production`'s `TRADERTON_BOUNDARY_URL=https://api.traderton.com`)
  will start up fine, pass its own `/health` check, and run migrations
  successfully even if Traderton production is absent or unreachable — the core herobids
  stack has no hard dependency on Traderton at boot.
- The dependency surfaces specifically when provisioning **venue
  connections**: `quick-setup-remote.sh` (run as part of `reset-and-run.sh`
  step 2) calls `provision_venue_account` on the Traderton boundary, which
  fails with a `transport_error` → HTTP `503` after 3 retries if the boundary
  is unreachable. This is a connectivity failure, not an application bug —
  check `docker compose logs api | grep traderton` for
  `"outcome":"transport_error"` to confirm before assuming herobids broke.
- **Do not treat a `reset-and-run.sh` step-2 failure as a herobids outage.**
  Verify the core stack is actually up first (`curl .../health` → 200, `docker
  ps` shows all containers healthy) — that part is independent of Traderton
  and typically already succeeded by the time step 2 fails.

The HMAC boundary credentials in herobids's `.env.production`
(`TRADERTON_BOUNDARY_HMAC_SECRET`, `TRADERTON_BOUNDARY_CONSUMER_ID`,
`TRADERTON_BOUNDARY_KEY_ID`) must match traderton's production configuration.
If you ever stand up a second Traderton environment, give it its own
credentials instead of reusing these.

### No pre-production environment

Since the 2026-12-05 teardown there is no rehearsal environment: every change
goes straight to production. What replaces it:

- **Before every deploy**, run the local gates: the docker compose stack,
  `scripts/shell/tests/run-all-tests.sh --e2e`, and
  `scripts/shell/tests/run-extra-tests.sh` tiers 1 to 5. Tier 6 and the
  billing smoke tests need staging or test-mode Stripe/Creem keys (which exist
  only in the kept staging env files) and are skipped.
- **Deploy at low usage**, one service at a time (`scripts/push.sh`), and run
  `infra/hetzner/scripts/smoke-test.sh --env production` right after.
- **Keep paper trading.** Leave the agent risk defaults and `liveRollout`
  disabled. Do not widen either until a rehearsal environment exists again.
- **Rehearse infrastructure changes** (Terraform, cloud-init, autoscaler) by
  re-creating staging first via `recreate-staging.md` (a few euros per day
  while it is up), then tear it down again.
- Destructive scripts require an explicit `--env` (section 4), and the
  destructive extra-test tiers refuse production.

## 6. Reprovisioning onto a non-empty database

Unlike a from-scratch staging setup, production reprovisioning may hit a
database that already has migration history from a prior deploy attempt. If
`migrate` fails with no readable error (drizzle-kit's progress spinner
swallows stderr — `docker logs` and `docker compose run --rm migrate` both
hide the real cause behind `[⣷] applying migrations...`), don't assume the
migration file itself is broken:

1. Check how far migrations actually got:
   ```sh
   docker compose exec -T postgres psql -U herobids -d herobids \
     -c "select id, hash, created_at from drizzle.__drizzle_migrations order by created_at desc limit 15;"
   ```
2. Compare against the migration files in `packages/db/drizzle/` — if the DB
   is missing recent migrations, read the first unapplied one; destructive
   backfills (`UPDATE ... SET ... NOT NULL`, unique index creation) are the
   most likely to fail against real/stale data, additive `ALTER TABLE ADD
   COLUMN` statements are not.
3. If the data in that database isn't worth preserving (verify with the
   `users`/`agents`/`connections` tables — see step 4 below), the fastest fix
   is `reset-and-run.sh`, which runs the exact same migrations against an
   empty database. If migrations succeed cleanly there, the original failure
   was data-dependent, not a migration bug.
4. **Before wiping, check for real users.** `select id, email, is_admin,
   created_at from users;` — if any account wasn't created by your own
   seed/setup scripts (check `created_at` against known script-run
   timestamps, and whether `is_admin` accounts match your `.env.ops.<env>`
   `ADMIN_EMAIL`), stop and get explicit confirmation before running any
   destructive script. See `../runbooks/reprovision-runbook.md` step 8.
