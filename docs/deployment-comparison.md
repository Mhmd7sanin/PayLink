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
| **Main risk** | Single host: a disk/host failure or an exhausted machine takes the whole stack down; secrets live in `.env`; scaling is manual | Operational complexity: wrong resource limits, ingress or probes cause outages; needs a real cluster owner | Vendor lock-in and rising cost; limited network control; provider outages are outside your hands | Everything is manual and drifts: OS updates, TLS, backups, monitoring, restarts |
| **Mitigating it** | Backups of the Postgres volume, pinned images, CI deploy/health/rollback gate, env-injected secrets | Managed control plane + probes/limits reviewed, GitOps, managed DB/broker with backups | Start small, keep the app provider-neutral (pure env config), revisit when cost grows | systemd units with restart limits, unattended upgrades, external backups |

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

1. Lint → tests with coverage (Postgres + RabbitMQ services) → the domain
   coverage gate (> 70%, read from the same run's lcov) → Docker build.
2. On `main`: deploy the full Compose stack (app + both workers) →
   health-check `GET /health` (60 × 5 s) → check both worker containers are
   running → on any failure, rollback (tear the stack down, print the logs,
   fail the run) → on success, tear down.

The rollback step is a real `if: failure()` path in the workflow; a green run
never executes it, so it is exercised only when a deployment actually fails.
