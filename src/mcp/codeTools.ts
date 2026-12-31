import path from 'node:path';
import { discoverWorkspace, selectWorkspaceApp, type Workspace, type WorkspacePackage } from '../analyzer/workspace.js';
import { CodeIndex } from '../search/codeIndex.js';
import { takeBaseline } from '../search/editCheck.js';
import { SearchError } from '../search/search.js';
import { browserAnswer, type BrowserArguments } from './browserAnswer.js';
import { checkAnswer, type CheckArguments } from './checkAnswer.js';
import { errorsAnswer, type ErrorsArguments } from './errorsAnswer.js';
import { explainAnswer } from './explainAnswer.js';
import { findAnswer, type FindArguments } from './findAnswer.js';
import { capAnswer } from './format.js';
import { impactAnswer, type ImpactArguments } from './impactAnswer.js';
import { prepareCheck, type Project } from './project.js';
import { routesAnswer, type RoutesArguments } from './routesAnswer.js';
import { maskSecrets } from './secrets.js';
import { checkArguments } from './tools.js';

export { chooseDisplayRoot } from './format.js';
export { INSTRUCTIONS, TOOLS } from './tools.js';

export interface CodeToolsOptions {
  /** Folder the server was started for. */
  directory: string;
  app?: string;
  /** Folder that paths in results start from. */
  displayRoot: string;
  /** Address of the Next.js dev server, when it was given at the start. */
  target?: string;
}

/** The tools for the Next.js apps in a folder. An app is found and scanned on its first call, or by `warmUp`. */
export class CodeTools {
  private readonly opened = new Map<string | undefined, Promise<Project>>();
  private readonly projects = new Map<string, Project>();

  constructor(private readonly options: CodeToolsOptions) {}

  async warmUp(): Promise<void> {
    await prepareCheck(await this.open(this.options.app), false);
  }

  /** Folder of the app that a call is about. */
  async directoryOf(selector: string | undefined): Promise<string> {
    return chooseApp(await discoverWorkspace(this.options.directory), this.options.directory, selector ?? this.options.app).directory;
  }

  /** `session` keeps the checkpoints of agents that share these tools apart. */
  async call(name: string, args: Record<string, unknown>, session = ''): Promise<string> {
    checkArguments(name, args);
    const { app: selected, ...rest } = args;
    const project = await this.open((selected as string | undefined) ?? this.options.app, true);
    return capAnswer(maskSecrets(await this.answer(name, rest, project, session)));
  }

  private answer(name: string, args: Record<string, unknown>, project: Project, session: string): Promise<string> | string {
    const { index } = project;
    switch (name) {
      case 'impact': return impactAnswer(project, session, args as ImpactArguments);
      case 'check': return checkAnswer(project, session, args as CheckArguments);
      case 'list_routes': return routesAnswer(index, args as RoutesArguments);
      case 'explain': return explainAnswer(index, args as { route: string });
      case 'find': return findAnswer(index, args as unknown as FindArguments);
      case 'in_browser': return browserAnswer(index, project.textFolders, args as BrowserArguments);
      default: return errorsAnswer(index, this.options.target, args as ErrorsArguments);
    }
  }

  private async open(selector: string | undefined, called = false): Promise<Project> {
    let opening = this.opened.get(selector);
    if (!opening) {
      // A failed start is not kept, so the next call tries again after the project is fixed.
      opening = this.create(selector).catch((error: unknown) => {
        this.opened.delete(selector);
        throw error;
      });
      this.opened.set(selector, opening);
    }
    const project = await opening;
    // An agent that asks something is likely to edit and check later.
    await Promise.all([project.index.refresh(), called ? prepareCheck(project, true) : undefined]);
    project.first ??= { state: takeBaseline(project.index), at: Date.now() };
    return project;
  }

  private async create(selector: string | undefined): Promise<Project> {
    const workspace = await discoverWorkspace(this.options.directory);
    const { directory } = chooseApp(workspace, this.options.directory, selector);
    let project = this.projects.get(directory);
    if (!project) {
      project = { index: new CodeIndex(directory, workspace, this.options.displayRoot), textFolders: textFolders(workspace, directory), checkpoints: new Map(), commits: new Map() };
      this.projects.set(directory, project);
    }
    return project;
  }
}

/** The app and the shared packages, which can hold its translation files. Other apps have their own. */
function textFolders(workspace: Workspace, directory: string): string[] {
  const shared = workspace.packages.filter((item) => !item.isNextApp && !directory.startsWith(`${item.directory}${path.sep}`) && item.directory !== directory);
  return [directory, ...shared.map((item) => item.directory)];
}

/** Like the command line, but an agent cannot add a flag, so the message names the argument it can pass. */
function chooseApp(workspace: Workspace, directory: string, selector: string | undefined): WorkspacePackage {
  try {
    return selectWorkspaceApp(workspace, directory, selector);
  } catch (error) {
    if (!workspace.apps.length || (selector === undefined && workspace.apps.length === 1)) throw error;
    throw new SearchError([
      selector === undefined ? `This workspace has ${workspace.apps.length} Next.js apps. Call the tool again with "app" set to one of them, and pass it on every call:`
        : `No single Next.js app matches "${selector}". Set "app" to one of these:`,
      ...workspace.apps.map((item) => `  ${item.relativePath} (${item.name})`),
    ].join('\n'));
  }
}
