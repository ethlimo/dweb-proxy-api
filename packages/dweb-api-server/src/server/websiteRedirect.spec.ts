import { expect } from "chai";
import { describe, it } from "mocha";
import sinon from "sinon";
import { createRequest, createResponse } from "node-mocks-http";
import type { MockResponse } from "node-mocks-http";
import type { Request, Response } from "express";
import { Server } from "./index.js";
import { DisabledCertificateStore } from "../services/CertificateStore/index.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import type { TestConfigurationService } from "../configuration/index.js";

const record = { _tag: "WebsiteRecord" as const, url: "https://example.com/shop" };

async function createServer() {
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
    c.ens.socialsEndpointEnabled = false;
  });
  return new Server(
    config, logger, domainQuery, ensResolver, arweaveResolver, dnsQuery,
    { incrementRateLimit: sinon.stub(), incrementRateLimitOnce: sinon.stub() } as any,
    hostnameSubstitution, null, new DisabledCertificateStore() as any,
  );
}

describe("website redirect", function () {
  it("proxy: 302 to the website, which browsers do not keep", async function () {
    const server = await createServer();
    const req = createRequest({ method: "GET", url: "/", headers: { host: "name.eth" } }) as unknown as Request;
    const res = createResponse() as MockResponse<Response>;
    await server.requestHandler({ trace_id: "test" }, record, req, res);
    expect(res.statusCode).to.equal(302);
    expect(res.getHeader("Location")).to.equal("https://example.com/shop");
    expect(res.getHeader("X-Content-Location")).to.equal(undefined);
  });

  it("ask: 200 with socials disabled", async function () {
    const server = await createServer();
    sinon.stub(server, "proxyServerLogic").resolves({
      _tag: "ProxyServerSuccess",
      ret: { resolverExists: true, record },
    } as any);
    const req = createRequest({ method: "GET", url: "/ask", query: { domain: "name.eth" } }) as unknown as Request;
    const res = createResponse() as MockResponse<Response>;
    await server.caddy(req, res);
    expect(res.statusCode).to.equal(200);
  });
});
