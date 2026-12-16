export const PLAN_LIMITS = Object.freeze({
  MAX_MARKDOWN_BYTES: 128 * 1024,
  MAX_PLAN_JSON_BYTES: 64 * 1024,
  MAX_TASKS: 50,
  MAX_ACCEPTANCE_ITEMS: 20,
  MAX_ID_LENGTH: 64,
  MAX_TEXT_LENGTH: 2000,
  MAX_JSON_DEPTH: 16
});

const REQUIRED_ROOT_KEYS = ['schema_version', 'week_id', 'tasks'];
const REQUIRED_TASK_KEYS = ['id', 'title', 'owner', 'reviewer', 'review_due', 'description', 'acceptance'];
const ROOT_KEY_SET = new Set(REQUIRED_ROOT_KEYS);
const TASK_KEY_SET = new Set(REQUIRED_TASK_KEYS);

const utf8Encoder = new TextEncoder();

function makeError(field, message, extra = {}) {
  const err = { field, message };
  if (extra.taskIndex !== undefined) {
    err.taskIndex = extra.taskIndex;
    err.cardIndex = extra.taskIndex;
  }
  if (extra.taskId !== undefined) err.taskId = extra.taskId;
  return err;
}

/**
 * Extracts fenced `frontier-plan` blocks from Markdown using a line state machine.
 * Ignores nested code fences inside non-frontier-plan blocks.
 */
function extractFrontierPlanBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let activeFence = null; // { char, len, isPlan, lines }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!activeFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})([^\r\n]*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2].trim();
        // CommonMark: backtick info strings cannot contain backticks
        if (marker[0] === '`' && info.includes('`')) continue;
        const lang = info.split(/\s+/)[0] || '';
        activeFence = {
          char: marker[0],
          len: marker.length,
          isPlan: lang === 'frontier-plan',
          lines: []
        };
      }
      continue;
    }

    const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.len) {
      if (activeFence.isPlan) {
        blocks.push(activeFence.lines.join('\n'));
      }
      activeFence = null;
      continue;
    }

    if (activeFence.isPlan) {
      activeFence.lines.push(line);
    }
  }

  if (activeFence && activeFence.isPlan) {
    return { blocks, unclosed: true };
  }
  return { blocks, unclosed: false };
}

/**
 * Strict RFC 8259 JSON parser that rejects duplicate object keys and records exact paths.
 */
