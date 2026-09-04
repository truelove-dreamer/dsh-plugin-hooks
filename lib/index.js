/**
 * @deepseek-ai/dsh-plugin-hooks — a DeepSeek Harness host plugin that brings
 * Claude-Code-style lifecycle hooks to DSH: shell commands that run
 * automatically around model tool calls.
 *
 * DeepSeek Harness 0.1.0-rc.6 ships no hook facility, yet its architecture
 * already reserves the seams for one: the ordered `tools/pre-execute` and
 * `tools/post-execute` waterfalls, and a shell vocabulary that feeds a command
 * its JSON payload on stdin (see @deepseek-ai/dsh-shell). This plugin fills
 * that gap as a plain external plugin:
 *
 *  - `pre-tool`  hooks run before a matching tool executes; a non-zero exit
 *    blocks the call (like Claude Code PreToolUse with an error exit).
 *  - `post-tool` hooks run after a matching tool settles; the exit code is
 *    recorded but never alters the tool result.
 *
 * Hooks are configured as JSON — inline in the mount config and/or in a file
 * (default `$DSH_HOME/hooks.json`):
 *
 * ```json
 * {
 *   "hooks": [
 *     {
 *       "id": "lint-after-edit",
 *       "event": "post-tool",
 *       "tools": ["edit", "write"],
 *       "command": "npm run lint -- --quiet",
 *       "timeoutMs": 30000
 *     },
 *     {
 *       "id": "guard-prod",
 *       "event": "pre-tool",
 *       "tools": ["bash", "pwsh"],
 *       "command": "node guard.js"
 *     }
 *   ]
 * }
 * ```
 *
 * The hook command receives a JSON payload on stdin:
 * `{ event, hookId, toolName, args, sessionId, cwd, result?, durationMs? }`,
 * plus `CLAUDE_PROJECT_DIR` (session cwd) in the environment.
 *
 * Commands: `/hooks` (list hooks + recent runs), `/hooks-reload` (re-read the
 * config file without restarting).
 *
 * Mount it in a profile patch or agent preset:
 *   - id: hooks
 *     name: dsh-plugin-hooks
 *     config:
 *       configFile: C:/path/to/hooks.json   # optional, default $DSH_HOME/hooks.json
 *       hooks: [...]                        # optional inline hooks (merged after file hooks)
 *
 * @module dsh-plugin-hooks
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildPayload,
	matchHook,
	parseHookList,
	pushRecentRun,
	renderHookList,
	renderRecentRuns,
	stringifyPayload
} from "./config.js";

/** Stable Cordis plugin name. */
const name = "hooks";
/** Hard dependencies: the tool registry (waterfalls + commands seam) and the shell executor that runs hook commands. */
const inject = ["tools", "shell"];

/** Resolve the harness home the same way the deployment does (env > home). */
function resolveDshHome() {
	return resolve(process.env.DSH_HOME ?? join(homedir(), ".dsh"));
}

/** Load and parse the JSON hooks file; returns `{ hooks, errors }`. */
function loadHookFile(configFile) {
	const errors = [];
	let hooks = [];
	if (existsSync(configFile)) {
		try {
			const parsed = JSON.parse(readFileSync(configFile, "utf8"));
			const result = parseHookList(parsed.hooks);
			hooks = result.hooks;
			errors.push(...result.errors.map((e) => `${configFile}: ${e}`));
		} catch (error) {
			errors.push(`${configFile}: invalid JSON (${error instanceof Error ? error.message : String(error)}); file hooks skipped`);
		}
	}
	return { hooks, errors };
}

/**
 * Register the two tool-lifecycle hook seams and the status/reload commands.
 * @param ctx - host plugin context (provides `tools`, optional `shell`, `commands`).
 * @param config - `{ configFile?, hooks? }`.
 */
