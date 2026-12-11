import { useState } from 'react';
import { Flame, Loader, Mail, MessageSquare, Plus, Wallet } from 'lucide-react';
import { tool } from '../api.js';
import { useAction, useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmButton, EmptyRow, ErrorAlert, PickSelect, Tone } from '@/components/common.jsx';

export const money = (v) => (v === null || v === undefined ? '—' : `${Number(v).toFixed(2)} $`);
const LANGS = ['it', 'en-US', 'en-GB', 'de', 'fr', 'es'].map((l) => ({ value: l, label: l }));

function Kpi({ label, value, icon: Icon }) {
  return (
    <Card className="gap-2 py-4">
      <CardHeader className="flex flex-row items-center justify-between px-4"><CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle><Icon className="size-4 text-muted-foreground" /></CardHeader>
      <CardContent className="px-4 text-2xl font-bold tabular-nums">{value}</CardContent>
    </Card>
  );
}

/** Name, country, accounts, split rule and brief of a panel campaign; used to create and to edit. */
export function GroupForm({ initial, accounts, onSubmit, busy, submitLabel }) {
  const [f, setF] = useState({ name: '', country: 'IT', account_ids: [], per_account: 400, emails_per_lead: 3, instructions: '', followup_instructions: '', language: 'it', ...initial });
  const toggle = (id) => setF({ ...f, account_ids: f.account_ids.includes(id) ? f.account_ids.filter((x) => x !== id) : [...f.account_ids, id] });
  return (
    <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); onSubmit({ ...f, per_account: Number(f.per_account), emails_per_lead: Number(f.emails_per_lead) }); }}>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2 grid gap-2"><Label htmlFor="g-name">Emri</Label><Input id="g-name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="p.sh. Lidi Italia" required /></div>
        <div className="grid gap-2"><Label htmlFor="g-country">Shteti i lead-eve</Label><Input id="g-country" value={f.country ?? ''} maxLength={2} onChange={(e) => setF({ ...f, country: e.target.value.toUpperCase() })} placeholder="IT" /></div>
      </div>
      <Label>Llogarite qe e dergojne</Label>
      <div className="flex flex-wrap gap-3 rounded-md border p-3">
        {accounts.length === 0 && <span className="text-sm text-muted-foreground">Shto llogari te "Llogarite".</span>}
        {accounts.map((a) => (
          <label key={a.id} className="flex items-center gap-2 text-sm"><Checkbox checked={f.account_ids.includes(a.id)} onCheckedChange={() => toggle(a.id)} />{a.name}</label>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-2"><Label htmlFor="g-pa">Max lead-e per llogari</Label><Input id="g-pa" type="number" min={1} value={f.per_account} onChange={(e) => setF({ ...f, per_account: e.target.value })} /></div>
        <div className="grid gap-2"><Label htmlFor="g-epl">Email-e per lead (1 + follow-up)</Label><Input id="g-epl" type="number" min={1} value={f.emails_per_lead} onChange={(e) => setF({ ...f, emails_per_lead: e.target.value })} /></div>
      </div>
      <Label htmlFor="g-ins">Brief per email-in e pare (pa link)</Label>
      <Textarea id="g-ins" rows={4} maxLength={3000} value={f.instructions ?? ''} onChange={(e) => setF({ ...f, instructions: e.target.value })} />
      <Label htmlFor="g-fol">Brief per follow-up</Label>
      <Textarea id="g-fol" rows={2} maxLength={3000} value={f.followup_instructions ?? ''} onChange={(e) => setF({ ...f, followup_instructions: e.target.value })} />
      <Label>Gjuha</Label>
      <PickSelect className="w-32" label="Gjuha" value={f.language ?? 'it'} onChange={(v) => setF({ ...f, language: v })} options={LANGS} />
      <Button type="submit" className="w-fit" disabled={busy || !f.name.trim() || f.account_ids.length === 0}>{busy ? 'Duke ruajtur…' : submitLabel}</Button>
    </form>
  );
}

function NewGroup({ accounts, onDone }) {
  const [open, setOpen] = useState(false);
  const act = useAction();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button><Plus />Fushate e re</Button></DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>Fushate e re</DialogTitle><DialogDescription>Nje fushate, disa llogari: lead-et ndahen midis tyre sipas balances.</DialogDescription></DialogHeader>
        <GroupForm accounts={accounts} busy={act.busy} submitLabel="Krijo" onSubmit={(f) => act.run(() => tool('create_group', { ...f, adopt_planned: true }), (g) => { setOpen(false); onDone(g); })} />
        <ErrorAlert error={act.error} />
        <DialogFooter />
      </DialogContent>
    </Dialog>
  );
}

