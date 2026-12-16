const MAX_MARKDOWN_BYTES = 120000;
const MAX_TASKS_PER_WEEK = 50;
const REQUIRED_TOP_KEYS = ['schema_version', 'week_id', 'tasks'];
const REQUIRED_TASK_KEYS = ['id', 'title', 'owner', 'reviewer', 'review_due', 'description', 'acceptance'];
const OPTIONAL_TASK_KEYS = ['track'];
const ALLOWED_TASK_KEYS = [...REQUIRED_TASK_KEYS, ...OPTIONAL_TASK_KEYS];
const VALID_TRACKS = ['frontend', 'backend', 'lead'];

/**
 * Detect duplicate keys anywhere in a JSON string using a lightweight scanner.
 * Returns the first duplicate key path found, or null if none.
 */
function findDuplicateJsonKey(jsonText) {
  let i = 0;
  const n = jsonText.length;

  function skipWs() {
    while (i < n && /\s/.test(jsonText[i])) i++;
  }

  function readString() {
    if (jsonText[i] !== '"') return null;
    i++;
    let out = '';
    while (i < n) {
      const ch = jsonText[i++];
      if (ch === '"') return out;
      if (ch === '\\') {
        if (i >= n) return null;
        const esc = jsonText[i++];
        if (esc === 'u') {
          const hex = jsonText.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += esc;
        }
      } else {
        out += ch;
      }
    }
    return null;
  }

  function scanValue() {
    skipWs();
    if (i >= n) return null;
    const ch = jsonText[i];
    if (ch === '{') {
      i++;
      skipWs();
      const seen = new Set();
      if (jsonText[i] === '}') {
        i++;
        return null;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (key === null) return null;
        if (seen.has(key)) return key;
        seen.add(key);
        skipWs();
        if (jsonText[i] !== ':') return null;
        i++;
        const dup = scanValue();
        if (dup !== null) return dup;
        skipWs();
        if (jsonText[i] === ',') {
          i++;
          continue;
        }
        if (jsonText[i] === '}') {
          i++;
          return null;
        }
        return null;
      }
      return null;
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (jsonText[i] === ']') {
        i++;
        return null;
      }
      while (i < n) {
        const dup = scanValue();
        if (dup !== null) return dup;
        skipWs();
        if (jsonText[i] === ',') {
          i++;
          continue;
        }
        if (jsonText[i] === ']') {
          i++;
          return null;
        }
        return null;
      }
      return null;
    }
    if (ch === '"') {
      readString();
      return null;
    }
    while (i < n && !/[,\]\}\s]/.test(jsonText[i])) i++;
    return null;
  }

  return scanValue();
}

function isValidIsoCalendarDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Parse and strictly validate a weekly Markdown plan containing one ```frontier-plan``` JSON block.
 * @param {string} markdown
 * @returns {{ ok: true, plan: object } | { ok: false, errors: Array<{ cardIndex?: number, taskId?: string, field: string, message: string }> }}
 */
