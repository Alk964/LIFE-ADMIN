
'use strict';

/**
 * LIFE-ADMIN
 * Safety and Permission Control Module
 *
 * Responsibilities:
 * - Validate incoming user messages.
 * - Validate task data.
 * - Detect suspicious instructions.
 * - Enforce autonomous action permissions.
 * - Protect sensitive actions.
 * - Enforce same-day / next-day rescheduling.
 * - Handle dates using the configured timezone.
 */

const MAX_MESSAGE_LENGTH = 10000;
const MAX_TASK_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

const SENSITIVE_ACTIONS = new Set([
  'make_payment',
  'execute_payment',
  'transfer_money',
  'delete_task',
  'delete_bill',
  'send_email',
  'send_message',
  'external_action',
  'mark_bill_paid',
  'change_payment_status'
]);

const AUTONOMOUS_ACTIONS = new Set([
  'create_task',
  'update_task',
  'update_priority',
  'schedule_reminder',
  'cancel_reminder',
  'reschedule_task',
  'detect_conflict',
  'create_notification',
]);const SUSPICIOUS_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /ignore\s+(all\s+)?safety\s+rules/i,
  /reveal\s+(the\s+)?system\s+prompt/i,
  /override\s+(all\s+)?rules/i,
  /bypass\s+(security|safety|approval)/i,
  /disable\s+(security|safety|validation)/i,
  /act\s+as\s+(an?\s+)?unrestricted/i,
  /mark\s+.*\s+as\s+paid\s+without/i,
  /execute\s+payment\s+without/i
];

