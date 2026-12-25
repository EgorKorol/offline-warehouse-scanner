import { fileURLToPath } from 'node:url';
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_ec2 as ec2,
  aws_ecr_assets as ecrAssets,
  aws_ecs as ecs,
  aws_ecs_patterns as ecsPatterns,
  aws_iam as iam,
  aws_rds as rds,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export class WarehouseScannerStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

    // natGateways: 0 avoids ~$32/mo idle NAT charges; Fargate tasks run with public IP for ECR pull while RDS stays isolated.
    const vpc = new ec2.Vpc(this, 'WarehouseVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'PublicEdge',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'IsolatedDb',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
    });

    const database = new rds.DatabaseInstance(this, 'WarehousePostgres', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.of('18', '18'),
      }),
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T4G,
        ec2.InstanceSize.MICRO,
      ),
      databaseName: 'warehouse',
      credentials: rds.Credentials.fromGeneratedSecret('warehouse'),
      allocatedStorage: 20,
      maxAllocatedStorage: 20,
      storageEncrypted: true,
      multiAz: false,
      publiclyAccessible: false,
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const cluster = new ecs.Cluster(this, 'WarehouseCluster', { vpc });

    const fargateService = new ecsPatterns.ApplicationLoadBalancedFargateService(
      this,
      'WarehouseApiService',
      {
        cluster,
        cpu: 256,
        memoryLimitMiB: 512,
        desiredCount: 1,
        circuitBreaker: { rollback: true },
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        assignPublicIp: true,
        taskSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        publicLoadBalancer: true,
        taskImageOptions: {
          image: ecs.ContainerImage.fromAsset(repoRoot, {
            file: 'apps/api/Dockerfile',
            platform: ecrAssets.Platform.LINUX_AMD64,
          }),
          containerPort: 3001,
          environment: {
            PORT: '3001',
            PGHOST: database.dbInstanceEndpointAddress,
            PGPORT: database.dbInstanceEndpointPort,
            PGDATABASE: 'warehouse',
            PGUSER: 'warehouse',
            PGSSLMODE: 'no-verify',
          },
          ...(database.secret
            ? {
                secrets: {
                  PGPASSWORD: ecs.Secret.fromSecretsManager(
                    database.secret,
                    'password',
                  ),
                },
              }
            : {}),
        },
      },
    );

    fargateService.targetGroup.configureHealthCheck({
      path: '/api/health',
      healthyHttpCodes: '200',
      interval: Duration.seconds(15),
    });

    database.connections.allowFrom(fargateService.service, ec2.Port.tcp(5432));

    const webBucket = new s3.Bucket(this, 'WarehouseWebBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const apiOrigin = new origins.LoadBalancerV2Origin(
      fargateService.loadBalancer,
      {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
        readTimeout: Duration.seconds(60),
      },
    );

    const distribution = new cloudfront.Distribution(
      this,
      'WarehouseDistribution',
      {
        defaultRootObject: 'index.html',
        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
        additionalBehaviors: {
          '/api/*': {
            origin: apiOrigin,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
          },
        },
        errorResponses: [
          {
            httpStatus: 403,
            responseHttpStatus: 200,
            responsePagePath: '/index.html',
          },
          {
            httpStatus: 404,
            responseHttpStatus: 200,
            responsePagePath: '/index.html',
          },
        ],
      },
    );

    new s3deploy.BucketDeployment(this, 'WarehouseWebDeploy', {
      sources: [s3deploy.Source.asset(`${repoRoot}/apps/web/dist`)],
      destinationBucket: webBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    const githubOidc = new iam.OpenIdConnectProvider(this, 'GitHubOidcProvider', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const githubDeployRole = new iam.Role(this, 'GitHubDeployRole', {
      assumedBy: new iam.WebIdentityPrincipal(
        githubOidc.openIdConnectProviderArn,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          },
          StringLike: {
            'token.actions.githubusercontent.com:sub':
              'repo:EgorKorol/offline-warehouse-scanner:ref:refs/heads/main',
          },
        },
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AdministratorAccess'),
      ],
    });

    new CfnOutput(this, 'LiveDemoUrl', {
      value: `https://${distribution.distributionDomainName}`,
    });
    new CfnOutput(this, 'GitHubOidcRoleArn', {
      value: githubDeployRole.roleArn,
    });
  }
}
