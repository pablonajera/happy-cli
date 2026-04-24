/**
 * Copilot Types
 *
 * Centralized type definitions for GitHub Copilot CLI integration.
 */

import type { PermissionMode } from '@/api/types';

/**
 * Mode configuration for Copilot messages
 */
export interface CopilotMode {
  permissionMode: PermissionMode;
  model?: string;
  originalUserMessage?: string;
}

/**
 * Copilot message payload for sending messages to mobile app
 */
export interface CopilotMessagePayload {
  type: 'message';
  message: string;
  id: string;
  options?: string[];
}
