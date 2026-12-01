import type { ICertificateStore } from "dweb-api-types/certificate-store";
import type { IRedisClient } from "dweb-api-types/redis";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { ILoggerService } from "dweb-api-types/logger";
import type {
  ICacheConfig,
  ICertificateStoreConfig,
} from "dweb-api-types/config";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDbCertificateStore, tableForSni } from "./dynamodb.js";
import { buildAwsCredentials } from "./credentials.js";

export class CertificateStoreNotConfiguredError extends Error {
  constructor() {
    super(
      "ASK_CERT_STORE is 'none'; certificate store lookups are not configured",
    );
    this.name = "CertificateStoreNotConfiguredError";
  }
}

/** Default binding. Loud on use so misconfiguration never silently allows. */
export class DisabledCertificateStore implements ICertificateStore {
  async hasCertificate(): Promise<boolean> {
    throw new CertificateStoreNotConfiguredError();
  }
}

/**
 * Caches only positive answers. A negative answer must not be cached: the
 * name may be issued moments later and would then be double-counted.
 */
export class CachedCertificateStore implements ICertificateStore {
  constructor(
    private readonly _inner: ICertificateStore,
    private readonly _redis: IRedisClient,
    private readonly _ttlSeconds: number,
  ) {}

  async hasCertificate(
    request: IRequestContext,
    sni: string,
  ): Promise<boolean> {
    const key = `certificate_store/${sni}`;
    if ((await this._redis.get(key)) !== null) {
      return true;
    }
    const has = await this._inner.hasCertificate(request, sni);
    if (has) {
      await this._redis.set(key, "1", this._ttlSeconds);
    }
    return has;
  }
}

/** Production store for the configured backend. Configuration is validated at startup. */
export function createCertificateStore(
  config: ICertificateStoreConfig & ICacheConfig,
  logger: ILoggerService,
  redis: IRedisClient,
): ICertificateStore {
  const cfg = config.getCertificateStoreConfig();
  if (cfg.getBackend() !== "dynamodb") {
    return new DisabledCertificateStore();
  }
  // Handler options (the SDK builds one NodeHttpHandler per client from them).
  // All three are needed; each alone leaves one hang mode open:
  //  - connectionTimeout: TCP connect never completes
  //  - requestTimeout + throwOnRequestTimeout: no complete response headers
  //    in time, even while bytes trickle (without throwOnRequestTimeout the
  //    SDK only logs a warning and keeps waiting)
  //  - socketTimeout: headers arrived but the body stalls (requestTimeout is
  //    cleared once headers arrive)
  const requestHandler = {
    connectionTimeout: 1000,
    requestTimeout: 1000,
    throwOnRequestTimeout: true,
    socketTimeout: 1000,
  };
  const inner = new DynamoDbCertificateStore(
    new DynamoDBClient({
      // bounds every DynamoDB call; passed to the credential providers too so
      // their STS/SSO clients get the same bounds
      requestHandler,
      // region from AWS_REGION; credentials: static keys, then OIDC if a role ARN is set, then SDK defaults
      credentials: buildAwsCredentials({
        roleArn: cfg.getAwsRoleArn(),
        tokenSource: cfg.getOidcTokenSource(),
        audience: cfg.getOidcAudience(),
        gcpIdentityUrl: cfg.getGcpIdentityUrl(),
        clientConfig: { requestHandler },
      }),
    }),
    // per-gateway table by suffix, else the single default table (validated at startup)
    (sni) => tableForSni(sni, cfg.getDynamoDbTables(), cfg.getDynamoDbTable()),
    cfg.getIssuerKeys(),
    logger,
  );
  return new CachedCertificateStore(inner, redis, config.getCacheConfig().getTtl());
}
