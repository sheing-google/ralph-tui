/**
 * ABOUTME: Project command for Ralph TUI.
 * Handles listing and switching between projects.
 */

import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { readdir, stat, writeFile, readFile, mkdir } from 'node:fs/promises';

const COMMON_DEV_DIRS = ['Projects', 'dev', 'work', 'workspace'];

/**
 * Recursively find all .ralph-tui/config.toml files in a directory.
 * @param dir The directory to search
 * @returns A list of paths to the project directories
 */
async function findProjects(dir: string): Promise<string[]> {
  const projects: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.ralph-tui') {
          try {
            await stat(join(fullPath, 'config.toml'));
            projects.push(dirname(fullPath));
          } catch {
            // Not a project directory
          }
        } else if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
          projects.push(...(await findProjects(fullPath)));
        }
      }
    }
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code !== 'ENOENT') {
      // Ignore directory not found errors, but log others
      console.error(`Error searching directory ${dir}:`, err);
    }
  }

  return projects;
}

const CACHE_FILE = 'project-cache.json';

/**
 * Get the path to the project cache file.
 * @returns The path to the cache file
 */
function getCachePath(): string {
  // This uses the global config dir, not the project-specific one.
  const configDir = join(homedir(), '.config', 'ralph-tui');
  return join(configDir, CACHE_FILE);
}

/**
 * Execute the project list command.
 */
async function executeListCommand(): Promise<void> {
  const home = homedir();
  const searchPaths = COMMON_DEV_DIRS.map(dir => join(home, dir));
  const allProjects = new Set<string>();

  for (const path of searchPaths) {
    const projects = await findProjects(path);
    projects.forEach(p => allProjects.add(p));
  }

  const projects = Array.from(allProjects);

  // Cache the projects
  try {
    const cachePath = getCachePath();
    await mkdir(dirname(cachePath), { recursive: true });
    const cacheData = JSON.stringify(projects, null, 2);
    await writeFile(cachePath, cacheData, 'utf-8');
  } catch (err) {
    console.error('Warning: Failed to write project cache:', err);
  }

  if (projects.length === 0) {
    console.log('No projects found in common development directories.');
    console.log('Searched in:');
    searchPaths.forEach(p => console.log(`- ${p}`));
    return;
  }

  console.log('Available projects:');
  for (const project of projects) {
    const projectName = basename(project);
    console.log(`- ${projectName} (${project})`);
  }
}

/**
 * Execute the project switch command.
 * @param args The arguments for the switch command
 */
async function executeSwitchCommand(args: string[]): Promise<void> {
  const projectName = args[0];

  if (!projectName) {
    console.error('Project name is required.');
    return;
  }

  try {
    const cachePath = getCachePath();
    const cacheData = await readFile(cachePath, 'utf-8');
    const projects = JSON.parse(cacheData) as string[];
    const matchingProjects = projects.filter(p => basename(p) === projectName);

    if (matchingProjects.length === 1) {
      console.log(matchingProjects[0]);
    } else if (matchingProjects.length > 1) {
      console.error(`Ambiguous project name '${projectName}'. Multiple projects found:`);
      matchingProjects.forEach(p => console.error(`- ${p}`));
    } else {
      console.error(`Project '${projectName}' not found. Run 'ralph-tui project list' to refresh the cache.`);
    }
  } catch {
    console.error('Failed to read project cache. Run \'ralph-tui project list\' to create it.');
  }
}

/**
 * Print project command help.
 */
export function printProjectHelp(): void {
  console.log(`
Ralph TUI Project - Manage projects

Usage: ralph-tui project [command]

Commands:
  list              List available projects and refresh cache
  switch <name>     Print the path to a project for scripting

Examples:
  ralph-tui project list
  cd $(ralph-tui project switch my-project)
`);
}

/**
 * Execute the project command.
 * @param args The arguments for the project command
 */
export async function executeProjectCommand(args: string[]): Promise<void> {
  const command = args[0];

  switch (command) {
    case 'list':
      await executeListCommand();
      break;
    case 'switch':
      await executeSwitchCommand(args.slice(1));
      break;
    default:
      printProjectHelp();
  }
}
