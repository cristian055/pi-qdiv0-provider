import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { confirmAction, type ConfirmContext } from "../src/confirm.ts";

type Call = { title: string; message: string; opts?: { signal?: AbortSignal; timeout?: number } };

function makeCtx(hasUI: boolean | undefined, answer: boolean | Error) {
	const calls: Call[] = [];
	const ctx: ConfirmContext = {
		hasUI,
		ui: {
			async confirm(title, message, opts) {
				calls.push({ title, message, opts });
				if (answer instanceof Error) throw answer;
				return answer;
			},
		},
	};
	return { ctx, calls };
}

const base = {
	title: "Delete deployment",
	summary: "Deployment abc will be deleted",
	consequence: "This cannot be undone",
};

describe("confirmAction", () => {
	for (const hasUI of [false, undefined]) {
		it(`refuses without UI (hasUI=${hasUI}) even when confirmed`, async () => {
			const { ctx, calls } = makeCtx(hasUI, true);
			const r = await confirmAction(ctx, { ...base, source: "tool", confirmed: true });
			assert.equal(r.ok, false);
			if (!r.ok) {
				assert.equal(r.level, "warning");
				assert.match(r.text, /interactive/i);
				assert.match(r.text, /nothing was changed/i);
			}
			assert.equal(calls.length, 0);
		});
	}

	it("refuses a tool call without confirmed=true", async () => {
		const { ctx, calls } = makeCtx(true, true);
		for (const confirmed of [undefined, false]) {
			const r = await confirmAction(ctx, { ...base, source: "tool", confirmed });
			assert.equal(r.ok, false);
		}
		assert.equal(calls.length, 0);
	});

	it("accepts tool + confirmed + UI yes, calling confirm once", async () => {
		const { ctx, calls } = makeCtx(true, true);
		const signal = new AbortController().signal;
		const r = await confirmAction(ctx, { ...base, source: "tool", confirmed: true, signal });
		assert.deepEqual(r, { ok: true });
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.title, base.title);
		assert.ok(calls[0]!.message.includes(base.summary));
		assert.ok(calls[0]!.message.includes(base.consequence));
		assert.equal(calls[0]!.opts?.timeout, 120000);
		assert.equal(calls[0]!.opts?.signal, signal);
	});

	it("refuses as cancelled when the UI answers no", async () => {
		const { ctx } = makeCtx(true, false);
		const r = await confirmAction(ctx, { ...base, source: "tool", confirmed: true });
		assert.equal(r.ok, false);
		if (!r.ok) {
			assert.match(r.text, /cancelled/i);
			assert.match(r.text, /nothing was changed/i);
		}
	});

	it("refuses without throwing when the UI throws", async () => {
		const { ctx } = makeCtx(true, new Error("secret-boom"));
		const r = await confirmAction(ctx, { ...base, source: "command" });
		assert.equal(r.ok, false);
		if (!r.ok) assert.doesNotMatch(r.text, /secret-boom/);
	});

	it("accepts a command with UI yes without needing confirmed", async () => {
		const { ctx, calls } = makeCtx(true, true);
		const r = await confirmAction(ctx, { title: "Stop", summary: "Stop abc", source: "command" });
		assert.deepEqual(r, { ok: true });
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.opts?.timeout, 120000);
	});

	it("refusal texts contain only provided title/summary content", async () => {
		const { ctx } = makeCtx(true, false);
		const r = await confirmAction(ctx, { ...base, source: "tool", confirmed: true });
		if (!r.ok) assert.doesNotMatch(r.text, /tk_|uk_|Bearer/);
	});
});
