import { expect } from "chai";
import { describe, it } from "mocha";
import { createRequest } from "node-mocks-http";
import type { Request } from "express";
import {
  describeError,
  parentName,
  getDomainOfRequestFromGet,
} from "./index.js";

describe("parentName", function () {
  it("returns the last two labels of a subdomain", function () {
    expect(parentName("a.b.provider.eth")).to.equal("provider.eth");
    expect(parentName("x.foo.gno")).to.equal("foo.gno");
    expect(parentName("x.foo.art")).to.equal("foo.art");
  });
  it("returns null for a registrable name or shorter", function () {
    expect(parentName("provider.eth")).to.equal(null);
    expect(parentName("eth")).to.equal(null);
  });
  it("ignores trailing dots and rejects empty labels", function () {
    expect(parentName("a.provider.eth.")).to.equal("provider.eth");
    expect(parentName("provider.eth.")).to.equal(null);
    expect(parentName("a..eth")).to.equal(null);
  });
});

describe("getDomainOfRequestFromGet raw_sni", function () {
  const subst = {
    substituteHostname: (h: string) => h.replace(/\.eth\.limo$/, ".eth"),
  };
  it("keeps the raw ASCII query value lower-cased", function () {
    const req = createRequest({
      query: { domain: "XN--BCHER-KVA.Provider.eth.limo" },
    }) as unknown as Request;
    const r = getDomainOfRequestFromGet(subst as any, req, "domain");
    expect(r?.raw_sni).to.equal("xn--bcher-kva.provider.eth.limo");
  });
  it("lower-cases before decoding and substitution", function () {
    const req = createRequest({
      query: { domain: "XN--BCHER-KVA.Provider.ETH.limo" },
    }) as unknown as Request;
    const r = getDomainOfRequestFromGet(subst as any, req, "domain");
    expect(r?.domain).to.equal("bücher.provider.eth");
    expect(r?.domain_without_suffix_substitutions).to.equal(
      "bücher.provider.eth.limo",
    );
  });
  it("keeps the ASCII form in raw_sni while domain is decoded", function () {
    const req = createRequest({
      query: { domain: "xn--bcher-kva.provider.eth.limo" },
    }) as unknown as Request;
    const r = getDomainOfRequestFromGet(subst as any, req, "domain");
    expect(r?.raw_sni).to.equal("xn--bcher-kva.provider.eth.limo");
    expect(r?.domain).to.equal("bücher.provider.eth");
  });
});

describe("describeError", function () {
  it("keeps the message and stack of an Error (JSON drops both)", function () {
    const d = describeError(new Error("boom"));
    expect(d.errorMessage).to.equal("boom");
    expect(d.errorStack).to.contain("boom");
  });
  it("stringifies non-Error values", function () {
    expect(describeError("plain")).to.deep.equal({
      errorMessage: "plain",
      errorStack: undefined,
    });
  });
});
