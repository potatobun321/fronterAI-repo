export async function sendEmailNotification(env, toEmail, subject, textBody) {
  if (!toEmail || !env || !env.RESEND_API_KEY) {
    return { sent: false, reason: 'RESEND_API_KEY not configured' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${String(env.RESEND_API_KEY).trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM || 'Xenon Workspace <onboarding@resend.dev>',
        to: [toEmail],
        subject,
        text: textBody
      })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn('Email notification failed:', res.status, errText);
      return { sent: false, reason: `HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.warn('Email notification error:', err.message);
    return { sent: false, reason: err.message };
  }
}
