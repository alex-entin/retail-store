# PlayerZero demo lab

*Last updated 2026-10-27.*

Everything for this demo lives under `garage-sale/`. Paths in this document are relative to
that directory unless stated otherwise.

A real e-commerce application, running on a real cloud, breaking in realistic ways, with
PlayerZero connected to it — so the field team can **show what good looks like and reuse it,
instead of rebuilding it per customer.**

This is the "demo environment" from the Bob/Derek 1:1 on Aug 18. Derek's framing is the one
that matters most: *"one of the things I want out of the demo environment is I want patterns
for different use cases. If we're gonna output a ticket to Jira, this is what good looks like
to us."* The environment is not the deliverable. The patterns it lets us produce are.

---

## Where it runs

The lab deploys to **AWS**, account `363437155704`, region `us-west-2`, as CDK TypeScript under
`infra/aws/cdk/`. The full detail — stacks, cost breakdown, task sizing — is in
[`infra/aws/README.md`](infra/aws/README.md).

| | |
| --- | --- |
| Storefront | https://garage-sale.field-engineering.playerzero.run |
| App | AWS `retail-store-sample-app`, pinned to published images at `1.6.2` |
| Compute | ECS on Fargate Spot, five services sized per runtime |
| Datastores | RDS MySQL, RDS PostgreSQL, DynamoDB, OpenSearch (managed); Redis and RabbitMQ as containers on one `t4g.large` host |
| Network | VPC, one NAT, ALB with TLS (ACM) and an HTTP → HTTPS redirect, Route53 |
| Logs | ECS task logs → CloudWatch; ALB access logs and VPC flow logs → S3 |
| Guardrails | AWS Budgets alarm at $300/mo; GitHub OIDC roles for CI plan/apply |
| Cost | ~$207/mo with Spot, ~$257 without |

### Not on AWS yet

The trace and log stack — the part PlayerZero actually reads — has not been ported. It was
built and proven on the earlier Azure lab (Docker Compose on one VM, see `infra/azure/`), and
lands next on the AWS observability host that already carries Redis and RabbitMQ. Until then:

- no Tempo, Loki, Grafana or Grafana MCP server on AWS, so **no PlayerZero connection to the AWS
  lab**;
- no continuous traffic — the load generator is not deployed;
- task logs go to CloudWatch rather than Loki (a Fluent Bit sidecar replaces this).

### The PlayerZero connection (Azure lab)

This is how PlayerZero was connected to the Azure lab, and the shape the AWS version will copy.
Registered in PlayerZero under Context → MCP as a remote connector:

```
URL        http://pz-demo-lab.eastus.cloudapp.azure.com:8000/mcp
Transport  Streamable HTTP
Auth       Auth Token (bearer)
Token      ssh azureuser@pz-demo-lab.eastus.cloudapp.azure.com 'grep MCP_TOKEN lab/.env'
```

60 tools reach PlayerZero. The ones that matter:

- `tempo_get-trace`, `tempo_traceql-search` — **distributed traces with span trees**, parent/child
  relationships and per-span timing. This is the signal that supports "this symptom came from
  that change."
- `query_loki_logs` and the Loki label tools — container logs, labelled by Compose service name.

---

## Picking it back up

Everything is driven from `infra/aws/cdk/`.

```bash
cd garage-sale/infra/aws/cdk
npm install
npx cdk bootstrap aws://363437155704/us-west-2   # once per account/region

# Once per account — ECS and OpenSearch need service-linked roles that CloudFormation will
# not create for you, and the first deploy fails without saying which one is missing.
aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com
aws iam create-service-linked-role --aws-service-name opensearchservice.amazonaws.com

npx cdk deploy --all --require-approval never
```

