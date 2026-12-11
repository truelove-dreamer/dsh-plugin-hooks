import { test } from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

const HOOK = { id: "rules", event: "pre-tool", tools: ["bash"], command: "node guard.js" };

/** Mount the plugin with a fake shell that fails every command with the given stderr. */
const mount = ({ exitCode, stderr }) => {
	const handlers = new Map();
	const shell = {
		resolve: (request) => request,
		run: async () => ({ exitCode, stderr: { text: stderr } })
	};
	apply(
		{
			get: (service) => (service === "shell" ? shell : undefined),
			on: (event, handler) => {
				handlers.set(event, handler);
			},
			effect: (fn) => fn()
		},
		{ configFile: "/nonexistent/hooks.json", hooks: [HOOK] }
	);
	return handlers.get("tools/pre-execute");
};

const EXEC = { name: "bash", arguments: {}, agent: { session: { header: { cwd: "/repo" }, id: "s1" } } };

test("pre-tool denial carries the hook's stderr as the reason", async () => {
	const pre = mount({ exitCode: 1, stderr: "a new Jira ticket needs its sprint\n" });
	const result = await pre(EXEC, () => "next");
	assert.deepEqual(result, { kind: "deny", reason: "a new Jira ticket needs its sprint" });
});

test("pre-tool denial falls back to the exit code when the hook wrote no stderr", async () => {
	const pre = mount({ exitCode: 2, stderr: "" });
	const result = await pre(EXEC, () => "next");
	assert.deepEqual(result, { kind: "deny", reason: 'hook "rules" blocked bash (exit 2)' });
});

test("a hook that exits zero lets the call through", async () => {
	const pre = mount({ exitCode: 0, stderr: "" });
	assert.equal(await pre(EXEC, () => "next"), "next");
});

test("pre-tool denial clips a long stderr so the error message stays short", async () => {
	const pre = mount({ exitCode: 1, stderr: "x".repeat(400) });
	const result = await pre(EXEC, () => "next");
	assert.equal(result.reason.length, 301);
	assert.ok(result.reason.endsWith("…"));
});
