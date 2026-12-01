import { expect } from "chai";
import { describe, it, beforeEach } from "mocha";
import sinon from "sinon";
import { createRequest, createResponse } from "node-mocks-http";
import type { Request, Response } from "express";
import { Server } from "./index.js";
import { DisabledCertificateStore } from "../services/CertificateStore/index.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import type { TestConfigurationService } from "../configuration/index.js";

async function build(store: { hasCertificate: sinon.SinonStub } | DisabledCertificateStore) {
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
  const rateLimit = { incrementRateLimit: sinon.stub(), incrementRateLimitOnce: sinon.stub() };
  (config as TestConfigurationService).set((c) => {
    c.ask.rate.enabled = false;
    c.ask.parent_rate.limit = 2;
    c.ask.parent_rate.period = 60;
    c.ask.parent_rate.overrides = { "base.eth": 0 };
  });
  const warned = sinon.spy(logger, "warn"); // construction may warn
  const server = new Server(
    config, logger, domainQuery, ensResolver, arweaveResolver, dnsQuery,
    rateLimit as any, hostnameSubstitution, null, store as any,
  );
  // isolate from resolution: every name resolves
  sinon.stub(server, "proxyServerLogic").resolves({
    _tag: "ProxyServerSuccess",
    ret: { resolverExists: true, record: null },
  } as any);
  return { server, rateLimit, warned, config: config as TestConfigurationService };
}

async function ask(server: Server, domain: string, headers: Record<string, string> = {}) {
  const req = createRequest({ method: "GET", url: "/ask", query: { domain }, headers }) as unknown as Request;
  const res = createResponse() as unknown as Response;
  await server.caddy(req, res);
  return res as unknown as { statusCode: number };
}