function parseJsonStrict(source) {
  let pos = 0;
  const len = source.length;
  const duplicateErrors = [];

  function skipWs() {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0A || ch === 0x0D) {
        pos++;
      } else {
        break;
      }
    }
  }

  function syntaxError(msg) {
    const err = new Error(`${msg} at character ${pos}`);
    err.isJsonSyntaxError = true;
    return err;
  }

  function parseString() {
    if (source[pos] !== '"') throw syntaxError('Expected string');
    pos++;
    let out = '';
    while (pos < len) {
      const ch = source[pos];
      if (ch === '"') {
        pos++;
        return out;
      }
      const code = source.charCodeAt(pos);
      if (code < 0x20) {
        throw syntaxError('Unescaped control character in string');
      }
      if (ch === '\\') {
        pos++;
        if (pos >= len) throw syntaxError('Unterminated escape sequence');
        const esc = source[pos++];
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = source.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw syntaxError('Invalid unicode escape');
            }
            out += String.fromCharCode(parseInt(hex, 16));
            pos += 4;
            break;
          }
          default:
            throw syntaxError(`Invalid escape character "\\${esc}"`);
        }
      } else {
        out += ch;
        pos++;
      }
    }
    throw syntaxError('Unterminated string');
  }

  function parseNumber() {
    const start = pos;
    if (source[pos] === '-') pos++;
    if (pos >= len) throw syntaxError('Invalid number');
    if (source[pos] === '0') {
      pos++;
    } else if (source[pos] >= '1' && source[pos] <= '9') {
      while (pos < len && source[pos] >= '0' && source[pos] <= '9') pos++;
    } else {
      throw syntaxError('Invalid number');
    }
    if (source[pos] === '.') {
      pos++;
      if (pos >= len || source[pos] < '0' || source[pos] > '9') {
        throw syntaxError('Invalid decimal fraction');
      }
      while (pos < len && source[pos] >= '0' && source[pos] <= '9') pos++;
    }
    if (source[pos] === 'e' || source[pos] === 'E') {
      pos++;
      if (source[pos] === '+' || source[pos] === '-') pos++;
      if (pos >= len || source[pos] < '0' || source[pos] > '9') {
        throw syntaxError('Invalid exponent');
      }
      while (pos < len && source[pos] >= '0' && source[pos] <= '9') pos++;
    }
    const num = Number(source.slice(start, pos));
    if (!Number.isFinite(num)) throw syntaxError('Number out of range');
    return num;
  }

  function parseValue(path, depth) {
    if (depth > PLAN_LIMITS.MAX_JSON_DEPTH) {
      throw syntaxError('Maximum JSON nesting depth exceeded');
    }
    skipWs();
    if (pos >= len) throw syntaxError('Unexpected end of JSON input');
    const ch = source[pos];
    if (ch === '{') return parseObject(path, depth);
    if (ch === '[') return parseArray(path, depth);
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (source.startsWith('true', pos)) { pos += 4; return true; }
    if (source.startsWith('false', pos)) { pos += 5; return false; }
    if (source.startsWith('null', pos)) { pos += 4; return null; }
    throw syntaxError(`Unexpected token "${ch}"`);
  }

  function parseArray(path, depth) {
    pos++; // '['
    const arr = [];
    skipWs();
    if (source[pos] === ']') {
      pos++;
      return arr;
    }
    let idx = 0;
    while (true) {
      const elemPath = `${path}[${idx}]`;
      arr.push(parseValue(elemPath, depth + 1));
      idx++;
      skipWs();
      if (source[pos] === ',') {
        pos++;
        continue;
      }
      if (source[pos] === ']') {
        pos++;
        return arr;
      }
      throw syntaxError('Expected "," or "]" in array');
    }
  }

  function parseObject(path, depth) {
    pos++; // '{'
    const obj = Object.create(null);
    const seenKeys = new Set();
    skipWs();
    if (source[pos] === '}') {
      pos++;
      return obj;
    }
    while (true) {
      skipWs();
      if (source[pos] !== '"') throw syntaxError('Expected object key string');
      const key = parseString();
      const propPath = path ? `${path}.${key}` : key;
      if (seenKeys.has(key)) {
        duplicateErrors.push(makeError(propPath, `Duplicate JSON key "${key}"`));
      } else {
        seenKeys.add(key);
      }
      skipWs();
      if (source[pos] !== ':') throw syntaxError('Expected ":" after object key');
      pos++;
      obj[key] = parseValue(propPath, depth + 1);
      skipWs();
      if (source[pos] === ',') {
        pos++;
        continue;
      }
      if (source[pos] === '}') {
        pos++;
        return obj;
      }
      throw syntaxError('Expected "," or "}" in object');
    }
  }

  const value = parseValue('', 0);
  skipWs();
  if (pos !== len) {
    throw syntaxError('Unexpected trailing characters after JSON');
  }
  return { value, duplicateErrors };
}

/**
 * Validates an ISO calendar date string (YYYY-MM-DD) and verifies calendar validity.
 */
export function isValidIsoCalendarDate(dateStr) {
  if (typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  // Validate exact Gregorian calendar date; Asia/Kolkata has no DST or date gap for noon UTC.
  const utc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return false;
  }
  const istFormatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(utc);
  return istFormatted === trimmed;
}

function validateNonEmptyString(val, field, maxLen, errors, extra = {}) {
  if (typeof val !== 'string') {
    errors.push(makeError(field, `${field} must be a string`, extra));
    return null;
  }
  const trimmed = val.trim();
  if (!trimmed) {
    errors.push(makeError(field, `${field} must be a nonempty string`, extra));
    return null;
  }
  if (trimmed.length > maxLen) {
    errors.push(makeError(field, `${field} exceeds maximum length of ${maxLen} characters`, extra));
    return null;
  }
  return trimmed;
}

