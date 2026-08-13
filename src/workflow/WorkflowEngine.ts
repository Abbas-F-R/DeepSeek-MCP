import { TaskDefinition, TaskResult, WorkflowPlan, WorkflowSubtask, WorkflowRunOptions, WorkflowRunResult } from '../types/index.js';
import { TaskRouter } from '../router/TaskRouter.js';
import { config } from '../config/index.js';
import { logger } from '../logging/logger.js';

/**
 * WorkflowEngine — Planner → Parallel Workers → Verification → Merge.
 *
 * The whole point is that decomposition happens HERE, inside the MCP server, rather than
 * in the calling client. The caller sends one request string; every stage after that is
 * driven by the LLM through this engine.
 *
 * Stage models default to the CHAT model, not the reasoner. The reasoner routinely
 * exceeds the provider timeout on prompts this size, and a workflow is 4+ sequential
 * round trips — one slow stage stalls the entire run. Callers who want the reasoner can
 * opt in per stage.
 */
export class WorkflowEngine {
  /** Hard ceiling on subtasks. A planner that asks for 50 workers is malfunctioning, and
   *  the cost of honouring it is paid by the caller in latency and tokens. */
  private static readonly MAX_SUBTASKS = 10;

  public static async run(
    router: TaskRouter,
    request: string,
    context: string,
    options: WorkflowRunOptions = {}
  ): Promise<WorkflowRunResult> {
    const startedAt = Date.now();
    const providerId = options.provider || config.orchestrator.defaultProvider;
    const chat = config.deepseek.defaultChatModel;

    const plannerModel = options.plannerModel || chat;
    const workerModel = options.workerModel || chat;
    const verificationModel = options.verificationModel || chat;
    const mergeModel = options.mergeModel || chat;

    logger.info(`[WorkflowEngine] Starting run. provider=${providerId} planner=${plannerModel} worker=${workerModel}`);

    // ---------- Stage 1: Planner ----------
    const plannerResult = await router.executeTask({
      id: `wf-planner-${Date.now()}`,
      name: 'Workflow Planner',
      toolName: 'run_workflow',
      providerId,
      model: plannerModel,
      promptTemplate: 'planner',
      variables: { request, context },
    });

    if (!plannerResult.success || !plannerResult.response) {
      throw new Error(`Planner stage failed: ${plannerResult.error || 'no response'}`);
    }

    const plan = this.parsePlan(plannerResult.response.content, request);
    logger.info(`[WorkflowEngine] Planner produced ${plan.subtasks.length} subtask(s)`);

    // ---------- Stage 2: Parallel Workers ----------
    const workerTasks: TaskDefinition[] = plan.subtasks.map((s, i) => ({
      id: `wf-worker-${i}-${Date.now()}`,
      name: `Worker ${i + 1}: ${s.name}`,
      toolName: 'run_workflow',
      providerId,
      model: workerModel,
      promptTemplate: 'worker',
      variables: {
        request,
        context,
        subtask_name: s.name,
        subtask_objective: s.objective,
        subtask_focus: s.focus,
      },
    }));

    const workerResults = await router.executeParallel(workerTasks);
    const successfulWorkers = workerResults.filter((r) => r.success && r.response);

    if (successfulWorkers.length === 0) {
      throw new Error('Every worker failed; nothing to verify or merge.');
    }

    const workerOutputs = this.renderWorkerOutputs(workerResults);

    // ---------- Stage 3: Verification ----------
    const verificationResult = await router.executeTask({
      id: `wf-verify-${Date.now()}`,
      name: 'Workflow Verification',
      toolName: 'run_workflow',
      providerId,
      model: verificationModel,
      promptTemplate: 'verification',
      variables: {
        request,
        context,
        plan: `${plan.analysis}\n\nStrategy: ${plan.strategy}\n\nSubtasks:\n${plan.subtasks
          .map((s, i) => `${i + 1}. [${s.id}] ${s.name} — ${s.objective}`)
          .join('\n')}`,
        success_criteria: plan.successCriteria.length
          ? plan.successCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
          : '(the planner supplied none — audit against the original request instead)',
        worker_outputs: workerOutputs,
      },
    });

    // A failed audit must not silently become "no audit". Downgrading to an explicit
    // warning keeps the merge stage honest about what was and was not checked.
    const verification =
      verificationResult.success && verificationResult.response
        ? verificationResult.response.content
        : `⚠️ VERIFICATION STAGE FAILED (${verificationResult.error || 'no response'}).\n` +
          `No audit was performed. Treat every worker claim below as UNVERIFIED and say so in the output.`;

    // ---------- Stage 4: Merge ----------
    const mergeResult = await router.executeTask({
      id: `wf-merge-${Date.now()}`,
      name: 'Workflow Merge',
      toolName: 'run_workflow',
      providerId,
      model: mergeModel,
      promptTemplate: 'merge',
      variables: { request, context, worker_outputs: workerOutputs, verification },
    });

    if (!mergeResult.success || !mergeResult.response) {
      throw new Error(`Merge stage failed: ${mergeResult.error || 'no response'}`);
    }

    return {
      plan,
      workerResults,
      verification,
      finalOutput: mergeResult.response.content,
      stats: {
        subtaskCount: plan.subtasks.length,
        successfulWorkers: successfulWorkers.length,
        failedWorkers: workerResults.length - successfulWorkers.length,
        totalExecutionTimeMs: Date.now() - startedAt,
        totalTokensUsed:
          (plannerResult.response.usage?.totalTokens || 0) +
          workerResults.reduce((sum, r) => sum + (r.response?.usage?.totalTokens || 0), 0) +
          (verificationResult.response?.usage?.totalTokens || 0) +
          (mergeResult.response.usage?.totalTokens || 0),
        planParseWarning: plan.parseWarning,
      },
    };
  }

