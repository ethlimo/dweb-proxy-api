export interface IConfigurationEnsSocials {
  getConfigEnsSocialsEndpoint: () => {
    getEnsSocialsEndpoint: null | ((ensName: string) => string);
  };
}

export interface IConfigurationEnsWebsiteRedirect {
  getConfigEnsWebsiteRedirect: () => {
    getEnabled: () => boolean;
  };
}

export interface IConfigurationIpfs {
  getConfigIpfsBackend: () => {
    getBackend: () => string;
    getSubdomainSupport: () => boolean;
  };
}

export interface IConfigurationArweave {
  getConfigArweaveBackend: () => {
    getBackend: () => string;
  };
}

export interface IConfigurationSwarm {
  getConfigSwarmBackend: () => {
    getBackend: () => string;
  };
}

export interface IConfigurationTon {
  getConfigTonBackend: () => {
    getBackend: () => string;
    getEnabled: () => boolean;
  };
  getConfigTonStorageBackend: () => {
    getBackend: () => string;
  };
}

export interface IConfigurationEthereum {
  getConfigEthereumBackend: () => {
    getBackend: () => string;
    getChainId: () => number;
  };
}

export interface IConfigurationEthereumFailover {
  getConfigEthereumFailover: () => {
    getStallTimeout: () => number;
    getProviderStallTimeout: () => number;
    getQuorum: () => number;
    getPrimaryFailoverBackend: () => string | null;
    getSecondaryFailoverBackend: () => string | null;
  };
}

export interface IConfigurationGnosis {
  getConfigGnosisBackend: () => {
    getBackend: () => string;
  };
}

export interface IConfigurationBase {
  getConfigBaseBackend: () => {
    getBackend: () => string;
    getEnabled: () => boolean;
  };
}

export type IConfigurationLogger = {
  getLoggerConfig: () => {
    getLevel: () => "warn" | "error" | "info" | "debug";
  };
};

export type HostnameSubstitutionConfiguration = {
  [key: string]: string;
};

export interface IConfigHostnameSubstitution {
  getHostnameSubstitutionConfig: () => HostnameSubstitutionConfiguration;
}

export interface IDomainQueryConfig {
  getDomainQueryConfig: () => {
    getDomainsApiEndpoint: () => string;
    getMaxHops: () => number;
    getTimeoutMs?: () => number;
    getBlacklistRecursion: () => boolean;
  } | null;
  // names with more labels are treated as blacklisted without a lookup;
  // applies whether or not a domains api endpoint is configured
  getBlacklistMaxLabels: () => number;
}

export interface IConfigurationCcipRead {
  getConfigCcipRead: () => {
    // deadline for one CCIP-read gateway request, redirects included
    getTimeoutMs: () => number;
    // deadline for all gateway requests of one contract call, every
    // OffchainLookup round it chains included; undefined: 2 x getTimeoutMs()
    getCallTimeoutMs: () => number | undefined;
  };
}

export interface IRedisConfig {
  getRedisConfig: () => {
    getUrl: () => string;
  };
}

export interface ICacheConfig {
  getCacheConfig: () => {
    getTtl: () => number;
    // how long (ms) concurrent requests may join a running lookup for the
    // same key (SharedLookupCacheService)
    getSharedLookupMaxJoinMs: () => number;
  };
}

export interface IAskEndpointConfig {
  getConfigAskEndpoint: () => {
    getMaxLabelLimit: () => number;
    getRateEnabled: () => boolean;
    getRateLimit: () => number;
    getRatePeriod: () => number;
    getParentRateLimit: () => number;
    getParentRatePeriod: () => number;
    getParentRateOverride: (parent: string) => number | undefined;
  };
}

export type CertificateStoreBackend = "none" | "dynamodb";
export type OidcTokenSource = "gcp-metadata" | "file";

export interface ICertificateStoreConfig {
  getCertificateStoreConfig: () => {
    getBackend: () => CertificateStoreBackend;
    getDynamoDbTable: () => string | undefined;
    /** Gateway suffix (e.g. "eth.limo") to the table that gateway's Caddy writes. */
    getDynamoDbTables: () => Record<string, string>;
    getIssuerKeys: () => string[];
    getAwsRoleArn: () => string | undefined;
    getOidcTokenSource: () => OidcTokenSource | undefined;
    getOidcAudience: () => string | undefined;
    getGcpIdentityUrl: () => string;
  };
}

// Specific to dweb-proxy-api; the eth.limo production instance of dweb-api
// doesn't use it (limit 0 = disabled).
export interface IClientRateLimitConfig {
  getClientRateLimitConfig: () => {
    // requests allowed per client ip and period, 0 disables the limit
    getLimit: () => number;
    // period in seconds
    getPeriod: () => number;
    // value for express "trust proxy", empty string leaves it unset
    getTrustProxy: () => string;
    // key for hashing client addresses, empty means a random key shared by
    // the workers of one cluster (see clientRateLimit.ts)
    getSecret: () => string;
  };
}

export interface IConfigurationServerRouter {
  getRouterConfig: () => {
    getRouterListenPort: () => string;
    getRouterEnabled: () => boolean;
  };
}
export interface IConfigurationServerDnsquery {
  getDnsqueryRouterConfig: () => {
    getDnsqueryRouterListenPort: () => string;
    getDnsqueryRouterEnabled: () => boolean;
  };
}
export interface IConfigurationServerAsk {
  getAskRouterConfig: () => {
    getAskRouterListenPort: () => string;
    getAskRouterEnabled: () => boolean;
  };
}

export interface IConfigurationKubo {
  getKuboConfiguration: () => {
    getKuboApiUrl: () => URL | null;
    getKuboTimeoutMs: () => number | null;
    getKuboAuth: () => string | null;
  };
}

export interface ICondfigurationDataUrlEndpoint {
  getDataUrlConfig: () => {
    getConfigDataUrlEndpoint: () => URL | undefined;
  };
}

export interface IConfigurationDataUrlServer {
  getDataUrlServerConfig: () => {
    getDataUrlServerListenPort: () => number;
    getDataUrlMaxLength: () => number;
    getDataUrlEnabled: () => boolean;
  };
}

export interface IClusterConfig {
  getClusterConfig: () => {
    getWorkers: () => number;
    getMaxInflight: () => number;
    getMaxLagMs: () => number;
    getOverloadGraceMs: () => number;
    getNoHeartbeatMs: () => number;
    getCatastrophicRestarts: () => number;
    getCatastrophicWindowMs: () => number;
    // 0 means the metrics endpoint is disabled
    getMetricsPort?: () => number;
  };
}
