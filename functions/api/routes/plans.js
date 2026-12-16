import { jsonResponse, readJsonBody } from '../lib/http.js';
import { getAuthMember, isHostMember } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';
import { parsePlan } from '../lib/planParser.js';

function resolveExactMember(activeMembers, identifier) {
  const raw = String(identifier || '').trim();
  const clean = raw.replace(/^@/, '').toLowerCase();
  if (!clean) return { error: 'empty' };

  const exactMatches = activeMembers.filter(m =>
    (m.handle && m.handle.toLowerCase() === clean) ||
    (m.name && m.name.trim().toLowerCase() === raw.toLowerCase())
  );

  if (exactMatches.length === 1) return { member: exactMatches[0] };
  if (exactMatches.length > 1) return { error: 'ambiguous' };

  // Fallback: unique first-name match (only if exact handle/full-name didn't match)
  const firstNameMatches = activeMembers.filter(m => {
    const first = (m.name || '').trim().split(/\s+/)[0]?.toLowerCase();
    return first && first === clean;
  });
  if (firstNameMatches.length === 1) return { member: firstNameMatches[0] };
  if (firstNameMatches.length > 1) return { error: 'ambiguous' };

  return { error: 'unknown' };
}

async function evaluatePlanImport(env, markdown) {
  const parsed = parsePlan(markdown);
  if (!parsed.ok) {
    return { ok: false, status: 400, errors: parsed.errors };
  }

  const { week_id: weekId, tasks } = parsed.plan;
  const membersRes = await env.DB.prepare(
    'SELECT id, name, handle, team_track FROM members WHERE is_allowed = 1'
  ).all();
  const activeMembers = membersRes.results || [];

  const resolutionErrors = [];
  const resolvedCards = [];

  tasks.forEach((t, idx) => {
    const ownerRes = resolveExactMember(activeMembers, t.owner);
    if (ownerRes.error) {
      resolutionErrors.push({
        cardIndex: idx,
        taskId: t.id,
        field: 'owner',
        message: `Owner "${t.owner}" is ${ownerRes.error} among active members.`
      });
    }

    const revRes = resolveExactMember(activeMembers, t.reviewer);
    if (revRes.error) {
      resolutionErrors.push({
        cardIndex: idx,
        taskId: t.id,
        field: 'reviewer',
        message: `Reviewer "${t.reviewer}" is ${revRes.error} among active members.`
      });
    }

    if (ownerRes.member && revRes.member && ownerRes.member.id === revRes.member.id) {
      resolutionErrors.push({
        cardIndex: idx,
        taskId: t.id,
        field: 'reviewer',
        message: 'Owner and reviewer cannot resolve to the same active member.'
      });
    }

    if (ownerRes.member && revRes.member && ownerRes.member.id !== revRes.member.id) {
      const baselineObj = {
        id: t.id,
        title: t.title,
        owner_id: ownerRes.member.id,
        reviewer_id: revRes.member.id,
        review_due: t.review_due,
        description: t.description,
        acceptance: t.acceptance
      };
      resolvedCards.push({
        ...t,
        owner_member: ownerRes.member,
        reviewer_member: revRes.member,
        baseline_json: JSON.stringify(baselineObj),
        acceptance_json: JSON.stringify(t.acceptance)
      });
    }
  });

  if (resolutionErrors.length > 0) {
    return { ok: false, status: 400, errors: resolutionErrors };
  }

  const existingRes = await env.DB.prepare(
    'SELECT id, import_task_key, title, assignee_id, reviewer_id, deadline, description, acceptance_json, baseline_json, status FROM tasks WHERE import_week_id = ?'
  ).bind(weekId).all();

  const existingByKey = new Map();
  for (const row of (existingRes.results || [])) {
    existingByKey.set(row.import_task_key, row);
  }

  const cards = resolvedCards.map(card => {
    const existing = existingByKey.get(card.id);
    if (!existing) {
      return {
        state: 'new',
        id: card.id,
        title: card.title,
        owner: card.owner_member.name,
        owner_id: card.owner_member.id,
        reviewer: card.reviewer_member.name,
        reviewer_id: card.reviewer_member.id,
        review_due: card.review_due,
        description: card.description,
        acceptance: card.acceptance,
        track: ['frontend', 'backend', 'lead'].includes(card.owner_member.team_track) ? card.owner_member.team_track : 'backend',
        baseline_json: card.baseline_json,
        acceptance_json: card.acceptance_json
      };
    }

    const existingBaseline = existing.baseline_json || '';
    if (existingBaseline === card.baseline_json) {
      return {
        state: 'unchanged',
        existing_task_id: existing.id,
        existing_status: existing.status,
        id: card.id,
        title: card.title,
        owner: card.owner_member.name,
        reviewer: card.reviewer_member.name,
        review_due: card.review_due,
        acceptance: card.acceptance
      };
    }

    let oldParsed = null;
    try { oldParsed = JSON.parse(existingBaseline); } catch {}
    return {
      state: 'changed',
      existing_task_id: existing.id,
      id: card.id,
      title: card.title,
      owner: card.owner_member.name,
      reviewer: card.reviewer_member.name,
      review_due: card.review_due,
      old: oldParsed || {
        title: existing.title,
        review_due: existing.deadline,
        description: existing.description
      },
      proposed: {
        title: card.title,
        owner_id: card.owner_member.id,
        reviewer_id: card.reviewer_member.id,
        review_due: card.review_due,
        description: card.description,
        acceptance: card.acceptance
      }
    };
  });

  const summary = {
    new: cards.filter(c => c.state === 'new').length,
    unchanged: cards.filter(c => c.state === 'unchanged').length,
    changed: cards.filter(c => c.state === 'changed').length
  };

  return { ok: true, week_id: weekId, summary, cards };
}