  /**
   * The planner is asked for strict JSON, but an LLM will occasionally wrap it in prose or
   * a fence. Try the fenced block, then the raw body, then the first balanced object in
   * the text. Only if all three fail do we degrade — and degrading means running the whole
   * request as ONE subtask rather than aborting, because a single-worker answer is far
   * more useful to the caller than an exception.
   */
  private static parsePlan(raw: string, request: string): WorkflowPlan {
    const candidates: string[] = [];

    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) candidates.push(fenced[1]);
    candidates.push(raw);

    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.push(raw.slice(firstBrace, lastBrace + 1));
    }

    for (const candidate of candidates) {
      try {
        const obj = JSON.parse(candidate.trim());
        const subtasks = this.normalizeSubtasks(obj?.subtasks);
        if (subtasks.length > 0) {
          return {
            analysis: typeof obj?.analysis === 'string' ? obj.analysis : 'No analysis supplied.',
            strategy: typeof obj?.strategy === 'string' ? obj.strategy : 'No strategy supplied.',
            subtasks,
            successCriteria: Array.isArray(obj?.successCriteria)
              ? obj.successCriteria.filter((c: any) => typeof c === 'string')
              : [],
          };
        }
      } catch {
        // try the next candidate
      }
    }

    logger.error('[WorkflowEngine] Planner output was not parseable JSON; degrading to a single subtask.');
    return {
      analysis: 'The planner did not return parseable JSON.',
      strategy: 'Degraded: the entire request is handled by one worker instead of being decomposed.',
      subtasks: [
        {
          id: 's1',
          name: 'Full request (undecomposed)',
          objective: request,
          focus: 'Answer the entire request directly, since decomposition was unavailable.',
        },
      ],
      successCriteria: [],
      parseWarning:
        'Planner output could not be parsed as JSON. The request ran as a single worker with no decomposition, ' +
        'so the parallel-analysis guarantee did NOT hold for this run.',
    };
  }

  private static normalizeSubtasks(raw: any): WorkflowSubtask[] {
    if (!Array.isArray(raw)) return [];

    return raw
      .filter((s: any) => s && typeof s.objective === 'string' && s.objective.trim().length > 0)
      .slice(0, this.MAX_SUBTASKS)
      .map((s: any, i: number) => ({
        id: typeof s.id === 'string' && s.id.trim() ? s.id : `s${i + 1}`,
        name: typeof s.name === 'string' && s.name.trim() ? s.name : `Subtask ${i + 1}`,
        objective: s.objective,
        focus: typeof s.focus === 'string' && s.focus.trim() ? s.focus : 'Deliver a complete answer to the objective.',
      }));
  }

  /** Failed workers are rendered too, not dropped — the verification stage needs to know a
   *  slice of the analysis is missing rather than silently receiving a shorter list. */
  private static renderWorkerOutputs(results: TaskResult[]): string {
    return results
      .map((r) => {
        const header = `## ${r.taskName}\n`;
        if (r.success && r.response) return `${header}\n${r.response.content}\n`;
        return `${header}\n❌ THIS WORKER FAILED: ${r.error || 'unknown error'}\nIts portion of the analysis is MISSING.\n`;
      })
      .join('\n---\n\n');
  }
}
