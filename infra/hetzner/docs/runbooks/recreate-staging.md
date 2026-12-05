# Re-create Staging Runbook

**Status:** operator runbook
**Scope:** bring the staging stack (traderton boundary + herobids) up from nothing.
Use it when staging does not exist (check with `dig +short staging.openaidom.com`), or when you
want to rehearse infrastructure changes (Terraform, cloud-init, autoscaler) before touching production.
**Related:** `reprovision-runbook.md` (the ordered herobids steps, referenced below),
`production-notes.md` (staging and production differences).

A re-created staging starts **empty**: no users, agents, connections or history.
It costs a few euros per day while it is up; tear it down again when you are done.

Staging is the only environment the guarded test scripts accept
(`scripts/shell/tests/_require-staging.sh`). They exit 3 and point here (`run-extra-tests.sh` skips tier 6 instead) when
`dig +short staging.openaidom.com` is empty or `https://staging.openaidom.com/health`
is not 200, and exit 2 for any target outside the allowlist (localhost, staging hosts), including production.

## 0. Preconditions

These are gitignored local files that must survive a teardown so staging stays re-creatable (after a
teardown, the Terraform state is empty). Check they exist before starting.

herobids (`infra/hetzner`):
- `staging.tfvars`, `.env.staging`, `.env.backend` (S3 backend creds)
- `.env.eval.staging`, `.env.ops.staging` (repo root) if you run the eval or ops tests
- S3 state key `herobids/staging/terraform.tfstate` and its `staging` workspace

traderton (`/Users/chinomso.ikwuagwu/dev_ai/traderton/infra/hetzner`):
- `staging.tfvars`, `.env.staging`, `.env.terraform`
- S3 state key `traderton/staging/terraform.tfstate` and its `staging` workspace

Never run `terraform workspace new`, or `output`/`init` against an invented workspace. If a
workspace is missing, stop and ask (shared S3 backend, see `AGENTS.md`). Always
run Terraform with `TF_DATA_DIR=.terraform-envs/staging`; the scripts below already do this.

## 1. Generate fresh staging secrets

Do this before editing the env files. Staging must not share secrets with production,
or a leaked staging secret unlocks production too.

- Herobids `.env.staging`: new `AUTH_JWT_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`,
  `TELEGRAM_WEBHOOK_SECRET`, `TRADERTON_BOUNDARY_HMAC_SECRET` and `VAPID_PRIVATE_KEY`
  (with its matching public key in the staging config).
  ```sh
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  npx web-push generate-vapid-keys   # VAPID pair
  ```
- Traderton `.env.staging`: `BOUNDARY_SIGNING_SECRET` must equal herobids'
  `TRADERTON_BOUNDARY_HMAC_SECRET` (same key id `herobids-k1`, same consumer id). Generate
  one value and put it in both files. It must differ from the production value.
- Traderton `.env.backup.staging`: its own backup-only AWS key; see step 2.
- Staging test-mode keys: Stripe test and Creem `creem_test_*` keys, never the live keys.

Templates: `infra/hetzner/.env.environment.example` (herobids) and, in the traderton repo,
`infra/hetzner/.env.environment.example` and `infra/hetzner/.env.backup.environment.example`.

## 2. Traderton first (herobids staging depends on it)

From the traderton repo, `infra/hetzner`:

```sh
cd /Users/chinomso.ikwuagwu/dev_ai/traderton/infra/hetzner
bash plan-apply.sh --env staging --backend-env-file .env.terraform
```

1. `plan-apply.sh --env staging` selects `staging.tfvars`, the existing `staging`
   workspace and key `traderton/staging/terraform.tfstate`. Read the plan, then confirm.
2. Create `.env.backup.staging` from `.env.backup.environment.example`.
   `BACKUP_S3_URI` must be lowercase `s3://` and end with `/staging` (for example
   `s3://<bucket>/traderton/staging`); the deploy refuses a URI for another environment.
   Use the backup-only IAM user described in the traderton repo's `infra/hetzner/docs/restore-backup.md`
   (not the Terraform-state credentials). The bucket lifecycle rule handles retention.
3. DNS: point A records for `api.staging.traderton.com` and `staging.traderton.com` at the new
   server IP (`terraform output -raw public_ip` in the staging data dir, or the Hetzner console).
