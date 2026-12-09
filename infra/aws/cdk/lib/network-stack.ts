import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface NetworkStackProps extends cdk.StackProps {
  readonly zoneName: string;
  readonly vpcCidr: string;
  /**
   * Label the storefront answers on, within the zone. The zone is shared by field engineering,
   * so each demo gets its own name here rather than taking the apex.
   */
  readonly storefrontSubdomain: string;
}

/**
 * VPC, load balancer, TLS and DNS.
 *
 * One NAT gateway, not three. Tasks run in private subnets and have to reach public ECR to pull
 * images, so something has to provide egress; the alternative of private subnets plus interface
 * endpoints for ECR, logs and Secrets Manager costs about the same and adds more to go wrong.
 */
export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  public readonly uiTargetGroup: elbv2.ApplicationTargetGroup;
  public readonly accessLogBucket: s3.Bucket;
  /**
   * Shared by every application task. It lives here rather than with the services because the
   * datastores grant access to it and the services read the datastore endpoints — putting it in
   * the app stack makes those two references a cycle.
   */
  public readonly appSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(props.vpcCidr),
      maxAzs: 3,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
      ],
    });

    // Flow logs to S3 rather than CloudWatch: cheaper per GB, and the log pipeline reads both
    // the same way. This is one of the infrastructure log sources the demo exists to show.
    this.accessLogBucket = new s3.Bucket(this, 'NetworkLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ id: 'expire', expiration: cdk.Duration.days(14) }],
    });

    this.vpc.addFlowLog('FlowLogs', {
      destination: ec2.FlowLogDestination.toS3(this.accessLogBucket, 'vpc-flow-logs/'),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });

    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: this.vpc,
      internetFacing: true,
    });

    // Access logs carry the per-request status and latency that the storefront half of the demo
    // is queried through. Upstream's module never enabled these.
    this.loadBalancer.logAccessLogs(this.accessLogBucket, 'alb-access-logs');

    // Read the certificate by ARN through SSM rather than taking a cross-stack reference, so the
    // foundation stack stays independently destroyable.
    const certificate = acm.Certificate.fromCertificateArn(
      this,
      'Certificate',
      ssm.StringParameter.valueForStringParameter(this, '/garage-sale/foundation/certificate-arn'),
    );

    this.uiTargetGroup = new elbv2.ApplicationTargetGroup(this, 'UiTargets', {
      vpc: this.vpc,
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: cdk.Duration.seconds(30),
      healthCheck: {
        path: '/actuator/health',
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    this.loadBalancer.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [certificate],
      defaultTargetGroups: [this.uiTargetGroup],
    });

    // `.run` is not HSTS-preloaded, so browsers will not upgrade on their own.
    this.loadBalancer.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: elbv2.ListenerAction.redirect({
        protocol: 'HTTPS',
        port: '443',
        permanent: true,
      }),
    });

    const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: props.zoneName });

    const albTarget = route53.RecordTarget.fromAlias(
      new targets.LoadBalancerTarget(this.loadBalancer),
    );

    // The canonical storefront name. The zone is shared across field engineering demos, so this
    // one takes a name of its own.
    new route53.ARecord(this, 'StorefrontRecord', {
      zone,
      recordName: props.storefrontSubdomain,
      target: albTarget,
    });

    // The apex answers too, so the shorter URL keeps working. Nothing depends on it; drop this
    // record if the apex is ever wanted for something else.
    new route53.ARecord(this, 'ApexRecord', {
      zone,
      target: albTarget,
    });

    // One group for all five services. Upstream gives each its own; in a lab where any service
    // may call any other, the distinction costs more than it buys.
    this.appSecurityGroup = new ec2.SecurityGroup(this, 'AppSg', {
      vpc: this.vpc,
      description: 'garage-sale application tasks',
      allowAllOutbound: true,
    });

    this.appSecurityGroup.addIngressRule(
      this.appSecurityGroup,
      ec2.Port.tcp(8080),
      'service to service',
    );

    this.appSecurityGroup.connections.allowFrom(
      this.loadBalancer,
      ec2.Port.tcp(8080),
      'load balancer to storefront',
    );

    new cdk.CfnOutput(this, 'StorefrontUrl', {
      value: `https://${props.storefrontSubdomain}.${props.zoneName}`,
    });
    new cdk.CfnOutput(this, 'ApexUrl', { value: `https://${props.zoneName}` });
    new cdk.CfnOutput(this, 'NetworkLogBucket', { value: this.accessLogBucket.bucketName });
  }
}
