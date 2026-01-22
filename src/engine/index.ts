/**
 * ABOUTME: Execution engine for Ralph TUI agent loop.
 * Handles the iteration cycle: select task → inject prompt → run agent → check result → update tracker.
 * Supports configurable error handling strategies: retry, skip, abort.
 */

import type {
  ActiveAgentReason,
  ActiveAgentState,
  AgentRecoveryAttemptedEvent,
  AgentSwitchedEvent,
  AllAgentsLimitedEvent,
  EngineEvent,
  EngineEventListener,
  EngineState,
  EngineStatus,
  EngineSubagentState,
  ErrorHandlingConfig,
  ErrorHandlingStrategy,
  IterationRateLimitedEvent,
  IterationResult,
  IterationStatus,
  RateLimitState,
  SubagentTreeNode,
} from './types.js';
import { toEngineSubagentState } from './types.js';
import type { RalphConfig, RateLimitHandlingConfig } from '../config/types.js';
import { DEFAULT_RATE_LIMIT_HANDLING } from '../config/types.js';
import { RateLimitDetector } from './rate-limit-detector.js';
import type { TrackerPlugin, TrackerTask } from '../plugins/trackers/types.js';
import type { AgentPlugin, AgentExecutionHandle } from '../plugins/agents/types.js';
import { getAgentRegistry } from '../plugins/agents/registry.js';
import { getTrackerRegistry } from '../plugins/trackers/registry.js';
import { SubagentTraceParser } from '../plugins/agents/tracing/parser.js';
import type { SubagentEvent } from '../plugins/agents/tracing/types.js';
import { updateSessionIteration, updateSessionStatus, updateSessionMaxIterations } from '../session/index.js';
import type { AgentSwitchEntry } from '../logs/index.js';
import { TaskManager } from './task-manager.js';
import { Iteration } from './iteration.js';

/**
 * Timeout for primary agent recovery test (5 seconds).
 * This is intentionally short to avoid delays when testing if the rate limit has lifted.
 */
const PRIMARY_RECOVERY_TEST_TIMEOUT_MS = 5000;

/**
 * Minimal test prompt for checking rate limit status.
 * Kept simple to minimize token usage and allow fast response.
 */
const PRIMARY_RECOVERY_TEST_PROMPT = 'Reply with just the word "ok".';

/**
 * Execution engine for the agent loop
 */
export class ExecutionEngine {
  private config: RalphConfig;
  private agent: AgentPlugin | null = null;
  private tracker: TrackerPlugin | null = null;
  private listeners: EngineEventListener[] = [];
  private state: EngineState;
  private currentExecution: AgentExecutionHandle | null = null;
  private shouldStop = false;
  /** Track retry attempts per task */
  private retryCountMap: Map<string, number> = new Map();
  /** Task manager for handling task-related logic */
  private taskManager: TaskManager | null = null;
  /** Parser for extracting subagent lifecycle events from agent output */
  private subagentParser: SubagentTraceParser;
  /** Rate limit detector for parsing agent output */
  private rateLimitDetector: RateLimitDetector;
  /** Rate limit handling configuration */
  private rateLimitConfig: Required<RateLimitHandlingConfig>;
  /** Track agents that have been rate-limited for the current task (cleared on task completion) */
  private rateLimitedAgents: Set<string> = new Set();
  /** Primary agent instance - preserved when switching to fallback for recovery attempts */
  private primaryAgentInstance: AgentPlugin | null = null;
  /** Track agent switches during the current iteration for logging */
  private currentIterationAgentSwitches: AgentSwitchEntry[] = [];

