import { expect } from "chai";
import { describe, it, beforeEach } from "mocha";
import sinon from "sinon";
import { createStubInstance } from "sinon";
import { GetItemCommand } from "@aws-sdk/client-dynamodb";
import { LoggerService } from "dweb-api-logger";
import type { IRequestContext } from "dweb-api-types/request-context";
import { DynamoDbCertificateStore, tableForSni } from "./dynamodb.js";

const request: IRequestContext = { trace_id: "TEST_TRACE_ID" };
const LE = "acme-v02.api.letsencrypt.org-directory";
const ZS = "acme.zerossl.com-v2-dv90";

describe("DynamoDbCertificateStore", function () {
  let send: sinon.SinonStub;
  let store: DynamoDbCertificateStore;
  beforeEach(function () {
    send = sinon.stub();
    store = new DynamoDbCertificateStore({ send } as any, () => "CertMagic", [LE, ZS], createStubInstance(LoggerService) as any);
  });

  it("queries every issuer at once so a slow table still fits the handler deadline", async function () {
    let settle: (v: unknown) => void = () => {};
    send.returns(new Promise((r) => (settle = r)));
    const pending = store.hasCertificate(request, "foo.provider.eth");
    expect(send.callCount).to.equal(2); // both in flight before either answers
    settle({});
    expect(await pending).to.equal(false);
  });

  it("returns true on an issuer hit", async function () {
    send.resolves({ Item: { PrimaryKey: { S: "x" }, Contents: { S: "cGVt" } } });
    expect(await store.hasCertificate(request, "foo.provider.eth")).to.equal(true);
    const cmd = send.firstCall.args[0] as GetItemCommand;
    expect(cmd.input.TableName).to.equal("CertMagic");
    expect(cmd.input.Key).to.deep.equal({
      PrimaryKey: { S: `certificates/${LE}/foo.provider.eth/foo.provider.eth.crt` },
    });
    expect(cmd.input.ProjectionExpression).to.equal("Contents");
    // the Go storage module reads with ConsistentRead; so must we
    expect(cmd.input.ConsistentRead).to.equal(true);
  });

  it("falls through to the second issuer", async function () {
    send.onFirstCall().resolves({});
    send.onSecondCall().resolves({ Item: { Contents: { S: "cGVt" } } });
    expect(await store.hasCertificate(request, "foo.provider.eth")).to.equal(true);
    const cmd = send.secondCall.args[0] as GetItemCommand;
    expect(cmd.input.Key).to.deep.equal({
      PrimaryKey: { S: `certificates/${ZS}/foo.provider.eth/foo.provider.eth.crt` },
    });
  });

  it("returns false when no issuer has the item", async function () {
    send.resolves({});
    expect(await store.hasCertificate(request, "foo.provider.eth")).to.equal(false);
    expect(send.callCount).to.equal(2);
  });

  it("treats an item with empty Contents as absent (deleted certificate)", async function () {
    send.resolves({ Item: { PrimaryKey: { S: "x" }, Contents: { S: "" } } });
    expect(await store.hasCertificate(request, "foo.provider.eth")).to.equal(false);
  });

  it("treats a non-string Contents attribute as a store error", async function () {
    send.resolves({ Item: { Contents: { B: new Uint8Array([1]) } } });
    let err: unknown;
    try {
      await store.hasCertificate(request, "foo.provider.eth");
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).to.match(/malformed/);
  });

  it("propagates client errors", async function () {
    send.rejects(new Error("ThrottlingException"));
    let err: unknown;
    try { await store.hasCertificate(request, "foo.provider.eth"); } catch (e) { err = e; }
    expect((err as Error).message).to.equal("ThrottlingException");
  });

  it("passes an abort signal to every send", async function () {
    send.resolves({});
    await store.hasCertificate(request, "foo.provider.eth");
    const opts = send.firstCall.args[1];
    expect(opts.abortSignal).to.be.instanceOf(AbortSignal);
  });

  it("reads from the table the name routes to", async function () {
    const routed = new DynamoDbCertificateStore(
      { send } as any,
      (sni) => (sni.endsWith(".eth.link") ? "certificates-eth-link" : "certificates-eth-limo"),
      [LE],
      createStubInstance(LoggerService) as any,
    );
    send.resolves({});
    await routed.hasCertificate(request, "foo.eth.link");
    expect((send.firstCall.args[0] as GetItemCommand).input.TableName).to.equal("certificates-eth-link");
  });
});

describe("tableForSni", function () {
  const bySuffix = {
    "eth.limo": "certificates-eth-limo",
    "eth.link": "certificates-eth-link",
    "gno.limo": "certificates-gno-limo",
  };
  it("routes by gateway suffix", function () {
    expect(tableForSni("a.b.eth.limo", bySuffix, undefined)).to.equal("certificates-eth-limo");
    expect(tableForSni("a.eth.link", bySuffix, undefined)).to.equal("certificates-eth-link");
    expect(tableForSni("x.y.gno.limo", bySuffix, undefined)).to.equal("certificates-gno-limo");
  });
  it("matches whole labels only", function () {
    expect(() => tableForSni("a.noteth.limo", { "eth.limo": "t" }, undefined)).to.throw();
  });
  it("prefers the longest matching suffix", function () {
    expect(
      tableForSni("a.dev.eth.limo", { "eth.limo": "prod", "dev.eth.limo": "dev" }, undefined),
    ).to.equal("dev");
  });
  it("falls back to the default table when no suffix matches", function () {
    expect(tableForSni("a.eth.limo", {}, "certificates-v2")).to.equal("certificates-v2");
  });
  it("throws when neither a suffix nor a default table applies", function () {
    expect(() => tableForSni("a.eth", bySuffix, undefined)).to.throw(/no certificate table/);
  });
});
