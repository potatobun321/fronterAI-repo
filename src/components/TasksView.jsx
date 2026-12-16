import React, { useState, useEffect } from 'react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { Modal } from './Modal';
import { ConfirmModal } from './ConfirmModal';
import { Plus, Clock, AlertCircle, ExternalLink, Trash2, Upload } from 'lucide-react';
import { normalizeExternalUrl } from '../utils/url';

export function TasksView() {
  const { currentUser, isHost, members } = useAuth();
  const toast = useToast();
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [filterTrack, setFilterTrack] = useState('all');
  const [mode, setMode] = useState('all'); // 'all' or 'mine'

  // Modals
  const [isAllotModalOpen, setIsAllotModalOpen] = useState(false);
  const [selectedTask, setSelectedTask] = useState(null);
  const [isUpdateModalOpen, setIsUpdateModalOpen] = useState(false);
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const [occError, setOccError] = useState(null);

  // Form states
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newTrack, setNewTrack] = useState('backend');
  const [newAssigneeId, setNewAssigneeId] = useState('');
  const [newDeadline, setNewDeadline] = useState('');

  // Update states
  const [updateStatus, setUpdateStatus] = useState('');
  const [deliverableUrl, setDeliverableUrl] = useState('');
  const [deliverableNotes, setDeliverableNotes] = useState('');
  const [commitLinksText, setCommitLinksText] = useState('');
  const [reviewFeedback, setReviewFeedback] = useState('');
  const [reviewSubmitting, setReviewSubmitting] = useState(false);

  // Weekly Plan Importer & Assigned Reviewer states
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importMarkdown, setImportMarkdown] = useState('');
  const [importPreview, setImportPreview] = useState(null);
  const [importErrors, setImportErrors] = useState([]);
  const [importLoading, setImportLoading] = useState(false);
  const [trackOverrides, setTrackOverrides] = useState({});
  const [assignedReviewNotes, setAssignedReviewNotes] = useState('');
  const [assignedReviewSubmitting, setAssignedReviewSubmitting] = useState(false);

  const loadTasks = async () => {
    try {
      const res = await api.getTasks();
      if (res && res.tasks) setTasks(res.tasks);
      setLoadError(null);
    } catch (err) {
      console.error('Failed to load tasks:', err);
      setLoadError(err.message || 'Failed to load tasks');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTasks();
    const onWorkspaceUpdate = () => loadTasks();
    window.addEventListener('frontier:workspace-updated', onWorkspaceUpdate);
    return () => window.removeEventListener('frontier:workspace-updated', onWorkspaceUpdate);
  }, []);

  const handleAllotTask = async (e) => {
    e.preventDefault();
    if (!newTitle.trim() || submitting) return;

    setSubmitting(true);
    try {
      await api.createTask({
        title: newTitle.trim(),
        description: newDesc.trim(),
        track: newTrack,
        assignee_id: newAssigneeId ? parseInt(newAssigneeId, 10) : currentUser?.id,
        deadline: newDeadline || undefined
      });
      setIsAllotModalOpen(false);
      setNewTitle('');
      setNewDesc('');
      setNewTrack('backend');
      setNewAssigneeId('');
      setNewDeadline('');
      toast.success('Task created successfully');
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      toast.error(`Error allotting task: ${err.message}`);
    } finally {
      setSubmitting(false);
    }
  };

  const openUpdateModal = (task) => {
    setSelectedTask(task);
    setUpdateStatus(task.status);
    setDeliverableUrl(task.deliverable_url || '');
    setDeliverableNotes(task.deliverable_notes || '');
    setCommitLinksText(Array.isArray(task.commit_links) ? task.commit_links.join('\n') : '');
    setReviewFeedback('');
    setOccError(null);
    setIsUpdateModalOpen(true);
  };

  const handlePeerReview = async (decision) => {
    if (!selectedTask?.verification?.ticket_id) return;
    setReviewSubmitting(true);
    try {
      const res = await api.reviewTicket(selectedTask.verification.ticket_id, decision, reviewFeedback.trim());
      toast.success(
        decision === 'APPROVED'
          ? (res.taskCompleted ? '2/2 Verified — Task completed!' : `Verified (${res.approvalsCount}/${res.requiredApprovals})`)
          : 'Changes requested — returned to In Progress'
      );
      setIsUpdateModalOpen(false);
      setSelectedTask(null);
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      toast.error(err.message || 'Verification failed');
    } finally {
      setReviewSubmitting(false);
    }
  };

  const handleUpdateTask = async (e) => {
    e.preventDefault();
    if (!selectedTask || submitting) return;

    const trimmedDeliverable = deliverableUrl.trim();
    let normalizedDeliverable = '';
    if (trimmedDeliverable) {
      normalizedDeliverable = normalizeExternalUrl(trimmedDeliverable);
      if (!normalizedDeliverable) {
        toast.error('Deliverable link must be a valid http:// or https:// URL');
        return;
      }
    }

    setSubmitting(true);
    try {
      await api.updateTask(selectedTask.id, {
        status: updateStatus,
        deliverable_url: normalizedDeliverable,
        deliverable_notes: deliverableNotes.trim(),
        commit_links: commitLinksText,
        version: selectedTask.version // OCC version lock check
      });
      setIsUpdateModalOpen(false);
      setSelectedTask(null);
      toast.success('Task updated');
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      if (err.status === 409) {
        setOccError(err.data?.error || 'Concurrency conflict: this task was modified by another peer.');
        toast.error('Version conflict: task was modified elsewhere');
      } else {
        toast.error(`Failed to update task: ${err.message}`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!selectedTask) return;
    try {
      await api.deleteTask(selectedTask.id);
      setIsDeleteConfirmOpen(false);
      setIsUpdateModalOpen(false);
      setSelectedTask(null);
      toast.info('Task deleted');
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      toast.error(`Failed to delete task: ${err.message}`);
    }
  };

  const handlePreviewImport = async () => {
    if (!importMarkdown.trim() || importLoading) return;
    setImportLoading(true);
    setImportErrors([]);
    setImportPreview(null);
    setTrackOverrides({});
    try {
      const res = await api.previewPlanImport(importMarkdown);
      setImportPreview(res);
      const initialTracks = {};
      (res.cards || []).forEach(c => {
        if (c.state === 'new' && c.track) initialTracks[c.id] = c.track;
      });
      setTrackOverrides(initialTracks);
    } catch (err) {
      if (Array.isArray(err.data?.errors) && err.data.errors.length > 0) {
        setImportErrors(err.data.errors);
      } else {
        setImportErrors([{ field: 'plan', message: err.message || 'Preview failed' }]);
      }
    } finally {
      setImportLoading(false);
    }
  };

  const handleCommitImport = async () => {
    if (!importMarkdown.trim() || importLoading) return;
    setImportLoading(true);
    setImportErrors([]);
    try {
      const res = await api.commitPlanImport(importMarkdown, trackOverrides);
      toast.success(res.message || 'Weekly plan imported');
      setIsImportModalOpen(false);
      setImportMarkdown('');
      setImportPreview(null);
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      toast.error(err.message || 'Import commit failed');
      if (Array.isArray(err.data?.errors)) setImportErrors(err.data.errors);
    } finally {
      setImportLoading(false);
    }
  };

  const handleAssignedReview = async (decision) => {
    if (!selectedTask || assignedReviewSubmitting) return;
    setAssignedReviewSubmitting(true);
    try {
      const res = await api.submitAssignedTaskReview(
        selectedTask.id,
        decision,
        assignedReviewNotes.trim(),
        selectedTask.version
      );
      toast.success(res.decision === 'APPROVED' ? 'Deliverable approved & completed' : 'Changes requested — returned to In Progress');
      setIsUpdateModalOpen(false);
      setSelectedTask(null);
      setAssignedReviewNotes('');
      window.dispatchEvent(new CustomEvent('frontier:workspace-updated'));
      await loadTasks();
    } catch (err) {
      toast.error(err.message || 'Review submission failed');
    } finally {
      setAssignedReviewSubmitting(false);
    }
  };

  const isCompletedLockedForMember = Boolean(
    !isHost && selectedTask && selectedTask.status === 'COMPLETED' && selectedTask.verification?.status !== 'APPROVED'
  );
  const canEditSelectedTask = Boolean(
    isHost || (currentUser && selectedTask && selectedTask.assignee_id === currentUser.id && !isCompletedLockedForMember)
  );
  const canSelectCompleted = Boolean(
    !selectedTask?.reviewer_id && (isHost || selectedTask?.verification?.status === 'APPROVED')
  );

  // Filter tasks
  const filteredTasks = tasks.filter(t => {
    if (mode === 'mine' && currentUser && t.assignee_id !== currentUser.id) return false;
    if (mode === 'reviews' && currentUser && t.reviewer_id !== currentUser.id) return false;
    if (filterTrack !== 'all' && t.track !== filterTrack) return false;
    return true;
  });

  const columns = [
    { id: 'TODO', label: 'To Do', color: 'var(--text-muted)' },
    { id: 'IN_PROGRESS', label: 'In Progress', color: 'var(--google-blue)' },
    { id: 'REVIEW', label: 'In Review', color: 'var(--google-purple)' },
    { id: 'COMPLETED', label: 'Completed', color: 'var(--google-green)' }
  ];

  return (
    <div className="view-container">
      <div className="view-header">
        <div className="view-title-group">
          <h2>Tasks</h2>
          <p>Sprint deliverables and progress board</p>
        </div>

        <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
          {/* Track Filters */}
          <div style={{ display: 'flex', background: 'var(--bg-surface)', padding: '3px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--border-subtle)' }}>
            {['all', 'frontend', 'backend', 'lead'].map(tr => (
              <button
                key={tr}
                onClick={() => setFilterTrack(tr)}
                style={{
                  padding: '4px 12px',
                  borderRadius: 'var(--radius-pill)',
                  border: 'none',
                  fontSize: '0.78rem',
                  fontWeight: 500,
                  textTransform: 'capitalize',
                  cursor: 'pointer',
                  background: filterTrack === tr ? 'var(--google-blue-container)' : 'transparent',
                  color: filterTrack === tr ? 'var(--google-blue-text)' : 'var(--text-secondary)'
                }}
              >
                {tr}
              </button>
            ))}
          </div>

          {/* Mode Switcher */}
          <div style={{ display: 'flex', background: 'var(--bg-surface)', padding: '3px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--border-subtle)' }}>
            <button
              onClick={() => setMode('all')}
              style={{
                padding: '4px 12px',
                borderRadius: 'var(--radius-pill)',
                border: 'none',
                fontSize: '0.78rem',
                cursor: 'pointer',
                background: mode === 'all' ? 'var(--google-blue-container)' : 'transparent',
                color: mode === 'all' ? 'var(--google-blue-text)' : 'var(--text-secondary)'
              }}
            >
              All Tasks
            </button>
            <button
              onClick={() => setMode('mine')}
              style={{
                padding: '4px 12px',
                borderRadius: 'var(--radius-pill)',
                border: 'none',
                fontSize: '0.78rem',
                cursor: 'pointer',
                background: mode === 'mine' ? 'var(--google-blue-container)' : 'transparent',
                color: mode === 'mine' ? 'var(--google-blue-text)' : 'var(--text-secondary)'
              }}
            >
              My work
            </button>
            <button
              onClick={() => setMode('reviews')}
              style={{
                padding: '4px 12px',
                borderRadius: 'var(--radius-pill)',
                border: 'none',
                fontSize: '0.78rem',
                cursor: 'pointer',
                background: mode === 'reviews' ? 'var(--google-blue-container)' : 'transparent',
                color: mode === 'reviews' ? 'var(--google-blue-text)' : 'var(--text-secondary)'
              }}
            >
              My reviews
            </button>
          </div>

          {/* Host Only Import & Allot Task */}
          {isHost && (
            <>
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setImportPreview(null);
                  setImportErrors([]);
                  setIsImportModalOpen(true);
                }}
              >
                <Upload size={15} /> Import Plan
              </button>
              <button className="btn btn-primary" onClick={() => setIsAllotModalOpen(true)}>
                <Plus size={16} /> Allot Task
              </button>
            </>
          )}
        </div>
      </div>

      {loading ? (
        <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>Loading tasks...</div>
      ) : loadError ? (
        <div className="card" style={{ padding: '24px', textAlign: 'center', color: 'var(--google-red)' }}>
          <div style={{ marginBottom: '10px' }}>Failed to load tasks: {loadError}</div>
          <button className="btn btn-secondary" onClick={loadTasks}>Retry</button>
        </div>
      ) : (
        <div className="kanban-board">
          {columns.map(col => {
            const colTasks = filteredTasks.filter(t => t.status === col.id);
            return (
              <div key={col.id} className="kanban-col">
                <div className="kanban-col-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: col.color }}></span>
                    <span>{col.label}</span>
                  </div>
                  <span style={{ fontSize: '0.78rem', opacity: 0.6 }}>{colTasks.length}</span>
                </div>

                <div className="kanban-col-tasks">
                  {colTasks.map(task => (
                    <div key={task.id} className="task-card" onClick={() => openUpdateModal(task)}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '6px' }}>
                        <span className={`track-tag track-${task.track}`}>{task.track}</span>
                        <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>v{task.version}</span>
                      </div>
                      <div className="task-card-title">{task.title}</div>
                      {task.description && <div className="task-card-desc">{task.description}</div>}

                      <div className="task-card-footer">
                        <span>@{task.assignee_handle || 'unassigned'}</span>
                        {task.deadline && (
                          <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                            <Clock size={12} /> {task.deadline}
                          </span>
                        )}
                      </div>

                      {task.verification && (
                        <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.72rem' }}>
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: 'var(--radius-pill)',
                            background: task.verification.status === 'APPROVED'
                              ? 'var(--google-green-container)'
                              : task.verification.status === 'DENIED'
                                ? 'var(--google-red-container)'
                                : 'var(--google-purple-container, rgba(168, 199, 250, 0.14))',
                            color: task.verification.status === 'APPROVED'
                              ? 'var(--google-green-text)'
                              : task.verification.status === 'DENIED'
                                ? 'var(--google-red-text)'
                                : 'var(--google-purple)'
                          }}>
                            {task.verification.status === 'DENIED'
                              ? 'Changes Requested'
                              : `${task.verification.approvals_count}/${task.verification.required_approvals} Verified`}
                          </span>
                          {task.verification.reviews?.length > 0 && (
                            <span style={{ color: 'var(--text-muted)' }}>
                              {task.verification.reviews.length} review{task.verification.reviews.length > 1 ? 's' : ''}
                            </span>
                          )}
                        </div>
                      )}

                      {(task.deliverable_url || (task.commit_links && task.commit_links.length > 0)) && (() => {
                        const safeDeliverableHref = normalizeExternalUrl(task.deliverable_url);
                        return (
                          <div style={{ marginTop: '8px', paddingTop: '6px', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', fontSize: '0.72rem', color: 'var(--google-blue)' }}>
                            {task.deliverable_url && (
                              safeDeliverableHref ? (
                                <a
                                  href={safeDeliverableHref}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  title={safeDeliverableHref}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--google-blue)', textDecoration: 'underline', cursor: 'pointer' }}
                                >
                                  <ExternalLink size={12} /> Open Deliverable ↗
                                </a>
                              ) : (
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--text-secondary)' }}>
                                  <ExternalLink size={12} /> {task.deliverable_url}
                                </span>
                              )
                            )}
                            {task.commit_links?.length > 0 && (
                              <span style={{ padding: '1px 7px', borderRadius: 'var(--radius-pill)', background: 'var(--bg-surface-elevated)', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                                {task.commit_links.length} commit{task.commit_links.length > 1 ? 's' : ''}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  ))}

                  {colTasks.length === 0 && (
                    <div style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.8rem', border: '1px dashed var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
                      No tasks
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Host Allot Task Modal */}
      <Modal
        isOpen={isAllotModalOpen}
        onClose={() => setIsAllotModalOpen(false)}
        title="Allot New Sprint Task (Host Only)"
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setIsAllotModalOpen(false)}>Cancel</button>
            <button type="submit" form="allotTaskForm" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Creating...' : 'Create Task'}
            </button>
          </>
        }
      >
        <form id="allotTaskForm" onSubmit={handleAllotTask} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="form-group">
            <label>Task Title *</label>
            <input
              className="form-input"
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              placeholder="e.g. Implement Google OAuth State Verification"
              required
            />
          </div>

          <div className="form-group">
            <label>Description / Deliverable Specs</label>
            <textarea
              className="form-textarea"
              rows={3}
              value={newDesc}
              onChange={e => setNewDesc(e.target.value)}
              placeholder="Provide context, acceptance criteria or PR requirements..."
            />
          </div>

          <div className="form-grid-2">
            <div className="form-group">
              <label>Track</label>
              <select className="form-select" value={newTrack} onChange={e => setNewTrack(e.target.value)}>
                <option value="backend">Backend</option>
                <option value="frontend">Frontend</option>
                <option value="lead">Lead</option>
              </select>
            </div>

            <div className="form-group">
              <label>Assignee</label>
              <select className="form-select" value={newAssigneeId} onChange={e => setNewAssigneeId(e.target.value)}>
                <option value="">Select teammate...</option>
                {members.map(m => (
                  <option key={m.id} value={m.id}>{m.name} (@{m.handle})</option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-group">
            <label>Target Deadline</label>
            <input
              type="date"
              className="form-input"
              value={newDeadline}
              onChange={e => setNewDeadline(e.target.value)}
            />
          </div>
        </form>
      </Modal>

      {/* Task Update & Deliverable Modal */}
      <Modal
        isOpen={isUpdateModalOpen}
        onClose={() => setIsUpdateModalOpen(false)}
        title={`Task #${selectedTask?.id}: ${selectedTask?.title}`}
        footer={
          <>
            {isHost && selectedTask && (
              <button
                className="btn btn-secondary"
                style={{ marginRight: 'auto', color: 'var(--google-red)' }}
                onClick={() => setIsDeleteConfirmOpen(true)}
              >
                <Trash2 size={14} /> Delete
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={() => setIsUpdateModalOpen(false)}>
              {canEditSelectedTask ? 'Cancel' : 'Close'}
            </button>
            {canEditSelectedTask && (
              <button type="submit" form="editTaskForm" className="btn btn-primary" disabled={submitting}>
                {submitting ? 'Saving...' : 'Save Progress'}
              </button>
            )}
          </>
        }
      >
        {selectedTask && (
          <div style={{
            padding: '10px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-surface-elevated)',
            border: '1px solid var(--border-subtle)',
            marginBottom: '12px',
            fontSize: '0.8rem',
            lineHeight: 1.45
          }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', color: 'var(--text-muted)', marginBottom: (selectedTask.description || selectedTask.acceptance?.length > 0) ? '6px' : 0 }}>
              <span>Owner: <strong style={{ color: 'var(--text-primary)' }}>@{selectedTask.assignee_handle || 'unassigned'}</strong></span>
              {selectedTask.reviewer_handle && (
                <span>Reviewer: <strong style={{ color: 'var(--text-primary)' }}>@{selectedTask.reviewer_handle}</strong></span>
              )}
              <span>Track: <strong style={{ color: 'var(--text-primary)' }}>{selectedTask.track}</strong></span>
              {selectedTask.deadline && (
                <span>Due: <strong style={{ color: 'var(--text-primary)' }}>{selectedTask.deadline}</strong></span>
              )}
            </div>
            {selectedTask.description && (
              <div style={{ color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>{selectedTask.description}</div>
            )}
            {selectedTask.acceptance?.length > 0 && (
              <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid var(--border-subtle)' }}>
                <div style={{ fontWeight: 600, fontSize: '0.76rem', marginBottom: '4px' }}>Acceptance Criteria:</div>
                <ul style={{ margin: 0, paddingLeft: '18px', color: 'var(--text-secondary)', fontSize: '0.76rem' }}>
                  {selectedTask.acceptance.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {!canEditSelectedTask && selectedTask && (
          <div style={{
            padding: '8px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--google-blue-container)',
            color: 'var(--google-blue-text)',
            fontSize: '0.78rem',
            marginBottom: '12px',
            lineHeight: 1.4
          }}>
            {isCompletedLockedForMember
              ? 'This task is already marked Completed by the Team Lead and cannot be modified by members.'
              : 'Only the assignee or Team Lead can edit task status and deliverables. You can submit peer verification below when this task is in Review.'}
          </div>
        )}

        {occError && (
          <div style={{ background: 'var(--google-red-container)', color: 'var(--google-red-text)', padding: '10px 14px', borderRadius: 'var(--radius-sm)', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <AlertCircle size={16} />
            <div>{occError}</div>
          </div>
        )}

        <form id="editTaskForm" onSubmit={handleUpdateTask} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="form-group">
            <label>Status Transition</label>
            <select className="form-select" value={updateStatus} onChange={e => setUpdateStatus(e.target.value)} disabled={!canEditSelectedTask}>
              <option value="TODO">To Do</option>
              <option value="IN_PROGRESS">In Progress</option>
              <option value="REVIEW">In Review</option>
              <option value="COMPLETED" disabled={!canSelectCompleted}>
                {canSelectCompleted ? 'Completed' : 'Completed (Requires 2-Peer Verification)'}
              </option>
            </select>
          </div>

          <div className="form-group">
            <label>Deliverable Link (GitHub PR, Commit, or Docs URL)</label>
            <input
              className="form-input"
              value={deliverableUrl}
              onChange={e => setDeliverableUrl(e.target.value)}
              placeholder="https://github.com/..."
              disabled={!canEditSelectedTask}
            />
            {normalizeExternalUrl(deliverableUrl) && (
              <div style={{ marginTop: '6px' }}>
                <a
                  href={normalizeExternalUrl(deliverableUrl)}
                  target="_blank"
                  rel="noreferrer"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    fontSize: '0.74rem',
                    color: 'var(--google-blue)',
                    textDecoration: 'underline'
                  }}
                >
                  <ExternalLink size={12} /> Open Deliverable Link ↗
                </a>
              </div>
            )}
          </div>

          <div className="form-group">
            <label>Deliverable Notes</label>
            <textarea
              className="form-textarea"
              rows={2}
              value={deliverableNotes}
              onChange={e => setDeliverableNotes(e.target.value)}
              placeholder="Notes on PR merge, testing status, or architecture..."
              disabled={!canEditSelectedTask}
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
              disabled={!canEditSelectedTask}
            />
            {selectedTask?.commit_links?.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
                {selectedTask.commit_links.map((link, idx) => {
                  const safeCommitUrl = normalizeExternalUrl(link);
                  if (!safeCommitUrl) return null;
                  const shaMatch = safeCommitUrl.match(/\/commit\/([a-fA-F0-9]{7,40})/);
                  const label = shaMatch ? `Commit ${shaMatch[1].slice(0, 7)} ↗` : `Commit Link ${idx + 1} ↗`;
                  return (
                    <a
                      key={safeCommitUrl}
                      href={safeCommitUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        fontSize: '0.72rem',
                        fontFamily: 'var(--font-mono)',
                        padding: '2px 8px',
                        borderRadius: 'var(--radius-pill)',
                        background: 'var(--bg-surface-elevated)',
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
            )}
          </div>
        </form>

        {selectedTask?.reviewer_id && (
          <div style={{ marginTop: '16px', paddingTop: '14px', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                Assigned Reviewer: @{selectedTask.reviewer_handle || selectedTask.reviewer_name}
              </span>
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                v{selectedTask.version}
              </span>
            </div>

            {selectedTask.review_history?.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {selectedTask.review_history.map(rv => (
                  <div key={rv.id} style={{ padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-elevated)', fontSize: '0.78rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                      <span>@{rv.reviewer_handle || rv.reviewer_name} (v{rv.submission_version})</span>
                      <span style={{ color: rv.decision === 'APPROVED' ? 'var(--google-green)' : 'var(--google-red)' }}>
                        {rv.decision === 'APPROVED' ? 'Approved' : 'Changes Requested'}
                      </span>
                    </div>
                    {rv.notes && <div style={{ color: 'var(--text-secondary)', marginTop: '4px' }}>{rv.notes}</div>}
                  </div>
                ))}
              </div>
            )}

            {selectedTask.status === 'REVIEW' && currentUser && selectedTask.reviewer_id === currentUser.id && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-default)' }}>
                <label style={{ fontSize: '0.78rem', fontWeight: 600 }}>Assigned Reviewer Verdict</label>
                <textarea
                  className="form-textarea"
                  rows={2}
                  value={assignedReviewNotes}
                  onChange={e => setAssignedReviewNotes(e.target.value)}
                  placeholder="Write what you checked (required if requesting changes)..."
                />
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1, fontSize: '0.78rem' }}
                    disabled={assignedReviewSubmitting}
                    onClick={() => handleAssignedReview('APPROVED')}
                  >
                    Approve & Complete
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flex: 1, fontSize: '0.78rem', color: 'var(--google-red)' }}
                    disabled={assignedReviewSubmitting}
                    onClick={() => handleAssignedReview('CHANGES_REQUESTED')}
                  >
                    Request Changes
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {selectedTask?.verification && (
          <div style={{ marginTop: '16px', paddingTop: '14px', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                2-Peer Deliverable Verification ({selectedTask.verification.approvals_count}/{selectedTask.verification.required_approvals})
              </span>
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                {selectedTask.verification.status}
              </span>
            </div>

            {selectedTask.verification.reviews?.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {selectedTask.verification.reviews.map(rv => (
                  <div key={rv.id} style={{ padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-elevated)', fontSize: '0.78rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                      <span>@{rv.reviewer_handle || rv.reviewer_name}</span>
                      <span style={{ color: rv.decision === 'APPROVED' ? 'var(--google-green)' : 'var(--google-red)' }}>
                        {rv.decision === 'APPROVED' ? 'Verified' : 'Changes Requested'}
                      </span>
                    </div>
                    {rv.feedback && (
                      <div style={{ color: 'var(--text-secondary)', marginTop: '4px' }}>{rv.feedback}</div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {selectedTask.verification.status === 'PENDING_APPROVAL' &&
              currentUser &&
              selectedTask.assignee_id !== currentUser.id &&
              selectedTask.verification.requester_id !== currentUser.id &&
              !selectedTask.verification.reviews?.some(r => r.reviewer_id === currentUser.id) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-default)' }}>
                <label style={{ fontSize: '0.78rem', fontWeight: 600 }}>Leave Independent Verification Feedback</label>
                <textarea
                  className="form-textarea"
                  rows={2}
                  value={reviewFeedback}
                  onChange={e => setReviewFeedback(e.target.value)}
                  placeholder="Share verification notes, test results, or requested changes..."
                />
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ flex: 1, fontSize: '0.78rem' }}
                    disabled={reviewSubmitting}
                    onClick={() => handlePeerReview('APPROVED')}
                  >
                    Verify & Approve
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flex: 1, fontSize: '0.78rem', color: 'var(--google-red)' }}
                    disabled={reviewSubmitting}
                    onClick={() => handlePeerReview('CHANGES_REQUESTED')}
                  >
                    Request Changes
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>

      <ConfirmModal
        isOpen={isDeleteConfirmOpen}
        onClose={() => setIsDeleteConfirmOpen(false)}
        onConfirm={handleDeleteTask}
        title="Delete Sprint Task"
        message={`Permanently delete Task #${selectedTask?.id} ("${selectedTask?.title}")?`}
        confirmText="Delete Task"
        isDestructive={true}
      />

      {/* Host-Only Weekly Plan Importer Modal */}
      <Modal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        title="Import Weekly Plan (frontier-plan)"
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setIsImportModalOpen(false)}>Close</button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={importLoading || !importMarkdown.trim()}
              onClick={handlePreviewImport}
            >
              {importLoading ? 'Checking...' : 'Preview Plan'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={importLoading || !importPreview || importPreview.summary?.changed > 0}
              onClick={handleCommitImport}
            >
              Confirm Import
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              Paste a weekly Markdown note containing one fenced <code>```frontier-plan</code> JSON block, or upload a <code>.md</code> file.
            </span>
            <label className="btn btn-secondary" style={{ padding: '4px 10px', fontSize: '0.75rem', cursor: 'pointer' }}>
              Upload .md
              <input
                type="file"
                accept=".md,text/markdown,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    setImportMarkdown(String(reader.result || ''));
                    setImportPreview(null);
                    setImportErrors([]);
                  };
                  reader.readAsText(file);
                }}
              />
            </label>
          </div>

          <textarea
            className="form-textarea"
            rows={7}
            value={importMarkdown}
            onChange={e => {
              setImportMarkdown(e.target.value);
              setImportPreview(null);
              setImportErrors([]);
            }}
            placeholder="Paste weekly Markdown note here..."
            style={{ fontFamily: 'var(--font-mono)', fontSize: '0.76rem' }}
          />

          {importErrors.length > 0 && (
            <div style={{ padding: '10px 12px', borderRadius: 'var(--radius-sm)', background: 'var(--google-red-container)', color: 'var(--google-red-text)', fontSize: '0.78rem', display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <strong>Validation Errors:</strong>
              {importErrors.map((err, i) => (
                <div key={i}>
                  {err.taskId ? `[${err.taskId}] ` : ''}{err.field ? `${err.field}: ` : ''}{err.message}
                </div>
              ))}
            </div>
          )}

          {importPreview && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '220px', overflowY: 'auto' }}>
              <div style={{ fontSize: '0.8rem', fontWeight: 600 }}>
                Week {importPreview.week_id}: {importPreview.summary.new} new · {importPreview.summary.unchanged} unchanged · {importPreview.summary.changed} changed
              </div>
              {importPreview.cards.map(c => (
                <div key={c.id} style={{ padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-elevated)', border: `1px solid ${c.state === 'changed' ? 'var(--google-red)' : 'var(--border-subtle)'}`, fontSize: '0.76rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                    <span>{c.id}: {c.title}</span>
                    <span style={{ textTransform: 'uppercase', color: c.state === 'new' ? 'var(--google-green)' : c.state === 'changed' ? 'var(--google-red)' : 'var(--text-muted)' }}>
                      {c.state}
                    </span>
                  </div>
                  <div style={{ color: 'var(--text-muted)', marginTop: '2px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                    <span>Owner: {c.owner} · Reviewer: {c.reviewer} · Due: {c.review_due}</span>
                    {c.state === 'new' && (
                      <select
                        aria-label={`Track for ${c.id}`}
                        className="form-select"
                        style={{ width: 'auto', padding: '2px 8px', fontSize: '0.72rem' }}
                        value={trackOverrides[c.id] || c.track || 'backend'}
                        onChange={e => setTrackOverrides(prev => ({ ...prev, [c.id]: e.target.value }))}
                      >
                        <option value="frontend">frontend</option>
                        <option value="backend">backend</option>
                        <option value="lead">lead</option>
                      </select>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
