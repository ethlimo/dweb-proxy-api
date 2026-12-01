import { describe, it } from "mocha";
import { expect } from "chai";
import {
  DNSLINK_DOMAIN,
  EnsResolverService,
  parseRecord,
} from "../../src/resolver/index.js";
import { recordToProxyRecord } from "../../src/resolver/utils.js";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;
const request = { trace_id: "TEST_TRACE_ID" };

const config = (subdomainSupport: boolean) =>
  ({
    getConfigEnsSocialsEndpoint: () => ({}),
    getConfigIpfsBackend: () => ({
      getBackend: () => "http://gateway.example:8080",
      getSubdomainSupport: () => subdomainSupport,
    }),
    getConfigArweaveBackend: () => ({
      getBackend: () => "https://arweave.net",
    }),
    getConfigSwarmBackend: () => ({
      getBackend: () => "https://swarm.example",
    }),
    getConfigTonBackend: () => ({ getBackend: () => "http://adnl:8080" }),
  }) as any;

describe("ipns dnslink values", () => {
  it("accepts a normal dnslink domain", async () => {
    const record = await parseRecord(
      request,
      logger,
      "ipns://en.wikipedia-on-ipfs.org",
      "wiki.eth",
    );
    expect(record).to.deep.include({
      codec: "ipns-ns",
      DoHContentIdentifier: "en.wikipedia-on-ipfs.org",
    });
  });

  for (const value of [
    "app.uniswap.org",
    "APP.Uniswap.ORG",
    "a.co",
    "a.b.c.d.example",
    "xn--80ak6aa92e.com",
    // look like base58 peer ids to peerIdFromString, still valid DNSLink
    "1password.com",
    "Qmail.example.org",
    "a".repeat(63) + ".org",
    // 253 chars, the maximum
    ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(58)].join(
      ".",
    ) + ".io",
  ]) {
    it(`accepts ${JSON.stringify(value)}`, async () => {
      const record = await parseRecord(
        request,
        logger,
        "ipns://" + value,
        "test.eth",
      );
      expect(record).to.deep.include({ DoHContentIdentifier: value });
    });
  }

  for (const value of [
    "localhost:5001/",
    "internal-host/",
    "user@example.org",
    "example.org/../x",
    "example.org?x=1",
    "example.org#x",
    "exa mple.org",
    // single labels, IP literals, numeric TLDs
    "localhost",
    "redis",
    "8.8.8.8",
    "10.0.0.1",
    "169.254.169.254",
    "1.2",
    "example.123",
    "[::1]",
    "::1",
    "example.org:80",
    // malformed labels and lengths
    "",
    ".",
    "..",
    ".example.org",
    "example.org.",
    "example..org",
    "-a.org",
    "a-.org",
    "a.-org",
    "a_b.org",
    "a".repeat(64) + ".org",
    // 254 chars, one over
    ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(59)].join(
      ".",
    ) + ".io",
    // whitespace, control, encoding, non-ASCII
    "\texample.org",
    "example.org\n",
    "example.org\r",
    "example.org\u0000",
    "example.org ",
    "exаmple.org",
    "例え.jp",
    "example.org%2f",
    "example.org\\x",
    "http://example.org",
    "ipns://example.org",
  ]) {
    it(`rejects ${JSON.stringify(value)}`, async () => {
      const record = await parseRecord(
        request,
        logger,
        "ipns://" + value,
        "test.eth",
      );
      expect(record).to.equal(null);
    });
  }
});

