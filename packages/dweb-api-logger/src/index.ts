import type { Logger } from "winston";
import { createLogger, format, transports } from "winston";
import type {
  ILoggerService,
  ILoggerServiceContext,
} from "dweb-api-types/logger";
import type { IConfigurationLogger } from "dweb-api-types/config";

export class LoggerService implements ILoggerService {
  _configurationService: IConfigurationLogger;
  _logger: Logger;

  constructor(configurationService: IConfigurationLogger) {
    this._configurationService = configurationService;
    // timestamps are opt-in so existing log consumers see no schema change
    const logFormat =
      process.env.LOG_TIMESTAMP === "true"
        ? format.combine(format.timestamp(), format.json())
        : format.json();
    this._logger = createLogger({
      level: this._configurationService.getLoggerConfig().getLevel(),
      format: logFormat,
      defaultMeta: { service: "limo-proxy" },
    }).add(
      new transports.Console({
        format: logFormat,
      }),
    );
    // an unhandled 'error' event on the logger stream crashes the process
    this._logger.on("error", (err) => {
      console.error("logger transport error", err);
    });
  }

  internal_log(
    severity: "warn" | "error" | "info" | "debug",
    msg: string,
    context: ILoggerServiceContext,
  ) {
    try {
      this._logger.log({
        level: severity,
        message: msg,
        ...context,
      });
    } catch (e) {
      console.error("logger failure", e);
    }
  }

  public warn(msg: string, context: ILoggerServiceContext) {
    this.internal_log("warn", msg, context);
  }
  public error(msg: string, context: ILoggerServiceContext) {
    this.internal_log("error", msg, context);
  }
  public info(msg: string, context: ILoggerServiceContext) {
    this.internal_log("info", msg, context);
  }
  public debug(msg: string, context: ILoggerServiceContext) {
    this.internal_log("debug", msg, context);
  }
}

type TestLoggerServiceEnum = "warn" | "error" | "info" | "debug";
type TestLoggerServiceMsg = {
  severity: TestLoggerServiceEnum;
  message: string;
  ctx: ILoggerServiceContext | null;
};

/**
 * This is a test logger service for configurable squelching of logs
 * when debugging tests, call logMessages before expect values to interrogate the log stack
 * note: the debug configuration should automatically set log level to DEBUG so reusing the logger is fine
 */
export class TestLoggerService implements ILoggerService {
  _configurationService: IConfigurationLogger;
  _logger: ILoggerService;
  msgs: TestLoggerServiceMsg[] = [];
  constructor(configurationService: IConfigurationLogger) {
    this._configurationService = configurationService;
    this._logger = new LoggerService(configurationService);
  }

  public warn(msg: string) {
    this.msgs.push({ severity: "warn", message: msg, ctx: null });
  }
  public error(msg: string, ctx: ILoggerServiceContext) {
    this.msgs.push({ severity: "error", message: msg, ctx: ctx });
  }
  public info(msg: string) {
    this.msgs.push({ severity: "info", message: msg, ctx: null });
  }
  public debug(msg: string) {
    this.msgs.push({ severity: "debug", message: msg, ctx: null });
  }
  public logMessages() {
    for (let i = 0; i < this.msgs.length; i++) {
      const msg = this.msgs[i];
      this._logger[msg.severity](msg.message, msg.ctx as ILoggerServiceContext);
    }
    this.clearMessages();
  }

  public clearMessages() {
    this.msgs = [];
  }
}