  constructor(config: RalphConfig) {
    this.config = config;
    this.state = {
      status: 'idle',
      currentIteration: 0,
      currentTask: null,
      totalTasks: 0,
      tasksCompleted: 0,
      iterations: [],
      startedAt: null,
      currentOutput: '',
      currentStderr: '',
      subagents: new Map(),
      activeAgent: null,
      rateLimitState: null,
    };

    // Initialize subagent parser with event handler
    this.subagentParser = new SubagentTraceParser({
      onEvent: (event) => this.handleSubagentEvent(event),
      trackHierarchy: true,
    });

    // Initialize rate limit detector
    this.rateLimitDetector = new RateLimitDetector();

    // Get rate limit handling config from agent config or use defaults
    const agentRateLimitConfig = this.config.agent.rateLimitHandling;
    this.rateLimitConfig = {
      ...DEFAULT_RATE_LIMIT_HANDLING,
      ...agentRateLimitConfig,
    };
  }

  /**
   * Initialize the engine with plugins
   */
  async initialize(): Promise<void> {
    // Get agent instance
    const agentRegistry = getAgentRegistry();
    this.agent = await agentRegistry.getInstance(this.config.agent);

    // Detect agent availability
    const detectResult = await this.agent.detect();
    if (!detectResult.available) {
      throw new Error(
        `Agent '${this.config.agent.plugin}' not available: ${detectResult.error}`
      );
    }

    // Validate model if specified
    if (this.config.model) {
      const modelError = this.agent.validateModel(this.config.model);
      if (modelError) {
        throw new Error(modelError);
      }
    }

    // Store reference to primary agent for recovery attempts
    this.primaryAgentInstance = this.agent;

    // Initialize active agent state
    const now = new Date().toISOString();
    this.state.activeAgent = {
      plugin: this.config.agent.plugin,
      reason: 'primary',
      since: now,
    };

    // Initialize rate limit state tracking the primary agent
    this.state.rateLimitState = {
      primaryAgent: this.config.agent.plugin,
    };

    // Get tracker instance
    const trackerRegistry = getTrackerRegistry();
    this.tracker = await trackerRegistry.getInstance(this.config.tracker);
    this.taskManager = new TaskManager(this.tracker);

    // Sync tracker
    await this.tracker.sync();

    // Get initial task count
    const tasks = await this.tracker.getTasks({ status: ['open', 'in_progress'] });
    this.state.totalTasks = tasks.length;
  }

