import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL } from "../src/catalog.ts";
import { Qdiv0HttpError } from "../src/http.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	qdiv0WaitResult,
	registerWaitCommands,
	registerWaitTools,
	waitForInstance,
} from "../src/wait.ts";

const fakeKey = "uk_dummy_do_not_leak_111";

function clock() {
	let t = 0;
	const sleeps: number[] = [];
	return {
		sleeps,
		now: () => t,
		sleep: async (ms: number) => {
			sleeps.push(ms);
			t += ms;
		},
	};
}

function sequence(states: Array<{ state?: string; failure_reason?: string } | Error>) {
	let i = 0;
	return async () => {
		const next = states[Math.min(i++, states.length - 1)]!;
		if (next instanceof Error) throw next;
		return next;
	};
}

describe("waitForInstance", () => {
	it("reaches running on the third poll and reports progress on changes only", async () => {
		const c = clock();
		const progress: string[] = [];
		const result = await waitForInstance({
			getInstance: sequence([{ state: "pending" }, { state: "pending" }, { state: "running" }]),
			target: "running",
			sleep: c.sleep,
			now: c.now,
			onProgress: (s) => progress.push(s),
		});
		assert.deepEqual(result, { status: "reached", state: "running", reason: undefined });
		assert.deepEqual(progress, ["pending", "running"]);
		assert.deepEqual(c.sleeps, [5000, 5000]);
	});

	it("fails on state failed or a failure reason", async () => {
		const c = clock();
		const a = await waitForInstance({
			getInstance: sequence([{ state: "failed", failure_reason: "no capacity" }]),
			target: "running",
			sleep: c.sleep,
			now: c.now,
		});
		assert.equal(a.status, "failed");
		assert.equal(a.reason, "no capacity");
		const b = await waitForInstance({
			getInstance: sequence([{ state: "pending", failure_reason: "boom" }]),
			target: "running",
			sleep: c.sleep,
			now: c.now,
		});
		assert.equal(b.status, "failed");
		assert.equal(b.reason, "boom");
	});

	it("times out after the virtual timeout", async () => {
		const c = clock();
		const result = await waitForInstance({
			getInstance: sequence([{ state: "pending" }]),
			target: "running",
			timeoutMs: 12_000,
			sleep: c.sleep,
			now: c.now,
		});
		assert.equal(result.status, "timeout");
		assert.equal(result.state, "pending");
		assert.equal(c.now(), 12_000);
	});

	it("stops promptly when aborted during sleep", async () => {
		const controller = new AbortController();
		let polls = 0;
		const result = await waitForInstance({
			getInstance: async () => {
				polls++;
				return { state: "pending" };
			},
			target: "running",
			signal: controller.signal,
			sleep: async () => controller.abort(),
		});
		assert.equal(result.status, "aborted");
		assert.equal(polls, 1);
	});

	it("rethrows a 404 and stops", async () => {
		const c = clock();
		let polls = 0;
		await assert.rejects(
			waitForInstance({
				getInstance: async () => {
					polls++;
					throw new Qdiv0HttpError(404, "nope");
				},
				target: "running",
				sleep: c.sleep,
				now: c.now,
			}),
			/nope/,
		);
		assert.equal(polls, 1);
	});

	it("keeps going on transient errors but stops on 401/403", async () => {
		const c = clock();
		const result = await waitForInstance({
			getInstance: sequence([new Error("network down"), new Qdiv0HttpError(502, "bad"), { state: "stopped" }]),
			target: "stopped",
			sleep: c.sleep,
			now: c.now,
		});
		assert.equal(result.status, "reached");
		for (const status of [401, 403]) {
			await assert.rejects(
				waitForInstance({
					getInstance: async () => {
						throw new Qdiv0HttpError(status, "denied");
					},
					target: "running",
					sleep: c.sleep,
					now: c.now,
				}),
				/denied/,
			);
		}
	});

	it("times out when errors never clear", async () => {
		const c = clock();
		const result = await waitForInstance({
			getInstance: async () => {
				throw new Error("network down");
			},
			target: "running",
			timeoutMs: 10_000,
			sleep: c.sleep,
			now: c.now,
		});
		assert.equal(result.status, "timeout");
	});
});

