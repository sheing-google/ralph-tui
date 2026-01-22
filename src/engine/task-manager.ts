/**
 * ABOUTME: Task management for the ExecutionEngine.
 * Handles fetching tasks from the tracker, checking for completion,
 * and managing skipped tasks and dependencies.
 */
import type { TrackerPlugin, TrackerTask } from '../plugins/trackers/types.js';

/**
 * Manages tasks for the ExecutionEngine.
 */
export class TaskManager {
  private tracker: TrackerPlugin;
  private skippedTasks: Set<string> = new Set();

  constructor(tracker: TrackerPlugin) {
    this.tracker = tracker;
  }

  /**
   * Get the next available task, excluding skipped ones.
   */
  async getNextAvailableTask(): Promise<TrackerTask | null> {
    const tasks = await this.tracker.getTasks({ status: ['open', 'in_progress'] });

    for (const task of tasks) {
      if (this.skippedTasks.has(task.id)) {
        continue;
      }

      const isReady = await this.tracker.isTaskReady(task.id);
      if (isReady) {
        return task;
      }
    }

    return null;
  }

  /**
   * Check if all tasks are complete.
   */
  async isComplete(): Promise<boolean> {
    return this.tracker.isComplete();
  }

  /**
   * Mark a task as skipped.
   */
  skipTask(taskId: string): void {
    this.skippedTasks.add(taskId);
  }

  /**
   * Clear the set of skipped tasks.
   */
  clearSkippedTasks(): void {
    this.skippedTasks.clear();
  }
}
