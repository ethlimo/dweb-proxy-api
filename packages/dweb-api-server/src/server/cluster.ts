import cluster, { type Worker as ClusterWorker } from "node:cluster";
import { availableParallelism } from "node:os";
import process from "node:process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Server as NodeHttpServer } from "node:http";
import type { ILoggerService } from "dweb-api-types/logger";
import { withProcessLogger } from "./clusterLogger.js";
import { describeError } from "../utils/index.js";
import {
  CLUSTER_CLIENT_RATE_KEY_ENV,
  defaultClientRateKey,
} from "./clientRateLimit.js";
import {
  instrumentServer,
  startClusterMetricsServer,
  startDefaultMetrics,
  startLocalMetricsServer,
} from "./metrics.js";

type StartFn = (
  registerServer: (server: NodeHttpServer) => void,
) => void | Promise<void>;

type ClusterOptions = {
  workers?: number;
  heartbeatMs?: number;
  noHeartbeatMs?: number;
  maxInflight?: number;
  maxLagMs?: number;
  overloadGraceMs?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  catastrophicRestarts?: number;
  catastrophicWindowMs?: number;
  // port for the prometheus /metrics endpoint, 0 or unset disables it
  metricsPort?: number;
  logger?: ILoggerService;
};

type ClusterNumericOptions = Required<
  Omit<ClusterOptions, "logger" | "metricsPort">
>;

const DEFAULTS: ClusterNumericOptions = {
  workers: Math.max(2, availableParallelism()),
  heartbeatMs: 1000,
  noHeartbeatMs: 5000,
  maxInflight: 500,
  maxLagMs: 1000,
  overloadGraceMs: 10000,
  requestTimeoutMs: 30000,
  headersTimeoutMs: 35000,
  keepAliveTimeoutMs: 5000,
  catastrophicRestarts: 8,
  catastrophicWindowMs: 30000,
};

if (
  typeof DEFAULTS !== "undefined" &&
  DEFAULTS &&
  typeof DEFAULTS.requestTimeoutMs === "number" &&
  typeof DEFAULTS.headersTimeoutMs === "number" &&
  DEFAULTS.requestTimeoutMs < DEFAULTS.headersTimeoutMs
) {
  DEFAULTS.requestTimeoutMs = DEFAULTS.headersTimeoutMs;
}

type WorkerMessage =
  | {
      type: "heartbeat";
      inflight: number;
      sockets: number;
      lagP99Ms: number;
    }
  | { type: "ready" };

/** Sanitise a numeric option: returns `value` when it is a finite number >= `min`, otherwise `def`. */
function sanitize(value: number, def: number, min: number = 1): number {
  return Number.isFinite(value) && value >= min ? value : def;
}

