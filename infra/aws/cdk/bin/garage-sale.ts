#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import { AppStack } from '../lib/app-stack';
import { DataStack } from '../lib/data-stack';
import { FoundationStack } from '../lib/foundation-stack';
import { NetworkStack } from '../lib/network-stack';
import { ObservabilityStack } from '../lib/observability-stack';

const app = new cdk.App();

const env = {
  account: '363437155704',
  region: 'us-west-2',
};

const zoneName = 'field-engineering.playerzero.run';
const logRetention = logs.RetentionDays.ONE_WEEK;

new FoundationStack(app, 'GarageSaleFoundation', {
  env,
  description: 'GitHub OIDC roles, budget guardrails, DNS and TLS for the garage-sale demo lab',
  githubRepo: 'goplayerzero/customer-demos',
  deployEnvironmentName: 'aws-lab',
  zoneName,
  budgetLimitUsd: 300,
  budgetAlertEmail: 'derek.ross@playerzero.ai',
});

const network = new NetworkStack(app, 'GarageSaleNetwork', {
  env,
  description: 'VPC, load balancer, TLS and DNS for the garage-sale demo lab',
  zoneName,
  storefrontSubdomain: 'garage-sale',
  vpcCidr: '10.30.0.0/16',
});

const data = new DataStack(app, 'GarageSaleData', {
  env,
  description: 'Managed datastores and their logs for the garage-sale demo lab',
  vpc: network.vpc,
  appSecurityGroup: network.appSecurityGroup,
  logRetention,
  dbInstanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.MICRO),
  openSearchInstanceType: 't3.small.search',
});

// Carries Redis and RabbitMQ today; the trace and log stack joins it next.
const observability = new ObservabilityStack(app, 'GarageSaleObservability', {
  env,
  description: 'Observability host, plus the datastores not worth a managed service',
  vpc: network.vpc,
  appSecurityGroup: network.appSecurityGroup,
  instanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.LARGE),
});

new AppStack(app, 'GarageSaleApp', {
  env,
  description: 'The five storefront services on Fargate',
  vpc: network.vpc,
  loadBalancer: network.loadBalancer,
  uiTargetGroup: network.uiTargetGroup,
  securityGroup: network.appSecurityGroup,
  data,
  logRetention,
  // Matches compose/images.yml, which pins the published images to the subtree's split commit.
  imageTag: '1.6.2',
  useSpot: true,
  redisEndpoint: observability.redisEndpoint,
  messaging: {
    host: observability.messagingEndpoint,
    credentials: observability.messagingCredentials,
  },
});

cdk.Tags.of(app).add('Project', 'garage-sale');
cdk.Tags.of(app).add('ManagedBy', 'cdk');