export function parsePlan(markdown) {
  const errors = [];
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { ok: false, errors: [{ field: 'markdown', message: 'Weekly plan markdown cannot be empty.' }] };
  }
  if (markdown.length > MAX_MARKDOWN_BYTES) {
    return { ok: false, errors: [{ field: 'markdown', message: `Markdown exceeds maximum size (${MAX_MARKDOWN_BYTES} chars).` }] };
  }

  const fenceRegex = /```frontier-plan[ \t]*\r?\n([\s\S]*?)\r?\n```/g;
  const matches = [...markdown.matchAll(fenceRegex)];
  if (matches.length === 0) {
    return { ok: false, errors: [{ field: 'frontier-plan', message: 'Missing fenced ```frontier-plan``` JSON block.' }] };
  }
  if (matches.length > 1) {
    return { ok: false, errors: [{ field: 'frontier-plan', message: `Expected exactly 1 frontier-plan block, found ${matches.length}.` }] };
  }

  const rawJson = matches[0][1].trim();
  const dupKey = findDuplicateJsonKey(rawJson);
  if (dupKey !== null) {
    return { ok: false, errors: [{ field: dupKey, message: `Duplicate JSON key "${dupKey}" is not allowed.` }] };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { ok: false, errors: [{ field: 'frontier-plan', message: `Invalid JSON: ${err.message}` }] };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: [{ field: 'frontier-plan', message: 'frontier-plan root must be a JSON object.' }] };
  }

  const topKeys = Object.keys(parsed);
  for (const k of REQUIRED_TOP_KEYS) {
    if (!topKeys.includes(k)) errors.push({ field: k, message: `Missing required top-level field "${k}".` });
  }
  for (const k of topKeys) {
    if (!REQUIRED_TOP_KEYS.includes(k)) errors.push({ field: k, message: `Unexpected top-level field "${k}".` });
  }

  if (parsed.schema_version !== 1) {
    errors.push({ field: 'schema_version', message: 'schema_version must be integer 1.' });
  }
  const weekId = typeof parsed.week_id === 'string' ? parsed.week_id.trim() : '';
  if (!/^\d{4}-w\d{2}$/i.test(weekId)) {
    errors.push({ field: 'week_id', message: 'week_id must be a string formatted like "2026-w01".' });
  }

  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
    errors.push({ field: 'tasks', message: 'tasks must be a non-empty array.' });
    return { ok: false, errors };
  }
  if (parsed.tasks.length > MAX_TASKS_PER_WEEK) {
    errors.push({ field: 'tasks', message: `tasks exceeds maximum of ${MAX_TASKS_PER_WEEK} cards per week.` });
    return { ok: false, errors };
  }

  const seenIds = new Set();
  const normalizedTasks = [];

  parsed.tasks.forEach((t, idx) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push({ cardIndex: idx, field: 'task', message: 'Task entry must be an object.' });
      return;
    }
    const keys = Object.keys(t);
    for (const req of REQUIRED_TASK_KEYS) {
      if (!keys.includes(req)) {
        errors.push({ cardIndex: idx, taskId: String(t.id || ''), field: req, message: `Missing required field "${req}".` });
      }
    }
    for (const k of keys) {
      if (!ALLOWED_TASK_KEYS.includes(k)) {
        errors.push({ cardIndex: idx, taskId: String(t.id || ''), field: k, message: `Unexpected field "${k}".` });
      }
    }

    const id = typeof t.id === 'string' ? t.id.trim() : '';
    if (!id) {
      errors.push({ cardIndex: idx, field: 'id', message: 'Task id must be a non-empty string.' });
    } else if (seenIds.has(id)) {
      errors.push({ cardIndex: idx, taskId: id, field: 'id', message: `Duplicate task id "${id}" in week.` });
    } else {
      seenIds.add(id);
    }

    const title = typeof t.title === 'string' ? t.title.trim() : '';
    if (!title) errors.push({ cardIndex: idx, taskId: id, field: 'title', message: 'title must be a non-empty string.' });

    const owner = typeof t.owner === 'string' ? t.owner.trim() : '';
    if (!owner) errors.push({ cardIndex: idx, taskId: id, field: 'owner', message: 'owner must be a non-empty string.' });

    const reviewer = typeof t.reviewer === 'string' ? t.reviewer.trim() : '';
    if (!reviewer) errors.push({ cardIndex: idx, taskId: id, field: 'reviewer', message: 'reviewer must be a non-empty string.' });

    if (owner && reviewer && owner.toLowerCase() === reviewer.toLowerCase()) {
      errors.push({ cardIndex: idx, taskId: id, field: 'reviewer', message: 'owner and reviewer cannot be the same person.' });
    }

    const reviewDue = typeof t.review_due === 'string' ? t.review_due.trim() : '';
    if (!isValidIsoCalendarDate(reviewDue)) {
      errors.push({ cardIndex: idx, taskId: id, field: 'review_due', message: 'review_due must be a valid ISO date (YYYY-MM-DD).' });
    }

    const description = typeof t.description === 'string' ? t.description.trim() : '';
    if (!description) errors.push({ cardIndex: idx, taskId: id, field: 'description', message: 'description must be a non-empty string.' });

    let acceptance = [];
    if (!Array.isArray(t.acceptance) || t.acceptance.length === 0) {
      errors.push({ cardIndex: idx, taskId: id, field: 'acceptance', message: 'acceptance must be a non-empty array of strings.' });
    } else {
      acceptance = t.acceptance.map(a => (typeof a === 'string' ? a.trim() : ''));
      if (acceptance.some(a => !a)) {
        errors.push({ cardIndex: idx, taskId: id, field: 'acceptance', message: 'Every acceptance item must be a non-empty string.' });
      }
    }

    let track = null;
    if (keys.includes('track')) {
      track = typeof t.track === 'string' ? t.track.trim().toLowerCase() : '';
      if (!VALID_TRACKS.includes(track)) {
        errors.push({ cardIndex: idx, taskId: id, field: 'track', message: 'track must be one of: frontend, backend, lead.' });
      }
    }

    normalizedTasks.push({
      id,
      title,
      owner,
      reviewer,
      review_due: reviewDue,
      description,
      acceptance,
      ...(track ? { track } : {})
    });
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    plan: {
      schema_version: 1,
      week_id: weekId.toLowerCase(),
      tasks: normalizedTasks
    }
  };
}