4. Deploy:
   ```sh
   bash scripts/deploy.sh --env staging
   ```
5. Check health:
   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' https://api.staging.traderton.com/health/ready   # expect 200
   ```

## 3. Herobids

From `/Users/chinomso.ikwuagwu/dev_ai/herobids`:

1. Provision, either way:
   ```sh
   infra/hetzner/scripts/provision-staging.sh --backend-env-file infra/hetzner/.env.backend            # plan only
   infra/hetzner/scripts/provision-staging.sh --backend-env-file infra/hetzner/.env.backend --apply    # after reviewing the plan
   ```
   or
   ```sh
   infra/hetzner/scripts/provision.sh --env staging \
     --var-file infra/hetzner/staging.tfvars --backend-env-file infra/hetzner/.env.backend
   ```
   `agent_node_count` in `staging.tfvars` must be `>= 1`.
2. Clear the stale Nomad token so `setup-nomad.sh` bootstraps the new cluster instead of reusing a dead one
   (tokens are per environment; check which file holds which before editing):
   ```sh
   sed -i.bak 's|^NOMAD_TOKEN=.*|NOMAD_TOKEN=|' infra/hetzner/.env.staging && rm infra/hetzner/.env.staging.bak   # works on macOS and Linux
   ```
   Only `.env.staging` holds the token: `.env.backend` is shared by staging and production
   and does not carry a Nomad token (see `.env.backend.example`), so leave it alone.
3. Bootstrap Nomad (ACLs and the `herobids-agents` namespace):
   ```sh
   infra/hetzner/scripts/setup-nomad.sh --env staging \
     --env-file infra/hetzner/.env.staging --backend-env-file infra/hetzner/.env.backend
   ```
4. Deploy:
   ```sh
   infra/hetzner/deploy.sh --env staging --env-file infra/hetzner/.env.staging \
     --backend-env-file infra/hetzner/.env.backend
   ```
5. DNS: an A record for `staging.openaidom.com` pointing at the new control plane IP
   (`terraform_output -raw server_ipv4` with `HEROBIDS_ENV=staging`, or the Hetzner console).
6. Smoke test:
   ```sh
   infra/hetzner/scripts/smoke-test.sh --env staging
   ```
   The remaining ordered checks (private NIC, worker to Nomad reachability, agents) are in
   `reprovision-runbook.md` steps 4, 6a and 9.

## 4. Re-register external integrations

Each of these points at `staging.openaidom.com` and must be set again for the new stack:

- Telegram: the worker calls `setWebhook` on start from the configured webhook URL and
  `TELEGRAM_WEBHOOK_SECRET`. After the deploy, confirm with the bot's `getWebhookInfo`.
  Users must send `/start` to the staging bot again.
- Stripe test mode and Creem test mode: add webhook endpoints
  `https://staging.openaidom.com/api/billing/webhook/stripe` and
  `https://staging.openaidom.com/api/billing/webhook/creem`, then copy the new signing secrets
  into `STRIPE_WEBHOOK_SECRET` / `CREEM_WEBHOOK_SECRET` in `.env.staging` and redeploy.
- Google OAuth: add the staging redirect URIs to the OAuth client. Leave the production URIs alone.

## 5. Verify

```sh
dig +short staging.openaidom.com
curl -s -o /dev/null -w '%{http_code}\n' https://staging.openaidom.com/health   # expect 200
scripts/shell/tests/caddy-routing-smoke-test.sh https://staging.openaidom.com
```

Billing smoke tests use staging test keys:
- `scripts/shell/tests/billing-webhook-smoke-test.sh` runs against a local stack
  (dummy `creem_test_*` key, no real Creem call).
- `scripts/shell/tests/billing-creem-cancel-upgrade-smoke-test.sh` is manual. It needs a real
  `creem_test_*` key and a test-mode subscription id (`EXTERNAL_SUBSCRIPTION_ID`).
- Neither can run against production (`NODE_ENV=production` refuses mock billing).

Because staging starts empty, create the test user and agents again
(`infra/hetzner/scripts/seed-admin.sh --env staging`, then the flows in `reprovision-runbook.md` steps 7 to 8).
Run `reset-and-run.sh` only with an explicit `--env staging`: it is destructive.
