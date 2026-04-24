/**
 * Copilot CLI Entry Point
 *
 * Main entry point for running the GitHub Copilot CLI agent through Happy CLI.
 * Manages agent lifecycle, session state, and communication with the Happy server
 * and mobile app.
 *
 * Mirrors runGemini.ts with Copilot-specific simplifications:
 * - No API key / cloud token needed (auth via gh CLI)
 * - No Google Cloud Project logic
 * - No conversation history injection (Copilot manages its own session history)
 * - Simpler error handling (fewer Copilot-specific error codes)
 */

import { render } from 'ink';
import React from 'react';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { ApiClient } from '@/api/api';
import { logger } from '@/ui/logger';
import { Credentials, readSettings } from '@/persistence';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { initialMachineMetadata } from '@/daemon/run';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { projectPath } from '@/projectPath';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { stopCaffeinate } from '@/utils/caffeinate';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { ApiSessionClient } from '@/api/apiSession';

import { createCopilotBackend } from '@/agent/factories/copilot';
import type { AgentBackend, AgentMessage } from '@/agent';
import { GeminiDisplay } from '@/ui/ink/GeminiDisplay';
import { GeminiPermissionHandler } from '@/gemini/utils/permissionHandler';
import { GeminiDiffProcessor } from '@/gemini/utils/diffProcessor';
import type { CopilotMode, CopilotMessagePayload } from '@/copilot/types';
import type { PermissionMode } from '@/api/types';
import { COPILOT_MODEL_ENV, DEFAULT_COPILOT_MODEL, CHANGE_TITLE_INSTRUCTION } from '@/copilot/constants';
import {
  parseOptionsFromText,
  hasIncompleteOptions,
  formatOptionsXml,
} from '@/gemini/utils/optionsParser';

/**
 * Main entry point for the copilot command with Ink UI
 */
