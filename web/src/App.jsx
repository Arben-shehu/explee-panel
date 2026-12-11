import { useEffect, useState } from 'react';
import { BarChart3, Bot, FileSpreadsheet, Flame, LayoutDashboard, LogOut, Mail, Megaphone, RefreshCw, Users } from 'lucide-react';
import { login, logout, me, tool } from './api.js';
import { useTool } from './hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset,
  SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger,
} from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ErrorAlert, PickSelect } from '@/components/common.jsx';
import Accounts from './pages/Accounts.jsx';
import Campaigns from './pages/Campaigns.jsx';
import CampaignDetail from './pages/CampaignDetail.jsx';
import GroupDetail from './pages/GroupDetail.jsx';
import Overview from './pages/Overview.jsx';
import Inbox from './pages/Inbox.jsx';
import HotLeads from './pages/HotLeads.jsx';
import CsvImports from './pages/CsvImports.jsx';
import Claude from './pages/Claude.jsx';

const PAGES = [
  { id: 'overview', label: 'Permbledhje', icon: BarChart3 },
  { id: 'campaigns', label: 'Fushatat', icon: LayoutDashboard },
  { id: 'inbox', label: 'Email-et & pergjigjet', icon: Mail },
  { id: 'hot', label: 'Hot leads', icon: Flame },
  { id: 'csv', label: 'CSV & importe', icon: FileSpreadsheet },
  { id: 'accounts', label: 'Llogarite', icon: Users },
  { id: 'claude', label: 'Claude (MCP)', icon: Bot },
];

function Login({ onIn }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    try { await login(code); onIn(); } catch (err) { setError(err.message); }
  };
  return (
    <div className="flex min-h-svh items-center justify-center bg-muted p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-2 flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground"><Megaphone className="size-5" /></div>
          <CardTitle className="text-xl">Lead Marketing</CardTitle>
          <CardDescription>Hyr me kodin e adminit.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="code">Kodi i adminit</Label>
              <Input id="code" type="password" autoComplete="current-password" value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            </div>
            <ErrorAlert error={error} />
            <Button type="submit" className="w-full">Hyr</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function AppSidebar({ page, setPage, accounts, onOut }) {
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" onClick={() => setPage('overview')}>
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground"><Megaphone className="size-4" /></div>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-semibold">Lead Marketing</span>
                <span className="truncate text-xs text-muted-foreground">{accounts.length} llogari Explee</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Paneli</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {PAGES.map((p) => (
                <SidebarMenuItem key={p.id}>
                  <SidebarMenuButton isActive={page === p.id} tooltip={p.label} onClick={() => setPage(p.id)}>
                    <p.icon /><span>{p.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip="Dil" onClick={() => logout().finally(onOut)}><LogOut /><span>Dil</span></SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

function Shell({ onOut }) {
  const [page, setPage] = useState(() => (PAGES.some((p) => p.id === location.hash.slice(1)) ? location.hash.slice(1) : 'overview'));
  const [accountId, setAccountId] = useState('');
  const [openCampaign, setOpenCampaign] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const accounts = useTool('list_accounts');
  useEffect(() => { location.hash = page; }, [page]);
  const acc = accountId === '' ? undefined : Number(accountId);
  const current = PAGES.find((p) => p.id === page);
  const syncAll = async () => {
    setSyncing(true);
    try { await tool('sync', {}); accounts.reload(); window.dispatchEvent(new Event('ep-synced')); } finally { setSyncing(false); }
  };
  const showAccountFilter = ['inbox', 'hot'].includes(page);
  return (
    <SidebarProvider>
      <AppSidebar page={page} setPage={(id) => { setPage(id); setOpenCampaign(null); }} accounts={accounts.data ?? []} onOut={onOut} />
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-10 flex h-14 shrink-0 items-center gap-2 border-b bg-background px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
          <h1 className="text-sm font-semibold">{current.label}</h1>
          <div className="ml-auto flex items-center gap-2">
            {showAccountFilter && (
              <PickSelect className="w-44 sm:w-56" label="Llogaria" value={accountId} onChange={setAccountId} allLabel="Te gjitha llogarite"
                options={(accounts.data ?? []).map((a) => ({ value: a.id, label: a.name }))} />
            )}
            <Button variant="outline" size="sm" onClick={syncAll} disabled={syncing}>
              <RefreshCw className={syncing ? 'animate-spin' : ''} /><span className="hidden sm:inline">{syncing ? 'Duke sinkronizuar…' : 'Sync tani'}</span>
            </Button>
          </div>
        </header>
        <main className="min-w-0 flex-1 p-4 md:p-6">
          {page === 'overview' && <Overview />}
          {page === 'campaigns' && (openCampaign?.group
            ? <GroupDetail groupId={openCampaign.group} onBack={() => setOpenCampaign(null)} />
            : openCampaign
              ? <CampaignDetail accountId={openCampaign.account_id} campaignId={openCampaign.id} onBack={() => setOpenCampaign(null)} />
              : <Campaigns onOpenGroup={(g) => setOpenCampaign({ group: g.id })} onOpenCampaign={setOpenCampaign} />)}
          {page === 'inbox' && <Inbox accountId={acc} />}
          {page === 'hot' && <HotLeads accountId={acc} />}
          {page === 'csv' && <CsvImports accounts={accounts.data ?? []} />}
          {page === 'accounts' && <Accounts accounts={accounts} />}
          {page === 'claude' && <Claude />}
        </main>
      </SidebarInset>
    </SidebarProvider>
  );
}

export default function App() {
  const [state, setState] = useState('checking');
  useEffect(() => {
    me().then((ok) => setState(ok ? 'in' : 'out'));
    const out = () => setState('out');
    window.addEventListener('ep-logout', out);
    return () => window.removeEventListener('ep-logout', out);
  }, []);
  if (state === 'checking') return null;
  return (
    <TooltipProvider>
      {state === 'in' ? <Shell onOut={() => setState('out')} /> : <Login onIn={() => setState('in')} />}
    </TooltipProvider>
  );
}
