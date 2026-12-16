import { jsonResponse } from '../lib/http.js';
import { getAuthMember, isHostMember, resolveMemberId } from '../lib/auth.js';
import { logAudit } from '../lib/audit.js';

export async function handleAiRoutes(ctx) {
  const { request, env, pathname, method } = ctx;

  if (pathname === '/api/ai/chat' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized: Please sign in to use Xenon Oracle.' }, 401);
    const memberId = member.id;
    const { message, threadId } = await request.json();
    if (!message || !message.trim()) return jsonResponse({ error: 'Message cannot be empty' }, 400);

    // Per-user hourly rate limit (40 messages/hour)
    try {
      const rateRow = await env.DB.prepare(`
        SELECT COUNT(*) as cnt
        FROM ai_messages m
        JOIN ai_threads t ON m.thread_id = t.id
        WHERE t.member_id = ? AND m.sender_role = 'user' AND m.created_at > datetime('now', '-1 hour')
      `).bind(memberId).first();
      if ((rateRow?.cnt || 0) >= 40) {
        return jsonResponse({ error: 'Rate limit exceeded: max 40 Oracle messages per hour.' }, 429);
      }
    } catch (_) {}

    let activeThreadId = threadId ? parseInt(threadId, 10) : null;
    if (activeThreadId) {
      const existingThread = await env.DB.prepare('SELECT id, member_id FROM ai_threads WHERE id = ?').bind(activeThreadId).first();
      if (!existingThread) return jsonResponse({ error: 'Thread not found' }, 404);
      if (existingThread.member_id !== memberId) {
        return jsonResponse({ error: 'Forbidden: You do not own this conversation thread.' }, 403);
      }
    } else {
      const title = message.slice(0, 40) + '...';
      const threadRes = await env.DB.prepare("INSERT INTO ai_threads (member_id, title, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))")
        .bind(memberId, title).run();
      activeThreadId = threadRes.meta?.last_row_id;
    }

    await env.DB.prepare("INSERT INTO ai_messages (thread_id, sender_role, content, created_at) VALUES (?, 'user', ?, datetime('now'))")
      .bind(activeThreadId, message).run();

    const prevMsgs = await env.DB.prepare('SELECT sender_role, content FROM ai_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 6')
      .bind(activeThreadId).all();
    const dialogueTurns = (prevMsgs.results || []).reverse();

    const lower = message.trim().toLowerCase();
    const trimmedMsg = message.trim();

    // Deterministic Slash-Command Fast Path (zero LLM token cost)
    if (trimmedMsg.startsWith('/')) {
      let fastReply = null;
      let fastAction = null;

      if (lower === '/sprint' || lower.startsWith('/sprint ')) {
        const res = await env.DB.prepare(`
          SELECT t.id, t.title, t.status, t.track, t.deadline, m.name as assignee
          FROM tasks t LEFT JOIN members m ON t.assignee_id = m.id
          WHERE t.status != 'COMPLETED'
          ORDER BY t.id DESC LIMIT 15
        `).all();
        const rows = res.results || [];
        fastReply = rows.length > 0
          ? `**Active Sprint Tasks (${rows.length}):**\n` + rows.map(t =>
              `• **#${t.id} ${t.title}** — \`${t.status}\` (${t.track})${t.assignee ? ` · ${t.assignee}` : ''}${t.deadline ? ` · due ${t.deadline}` : ''}`
            ).join('\n')
          : 'All sprint tasks are completed or none are active right now.';
      } else if (lower === '/verify' || lower.startsWith('/verify ')) {
        const res = await env.DB.prepare(`
          SELECT a.id, a.title, a.required_approvals, m.name as requester_name,
                 (SELECT COUNT(*) FROM ticket_reviews r WHERE r.ticket_id = a.id AND r.decision = 'APPROVED') as approvals_count
          FROM access_tickets a
          LEFT JOIN members m ON a.requester_id = m.id
          WHERE a.scope = 'SPRINT_VERIFY' AND a.status = 'PENDING_APPROVAL'
          ORDER BY a.id DESC LIMIT 10
        `).all();
        const rows = res.results || [];
        fastReply = rows.length > 0
          ? `**Deliverables Awaiting 2-Peer Verification (${rows.length}):**\n` + rows.map(tk =>
              `• **Ticket #${tk.id} — ${tk.title}** (${tk.approvals_count || 0}/${tk.required_approvals || 2} verified · by ${tk.requester_name || 'teammate'})`
            ).join('\n')
          : 'No deliverables are currently awaiting 2-peer verification.';
      } else if (lower === '/roster' || lower.startsWith('/roster ')) {
        const res = await env.DB.prepare(
          'SELECT name, handle, role, team_track, is_host FROM members WHERE is_allowed = 1 ORDER BY is_host DESC, id ASC'
        ).all();
        const rows = res.results || [];
        fastReply = `**Active Team Roster (${rows.length}):**\n` + rows.map(m =>
          `• **${m.name}** (@${m.handle}) — ${m.role} [${m.team_track || 'general'}]${m.is_host ? ' · Lead' : ''}`
        ).join('\n');
      } else if (lower.startsWith('/tasklet ')) {
        const match = trimmedMsg.match(/^\/tasklet\s+@?([a-zA-Z0-9_.-]+)\s*[:\-]?\s+(.+)$/i);
        if (match) {
          const receiver = match[1];
          const taskTitle = match[2].trim();
          fastAction = { action: 'SEND_TASKLET', receiver, title: taskTitle, description: taskTitle };
          fastReply = `Prepared a peer tasklet for **@${receiver}**. Review and confirm below:\n\`\`\`action\n${JSON.stringify(fastAction, null, 2)}\n\`\`\``;
        }
      }

      if (fastReply) {
        await env.DB.prepare("INSERT INTO ai_messages (thread_id, sender_role, content, created_at) VALUES (?, 'model', ?, datetime('now'))")
          .bind(activeThreadId, fastReply).run();
        await env.DB.prepare("UPDATE ai_threads SET updated_at = datetime('now') WHERE id = ?").bind(activeThreadId).run();
        return jsonResponse({ reply: fastReply, action: fastAction, threadId: activeThreadId, provider: 'deterministic-slash' });
      }
    }

    let teamRosterContext = '';
    try {
      const membersRes = await env.DB.prepare(
        'SELECT name, handle, role, team_track, email, is_host FROM members WHERE is_allowed = 1 ORDER BY is_host DESC, id ASC'
      ).all();
      const activeMembers = membersRes.results || [];
      if (activeMembers.length > 0) {
        teamRosterContext = '\nActive Team Roster:\n' + activeMembers.map(m =>
          `- ${m.name} (@${m.handle || (m.email ? m.email.split('@')[0] : 'user')}): ${m.role} [Track: ${m.team_track || 'General'}]${m.is_host ? ' (Team Host & Lead)' : ''}`
        ).join('\n');
      }
    } catch (err) {
      console.error('Failed to load team roster for AI Oracle:', err);
    }

    let tasksContext = '';
    if (/task|todo|progress|deliverable|deadline|work|sprint|status|who|assign/.test(lower) || lower.length < 20) {
      try {
        const tasks = await env.DB.prepare(`
          SELECT t.title, t.track, t.status, t.deadline, m.name as assignee_name
          FROM tasks t
          LEFT JOIN members m ON t.assignee_id = m.id
          ORDER BY t.id ASC LIMIT 15
        `).all();
        tasksContext = '\nActive Sprint Tasks:\n' + (tasks.results || []).map(t =>
          `- [${t.status}] ${t.title} (${t.track})${t.assignee_name ? ' [Assigned to: ' + t.assignee_name + ']' : ''}${t.deadline ? ' due ' + t.deadline : ''}`
        ).join('\n');
      } catch (e) {
        const tasks = await env.DB.prepare('SELECT title, track, status, deadline FROM tasks ORDER BY id ASC LIMIT 15').all();
        tasksContext = '\nActive Sprint Tasks:\n' + (tasks.results || []).map(t => `- [${t.status}] ${t.title} (${t.track})${t.deadline ? ' due ' + t.deadline : ''}`).join('\n');
      }
    }

    let calContext = '';
    if (/meet|call|sync|calendar|slot|bridge|schedule|google|today|event/.test(lower) || lower.length < 20) {
      const slots = await env.DB.prepare('SELECT slot_name, slot_code FROM meeting_slots LIMIT 6').all();
      calContext = '\nMeeting Bridges:\n' + (slots.results || []).map(s => `- ${s.slot_name} (${s.slot_code})`).join('\n');
    }

    let memory = null;
    try {
      memory = await env.DB.prepare('SELECT memory_data FROM member_memories WHERE member_id = ?').bind(memberId).first();
    } catch (e) { }

    let userProfileMemory = '';
    if (memory?.memory_data) {
      try {
        const mData = JSON.parse(memory.memory_data);
        userProfileMemory = '\nUser Focus: ' + (mData.focus_area || 'Platform Engineering') + (mData.skills ? ` (${mData.skills.join(', ')})` : '');
      } catch (e) { }
    }

    const isHost = isHostMember(member);
    const istNow = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
    const systemPrompt = `You are Xenon Oracle, the elite technical intelligence and operational execution agent for the Xenon workspace.
You have real-time situational awareness and direct action-dispatching authority over workspace state.
Workspace Timezone: IST (Asia/Kolkata, UTC+05:30). Current IST Time: ${istNow}. Always use IST for meeting times and dates.

ACTIVE SESSION IDENTITY:
User: ${member.name} (@${member.handle || member.email}) | Role: ${isHost ? 'Team Host & Lead' : member.role} [Track: ${member.team_track || 'General'}]
Host / Admin Authorization: ${isHost ? 'YES (Current Authorized Team Host & Lead)' : 'NO (Regular Contributor — Not the Team Host)'}${userProfileMemory}

WORKSPACE LIVE STATE:
${teamRosterContext}
${tasksContext}
${calContext}

ABSOLUTE OPERATIONAL DIRECTIVES (NEVER VIOLATE):
1. TALK NATURALLY LIKE A REAL TEAMMATE:
   - Speak in clear, friendly, human English like an engineer on Slack. Do NOT sound like a corporate robot or legal document.
   - NEVER overuse asterisks (**) or bullet points. Use bolding very sparingly, only for names or urgent status words. Avoid comma-stuffed sentences.
   - NEVER mention SQL, databases, tables, schemas, or injection to the user. Talk about the project naturally as tasks, teammates, and meetings.
2. NEVER say "I cannot send messages on your behalf" or "I cannot contact team members". Xenon has a built-in Peer Tasklet / micro-ping delivery engine! When asked to message, ping, remind, or follow up with a member, immediately summarize the ping in 1-2 friendly sentences and emit a \`\`\`action\`\`\` block for SEND_TASKLET.
3. NEVER say "I cannot collect votes" or "I can only draft a proposal for you to track manually". Xenon has a built-in cryptographic blind-signature voting engine! When asked to host, start, or launch a vote, immediately summarize the round in 1-2 friendly sentences and emit a \`\`\`action\`\`\` block for START_VOTING (if user is Host).
4. NEVER produce passive text-only message drafts for actions that the platform can perform directly. Always emit the structured \`\`\`action\`\`\` block so the user can execute it with one click!
5. RBAC Enforcement: Only the Team Host can emit CREATE_TASK for others, DELETE_TASK, SCHEDULE_MEETING, START_VOTING, or TRANSFER_HOST. If a non-host requests these, politely reject: "❌ Permission Denied: Only team hosts can execute this action."

ACTION PROTOCOL FORMAT:
When performing or preparing an operational action, output a concise friendly summary, followed immediately by an \`\`\`action\`\`\` block:

- To send a tasklet / message / ping to a member:
\`\`\`action
{
  "action": "SEND_TASKLET",
  "receiver": "<Member Name or Handle>",
  "title": "<Short subject>",
  "description": "<Message details>"
}
\`\`\`

- To launch an anonymous voting round (Host Only):
\`\`\`action
{
  "action": "START_VOTING",
  "title": "<Voting Round Title>",
  "description": "<Topic or purpose>"
}
\`\`\`

- To create a sprint task (Host Only):
\`\`\`action
{
  "action": "CREATE_TASK",
  "title": "<Task Title>",
  "assigned_to": "<Member Name or Handle>",
  "track": "frontend | backend | lead",
  "deadline": "YYYY-MM-DD"
}
\`\`\`

- To schedule a calendar meeting (Host Only):
\`\`\`action
{
  "action": "SCHEDULE_MEETING",
  "title": "<Meeting Title>",
  "event_date": "YYYY-MM-DD",
  "time_label": "HH:MM AM/PM IST",
  "target_audience": "frontend | backend | all"
}
\`\`\`

- To update task status (Host or Assigned Member):
\`\`\`action
{
  "action": "UPDATE_TASK_STATUS",
  "task_id": 12,
  "status": "TODO | IN_PROGRESS | REVIEW | COMPLETED"
}
\`\`\``;

    let modelReply = '';
    let groqDiagnostic = null;
    const groqKey = env.GROQ_API_KEY ? env.GROQ_API_KEY.trim() : null;

    if (!groqKey) {
      groqDiagnostic = 'GROQ_API_KEY is not defined in Cloudflare Worker environment variables.';
    } else {
      const llmMessages = [{ role: 'system', content: systemPrompt }];
      for (const turn of dialogueTurns) {
        llmMessages.push({
          role: turn.sender_role === 'model' ? 'assistant' : 'user',
          content: turn.content
        });
      }

      const modelsToTry = env.GROQ_MODEL
        ? env.GROQ_MODEL.split(',').map(m => m.trim()).filter(Boolean)
        : ['qwen/qwen3.8-27b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];

      const readTools = [
        {
          type: 'function',
          function: {
            name: 'get_tasks',
            description: 'Fetch current sprint tasks filtered optionally by status (TODO, IN_PROGRESS, REVIEW, COMPLETED)',
            parameters: {
              type: 'object',
              properties: {
                status: { type: 'string', enum: ['TODO', 'IN_PROGRESS', 'REVIEW', 'COMPLETED'] }
              }
            }
          }
        },
        {
          type: 'function',
          function: {
            name: 'get_voting_summary',
            description: 'Fetch active voting session and recent closed voting sessions',
            parameters: { type: 'object', properties: {} }
          }
        },
        {
          type: 'function',
          function: {
            name: 'get_tickets',
            description: 'Fetch recent 2-Man Rule governance access tickets',
            parameters: { type: 'object', properties: {} }
          }
        }
      ];

      async function runReadTool(name, args = {}) {
        if (name === 'get_tasks') {
          const sql = args.status
            ? 'SELECT t.id, t.title, t.status, t.track, t.deadline, m.name as assignee FROM tasks t LEFT JOIN members m ON t.assignee_id = m.id WHERE t.status = ? ORDER BY t.id DESC LIMIT 20'
            : 'SELECT t.id, t.title, t.status, t.track, t.deadline, m.name as assignee FROM tasks t LEFT JOIN members m ON t.assignee_id = m.id ORDER BY t.id DESC LIMIT 20';
          const res = args.status ? await env.DB.prepare(sql).bind(args.status).all() : await env.DB.prepare(sql).all();
          return JSON.stringify(res.results || []);
        }
        if (name === 'get_voting_summary') {
          const res = await env.DB.prepare('SELECT id, title, session_type, status, created_at, closed_at FROM voting_sessions ORDER BY id DESC LIMIT 5').all();
          return JSON.stringify(res.results || []);
        }
        if (name === 'get_tickets') {
          const res = await env.DB.prepare('SELECT id, title, scope, status, duration_minutes, created_at, expires_at FROM access_tickets ORDER BY id DESC LIMIT 10').all();
          return JSON.stringify(res.results || []);
        }
        return JSON.stringify({ error: 'Unknown tool' });
      }

      for (const modelName of modelsToTry) {
        try {
          const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${groqKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: modelName,
              messages: llmMessages,
              tools: readTools,
              tool_choice: 'auto',
              max_tokens: 512,
              temperature: 0.3
            })
          });

          const groqData = await groqRes.json();
          const msgObj = groqData.choices?.[0]?.message;
          if (groqRes.ok && msgObj?.tool_calls?.length > 0) {
            const followUpMsgs = [...llmMessages, msgObj];
            for (const tc of msgObj.tool_calls.slice(0, 3)) {
              let parsedArgs = {};
              try { parsedArgs = JSON.parse(tc.function?.arguments || '{}'); } catch (_) {}
              const toolResult = await runReadTool(tc.function?.name, parsedArgs);
              followUpMsgs.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: toolResult
              });
            }
            const followRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${groqKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: modelName,
                messages: followUpMsgs,
                max_tokens: 512,
                temperature: 0.3
              })
            });
            const followData = await followRes.json();
            if (followRes.ok && followData.choices?.[0]?.message?.content) {
              modelReply = followData.choices[0].message.content;
              break;
            }
          } else if (groqRes.ok && msgObj?.content) {
            modelReply = msgObj.content;
            break;
          } else if (groqData.error) {
            groqDiagnostic = `Groq (${modelName}) Error ${groqRes.status}: ${groqData.error.message || JSON.stringify(groqData.error)}`;
            console.error('Groq error:', groqData.error);
          } else {
            groqDiagnostic = `Groq HTTP ${groqRes.status}`;
          }
        } catch (e) {
          groqDiagnostic = `Groq fetch error: ${e.message}`;
          console.error('Groq fetch error:', e);
        }
      }
    }

    // 2nd-tier free backup: Google Gemini API (if GEMINI_API_KEY or GEMINI_KEY_API is configured)
    const geminiKey = (env.GEMINI_API_KEY || env.GEMINI_KEY_API || '').trim();
    if (!modelReply && geminiKey) {
      try {
        const geminiModel = (env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
        const geminiContents = dialogueTurns.map(t => ({
          role: t.sender_role === 'model' ? 'model' : 'user',
          parts: [{ text: t.content }]
        }));
        const gemRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: geminiContents,
              generationConfig: { maxOutputTokens: 512, temperature: 0.3 }
            })
          }
        );
        const gemData = await gemRes.json();
        const gemText = gemData?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
        if (gemRes.ok && gemText) {
          modelReply = gemText;
        } else if (gemData?.error) {
          groqDiagnostic = `${groqDiagnostic || ''} | Gemini Error ${gemRes.status}: ${gemData.error.message || 'unknown'}`;
        }
      } catch (e) {
        groqDiagnostic = `${groqDiagnostic || ''} | Gemini fetch error: ${e.message}`;
      }
    }

    // 3rd-tier built-in free backup: Cloudflare Workers AI binding
    if (!modelReply && env.AI) {
      try {
        const cfMessages = [
          { role: 'system', content: systemPrompt },
          ...dialogueTurns.map(t => ({ role: t.sender_role === 'model' ? 'assistant' : 'user', content: t.content }))
        ];
        const cfRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
          messages: cfMessages,
          max_tokens: 512,
          temperature: 0.3
        });
        if (cfRes?.response && String(cfRes.response).trim()) {
          modelReply = String(cfRes.response).trim();
        }
      } catch (e) {
        groqDiagnostic = `${groqDiagnostic || ''} | Workers AI error: ${e.message}`;
      }
    }

    if (!modelReply) {
      if (groqDiagnostic) console.warn('Groq unavailable, using deterministic fallback:', groqDiagnostic);

      if (lower.includes('member') || lower.includes('team') || lower.includes('who') || lower.includes('roster') || lower.includes('track')) {
        const membersRes = await env.DB.prepare('SELECT name, role, team_track, is_host FROM members WHERE is_allowed = 1').all();
        modelReply = `Active Team Roster:\n` +
          (membersRes.results || []).map(m => `• **${m.name}** — ${m.role} [Track: ${m.team_track || 'General'}]${m.is_host ? ' (Team Host & Lead)' : ''}`).join('\n');
      } else if (lower.includes('task') || lower.includes('todo') || lower.includes('sprint')) {
        const tasks = await env.DB.prepare('SELECT title, track, status, deadline FROM tasks LIMIT 15').all();
        modelReply = `Active workspace tasks:\n` +
          (tasks.results || []).map(t => `• ${t.title} — ${t.status} (${t.track})`).join('\n');
      } else if (lower.includes('meet') || lower.includes('call') || lower.includes('bridge')) {
        const slots = await env.DB.prepare('SELECT slot_name, slot_code FROM meeting_slots LIMIT 6').all();
        modelReply = `Xenon has ${(slots.results || []).length} Google Meet bridges:\n` +
          (slots.results || []).map(s => `• ${s.slot_name} (${s.slot_code})`).join('\n');
      } else {
        modelReply = `### Xenon Workspace Executive Brief\n\n**Operational Intelligence Active:**\nI have reviewed the current workspace state. Ask me for a **daily standup**, current tasks, meeting schedules, or issue an operational action command directly in this chat.`;
      }
    }

    let detectedAction = null;
    const actionMatch = modelReply.match(/```action\s*([\s\S]*?)```/);
    if (actionMatch) {
      try { detectedAction = JSON.parse(actionMatch[1].trim()); } catch (_) {}
    }

    await env.DB.prepare("INSERT INTO ai_messages (thread_id, sender_role, content, created_at) VALUES (?, 'model', ?, datetime('now'))")
      .bind(activeThreadId, modelReply).run();
    await env.DB.prepare("UPDATE ai_threads SET updated_at = datetime('now') WHERE id = ?").bind(activeThreadId).run();

    try {
      const rememberMatch = message.match(/\b(?:remember that|my focus is|i am working on|i'm working on)\s+(.{4,120})/i);
      if (rememberMatch) {
        const existingMem = await env.DB.prepare('SELECT memory_data FROM member_memories WHERE member_id = ?').bind(memberId).first();
        let parsed = {};
        try { parsed = existingMem?.memory_data ? JSON.parse(existingMem.memory_data) : {}; } catch (_) {}
        parsed.focus_area = rememberMatch[1].trim();
        parsed.last_updated = new Date().toISOString();
        await env.DB.prepare(`
          INSERT INTO member_memories (member_id, memory_data, updated_at)
          VALUES (?, ?, datetime('now'))
          ON CONFLICT(member_id) DO UPDATE SET memory_data = excluded.memory_data, updated_at = excluded.updated_at
        `).bind(memberId, JSON.stringify(parsed)).run();
      }
    } catch (_) {}

    return jsonResponse({ reply: modelReply, threadId: activeThreadId, action: detectedAction });
  }

  if (pathname === '/api/ai/threads' && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const res = await env.DB.prepare('SELECT * FROM ai_threads WHERE member_id = ? ORDER BY id DESC').bind(member.id).all();
    return jsonResponse({ threads: res.results || [] });
  }

  if (pathname === '/api/ai/threads' && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    await env.DB.prepare('DELETE FROM ai_messages WHERE thread_id IN (SELECT id FROM ai_threads WHERE member_id = ?)').bind(member.id).run();
    await env.DB.prepare('DELETE FROM ai_threads WHERE member_id = ?').bind(member.id).run();
    return jsonResponse({ success: true, message: 'All conversations cleared permanently.' });
  }

  if (pathname.match(/^\/api\/ai\/threads\/\d+$/) && method === 'DELETE') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const threadId = parseInt(pathname.split('/')[4], 10);
    const thread = await env.DB.prepare('SELECT * FROM ai_threads WHERE id = ?').bind(threadId).first();
    if (!thread) return jsonResponse({ error: 'Thread not found' }, 404);
    if (thread.member_id !== member.id && !member.is_host) {
      return jsonResponse({ error: 'Forbidden' }, 403);
    }
    await env.DB.prepare('DELETE FROM ai_messages WHERE thread_id = ?').bind(threadId).run();
    await env.DB.prepare('DELETE FROM ai_threads WHERE id = ?').bind(threadId).run();
    return jsonResponse({ success: true, deletedThreadId: threadId });
  }

  if (pathname.match(/^\/api\/ai\/threads\/\d+\/messages$/) && method === 'GET') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized' }, 401);
    const threadId = parseInt(pathname.split('/')[4], 10);
    const thread = await env.DB.prepare('SELECT * FROM ai_threads WHERE id = ?').bind(threadId).first();
    if (!thread) return jsonResponse({ error: 'Thread not found' }, 404);
    if (thread.member_id !== member.id && !member.is_host) {
      return jsonResponse({ error: 'Forbidden' }, 403);
    }
    const msgs = await env.DB.prepare('SELECT id, sender_role, content, created_at FROM ai_messages WHERE thread_id = ? ORDER BY id ASC').bind(threadId).all();
    return jsonResponse({ thread, messages: msgs.results || [] });
  }

  if (pathname === '/api/ai/execute' && method === 'POST') {
    const member = await getAuthMember(request, env);
    if (!member) return jsonResponse({ error: 'Unauthorized: Sign in required.' }, 401);

    const body = await request.json().catch(() => ({}));
    const actionType = body.action;
    const payload = body.payload || body;
    if (!actionType) return jsonResponse({ error: 'Missing action type' }, 400);

    if (actionType === 'MULTI_STEP') {
      const steps = Array.isArray(payload.steps) ? payload.steps : [];
      if (steps.length === 0 || steps.length > 5) {
        return jsonResponse({ error: 'MULTI_STEP requires 1 to 5 steps.' }, 400);
      }
      const results = [];
      for (const step of steps) {
        if (!step?.action || step.action === 'MULTI_STEP') {
          return jsonResponse({ error: 'Invalid step in MULTI_STEP plan.' }, 400);
        }
        const res = await executeSingleAiAction(env, member, step.action, step);
        if (res.status >= 400) {
          return res;
        }
        const data = await res.clone().json().catch(() => ({}));
        results.push(data.message || `${step.action} completed`);
      }
      return jsonResponse({
        success: true,
        action: 'MULTI_STEP',
        message: results.join(' • '),
        results
      });
    }

    return executeSingleAiAction(env, member, actionType, payload);
  }

  return null;
}

