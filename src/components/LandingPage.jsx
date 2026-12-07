import React from 'react';
import { ArrowRight, Sun, Moon, Layers, GitPullRequest, Cpu, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

const PUBLIC_MEMBERS = [
  { name: 'Deepam', role: 'Lead', track: 'lead' },
  { name: 'Kartikay', role: 'Backend & Infrastructure', track: 'backend', github: 'https://github.com/potatobun321' },
  { name: 'Rashi', role: 'Backend, Validation & QA', track: 'backend' },
  { name: 'Dheeraj', role: 'Frontend & Systems UI', track: 'frontend' },
  { name: 'Drashti', role: 'Cohort Builder', track: 'frontend' },
  { name: 'Pawan', role: 'Cohort Builder', track: 'backend' }
];

const PILLARS = [
  {
    icon: Cpu,
    title: 'Xenon Command',
    desc: 'Edge-first workspace on Cloudflare Workers & D1 with AI-assisted sprint operations.'
  },
  {
    icon: GitPullRequest,
    title: 'Weekly Shipped Demos',
    desc: 'Structured weekly plans, live deliverable links, and Tuesday cohort demos.'
  },
  {
    icon: ShieldCheck,
    title: '2-Peer Verification',
    desc: 'Every deliverable is reviewed by teammates with commit links and feedback before completion.'
  }
];

export function LandingPage({ onEnterWorkspace }) {
  const { currentUser, theme, toggleTheme } = useAuth();

  return (
    <div className="landing-page">
      <header className="landing-nav">
        <div className="landing-brand">
          <Layers size={18} style={{ color: 'var(--google-blue)' }} />
          <span>Frontier AI</span>
          <span className="landing-tag">COLLECTIVE</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <button type="button" className="btn-icon" onClick={toggleTheme} title="Toggle theme">
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button type="button" className="btn btn-primary" onClick={onEnterWorkspace}>
            {currentUser ? 'Open Xenon' : 'Enter Workspace'} <ArrowRight size={14} />
          </button>
        </div>
      </header>

      <main className="landing-main">
        <section className="landing-hero">
          <div className="landing-kicker">WEEKLY BUILDER COHORT · EST. 2026</div>
          <h1 className="landing-title">
            Ship real systems.<br />Skip the noise.
          </h1>
          <p className="landing-subtitle">
            Frontier AI Collective is a student-builder group shipping full-stack software,
            AI workflows, and peer-verified deliverables every week.
          </p>

          <div className="landing-cta-row">
            {currentUser ? (
              <button
                type="button"
                className="btn btn-primary"
                style={{ padding: '10px 20px', fontSize: '0.9rem' }}
                onClick={onEnterWorkspace}
              >
                Open Xenon Workspace <ArrowRight size={15} />
              </button>
            ) : (
              <>
                <a
                  href="/api/auth/google"
                  className="btn btn-primary"
                  style={{ padding: '10px 20px', fontSize: '0.9rem', textDecoration: 'none' }}
                >
                  Sign In with Google <ArrowRight size={15} />
                </a>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '10px 18px', fontSize: '0.9rem' }}
                  onClick={onEnterWorkspace}
                >
                  Request Access / Status
                </button>
              </>
            )}
          </div>
        </section>

        <section className="landing-section">
          <div className="landing-section-label">WHAT WE BUILD</div>
          <div className="landing-pillars-grid">
            {PILLARS.map(item => {
              const Icon = item.icon;
              return (
                <div key={item.title} className="landing-pillar-card">
                  <Icon size={17} style={{ color: 'var(--google-blue)', marginBottom: '10px' }} />
                  <h3>{item.title}</h3>
                  <p>{item.desc}</p>
                </div>
              );
            })}
          </div>
        </section>

        <section className="landing-section">
          <div className="landing-section-label">BUILDERS ({PUBLIC_MEMBERS.length})</div>
          <div className="landing-members-grid">
            {PUBLIC_MEMBERS.map(m => (
              <div key={m.name} className="landing-member-row">
                <div>
                  <div className="landing-member-name">
                    {m.github ? (
                      <a href={m.github} target="_blank" rel="noreferrer">
                        {m.name} ↗
                      </a>
                    ) : (
                      m.name
                    )}
                  </div>
                  <div className="landing-member-role">{m.role}</div>
                </div>
                <span className={`track-tag track-${m.track}`}>{m.track}</span>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="landing-footer">
        <span>Frontier AI Collective · Xenon Platform · <a href="/privacy" style={{ color: 'var(--text-muted)', textDecoration: 'underline' }}>Privacy</a></span>
        <button type="button" className="landing-footer-link" onClick={onEnterWorkspace}>
          Enter Workspace →
        </button>
      </footer>
    </div>
  );
}
