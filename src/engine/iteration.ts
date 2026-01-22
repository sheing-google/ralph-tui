/**
 * ABOUTME: Represents a single iteration of the execution loop.
 * Encapsulates the logic for running a task, handling agent execution,
 * processing results, and managing rate limits and retries.
 */
import type { TrackerPlugin, TrackerTask } from '../plugins/trackers/types.js';
import type { AgentPlugin } from '../plugins/agents/types.js';
import type { RalphConfig, RateLimitHandlingConfig } from '../config/types.js';
import type { IterationResult, IterationStatus, EngineEvent } from './types.js';
import { RateLimitDetector, type RateLimitDetectionResult } from './rate-limit-detector.js';
import { renderPrompt } from '../templates/index.js';
import { getRecentProgressSummary, saveIterationLog, createProgressEntry, appendProgress, buildSubagentTrace } from '../logs/index.js';
import { ClaudeAgentPlugin } from '../plugins/agents/builtin/claude.js';
import type { SubagentTraceParser } from '../plugins/agents/tracing/parser.js';

const PROMISE_COMPLETE_PATTERN = /<promise>\s*COMPLETE\s*<\/promise>/i;

/**
 * Represents a single iteration of the execution loop.
 */
export class Iteration {
  private config: RalphConfig;
  private agent: AgentPlugin;
  private tracker: TrackerPlugin;
  private task: TrackerTask;
  private iterationNumber: number;
  private rateLimitDetector: RateLimitDetector;
  private rateLimitConfig: Required<RateLimitHandlingConfig>;
  private subagentParser: SubagentTraceParser;
  private emit: (event: EngineEvent) => void;
  private agentSwitches: import('../logs/index.js').AgentSwitchEntry[] = [];

  constructor(
    config: RalphConfig,
    agent: AgentPlugin,
    tracker: TrackerPlugin,
    task: TrackerTask,
    iterationNumber: number,
    emit: (event: EngineEvent) => void,
    subagentParser: SubagentTraceParser,
  ) {
    this.config = config;
    this.agent = agent;
    this.tracker = tracker;
    this.task = task;
    this.iterationNumber = iterationNumber;
    this.emit = emit;
    this.subagentParser = subagentParser;

    this.rateLimitDetector = new RateLimitDetector();
    this.rateLimitConfig = {
      ...{
        enabled: true,
        maxRetries: 3,
        baseBackoffMs: 5000,
        recoverPrimaryBetweenIterations: true,
      },
      ...this.config.agent.rateLimitHandling,
    };
  }

  /**
   * Run the iteration.
   */
  async run(): Promise<IterationResult> {
    const startedAt = new Date();

    this.emit({
      type: 'iteration:started',
      timestamp: startedAt.toISOString(),
      iteration: this.iterationNumber,
      task: this.task,
    });

    await this.tracker.updateTaskStatus(this.task.id, 'in_progress');
    this.emit({
      type: 'task:activated',
      timestamp: new Date().toISOString(),
      task: this.task,
      iteration: this.iterationNumber,
    });

    const prompt = await this.buildPrompt();
    const result = await this.executeAgent(prompt);

    await this.processResult(result);

    return result;
  }

  /**
   * Build the prompt for the agent.
   */
  private async buildPrompt(): Promise<string> {
    const recentProgress = await getRecentProgressSummary(this.config.cwd, 5);
    const result = renderPrompt(this.task, this.config, undefined, recentProgress);

    if (result.success && result.prompt) {
      return result.prompt;
    }

    console.error(`Template rendering failed: ${result.error}`);
    const lines: string[] = [];
    lines.push('## Task');
    lines.push(`**ID**: ${this.task.id}`);
    lines.push(`**Title**: ${this.task.title}`);
    if (this.task.description) {
      lines.push('');
      lines.push('## Description');
      lines.push(this.task.description);
    }
    lines.push('');
    lines.push('## Instructions');
    lines.push('Complete the task described above. When finished, signal completion with:');
    lines.push('<promise>COMPLETE</promise>');
    return lines.join('\n');
  }