describe("qdiv0WaitResult", () => {
	const ctx = { modelRegistry: { getApiKeyForProvider: async () => undefined } } as never;
	const saved = process.env[QDIV0_USER_API_KEY_ENV];
	beforeEach(() => {
		process.env[QDIV0_USER_API_KEY_ENV] = fakeKey;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
		else process.env[QDIV0_USER_API_KEY_ENV] = saved;
	});

	function opts(responses: Array<Response | Error>, urls: string[] = []) {
		let i = 0;
		const c = clock();
		return {
			sleep: c.sleep,
			now: c.now,
			readStoredCredential: async () => undefined,
			fetchImpl: (async (url: unknown) => {
				urls.push(String(url));
				const r = responses[Math.min(i++, responses.length - 1)]!;
				if (r instanceof Error) throw r;
				return r.clone();
			}) as typeof fetch,
		};
	}
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	it("returns info when reached", async () => {
		const urls: string[] = [];
		const r = await qdiv0WaitResult(
			"inst-1 --for running --timeout-seconds 30",
			ctx,
			opts([json(200, { state: "pending" }), json(200, { instance: { state: "running" } })], urls),
		);
		assert.equal(r.level, "info");
		assert.match(r.text, /running/);
		assert.equal(urls[0], `${QDIV0_BASE_URL}/instances/inst-1`);
	});

	it("returns warning on timeout, error on failed, error on 404", async () => {
		const t = await qdiv0WaitResult("i1 --timeout-seconds 10", ctx, opts([json(200, { state: "pending" })]));
		assert.equal(t.level, "warning");
		assert.match(t.text, /timed out/i);
		const f = await qdiv0WaitResult("i1", ctx, opts([json(200, { state: "failed", failure_reason: "oom" })]));
		assert.equal(f.level, "error");
		assert.match(f.text, /oom/);
		const n = await qdiv0WaitResult("i1", ctx, opts([json(404, { error: "not found" })]));
		assert.equal(n.level, "error");
		assert.match(n.text, /not found/);
		assert.ok(!n.text.includes(fakeKey));
	});

	it("warns on aborted and validates args", async () => {
		const controller = new AbortController();
		controller.abort();
		const a = await qdiv0WaitResult("i1", ctx, { ...opts([json(200, { state: "pending" })]), signal: controller.signal });
		assert.equal(a.level, "warning");
		assert.equal((await qdiv0WaitResult("", ctx, opts([]))).level, "warning");
		assert.equal((await qdiv0WaitResult("i1 --for bogus", ctx, opts([]))).level, "warning");
	});

	it("clamps the timeout to 10-3600 seconds", async () => {
		const c = clock();
		const o = { ...opts([json(200, { state: "pending" })]), sleep: c.sleep, now: c.now };
		await qdiv0WaitResult("i1 --timeout-seconds 1", ctx, o);
		assert.equal(c.now(), 10_000);
		const c2 = clock();
		await qdiv0WaitResult("i1 --timeout-seconds 99999", ctx, { ...o, sleep: c2.sleep, now: c2.now });
		assert.equal(c2.now(), 3_600_000);
	});

	it("warns when no key is configured", async () => {
		delete process.env[QDIV0_USER_API_KEY_ENV];
		const r = await qdiv0WaitResult("i1", ctx, opts([]));
		assert.equal(r.level, "warning");
	});
});

describe("registration", () => {
	it("registers the command and the tool", async () => {
		const commands: string[] = [];
		registerWaitCommands({ registerCommand: (n: string) => void commands.push(n) } as never, {});
		assert.deepEqual(commands, ["qdiv0:wait"]);
		const tools: Array<{ name: string; parameters: { properties: object } }> = [];
		registerWaitTools({ registerTool: (t: never) => void tools.push(t) }, {});
		assert.equal(tools[0]!.name, "qdiv0_wait");
		assert.deepEqual(Object.keys(tools[0]!.parameters.properties), ["id", "for", "timeoutSeconds"]);
	});
});
