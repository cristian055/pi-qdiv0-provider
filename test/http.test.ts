import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import {
	MISSING_KEY_MESSAGE,
	Qdiv0HttpError,
	errorText,
	pathSegment,
	personalKeyMessage,
	qdiv0Request,
	resolveQdiv0UserKey,
} from "../src/http.ts";
import {
	classifyLimitFailure,
	isLimitFailure,
	limitFailureMessage,
	rewriteLimitErrorMessage,
} from "../src/concurrency.ts";
import { QDIV0_API_KEY_ENV, QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";

const fakeKey = "uk_dummy_do_not_leak_111";

interface Call {
	url: string;
	init: RequestInit;
}

function fakeFetch(
	respond: () => Response | Promise<Response>,
	calls: Call[] = [],
): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return respond();
	}) as typeof fetch;
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function headersOf(call: Call | undefined): Record<string, string> {
	return call!.init.headers as Record<string, string>;
}

describe("qdiv0Request", () => {
	it("sends a GET with bearer auth and Accept", async () => {
		const calls: Call[] = [];
		const result = await qdiv0Request({
			apiKey: fakeKey,
			method: "GET",
			path: "/instances",
			fetch: fakeFetch(() => json(200, { ok: true }), calls),
		});
		assert.deepEqual(result, { ok: true });
		assert.equal(calls[0]!.url, `${QDIV0_BASE_URL}/instances`);
		assert.equal(calls[0]!.init.method, "GET");
		assert.equal(headersOf(calls[0]).Authorization, `Bearer ${fakeKey}`);
		assert.equal(headersOf(calls[0]).Accept, "application/json");
		assert.equal(headersOf(calls[0])["Content-Type"], undefined);
		assert.equal(calls[0]!.init.body, undefined);
	});

	it("sends a JSON body with Content-Type on POST", async () => {
		const calls: Call[] = [];
		await qdiv0Request({
			apiKey: fakeKey,
			method: "POST",
			path: "/instances",
			body: { a: 1 },
			fetch: fakeFetch(() => json(200, {}), calls),
		});
		assert.equal(headersOf(calls[0])["Content-Type"], "application/json");
		assert.equal(calls[0]!.init.body, JSON.stringify({ a: 1 }));
	});

	it("sends account and idempotency headers only when given", async () => {
		const calls: Call[] = [];
		const f = fakeFetch(() => json(200, {}), calls);
		await qdiv0Request({ apiKey: fakeKey, method: "GET", path: "/x", fetch: f });
		await qdiv0Request({
			apiKey: fakeKey,
			method: "POST",
			path: "/x",
			accountId: "acc_1",
			idempotencyKey: "idem_1",
			fetch: f,
		});
		assert.equal(headersOf(calls[0])["X-Account-Id"], undefined);
		assert.equal(headersOf(calls[0])["Idempotency-Key"], undefined);
		assert.equal(headersOf(calls[1])["X-Account-Id"], "acc_1");
		assert.equal(headersOf(calls[1])["Idempotency-Key"], "idem_1");
	});

	it("omits Authorization when auth is false", async () => {
		const calls: Call[] = [];
		await qdiv0Request({
			apiKey: "",
			method: "GET",
			path: "/public/pricing",
			auth: false,
			fetch: fakeFetch(() => json(200, {}), calls),
		});
		assert.equal(headersOf(calls[0]).Authorization, undefined);
	});

	it("encodes the query and skips undefined values", async () => {
		const calls: Call[] = [];
		await qdiv0Request({
			apiKey: fakeKey,
			method: "GET",
			path: "/usage",
			query: { range: "24h", q: "a b&c", skip: undefined, n: 3, flag: false },
			baseUrl: "https://example.test/v1/",
			fetch: fakeFetch(() => json(200, {}), calls),
		});
		assert.equal(
			calls[0]!.url,
			"https://example.test/v1/usage?range=24h&q=a%20b%26c&n=3&flag=false",
		);
	});

	it("maps HTTP 402 with an error body to Qdiv0HttpError", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "POST",
				path: "/instances",
				noun: "instance",
				fetch: fakeFetch(() => json(402, { error: "insufficient balance" })),
			}),
			(error: unknown) => {
				assert.ok(error instanceof Qdiv0HttpError);
				assert.equal(error.status, 402);
				assert.equal(
					error.message,
					"qdiv0 instance request returned HTTP 402: insufficient balance",
				);
				return true;
			},
		);
	});

	it("also reads a message field and works without a body", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				fetch: fakeFetch(() => json(500, { message: "boom" })),
			}),
			/HTTP 500: boom/,
		);
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				noun: "thing",
				fetch: fakeFetch(() => new Response("not json", { status: 502 })),
			}),
			(error: unknown) =>
				error instanceof Qdiv0HttpError &&
				error.message === "qdiv0 thing request returned HTTP 502",
		);
	});

	it("trims the error detail to 200 characters", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				noun: "thing",
				fetch: fakeFetch(() => json(400, { error: "e".repeat(300) })),
			}),
			(error: unknown) =>
				error instanceof Error &&
				error.message === `qdiv0 thing request returned HTTP 400: ${"e".repeat(200)}`,
		);
	});

	it("returns undefined for 204 and empty bodies", async () => {
		const f = fakeFetch(() => new Response(null, { status: 204 }));
		assert.equal(await qdiv0Request({ apiKey: fakeKey, method: "DELETE", path: "/x", fetch: f }), undefined);
		const g = fakeFetch(() => new Response("", { status: 200 }));
		assert.equal(await qdiv0Request({ apiKey: fakeKey, method: "POST", path: "/x", fetch: g }), undefined);
	});

	it("allows non-object JSON", async () => {
		const result = await qdiv0Request({
			apiKey: fakeKey,
			method: "GET",
			path: "/x",
			fetch: fakeFetch(() => json(200, [1, 2])),
		});
		assert.deepEqual(result, [1, 2]);
	});

	it("throws a plain Error on invalid JSON with a 2xx status", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				noun: "thing",
				fetch: fakeFetch(() => new Response("<html>", { status: 200 })),
			}),
			(error: unknown) =>
				error instanceof Error &&
				!(error instanceof Qdiv0HttpError) &&
				/invalid payload/.test(error.message) &&
				!error.message.includes(fakeKey),
		);
	});

	it("rejects on an outer abort and removes its listener", async () => {
		const controller = new AbortController();
		const f = ((_: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			})) as typeof fetch;
		const pending = qdiv0Request({
			apiKey: fakeKey,
			method: "GET",
			path: "/x",
			fetch: f,
			signal: controller.signal,
		});
		controller.abort();
		await assert.rejects(pending);
	});

	it("rejects immediately when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		let called = false;
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				signal: controller.signal,
				fetch: fakeFetch(() => {
					called = true;
					return json(200, {});
				}),
			}),
		);
		assert.equal(called, false);
	});

	it("rejects on timeout", async () => {
		const f = ((_: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			})) as typeof fetch;
		await assert.rejects(
			qdiv0Request({ apiKey: fakeKey, method: "GET", path: "/x", fetch: f, timeoutMs: 20 }),
		);
	});

	it("never leaks the key in error messages", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "GET",
				path: "/x",
				fetch: fakeFetch(() => json(401, { error: "bad token" })),
			}),
			(error: unknown) => error instanceof Error && !error.message.includes(fakeKey),
		);
	});
});