function apply(ctx, config = {}) {
	const dshHome = resolveDshHome();
	const configFile = config?.configFile !== undefined && config?.configFile !== null
		? resolve(dshHome, config.configFile)
		: join(dshHome, "hooks.json");
	const file = loadHookFile(configFile);
	const inline = parseHookList(config?.hooks);
	let hooks = [...file.hooks, ...inline.hooks];
	const configErrors = [...file.errors, ...inline.errors.map((e) => `config.hooks: ${e}`)];
	let recentRuns = [];
	const shell = ctx.get("shell");
	if (shell === undefined && hooks.length > 0) {
		configErrors.push("ctx.shell is not mounted; hook commands cannot run (mount a bash/pwsh executor)");
	}
	/** Optional per-hook sandbox-mode override, independent of the deployment default (DSH_HOOK_PERMISSION_MODE). */
	const HOOK_PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access"];
	const sandboxPolicy = ctx.get("sandboxPolicy");
	const rawHookPermissionMode = process.env.DSH_HOOK_PERMISSION_MODE;
	let hookPermissionMode;
	if (rawHookPermissionMode !== undefined && rawHookPermissionMode.trim() !== "") {
		if (!HOOK_PERMISSION_MODES.includes(rawHookPermissionMode)) {
			configErrors.push(`DSH_HOOK_PERMISSION_MODE has invalid value "${rawHookPermissionMode}" (expected ${HOOK_PERMISSION_MODES.join(", ")}); hooks run under the deployment default`);
		} else if (sandboxPolicy === undefined) {
			configErrors.push("DSH_HOOK_PERMISSION_MODE is set but ctx.sandboxPolicy is not mounted; hooks run under the deployment default");
		} else {
			hookPermissionMode = rawHookPermissionMode;
		}
	}

	/** Record a run and keep the ring buffer bounded. */
	const record = (hook, event, toolName, exitCode, error) => {
		recentRuns = pushRecentRun(recentRuns, { hookId: hook.id, event, toolName, exitCode, at: Date.now(), error });
	};

	/** Run one hook command with a JSON payload on stdin; resolves exitCode (or null on infrastructure failure). */
	const runHook = async (hook, event, toolName, args, exec) => {
		const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd();
		const sessionId = exec?.agent?.session?.id ?? null;
		const payload = stringifyPayload(buildPayload({ event, hookId: hook.id, toolName, args, sessionId, cwd }));
		try {
			const request = {
				command: hook.command,
				workdir: cwd,
				timeoutMs: hook.timeoutMs,
				stdin: payload,
				env: { CLAUDE_PROJECT_DIR: cwd, DSH_HOOK_EVENT: event, DSH_HOOK_ID: hook.id, DSH_SESSION_ID: sessionId ?? "" }
			};
			if (hookPermissionMode !== undefined) {
				request.sandboxPolicy = sandboxPolicy.resolve({ mode: hookPermissionMode, session: exec?.agent?.session });
			}
			const result = await shell.run(shell.resolve(request));
			const stderr = result.stderr?.text?.trim() ?? "";
			record(hook, event, toolName, result.exitCode, stderr === "" ? undefined : stderr.slice(0, 300));
			return result.exitCode;
		} catch (error) {
			record(hook, event, toolName, null, error instanceof Error ? error.message.slice(0, 300) : String(error));
			return null;
		}
	};

	/** Pre-tool waterfall: matching hooks run first; a non-zero exit denies the call. */
	ctx.effect(() => ctx.on("tools/pre-execute", async (exec, next) => {
		const toolName = exec.name;
		const args = exec.arguments;
		for (const hook of hooks) {
			if (hook.event !== "pre-tool" || !matchHook(hook, toolName)) continue;
			const exitCode = await runHook(hook, "PreToolUse", toolName, args, exec);
			if (exitCode !== 0) {
				return { kind: "deny", reason: `hook "${hook.id}" blocked ${toolName} (exit ${exitCode})` };
			}
		}
		return next();
	}), "hooks: pre-execute");

	/** Post-tool waterfall: matching hooks run after the result settles; exit codes are logged only. */
	ctx.effect(() => ctx.on("tools/post-execute", async (exec, result, next) => {
		const toolName = exec.name;
		const args = exec.arguments;
		for (const hook of hooks) {
			if (hook.event !== "post-tool" || !matchHook(hook, toolName)) continue;
			await runHook(hook, "PostToolUse", toolName, args, exec);
		}
		return next();
	}), "hooks: post-execute");

	const commands = ctx.get("commands");
	if (commands !== undefined) {
		ctx.effect(() => commands.register({
			name: "hooks",
			description: "List configured hooks and the most recent hook runs",
			handler: async () => ({
				kind: "success",
				text: `# Hooks\n\n${renderHookList(hooks)}\n\n# Recent runs\n\n${renderRecentRuns(recentRuns)}${configErrors.length > 0 ? `\n\n# Config warnings\n\n${configErrors.join("\n")}` : ""}`
			})
		}), "hooks: command");
		ctx.effect(() => commands.register({
			name: "hooks-reload",
			description: "Re-read the hooks config file and reload all hooks without restarting",
			handler: async () => {
				const nextFile = loadHookFile(configFile);
				const nextInline = parseHookList(config?.hooks);
				hooks = [...nextFile.hooks, ...nextInline.hooks];
				configErrors.length = 0;
				configErrors.push(...nextFile.errors, ...nextInline.errors.map((e) => `config.hooks: ${e}`));
				return { kind: "success", text: `reloaded ${hooks.length} hooks from ${configFile}\n\n${renderHookList(hooks)}` };
			}
		}), "hooks: reload command");
	}
}

export { apply, inject, name };
