// Network enforcement of a runtime's egress policy (S-042, S-044). A runtime whose policy is `open` runs in AgentCore's
// public network mode. Any other policy runs in VPC mode, in a VPC of its own (one per distinct policy, one NAT
// gateway each), whose Route 53 Resolver DNS Firewall allows the platform's own domains (`*.amazonaws.com`) and then
// applies the policy: deny-all blocks every other name; allow-list blocks its denied hosts, allows its allowed hosts
// and blocks the rest; deny-list blocks its denied hosts and allows the rest. Enforcement is by DNS only: a connection
// to a literal IP address is not blocked (limit L-12); the VPC's flow logs record it.
// @anchor support: the VPC and DNS firewall that enforce a runtime's egress policy at DNS
import { RemovalPolicy } from 'aws-cdk-lib';
import { FlowLogDestination, FlowLogTrafficType, SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import type { SubnetSelection } from 'aws-cdk-lib/aws-ec2';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnFirewallDomainList, CfnFirewallRuleGroup, CfnFirewallRuleGroupAssociation } from 'aws-cdk-lib/aws-route53resolver';
import { normHost } from '@glass-factory/runtime';
import { Construct } from 'constructs';
import type { PlannedRuntime } from '../../tools/infra/plan.ts';

type Policy = PlannedRuntime['policy'];

/** The platform's own domains, always reachable: Bedrock, ECR, S3, DynamoDB, SQS, CloudWatch, STS, AgentCore. */
export const PLATFORM_DOMAINS: readonly string[] = ['*.amazonaws.com'];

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

/** The DNS Firewall rules of a policy, in priority order. `open` has none. */
export function firewallRules(p: Policy): FirewallRule[] {
  if (!enforced(p)) return [];
  const rules: Omit<FirewallRule, 'priority'>[] = [{ list: 'platform', action: 'ALLOW', domains: [...PLATFORM_DOMAINS] }];
  const denied = dnsDomains(p.deniedHosts);
  if (p.mode !== 'deny-all' && denied.length > 0) rules.push({ list: 'denied', action: 'BLOCK', domains: denied });
  const allowed = dnsDomains(p.allowedHosts);
  if (p.mode === 'allow-list' && allowed.length > 0) rules.push({ list: 'allowed', action: 'ALLOW', domains: allowed });
  if (p.mode === 'deny-all' || p.mode === 'allow-list') rules.push({ list: 'all', action: 'BLOCK', domains: ['*'] });
  return rules.map((r, i) => ({ ...r, priority: (i + 1) * 100 }));
}

export interface EgressVpcProps {
  prefix: string;
  policy: Policy;
}

/** A VPC for the runtimes of one egress policy, with its DNS Firewall rule group associated. */
export class EgressVpc extends Construct {
  readonly vpc: Vpc;
  readonly securityGroup: SecurityGroup;
  readonly subnets: SubnetSelection = { subnetType: SubnetType.PRIVATE_WITH_EGRESS };

  constructor(scope: Construct, id: string, props: EgressVpcProps) {
    super(scope, id);
    const { policy, prefix } = props;
    if (!enforced(policy)) throw new Error(`network: policy ${policy.key} is open and needs no VPC`);
    const flowLogs = new LogGroup(this, 'FlowLogs', { retention: RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN });
    this.vpc = new Vpc(this, 'Vpc', {
      maxAzs: 2, natGateways: 1, restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'public', subnetType: SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'runtimes', subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
      flowLogs: { all: { destination: FlowLogDestination.toCloudWatchLogs(flowLogs), trafficType: FlowLogTrafficType.ALL } },
    });
    // Outbound is open at the network layer: names are filtered by the DNS Firewall, addresses are not (L-12).
    this.securityGroup = new SecurityGroup(this, 'Runtimes', {
      vpc: this.vpc, allowAllOutbound: true, description: `${prefix}: runtimes with egress policy ${policy.key} (${policy.mode}); no inbound`,
    });
    const rules: CfnFirewallRuleGroup.FirewallRuleProperty[] = firewallRules(policy).map((r) => {
      const list = new CfnFirewallDomainList(this, `${r.list[0]!.toUpperCase()}${r.list.slice(1)}Domains`, { name: `${prefix}-${policy.key}-${r.list}`, domains: r.domains });
      return { action: r.action, priority: r.priority, firewallDomainListId: list.attrId, ...(r.action === 'BLOCK' ? { blockResponse: 'NXDOMAIN' } : {}) };
    });
    const group = new CfnFirewallRuleGroup(this, 'RuleGroup', { name: `${prefix}-${policy.key}-${policy.mode}`, firewallRules: rules });
    new CfnFirewallRuleGroupAssociation(this, 'Association', {
      firewallRuleGroupId: group.attrId, vpcId: this.vpc.vpcId, priority: 101, mutationProtection: 'ENABLED', name: `${prefix}-${policy.key}`,
    });
  }
}