  /**
   * Execute the agent and handle its output.
   */
  private async executeAgent(prompt: string): Promise<IterationResult> {
    const startedAt = new Date();
    const flags: string[] = [];
    if (this.config.model) {
      flags.push('--model', this.config.model);
    }

    const supportsTracing = this.agent.meta.supportsSubagentTracing;
    const jsonlParser = supportsTracing ? ClaudeAgentPlugin.createStreamingJsonlParser() : null;

    try {
      const handle = this.agent.execute(prompt, [], {
        cwd: this.config.cwd,
        flags,
        subagentTracing: supportsTracing,
        onStdout: (data) => {
          this.emit({
            type: 'agent:output',
            timestamp: new Date().toISOString(),
            stream: 'stdout',
            data,
            iteration: this.iterationNumber,
          });
          if (jsonlParser) {
            const results = jsonlParser.push(data);
            for (const result of results) {
              if (result.success) {
                this.subagentParser.processMessage(result.message);
              }
            }
          }
        },
        onStderr: (data) => {
          this.emit({
            type: 'agent:output',
            timestamp: new Date().toISOString(),
            stream: 'stderr',
            data,
            iteration: this.iterationNumber,
          });
        },
      });

      const agentResult = await handle.promise;

      if (jsonlParser) {
        const remaining = jsonlParser.flush();
        for (const result of remaining) {
          if (result.success) {
            this.subagentParser.processMessage(result.message);
          }
        }
      }

      const rateLimitResult = this.checkForRateLimit(
        agentResult.stdout,
        agentResult.stderr,
        agentResult.exitCode
      );

      if (rateLimitResult.isRateLimit) {
        return {
          iteration: this.iterationNumber,
          status: 'failed',
          task: this.task,
          taskCompleted: false,
          promiseComplete: false,
          durationMs: new Date().getTime() - startedAt.getTime(),
          error: `Rate limit exceeded: ${rateLimitResult.message}`,
          startedAt: startedAt.toISOString(),
          endedAt: new Date().toISOString(),
          rateLimitResult,
        };
      }

      const endedAt = new Date();
      const durationMs = endedAt.getTime() - startedAt.getTime();
      const promiseComplete = PROMISE_COMPLETE_PATTERN.test(agentResult.stdout);
      const taskCompleted = promiseComplete || agentResult.status === 'completed';

      let status: IterationStatus;
      if (agentResult.interrupted) {
        status = 'interrupted';
      } else if (agentResult.status === 'failed') {
        status = 'failed';
      } else {
        status = 'completed';
      }

      return {
        iteration: this.iterationNumber,
        status,
        task: this.task,
        agentResult,
        taskCompleted,
        promiseComplete,
        durationMs,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
      };
    } catch (error) {
      const endedAt = new Date();
      return {
        iteration: this.iterationNumber,
        status: 'failed',
        task: this.task,
        taskCompleted: false,
        promiseComplete: false,
        durationMs: endedAt.getTime() - startedAt.getTime(),
        error: error instanceof Error ? error.message : String(error),
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
      };
    }
  }

  /**
   * Process the result of the iteration.
   */
  private async processResult(result: IterationResult): Promise<void> {
    if (result.taskCompleted) {
      await this.tracker.completeTask(this.task.id, 'Completed by agent');
      this.emit({
        type: 'task:completed',
        timestamp: new Date().toISOString(),
        task: this.task,
        iteration: this.iterationNumber,
      });
    }

    const events = this.subagentParser.getEvents();
    const states = this.subagentParser.getAllSubagents();
    const subagentTrace =
      events.length > 0 ? buildSubagentTrace(events, states) : undefined;

    const completionSummary = this.buildCompletionSummary(result);

    await saveIterationLog(this.config.cwd, result, result.agentResult?.stdout ?? '', result.agentResult?.stderr ?? '', {
        config: this.config,
        subagentTrace,
        agentSwitches: this.agentSwitches.length > 0 ? [...this.agentSwitches] : undefined,
        completionSummary,
    });

    const progressEntry = createProgressEntry(result);
    await appendProgress(this.config.cwd, progressEntry);

    this.emit({
      type: 'iteration:completed',
      timestamp: new Date().toISOString(),
      result,
    });
  }

  /**
   * Check agent output for rate limit conditions.
   */
  private checkForRateLimit(
    stdout: string,
    stderr: string,
    exitCode?: number
  ): RateLimitDetectionResult {
    if (!this.rateLimitConfig.enabled) {
      return { isRateLimit: false };
    }
    return this.rateLimitDetector.detect({
      stderr,
      stdout,
      exitCode,
      agentId: this.config.agent.plugin,
    });
  }

  /**
   * Build a completion summary string for the iteration.
   * Returns a human-readable summary when agent switches occurred.
   *
   * @param result - The iteration result
   * @returns Completion summary string or undefined if no switches occurred
   */
  private buildCompletionSummary(result: IterationResult): string | undefined {
    if (this.agentSwitches.length === 0) {
      return undefined;
    }

    const currentAgent = this.agent.meta.name;
    const statusWord = result.taskCompleted ? 'Completed' : result.status === 'failed' ? 'Failed' : 'Finished';

    const lastSwitch = this.agentSwitches[this.agentSwitches.length - 1];
    if (lastSwitch && lastSwitch.reason === 'fallback') {
      return `${statusWord} on fallback (${currentAgent}) due to rate limit`;
    }

    if (lastSwitch && lastSwitch.reason === 'primary') {
      const fallbackSwitches = this.agentSwitches.filter(s => s.reason === 'fallback');
      if (fallbackSwitches.length > 0) {
        const fallbackAgent = fallbackSwitches[0].to;
        return `${statusWord} on primary after recovering from fallback (${fallbackAgent})`;
      }
      return `${statusWord} on primary (${currentAgent}) after recovery`;
    }

    return `${statusWord} with ${this.agentSwitches.length} agent switch(es)`;
  }
}
