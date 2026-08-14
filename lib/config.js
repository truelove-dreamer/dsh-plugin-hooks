/**
 * Pure, dependency-free logic for dsh-plugin-hooks.
 *
 * A "hook" is a shell command that runs automatically around model tool calls
 * (Claude-Code-style PreToolUse / PostToolUse). This module owns config
 * parsing, validation, matching, and payload building so it can be unit-tested
 * without a running harness (see test/config.test.mjs). The plugin wrapper
 * (lib/index.js) only wires these functions into the `tools/pre-execute` and
 * `tools/post-execute` waterfalls and runs hook commands through ctx.shell.
 *
 * @module dsh-plugin-hooks/config
 */

/** Supported hook events in v1. */
export const HOOK_EVENTS = ["pre-tool", "post-tool"];

/** How many of the most recent hook runs the status command remembers. */
export const RECENT_RUNS_LIMIT = 20;

/**
 * Validate one raw hook entry.
 * @param entry - a candidate hook object from JSON/config.
 * @returns `{ ok: true, hook }` or `{ ok: false, error }`.
 */
export function normalizeHook(entry) {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, error: "hook entry must be an object" };
	const { id, event, tools, command, timeoutMs, enabled } = entry;
	if (typeof id !== "string" || id.trim().length === 0) return { ok: false, error: "hook entry requires a non-empty string `id`" };
	if (!HOOK_EVENTS.includes(event)) return { ok: false, error: `hook "${id}": event must be one of ${HOOK_EVENTS.join(", ")}` };
	if (typeof command !== "string" || command.trim().length === 0) return { ok: false, error: `hook "${id}": requires a non-empty string command` };
	if (tools !== undefined && tools !== null) {
		if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string" || t.length === 0)) {
			return { ok: false, error: `hook "${id}": tools must be an array of non-empty tool names` };
		}
	}
	if (timeoutMs !== undefined && timeoutMs !== null) {
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { ok: false, error: `hook "${id}": timeoutMs must be a positive number` };
	}
	return {
		ok: true,
		hook: {
			id,
			event,
			command,
			tools: tools === undefined || tools === null ? undefined : [...tools],
			timeoutMs: timeoutMs === undefined || timeoutMs === null ? undefined : Math.trunc(timeoutMs),
			enabled: enabled !== false
		}
	};
}

/**
 * Validate a whole hook list (from JSON file and/or inline config).
 * @param rawHooks - candidate array of hook entries.
 * @returns `{ hooks, errors }` where `errors` lists per-entry problems; valid entries are kept.
 */
export function parseHookList(rawHooks) {
	if (rawHooks === undefined || rawHooks === null) return { hooks: [], errors: [] };
	if (!Array.isArray(rawHooks)) return { hooks: [], errors: ["hooks must be an array"] };
	const hooks = [];
	const errors = [];
	const seen = new Set();
	for (const entry of rawHooks) {
		const result = normalizeHook(entry);
		if (!result.ok) {
			errors.push(result.error);
			continue;
		}
		if (seen.has(result.hook.id)) {
			errors.push(`hook "${result.hook.id}": duplicate id (later entry dropped)`);
			continue;
		}
		seen.add(result.hook.id);
		hooks.push(result.hook);
	}
	return { hooks, errors };
}

/**
 * Whether a hook applies to a tool execution.
 * @param hook - a normalized hook.
 * @param toolName - the tool being executed.
 * @returns true when the hook's `tools` filter is absent or contains the tool.
 */
export function matchHook(hook, toolName) {
	if (hook.enabled === false) return false;
	if (hook.tools === undefined) return true;
	return hook.tools.includes(toolName);
}

/**
 * Build the JSON payload delivered to a hook command on stdin.
 * Plain JSON only — safe to stringify and never references live objects.
 * @param input - `{ event, hookId, toolName, args, sessionId, cwd, result?, durationMs? }`.
 * @returns a plain payload object.
 */
export function buildPayload(input) {
	const payload = {
		event: input.event,
		hookId: input.hookId,
		toolName: input.toolName,
		args: input.args === undefined ? null : input.args,
		sessionId: input.sessionId ?? null,
		cwd: input.cwd ?? null
	};
	if (input.result !== undefined) {
		payload.result = {
			isError: input.result.isError === true,
			exitCode: input.result.exitCode ?? null,
			error: input.result.error ?? null
		};
	}
	if (input.durationMs !== undefined) payload.durationMs = input.durationMs;
	return payload;
}

/**
 * Serialize a payload for stdin.
 * @param payload - plain payload object.
 * @returns a JSON string.
 */
export function stringifyPayload(payload) {
	return JSON.stringify(payload);
}

/**
 * Render the active hook list for the `/hooks` command.
 * @param hooks - normalized hooks.
 * @returns a text block.
 */
export function renderHookList(hooks) {
	if (hooks.length === 0) return "no hooks configured";
	const lines = hooks.map((h) => {
		const filter = h.tools === undefined ? "all tools" : `tools: ${h.tools.join(", ")}`;
		return `- [${h.enabled ? "on" : "off"}] ${h.id}  (${h.event}, ${filter})\n    $ ${h.command}${h.timeoutMs ? `   [timeout ${h.timeoutMs}ms]` : ""}`;
	});
	return lines.join("\n");
}

/**
 * Render the recent-run buffer for the `/hooks` command.
 * @param runs - recent run records `{ hookId, event, toolName, exitCode, at, error? }`.
 * @returns a text block.
 */
export function renderRecentRuns(runs) {
	if (runs.length === 0) return "no hook runs recorded yet";
	return runs.map((r) => {
		const when = new Date(r.at).toISOString();
		const status = r.exitCode === 0 ? "ok" : `exit ${r.exitCode}`;
		return `- ${when}  ${r.hookId}  (${r.event} @ ${r.toolName})  ${status}${r.error ? `: ${r.error}` : ""}`;
	}).join("\n");
}

/**
 * Append a run record to the ring buffer (most recent first).
 * @param runs - the current buffer.
 * @param record - the new record.
 * @returns a new bounded buffer (never grows beyond RECENT_RUNS_LIMIT).
 */
export function pushRecentRun(runs, record) {
	return [record, ...runs].slice(0, RECENT_RUNS_LIMIT);
}
