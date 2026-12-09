import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import * as path from 'path';

export interface ObservabilityStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  /** Application task security group, granted access to the datastores on this host. */
  readonly appSecurityGroup: ec2.ISecurityGroup;
  readonly instanceType: ec2.InstanceType;
}

const REDIS_PORT = 6379;
const RABBITMQ_PORT = 5672;

/**
 * One host carrying everything the demo needs that is not worth a managed service.
 *
 * Today that is Redis for checkout and RabbitMQ for orders — the two dependencies standing
 * between the storefront and a completed purchase, and the two lines of the budget where a
 * managed service would cost $39/month to tell us nothing interesting. The trace and log stack
 * lands on this same host next.
 *
 * No SSH and no public address. The instance is reachable through Session Manager only, which is
 * both fewer moving parts than a key pair and one less thing exposed than the Azure lab had.
 */
export class ObservabilityStack extends cdk.Stack {
  public readonly instance: ec2.Instance;
  /** `host:port` for checkout's Redis URL. */
  public readonly redisEndpoint: string;
  /** `host:port` for the orders service's broker addresses. */
  public readonly messagingEndpoint: string;
  /** JSON secret holding `username` and `password` for the broker. */
  public readonly messagingCredentials: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    this.messagingCredentials = new secretsmanager.Secret(this, 'MessagingCredentials', {
      description: 'RabbitMQ credentials for the garage-sale demo lab',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'retailstore' }),
        generateStringKey: 'password',
        passwordLength: 24,
        // These travel through a connection string and a compose environment variable.
        excludeCharacters: '"@/\\\'`$&;<>|{}[]() :',
      },
    });

    const securityGroup = new ec2.SecurityGroup(this, 'HostSg', {
      vpc: props.vpc,
      description: 'garage-sale observability host',
      allowAllOutbound: true,
    });

    securityGroup.addIngressRule(
      props.appSecurityGroup,
      ec2.Port.tcp(REDIS_PORT),
      'checkout session store',
    );
    securityGroup.addIngressRule(
      props.appSecurityGroup,
      ec2.Port.tcp(RABBITMQ_PORT),
      'orders message broker',
    );

    const role = new iam.Role(this, 'HostRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'garage-sale observability host',
      managedPolicies: [
        // Session Manager, which is how anyone reaches this box.
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    this.messagingCredentials.grantRead(role);

    // The compose file ships as an asset rather than being inlined in user data, so editing it
    // is a normal file change and cloud-init stays short enough to read.
    const composeAsset = new s3assets.Asset(this, 'ComposeFile', {
      path: path.join(__dirname, '..', '..', 'observability', 'compose.yml'),
    });
    composeAsset.grantRead(role);

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'dnf install -y docker jq',
      'systemctl enable --now docker',
      // The compose plugin is not packaged for Amazon Linux 2023, so install the plugin binary.
      'mkdir -p /usr/local/lib/docker/cli-plugins',
      'ARCH=$(uname -m); case "$ARCH" in aarch64) CARCH=aarch64;; x86_64) CARCH=x86_64;; esac',
      'curl -fsSL "https://github.com/docker/compose/releases/download/v2.32.4/docker-compose-linux-${CARCH}"' +
        ' -o /usr/local/lib/docker/cli-plugins/docker-compose',
      'chmod +x /usr/local/lib/docker/cli-plugins/docker-compose',
      'mkdir -p /opt/lab',
      `aws s3 cp s3://${composeAsset.s3BucketName}/${composeAsset.s3ObjectKey} /opt/lab/compose.yml`,
      // Credentials are read at boot and written to a file only root can read. They are never
      // baked into the image, the template, or this user data.
      `SECRET=$(aws secretsmanager get-secret-value --secret-id ${this.messagingCredentials.secretArn}` +
        ` --query SecretString --output text --region ${this.region})`,
      'umask 077',
      'printf "RABBITMQ_USERNAME=%s\\nRABBITMQ_PASSWORD=%s\\n"' +
        ' "$(printf %s "$SECRET" | jq -r .username)"' +
        ' "$(printf %s "$SECRET" | jq -r .password)" > /opt/lab/.env',
      'cd /opt/lab && docker compose --env-file .env up --detach --wait',
      // Fail loudly rather than leaving a half-started host looking healthy. This is the same
      // assertion the Azure deploy script makes, for the same reason.
      'docker compose -f /opt/lab/compose.yml ps --status running --quiet | wc -l | grep -qv "^0$"',
    );

    this.instance = new ec2.Instance(this, 'Host', {
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      instanceType: props.instanceType,
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      securityGroup,
      role,
      userData,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(50, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
      // Replacing the host on a user-data change is the intended behaviour: the box holds no
      // state worth keeping, and the application stack picks up the new address automatically.
      userDataCausesReplacement: true,
      requireImdsv2: true,
      detailedMonitoring: false,
    });

    this.redisEndpoint = `${this.instance.instancePrivateIp}:${REDIS_PORT}`;
    this.messagingEndpoint = `${this.instance.instancePrivateIp}:${RABBITMQ_PORT}`;

    new cdk.CfnOutput(this, 'HostInstanceId', { value: this.instance.instanceId });
    new cdk.CfnOutput(this, 'HostPrivateIp', { value: this.instance.instancePrivateIp });
    new cdk.CfnOutput(this, 'SessionCommand', {
      value: `aws ssm start-session --target ${this.instance.instanceId}`,
    });
  }
}
