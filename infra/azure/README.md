# Azure demo lab

One VM running the retail store via Docker Compose. No managed databases, no cluster,
no load balancer — every datastore the app needs runs as a container on the box.

That is not a cut-down version of the AWS terraform in `garage-sale/site-demo/terraform/`.
It is the same six-backend architecture (MariaDB, Postgres, DynamoDB-local, Redis,
RabbitMQ, OpenSearch), just containerised. Which is also what makes it portable: moving
to another cloud means replacing `main.tf`, not rebuilding the environment.

## Prerequisites

- `az login` (already done — Terraform picks the credential up automatically)
- An SSH key. Password login is disabled, so this is the only way onto the box.
  Defaults to `~/.ssh/id_ed25519.pub`; override with `ssh_public_key_path` if you want a
  different one. No key file means `terraform apply` fails before creating anything.
- `rsync` locally (ships with macOS)

## Run it

```bash
cd garage-sale/infra/azure
terraform init
terraform apply
./deploy.sh
```

`terraform apply` takes a few minutes. `deploy.sh` waits for cloud-init to finish
installing Docker, syncs the repo up, and starts the stack. Re-run `deploy.sh` any time —
it is a file sync plus `compose up`, not a rebuild.

When it finishes it prints the storefront URL.

## State lives on one laptop

There is no remote backend, so `terraform.tfstate` exists only on the machine that ran
`terraform apply`. Whoever holds that file is the only person who can change or destroy this
lab — and `deploy.sh` reads the hostname from `terraform output`, so they are also the only
person who can re-deploy it. Nothing about state is in git: only the `.tf` files and
`.terraform.lock.hcl` are tracked.

This directory moved from `infra/azure/` to `garage-sale/infra/azure/`. State was untracked,
so it did not move with it. On the machine that holds it:

```bash
mv ../../../infra/azure/terraform.tfstate* .   # plus terraform.tfvars, if you made one
terraform init                                 # recreates the provider cache
terraform plan                                 # MUST report no changes
```

`.terraform/` does not need copying — `init` rebuilds it. If `plan` wants to create a VM,
stop: the state file did not come across, and applying would build a second lab while the
live one goes unmanaged. The old directory is left with no `.tf` files in it, and Terraform
refuses to run without a configuration, so there is no accidental-destroy path there.

Every variable has a default, so a fresh checkout needs no `terraform.tfvars` at all.

The real fix is a remote backend in Azure Storage — about 15 lines, and what makes this lab
shared infrastructure rather than personal.

## What you get

| | |
| --- | --- |
| Storefront | `http://<name>.eastus.cloudapp.azure.com` |
| Traffic | Artillery walks the full funnel to payment, continuously |
| Traces | Jaeger, on loopback only — `ssh -L 16686:localhost:16686 …` |

## Deliberate choices

**`Standard_D4as_v5` (x86).** 4 vCPU / 16 GB, dedicated cores. The ARM equivalent
(`D4ps_v6`) is ~27% cheaper, but the credits expire unused, so a discount forfeits more
money rather than saving any. x86 in exchange removes a `buildx --platform` step for
anything we build ourselves later, and is more reliably available.

**Not `B4ms`.** Its base CPU performance is 22.5%, so it sustains about 0.9 vCPU once
burst credits drain. Eleven containers with four JVMs is not a bursty workload, and this
would surface as "the demo is mysteriously slow" in front of a customer.

**Images pinned to `1.6.2`, never `latest`.** `latest` exists in all five ECR repos and is
a **2022 build** — the release pipeline never moves it. `1.6.2` corresponds exactly to the
subtree split commit in this repo, so traces are attributable to the source we have.

**Nothing is built on the VM.** `deploy.sh` refuses to start if any `build:` key survives
the compose merge. Three Maven builds and a Node build do not belong on a demo host.

**Only ports 80 and 22 are open.** Everything else is either unpublished or bound to
loopback. In particular `compose/lab.yml` closes OpenSearch's 9200/9600, which upstream
leaves published with security disabled — harmless on a laptop, an open unauthenticated
cluster on a public VM.

## Costs

Roughly $0.14/hour for the VM plus ~$3.65/month for the static IP. The 64 GB Premium disk
is free under the 12-month P6 allowance. Inbound traffic and the first 100 GB/month
outbound are free.

**Your subscription is Pay-As-You-Go with the spending limit off.** When the credits are
exhausted it bills the card rather than stopping. Set a budget alert before leaving this
running.

## Known, not yet handled

These only bite after several days of continuous running, so a proof of concept will not
hit them.

- Jaeger's in-memory store is uncapped and will eventually OOM, taking all trace history
  with it.
- `orders-orders-queue` has no consumer anywhere in the codebase and grows until RabbitMQ
  blocks publishers, at which point the app stops accepting orders without crashing.
- Only OpenSearch uses a named volume, so `docker compose up --force-recreate` preserves
  the databases while discarding traces — the reset that resets the wrong half. Use
  `down --volumes` for a real reset.

## Teardown

```bash
terraform destroy
```
