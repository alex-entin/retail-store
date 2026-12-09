import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

// Pinned to versions confirmed available in us-west-2 rather than a major-version family, so a
// deploy cannot pick up a version the parameter groups were never tested against.
const MYSQL_VERSION = rds.MysqlEngineVersion.of('8.0.46', '8.0');
const POSTGRES_VERSION = rds.PostgresEngineVersion.of('15.19', '15');

export interface DataStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  /** Security group of the application tasks, granted access to every datastore here. */
  readonly appSecurityGroup: ec2.ISecurityGroup;
  readonly logRetention: logs.RetentionDays;
  /**
   * Plain RDS instances, not Aurora. Aurora's smallest class is db.t3.medium / db.t4g.medium,
   * about four times this price, and the application only needs a MySQL and a Postgres endpoint.
   */
  readonly dbInstanceType: ec2.InstanceType;
  readonly openSearchInstanceType: string;
}

/**
 * The managed datastores, and the reason the lab is on AWS at all: their logs.
 *
 * Every one of these publishes to CloudWatch with a bounded retention, and the slow-query
 * thresholds are set low enough that ordinary traffic produces material worth querying.
 * Deliberately absent: ElastiCache and Amazon MQ. Redis and RabbitMQ run as containers on the
 * observability host for now; promoting them means adding them here and re-pointing two inputs
 * on the app stack.
 */
export class DataStack extends cdk.Stack {
  public readonly catalogDb: rds.DatabaseInstance;
  public readonly ordersDb: rds.DatabaseInstance;
  public readonly cartsTable: dynamodb.Table;
  public readonly searchDomain: opensearch.Domain;
  public readonly searchMasterSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const vpcSubnets: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };

    // ---------------------------------------------------------------- catalog: MySQL
    //
    // Slow query logging is off by default in RDS. Turning it on is the point.
    const catalogParams = new rds.ParameterGroup(this, 'CatalogParams', {
      engine: rds.DatabaseInstanceEngine.mysql({ version: MYSQL_VERSION }),
      parameters: {
        slow_query_log: '1',
        long_query_time: '1',
        log_output: 'FILE',
      },
    });

    this.catalogDb = new rds.DatabaseInstance(this, 'CatalogDb', {
      engine: rds.DatabaseInstanceEngine.mysql({ version: MYSQL_VERSION }),
      instanceType: props.dbInstanceType,
      vpc: props.vpc,
      vpcSubnets,
      databaseName: 'catalog',
      credentials: rds.Credentials.fromGeneratedSecret('catalog'),
      allocatedStorage: 20,
      maxAllocatedStorage: 40,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: false,
      parameterGroup: catalogParams,
      cloudwatchLogsExports: ['error', 'slowquery'],
      cloudwatchLogsRetention: props.logRetention,
      backupRetention: cdk.Duration.days(1),
      deleteAutomatedBackups: true,
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------- orders: PostgreSQL
    //
    // Postgres writes one log stream, so what matters is what lands in it. Statement duration,
    // connection churn and lock waits are the three that produce useful demo material.
    const ordersParams = new rds.ParameterGroup(this, 'OrdersParams', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: POSTGRES_VERSION }),
      parameters: {
        log_min_duration_statement: '1000',
        log_connections: '1',
        log_disconnections: '1',
        log_lock_waits: '1',
      },
    });

    this.ordersDb = new rds.DatabaseInstance(this, 'OrdersDb', {
      engine: rds.DatabaseInstanceEngine.postgres({ version: POSTGRES_VERSION }),
      instanceType: props.dbInstanceType,
      vpc: props.vpc,
      vpcSubnets,
      databaseName: 'orders',
      credentials: rds.Credentials.fromGeneratedSecret('orders'),
      allocatedStorage: 20,
      maxAllocatedStorage: 40,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: false,
      parameterGroup: ordersParams,
      cloudwatchLogsExports: ['postgresql', 'upgrade'],
      cloudwatchLogsRetention: props.logRetention,
      backupRetention: cdk.Duration.days(1),
      deleteAutomatedBackups: true,
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------- carts: DynamoDB
    //
    // Key schema and index name are fixed by the cart service, not by us.
    this.cartsTable = new dynamodb.Table(this, 'CartsTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.cartsTable.addGlobalSecondaryIndex({
      indexName: 'idx_global_customerId',
      partitionKey: { name: 'customerId', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ---------------------------------------------------------------- catalog search: OpenSearch
    //
    // Fine-grained access control needs encryption at rest and node-to-node encryption.
    // Published guidance says the T3 family supports neither; the service API for this region
    // says otherwise, and the API wins:
    //   aws opensearch list-instance-type-details --engine-version OpenSearch_2.19
    // reports t3.small.search with EncryptionEnabled and AdvancedSecurityEnabled both true, and
    // does not offer t4g at all in us-west-2.
    this.searchMasterSecret = new secretsmanager.Secret(this, 'SearchMaster', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'admin' }),
        generateStringKey: 'password',
        passwordLength: 24,
        requireEachIncludedType: true,
        // The application passes this through a URL and an environment variable; these
        // characters cause quoting problems on the way.
        excludeCharacters: '"@/\\\'`$&;<>|{}[]()',
      },
    });

    this.searchDomain = new opensearch.Domain(this, 'CatalogSearch', {
      version: opensearch.EngineVersion.OPENSEARCH_2_19,
      capacity: {
        dataNodeInstanceType: props.openSearchInstanceType,
        dataNodes: 1,
        multiAzWithStandbyEnabled: false,
      },
      ebs: { volumeSize: 20, volumeType: ec2.EbsDeviceVolumeType.GP3 },
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, availabilityZones: [props.vpc.availabilityZones[0]] }],
      zoneAwareness: { enabled: false },
      encryptionAtRest: { enabled: true },
      nodeToNodeEncryption: true,
      enforceHttps: true,
      tlsSecurityPolicy: opensearch.TLSSecurityPolicy.TLS_1_2,
      fineGrainedAccessControl: {
        masterUserName: 'admin',
        masterUserPassword: this.searchMasterSecret.secretValueFromJson('password'),
      },
      // Slow logs also need per-index thresholds inside OpenSearch before they emit anything;
      // this wires up the destination.
      logging: {
        appLogEnabled: true,
        slowSearchLogEnabled: true,
        slowIndexLogEnabled: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Granted here, not from the app stack: the services read these endpoints, so the reverse
    // direction would be a cross-stack cycle.
    this.catalogDb.connections.allowDefaultPortFrom(props.appSecurityGroup, 'catalog service');
    this.ordersDb.connections.allowDefaultPortFrom(props.appSecurityGroup, 'orders service');
    this.searchDomain.connections.allowFrom(props.appSecurityGroup, ec2.Port.tcp(443), 'catalog service');

    new cdk.CfnOutput(this, 'CatalogDbEndpoint', { value: this.catalogDb.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'OrdersDbEndpoint', { value: this.ordersDb.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'SearchEndpoint', { value: this.searchDomain.domainEndpoint });
    new cdk.CfnOutput(this, 'CartsTableName', { value: this.cartsTable.tableName });
  }
}