/**
 * Parses and structurally validates a weekly Markdown document containing exactly one
 * fenced `frontier-plan` JSON block. Pure function (no DB or network dependencies).
 */
export function parsePlan(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('markdown', 'Markdown input must be a nonempty string')]
    };
  }

  const mdBytes = utf8Encoder.encode(markdown).byteLength;
  if (mdBytes > PLAN_LIMITS.MAX_MARKDOWN_BYTES) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('markdown', `Markdown input exceeds ${PLAN_LIMITS.MAX_MARKDOWN_BYTES} bytes limit`)]
    };
  }

  const { blocks, unclosed } = extractFrontierPlanBlocks(markdown);
  if (unclosed) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('fence', 'Unclosed frontier-plan code block')]
    };
  }
  if (blocks.length === 0) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('fence', 'Missing ```frontier-plan code block')]
    };
  }
  if (blocks.length > 1) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('fence', `Expected exactly 1 frontier-plan code block, found ${blocks.length}`)]
    };
  }

  const rawJson = blocks[0];
  const jsonBytes = utf8Encoder.encode(rawJson).byteLength;
  if (jsonBytes > PLAN_LIMITS.MAX_PLAN_JSON_BYTES) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('json', `Plan JSON exceeds ${PLAN_LIMITS.MAX_PLAN_JSON_BYTES} bytes limit`)]
    };
  }

  let parsed;
  try {
    parsed = parseJsonStrict(rawJson);
  } catch (err) {
    return {
      ok: false,
      plan: null,
      errors: [makeError('json', `Invalid JSON: ${err.message}`)]
    };
  }

  const errors = [...parsed.duplicateErrors];
  const root = parsed.value;

  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    errors.push(makeError('root', 'Plan JSON root must be a JSON object'));
    return { ok: false, plan: null, errors };
  }

  for (const key of Object.keys(root)) {
    if (!ROOT_KEY_SET.has(key)) {
      errors.push(makeError(key, `Unexpected top-level field "${key}"`));
    }
  }

  for (const reqKey of REQUIRED_ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(root, reqKey)) {
      errors.push(makeError(reqKey, `Missing required top-level field "${reqKey}"`));
    }
  }

  if (Object.prototype.hasOwnProperty.call(root, 'schema_version')) {
    if (typeof root.schema_version !== 'number' || !Number.isInteger(root.schema_version) || root.schema_version !== 1) {
      errors.push(makeError('schema_version', 'schema_version must be integer 1'));
    }
  }

  let cleanWeekId = null;
  if (Object.prototype.hasOwnProperty.call(root, 'week_id')) {
    const trimmedWeekId = validateNonEmptyString(root.week_id, 'week_id', 32, errors);
    if (trimmedWeekId !== null) {
      if (!/^\d{4}-w(?:0[1-9]|[1-4]\d|5[0-3])$/i.test(trimmedWeekId)) {
        errors.push(makeError('week_id', 'week_id must follow ISO week format YYYY-wWW (e.g. "2026-w01")'));
      } else {
        cleanWeekId = trimmedWeekId;
      }
    }
  }

  const normalizedTasks = [];
  if (Object.prototype.hasOwnProperty.call(root, 'tasks')) {
    if (!Array.isArray(root.tasks)) {
      errors.push(makeError('tasks', 'tasks must be a nonempty array'));
    } else if (root.tasks.length === 0) {
      errors.push(makeError('tasks', 'tasks array must not be empty'));
    } else if (root.tasks.length > PLAN_LIMITS.MAX_TASKS) {
      errors.push(makeError('tasks', `tasks array exceeds maximum of ${PLAN_LIMITS.MAX_TASKS} items`));
    } else {
      const seenIds = new Set();

      for (let i = 0; i < root.tasks.length; i++) {
        const rawTask = root.tasks[i];
        const prefix = `tasks[${i}]`;
        const rawTaskId = rawTask && typeof rawTask === 'object' && typeof rawTask.id === 'string'
          ? rawTask.id.trim() || null
          : null;
        const extraBase = { taskIndex: i, taskId: rawTaskId };

        if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) {
          errors.push(makeError(prefix, `${prefix} must be a JSON object`, extraBase));
          continue;
        }

        for (const key of Object.keys(rawTask)) {
          if (!TASK_KEY_SET.has(key)) {
            errors.push(makeError(`${prefix}.${key}`, `Unexpected field "${key}" in task card`, extraBase));
          }
        }

        for (const reqKey of REQUIRED_TASK_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(rawTask, reqKey)) {
            errors.push(makeError(`${prefix}.${reqKey}`, `Missing required field "${reqKey}"`, extraBase));
          }
        }

        const cleanId = Object.prototype.hasOwnProperty.call(rawTask, 'id')
          ? validateNonEmptyString(rawTask.id, `${prefix}.id`, PLAN_LIMITS.MAX_ID_LENGTH, errors, extraBase)
          : null;
        if (cleanId !== null) {
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(cleanId)) {
            errors.push(makeError(`${prefix}.id`, 'Task id must contain only letters, digits, ".", "_", or "-"', extraBase));
          } else if (seenIds.has(cleanId)) {
            errors.push(makeError(`${prefix}.id`, `Duplicate task id "${cleanId}" within week`, extraBase));
          } else {
            seenIds.add(cleanId);
          }
        }

        const cardExtra = { taskIndex: i, taskId: cleanId || rawTaskId };
        const cleanTitle = Object.prototype.hasOwnProperty.call(rawTask, 'title')
          ? validateNonEmptyString(rawTask.title, `${prefix}.title`, PLAN_LIMITS.MAX_TEXT_LENGTH, errors, cardExtra)
          : null;
        const cleanOwner = Object.prototype.hasOwnProperty.call(rawTask, 'owner')
          ? validateNonEmptyString(rawTask.owner, `${prefix}.owner`, PLAN_LIMITS.MAX_TEXT_LENGTH, errors, cardExtra)
          : null;
        const cleanReviewer = Object.prototype.hasOwnProperty.call(rawTask, 'reviewer')
          ? validateNonEmptyString(rawTask.reviewer, `${prefix}.reviewer`, PLAN_LIMITS.MAX_TEXT_LENGTH, errors, cardExtra)
          : null;
        const cleanDescription = Object.prototype.hasOwnProperty.call(rawTask, 'description')
          ? validateNonEmptyString(rawTask.description, `${prefix}.description`, PLAN_LIMITS.MAX_TEXT_LENGTH, errors, cardExtra)
          : null;

        if (cleanOwner !== null && cleanReviewer !== null && cleanOwner.toLowerCase() === cleanReviewer.toLowerCase()) {
          errors.push(makeError(`${prefix}.reviewer`, 'owner and reviewer must be different people (self-review is not allowed)', cardExtra));
        }

        let cleanReviewDue = null;
        if (Object.prototype.hasOwnProperty.call(rawTask, 'review_due')) {
          const trimmedDue = validateNonEmptyString(rawTask.review_due, `${prefix}.review_due`, 32, errors, cardExtra);
          if (trimmedDue !== null) {
            if (!isValidIsoCalendarDate(trimmedDue)) {
              errors.push(makeError(`${prefix}.review_due`, `review_due "${trimmedDue}" must be a valid YYYY-MM-DD calendar date in Asia/Kolkata`, cardExtra));
            } else {
              cleanReviewDue = trimmedDue;
            }
          }
        }

        const cleanAcceptance = [];
        if (Object.prototype.hasOwnProperty.call(rawTask, 'acceptance')) {
          if (!Array.isArray(rawTask.acceptance)) {
            errors.push(makeError(`${prefix}.acceptance`, 'acceptance must be a nonempty array of nonempty strings', cardExtra));
          } else if (rawTask.acceptance.length === 0) {
            errors.push(makeError(`${prefix}.acceptance`, 'acceptance must contain at least one criterion', cardExtra));
          } else if (rawTask.acceptance.length > PLAN_LIMITS.MAX_ACCEPTANCE_ITEMS) {
            errors.push(makeError(`${prefix}.acceptance`, `acceptance exceeds maximum of ${PLAN_LIMITS.MAX_ACCEPTANCE_ITEMS} items`, cardExtra));
          } else {
            for (let j = 0; j < rawTask.acceptance.length; j++) {
              const item = validateNonEmptyString(
                rawTask.acceptance[j],
                `${prefix}.acceptance[${j}]`,
                PLAN_LIMITS.MAX_TEXT_LENGTH,
                errors,
                cardExtra
              );
              if (item !== null) cleanAcceptance.push(item);
            }
          }
        }

        normalizedTasks.push({
          id: cleanId,
          title: cleanTitle,
          owner: cleanOwner,
          reviewer: cleanReviewer,
          review_due: cleanReviewDue,
          description: cleanDescription,
          acceptance: cleanAcceptance
        });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, plan: null, errors };
  }

  return {
    ok: true,
    plan: {
      schema_version: 1,
      week_id: cleanWeekId.toLowerCase(),
      tasks: normalizedTasks
    },
    errors: []
  };
}

