import { describe, it } from "mocha";
import { expect } from "chai";
import { ensNormalize, namehash } from "ethers";
import { PassthroughCacheService } from "dweb-api-cache/passthrough";
import {
  DomainQueryService,
  TestDomainQuerySuperagentService,
} from "./index.js";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;
const request = { trace_id: "TEST_TRACE_ID" };
const BLOCKED = "my-site.eth";

type ServiceOptions = {
  recurse?: boolean;
  maxLabels?: number;
  blocked?: string;
};

const createService = (options: ServiceOptions = {}) => {
  const domainsApi = new TestDomainQuerySuperagentService();
  const asked: string[] = [];
  const query = domainsApi.query;
  domainsApi.query = async (domain: string) => {
    asked.push(domain);
    return query(domain);
  };
  domainsApi.setBlacklist(options.blocked ?? BLOCKED, true);
  const config = {
    getDomainQueryConfig: () => ({
      getDomainsApiEndpoint: () => "http://domains.invalid",
      getMaxHops: () => 5,
      getTimeoutMs: () => 5000,
      getBlacklistRecursion: () => options.recurse ?? true,
    }),
    getBlacklistMaxLabels: () => options.maxLabels ?? 9,
  };
  return {
    service: new DomainQueryService(
      logger,
      domainsApi,
      new PassthroughCacheService(),
      config,
    ),
    asked,
  };
};

describe("DomainQueryService.checkBlacklist normalized names", () => {
  it("only looks a plain lowercase name up once per suffix", async () => {
    const { service, asked } = createService({ blocked: "other.eth" });

    await service.checkBlacklist(request, "app.some-site.eth");

    expect(asked).to.deep.equal(["app.some-site.eth", "some-site.eth", "eth"]);
  });

  it("leaves plain lowercase names alone, like ENS does", () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-.";
    let seed = 12345;
    const next = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    for (let i = 0; i < 2000; i++) {
      let name = "";
      const length = 1 + next(24);
      for (let j = 0; j < length; j++) {
        name += alphabet[next(alphabet.length)];
      }
      let normalized = name;
      try {
        normalized = ensNormalize(name);
      } catch {
        // ENS rejects some generated names, e.g. those with an empty label.
      }
      expect(normalized).to.equal(name);
    }
  });

  it("blocks a listed name", async () => {
    const { service } = createService();
    expect(await service.checkBlacklist(request, BLOCKED)).to.equal(true);
  });

  it("blocks subdomains of a listed name", async () => {
    const { service } = createService();
    expect(await service.checkBlacklist(request, `app.${BLOCKED}`)).to.equal(
      true,
    );
  });

  const sameAfterNormalization = [
    ["capital letters", "My-Site.eth", BLOCKED],
    ["a unicode hyphen", "my\u2010site.eth", BLOCKED],
    ["an en dash", "my\u2013site.eth", BLOCKED],
    ["capital letters under a subdomain", "app.MY-SITE.eth", `app.${BLOCKED}`],
    ["a _dnslink prefix", "_dnslink.My-Site.eth", `_dnslink.${BLOCKED}`],
  ];

  for (const [label, name, normalized] of sameAfterNormalization) {
    it(`blocks a listed name written with ${label}`, async () => {
      expect(namehash(name)).to.equal(namehash(normalized));
      const { service } = createService();
      expect(await service.checkBlacklist(request, name)).to.equal(true);
    });
  }

  it("doesn't block other names", async () => {
    const { service } = createService();
    expect(await service.checkBlacklist(request, "mysite.eth")).to.equal(false);
    expect(await service.checkBlacklist(request, "my-site.gno")).to.equal(
      false,
    );
  });

  it("still checks names that ENS can't normalize", async () => {
    const { service } = createService();
    expect(await service.checkBlacklist(request, "bad name!.eth")).to.equal(
      false,
    );
    expect(
      await service.checkBlacklist(request, `bad name!.${BLOCKED}`),
    ).to.equal(true);
  });

  it("checks both exact spellings without parents when recursion is disabled", async () => {
    const { service, asked } = createService({ recurse: false });

    expect(await service.checkBlacklist(request, "My-Site.eth")).to.equal(true);
    expect(asked).to.deep.equal(["My-Site.eth", "my-site.eth"]);
  });

  it("strips _dnslink before exact and normalized checks", async () => {
    const { service, asked } = createService({ recurse: false });

    expect(
      await service.checkBlacklist(request, "_dnslink.My-Site.eth"),
    ).to.equal(true);
    expect(asked).to.deep.equal(["My-Site.eth", "my-site.eth"]);
  });

  it("fails closed without lookups when normalization exceeds the length limit", async () => {
    // ENSIP-15 expands the compatibility ligature to three ASCII characters.
    const name = `${"a".repeat(247)}\ufb03.eth`;
    const normalized = ensNormalize(name);
    expect(name.length).to.equal(252);
    expect(normalized.length).to.equal(254);
    const { service, asked } = createService({ blocked: "other.eth" });

    expect(await service.checkBlacklist(request, name)).to.equal(true);
    expect(asked).to.deep.equal([]);
  });
});
