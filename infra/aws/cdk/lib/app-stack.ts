import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { DataStack } from './data-stack';

export interface AppStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  readonly uiTargetGroup: elbv2.IApplicationTargetGroup;
  readonly securityGroup: ec2.ISecurityGroup;
  readonly data: DataStack;
  readonly logRetention: logs.RetentionDays;
  /** Published multi-arch image tag. Matches the compose overlay so traces stay attributable. */
  readonly imageTag: string;
  /**
   * Run tasks on Fargate Spot. About a 70% saving, at the cost of an interruption being possible
   * mid-demo. The upstream Terraform module could not do this at all: it hardcodes
   * `launch_type = "FARGATE"`, which is mutually exclusive with capacity providers.
   */
  readonly useSpot: boolean;
  /** Redis for checkout as `host:port`, from the observability host. Without it, checkout is skipped. */
  readonly redisEndpoint?: string;
  /**
   * Message broker for orders, from the observability host. Without it, orders is skipped.
   * Credentials are injected from Secrets Manager rather than passed as strings, so they never
   * appear in the template or in `describe-task-definition` output.
   */
  readonly messaging?: {
    readonly host: string;
    readonly credentials: secretsmanager.ISecret;
  };
}

const IMAGE_REPOSITORY = 'public.ecr.aws/aws-containers';
const SERVICE_CONNECT_NAMESPACE = 'retailstore.local';
const CONTAINER_PORT = 8080;
const PORT_MAPPING_NAME = 'http';

interface ServiceOptions {
  readonly name: string;
  readonly image: string;
  readonly cpu: number;
  readonly memoryLimitMiB: number;
  readonly environment?: Record<string, string>;
  readonly secrets?: Record<string, ecs.Secret>;
}

/**
 * The five application services on Fargate.
 *
 * This replaces the vendored upstream `lib/ecs` Terraform module rather than wrapping it. That
 * module fixes every task at 1 vCPU / 2 GB and pins the launch type to on-demand Fargate, which
 * together put the lab at roughly $365/month — over budget for an environment whose value is its
 * logs, not its compute. Sizing each service for what it actually runs, and allowing Spot, brings
 * the application plane from about $180/month to about $22.
 *
 * What is still taken from upstream is the part that matters: the published container images and
 * the environment-variable contract between the services.
 */
export class AppStack extends cdk.Stack {
  public readonly cluster: ecs.Cluster;

  private readonly logDriver: ecs.LogDriver;
  private readonly props: AppStackProps;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    this.props = props;

