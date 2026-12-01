import type { HostnameSubstitutionConfiguration } from "dweb-api-types/config";

export function parseRawConfig(
  rawConfig: string,
): HostnameSubstitutionConfiguration {
  try {
    return JSON.parse(Buffer.from(rawConfig, "base64").toString());
  } catch {
    // Fallback to plain JSON
  }
  try {
    return JSON.parse(rawConfig);
  } catch (e) {
    throw new Error(
      `Invalid hostname substitution configuration: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
