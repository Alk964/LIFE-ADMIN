
'use strict';

const MAX_TIMEOUT = 2147483647;
const TWO_DAYS = 48 * 60 * 60 * 1000;
const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const ONE_WEEK = 7 * 24 * 60 * 60 * 1000;

function createScheduler(optionsOrConfig = {}) {
  const hasWrapper =
    optionsOrConfig &&
    typeof optionsOrConfig === 'object' &&
    optionsOrConfig.config &&
    typeof optionsOrConfig.config === 'object';

  const config = hasWrapper
    ? optionsOrConfig.config
    : optionsOrConfig;

  const storage = optionsOrConfig.storage || null;
  const trace = optionsOrConfig.trace || config.trace || null;

  const timezone = config.timezone || 'Asia/Kolkata';

  let formatter;

  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });

    formatter.format(new Date());
  } catch {
    throw new Error(`Invalid scheduler timezone: ${timezone}`);
  }

  const timers = new Map();

  let initialized = false;
  let initializationPromise = null;
  let stopped = false;

  function getTaskId(task) {
    return task?.id ? String(task.id) : null;
  }

  function getTaskDate(task) {
    return (
      task?.date ??
      task?.task_date ??
      task?.dueDate ??
      task?.due_date ??
      null
    );
  }

  function getTaskTime(task) {
    return task?.time ?? task?.task_time ?? null;
  }

  function getTaskTitle(task) {
    return String(task?.title ?? task?.name ?? 'Untitled task');
  }

  // A weekly category determines reminder timing.
  // The repeat flag alone determines whether it repeats.
  function isWeeklyTask(task) {
    return (
      task?.repeatWeekly === true ||
      task?.repeat_weekly === true ||
      String(task?.category || '').toLowerCase() === 'weekly'
    );
  }

  function shouldRepeat(task) {
    return (
      task?.repeatWeekly === true ||
      task?.repeat_weekly === true
    );
  }

  function parseDate(dateValue) {
    if (!dateValue) return null;

    let value;

    if (dateValue instanceof Date) {
      if (Number.isNaN(dateValue.getTime())) {
        throw new Error('Scheduler received an invalid date.');
      }

      value = dateValue.toISOString().slice(0, 10);
    } else {
      value = String(dateValue).trim();
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Error('Scheduler date must use YYYY-MM-DD format.');
    }

    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new Error('Scheduler received an invalid calendar date.');
    }

    return { year, month, day };
  }

  function parseTime(timeValue) {
    if (!timeValue) return null;

    const match = String(timeValue)
      .trim()
      .match(/^(?:([01]\d|2[0-3])):([0-5]\d)(?::([0-5]\d))?$/);

    if (!match) {
      throw new Error(
        'Scheduler time must use valid HH:MM or HH:MM:SS.'
      );
    }

    return {
      hour: Number(match[1]),
      minute: Number(match[2]),
      second: Number(match[3] || 0)
    };
  }

  function getLocalParts(date) {
    const parts = formatter.formatToParts(date);
    const values = {};

    for (const part of parts) {
      if (part.type !== 'literal') {
        values[part.type] = Number(part.value);
      }
    }

    return {
      year: values.year,
      month: values.month,
      day: values.day,
      hour: values.hour,
      minute: values.minute,
      second: values.second
    };
  }

  function getLocalDateString(date) {
    const parts = getLocalParts(date);

    return [
      parts.year,
      String(parts.month).padStart(2, '0'),
      String(parts.day).padStart(2, '0')
    ].join('-');
  }

  function getZonedDateTime(dateParts, timeParts) {
    const targetUtc = Date.UTC(
      dateParts.year,
      dateParts.month - 1,
      dateParts.day,
      timeParts.hour,
      timeParts.minute,
      timeParts.second
    );

    let timestamp = targetUtc;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const parts = getLocalParts(new Date(timestamp));

      const representedUtc = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second
      );

      const difference = representedUtc - timestamp;

      if (difference === 0) break;

      timestamp -= difference;
    }

    return new Date(timestamp);
  }

  function buildDueDate(task) {
    const dateParts = parseDate(getTaskDate(task));
    const timeParts = parseTime(getTaskTime(task));

    if (!dateParts || !timeParts) {
      return null;
    }

    return getZonedDateTime(dateParts, timeParts);
  }

  function emitReminder(task, reminderType, scheduledAt) {
    const event = {
      type: 'task_reminder',
      taskId: getTaskId(task),
      taskTitle: getTaskTitle(task),
      reminderType,
      scheduledAt: scheduledAt.toISOString(),
      timezone,
      task
    };

    if (typeof config.onReminder === 'function') {
      try {
        config.onReminder(event);
      } catch (error) {
        console.error(
          '[LIFE-ADMIN] Reminder callback failed:',
          error.message
        );
      }
    } else {
      console.log(
        `\n[LIFE-ADMIN REMINDER] ${event.taskTitle} (${reminderType})\n`
      );
    }

    if (trace && typeof trace.record === 'function') {
      Promise.resolve()
        .then(() =>
          trace.record({
            event: 'task_reminder_triggered',
            taskId: event.taskId,
            reminderType,
            scheduledAt: event.scheduledAt
          })
        )
        .catch((error) => {
          console.error(
            '[LIFE-ADMIN] Reminder trace failed:',
            error.message
          );
        });
    }
  }

  function addTimer(task, reminderType, scheduledAt, onFire) {
    if (stopped) return false;

    const taskId = getTaskId(task);

    if (!taskId) {
      throw new Error('Task ID is required for scheduling reminders.');
    }

    const reminderKey = `${taskId}:${reminderType}`;

    let taskTimers = timers.get(taskId);

    if (!taskTimers) {
      taskTimers = new Map();
      timers.set(taskId, taskTimers);
    }

    const record = {
      timer: null,
      scheduledAt
    };

    taskTimers.set(reminderKey, record);

    function armTimer() {
      if (stopped) return;

      const remaining = scheduledAt.getTime() - Date.now();

      if (remaining <= 0) {
        taskTimers.delete(reminderKey);

        if (taskTimers.size === 0) {
          timers.delete(taskId);
        }

        emitReminder(task, reminderType, scheduledAt);

        if (typeof onFire === 'function' && !stopped) {
          try {
            onFire();
          } catch (error) {
            console.error(
              '[LIFE-ADMIN] Reminder follow-up failed:',
              error.message
            );
          }
        }

        return;
      }

      record.timer = setTimeout(
        armTimer,
        Math.min(remaining, MAX_TIMEOUT)
      );
    }

    armTimer();

    return true;
  }

  function scheduleWeekly(task, dueDate) {
    const now = Date.now();
    let occurrence = new Date(dueDate.getTime());

    const repeating = shouldRepeat(task);

    // If the current occurrence has already passed its final
    // reminder time, only Repeat Yes advances to next week.
    while (occurrence.getTime() - TWELVE_HOURS <= now) {
      if (!repeating) {
        return 0;
      }

      occurrence = new Date(
        occurrence.getTime() + ONE_WEEK
      );
    }

    const twoDaysBefore = new Date(
      occurrence.getTime() - TWO_DAYS
    );

    const twelveHoursBefore = new Date(
      occurrence.getTime() - TWELVE_HOURS
    );

    let remindersScheduled = 0;

    if (twoDaysBefore.getTime() > now) {
      addTimer(
        task,
        'two_days_before',
        twoDaysBefore,
        null
      );

      remindersScheduled += 1;
    }

    if (twelveHoursBefore.getTime() > now) {
      addTimer(
        task,
        'twelve_hours_before',
        twelveHoursBefore,
        () => {
          if (!repeating || stopped) return;

          const nextOccurrence = new Date(
            occurrence.getTime() + ONE_WEEK
          );

          // Update the task's occurrence date for the next
          // reminder event without modifying the database.
          const nextTask = {
            ...task,
            date: getLocalDateString(nextOccurrence),
            dueDate: getLocalDateString(nextOccurrence),
            due_date: getLocalDateString(nextOccurrence)
          };

          scheduleWeekly(nextTask, nextOccurrence);
        }
      );

      remindersScheduled += 1;
    }

    return remindersScheduled;
  }

  function scheduleReminder(task) {
    if (!initialized) {
      throw new Error(
        'Scheduler is not initialized. Call initialize() first.'
      );
    }

    if (stopped) {
      throw new Error('Scheduler has already been stopped.');
    }

    const taskId = getTaskId(task);

    if (!taskId) {
      throw new Error('Task ID is required.');
    }

    cancelReminder(taskId);

    if (
      task?.status === 'completed' ||
      task?.status === 'cancelled'
    ) {
      return 0;
    }

    const dueDate = buildDueDate(task);

    if (!dueDate) {
      return 0;
    }

    if (isWeeklyTask(task)) {
      return scheduleWeekly(task, dueDate);
    }

    if (dueDate.getTime() <= Date.now()) {
      return 0;
    }

    addTimer(
      task,
      'at_task_time',
      dueDate,
      null
    );

    return 1;
  }

  function cancelReminder(taskId) {
    if (!taskId) return false;

    const taskTimers = timers.get(String(taskId));

    if (!taskTimers) return false;

    for (const record of taskTimers.values()) {
      if (record.timer) {
        clearTimeout(record.timer);
      }
    }

    taskTimers.clear();
    timers.delete(String(taskId));

    return true;
  }

  async function initialize() {
    if (stopped) {
      throw new Error('Scheduler has already been stopped.');
    }

    if (initialized) return;

    if (initializationPromise) {
      return initializationPromise;
    }

    initializationPromise = (async () => {
      initialized = true;

      if (!storage || typeof storage.listTasks !== 'function') {
        return;
      }

      // Recover both pending and in-progress tasks after restart.
      const [pendingTasks, inProgressTasks] = await Promise.all([
        storage.listTasks({ status: 'pending' }),
        storage.listTasks({ status: 'in_progress' })
      ]);

      if (stopped) return;

      const tasksById = new Map();

      for (const task of [
        ...(Array.isArray(pendingTasks) ? pendingTasks : []),
        ...(Array.isArray(inProgressTasks) ? inProgressTasks : [])
      ]) {
        const taskId = getTaskId(task);

        if (taskId) {
          tasksById.set(taskId, task);
        }
      }

      for (const task of tasksById.values()) {
        if (stopped) break;

        try {
          scheduleReminder(task);
        } catch (error) {
          console.error(
            `[LIFE-ADMIN] Could not schedule task ${getTaskId(task)}:`,
            error.message
          );
        }
      }
    })().catch((error) => {
      initialized = false;
      throw error;
    }).finally(() => {
      initializationPromise = null;
    });

    return initializationPromise;
  }

  async function stop() {
    if (stopped) return;

    stopped = true;

    for (const taskTimers of timers.values()) {
      for (const record of taskTimers.values()) {
        if (record.timer) {
          clearTimeout(record.timer);
        }
      }

      taskTimers.clear();
    }

    timers.clear();
    initialized = false;
  }

  return {
    initialize,
    scheduleReminder,
    cancelReminder,
    stop
  };
}

module.exports = {
  createScheduler
};