async function executeSingleAiAction(env, member, actionType, payload) {

    if (actionType === 'CREATE_TASK') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only the Team Host can create tasks.' }, 403);
      const title = (payload.title || '').trim();
      if (!title) return jsonResponse({ error: 'Task title is required.' }, 400);

      let assigneeId = member.id;
      if (payload.assigned_to) {
        const resolved = await resolveMemberId(env, payload.assigned_to);
        if (resolved) assigneeId = resolved;
      }

      const track = ['frontend', 'backend', 'lead'].includes(payload.track) ? payload.track : 'backend';
      const deadline = payload.deadline || new Date(Date.now() + 7 * 86400000 + 19800000).toISOString().split('T')[0];
      const desc = payload.description || 'Created via Xenon Oracle';

      const ins = await env.DB.prepare(
        "INSERT INTO tasks (title, description, track, assignee_id, status, deadline, deliverable_url, version, updated_at) VALUES (?, ?, ?, ?, 'TODO', ?, NULL, 1, datetime('now'))"
      ).bind(title, desc, track, assigneeId, deadline).run();

      const newId = ins.meta?.last_row_id;
      await logAudit(env, member.handle || member.name, 'AI_ACTION_CREATE_TASK', `task_${newId}`, `Created task "${title}"`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'CREATE_TASK', message: `Task #${newId} ("${title}") created successfully.`, taskId: newId });
    }

    if (actionType === 'DELETE_TASK') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only the Team Host can delete tasks.' }, 403);
      const taskId = parseInt(payload.task_id, 10);
      if (!taskId) return jsonResponse({ error: 'Task ID is required.' }, 400);
      await env.DB.prepare('DELETE FROM ticket_reviews WHERE ticket_id IN (SELECT id FROM access_tickets WHERE task_id = ?)').bind(taskId).run();
      await env.DB.prepare('DELETE FROM access_tickets WHERE task_id = ?').bind(taskId).run();
      await env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(taskId).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_DELETE_TASK', `task_${taskId}`, `Deleted task #${taskId}`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'DELETE_TASK', message: `Task #${taskId} deleted successfully.` });
    }

    if (actionType === 'UPDATE_TASK_STATUS') {
      const taskId = parseInt(payload.task_id, 10);
      if (!taskId) return jsonResponse({ error: 'Task ID required.' }, 400);
      const task = await env.DB.prepare('SELECT id, assignee_id, reviewer_id FROM tasks WHERE id = ?').bind(taskId).first();
      if (!task) return jsonResponse({ error: 'Task not found.' }, 404);
      if (!isHostMember(member) && task.assignee_id !== member.id) {
        return jsonResponse({ error: 'Forbidden: You can only update tasks assigned to you.' }, 403);
      }

      const allowed = ['TODO', 'IN_PROGRESS', 'REVIEW', 'COMPLETED'];
      const newStatus = (payload.status || '').toUpperCase();
      if (!allowed.includes(newStatus)) return jsonResponse({ error: 'Invalid status.' }, 400);

      if (newStatus === 'COMPLETED' && task.reviewer_id) {
        return jsonResponse({
          error: 'Assigned Reviewer Required: This task can only be completed by its assigned reviewer.'
        }, 403);
      }

      if (newStatus === 'COMPLETED' && !isHostMember(member)) {
        const verifiedTicket = await env.DB.prepare(
          "SELECT id FROM access_tickets WHERE task_id = ? AND scope = 'SPRINT_VERIFY' AND status = 'APPROVED' ORDER BY id DESC LIMIT 1"
        ).bind(taskId).first();
        if (!verifiedTicket) {
          return jsonResponse({
            error: '2-Peer Verification Required: Submit task to REVIEW and obtain peer verifications before completing.'
          }, 403);
        }
      }

      await env.DB.prepare("UPDATE tasks SET status = ?, deliverable_url = COALESCE(?, deliverable_url), version = version + 1, updated_at = datetime('now') WHERE id = ?")
        .bind(newStatus, payload.deliverable_url || null, taskId).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_UPDATE_TASK', `task_${taskId}`, `Updated status to ${newStatus}`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'UPDATE_TASK_STATUS', message: `Task #${taskId} status updated to ${newStatus}.` });
    }

    if (actionType === 'SCHEDULE_MEETING') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can schedule meetings.' }, 403);
      const title = (payload.title || 'Sprint Alignment Sync').trim();
      const eventDate = payload.event_date || new Date(Date.now() + 86400000 + 19800000).toISOString().split('T')[0];
      const timeLabel = payload.time_label || '11:00 AM IST';
      const targetAudience = String(payload.target_audience || 'ALL').trim().toUpperCase();
      const eventType = payload.event_type || 'SYNC';

      const ins = await env.DB.prepare(
        "INSERT INTO calendar_events (title, description, event_type, event_date, time_label, target_audience, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).bind(title, 'Scheduled via Xenon Oracle', eventType, eventDate, timeLabel, targetAudience, member.id).run();

      const newId = ins.meta?.last_row_id;
      await logAudit(env, member.handle || member.name, 'AI_ACTION_SCHEDULE_MEETING', `calendar_${newId}`, `Scheduled meeting "${title}"`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'SCHEDULE_MEETING', message: `Meeting "${title}" scheduled for ${eventDate} at ${timeLabel}.`, eventId: newId });
    }

    if (actionType === 'SIGN_OFF_TICKET') {
      const ticketId = parseInt(payload.ticket_id, 10);
      if (!ticketId) return jsonResponse({ error: 'Ticket ID required.' }, 400);
      const ticket = await env.DB.prepare('SELECT * FROM access_tickets WHERE id = ?').bind(ticketId).first();
      if (!ticket) return jsonResponse({ error: 'Ticket not found.' }, 404);
      if (ticket.status !== 'PENDING_APPROVAL') return jsonResponse({ error: `Ticket already ${ticket.status}.` }, 400);

      const linkedTask = ticket.task_id
        ? await env.DB.prepare('SELECT id, assignee_id, title FROM tasks WHERE id = ?').bind(ticket.task_id).first()
        : null;

      if (ticket.requester_id === member.id || (linkedTask && linkedTask.assignee_id === member.id)) {
        await logAudit(env, member.handle || member.name, 'TICKET_APPROVE_VIOLATION', `ticket_${ticketId}`, `2-Man rule violation via AI: tried to self-verify ticket #${ticketId}`, 'DENIED');
        return jsonResponse({ error: '2-Man Rule Violation: You cannot approve or verify your own deliverable/ticket.' }, 403);
      }

      if (ticket.scope === 'SPRINT_VERIFY') {
        const existingReview = await env.DB.prepare(
          'SELECT id FROM ticket_reviews WHERE ticket_id = ? AND reviewer_id = ?'
        ).bind(ticketId, member.id).first();
        if (existingReview) {
          return jsonResponse({ error: 'You have already submitted a verification review for this deliverable.' }, 409);
        }
        await env.DB.prepare(
          "INSERT INTO ticket_reviews (ticket_id, reviewer_id, decision, feedback, created_at) VALUES (?, ?, 'APPROVED', ?, datetime('now'))"
        ).bind(ticketId, member.id, String(payload.feedback || '').trim()).run();

        const approvedRow = await env.DB.prepare(
          "SELECT COUNT(*) as cnt FROM ticket_reviews WHERE ticket_id = ? AND decision = 'APPROVED'"
        ).bind(ticketId).first();
        const approvalsCount = approvedRow?.cnt || 1;
        const requiredApprovals = ticket.required_approvals || 2;

        if (approvalsCount >= requiredApprovals) {
          await env.DB.prepare(`
            UPDATE access_tickets
            SET status = 'APPROVED',
                approver_id = ?,
                resolved_at = datetime('now'),
                expires_at = datetime('now', '+' || COALESCE(duration_minutes, 1440) || ' minutes')
            WHERE id = ?
          `).bind(member.id, ticketId).run();
          if (linkedTask) {
            await env.DB.prepare(
              "UPDATE tasks SET status = 'COMPLETED', version = version + 1, updated_at = datetime('now') WHERE id = ?"
            ).bind(linkedTask.id).run();
          }
          await logAudit(env, member.handle || member.name, 'AI_ACTION_SIGN_OFF_TICKET', `ticket_${ticketId}`, `2-Peer verification complete (${approvalsCount}/${requiredApprovals}) via AI`, 'SUCCESS');
          return jsonResponse({ success: true, action: 'SIGN_OFF_TICKET', message: `Ticket #${ticketId} verified (${approvalsCount}/${requiredApprovals}) and task completed.` });
        }

        await logAudit(env, member.handle || member.name, 'AI_ACTION_PARTIAL_VERIFY', `ticket_${ticketId}`, `Verified ticket #${ticketId} (${approvalsCount}/${requiredApprovals}) via AI`, 'SUCCESS');
        return jsonResponse({ success: true, action: 'SIGN_OFF_TICKET', message: `Recorded your verification (${approvalsCount}/${requiredApprovals}) for ticket #${ticketId}.` });
      }

      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can sign off non-sprint tickets.' }, 403);
      await env.DB.prepare(`
        UPDATE access_tickets
        SET status = 'APPROVED',
            approver_id = ?,
            resolved_at = datetime('now'),
            expires_at = datetime('now', '+' || COALESCE(duration_minutes, 30) || ' minutes')
        WHERE id = ?
      `).bind(member.id, ticketId).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_SIGN_OFF_TICKET', `ticket_${ticketId}`, `Signed off ticket #${ticketId}`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'SIGN_OFF_TICKET', message: `Ticket #${ticketId} signed off successfully.` });
    }

    if (actionType === 'DENY_TICKET') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can deny tickets.' }, 403);
      const ticketId = parseInt(payload.ticket_id, 10);
      if (!ticketId) return jsonResponse({ error: 'Ticket ID required.' }, 400);
      await env.DB.prepare("UPDATE access_tickets SET status = 'DENIED', approver_id = ?, resolved_at = datetime('now') WHERE id = ?").bind(member.id, ticketId).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_DENY_TICKET', `ticket_${ticketId}`, `Denied ticket #${ticketId}`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'DENY_TICKET', message: `Ticket #${ticketId} has been denied.` });
    }

    if (actionType === 'START_VOTING') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can initiate voting sessions.' }, 403);
      const title = (payload.title || 'Sprint Peer Performance Review').trim();
      const description = payload.description || 'Anonymous peer evaluation session';
      const membersRes = await env.DB.prepare('SELECT COUNT(*) as count FROM members WHERE is_allowed = 1').first();
      const totalEligible = payload.total_eligible || membersRes?.count || 1;

      await env.DB.prepare("UPDATE voting_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE status = 'ACTIVE'").run();

      const ins = await env.DB.prepare(
        "INSERT INTO voting_sessions (title, description, session_type, status, total_eligible, created_by, created_at) VALUES (?, ?, 'PERFORMANCE', 'ACTIVE', ?, ?, datetime('now'))"
      ).bind(title, description, totalEligible, member.id).run();

      const newId = ins.meta?.last_row_id;
      const activeMembers = await env.DB.prepare('SELECT id, name FROM members WHERE is_allowed = 1').all();
      for (const m of (activeMembers.results || [])) {
        await env.DB.prepare('INSERT INTO voting_options (session_id, candidate_member_id, label) VALUES (?, ?, ?)').bind(newId, m.id, m.name).run();
      }

      await logAudit(env, member.handle || member.name, 'AI_ACTION_START_VOTING', `voting_session_${newId}`, `Host launched voting session #${newId}`, 'SUCCESS');
      return jsonResponse({ success: true, action: 'START_VOTING', message: `Voting session #${newId} ("${title}") is now ACTIVE.`, sessionId: newId });
    }

    if (actionType === 'TRANSFER_HOST') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can transfer admin authority.' }, 403);
      const targetId = parseInt(payload.target_member_id, 10);
      if (!targetId) return jsonResponse({ error: 'target_member_id is required.' }, 400);
      if (targetId === member.id) return jsonResponse({ error: 'You are already the Team Host.' }, 400);

      const targetMember = await env.DB.prepare('SELECT id, name, handle, is_allowed FROM members WHERE id = ?').bind(targetId).first();
      if (!targetMember || targetMember.is_allowed !== 1) return jsonResponse({ error: 'Target member not found or not approved.' }, 404);

      await env.DB.batch([
        env.DB.prepare("UPDATE members SET is_host = 1, role = 'Team Host & Lead', team_track = 'lead' WHERE id = ?").bind(targetId),
        env.DB.prepare("UPDATE members SET is_host = 0, role = 'Software Engineer', team_track = 'backend' WHERE id = ?").bind(member.id)
      ]);

      await logAudit(env, member.handle || member.name, 'AI_ACTION_TRANSFER_HOST', `member_${targetId}`, `Transferred host authority to ${targetMember.name}`);
      return jsonResponse({ success: true, action: 'TRANSFER_HOST', message: `Team Host authority transferred to ${targetMember.name}.`, newHostId: targetId });
    }

    if (actionType === 'SEND_TASKLET') {
      let receiverId = parseInt(payload.receiver_id, 10);
      if (!receiverId && payload.receiver) receiverId = await resolveMemberId(env, payload.receiver);
      if (!receiverId) return jsonResponse({ error: 'Valid receiver member is required.' }, 400);

      const receiver = await env.DB.prepare('SELECT id, name, handle FROM members WHERE id = ?').bind(receiverId).first();
      if (!receiver) return jsonResponse({ error: 'Receiver member not found.' }, 404);

      const title = (payload.title || 'Workspace Ping').trim();
      const description = (payload.description || '').trim();

      const ins = await env.DB.prepare(`
        INSERT INTO tasklets (sender_id, receiver_id, title, description, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PENDING', datetime('now'), datetime('now'))
      `).bind(member.id, receiverId, title, description).run();

      const newId = ins.meta?.last_row_id;
      await logAudit(env, member.handle || member.name, 'AI_ACTION_SEND_TASKLET', `tasklet_${newId}`, `Sent tasklet to ${receiver.name} (@${receiver.handle}): "${title}"`);

      return jsonResponse({
        success: true,
        action: 'SEND_TASKLET',
        message: `Tasklet delivered directly to ${receiver.name}'s workspace inbox.`,
        taskletId: newId
      });
    }

    if (actionType === 'SEND_FEEDBACK') {
      let receiverId = parseInt(payload.receiver_id, 10);
      if (!receiverId && payload.receiver) receiverId = await resolveMemberId(env, payload.receiver);
      if (!receiverId) return jsonResponse({ error: 'Valid receiver member is required.' }, 400);
      const receiver = await env.DB.prepare('SELECT id, name, handle FROM members WHERE id = ?').bind(receiverId).first();
      if (!receiver) return jsonResponse({ error: 'Receiver member not found.' }, 404);

      const title = (payload.title || 'Peer Feedback').trim();
      const description = (payload.description || '').trim();
      const category = (payload.category || 'KUDOS').toUpperCase();
      const isAnon = payload.is_anonymous ? 1 : 0;

      const ins = await env.DB.prepare(`
        INSERT INTO tasklets (sender_id, receiver_id, title, description, status, type, category, is_anonymous, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PENDING', 'FEEDBACK', ?, ?, datetime('now'), datetime('now'))
      `).bind(member.id, receiverId, title, description, category, isAnon).run();

      const newId = ins.meta?.last_row_id;
      await logAudit(env, isAnon ? 'ANONYMOUS' : (member.handle || member.name), 'AI_ACTION_SEND_FEEDBACK', `tasklet_${newId}`, `Sent ${isAnon ? 'anonymous ' : ''}feedback to ${receiver.name}`);
      return jsonResponse({
        success: true,
        action: 'SEND_FEEDBACK',
        message: `${isAnon ? 'Anonymous feedback' : 'Feedback'} delivered to ${receiver.name}.`,
        taskletId: newId
      });
    }

    if (actionType === 'CLOSE_VOTING') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can close voting sessions.' }, 403);
      const active = payload.session_id
        ? await env.DB.prepare('SELECT id, title FROM voting_sessions WHERE id = ?').bind(parseInt(payload.session_id, 10)).first()
        : await env.DB.prepare("SELECT id, title FROM voting_sessions WHERE status = 'ACTIVE' ORDER BY id DESC LIMIT 1").first();
      if (!active) return jsonResponse({ error: 'No active voting session found.' }, 404);

      await env.DB.prepare("UPDATE voting_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ?").bind(active.id).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_CLOSE_VOTING', `voting_session_${active.id}`, `Closed voting session #${active.id}`);
      return jsonResponse({
        success: true,
        action: 'CLOSE_VOTING',
        message: `Voting session #${active.id} ("${active.title}") closed and tallies revealed.`,
        sessionId: active.id
      });
    }

    if (actionType === 'RAISE_TICKET') {
      const title = (payload.title || '').trim();
      const reason = (payload.reason || 'Requested via Xenon Oracle').trim();
      const scope = (payload.scope || 'workspace_elevated').trim();
      const duration = Math.max(5, Math.min(240, parseInt(payload.duration_minutes || 30, 10)));
      if (!title) return jsonResponse({ error: 'Ticket title is required.' }, 400);

      const ins = await env.DB.prepare(`
        INSERT INTO access_tickets (requester_id, title, reason, scope, duration_minutes, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'PENDING_APPROVAL', datetime('now'))
      `).bind(member.id, title, reason, scope, duration).run();

      const newId = ins.meta?.last_row_id;
      await logAudit(env, member.handle || member.name, 'AI_ACTION_RAISE_TICKET', `ticket_${newId}`, `Raised 2-Man ticket "${title}" for scope "${scope}"`, 'PENDING');
      return jsonResponse({
        success: true,
        action: 'RAISE_TICKET',
        message: `Access ticket #${newId} ("${title}") raised for peer sign-off.`,
        ticketId: newId
      });
    }

    if (actionType === 'PING_MEETING') {
      if (!isHostMember(member)) return jsonResponse({ error: 'Forbidden: Only Host can broadcast live meeting pings.' }, 403);
      const ev = payload.event_id
        ? await env.DB.prepare('SELECT id, title FROM calendar_events WHERE id = ?').bind(parseInt(payload.event_id, 10)).first()
        : await env.DB.prepare("SELECT id, title FROM calendar_events WHERE event_type IN ('MEETING', 'RETRO') ORDER BY id DESC LIMIT 1").first();
      if (!ev) return jsonResponse({ error: 'No meeting event found to ping.' }, 404);

      await env.DB.prepare('UPDATE calendar_events SET is_live = 1 WHERE id = ?').bind(ev.id).run();
      await logAudit(env, member.handle || member.name, 'AI_ACTION_PING_MEETING', `cal_${ev.id}`, `Broadcasted live ping for "${ev.title}"`);
      return jsonResponse({
        success: true,
        action: 'PING_MEETING',
        message: `Live meeting ping broadcasted for "${ev.title}".`,
        eventId: ev.id
      });
    }

    return jsonResponse({ error: `Unrecognized action type: ${actionType}` }, 400);
}
