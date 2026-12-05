# Herobids useful commands

> **Staging is not provisioned (torn down 2026-12-05).** Every staging IP, hostname and `--env staging` example below is **stale** and kept only as a reference for when staging is re-created ([recreate-staging.md](../../infra/hetzner/docs/runbooks/recreate-staging.md); a new server gets a new IP). Production is the only running environment. `reset.sh`, `reset-and-run.sh` and `destroy.sh` require an explicit `--env`.

production 
- ip = 167.233.213.107
- previous agent image commit sha = b317176e94386bf6f6ac230724cfef730fa6ec37

staging (STALE: not provisioned since 2026-12-05)
- ip = 138.199.172.202 (stale, server destroyed)
- previous agent image commit sha = 4a71f8e97fbdaa68fafb5a99f6c951b9d93d204

## local

Run from the herobids repo root. Traderton is a sibling checkout (`../traderton`).

```sh
cd ../traderton
docker compose up -d --build boundary
curl -s localhost:8080/health/ready
```

```sh
export NPM_TOKEN="$(grep -E '^//npm\.pkg\.github\.com/:_authToken=' "$HOME/.npmrc" | head -1 | cut -d= -f2-)"
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml -f docker/xstack.override.yml up -d --build api worker
```

```sh
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml -f docker/xstack.override.yml ps
docker compose -f docker-compose.yaml -f docker-compose.dev.yaml -f docker/xstack.override.yml logs --tail=100 worker
```

```sh
infra/hetzner/scripts/setup-env.sh --env staging --file infra/hetzner/.env.staging
```

```sh
infra/hetzner/scripts/push.sh --env staging
```

When infra/autoscaler/control-plane config or .env changed
```sh
infra/hetzner/deploy.sh --env staging 138.199.172.202 --env-file infra/hetzner/.env.staging  
infra/hetzner/deploy.sh --env production 167.233.213.107 --env-file infra/hetzner/.env.production
```

Agent images are not automatically updated. You have to: 
```sh
infra/hetzner/scripts/release-agent-image.sh --env staging
```

Run both herobids and the external trading service it depends

```sh
cd /Users/chinomso.ikwuagwu/dev_ai/herobids
POSTGRES_HOST_PORT=5434 REDIS_HOST_PORT=6382 \
TRADERTON_POSTGRES_HOST_PORT=5435 TRADERTON_REDIS_HOST_PORT=6381 \
scripts/shell/run/reset-and-run-xstack.sh
```

Test Stripe checkout + webhooks locally — see [stripe-local-webhook-testing.md](./stripe-local-webhook-testing.md)
```sh
scripts/shell/run/dev-with-stripe-webhook.sh
```

Tag release the specified version, updating changelog and package.json

```sh
cd /Users/chinomso.ikwuagwu/dev_ai/herobids
POSTGRES_HOST_PORT=5434 REDIS_HOST_PORT=6382 \
TRADERTON_POSTGRES_HOST_PORT=5435 TRADERTON_REDIS_HOST_PORT=6381 \
scripts/shell/ops/release.sh <version> --all
```

```sh
cd /Users/chinomso.ikwuagwu/dev_ai/herobids
POSTGRES_HOST_PORT=5434 REDIS_HOST_PORT=6382 \
TRADERTON_POSTGRES_HOST_PORT=5435 TRADERTON_REDIS_HOST_PORT=6381 \
scripts/shell/ops/release-xstack.sh --tv <traderton-version> --hv <herobids-version>
```
Refresh the browser versions in `config/browser-profiles.yaml` (the worker warns at startup when it is stale; see [configuration.md](../tech/configuration.md#configbrowser-profilesyaml))
```sh
pnpm --filter @herobids/scripts run update-browser-profiles                          # refresh and write the file
pnpm --filter @herobids/scripts run update-browser-profiles -- --check               # no write; exit 1 if out of date
pnpm --filter @herobids/scripts run update-browser-profiles -- --dry-run             # print the result
pnpm --filter @herobids/scripts run update-browser-profiles -- --safari-version <x.y> # also update Safari profiles
```
Restart the worker afterwards; agents pick the new identity up on their next relaunch or update.

## staging|production

> Staging examples in this section are stale (staging is not provisioned since 2026-12-05). The production examples still apply.

ssh into remote server
```sh
ssh -i ~/.ssh/herobids_deploy_key root@138.199.172.202 \
  'curl https://api.staging.traderton.com/health/ready'
```

> **SSH key warning:** `infra/hetzner/scripts/_ssh_opts.sh` picks the SSH key when it is sourced, and defaults to production. If you source it yourself to run ad-hoc `ssh`, set `HEROBIDS_ENV=staging` before sourcing. Setting it afterwards keeps the production key, and staging rejects it with `Permission denied (publickey,password)`. Scripts that take `--env` are not affected, because `parse_env_flag` re-resolves the key.
>
> ```sh
> export HEROBIDS_ENV=staging
> source infra/hetzner/scripts/_ssh_opts.sh
> ssh ${SSH_OPTS} root@138.199.172.202 'hostname'
> ```

```sh
ssh -i ~/.ssh/herobids_deploy_key root@138.199.172.202 "ls -d /opt/herobids/infra/hetzner/.terraform-envs/staging 2>&1 && echo 'exists' || echo 'not yet'"
```

```sh
infra/hetzner/scripts/reset-and-run.sh --env staging <staging-ip> --env-file .env.ops.staging
```

- DEPLOY_REF=origin/<branch> infra/hetzner/scripts/maintenance-restart-from-local.sh --env staging --skip-deploy --start-stopped --start-interval=30 --restart-running --include-live

- HEROBIDS_ENV=staging  scripts/shell/ops/download-eval-reports.sh

```sh
curl -v --resolve staging.openaidom.com:443:138.199.172.202 https://staging.openaidom.com
```

```sh
curl -v --resolve openaidom.com:443:167.233.213.107 https://openaidom.com
```

```sh
BASE_URL=http://localhost:8090 pnpm exec playwright test --reporter=line 2>&1 | tail -150
```

```sh
infra/hetzner/scripts/logs.sh --env production 167.233.213.107 api
ssh -i ~/.ssh/herobids_deploy_key root@167.233.213.107 'docker inspect --format "{{json .State.Health}}" herobids-api-1'
ssh -i ~/.ssh/herobids_deploy_key root@167.233.213.107 'docker exec herobids-api-1 node -e "fetch(\"http://127.0.0.1:3000/health\").then(r=>console.log(r.status)).catch(console.error)"'
```

prune docker on remote

ssh -i ~/.ssh/herobids_deploy_key root@138.199.172.202 'docker builder prune -f'

ssh -i ~/.ssh/herobids_deploy_key root@138.199.172.202 'docker image prune -f'

ssh -i ~/.ssh/herobids_deploy_key root@138.199.172.202 \
  'journalctl --disk-usage; du -sh /var/log/* 2>/dev/null | sort -h | tail -10'