// Property check over hostile input: whatever parseRecord accepts must be
// either a base36 peer id CID or an unchanged DNSLink domain, and must only
// ever add labels in front of the gateway host (or sit under /ipns/ in path
// mode).
describe("ipns values fuzz", () => {
  it("never lets a value change the gateway host or path shape", async () => {
    let seed = 0x5eed;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const hostile = "abcxyzQk019.-.-:/@?#%\\[]_ \t\n\r\u0000 а例";
    const valid = ["app.uniswap.org", "a.co", "1password.com", "xn--p1ai.ru"];
    const inputs: string[] = [];
    for (let i = 0; i < 3000; i++) {
      // random strings from a hostile alphabet
      let s = "";
      const len = 1 + rand(40);
      for (let j = 0; j < len; j++) s += hostile[rand(hostile.length)];
      inputs.push(s);
      // valid names with one hostile character spliced in
      const v = valid[rand(valid.length)];
      const at = rand(v.length + 1);
      inputs.push(v.slice(0, at) + hostile[rand(hostile.length)] + v.slice(at));
    }

    let accepted = 0;
    for (const value of inputs) {
      const record: any = await parseRecord(
        request,
        logger,
        "ipns://" + value,
        "test.eth",
      );
      if (!record) continue;
      accepted++;
      const id: string = record.DoHContentIdentifier;
      expect(
        /^k[0-9a-z]+$/.test(id) || (DNSLINK_DOMAIN.test(id) && id === value),
        `accepted ${JSON.stringify(value)} as ${JSON.stringify(id)}`,
      ).to.equal(true);

      const sub: any = await recordToProxyRecord(
        request,
        config(true),
        logger,
        record,
      );
      expect(new URL(sub.XContentLocation).host).to.match(
        /^[a-z0-9-]+\.ipns\.gateway\.example:8080$/,
      );
      expect(sub.XContentPath).to.equal("/");

      const path: any = await recordToProxyRecord(
        request,
        config(false),
        logger,
        record,
      );
      expect(new URL(path.XContentLocation).host).to.equal(
        "gateway.example:8080",
      );
      expect(path.XContentPath).to.match(/^\/ipns\/[A-Za-z0-9.-]+\/$/);
    }
    // the generator must actually produce accepted values to mean anything
    expect(accepted).to.be.greaterThan(0);
  });
});

describe("ipns values and kubo", () => {
  const service = (contenthash: string, kuboCalls: string[]) =>
    new EnsResolverService(
      logger,
      { memoize: (_req: unknown, fn: () => unknown) => fn() } as any,
      {} as any,
      {
        resolveIpnsName: async (_req: unknown, name: string) => {
          kuboCalls.push(name);
          return null;
        },
      } as any,
      {
        getNameServiceForDomain: () => ({
          getContentHash: async () => ({
            _tag: "DecodedCodecString",
            codec: contenthash,
          }),
        }),
      } as any,
    );

  it("doesn't send invalid values to kubo", async () => {
    const kuboCalls: string[] = [];
    const ret = await service("ipns://localhost:5001/", kuboCalls).resolveEns(
      request,
      "test.eth",
    );
    expect(ret.record).to.equal(null);
    expect(kuboCalls).to.deep.equal([]);
  });

  it("still resolves valid dnslink values through kubo", async () => {
    const kuboCalls: string[] = [];
    await service("ipns://app.uniswap.org", kuboCalls).resolveEns(
      request,
      "test.eth",
    );
    expect(kuboCalls).to.deep.equal(["ipns://app.uniswap.org"]);
  });
});

describe("recordToProxyRecord ipfs subdomain host", () => {
  it("keeps the gateway host for a normal dnslink", async () => {
    const ret: any = await recordToProxyRecord(request, config(true), logger, {
      _tag: "Record",
      codec: "ipns-ns",
      DoHContentIdentifier: "en.wikipedia-on-ipfs.org",
      ensName: "wiki.eth",
    });
    expect(new URL(ret.XContentLocation).host).to.equal(
      "en-wikipedia--on--ipfs-org.ipns.gateway.example:8080",
    );
  });

  it("throws instead of pointing at another host", async () => {
    let caught: unknown = null;
    try {
      await recordToProxyRecord(request, config(true), logger, {
        _tag: "Record",
        codec: "ipns-ns",
        DoHContentIdentifier: "localhost:5001/",
        ensName: "test.eth",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).to.be.instanceOf(Error);
  });
});
