/**
 * Load the global gateway-provider configuration from `~/.pi/agent/gateway.json`.
 * The agent directory comes from pi's `getAgentDir()` helper, so the standard
 * `PI_CODING_AGENT_DIR` override is honored as well.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const CONFIG_FILE = "gateway.json";

export interface GatewayProviderConfig {
  provider: string;
  /** Name of the gateway referenced by `$NAME` in the provider's `baseUrl`. */
  gateway: string;
  baseUrl: string;
  keyCommand: string;
  authHeader: boolean;
  /** Fully merged headers: common, then gateway, then provider (later wins). */
  headers: Record<string, string>;
}

export interface GatewayDefinition {
  url: string;
  keyCommand: string;
  headers: Record<string, string>;
}

export interface GatewayConfig {
  headers: Record<string, string>;
  gateways: Record<string, GatewayDefinition>;
  providers: GatewayProviderConfig[];
}

export type LoadConfigResult =
  | { ok: true; config: GatewayConfig | undefined }
  | { ok: false; error: string };

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, where: string): ValidationResult<string> {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, error: `config: ${where} must be a non-empty string` };
  }
  return { ok: true, value: value.trim() };
}

function validateHeaders(value: unknown, where: string): ValidationResult<Record<string, string>> {
  if (value === undefined) return { ok: true, value: {} };
  if (!isRecord(value)) {
    return { ok: false, error: `config: ${where} must be an object of string values` };
  }
  for (const [key, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      return { ok: false, error: `config: ${where}.${key} must be a string` };
    }
  }
  return { ok: true, value: { ...value } as Record<string, string> };
}

function validateAuthHeader(value: unknown, where: string): ValidationResult<boolean> {
  if (value === undefined || value === false || value === "false") return { ok: true, value: false };
  if (value === true || value === "true") return { ok: true, value: true };
  return { ok: false, error: `config: ${where} must be true or false` };
}

const GATEWAY_REF = /^\$([A-Za-z0-9_.-]+)(.*)$/s;

function validateGateways(value: unknown): ValidationResult<Record<string, GatewayDefinition>> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return { ok: false, error: "config: gateways must be a non-empty object" };
  }
  const gateways: Record<string, GatewayDefinition> = {};
  for (const [name, entry] of Object.entries(value)) {
    const where = `gateways.${name}`;
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      return { ok: false, error: `config: gateway name "${name}" may only contain letters, digits, ".", "_", or "-"` };
    }
    if (!isRecord(entry)) return { ok: false, error: `config: ${where} must be an object` };

    const url = nonEmptyString(entry.url, `${where}.url`);
    if (!url.ok) return url;
    const keyCommand = nonEmptyString(entry["key-command"], `${where}."key-command"`);
    if (!keyCommand.ok) return keyCommand;
    const headers = validateHeaders(entry.headers, `${where}.headers`);
    if (!headers.ok) return headers;

    gateways[name] = { url: url.value.replace(/\/+$/, ""), keyCommand: keyCommand.value, headers: headers.value };
  }
  return { ok: true, value: gateways };
}

function validateConfig(raw: Record<string, unknown>): LoadConfigResult {
  const headers = validateHeaders(raw.headers, "headers");
  if (!headers.ok) return headers;

  const gateways = validateGateways(raw.gateways);
  if (!gateways.ok) return gateways;

  if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
    return { ok: false, error: "config: providers must be a non-empty array" };
  }

  const providers: GatewayProviderConfig[] = [];
  const providerNames = new Set<string>();
  for (const [index, value] of raw.providers.entries()) {
    const where = `providers[${index}]`;
    if (!isRecord(value)) {
      return { ok: false, error: `config: ${where} must be an object` };
    }

    const provider = nonEmptyString(value.provider, `${where}.provider`);
    if (!provider.ok) return provider;
    if (providerNames.has(provider.value)) {
      return { ok: false, error: `config: duplicate provider "${provider.value}"` };
    }
    providerNames.add(provider.value);

    const rawBaseUrl = nonEmptyString(value.baseUrl, `${where}.baseUrl`);
    if (!rawBaseUrl.ok) return rawBaseUrl;
    const ref = GATEWAY_REF.exec(rawBaseUrl.value);
    if (!ref) {
      return { ok: false, error: `config: ${where}.baseUrl must start with $GATEWAY-NAME (e.g. "$my-gateway/v1")` };
    }
    const [, gatewayName, suffix] = ref;
    const gateway = gateways.value[gatewayName];
    if (!gateway) {
      return { ok: false, error: `config: ${where}.baseUrl references unknown gateway "${gatewayName}"` };
    }

    const authHeader = validateAuthHeader(value.authHeader, `${where}.authHeader`);
    if (!authHeader.ok) return authHeader;

    const providerHeaders = validateHeaders(value.headers, `${where}.headers`);
    if (!providerHeaders.ok) return providerHeaders;

    providers.push({
      provider: provider.value,
      gateway: gatewayName,
      baseUrl: gateway.url + suffix,
      keyCommand: gateway.keyCommand,
      authHeader: authHeader.value,
      headers: { ...headers.value, ...gateway.headers, ...providerHeaders.value },
    });
  }

  return { ok: true, config: { headers: headers.value, gateways: gateways.value, providers } };
}

/** Load and validate `gateway.json`; a missing file simply disables this extension. */
export function loadConfig(agentDir = getAgentDir()): LoadConfigResult {
  const path = join(agentDir, CONFIG_FILE);
  if (!existsSync(path)) return { ok: true, config: undefined };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: `failed to read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isRecord(parsed)) {
    return { ok: false, error: `${path} must contain a JSON object` };
  }
  return validateConfig(parsed);
}
