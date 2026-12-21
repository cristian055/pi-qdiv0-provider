export interface Qdiv0ModelEntry {
	id: string;
	object?: string;
	created?: number;
	owned_by?: string;
	context_length?: number;
	capabilities?: string[];
}

export interface Qdiv0CreditEntry {
	model: string;
	name: string;
	region?: string;
	input_per_million: number;
	output_per_million: number;
	cached_input_per_million?: number;
}

export const SNAPSHOT_MODELS: readonly Qdiv0ModelEntry[] = [
	{
		id: "unlimited:qwen/qwen-3.8-27b",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen3.6-35b",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 256000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen4-35b",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen4-35b-pi",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen4-35b-hermes",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen4-35b-opencode",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:qwen/qwen4-35b-cyber",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "unlimited:fusion",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 262144,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:z.ai/glm-5.3-flash",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1000000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:deepseek/deepseek-v4.1-flash",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:deepseek/deepseek-v4-flash-0731",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1000000,
		capabilities: ["completion", "tools"],
	},
	{
		id: "subscription:z.ai/glm-5.3",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 327680,
		capabilities: ["completion", "tools"],
	},
	{
		id: "subscription:z.ai/glm-5.4",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:deepseek/deepseek-v4.1-flash-1017",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:deepseek/deepseek-v4.1-flash-1214",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:moonshotai/kimi-k3",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1000000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:moonshotai/kimi-k3.1-pro",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1113088,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6.1-sol",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6.1-terra",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6-astra",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6-luna",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6.2-sol",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6.2-astra",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:openai/gpt-6.3-astra",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1050000,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:thinkingmachines/inkling-2-small",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
	{
		id: "subscription:amazon/ergo-1.0",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1000000,
		capabilities: ["completion", "tools"],
	},
	{
		id: "subscription:qwen/qwen4-35-max-context",
		object: "model",
		created: 0,
		owned_by: "valendra",
		context_length: 1048576,
		capabilities: ["completion", "tools", "vision"],
	},
];

export const SNAPSHOT_CREDITS: ReadonlyMap<string, Qdiv0CreditEntry> = new Map<string, Qdiv0CreditEntry>([
	[
		"unlimited:qwen/qwen-3.8-27b",
		{ model: "unlimited:qwen/qwen-3.8-27b", name: "Qwen 3.8 27B (alias of Qwen4 35B-A3B)", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:qwen/qwen3.6-35b",
		{ model: "unlimited:qwen/qwen3.6-35b", name: "Qwen 3.6 35B", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:qwen/qwen4-35b",
		{ model: "unlimited:qwen/qwen4-35b", name: "Qwen4 35B-A3B", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:qwen/qwen4-35b-pi",
		{ model: "unlimited:qwen/qwen4-35b-pi", name: "Qwen4 35B-A3B Pi", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:qwen/qwen4-35b-hermes",
		{ model: "unlimited:qwen/qwen4-35b-hermes", name: "Qwen4 35B-A3B Hermes", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:qwen/qwen4-35b-opencode",
		{ model: "unlimited:qwen/qwen4-35b-opencode", name: "Qwen4 35B-A3B OpenCode", input_per_million: 0, output_per_million: 0 },
	],
	[
		"unlimited:fusion",
		{ model: "unlimited:fusion", name: "Fusion (paid specialists cost AI Credits)", input_per_million: 0, output_per_million: 0 },
	],
	[
		"subscription:z.ai/glm-5.3-flash",
		{
			model: "subscription:z.ai/glm-5.3-flash",
			name: "GLM 5.3 Flash",
			cached_input_per_million: 22,
			input_per_million: 110,
			output_per_million: 440,
		},
	],
	[
		"subscription:deepseek/deepseek-v4.1-flash",
		{
			model: "subscription:deepseek/deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			region: "EU",
			cached_input_per_million: 5.52,
			input_per_million: 27.6,
			output_per_million: 110.4,
		},
	],
	[
		"subscription:deepseek/deepseek-v4-flash-0731",
		{
			model: "subscription:deepseek/deepseek-v4-flash-0731",
			name: "DeepSeek V4 Flash 0731",
			region: "US",
			cached_input_per_million: 8.28,
			input_per_million: 41.4,
			output_per_million: 82.8,
		},
	],
	[
		"subscription:z.ai/glm-5.3",
		{
			model: "subscription:z.ai/glm-5.3",
			name: "GLM 5.3",
			region: "US",
			cached_input_per_million: 165.6,
			input_per_million: 901.6,
			output_per_million: 2833.6,
		},
	],
	[
		"subscription:z.ai/glm-5.4",
		{
			model: "subscription:z.ai/glm-5.4",
			name: "GLM 5.4",
			cached_input_per_million: 239.2,
			input_per_million: 1288,
			output_per_million: 4048,
		},
	],
	[
		"subscription:deepseek/deepseek-v4.1-flash-1017",
		{
			model: "subscription:deepseek/deepseek-v4.1-flash-1017",
			name: "DeepSeek V4.1 Flash 1017",
			region: "EU",
			cached_input_per_million: 5.52,
			input_per_million: 27.6,
			output_per_million: 110.4,
		},
	],
	[
		"subscription:deepseek/deepseek-v4.1-flash-1214",
		{
			model: "subscription:deepseek/deepseek-v4.1-flash-1214",
			name: "DeepSeek V4.1 Flash 1214",
			cached_input_per_million: 2.76,
			input_per_million: 55.2,
			output_per_million: 220.8,
		},
	],
	[
		"subscription:moonshotai/kimi-k3",
		{
			model: "subscription:moonshotai/kimi-k3",
			name: "Kimi K3",
			region: "US",
			cached_input_per_million: 179.4,
			input_per_million: 1794,
			output_per_million: 8970,
		},
	],
	[
		"subscription:moonshotai/kimi-k3.1-pro",
		{
			model: "subscription:moonshotai/kimi-k3.1-pro",
			name: "Kimi K3.1 Pro",
			region: "US",
			cached_input_per_million: 128.8,
			input_per_million: 1288,
			output_per_million: 6440,
		},
	],
	[
		"subscription:openai/gpt-6.1-sol",
		{
			model: "subscription:openai/gpt-6.1-sol",
			name: "GPT-6.1 Sol",
			cached_input_per_million: 46,
			input_per_million: 920,
			output_per_million: 4600,
		},
	],
	[
		"subscription:openai/gpt-6.1-terra",
		{
			model: "subscription:openai/gpt-6.1-terra",
			name: "GPT-6.1 Terra",
			cached_input_per_million: 46,
			input_per_million: 920,
			output_per_million: 4600,
		},
	],
	[
		"subscription:openai/gpt-6-astra",
		{
			model: "subscription:openai/gpt-6-astra",
			name: "GPT-6 Astra",
			cached_input_per_million: 460,
			input_per_million: 4600,
			output_per_million: 23000,
		},
	],
	[
		"subscription:openai/gpt-6-luna",
		{
			model: "subscription:openai/gpt-6-luna",
			name: "GPT-6 Luna",
			cached_input_per_million: 4.6,
			input_per_million: 46,
			output_per_million: 230,
		},
	],
	[
		"subscription:openai/gpt-6.2-sol",
		{
			model: "subscription:openai/gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			cached_input_per_million: 46,
			input_per_million: 920,
			output_per_million: 4600,
		},
	],
	[
		"subscription:openai/gpt-6.2-astra",
		{
			model: "subscription:openai/gpt-6.2-astra",
			name: "GPT-6.2 Astra",
			cached_input_per_million: 184,
			input_per_million: 3680,
			output_per_million: 18400,
		},
	],
	[
		"subscription:openai/gpt-6.3-astra",
		{
			model: "subscription:openai/gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			cached_input_per_million: 368,
			input_per_million: 7360,
			output_per_million: 36800,
		},
	],
	[
		"subscription:thinkingmachines/inkling-2-small",
		{
			model: "subscription:thinkingmachines/inkling-2-small",
			name: "Inkling 2 Small",
			cached_input_per_million: 92,
			input_per_million: 276,
			output_per_million: 920,
		},
	],
	[
		"subscription:amazon/ergo-1.0",
		{
			model: "subscription:amazon/ergo-1.0",
			name: "Amazon Ergo 1.0",
			cached_input_per_million: 27.6,
			input_per_million: 920,
			output_per_million: 2760,
		},
	],
	[
		"subscription:qwen/qwen4-35-max-context",
		{
			model: "subscription:qwen/qwen4-35-max-context",
			name: "Qwen4 35B Max Context",
			region: "EU",
			cached_input_per_million: 1.84,
			input_per_million: 38.64,
			output_per_million: 231.84,
		},
	],
]);