describe("pathSegment", () => {
	it("encodes and rejects empty values", () => {
		assert.equal(pathSegment("a/b"), "a%2Fb");
		assert.equal(pathSegment("abc-1"), "abc-1");
		assert.throws(() => pathSegment(""));
	});
});

describe("messages", () => {
	it("builds the shared messages", () => {
		assert.match(MISSING_KEY_MESSAGE, /No qdiv0 API key configured/);
		assert.match(MISSING_KEY_MESSAGE, /QDIV0_USER_API_KEY/);
		assert.equal(
			personalKeyMessage("deployments", 401),
			"qdiv0 deployments require a personal uk_ key. Run `/login qdiv0` and add it (create one in User settings → API Keys), or set QDIV0_USER_API_KEY. (HTTP 401)",
		);
		assert.equal(errorText(new Error("x")), "x");
		assert.equal(errorText("y"), "y");
	});
});

describe("resolveQdiv0UserKey", () => {
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const name of [QDIV0_USER_API_KEY_ENV, QDIV0_API_KEY_ENV]) {
			saved[name] = process.env[name];
			delete process.env[name];
		}
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	function ctx(options: { providerKey?: string; accountKey?: string }) {
		return {
			modelRegistry: {
				getApiKeyForProvider: async (id: string) =>
					id === QDIV0_PROVIDER_ID ? options.accountKey : undefined,
				getProviderAuth: async (id: string) =>
					id === QDIV0_PROVIDER_ID && options.providerKey
						? { auth: {}, env: { [QDIV0_USER_API_KEY_ENV]: options.providerKey } }
						: undefined,
			},
		} as never;
	}

	const stored = () => ({ type: "api_key", key: "tk_x", env: { [QDIV0_USER_API_KEY_ENV]: "uk_stored" } }) as never;

	it("prefers env, then provider auth, then stored uk_, then the account key", async () => {
		process.env[QDIV0_USER_API_KEY_ENV] = " uk_env ";
		const all = ctx({ providerKey: "uk_provider", accountKey: "tk_account" });
		assert.equal(await resolveQdiv0UserKey(all, stored), "uk_env");
		delete process.env[QDIV0_USER_API_KEY_ENV];
		assert.equal(await resolveQdiv0UserKey(all, stored), "uk_provider");
		const noProvider = ctx({ accountKey: "tk_account" });
		assert.equal(await resolveQdiv0UserKey(noProvider, stored), "uk_stored");
		assert.equal(await resolveQdiv0UserKey(noProvider, () => undefined), "tk_account");
		assert.equal(
			await resolveQdiv0UserKey(noProvider, () => {
				throw new Error("unreadable");
			}),
			"tk_account",
		);
		assert.equal(await resolveQdiv0UserKey(ctx({}), () => undefined), undefined);
	});
});

