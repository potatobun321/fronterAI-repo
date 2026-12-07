const base = process.env.LOCAL_API_BASE || 'http://127.0.0.1:8787';

async function seed() {
  console.log(`Seeding synthetic local sandbox at ${base}...`);

  const membersRes = await fetch(`${base}/api/members`);
  if (!membersRes.ok) {
    throw new Error(`Local worker not reachable at ${base} (HTTP ${membersRes.status}). Start 'npm run dev:sandbox' first.`);
  }
  const { members = [] } = await membersRes.json();
  const host = members.find(m => m.is_host === 1) || members[0];
  if (!host) throw new Error('No seeded Host found in local D1.');

  const loginRes = await fetch(`${base}/api/auth/login-as`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ member_id: host.id })
  });
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookieMatch = setCookie.match(/frontier_session=[^;]+/);
  if (!loginRes.ok || !cookieMatch) {
    throw new Error('Failed to sign in as local Host.');
  }
  const cookie = cookieMatch[0];

  const syntheticPeers = [
    { handle: 'rashi_dev', name: 'Rashi (Synthetic)', role: 'Backend / QA', team_track: 'backend', email: 'rashi.sandbox@local.test' },
    { handle: 'dheeraj_ui', name: 'Dheeraj (Synthetic)', role: 'Frontend Engineer', team_track: 'frontend', email: 'dheeraj.sandbox@local.test' }
  ];

  for (const peer of syntheticPeers) {
    if (!members.some(m => m.handle === peer.handle)) {
      await fetch(`${base}/api/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(peer)
      });
      console.log(`+ Added synthetic member @${peer.handle}`);
    }
  }

  const tasksRes = await fetch(`${base}/api/tasks`, { headers: { Cookie: cookie } });
  const { tasks = [] } = await tasksRes.json();
  if (tasks.length === 0) {
    const updatedMembers = (await (await fetch(`${base}/api/members`, { headers: { Cookie: cookie } })).json()).members || [];
    const rashi = updatedMembers.find(m => m.handle === 'rashi_dev');
    await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        title: 'Sandbox Sample Task (Synthetic)',
        description: 'Use this task to test REVIEW -> 2-peer verification locally.',
        track: 'backend',
        assignee_id: rashi ? rashi.id : host.id
      })
    });
    console.log('+ Added sample synthetic task');
  }

  console.log('Sandbox seed complete.');
}

seed().catch(err => {
  console.error('Seed error:', err.message);
  process.exit(1);
});