export function runClustered(
  start: StartFn,
  opts: ClusterOptions = {},
): () => void {
  const { logger, metricsPort = 0, ...numericOpts } = opts;
  const raw = { ...DEFAULTS, ...numericOpts };
  const metricsEnabled =
    Number.isInteger(metricsPort) && metricsPort >= 1 && metricsPort <= 65_535;
  const onMetricsError = (err: Error) => {
    logger?.error("Metrics server error, metrics are not served", {
      origin: "cluster.ts",
      trace_id: "UNDEFINED_TRACE_ID",
      context: {
        errorMessage: err.message,
        errorCode: (err as NodeJS.ErrnoException).code,
        metricsPort,
      },
    });
  };

  // Validate and clamp all numeric options. For every option except
  // `workers`, invalid values (NaN, non-finite, or below the minimum)
  // fall back to the documented defaults. `workers` instead uses `1`
  // as a special non-clustered mode when the provided value is invalid.
  const o: ClusterNumericOptions = {
    workers: sanitize(raw.workers, 1, 1),
    heartbeatMs: sanitize(raw.heartbeatMs, DEFAULTS.heartbeatMs),
    noHeartbeatMs: sanitize(raw.noHeartbeatMs, DEFAULTS.noHeartbeatMs),
    maxInflight: sanitize(raw.maxInflight, DEFAULTS.maxInflight),
    maxLagMs: sanitize(raw.maxLagMs, DEFAULTS.maxLagMs),
    overloadGraceMs: sanitize(raw.overloadGraceMs, DEFAULTS.overloadGraceMs, 0),
    requestTimeoutMs: sanitize(raw.requestTimeoutMs, DEFAULTS.requestTimeoutMs),
    headersTimeoutMs: sanitize(raw.headersTimeoutMs, DEFAULTS.headersTimeoutMs),
    keepAliveTimeoutMs: sanitize(
      raw.keepAliveTimeoutMs,
      DEFAULTS.keepAliveTimeoutMs,
      0,
    ),
    catastrophicRestarts: sanitize(
      raw.catastrophicRestarts,
      DEFAULTS.catastrophicRestarts,
    ),
    catastrophicWindowMs: sanitize(
      raw.catastrophicWindowMs,
      DEFAULTS.catastrophicWindowMs,
    ),
  };

  // Normalise workers to a positive integer.
  const workerCount = Math.floor(o.workers);

  // Non-clustered mode: when workers <= 1 (including invalid/zero/negative
  // values that were coerced to 1 above), or when this is already a worker
  // process, run start() directly in the current process.
  if (!cluster.isPrimary || workerCount <= 1) {
    const cleanups: Array<() => void> = [];
    const onReady =
      cluster.isPrimary && metricsEnabled
        ? () => {
            const metricsServer = startLocalMetricsServer(
              metricsPort,
              onMetricsError,
            );
            cleanups.push(() => {
              if (metricsServer.listening) metricsServer.close();
            });
          }
        : undefined;
    // A failed start must not leave a process alive with nothing listening:
    // log and exit so the cluster primary or container scheduler restarts it.
    runWorker(start, o, metricsEnabled, logger, cleanups, onReady).catch(
      (err: unknown) => {
        const context = describeError(err);
        if (logger) {
          withProcessLogger(logger).error("worker failed to start", {
            origin: "cluster.ts",
            trace_id: "UNDEFINED_TRACE_ID",
            context,
          });
        } else {
          console.error("worker failed to start", context);
        }
        process.exit(1);
      },
    );
    // runWorker populates `cleanups` asynchronously (after its first await).
    // Callers must flush pending microtasks (e.g. via setImmediate) before
    // invoking this handle to guarantee all teardown callbacks are registered.
    return () => {
      for (const fn of cleanups) fn();
      cleanups.length = 0;
    };
  }

  // Primary process: fork `workerCount` workers and supervise them.
  cluster.schedulingPolicy = cluster.SCHED_RR;

  // Start metrics only after a worker reports that its application listeners
  // are bound. This makes an application listener win a port collision, so
  // optional metrics fails without taking the application down.
  let metricsServer: ReturnType<typeof startClusterMetricsServer> | null = null;

  const lastHeartbeat = new Map<number, number>();
  const restartTimestamps: number[] = [];
  let shuttingDown = false;

  // One client rate limit key for every worker, including re-forked ones,
  // so a client has one counter per instance rather than one per worker.
  const clientRateKey = defaultClientRateKey().toString("hex");

  const forkWorker = () => {
    const worker = cluster.fork({
      [CLUSTER_CLIENT_RATE_KEY_ENV]: clientRateKey,
    });

    lastHeartbeat.set(worker.id, Date.now());

    worker.on("message", (msg: WorkerMessage) => {
      if (msg?.type === "heartbeat") {
        lastHeartbeat.set(worker.id, Date.now());
      } else if (msg?.type === "ready" && metricsEnabled && !metricsServer) {
        metricsServer = startClusterMetricsServer(metricsPort, onMetricsError);
      }
    });

    return worker;
  };

  for (let i = 0; i < workerCount; i++) {
    forkWorker();
  }

  const watchdog = setInterval(
    () => {
      const now = Date.now();

      for (const worker of Object.values(cluster.workers ?? {})) {
        if (!worker) continue;

        const last = lastHeartbeat.get(worker.id) ?? 0;
        if (now - last > o.noHeartbeatMs) {
          worker.kill("SIGKILL");
        }
      }
    },
    Math.min(o.heartbeatMs, 1000),
  );
  watchdog.unref();

  const onClusterExit = (worker: ClusterWorker) => {
    lastHeartbeat.delete(worker.id);

    if (shuttingDown) return;

    const now = Date.now();
    restartTimestamps.push(now);

    while (
      restartTimestamps.length &&
      now - restartTimestamps[0]! > o.catastrophicWindowMs
    ) {
      restartTimestamps.shift();
    }

    if (restartTimestamps.length >= o.catastrophicRestarts) {
      process.exit(1);
      return;
    }

    forkWorker();
  };

  cluster.on("exit", onClusterExit);

  const shutdownPrimary = () => {
    shuttingDown = true;
    clearInterval(watchdog);

    for (const worker of Object.values(cluster.workers ?? {})) {
      worker?.process.kill("SIGTERM");
    }

    setTimeout(() => {
      for (const worker of Object.values(cluster.workers ?? {})) {
        worker?.process.kill("SIGKILL");
      }
      process.exit(0);
    }, 5000).unref();
  };

  process.on("SIGTERM", shutdownPrimary);
  process.on("SIGINT", shutdownPrimary);

  return () => {
    // Test-oriented teardown: stops supervision timers and removes listeners
    // without sending signals to workers or calling process.exit().
    // In production, use shutdownPrimary() (triggered via SIGTERM/SIGINT).
    clearInterval(watchdog);
    metricsServer?.close();
    cluster.removeListener("exit", onClusterExit);
    process.removeListener("SIGTERM", shutdownPrimary);
    process.removeListener("SIGINT", shutdownPrimary);
  };
}