  /**
   * Add event listener
   */
  on(listener: EngineEventListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) {
        this.listeners.splice(index, 1);
      }
    };
  }

  /**
   * Emit an event to all listeners
   */
  private emit(event: EngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors
      }
    }
  }

  /**
   * Get current engine state
   */
  getState(): Readonly<EngineState> {
    return { ...this.state };
  }

  /**
   * Get current status
   */
  getStatus(): EngineStatus {
    return this.state.status;
  }

  /**
   * Refresh the task list from the tracker and emit a tasks:refreshed event.
   * Call this when the user wants to manually refresh the task list (e.g., 'r' key).
   */
  async refreshTasks(): Promise<void> {
    if (!this.tracker) {
      return;
    }

    // Fetch all tasks including completed for TUI display
    const tasks = await this.tracker.getTasks({
      status: ['open', 'in_progress', 'completed'],
    });

    // Update total task count (open/in_progress only)
    const activeTasks = tasks.filter(
      (t) => t.status === 'open' || t.status === 'in_progress'
    );
    this.state.totalTasks = activeTasks.length;

    this.emit({
      type: 'tasks:refreshed',
      timestamp: new Date().toISOString(),
      tasks,
    });
  }

  /**
   * Start the execution loop
   */
  async start(): Promise<void> {
    if (this.state.status !== 'idle') {
      throw new Error(`Cannot start engine in ${this.state.status} state`);
    }

    if (!this.agent || !this.tracker) {
      throw new Error('Engine not initialized');
    }

    this.state.status = 'running';
    this.state.startedAt = new Date().toISOString();
    this.shouldStop = false;

    // Fetch all tasks including completed for TUI display
    // Open/in_progress tasks are actionable; completed tasks are for historical view
    const initialTasks = await this.tracker.getTasks({
      status: ['open', 'in_progress', 'completed'],
    });

    this.emit({
      type: 'engine:started',
      timestamp: new Date().toISOString(),
      sessionId: '',
      totalTasks: this.state.totalTasks, // Only counts open/in_progress
      tasks: initialTasks,
    });

    try {
      await this.runLoop();
    } finally {
      this.state.status = 'idle';
    }
  }

  /**
   * Main execution loop
   */
  private async runLoop(): Promise<void> {
    while (!this.shouldStop) {
      await this.handlePause();
      if (this.shouldStop) break;

      if (this.shouldRecoverPrimaryAgent()) {
        await this.attemptPrimaryAgentRecovery();
      }

      const stopReason = await this.checkStopConditions();
      if (stopReason) {
        this.emit({
          type: 'engine:stopped',
          timestamp: new Date().toISOString(),
          reason: stopReason,
          totalIterations: this.state.currentIteration,
          tasksCompleted: this.state.tasksCompleted,
        });
        break;
      }

      const task = await this.taskManager!.getNextAvailableTask();
      if (!task) {
        this.emit({
          type: 'engine:stopped',
          timestamp: new Date().toISOString(),
          reason: 'no_tasks',
          totalIterations: this.state.currentIteration,
          tasksCompleted: this.state.tasksCompleted,
        });
        break;
      }

      const result = await this.runIterationWithRetries(task);
      this.processIterationResult(result);

      if (result.status === 'failed' && this.config.errorHandling.strategy === 'abort') {
        this.emit({
          type: 'engine:stopped',
          timestamp: new Date().toISOString(),
          reason: 'error',
          totalIterations: this.state.currentIteration,
          tasksCompleted: this.state.tasksCompleted,
        });
        break;
      }

      if (this.config.iterationDelay > 0 && !this.shouldStop) {
        await this.delay(this.config.iterationDelay);
      }
    }
  }

  /**
   * Handle pausing and resuming the engine.
   */
  private async handlePause(): Promise<void> {
    if (this.state.status === 'pausing') {
      this.state.status = 'paused';
      this.emit({
        type: 'engine:paused',
        timestamp: new Date().toISOString(),
        currentIteration: this.state.currentIteration,
      });

      while (this.state.status === 'paused' && !this.shouldStop) {
        await this.delay(100);
      }

      if (!this.shouldStop) {
        this.emit({
          type: 'engine:resumed',
          timestamp: new Date().toISOString(),
          fromIteration: this.state.currentIteration,
        });
      }
    }
  }

  /**
   * Check for conditions that should stop the execution loop.
   */
  private async checkStopConditions(): Promise<'max_iterations' | 'completed' | null> {
    if (this.config.maxIterations > 0 && this.state.currentIteration >= this.config.maxIterations) {
      return 'max_iterations';
    }

    if (await this.taskManager!.isComplete()) {
      return 'completed';
    }

    return null;
  }

  /**
   * Process the result of an iteration.
   */
  private processIterationResult(result: IterationResult): void {
    if (result.taskCompleted) {
      this.state.tasksCompleted++;
      this.retryCountMap.delete(result.task.id);
    }

    updateSessionIteration(
      this.config.cwd,
      this.state.currentIteration,
      this.state.tasksCompleted
    );
  }

  /**
   * Run iteration with retries
   */
  private async runIterationWithRetries(task: TrackerTask): Promise<IterationResult> {
    this.state.currentIteration++;
    const iteration = new Iteration(
      this.config,
      this.agent!,
      this.tracker!,
      task,
      this.state.currentIteration,
      this.emit,
      this.subagentParser,
    );
    let result = await iteration.run();

    if (result.status === 'failed') {
      const errorConfig = this.config.errorHandling;
      const errorMessage = result.error ?? 'Unknown error';

      this.emit({
        type: 'iteration:failed',
        timestamp: new Date().toISOString(),
        iteration: this.state.currentIteration,
        error: errorMessage,
        task,
        action: errorConfig.strategy,
      });

      if (result.rateLimitResult) {
        const fallbackResult = await this.tryFallbackAgent(task);
        if (fallbackResult.switched) {
          return this.runIterationWithRetries(task);
        }
        if (fallbackResult.allAgentsLimited) {
          this.emit({
            type: 'agent:all-limited',
            timestamp: new Date().toISOString(),
            task,
            triedAgents: Array.from(this.rateLimitedAgents),
            rateLimitState: this.state.rateLimitState!,
          });
          this.pause();
        }
      }

      switch (errorConfig.strategy) {
        case 'retry': {
          const currentRetries = this.retryCountMap.get(task.id) ?? 0;
          if (currentRetries < errorConfig.maxRetries) {
            this.retryCountMap.set(task.id, currentRetries + 1);
            if (errorConfig.retryDelayMs > 0 && !this.shouldStop) {
              await this.delay(errorConfig.retryDelayMs);
            }
            if (!this.shouldStop) {
              return this.runIterationWithRetries(task);
            }
          } else {
            this.taskManager!.skipTask(task.id);
            this.retryCountMap.delete(task.id);
          }
          break;
        }
        case 'skip':
          this.taskManager!.skipTask(task.id);
          break;
        case 'abort':
          break;
      }
    }

    this.state.iterations.push(result);
    return result;
  }


  /**
   * Stop the execution loop
   */
  async stop(): Promise<void> {
    this.shouldStop = true;
    this.state.status = 'stopping';

    // Interrupt current execution if any
    if (this.currentExecution) {
      this.currentExecution.interrupt();
    }

    // Update session status
    await updateSessionStatus(this.config.cwd, 'interrupted');

    this.emit({
      type: 'engine:stopped',
      timestamp: new Date().toISOString(),
      reason: 'interrupted',
      totalIterations: this.state.currentIteration,
      tasksCompleted: this.state.tasksCompleted,
    });
  }

  /**
   * Request to pause the execution loop after the current iteration completes.
   * If already pausing or paused, this is a no-op.
   */
  pause(): void {
    if (this.state.status !== 'running') {
      return;
    }

    // Set to 'pausing' - the loop will transition to 'paused' after the current iteration
    this.state.status = 'pausing';
    // Note: We don't emit engine:paused here. That happens in runLoop when we actually pause.
  }

  /**
   * Resume the execution loop from a paused state.
   * This can also be used to cancel a pending pause (when status is 'pausing').
   */
  resume(): void {
    if (this.state.status === 'pausing') {
      // Cancel the pending pause - just go back to running
      this.state.status = 'running';
      return;
    }

    if (this.state.status !== 'paused') {
      return;
    }

    // Resume from paused state - the runLoop will detect this and continue
    this.state.status = 'running';
    // Note: engine:resumed event is emitted in runLoop when we actually resume
  }

  /**
   * Check if the engine is pausing or paused
   */
  isPaused(): boolean {
    return this.state.status === 'paused';
  }

  /**
   * Check if the engine is in the process of pausing
   */
  isPausing(): boolean {
    return this.state.status === 'pausing';
  }

  /**
   * Add iterations to maxIterations at runtime.
   * Useful for extending a session without stopping.
   * @param count - Number of iterations to add (must be positive)
   * @returns true if the engine should be restarted (was idle after hitting max_iterations)
   */
  async addIterations(count: number): Promise<boolean> {
    if (count <= 0) {
      return false;
    }

    const previousMax = this.config.maxIterations;
    // Handle unlimited case (0 means unlimited) - true no-op
    if (previousMax === 0) {
      return false;
    }

    const newMax = previousMax + count;

    // Check if we should restart (engine is idle and we're adding to a non-unlimited max)
    const shouldRestart = this.state.status === 'idle' && previousMax > 0;

    // Update config
    this.config.maxIterations = newMax;

    // Persist to session
    await updateSessionMaxIterations(this.config.cwd, newMax);

    // Emit event
    this.emit({
      type: 'engine:iterations-added',
      timestamp: new Date().toISOString(),
      added: count,
      newMax,
      previousMax,
      currentIteration: this.state.currentIteration,
    });

    return shouldRestart;
  }

  /**
   * Remove iterations from maxIterations at runtime.
   * Useful for limiting a session that's running longer than expected.
   * @param count - Number of iterations to remove (must be positive)
   * @returns true if successful, false if removal would go below 1 or current iteration
   */
  async removeIterations(count: number): Promise<boolean> {
    if (count <= 0) {
      return false;
    }

    const previousMax = this.config.maxIterations;
    // Handle unlimited case (0 means unlimited) - cannot reduce unlimited
    if (previousMax === 0) {
      return false;
    }

    // Calculate new max, but don't go below 1 or current iteration
    const minAllowed = Math.max(1, this.state.currentIteration);
    const newMax = Math.max(minAllowed, previousMax - count);

    // Check if we actually made a change
    if (newMax === previousMax) {
      return false;
    }

    // Update config
    this.config.maxIterations = newMax;

    // Persist to session
    await updateSessionMaxIterations(this.config.cwd, newMax);

    // Emit event
    this.emit({
      type: 'engine:iterations-removed',
      timestamp: new Date().toISOString(),
      removed: previousMax - newMax,
      newMax,
      previousMax,
      currentIteration: this.state.currentIteration,
    });

    return true;
  }

  /**
   * Continue execution after adding more iterations.
   * Call this after addIterations() returns true.
   */
  async continueExecution(): Promise<void> {
    if (this.state.status !== 'idle') {
      return; // Only continue from idle state
    }

    if (!this.agent || !this.tracker) {
      throw new Error('Engine not initialized');
    }

    this.state.status = 'running';
    this.shouldStop = false;

    // Emit resumed event
    this.emit({
      type: 'engine:resumed',
      timestamp: new Date().toISOString(),
      fromIteration: this.state.currentIteration,
    });

    try {
      await this.runLoop();
    } finally {
      this.state.status = 'idle';
    }
  }

  /**
   * Get current iteration info.
   * @returns Object with currentIteration and maxIterations
   */
  getIterationInfo(): { currentIteration: number; maxIterations: number } {
    return {
      currentIteration: this.state.currentIteration,
      maxIterations: this.config.maxIterations,
    };
  }

  /**
   * Delay for specified milliseconds
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Reset specific task IDs back to open status.
   * Used during graceful shutdown to release tasks that were set to in_progress
   * by this session but not completed.
   *
   * @param taskIds - Array of task IDs to reset to open
   * @returns Number of tasks successfully reset
   */
  async resetTasksToOpen(taskIds: string[]): Promise<number> {
    if (!this.tracker || taskIds.length === 0) {
      return 0;
    }

    let resetCount = 0;
    for (const taskId of taskIds) {
      try {
        await this.tracker.updateTaskStatus(taskId, 'open');
        resetCount++;
      } catch {
        // Silently continue on individual task reset failures
        // The task may have been deleted or modified externally
      }
    }

    return resetCount;
  }

  /**
   * Get the tracker instance for external operations.
   * Used by the run command for stale task detection and reset.
   */
  getTracker(): TrackerPlugin | null {
    return this.tracker;
  }

  /**
   * Handle a subagent event from the parser and update engine state.
   */
  private handleSubagentEvent(event: SubagentEvent): void {
    const parserState = this.subagentParser.getSubagent(event.id);
    if (!parserState) {
      return;
    }

    // Calculate depth for this subagent
    const depth = this.calculateSubagentDepth(event.id);

    // Convert to engine state format and update map
    const engineState = toEngineSubagentState(parserState, depth);
    this.state.subagents.set(event.id, engineState);
  }

  /**
   * Calculate the nesting depth for a subagent.
   * Top-level subagents have depth 1, their children have depth 2, etc.
   */
  private calculateSubagentDepth(subagentId: string): number {
    let depth = 1;
    let current = this.subagentParser.getSubagent(subagentId);

    while (current?.parentId) {
      depth++;
      current = this.subagentParser.getSubagent(current.parentId);
    }

    return depth;
  }

  /**
   * Get the subagent tree for TUI rendering.
   * Returns an array of root-level subagent tree nodes with their children nested.
   */
  getSubagentTree(): SubagentTreeNode[] {
    const roots: SubagentTreeNode[] = [];
    const nodeMap = new Map<string, SubagentTreeNode>();

    // First pass: create nodes for all subagents
    for (const state of this.state.subagents.values()) {
      nodeMap.set(state.id, {
        state,
        children: [],
      });
    }

    // Second pass: build the tree structure
    for (const state of this.state.subagents.values()) {
      const node = nodeMap.get(state.id)!;

      if (state.parentId && nodeMap.has(state.parentId)) {
        // Add as child of parent
        const parentNode = nodeMap.get(state.parentId)!;
        parentNode.children.push(node);
      } else {
        // This is a root node
        roots.push(node);
      }
    }

    return roots;
  }

  /**
   * Get the current active agent information.
   * Returns the active agent state for TUI display.
   */
  getActiveAgentInfo(): Readonly<ActiveAgentState> | null {
    return this.state.activeAgent ? { ...this.state.activeAgent } : null;
  }

  /**
   * Get the current rate limit state.
   * Returns rate limit tracking state for TUI display.
   */
  getRateLimitState(): Readonly<RateLimitState> | null {
    return this.state.rateLimitState ? { ...this.state.rateLimitState } : null;
  }

  /**
   * Switch to a different agent.
   * Updates state, emits agent:switched event, and persists across iterations.
   *
   * @param newAgentPlugin - Plugin identifier of the agent to switch to
   * @param reason - Why the switch is happening (primary recovery or fallback)
   */
  private switchAgent(newAgentPlugin: string, reason: ActiveAgentReason): void {
    const previousAgent = this.state.activeAgent?.plugin ?? this.config.agent.plugin;
    const now = new Date().toISOString();

    // Update active agent state
    this.state.activeAgent = {
      plugin: newAgentPlugin,
      reason,
      since: now,
    };

    // Update rate limit state based on reason
    if (reason === 'fallback' && this.state.rateLimitState) {
      this.state.rateLimitState = {
        ...this.state.rateLimitState,
        limitedAt: now,
        fallbackAgent: newAgentPlugin,
      };
    } else if (reason === 'primary' && this.state.rateLimitState) {
      // Recovering to primary - clear rate limit tracking
      this.state.rateLimitState = {
        primaryAgent: this.state.rateLimitState.primaryAgent,
        // Clear limitedAt and fallbackAgent on recovery
      };
    }

    // Record the agent switch for iteration logging
    const switchEntry: AgentSwitchEntry = {
      at: now,
      from: previousAgent,
      to: newAgentPlugin,
      reason,
    };
    this.currentIterationAgentSwitches.push(switchEntry);

    // Log the switch to console for visibility
    if (reason === 'fallback') {
      console.log(
        `[agent-switch] Switching to fallback: ${previousAgent} → ${newAgentPlugin} (rate limit)`
      );
    } else {
      // Calculate duration on fallback for recovery logging
      let durationOnFallback = '';
      if (this.state.rateLimitState?.limitedAt) {
        const limitedAt = new Date(this.state.rateLimitState.limitedAt);
        const durationMs = Date.now() - limitedAt.getTime();
        const durationSecs = Math.round(durationMs / 1000);
        if (durationSecs >= 60) {
          const mins = Math.floor(durationSecs / 60);
          const secs = durationSecs % 60;
          durationOnFallback = ` (${mins}m ${secs}s on fallback)`;
        } else {
          durationOnFallback = ` (${durationSecs}s on fallback)`;
        }
      }
      console.log(
        `[agent-switch] Recovering to primary: ${previousAgent} → ${newAgentPlugin}${durationOnFallback}`
      );
    }

    // Emit agent switched event
    const event: AgentSwitchedEvent = {
      type: 'agent:switched',
      timestamp: now,
      previousAgent,
      newAgent: newAgentPlugin,
      reason,
      rateLimitState: this.state.rateLimitState ?? undefined,
    };
    this.emit(event);
  }

  /**
   * Check if primary agent should be recovered between iterations.
   * Called when recoverPrimaryBetweenIterations is enabled.
   */
  private shouldRecoverPrimaryAgent(): boolean {
    // Only attempt recovery if currently using a fallback
    if (this.state.activeAgent?.reason !== 'fallback') {
      return false;
    }

    // Check if recovery is enabled
    return this.rateLimitConfig.recoverPrimaryBetweenIterations;
  }

  /**
   * Attempt to recover the primary agent by testing if rate limit has lifted.
   * Executes a minimal test prompt with short timeout to verify primary agent availability.
   * If the test succeeds (no rate limit detected), switches back to primary agent.
   *
   * Called between iterations when recoverPrimaryBetweenIterations is enabled.
   * Returns true if recovery was successful.
   */
  private async attemptPrimaryAgentRecovery(): Promise<boolean> {
    const primaryAgent = this.state.rateLimitState?.primaryAgent ?? this.config.agent.plugin;
    const fallbackAgent = this.state.activeAgent?.plugin ?? '';

    // Must have preserved primary agent instance
    if (!this.primaryAgentInstance) {
      console.log('[recovery] No primary agent instance available');
      return false;
    }

    console.log(`[recovery] Testing if primary agent '${primaryAgent}' rate limit has lifted...`);
    const startTime = Date.now();

    try {
      // Execute minimal test prompt with short timeout
      const handle = this.primaryAgentInstance.execute(
        PRIMARY_RECOVERY_TEST_PROMPT,
        [],
        {
          cwd: this.config.cwd,
          timeout: PRIMARY_RECOVERY_TEST_TIMEOUT_MS,
        }
      );

      const result = await handle.promise;
      const testDurationMs = Date.now() - startTime;

      // Check for rate limit in the test output
      const rateLimitResult = this.rateLimitDetector.detect({
        stderr: result.stderr,
        stdout: result.stdout,
        exitCode: result.exitCode,
        agentId: primaryAgent,
      });

      // Emit recovery attempted event
      const event: AgentRecoveryAttemptedEvent = {
        type: 'agent:recovery-attempted',
        timestamp: new Date().toISOString(),
        primaryAgent,
        fallbackAgent,
        success: !rateLimitResult.isRateLimit && result.status === 'completed',
        testDurationMs,
        rateLimitMessage: rateLimitResult.message,
      };
      this.emit(event);

      if (rateLimitResult.isRateLimit) {
        // Primary still rate limited
        console.log(
          `[recovery] Primary agent '${primaryAgent}' still rate limited: ${rateLimitResult.message ?? 'rate limit detected'}`
        );
        return false;
      }

      if (result.status !== 'completed') {
        // Test failed for other reason (timeout, error, etc.)
        console.log(
          `[recovery] Primary agent test failed with status: ${result.status}`
        );
        return false;
      }

      // Recovery successful - switch back to primary
      console.log(
        `[recovery] Primary agent '${primaryAgent}' recovered! Switching back from '${fallbackAgent}'`
      );
      this.agent = this.primaryAgentInstance;
      this.switchAgent(primaryAgent, 'primary');

      // Clear rate-limited agents tracking since we're back on primary
      this.rateLimitedAgents.clear();

      return true;
    } catch (error) {
      const testDurationMs = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);

      // Emit recovery attempted event with failure
      const event: AgentRecoveryAttemptedEvent = {
        type: 'agent:recovery-attempted',
        timestamp: new Date().toISOString(),
        primaryAgent,
        fallbackAgent,
        success: false,
        testDurationMs,
        rateLimitMessage: errorMessage,
      };
      this.emit(event);

      console.log(`[recovery] Primary agent test error: ${errorMessage}`);
      return false;
    }
  }

  /**
   * Legacy method for backward compatibility.
   * Use attemptPrimaryAgentRecovery() instead for full recovery with testing.
   * @deprecated Use attemptPrimaryAgentRecovery() instead
   */
  recoverPrimaryAgent(): boolean {
    if (!this.shouldRecoverPrimaryAgent()) {
      return false;
    }

    // Switch back to primary agent without testing (legacy behavior)
    const primaryAgent = this.state.rateLimitState?.primaryAgent ?? this.config.agent.plugin;
    if (this.primaryAgentInstance) {
      this.agent = this.primaryAgentInstance;
    }
    this.switchAgent(primaryAgent, 'primary');
    return true;
  }

  /**
   * Switch to a fallback agent due to rate limiting.
   * Called when primary agent hits rate limit and max retries exceeded.
   *
   * @param fallbackAgentPlugin - Plugin identifier of the fallback agent
   */
  switchToFallbackAgent(fallbackAgentPlugin: string): void {
    this.switchAgent(fallbackAgentPlugin, 'fallback');
  }

  /**
   * Get the next available fallback agent that hasn't been rate-limited.
   * Returns undefined if no fallback agents are configured or all are rate-limited.
   */
  private getNextFallbackAgent(): string | undefined {
    const fallbackAgents = this.config.agent.fallbackAgents;
    if (!fallbackAgents || fallbackAgents.length === 0) {
      return undefined;
    }

    // Find the first fallback that hasn't been rate-limited
    for (const fallbackPlugin of fallbackAgents) {
      if (!this.rateLimitedAgents.has(fallbackPlugin)) {
        return fallbackPlugin;
      }
    }

    return undefined;
  }

  /**
   * Try to switch to a fallback agent after rate limit exhaustion.
   * Initializes the fallback agent with the same config/options as primary.
   *
   * @param task - Current task being processed
   * @returns Object indicating whether switch occurred and if all agents are limited
   */
  private async tryFallbackAgent(
    task: TrackerTask,
  ): Promise<{ switched: boolean; allAgentsLimited: boolean }> {
    const nextFallback = this.getNextFallbackAgent();

    if (!nextFallback) {
      // No more fallback agents available
      return { switched: false, allAgentsLimited: true };
    }

    try {
      // Create agent config for fallback - inherit options from primary
      const fallbackConfig = {
        name: nextFallback,
        plugin: nextFallback,
        options: { ...this.config.agent.options },
        command: this.config.agent.command,
        defaultFlags: this.config.agent.defaultFlags,
        timeout: this.config.agent.timeout,
      };

      // Get fallback agent instance from registry
      const agentRegistry = getAgentRegistry();
      const fallbackInstance = await agentRegistry.getInstance(fallbackConfig);

      // Verify fallback agent is available
      const detectResult = await fallbackInstance.detect();
      if (!detectResult.available) {
        // Fallback not available - mark as limited and try next
        console.log(
          `[fallback] Agent '${nextFallback}' not available: ${detectResult.error}`
        );
        this.rateLimitedAgents.add(nextFallback);
        return this.tryFallbackAgent(task);
      }

      // Switch to fallback agent
      this.agent = fallbackInstance;
      this.switchToFallbackAgent(nextFallback);

      console.log(
        `[fallback] Switched from '${this.config.agent.plugin}' to '${nextFallback}'`
      );

      return { switched: true, allAgentsLimited: false };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(
        `[fallback] Failed to initialize fallback agent '${nextFallback}': ${errorMessage}`
      );

      // Mark this fallback as unavailable and try the next one
      this.rateLimitedAgents.add(nextFallback);
      return this.tryFallbackAgent(task);
    }
  }

  /**
   * Dispose of engine resources
   */
  async dispose(): Promise<void> {
    await this.stop();
    this.listeners = [];
  }
}

// Re-export types
export type {
  ActiveAgentReason,
  ActiveAgentState,
  AgentRecoveryAttemptedEvent,
  AgentSwitchedEvent,
  AllAgentsLimitedEvent,
  EngineEvent,
  EngineEventListener,
  EngineState,
  EngineStatus,
  EngineSubagentState,
  ErrorHandlingConfig,
  ErrorHandlingStrategy,
  IterationRateLimitedEvent,
  IterationResult,
  IterationStatus,
  RateLimitState,
  SubagentTreeNode,
};

// Re-export rate limit detector
export {
  RateLimitDetector,
  type RateLimitDetectionResult,
  type RateLimitDetectionInput,
} from './rate-limit-detector.js';
