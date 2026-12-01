import { expect } from "chai";
import { describe, it } from "mocha";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import sinon from "sinon";
import { createStubInstance } from "sinon";
import { LoggerService } from "dweb-api-logger";
import { TestConfigurationService } from "../../configuration/index.js";
import {
  CachedCertificateStore,
  DisabledCertificateStore,
  createCertificateStore,
} from "./index.js";

describe("createCertificateStore", function () {
  const logger = createStubInstance(LoggerService) as any;
  const redis = { get: sinon.stub(), set: sinon.stub() } as any;

  it("returns the disabled store for backend none", function () {
    const config = new TestConfigurationService();
    expect(createCertificateStore(config, logger, redis)).to.be.instanceOf(
      DisabledCertificateStore,
    );
  });

  it("returns a cached dynamodb store for backend dynamodb", async function () {
    const config = new TestConfigurationService();
    config.set((c) => {
      c.ask.cert_store.backend = "dynamodb";
      c.ask.cert_store.dynamodb_table = "CertMagic";
    });
    const store = createCertificateStore(config, logger, redis);
    expect(store).to.be.instanceOf(CachedCertificateStore);
    // a cache hit proves the wrapper reads certificate_store/<sni> with the configured TTL path
    redis.get.resolves("1");
    expect(await store.hasCertificate({ trace_id: "T" }, "a.b.eth")).to.equal(true);
    expect(redis.get.calledOnceWith("certificate_store/a.b.eth")).to.equal(true);
  });

  // A stuck STS endpoint during OIDC credential refresh is the one hang no
  // per-request abortSignal covers; only the client's requestHandler does.
  // Each server below defeats one timeout on its own, so all three must hold.
  async function expectStsHangToFailFast(sts: net.Server) {
    const listen = async (s: net.Server) => {
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      return (s.address() as AddressInfo).port;
    };
    const meta = http.createServer((_, res) => res.end("fake.id.token"));
    const saved = { ...process.env };
    try {
      process.env.AWS_REGION = "us-east-1";
      process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${await listen(sts)}`;
      process.env.AWS_MAX_ATTEMPTS = "1"; // STS does not inherit client retries; keep the test fast
      delete process.env.AWS_ACCESS_KEY_ID;
      delete process.env.AWS_SECRET_ACCESS_KEY;
      const metaPort = await listen(meta);
      const config = new TestConfigurationService();
      config.set((c) => {
        c.ask.cert_store.backend = "dynamodb";
        c.ask.cert_store.dynamodb_table = "CertMagic";
        c.ask.cert_store.aws_role_arn = "arn:aws:iam::1:role/x";
        c.ask.cert_store.oidc_token_source = "gcp-metadata";
        c.ask.cert_store.gcp_identity_url = `http://127.0.0.1:${metaPort}/id`;
      });
      redis.get.resolves(null);
      const store = createCertificateStore(config, logger, redis);
      const started = Date.now();
      let err: unknown;
      try {
        await store.hasCertificate({ trace_id: "T" }, "a.b.eth");
      } catch (e) {
        err = e;
      }
      // the error type varies by where the hang is cut; failing fast is the contract
      expect(err).to.be.instanceOf(Error);
      expect(Date.now() - started).to.be.lessThan(2500);
    } finally {
      process.env = saved;
      meta.close();
      sts.close();
    }
  }

  // sockets opened by the SDK are destroyed on timeout; track ours to stop timers
  function rawServer(onSocket: (s: net.Socket) => () => void) {
    return net.createServer((socket) => {
      const stop = onSocket(socket);
      socket.on("close", stop);
      socket.on("error", stop);
    });
  }

  it("STS that never answers: fails within the request timeout", async function () {
    this.timeout(5000);
    await expectStsHangToFailFast(rawServer(() => () => {}));
  });

  it("STS trickling header bytes: fails although the socket stays active", async function () {
    this.timeout(5000);
    await expectStsHangToFailFast(
      rawServer((socket) => {
        socket.write("HTTP/1.1 200 OK\r\n");
        const t = setInterval(() => socket.write("X-Pad: 1\r\n"), 200);
        return () => clearInterval(t);
      }),
    );
  });

  it("STS stalling mid-body after headers: fails on socket inactivity", async function () {
    this.timeout(5000);
    await expectStsHangToFailFast(
      rawServer((socket) => {
        socket.write(
          "HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nContent-Length: 1000\r\n\r\n<AssumeRole",
        );
        return () => {};
      }),
    );
  });

  it("routes each gateway's names to that gateway's table", async function () {
    this.timeout(5000);
    const seen: string[] = [];
    // stands in for DynamoDB: records the table, answers "no such item"
    const dynamo = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push(JSON.parse(body).TableName);
        res.setHeader("Content-Type", "application/x-amz-json-1.0");
        res.end("{}");
      });
    });
    await new Promise<void>((r) => dynamo.listen(0, "127.0.0.1", r));
    const saved = { ...process.env };
    try {
      process.env.AWS_REGION = "us-east-2";
      process.env.AWS_ENDPOINT_URL_DYNAMODB = `http://127.0.0.1:${(dynamo.address() as AddressInfo).port}`;
      process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
      process.env.AWS_SECRET_ACCESS_KEY = "test";
      const config = new TestConfigurationService();
      config.set((c) => {
        c.ask.cert_store.backend = "dynamodb";
        c.ask.cert_store.dynamodb_table = undefined;
        c.ask.cert_store.dynamodb_tables = {
          "eth.limo": "certificates-eth-limo",
          "eth.link": "certificates-eth-link",
          "gno.limo": "certificates-gno-limo",
        };
        c.ask.cert_store.issuer_keys = ["zerossl"];
      });
      redis.get.resolves(null);
      const store = createCertificateStore(config, logger, redis);
      for (const sni of ["a.b.eth.limo", "a.b.eth.link", "a.b.gno.limo"]) {
        expect(await store.hasCertificate({ trace_id: "T" }, sni)).to.equal(false);
      }
      expect(seen).to.deep.equal([
        "certificates-eth-limo",
        "certificates-eth-link",
        "certificates-gno-limo",
      ]);
    } finally {
      process.env = saved;
      dynamo.close();
    }
  });
});
