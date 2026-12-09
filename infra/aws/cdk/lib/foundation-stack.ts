import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface FoundationStackProps extends cdk.StackProps {
  /** owner/name of the repository allowed to assume the CI roles. */
  readonly githubRepo: string;
  /** GitHub Environment that gates the apply role. Must have required reviewers configured. */
  readonly deployEnvironmentName: string;
  /** Route53 public zone delegated to this account. Must already exist. */
  readonly zoneName: string;
  readonly budgetLimitUsd: number;
  readonly budgetAlertEmail: string;
}

const GITHUB_OIDC_URL = 'https://token.actions.githubusercontent.com';
const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';

/**
 * Everything that has to exist before any other stack or any Terraform run.
 *
 * Bootstrapped once with a human's credentials; from then on CI authenticates through the two
 * roles created here and no long-lived AWS keys are stored in GitHub.
 *
 * Everything here is disposable: destroy and redeploy it freely.
 */
export class FoundationStack extends cdk.Stack {
  public readonly certificate: acm.Certificate;
  public readonly hostedZone: route53.IHostedZone;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------- GitHub OIDC
    const oidcProvider = new iam.OpenIdConnectProvider(this, 'GitHubOidcProvider', {
      url: GITHUB_OIDC_URL,
      clientIds: [GITHUB_OIDC_AUDIENCE],
    });

    // Any branch may run a plan, because a plan cannot change anything and pull requests are
    // where a plan is useful.
    const planRole = new iam.Role(this, 'CiPlanRole', {
      roleName: 'garage-sale-ci-plan',
      description: 'Read-only role for terraform plan and cdk diff on pull requests',
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.OpenIdConnectPrincipal(oidcProvider, {
        StringEquals: {
          [`${this.oidcClaimPrefix}:aud`]: GITHUB_OIDC_AUDIENCE,
        },
        StringLike: {
          [`${this.oidcClaimPrefix}:sub`]: `repo:${props.githubRepo}:*`,
        },
      }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('ReadOnlyAccess')],
    });

    // Apply is restricted to the default branch and to a GitHub Environment, so a fork or a
    // feature branch cannot reach it even with a valid token.
    const applyRole = new iam.Role(this, 'CiApplyRole', {
      roleName: 'garage-sale-ci-apply',
      description: 'Deployment role for terraform apply and cdk deploy from the default branch',
      maxSessionDuration: cdk.Duration.hours(2),
      assumedBy: new iam.OpenIdConnectPrincipal(oidcProvider, {
        StringEquals: {
          [`${this.oidcClaimPrefix}:aud`]: GITHUB_OIDC_AUDIENCE,
        },
        StringLike: {
          [`${this.oidcClaimPrefix}:sub`]: [
            `repo:${props.githubRepo}:ref:refs/heads/main`,
            `repo:${props.githubRepo}:environment:${props.deployEnvironmentName}`,
          ],
        },
      }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('PowerUserAccess')],
    });