describe("ask parent certificate budget", function () {
  let store: { hasCertificate: sinon.SinonStub };
  beforeEach(function () {
    store = { hasCertificate: sinon.stub() };
  });

  it("existing certificate: 200 and no increment", async function () {
    store.hasCertificate.resolves(true);
    const { server, rateLimit } = await build(store);
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(200);
    expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
  });

  it("new name under budget: 200 and one increment on the parent key", async function () {
    store.hasCertificate.resolves(false);
    const { server, rateLimit } = await build(store);
    rateLimit.incrementRateLimitOnce.resolves({ countOverMax: false, count: 1, ttl: 60 });
    expect((await ask(server, "a.b.provider.eth.limo")).statusCode).to.equal(200);
    expect(rateLimit.incrementRateLimitOnce.calledOnce).to.equal(true);
    const [, key, member, limit, period, prefix] = rateLimit.incrementRateLimitOnce.firstCall.args;
    expect(key).to.equal("provider.eth");
    expect(member).to.equal("a.b.provider.eth.limo");
    expect(limit).to.equal(2);
    expect(period).to.equal(60);
    expect(prefix).to.equal("parent_rate_limit/");
  });

  it("over budget: 429", async function () {
    store.hasCertificate.resolves(false);
    const { server, rateLimit } = await build(store);
    rateLimit.incrementRateLimitOnce.resolves({ countOverMax: true, count: 3, ttl: 60 });
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(429);
  });

  it("store error: 200, no increment", async function () {
    store.hasCertificate.rejects(new Error("timeout"));
    const { server, rateLimit } = await build(store);
    const logged = sinon.spy(server._logger, "error");
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(200);
    expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
    const call = logged.getCalls().find((c) => c.args[0] === "certificate store lookup failed");
    expect(call?.args[1].context).to.include({ errorMessage: "timeout" });
  });

  it("store that never settles: 200 after the deadline, no increment", async function () {
    store.hasCertificate.returns(new Promise(() => {}));
    const { server, rateLimit } = await build(store);
    const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = ask(server, "a.provider.eth.limo");
      await clock.tickAsync(1500);
      expect((await pending).statusCode).to.equal(200);
      expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
    } finally {
      clock.restore();
    }
  });

  it("redis error on the parent counter: 500, handler does not throw", async function () {
    store.hasCertificate.resolves(false);
    const { server, rateLimit } = await build(store);
    const logged = sinon.spy(server._logger, "error");
    rateLimit.incrementRateLimitOnce.rejects(new Error("redis down"));
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(500);
    const call = logged.getCalls().find((c) => c.args[0] === "unrecoverable error");
    expect(call?.args[1].context).to.include({ errorMessage: "redis down" });
  });

  it("redis error on the per-name limiter: 500, handler does not throw", async function () {
    const { server, rateLimit, config } = await build(store);
    config.set((c) => {
      c.ask.rate.enabled = true;
    });
    rateLimit.incrementRateLimitOnce.rejects(new Error("redis down"));
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(500);
    expect(store.hasCertificate.notCalled).to.equal(true);
  });

  it("override of 0: 200, store never called", async function () {
    const { server, rateLimit } = await build(store);
    expect((await ask(server, "a.base.eth.limo")).statusCode).to.equal(200);
    expect(store.hasCertificate.notCalled).to.equal(true);
    expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
  });

  it("registrable name itself: 200, store never called", async function () {
    const { server } = await build(store);
    expect((await ask(server, "provider.eth.limo")).statusCode).to.equal(200);
    expect(store.hasCertificate.notCalled).to.equal(true);
  });

  it("x-health-check: store never called", async function () {
    const { server } = await build(store);
    expect((await ask(server, "a.provider.eth.limo", { "x-health-check": "1" })).statusCode).to.equal(200);
    expect(store.hasCertificate.notCalled).to.equal(true);
  });

  it("IDN: store receives the raw ASCII sni, parent uses decoded name", async function () {
    store.hasCertificate.resolves(true);
    const { server } = await build(store);
    await ask(server, "xn--bcher-kva.provider.eth.limo");
    expect(store.hasCertificate.firstCall.args[1]).to.equal("xn--bcher-kva.provider.eth.limo");
  });

  it("parent limit 0 (feature off): store never called", async function () {
    const { server, config } = await build(store);
    config.set((c) => { c.ask.parent_rate.limit = 0; });
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(200);
    expect(store.hasCertificate.notCalled).to.equal(true);
  });

  it("limit set but no store configured: 200, nothing counted, no per-request error", async function () {
    const { server, rateLimit } = await build(store);
    server._certificateStore = new DisabledCertificateStore();
    const logged = sinon.spy(server._logger, "error");
    expect((await ask(server, "a.provider.eth.limo")).statusCode).to.equal(200);
    expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
    expect(logged.notCalled).to.equal(true);
  });

  it("limit set but no store configured: warned once at construction", async function () {
    const { warned } = await build(new DisabledCertificateStore());
    expect(warned.calledOnce).to.equal(true);
    expect(warned.firstCall.args[0]).to.match(/ASK_PARENT_RATE_LIMIT.*ASK_CERT_STORE/);
  });

  it("limit set with a store: no construction warning", async function () {
    const { warned } = await build(store);
    expect(warned.notCalled).to.equal(true);
  });

  it("CI integration config (limit 1, no store): repeated and mixed-case subdomain asks all 200", async function () {
    const { server, rateLimit } = await build(store);
    server._certificateStore = new DisabledCertificateStore();
    (server._configurationService as TestConfigurationService).set((c) => {
      c.ask.parent_rate.limit = 1;
    });
    for (const domain of [
      "ur.integration-tests.eth.limo",
      "EsTeRoIdS.eth",
      "UR.Integration-Tests.ETH.limo",
    ]) {
      expect((await ask(server, domain)).statusCode, domain).to.equal(200);
    }
    expect(rateLimit.incrementRateLimitOnce.notCalled).to.equal(true);
    const proxy = server.proxyServerLogic as unknown as sinon.SinonStub;
    expect(proxy.lastCall.args[1]).to.equal("ur.integration-tests.eth");
  });
});
