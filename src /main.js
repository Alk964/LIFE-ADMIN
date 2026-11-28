
'use strict';

/**
- LIFE-ADMIN
- Application entry point / orchestrator.
 *
- Runtime: Node.js 20+
- Module system: CommonJS
 *
- Responsibilities:
- - Configuration validation
- - Environment variable loading
- - Module initialization and lifecycle management
- - CLI input/output
- - Agent request routing
- - Clarification state management
- - Verified task result reporting
- - Graceful shutdown
 *
- This file intentionally contains no AI prompts, database queries,
- scheduling algorithms, or payment execution logic.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { stdin, stdout, stderr } = require('node:process');

// --------------------------------------------------
// Configuration & Environment Loading
// --------------------------------------------------

const PROJECT_ROOT = path.resolve(__dirname, '..');

function loadEnvFileIfPresent() {
  const candidates = [
    path.join(PROJECT_ROOT, '.env.local'),
    path.join(PROJECT_ROOT, '.env'),
    path.join(__dirname, '.env.local'),
    path.join(__dirname, '.env'),
  ];

  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) {
      continue;
    }

    let content;

    try {
      content = fs.readFileSync(envPath, 'utf8');
    } catch (error) {
      throw new Error(
        `Unable to read environment file: ${envPath}`,
        { cause: error }
      );
    }

    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (!line || line.startsWith('#')) {
        continue;
      }

      const eqIndex = line.indexOf('=');

      if (eqIndex === -1) {
        continue;
      }

      const key = line.slice(0, eqIndex).trim();

      let value = line.slice(eqIndex + 1).trim();

      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        continue;
      }

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  }
}

function loadConfig() {
  loadEnvFileIfPresent();

  const config = {
    appName: 'LIFE-ADMIN',

    environment: process.env.NODE_ENV || 'development',

    timezone:
      process.env.TIMEZONE ||
      process.env.TZ ||
      'Asia/Kolkata',

    currency: process.env.CURRENCY || 'INR',

    databaseUrl: process.env.DATABASE_URL || '',

    geminiApiKey: process.env.GEMINI_API_KEY || '',

    traceDirectory: path.join(PROJECT_ROOT, 'traces'),
  };

  const warnings = [];

  if (!config.databaseUrl) {
    warnings.push(
      'DATABASE_URL is missing. Neon PostgreSQL connection is not configured. Storage initialization may fail.'
    );
  }

  if (!config.geminiApiKey) {
    warnings.push(
      'GEMINI_API_KEY is missing. AI features may not be available.'
    );
  }

  if (!['development', 'test', 'production'].includes(config.environment)) {
    throw new Error(
      `Invalid NODE_ENV: "${config.environment}". Use development, test, or production.`
    );
  }

  return {
    config,
    warnings,
  };
}

// --------------------------------------------------
// Module Loading
// --------------------------------------------------

function loadModule(moduleName) {
  const modulePath = path.join(__dirname, `${moduleName}.js`);

  try {
    return require(modulePath);
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') {
      throw new Error(
        `Required module "${moduleName}.js" is missing or has an unresolved dependency. Expected location: ${modulePath}`,
        { cause: error }
      );
    }

    throw new Error(
      `Failed to load module "${moduleName}.js": ${error.message}`,
      { cause: error }
    );
  }
}

function requireFunction(moduleObject, functionName, moduleName) {
  if (!moduleObject || typeof moduleObject[functionName] !== 'function') {
    throw new TypeError(
      `${moduleName}.js must export a function named "${functionName}()".`
    );
  }

  return moduleObject[functionName];
}

// --------------------------------------------------
// CLI Helpers
// --------------------------------------------------

const CLI_COMMANDS = Object.freeze({
  HELP: '/help',
  TASKS: '/tasks',
  EXIT: '/exit',
});

function printBanner() {
  stdout.write('\n');
  stdout.write('====================================\n');
  stdout.write('           LIFE-ADMIN CLI           \n');
  stdout.write('====================================\n');
  stdout.write('Your personal AI agent for bills, payments & tasks.\n');
  stdout.write('Type /help to see available commands.\n\n');
}

function printHelp() {
  stdout.write('\nAvailable commands:\n');
  stdout.write('  /help   Show this help message\n');
  stdout.write('  /tasks  View saved tasks\n');
  stdout.write('  /exit   Exit LIFE-ADMIN\n');
  stdout.write('\nYou can also type a request in natural language.\n');
  stdout.write('Example: "Mujhe Friday tak electricity bill pay karna hai."\n\n');
}

function printError(message) {
  stderr.write(`\n[Error] ${message}\n\n`);
}

function printTaskList(tasks) {
  if (!Array.isArray(tasks)) {
    printError('Storage returned an invalid task list.');
    return;
  }

  if (tasks.length === 0) {
    stdout.write('\nNo tasks found.\n\n');
    return;
  }

  stdout.write('\n========== Your Tasks ==========\n');

  for (const task of tasks) {
    const title =
      typeof task.title === 'string'
        ? task.title
        : typeof task.name === 'string'
          ? task.name
          : 'Untitled task';

    const status = task.status || 'unknown';
    const priority = task.priority || 'unassigned';
    const dueDate = task.dueDate || task.due_date || 'No due date';
    const taskId = task.id || 'unknown-id';

    stdout.write(`\n• ${title}\n`);
    stdout.write(`  ID: ${taskId}\n`);
    stdout.write(`  Status: ${status}\n`);
    stdout.write(`  Priority: ${priority}\n`);
    stdout.write(`  Due: ${dueDate}\n`);
  }

  stdout.write('\n==============================\n\n');
}

// --------------------------------------------------
// Trace Safety
// --------------------------------------------------

async function safeTrace(trace, event) {
  if (!trace || typeof trace.record !== 'function') {
    return;
  }

  try {
    await trace.record(event);
  } catch (error) {
    stderr.write(
      `[Trace Warning] Unable to record event: ${error.message}\n`
    );
  }
}

// --------------------------------------------------
// Task Verification
// --------------------------------------------------

async function verifyTaskCreated(storage, result) {
  if (
    !result ||
    result.type !== 'task_created' ||
    result.verified !== true ||
    !result.task ||
    typeof result.task.id !== 'string' ||
    result.task.id.trim() === ''
  ) {
    return {
      verified: false,
      reason: 'Agent did not return a valid verified task record.',
    };
  }

  if (!storage || typeof storage.getTask !== 'function') {
    return {
      verified: false,
      reason: 'Storage getTask() method is unavailable.',
    };
  }

  const savedTask = await storage.getTask(result.task.id);

  if (!savedTask || savedTask.id !== result.task.id) {
    return {
      verified: false,
      reason: 'Task could not be found in storage after creation.',
    };
  }

  return {
    verified: true,
    task: savedTask,
  };
}

// --------------------------------------------------
// Agent Response Handling
// --------------------------------------------------

async function displayAgentResult({
  result,
  storage,
  sessionState,
  trace,
}) {
  if (!result || typeof result !== 'object') {
    printError('Agent returned an invalid response.');
    sessionState.pendingClarification = null;
    return;
  }

  switch (result.type) {
    case 'message': {
      sessionState.pendingClarification = null;

      stdout.write(
        `\n${result.message || 'No response message provided.'}\n\n`
      );

      break;
    }

    case 'clarification': {
      if (
        typeof result.question !== 'string' ||
        result.question.trim() === ''
      ) {
        printError('Agent returned an empty clarification question.');
        sessionState.pendingClarification = null;
        break;
      }

      sessionState.pendingClarification =
        result.pendingClarification || null;

      stdout.write(`\n${result.question}\n\n`);

      break;
    }

    case 'task_created': {
      sessionState.pendingClarification = null;

      try {
        const verification = await verifyTaskCreated(storage, result);

        if (!verification.verified) {
          await safeTrace(trace, {
            type: 'task_verification_failed',
            taskId: result.task?.id || null,
            reason: verification.reason,
            timestamp: new Date().toISOString(),
          });

          printError(
            'The agent reported task creation, but storage verification failed. The task will not be reported as successfully saved.'
          );

          stdout.write(
            `Verification detail: ${verification.reason}\n\n`
          );

          break;
        }

        await safeTrace(trace, {
          type: 'task_creation_verified',
          taskId: verification.task.id,
          timestamp: new Date().toISOString(),
        });

        stdout.write('\nTask successfully saved and verified.\n');

        stdout.write(
          `Title: ${verification.task.title || verification.task.name || 'Untitled'}\n`
        );

        stdout.write(
          `Status: ${verification.task.status || 'unknown'}\n`
        );

        stdout.write(
          `Priority: ${verification.task.priority || 'unassigned'}\n`
        );

        stdout.write(
          `Due: ${verification.task.dueDate || verification.task.due_date || 'Not specified'}\n\n`
        );
      } catch (error) {
        await safeTrace(trace, {
          type: 'task_verification_error',
          taskId: result.task?.id || null,
          error: error.message,
          timestamp: new Date().toISOString(),
        });

        printError(
          'Task verification failed due to a storage error. No success message will be displayed.'
        );
      }

      break;
    }

    case 'error': {
      sessionState.pendingClarification = null;

      printError(
        result.message || 'The agent could not process your request.'
      );

      break;
    }

    default: {
      sessionState.pendingClarification = null;

      printError(
        `Unsupported agent response type: ${result.type}`
      );
    }
  }
}

// --------------------------------------------------
// Application Initialization
// --------------------------------------------------

async function initializeApplication() {
  const { config, warnings } = loadConfig();

  for (const warning of warnings) {
    stderr.write(`[Configuration Warning] ${warning}\n`);
  }

  const traceModule = loadModule('trace');
  const safetyModule = loadModule('safety');
  const storageModule = loadModule('storage');
  const schedulerModule = loadModule('scheduler');
  const toolsModule = loadModule('tools');
  const agentModule = loadModule('agent');

  const createTrace = requireFunction(
    traceModule,
    'createTrace',
    'trace'
  );

  const createSafety = requireFunction(
    safetyModule,
    'createSafety',
    'safety'
  );

  const createStorage = requireFunction(
    storageModule,
    'createStorage',
    'storage'
  );

  const createScheduler = requireFunction(
    schedulerModule,
    'createScheduler',
    'scheduler'
  );

  const createTools = requireFunction(
    toolsModule,
    'createTools',
    'tools'
  );

  const createAgent = requireFunction(
    agentModule,
    'createAgent',
    'agent'
  );

  const trace = createTrace(config);
  const safety = createSafety(config);
  const storage = createStorage(config);

  const initialized = {
    trace: false,
    storage: false,
    scheduler: false,
  };

  let scheduler;
  let tools;
  let agent;

  try {
    await trace.initialize();
    initialized.trace = true;

    await storage.initialize();
    initialized.storage = true;

    scheduler = createScheduler({
      config,
      storage,
      trace,
      safety,
    });

    await scheduler.initialize();
    initialized.scheduler = true;

    tools = createTools({
      config,
      storage,
      scheduler,
      safety,
      trace,
    });

    agent = createAgent({
      config,
      tools,
      storage,
      scheduler,
      safety,
      trace,
    });

    if (typeof agent.handleMessage !== 'function') {
      throw new TypeError(
        'agent.js must return an object containing handleMessage().'
      );
    }

    await safeTrace(trace, {
      type: 'application_started',
      environment: config.environment,
      timestamp: new Date().toISOString(),
    });

    return {
      config,
      trace,
      safety,
      storage,
      scheduler,
      tools,
      agent,
      initialized,
    };
  } catch (error) {
    if (
      initialized.scheduler &&
      scheduler &&
      typeof scheduler.stop === 'function'
    ) {
      try {
        await scheduler.stop();
      } catch (cleanupError) {
        stderr.write(
          `[Cleanup Warning] Scheduler: ${cleanupError.message}\n`
        );
      }
    }

    if (
      initialized.storage &&
      typeof storage.close === 'function'
    ) {
      try {
        await storage.close();
      } catch (cleanupError) {
        stderr.write(
          `[Cleanup Warning] Storage: ${cleanupError.message}\n`
        );
      }
    }

    if (
      initialized.trace &&
      typeof trace.close === 'function'
    ) {
      try {
        await trace.close();
      } catch (cleanupError) {
        stderr.write(
          `[Cleanup Warning] Trace: ${cleanupError.message}\n`
        );
      }
    }

    throw error;
  }
}

// --------------------------------------------------
// CLI Command Routing
// --------------------------------------------------

async function handleCommand(input, application, sessionState) {
  const normalized = input.trim().toLowerCase();

  if (normalized === CLI_COMMANDS.HELP) {
    printHelp();
    return { exit: false };
  }

  if (normalized === CLI_COMMANDS.EXIT) {
    return { exit: true };
  }

  if (normalized === CLI_COMMANDS.TASKS) {
    try {
      const tasks = await application.storage.listTasks();

      printTaskList(tasks);

      await safeTrace(application.trace, {
        type: 'tasks_listed',
        count: Array.isArray(tasks) ? tasks.length : null,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      printError(
        `Unable to retrieve tasks: ${error.message}`
      );

      await safeTrace(application.trace, {
        type: 'tasks_list_failed',
        error: error.message,
        timestamp: new Date().toISOString(),
      });
    }

    return { exit: false };
  }

  return {
    exit: false,
    isNaturalLanguage: true,
  };
}

// --------------------------------------------------
// Request Routing
// --------------------------------------------------

async function processUserMessage(
  message,
  application,
  sessionState
) {
  const safety = application.safety;

  if (!safety || typeof safety.validateInput !== 'function') {
    printError(
      'Safety module is unavailable. Request rejected.'
    );

    return;
  }

  let validation;

  try {
    validation = await safety.validateInput(message);
  } catch (error) {
    printError(
      `Input validation failed: ${error.message}`
    );

    return;
  }

  const valid =
    validation === true ||
    validation?.valid === true;

  if (!valid) {
    printError(
      validation?.reason ||
      'Your input was rejected by the safety validator.'
    );

    return;
  }

  const sessionId = sessionState.sessionId;

  await safeTrace(application.trace, {
    type: 'user_request_received',
    sessionId,
    inputLength: message.length,
    timestamp: new Date().toISOString(),
  });

  try {
    const result = await application.agent.handleMessage({
      message,
      sessionId,
      pendingClarification: sessionState.pendingClarification,
    });

    await safeTrace(application.trace, {
      type: 'agent_response_received',
      sessionId,
      responseType: result?.type || 'unknown',
      timestamp: new Date().toISOString(),
    });

    await displayAgentResult({
      result,
      storage: application.storage,
      sessionState,
      trace: application.trace,
    });
  } catch (error) {
    printError(
      `Agent request failed: ${error.message}`
    );

    await safeTrace(application.trace, {
      type: 'agent_request_failed',
      sessionId,
      error: error.message,
      timestamp: new Date().toISOString(),
    });
  }
}

// --------------------------------------------------
// CLI Loop
// --------------------------------------------------

async function runCLI(application, onStopRequest) {
  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    terminal: true,
    prompt: 'LIFE-ADMIN > ',
  });

  const sessionState = {
    sessionId: `session-${Date.now()}`,
    pendingClarification: null,
  };

  const handleSigint = () => {
    stdout.write(
      '\nInterrupt received. Closing safely...\n'
    );

    if (typeof onStopRequest === 'function') {
      onStopRequest();
    }

    rl.close();
  };

  process.once('SIGINT', handleSigint);

  printBanner();
  rl.prompt();

  try {
    for await (const rawInput of rl) {
      const input = rawInput.trim();

      if (!input) {
        rl.prompt();
        continue;
      }

      if (input.length > 10000) {
        printError(
          'Input is too long. Maximum length is 10,000 characters.'
        );

        rl.prompt();
        continue;
      }

      const commandResult = await handleCommand(
        input,
        application,
        sessionState
      );

      if (commandResult.exit) {
        stdout.write(
          '\nShutting down LIFE-ADMIN...\n'
        );

        break;
      }

      if (commandResult.isNaturalLanguage) {
        await processUserMessage(
          input,
          application,
          sessionState
        );
      }

      rl.prompt();
    }
  } finally {
    process.removeListener('SIGINT', handleSigint);
    rl.close();
  }
}

// --------------------------------------------------
// Graceful Shutdown
// --------------------------------------------------

async function shutdownApplication(application) {
  if (!application) {
    return;
  }

  await safeTrace(application.trace, {
    type: 'application_shutdown',
    timestamp: new Date().toISOString(),
  });

  const shutdownTasks = [];

  if (
    application.scheduler &&
    typeof application.scheduler.stop === 'function'
  ) {
    shutdownTasks.push({
      name: 'scheduler',
      action: () => application.scheduler.stop(),
    });
  }

  if (
    application.storage &&
    typeof application.storage.close === 'function'
  ) {
    shutdownTasks.push({
      name: 'storage',
      action: () => application.storage.close(),
    });
  }

  if (
    application.trace &&
    typeof application.trace.close === 'function'
  ) {
    shutdownTasks.push({
      name: 'trace',
      action: () => application.trace.close(),
    });
  }

  for (const task of shutdownTasks) {
    try {
      await task.action();
    } catch (error) {
      stderr.write(
        `[Shutdown Warning] ${task.name}: ${error.message}\n`
      );
    }
  }
}

// --------------------------------------------------
// Main
// --------------------------------------------------

async function main() {
  let application;
  let shutdownRequested = false;

  const requestShutdown = () => {
    shutdownRequested = true;
  };

  process.once('SIGTERM', requestShutdown);

  try {
    application = await initializeApplication();

    if (shutdownRequested) {
      return;
    }

    await runCLI(application, requestShutdown);
  } catch (error) {
    stderr.write(
      '\nLIFE-ADMIN failed to start or stopped unexpectedly.\n'
    );

    stderr.write(`${error.message}\n`);

    if (
      process.env.NODE_ENV !== 'production' &&
      error.cause
    ) {
      stderr.write(
        `Cause: ${error.cause.message}\n`
      );
    }

    process.exitCode = 1;
  } finally {
    await shutdownApplication(application);

    process.removeListener('SIGTERM', requestShutdown);
  }
}

// --------------------------------------------------
// Entry Point
// --------------------------------------------------

if (require.main === module) {
  main().catch((error) => {
    stderr.write(
      `Fatal error: ${error.message}\n`
    );

    process.exitCode = 1;
  });
}

// --------------------------------------------------
// Exports for Testing
// --------------------------------------------------

module.exports = {
  main,
  loadConfig,
  loadEnvFileIfPresent,
  printTaskList,
  verifyTaskCreated,
  displayAgentResult,
  processUserMessage,
  handleCommand,
  initializeApplication,
  shutdownApplication,
};  