export async function runCopilot(opts: {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
}): Promise<void> {
  //
  // Define session
  //

  const sessionTag = randomUUID();

  // Set backend for offline warnings
  connectionState.setBackend('Copilot');

  const api = await ApiClient.create(opts.credentials);

  //
  // Machine
  //

  const settings = await readSettings();
  const machineId = settings?.machineId;
  if (!machineId) {
    console.error(
      `[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on https://github.com/pablonajera/happy-cli/issues`
    );
    process.exit(1);
  }
  logger.debug(`Using machineId: ${machineId}`);
  await api.getOrCreateMachine({
    machineId,
    metadata: initialMachineMetadata,
  });

  //
  // Create session
  //

  const { state, metadata } = createSessionMetadata({
    flavor: 'copilot',
    machineId,
    startedBy: opts.startedBy,
  });
  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });

  let session: ApiSessionClient;
  let permissionHandler: GeminiPermissionHandler;

  let isProcessingMessage = false;
  let pendingSessionSwap: ApiSessionClient | null = null;

  const applyPendingSessionSwap = () => {
    if (pendingSessionSwap) {
      logger.debug('[copilot] Applying pending session swap');
      session = pendingSessionSwap;
      if (permissionHandler) {
        permissionHandler.updateSession(pendingSessionSwap);
      }
      pendingSessionSwap = null;
    }
  };

  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      if (isProcessingMessage) {
        logger.debug('[copilot] Session swap requested during message processing — queueing');
        pendingSessionSwap = newSession;
      } else {
        session = newSession;
        if (permissionHandler) {
          permissionHandler.updateSession(newSession);
        }
      }
    },
  });
  session = initialSession;

  // Report to daemon
  if (response) {
    try {
      logger.debug(`[START] Reporting session ${response.id} to daemon`);
      const result = await notifyDaemonSessionStarted(response.id, metadata);
      if (result.error) {
        logger.debug(`[START] Failed to report to daemon (may not be running):`, result.error);
      } else {
        logger.debug(`[START] Reported session ${response.id} to daemon`);
      }
    } catch (error) {
      logger.debug('[START] Failed to report to daemon (may not be running):', error);
    }
  }

  const messageQueue = new MessageQueue2<CopilotMode>((mode) =>
    hashObject({ permissionMode: mode.permissionMode, model: mode.model })
  );

  let currentPermissionMode: PermissionMode | undefined = undefined;
  let currentModel: string | undefined = undefined;

  session.onUserMessage((message) => {
    // Resolve permission mode
    let messagePermissionMode = currentPermissionMode;
    if (message.meta?.permissionMode) {
      const validModes: PermissionMode[] = ['default', 'read-only', 'safe-yolo', 'yolo'];
      if (validModes.includes(message.meta.permissionMode as PermissionMode)) {
        messagePermissionMode = message.meta.permissionMode as PermissionMode;
        currentPermissionMode = messagePermissionMode;
        updatePermissionMode(messagePermissionMode);
        logger.debug(`[Copilot] Permission mode updated: ${currentPermissionMode}`);
      }
    }
    if (currentPermissionMode === undefined) {
      currentPermissionMode = 'default';
      updatePermissionMode('default');
    }

    // Resolve model
    let messageModel = currentModel;
    if (message.meta?.hasOwnProperty('model')) {
      if (message.meta.model === null) {
        messageModel = undefined;
        currentModel = undefined;
      } else if (message.meta.model) {
        const previousModel = currentModel;
        messageModel = message.meta.model;
        currentModel = messageModel;
        if (previousModel !== messageModel) {
          updateDisplayedModel(messageModel, false);
          messageBuffer.addMessage(`Model changed to: ${messageModel}`, 'system');
          logger.debug(`[Copilot] Model changed: ${previousModel} → ${messageModel}`);
        }
      }
    }

    const originalUserMessage = message.content.text;
    let fullPrompt = originalUserMessage;
    if (isFirstMessage && message.meta?.appendSystemPrompt) {
      fullPrompt =
        message.meta.appendSystemPrompt +
        '\n\n' +
        originalUserMessage +
        '\n\n' +
        CHANGE_TITLE_INSTRUCTION;
      isFirstMessage = false;
    }

    const mode: CopilotMode = {
      permissionMode: messagePermissionMode || 'default',
      model: messageModel,
      originalUserMessage,
    };
    messageQueue.push(fullPrompt, mode);
  });

  let thinking = false;
  session.keepAlive(thinking, 'remote');
  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  let isFirstMessage = true;

  const sendReady = () => {
    session.sendSessionEvent({ type: 'ready' });
    try {
      api.push().sendToAllDevices("It's ready!", 'Copilot is waiting for your command', {
        sessionId: session.sessionId,
      });
    } catch (pushError) {
      logger.debug('[Copilot] Failed to send ready push', pushError);
    }
  };

  const emitReadyIfIdle = (): boolean => {
    if (shouldExit) return false;
    if (thinking) return false;
    if (isResponseInProgress) return false;
    if (messageQueue.size() > 0) return false;
    sendReady();
    return true;
  };

  //
  // Abort handling
  //

  let abortController = new AbortController();
  let shouldExit = false;
  let copilotBackend: AgentBackend | null = null;
  let acpSessionId: string | null = null;
  let wasSessionCreated = false;

  async function handleAbort() {
    logger.debug('[Copilot] Abort requested');
    session.sendAgentMessage('copilot', { type: 'turn_aborted', id: randomUUID() });
    diffProcessor.reset();
    try {
      abortController.abort();
      messageQueue.reset();
      if (copilotBackend && acpSessionId) {
        await copilotBackend.cancel(acpSessionId);
      }
    } catch (error) {
      logger.debug('[Copilot] Error during abort:', error);
    } finally {
      abortController = new AbortController();
    }
  }

  const handleKillSession = async () => {
    logger.debug('[Copilot] Kill session requested');
    await handleAbort();
    try {
      if (session) {
        session.updateMetadata((currentMetadata) => ({
          ...currentMetadata,
          lifecycleState: 'archived',
          lifecycleStateSince: Date.now(),
          archivedBy: 'cli',
          archiveReason: 'User terminated',
        }));
        session.sendSessionDeath();
        await session.flush();
        await session.close();
      }
      stopCaffeinate();
      happyServer.stop();
      if (copilotBackend) {
        await copilotBackend.dispose();
      }
      logger.debug('[Copilot] Session termination complete');
      process.exit(0);
    } catch (error) {
      logger.debug('[Copilot] Error during session termination:', error);
      process.exit(1);
    }
  };

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, handleKillSession);

  //
  // Initialize Ink UI
  //

  const messageBuffer = new MessageBuffer();
  const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
  let inkInstance: ReturnType<typeof render> | null = null;

  // Initial model: env var or default
  let displayedModel: string | undefined =
    process.env[COPILOT_MODEL_ENV] || DEFAULT_COPILOT_MODEL;

  const updateDisplayedModel = (model: string | undefined, _saveToConfig: boolean = false) => {
    if (model === undefined) return;
    const oldModel = displayedModel;
    displayedModel = model;
    if (hasTTY && oldModel !== model) {
      messageBuffer.addMessage(`[MODEL:${model}]`, 'system');
    }
  };

  if (hasTTY) {
    console.clear();
    const DisplayComponent = () => {
      const currentModelValue = displayedModel || DEFAULT_COPILOT_MODEL;
      return React.createElement(GeminiDisplay, {
        messageBuffer,
        logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
        currentModel: currentModelValue,
        onExit: async () => {
          logger.debug('[copilot]: Exiting agent via Ctrl-C');
          shouldExit = true;
          await handleAbort();
        },
      });
    };
    inkInstance = render(React.createElement(DisplayComponent), {
      exitOnCtrlC: false,
      patchConsole: false,
    });
    messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
  }

  if (hasTTY) {
    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');
  }

  //
  // Start Happy MCP server and create Copilot backend
  //

  const happyServer = await startHappyServer(session);
  const bridgeCommand = join(projectPath(), 'bin', 'happy-mcp.mjs');
  const mcpServers = {
    happy: {
      command: bridgeCommand,
      args: ['--url', happyServer.url],
    },
  };

  permissionHandler = new GeminiPermissionHandler(session);
  const diffProcessor = new GeminiDiffProcessor((message) => {
    session.sendAgentMessage('copilot', message);
  });

  const updatePermissionMode = (mode: PermissionMode) => {
    permissionHandler.setPermissionMode(mode);
  };

  let accumulatedResponse = '';
  let isResponseInProgress = false;
  let hadToolCallInTurn = false;
  let taskStartedSent = false;

  function setupCopilotMessageHandler(backend: AgentBackend): void {
    backend.onMessage((msg: AgentMessage) => {
      switch (msg.type) {
        case 'model-output':
          if (msg.textDelta) {
            if (!isResponseInProgress) {
              messageBuffer.removeLastMessage('system');
              messageBuffer.addMessage(msg.textDelta, 'assistant');
              isResponseInProgress = true;
            } else {
              messageBuffer.updateLastMessage(msg.textDelta, 'assistant');
            }
            accumulatedResponse += msg.textDelta;
          }
          break;

        case 'status': {
          const statusDetail = msg.detail
            ? typeof msg.detail === 'object'
              ? JSON.stringify(msg.detail)
              : String(msg.detail)
            : '';
          logger.debug(`[copilot] Status: ${msg.status}${statusDetail ? ` - ${statusDetail}` : ''}`);

          if (msg.status === 'error') {
            session.sendAgentMessage('copilot', { type: 'turn_aborted', id: randomUUID() });
          }

          if (msg.status === 'running') {
            thinking = true;
            session.keepAlive(thinking, 'remote');
            if (!taskStartedSent) {
              session.sendAgentMessage('copilot', { type: 'task_started', id: randomUUID() });
              taskStartedSent = true;
            }
            messageBuffer.addMessage('Thinking...', 'system');
          } else if (msg.status === 'error') {
            thinking = false;
            session.keepAlive(thinking, 'remote');
            accumulatedResponse = '';
            isResponseInProgress = false;

            let errorMessage = 'Unknown error';
            if (msg.detail) {
              if (typeof msg.detail === 'object') {
                const d = msg.detail as Record<string, unknown>;
                errorMessage = (d.message as string) || (d.details as string) || JSON.stringify(d);
              } else {
                errorMessage = String(msg.detail);
              }
            }
            messageBuffer.addMessage(`Error: ${errorMessage}`, 'status');
            session.sendAgentMessage('copilot', { type: 'message', message: `Error: ${errorMessage}` });
          }
          break;
        }

        case 'tool-call': {
          hadToolCallInTurn = true;
          const toolArgs = msg.args ? JSON.stringify(msg.args).substring(0, 100) : '';
          logger.debug(`[copilot] 🔧 Tool call: ${msg.toolName} (${msg.callId})`);
          messageBuffer.addMessage(
            `Executing: ${msg.toolName}${toolArgs ? ` ${toolArgs}${toolArgs.length >= 100 ? '...' : ''}` : ''}`,
            'tool'
          );
          session.sendAgentMessage('copilot', {
            type: 'tool-call',
            name: msg.toolName,
            callId: msg.callId,
            input: msg.args,
            id: randomUUID(),
          });
          break;
        }

        case 'tool-result': {
          const isError =
            msg.result && typeof msg.result === 'object' && 'error' in msg.result;
          const resultText =
            typeof msg.result === 'string'
              ? msg.result.substring(0, 200)
              : JSON.stringify(msg.result).substring(0, 200);

          if (!isError) {
            diffProcessor.processToolResult(msg.toolName, msg.result, msg.callId);
            messageBuffer.addMessage(`Result: ${resultText}`, 'result');
          } else {
            const errorMsg = (msg.result as any).error || 'Tool call failed';
            messageBuffer.addMessage(`Error: ${errorMsg}`, 'status');
          }

          session.sendAgentMessage('copilot', {
            type: 'tool-result',
            callId: msg.callId,
            output: msg.result,
            id: randomUUID(),
          });
          break;
        }

        case 'fs-edit':
          messageBuffer.addMessage(`File edit: ${msg.description}`, 'tool');
          diffProcessor.processFsEdit(msg.path || '', msg.description, msg.diff);
          session.sendAgentMessage('copilot', {
            type: 'file-edit',
            description: msg.description,
            diff: msg.diff,
            filePath: msg.path || 'unknown',
            id: randomUUID(),
          });
          break;

        case 'terminal-output':
          messageBuffer.addMessage(msg.data, 'result');
          session.sendAgentMessage('copilot', {
            type: 'terminal-output',
            data: msg.data,
            callId: (msg as any).callId || randomUUID(),
          });
          break;

        case 'permission-request': {
          const payload = (msg as any).payload || {};
          session.sendAgentMessage('copilot', {
            type: 'permission-request',
            permissionId: msg.id,
            toolName: payload.toolName || (msg as any).reason || 'unknown',
            description: (msg as any).reason || payload.toolName || '',
            options: payload,
          });
          break;
        }

        default:
          if ((msg as any).type === 'token-count') {
            session.sendAgentMessage('copilot', {
              type: 'token_count',
              ...(msg as any),
              id: randomUUID(),
            });
          }
          break;
      }
    });
  }

  let first = true;

  try {
    let currentModeHash: string | null = null;
    let pending: { message: string; mode: CopilotMode; isolate: boolean; hash: string } | null =
      null;

    while (!shouldExit) {
      let message: {
        message: string;
        mode: CopilotMode;
        isolate: boolean;
        hash: string;
      } | null = pending;
      pending = null;

      if (!message) {
        const waitSignal = abortController.signal;
        const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
        if (!batch) {
          if (waitSignal.aborted && !shouldExit) continue;
          break;
        }
        message = batch;
      }

      if (!message) break;

      // Handle mode change — restart ACP session
      if (wasSessionCreated && currentModeHash && message.hash !== currentModeHash) {
        logger.debug('[Copilot] Mode changed — restarting Copilot session');
        messageBuffer.addMessage('═'.repeat(40), 'status');
        messageBuffer.addMessage('Starting new Copilot session (mode changed)...', 'status');

        permissionHandler.reset();

        if (copilotBackend) {
          await copilotBackend.dispose();
          copilotBackend = null;
        }

        const modelToUse =
          message.mode?.model === undefined ? undefined : message.mode.model || null;
        const backendResult = createCopilotBackend({
          cwd: process.cwd(),
          mcpServers,
          permissionHandler,
          model: modelToUse,
        });
        copilotBackend = backendResult.backend;
        setupCopilotMessageHandler(copilotBackend);

        const actualModel = backendResult.model;
        logger.debug(`[copilot] Model change — using ${actualModel} (${backendResult.modelSource})`);

        const { sessionId } = await copilotBackend.startSession();
        acpSessionId = sessionId;

        updateDisplayedModel(actualModel, false);
        updatePermissionMode(message.mode.permissionMode);

        wasSessionCreated = true;
        currentModeHash = message.hash;
        first = false;
      }

      currentModeHash = message.hash;
      const userMessageToShow = message.mode?.originalUserMessage || message.message;
      messageBuffer.addMessage(userMessageToShow, 'user');
      isProcessingMessage = true;

      try {
        if (first || !wasSessionCreated) {
          if (!copilotBackend) {
            const modelToUse =
              message.mode?.model === undefined ? undefined : message.mode.model || null;
            const backendResult = createCopilotBackend({
              cwd: process.cwd(),
              mcpServers,
              permissionHandler,
              model: modelToUse,
            });
            copilotBackend = backendResult.backend;
            setupCopilotMessageHandler(copilotBackend);

            const actualModel = backendResult.model;
            logger.debug(
              `[copilot] Backend created, model: ${actualModel} (${backendResult.modelSource})`
            );
            updateDisplayedModel(actualModel, false);
          }

          if (!acpSessionId) {
            logger.debug('[copilot] Starting ACP session...');
            updatePermissionMode(message.mode.permissionMode);
            const { sessionId } = await copilotBackend.startSession();
            acpSessionId = sessionId;
            logger.debug(`[copilot] ACP session started: ${acpSessionId}`);
            wasSessionCreated = true;
            currentModeHash = message.hash;
          }
        }

        if (!acpSessionId) {
          throw new Error('ACP session not started');
        }

        accumulatedResponse = '';
        isResponseInProgress = false;
        hadToolCallInTurn = false;
        taskStartedSent = false;

        if (!copilotBackend || !acpSessionId) {
          throw new Error('Copilot backend or session not initialized');
        }

        const promptToSend = message.message;
        logger.debug(
          `[copilot] Sending prompt (length: ${promptToSend.length}): ${promptToSend.substring(0, 100)}...`
        );

        await copilotBackend.sendPrompt(acpSessionId, promptToSend);
        logger.debug('[copilot] Prompt sent successfully');

        if (copilotBackend.waitForResponseComplete) {
          await copilotBackend.waitForResponseComplete(120_000);
          logger.debug('[copilot] Response complete');
        }

        if (first) first = false;
      } catch (error) {
        logger.debug('[copilot] Error in copilot session:', error);
        const isAbortError = error instanceof Error && error.name === 'AbortError';

        if (isAbortError) {
          messageBuffer.addMessage('Aborted by user', 'status');
          session.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
        } else {
          let errorMsg = 'Process error occurred';
          if (error instanceof Error) {
            errorMsg = error.message;
          } else if (typeof error === 'object' && error !== null) {
            const errObj = error as any;
            const errorDetails = errObj.data?.details || errObj.details || '';
            const errorCode = errObj.code || errObj.status;
            const errorMessage = errObj.message || '';

            if (Object.keys(error).length === 0) {
              errorMsg =
                'Failed to start Copilot. Is GitHub Copilot CLI installed? Run: brew install github-copilot-cli\nThen: copilot login';
            } else if (errorCode === 401 || errorMessage.includes('Unauthorized') || errorMessage.includes('not authenticated')) {
              errorMsg = 'GitHub Copilot authentication error. Run: copilot login';
            } else if (errorCode === 429 || errorDetails.includes('rate limit') || errorDetails.includes('RESOURCE_EXHAUSTED')) {
              errorMsg = 'GitHub Copilot rate limit exceeded. Please wait a moment and try again.';
            } else {
              errorMsg = errorDetails || errorMessage || errObj.message || String(error);
            }
          }

          messageBuffer.addMessage(errorMsg, 'status');
          session.sendAgentMessage('copilot', { type: 'message', message: errorMsg });
        }
      } finally {
        permissionHandler.reset();
        diffProcessor.reset();

        if (accumulatedResponse.trim()) {
          const { text: messageText, options } = parseOptionsFromText(accumulatedResponse);
          let finalMessageText = messageText;
          if (options.length > 0) {
            finalMessageText = messageText + formatOptionsXml(options);
          } else if (hasIncompleteOptions(accumulatedResponse)) {
            logger.debug('[copilot] Warning: Incomplete options block detected');
          }

          const messagePayload: CopilotMessagePayload = {
            type: 'message',
            message: finalMessageText,
            id: randomUUID(),
            ...(options.length > 0 && { options }),
          };

          logger.debug(
            `[copilot] Sending complete message to mobile (length: ${finalMessageText.length})`
          );
          session.sendAgentMessage('copilot', messagePayload);
          accumulatedResponse = '';
          isResponseInProgress = false;
        }

        session.sendAgentMessage('copilot', { type: 'task_complete', id: randomUUID() });

        hadToolCallInTurn = false;
        taskStartedSent = false;
        thinking = false;
        session.keepAlive(thinking, 'remote');

        emitReadyIfIdle();

        isProcessingMessage = false;
        applyPendingSessionSwap();

        logger.debug(
          `[copilot] Turn completed, queue size: ${messageQueue.size()}`
        );
      }
    }
  } finally {
    logger.debug('[copilot]: Final cleanup start');

    if (reconnectionHandle) {
      reconnectionHandle.cancel();
    }

    try {
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (e) {
      logger.debug('[copilot]: Error while closing session', e);
    }

    if (copilotBackend) {
      await copilotBackend.dispose();
    }

    happyServer.stop();

    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
    }
    if (hasTTY) {
      try { process.stdin.pause(); } catch { /* ignore */ }
    }

    clearInterval(keepAliveInterval);
    if (inkInstance) {
      inkInstance.unmount();
    }
    messageBuffer.clear();

    logger.debug('[copilot]: Final cleanup completed');
  }
}
