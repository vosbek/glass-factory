// Network enforcement of a runtime's egress policy (S-042, S-044). A runtime whose policy is `open` runs in AgentCore's
// public network mode. Any other policy runs in VPC mode, in a VPC of its own (one per distinct policy, one NAT
// gateway each, subnets in AgentCore's zones by zone ID), whose Route 53 Resolver DNS Firewall allows the platform
// names (`platformDomains`) and then applies the policy: deny-all blocks every other name; allow-list blocks its denied
// hosts, allows its allowed hosts and blocks the rest; deny-list blocks its denied hosts and allows the rest. An
// allowed name's CNAME chain is trusted (a CDN or another AWS name behind it resolves); a blocked name answers NXDOMAIN.
//
// What a deny-all runner can still reach, exactly:
// - by name, the platform names only: the regional endpoints of the Bedrock control plane, Bedrock runtime (on the
//   direct model route only: on the gateway route, D-25, no runner role can invoke Bedrock, and sessions' model calls
//   go to the gateway), AgentCore (and every `*.gateway.bedrock-agentcore` name of the region, the model gateway's
//   included), DynamoDB, SSM, Secrets Manager, STS (also global), Logs,
//   S3 (path style and every `*.s3` bucket name of the region), ECR's API and this account's registry. Names under
//   those services that other accounts control (another account's AgentCore gateway, its bucket's virtual-host name)
//   still resolve: the DNS Firewall cannot tell them apart (L-12, Task 11).
// - through the gateway endpoints, S3 in the region reaches only this deployment's trees and sessions buckets (and
//   ECR's image layer bucket), and DynamoDB only the runs and ledger tables: another account's bucket or table in the
//   region is refused by the endpoint policy, whatever its name resolves to.
// - by address, anything: a connection to a literal IP address is not blocked (L-12); the VPC's flow logs record it.
//   The other services above (STS, SSM, Bedrock, …) are reached through the NAT gateway with the caller's own
//   credentials: a session holding other credentials could use them there.
// @anchor deviation L-12: the VPC and DNS firewall that enforce a runtime's egress policy at DNS, not by address
import { Aws, RemovalPolicy } from 'aws-cdk-lib';
import { CfnSubnet, FlowLogDestination, FlowLogTrafficType, GatewayVpcEndpointAwsService, SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import type { ISubnet, SubnetSelection } from 'aws-cdk-lib/aws-ec2';
import { AnyPrincipal, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnFirewallDomainList, CfnFirewallRuleGroup, CfnFirewallRuleGroupAssociation } from 'aws-cdk-lib/aws-route53resolver';
import { normHost } from '@glass-factory/runtime';
import { Construct } from 'constructs';
import type { PlannedRuntime } from '../../tools/infra/plan.ts';

type Policy = PlannedRuntime['policy'];

/**
 * The names a VPC runtime resolves whatever its policy: the regional endpoints of the services the runner calls
 * (Claude Code's model calls: Bedrock runtime on the direct route, the model gateway on the gateway route (D-25); its
 * GetInferenceProfile on the control plane; the run store, ledger, spill, transcripts and tree snapshots; model
 * parameters; tree secrets; the worker role's AssumeRole; logs), and ECR for the image pull. `account` is the
 * account's id (a token in a stack).
 */
export function platformDomains(region: string, account: string, modelRoute: 'direct' | 'gateway'): string[] {
  const r = `${region}.amazonaws.com`;
  return [
    ...(modelRoute === 'direct' ? [`bedrock-runtime.${r}`] : []), `bedrock.${r}`,
    `bedrock-agentcore.${r}`, `*.gateway.bedrock-agentcore.${r}`,
    `dynamodb.${r}`, `ssm.${r}`, `secretsmanager.${r}`,
    `sts.${r}`, 'sts.amazonaws.com', `logs.${r}`,
    `s3.${r}`, `*.s3.${r}`,
    `api.ecr.${r}`, `${account}.dkr.ecr.${r}`,
  ];
}

/** ECR keeps image layers in this bucket of the region: an image pull through the S3 gateway endpoint reads it. */
export const ecrLayerBucket = (region: string): string => `prod-${region}-starport-layer-bucket`;

export interface FirewallRule {
  /** Names its domain list: `platform`, `denied`, `allowed` or `all`. */
  list: 'platform' | 'denied' | 'allowed' | 'all';
  action: 'ALLOW' | 'BLOCK';
  domains: string[];
  priority: number;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The DNS names of a host list, as the egress hook compares them (`normHost`: lower case, no trailing dot), sorted and
 * without repeats. An IP address has no name to block or allow at DNS, so it is left out (L-12).
 */
export function dnsDomains(hosts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const h of hosts) {
    const n = normHost(h);
    if (n !== null && !IPV4.test(n) && !n.includes(':')) out.add(n);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** True when the policy needs network enforcement (anything but `open`). */
export const enforced = (p: Policy): boolean => p.mode !== 'open';

/** The DNS Firewall rules of a policy, in priority order, `platform` being `platformDomains`. `open` has none. */
export function firewallRules(p: Policy, platform: readonly string[]): FirewallRule[] {
  if (!enforced(p)) return [];
  const rules: Omit<FirewallRule, 'priority'>[] = [{ list: 'platform', action: 'ALLOW', domains: [...platform] }];
  const denied = dnsDomains(p.deniedHosts);
  if (p.mode !== 'deny-all' && denied.length > 0) rules.push({ list: 'denied', action: 'BLOCK', domains: denied });
  const allowed = dnsDomains(p.allowedHosts);
  if (p.mode === 'allow-list' && allowed.length > 0) rules.push({ list: 'allowed', action: 'ALLOW', domains: allowed });
  if (p.mode === 'deny-all' || p.mode === 'allow-list') rules.push({ list: 'all', action: 'BLOCK', domains: ['*'] });
  return rules.map((r, i) => ({ ...r, priority: (i + 1) * 100 }));
}

export interface EgressVpcProps {
  prefix: string;
  region: string;
  policy: Policy;
  /** Two availability zone IDs AgentCore supports in VPC mode (`azIdsFor`). */
  azIds: string[];
  /**
   * The buckets the runtimes use (names), each with the key patterns they read or write (`*`, `runs/*`), and those of
   * them they may also delete in (`deletes`, none by default).
   */
  buckets: { name: string; keys: string[]; deletes?: string[] }[];
  /** The ARNs of the tables the runtimes use. */
  tables: string[];
  /** How the runtimes reach models: Bedrock runtime is resolvable on the direct route only. */
  modelRoute: 'direct' | 'gateway';
}

/** A VPC for the runtimes of one egress policy, with its DNS Firewall rule group associated and gateway endpoints. */
export class EgressVpc extends Construct {
  readonly vpc: Vpc;
  readonly securityGroup: SecurityGroup;
  readonly subnets: SubnetSelection = { subnetType: SubnetType.PRIVATE_WITH_EGRESS };

  constructor(scope: Construct, id: string, props: EgressVpcProps) {
    super(scope, id);
    const { policy, prefix, region, azIds } = props;
    if (!enforced(policy)) throw new Error(`network: policy ${policy.key} is open and needs no VPC`);
    const flowLogs = new LogGroup(this, 'FlowLogs', { retention: RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN });
    this.vpc = new Vpc(this, 'Vpc', {
      maxAzs: azIds.length, natGateways: 1, restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'public', subnetType: SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'runtimes', subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      flowLogs: { all: { destination: FlowLogDestination.toCloudWatchLogs(flowLogs), trafficType: FlowLogTrafficType.ALL } },
    });
    // Zone names map to zone IDs per account: place each subnet by ID, the n-th subnet of each group in the n-th zone.
    for (const group of [this.vpc.publicSubnets, this.vpc.privateSubnets]) {
      if (group.length !== azIds.length) throw new Error(`network: expected ${azIds.length} subnets per group, got ${group.length}`);
      group.forEach((s: ISubnet, i) => {
        const cfn = s.node.defaultChild as CfnSubnet;
        cfn.addPropertyDeletionOverride('AvailabilityZone');
        cfn.addPropertyOverride('AvailabilityZoneId', azIds[i]);
      });
    }
    // Outbound is open at the network layer: names are filtered by the DNS Firewall, addresses are not (L-12).
    this.securityGroup = new SecurityGroup(this, 'Runtimes', {
      vpc: this.vpc, allowAllOutbound: true, description: `${prefix}: runtimes with egress policy ${policy.key} (${policy.mode}); no inbound`,
    });

    // S3 and DynamoDB in the region go through gateway endpoints whose policies name this deployment's resources only.
    const s3 = this.vpc.addGatewayEndpoint('S3', { service: GatewayVpcEndpointAwsService.S3, subnets: [this.subnets] });
    const bucketArn = (name: string) => `arn:${Aws.PARTITION}:s3:::${name}`;
    s3.addToPolicy(new PolicyStatement({
      sid: 'DeploymentObjects', principals: [new AnyPrincipal()], actions: ['s3:GetObject', 's3:PutObject'],
      resources: props.buckets.flatMap((b) => b.keys.map((k) => `${bucketArn(b.name)}/${k}`)),
    }));
    const deletes = props.buckets.flatMap((b) => (b.deletes ?? []).map((k) => `${bucketArn(b.name)}/${k}`));
    if (deletes.length > 0) {
      s3.addToPolicy(new PolicyStatement({ sid: 'DeploymentDeletes', principals: [new AnyPrincipal()], actions: ['s3:DeleteObject'], resources: deletes }));
    }
    s3.addToPolicy(new PolicyStatement({
      sid: 'DeploymentListing', principals: [new AnyPrincipal()], actions: ['s3:ListBucket'],
      resources: props.buckets.filter((b) => b.keys.some((k) => k !== '*')).map((b) => bucketArn(b.name)),
    }));
    s3.addToPolicy(new PolicyStatement({
      sid: 'ImageLayers', principals: [new AnyPrincipal()], actions: ['s3:GetObject'], resources: [`${bucketArn(ecrLayerBucket(region))}/*`],
    }));
    const ddb = this.vpc.addGatewayEndpoint('DynamoDb', { service: GatewayVpcEndpointAwsService.DYNAMODB, subnets: [this.subnets] });
    ddb.addToPolicy(new PolicyStatement({
      sid: 'DeploymentTables', principals: [new AnyPrincipal()],
      actions: ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'], resources: props.tables,
    }));

    const rules: CfnFirewallRuleGroup.FirewallRuleProperty[] = firewallRules(policy, platformDomains(region, Aws.ACCOUNT_ID, props.modelRoute)).map((r) => {
      const list = new CfnFirewallDomainList(this, `${r.list[0]!.toUpperCase()}${r.list.slice(1)}Domains`, { name: `${prefix}-${policy.key}-${r.list}`, domains: r.domains });
      return {
        action: r.action, priority: r.priority, firewallDomainListId: list.attrId,
        ...(r.action === 'BLOCK' ? { blockResponse: 'NXDOMAIN' } : { firewallDomainRedirectionAction: 'TRUST_REDIRECTION_DOMAIN' }),
      };
    });
    const group = new CfnFirewallRuleGroup(this, 'RuleGroup', { name: `${prefix}-${policy.key}-${policy.mode}`, firewallRules: rules });
    // No mutation protection: a policy edit replaces this VPC and its association, and CloudFormation (the change
    // control here) must be able to delete the old association.
    new CfnFirewallRuleGroupAssociation(this, 'Association', {
      firewallRuleGroupId: group.attrId, vpcId: this.vpc.vpcId, priority: 101, mutationProtection: 'DISABLED', name: `${prefix}-${policy.key}`,
    });
  }
}
