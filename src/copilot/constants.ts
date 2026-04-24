/**
 * Copilot Constants
 *
 * Centralized constants for GitHub Copilot CLI integration.
 */

import { trimIdent } from '@/utils/trimIdent';

/** Environment variable name for Copilot model selection */
export const COPILOT_MODEL_ENV = 'COPILOT_MODEL';

/** Default Copilot model */
export const DEFAULT_COPILOT_MODEL = 'claude-sonnet-4.6';

/** Binary name for GitHub Copilot CLI */
export const COPILOT_BINARY = 'copilot';

/** Expected string in `copilot --version` output to verify binary identity */
export const COPILOT_VERSION_IDENTIFIER = 'GitHub Copilot CLI';

/**
 * Available Copilot models (from session/new response).
 * Used for error messages and model validation.
 */
export const COPILOT_AVAILABLE_MODELS = [
  'auto',
  'claude-sonnet-4.6',
  'claude-sonnet-4.5',
  'claude-haiku-4.5',
  'claude-opus-4.7',
  'claude-opus-4.6',
  'claude-opus-4.5',
  'claude-sonnet-4',
  'gpt-5.4',
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.4-mini',
  'gpt-5-mini',
  'gpt-4.1',
];

/**
 * Instruction for changing chat title.
 * Used in system prompts to instruct the agent to call change_title.
 */
export const CHANGE_TITLE_INSTRUCTION = trimIdent(
  `Based on this message, call functions.happy__change_title to change chat session title that would represent the current task. If chat idea would change dramatically - call this function again to update the title.`
);