export async function handlePlanRoutes(ctx) {
  const { request, env, pathname, method } = ctx;

  if (pathname === '/api/plans/import/preview' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !isHostMember(member)) {
      return jsonResponse({ error: 'Forbidden: Only Team Lead can preview weekly plan imports.' }, 403);
    }
    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;

    const evaluation = await evaluatePlanImport(env, parsedBody.data.markdown);
    if (!evaluation.ok) {
      return jsonResponse({ error: 'Plan validation failed.', errors: evaluation.errors }, evaluation.status);
    }
    return jsonResponse({
      week_id: evaluation.week_id,
      summary: evaluation.summary,
      cards: evaluation.cards
    });
  }

  if (pathname === '/api/plans/import/commit' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member || !isHostMember(member)) {
      return jsonResponse({ error: 'Forbidden: Only Team Lead can commit weekly plan imports.' }, 403);
    }
    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;

    const evaluation = await evaluatePlanImport(env, parsedBody.data.markdown);
    if (!evaluation.ok) {
      return jsonResponse({ error: 'Plan validation failed.', errors: evaluation.errors }, evaluation.status);
    }

    const changedCards = evaluation.cards.filter(c => c.state === 'changed');
    if (changedCards.length > 0) {
      return jsonResponse({
        error: 'Changed-card conflict: one or more existing imported cards were modified in the plan. Edit them deliberately in Tasks instead of overwriting.',
        code: 'IMPORT_CHANGED_CONFLICT',
        changed: changedCards
      }, 409);
    }

    const newCards = evaluation.cards.filter(c => c.state === 'new');
    if (newCards.length === 0) {
      return jsonResponse({
        success: true,
        week_id: evaluation.week_id,
        createdCount: 0,
        unchangedCount: evaluation.summary.unchanged,
        message: 'No new cards to import; existing progress preserved.'
      });
    }

    const statements = newCards.map(c =>
      env.DB.prepare(`
        INSERT INTO tasks (
          title, description, track, assignee_id, reviewer_id, status, deadline,
          deliverable_url, version, updated_at, import_week_id, import_task_key,
          acceptance_json, baseline_json
        ) VALUES (?, ?, ?, ?, ?, 'TODO', ?, NULL, 1, datetime('now'), ?, ?, ?, ?)
      `).bind(
        c.title,
        c.description,
        c.track,
        c.owner_id,
        c.reviewer_id,
        c.review_due,
        evaluation.week_id,
        c.id,
        c.acceptance_json,
        c.baseline_json
      )
    );

    try {
      await env.DB.batch(statements);
    } catch (err) {
      return jsonResponse({
        error: 'Concurrent import conflict: plan import rolled back atomically. Refresh and retry.',
        code: 'CONCURRENT_IMPORT_CONFLICT'
      }, 409);
    }

    await logAudit(
      env,
      member.handle,
      'PLAN_IMPORT_COMMIT',
      `week_${evaluation.week_id}`,
      `Imported ${newCards.length} tasks for ${evaluation.week_id} (${evaluation.summary.unchanged} unchanged)`
    );

    return jsonResponse({
      success: true,
      week_id: evaluation.week_id,
      createdCount: newCards.length,
      unchangedCount: evaluation.summary.unchanged,
      message: `Imported ${newCards.length} new task(s) for ${evaluation.week_id}.`
    }, 201);
  }

  if (pathname.match(/^\/api\/tasks\/\d+\/review$/) && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const taskId = parseInt(pathname.split('/')[3], 10);
    const parsedBody = await readJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;

    const { decision, notes, submission_version } = parsedBody.data;
    const normDecision = String(decision || '').toUpperCase();
    if (!['APPROVED', 'CHANGES_REQUESTED'].includes(normDecision)) {
      return jsonResponse({ error: 'Decision must be APPROVED or CHANGES_REQUESTED.' }, 400);
    }

    const task = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(taskId).first();
    if (!task) return jsonResponse({ error: 'Task not found' }, 404);
    if (!task.reviewer_id) {
      return jsonResponse({ error: 'This task does not use an assigned single reviewer.' }, 400);
    }
    if (task.reviewer_id !== member.id) {
      return jsonResponse({ error: 'Forbidden: Only the assigned reviewer can submit a verdict.' }, 403);
    }
    if (task.status !== 'REVIEW') {
      return jsonResponse({ error: 'Task must be in REVIEW status before a verdict can be submitted.' }, 400);
    }

    const expectedVersion = submission_version !== undefined ? parseInt(submission_version, 10) : task.version;
    if (expectedVersion !== task.version) {
      return jsonResponse({
        error: 'Stale submission: the owner updated this task since you opened it. Refresh before reviewing.',
        code: 'STALE_SUBMISSION'
      }, 409);
    }

    const cleanNotes = String(notes || '').trim();
    if (normDecision === 'CHANGES_REQUESTED' && !cleanNotes) {
      return jsonResponse({ error: 'Actionable review notes are required when requesting changes.' }, 400);
    }
    if (normDecision === 'APPROVED' && (!task.deliverable_url || !/^https?:\/\//i.test(task.deliverable_url))) {
      return jsonResponse({ error: 'Cannot approve without a valid http(s):// deliverable link on the task.' }, 400);
    }

    const nextStatus = normDecision === 'APPROVED' ? 'COMPLETED' : 'IN_PROGRESS';
    const batchRes = await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO task_review_decisions (task_id, reviewer_id, submission_version, artifact_url, decision, notes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(taskId, member.id, task.version, task.deliverable_url || null, normDecision, cleanNotes),
      env.DB.prepare(`
        UPDATE tasks
        SET status = ?, version = version + 1, updated_at = datetime('now')
        WHERE id = ? AND version = ?
      `).bind(nextStatus, taskId, task.version)
    ]);

    if (!batchRes?.[1]?.meta?.changes) {
      return jsonResponse({ error: 'Concurrency conflict while recording review. Refresh and retry.', code: 'CONCURRENCY_CONFLICT' }, 409);
    }

    await logAudit(
      env,
      member.handle,
      normDecision === 'APPROVED' ? 'TASK_REVIEW_APPROVED' : 'TASK_REVIEW_CHANGES_REQUESTED',
      `task_${taskId}`,
      `Assigned reviewer @${member.handle} recorded ${normDecision} (v${task.version} -> ${nextStatus})`,
      normDecision === 'APPROVED' ? 'SUCCESS' : 'DENIED'
    );

    return jsonResponse({
      success: true,
      taskId,
      decision: normDecision,
      status: nextStatus
    });
  }

  return null;
}
