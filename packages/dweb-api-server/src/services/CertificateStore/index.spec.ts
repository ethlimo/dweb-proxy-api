import { expect } from "chai";
import { describe, it, beforeEach } from "mocha";
import sinon from "sinon";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { IRedisClient } from "dweb-api-types/redis";
import type { ICertificateStore } from "dweb-api-types/certificate-store";
import {
  CachedCertificateStore,
  CertificateStoreNotConfiguredError,
  DisabledCertificateStore,
} from "./index.js";

const request: IRequestContext = { trace_id: "TEST_TRACE_ID" };

describe("DisabledCertificateStore", function () {
  it("throws CertificateStoreNotConfiguredError", async function () {
    const s: ICertificateStore = new DisabledCertificateStore();
    let err: unknown;
    try {
      await s.hasCertificate(request, "foo.eth");
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(CertificateStoreNotConfiguredError);
  });
});

describe("CachedCertificateStore", function () {
  let redis: sinon.SinonStubbedInstance<IRedisClient>;
  let inner: { hasCertificate: sinon.SinonStub };
  beforeEach(function () {
    redis = {
      get: sinon.stub(),
      set: sinon.stub(),
      ttl: sinon.stub(),
      expire: sinon.stub(),
      incr: sinon.stub(),
    } as any;
    inner = { hasCertificate: sinon.stub() };
  });
  it("returns true from cache without calling inner", async function () {
    redis.get.resolves("1");
    const s = new CachedCertificateStore(inner as any, redis, 300);
    expect(await s.hasCertificate(request, "foo.eth")).to.equal(true);
    expect(inner.hasCertificate.notCalled).to.equal(true);
    expect(redis.get.calledOnceWith("certificate_store/foo.eth")).to.equal(
      true,
    );
  });
  it("caches a positive inner result", async function () {
    redis.get.resolves(null);
    inner.hasCertificate.resolves(true);
    const s = new CachedCertificateStore(inner as any, redis, 300);
    expect(await s.hasCertificate(request, "foo.eth")).to.equal(true);
    expect(
      redis.set.calledOnceWith("certificate_store/foo.eth", "1", 300),
    ).to.equal(true);
  });
  it("never caches a negative inner result", async function () {
    redis.get.resolves(null);
    inner.hasCertificate.resolves(false);
    const s = new CachedCertificateStore(inner as any, redis, 300);
    expect(await s.hasCertificate(request, "foo.eth")).to.equal(false);
    expect(redis.set.notCalled).to.equal(true);
  });
  it("propagates inner errors", async function () {
    redis.get.resolves(null);
    inner.hasCertificate.rejects(new Error("boom"));
    const s = new CachedCertificateStore(inner as any, redis, 300);
    let err: unknown;
    try {
      await s.hasCertificate(request, "foo.eth");
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).to.equal("boom");
  });
});
