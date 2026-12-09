# garage-sale on AWS

Account `363437155704`, region `us-west-2`. All CDK TypeScript.

## Why there is no Terraform here

The original plan reused the AWS Terraform modules vendored in `garage-sale/site-demo/terraform/`,
on the grounds that they already exist and are tested. That held until the numbers were checked.
Those modules hardcode, with no variable to change any of it:

| Hardcoded | Consequence |
| --- | --- |
| Aurora on `db.t3.medium`, `mq.m5.large`, `r8g.medium.search` | ~$600/mo of managed dependencies |
| `cpu = "1024"`, `memory = "2048"` on every service | ~$180/mo of Fargate for five idle services |
| `launch_type = "FARGATE"` | mutually exclusive with capacity providers, so Fargate Spot is unreachable |
| `assign_public_ip = false` | tasks cannot live in public subnets, so a NAT gateway is mandatory |
| ALB with an HTTP listener only, and no ALB/target-group outputs | TLS has to be bolted on from outside the module |

Reusing them put the lab at about $365/month for an environment whose value is its logs, not its
compute. Sizing each service for what it runs and allowing Spot brings the application plane from
~$180/mo to ~$22/mo.

**What is still taken from upstream:** the published container images, the environment-variable
contract between the five services, and the Helm charts if EKS is ever revisited. That is the part
that carries the knowledge; the infrastructure wrapper around it was never the valuable bit.

## Where it answers

| | |
| --- | --- |
| Storefront | `https://garage-sale.field-engineering.playerzero.run` |
| Apex (also works) | `https://field-engineering.playerzero.run` |

The zone is shared across field engineering demos, so the storefront takes a name of its own
rather than the apex. Port 80 redirects to 443, and the certificate covers the apex plus a
wildcard, so further names need no certificate change.

## Stacks

| Stack | Lifetime | Contents |
| --- | --- | --- |
| `GarageSaleFoundation` | disposable | GitHub OIDC provider, the two CI roles, budget alarms, the ACM certificate |
| `GarageSaleNetwork` | semi-permanent | VPC, one NAT, ALB with HTTPS and an HTTP redirect, apex DNS record, the shared app security group, ALB access logs and VPC flow logs to S3 |
| `GarageSaleData` | semi-permanent | RDS MySQL, RDS PostgreSQL, DynamoDB, OpenSearch — all publishing logs |
| `GarageSaleObservability` | disposable | One `t4g.large` host running Redis and RabbitMQ in Docker Compose; the trace and log stack joins it next |
| `GarageSaleApp` | churns | ECS cluster and the five storefront services on Fargate Spot |

```bash
cd garage-sale/infra/aws/cdk
npm install
npx cdk bootstrap aws://363437155704/us-west-2   # once

# Once per account. ECS and OpenSearch each need a service-linked role before they will create a
# Cloud Map namespace or a VPC domain, and AWS does not create them on demand from CloudFormation.
# Skipping this fails the first deploy of GarageSaleApp and GarageSaleData, and the failure message
# does not say which role is missing.
aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com
aws iam create-service-linked-role --aws-service-name opensearchservice.amazonaws.com

npx cdk deploy --all --require-approval never
```

`--require-approval never` is needed because there is no interactive terminal in CI, and the IAM
diff is reviewed in the pull request instead.

## Cost

Roughly **$207/month** with Spot, **$257** without. Set `useSpot` in `bin/garage-sale.ts`.

| | $/mo |
| --- | --- |
| Fargate, 5 services on Spot | 22 |
| Observability host (`t4g.large`) | 53 |
| NAT gateway | 35 |
| RDS x2 (`db.t4g.micro`) | 30 |
| OpenSearch (`t3.small.search`) | 27 |
| ALB | 20 |
| CloudWatch, S3, flow logs, secrets, Route53 | 16 |
| Load generator (Spot), DynamoDB | 4 |

Spot is the one real trade: an interruption mid-demo is possible, and ECS reschedules in about two
minutes. Set `useSpot: false` to pay $35/mo more for certainty.

## Task sizing

Sized per service rather than uniformly. Java services get more.

| Service | Runtime | vCPU / MB |
| --- | --- | --- |
| `ui` | Java | 0.5 / 1024 |
| `cart` | Java | 0.5 / 1024 |
| `orders` | Java | 0.5 / 1024 |
| `catalog` | Go | 0.25 / 512 |
| `checkout` | Node | 0.25 / 512 |

## What is not wired yet

`checkout`'s Redis and `orders`' RabbitMQ run on the observability host and are passed into
`GarageSaleApp` from `GarageSaleObservability` automatically, with the broker credentials in
Secrets Manager. Replacing the host updates the app stack's endpoints on the next deploy.

Still to come: Tempo, Loki, Grafana and the Grafana MCP server on the observability host, the
Fluent Bit sidecar shipping task logs straight to Loki (task logs currently go to CloudWatch), the
forwarder for the AWS-managed log groups, the load generator, and a CI workflow that uses the
OIDC roles in `GarageSaleFoundation`.

## Verify on the first deploy

1. **OpenSearch 2.19**, not the 3.3 the upstream module pins. Chosen because it is a known-good
   version in the CDK enum; revisit if the catalog needs something newer.
2. **The domain runs on `t3.small.search`.** Published guidance says the T3 family supports
   neither encryption at rest nor fine-grained access control, which this domain needs. The
   service API for this region reports the opposite, and `t4g` is not offered here at all:
   `aws opensearch list-instance-type-details --engine-version OpenSearch_2.19` returns
   `t3.small.search` with both capabilities enabled. The API is the authority, but the first
   deploy is what settles it.