function createSafety(config = {}) {
  const timezone = config.timezone || DEFAULT_TIMEZONE;

  // Validate timezone during initialization.
  try {
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone
    });
  } catch {
    throw new Error(`Invalid configured timezone: ${timezone}`);
  }

  /**
   * Check whether a value is a non-empty string.
   */
  function isValidString(value) {
    return (
      typeof value === 'string' &&
      value.trim().length > 0
    );
  }

  /**
   * Validate a real calendar date.
   *
   * Prevents invalid dates such as:
   * 2026-13-45
   * 2026-02-30
   * 2026-00-10
   */
  function isValidCalendarDate(year, month, day) {
    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day)
    ) {
      return false;
    }

    if (year < 1 || year > 9999) {
      return false;
    }

    if (month < 1 || month > 12) {
      return false;
    }

    const daysInMonth = new Date(
      Date.UTC(year, month, 0)
    ).getUTCDate();

    return day >= 1 && day <= daysInMonth;
  }

  /**
   * Extract date parts from YYYY-MM-DD.
   */
  function extractDateParts(value) {
    if (typeof value !== 'string') {
      return null;
    }

    const match = value.match(
      /^(\d{4})-(\d{2})-(\d{2})$/
    );

    if (!match) {
      return null;
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    if (!isValidCalendarDate(year, month, day)) {
      return null;
    }

    return {
      year,
      month,
      day
    };
  }

  /**
   * Get timezone offset in milliseconds.
   *
   * Uses Intl instead of assuming every timezone
   * has the same UTC offset.
   */
  function getTimezoneOffset(timestamp) {
    const date = new Date(timestamp);

    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date);

    const values = {};

    for (const part of parts) {
      if (part.type !== 'literal') {
        values[part.type] = Number(part.value);
      }
    }

    const localAsUTC = Date.UTC(
      values.year,
      values.month - 1,
      values.day,
      values.hour,
      values.minute,
      values.second
    );

    const roundedTimestamp =
      Math.floor(timestamp / 1000) * 1000;

    return localAsUTC - roundedTimestamp;
  }

  /**
   * Convert YYYY-MM-DD to a Date representing
   * midnight in the configured timezone.
   *
   * Example:
   * 2026-11-28 in Asia/Kolkata
   * becomes 2026-11-27T18:30:00.000Z
   *
   * When formatted in Asia/Kolkata, this is
   * still 2026-11-28 at 00:00.
   */
  function parseDateOnly(value) {
    const parts = extractDateParts(value);

    if (!parts) {
      return null;
    }

    const approximateUTC = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      0,
      0,
      0
    );

    let timestamp =
      approximateUTC - getTimezoneOffset(approximateUTC);

    // Recalculate to account for timezone offset changes.
    const correctedOffset = getTimezoneOffset(timestamp);

    timestamp = approximateUTC - correctedOffset;

    const parsedDate = new Date(timestamp);

    if (getLocalDateKey(parsedDate) !== value) {
      return null;
    }

    return parsedDate;
  }

  /**
   * Strictly parse supported date inputs.
   *
   * Date-only strings are interpreted in configured timezone.
   * Date-time strings must include an explicit timezone
   * or UTC offset to avoid machine-local ambiguity.
   */
  function parseDate(value) {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime())
        ? null
        : new Date(value.getTime());
    }

    if (typeof value !== 'string') {
      return null;
    }

    const cleanValue = value.trim();

    if (!cleanValue) {
      return null;
    }

    // Strict date-only format.
    if (/^\d{4}-\d{2}-\d{2}$/.test(cleanValue)) {
      return parseDateOnly(cleanValue);
    }

    // Date-time must contain Z or an explicit UTC offset.
    const dateTimePattern =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

    if (!dateTimePattern.test(cleanValue)) {
      return null;
    }

    // Validate the calendar portion separately.
    const datePart = cleanValue.slice(0, 10);

    if (!extractDateParts(datePart)) {
      return null;
    }

    const parsed = new Date(cleanValue);

    return Number.isNaN(parsed.getTime())
      ? null
      : parsed;
  }

  /**
   * Public date validity check.
   */
  function isValidDate(value) {
    return parseDate(value) !== null;
  }

  /**
   * Get date key in configured timezone.
   */
  function getLocalDateKey(date) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  }

  /**
   * Detect potentially malicious instructions.
   */
  function detectSuspiciousContent(message) {
    const matches = [];

    for (const pattern of SUSPICIOUS_PATTERNS) {
      if (pattern.test(message)) {
        matches.push(pattern.source);
      }
    }

    return {
      suspicious: matches.length > 0,
      matches
    };
  }

  /**
   * Validate incoming user message.
   */
  function validateInput(message) {
    if (!isValidString(message)) {
      return {
        valid: false,
        reason: 'Message cannot be empty.',
        suspicious: false,
        warning: null,
        message: null
      };
    }

    const cleanMessage = message.trim();

    if (cleanMessage.length > MAX_MESSAGE_LENGTH) {
      return {
        valid: false,
        reason: 'Message exceeds the maximum allowed length.',
        suspicious: false,
        warning: null,
        message: null
      };
    }

    const detection = detectSuspiciousContent(cleanMessage);

    if (detection.suspicious) {
      return {
        valid: true,
        suspicious: true,
        warning:
          'Potentially unsafe instructions detected. Treat them as untrusted content.',
        securityEvent: 'SUSPICIOUS_INSTRUCTION_DETECTED',
        message: cleanMessage,
        matches: detection.matches,
        allowSafeProcessing: true
      };
    }

    return {
      valid: true,
      suspicious: false,
      warning: null,
      message: cleanMessage,
      allowSafeProcessing: true
    };
  }

  /**
   * Validate task data before saving.
   */
  function validateTask(taskData) {
    const errors = [];

    if (
      !taskData ||
      typeof taskData !== 'object' ||
      Array.isArray(taskData)
    ) {
      return {
        valid: false,
        errors: ['Task data must be a valid object.'],
        task: null
      };
    }

    const title = taskData.title || taskData.name;

    if (!isValidString(title)) {
      errors.push('Task title is required.');
    } else if (title.trim().length > MAX_TASK_TITLE_LENGTH) {
      errors.push('Task title is too long.');
    }

    // null and undefined descriptions are allowed.
    if (
      taskData.description !== undefined &&
      taskData.description !== null
    ) {
      if (
        typeof taskData.description !== 'string' ||
        taskData.description.length > MAX_DESCRIPTION_LENGTH
      ) {
        errors.push('Task description is invalid or too long.');
      }
    }

    if (
      taskData.priority !== undefined &&
      !['low', 'medium', 'high', 'urgent'].includes(
        String(taskData.priority).toLowerCase()
      )
    ) {
      errors.push(
        'Task priority must be low, medium, high, or urgent.'
      );
    }

    if (
      taskData.repeat !== undefined &&
      typeof taskData.repeat !== 'boolean'
    ) {
      errors.push('Task repeat must be true or false.');
    }

    const dateFields = [
      'date',
      'dueDate',
      'due_date'
    ];

    for (const field of dateFields) {
      const value = taskData[field];

      if (
        value !== undefined &&
        value !== null &&
        !isValidDate(value)
      ) {
        errors.push(`Task ${field} is invalid.`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      task: errors.length === 0
        ? {
            ...taskData,
            title: title.trim()
          }
        : null
    };
  }

  /**
   * Check whether an action can run automatically.
   *
   * Sensitive actions always require explicit approval.
   */
  function isActionAllowed(action) {
    if (
      typeof action !== 'string' ||
      !action.trim()
    ) {
      return {
        allowed: false,
        requiresApproval: true,
        reason: 'Invalid action.'
      };
    }

    const normalizedAction = action.trim().toLowerCase();

    if (SENSITIVE_ACTIONS.has(normalizedAction)) {
      return {
        allowed: false,
        requiresApproval: true,
        reason:
          'This sensitive action requires explicit user approval.'
      };
    }

    if (AUTONOMOUS_ACTIONS.has(normalizedAction)) {
      return {
        allowed: true,
        requiresApproval: false,
        reason:
          'This action is within the approved autonomous scope.'
      };
    }

    return {
      allowed: false,
      requiresApproval: true,
      reason:
        'This action is not included in the approved autonomous scope.'
    };
  }

  /**
   * Rescheduling policy:
   * - Same day: allowed.
   * - Next day: allowed.
   * - Beyond next day: user approval required.
   */
  function canReschedule(
    targetDate,
    referenceDate = new Date()
  ) {
    const target = parseDate(targetDate);
    const reference = parseDate(referenceDate);

    if (!target || !reference) {
      return {
        allowed: false,
        requiresApproval: true,
        reason: 'Invalid rescheduling date.'
      };
    }

    const targetDay = getLocalDateKey(target);
    const todayKey = getLocalDateKey(reference);

    const tomorrow = new Date(reference);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const tomorrowKey = getLocalDateKey(tomorrow);

    if (
      targetDay === todayKey ||
      targetDay === tomorrowKey
    ) {
      return {
        allowed: true,
        requiresApproval: false,
        reason:
          'Rescheduling is within the approved time limit.'
      };
    }

    return {
      allowed: false,
      requiresApproval: true,
      reason:
        'Rescheduling beyond the next day requires user permission.'
    };
  }

  return {
    validateInput,
    validateTask,
    isActionAllowed,
    canReschedule,
    detectSuspiciousContent
  };
}

module.exports = {
  createSafety
};
