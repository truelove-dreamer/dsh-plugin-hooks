import { test } from "node:test";
import assert from "node:assert/strict";
import {
	RECENT_RUNS_LIMIT,
	buildPayload,
	matchHook,
	normalizeHook,
	parseHookList,
	pushRecentRun,
	renderHookList,
	renderRecentRuns,
	stringifyPayload
} from "../lib/config.js";

test("normalizeHook accepts a complete valid entry", () => {
	const { ok, hook } = normalizeHook({ id: "lint", event: "post-tool", tools: ["edit", "write"], command: "npm run lint", timeoutMs: 30000 });
	assert.equal(ok, true);
	assert.deepEqual(hook, { id: "lint", event: "post-tool", command: "npm run lint", tools: ["edit", "write"], timeoutMs: 30000, enabled: true });
});

test("normalizeHook applies defaults and rejects invalid input", () => {
	assert.equal(normalizeHook({ id: "x", event: "pre-tool", command: "echo hi" }).hook.enabled, true);
	assert.equal(normalizeHook({ id: "x", event: "pre-tool", command: "echo hi" }).hook.tools, undefined);
	assert.equal(normalizeHook({ id: "x", event: "pre-tool", command: "echo hi", enabled: false }).hook.enabled, false);
	assert.match(normalizeHook({ event: "pre-tool", command: "echo" }).error, /id/);
	assert.match(normalizeHook({ id: "x", event: "nope", command: "echo" }).error, /event/);
	assert.match(normalizeHook({ id: "x", event: "pre-tool", command: "" }).error, /command/);
	assert.match(normalizeHook({ id: "x", event: "pre-tool", command: "echo", tools: ["ok", 42] }).error, /tools/);
	assert.match(normalizeHook({ id: "x", event: "pre-tool", command: "echo", timeoutMs: -5 }).error, /timeoutMs/);
	assert.match(normalizeHook(null).error, /object/);
});

test("parseHookList drops duplicates and invalid entries, keeps the rest", () => {
	const { hooks, errors } = parseHookList([
		{ id: "a", event: "pre-tool", command: "echo a" },
		{ id: "b", event: "post-tool", command: "echo b" },
		{ id: "a", event: "pre-tool", command: "echo a2" },
		{ id: "c", event: "wat", command: "echo c" },
		"not-an-object"
	]);
	assert.deepEqual(hooks.map((h) => h.id), ["a", "b"]);
	assert.equal(errors.length, 3);
	assert.equal(parseHookList(undefined).hooks.length, 0);
	assert.equal(parseHookList({}).errors.length, 1);
});

test("matchHook applies tools filter and enabled flag", () => {
	const all = normalizeHook({ id: "a", event: "pre-tool", command: "echo" }).hook;
	const scoped = normalizeHook({ id: "b", event: "pre-tool", command: "echo", tools: ["edit", "write"] }).hook;
	const disabled = normalizeHook({ id: "c", event: "pre-tool", command: "echo", enabled: false }).hook;
	assert.equal(matchHook(all, "read"), true);
	assert.equal(matchHook(scoped, "edit"), true);
	assert.equal(matchHook(scoped, "bash"), false);
	assert.equal(matchHook(disabled, "read"), false);
});

test("buildPayload produces plain JSON-safe payloads", () => {
	const payload = buildPayload({ event: "PostToolUse", hookId: "h1", toolName: "edit", args: { path: "a.js" }, sessionId: "s1", cwd: "C:/repo", result: { isError: true, exitCode: 1, error: "boom" }, durationMs: 12 });
	assert.deepEqual(payload, {
		event: "PostToolUse",
		hookId: "h1",
		toolName: "edit",
		args: { path: "a.js" },
		sessionId: "s1",
		cwd: "C:/repo",
		result: { isError: true, exitCode: 1, error: "boom" },
		durationMs: 12
	});
	assert.doesNotThrow(() => JSON.parse(stringifyPayload(payload)));
	const minimal = buildPayload({ event: "PreToolUse", hookId: "h2", toolName: "read", args: null });
	assert.equal(minimal.sessionId, null);
	assert.equal(minimal.result, undefined);
	assert.equal(minimal.durationMs, undefined);
});

test("pushRecentRun keeps the buffer bounded and newest-first", () => {
	let runs = [];
	for (let i = 0; i < RECENT_RUNS_LIMIT + 5; i++) runs = pushRecentRun(runs, { hookId: `h${i}`, event: "pre-tool", toolName: "read", exitCode: 0, at: i });
	assert.equal(runs.length, RECENT_RUNS_LIMIT);
	assert.equal(runs[0].hookId, `h${RECENT_RUNS_LIMIT + 4}`);
});

test("renderers produce readable text", () => {
	const hook = normalizeHook({ id: "lint", event: "post-tool", tools: ["edit"], command: "npm run lint", timeoutMs: 5000 }).hook;
	assert.match(renderHookList([hook]), /lint/);
	assert.match(renderHookList([hook]), /post-tool/);
	assert.match(renderHookList([hook]), /npm run lint/);
	assert.equal(renderHookList([]), "no hooks configured");
	const text = renderRecentRuns([{ hookId: "lint", event: "post-tool", toolName: "edit", exitCode: 0, at: 1700000000000 }]);
	assert.match(text, /lint/);
	assert.match(text, /ok/);
	assert.equal(renderRecentRuns([]), "no hook runs recorded yet");
});
