# Lessons Learnt — Nomad Staging Provisioning

> **Date:** 2026-08-27
> **Environment:** Staging

Bugs and pitfalls encountered while enabling Nomad orchestration on staging.

---

## 1. Nomad `{{ GetPrivateIP }}` selects Docker bridge, not Hetzner private network

**Symptom:** Nomad server advertised `172.17.0.1` (Docker's `docker0` bridge) instead of `10.0.0.2` (Hetzner private network). Agent nodes connected to port 4647 on the correct IP but were told to communicate with the Docker bridge IP, which they couldn't reach.

**Root cause:** Nomad's Go template `{{ GetPrivateIP }}` returns the first RFC 1918 address it finds. Docker's bridge interface (`docker0` at `172.17.0.1`) was enumerated before the Hetzner private network interface (`enp7s0` at `10.0.0.2`).

**Fix:** Replace `{{ GetPrivateIP }}` with a `__PRIVATE_IP__` placeholder in the cloud-init Nomad config files. At boot time, a `runcmd` step extracts the network prefix from the Terraform-configured `private_subnet` variable (e.g. `10.0.0.0/24` → `10.0`, `10.1.0.0/24` → `10.1`) and uses it to build a regex that matches the correct Hetzner private interface, then patches the config with `sed` before starting Nomad.

**Files changed:** `cloud-init.yaml`, `cloud-init-nomad-client.yaml`

---

## 2. Nomad client `server_join` at top level is ignored

**Symptom:** Agent node logs showed `no servers available` and Consul fallback errors, despite the `server_join` block being present in the config and network connectivity being confirmed (`nc -zv 10.0.0.2 4647` succeeded).

**Root cause:** The `server_join` block was placed at the top level of the Nomad HCL config, outside the `client {}` block. For Nomad clients, `server_join` must be nested inside `client {}`. The top-level `server_join` is only for server-to-server gossip joins.

**Fix:** Moved `server_join` inside the `client {}` block and also added the `servers` list as a belt-and-suspenders approach:

```hcl
client {
  enabled = true
  servers = ["10.0.0.2:4647"]
  server_join {
    retry_join = ["10.0.0.2:4647"]
    retry_max  = 0
    retry_interval = "5s"
  }
}
```

**Files changed:** `cloud-init-nomad-client.yaml`

---

## 3. `retry_max = 30` causes permanent join failure

**Symptom:** Agent node exhausted all 30 retries during initial boot (the Nomad server wasn't ready yet), then fell back to Consul-based discovery, which doesn't exist. The node never recovered — even after the server became available.

**Root cause:** `retry_max = 30` with `retry_interval = "5s"` gives only 150 seconds of retries. If the agent boots faster than the server (both provisioned simultaneously), retries exhaust before the server is ready.

**Fix:** Set `retry_max = 0` (infinite retries). The agent will keep trying indefinitely until it finds the server.

**Files changed:** `cloud-init-nomad-client.yaml`

---

## 4. `NOMAD_ADDR` env var not mapped in worker config

**Symptom:** Worker logged `nomadAddr: "http://localhost:4646"` despite `NOMAD_ADDR=http://10.0.0.2:4646` being present in the container environment. The worker couldn't reach the Nomad API.

**Root cause:** The `applyEnvOverrides` map in `apps/worker/src/config.ts` had `NOMAD_TOKEN` mapped but not `NOMAD_ADDR`. The Zod schema default (`http://localhost:4646`) was used instead.

**Fix:** Added `NOMAD_ADDR: { path: 'nomad.addr', type: 'string' }` to the env overrides map.

**Files changed:** `apps/worker/src/config.ts`

---

## 5. `agent_node_count` in cloud-init causes unnecessary server replacement

**Symptom:** Changing `agent_node_count` from 0 to 1 via `terraform apply -var="agent_node_count=1"` triggered a destroy-and-recreate of the control-plane server, not just the agent node.

**Root cause:** `agent_node_count` is passed as a template variable into `cloud-init.yaml` to seed `/var/run/nomad-autoscale-node-count`. Changing it changes the `user_data` hash, which Terraform treats as an immutable attribute — forcing server replacement.

**Workaround:** Set `prevent_destroy = false` temporarily, or use `-target` to isolate changes (though `-target` didn't help here due to dependency chains).

**Status:** Resolved in `cloud-init.yaml`, which seeds the file with a literal `0` and no longer embeds `agent_node_count`. The control plane also has `ignore_changes = [user_data]` in `main.tf`. The autoscaler manages this file at runtime. The seed value is only useful at first boot. The workaround above is historical. Verify against the current `main.tf` before relying on it.

---

## 6. `cpx21` server type discontinued in `fsn1`

**Symptom:** `terraform apply` failed with "Server Type cpx21 is unavailable in fsn1 and can no longer be ordered."

**Fix:** Changed `agent_node_server_type` from `cpx21` to `cpx22` in `staging.tfvars`. Updated the default in documentation.

**Files changed:** `staging.tfvars`

---

## 7. SSH host key changes on server recreation

**Symptom:** `ssh` refused to connect after a server was destroyed and recreated by Terraform, showing "REMOTE HOST IDENTIFICATION HAS CHANGED."

**Root cause:** Hetzner may reuse the same IP for a new server. SSH caches the old server's host key in `~/.ssh/known_hosts`.

**Fix:** Run `ssh-keygen -R <ip>` before reconnecting.

**Control plane to agent nodes:** the same thing happens on the control plane's own `known_hosts` (`/root/.ssh/known_hosts`) when an agent node is rebuilt on a reused private IP. `release-agent-image.sh` now clears the stale entry itself in step 3, only for the IP of a ready, eligible Nomad node and only when ssh reports a changed key. For any other script or IP, run `ssh-keygen -R <ip>` on the control plane after confirming the node is ours.

---

## 8. `staging.tfvars` is gitignored — not available on the server

**Symptom:** Running `terraform apply -var-file=staging.tfvars` on the server failed with "Given variables file staging.tfvars does not exist."

**Root cause:** `staging.tfvars` contains secrets (Hetzner token, deploy key) and is gitignored. The server gets code via `git clone` but never receives gitignored files.

**Fix:** Run Terraform from your local machine (where `staging.tfvars` exists), not from the server. If server-side Terraform is needed, upload `staging.tfvars` via `scp` first.

---

## 9. Terraform state mismatch between local and server

**Symptom:** Running `terraform apply` on the server showed a plan to create all resources from scratch (network, firewalls, etc.) instead of just the agent node.

**Root cause:** Terraform state is local, stored in `terraform.tfstate.d/staging/` on your Mac. The server has its own empty state. Running Terraform on the server is equivalent to a fresh init against the same config.

**Fix:** Always run Terraform from the machine that owns the state (your local machine). The autoscaler on the server will eventually need its own state — this is a known limitation (see runbook "Known Limitations").

---

## 10. Cloud-init `runcmd` re-runs on reboot, destroying deployed `.env`

**Symptom:** After a server reboot, `https://staging.openaidom.com` was unreachable. All Docker containers were gone, `herobids.service` was `inactive (dead)`, and `/opt/herobids/.env` was missing.

**Root cause:** Cloud-init `runcmd` runs on every boot on Ubuntu 24.04. The `git clone` command would fail (directory already exists), but the `.env` file — uploaded by `deploy.sh` and gitignored — was never restored. Without `.env`, `docker compose up` (via the systemd service) fails silently. The net effect: every reboot kills the staging deployment.

**Fix:** Guard `git clone`, `git config`, and `cp .env.example` with first-boot-only checks (`if [ ! -d /opt/herobids/.git ]` and `if [ ! -f /opt/herobids/${env_file} ]`). On reboot, these steps are skipped, preserving the deployed state. The systemd service then starts the app normally.

**Files changed:** `cloud-init.yaml`

**Bug report:** `docs/bug-reports/2026/08/28/001-cloud-init-reboot-overwrites-env-and-repo.md`

---

## 11. Hard-coded `10.0.*` private IP regex fails in production

**Symptom:** Nomad server and client nodes in production (`10.1.0.0/24`) would fail to resolve their private IP at boot. The `PRIVATE_IP` variable would be empty, leaving the `__PRIVATE_IP__` placeholder unpatched in the Nomad config. Nomad would either refuse to start or advertise the wrong address.

**Root cause:** The original fix for lesson #1 used a hard-coded regex `grep -oP '10\.0\.\d+\.\d+'` to avoid Docker's `172.17.x.x` bridge. This works for staging (`10.0.0.0/24`) but not production (`10.1.0.0/24`) — the `10.0` prefix was a staging-only assumption baked into both cloud-init templates.

**Fix:** Extract the network prefix dynamically from the Terraform `private_subnet` template variable. The `runcmd` step now does:

```bash
SUBNET_PREFIX=$(echo "${private_subnet}" | cut -d'.' -f1-2)
PRIVATE_IP=$(ip -4 addr show | grep -oP "$SUBNET_PREFIX\.\d+\.\d+" | head -1)
```

This produces `10.0` for staging and `10.1` for production, making the regex match the correct Hetzner private network in both environments.

**Files changed:** `cloud-init.yaml`, `cloud-init-nomad-client.yaml`

**Remediation plan:** `docs/features/2026/08/28/001-nomad-production-scale-in-readiness/001-remediation-plan.md` (W3)

---

## 12. New agent nodes may need reboot for Hetzner private network interface

**Symptom:** A freshly provisioned agent node has no `enp7s0` private network interface. The Nomad client can't reach the server at `10.0.0.2:4647` and fails to join the cluster. The `__PRIVATE_IP__` placeholder in the Nomad config is not replaced.

**Root cause:** Hetzner attaches the private network at the hypervisor level, but the guest OS doesn't always auto-configure the interface on first boot. The `netplan` config generated by cloud-init may not include the private interface until after a reboot.

**Fix:** Reboot the agent node. After reboot, the `enp7s0` interface appears with the assigned private IP, cloud-init re-runs the Nomad IP resolution, and the client joins the cluster. Alternatively, wait — the node uses `retry_max = 0` (infinite retries) and will join once the interface appears.

**Impact:** Low. Agent nodes are cattle. The autoscaler only counts `ready` nodes, so an unjoined node doesn't affect scaling decisions. The node eventually joins after reboot or network reconfiguration.

---

## 13. ACL token becomes stale after control-plane server recreation

**Symptom:** After `provision.sh` recreates the control-plane server (e.g., due to `user_data` change), all Nomad API calls return `403 Permission denied`. The ACL token in `.env.backend` and `/etc/herobids/autoscale.env` was bootstrapped on the old server and is not valid on the new one.

**Root cause:** Nomad ACL state is stored in Nomad's data directory on the server. When the server is destroyed and recreated, the data directory is fresh — no ACL bootstrap has occurred. The old token is meaningless.

**Fix:** Clear the stale `NOMAD_TOKEN=` in `.env.<env>`, then re-run `setup-nomad.sh`; it bootstraps a new token and saves it back to `.env.<env>`. Tokens are per environment — never keep one in the shared `.env.backend` (it once put the staging token on production; see `docs/bug-reports/2026/10/08/003-*`).

**Prevention:** Use `ignore_changes = [user_data]` on `hcloud_server.default` (now the default) to avoid unnecessary server recreation.

---

## 14. `ssh_public_key_path` with `~` does not resolve on the server

**Symptom:** Autoscale `terraform apply` on the server fails with `no file exists at "~/.ssh/herobids_deploy_key.pub"`. The `file()` function in Terraform cannot resolve `~` outside the operator's local machine.

**Root cause:** The `staging.tfvars` file uses `~/.ssh/herobids_deploy_key.pub` for `ssh_public_key_path`. This works on the operator's machine where `~` expands to the home directory. On the server, `~` resolves to `/root` but the `file()` function doesn't expand `~` — it treats it as a literal path segment.

**Fix:** When uploading `staging.tfvars` to the server (via `setup-autoscale-env.sh`), the `ssh_public_key_path` should use an absolute path under `/etc/herobids/` (`/etc/herobids/herobids_deploy_key.pub`). The operator must also upload the public key file to the server. Both are now handled by `setup-autoscale-env.sh`.

**Why not `/root`:** The autoscale units run with `ProtectHome=true`, which hides `/root` from them. A key under `/root/.ssh` fails inside the unit even though it's there. Keep server-side keys in `/etc/herobids`.

---

## 15. `set -a` required when sourcing env files in shell scripts

**Symptom:** Running `source /etc/herobids/autoscale.env` in a script, then calling a Terraform or autoscale command, fails with "missing environment variables" even though the file contains the correct values.

**Root cause:** `source` sets variables in the current shell, but does not export them to child processes. Terraform and the autoscale scripts run as child processes and cannot see the sourced variables. The systemd `EnvironmentFile=` directive handles this automatically, but manual shell invocations don't.

**Fix:** Wrap the source with `set -a` / `set +a`:
```bash
set -a
source /etc/herobids/autoscale.env
set +a
```

`set -a` marks all subsequent variable assignments for export. This is already used in `setup-autoscale-env.sh`, `setup-nomad.sh`, and `migrate-backend-to-s3.sh`.

---

## 16. `_ssh_opts.sh` resolved the wrong deploy key for production

**Date:** 2026-10-07
**Environment:** Production

**Symptom:** Scripts that source `scripts/_ssh_opts.sh` and rely on its SSH
key auto-detection (`reset.sh`, `reset-and-run.sh`, `setup-nomad.sh`, etc.)
silently used the **staging** deploy key (`~/.ssh/herobids_deploy_key`) when
run with `--env production`, instead of `~/.ssh/herobids_deploy_key_prod`.
No error was raised — the staging key happened to also authenticate against
the production server, so this went unnoticed until a script that depended on
key *identity* (not just connectivity) was affected.

**Root cause:** `resolve_ssh_key()`'s fallback order checked the generic
`terraform.tfvars` (which has `ssh_public_key_path =
"~/.ssh/herobids_deploy_key.pub"`, the staging key) *before*
`${HEROBIDS_ENV}.tfvars`. Since `terraform.tfvars` exists in this repo and
resolved successfully, the function never reached step 3
(`production.tfvars`'s `herobids_deploy_key_prod`).

**Fix:** Swapped the precedence — `resolve_ssh_key()` now checks
`${HEROBIDS_ENV}.tfvars` first, falling back to `terraform.tfvars` only if no
environment-specific tfvars file exists.

**Files changed:** `scripts/_ssh_opts.sh`

**How to verify the fix for yourself:**
```sh
env -u HEROBIDS_SSH_KEY bash -c '
  source scripts/_ssh_opts.sh
  parse_env_flag --env production
  echo "$HEROBIDS_SSH_KEY"   # expect .../herobids_deploy_key_prod
'
```

**See also:** `../runbooks/production-notes.md` § 2.

---

## 17. Reprovisioning production hit a stale/partial database — migrate failed with no readable error

**Date:** 2026-10-07
**Environment:** Production

**Symptom:** `infra/hetzner/scripts/provision.sh` and
`infra/hetzner/scripts/setup-nomad.sh --env production` completed
successfully, but the deploy's `migrate` container exited 1 with no useful
error — `docker logs herobids-migrate-1` and `docker compose run --rm
migrate` both showed only drizzle-kit's progress spinner
(`[⣷] applying migrations...`) followed by `ELIFECYCLE Command failed with
exit code 1`, swallowing the actual Postgres error.

**Root cause:** The production Postgres volume was not actually empty — it
held 65 previously-applied migrations from an earlier deploy attempt, while
the repo had progressed to 74 migration files. The next unapplied migration
(`0065_add_skills_slug.sql`) backfills a new `slug` column from
`author_id`/`users.username`, then enforces a unique index and `NOT NULL` —
exactly the kind of migration that fails against real/stale data (orphaned
`author_id`, slug collisions, null names) but would never fail against an
empty database. drizzle-kit's CLI output doesn't surface the underlying SQL
error in this spinner mode, which made this look like a code/migration bug
rather than a data-state issue.

**Fix:** Confirmed via `select id, hash, created_at from
drizzle.__drizzle_migrations order by created_at desc` that the DB was
mid-migration, then confirmed (with the operator) that the two existing
accounts in that database were both operator-created test/seed accounts, not
real users. Ran `reset-and-run.sh`, which wipes the Postgres volume and runs
all 74 migrations fresh — they applied cleanly, confirming the migrations
themselves were correct and the original failure was purely data-dependent.

**Takeaway:** When a migration fails during a reprovision/redeploy (not a
first-time provision), always check how far the target database's migration
history actually got before assuming the migration file is broken. See
`../runbooks/production-notes.md` § 6 for the diagnostic steps.

**Files/docs changed:** none (no code bug) — documented in
`production-notes.md` and this entry.

---

## 18. Herobids production has a hard runtime dependency on a Traderton production boundary that doesn't exist yet

**Date:** 2026-10-07
**Environment:** Production

**Symptom:** After fixing lesson #17 and getting herobids production fully
healthy (API, worker, Postgres, Redis all up, `/health` → 200), the
remaining step of `reset-and-run.sh` — provisioning a venue connection via
`quick-setup-remote.sh` — failed with 3 retries of `HTTP 503`.

**Root cause:** `.env.production`'s `TRADERTON_BOUNDARY_URL=https://api.traderton.com`
points at a hostname with **no DNS record at all**. Confirmed with `dig
+short api.traderton.com` (empty) and a direct `curl` (`exit=6`, "Could not
resolve host") from both the production server and an unrelated machine.
Cross-checking the Traderton repo's own `infra/hetzner/` showed only
`staging.tfvars` exists — Traderton has never had a production deployment.
The API logs confirmed the failure was a `transport_error` calling the
external `traderton` backend, not an application-level validation error.

**Why this wasn't caught earlier:** `infra/hetzner/docs/setup.md` Phase 0
lists `https://api.traderton.com/health/ready` as one of two interchangeable
preconditions to check ("`.../api.staging.traderton.com/...` or
`.../api.traderton.com/...`"), which reads as if either is equally likely to
already exist. It should instead flag that the production boundary must be
explicitly provisioned first if it doesn't exist.

**Fix:** Not a herobids bug — standing up Traderton production (server, DNS,
boundary HMAC credentials matching herobids's `TRADERTON_BOUNDARY_*` env
vars) is a prerequisite, tracked separately. herobids production itself does
not require Traderton to be reachable at boot — only venue-connection
provisioning and trading-capable agent actions do.

**Files changed:** `docs/setup.md` (Phase 0 wording), new
`runbooks/production-notes.md` § 5.
## 19. Docs claimed production used the `10.1` range; Terraform defaults made it `10.0.0.0/16`

**Date:** 2026-10-07
**Environment:** Production

**Symptom:** The production worker could not reach Nomad. From inside
`herobids-worker-1`, a `wget` of the Nomad leader endpoint at the `10.1.x`
control-plane address timed out, and the worker logged
`runtime.reconcile_failed` ("This operation was aborted") every 60 seconds.
No agent could launch.

**Root cause:** `.env.production` had `NOMAD_ADDR`, `SHARED_REDIS_HOST` and
`SHARED_POSTGRES_HOST` pointing at the `10.1.x` control-plane IP, but the
control plane's real private IP is `10.0.0.2`. `production.tfvars` never set
`network_ip_range` / `subnet_ip_range`, so the `variables.tf` defaults
(`10.0.0.0/16` / `10.0.0.0/24`) applied. The docs (README network table,
`production-notes.md`, `setup-auto-scaling.md`, the tfvars examples) all
described an *intended* `10.1` production range that was never provisioned,
and the operator filled in `.env.production` from those docs instead of from
`terraform output`.

**Why this wasn't caught earlier:** Nothing checked the env file against
Terraform — `deploy.sh` and `setup-nomad.sh` uploaded `.env.<env>` as-is, so a
wrong private IP only surfaced at runtime as a Nomad timeout.

**Fix:** Keep production on `10.0.0.0/16` (renumbering would replace the
network and strand the control plane's first-boot UFW rules). Make the state
explicit instead of implied:
- Set `network_ip_range` / `subnet_ip_range` explicitly in `production.tfvars`
  (confirmed a no-op plan).
- Add a fail-fast guard in `deploy.sh` (`check_private_ip_vars`) that refuses
  to upload an env file whose `NOMAD_ADDR` / `SHARED_REDIS_HOST` /
  `SHARED_POSTGRES_HOST` host doesn't match
  `terraform output -raw control_plane_private_ip` (warn-and-continue when
  Terraform can't be read).
- Correct every doc to the real `10.0.0.0/16` and point readers at
  `terraform output` for the control-plane IP.

Lessons #1 and #11 discuss the `10.1` prefix generically (private-IP regex
selection) and are left as-is.

**Files changed:** `.env.production`, `production.tfvars`, `staging.tfvars`,
`deploy.sh`, `.env.environment.example`, `README.md`,
`runbooks/production-notes.md`, `auto-scaling/setup-auto-scaling.md`,
`runbooks/reprovision-runbook.md`, `environment.tfvars.example`,
`terraform.tfvars.example`. See
`docs/bug-reports/2026/10/07/001-production-env-points-at-wrong-control-plane-private-ip.md`.

## 20. Existing control planes never receive cloud-init changes (`ignore_changes = [user_data]`)

**Date:** 2026-10-07
**Environment:** Production (staging had drifted too)

**Symptom:** Production `nomad server members` showed `172.17.0.1` (docker0) and
the agent node stayed `down`. The Docker-bridge → Nomad UFW rules had also been
missing until they were added by hand.

**Root cause:** The committed `cloud-init.yaml` was already correct
(`__PRIVATE_IP__` + `nomad-private-ip.service`, bridge UFW rules). But the
production control plane was created from older `user_data`, and
`hcloud_server.default` has `lifecycle { ignore_changes = [user_data] }`, so
Terraform never sends newer cloud-init to an existing server. Its `nomad.hcl`
still had `{{ GetPrivateIP }}` (lesson #1) and the unit was not installed.
Staging had been hand-patched to a literal `10.0.0.2`, also without the unit.

**Fix:** Deploy-time convergence. `deploy.sh` step 3 runs
`scripts/setup-control-plane.sh`, which uploads and runs
`scripts/converge-control-plane.sh` on the control plane. It installs the unit
and a `nomad.service` drop-in, rewrites `{{ GetPrivateIP }}` to `__PRIVATE_IP__`
and lets the unit substitute the real IP, re-asserts the UFW rules, and restarts
Nomad only if config or units changed. It never touches `/opt/nomad/data`. Keep it
in sync with `cloud-init.yaml` (a test compares the unit content and bridge subnet).

**Gotchas seen on production rollout:**
- After the advertise change, a leader was elected at `10.0.0.2:4647`, but the
  Raft configuration still lists the server ID at `172.17.0.1:4647`. Nomad logs
  `failed to reconcile member ... need at least one voter` every ~10s. A single
  voter still elects itself, so the cluster works. Fixing the stored address needs
  `peers.json` recovery, which is an operator decision.
- The already-joined agent client had cached `172.17.0.1:4647` and did not fall
  back to its configured `servers`. It only became `ready` after
  `systemctl restart nomad` on the agent node.

**Files changed:** `scripts/converge-control-plane.sh`,
`scripts/setup-control-plane.sh`, `deploy.sh`,
`scripts/tests/test-converge-control-plane.sh`, `cloud-init.yaml` (sync comment),
`runbooks/reprovision-runbook.md`, `README.md`. See
`docs/bug-reports/2026/10/07/002-*` and `003-*`.

## 21. One shared `.terraform/` data dir across staging and production

**Date:** 2026-10-08
**Environment:** Operator machine (both envs); control plane exposed in principle

**Symptom:** `deploy.sh --env staging` read stale production-keyed state (bug
001), then, after that fix, aborted at step 3 with `Currently selected
workspace "production" does not exist` (bug 005).

**Root cause:** Every script shared `infra/hetzner/.terraform/`, which holds
both the S3 backend key and the selected workspace.
- The key is fixed at `terraform init`. `workspace select` only picks the
  `env:/<ws>/` prefix under that key, so select alone never switches env.
- `init` checks the *currently selected* workspace against the new key, so
  re-initing the shared dir with the other env's selection aborts.
- `provision.sh` selected/created the workspace *before* init, so it acted on
  the last-init'ed key and created cross-keyed objects
  (`env:/staging/herobids/production/...`).
- The bug 001 fix only "worked" because one of those cross-keyed objects still
  existed. Deleting it (bug 001's own follow-up) exposed bug 005. Fix + cleanup
  were each fine alone.

**Fix:** Every script runs Terraform in a per-env data dir,
`TF_DATA_DIR=.terraform-envs/<env>` (control plane:
`${TERRAFORM_DIR}/.terraform-envs/<env>`), inits before any workspace command,
and unsets inherited `TF_WORKSPACE` / `TF_CLI_ARGS*`. Manual sessions use the
same dir.

**Rules that fall out of it:**
- Init first, in the env's own data dir, then `workspace select`.
- Read-only paths (`terraform_output`, `destroy.sh`) never `workspace new`.
- `terraform output` against a missing workspace **writes** an empty state
  object to S3. Never probe the backend with made-up workspace names
  (`TF_WORKSPACE=nonexistent terraform output` created
  `env:/nonexistent/herobids/staging/terraform.tfstate` during this
  investigation).
- Don't name a shell variable `TF_CLI_ARGS`; Terraform reads it from the env.
- When a fix and a state cleanup land together, re-verify after the cleanup.

**Files changed:** `scripts/_ssh_opts.sh`, `scripts/provision.sh`,
`scripts/destroy.sh`, `scripts/scale-common.sh`, `cloud-init.yaml`,
`scripts/setup-control-plane.sh`, tests, `README.md`, runbooks. See
`docs/bug-reports/2026/10/08/001-*`, `005-*`, `006-*`. traderton had the same
bug: its `docs/bug-reports/2026/10/08/001-*`.

## 22. A hand-set agent image pin went stale and nothing said so
**Date:** 2026-11-17
**Environment:** Staging (production has the same pin and the same gap)
**Symptom:** The staging `job-searcher` agent searched far less than its skill
allows, never created the skill's state files, and failed `edit_file` /
`read_file_lines` with "unknown tool". The worker and API ran v0.10.1.
**Root cause:** `NOMAD_AGENT_IMAGE` was pinned to `sha-b317176e` (2026-11-12) for the
sandbox rollout and never moved. Deploys (`push.sh`) update the worker and API only,
so agents ran an image 78 commits behind: without the durable-tool-result fix (bug
`2026/11/14/002`), the file tools, or the run-status hint (config enabled, ignored by
the old image). Nothing compared the pin with the deployed commit.
**Fix:** Keep the pin (it gates a security boundary and gives one-value rollback) and
make it impossible to miss and quick to fix: `scripts/check-agent-image-pin.sh` prints a
bold banner at the end of `push.sh`, `maintenance-restart.sh` and `deploy.sh`, and the
banner contains the command to run, `scripts/release-agent-image.sh --env <env>`. That
script checks CI published the image, probes it on a live agent node
(`probe-agent-image.sh`, sandbox rows K0 to K7, previously a manual checklist), moves the
pin, recreates the worker and offers to relaunch running agents. Same on both
environments. The check is one `git` comparison, so it costs the same at 10 agents or
10,000; relaunching is serial (`maintenance-restart.sh`) and will need a rolling
controller at that size. See `deploy.md`, "Agent image pin".
**Rules that fall out of it:**
- A value set by hand and forgotten needs a check that compares it with what moved.
- A "re-probe before moving the pin" rule is not a reminder. A banner that carries the
  exact command, backed by a script that runs the probe, is.
- `docker compose restart <service>` does not re-read `env_file`. After changing `.env`,
  use `up -d --force-recreate --no-deps <service>`. (Earlier docs said `restart`.)
- Every process that reads a pin at startup must be recreated when it moves. The API reads
  `NOMAD_AGENT_IMAGE` too (the target of the agent Update action, compared by equality), so
  `release-agent-image.sh` recreates the worker and the API together (2026-12-01). A worker-only
  recreate left agents on the new image offered a downgrade to the old pin.
- Agents on an older image than the worker is by design (agents change image only on
  relaunch). It must be visible, and the protocol must tolerate it.
**Files changed:** `scripts/check-agent-image-pin.sh`, `scripts/release-agent-image.sh`,
`scripts/probe-agent-image.sh`, `scripts/push.sh`, `scripts/maintenance-restart.sh`,
`deploy.sh`, `.env.environment.example`, `deploy.md`. See `docs/bug-reports/2026/11/17/001-*`.

## 23. Tearing down staging (2026-12-05): autoscaler, staging-only backups, a unit that Docker requires

**Date:** 2026-12-05
**Environment:** Staging (teardown); two of the traps were live on production
**Symptom:** Staging (herobids + traderton) was destroyed on purpose to save cost.
Planning the teardown found four traps that would each have hurt, two of them on production.
**Root cause:**
- **The control-plane autoscaler keeps running during a destroy.** `nomad-autoscale`,
  `nomad-scale-in` and `nomad-placement-failure-watcher` (each with a `.timer`) run terraform
  on the control plane against the same S3 state. A scale-out mid-destroy can create nodes
  that the destroy then orphans, or hold the state lock. Stop and disable the three timers
  and services on the control plane, and confirm no terraform process is running, before
  `destroy.sh`.
- **Traderton's backup units were hard-coded to staging.** Host marker, `.env.staging`, the
  restic tag, alert sender and every unit path pointed at `/opt/traderton/staging`. On the
  production host that path does not exist, so every unit failed with `203/EXEC` and
  production had never taken a backup, unnoticed. The env is now derived from the host marker
  and the unit files are templates rendered per env. Anything installed by a shared deploy
  script must not contain an env name.
- **The nightly backup job used `docker compose` under systemd, which fails.** Compose
  interpolates variables such as `BOUNDARY_IMAGE` from the invoking shell. Under systemd that
  shell has none of them, so `docker compose` errors out even though the same command works
  in a login shell. A job run by systemd must not depend on the operator's environment: pass
  an env file explicitly or avoid compose (the backup now uploads to S3 through a pinned
  `aws-cli` image).
- **A systemd unit that `docker.service` `Requires=` must never point at a path that may not
  exist.** `traderton-data.service` (required by Docker through a drop-in) ran
  `/opt/traderton/staging/mount-data.sh`. On production it failed on every trigger. Docker was
  only up because it started before the unit was installed, so the next reboot would very
  likely have kept Docker, and the whole stack, down. Treat a hard `Requires=` on Docker as a
  boot-critical dependency: test it by rendering the unit for every env and checking the path
  exists, and use `nofail` or `Wants=` unless the dependency is truly mandatory.
**Rules that fall out of it:**
- Before any destroy, stop whatever else can write to the same state (autoscaler timers, CI,
  a second operator), then check the lock.
- Run a destructive script once with stdin closed (`</dev/null`). The typed confirmation then
  cannot be answered and the run stops after the `plan -destroy` preview, which is a safe
  preview-only run. Read the preview before running it for real.
- Verify off-repo artifacts still exist before approving a destroy. Here that was the file with
  the staging user emails, kept outside both repos with mode 600. If it is gone, stop.
- A teardown plan should list what is kept so the environment can be re-created: tfvars, env
  files, workspace and state keys (see `recreate-staging.md`).
- With no pre-production environment, a forgotten `--env` on a destructive script is the
  likeliest way to wipe production, so `reset.sh`, `reset-and-run.sh` and `destroy.sh` now
  require an explicit env (`require_explicit_env` in `_ssh_opts.sh`).
**Files changed:** `scripts/_ssh_opts.sh`, `scripts/reset.sh`, `scripts/reset-and-run.sh`,
`scripts/destroy.sh`, `scripts/tests/test-require-explicit-env.sh`,
`docs/runbooks/recreate-staging.md`, `docs/runbooks/production-notes.md`. Traderton side: the
backup scripts, unit templates, `deploy-on-host.sh` and `destroy.sh` in the traderton repo. See
`docs/features/2026/12/05/001-staging-teardown-production-only/001-plan.md`.