    this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc: props.vpc,
      // Enhanced Container Insights bills per observation and is easily $20-50/month on a
      // cluster this size. The lifecycle events worth having are collected below for free.
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
      enableFargateCapacityProviders: true,
    });

    this.cluster.addDefaultCloudMapNamespace({
      name: SERVICE_CONNECT_NAMESPACE,
      useForServiceConnect: true,
    });

    const logGroup = new logs.LogGroup(this, 'TaskLogs', {
      logGroupName: `/garage-sale/tasks`,
      retention: props.logRetention,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Replaced by a Fluent Bit sidecar shipping straight to Loki when the log pipeline lands.
    this.logDriver = ecs.LogDrivers.awsLogs({ streamPrefix: 'app', logGroup });

    const { data } = props;

    // Everything the storefront calls. Populated as each is created.
    const backends: ecs.FargateService[] = [];

    // ---------------------------------------------------------------- catalog
    const catalog = this.service({
      name: 'catalog',
      image: 'retail-store-sample-catalog',
      cpu: 256,
      memoryLimitMiB: 512,
      environment: {
        RETAIL_CATALOG_PERSISTENCE_PROVIDER: 'mysql',
        RETAIL_CATALOG_PERSISTENCE_DB_NAME: 'catalog',
        RETAIL_CATALOG_SEARCH_ENABLED: 'true',
        RETAIL_CATALOG_SEARCH_OS_INDEX: 'products',
        RETAIL_CATALOG_SEARCH_OS_ENDPOINT: `https://${data.searchDomain.domainEndpoint}`,
      },
      secrets: {
        RETAIL_CATALOG_PERSISTENCE_ENDPOINT: ecs.Secret.fromSecretsManager(data.catalogDb.secret!, 'host'),
        RETAIL_CATALOG_PERSISTENCE_USER: ecs.Secret.fromSecretsManager(data.catalogDb.secret!, 'username'),
        RETAIL_CATALOG_PERSISTENCE_PASSWORD: ecs.Secret.fromSecretsManager(data.catalogDb.secret!, 'password'),
        RETAIL_CATALOG_SEARCH_OS_USERNAME: ecs.Secret.fromSecretsManager(data.searchMasterSecret, 'username'),
        RETAIL_CATALOG_SEARCH_OS_PASSWORD: ecs.Secret.fromSecretsManager(data.searchMasterSecret, 'password'),
      },
    });
    backends.push(catalog);

    // ---------------------------------------------------------------- cart
    const cart = this.service({
      name: 'cart',
      image: 'retail-store-sample-cart',
      cpu: 512,
      memoryLimitMiB: 1024,
      environment: {
        RETAIL_CART_PERSISTENCE_PROVIDER: 'dynamodb',
        RETAIL_CART_PERSISTENCE_DYNAMODB_TABLE_NAME: data.cartsTable.tableName,
      },
    });
    data.cartsTable.grantReadWriteData(cart.taskDefinition.taskRole);
    backends.push(cart);

    // ---------------------------------------------------------------- orders
    if (props.messaging) {
      const orders = this.service({
        name: 'orders',
        image: 'retail-store-sample-orders',
        cpu: 512,
        memoryLimitMiB: 1024,
        environment: {
          RETAIL_ORDERS_MESSAGING_PROVIDER: 'rabbitmq',
          RETAIL_ORDERS_MESSAGING_RABBITMQ_ADDRESSES: props.messaging.host,
          RETAIL_ORDERS_PERSISTENCE_PROVIDER: 'postgres',
          RETAIL_ORDERS_PERSISTENCE_NAME: 'orders',
        },
        secrets: {
          RETAIL_ORDERS_MESSAGING_RABBITMQ_USERNAME: ecs.Secret.fromSecretsManager(props.messaging.credentials, 'username'),
          RETAIL_ORDERS_MESSAGING_RABBITMQ_PASSWORD: ecs.Secret.fromSecretsManager(props.messaging.credentials, 'password'),
          RETAIL_ORDERS_PERSISTENCE_ENDPOINT: ecs.Secret.fromSecretsManager(data.ordersDb.secret!, 'host'),
          RETAIL_ORDERS_PERSISTENCE_USERNAME: ecs.Secret.fromSecretsManager(data.ordersDb.secret!, 'username'),
          RETAIL_ORDERS_PERSISTENCE_PASSWORD: ecs.Secret.fromSecretsManager(data.ordersDb.secret!, 'password'),
        },
      });
      backends.push(orders);
    }

    // ---------------------------------------------------------------- checkout
    if (props.redisEndpoint) {
      const checkout = this.service({
        name: 'checkout',
        image: 'retail-store-sample-checkout',
        cpu: 256,
        memoryLimitMiB: 512,
        environment: {
          RETAIL_CHECKOUT_PERSISTENCE_PROVIDER: 'redis',
          RETAIL_CHECKOUT_PERSISTENCE_REDIS_URL: `redis://${props.redisEndpoint}`,
          RETAIL_CHECKOUT_ENDPOINTS_ORDERS: 'http://orders',
        },
      });
      backends.push(checkout);
    }

    // ---------------------------------------------------------------- ui
    //
    // Service Connect resolves these names inside the namespace, so the storefront reaches the
    // other services on port 80 regardless of which task is behind them.
    const ui = this.service({
      name: 'ui',
      image: 'retail-store-sample-ui',
      cpu: 512,
      memoryLimitMiB: 1024,
      environment: {
        RETAIL_UI_ENDPOINTS_CATALOG: 'http://catalog',
        RETAIL_UI_ENDPOINTS_CARTS: 'http://cart',
        RETAIL_UI_ENDPOINTS_CHECKOUT: 'http://checkout',
        RETAIL_UI_ENDPOINTS_ORDERS: 'http://orders',
        RETAIL_UI_SEARCH_ENABLED: 'true',
      },
    });

    ui.attachToApplicationTargetGroup(props.uiTargetGroup as elbv2.ApplicationTargetGroup);

    // The storefront is created last, on purpose. A task only learns the Service Connect
    // namespace as it stood when it started, so a storefront that comes up before its
    // dependencies have registered caches a failed lookup and serves errors until something
    // restarts it. Creating it after the services it calls avoids needing that restart.
    for (const dependency of backends) {
      ui.node.addDependency(dependency);
    }

    // ---------------------------------------------------------------- lifecycle events
    //
    // Task stops, failed deployments and capacity errors, as queryable log records. Upstream
    // gates the equivalent behind enhanced Container Insights; an EventBridge rule is free.
    const eventLogs = new logs.LogGroup(this, 'ClusterEventLogs', {
      logGroupName: `/garage-sale/ecs-events`,
      retention: props.logRetention,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new events.Rule(this, 'ClusterEvents', {
      description: 'ECS lifecycle events for the garage-sale cluster',
      eventPattern: {
        source: ['aws.ecs'],
        detail: { clusterArn: [this.cluster.clusterArn] },
      },
      targets: [new targets.CloudWatchLogGroup(eventLogs)],
    });

    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'CapacityMode', { value: props.useSpot ? 'FARGATE_SPOT' : 'FARGATE' });
    new cdk.CfnOutput(this, 'ServicesDeferred', {
      value: [!props.redisEndpoint ? 'checkout' : '', !props.messaging ? 'orders' : '']
        .filter(Boolean)
        .join(',') || 'none',
    });
  }

  private service(options: ServiceOptions): ecs.FargateService {
    const taskDefinition = new ecs.FargateTaskDefinition(this, `${options.name}Task`, {
      cpu: options.cpu,
      memoryLimitMiB: options.memoryLimitMiB,
    });

    const container = taskDefinition.addContainer(`${options.name}-service`, {
      image: ecs.ContainerImage.fromRegistry(
        `${IMAGE_REPOSITORY}/${options.image}:${this.props.imageTag}`,
      ),
      environment: options.environment,
      secrets: options.secrets,
      logging: this.logDriver,
    });

    container.addPortMappings({ containerPort: CONTAINER_PORT, name: PORT_MAPPING_NAME });

    return new ecs.FargateService(this, `${options.name}Service`, {
      cluster: this.cluster,
      serviceName: options.name,
      taskDefinition,
      desiredCount: 1,
      // Without a circuit breaker a task that cannot start keeps the deployment open for up to
      // three hours, which would make the CI deploy gate useless. Roll back instead.
      circuitBreaker: { rollback: true },
      // The default of 50% with a single task means the service goes to zero during a deploy.
      // Start the replacement before stopping the incumbent so the storefront stays up.
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      securityGroups: [this.props.securityGroup],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      assignPublicIp: false,
      // Reaches the chaos endpoints without opening them to the internet.
      enableExecuteCommand: true,
      capacityProviderStrategies: [
        {
          capacityProvider: this.props.useSpot ? 'FARGATE_SPOT' : 'FARGATE',
          weight: 1,
        },
      ],
      serviceConnectConfiguration: {
        services: [
          {
            portMappingName: PORT_MAPPING_NAME,
            dnsName: options.name,
            port: 80,
            discoveryName: options.name,
          },
        ],
      },
    });
  }
}
