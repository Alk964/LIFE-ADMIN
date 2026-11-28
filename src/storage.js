
'use strict';

const { Pool } = require('pg');

const TABLE_NAME = 'life_admin_tasks';

const ALLOWED_STATUSES = new Set([
  'pending',
  'in_progress',
  'completed',
  'cancelled'
]);

const ALLOWED_PRIORITIES = new Set([
  'low',
  'medium',
  'high',
  'urgent'
]);

const DATE_KEYS = ['date', 'task_date', 'dueDate', 'due_date'];
const TIME_KEYS = ['time', 'task_time'];

function getOwnValue(object, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key)) {
      return {
        found: true,
        value: object[key]
      };
    }
  }

  return {
    found: false,
    value: undefined
  };
}

function normalizeDateString(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  let dateString;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Task date is invalid.');
    }

    dateString = value.toISOString().slice(0, 10);
  } else {
    dateString = String(value);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    throw new Error('Task date must use YYYY-MM-DD format.');
  }

  const parsedDate = new Date(`${dateString}T00:00:00.000Z`);

  if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== dateString
  ) {
    throw new Error('Task date is not a valid calendar date.');
  }

  return dateString;
}

function formatRow(row) {
  if (!row) return null;

  const date = row.date ?? null;

  return {
    ...row,
    date,
    dueDate: date,
    due_date: date
  };
}

function normalizeTask(taskData = {}) {
  if (!taskData || typeof taskData !== 'object' || Array.isArray(taskData)) {
    throw new Error('Task data must be an object.');
  }

  const title = String(
    taskData.title ?? taskData.name ?? ''
  ).trim();

  if (!title) {
    throw new Error('Task title is required.');
  }

  const status = taskData.status ?? 'pending';
  const priority = taskData.priority ?? 'medium';

  if (!ALLOWED_STATUSES.has(status)) {
    throw new Error(`Invalid task status: ${status}`);
  }

  if (!ALLOWED_PRIORITIES.has(priority)) {
    throw new Error(`Invalid task priority: ${priority}`);
  }

  const dateInput = getOwnValue(taskData, DATE_KEYS);
  const timeInput = getOwnValue(taskData, TIME_KEYS);

  const date = dateInput.found
    ? normalizeDateString(dateInput.value)
    : null;

  const time = timeInput.found
    ? (timeInput.value || null)
    : null;

  if (
    time &&
    !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(String(time))
  ) {
    throw new Error('Task time must use valid HH:MM or HH:MM:SS format.');
  }

  const category = String(taskData.category ?? 'today').trim();

  if (!category) {
    throw new Error('Task category cannot be empty.');
  }

  return {
    title,
    description: taskData.description ?? null,
    date,
    time,
    category,
    status,
    priority,
    repeatWeekly: Boolean(
      taskData.repeatWeekly ?? taskData.repeat_weekly ?? false
    )
  };
}

