import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import {
  Sparkles, Send, Play, CheckCircle, RotateCcw, Trash2,
  Video, Kanban, Vote, Users, Shield, ArrowUpRight, Radio, Slash, ChevronDown, ChevronUp, Activity, X, PanelRight
} from 'lucide-react';
import { ChatMarkdown } from './ChatMarkdown';
import { parseActionFromContent } from '../utils/ai';

const WELCOME_MSG = {
  id: 'welcome',
  role: 'model',
  text: 'Ready to help with sprint status, peer tasklets, 2-peer deliverable verifications, and workspace actions.'
};

export function AgenticWorkspace({ onOpenClassicView }) {
  const { currentUser, isHost } = useAuth();
  const toast = useToast();
  const [messages, setMessages] = useState([WELCOME_MSG]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [executingMsgId, setExecutingMsgId] = useState(null);
  const [threadId, setThreadId] = useState(null);
  const [historyLoadedForUser, setHistoryLoadedForUser] = useState(null);
  const [executedActions, setExecutedActions] = useState({});
  const [showPulseRail, setShowPulseRail] = useState(true);
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [showMobilePulse, setShowMobilePulse] = useState(false);
  const [pulse, setPulse] = useState({
    myTasks: [],
    allTasksCount: 0,
    liveEvent: null,
    voting: null,
    pendingTasklets: [],
    pendingTickets: [],
    pendingMembers: [],
    recentActivity: []
  });
  const messagesEndRef = useRef(null);

  const loadPulse = async () => {
    try {
      const [tasksRes, meetingsRes, votingRes] = await Promise.all([
        api.getTasks().catch(() => ({ tasks: [] })),
        api.getMeetings().catch(() => ({ events: [] })),
        api.getVotingCurrent().catch(() => null)
      ]);
      const tasks = tasksRes?.tasks || [];
      const myTasks = currentUser ? tasks.filter(t => t.assignee_id === currentUser.id && t.status !== 'COMPLETED') : [];
      const events = meetingsRes?.events || [];
      const liveEvent = events.find(ev => Number(ev.is_live) === 1) || null;

      let pendingTasklets = [];
      let pendingTickets = [];
      let pendingMembers = [];
      let recentActivity = [];
      if (currentUser) {
        const [taskletsRes, ticketsRes, membersPendRes, personalRes] = await Promise.all([
          api.getTasklets().catch(() => ({ tasklets: [] })),
          api.getTickets().catch(() => ({ tickets: [] })),
          isHost ? api.getPendingMembers().catch(() => ({ pending: [] })) : Promise.resolve({ pending: [] }),
          api.getPersonalDashboard().catch(() => ({ recentActivity: [] }))
        ]);
        pendingTasklets = (taskletsRes?.tasklets || []).filter(t => t.receiver_id === currentUser.id && t.status !== 'DONE');
        pendingTickets = (ticketsRes?.tickets || []).filter(tk => tk.status === 'PENDING_APPROVAL');
        pendingMembers = membersPendRes?.pending || [];
        recentActivity = personalRes?.recentActivity || [];
      }

      setPulse({
        myTasks,
        allTasksCount: tasks.filter(t => t.status !== 'COMPLETED').length,
        liveEvent,
        voting: votingRes?.session || null,
        pendingTasklets,
        pendingTickets,
        pendingMembers,
        recentActivity
      });
    } catch { }
  };

  useEffect(() => {
    loadPulse();
    const onUpdate = () => loadPulse();
    window.addEventListener('frontier:workspace-updated', onUpdate);
    return () => window.removeEventListener('frontier:workspace-updated', onUpdate);
  }, [currentUser?.id, isHost]);

  useEffect(() => {
    if (!currentUser) {
      setMessages([WELCOME_MSG]);
      setThreadId(null);
      setHistoryLoadedForUser(null);
      return;
    }
    if (historyLoadedForUser === currentUser.id) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await api.getOracleThreads();
        const latest = res?.threads?.[0];
        if (!latest || cancelled) {
          setHistoryLoadedForUser(currentUser.id);
          return;
        }
        const msgRes = await api.getOracleMessages(latest.id);
        if (cancelled) return;
        const loaded = (msgRes?.messages || []).map(m => ({
          id: m.id,
          role: m.sender_role === 'user' ? 'user' : 'model',
          text: m.content,
          action: m.sender_role === 'model' ? parseActionFromContent(m.content) : null
        }));
        if (loaded.length > 0) {
          setThreadId(latest.id);
          setMessages(loaded);
        }
        setHistoryLoadedForUser(currentUser.id);
      } catch {
        setHistoryLoadedForUser(currentUser.id);
      }
    })();
    return () => { cancelled = true; };
  }, [currentUser?.id, historyLoadedForUser]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const sendPrompt = async (promptText) => {
    const trimmed = (promptText || '').trim();
    if (!trimmed || loading) return;
    if (!currentUser) {
      toast.info('Please sign in first to use Xenon Oracle.');
      return;
    }

    setInput('');
    setShowSlashMenu(false);
    setMessages(prev => [...prev, { id: Date.now(), role: 'user', text: trimmed }]);
    setLoading(true);
    try {
      const res = await api.chatOracle(trimmed, threadId);
      if (res?.reply) {
        setThreadId(res.threadId);
        setMessages(prev => [
          ...prev,
          {
            id: Date.now() + 1,
            role: 'model',
            text: res.reply,
            action: res.action || parseActionFromContent(res.reply)
          }
        ]);
      }
    } catch (err) {
      setMessages(prev => [...prev, { id: Date.now() + 1, role: 'model', text: `Oracle Error: ${err.message}` }]);
    } finally {
      setLoading(false);
    }
  };

  const handleExecuteAction = async (msgId, actionObj) => {
    if (executingMsgId === msgId) return;
    setExecutingMsgId(msgId);
    try {
      const actionName = actionObj.action;
      const payload = { ...actionObj };
      delete payload.action;
      const res = await api.executeAction(actionName, payload);
      const successMsg = res.message || 'Action executed successfully';
      setExecutedActions(prev => ({ ...prev, [msgId]: successMsg }));
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated', { detail: { action: actionName } }));
      toast.success(successMsg);
    } catch (err) {
      toast.error(`Action failed: ${err.message}`);
    } finally {
      setExecutingMsgId(null);
    }
  };

  const handleNewChat = () => {
    setThreadId(null);
    setMessages([WELCOME_MSG]);
    setExecutedActions({});
  };

  const handleClearHistory = async () => {
    try {
      await api.deleteOracleThreads();
      handleNewChat();
      toast.info('Oracle chat history cleared');
    } catch (err) {
      toast.error(`Failed to clear history: ${err.message}`);
    }
  };

  const slashCommands = [
    { cmd: '/sprint', label: 'Summarize my sprint', desc: 'Active tasks, deadlines, and blockers', prompt: 'Summarize my active sprint tasks and deadlines', hostOnly: false },
    { cmd: '/tasklet', label: 'Send a peer tasklet', desc: 'Ping a teammate with a quick micro-task', prompt: 'Send a tasklet to @', hostOnly: false },
    { cmd: '/kudos', label: 'Send anonymous feedback', desc: 'Deliver private or kudos feedback', prompt: 'Send anonymous feedback kudos to @', hostOnly: false },
    { cmd: '/verify', label: 'Check sprint verifications', desc: 'See deliverables awaiting 2-peer sign-off', prompt: 'Which sprint tasks or deliverables need peer verification?', hostOnly: false },
    { cmd: '/allot', label: 'Allot sprint task', desc: 'Create and assign a new task', prompt: 'Create task: ', hostOnly: true },
    { cmd: '/vote', label: 'Host peer review vote', desc: 'Launch an anonymous ballot round', prompt: 'Launch a peer performance voting session', hostOnly: true },
    { cmd: '/sync', label: 'Schedule team sync', desc: 'Create a calendar event & slot', prompt: 'Schedule meeting: Sprint Alignment Sync', hostOnly: true }
  ].filter(c => !c.hostOnly || isHost);

  const starterCards = [
    { title: 'Sprint Pulse', desc: 'Check my active tasks and upcoming deadlines', prompt: 'Summarize my active sprint tasks and deadlines' },
    { title: 'Peer Tasklet', desc: 'Send a quick micro-task or ping to a teammate', prompt: 'Send a tasklet to @' },
    { title: 'Team Roster', desc: 'See who is on backend, frontend, and lead tracks', prompt: 'Who is on the team and what are their roles?' },
    isHost
      ? { title: 'Allot Task', desc: 'Create and assign a sprint deliverable', prompt: 'Create task: ' }
      : { title: 'Sprint Verifier', desc: 'Check deliverables waiting for 2-peer sign-off', prompt: 'Which sprint tasks or deliverables need peer verification?' }
  ];

  const isFreshWelcome = messages.length === 1 && messages[0].id === 'welcome';

  const handleInputChange = (e) => {
    const val = e.target.value;
    setInput(val);
    setShowSlashMenu(val.startsWith('/'));
  };

  const applySlashCommand = (cmdObj) => {
    setShowSlashMenu(false);
    if (cmdObj.prompt.endsWith('@') || cmdObj.prompt.endsWith(': ')) {
      setInput(cmdObj.prompt);
    } else {
      sendPrompt(cmdObj.prompt);
    }
  };

  return (
    <div className={`agentic-layout ${showPulseRail ? '' : 'pulse-collapsed'}`}>
      {/* Compact Mobile Pulse Strip (hidden on desktop > 1024px) */}
      <div className="mobile-pulse-strip">
        <button
          className="btn btn-secondary"
          style={{ padding: '5px 11px', fontSize: '0.74rem' }}
          onClick={() => setShowMobilePulse(prev => !prev)}
        >
          <span>Pulse</span>
          {showMobilePulse ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>

        {pulse.liveEvent && (
          <a
            href={pulse.liveEvent.join_url || `/api/meetings/join/${pulse.liveEvent.id}`}
            target="_blank"
            rel="noreferrer"
            className="btn btn-primary"
            style={{ padding: '5px 11px', fontSize: '0.74rem', textDecoration: 'none', background: 'var(--google-green)', borderColor: 'var(--google-green)' }}
          >
            <Radio size={12} /> Live Call
          </a>
        )}

        <button
          className="btn btn-secondary"
          style={{ padding: '5px 11px', fontSize: '0.74rem' }}
          onClick={() => onOpenClassicView('tasks')}
        >
          <Kanban size={12} style={{ color: 'var(--google-blue)' }} />
          Tasks ({pulse.myTasks.length}/{pulse.allTasksCount})
        </button>

        <button
          className="btn btn-secondary"
          style={{ padding: '5px 11px', fontSize: '0.74rem' }}
          onClick={() => onOpenClassicView('peers')}
        >
          <Users size={12} style={{ color: 'var(--google-green)' }} />
          Inbox ({pulse.pendingTasklets.length})
        </button>

        {pulse.voting && (
          <button
            className="btn btn-secondary"
            style={{ padding: '5px 11px', fontSize: '0.74rem' }}
            onClick={() => onOpenClassicView('voting')}
          >
            <Vote size={12} style={{ color: 'var(--google-purple)' }} />
            Vote {pulse.voting.status}
          </button>
        )}
      </div>

      {/* Left: Oracle Conversation Canvas */}
      <div className="agentic-chat-pane">
        <div className="agentic-chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <div style={{
              width: '32px', height: '32px', borderRadius: '10px',
              background: 'var(--google-blue-container)', color: 'var(--google-blue)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0
            }}>
              <Sparkles size={16} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span>Oracle</span>
                {currentUser && (
                  <span className={`track-tag ${isHost ? 'track-lead' : 'track-backend'}`} style={{ fontSize: '0.62rem' }}>
                    {isHost ? 'TEAM LEAD' : 'CONTRIBUTOR'}
                  </span>
                )}
              </div>
              <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {currentUser
                  ? `Signed in as ${currentUser.name} • Type / for quick commands`
                  : 'Sign in to unlock personalized workspace actions'}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
            <button
              className="btn-icon desktop-pulse-toggle"
              onClick={() => setShowPulseRail(prev => !prev)}
              title={showPulseRail ? 'Hide workspace pulse' : 'Show workspace pulse'}
              aria-label={showPulseRail ? 'Hide workspace pulse' : 'Show workspace pulse'}
            >
              <PanelRight size={15} />
            </button>
            <button className="btn-icon" onClick={handleNewChat} title="New conversation" aria-label="New conversation">
              <RotateCcw size={14} />
            </button>
            {currentUser && (
              <button className="btn-icon" onClick={handleClearHistory} title="Clear saved history" aria-label="Clear saved history" style={{ color: 'var(--google-red)' }}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Chat Feed or Clean Empty State */}
        <div className="oracle-chat-feed">
          {isFreshWelcome ? (
            <div className="agentic-empty-state">
              <div style={{
                width: '44px', height: '44px', borderRadius: '14px', margin: '0 auto 12px',
                background: 'var(--google-blue-container)', color: 'var(--google-blue)',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                <Sparkles size={22} />
              </div>
              <h3 style={{ fontSize: '1.35rem', fontWeight: 600, marginBottom: '6px', letterSpacing: '-0.02em' }}>
                {currentUser ? `Hi ${currentUser.name}, what should we get done?` : 'What should we get done?'}
              </h3>
              <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                {WELCOME_MSG.text}
              </p>

              <div style={{
                display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: '8px',
                marginTop: '14px'
              }}>
                <span style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: 'var(--radius-pill)', background: 'var(--bg-surface-elevated)', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}>
                  <strong style={{ color: 'var(--google-blue)' }}>{pulse.allTasksCount}</strong> active sprint tasks
                </span>
                <span style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: 'var(--radius-pill)', background: 'var(--bg-surface-elevated)', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}>
                  <strong style={{ color: 'var(--google-green)' }}>{pulse.pendingTasklets.length}</strong> inbox tasklets
                </span>
                {pulse.voting && (
                  <span style={{ fontSize: '0.74rem', padding: '4px 10px', borderRadius: 'var(--radius-pill)', background: 'var(--bg-surface-elevated)', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}>
                    Vote: <strong style={{ color: 'var(--google-purple)' }}>{pulse.voting.status}</strong>
                  </span>
                )}
              </div>

              <div className="agentic-starter-grid">
                {starterCards.map(card => (
                  <button
                    key={card.title}
                    className="agentic-starter-card"
                    onClick={() => (card.prompt.endsWith('@') || card.prompt.endsWith(': ') ? setInput(card.prompt) : sendPrompt(card.prompt))}
                  >
                    <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-primary)' }}>{card.title}</span>
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: 1.35 }}>{card.desc}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map(msg => (
              <div
                key={msg.id}
                className={`chat-bubble ${msg.role === 'user' ? 'chat-bubble-user' : 'chat-bubble-model'}`}
              >
                {msg.role === 'model' ? (
                  <ChatMarkdown text={msg.text} />
                ) : (
                  <div style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>
                )}

                {msg.action && (
                  <div className="action-card">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                      <span className="track-tag track-frontend">
                        Action: {msg.action.action}
                      </span>
                      {executedActions[msg.id] && (
                        <span style={{ fontSize: '0.74rem', color: 'var(--google-green)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <CheckCircle size={12} /> Executed
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '10px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      {msg.action.title && <div><strong>Title:</strong> {msg.action.title}</div>}
                      {msg.action.status && <div><strong>Status:</strong> {msg.action.status}</div>}
                      {msg.action.assigned_to && <div><strong>Assignee:</strong> @{msg.action.assigned_to}</div>}
                      {msg.action.receiver && <div><strong>To:</strong> @{msg.action.receiver}</div>}
                      {msg.action.is_anonymous && <div><strong>Mode:</strong> Anonymous</div>}
                    </div>

                    {!executedActions[msg.id] ? (
                      <button
                        className="btn btn-primary"
                        style={{ width: '100%', padding: '7px 12px', fontSize: '0.78rem' }}
                        disabled={executingMsgId === msg.id}
                        onClick={() => handleExecuteAction(msg.id, msg.action)}
                      >
                        <Play size={12} /> {executingMsgId === msg.id ? 'Executing...' : 'Confirm & Execute'}
                      </button>
                    ) : (
                      <div style={{ fontSize: '0.75rem', color: 'var(--google-green)', fontWeight: 500 }}>
                        {executedActions[msg.id]}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
          {loading && (
            <div className="chat-bubble chat-bubble-model">
              <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Oracle is thinking...</span>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input Bar with Slash Command Menu */}
        <form
          className="oracle-input-bar"
          onSubmit={(e) => { e.preventDefault(); sendPrompt(input); }}
        >
          {showSlashMenu && (
            <div className="slash-menu">
              {slashCommands.map(c => (
                <button
                  key={c.cmd}
                  type="button"
                  className="slash-item"
                  onClick={() => applySlashCommand(c)}
                >
                  <div>
                    <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--google-blue)', fontWeight: 600, marginRight: '8px' }}>
                      {c.cmd}
                    </span>
                    <span style={{ fontWeight: 500 }}>{c.label}</span>
                  </div>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{c.desc}</span>
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            className="btn-icon"
            title="Slash commands"
            onClick={() => setShowSlashMenu(prev => !prev)}
          >
            <Slash size={14} />
          </button>

          <input
            type="text"
            className="form-input oracle-composer-input"
            placeholder={currentUser ? 'Ask Oracle or type / for commands...' : 'Sign in to chat with Oracle...'}
            value={input}
            onChange={handleInputChange}
          />

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '38px', height: '38px', padding: 0, borderRadius: '50%', flexShrink: 0 }}
            disabled={loading || !input.trim() || !currentUser}
          >
            <Send size={15} />
          </button>
        </form>
      </div>

      {/* Right: Live Workspace Pulse Rail (Bottom Sheet on Mobile) */}
      {showMobilePulse && (
        <div className="mobile-pulse-backdrop" onClick={() => setShowMobilePulse(false)} />
      )}
      <div className={`agentic-pulse-rail ${showMobilePulse ? 'mobile-expanded' : ''}`}>
        {showMobilePulse && (
          <div className="mobile-pulse-sheet-header">
            <span style={{ fontWeight: 600, fontSize: '0.88rem' }}>Workspace Pulse</span>
            <button type="button" className="btn-icon" onClick={() => setShowMobilePulse(false)} title="Close">
              <X size={15} />
            </button>
          </div>
        )}
        {isHost && pulse.pendingMembers.length > 0 && (
          <div className="card" style={{ border: '1px solid var(--google-amber)', padding: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <span style={{ fontWeight: 600, fontSize: '0.84rem', color: 'var(--google-amber)' }}>
                Registration Requests ({pulse.pendingMembers.length})
              </span>
              <button className="btn-icon" style={{ width: '28px', height: '28px' }} onClick={() => onOpenClassicView('peers')} title="Review in Team & Peers">
                <ArrowUpRight size={13} />
              </button>
            </div>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
              {pulse.pendingMembers[0].name} ({pulse.pendingMembers[0].email}) awaiting approval.
            </div>
          </div>
        )}
        {pulse.liveEvent && (
          <div className="card" style={{ border: '1px solid var(--google-green)', padding: '14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--google-green)', fontWeight: 600, fontSize: '0.78rem', marginBottom: '6px' }}>
              <Radio size={14} /> LIVE MEETING NOW
            </div>
            <div style={{ fontWeight: 600, fontSize: '0.9rem', marginBottom: '10px' }}>{pulse.liveEvent.title}</div>
            {(pulse.liveEvent.join_url || pulse.liveEvent.meeting_link) && (
              <a
                href={pulse.liveEvent.join_url || `/api/meetings/join/${pulse.liveEvent.id}`}
                target="_blank"
                rel="noreferrer"
                className="btn btn-primary"
                style={{ width: '100%', fontSize: '0.78rem', textDecoration: 'none' }}
              >
                <Video size={14} /> Join Live Call
              </a>
            )}
          </div>
        )}

        <div className="card" style={{ padding: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
            <span style={{ fontWeight: 600, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Kanban size={15} style={{ color: 'var(--google-blue)' }} /> My Active Tasks ({pulse.myTasks.length})
            </span>
            <button className="btn-icon" style={{ width: '28px', height: '28px' }} onClick={() => onOpenClassicView('tasks')} title="Open Tasks Board">
              <ArrowUpRight size={13} />
            </button>
          </div>
          {pulse.myTasks.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {pulse.myTasks.slice(0, 4).map(t => (
                <div key={t.id} style={{ fontSize: '0.78rem', padding: '7px 9px', background: 'var(--bg-surface-elevated)', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontWeight: 500 }}>#{t.id} {t.title}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>{t.status} • {t.track}</div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              {pulse.allTasksCount} active sprint tasks total.
            </div>
          )}
        </div>

        <div className="card" style={{ padding: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <span style={{ fontWeight: 600, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Vote size={15} style={{ color: 'var(--google-purple)' }} /> Consensus Booth
            </span>
            <button className="btn-icon" style={{ width: '28px', height: '28px' }} onClick={() => onOpenClassicView('voting')} title="Open Peer Review">
              <ArrowUpRight size={13} />
            </button>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
            {pulse.voting ? `${pulse.voting.title} (${pulse.voting.status})` : 'No active voting session.'}
          </div>
        </div>

        <div className="card" style={{ padding: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <span style={{ fontWeight: 600, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Users size={15} style={{ color: 'var(--google-green)' }} /> Inbox & Tasklets ({pulse.pendingTasklets.length})
            </span>
            <button className="btn-icon" style={{ width: '28px', height: '28px' }} onClick={() => onOpenClassicView('peers')} title="Open Team & Peers">
              <ArrowUpRight size={13} />
            </button>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
            {pulse.pendingTasklets.length > 0
              ? `${pulse.pendingTasklets.length} pending peer tasklet(s)/feedback.`
              : 'Your peer inbox is clear.'}
          </div>
        </div>

        <div className="card" style={{ padding: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
            <span style={{ fontWeight: 600, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Shield size={15} style={{ color: 'var(--google-amber)' }} /> Sprint Verifier ({pulse.pendingTickets.length})
            </span>
            <button className="btn-icon" style={{ width: '28px', height: '28px' }} onClick={() => onOpenClassicView('settings')} title="Open Sprint Verifier">
              <ArrowUpRight size={13} />
            </button>
          </div>
          {pulse.pendingTickets.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }}>
              {pulse.pendingTickets.slice(0, 2).map(tk => (
                <div key={tk.id} style={{ padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-elevated)', fontSize: '0.76rem' }}>
                  <div style={{ fontWeight: 600, marginBottom: '2px' }}>{tk.title}</div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginBottom: '6px' }}>
                    {tk.requester_name} · {tk.scope === 'SPRINT_VERIFY' ? `${tk.approvals_count || 0}/${tk.required_approvals || 2} verified` : `${tk.scope} · ${tk.duration_minutes}m`}
                  </div>
                  {currentUser && tk.requester_id !== currentUser.id && tk.task_assignee_id !== currentUser.id &&
                    !(tk.reviews || []).some(r => r.reviewer_id === currentUser.id) && (
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ flex: 1, padding: '4px 8px', fontSize: '0.72rem' }}
                        onClick={async () => {
                          try {
                            const res = await api.reviewTicket(tk.id, 'APPROVED', 'Verified from Command Pulse');
                            toast.success(res.taskCompleted ? `Verified & completed task!` : `Verified ticket #${tk.id}`);
                            window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
                          } catch (err) { toast.error(err.message); }
                        }}
                      >
                        {tk.scope === 'SPRINT_VERIFY' ? 'Verify' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ flex: 1, padding: '4px 8px', fontSize: '0.72rem' }}
                        onClick={async () => {
                          try {
                            if (tk.scope === 'SPRINT_VERIFY') {
                              await api.reviewTicket(tk.id, 'CHANGES_REQUESTED', 'Changes requested from Command Pulse');
                            } else {
                              await api.denyTicket(tk.id);
                            }
                            toast.info(`Updated ticket #${tk.id}`);
                            window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
                          } catch (err) { toast.error(err.message); }
                        }}
                      >
                        {tk.scope === 'SPRINT_VERIFY' ? 'Changes' : 'Deny'}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
              No deliverables awaiting peer verification.
            </div>
          )}
        </div>

        <div className="card" style={{ padding: '14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span style={{ fontWeight: 600, fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Activity size={15} style={{ color: 'var(--google-blue)' }} /> Recent Activity
            </span>
          </div>
          {pulse.recentActivity.length > 0 ? (
            <div className="pulse-activity-list">
              {pulse.recentActivity.slice(0, 5).map(ev => (
                <div key={ev.id} className="pulse-activity-item">
                  <span className="pulse-activity-action">{ev.action}</span>
                  <span className="pulse-activity-meta">@{ev.actor_handle}</span>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>No recent events logged.</div>
          )}
        </div>
      </div>
    </div>
  );
}
