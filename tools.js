
'use strict';

const ALLOWED_TASK_STATUSES = new Set([
  'pending',
  'in_progress',
  'completed',
  'cancelled'
]);

const ALLOWED_TASK_PRIORITIES = new Set([
  'low',
  'medium',
  'high',
  'urgent'
]);

const ALLOWED_UPDATE_FIELDS = new Set([
  'title',
  'name',
  'date',
  'task_date',
  'dueDate',
  'due_date',
  'time',
  'task_time',
  'description',
  'status',
  'priority',
  'category',
  'repeatWeekly',
  'repeat_weekly'
]);

function createTools({
  storage,
  safety,
  trace,
  scheduler
} = {}) {
  if (!storage || typeof storage !== 'object') {
    throw new Error('Tools require a valid storage instance.');
  }

  if (!safety || typeof safety !== 'object') {
    throw new Error('Tools require a valid safety instance.');
  }

  const requiredStorageMethods = [
    'listTasks',
    'createTask',
    'getTask',
    'updateTask',
    'deleteTask'
  ];

  for (const method of requiredStorageMethods) {
    if (typeof storage[method] !== 'function') {
      throw new Error(`Storage is missing method: ${method}`);
    }
  }

  const requiredSafetyMethods = [
    'validateInput',
    'validateTask',
    'isActionAllowed'
  ];

  for (const method of requiredSafetyMethods) {
    if (typeof safety[method] !== 'function') {
      throw new Error(`Safety is missing method: ${method}`);
    }
  }

  if (
    scheduler !== undefined &&
    (
      !scheduler ||
      typeof scheduler.scheduleReminder !== 'function' ||
      typeof scheduler.cancelReminder !== 'function'
    )
  ) {
    throw new Error('Scheduler has invalid methods.');
  }

  function validateTaskId(taskId) {
    if (
      typeof taskId !== 'string' &&
      typeof taskId !== 'number'
    ) {
      throw new Error('A valid task ID is required.');
    }

    const id = String(taskId).trim();

    if (!id || id.length > 100) {
      throw new Error('Task ID is invalid.');
    }

    return id;
  }

  function validateAction(action, approved = false) {
    const result = safety.isActionAllowed(action);

    if (typeof result === 'boolean') {
      if (!result) {
        throw new Error(`Action is not allowed: ${action}`);
      }

      return true;
    }

    if (!result || result.allowed !== true) {
      throw new Error(
        result?.reason || `Action is not allowed: ${action}`
      );
    }

    if (result.requiresApproval && approved !== true) {
      throw new Error(
        `Explicit user approval is required for: ${action}`
      );
    }

    return true;
  }

  async function recordTrace(event) {
    if (!trace || typeof trace.record !== 'function') {
      return;
    }

    try {
      await trace.record(event);
    } catch {
      // Trace failures must not interrupt application operations.
    }
  }

  function normalizeDateAliases(task) {
    const result = { ...task };

    const dateValue =
      task.date ??
      task.task_date ??
      task.dueDate ??
      task.due_date;

    const timeValue =
      task.time ??
      task.task_time;

    if (dateValue !== undefined) {
      result.date = dateValue;
    }

    if (timeValue !== undefined) {
      result.time = timeValue;
    }

    if (task.repeat_weekly !== undefined) {
      result.repeatWeekly = task.repeat_weekly;
    }

    return result;
  }

  function normalizeUpdates(updates) {
    const result = { ...updates };

    const dateValue =
      updates.date ??
      updates.task_date ??
      updates.dueDate ??
      updates.due_date;

    const timeValue =
      updates.time ??
      updates.task_time;

    if (dateValue !== undefined) {
      result.date = dateValue;

      delete result.task_date;
      delete result.dueDate;
      delete result.due_date;
    }

    if (timeValue !== undefined) {
      result.time = timeValue;
      delete result.task_time;
    }

    if (updates.repeat_weekly !== undefined) {
      result.repeatWeekly = updates.repeat_weekly;
      delete result.repeat_weekly;
    }

    return result;
  }

  function validateTaskData(taskData) {
    const normalized = normalizeDateAliases(taskData);
    const validation = safety.validateTask(normalized);

    if (!validation || validation.valid !== true) {
      const errors = validation?.errors;

      throw new Error(
        Array.isArray(errors) && errors.length
          ? errors.join(' ')
          : 'Task validation failed.'
      );
    }

    if (
      !validation.task ||
      typeof validation.task !== 'object'
    ) {
      throw new Error(
        'Task validation returned invalid data.'
      );
    }

    const task = validation.task;

    if (
      task.status !== undefined &&
      !ALLOWED_TASK_STATUSES.has(task.status)
    ) {
      throw new Error('Invalid task status.');
    }

    if (
      task.priority !== undefined &&
      !ALLOWED_TASK_PRIORITIES.has(task.priority)
    ) {
      throw new Error('Invalid task priority.');
    }

    if (
      task.repeatWeekly !== undefined &&
      typeof task.repeatWeekly !== 'boolean'
    ) {
      throw new Error('repeatWeekly must be a boolean.');
    }

    return task;
  }

  async function syncReminder(task) {
    if (!scheduler || !task || !task.id) {
      return {
        success: true,
        skipped: true
      };
    }

    try {
      const status = String(
        task.status || 'pending'
      ).toLowerCase();

      if (
        status === 'completed' ||
        status === 'cancelled'
      ) {
        await scheduler.cancelReminder(String(task.id));
      } else {
        await scheduler.scheduleReminder(task);
      }

      await recordTrace({
        type: 'tool.reminder_sync_success',
        taskId: String(task.id)
      });

      return {
        success: true
      };
    } catch (error) {
      await recordTrace({
        type: 'tool.reminder_sync_failed',
        taskId: String(task.id),
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  async function listTasks(options = {}) {
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options)
    ) {
      throw new Error('Task filters must be an object.');
    }

    const filters = { ...options };

    if (filters.status !== undefined) {
      if (
        typeof filters.status !== 'string' ||
        !ALLOWED_TASK_STATUSES.has(filters.status)
      ) {
        throw new Error('Invalid task status filter.');
      }
    }

    if (filters.priority !== undefined) {
      if (
        typeof filters.priority !== 'string' ||
        !ALLOWED_TASK_PRIORITIES.has(filters.priority)
      ) {
        throw new Error('Invalid priority filter.');
      }
    }

    if (
      filters.category !== undefined &&
      (
        typeof filters.category !== 'string' ||
        !filters.category.trim()
      )
    ) {
      throw new Error('Invalid category filter.');
    }

    const tasks = await storage.listTasks(filters);

    if (!Array.isArray(tasks)) {
      throw new Error('Storage returned an invalid task list.');
    }

    await recordTrace({
      type: 'tool.list_tasks',
      count: tasks.length
    });

    return tasks;
  }

  async function createTask(taskData) {
    if (
      !taskData ||
      typeof taskData !== 'object' ||
      Array.isArray(taskData)
    ) {
      throw new Error('Task data must be a valid object.');
    }

    validateAction('create_task');

    const validatedTask = validateTaskData(taskData);

    const task = await storage.createTask(validatedTask);

    if (!task || !task.id) {
      throw new Error(
        'Task creation could not be verified.'
      );
    }

    const reminder = await syncReminder(task);

    await recordTrace({
      type: 'tool.create_task',
      taskId: String(task.id),
      reminderSynced: reminder.success
    });

    return {
      ...task,
      reminderSync: reminder
    };
  }

  async function getTask(taskId) {
    const id = validateTaskId(taskId);
    const task = await storage.getTask(id);

    if (!task) {
      return null;
    }

    await recordTrace({
      type: 'tool.get_task',
      taskId: id
    });

    return task;
  }

  async function updateTask(taskId, updates) {
    const id = validateTaskId(taskId);

    if (
      !updates ||
      typeof updates !== 'object' ||
      Array.isArray(updates)
    ) {
      throw new Error('Task updates must be an object.');
    }

    validateAction('update_task');

    const updateKeys = Object.keys(updates);

    if (updateKeys.length === 0) {
      throw new Error('At least one update field is required.');
    }

    for (const key of updateKeys) {
      if (!ALLOWED_UPDATE_FIELDS.has(key)) {
        throw new Error(
          `Task field cannot be updated: ${key}`
        );
      }
    }

    const currentTask = await storage.getTask(id);

    if (!currentTask) {
      throw new Error('Task not found.');
    }

    const normalizedUpdates = normalizeUpdates(updates);

    const mergedTask = normalizeDateAliases({
      ...currentTask,
      ...normalizedUpdates
    });

    validateTaskData(mergedTask);

    const updatedTask = await storage.updateTask(
      id,
      normalizedUpdates
    );

    if (!updatedTask || !updatedTask.id) {
      throw new Error(
        'Task update could not be verified.'
      );
    }

    const reminder = await syncReminder(updatedTask);

    await recordTrace({
      type: 'tool.update_task',
      taskId: id,
      updatedFields: Object.keys(normalizedUpdates),
      reminderSynced: reminder.success
    });

    return {
      ...updatedTask,
      reminderSync: reminder
    };
  }

  async function deleteTask(taskId, options = {}) {
    const id = validateTaskId(taskId);

    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options)
    ) {
      throw new Error('Delete options must be an object.');
    }

    validateAction(
      'delete_task',
      options.approved === true
    );

    const existingTask = await storage.getTask(id);

    if (!existingTask) {
      throw new Error('Task not found.');
    }

    const deleted = await storage.deleteTask(id);

    if (deleted !== true) {
      throw new Error(
        'Task deletion could not be verified.'
      );
    }

    let reminder = {
      success: true,
      skipped: true
    };

    if (scheduler) {
      try {
        await scheduler.cancelReminder(id);

        reminder = {
          success: true
        };
      } catch (error) {
        reminder = {
          success: false,
          error: error.message
        };

        await recordTrace({
          type: 'tool.reminder_cancel_failed',
          taskId: id,
          error: error.message
        });
      }
    }

    await recordTrace({
      type: 'tool.delete_task',
      taskId: id,
      reminderCancelled: reminder.success
    });

    return {
      success: true,
      taskId: id,
      reminderSync: reminder
    };
  }

  async function validateMessage(message) {
    if (
      typeof message !== 'string' ||
      !message.trim()
    ) {
      throw new Error('A valid message is required.');
    }

    const result = await safety.validateInput(message);

    if (
      result === false ||
      result?.valid === false
    ) {
      throw new Error(
        result?.reason ||
        'Message failed safety validation.'
      );
    }

    return true;
  }

  return Object.freeze({
    listTasks,
    createTask,
    getTask,
    updateTask,
    deleteTask,
    validateMessage
  });
}

module.exports = {
  createTools
};
