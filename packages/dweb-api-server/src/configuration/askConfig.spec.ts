import { expect } from "chai";
import { describe, it } from "mocha";
import {
  TestConfigurationService,
  certStoreFromEnv,
  parentRateFromEnv,
  parseDynamoDbTables,
  parseParentRateOverrides,
  prepareAskConfiguration,
  validateAskConfiguration,
} from "./index.js";

describe("parseParentRateOverrides", function () {
  it("returns {} for undefined", function () {
    expect(parseParentRateOverrides(undefined)).to.deep.equal({});
  });
  it("parses a valid map", function () {
    expect(parseParentRateOverrides('{"base.eth": 0, "big.eth": 500}')).to.deep.equal({ "base.eth": 0, "big.eth": 500 });
  });
  it("rejects malformed json", function () {
    expect(() => parseParentRateOverrides("{nope")).to.throw(/ASK_PARENT_RATE_OVERRIDES/);
  });
  it("rejects non-integer or negative values", function () {
    expect(() => parseParentRateOverrides('{"a.eth": "10"}')).to.throw(/ASK_PARENT_RATE_OVERRIDES/);
    expect(() => parseParentRateOverrides('{"a.eth": -1}')).to.throw(/ASK_PARENT_RATE_OVERRIDES/);
  });
});

describe("validateAskConfiguration", function () {
  function cfg() {
    const t = new TestConfigurationService();
    let inner: any;
    t.set((c) => { inner = c; });
    return inner;
  }
  it("accepts the defaults", function () {
    expect(() => validateAskConfiguration(cfg())).to.not.throw();
  });
  it("accepts a parent limit without a store: the budget stays inert instead of crashing", function () {
    const c = cfg();
    c.ask.parent_rate.limit = 10;
    c.ask.cert_store.backend = "none";
    expect(() => validateAskConfiguration(c)).to.not.throw();
  });
  it("rejects dynamodb without a table", function () {
    const c = cfg();
    c.ask.cert_store.backend = "dynamodb";
    c.ask.cert_store.dynamodb_table = undefined;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE_DYNAMODB_TABLE/);
  });
  it("rejects a role arn without a token source", function () {
    const c = cfg();
    c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
    c.ask.cert_store.oidc_token_source = undefined;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE_OIDC_TOKEN_SOURCE/);
  });
  it("rejects an unknown token source", function () {
    const c = cfg();
    c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
    c.ask.cert_store.oidc_token_source = "azure";
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE_OIDC_TOKEN_SOURCE/);
  });
  it("rejects token source file without AWS_WEB_IDENTITY_TOKEN_FILE", function () {
    const c = cfg();
    c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
    c.ask.cert_store.oidc_token_source = "file";
    expect(() => validateAskConfiguration(c, {})).to.throw(/AWS_WEB_IDENTITY_TOKEN_FILE/);
    expect(() => validateAskConfiguration(c, { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/tok" })).to.not.throw();
  });
  it("rejects a non-integer or negative parent limit", function () {
    const c = cfg();
    c.ask.parent_rate.limit = NaN;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_PARENT_RATE_LIMIT/);
    c.ask.parent_rate.limit = -1;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_PARENT_RATE_LIMIT/);
  });
  it("rejects a parent period that is not a positive integer", function () {
    const c = cfg();
    c.ask.parent_rate.period = NaN;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_PARENT_RATE_PERIOD/);
    c.ask.parent_rate.period = 0;
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_PARENT_RATE_PERIOD/);
  });
  it("rejects an empty issuer key list when a store is configured", function () {
    const c = cfg();
    c.ask.cert_store.backend = "dynamodb";
    c.ask.cert_store.dynamodb_table = "CertMagic";
    c.ask.cert_store.issuer_keys = [];
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE_ISSUER_KEYS/);
  });
  it("rejects an unknown backend", function () {
    const c = cfg();
    c.ask.cert_store.backend = "s3";
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE/);
  });
});

