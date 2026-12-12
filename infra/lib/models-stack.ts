// The models stack: one application inference profile per logical model in the config (AWS's cost-attribution unit,
// copied from a system-defined profile), its ARN in SSM at /<prefix>/models/<logical>, and the model route at
// /<prefix>/models/route. The runtime maps logical names to ARNs only through these parameters (SsmModelResolver).
// @anchor support: the application inference profiles of the logical models and their SSM parameters
import { Stack } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { CfnApplicationInferenceProfile } from 'aws-cdk-lib/aws-bedrock';
import { ParameterTier, StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { anchor } from './anchors.ts';
import type { DeployConfig } from './config.ts';

export interface ModelsStackProps extends StackProps {
  config: DeployConfig;
  /** The logical models the trees use (`InfraPlan.models`): each must be in the config. */
  used: string[];
}

/** A construct id from a logical model name: `claude-haiku-5-5` → `ClaudeHaiku55`. */
const idOf = (logical: string): string => logical.split(/[^A-Za-z0-9]+/).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');

export class ModelsStack extends Stack {
  /** Logical model name to its application inference profile. */
  readonly profiles: Record<string, CfnApplicationInferenceProfile> = {};
  /** The id of each profile's source, the system-defined profile (`copyFrom`), by logical name. */
  readonly sources: Record<string, string> = {};

  constructor(scope: Construct, id: string, props: ModelsStackProps) {
    super(scope, id, props);
    const { config } = props;
    anchor(this, 'support');
    const missing = props.used.filter((m) => !Object.hasOwn(config.models, m)).sort();
    if (missing.length > 0) {
      throw new Error(`config.models: the trees use ${missing.join(', ')}, which deploy.config.json does not provision; add each with its copyFrom`);
    }
    for (const logical of Object.keys(config.models).sort()) {
      const copyFrom = config.models[logical]!.copyFrom;
      const profile = new CfnApplicationInferenceProfile(this, `${idOf(logical)}Profile`, {
        inferenceProfileName: `${config.prefix}-${logical}`,
        description: `${config.prefix}: logical model ${logical}`,
        modelSource: { copyFrom: this.formatArn({ service: 'bedrock', resource: 'inference-profile', resourceName: copyFrom }) },
      });
      this.profiles[logical] = profile;
      this.sources[logical] = copyFrom;
      new StringParameter(this, `${idOf(logical)}Parameter`, {
        parameterName: `/${config.prefix}/models/${logical}`, stringValue: profile.attrInferenceProfileArn, tier: ParameterTier.STANDARD,
        description: `The application inference profile of ${logical}`,
      });
    }
    new StringParameter(this, 'RouteParameter', {
      parameterName: `/${config.prefix}/models/route`, stringValue: config.modelRoute, tier: ParameterTier.STANDARD, description: 'How sessions reach Bedrock',
    });
  }

  /** The ARNs of every profile (tokens). */
  get profileArns(): string[] {
    return Object.values(this.profiles).map((p) => p.attrInferenceProfileArn);
  }
}