function GroupCard({ g, onOpen, onChanged }) {
  const act = useAction();
  const action = (a) => act.run(() => tool('group_action', { group_id: g.id, action: a }), onChanged);
  return (
    <Card className="cursor-pointer transition-colors hover:border-primary/40" onClick={() => onOpen(g)}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">{g.name}{g.country && <Tone>{g.country}</Tone>}<Tone tone={g.sending_now ? 'ok' : undefined}>{g.sending_now ? 'Po dergon' : 'Nuk dergon'}</Tone></CardTitle>
        <CardDescription>{g.accounts.length} llogari: {g.accounts.map((a) => a.account).join(', ')}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="grid grid-cols-3 gap-3 text-sm sm:grid-cols-6">
          {[['Derguar', g.totals.emails_sent], ['Pergjigje', g.totals.replies], ['Hot', g.totals.hot_leads], ['Ne verifikim', g.totals.pending], ['Planifikuar', g.totals.planned], ['Shpenzuar', money(g.totals.spend_usd)]].map(([l, v]) => (
            <div key={l}><div className="text-xs text-muted-foreground">{l}</div><div className="font-semibold tabular-nums">{v}</div></div>
          ))}
        </div>
        <ErrorAlert error={act.error} />
        <div className="flex gap-2" onClick={(e) => e.stopPropagation()}>
          <ConfirmButton size="sm" disabled={act.busy} title={`Nis "${g.name}" ne te gjitha llogarite?`} description="Email-et do te dalin dhe kushtojne." confirmLabel="Nis" onConfirm={() => action('start')}>Nis te gjitha</ConfirmButton>
          <Button size="sm" variant="outline" disabled={act.busy} onClick={() => action('stop')}>Ndalo te gjitha</Button>
        </div>
      </CardContent>
    </Card>
  );
}

function Unlinked({ groups, onChanged, onOpen }) {
  const camps = useTool('list_campaigns', {});
  const act = useAction();
  const linked = new Set(groups.flatMap((g) => g.accounts.flatMap((a) => a.campaigns.map((c) => `${a.account_id}/${c.id}`))));
  const rows = (camps.data ?? []).filter((c) => !linked.has(`${c.account_id}/${c.id}`));
  if (rows.length === 0) return null;
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4"><CardTitle>Fushata Explee jashte fushatave te panelit</CardTitle><CardDescription>Lidhi me nje fushate qe te numerohen bashke me llogarite e tjera.</CardDescription></CardHeader>
      <ErrorAlert error={act.error} />
      <Table>
        <TableHeader><TableRow><TableHead>Llogaria</TableHead><TableHead>Fushata Explee</TableHead><TableHead>Gjendja</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead>Lidh me</TableHead></TableRow></TableHeader>
        <TableBody>
          {rows.length === 0 && <EmptyRow cols={5}>—</EmptyRow>}
          {rows.map((c) => (
            <TableRow key={`${c.account_id}-${c.id}`}>
              <TableCell>{c.account}</TableCell>
              <TableCell><button type="button" className="text-left font-medium underline-offset-2 hover:underline" onClick={() => onOpen(c)}>{c.name}</button><div className="text-xs text-muted-foreground">#{c.id}</div></TableCell>
              <TableCell><Tone tone={c.sending_now ? 'ok' : undefined}>{c.label ?? c.status}</Tone></TableCell>
              <TableCell className="text-right tabular-nums">{c.emails_sent ?? ''}</TableCell>
              <TableCell className="w-56"><PickSelect label="Lidh me fushaten" placeholder="Zgjidh fushaten" value="" options={groups.map((g) => ({ value: g.id, label: g.name }))}
                onChange={(v) => act.run(() => tool('link_campaign', { group_id: Number(v), account_id: c.account_id, campaign_id: c.id }), onChanged)} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

export default function Campaigns({ onOpenGroup, onOpenCampaign }) {
  const groups = useTool('list_groups');
  const accounts = useTool('list_accounts');
  const gs = groups.data ?? [];
  const sum = (k) => gs.reduce((t, g) => t + (Number(g.totals[k]) || 0), 0);
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Kpi label="Te derguara" value={sum('emails_sent')} icon={Mail} />
        <Kpi label="Pergjigje" value={sum('replies')} icon={MessageSquare} />
        <Kpi label="Hot leads" value={sum('hot_leads')} icon={Flame} />
        <Kpi label="Ne verifikim" value={sum('pending')} icon={Loader} />
        <Kpi label="Shpenzuar" value={money(sum('spend_usd'))} icon={Wallet} />
      </div>
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">Cdo fushate punon me disa llogari Explee; numrat jane shuma e tyre.</p>
        <NewGroup accounts={accounts.data ?? []} onDone={(g) => { groups.reload(); onOpenGroup(g); }} />
      </div>
      <ErrorAlert error={groups.error} />
      {gs.length === 0 && !groups.loading && <Card><CardContent className="text-muted-foreground">Ende asnje fushate. Krijo nje me "Fushate e re".</CardContent></Card>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">{gs.map((g) => <GroupCard key={g.id} g={g} onOpen={onOpenGroup} onChanged={groups.reload} />)}</div>
      <Unlinked groups={gs} onChanged={groups.reload} onOpen={onOpenCampaign} />
    </div>
  );
}