Five stacks, deployed in dependency order: `GarageSaleFoundation` (CI roles, budget, certificate),
`GarageSaleNetwork`, `GarageSaleData`, `GarageSaleObservability` (the Redis/RabbitMQ host, and
the trace/log stack next), and `GarageSaleApp` (the ECS services, which churn most). Deploy one
on its own with `npx cdk deploy GarageSaleApp`; preview with `npx cdk diff`.

```bash
npx cdk destroy --all   # tears everything down
```

The observability host has no SSH and no public address. Reach it through Session Manager —
the exact command is the `SessionCommand` output of `GarageSaleObservability`:

```bash
aws ssm start-session --target <instance-id>
```

### The Azure lab (superseded)

`infra/azure/` is the original Terraform + Docker Compose deployment, kept because it is still
the only place the full trace/log stack and PlayerZero MCP connection have run end to end.
`terraform apply` then `./deploy.sh` brings it up; `terraform destroy` removes it. See
[`infra/azure/README.md`](infra/azure/README.md).

### Running it locally

The full Compose stack — app, traffic, Jaeger, Tempo, Loki, Grafana — runs on a laptop with
the same layers `deploy.sh` uses. Run from the repo root (`.env` is gitignored):

```bash
printf 'DB_PASSWORD=%s\nGRAFANA_ADMIN_PASSWORD=%s\nMCP_TOKEN=%s\nGRAFANA_SA_TOKEN=placeholder\n' \
  "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" "$(openssl rand -hex 32)" > .env

docker compose --env-file .env -p garage-sale \
  -f site-demo/src/app/docker-compose.yml \
  -f site-demo/src/app/compose.override.yaml \
  -f site-demo/src/app/docker-compose.tracing.yml \
  -f compose/images.yml \
  -f compose/lab.yml \
  -f compose/observability.yml \
  up --detach --wait --pull missing
```

Storefront on http://localhost, Grafana on http://localhost:3000 (`admin`, password from
`.env`), Jaeger on http://localhost:16686. Swap `up …` for `down --volumes` to reset.

The MCP server is behind the `mcp` profile and is skipped; the token variables only need to
exist. To run it too, mint a Grafana service-account token into `GRAFANA_SA_TOKEN` (the steps
are in `deploy.sh`) and repeat the command with `--profile mcp`. The same rules as the VM
apply: never `--build`, never `--project-directory`.

### Layout

```
garage-sale/
  README.md                this file
  compose/
    images.yml             pin the 5 app services to published 1.6.2 images, never build
    lab.yml                storefront on :80, close OpenSearch, continuous traffic
    observability.yml      Tempo, Loki, Alloy, Grafana, the MCP server, collector fan-out
    tempo.yaml             trace storage — MCP server enabled here
    loki.yaml              log storage, bounded retention
    alloy-config.alloy     ships container logs into Loki via the Docker socket
    otel-tempo.yml         second collector config, merged over the vendored one
    grafana-datasources.yml  Tempo + Loki, provisioned at startup
  infra/aws/
    cdk/bin/garage-sale.ts   the app: account, region, sizing, useSpot, image tag
    cdk/lib/*-stack.ts       foundation, network, data, observability, app
    observability/compose.yml  what runs on the observability host (Redis, RabbitMQ)
  infra/azure/             superseded Azure lab
    main.tf, variables.tf …  the VM, network, firewall
    cloud-init.yaml        installs Docker, nothing else
    deploy.sh              sync + start + verify
  site-demo/               vendored AWS retail sample app (git subtree) — do not edit
```

The nesting is load-bearing, not cosmetic. Compose resolves relative volume paths against
the project directory — `site-demo/src/app/` — so `compose/` has to sit exactly three levels
above it, which is what `garage-sale/` provides. `deploy.sh` reproduces the same shape on the
VM under `lab/garage-sale/`. Move either directory and the mounts still "work": Docker
creates empty directories at the wrong paths and mounts those instead. (This matters for the
Compose stack — laptop and Azure lab. The AWS deployment does not mount anything from here.)

### The vendored app

