import { runAgentLoop, type AgentEvent } from "@earendil-works/pi-agent-core";
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type AssistantMessage,
  type Message,
  type Model,
  type SystemMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";

export interface AgentConfig {
  gatewayBaseUrl: string;
  gatewayApiKeyEnv: string;
  modelId: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface RunUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface RunExecutionResult {
  output: string;
  model: string;
  stop_reason: string;
  usage: RunUsage | null;
}

const DEFAULT_SYSTEM_PROMPT =
  "你是一个运行在容器化环境中的 PI Agent 助手。请用简洁、准确、清晰的语言直接回答用户问题。";

export function normalizeGatewayBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    return trimmed;
  }
  return `${trimmed}/v1`;
}

function isLlmMessage(message: unknown): message is Message {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  return role === "system" || role === "user" || role === "assistant" || role === "toolResult";
}

function extractAssistantText(message: AssistantMessage): string {
  const parts = Array.isArray(message.content) ? message.content : [];
  return parts
    .filter((part): part is { type: "text"; text: string } => {
      return Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text");
    })
    .map((part) => part.text)
    .join("")
    .trim();
}

function extractUsage(message: AssistantMessage): RunUsage | null {
  const usage = message.usage;
  if (!usage) return null;
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    input_tokens: inputTokens,
    output_tokens: usage.output,
    total_tokens: usage.totalTokens || inputTokens + usage.output,
  };
}

export async function runPiAgent(
  config: AgentConfig,
  params: {
    input: string;
    systemPrompt?: string;
    onDelta?: (delta: string) => void;
  },
): Promise<RunExecutionResult> {
  const apiKey = process.env[config.gatewayApiKeyEnv];
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${config.gatewayApiKeyEnv}`);
  }

  const providerId = "litellm-gateway";
  const baseUrl = normalizeGatewayBaseUrl(config.gatewayBaseUrl);

  const modelDef: Model<"openai-completions"> = {
    id: config.modelId,
    name: `${config.modelId} (via LiteLLM gateway)`,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning: false,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      supportsStrictMode: true,
    },
    input: ["text"],
    cost: {
      input: 0.3,
      output: 1.2,
      cacheRead: 0.006,
      cacheWrite: 0.3,
    },
    contextWindow: 131072,
    maxTokens: config.maxTokens,
  };

  const provider = createProvider({
    id: providerId,
    name: "LiteLLM OpenAI-Compatible Gateway",
    baseUrl,
    auth: {
      apiKey: envApiKeyAuth("Gateway API key", [config.gatewayApiKeyEnv]),
    },
    models: [modelDef],
    api: openAICompletionsApi(),
  });

  const models = createModels();
  models.setProvider(provider);
  const model = models.getModel(providerId, config.modelId);
  if (!model) {
    throw new Error(`Model not registered in PI provider: ${config.modelId}`);
  }

  const systemMessage: SystemMessage = {
    role: "system",
    content: params.systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT,
    timestamp: Date.now(),
  };
  const userMessage: UserMessage = {
    role: "user",
    content: params.input,
    timestamp: Date.now(),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Agent run timed out after ${config.timeoutMs}ms`));
  }, config.timeoutMs);

  let streamedText = "";

  const onEvent = (event: AgentEvent): void => {
    if (event.type === "message_update") {
      const assistantEvent = (event as { assistantMessageEvent?: { type?: string; delta?: string } })
        .assistantMessageEvent;
      if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string") {
        streamedText += assistantEvent.delta;
        params.onDelta?.(assistantEvent.delta);
      }
    }
  };

  try {
    const messages = await runAgentLoop(
      [systemMessage, userMessage],
      { messages: [], tools: [] },
      {
        model,
        convertToLlm: (items) => items.filter(isLlmMessage),
        reasoning: undefined,
        maxTokens: config.maxTokens,
        finishTurn: async () => ({ action: "end" as const }),
      },
      onEvent,
      controller.signal,
      models.streamSimple.bind(models),
    );

    const lastAssistant = [...messages]
      .reverse()
      .find((msg): msg is AssistantMessage => msg.role === "assistant");

    if (!lastAssistant) {
      throw new Error("PI Agent completed without returning an assistant message");
    }

    if (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") {
      const reason = lastAssistant.errorMessage || lastAssistant.stopReason;
      throw new Error(`Model execution failed (${lastAssistant.stopReason}): ${reason}`);
    }

    const output = extractAssistantText(lastAssistant) || streamedText.trim();
    if (!output) {
      throw new Error(
        `Model returned empty output (stop_reason=${lastAssistant.stopReason}); check AGENT_MAX_TOKENS budget`,
      );
    }

    return {
      output,
      model: lastAssistant.model || config.modelId,
      stop_reason: lastAssistant.stopReason,
      usage: extractUsage(lastAssistant),
    };
  } finally {
    clearTimeout(timer);
  }
}