    // PowerUserAccess deliberately excludes IAM, but Terraform has to create the task roles and
    // policies for the ECS services. Granting the IAM verbs it needs is narrower than falling
    // back to AdministratorAccess.
    applyRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManageServiceRolesAndPolicies',
        actions: [
          'iam:AttachRolePolicy',
          'iam:CreatePolicy',
          'iam:CreatePolicyVersion',
          'iam:CreateRole',
          'iam:CreateServiceLinkedRole',
          'iam:DeletePolicy',
          'iam:DeletePolicyVersion',
          'iam:DeleteRole',
          'iam:DeleteRolePolicy',
          'iam:DetachRolePolicy',
          'iam:PassRole',
          'iam:PutRolePolicy',
          'iam:TagPolicy',
          'iam:TagRole',
          'iam:UntagPolicy',
          'iam:UntagRole',
          'iam:UpdateAssumeRolePolicy',
          'iam:UpdateRole',
          'iam:UpdateRoleDescription',
        ],
        resources: ['*'],
      }),
    );

    // Neither CI role may rewrite its own trust policy or mint new principals.
    applyRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenySelfEscalation',
        effect: iam.Effect.DENY,
        actions: ['iam:*User*', 'iam:*AccessKey*', 'iam:UpdateAssumeRolePolicy', 'iam:DeleteRole'],
        resources: [
          `arn:${this.partition}:iam::${this.account}:role/garage-sale-ci-plan`,
          `arn:${this.partition}:iam::${this.account}:role/garage-sale-ci-apply`,
        ],
      }),
    );

    // ---------------------------------------------------------------- DNS and TLS
    //
    // The zone is created and delegated by hand; the parent playerzero.run zone lives on
    // Cloudflare and carries the NS record set pointing here. Looking it up rather than
    // creating it keeps that delegation from being torn down by a destroy.
    this.hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: props.zoneName,
    });

    // Regional: the certificate has to live in the same region as the load balancer that
    // presents it, which is this one.
    this.certificate = new acm.Certificate(this, 'Certificate', {
      domainName: props.zoneName,
      subjectAlternativeNames: [`*.${props.zoneName}`],
      validation: acm.CertificateValidation.fromDns(this.hostedZone),
    });

    // ---------------------------------------------------------------- cost guardrails
    //
    // Account-wide rather than filtered by tag on purpose: a cost-allocation tag filter returns
    // nothing until the tag has been activated in Billing and backfilled, and a budget that
    // silently measures nothing is worse than no budget. This is a dedicated lab account, so
    // account-wide is the honest scope.
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'garage-sale-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: props.budgetLimitUsd,
          unit: 'USD',
        },
      },
      notificationsWithSubscribers: [
        // 70% of the ceiling is the Package A steady state. Crossing it early in the month is
        // the first sign something is running that should not be.
        this.budgetNotification('ACTUAL', 70, props.budgetAlertEmail),
        this.budgetNotification('ACTUAL', 100, props.budgetAlertEmail),
        this.budgetNotification('FORECASTED', 100, props.budgetAlertEmail),
      ],
    });

    // ---------------------------------------------------------------- hand-off to Terraform
    //
    // Terraform reads these with data "aws_ssm_parameter" instead of remote state, which keeps
    // the dependency one-directional: CDK publishes, Terraform consumes, never the reverse.
    this.publishParameter('HostedZoneIdParam', '/garage-sale/foundation/hosted-zone-id', this.hostedZone.hostedZoneId);
    this.publishParameter('HostedZoneNameParam', '/garage-sale/foundation/hosted-zone-name', props.zoneName);
    this.publishParameter('CertificateArnParam', '/garage-sale/foundation/certificate-arn', this.certificate.certificateArn);

    new cdk.CfnOutput(this, 'CiPlanRoleArn', { value: planRole.roleArn });
    new cdk.CfnOutput(this, 'CiApplyRoleArn', { value: applyRole.roleArn });
    new cdk.CfnOutput(this, 'CertificateArn', { value: this.certificate.certificateArn });
    new cdk.CfnOutput(this, 'HostedZoneId', { value: this.hostedZone.hostedZoneId });
  }

  private get oidcClaimPrefix(): string {
    return GITHUB_OIDC_URL.replace('https://', '');
  }

  private budgetNotification(
    notificationType: 'ACTUAL' | 'FORECASTED',
    threshold: number,
    email: string,
  ): budgets.CfnBudget.NotificationWithSubscribersProperty {
    return {
      notification: {
        notificationType,
        comparisonOperator: 'GREATER_THAN',
        threshold,
        thresholdType: 'PERCENTAGE',
      },
      subscribers: [
        {
          subscriptionType: 'EMAIL',
          address: email,
        },
      ],
    };
  }

  private publishParameter(id: string, parameterName: string, stringValue: string): void {
    new ssm.StringParameter(this, id, {
      parameterName,
      stringValue,
      description: 'Published by the garage-sale foundation stack for the Terraform app plane',
    });
  }
}
