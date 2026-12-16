/**
 * Unified API Client for Frontier AI
 * Uses HttpOnly session cookies automatically via credentials: 'include'
 */

const GET_CACHE = new Map();
const IN_FLIGHT_GET = new Map();
const CACHE_TTL_MS = 10000;
const UNCACHED_PREFIXES = ['/api/auth/', '/api/voting/'];

async function request(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const isCacheableGet = method === 'GET' && !UNCACHED_PREFIXES.some(p => url.startsWith(p));

  if (method !== 'GET') {
    GET_CACHE.clear();
  } else if (isCacheableGet) {
    const cached = GET_CACHE.get(url);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return cached.data;
    }
    if (IN_FLIGHT_GET.has(url)) {
      return IN_FLIGHT_GET.get(url);
    }
  }

  const exec = (async () => {
    options.headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    options.credentials = 'include';

    const res = await fetch(url, options);

    const contentType = res.headers.get('content-type') || '';
    let data = null;
    if (contentType.includes('application/json')) {
      data = await res.json();
    } else {
      data = await res.text();
    }

    if (!res.ok) {
      const errorMsg = (data && data.error) || (typeof data === 'string' ? data : `HTTP ${res.status}`);
      const err = new Error(errorMsg);
      err.status = res.status;
      err.data = data;
      throw err;
    }

    if (isCacheableGet) {
      GET_CACHE.set(url, { data, ts: Date.now() });
    }
    return data;
  })();

  if (isCacheableGet) {
    IN_FLIGHT_GET.set(url, exec);
    try {
      return await exec;
    } finally {
      IN_FLIGHT_GET.delete(url);
    }
  }

  return exec;
}

export function clearApiCache() {
  GET_CACHE.clear();
}

export const api = {
  // Auth & Personal Dashboard
  getCurrentUser: () => request('/api/auth/current'),
  getPersonalDashboard: () => request('/api/dashboard/personal'),
  loginAs: (payload) => request('/api/auth/login-as', { method: 'POST', body: JSON.stringify(payload) }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  applyForAccess: (payload) => request('/api/auth/apply', { method: 'POST', body: JSON.stringify(payload) }),
  checkApplicationStatus: (email) => request(`/api/auth/application-status?email=${encodeURIComponent(email)}`),

  // Tasks
  getTasks: () => request('/api/tasks'),
  createTask: (task) => request('/api/tasks', { method: 'POST', body: JSON.stringify(task) }),
  updateTask: (taskId, update) => request(`/api/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify(update) }),
  deleteTask: (taskId) => request(`/api/tasks/${taskId}`, { method: 'DELETE' }),
  submitAssignedTaskReview: (taskId, decision, notes, submission_version) =>
    request(`/api/tasks/${taskId}/review`, { method: 'POST', body: JSON.stringify({ decision, notes, submission_version }) }),
  previewPlanImport: (markdown) =>
    request('/api/plans/import/preview', { method: 'POST', body: JSON.stringify({ markdown }) }),
  commitPlanImport: (markdown, trackOverrides = {}) =>
    request('/api/plans/import/commit', { method: 'POST', body: JSON.stringify({ markdown, trackOverrides }) }),

  // Meetings & Calendar
  getMeetings: async () => {
    const [slotsRes, calRes] = await Promise.all([
      request('/api/meetings/slots'),
      request('/api/calendar')
    ]);
    return {
      slots: slotsRes.slots || [],
      events: calRes.events || []
    };
  },
  createMeeting: (event) => request('/api/calendar', { method: 'POST', body: JSON.stringify(event) }),
  updateMeetingSlot: (slotId, data) => request(`/api/meetings/slots/${slotId}`, { method: 'PATCH', body: JSON.stringify(data) }),
  pingMeeting: (eventId) => request(`/api/calendar/${eventId}/ping`, { method: 'POST' }),
  endMeeting: (eventId) => request(`/api/calendar/${eventId}/end`, { method: 'POST' }),
  deleteCalendarEvent: (eventId) => request(`/api/calendar/${eventId}`, { method: 'DELETE' }),

  // Voting & Peer Review
  getVotingCurrent: (sessionId = 0) => request(`/api/voting/current${sessionId ? `?session_id=${sessionId}` : ''}`),
  createVotingSession: (data) => request('/api/voting/create', { method: 'POST', body: JSON.stringify(data) }),
  claimBallotToken: (sessionId) => request('/api/voting/token', { method: 'POST', body: JSON.stringify({ session_id: sessionId }) }),
  castBallot: (ballot) => request('/api/voting/cast', { method: 'POST', body: JSON.stringify(ballot) }),
  closeVotingSession: (sessionId) => request('/api/voting/close', { method: 'POST', body: JSON.stringify({ session_id: sessionId }) }),
  deleteVotingSession: (sessionId) => request(`/api/voting/${sessionId}`, { method: 'DELETE' }),

  // Members & Governance
  getMembers: () => request('/api/members'),
  getPendingMembers: () => request('/api/members/pending'),
  onboardMember: (member) => request('/api/members', { method: 'POST', body: JSON.stringify(member) }),
  approveMember: (memberId, role, team_track) => request(`/api/members/${memberId}/approve`, { method: 'POST', body: JSON.stringify({ role, team_track }) }),
  rejectMember: (memberId) => request(`/api/members/${memberId}/reject`, { method: 'POST' }),
  updateMember: (memberId, data) => request(`/api/members/${memberId}`, { method: 'PATCH', body: JSON.stringify(data) }),
  removeMember: (memberId) => request(`/api/members/${memberId}`, { method: 'DELETE' }),
  transferHost: (targetMemberId, newRole, newTrack) => request('/api/members/transfer-host', { method: 'POST', body: JSON.stringify({ target_member_id: targetMemberId, new_role: newRole, new_track: newTrack }) }),

  // Peer Tasklets
  getTasklets: () => request('/api/tasklets'),
  createTasklet: (tasklet) => request('/api/tasklets', { method: 'POST', body: JSON.stringify(tasklet) }),
  updateTasklet: (taskletId, status) => request(`/api/tasklets/${taskletId}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  deleteTasklet: (taskletId) => request(`/api/tasklets/${taskletId}`, { method: 'DELETE' }),

  // Governance & Tickets
  getTickets: () => request('/api/tickets'),
  createTicket: (ticket) => request('/api/tickets', { method: 'POST', body: JSON.stringify(ticket) }),
  signOffTicket: (ticketId, feedback = '') => request(`/api/tickets/${ticketId}/approve`, { method: 'POST', body: JSON.stringify({ feedback }) }),
  reviewTicket: (ticketId, decision, feedback = '') => request(`/api/tickets/${ticketId}/review`, { method: 'POST', body: JSON.stringify({ decision, feedback }) }),
  denyTicket: (ticketId) => request(`/api/tickets/${ticketId}/deny`, { method: 'POST' }),

  // Audit Logs & Disaster Recovery
  getAuditEvents: () => request('/api/audit'),
  verifyAuditChain: () => request('/api/audit/verify'),
  exportBackup: () => request('/api/disaster-recovery/export', { method: 'POST' }),

  // Frontier Oracle AI
  getOracleThreads: () => request('/api/ai/threads'),
  getOracleMessages: (threadId) => request(`/api/ai/threads/${threadId}/messages`),
  deleteOracleThreads: () => request('/api/ai/threads', { method: 'DELETE' }),
  chatOracle: (message, threadId = null) => request('/api/ai/chat', { method: 'POST', body: JSON.stringify({ message, threadId }) }),
  executeAction: (action, payload) => request('/api/ai/execute', { method: 'POST', body: JSON.stringify({ action, payload }) })
};
