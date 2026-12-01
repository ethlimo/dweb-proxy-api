import { expect } from "chai";
import { describe, it } from "mocha";
import sinon from "sinon";
import { createRequest, createResponse } from "node-mocks-http";
import type { Request, Response } from "express";
import { Server } from "./index.js";
import { DisabledCertificateStore } from "../services/CertificateStore/index.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import type { TestConfigurationService } from "../configuration/index.js";

const socials = (name: string) => ({ _tag: "ens-socials-redirect", ensName: name });

async function askWith(ret: { resolverExists: boolean; record: unknown }, socialsEnabled: boolean) {
  const b = await createApplicationConfigurationBindingsManager();
  const env = EnvironmentConfiguration.Development;
  const [config, logger, domainQuery, ensResolver, arweaveResolver, dnsQuery, hostnameSubstitution] =
    await Promise.all([
      b.configuration.getBinding(env),
      b.logger.getBinding(env),
      b.domainQuery.getBinding(env),
      b.ensResolver.getBinding(env),
      b.arweaveResolver.getBinding(env),
      b.dnsQuery.getBinding(env),
      b.hostnameSubstitution.getBinding(env),
    ]);
  (config as TestConfigurationService).set((c) => {
    c.ask.rate.enabled = false;
    c.ens.socialsEndpointEnabled = socialsEnabled;
  });
  const server = new Server(
    config, logger, domainQuery, ensResolver, arweaveResolver, dnsQuery,
    { incrementRateLimit: sinon.stub(), incrementRateLimitOnce: sinon.stub() } as any,
    hostnameSubstitution, null, new DisabledCertificateStore() as any,
  );
  sinon.stub(server, "proxyServerLogic").resolves({ _tag: "ProxyServerSuccess", ret } as any);
  const req = createRequest({ method: "GET", url: "/ask", query: { domain: "name.eth" } }) as unknown as Request;
  const res = createResponse() as unknown as Response;
  await server.caddy(req, res);
  return (res as unknown as { statusCode: number }).statusCode;
}

// what _resolveEns returns for each case (resolver/index.ts)
const noResolver = { resolverExists: false, record: socials("name.eth") };
const noContentHash = { resolverExists: true, record: socials("name.eth") };
const contentHash = { resolverExists: true, record: { _tag: "Record", codec: "ipfs-ns", DoHContentIdentifier: "x" } };

describe("ask for names without a resolver", function () {
  it("no resolver: 404 with socials disabled", async function () {
    expect(await askWith(noResolver, false)).to.equal(404);
  });

  it("no resolver: 404 with socials enabled too", async function () {
    expect(await askWith(noResolver, true)).to.equal(404);
  });

  it("resolver without contenthash: 404 with socials disabled", async function () {
    expect(await askWith(noContentHash, false)).to.equal(404);
  });

  it("resolver without contenthash: 200 with socials enabled", async function () {
    expect(await askWith(noContentHash, true)).to.equal(200);
  });

  it("contenthash: 200", async function () {
    expect(await askWith(contentHash, false)).to.equal(200);
  });
});
