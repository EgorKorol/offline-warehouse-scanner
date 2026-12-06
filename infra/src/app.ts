import { App } from 'aws-cdk-lib';
import { WarehouseScannerStack } from './stack.js';

const app = new App();

new WarehouseScannerStack(app, 'WarehouseScannerStack', {
  env: {
    account: process.env['CDK_DEFAULT_ACCOUNT'],
    region: process.env['CDK_DEFAULT_REGION'] ?? 'ap-southeast-2',
  },
});
