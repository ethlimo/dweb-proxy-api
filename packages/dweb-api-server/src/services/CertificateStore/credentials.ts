import {
  createCredentialChain,
  fromEnv,
  fromNodeProviderChain,
  fromTokenFile,
  fromWebToken,
} from "@aws-sdk/credential-providers";
import type {
  AwsCredentialIdentity,
  AwsCredentialIdentityProvider,
} from "@aws-sdk/types";

export type OidcTokenSource = "gcp-metadata" | "file";

export interface AwsCredentialConfig {
  roleArn?: string;
  tokenSource?: OidcTokenSource;
  audience?: string;
  /** GCP metadata identity endpoint; from ASK_CERT_STORE_GCP_IDENTITY_URL. */
  gcpIdentityUrl?: string;
  clientConfig?: object;
}

type WebIdentityParams = {
  roleArn: string;
  webIdentityToken: string;
  roleSessionName: string;
  clientConfig?: object;
};

/** Injection points for tests. Production uses the globals. */
export interface AwsCredentialDeps {
  fetch?: typeof fetch;
  assumeRoleWithWebIdentity?: (
    p: WebIdentityParams,
  ) => Promise<AwsCredentialIdentity>;
}

const METADATA_TIMEOUT_MS = 1000;
const SESSION_NAME = "dweb-api-ask";

async function googleIdToken(
  identityUrl: string,
  audience: string,
  f: typeof fetch,
): Promise<string> {
  const url = new URL(identityUrl);
  url.searchParams.set("audience", audience);
  url.searchParams.set("format", "full");
  const res = await f(
    url.toString(),
    {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    throw new Error(`GCP metadata identity request failed: ${res.status}`);
  }
  return res.text();
}

/**
 * Order: static keys from the environment (SDK fromEnv: a partial key pair
 * is skipped, as everywhere else in the SDK), then OIDC web identity when a
 * role ARN is configured, then the SDK default chain. The DynamoDB client
 * memoizes the result and refreshes near `expiration`, so the OIDC branch
 * fetches a fresh token on every refresh. A metadata or STS failure rejects
 * the whole chain, which the ask handler treats as a store error and fails
 * open.
 */
export function buildAwsCredentials(
  cfg: AwsCredentialConfig,
  deps: AwsCredentialDeps = {},
): AwsCredentialIdentityProvider {
  const f = deps.fetch ?? fetch;
  const clientConfig = cfg.clientConfig ? { clientConfig: cfg.clientConfig } : {};

  // 1. static keys
  const providers: AwsCredentialIdentityProvider[] = [fromEnv()];

  // 2. OIDC web identity
  if (cfg.roleArn) {
    const roleArn = cfg.roleArn;
    if (cfg.tokenSource === "gcp-metadata") {
      const identityUrl = cfg.gcpIdentityUrl;
      if (!identityUrl) {
        throw new Error(
          "ASK_CERT_STORE_GCP_IDENTITY_URL is required for the gcp-metadata token source",
        );
      }
      const audience = cfg.audience || roleArn;
      providers.push(async (props) => {
        const params = {
          roleArn,
          roleSessionName: SESSION_NAME,
          webIdentityToken: await googleIdToken(identityUrl, audience, f),
          ...clientConfig,
        };
        return deps.assumeRoleWithWebIdentity
          ? deps.assumeRoleWithWebIdentity(params)
          : fromWebToken(params)(props);
      });
    } else if (cfg.tokenSource === "file") {
      // token path from AWS_WEB_IDENTITY_TOKEN_FILE (validated at startup)
      providers.push(
        fromTokenFile({ roleArn, roleSessionName: SESSION_NAME, ...clientConfig }),
      );
    }
  }

  // 3. everything else the SDK knows about (ECS task role, EC2 profile, shared config)
  providers.push(fromNodeProviderChain(clientConfig));

  return createCredentialChain(...providers);
}
