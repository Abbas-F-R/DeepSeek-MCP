/**
 * Shared Type Definitions for AI Orchestrator MCP Server
 */

export type ProviderId = 'deepseek' | 'gemini' | 'openai' | 'qwen' | 'local' | string;

export interface ChatOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  timeoutMs?: number;
  systemPrompt?: string;
  stream?: boolean;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ProviderResponse {
  content: string;
  reasoningContent?: string;
  usage?: TokenUsage;
  modelUsed: string;
  executionTimeMs: number;
}

export interface HealthCheckResult {
  status: 'ok' | 'degraded' | 'down';
  providerId: string;
  message?: string;
}

export interface AIProvider {
  readonly id: ProviderId;
  readonly name: string;

  health(): Promise<HealthCheckResult>;
  models(): Promise<string[]>;
  chat(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    options?: ChatOptions
  ): Promise<ProviderResponse>;
  stream?(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    onChunk: (chunk: string, reasoningChunk?: string) => void,
    options?: ChatOptions
  ): Promise<ProviderResponse>;
}

export interface TaskDefinition {
  id: string;
  name: string;
  toolName: string;
  providerId?: ProviderId;
  model?: string;
  promptTemplate: string;
  variables: Record<string, string>;
  options?: ChatOptions;
}

export interface TaskResult {
  taskId: string;
  taskName: string;
  toolName: string;
  providerId: string;
  modelUsed: string;
  success: boolean;
  response?: ProviderResponse;
  error?: string;
  executionTimeMs: number;
}

export type SeverityLevel = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';

export interface Finding {
  id: string;
  category: string;
  severity: SeverityLevel;
  title: string;
  description: string;
  location?: string;
  suggestion?: string;
  sourceTool: string;
}

export interface GeneratedFile {
  path: string;
  action: 'create' | 'modify';
  language?: string;
  content: string;
}

export interface GenerationResult {
  summary: string;
  architecture?: string;
  files: GeneratedFile[];
  followUps?: string[];
  parseWarning?: string;
}

/* ---------------------------------------------------------------------------
   WorkflowEngine — Planner → Parallel Workers → Verification → Merge
--------------------------------------------------------------------------- */

export interface WorkflowSubtask {
  id: string;
  name: string;
  /** Self-contained: the worker sees only this, never the other subtasks. */
  objective: string;
  focus: string;
}

export interface WorkflowPlan {
  analysis: string;
  strategy: string;
  subtasks: WorkflowSubtask[];
  /** What the Verification stage audits the workers against. */
  successCriteria: string[];
  /** Set only when the planner's JSON could not be parsed and the run degraded to a
   *  single undecomposed worker — surfaced to the caller so the degradation is visible. */
  parseWarning?: string;
}

export interface WorkflowRunOptions {
  provider?: ProviderId;
  plannerModel?: string;
  workerModel?: string;
  verificationModel?: string;
  mergeModel?: string;
}

export interface WorkflowRunResult {
  plan: WorkflowPlan;
  workerResults: TaskResult[];
  verification: string;
  finalOutput: string;
  stats: {
    subtaskCount: number;
    successfulWorkers: number;
    failedWorkers: number;
    totalExecutionTimeMs: number;
    totalTokensUsed: number;
    planParseWarning?: string;
  };
}

export interface MergedReport {
  summary: {
    totalTasks: number;
    successfulTasks: number;
    failedTasks: number;
    totalExecutionTimeMs: number;
    totalTokensUsed: number;
    findingsCountBySeverity: Record<SeverityLevel, number>;
  };
  findings: Finding[];
  rawTaskOutputs: Array<{
    taskName: string;
    toolName: string;
    content: string;
    reasoningContent?: string;
    executionTimeMs: number;
  }>;
  markdownReport: string;
}
