import { expect } from "chai";
import { describe, it } from "mocha";
import type { SinonStubbedInstance } from "sinon";
import { createStubInstance } from "sinon";
import type { IRequestContext } from "dweb-api-types/request-context";
import type { IRedisClient } from "dweb-api-types/redis";
import type { ILoggerService } from "dweb-api-types/logger";
import { RedisClient } from "dweb-api-cache";
import { DomainRateLimitService } from "./index.js";
import { LoggerService } from "dweb-api-logger";

describe("DomainRateLimitService", () => {
  let redisClient: SinonStubbedInstance<IRedisClient>;
  let logger: ILoggerService;
  let service: DomainRateLimitService;

  beforeEach(() => {
    redisClient = createStubInstance<IRedisClient>(RedisClient);
    logger = createStubInstance<ILoggerService>(LoggerService);
    service = new DomainRateLimitService(redisClient as any, logger as any);
  });

  it("should increment rate limit and set TTL if not already set", async () => {
    const domain = "test.com";
    const maxQueries = 10;
    const intervalInSeconds = 60;

    redisClient.incr.resolves(1);
    redisClient.ttl.resolves(-1);

    const request: IRequestContext = {
      trace_id: "TEST_TRACE_ID",
    };

    const result = await service.incrementRateLimit(
      request,
      domain,
      maxQueries,
      intervalInSeconds,
    );

    expect(result.countOverMax).to.be.false;
    expect(result.count).to.equal(1);
    expect(result.ttl).to.equal(intervalInSeconds);
    expect(
      redisClient.expire.calledOnceWith(
        `rate_limit/${domain}`,
        intervalInSeconds,
      ),
    ).to.be.true;
  });

  it("should increment rate limit and not modify TTL if already set", async () => {
    const domain = "test.com";
    const maxQueries = 10;
    const intervalInSeconds = 60;

    const request: IRequestContext = {
      trace_id: "TEST_TRACE_ID",
    };

    redisClient.incr.resolves(2);
    redisClient.ttl.resolves(30);

    const result = await service.incrementRateLimit(
      request,
      domain,
      maxQueries,
      intervalInSeconds,
    );
    expect(result.countOverMax).to.be.false;
    expect(result.count).to.equal(2);
    expect(result.ttl).to.equal(30);
    expect(redisClient.expire.notCalled).to.be.true;
  });

  it("should indicate when count is over max queries", async () => {
    const domain = "test.com";
    const maxQueries = 10;
    const intervalInSeconds = 60;

    const request: IRequestContext = {
      trace_id: "TEST_TRACE_ID",
    };

    redisClient.incr.resolves(11);
    redisClient.ttl.resolves(30);

    const result = await service.incrementRateLimit(
      request,
      domain,
      maxQueries,
      intervalInSeconds,
    );

    expect(result.countOverMax).to.be.true;
    expect(result.count).to.equal(11);
    expect(result.ttl).to.equal(30);
    expect(redisClient.expire.notCalled).to.be.true;
  });

  it("uses a custom key prefix when given", async function () {
    redisClient.incr.resolves(1);
    redisClient.ttl.resolves(-1);
    const request: IRequestContext = { trace_id: "TEST_TRACE_ID" };
    await service.incrementRateLimit(
      request,
      "provider.eth",
      10,
      60,
      "parent_rate_limit/",
    );
    expect(redisClient.incr.calledOnceWith("parent_rate_limit/provider.eth")).to
      .be.true;
    expect(redisClient.expire.calledOnceWith("parent_rate_limit/provider.eth", 60))
      .to.be.true;
  });

  describe("incrementRateLimitOnce", function () {
    const request: IRequestContext = { trace_id: "TEST_TRACE_ID" };

    it("first sighting: increments and records the member's position for the window", async function () {
      redisClient.get.resolves(null);
      redisClient.incr.resolves(3);
      redisClient.ttl.resolves(42);
      const r = await service.incrementRateLimitOnce(
        request, "provider.eth", "a.provider.eth.limo", 10, 60, "parent_rate_limit/",
      );
      expect(r).to.deep.equal({ countOverMax: false, count: 3, ttl: 42 });
      expect(redisClient.incr.calledOnceWith("parent_rate_limit/provider.eth")).to.be.true;
      expect(
        redisClient.set.calledOnceWith("parent_rate_limit/provider.eth/a.provider.eth.limo", "3", 42),
      ).to.be.true;
    });

    it("repeat sighting: no increment, answers from the recorded position", async function () {
      redisClient.get.resolves("11");
      redisClient.ttl.resolves(30);
      const r = await service.incrementRateLimitOnce(
        request, "provider.eth", "a.provider.eth.limo", 10, 60, "parent_rate_limit/",
      );
      expect(r).to.deep.equal({ countOverMax: true, count: 11, ttl: 30 });
      expect(redisClient.incr.notCalled).to.be.true;
      expect(redisClient.set.notCalled).to.be.true;
    });
  });
});
