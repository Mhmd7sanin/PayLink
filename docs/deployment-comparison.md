# Deployment comparison

What PayLink needs to run: the API + static UI (Node 22), PostgreSQL 16,
RabbitMQ, two background workers, and three biller mock servers. This document
compares the realistic options and why the repo ships what it ships.

| | **Docker Compose (chosen)** | **Kubernetes** | **PaaS (Render / Fly.io / Railway)** | **Bare VM + systemd/PM2** |
|---|---|---|---|---|
| Setup effort | One file, `docker compose up` | Manifests/Helm, cluster, ingress, certs | Connect repo, add a managed DB + broker | Install Node, Postgres, RabbitMQ by hand |
| Local & CI parity | Exact same command locally and in CI | Needs a cluster even for demo | Local run differs from deploy | Diverges quickly |
| Cost | Free (own machine) | Cluster cost or a cloud control plane | Small monthly cost, DB/broker billed | VM cost only |
| Scaling | Manual (`--scale app=3`) | Horizontal by design | Horizontal via plan | Manual, painful |
| High availability | None by default (one host) | Pods across nodes | Provider-managed | Whatever you build |
| Rollback | `docker compose down` + redeploy previous image | `kubectl rollout undo` | One-click previous deploy | Re-deploy previous git tag |
| Secrets | `.env` (git-ignored) or env injection | Secrets/SealedSecrets | Dashboard secrets | systemd EnvironmentFile |
| Stateful data | Named volumes on one host | PersistentVolumes | Managed DB add-on | Local Postgres |
| Learning value for the project | Shows the whole topology explicitly | Real but heavy for a course demo | Hides the topology | Least reproducible |

## Decision

**Docker Compose is the deployment for this project** (and for the demo):

- It reproduces the whole topology (app, DB, broker, workers, mocks) in one
  command on any machine, which is what graders and teammates need.
- The pipeline proves deployment for real: on `main`, CI boots the full Compose
  stack, waits for `/health`, and rolls the stack back (tears it down and fails
  the run with the app logs) if the deployment never becomes healthy.
- Nothing in the app assumes Compose: configuration is pure environment
  variables, so the same image runs under Kubernetes or a PaaS unchanged.

For a real production deployment we would choose **Kubernetes** (or a managed
equivalent): the workers and the API scale independently, `rollout undo` is a
true rollback, and PostgreSQL/RabbitMQ become managed services with backups.
The PaaS option is the pragmatic middle ground for a small team, and a bare VM
is only reasonable when Compose is unavailable.

## What is proven in CI (`.github/workflows/ci.yml`)

1. Lint → tests with coverage (Postgres + RabbitMQ services) → Docker build.
2. On `main`: deploy the Compose stack → health-check `GET /health` (60 × 5 s)
   → on failure, rollback by tearing the stack down and printing the app logs
   → on success, tear down.
