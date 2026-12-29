import { useEffect, useRef, useState } from 'react';
import { ChevronDown, LogOut, Moon, Plug, Plus, RefreshCw, Star, Sun } from 'lucide-react';
import type { AuthMember, PrimaryTab, Project, ThemeMode } from '../types';
import type { SseConnectionState } from '../hooks/useSwarmSSE';

interface TopBarProps {
  member: AuthMember | null;
  projects: Project[];
  activeProject: Project | null;
  activeTab: PrimaryTab;
  pendingCount: number;
  sseStatus: SseConnectionState;
  theme: ThemeMode;
  onSelectTab: (tab: PrimaryTab) => void;
  onSelectProject: (projectId: string) => void;
  onSetDefaultProject: (projectId: string) => void;
  onOpenCreateProject: () => void;
  onOpenConnect: () => void;
  onReconnect: () => void;
  onToggleTheme: () => void;
  onLogout: () => void;
}

export function TopBar({
  member, projects, activeProject, activeTab, pendingCount, sseStatus, theme,
  onSelectTab, onSelectProject, onSetDefaultProject, onOpenCreateProject,
  onOpenConnect, onReconnect, onToggleTheme, onLogout,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOut = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('mousedown', onOut);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('mousedown', onOut); document.removeEventListener('keydown', onEsc); };
  }, []);

  return (
    <header className="sticky top-0 z-30 h-12 border-b" style={{ background: 'var(--bg)' }}>
      <div className="max-w-[1440px] mx-auto px-4 h-full flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 sm:gap-4 min-w-0">
          <div className="relative flex items-center gap-1.5 min-w-0" ref={menuRef}>
            <button type="button" onClick={() => onSelectTab('warroom')} className="text-[13px] font-semibold tracking-tight shrink-0 hidden sm:inline">
              AgentSwarm
            </button>
            <span className="hidden sm:inline text-xs" style={{ color: 'var(--fg-faint)' }}>/</span>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              className="sw-btn sw-btn-ghost px-1.5 sm:px-2 h-7 text-[13px] max-w-[125px] sm:max-w-[230px]"
              style={{ color: 'var(--fg)' }}
              aria-expanded={menuOpen}
            >
              <span className="truncate font-medium">{activeProject ? activeProject.name : 'Select project'}</span>
              {activeProject?.isDefault && <Star className="w-3 h-3 shrink-0" style={{ color: 'var(--warn)', fill: 'var(--warn)' }} />}
              <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--fg-muted)' }} />
            </button>

            {menuOpen && (
              <div className="sw-surface absolute left-0 top-full mt-1.5 w-72 rounded-lg shadow-xl overflow-hidden z-40">
                <div className="px-3 py-2 border-b flex items-center justify-between text-xs">
                  <span style={{ color: 'var(--fg-muted)' }}>Projects ({projects.length})</span>
                  <button
                    type="button"
                    onClick={() => { setMenuOpen(false); onOpenCreateProject(); }}
                    className="inline-flex items-center gap-1 font-medium"
                    style={{ color: 'var(--accent)' }}
                  >
                    <Plus className="w-3.5 h-3.5" /> New
                  </button>
                </div>
                <div className="max-h-72 overflow-y-auto py-1">
                  {projects.map((p) => (
                    <div key={p.id} className="px-2.5 py-1.5 flex items-center justify-between gap-2" style={{ background: activeProject?.id === p.id ? 'var(--hover)' : 'transparent' }}>
                      <button type="button" onClick={() => { onSelectProject(p.id); setMenuOpen(false); }} className="flex-1 min-w-0 text-left">
                        <div className="text-[13px] font-medium truncate">{p.name}</div>
                        <div className="text-[11px] font-mono truncate" style={{ color: 'var(--fg-muted)' }}>{p.slug} · {p.packId}</div>
                      </button>
                      <button
                        type="button"
                        disabled={p.isDefault}
                        onClick={() => onSetDefaultProject(p.id)}
                        className="sw-icon-btn"
                        title={p.isDefault ? 'Default project' : 'Set as default'}
                      >
                        <Star className="w-3.5 h-3.5" style={{ color: p.isDefault ? 'var(--warn)' : 'var(--fg-faint)', fill: p.isDefault ? 'var(--warn)' : 'none' }} />
                      </button>
                    </div>
                  ))}
                  {projects.length === 0 && <div className="px-3 py-4 text-xs text-center" style={{ color: 'var(--fg-muted)' }}>No projects</div>}
                </div>
              </div>
            )}
          </div>

          <nav className="flex items-center gap-3.5 sm:gap-5 shrink-0" aria-label="Primary">
            <button type="button" className="sw-tab" data-active={activeTab === 'warroom'} onClick={() => onSelectTab('warroom')}>
              <span>War-Room</span>
              {pendingCount > 0 && <span className="sw-dot sw-dot-warn" title={`${pendingCount} pending`} />}
            </button>
            <button type="button" className="sw-tab" data-active={activeTab === 'kb'} onClick={() => onSelectTab('kb')}>
              <span>KB</span>
            </button>
          </nav>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {sseStatus === 'connected' ? (
            <span className="inline-flex items-center gap-1.5 px-2 text-xs" style={{ color: 'var(--fg-muted)' }} title="Realtime SSE connected">
              <span className="sw-dot sw-dot-live" />
              <span className="hidden sm:inline">Live</span>
            </span>
          ) : (
            <button type="button" onClick={onReconnect} className="sw-btn h-7 px-2 text-xs" style={{ color: sseStatus === 'reconnecting' ? 'var(--warn)' : 'var(--err)' }}>
              <RefreshCw className="w-3 h-3" /> Reconnect
            </button>
          )}

          {member && (
            <button type="button" onClick={onOpenConnect} className="sw-btn h-7 px-2.5 text-xs">
              <Plug className="w-3.5 h-3.5" style={{ color: 'var(--fg-muted)' }} />
              <span className="hidden sm:inline">Connect</span>
            </button>
          )}

          <button type="button" onClick={onToggleTheme} className="sw-icon-btn" title="Toggle theme" aria-label="Toggle theme">
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>

          {member && (
            <div className="flex items-center gap-1 pl-1.5 ml-0.5 border-l">
              <span className="hidden md:inline text-xs max-w-[110px] truncate" style={{ color: 'var(--fg-muted)' }}>
                {member.displayName || member.name}
              </span>
              <button type="button" onClick={onLogout} className="sw-icon-btn" title="Sign out" aria-label="Sign out">
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
