import React, { useState, useEffect } from 'react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { Modal } from './Modal';
import { Shield, FileText, Download, Check, X, Search, Plus } from 'lucide-react';
import { formatISTTime } from '../utils/time';
import { normalizeExternalUrl } from '../utils/url';

export function SettingsView() {
  const { currentUser, isHost } = useAuth();
  const toast = useToast();
  const [tickets, setTickets] = useState([]);
  const [auditEvents, setAuditEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchAudit, setSearchAudit] = useState('');
  const [isTicketModalOpen, setIsTicketModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState('verify'); // 'verify' | 'access'
  const [tasks, setTasks] = useState([]);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [deliverableUrl, setDeliverableUrl] = useState('');
  const [deliverableNotes, setDeliverableNotes] = useState('');
  const [commitLinksText, setCommitLinksText] = useState('');
  const [feedbackByTicket, setFeedbackByTicket] = useState({});
  const [ticketTitle, setTicketTitle] = useState('');
  const [ticketScope, setTicketScope] = useState('dr_export');
  const [ticketReason, setTicketReason] = useState('');
  const [ticketDuration, setTicketDuration] = useState(30);

  const loadSettingsData = async () => {
    try {
      if (currentUser) {
        try {
          const [tRes, tasksRes] = await Promise.all([
            api.getTickets(),
            api.getTasks().catch(() => ({ tasks: [] }))
          ]);
          if (tRes && tRes.tickets) setTickets(tRes.tickets);
          const allTasks = tasksRes?.tasks || [];
          setTasks(allTasks);
          const submittable = allTasks.filter(t => (isHost || t.assignee_id === currentUser.id) && t.status !== 'COMPLETED' && t.status !== 'REVIEW');
          if (submittable.length > 0 && !selectedTaskId) {
            setSelectedTaskId(String(submittable[0].id));
          }
        } catch (_) { }
      }
      if (isHost) {
        try {
          const aRes = await api.getAuditEvents();
          if (aRes && aRes.events) setAuditEvents(aRes.events);
        } catch (_) { }
      }
    } catch (e) {
      console.error('Failed to load settings data:', e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSettingsData();
    const onWorkspaceUpdate = () => loadSettingsData();
    window.addEventListener('frontier:workspace-updated', onWorkspaceUpdate);
    return () => window.removeEventListener('frontier:workspace-updated', onWorkspaceUpdate);
  }, [currentUser?.id, isHost]);

  const handleRaiseTicket = async (e) => {
    e.preventDefault();
    if (modalMode === 'verify') {
      const task = tasks.find(t => String(t.id) === String(selectedTaskId));
      if (!task) {
        toast.error('Please select a sprint task to submit for verification.');
        return;
      }
      const trimmedDeliverable = deliverableUrl.trim();
      let nextDeliverable = task.deliverable_url || '';
      if (trimmedDeliverable) {
        const normalized = normalizeExternalUrl(trimmedDeliverable);
        if (!normalized) {
          toast.error('Deliverable link must be a valid http:// or https:// URL');
          return;
        }
        nextDeliverable = normalized;
      }
      try {
        await api.updateTask(task.id, {
          status: 'REVIEW',
          deliverable_url: nextDeliverable,
          deliverable_notes: deliverableNotes.trim() || task.deliverable_notes || '',
          commit_links: commitLinksText.trim() ? commitLinksText : undefined,
          version: task.version
        });
        setIsTicketModalOpen(false);
        setDeliverableUrl('');
        setDeliverableNotes('');
        setCommitLinksText('');
        toast.success(`Submitted Task #${task.id} for 2-peer verification`);
        window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
        await loadSettingsData();
      } catch (err) {
        toast.error(`Failed to submit task: ${err.message}`);
      }
      return;
    }

    if (!ticketTitle.trim() || !ticketReason.trim() || !ticketScope.trim()) return;
    try {
      await api.createTicket({
        title: ticketTitle.trim(),
        scope: ticketScope.trim(),
        reason: ticketReason.trim(),
        duration_minutes: parseInt(ticketDuration, 10) || 30
      });
      setIsTicketModalOpen(false);
      setTicketTitle('');
      setTicketReason('');
      toast.success('Elevated access ticket raised for peer sign-off');
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadSettingsData();
    } catch (err) {
      toast.error(`Failed to raise ticket: ${err.message}`);
    }
  };

  const handleSignOffTicket = async (ticketId) => {
    try {
      await api.signOffTicket(ticketId);
      toast.success('Ticket approved');
      await loadSettingsData();
    } catch (err) {
      toast.error(`Approval failed: ${err.message}`);
    }
  };

  const handleDenyTicket = async (ticketId) => {
    try {
      await api.denyTicket(ticketId);
      toast.info('Ticket denied');
      await loadSettingsData();
    } catch (err) {
      toast.error(`Denial failed: ${err.message}`);
    }
  };

  const handleVerifyChain = async () => {
    try {
      const res = await api.verifyAuditChain();
      if (res?.valid) {
        toast.success(`Audit chain verified (${res.totalChecked} entries intact)`);
      } else {
        toast.error(`Audit chain broken at entry #${res?.brokenAtId}`);
      }
    } catch (err) {
      toast.error(`Verification failed: ${err.message}`);
    }
  };

  const handleExportBackup = async () => {
    try {
      const res = await api.exportBackup();
      if (res && res.snapshot) {
        const blob = new Blob([JSON.stringify(res.snapshot, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `xenon_backup_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast.success('Snapshot exported');
      }
    } catch (err) {
      toast.error(`Export failed: ${err.message}`);
    }
  };

  const filteredAudit = auditEvents.filter(ev => {
    if (!searchAudit.trim()) return true;
    const query = searchAudit.toLowerCase();
    return (
      (ev.actor_handle && ev.actor_handle.toLowerCase().includes(query)) ||
      (ev.action && ev.action.toLowerCase().includes(query)) ||
      (ev.details && ev.details.toLowerCase().includes(query)) ||
      (ev.status && ev.status.toLowerCase().includes(query))
    );
  });

  return (
    <div className="view-container">
      <div className="view-header">
        <div className="view-title-group">
          <h2>Sprint Verifier & Audit</h2>
          <p>2-peer deliverable verifications, audit events, and data snapshots</p>
        </div>

        <div className="view-actions">
          {currentUser && (
            <button className="btn btn-primary" onClick={() => setIsTicketModalOpen(true)}>
              <Plus size={15} /> Submit for Verification
            </button>
          )}
          {isHost && (
            <button className="btn btn-secondary" onClick={handleExportBackup}>
              <Download size={15} /> Export Snapshot
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>Loading records...</div>
      ) : (
        <>
          {/* 2-Man Rule Access Tickets */}
          {currentUser ? (
            <div className="card">
              <h3 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '14px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Shield size={16} style={{ color: 'var(--google-amber)' }} /> 2-Peer Sprint Verifications & Tickets
              </h3>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {tickets.map(ticket => (
                  <div key={ticket.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', padding: '12px 14px', background: 'var(--bg-surface-elevated)', borderRadius: 'var(--radius-sm)' }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{ticket.title}</div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        {ticket.scope === 'SPRINT_VERIFY'
                          ? `Sprint Verify (${ticket.approvals_count || 0}/${ticket.required_approvals || 2})`
                          : `Scope: ${ticket.scope}`} • Submitter: @{ticket.requester_handle || ticket.requester_name || ticket.requester_id} • Status: {ticket.status}
                      </div>
                      {ticket.reason && <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginTop: '4px' }}>"{ticket.reason}"</div>}
                      {(ticket.task_deliverable_url || ticket.task_commit_links?.length > 0) && (() => {
                        const safeDeliverable = normalizeExternalUrl(ticket.task_deliverable_url);
                        return (
                          <div style={{ marginTop: '4px', fontSize: '0.74rem', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                            {ticket.task_deliverable_url && (
                              safeDeliverable ? (
                                <a href={safeDeliverable} target="_blank" rel="noreferrer" style={{ color: 'var(--google-blue)' }}>
                                  View Deliverable Link ↗
                                </a>
                              ) : (
                                <span style={{ color: 'var(--text-muted)' }}>
                                  Deliverable: {ticket.task_deliverable_url}
                                </span>
                              )
                            )}
                            {(ticket.task_commit_links || []).map((link, idx) => {
                              const safeCommitUrl = normalizeExternalUrl(link);
                              if (!safeCommitUrl) return null;
                              const shaMatch = safeCommitUrl.match(/\/commit\/([a-fA-F0-9]{7,40})/);
                              const label = shaMatch ? `Commit ${shaMatch[1].slice(0, 7)} ↗` : `Commit ${idx + 1} ↗`;
                              return (
                                <a
                                  key={safeCommitUrl}
                                  href={safeCommitUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: '0.7rem',
                                    padding: '1px 7px',
                                    borderRadius: 'var(--radius-pill)',
                                    background: 'var(--bg-surface)',
                                    border: '1px solid var(--border-subtle)',
                                    color: 'var(--google-blue)',
                                    textDecoration: 'none'
                                  }}
                                >
                                  {label}
                                </a>
                              );
                            })}
                          </div>
                        );
                      })()}
                      {ticket.reviews?.length > 0 && (
                        <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
                          {ticket.reviews.map(r => `@${r.reviewer_handle || r.reviewer_name}: ${r.decision}${r.feedback ? ` ("${r.feedback}")` : ''}`).join(' · ')}
                        </div>
                      )}
                    </div>

                    {ticket.status === 'PENDING_APPROVAL' && (
                      ticket.requester_id === currentUser.id || ticket.task_assignee_id === currentUser.id ? (
                        <span style={{ fontSize: '0.74rem', color: 'var(--google-amber)', fontWeight: 500 }}>
                          Awaiting 2-peer verification
                        </span>
                      ) : (ticket.reviews || []).some(r => r.reviewer_id === currentUser.id) ? (
                        <span style={{ fontSize: '0.74rem', color: 'var(--google-green)', fontWeight: 500 }}>
                          You verified ({ticket.approvals_count || 0}/{ticket.required_approvals || 2})
                        </span>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '220px' }}>
                          {ticket.scope === 'SPRINT_VERIFY' && (
                            <input
                              className="form-input"
                              style={{ padding: '5px 8px', fontSize: '0.74rem' }}
                              placeholder="Leave verification feedback..."
                              value={feedbackByTicket[ticket.id] || ''}
                              onChange={e => setFeedbackByTicket(prev => ({ ...prev, [ticket.id]: e.target.value }))}
                            />
                          )}
                          <div className="view-actions">
                            <button
                              className="btn btn-primary"
                              style={{ padding: '4px 10px', fontSize: '0.76rem' }}
                              onClick={async () => {
                                if (ticket.scope === 'SPRINT_VERIFY') {
                                  try {
                                    const fb = (feedbackByTicket[ticket.id] || '').trim() || 'Verified in Sprint Verifier';
                                    const res = await api.reviewTicket(ticket.id, 'APPROVED', fb);
                                    toast.success(res.taskCompleted ? '2/2 Verified — Task completed!' : `Verified (${res.approvalsCount}/${res.requiredApprovals})`);
                                    window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
                                    await loadSettingsData();
                                  } catch (err) { toast.error(err.message); }
                                } else {
                                  handleSignOffTicket(ticket.id);
                                }
                              }}
                            >
                              <Check size={12} /> {ticket.scope === 'SPRINT_VERIFY' ? 'Verify' : 'Sign Off'}
                            </button>
                            <button
                              className="btn btn-secondary"
                              style={{ padding: '4px 10px', fontSize: '0.76rem', color: 'var(--google-red)' }}
                              onClick={async () => {
                                if (ticket.scope === 'SPRINT_VERIFY') {
                                  try {
                                    const fb = (feedbackByTicket[ticket.id] || '').trim() || 'Changes requested in Sprint Verifier';
                                    await api.reviewTicket(ticket.id, 'CHANGES_REQUESTED', fb);
                                    toast.info('Changes requested — returned to In Progress');
                                    window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
                                    await loadSettingsData();
                                  } catch (err) { toast.error(err.message); }
                                } else {
                                  handleDenyTicket(ticket.id);
                                }
                              }}
                            >
                              <X size={12} /> {ticket.scope === 'SPRINT_VERIFY' ? 'Changes' : 'Deny'}
                            </button>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                ))}

                {tickets.length === 0 && (
                  <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
                    No deliverables or tickets awaiting verification.
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="card" style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)' }}>
              Sign in to raise or review 2-Man Rule governance tickets.
            </div>
          )}

          {/* Tamper-Evident Audit Trail (Host Only) */}
          {isHost && (
            <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
              <h3 style={{ fontSize: '0.96rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FileText size={16} style={{ color: 'var(--google-blue)' }} /> Tamper-Evident Audit Events
              </h3>

              <div className="view-actions" style={{ flex: '1 1 auto', justifyContent: 'flex-end' }}>
                <button className="btn btn-secondary" style={{ padding: '5px 10px', fontSize: '0.76rem' }} onClick={handleVerifyChain}>
                  Verify Hash Chain
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', background: 'var(--bg-surface-elevated)', padding: '6px 12px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--border-default)', flex: '1 1 150px', maxWidth: '220px' }}>
                <Search size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                <input
                  type="text"
                  placeholder="Filter audit events..."
                  value={searchAudit}
                  onChange={e => setSearchAudit(e.target.value)}
                  style={{ background: 'transparent', border: 'none', outline: 'none', fontSize: '0.82rem', width: '100%', minWidth: 0 }}
                />
                </div>
              </div>
            </div>

            <div className="table-scroll-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Details</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredAudit.slice(0, 30).map(ev => (
                  <tr key={ev.id}>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      {formatISTTime(ev.timestamp)}
                    </td>
                    <td style={{ fontWeight: 500 }}>@{ev.actor_handle}</td>
                    <td>
                      <span className="track-tag track-frontend" style={{ fontSize: '0.68rem' }}>
                        {ev.action}
                      </span>
                    </td>
                    <td style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{ev.details}</td>
                    <td>
                      <span style={{ fontSize: '0.72rem', fontWeight: 600, color: ev.status === 'SUCCESS' ? 'var(--google-green)' : ev.status === 'DENIED' ? 'var(--google-red)' : 'var(--google-amber)' }}>
                        {ev.status}
                      </span>
                    </td>
                  </tr>
                ))}
                {filteredAudit.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: '30px', color: 'var(--text-muted)' }}>
                      No audit events match your filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
            {filteredAudit.length > 30 && (
              <div style={{ padding: '10px 14px', fontSize: '0.76rem', color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
                Showing latest 30 of {filteredAudit.length} matching audit events.
              </div>
            )}
            </div>
          )}
        </>
      )}

      <Modal
        isOpen={isTicketModalOpen}
        onClose={() => setIsTicketModalOpen(false)}
        title={modalMode === 'verify' ? 'Submit Deliverable for 2-Peer Verification' : 'Raise Elevated Access Request'}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setIsTicketModalOpen(false)}>Cancel</button>
            <button type="submit" form="ticketForm" className="btn btn-primary">
              {modalMode === 'verify' ? 'Submit for Verification' : 'Submit Request'}
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
          <button
            type="button"
            className={`btn ${modalMode === 'verify' ? 'btn-primary' : 'btn-secondary'}`}
            style={{ flex: 1, fontSize: '0.78rem' }}
            onClick={() => setModalMode('verify')}
          >
            Sprint Deliverable
          </button>
          <button
            type="button"
            className={`btn ${modalMode === 'access' ? 'btn-primary' : 'btn-secondary'}`}
            style={{ flex: 1, fontSize: '0.78rem' }}
            onClick={() => setModalMode('access')}
          >
            Elevated Access
          </button>
        </div>

        <form id="ticketForm" onSubmit={handleRaiseTicket} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {modalMode === 'verify' ? (
            <>
              <div className="form-group">
                <label>Sprint Task to Verify *</label>
                <select
                  className="form-select"
                  value={selectedTaskId}
                  onChange={e => setSelectedTaskId(e.target.value)}
                  required
                >
                  {tasks.filter(t => (isHost || t.assignee_id === currentUser?.id) && t.status !== 'COMPLETED' && t.status !== 'REVIEW').length === 0 ? (
                    <option value="">No eligible tasks in To Do / In Progress</option>
                  ) : (
                    tasks
                      .filter(t => (isHost || t.assignee_id === currentUser?.id) && t.status !== 'COMPLETED' && t.status !== 'REVIEW')
                      .map(t => (
                        <option key={t.id} value={t.id}>
                          #{t.id} {t.title} ({t.status})
                        </option>
                      ))
                  )}
                </select>
              </div>
              <div className="form-group">
                <label>Deliverable Link (PR, Commit, or Docs URL)</label>
                <input
                  className="form-input"
                  value={deliverableUrl}
                  onChange={e => setDeliverableUrl(e.target.value)}
                  placeholder="https://github.com/..."
                />
              </div>
              <div className="form-group">
                <label>GitHub Commit Links (Optional, one per line)</label>
                <textarea
                  className="form-textarea"
                  rows={2}
                  value={commitLinksText}
                  onChange={e => setCommitLinksText(e.target.value)}
                  placeholder="https://github.com/org/repo/commit/..."
                  style={{ fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }}
                />
              </div>
              <div className="form-group">
                <label>Verification Notes</label>
                <textarea
                  className="form-textarea"
                  rows={3}
                  value={deliverableNotes}
                  onChange={e => setDeliverableNotes(e.target.value)}
                  placeholder="What should your 2 peer reviewers check?"
                />
              </div>
            </>
          ) : (
            <>
              <div className="form-group">
                <label>Request Title *</label>
                <input
                  className="form-input"
                  value={ticketTitle}
                  onChange={e => setTicketTitle(e.target.value)}
                  placeholder="e.g. Temporary DR Snapshot Export Access"
                  required
                />
              </div>
              <div className="form-grid-2">
                <div className="form-group">
                  <label>Privilege Scope *</label>
                  <select className="form-select" value={ticketScope} onChange={e => setTicketScope(e.target.value)}>
                    <option value="dr_export">dr_export</option>
                    <option value="task_admin">task_admin</option>
                    <option value="elevated_host_temp">elevated_host_temp</option>
                  </select>
                </div>
                <div className="form-group">
                  <label>Duration (min)</label>
                  <input
                    type="number"
                    min={5}
                    max={240}
                    className="form-input"
                    value={ticketDuration}
                    onChange={e => setTicketDuration(e.target.value)}
                  />
                </div>
              </div>
              <div className="form-group">
                <label>Justification / Reason *</label>
                <textarea
                  className="form-textarea"
                  rows={3}
                  value={ticketReason}
                  onChange={e => setTicketReason(e.target.value)}
                  placeholder="Explain why temporary elevated access is needed..."
                  required
                />
              </div>
            </>
          )}
        </form>
      </Modal>
    </div>
  );
}
