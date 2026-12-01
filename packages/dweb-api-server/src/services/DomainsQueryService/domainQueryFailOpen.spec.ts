import { describe, it, before, after, beforeEach } from "mocha";
import { expect } from "chai";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createApplicationConfigurationBindingsManager } from "../../dependencies/services.js";
import { EnvironmentConfiguration } from "../../dependencies/BindingsManager.js";
import { DomainQueryService, DomainQuerySuperagentService } from "./index.js";

const env = EnvironmentConfiguration.Development;
const request = { trace_id: "TEST_TRACE_ID" };
const TIMEOUT_MS = 200;

// What the local domains api does for one request.
type Answer =
  | { status: number; body?: string; headers?: Record<string, string> }
  | "hang";

const listed = (domain: string): Answer => ({
  status: 200,
  body: JSON.stringify({ domain, blacklisted: true }),
});

// The domains api only answers 200 (an entry) or 404 (no entry). Anything
// else, including no answer at all, must fail open: the name is treated as
// not listed for that request, and the next request asks again. These tests
// use the real http client, because what it does with error statuses and
// timeouts is what decides between failing open and failing closed.
describe("DomainQueryService fails open when the domains api has no usable answer", function () {
  let server: http.Server;
  let endpoint: string;
  const answers = new Map<string, Answer[]>();
  const hits = new Map<string, number>();

  const script = (domain: string, ...a: Answer[]) =>
    answers.set(domain, [...(answers.get(domain) ?? []), ...a]);

  before(function (done) {
    server = http.createServer((req, res) => {
      const domain =
        new URL(req.url ?? "/", "http://x").searchParams.get("domain") ?? "";
      hits.set(domain, (hits.get(domain) ?? 0) + 1);
      const answer = answers.get(domain)?.shift() ?? { status: 404 };
      if (answer === "hang") {
        return; // accept the request, never answer
      }
      res.writeHead(answer.status, {
        "content-type": "application/json",
        ...answer.headers,
      });
      res.end(answer.body ?? "");
    });
    server.listen(0, "127.0.0.1", () => {
      endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  after(function () {
    server.closeAllConnections();
    server.close();
  });

  let service: DomainQueryService;

  const createService = async (apiEndpoint: () => string) => {
    const services = await createApplicationConfigurationBindingsManager();
    const config = {
      getDomainQueryConfig: () => ({
        getDomainsApiEndpoint: apiEndpoint,
        getMaxHops: () => 5,
        getBlacklistRecursion: () => true,
        getTimeoutMs: () => TIMEOUT_MS,
      }),
      getBlacklistMaxLabels: () => 9,
    };
    return new DomainQueryService(
      await services.logger.getBinding(env),
      new DomainQuerySuperagentService(config),
      await services.cacheService.getBinding(env),
      config,
    );
  };

  beforeEach(async function () {
    answers.clear();
    hits.clear();
    service = await createService(() => endpoint);
  });

  it("blocks a listed name and caches the answer", async function () {
    script("listed.eth", listed("listed.eth"));

    expect(await service.checkBlacklist(request, "listed.eth")).to.equal(true);
    expect(await service.checkBlacklist(request, "listed.eth")).to.equal(true);
    expect(hits.get("listed.eth")).to.equal(1);
  });

  it("serves a name the api doesn't know (404) and caches that", async function () {
    expect(await service.checkBlacklist(request, "unknown.eth")).to.equal(
      false,
    );
    expect(await service.checkBlacklist(request, "unknown.eth")).to.equal(
      false,
    );
    expect(hits.get("unknown.eth")).to.equal(1);
  });

  for (const status of [204, 301, 302, 400, 403, 429, 500, 502, 503]) {
    it(`fails open on a ${status} and asks again next time`, async function () {
      script(
        "blocked.eth",
        {
          status,
          // a redirect must not be followed, not even to a listed answer
          headers:
            status === 301 || status === 302
              ? { location: `${endpoint}/query?domain=listed.eth` }
              : undefined,
        },
        listed("blocked.eth"),
      );
      script("listed.eth", listed("listed.eth"));

      // the api has no usable answer: not listed, for this request only...
      expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(
        false,
      );
      expect(hits.get("listed.eth")).to.equal(undefined);
      // ...the next request gets the real answer
      expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(
        true,
      );
      expect(hits.get("blocked.eth")).to.equal(2);
    });
  }

  it("fails open on a 200 it can't read and asks again next time", async function () {
    script(
      "blocked.eth",
      { status: 200, body: "<html>not json</html>" },
      listed("blocked.eth"),
    );

    expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(
      false,
    );
    expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(true);
  });

  it("fails open when the api doesn't answer in time", async function () {
    script("blocked.eth", "hang", listed("blocked.eth"));

    const started = Date.now();
    expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(
      false,
    );
    // one timeout per label checked: blocked.eth, then eth
    expect(Date.now() - started).to.be.lessThan(TIMEOUT_MS * 2 + 500);
    expect(await service.checkBlacklist(request, "blocked.eth")).to.equal(true);
  });

  it("fails open when the api can't be reached", async function () {
    const unreachable = await createService(() => "http://127.0.0.1:1");

    expect(await unreachable.checkBlacklist(request, "blocked.eth")).to.equal(
      false,
    );
    expect(
      (await unreachable.domainQuery(request, "blocked.eth")).blacklisted,
    ).to.equal(false);
  });

  it("still blocks a listed parent while a subdomain lookup fails", async function () {
    script("a.listed.eth", { status: 503 });
    script("listed.eth", listed("listed.eth"));

    expect(await service.checkBlacklist(request, "a.listed.eth")).to.equal(
      true,
    );
  });
});