/**
 * Resolves parsed task `owner` and `reviewer` names against workspace members.
 * Exact matching after trimming (no fuzzy guessing). Rejects unknown, ambiguous,
 * inactive members, and resolved self-review (same member id).
 */
export function resolvePlanIdentities(plan, members = []) {
  if (!plan || !Array.isArray(plan.tasks)) {
    return {
      ok: false,
      tasks: null,
      errors: [makeError('plan', 'A valid parsed plan is required before resolving member identities')]
    };
  }
  if (!Array.isArray(members)) {
    return {
      ok: false,
      tasks: null,
      errors: [makeError('members', 'Members list must be an array')]
    };
  }

  const activeMembers = members.filter(m => Number(m.is_allowed) === 1);
  const inactiveMembers = members.filter(m => Number(m.is_allowed) !== 1);

  function matchMember(rawName, membersList) {
    const trimmed = String(rawName || '').trim();
    return membersList.filter(m => {
      const mName = typeof m.name === 'string' ? m.name.trim() : '';
      const mHandle = typeof m.handle === 'string' ? m.handle.trim() : '';
      return trimmed === mName || trimmed === mHandle;
    });
  }

  function resolveField(rawName, field, taskIndex, taskId) {
    const activeMatches = matchMember(rawName, activeMembers);
    if (activeMatches.length === 1) {
      return activeMatches[0];
    }
    if (activeMatches.length > 1) {
      errors.push(makeError(field, `Ambiguous member "${rawName}" matches ${activeMatches.length} active accounts`, { taskIndex, taskId }));
      return null;
    }
    const inactiveMatches = matchMember(rawName, inactiveMembers);
    if (inactiveMatches.length > 0) {
      errors.push(makeError(field, `Member "${rawName}" is inactive (not allowed)`, { taskIndex, taskId }));
      return null;
    }
    errors.push(makeError(field, `Unknown member "${rawName}"`, { taskIndex, taskId }));
    return null;
  }

  const errors = [];
  const resolvedTasks = [];

  for (let i = 0; i < plan.tasks.length; i++) {
    const task = plan.tasks[i];
    const ownerMember = resolveField(task.owner, `tasks[${i}].owner`, i, task.id);
    const reviewerMember = resolveField(task.reviewer, `tasks[${i}].reviewer`, i, task.id);

    if (ownerMember && reviewerMember && ownerMember.id === reviewerMember.id) {
      errors.push(makeError(`tasks[${i}].reviewer`, 'owner and reviewer resolve to the same active member (self-review is not allowed)', {
        taskIndex: i,
        taskId: task.id
      }));
    }

    resolvedTasks.push({
      ...task,
      owner_id: ownerMember ? ownerMember.id : null,
      reviewer_id: reviewerMember ? reviewerMember.id : null
    });
  }

  if (errors.length > 0) {
    return { ok: false, tasks: null, errors };
  }

  return { ok: true, tasks: resolvedTasks, errors: [] };
}