`site-demo/` is a `git subtree` of
[aws-containers/retail-store-sample-app](https://github.com/aws-containers/retail-store-sample-app),
added at split commit `1a28474` with its full 981-commit history (no `--squash`). Do not edit
anything inside it — every local change belongs in `compose/` as an overlay.

It was added at the prefix `garage-sale-site-demo/` and moved here afterwards, so the
`git-subtree-dir:` trailer on the original add commit no longer matches the current path.
`git subtree pull --prefix=garage-sale/site-demo` cannot find its split point as a result.
Merge upstream with the subtree strategy option instead, which takes the prefix explicitly:

```bash
git remote add retail-store https://github.com/aws-containers/retail-store-sample-app.git
git fetch retail-store main
git merge -X subtree=garage-sale/site-demo retail-store/main
```

Bumping the app also means bumping the image tags in `compose/images.yml` **and** `imageTag`
in `infra/aws/cdk/bin/garage-sale.ts` — the pinned tag is what makes traces attributable to the
source commit in this repo.

---

## Status against the original task list

| From the Aug 18 doc | Status |
| --- | --- |
| Clone AWS demo site into the monorepo, with history | **Done** |
| Connect the PlayerZero project to this repo | **Done** |
| Deploy the site with IaC | **Done** — AWS, CDK, ECS on Fargate. (First built on Azure; see below.) |
| IaC to reset the environment after a demo | Not started |
| Support multiple simultaneous demos | Not started |
| Observability integration | **Done for Grafana on the Azure lab** (traces + logs over MCP). Not yet ported to AWS. |
| Observability: Datadog, New Relic, Dash0, Azure, custom | Not started — see the swap note below |
| SCM MCPs (GitHub, GitLab, Bitbucket, ADO) | Researched, not built. GitHub is closest. |
| Ticketing (Zendesk, Jira, ADO) | Not started |
| PZ workflow: support triage | Not started |
| PZ workflow: PR review | Not started |
| PZ workflow: product spec creation | Not started |
| Custom context (Playwright, FullStory) | Not started |
| `field-engineering-subscriptions@playerzero.ai` alias | Still open |

---

## Decisions that changed the original plan

**AWS, after a detour through Azure.** The original plan was the PlayerZero AWS account. The
first version went to Azure instead because that is where free credits were, and those credits
expired on a clock — so AWS was always the scheduled destination, not a hedge. The Azure lab
proved the Compose stack and the PlayerZero connection; AWS is where it now deploys.

**ECS on Fargate via CDK, not the vendored Terraform.** The upstream `site-demo/terraform/`
modules hardcode instance sizes, Fargate-only launch type and private-only tasks, which put
the lab at ~$365/mo with no way to change it. The CDK stacks size each service for what it
runs and allow Spot, for ~$207/mo. What is still taken from upstream is what carries the
knowledge: the published images and the environment-variable contract between the services.
The full reasoning is in [`infra/aws/README.md`](infra/aws/README.md).

**Managed where it is cheap, containers where it is not.** MySQL, PostgreSQL, DynamoDB and
OpenSearch are managed services. Redis and RabbitMQ run as containers on the observability host,
because their managed equivalents would cost ~$39/mo to tell us nothing interesting. Promoting
either later is a change of two inputs on the app stack.

**PlayerZero reads observability; we do not push telemetry to it.** This one is worth knowing
because it reverses the obvious approach. PlayerZero's OTLP ingest endpoint still exists and
still works, but the backend OTel documentation was removed in March 2026 and replaced by MCP
connectors. Pull is the product direction. So the app ships telemetry to an observability tool,
and PlayerZero reads *that* — which is also how customers actually work, since nobody
re-instruments for a vendor.

**Grafana first, because Azure cannot do the job.** Which observability backend to use looked
like a portability question and turned out to be a capability question:

| Backend | Distributed traces over MCP? |
| --- | --- |
| Grafana + Tempo | **Yes** — real span trees |
| Datadog | Yes, at GA |
| AWS X-Ray | Yes |
| **Azure Monitor** | **No** |
| New Relic | No trace tools; raw NRQL only |

Logs alone cannot support tracing a symptom back to a change. Grafana wins on being the only
free option that reaches traces — and it runs in the same Compose file, so it travels to any
cloud.

**The swap is the point.** The next observability backend added is not a nicety; it is the
proof of concept. The claim being demonstrated is that the app is a neutral source you can
point at whatever a customer already runs. One backend proves nothing about that. Adding a
second is a few lines in `compose/otel-tempo.yml`, because the collector already fans out.

---

## Things that will waste your day if you rediscover them

Each of these cost real time. They are also written into the relevant file's comments.

**AWS service-linked roles are not created on demand.** ECS and OpenSearch each need one before
CloudFormation can create a Cloud Map namespace or a VPC domain, and the failure does not say
which role is missing. Create both once per account before the first deploy.

The next two are Azure-specific and only matter if the Azure lab is revived.

**Azure per-family quota is separate from your regional total.** The subscription allows 10
vCPUs in eastus, but each VM family has its own limit and most are **0**. `D4as_v5` was
rejected outright. Check with `az vm list-usage --location eastus -o table`.

**A VM size can have quota and still not exist in the region.** `D4s_v6` passed quota and
failed with `SkuNotAvailable`. `az vm list-sizes` says a size *exists*; only `az vm list-skus`
says it is actually offered.

**The `latest` image tag is a 2022 build.** It exists in all five ECR repos and the release
pipeline never moves it. Using it silently gives four-year-old, uninstrumented binaries.
`1.6.2` corresponds exactly to the subtree's source commit.

The rest apply to the Compose stack, which is what the trace/log stack on the AWS observability
host is built from.

**Compose resolves relative volume paths against the project directory** — the directory of
the *first* `-f` file, `site-demo/src/app/` — not against the file they are written
in. Getting this wrong does not error: Docker creates an empty root-owned directory at the
wrong path and mounts that. This is why every path in `compose/observability.yml` starts
`../../../compose/`.

**Compose does not recreate a container when only a bind-mounted config file changes.** A
config-only edit looks applied and is not. Restart the container explicitly.

**Grafana's Tempo datasource needs `streamingEnabled.search: false` set explicitly.** Omitting
it is not enough — Grafana 13 defaults the health check to a gRPC streaming path aimed at
Tempo's HTTP port. It fails with "frame too large", and worse, searches return *empty* rather
than erroring. It looks exactly like having no data.

**Unbounded stores fill the box.** Tempo's `local_blocks` processor reached 7.6 GB of a 15.6 GB
machine in half an hour. It is now off, and Loki went in with retention caps from the start.
Jaeger's in-memory store is still uncapped — see below.

**Health checks need tools the image actually ships.** Tempo's image is distroless (no shell —
any `CMD-SHELL` test fails on a missing `/bin/sh` regardless of health). The Artillery image
has no `pgrep`, `ps`, `curl` or `wget`. Tempo and Grafana are checked host-side from
`deploy.sh`; the load generator reads `/proc/1/cmdline`.

