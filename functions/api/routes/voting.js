import { jsonResponse } from '../lib/http.js';
import { getVotingSecret, hmacSha256, sha256, constantTimeEqual } from '../lib/crypto.js';
import { getAuthMember, isHostMember } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';

async function buildClosedHistory(env) {
  const closedRowsRes = await env.DB.prepare(
    "SELECT id, title, description, session_type, total_eligible, created_at, closed_at FROM voting_sessions WHERE status = 'CLOSED' ORDER BY id DESC LIMIT 20"
  ).all();
  const closedRows = closedRowsRes?.results || [];
  if (closedRows.length === 0) return [];

  const ids = closedRows.map(r => r.id);
  const placeholders = ids.map(() => '?').join(',');

  const [ballotStatsRes, partRes, topOptRes] = await Promise.all([
    env.DB.prepare(`SELECT session_id, COUNT(*) as count, AVG(rating) as avg_rating FROM ballots WHERE session_id IN (${placeholders}) GROUP BY session_id`).bind(...ids).all(),
    env.DB.prepare(`
      SELECT ve.session_id, m.id, m.name, m.handle
      FROM voting_eligibility ve
      JOIN members m ON ve.member_id = m.id
      WHERE ve.session_id IN (${placeholders})
      ORDER BY ve.token_issued_at ASC
    `).bind(...ids).all(),
    env.DB.prepare(`
      SELECT b.session_id, vo.label, AVG(b.rating) as avg_rating, COUNT(b.id) as cnt
      FROM ballots b
      JOIN voting_options vo ON b.option_id = vo.id
      WHERE b.session_id IN (${placeholders})
      GROUP BY b.session_id, vo.id, vo.label
      ORDER BY avg_rating DESC, cnt DESC
    `).bind(...ids).all()
  ]);

  const statsMap = new Map();
  for (const row of (ballotStatsRes?.results || [])) {
    statsMap.set(row.session_id, row);
  }

  const partMap = new Map();
  for (const row of (partRes?.results || [])) {
    if (!partMap.has(row.session_id)) partMap.set(row.session_id, []);
    partMap.get(row.session_id).push({ id: row.id, name: row.name, handle: row.handle });
  }

  const topMap = new Map();
  for (const row of (topOptRes?.results || [])) {
    if (!topMap.has(row.session_id)) topMap.set(row.session_id, row);
  }

  return closedRows.map(cs => {
    const ballotStats = statsMap.get(cs.id);
    const topOpt = topMap.get(cs.id);
    return {
      id: cs.id,
      title: cs.title,
      description: cs.description,
      session_type: cs.session_type,
      created_at: cs.created_at,
      closed_at: cs.closed_at,
      total_eligible: cs.total_eligible || 0,
      totalBallots: ballotStats?.count || 0,
      avgRating: ballotStats?.count ? Math.round((ballotStats.avg_rating || 0) * 10) / 10 : 0,
      topResult: topOpt?.label ? `${topOpt.label} (${(Math.round((topOpt.avg_rating || 0) * 10) / 10).toFixed(1)}★)` : null,
      participants: partMap.get(cs.id) || []
    };
  });
}

