import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  getAuthConfig, getAuthMe, getItemDetail, listApprovals, listItems, listProjects,
  listSessions, logoutSession, setDefaultProject, setUnauthorizedHandler,
} from './api';
import { useSwarmSSE } from './hooks/useSwarmSSE';
import type {
  ApprovalTicket, AuthMember, BoardEvent, NoticeTone, PrimaryTab,
  Project, Session, SwarmEvent, ThemeMode, ToastNotice, WorkItem, WorkItemDetail,
} from './types';
import { isApprovalPending } from './utils/format';
import { TopBar } from './components/TopBar';
import { WarRoom } from './components/WarRoom';
import { CommandView } from './components/CommandView';
import { KbView } from './components/KbView';
import { ConnectDrawer } from './components/ConnectDrawer';
import { AuthModal, CreateProjectModal, ItemFormModal, MarkSolvedModal } from './components/Modals';

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try { return localStorage.getItem('agentswarm_theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });
  const [authChecked, setAuthChecked] = useState(false);
  const [member, setMember] = useState<AuthMember | null>(null);
  const [authMsg, setAuthMsg] = useState<string | null>(null);
  const [edgeGateRequired, setEdgeGateRequired] = useState(false);

  const [activeTab, setActiveTab] = useState<PrimaryTab>('warroom');
  const [connectOpen, setConnectOpen] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [items, setItems] = useState<WorkItem[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [approvals, setApprovals] = useState<ApprovalTicket[]>([]);
  const [loadingList, setLoadingList] = useState(false);

  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [itemDetail, setItemDetail] = useState<WorkItemDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [kbRefresh, setKbRefresh] = useState(0);

  const [createProjOpen, setCreateProjOpen] = useState(false);
  const [createItemOpen, setCreateItemOpen] = useState(false);
  const [markSolvedItem, setMarkSolvedItem] = useState<WorkItem | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);

  const notify = useCallback((tone: NoticeTone, title: string, detail?: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((p) => [...p.slice(-2), { id, tone, title, detail }]);
    window.setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3800);
  }, []);

  useEffect(() => {
    const r = document.documentElement;
    r.classList.remove('dark', 'light');
    r.classList.add(theme);
    r.dataset.theme = theme;
    try { localStorage.setItem('agentswarm_theme', theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setMember(null); setAuthMsg('Session expired. Sign in again.');
      void getAuthConfig().then((c) => setEdgeGateRequired(c.edgeGateRequired));
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    let alive = true;
    getAuthMe().then((m) => { if (alive) { setMember(m); setAuthMsg(null); } })
      .catch(async () => { const c = await getAuthConfig(); if (alive) { setMember(null); setEdgeGateRequired(c.edgeGateRequired); } })
      .finally(() => { if (alive) setAuthChecked(true); });
    return () => { alive = false; };
  }, []);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? projects.find((p) => p.isDefault) ?? projects[0] ?? null,
    [projects, activeProjectId],
  );

  const refreshProjects = useCallback(async () => {
    if (!member) return;
    try {
      const list = await listProjects();
      setProjects(list);
      setActiveProjectId((c) => (c && list.some((p) => p.id === c) ? c : (list.find((p) => p.isDefault) ?? list[0])?.id ?? null));
    } catch (err) { notify('err', 'Failed to load projects', err instanceof Error ? err.message : undefined); }
  }, [member, notify]);

  const refreshProjectState = useCallback(async (pid: string | null) => {
    if (!member || !pid) return;
    setLoadingList(true);
    try {
      const [its, sess, apps] = await Promise.all([
        listItems(pid),
        listSessions(pid).catch(() => [] as Session[]),
        listApprovals(pid).catch(() => [] as ApprovalTicket[]),
      ]);
      setItems(its); setSessions(sess); setApprovals(apps);
    } catch (err) { notify('err', 'Failed to sync project state', err instanceof Error ? err.message : undefined); }
    finally { setLoadingList(false); }
  }, [member, notify]);

  const refreshDetail = useCallback(async (id: string | null, silent = false) => {
    if (!member || !id) { setItemDetail(null); return; }
    if (!silent) setLoadingDetail(true);
    try { setItemDetail(await getItemDetail(id)); }
    catch (err) { if (!silent) notify('err', 'Failed to load item', err instanceof Error ? err.message : undefined); }
    finally { if (!silent) setLoadingDetail(false); }
  }, [member, notify]);

  useEffect(() => { if (member) void refreshProjects(); }, [member, refreshProjects]);
  useEffect(() => { if (member && activeProject?.id) void refreshProjectState(activeProject.id); }, [member, activeProject?.id, refreshProjectState]);
  useEffect(() => { if (member && selectedItemId) void refreshDetail(selectedItemId); else setItemDetail(null); }, [member, selectedItemId, refreshDetail]);

  const projTimer = useRef<number | null>(null);
  const detTimer = useRef<number | null>(null);
  const scheduleProject = useCallback(() => {
    if (!activeProject?.id || projTimer.current !== null) return;
    projTimer.current = window.setTimeout(() => { projTimer.current = null; void refreshProjectState(activeProject.id); }, 260);
  }, [activeProject?.id, refreshProjectState]);
  const scheduleDetail = useCallback(() => {
    if (!selectedItemId || detTimer.current !== null) return;
    detTimer.current = window.setTimeout(() => { detTimer.current = null; void refreshDetail(selectedItemId, true); }, 220);
  }, [selectedItemId, refreshDetail]);

  useEffect(() => () => {
    if (projTimer.current !== null) clearTimeout(projTimer.current);
    if (detTimer.current !== null) clearTimeout(detTimer.current);
  }, []);

  const handleSse = useCallback((evt: SwarmEvent) => {
    const t = evt.type;
    if (t === 'project_created' || t === 'project_default_changed') { void refreshProjects(); return; }
    if (t === 'kb_updated') { setKbRefresh((n) => n + 1); return; }

    if ((t === 'board_event' || t === 'board_post') && selectedItemId && evt.itemId === selectedItemId) {
      const c = (evt.data.event ?? evt.data) as Partial<BoardEvent>;
      if (typeof c.seq === 'number' && typeof c.body === 'string') {
        setItemDetail((prev) => {
          if (!prev || prev.item.id !== selectedItemId || prev.board.some((b) => b.seq === c.seq)) return prev;
          return {
            ...prev,
            board: [...prev.board, {
              seq: c.seq!, id: c.id || `evt-${c.seq}`, projectId: c.projectId || prev.item.projectId,
              itemId: c.itemId ?? prev.item.id, channel: c.channel || 'main', kind: c.kind || 'MESSAGE',
              authorName: c.authorName || 'agent', body: c.body!, createdAt: c.createdAt || evt.timestamp || new Date().toISOString(),
            }],
          };
        });
        return;
      }
    }
    if (t === 'item_solved' || t === 'item_terminal') notify('ok', 'Item solved', typeof evt.data.itemSlug === 'string' ? evt.data.itemSlug : undefined);
    else if (t === 'approval_created') notify('warn', 'New approval waiting');
    if (!evt.projectId || evt.projectId === activeProject?.id) scheduleProject();
    if (selectedItemId && (!evt.itemId || evt.itemId === selectedItemId)) scheduleDetail();
  }, [activeProject?.id, selectedItemId, refreshProjects, scheduleProject, scheduleDetail, notify]);

  const sse = useSwarmSSE(Boolean(member), handleSse);
  const pendingCount = useMemo(() => approvals.filter((a) => isApprovalPending(a.status)).length, [approvals]);
  const openItem = (id: string) => { setSelectedItemId(id); setActiveTab('warroom'); };

  return (
    <div className="min-h-screen flex flex-col">
      <TopBar
        member={member} projects={projects} activeProject={activeProject} activeTab={activeTab}
        pendingCount={pendingCount} sseStatus={sse.status} theme={theme}
        onSelectTab={(tab) => { setActiveTab(tab); if (tab === 'warroom') setSelectedItemId(null); }}
        onSelectProject={(pid) => { setActiveProjectId(pid); setSelectedItemId(null); }}
        onSetDefaultProject={async (pid) => {
          try { await setDefaultProject(pid); notify('ok', 'Updated default project'); await refreshProjects(); }
          catch (err) { notify('err', 'Failed to set default', err instanceof Error ? err.message : undefined); }
        }}
        onOpenCreateProject={() => setCreateProjOpen(true)}
        onOpenConnect={() => setConnectOpen(true)}
        onReconnect={sse.reconnect}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onLogout={async () => {
          await logoutSession().catch(() => undefined);
          setMember(null); setProjects([]); setItems([]); setSelectedItemId(null); setItemDetail(null); setAuthMsg(null);
          void getAuthConfig().then((c) => setEdgeGateRequired(c.edgeGateRequired));
        }}
      />

      <main className="flex-1">
        {!authChecked ? (
          <div className="py-20 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>Connecting...</div>
        ) : member ? (
          activeTab === 'kb' ? (
            <KbView refreshSignal={kbRefresh} onJumpToItem={openItem} onNotify={notify} />
          ) : selectedItemId ? (
            <CommandView
              detail={itemDetail} projectSlug={activeProject?.slug ?? 'project'} loading={loadingDetail}
              onBack={() => setSelectedItemId(null)} onRequestMarkSolved={setMarkSolvedItem}
              onRefresh={() => { if (selectedItemId) void refreshDetail(selectedItemId, true); if (activeProject?.id) void refreshProjectState(activeProject.id); }}
              onAppendBoardEvent={(evt) => {
                if (!evt) { if (selectedItemId) void refreshDetail(selectedItemId, true); return; }
                setItemDetail((p) => (p && !p.board.some((b) => b.seq === evt.seq) ? { ...p, board: [...p.board, evt] } : p));
              }}
              onNotify={notify}
            />
          ) : (
            <WarRoom
              project={activeProject} items={items} sessions={sessions} approvals={approvals} loading={loadingList}
              onOpenCreateItem={() => setCreateItemOpen(true)} onSelectItem={(it) => openItem(it.id)}
              onJumpToItem={openItem} onRequestMarkSolved={setMarkSolvedItem}
              onApprovalResolved={() => { if (activeProject?.id) void refreshProjectState(activeProject.id); if (selectedItemId) void refreshDetail(selectedItemId, true); }}
              onNotify={notify}
            />
          )
        ) : null}
      </main>

      <ConnectDrawer open={connectOpen} currentMember={member} onClose={() => setConnectOpen(false)} onNotify={notify} />
      <AuthModal open={authChecked && !member} initialMessage={authMsg} edgeGateRequired={edgeGateRequired} onAuthenticated={(m) => { setMember(m); setAuthMsg(null); }} />
      <CreateProjectModal open={createProjOpen} onClose={() => setCreateProjOpen(false)} onCreated={(p) => { notify('ok', `Created ${p.name}`); setActiveProjectId(p.id); void refreshProjects(); }} />
      <ItemFormModal
        open={createItemOpen} project={activeProject} onClose={() => setCreateItemOpen(false)}
        onDone={(item, action) => {
          notify(action === 'ALREADY_SOLVED' ? 'warn' : 'ok', action === 'JOINED_EXISTING' ? `Joined ${item.slug}` : `Created ${item.slug}`);
          if (activeProject?.id) void refreshProjectState(activeProject.id);
          openItem(item.id);
        }}
      />
      <MarkSolvedModal
        item={markSolvedItem} packId={activeProject?.packId} onClose={() => setMarkSolvedItem(null)}
        onMarked={() => {
          notify('ok', 'Marked solved & stopped agents');
          if (activeProject?.id) void refreshProjectState(activeProject.id);
          if (selectedItemId) void refreshDetail(selectedItemId, true);
        }}
      />

      {toasts.length > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex flex-col gap-2 max-w-sm w-[calc(100%-2rem)] pointer-events-none">
          {toasts.map((t) => (
            <div key={t.id} className="sw-surface pointer-events-auto rounded-md px-3 py-2 shadow-lg flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`sw-dot ${t.tone === 'ok' ? 'sw-dot-ok' : t.tone === 'warn' ? 'sw-dot-warn' : t.tone === 'err' ? 'sw-dot-err' : 'sw-dot-accent'}`} />
                <div className="min-w-0">
                  <div className="font-medium truncate">{t.title}</div>
                  {t.detail && <div className="truncate" style={{ color: 'var(--fg-muted)' }}>{t.detail}</div>}
                </div>
              </div>
              <button type="button" onClick={() => setToasts((p) => p.filter((x) => x.id !== t.id))} className="sw-icon-btn w-5 h-5" aria-label="Dismiss"><X className="w-3 h-3" /></button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default App;
