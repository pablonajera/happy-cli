/**
 * Copilot ACP Backend - GitHub Copilot CLI agent via ACP
 *
 * Factory function for creating a Copilot backend that communicates
 * using the Agent Client Protocol (ACP).
 *
 * GitHub Copilot CLI is invoked with `copilot --acp`.
 * Auth is handled by gh CLI — no API key or env vars needed.
 */

import { AcpBackend, type AcpBackendOptions, type AcpPermissionHandler } from '../acp/AcpBackend';
import type { AgentBackend, McpServerConfig, AgentFactoryOptions } from '../core';
import { agentRegistry } from '../core';
import { copilotTransport } from '../transport';
import { logger } from '@/ui/logger';
import {
  COPILOT_BINARY,
  COPILOT_MODEL_ENV,
  DEFAULT_COPILOT_MODEL,
} from '@/copilot/constants';
import { verifyCopilotBinary, verifyCopilotAuth } from '../transport/handlers/CopilotTransport';

/**
 * Options for creating a Copilot ACP backend
 */
export interface CopilotBackendOptions extends AgentFactoryOptions {
  /**
   * Model to use. Defaults to COPILOT_MODEL env var or 'claude-sonnet-4.6'.
   * Set to null to skip env var and use default.
   */
  model?: string | null;

  /** MCP servers to make available to the agent */
  mcpServers?: Record<string, McpServerConfig>;

  /** Optional permission handler for tool approval */
  permissionHandler?: AcpPermissionHandler;

  /**
   * Skip pre-flight checks (binary identity + auth).
   * Useful for testing; not recommended for production use.
   */
  skipPreflightChecks?: boolean;
}

/**
 * Result of creating a Copilot backend
 */
export interface CopilotBackendResult {
  /** The created AgentBackend instance */
  backend: AgentBackend;
  /** The resolved model that will be used */
  model: string;
  /** Source of the model selection */
  modelSource: 'explicit' | 'env-var' | 'default';
}

/**
 * Create a Copilot backend using ACP.
 *
 * The GitHub Copilot CLI must be installed and authenticated via `gh auth login`.
 *
 * @param options - Configuration options
 * @returns CopilotBackendResult with backend and resolved model
 */
export function createCopilotBackend(options: CopilotBackendOptions): CopilotBackendResult {
  // Pre-flight checks
  if (!options.skipPreflightChecks) {
    verifyCopilotBinary();
    verifyCopilotAuth();
  }

  // Resolve model (priority: explicit option > COPILOT_MODEL env var > default)
  let model: string;
  let modelSource: 'explicit' | 'env-var' | 'default';

  if (options.model != null && options.model !== '') {
    model = options.model;
    modelSource = 'explicit';
  } else if (options.model !== null && process.env[COPILOT_MODEL_ENV]) {
    model = process.env[COPILOT_MODEL_ENV]!;
    modelSource = 'env-var';
  } else {
    model = DEFAULT_COPILOT_MODEL;
    modelSource = 'default';
  }

  // Build args: `copilot --acp [--model <id>]`
  // Pass model via CLI arg — Copilot doesn't read a model env var
  const copilotArgs = ['--acp', '--model', model];

  const backendOptions: AcpBackendOptions = {
    agentName: 'copilot',
    cwd: options.cwd,
    command: COPILOT_BINARY,
    args: copilotArgs,
    // Inherit full parent process env (gh auth reads ~/.config/gh/hosts.yml)
    env: options.env,
    mcpServers: options.mcpServers,
    permissionHandler: options.permissionHandler,
    transportHandler: copilotTransport,
    // Auto-approve change_title tool when prompt includes the instruction
    hasChangeTitleInstruction: (prompt: string) => {
      const lower = prompt.toLowerCase();
      return (
        lower.includes('change_title') ||
        lower.includes('change title') ||
        lower.includes('set title') ||
        lower.includes('mcp__happy__change_title')
      );
    },
  };

  logger.debug('[Copilot] Creating ACP backend with options:', {
    cwd: backendOptions.cwd,
    command: backendOptions.command,
    args: backendOptions.args,
    model,
    modelSource,
    mcpServerCount: options.mcpServers ? Object.keys(options.mcpServers).length : 0,
  });

  return {
    backend: new AcpBackend(backendOptions),
    model,
    modelSource,
  };
}

/**
 * Register Copilot backend with the global agent registry.
 */
export function registerCopilotAgent(): void {
  agentRegistry.register('copilot', (opts) => createCopilotBackend(opts).backend);
  logger.debug('[Copilot] Registered with agent registry');
}
