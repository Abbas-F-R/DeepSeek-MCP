import { TaskDefinition, TaskResult } from '../types/index.js';
import { TaskRouter } from '../router/TaskRouter.js';
import { ResultMerger } from '../merger/ResultMerger.js';
import { config } from '../config/index.js';
import { logger } from '../logging/logger.js';
import { truncateText } from '../utils/formatters.js';

export type WorkerType =
  | 'generate'
  | 'review'
  | 'security'
  | 'sql'
  | 'performance'
  | 'architecture'
  | 'documentation'
  | 'tests'
  | 'seed'
  | 'generic';

const VALID_WORKER_TYPES: WorkerType[] = [
  'generate',
  'review',
  'security',
  'sql',
  'performance',
  'architecture',
  'documentation',
  'tests',
  'seed',
  'generic',
];

interface PlanSubtask {
  id: string;
  workerType: WorkerType;
  title: string;
  instructions: string;
  language?: string;
  framework?: string;
  format?: string;
}

interface Plan {
  planSummary: string;
  subtasks: PlanSubtask[];
}

export interface WorkflowOptions {
  projectContext?: string;
  maxWorkers?: number;
  provider?: string;
  model?: string;
}

const DEFAULT_MAX_WORKERS = 10;
const MAX_WORKER_OUTPUT_CHARS_FOR_VERIFY = 6000;

/**
 * Single internal entry point: Plan -> Parallel Workers -> Verify -> Merge.
 * Callers (MCP tools) only ever invoke `run()` once per request; every
 * planning/decomposition/parallelization/verification decision happens here,
 * not in the calling agent.
 */
export class WorkflowEngine {
  constructor(private router: TaskRouter) {}

  public async run(request: string, options: WorkflowOptions = {}): Promise<string> {
    const startTime = Date.now();
    const providerId = options.provider || config.orchestrator.defaultProvider;
    const projectContext = options.projectContext || 'N/A';
    const maxWorkers = options.maxWorkers && options.maxWorkers > 0 ? options.maxWorkers : DEFAULT_MAX_WORKERS;

    logger.info(`[WorkflowEngine] Starting workflow run (request length: ${request.length} chars, max_workers: ${maxWorkers})`);

    // 1. PLAN
    const planTask: TaskDefinition = {
      id: `wf-plan-${Date.now()}`,
      name: 'Workflow Planning',
      toolName: 'run_workflow:plan',
      providerId,
      model: options.model || config.deepseek.defaultReasonerModel,
      promptTemplate: 'planner',
      variables: { request, project_context: projectContext },
    };

    const planResult = await this.router.executeTask(planTask);
    const plan = this.parsePlan(planResult, request);

    const subtasks = plan.subtasks.slice(0, maxWorkers);
    if (plan.subtasks.length > subtasks.length) {
      logger.warn(
        `[WorkflowEngine] Planner produced ${plan.subtasks.length} subtasks; capped to ${subtasks.length} (max_workers=${maxWorkers})`
      );
    }

    // 2. WORKERS (parallel)
    const workerTasks = subtasks.map((subtask) =>
      this.buildWorkerTask(subtask, providerId, projectContext, options.model)
    );
    const workerResults = await this.router.executeParallel(workerTasks);

    // 3. VERIFY
    const workerOutputsText = workerResults
      .map((r) => {
        const body = r.success ? r.response?.content || '' : `FAILED: ${r.error}`;
        return `### ${r.taskName}\n${truncateText(body, MAX_WORKER_OUTPUT_CHARS_FOR_VERIFY)}`;
      })
      .join('\n\n---\n\n');

    const verifyTask: TaskDefinition = {
      id: `wf-verify-${Date.now()}`,
      name: 'Workflow Verification',
      toolName: 'run_workflow:verify',
      providerId,
      model: options.model || config.deepseek.defaultReasonerModel,
      promptTemplate: 'verify',
      variables: {
        original_request: request,
        plan_summary: plan.planSummary,
        worker_outputs: workerOutputsText,
      },
    };

    const verifyResult = await this.router.executeTask(verifyTask);

    // 4. MERGE
    const allResults: TaskResult[] = [
      { ...planResult, taskName: 'Planning' },
      ...workerResults,
      { ...verifyResult, taskName: 'Verification' },
    ];

    const merged = ResultMerger.merge(allResults);
    const totalTimeMs = Date.now() - startTime;

    logger.info(`[WorkflowEngine] Workflow run complete in ${totalTimeMs}ms (${subtasks.length} workers)`);

    return this.renderFinalReport(plan, subtasks, merged.markdownReport, totalTimeMs);
  }