async function runWorker(
  start: StartFn,
  o: ClusterNumericOptions,
  metricsEnabled: boolean,
  logger?: ILoggerService,
  cleanups?: Array<() => void>,
  onReady?: () => void,
): Promise<void> {
  const log = logger ? withProcessLogger(logger) : undefined;
  const servers = new Set<NodeHttpServer>();
  const serverReady: Array<Promise<void>> = [];
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();

  let inflight = 0;
  let sockets = 0;
  let overloadedSince = 0;

  // nothing reads the metrics when the endpoint is off, so don't collect them
  if (metricsEnabled) {
    startDefaultMetrics();
  }

  const registerServer = (server: NodeHttpServer) => {
    servers.add(server);
    serverReady.push(
      server.listening
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              server.removeListener("listening", listening);
              server.removeListener("error", failed);
            };
            const listening = () => {
              cleanup();
              resolve();
            };
            const failed = (error: Error) => {
              cleanup();
              reject(error);
            };
            server.once("listening", listening);
            server.once("error", failed);
          }),
    );
    if (metricsEnabled) {
      instrumentServer(server);
    }

    server.requestTimeout = o.requestTimeoutMs;
    server.headersTimeout = o.headersTimeoutMs;
    server.keepAliveTimeout = o.keepAliveTimeoutMs;

    server.on("request", (_req, res) => {
      inflight += 1;

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        inflight -= 1;
      };

      res.on("finish", finish);
      res.on("close", finish);
    });

    server.on("connection", (socket) => {
      sockets += 1;
      socket.on("close", () => {
        sockets -= 1;
      });
    });

    server.on("error", (err) => {
      log?.error("Server error, shutting down worker", {
        origin: "cluster.ts",
        trace_id: "UNDEFINED_TRACE_ID",
        context: {
          errorMessage: err instanceof Error ? err.message : String(err),
          errorStack: err instanceof Error ? err.stack : undefined,
          errorCode: (err as NodeJS.ErrnoException)?.code,
        },
      });
      process.exit(1);
    });
  };

  await Promise.resolve(start(registerServer));
  await Promise.all(serverReady);
  onReady?.();
  if (cluster.isWorker) {
    process.send?.({ type: "ready" } satisfies WorkerMessage);
  }

  const beat = setInterval(() => {
    const lagP99Ms = lag.percentile(99) / 1e6;

    process.send?.(
      {
        type: "heartbeat",
        inflight,
        sockets,
        lagP99Ms,
      } satisfies WorkerMessage,
      undefined,
      undefined,
      // with a callback a closed IPC channel is reported here instead of
      // being raised as an uncaught error on process
      (err: Error | null) => {
        if (err) {
          log?.warn("heartbeat send failed", {
            origin: "cluster.ts",
            trace_id: "UNDEFINED_TRACE_ID",
            context: describeError(err),
          });
        }
      },
    );

    const overloaded = inflight > o.maxInflight && lagP99Ms > o.maxLagMs;

    if (overloaded) {
      if (!overloadedSince) overloadedSince = Date.now();
      if (Date.now() - overloadedSince >= o.overloadGraceMs) {
        process.exit(1);
      }
    } else {
      overloadedSince = 0;
    }

    lag.reset();
  }, o.heartbeatMs);
  beat.unref();

  const shutdownWorker = () => {
    clearInterval(beat);

    for (const server of servers) {
      try {
        server.close();
      } catch {
        // ignore
      }
    }

    setTimeout(() => process.exit(0), 5000).unref();
  };

  // Register a teardown function so callers (e.g. tests) can clean up the
  // interval, lag monitor, and signal listeners without triggering process.exit.
  cleanups?.push(() => {
    clearInterval(beat);
    lag.disable();
    process.removeListener("SIGTERM", shutdownWorker);
    process.removeListener("SIGINT", shutdownWorker);
  });

  process.on("SIGTERM", shutdownWorker);
  process.on("SIGINT", shutdownWorker);
}