export async function handleVotingRoutes(ctx) {
  const { request, env, url, pathname, method } = ctx;

  if ((pathname === '/api/voting/current' || pathname === '/api/voting/sessions') && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);

    const requestedSessionId = url.searchParams.get('session_id');
    let session = null;
    if (requestedSessionId) {
      session = await env.DB.prepare('SELECT * FROM voting_sessions WHERE id = ?').bind(requestedSessionId).first();
    }
    if (!session) {
      session = await env.DB.prepare("SELECT * FROM voting_sessions WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 1").first();
    }

    const activeTarget = session || null;
    const history = await buildClosedHistory(env);

    const membersRes = await env.DB.prepare('SELECT id, name, role, team_track, email, handle FROM members WHERE is_allowed = 1 ORDER BY id ASC').all();
    const allMembers = membersRes?.results || [];

    if (!activeTarget) {
      return jsonResponse({
        active: false,
        hasActiveSession: false,
        hasClosedSession: history.length > 0,
        session: null,
        history,
        candidates: allMembers,
        options: allMembers,
        totalBallots: 0,
        totalEligible: allMembers.length,
        isRevealed: false,
        isHost: !!member.is_host,
        tally: null
      });
    }

    let targetMember = null;
    if (activeTarget.target_member_id) {
      targetMember = allMembers.find(m => m.id === activeTarget.target_member_id) ||
        await env.DB.prepare('SELECT id, name, role, team_track, email, handle FROM members WHERE id = ?').bind(activeTarget.target_member_id).first();
    }

    const isProjectReview = activeTarget.session_type === 'PROJECT_QUALITY' || activeTarget.session_type === 'PROJECT_EXPERIENCE';

    let candidates = [];
    if (isProjectReview) {
      const optRes = await env.DB.prepare('SELECT id, session_id, candidate_member_id, label FROM voting_options WHERE session_id = ? ORDER BY id ASC').bind(activeTarget.id).all();
      let options = optRes?.results || [];
      if (options.length === 0) {
        options = [
          { id: 1, label: 'Team Dynamic & Working Collaboration' },
          { id: 2, label: 'Sprint Milestone Architecture & Execution' },
          { id: 3, label: 'Code Quality & Deliverable Reliability' },
          { id: 4, label: 'Overall Project Satisfaction' }
        ];
      }
      candidates = options.map(opt => ({
        id: opt.id,
        candidate_id: opt.id,
        name: opt.label,
        label: opt.label,
        role: 'Project Review Dimension',
        team_track: 'milestone'
      }));
    } else if (targetMember) {
      candidates = [targetMember];
    } else {
      candidates = allMembers;
    }

    const eligibility = await env.DB.prepare('SELECT * FROM voting_eligibility WHERE session_id = ? AND member_id = ?').bind(activeTarget.id, member.id).first();
    const ballotsCount = await env.DB.prepare('SELECT COUNT(*) as count FROM ballots WHERE session_id = ?').bind(activeTarget.id).first();
    const totalBallots = ballotsCount?.count || 0;
    const totalEligible = activeTarget.total_eligible || allMembers.length || 8;
    const isClosed = activeTarget.status === 'CLOSED';
    const isRevealed = isClosed || totalBallots >= totalEligible;

    let tally = null;
    if (isRevealed) {
      if (isProjectReview) {
        const overallStats = await env.DB.prepare('SELECT COUNT(*) as count, AVG(rating) as avg_rating FROM ballots WHERE session_id = ?').bind(activeTarget.id).first();
        tally = [];
        for (const cand of candidates) {
          const stats = await env.DB.prepare(`
            SELECT COUNT(*) as count, AVG(rating) as avg_rating,
              SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END) as stars_5,
              SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END) as stars_4,
              SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END) as stars_3,
              SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END) as stars_2,
              SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) as stars_1
            FROM ballots WHERE session_id = ? AND (option_id = ? OR candidate_member_id = ?)
          `).bind(activeTarget.id, cand.id, cand.id).first();

          const cnt = stats?.count || (candidates.length === 1 ? overallStats?.count || 0 : 0);
          const avg = stats?.count ? (Math.round((stats.avg_rating || 0) * 10) / 10) : (overallStats?.count ? (Math.round((overallStats.avg_rating || 0) * 10) / 10) : 0);

          tally.push({
            candidate_id: cand.id,
            candidate_name: cand.name || cand.label,
            candidate_role: 'Project Review Dimension',
            team_track: 'milestone',
            total_ratings: cnt,
            avg_rating: avg,
            breakdown: {
              5: stats?.stars_5 || 0,
              4: stats?.stars_4 || 0,
              3: stats?.stars_3 || 0,
              2: stats?.stars_2 || 0,
              1: stats?.stars_1 || 0
            }
          });
        }
      } else if (targetMember) {
        const stats = await env.DB.prepare(`
          SELECT COUNT(*) as count, AVG(rating) as avg_rating,
            SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END) as stars_5,
            SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END) as stars_4,
            SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END) as stars_3,
            SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END) as stars_2,
            SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) as stars_1
          FROM ballots WHERE session_id = ?
        `).bind(activeTarget.id).first();

        tally = [{
          candidate_id: targetMember.id,
          candidate_name: targetMember.name,
          candidate_role: targetMember.role,
          team_track: targetMember.team_track,
          total_ratings: stats?.count || 0,
          avg_rating: stats?.count ? (Math.round((stats.avg_rating || 0) * 10) / 10) : 0,
          breakdown: {
            5: stats?.stars_5 || 0,
            4: stats?.stars_4 || 0,
            3: stats?.stars_3 || 0,
            2: stats?.stars_2 || 0,
            1: stats?.stars_1 || 0
          }
        }];
      } else {
        tally = [];
        for (const cand of candidates) {
          const stats = await env.DB.prepare(`
            SELECT COUNT(*) as count, AVG(rating) as avg_rating,
              SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END) as stars_5,
              SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END) as stars_4,
              SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END) as stars_3,
              SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END) as stars_2,
              SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) as stars_1
            FROM ballots WHERE session_id = ? AND (candidate_member_id = ? OR option_id = ?)
          `).bind(activeTarget.id, cand.id, cand.id).first();

          tally.push({
            candidate_id: cand.id,
            candidate_name: cand.name || cand.label,
            candidate_role: cand.role || 'Sprint Deliverable',
            team_track: cand.team_track || 'milestone',
            total_ratings: stats?.count || 0,
            avg_rating: stats?.count ? (Math.round((stats.avg_rating || 0) * 10) / 10) : 0,
            breakdown: {
              5: stats?.stars_5 || 0,
              4: stats?.stars_4 || 0,
              3: stats?.stars_3 || 0,
              2: stats?.stars_2 || 0,
              1: stats?.stars_1 || 0
            }
          });
        }
      }
    }

    return jsonResponse({
      active: activeTarget.status === 'ACTIVE',
      hasActiveSession: activeTarget.status === 'ACTIVE',
      hasClosedSession: isClosed || history.length > 0,
      session: activeTarget,
      history,
      targetMember,
      candidates,
      options: candidates,
      userHasClaimedToken: !!eligibility,
      totalBallots,
      totalEligible,
      isRevealed,
      isHost: isHostMember(member),
      tally
    });
  }

  if (pathname === '/api/voting/create' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!isHostMember(member)) return jsonResponse({ error: 'Unauthorized: Only Team Lead (Admin) can launch a review session' }, 403);
    const { title, description, session_type, metric, options, target_member_id } = await request.json();

    const type = (session_type === 'PROJECT_QUALITY' || session_type === 'PROJECT_EXPERIENCE') ? 'PROJECT_QUALITY' : 'PEER_PERFORMANCE';
    const cleanTitle = (title || (type === 'PROJECT_QUALITY' ? 'Sprint 1 Project Review & Team Experience' : 'Sprint Peer Performance Review')).trim();
    const cleanDesc = (description || metric || (type === 'PROJECT_QUALITY' ? 'Team dynamic, working collaboration, and milestone delivery.' : 'Anonymous sprint contribution ratings (1–5 Stars). Cryptographically decoupled via HMAC blind tokens with zero identity linkage.')).trim();
    const targetMemberId = (type === 'PEER_PERFORMANCE' && target_member_id) ? parseInt(target_member_id, 10) : null;

    const membersCount = await env.DB.prepare('SELECT COUNT(*) as count FROM members WHERE is_allowed = 1').first();
    const totalEligible = membersCount?.count || 8;

    await env.DB.prepare("UPDATE voting_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE status = 'ACTIVE'").run();

    const insertRes = await env.DB.prepare(`
      INSERT INTO voting_sessions (title, description, session_type, status, total_eligible, created_by, created_at, target_member_id)
      VALUES (?, ?, ?, 'ACTIVE', ?, ?, datetime('now'), ?)
    `).bind(cleanTitle, cleanDesc, type, totalEligible, member.id, targetMemberId).run();

    const newSessionId = insertRes.meta.last_row_id;

    if (type === 'PEER_PERFORMANCE' && targetMemberId) {
      const targetM = await env.DB.prepare('SELECT id, name FROM members WHERE id = ?').bind(targetMemberId).first();
      if (targetM) {
        await env.DB.prepare('INSERT INTO voting_options (session_id, candidate_member_id, label) VALUES (?, ?, ?)').bind(newSessionId, targetM.id, targetM.name).run();
      }
    } else if (type === 'PEER_PERFORMANCE') {
      const allM = await env.DB.prepare('SELECT id, name FROM members WHERE is_allowed = 1').all();
      for (const m of (allM?.results || [])) {
        await env.DB.prepare('INSERT INTO voting_options (session_id, candidate_member_id, label) VALUES (?, ?, ?)').bind(newSessionId, m.id, m.name).run();
      }
    } else if (type === 'PROJECT_QUALITY') {
      const pillars = (Array.isArray(options) && options.length > 0) ? options : [
        'Team Dynamic & Working Collaboration',
        'Sprint Milestone Architecture & Execution',
        'Code Quality & Deliverable Reliability',
        'Overall Project Satisfaction'
      ];
      for (const pillar of pillars) {
        if (typeof pillar === 'string' && pillar.trim()) {
          await env.DB.prepare('INSERT INTO voting_options (session_id, label) VALUES (?, ?)').bind(newSessionId, pillar.trim()).run();
        }
      }
    }

    await logAudit(env, member.handle, 'CREATE_VOTING', 'voting', `Launched ${type} review session #${newSessionId}: "${cleanTitle}"`);
    return jsonResponse({ success: true, message: `Review session "${cleanTitle}" successfully launched!`, session_id: newSessionId }, 201);
  }

  if ((pathname === '/api/voting/token' || pathname === '/api/voting/collect-token') && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Authentication required' }, 401);
    const body = await request.json().catch(() => ({}));
    let session = null;
    if (body.session_id) {
      session = await env.DB.prepare("SELECT * FROM voting_sessions WHERE id = ? AND status = 'ACTIVE'").bind(body.session_id).first();
    }
    if (!session) {
      session = await env.DB.prepare("SELECT * FROM voting_sessions WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 1").first();
    }
    if (!session) return jsonResponse({ error: 'No active review session is currently open for submissions' }, 400);

    const sessionId = session.id;
    const alreadyClaimed = await env.DB.prepare('SELECT * FROM voting_eligibility WHERE session_id = ? AND member_id = ?').bind(sessionId, member.id).first();
    if (alreadyClaimed) {
      return jsonResponse({ error: 'You have already claimed a ballot token for this session.' }, 400);
    }

    const votingSecret = getVotingSecret(env, url);
    await env.DB.prepare("INSERT INTO voting_eligibility (session_id, member_id, token_issued_at) VALUES (?, ?, datetime('now'))").bind(sessionId, member.id).run();
    const nonce = crypto.randomUUID();
    const message = `${sessionId}:${nonce}`;
    const signature = await hmacSha256(votingSecret, message);
    await logAudit(env, member.handle, 'VOTE_CLAIM_TOKEN', 'voting', `Blind token claimed for Session #${sessionId}`);
    return jsonResponse({ token: `${message}:${signature}` });
  }

  if (pathname === '/api/voting/cast' && method === 'POST') {
    const { token, session_id, option_id, candidate_id, rating, ratings } = await request.json();
    const targetCandidateId = candidate_id || option_id || 1;
    const numRating = Math.max(1, Math.min(5, parseInt(rating || 5, 10)));
    if (!token || !session_id) return jsonResponse({ error: 'Missing token or ballot payload' }, 400);

    const session = await env.DB.prepare("SELECT * FROM voting_sessions WHERE id = ? AND status = 'ACTIVE'").bind(session_id).first();
    if (!session) return jsonResponse({ error: 'Review session is closed or inactive' }, 400);

    const parts = token.split(':');
    if (parts.length !== 3) return jsonResponse({ error: 'Malformed ballot token' }, 400);
    const [tokenSessionId, nonce, providedSig] = parts;
    if (parseInt(tokenSessionId, 10) !== parseInt(session_id, 10)) return jsonResponse({ error: 'Token for wrong session' }, 400);
    const votingSecret = getVotingSecret(env, url);
    const expectedSig = await hmacSha256(votingSecret, `${tokenSessionId}:${nonce}`);
    if (!constantTimeEqual(expectedSig, providedSig)) return jsonResponse({ error: 'Cryptographic signature invalid' }, 403);
    const tokenHash = await sha256(token);

    const used = await env.DB.prepare('SELECT * FROM used_tokens WHERE token_hash = ?').bind(tokenHash).first();
    if (used) {
      return jsonResponse({ error: 'Double-spending rejected: Token already cast' }, 409);
    }

    const entriesToCast = Array.isArray(ratings) && ratings.length > 0
      ? ratings.map(r => ({
          targetId: r.option_id || r.candidate_id || 1,
          score: Math.max(1, Math.min(5, parseInt(r.rating || 5, 10)))
        }))
      : [{ targetId: targetCandidateId, score: numRating }];

    const ballotStatements = [
      env.DB.prepare("INSERT INTO used_tokens (token_hash, used_at) VALUES (?, datetime('now'))").bind(tokenHash)
    ];

    for (const entry of entriesToCast) {
      let optRow = await env.DB.prepare(
        'SELECT id FROM voting_options WHERE session_id = ? AND (id = ? OR candidate_member_id = ?)'
      ).bind(session_id, entry.targetId, entry.targetId).first();

      if (!optRow) {
        optRow = await env.DB.prepare('SELECT id FROM voting_options WHERE session_id = ? LIMIT 1').bind(session_id).first();
      }

      if (!optRow) {
        const candMember = await env.DB.prepare('SELECT name FROM members WHERE id = ?').bind(entry.targetId).first();
        const optLabel = candMember?.name || `Option ${entry.targetId}`;
        const insertOpt = await env.DB.prepare(
          'INSERT INTO voting_options (session_id, candidate_member_id, label) VALUES (?, ?, ?)'
        ).bind(session_id, entry.targetId, optLabel).run();
        optRow = { id: insertOpt.meta.last_row_id };
      }

      ballotStatements.push(
        env.DB.prepare('INSERT INTO ballots (session_id, option_id, candidate_member_id, rating) VALUES (?, ?, ?, ?)')
          .bind(session_id, optRow.id, entry.targetId, entry.score)
      );
    }

    await env.DB.batch(ballotStatements);

    await logAudit(env, 'ANONYMOUS_VOTER', 'VOTE_CAST', 'voting', `Anonymous ballot (${entriesToCast.length} rating${entriesToCast.length > 1 ? 's' : ''}) cast in Session #${session_id}`);
    return jsonResponse({ success: true });
  }

  if (pathname === '/api/voting/close' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!isHostMember(member)) return jsonResponse({ error: 'Unauthorized: Only Team Lead (Admin) can close a review round' }, 403);
    const body = await request.json().catch(() => ({}));
    let targetId = body.session_id;
    if (!targetId) {
      const active = await env.DB.prepare("SELECT id FROM voting_sessions WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 1").first();
      targetId = active?.id;
    }
    if (!targetId) return jsonResponse({ error: 'No active review session found to close' }, 400);

    await env.DB.prepare("UPDATE voting_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ?").bind(targetId).run();
    await logAudit(env, member.handle, 'CLOSE_VOTING', 'voting', `Closed review session #${targetId}`);
    return jsonResponse({ success: true, session_id: targetId });
  }

  if (pathname === '/api/voting/reopen' && method === 'POST') {
    return jsonResponse({
      error: 'Closed voting sessions are final and cannot be reopened. Launch a new review round instead.'
    }, 410);
  }

  if (pathname.match(/^\/api\/voting\/\d+$/) && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!isHostMember(member)) {
      return jsonResponse({ error: 'Unauthorized: Only Team Lead can delete voting history.' }, 403);
    }
    const targetId = parseInt(pathname.split('/')[3], 10);
    const existing = await env.DB.prepare('SELECT id, title FROM voting_sessions WHERE id = ?').bind(targetId).first();
    if (!existing) {
      return jsonResponse({ error: 'Voting session not found' }, 404);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM ballots WHERE session_id = ?').bind(targetId),
      env.DB.prepare('DELETE FROM voting_options WHERE session_id = ?').bind(targetId),
      env.DB.prepare('DELETE FROM voting_eligibility WHERE session_id = ?').bind(targetId),
      env.DB.prepare('DELETE FROM voting_sessions WHERE id = ?').bind(targetId)
    ]);
    await logAudit(env, member.handle, 'DELETE_VOTING', `voting_session_${targetId}`, `Purged voting session #${targetId} ("${existing.title}") from history`);
    return jsonResponse({ success: true, message: 'Voting session removed from history.' });
  }

  return null;
}
