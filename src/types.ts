export type ApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";

export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ReviewDecision = "approve" | "deny" | "escalate";

export interface ExtensionApprovalGrant {
  readonly scope: "folder" | "target";
  readonly label: string;
  readonly alwaysLabel: string;
}

export interface ExtensionApprovalPrompt {
  readonly full: string;
  readonly compact: string;
  readonly shellCommand?: string;
  readonly session?: string;
  readonly grants?: readonly ExtensionApprovalGrant[];
}

export type ExtensionApprovalAnswer =
  | "once"
  | "session"
  | "deny"
  | { readonly grant: ExtensionApprovalGrant["scope"]; readonly always: boolean };

export interface ToolApprovalRequestedEvent {
  readonly type: "tool_approval_requested";
  readonly sessionId: string;
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason?: string;
  readonly approvalMode: ApprovalMode;
  readonly prompt: ExtensionApprovalPrompt;
  readonly safetyChecks: boolean;
  readonly signal?: AbortSignal;
  readonly answerable: boolean;
}

export interface ToolApprovalResolvedEvent {
  readonly type: "tool_approval_resolved";
  readonly sessionId: string;
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly approved: boolean;
  readonly reason?: string;
  readonly by: "local" | "extension";
}

export interface ModelDescriptor {
  readonly provider: string;
  readonly id: string;
  readonly api?: string;
  readonly name?: string;
}

export interface ExtensionModelQuery {
  resolve?(spec: string): ModelDescriptor | undefined;
}

export interface ModelRegistryLike {
  getApiKeyAndHeaders?(model: ModelDescriptor): Promise<{ apiKey?: string; headers?: Record<string, string> } | undefined>;
  getApiKey?(model: ModelDescriptor): Promise<string | undefined>;
}

export interface SessionBranchEntry {
  readonly type?: string;
  readonly message?: {
    readonly role?: string;
    readonly provider?: string;
    readonly content?: unknown;
  };
}

export interface SessionHeaderLike {
  readonly id?: string;
  readonly cwd?: string;
  readonly parentSession?: string;
}

export interface SessionManagerLike {
  getSessionId?(): string;
  getSessionFile?(): string | undefined;
  getHeader?(): SessionHeaderLike | null | undefined;
  getBranch?(): readonly SessionBranchEntry[];
}

export interface ExtensionAgentIdentityLike {
  readonly kind?: "main" | "sub";
  readonly id?: string;
  readonly name?: string;
  readonly depth?: number;
  readonly parentId?: string;
}

export interface ExtensionUILike {
  notify?(message: string, level?: "info" | "warning" | "error" | "success"): void;
  setWorkingMessage?(message: string | undefined): void;
}

export interface ExtensionContextLike {
  readonly hasUI?: boolean;
  readonly cwd?: string;
  readonly agent?: ExtensionAgentIdentityLike;
  readonly ui?: ExtensionUILike;
  readonly models?: ExtensionModelQuery;
  readonly modelRegistry?: ModelRegistryLike;
  readonly sessionManager?: SessionManagerLike;
  resolveToolApproval?(approvalId: string, answer: ExtensionApprovalAnswer): boolean;
}

export interface SettingHandle<T = unknown> {
  get(settings: unknown): T;
  override?(settings: unknown, value: T): void;
}

export type LookupSettingFn = <T = unknown>(id: string) => SettingHandle<T> | undefined;

export interface CommandDefinition {
  readonly description: string;
  handler(args: string, ctx: ExtensionContextLike): void | Promise<void>;
}

export interface CustomMessagePayload<T = unknown> {
  readonly customType: string;
  readonly content: string;
  readonly display?: boolean;
  readonly details?: T;
}

export interface ExtensionAPILike {
  readonly pi?: { readonly settings?: unknown };
  readonly logger?: {
    warn?(message: string): void;
    debug?(message: string): void;
  };
  on(event: "session_start", handler: (event: unknown, ctx: ExtensionContextLike) => void | Promise<void>): void;
  on(event: "tool_approval_requested", handler: (event: ToolApprovalRequestedEvent, ctx: ExtensionContextLike) => void | Promise<void>): void;
  on(event: "tool_approval_resolved", handler: (event: ToolApprovalResolvedEvent, ctx: ExtensionContextLike) => void | Promise<void>): void;
  on(event: "session_shutdown", handler: (event: unknown, ctx: ExtensionContextLike) => void | Promise<void>): void;
  registerCommand(name: string, def: CommandDefinition): void;
  sendMessage?<T = unknown>(
    message: CustomMessagePayload<T>,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
  ): void;
}

export interface ReviewerUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
  };
}

export interface ReviewerUserMessage {
  readonly role: "user";
  readonly content: string;
  readonly timestamp: number;
}

export interface ReviewerAssistantMessage {
  readonly role: "assistant";
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly api: string;
  readonly provider: string;
  readonly model: string;
  readonly usage: ReviewerUsage;
  readonly stopReason: "stop";
  readonly timestamp: number;
}

export type ReviewerMessage = ReviewerUserMessage | ReviewerAssistantMessage;

export interface CompleteResponse {
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly content?: unknown;
}

export interface CompleteContext {
  readonly systemPrompt: readonly string[];
  readonly messages: readonly ReviewerMessage[];
}

export interface CompleteOptions {
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly reasoning?: EffortLevel;
  readonly disableReasoning?: boolean;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export type CompleteFn = (
  model: ModelDescriptor,
  context: CompleteContext,
  options: CompleteOptions,
) => Promise<CompleteResponse>;
