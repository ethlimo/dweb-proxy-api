import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { EventEmitter } from "node:events";
import sinon from "sinon";
import { installProcessErrorGuards } from "./processGuards.js";

describe("installProcessErrorGuards", function () {
  let proc: EventEmitter;
  let logger: { error: sinon.SinonStub };
  let consoleError: sinon.SinonStub;
  let exitProcess: sinon.SinonStub;
  beforeEach(function () {
    proc = new EventEmitter();
    logger = { error: sinon.stub() };
    consoleError = sinon.stub(console, "error");
    exitProcess = sinon.stub();
    installProcessErrorGuards(logger as any, proc, exitProcess);
  });
  afterEach(function () {
    consoleError.restore();
  });

  it("logs an unhandled rejection with message and stack, then exits", function () {
    const reason = new Error("stray rejection");
    proc.emit("unhandledRejection", reason, Promise.resolve());
    expect(logger.error.calledOnce).to.equal(true);
    expect(logger.error.firstCall.args[0]).to.equal("unhandled promise rejection");
    expect(logger.error.firstCall.args[1].context.errorMessage).to.equal("stray rejection");
    expect(logger.error.firstCall.args[1].context.errorStack).to.contain("stray rejection");
    expect(exitProcess.calledOnceWithExactly(1)).to.equal(true);
  });

  it("logs an uncaught exception and exits", function () {
    const error = new Error("stray throw");
    proc.emit("uncaughtException", error);
    expect(logger.error.calledOnce).to.equal(true);
    expect(logger.error.firstCall.args[0]).to.equal("uncaught exception");
    expect(logger.error.firstCall.args[1].context.errorMessage).to.equal("stray throw");
    expect(exitProcess.calledOnceWithExactly(1)).to.equal(true);
  });

  it("falls back to console.error when the logger itself throws", function () {
    logger.error.throws(new Error("logger broken"));
    expect(() => proc.emit("uncaughtException", new Error("x"))).to.not.throw();
    expect(consoleError.called).to.equal(true);
    expect(exitProcess.calledOnceWithExactly(1)).to.equal(true);
  });
});
