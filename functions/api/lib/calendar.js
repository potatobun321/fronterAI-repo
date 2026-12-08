import { isHostMember } from './auth.js';

export function isEventVisibleToMember(ev, member) {
  if (!member) return false;
  if (isHostMember(member)) return true;
  const audience = String(ev.target_audience || '').trim().toUpperCase();
  if (audience === 'ALL') return true;
  if (audience === 'BACKEND' && member.team_track === 'backend') return true;
  if (audience === 'FRONTEND' && member.team_track === 'frontend') return true;
  if (ev.assignee_id && ev.assignee_id === member.id) return true;
  if (ev.assignee_id === null && !audience) return true;
  if (ev.target_audience && ev.target_audience.startsWith('[')) {
    try {
      const list = JSON.parse(ev.target_audience);
      if (Array.isArray(list) && list.map(Number).includes(member.id)) return true;
    } catch { }
  }
  return false;
}

export function filterAndMaskEvents(rawEvents, member) {
  return (rawEvents || [])
    .filter(ev => isEventVisibleToMember(ev, member))
    .map(ev => {
      const hasMeet = !!(ev.meeting_link);
      return {
        ...ev,
        meeting_link: hasMeet ? `/api/meetings/join/${ev.id}` : null,
        join_url: hasMeet ? `/api/meetings/join/${ev.id}` : null
      };
    });
}
