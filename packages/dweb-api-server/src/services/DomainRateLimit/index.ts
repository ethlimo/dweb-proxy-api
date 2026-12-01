import type { IRedisClient } from "dweb-api-types/redis";
import type { ILoggerService } from "dweb-api-types/logger";
import type { IRequestContext } from "dweb-api-types/request-context";

export interface IDomainRateLimitServiceRet {
  countOverMax: boolean;
  count: number;
  ttl: number;
}

export interface IDomainRateLimitService {
  incrementRateLimit(
    request: IRequestContext,
    domain: string,
    maxQueries: number,
    intervalInSeconds: number,
    keyPrefix?: string,
  ): Promise<IDomainRateLimitServiceRet>;
  incrementRateLimitOnce(
    request: IRequestContext,
    domain: string,
    member: string,
    maxQueries: number,
    intervalInSeconds: number,
    keyPrefix?: string,
  ): Promise<IDomainRateLimitServiceRet>;
}

export class DomainRateLimitService implements IDomainRateLimitService {
  _redisClient: IRedisClient;
  _logger: ILoggerService;

  constructor(redisClient: IRedisClient, logger: ILoggerService) {
    this._redisClient = redisClient;
    this._logger = logger;
  }

  /**
   * incrementRateLimit, but `member` is counted once per window:
   * `${keyPrefix}${domain}/${member}` remembers the position it took, so a
   * repeat for the same member neither consumes the budget nor changes its
   * answer. The member key expires with the counter.
   */
  async incrementRateLimitOnce(
    request: IRequestContext,
    domain: string,
    member: string,
    maxQueries: number,
    intervalInSeconds: number,
    keyPrefix = "rate_limit/",
  ): Promise<IDomainRateLimitServiceRet> {
    const memberKey = `${keyPrefix}${domain}/${member}`;
    const seen = await this._redisClient.get(memberKey);
    if (seen !== null) {
      const count = Number(seen);
      return {
        countOverMax: count > maxQueries,
        count,
        ttl: await this._redisClient.ttl(memberKey),
      };
    }
    const r = await this.incrementRateLimit(
      request,
      domain,
      maxQueries,
      intervalInSeconds,
      keyPrefix,
    );
    // ponytail: GET then SET is not atomic; concurrent first sightings of one
    // member can count it twice. SET NX on the client if that ever matters.
    await this._redisClient.set(memberKey, String(r.count), r.ttl);
    return r;
  }

  async incrementRateLimit(
    request: IRequestContext,
    domain: string,
    maxQueries: number,
    intervalInSeconds: number,
    keyPrefix = "rate_limit/",
  ): Promise<IDomainRateLimitServiceRet> {
    const key = `${keyPrefix}${domain}`;
    const count = await this._redisClient.incr(key);
    let ttl = await this._redisClient.ttl(key);
    this._logger.debug("Rate limit incremented", {
      ...request,
      origin: "DomainRateLimitService",
      context: {
        key: key,
        count: count,
        ttl: ttl,
      },
    });
    if (ttl < 1) {
      await this._redisClient.expire(key, intervalInSeconds);
      ttl = intervalInSeconds;
      this._logger.debug(`Rate limit expired, setting new TTL`, {
        ...request,
        origin: "DomainRateLimitService",
        context: {
          key: key,
          count: count,
          ttl: ttl,
        },
      });
    }
    return {
      countOverMax: count > maxQueries,
      count: count,
      ttl: ttl,
    };
  }
}
