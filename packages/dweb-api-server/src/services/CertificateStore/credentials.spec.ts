import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import sinon from "sinon";
import { buildAwsCredentials } from "./credentials.js";

const ID_URL = "http://metadata.test/identity";
const ENV_KEYS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

describe("buildAwsCredentials", function () {
  // the SDK's fromEnv reads process.env directly
  const saved: Record<string, string | undefined> = {};
  beforeEach(function () {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(function () {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("resolves static keys from the environment without touching fetch", async function () {
    process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    const fetchStub = sinon.stub();
    const creds = await buildAwsCredentials(
      { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL },
      { fetch: fetchStub as any },
    )();
    expect(creds.accessKeyId).to.equal("AKIATEST");
    expect(fetchStub.notCalled).to.equal(true);
  });

  it("skips a partial static key pair and moves on to OIDC, like the SDK", async function () {
    process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
    const fetchStub = sinon.stub().resolves({ ok: true, status: 200, text: async () => "id.token" });
    const stsStub = sinon.stub().resolves({ accessKeyId: "ASIA", secretAccessKey: "s" });
    const creds = await buildAwsCredentials(
      { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL },
      { fetch: fetchStub as any, assumeRoleWithWebIdentity: stsStub },
    )();
    expect(creds.accessKeyId).to.equal("ASIA");
  });

  it("gcp-metadata: requests an ID token with the Metadata-Flavor header and audience", async function () {
    const fetchStub = sinon.stub().resolves({ ok: true, status: 200, text: async () => "id.token" });
    const stsStub = sinon.stub().resolves({ accessKeyId: "ASIA", secretAccessKey: "s", sessionToken: "t", expiration: new Date(Date.now() + 3600e3) });
    const clientConfig = { requestHandler: { handle: sinon.stub() } };
    const creds = await buildAwsCredentials(
      { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL, audience: "aud-1", clientConfig },
      { fetch: fetchStub as any, assumeRoleWithWebIdentity: stsStub },
    )();
    expect(creds.accessKeyId).to.equal("ASIA");
    const [url, init] = fetchStub.firstCall.args;
    expect(url).to.equal(
      `${ID_URL}?audience=aud-1&format=full`,
    );
    expect(init.headers["Metadata-Flavor"]).to.equal("Google");
    expect(init.signal).to.be.instanceOf(AbortSignal);
    expect(stsStub.firstCall.args[0]).to.deep.include({ roleArn: "arn:aws:iam::1:role/x", webIdentityToken: "id.token", clientConfig });
  });

  it("gcp-metadata: defaults the audience to the role ARN", async function () {
    const fetchStub = sinon.stub().resolves({ ok: true, status: 200, text: async () => "id.token" });
    const stsStub = sinon.stub().resolves({ accessKeyId: "ASIA", secretAccessKey: "s" });
    await buildAwsCredentials(
      { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL },
      { fetch: fetchStub as any, assumeRoleWithWebIdentity: stsStub },
    )();
    expect(fetchStub.firstCall.args[0]).to.contain("audience=arn%3Aaws%3Aiam%3A%3A1%3Arole%2Fx");
  });

  it("gcp-metadata: rejects on a non-2xx metadata response", async function () {
    const fetchStub = sinon.stub().resolves({ ok: false, status: 404, text: async () => "" });
    let err: unknown;
    try {
      await buildAwsCredentials(
        { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL },
        { fetch: fetchStub as any, assumeRoleWithWebIdentity: sinon.stub() },
      )();
    } catch (e) { err = e; }
    expect((err as Error).message).to.match(/metadata identity request failed: 404/);
  });

  it("gcp-metadata: an empty audience falls back to the role ARN", async function () {
    const fetchStub = sinon.stub().resolves({ ok: true, status: 200, text: async () => "id.token" });
    const stsStub = sinon.stub().resolves({ accessKeyId: "ASIA", secretAccessKey: "s" });
    await buildAwsCredentials(
      { roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata", gcpIdentityUrl: ID_URL, audience: "" },
      { fetch: fetchStub as any, assumeRoleWithWebIdentity: stsStub },
    )();
    expect(fetchStub.firstCall.args[0]).to.contain("audience=arn%3Aaws%3Aiam%3A%3A1%3Arole%2Fx");
  });

  it("gcp-metadata: refuses to build without a configured identity URL", function () {
    expect(() =>
      buildAwsCredentials({ roleArn: "arn:aws:iam::1:role/x", tokenSource: "gcp-metadata" }),
    ).to.throw(/ASK_CERT_STORE_GCP_IDENTITY_URL/);
  });
});