describe("ask endpoint config accessors", function () {
  it("exposes parent budget and override", function () {
    const t = new TestConfigurationService();
    t.set((c) => {
      c.ask.parent_rate.limit = 7;
      c.ask.parent_rate.period = 120;
      c.ask.parent_rate.overrides = { "base.eth": 0 };
    });
    const a = t.getConfigAskEndpoint();
    expect(a.getParentRateLimit()).to.equal(7);
    expect(a.getParentRatePeriod()).to.equal(120);
    expect(a.getParentRateOverride("base.eth")).to.equal(0);
    expect(a.getParentRateOverride("other.eth")).to.equal(undefined);
  });
  it("exposes oidc settings", function () {
    const t = new TestConfigurationService();
    t.set((c) => {
      c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
      c.ask.cert_store.oidc_token_source = "gcp-metadata";
      c.ask.cert_store.oidc_audience = "aud";
    });
    const s = t.getCertificateStoreConfig();
    expect(s.getAwsRoleArn()).to.equal("arn:aws:iam::1:role/x");
    expect(s.getOidcTokenSource()).to.equal("gcp-metadata");
    expect(s.getOidcAudience()).to.equal("aud");
  });
  it("exposes certificate store config with default issuer keys", function () {
    const t = new TestConfigurationService();
    const s = t.getCertificateStoreConfig();
    expect(s.getBackend()).to.equal("none");
    expect(s.getIssuerKeys()).to.deep.equal([
      "acme-v02.api.letsencrypt.org-directory",
      "zerossl",
      "acme.zerossl.com-v2-dv90",
    ]);
  });
});

describe("ask env parsing", function () {
  it("treats empty strings as unset", function () {
    const s = certStoreFromEnv({
      ASK_CERT_STORE: "",
      ASK_CERT_STORE_DYNAMODB_TABLE: "",
      ASK_CERT_STORE_ISSUER_KEYS: "",
      ASK_CERT_STORE_AWS_ROLE_ARN: "",
      ASK_CERT_STORE_OIDC_TOKEN_SOURCE: "",
      ASK_CERT_STORE_OIDC_AUDIENCE: "",
    });
    expect(s.backend).to.equal("none");
    expect(s.dynamodb_table).to.equal(undefined);
    expect(s.issuer_keys).to.deep.equal([
      "acme-v02.api.letsencrypt.org-directory",
      "zerossl",
      "acme.zerossl.com-v2-dv90",
    ]);
    expect(s.aws_role_arn).to.equal(undefined);
    expect(s.oidc_token_source).to.equal(undefined);
    expect(s.oidc_audience).to.equal(undefined);
    const p = parentRateFromEnv({
      ASK_PARENT_RATE_LIMIT: "",
      ASK_PARENT_RATE_PERIOD: "",
    });
    expect(p.limit).to.equal(0);
    expect(p.period).to.equal(1440 * 60);
  });
  it("does not parse overrides at read time", function () {
    expect(() =>
      parentRateFromEnv({ ASK_PARENT_RATE_OVERRIDES: "{nope" }),
    ).to.not.throw();
  });
});

describe("parseParentRateOverrides key normalisation", function () {
  it("lower-cases and decodes punycode keys to match the parent name", function () {
    expect(
      parseParentRateOverrides('{"Base.ETH": 0, "xn--mnchen-3ya.eth": 5}'),
    ).to.deep.equal({ "base.eth": 0, "münchen.eth": 5 });
  });
});

describe("prepareAskConfiguration", function () {
  function cfg() {
    const t = new TestConfigurationService();
    let inner: any;
    t.set((c) => {
      inner = c;
    });
    return inner;
  }
  it("parses overrides into the configuration", function () {
    const c = cfg();
    c.ask.parent_rate.overrides_raw = '{"Base.eth": 0}';
    prepareAskConfiguration(c);
    expect(c.ask.parent_rate.overrides).to.deep.equal({ "base.eth": 0 });
  });
  it("refuses malformed overrides with a readable error", function () {
    const c = cfg();
    c.ask.parent_rate.overrides_raw = "{nope";
    expect(() => prepareAskConfiguration(c)).to.throw(
      /ASK_PARENT_RATE_OVERRIDES/,
    );
  });
});

describe("validateAskConfiguration AWS_REGION", function () {
  it("requires AWS_REGION for the dynamodb backend", function () {
    const t = new TestConfigurationService();
    let c: any;
    t.set((x) => {
      c = x;
    });
    c.ask.cert_store.backend = "dynamodb";
    c.ask.cert_store.dynamodb_table = "CertMagic";
    expect(() => validateAskConfiguration(c, {})).to.throw(/AWS_REGION/);
    expect(() =>
      validateAskConfiguration(c, { AWS_REGION: "us-east-1" }),
    ).to.not.throw();
  });

  it("rejects a gcp-metadata token source with an invalid identity URL", function () {
    let c: any;
    new TestConfigurationService().set((x) => {
      c = x;
    });
    c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
    c.ask.cert_store.oidc_token_source = "gcp-metadata";
    c.ask.cert_store.gcp_identity_url = "not a url";
    expect(() => validateAskConfiguration(c)).to.throw(/ASK_CERT_STORE_GCP_IDENTITY_URL/);
  });
});

