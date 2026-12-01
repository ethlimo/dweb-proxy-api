import { describe, it, beforeEach } from "mocha";
import { expect } from "chai";
import EventEmitter from "events";
import { createRequest, createResponse } from "node-mocks-http";
import { Server } from "./index.js";
import { createApplicationConfigurationBindingsManager } from "../dependencies/services.js";
import { EnvironmentConfiguration } from "../dependencies/BindingsManager.js";
import type { TestResolverService } from "../test/TestResolverService.js";
import type { TestConfigurationService } from "../configuration/index.js";
import type { IDomainQueryService } from "../services/DomainsQueryService/index.js";

// 1000 labels, far beyond the 253 characters a DNS name can have
const longName = "a.".repeat(1000) + "eth";
const labels = (n: number) => "a.".repeat(n - 1) + "eth";

describe("overlong domain names", function () {
  let server: Server;
  let dnsQuery: any;
  let domainQuery: IDomainQueryService;
  let configuration: TestConfigurationService;
  let superagent: any;
  let domainsApiCalls: number;

  beforeEach(async function () {
    const env = EnvironmentConfiguration.Development;
    const services = await createApplicationConfigurationBindingsManager();

    configuration = (await services.configuration.getBinding(
      env,
    )) as TestConfigurationService;

    superagent = await services.domainQuerySuperagent.getBinding(env);
    const query = superagent.query.bind(superagent);
    domainsApiCalls = 0;
    superagent.query = async (domain: string) => {
      domainsApiCalls++;
      return query(domain);
    };

    const ensService = (await services.ensService.getBinding(
      env,
    )) as TestResolverService;
    ensService.set(longName, null);

    domainQuery = await services.domainQuery.getBinding(env);
    dnsQuery = await services.dnsQuery.getBinding(env);
    server = new Server(
      configuration,
      await services.logger.getBinding(env),
      domainQuery,
      await services.ensResolver.getBinding(env),
      await services.arweaveResolver.getBinding(env),
      dnsQuery,
      await services.domainRateLimit.getBinding(env),
      await services.hostnameSubstitution.getBinding(env),
      null,
    );
  });

  it("proxy route rejects them before any domains api lookup", async function () {
    const req = createRequest({ method: "GET", headers: { host: longName } });
    const res = createResponse({ eventEmitter: EventEmitter });
    await server.proxyServer(req, res);

    expect(res.statusCode).to.equal(422);
    expect(domainsApiCalls).to.equal(0);
  });

  it("DoH GET rejects them before any domains api lookup", async function () {
    const req = createRequest({
      method: "GET",
      url: "/dns-query",
      query: { name: longName, type: "TXT" },
    });
    const res = createResponse({ eventEmitter: EventEmitter });
    await dnsQuery.dnsqueryGet(req, res);

    expect(res.statusCode).to.equal(400);
    expect(domainsApiCalls).to.equal(0);
  });

  describe("blacklist label limit", function () {
    const request = { trace_id: "TEST_TRACE_ID" };

    it("defaults to 9 labels, in line with ASK_MAX_LABEL_LIMIT", function () {
      expect(configuration.getBlacklistMaxLabels()).to.equal(9);
    });

    it("looks up names up to the limit", async function () {
      expect(await domainQuery.checkBlacklist(request, labels(9))).to.equal(
        false,
      );
      expect(domainsApiCalls).to.be.greaterThan(0);
    });

    it("refuses deeper names without any lookup", async function () {
      expect(await domainQuery.checkBlacklist(request, labels(10))).to.equal(
        true,
      );
      expect(domainsApiCalls).to.equal(0);
    });

    it("doesn't count the _dnslink prefix of DoH TXT queries", async function () {
      expect(
        await domainQuery.checkBlacklist(request, "_dnslink." + labels(9)),
      ).to.equal(false);
      expect(
        await domainQuery.checkBlacklist(request, "_dnslink." + labels(10)),
      ).to.equal(true);
    });

    it("follows DOMAINSAPI_BLACKLIST_MAX_LABELS", async function () {
      configuration.set((conf) => {
        conf.domainsapi.blacklist_max_labels = 3;
      });
      expect(await domainQuery.checkBlacklist(request, labels(4))).to.equal(
        true,
      );
      expect(domainsApiCalls).to.equal(0);
      expect(await domainQuery.checkBlacklist(request, labels(3))).to.equal(
        false,
      );
    });

    it("refuses deep names on DoH GET and the proxy route", async function () {
      const doh = createResponse({ eventEmitter: EventEmitter });
      await dnsQuery.dnsqueryGet(
        createRequest({
          method: "GET",
          url: "/dns-query",
          query: { name: labels(10), type: "TXT" },
        }),
        doh,
      );
      expect(doh.statusCode).to.equal(451);

      const proxy = createResponse({ eventEmitter: EventEmitter });
      await server.proxyServer(
        createRequest({ method: "GET", headers: { host: labels(10) } }),
        proxy,
      );
      expect(proxy.statusCode).to.equal(451);
      expect(domainsApiCalls).to.equal(0);
    });
  });

  describe("blacklist recursion", function () {
    const request = { trace_id: "TEST_TRACE_ID" };

    it("blocks subdomains of a blacklisted parent by default", async function () {
      superagent.setBlacklist("bad.eth", true);
      expect(await domainQuery.checkBlacklist(request, "sub.bad.eth")).to.equal(
        true,
      );
    });

    it("only checks the exact name when DOMAINSAPI_BLACKLIST_RECURSION=false", async function () {
      configuration.set((conf) => {
        conf.domainsapi.blacklist_recursion = false;
      });
      superagent.setBlacklist("bad.eth", true);
      expect(await domainQuery.checkBlacklist(request, "sub.bad.eth")).to.equal(
        false,
      );
      expect(domainsApiCalls).to.equal(1);
      expect(await domainQuery.checkBlacklist(request, "bad.eth")).to.equal(
        true,
      );
    });

    // DoH TXT queries arrive as _dnslink.<name>; without recursion only the
    // first entry is checked, so the prefix must not be that entry
    for (const recursion of [true, false]) {
      it(`blocks _dnslink.<blacklisted name> with recursion ${recursion}`, async function () {
        configuration.set((conf) => {
          conf.domainsapi.blacklist_recursion = recursion;
        });
        superagent.setBlacklist("bad.eth", true);
        expect(
          await domainQuery.checkBlacklist(request, "_dnslink.bad.eth"),
        ).to.equal(true);
      });
    }
  });
});