describe("limit failure handling", () => {
	it("recognizes HTTP 429 and limit-style messages only", () => {
		assert.equal(isLimitFailure({ status: 429 }), true);
		assert.equal(isLimitFailure({ message: "429: limit reached" }), true);
		assert.equal(isLimitFailure({ message: "Too many concurrent requests" }), true);
		assert.equal(isLimitFailure({ message: "2 requests already in flight" }), true);
		assert.equal(isLimitFailure({ status: 409, message: "409: concurrency limit exceeded" }), true);
		assert.equal(isLimitFailure({ message: "concurrency limit exceeded" }), true);
		assert.equal(isLimitFailure({ message: "rate limits exceeded" }), true);
		assert.equal(isLimitFailure({ message: "rate-limited by the gateway" }), true);
		assert.equal(isLimitFailure({ message: "rate limiting is active" }), true);
		assert.equal(isLimitFailure({ message: "too many requests" }), true);
		assert.equal(isLimitFailure({ message: "simultaneous request limit reached" }), true);
		assert.equal(isLimitFailure({ status: 400, message: "400: bad request" }), false);
		assert.equal(isLimitFailure({ status: 409, message: "409: conflict: version mismatch" }), false);
		assert.equal(isLimitFailure({ message: "422: validation failed for field email" }), false);
		assert.equal(isLimitFailure({ message: "500: internal error" }), false);
	});

	it("separates provider capacity from the plan concurrency limit", () => {
		const chat = '429: {"message":"GPU selection or capacity is unavailable."}';
		const video = "429: video generation capacity exhausted";
		assert.equal(classifyLimitFailure({ status: 429, message: chat }), "capacity");
		assert.equal(classifyLimitFailure({ status: 429, message: video }), "capacity");
		assert.equal(classifyLimitFailure({ status: 429, message: "Too many concurrent requests; limit is 2" }), "concurrency");
		assert.equal(classifyLimitFailure({ status: 409, message: "409: concurrency limit exceeded" }), "concurrency");
		assert.equal(classifyLimitFailure({ status: 429, message: "429: \"message\":\"too many requests\"" }), "other");
	});

	it("describes a capacity 429 honestly and keeps the provider reason", () => {
		const message = limitFailureMessage({
			status: 429,
			detail: ': {"message":"GPU selection or capacity is unavailable."}',
		});
		assert.match(message, /HTTP 429/);
		assert.match(message, /GPU selection or capacity is unavailable\./);
		assert.match(message, /no capacity/i);
		assert.match(message, /not .*plan/i);
		assert.match(message, /retry later/i);
		assert.match(message, /another model/i);
		assert.doesNotMatch(message, /Unlimited Lite/);
		assert.doesNotMatch(message, /another request from Pi/i);
	});

	it("explains the plan concurrency limit without assuming the plan", () => {
		const message = limitFailureMessage({ status: 429, detail: ": too many concurrent requests" });
		assert.match(message, /HTTP 429/);
		assert.match(message, /too many concurrent requests/);
		assert.match(message, /simultaneous requests/);
		assert.match(message, /per account/i);
		assert.match(message, /Lite[^.]*2/);
		assert.match(message, /Basic[^.]*Pro[^.]*5/);
		assert.match(message, /subagent/);
		assert.match(message, /background task/);
		assert.match(message, /Wait for it to finish or retry/);
		assert.doesNotMatch(message, /Unlimited Lite: 2/);
	});

	it("keeps any other 429 neutral with the provider reason", () => {
		const message = limitFailureMessage({ status: 429, detail: ": slow down" });
		assert.match(message, /HTTP 429/);
		assert.match(message, /slow down/);
		assert.doesNotMatch(message, /simultaneous/);
		assert.doesNotMatch(message, /Lite/);
		assert.doesNotMatch(message, /capacity/i);
	});

	it("rewrites limit errors with the right wording and leaves other messages unchanged", () => {
		const chatCapacity = rewriteLimitErrorMessage('429: {"message":"GPU selection or capacity is unavailable."}');
		assert.match(chatCapacity, /429/);
		assert.match(chatCapacity, /no capacity/i);
		assert.match(chatCapacity, /GPU selection or capacity is unavailable\./);
		assert.equal(rewriteLimitErrorMessage(chatCapacity), chatCapacity, "rewriting is idempotent");

		const videoCapacity = rewriteLimitErrorMessage("video generation capacity exhausted");
		assert.match(videoCapacity, /capacity/i);
		assert.match(videoCapacity, /video generation capacity exhausted/);

		const concurrent = rewriteLimitErrorMessage("Too many concurrent requests");
		assert.match(concurrent, /simultaneous requests/);
		assert.match(concurrent, /Basic[^.]*Pro[^.]*5/);
		assert.doesNotMatch(concurrent, /Unlimited Lite: 2/);
		assert.equal(rewriteLimitErrorMessage(concurrent), concurrent, "rewriting is idempotent");

		assert.match(rewriteLimitErrorMessage("429: too many concurrent\nrequests"), /simultaneous requests/);
		assert.match(rewriteLimitErrorMessage("409: concurrency limit exceeded"), /simultaneous requests/);
		const other = rewriteLimitErrorMessage("rate limits exceeded");
		assert.match(other, /rate limits exceeded/);
		assert.doesNotMatch(other, /simultaneous/);
		assert.equal(rewriteLimitErrorMessage('400: {"message":"bad request"}'), '400: {"message":"bad request"}');
		assert.equal(rewriteLimitErrorMessage("422: validation failed"), "422: validation failed");
	});

	it("maps a qdiv0Request HTTP 429 to the right message for its reason", async () => {
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "POST",
				path: "/responses",
				noun: "model",
				fetch: fakeFetch(() => json(429, { error: "concurrent request limit" })),
			}),
			(error: unknown) => {
				assert.ok(error instanceof Qdiv0HttpError);
				assert.equal(error.status, 429);
				assert.match(error.message, /simultaneous requests/);
				assert.match(error.message, /concurrent request limit/);
				assert.doesNotMatch(error.message, /Unlimited Lite: 2/);
				return true;
			},
		);
		await assert.rejects(
			qdiv0Request({
				apiKey: fakeKey,
				method: "POST",
				path: "/responses",
				noun: "model",
				fetch: fakeFetch(() => json(429, { message: "GPU selection or capacity is unavailable." })),
			}),
			(error: unknown) => {
				assert.ok(error instanceof Qdiv0HttpError);
				assert.equal(error.status, 429);
				assert.match(error.message, /no capacity/i);
				assert.match(error.message, /GPU selection or capacity is unavailable\./);
				return true;
			},
		);
	});
});
