import { expect } from "chai";
import { describe, it } from "mocha";
import { createApplicationConfigurationBindingsManager } from "./services.js";
import { EnvironmentConfiguration } from "./BindingsManager.js";
import { DisabledCertificateStore } from "../services/CertificateStore/index.js";

describe("certificateStore binding", function () {
  it("development binding is the disabled store", async function () {
    const b = await createApplicationConfigurationBindingsManager();
    const store = await b.certificateStore.getBinding(
      EnvironmentConfiguration.Development,
    );
    expect(store).to.be.instanceOf(DisabledCertificateStore);
  });
});
