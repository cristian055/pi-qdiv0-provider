import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { QDIV0_BASE_URL, QDIV0_PROVIDER_ID } from "../src/catalog.ts";
import { QDIV0_USER_API_KEY_ENV } from "../src/provider.ts";
import {
	qdiv0ServingCreateResult,
	registerServingCommands,
	registerServingTools,
} from "../src/serving.ts";

const fakeUserKey = "uk_dummy_do_not_leak_111";
const url = `${QDIV0_BASE_URL}/serving-endpoints`;

interface Call {
	url: string;
	init: RequestInit;
}

function mockFetch(status: number, payload: unknown, calls: Call[]): typeof fetch {
	return (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return new Response(JSON.stringify(payload), { status });
	}) as typeof fetch;
}

function fakeCtx(opts: { hasUI?: boolean; accept?: boolean; confirms?: string[][] } = {}) {
	return {
		hasUI: opts.hasUI ?? true,
		modelRegistry: {
			getApiKeyForProvider: async (id: string) => (id === QDIV0_PROVIDER_ID ? undefined : undefined),
			getProviderAuth: async () => undefined,
		},
		ui: {
			confirm: async (title: string, message: string) => {
				opts.confirms?.push([title, message]);
				return opts.accept ?? true;
			},
			notify: () => {},
		},
	} as never;
}

const noStoredCredential = () => undefined;
const created = { id: "ep_9", name: "my-model", state: "pending", enabled: true, endpoint_type: "chat" };

const originalUserKey = process.env[QDIV0_USER_API_KEY_ENV];
beforeEach(() => {
	process.env[QDIV0_USER_API_KEY_ENV] = fakeUserKey;
});
afterEach(() => {
	if (originalUserKey === undefined) delete process.env[QDIV0_USER_API_KEY_ENV];
	else process.env[QDIV0_USER_API_KEY_ENV] = originalUserKey;
});

describe("qdiv0 serving create", () => {
	it("warns with usage and does not fetch when name or instance is missing", async () => {
		for (const args of ["", "my-model", "--instance i_1", "my-model --instance"]) {
			const calls: Call[] = [];
			const result = await qdiv0ServingCreateResult(args, fakeCtx(), {
				fetchImpl: mockFetch(201, created, calls),
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning");
			assert.match(result.text, /Usage: \/qdiv0:serving-create/);
			assert.equal(calls.length, 0);
		}
	});

	it("does not fetch without a UI or when the user declines", async () => {
		for (const ctx of [fakeCtx({ hasUI: false }), fakeCtx({ accept: false })]) {
			const calls: Call[] = [];
			const result = await qdiv0ServingCreateResult("my-model --instance i_1", ctx, {
				fetchImpl: mockFetch(201, created, calls),
				readStoredCredential: noStoredCredential,
			});
			assert.equal(result.level, "warning");
			assert.equal(calls.length, 0);
		}
	});

	it("posts exactly once with the expected body after confirmation", async () => {
		const calls: Call[] = [];
		const confirms: string[][] = [];
		const result = await qdiv0ServingCreateResult(
			'my-model --instance i_1 --display-name "My Model" --type instance',
			fakeCtx({ confirms }),
			{ fetchImpl: mockFetch(201, created, calls), readStoredCredential: noStoredCredential },
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, url);
		assert.equal(calls[0]!.init.method, "POST");
		assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
			name: "my-model",
			display_name: "My Model",
			target: { instance_id: "i_1", type: "instance" },
		});
		assert.equal(confirms.length, 1);
		assert.equal(result.level, "info");
		assert.match(result.text, /ep_9/);
		assert.match(result.text, /my-model/);
		assert.match(result.text, /pending/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("reports a name conflict", async () => {
		const calls: Call[] = [];
		const result = await qdiv0ServingCreateResult("my-model --instance i_1", fakeCtx(), {
			fetchImpl: mockFetch(409, { error: "conflict" }, calls),
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.equal(result.text, "A serving endpoint named my-model already exists");
	});

	it("explains the personal key requirement without leaking the key", async () => {
		const result = await qdiv0ServingCreateResult("my-model --instance i_1", fakeCtx(), {
			fetchImpl: mockFetch(401, { error: "no" }, []),
			readStoredCredential: noStoredCredential,
		});
		assert.equal(result.level, "error");
		assert.match(result.text, /personal uk_ key/);
		assert.ok(!result.text.includes(fakeUserKey));
	});

	it("tool refuses without confirmed=true and posts with it", async () => {
		const tools: Record<string, { execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }> = {};
		const calls: Call[] = [];
		registerServingTools(
			{ registerTool: (t: never) => void (tools[(t as { name: string }).name] = t) },
			{ fetchImpl: mockFetch(201, created, calls), readStoredCredential: noStoredCredential },
		);
		const params = { name: "my-model", instance_id: "i_1" };
		const refused = await tools.qdiv0_serving_create!.execute("c", params, undefined, undefined, fakeCtx());
		assert.equal(calls.length, 0);
		assert.match(refused.content[0]!.text, /confirmed=true/);
		const ok = await tools.qdiv0_serving_create!.execute(
			"c",
			{ ...params, confirmed: true },
			undefined,
			undefined,
			fakeCtx(),
		);
		assert.equal(calls.length, 1);
		assert.match(ok.content[0]!.text, /ep_9/);
	});

	it("registers the command and notifies the result", async () => {
		const commands: Record<string, { handler: (a: string, c: unknown) => Promise<void> }> = {};
		registerServingCommands(
			{ registerCommand: (n: string, o: never) => void (commands[n] = o) },
			{ fetchImpl: mockFetch(201, created, []), readStoredCredential: noStoredCredential },
		);
		const notes: string[] = [];
		const ctx = fakeCtx() as { ui: { notify: unknown } };
		ctx.ui.notify = (m: string) => notes.push(m);
		await commands["qdiv0:serving-create"]!.handler("my-model --instance i_1", ctx);
		assert.match(notes[0]!, /ep_9/);
	});
});
