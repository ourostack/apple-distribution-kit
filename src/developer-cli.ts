import { readFileSync } from "node:fs";
import { createDeveloperClient } from "./developer.js";
import { assertDeveloperPlatform, DeveloperError, importDeveloperSession, loadDeveloperSession, readDeveloperPrivateInput, validateDeveloperId, type DeveloperErrorCode } from "./developer-session.js";
import type { CliIo } from "./cli-core.js";
import { EXIT } from "./exit-codes.js";
import { planDeveloperKey, applyDeveloperKey, reconcileDeveloperKey, validateKeyTarget,
  type DeveloperKeyPlanOptions, type DeveloperKeyTarget } from "./developer-keys.js";
import { getDeveloperService, planDeveloperService, applyDeveloperService, reconcileDeveloperService,
  type DeveloperServiceConfiguration } from "./developer-services.js";
import { developerRecord } from "./developer-transport.js";

export interface DeveloperCliDependencies {
  fetch?: typeof globalThis.fetch;
  readStdin?: () => string;
}
function keyTarget(options: Map<string, string>): DeveloperKeyTarget {
  const service = options.get("--service") ?? "sign-in";
  const scope = options.get("--scope") ?? (service === "apns" ? "app" : undefined);
  const id = options.get("--primary-app-id");
  const identifier = options.get("--primary-app-identifier");
  return {
    ...(service === "sign-in" ? {} : { service }), ...(scope ? { scope } : {}),
    ...(id ? { primaryAppId: id } : {}), ...(identifier ? { primaryAppIdentifier: identifier } : {})
  } as DeveloperKeyTarget;
}

function parse(args: string[]): { command: string; options: Map<string, string>; json: boolean } {
  let count = 2;
  let command = args[1] ?? "";
  if (command === "session" || command === "keys" || command === "services") { command += ` ${args[2] ?? ""}`; count = 3; }
  if (!["status", "session import", "keys list", "keys get", "keys plan", "keys apply", "keys reconcile",
    "services get", "services plan", "services apply", "services reconcile"].includes(command)) throw new DeveloperError("invalid_arguments");
  const lifecycle = ["keys plan", "keys apply", "keys reconcile", "services plan", "services apply", "services reconcile"].includes(command);
  const allowed = new Set(["--team-id", "--session-file", "--json",
    ...(command === "session import" ? ["--input"] : []), ...(command === "keys get" ? ["--key-id"] : []),
    ...(lifecycle ? ["--environment", "--plan-file", "--why"] : []),
    ...(command === "services get" ? ["--service-id", "--identifier"] : []),
    ...(command === "services plan" ? ["--config"] : []),
    ...(command === "keys plan" ? ["--action", "--service", "--scope", "--primary-app-id", "--primary-app-identifier", "--key-name", "--key-id", "--output"] : [])]);
  const options = new Map<string, string>();
  for (let i = count; i < args.length; i++) {
    const option = args[i]!;
    if (!allowed.has(option) || options.has(option)) throw new DeveloperError("invalid_arguments");
    if (option === "--json") { options.set(option, "true"); continue; }
    const value = args[++i];
    /* istanbul ignore if @preserve -- the kit refuses a flag with no value before this runs */
    if (!value || value.startsWith("--")) throw new DeveloperError("invalid_arguments");
    options.set(option, value);
  }
  validateDeveloperId(options.get("--team-id"));
  /* istanbul ignore if @preserve -- the kit requires --session-file before this runs */
  if (!options.get("--session-file")) throw new DeveloperError("invalid_arguments");
  if (command === "keys get") validateDeveloperId(options.get("--key-id"));
  if (command === "services get") {
    validateDeveloperId(options.get("--service-id"));
    if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(String(options.get("--identifier")))) throw new DeveloperError("invalid_arguments");
  }
  /* istanbul ignore if @preserve -- the kit requires --config for services plan before this runs */
  if (command === "services plan" && !options.get("--config")) throw new DeveloperError("invalid_arguments");
  if (lifecycle) {
    if (!options.get("--plan-file") || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(options.get("--environment") ?? "")) throw new DeveloperError("invalid_arguments");
    if (command === "keys plan") {
      validateKeyTarget(keyTarget(options), options.get("--team-id")!, options.get("--environment")!);
      const action = options.get("--action");
      if (!["create", "revoke", "download"].includes(action ?? "")) throw new DeveloperError("invalid_arguments");
      if (action === "create") {
        if (!options.get("--key-name") || options.has("--key-id") || options.has("--output")) throw new DeveloperError("invalid_arguments");
      } else {
        validateDeveloperId(options.get("--key-id"));
        if (options.has("--key-name") || (action === "revoke" && options.has("--output")) ||
          (action === "download" && !options.get("--output"))) throw new DeveloperError("invalid_arguments");
      }
    }
  }
  return { command, options, json: options.has("--json") };
}

