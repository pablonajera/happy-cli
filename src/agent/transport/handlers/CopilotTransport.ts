/**
 * Copilot Transport Handler
 *
 * GitHub Copilot CLI-specific implementation of TransportHandler.
 *
 * Key differences from Gemini:
 * - Copilot ACP output is clean JSON — no debug noise to filter
 * - Stderr is normally empty; minimal error detection needed
 * - Tool patterns mirror Gemini (change_title, think)
 * - Binary identity check for AWS Copilot collision prevention
 *
 * @module CopilotTransport
 */

import { execSync } from 'node:child_process';
import type {
  TransportHandler,
  ToolPattern,
  StderrContext,
  StderrResult,
  ToolNameContext,
} from '../TransportHandler';
import type { AgentMessage } from '../../core';
import { logger } from '@/ui/logger';
import { COPILOT_BINARY, COPILOT_VERSION_IDENTIFIER, COPILOT_AVAILABLE_MODELS } from '@/copilot/constants';

/**
 * Copilot-specific timeout values (in milliseconds)
 */
export const COPILOT_TIMEOUTS = {
  /** Copilot CLI init is fast (no model download) */
  init: 30_000,
  /** Standard tool call timeout */
  toolCall: 120_000,
  /** Investigation tools can run longer */
  investigation: 600_000,
  /** Think tools are quick */
  think: 30_000,
  /** Idle detection after last message chunk */
  idle: 500,
} as const;

/**
 * Known tool name patterns for Copilot.
 */
const COPILOT_TOOL_PATTERNS: ToolPattern[] = [
  {
    name: 'change_title',
    patterns: ['change_title', 'change-title', 'happy__change_title', 'mcp__happy__change_title'],
  },
  {
    name: 'think',
    patterns: ['think'],
  },
];

/**
 * Verify the `copilot` binary is GitHub Copilot CLI, not AWS Copilot.
 * Throws a descriptive error if the wrong binary is found.
 */
export function verifyCopilotBinary(): void {
  try {
    const version = execSync(`${COPILOT_BINARY} --version`, { encoding: 'utf8' }).trim();
    if (!version.includes(COPILOT_VERSION_IDENTIFIER)) {
      throw new Error(
        `Found a '${COPILOT_BINARY}' binary but it appears to be '${version}', not GitHub Copilot CLI.\n` +
        `If you have AWS Copilot installed, ensure GitHub Copilot CLI is earlier in your PATH.\n` +
        `Install GitHub Copilot CLI: brew install github-copilot-cli`
      );
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `GitHub Copilot CLI not found. Install it with: brew install github-copilot-cli\n` +
        `Then authenticate: copilot login`
      );
    }
    // Re-throw our own errors (wrong binary, etc.)
    throw e;
  }
}

/**
 * Verify gh CLI is authenticated (pre-flight for Copilot auth).
 */
export function verifyCopilotAuth(): void {
  try {
    execSync('gh auth status', { stdio: 'pipe', encoding: 'utf8' });
  } catch {
    throw new Error(
      `GitHub CLI is not authenticated. Run: gh auth login\n` +
      `Copilot CLI relies on gh for authentication.`
    );
  }
}

/**
 * GitHub Copilot CLI transport handler.
 *
 * Copilot ACP output is clean JSON — no debug noise filtering needed.
 * Stderr is normally empty in ACP mode.
 */
export class CopilotTransport implements TransportHandler {
  readonly agentName = 'copilot';

  /**
   * Copilot CLI starts quickly — 30 second init timeout.
   */
  getInitTimeout(): number {
    return COPILOT_TIMEOUTS.init;
  }

  /**
   * Copilot ACP stdout is clean JSON lines only.
   * Keep any valid JSON object/array; drop anything else.
   */
  filterStdoutLine(line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== 'object' || parsed === null) return null;
      return line;
    } catch {
      return null;
    }
  }

  /**
   * Handle Copilot CLI stderr.
   * Normally empty in ACP mode — log unexpected output and detect auth errors.
   */
  handleStderr(text: string, _context: StderrContext): StderrResult {
    const trimmed = text.trim();
    if (!trimmed) return { message: null, suppress: true };

    // Auth failure — surface to user
    if (
      trimmed.includes('401') ||
      trimmed.includes('Unauthorized') ||
      trimmed.includes('not authenticated') ||
      trimmed.includes('copilot login')
    ) {
      const errorMessage: AgentMessage = {
        type: 'status',
        status: 'error',
        detail: `Copilot authentication error. Run: copilot login`,
      };
      return { message: errorMessage };
    }

    // Rate limit — log, don't surface (CLI may retry)
    if (trimmed.includes('429') || trimmed.includes('rate limit') || trimmed.includes('RESOURCE_EXHAUSTED')) {
      return { message: null, suppress: false };
    }

    // Model not found
    if (trimmed.includes('404') || trimmed.includes('model not found')) {
      const errorMessage: AgentMessage = {
        type: 'status',
        status: 'error',
        detail: `Model not found. Available models: ${COPILOT_AVAILABLE_MODELS.join(', ')}`,
      };
      return { message: errorMessage };
    }

    logger.debug(`[CopilotTransport] Unexpected stderr: ${trimmed}`);
    return { message: null };
  }

  /**
   * Copilot tool patterns.
   */
  getToolPatterns(): ToolPattern[] {
    return COPILOT_TOOL_PATTERNS;
  }

  /**
   * Investigation tool detection (longer timeout).
   */
  isInvestigationTool(toolCallId: string, toolKind?: string): boolean {
    const lowerId = toolCallId.toLowerCase();
    return (
      lowerId.includes('codebase_investigator') ||
      lowerId.includes('investigator') ||
      (typeof toolKind === 'string' && toolKind.includes('investigator'))
    );
  }

  /**
   * Tool call timeout.
   */
  getToolCallTimeout(toolCallId: string, toolKind?: string): number {
    if (this.isInvestigationTool(toolCallId, toolKind)) return COPILOT_TIMEOUTS.investigation;
    if (toolKind === 'think') return COPILOT_TIMEOUTS.think;
    return COPILOT_TIMEOUTS.toolCall;
  }

  /**
   * Idle detection timeout.
   */
  getIdleTimeout(): number {
    return COPILOT_TIMEOUTS.idle;
  }

  /**
   * Extract tool name from toolCallId using Copilot patterns.
   */
  extractToolNameFromId(toolCallId: string): string | null {
    const lowerId = toolCallId.toLowerCase();
    for (const toolPattern of COPILOT_TOOL_PATTERNS) {
      for (const pattern of toolPattern.patterns) {
        if (lowerId.includes(pattern.toLowerCase())) {
          return toolPattern.name;
        }
      }
    }
    return null;
  }

  /**
   * Determine real tool name when agent sends "other" or "Unknown tool".
   */
  determineToolName(
    toolName: string,
    toolCallId: string,
    _input: Record<string, unknown>,
    _context: ToolNameContext
  ): string {
    if (toolName !== 'other' && toolName !== 'Unknown tool') return toolName;
    const idToolName = this.extractToolNameFromId(toolCallId);
    if (idToolName) return idToolName;
    logger.debug(
      `[CopilotTransport] Unknown tool - toolCallId: "${toolCallId}", toolName: "${toolName}"`
    );
    return toolName;
  }
}

/** Singleton instance */
export const copilotTransport = new CopilotTransport();