describe("GCP identity URL configuration", function () {
  const DEFAULT =
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
  it("defaults to the GCP metadata server, also for an empty value", function () {
    expect(certStoreFromEnv({}).gcp_identity_url).to.equal(DEFAULT);
    expect(
      certStoreFromEnv({ ASK_CERT_STORE_GCP_IDENTITY_URL: "" }).gcp_identity_url,
    ).to.equal(DEFAULT);
  });
  it("reads an override from the environment and exposes it", function () {
    expect(
      certStoreFromEnv({ ASK_CERT_STORE_GCP_IDENTITY_URL: "http://meta.local/id" })
        .gcp_identity_url,
    ).to.equal("http://meta.local/id");
    const t = new TestConfigurationService();
    t.set((c) => {
      c.ask.cert_store.gcp_identity_url = "http://meta.local/id";
    });
    expect(t.getCertificateStoreConfig().getGcpIdentityUrl()).to.equal(
      "http://meta.local/id",
    );
  });
});

describe("per-gateway certificate tables", function () {
  const TABLES =
    '{"eth.limo":"certificates-eth-limo","eth.link":"certificates-eth-link","gno.limo":"certificates-gno-limo"}';
  it("parses a gateway-suffix to table map", function () {
    expect(parseDynamoDbTables(TABLES)).to.deep.equal({
      "eth.limo": "certificates-eth-limo",
      "eth.link": "certificates-eth-link",
      "gno.limo": "certificates-gno-limo",
    });
    expect(parseDynamoDbTables(undefined)).to.deep.equal({});
  });
  it("normalises suffixes to lower case without a leading dot", function () {
    expect(parseDynamoDbTables('{" .ETH.Limo ":"t"}')).to.deep.equal({ "eth.limo": "t" });
  });
  it("refuses malformed maps with a readable error", function () {
    expect(() => parseDynamoDbTables("{nope")).to.throw(/ASK_CERT_STORE_DYNAMODB_TABLES/);
    expect(() => parseDynamoDbTables('["t"]')).to.throw(/ASK_CERT_STORE_DYNAMODB_TABLES/);
    expect(() => parseDynamoDbTables('{"eth.limo":""}')).to.throw(/ASK_CERT_STORE_DYNAMODB_TABLES/);
    expect(() => parseDynamoDbTables('{"eth.limo":5}')).to.throw(/ASK_CERT_STORE_DYNAMODB_TABLES/);
  });
  it("defers parsing to startup and exposes the map", function () {
    expect(
      certStoreFromEnv({ ASK_CERT_STORE_DYNAMODB_TABLES: "{nope" }).dynamodb_tables_raw,
    ).to.equal("{nope");
    const t = new TestConfigurationService();
    let c: any;
    t.set((x) => {
      c = x;
    });
    c.ask.cert_store.backend = "dynamodb";
    c.ask.cert_store.dynamodb_table = undefined;
    c.ask.cert_store.dynamodb_tables_raw = TABLES;
    prepareAskConfiguration(c, { AWS_REGION: "us-east-2" });
    expect(t.getCertificateStoreConfig().getDynamoDbTables()).to.deep.equal(
      parseDynamoDbTables(TABLES),
    );
  });
  it("still requires some table for the dynamodb backend", function () {
    let c: any;
    new TestConfigurationService().set((x) => {
      c = x;
    });
    c.ask.cert_store.backend = "dynamodb";
    c.ask.cert_store.dynamodb_table = undefined;
    expect(() => prepareAskConfiguration(c, { AWS_REGION: "us-east-2" })).to.throw(
      /ASK_CERT_STORE_DYNAMODB_TABLES/,
    );
  });
});

describe("base64-encoded JSON (Terraform base64encode(jsonencode(...)))", function () {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  it("accepts base64 for ASK_CERT_STORE_DYNAMODB_TABLES", function () {
    expect(parseDynamoDbTables(b64('{"eth.limo":"certificates-eth-limo"}'))).to.deep.equal({
      "eth.limo": "certificates-eth-limo",
    });
  });
  it("accepts base64 for ASK_PARENT_RATE_OVERRIDES, including Unicode keys", function () {
    expect(parseParentRateOverrides(b64('{"münchen.eth": 5}'))).to.deep.equal({
      "münchen.eth": 5,
    });
  });
  it("still accepts plain JSON, surrounding whitespace included", function () {
    expect(parseDynamoDbTables(' {"eth.link":"t"} ')).to.deep.equal({ "eth.link": "t" });
  });
  it("names the variable when the value is neither", function () {
    expect(() => parseDynamoDbTables("bm90IGpzb24=")).to.throw(
      /ASK_CERT_STORE_DYNAMODB_TABLES is not valid JSON or base64-encoded JSON/,
    );
    expect(() => parseParentRateOverrides("%%%")).to.throw(
      /ASK_PARENT_RATE_OVERRIDES is not valid JSON or base64-encoded JSON/,
    );
  });
});