  private buildWorkerTask(
    subtask: PlanSubtask,
    providerId: string,
    projectContext: string,
    modelOverride?: string
  ): TaskDefinition {
    const base = {
      id: `wf-worker-${subtask.id}-${Date.now()}`,
      name: subtask.title || subtask.id,
      toolName: `run_workflow:${subtask.workerType}`,
      providerId,
    };

    switch (subtask.workerType) {
      case 'generate':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultReasonerModel,
          promptTemplate: 'generate',
          variables: {
            generation_mode: 'Workflow Subtask Generation',
            spec: subtask.instructions,
            language: subtask.language || 'auto-detect',
            file_type: 'N/A',
            architecture: 'Follow existing project conventions',
            design_pattern: 'N/A',
            framework: subtask.framework || 'N/A',
            coding_style: 'Idiomatic for the target language',
            naming_convention: 'Idiomatic for the target language',
            project_rules: 'N/A',
            target_folder: 'N/A',
            project_context: projectContext,
          },
        };
      case 'review':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'review',
          variables: {
            content: subtask.instructions,
            language: subtask.language || 'auto-detect',
            scope: subtask.title,
            focus: 'General Code Quality & Correctness',
          },
        };
      case 'security':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultReasonerModel,
          promptTemplate: 'security',
          variables: { content: subtask.instructions },
        };
      case 'sql':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'sql',
          variables: { content: subtask.instructions },
        };
      case 'performance':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultReasonerModel,
          promptTemplate: 'performance',
          variables: { content: subtask.instructions },
        };
      case 'architecture':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultReasonerModel,
          promptTemplate: 'architecture',
          variables: { content: subtask.instructions },
        };
      case 'documentation':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'documentation',
          variables: {
            content: subtask.instructions,
            mode: subtask.title || 'Comprehensive Technical Documentation',
          },
        };
      case 'tests':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'tests',
          variables: {
            content: subtask.instructions,
            framework: subtask.framework || 'Standard Framework (Jest/Vitest/xUnit/PyTest)',
          },
        };
      case 'seed':
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'seed',
          variables: { content: subtask.instructions, format: subtask.format || 'SQL / JSON' },
        };
      case 'generic':
      default:
        return {
          ...base,
          model: modelOverride || config.deepseek.defaultChatModel,
          promptTemplate: 'worker',
          variables: {
            worker_type: subtask.workerType || 'General',
            task_title: subtask.title || subtask.id,
            instructions: subtask.instructions,
            project_context: projectContext,
          },
        };
    }
  }

  private parsePlan(planResult: TaskResult, originalRequest: string): Plan {
    const fallback: Plan = {
      planSummary:
        'Planning step failed or returned no valid plan — executing the full request as a single generic worker task.',
      subtasks: [
        {
          id: 'fallback-task',
          workerType: 'generic',
          title: 'Full Request Execution',
          instructions: originalRequest,
        },
      ],
    };

    if (!planResult.success || !planResult.response) {
      logger.error(`[WorkflowEngine] Planning task failed: ${planResult.error}`);
      return fallback;
    }

    const rawContent = planResult.response.content;
    const fenced = rawContent.match(/```json\s*([\s\S]*?)```/i);
    const candidates = [fenced ? fenced[1] : null, rawContent];

    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const obj = JSON.parse(candidate.trim());
        const rawSubtasks = Array.isArray(obj?.subtasks) ? obj.subtasks : [];
        const normalized: PlanSubtask[] = rawSubtasks
          .filter((s: any) => s && typeof s.instructions === 'string' && s.instructions.trim().length > 0)
          .map((s: any, idx: number) => ({
            id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `subtask-${idx + 1}`,
            workerType: VALID_WORKER_TYPES.includes(s.workerType) ? (s.workerType as WorkerType) : 'generic',
            title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : `Subtask ${idx + 1}`,
            instructions: s.instructions,
            language: typeof s.language === 'string' ? s.language : undefined,
            framework: typeof s.framework === 'string' ? s.framework : undefined,
            format: typeof s.format === 'string' ? s.format : undefined,
          }));

        if (normalized.length > 0) {
          return {
            planSummary: typeof obj?.planSummary === 'string' ? obj.planSummary : 'No summary provided.',
            subtasks: normalized,
          };
        }
      } catch {
        // try next candidate
      }
    }

    logger.error('[WorkflowEngine] Failed to parse planner output as valid JSON plan; using fallback single-task plan.');
    return fallback;
  }

  private renderFinalReport(plan: Plan, subtasks: PlanSubtask[], mergedMarkdown: string, totalTimeMs: number): string {
    let md = `# 🧠 DeepSeek Workflow Orchestration Report\n\n`;
    md += `*Single MCP call — planning, ${subtasks.length} parallel worker(s), verification, and merge all executed internally by DeepSeek. Total time: ${(totalTimeMs / 1000).toFixed(2)}s.*\n\n`;

    md += `## 🧭 Workflow Plan\n\n${plan.planSummary}\n\n`;
    md += `| # | Worker ID | Type | Title |\n|---|---|---|---|\n`;
    subtasks.forEach((s, idx) => {
      md += `| ${idx + 1} | \`${s.id}\` | ${s.workerType} | ${s.title} |\n`;
    });
    md += `\n---\n\n`;

    md += mergedMarkdown;

    return md;
  }
}
