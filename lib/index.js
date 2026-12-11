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
/** Hard dependency: the tool registry (waterfalls + commands seam). */
const inject = ["tools"];
/** Hook output can be long; the run log and the denial reason keep only the head of it. */
const ERROR_TEXT_LIMIT = 300;
const clipErrorText = (text) => (text.length <= ERROR_TEXT_LIMIT ? text : `${text.slice(0, ERROR_TEXT_LIMIT)}…`);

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

	/** Record a run and keep the ring buffer bounded. */
	const record = (hook, event, toolName, exitCode, error) => {
		recentRuns = pushRecentRun(recentRuns, { hookId: hook.id, event, toolName, exitCode, at: Date.now(), error });
	};

	/**
	 * Run one hook command with a JSON payload on stdin.
	 * @returns {{ exitCode: number | null, stderr: string }} the exit code (null when the command could not start) and the clipped stderr text
	 */
	const runHook = async (hook, event, toolName, args, exec) => {
		const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd();
		const sessionId = exec?.agent?.session?.id ?? null;
		const payload = stringifyPayload(buildPayload({ event, hookId: hook.id, toolName, args, sessionId, cwd }));
		try {
			const result = await shell.run(shell.resolve({
				command: hook.command,
				workdir: cwd,
				timeoutMs: hook.timeoutMs,
				stdin: payload,
				env: { CLAUDE_PROJECT_DIR: cwd, DSH_HOOK_EVENT: event, DSH_HOOK_ID: hook.id, DSH_SESSION_ID: sessionId ?? "" }
			}));
			const stderr = clipErrorText(result.stderr?.text?.trim() ?? "");
			record(hook, event, toolName, result.exitCode, stderr === "" ? undefined : stderr);
			return { exitCode: result.exitCode, stderr };
		} catch (error) {
			record(hook, event, toolName, null, clipErrorText(error instanceof Error ? error.message : String(error)));
			return { exitCode: null, stderr: "" };
		}
	};

	/** Pre-tool waterfall: matching hooks run first; a non-zero exit denies the call. */
	ctx.effect(() => ctx.on("tools/pre-execute", async (exec, next) => {
		const toolName = exec.name;
		const args = exec.arguments;
		for (const hook of hooks) {
			if (hook.event !== "pre-tool" || !matchHook(hook, toolName)) continue;
			const { exitCode, stderr } = await runHook(hook, "PreToolUse", toolName, args, exec);
			if (exitCode !== 0) {
				// The hook's stderr says what to change; fall back to the exit code when it wrote nothing.
				const reason = stderr === "" ? `hook "${hook.id}" blocked ${toolName} (exit ${exitCode})` : stderr;
				return { kind: "deny", reason };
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