**`compose up --wait` only knows whether a container *started*.** A load generator that had
never once run was reported healthy for hours. `deploy.sh` now asserts every container is in a
`running` state after the fact, which is the check that catches this.

---

## Known problems, not yet handled

Deliberately deferred — none of them affect a proof of concept, all of them matter before this
becomes something people rely on.

- **Jaeger's in-memory trace store is uncapped.** It will eventually OOM and take all trace
  history with it. Tempo now has retention; Jaeger does not.
- **`orders-orders-queue` has no consumer anywhere in the codebase** and is non-durable. Under
  continuous traffic it grows until RabbitMQ blocks publishers and the app stops accepting
  orders — without crashing.
- **Only OpenSearch uses a named volume.** Everything else is anonymous, so
  `up --force-recreate` preserves the databases and discards the traces: the reset that resets
  the wrong half. Use `down --volumes` for a real reset.
- **Logs carry no trace IDs.** Logs and traces overlap by service and time window, but there is
  no per-request click-through. Trace-to-log jumping needs trace IDs in the log output plus a
  derived field on the Loki datasource.
- **The UI's access logs never reach Loki.** Its application logs do. Tomcat access logging
  writes to a file rather than stdout, so Docker never sees it. One environment variable.
- **The chaos API is all-or-nothing**, not a rate, and it exists on four services rather than
  one. Health checks keep passing straight through a functional outage. Its job is to be
  verifiably *off*; a planted regression should own the failure rate.
