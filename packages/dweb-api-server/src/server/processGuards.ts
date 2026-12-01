import type { ILoggerService } from "dweb-api-types/logger";
import { describeError } from "../utils/index.js";

/**
 * Last-resort handlers for errors that escaped every request-level handler
 * (a promise nobody awaited, a throw in a timer or callback). Both are logged
 * with message and stack, then the process exits so the cluster primary (a
 * worker) or the container scheduler (single-process mode) replaces it:
 * continuing risks corrupted state or a process that is alive but not
 * serving (e.g. a startup failure).
 */
export function installProcessErrorGuards(
  logger: ILoggerService,
  proc: NodeJS.EventEmitter = process,
  exitProcess: (code: number) => never | void = (code) => process.exit(code),
): void {
  const reportAndExit = (message: string, error: unknown) => {
    try {
      logger.error(message, {
        trace_id: "UNDEFINED_TRACE_ID",
        origin: "process",
        context: describeError(error),
      });
    } catch (logError) {
      // the logger is the thing that broke; never throw from here
      console.error(message, error, logError);
    }
    exitProcess(1);
  };
  proc.on("unhandledRejection", (reason) =>
    reportAndExit("unhandled promise rejection", reason),
  );
  proc.on("uncaughtException", (error) =>
    reportAndExit("uncaught exception", error),
  );
}
