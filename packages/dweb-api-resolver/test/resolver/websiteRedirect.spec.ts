import { describe, it } from "mocha";
import { expect } from "chai";
import { EnsResolverService, websiteUrlOrNull } from "../../src/resolver/index.js";

const noop = () => {};
const logger = { debug: noop, info: noop, warn: noop, error: noop } as any;

describe("websiteUrlOrNull", () => {
  const accepted: [string, string][] = [
    ["https://example.com", "https://example.com/"],
    [" https://example.com/book/fausto?a=1#b ", "https://example.com/book/fausto?a=1#b"],
    ["https://example.com:443/", "https://example.com/"],
    ["https://bücher.example/", "https://xn--bcher-kva.example/"],
    ["https://other.eth.limo/", "https://other.eth.limo/"],
  ];
  for (const [value, expected] of accepted) {
    it(`accepts ${JSON.stringify(value)}`, () => {
      expect(websiteUrlOrNull(value, "name.eth")).to.equal(expected);
    });
  }

  const refused = [
    "",
    "example.com",
    "http://example.com",
    "javascript:alert(1)",
    "data:text/html,hi",
    "ipfs://bafybeigdyrzt",
    "https://user:pass@example.com",
    "https://user@example.com",
    "https://example.com:8443",
    "https://localhost",
    "https://127.0.0.1",
    "https://2130706433",
    "https://[::1]/",
    // the name itself, through any gateway
    "https://name.eth",
    "https://name.eth.limo/",
    "https://NAME.eth.link/page",
  ];
  for (const value of refused) {
    it(`refuses ${JSON.stringify(value)}`, () => {
      expect(websiteUrlOrNull(value, "name.eth")).to.equal(null);
    });
  }

  it("never returns a line break, so the value is safe in a header", () => {
    const url = websiteUrlOrNull("https://example.com/a\r\nSet-Cookie: x=1", "name.eth");
    expect(url).to.not.match(/[\r\n]/);
  });
});

describe("EnsResolverService website redirect", () => {
  const resolveWith = async (o: {
    contentHash: unknown;
    website?: () => Promise<string | null>;
    enabled?: boolean;
  }) => {
    let reads = 0;
    const service = new EnsResolverService(
      logger,
      {} as any,
      {} as any,
      null,
      {
        getNameServiceForDomain: () => ({
          getContentHash: async () => o.contentHash,
          getChainId: () => 1,
          ...(o.website && {
            getWebsite: () => {
              reads++;
              return o.website!();
            },
          }),
        }),
      } as any,
      o.enabled === undefined
        ? undefined
        : { getConfigEnsWebsiteRedirect: () => ({ getEnabled: () => o.enabled! }) },
    );
    // _resolveEns is the uncached lookup behind resolveEns
    const ret = await (service as any)._resolveEns({ trace_id: "test" }, "name.eth");
    return { ret, reads };
  };
  const website = async () => "https://example.com/shop";
  const socials = {
    record: { _tag: "ens-socials-redirect", ensName: "name.eth" },
    resolverExists: true,
  };

  it("returns the website of a name without a contenthash", async () => {
    const r = await resolveWith({ contentHash: null, website, enabled: true });
    expect(r.ret).to.deep.equal({
      record: { _tag: "WebsiteRecord", url: "https://example.com/shop" },
      resolverExists: true,
    });
  });

  for (const enabled of [false, undefined]) {
    it(`does not even read the record when enabled is ${enabled}`, async () => {
      const r = await resolveWith({ contentHash: null, website, enabled });
      expect(r).to.deep.equal({ ret: socials, reads: 0 });
    });
  }

  it("keeps the contenthash when there is one", async () => {
    const r = await resolveWith({
      contentHash: { _tag: "DecodedDataUri", data: "https://other.example" },
      website,
      enabled: true,
    });
    expect(r.ret.record._tag).to.equal("DataUriRecord");
    expect(r.reads).to.equal(0);
  });

  it("does not read the record of a name without a resolver", async () => {
    const r = await resolveWith({ contentHash: { _tag: "NoResolver" }, website, enabled: true });
    expect(r.ret).to.deep.equal({ ...socials, resolverExists: false });
    expect(r.reads).to.equal(0);
  });

  for (const value of [null, "http://example.com", "https://name.eth.limo"]) {
    it(`falls back to the socials redirect for ${value}`, async () => {
      const r = await resolveWith({ contentHash: null, website: async () => value, enabled: true });
      expect(r.ret).to.deep.equal(socials);
    });
  }

  it("falls back to the socials redirect for a name service without text records", async () => {
    const r = await resolveWith({ contentHash: null, enabled: true });
    expect(r.ret).to.deep.equal(socials);
  });

  it("throws when the record can't be read, so an outage is never cached", async () => {
    const error = await resolveWith({
      contentHash: null,
      website: async () => {
        throw new Error("rpc down");
      },
      enabled: true,
    }).catch((e) => e);
    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.equal("rpc down");
  });
});