- **Fargate Spot can interrupt mid-demo.** ECS reschedules in about two minutes. Set
  `useSpot: false` in `infra/aws/cdk/bin/garage-sale.ts` before a demo that cannot afford it
  (~$35/mo more).
- **The budget is an alarm, not a stop.** `GarageSaleFoundation` emails at $300/mo; nothing
  shuts the environment down.
- **CI checks, but does not deploy.** `.github/workflows/ci.yml` typechecks and synthesizes the
  CDK app and resolves the Compose stack on every push and PR, with no cloud credentials. The
  GitHub OIDC plan/apply roles exist (scoped to the `aws-lab` environment), but nothing calls
  them — deploys run from a laptop.
- **The app is internet-facing with known vulnerabilities.** It is a sample app pinned at 1.6.2
  and deliberately not patched — the 449 open Dependabot alerts on this repo (as of
  2026-10-27) are all from it. There
  is nothing valuable in the account and rebuilding is free, but a compromised service becomes
  a bill.
- **Azure lab only:** its Terraform state is local to one laptop, and its subscription has no
  spending stop (`spendingLimit: Off`). Both matter only if it is brought back up.

---

## What comes next

**0. Finish the AWS port.** Move Tempo, Loki, Grafana and the MCP server onto the observability
host, add the Fluent Bit sidecar and the load generator, and re-register PlayerZero against the
AWS endpoint. Until this lands, the AWS lab serves a storefront but PlayerZero cannot see it.

**1. Swap the observability backend.** Add a second destination and point PlayerZero at it.
This is the actual proof of concept — that the environment is source-neutral. Cheapest
candidate is Datadog, which has a hosted MCP server and needs nothing self-hosted.

**2. A planted regression, and the repo to attribute it to.** The demo story is "symptom →
the commit that caused it," and that needs a real commit in a real history. The full
981-commit upstream history is already in this repo (the subtree was added *without*
`--squash`), so standing up a lab repo is one push:

```
git push <newrepo> retail-store/main:refs/heads/main
```

Not a fork — a fork's PR compose UI defaults the base branch to AWS's repository, which is a
hazard during a live demo.

The recommended bug is a TTL unit slip in checkout's Redis write
(`site-demo/src/checkout/src/checkout/repositories/RedisCheckoutRepository.ts:80`) — `'EX', 60` shipped
as "expire abandoned checkouts" with 60 meant as minutes. Its failure rate rises with load, so
it looks real; the trace evidence includes an *absent* orders span; it is invisible in diff
review; and the symptom points at the wrong service entirely.

**Worth keeping:** pin the lab image to that PR's branch tip rather than `main`. The bug is
then live in the environment *and* still sitting in an open, unreviewed pull request — so the
triage demo and the PR-review demo become one continuous story instead of two.

**3. The workflows and their output patterns.** Support triage, PR review, spec creation. This
is where Derek's actual ask lands: not that the workflows run, but that each one ends in an
artifact someone would endorse — "this is how I want to work, this is how I want to see it
every time." Those formats belong in `field-engineering-knowledge-base/` at the repo root —
its own directory precisely because it outlives this environment, and empty apart from a
README today. That gap is most of the remaining work, and it is the part that
outlives any particular environment.