function createStorage(config = {}) {
  const connectionString =
    config.databaseUrl || process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is missing. Check your .env.local file.'
    );
  }

  let parsedUrl;

  try {
    parsedUrl = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL.');
  }

  if (
    parsedUrl.protocol !== 'postgres:' &&
    parsedUrl.protocol !== 'postgresql:'
  ) {
    throw new Error('DATABASE_URL must use PostgreSQL protocol.');
  }

  const isNeon = parsedUrl.hostname.endsWith('.neon.tech');

  // Neon connection URLs should include sslmode=require.
  // Do not override PostgreSQL's SSL configuration with an
  // insecure rejectUnauthorized:false setting.
  if (isNeon && parsedUrl.searchParams.get('sslmode') !== 'require') {
    throw new Error(
      'Neon DATABASE_URL must include sslmode=require.'
    );
  }

  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    application_name: 'LIFE-ADMIN'
  });

  let initialized = false;
  let initializationPromise = null;
  let closePromise = null;

  async function initialize() {
    if (closePromise) {
      throw new Error('Storage has already been closed.');
    }

    if (initialized) return;

    if (initializationPromise) {
      return initializationPromise;
    }

    initializationPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

          title TEXT NOT NULL,
          description TEXT,

          task_date DATE,
          task_time TIME,

          category TEXT NOT NULL DEFAULT 'today',

          status TEXT NOT NULL DEFAULT 'pending',
          priority TEXT NOT NULL DEFAULT 'medium',

          repeat_weekly BOOLEAN NOT NULL DEFAULT FALSE,

          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

          CONSTRAINT valid_task_status
            CHECK (
              status IN (
                'pending',
                'in_progress',
                'completed',
                'cancelled'
              )
            ),

          CONSTRAINT valid_task_priority
            CHECK (
              priority IN (
                'low',
                'medium',
                'high',
                'urgent'
              )
            )
        );
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_life_admin_tasks_date
        ON ${TABLE_NAME} (task_date);
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_life_admin_tasks_status
        ON ${TABLE_NAME} (status);
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_life_admin_tasks_category
        ON ${TABLE_NAME} (category);
      `);

      initialized = true;
    })().catch((error) => {
      initializationPromise = null;
      throw error;
    });

    return initializationPromise;
  }

  async function createTask(taskData) {
    await initialize();

    const task = normalizeTask(taskData);

    const result = await pool.query(
      `
        INSERT INTO ${TABLE_NAME} (
          title,
          description,
          task_date,
          task_time,
          category,
          status,
          priority,
          repeat_weekly
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING
          id,
          title,
          description,
          task_date::text AS date,
          task_time::text AS time,
          category,
          status,
          priority,
          repeat_weekly AS "repeatWeekly",
          created_at AS "createdAt",
          updated_at AS "updatedAt";
      `,
      [
        task.title,
        task.description,
        task.date,
        task.time,
        task.category,
        task.status,
        task.priority,
        task.repeatWeekly
      ]
    );

    return formatRow(result.rows[0]);
  }

  async function getTask(taskId) {
    await initialize();

    if (!taskId) {
      throw new Error('Task ID is required.');
    }

    const result = await pool.query(
      `
        SELECT
          id,
          title,
          description,
          task_date::text AS date,
          task_time::text AS time,
          category,
          status,
          priority,
          repeat_weekly AS "repeatWeekly",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM ${TABLE_NAME}
        WHERE id = $1;
      `,
      [taskId]
    );

    return formatRow(result.rows[0]);
  }

  async function listTasks(options = {}) {
    await initialize();

    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Task list options must be an object.');
    }

    const conditions = [];
    const values = [];

    if (options.status) {
      if (!ALLOWED_STATUSES.has(options.status)) {
        throw new Error('Invalid task status filter.');
      }

      values.push(options.status);
      conditions.push(`status = $${values.length}`);
    }

    if (options.category) {
      values.push(options.category);
      conditions.push(`category = $${values.length}`);
    }

    if (Object.prototype.hasOwnProperty.call(options, 'date')) {
      const date = normalizeDateString(options.date);

      if (date === null) {
        conditions.push('task_date IS NULL');
      } else {
        values.push(date);
        conditions.push(`task_date = $${values.length}`);
      }
    }

    const whereClause = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const result = await pool.query(
      `
        SELECT
          id,
          title,
          description,
          task_date::text AS date,
          task_time::text AS time,
          category,
          status,
          priority,
          repeat_weekly AS "repeatWeekly",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM ${TABLE_NAME}
        ${whereClause}
        ORDER BY
          CASE priority
            WHEN 'urgent' THEN 1
            WHEN 'high' THEN 2
            WHEN 'medium' THEN 3
            ELSE 4
          END,
          task_date ASC NULLS LAST,
          task_time ASC NULLS LAST,
          created_at DESC;
      `,
      values
    );

    return result.rows.map(formatRow);
  }

  async function updateTask(taskId, updates = {}) {
    await initialize();

    if (!taskId) {
      throw new Error('Task ID is required.');
    }

    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new Error('Task updates must be an object.');
    }

    const existing = await getTask(taskId);

    if (!existing) {
      return null;
    }

    const merged = {
      ...existing,
      ...updates
    };

    // Resolve date aliases explicitly so an update using dueDate
    // or due_date cannot be hidden by the old existing.date value.
    const dateUpdate = getOwnValue(updates, DATE_KEYS);

    if (dateUpdate.found) {
      merged.date = dateUpdate.value;
    }

    // Apply the same compatibility rule to time aliases.
    const timeUpdate = getOwnValue(updates, TIME_KEYS);

    if (timeUpdate.found) {
      merged.time = timeUpdate.value;
    }

    const task = normalizeTask(merged);

    const result = await pool.query(
      `
        UPDATE ${TABLE_NAME}
        SET
          title = $1,
          description = $2,
          task_date = $3,
          task_time = $4,
          category = $5,
          status = $6,
          priority = $7,
          repeat_weekly = $8,
          updated_at = NOW()
        WHERE id = $9
        RETURNING
          id,
          title,
          description,
          task_date::text AS date,
          task_time::text AS time,
          category,
          status,
          priority,
          repeat_weekly AS "repeatWeekly",
          created_at AS "createdAt",
          updated_at AS "updatedAt";
      `,
      [
        task.title,
        task.description,
        task.date,
        task.time,
        task.category,
        task.status,
        task.priority,
        task.repeatWeekly,
        taskId
      ]
    );

    return formatRow(result.rows[0]);
  }

  async function deleteTask(taskId) {
    await initialize();

    if (!taskId) {
      throw new Error('Task ID is required.');
    }

    const result = await pool.query(
      `
        DELETE FROM ${TABLE_NAME}
        WHERE id = $1
        RETURNING id;
      `,
      [taskId]
    );

    return result.rowCount > 0;
  }

  async function close() {
    if (!closePromise) {
      initialized = false;
      closePromise = pool.end();
    }

    await closePromise;
  }

  return {
    initialize,
    createTask,
    getTask,
    listTasks,
    updateTask,
    deleteTask,
    close
  };
}

module.exports = {
  createStorage
};