export async function developerCommand(io: CliIo, args: string[], dependencies: DeveloperCliDependencies = {}): Promise<number> {
  const json = args.includes("--json");
  try {
    const { command, options } = parse(args);
    assertDeveloperPlatform();
    const teamId = options.get("--team-id")!;
    const sessionFile = options.get("--session-file")!;
    let result: unknown;
    if (command === "session import") {
      const inputPath = options.get("--input");
      let input: unknown;
      if (inputPath && inputPath !== "-") input = readDeveloperPrivateInput(inputPath);
      else {
        try {
          const source = (dependencies.readStdin ?? (() => readFileSync(0, "utf8")))();
          if (Buffer.byteLength(source) > 1024 * 1024) throw new DeveloperError("invalid_session");
          input = JSON.parse(source) as unknown;
        } catch { throw new DeveloperError("invalid_session"); }
      }
      importDeveloperSession({ teamId, sessionFile, input });
      result = { enrolled: true, teamId };
    } else if (command.startsWith("services ")) {
      const injected = dependencies.fetch ? { fetch: dependencies.fetch } : {};
      if (command === "services get") {
        result = await getDeveloperService({ teamId, sessionFile, serviceId: options.get("--service-id")!,
          identifier: options.get("--identifier")!, ...injected });
      } else {
        const scope = { teamId, sessionFile, environment: options.get("--environment")!, planFile: options.get("--plan-file")!, ...injected };
        if (command === "services plan") {
          const config = readDeveloperPrivateInput(options.get("--config")!);
          if (!developerRecord(config) || Object.keys(config).some(k => !["serviceId", "identifier", "primaryAppId",
            "primaryAppIdentifier", "domains", "returnUrls"].includes(k))) throw new DeveloperError("invalid_arguments");
          result = await planDeveloperService({ ...config as unknown as DeveloperServiceConfiguration, ...scope });
        } else result = await (command === "services apply" ? applyDeveloperService : reconcileDeveloperService)(scope);
      }
    } else if (["keys plan", "keys apply", "keys reconcile"].includes(command)) {
      const scope = { teamId, sessionFile, environment: options.get("--environment")!, planFile: options.get("--plan-file")!,
        ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) };
      if (command === "keys plan") {
        const action = options.get("--action")!;
        const input: DeveloperKeyPlanOptions = { ...scope, ...keyTarget(options),
          ...(action === "create" ? { action, keyName: options.get("--key-name")! } :
            action === "revoke" ? { action, keyId: options.get("--key-id")! } :
              { action: "download", keyId: options.get("--key-id")!, output: options.get("--output")! }) };
        result = await planDeveloperKey(input);
      } else result = await (command === "keys apply" ? applyDeveloperKey : reconcileDeveloperKey)(scope);
    } else {
      const session = loadDeveloperSession({ teamId, sessionFile });
      const client = createDeveloperClient({ teamId, session, ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}) });
      result = command === "status" ? await client.status() : command === "keys list" ? await client.keys.list() : await client.keys.get(options.get("--key-id")!);
    }
    const { state, errorCode, action } = result as { state?: string; errorCode?: DeveloperErrorCode; action?: string };
    const uncertain = state === "uncertain";
    const fix = uncertain && errorCode === "timeout" ?
      command.startsWith("keys ") && action === "download" ?
        "Do not repeat the one-time download. Check the recovery file as described in the manual; reconciliation cannot verify the download." :
      command.endsWith("reconcile") ? "It is safe to run the same reconcile command again." :
        `Do not repeat apply: the change may have happened. Run developer ${command.startsWith("keys ") ? "keys" : "services"} reconcile with the same scope and plan file.` :
      undefined;
    const detail = uncertain && errorCode ? new DeveloperError(errorCode).detail : undefined;
    const message = detail && fix ? `${detail} ${fix}` : detail;
    io.stdout(`${JSON.stringify(json ? { ok: !uncertain, result, ...(message ? { message } : {}), ...(fix ? { fix } : {}) } : result, null, 2)}\n`);
    if (message && !json) io.stderr(`${message}\n`);
    return uncertain ? EXIT.unavailable : EXIT.ok;
  } catch (error) {
    const safe = error instanceof DeveloperError ? error : new DeveloperError("invalid_session");
    const fix = safe.code === "timeout" ? "It is safe to run the same command again." : safe.requiresHuman?.message ?? safe.detail;
    const envelope = { code: safe.code, message: safe.message, ...(safe.code === "timeout" ? { fix } : {}), ...(safe.requiresHuman ? { requiresHuman: safe.requiresHuman } : {}) };
    const exit = safe.code === "invalid_arguments" ? EXIT.usage : EXIT.unavailable;
    if (json) io.stdout(`${JSON.stringify({ error: { code: safe.code, exit, thing: "apple-distribution-kit developer", problem: safe.message, fix: fix ?? null, message: safe.message, ...(safe.requiresHuman ? { requiresHuman: safe.requiresHuman } : {}) } }, null, 2)}\n`);
    else io.stderr(`${JSON.stringify(envelope)}\n`);
    return exit;
  }
}
