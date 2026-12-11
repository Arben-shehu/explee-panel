import { useMemo, useState } from 'react';
import { ArrowLeft, Rocket, Search, Wand2 } from 'lucide-react';
import { tool } from '../api.js';
import { useAction, useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConfirmButton, EmptyRow, ErrorAlert, PickSelect, Tone, Clip, displayName } from '@/components/common.jsx';
import { STATUS_OPTIONS, StatusBadge, StatusEditor } from '@/components/lead-status.jsx';
import { GroupForm, money } from './Campaigns.jsx';
import { Preview } from './CampaignDetail.jsx';

const DELIVERY_TONE = { 'u pergjigj': 'ok', 'pret pergjigjen tone': 'warn', planifikuar: undefined };

function Accounts({ g, onChanged }) {
  const act = useAction();
  const run = (c, a, accountId) => act.run(() => tool('campaign_action', { account_id: accountId, campaign_id: c.id, action: a }), onChanged);
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4"><CardTitle>Pjesa e cdo llogarie</CardTitle><CardDescription>Ne Explee cdo llogari ka fushaten e vet; ketu jane pjeset e nje fushate.</CardDescription></CardHeader>
      <ErrorAlert error={act.error} />
      <Table>
        <TableHeader><TableRow><TableHead>Llogaria</TableHead><TableHead className="text-right">Balanca</TableHead><TableHead>Fushata ne Explee</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead className="text-right">Pergjigje</TableHead><TableHead className="text-right">Hot</TableHead><TableHead className="text-right">Ne verifikim</TableHead><TableHead className="text-right">Shpenzuar</TableHead><TableHead className="text-right">Planifikuar</TableHead></TableRow></TableHeader>
        <TableBody>
          {g.accounts.map((a) => (
            <TableRow key={a.account_id}>
              <TableCell className="font-medium">{a.account}</TableCell>
              <TableCell className="text-right tabular-nums">{money(a.balance_usd)}</TableCell>
              <TableCell className="max-w-80 whitespace-normal">
                {a.campaigns.length === 0 && <span className="text-xs text-muted-foreground">Ende pa fushate (nis te "Ndarja")</span>}
                {a.campaigns.map((c) => (
                  <div key={c.id} className="mb-1 flex flex-wrap items-center gap-2">
                    <Tone tone={c.sending_now ? 'ok' : undefined}>{c.label ?? c.status}</Tone><span className="text-xs text-muted-foreground">#{c.id}{c.today !== null ? ` · sot ${c.today}` : ''}</span>
                    {(c.allowed_actions ?? []).includes('start') && <ConfirmButton size="sm" className="h-7" disabled={act.busy} title={`Nis pjesen e ${a.account}?`} confirmLabel="Nis" onConfirm={() => run(c, 'start', a.account_id)}>Nis</ConfirmButton>}
                    {(c.allowed_actions ?? []).includes('stop') && <Button size="sm" variant="outline" className="h-7" disabled={act.busy} onClick={() => run(c, 'stop', a.account_id)}>Ndalo</Button>}
                  </div>
                ))}
              </TableCell>
              <TableCell className="text-right tabular-nums">{a.emails_sent}</TableCell>
              <TableCell className="text-right tabular-nums">{a.replies}</TableCell>
              <TableCell className="text-right tabular-nums">{a.hot_leads}</TableCell>
              <TableCell className="text-right tabular-nums">{a.pending}</TableCell>
              <TableCell className="text-right tabular-nums">{money(a.spend_usd)}</TableCell>
              <TableCell className="text-right tabular-nums">{a.planned}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function Split({ g, onChanged }) {
  const projects = useTool('list_projects');
  const [plan, setPlan] = useState(null);
  const [chosen, setChosen] = useState({});
  const [launched, setLaunched] = useState(null);
  const act = useAction();
  const withPlan = g.accounts.filter((a) => a.planned > 0);
  const projOf = (id) => (projects.data ?? []).filter((p) => p.account_id === id);
  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Ndaj lead-et</CardTitle>
          <CardDescription>Lead-et e lira{g.country ? ` te ${g.country}` : ''} ndahen midis llogarive te fushates: deri ne {g.per_account} secila, aq sa paguan balanca ({g.emails_per_lead} email-e per lead), pasi zbriten ato qe presin ne Explee.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <Button variant="outline" className="w-fit" disabled={act.busy} onClick={() => act.run(() => tool('group_assign', { group_id: g.id }), setPlan)}><Wand2 />Llogarit ndarjen</Button>
          {plan && (
            <div className="grid gap-3 rounded-md border p-3">
              <div className="text-sm">{plan.free_before - plan.free_after} lead-e ndahen, mbeten {plan.free_after} te lira.</div>
              <Table>
                <TableHeader><TableRow><TableHead>Llogaria</TableHead><TableHead className="text-right">Balanca</TableHead><TableHead className="text-right">Paguan per</TableHead><TableHead className="text-right">Ne pritje te Explee</TableHead><TableHead className="text-right">Ka tashme</TableHead><TableHead className="text-right">Merr tani</TableHead></TableRow></TableHeader>
                <TableBody>{plan.plan.map((p) => (
                  <TableRow key={p.account_id}><TableCell>{p.account}</TableCell><TableCell className="text-right">{money(p.balance_usd)}</TableCell><TableCell className="text-right">{p.can_pay_for ?? '?'}</TableCell><TableCell className="text-right">{p.waiting_in_explee}</TableCell><TableCell className="text-right">{p.already_planned}</TableCell><TableCell className="text-right font-semibold">{p.take}</TableCell></TableRow>
                ))}</TableBody>
              </Table>
              <ConfirmButton className="w-fit" disabled={act.busy || plan.free_before === plan.free_after} title="Ruaj ndarjen?" description="Lead-et planifikohen per llogarite e fushates. Asgje nuk shkon ende ne Explee." confirmLabel="Ruaj"
                onConfirm={() => act.run(() => tool('group_assign', { group_id: g.id, apply: true }), () => { setPlan(null); onChanged(); })}>Ruaj ndarjen</ConfirmButton>
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Dergo te Explee</CardTitle><CardDescription>Per cdo llogari me lead-e te planifikuara krijohet pjesa e saj ne Explee, e NDALUR, me brief-in e fushates. Pastaj e nis te "Permbledhje".</CardDescription></CardHeader>
        <CardContent className="grid gap-3">
          {withPlan.length === 0 && <p className="text-sm text-muted-foreground">Asnje llogari s'ka lead-e te planifikuara.</p>}
          {withPlan.map((a) => (
            <div key={a.account_id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="w-40 font-medium">{a.account}</span><span className="text-muted-foreground">{a.planned} lead-e</span>
              {projOf(a.account_id).length > 1 && <PickSelect className="w-56" label="Projekti" placeholder="Projekti" value={chosen[a.account_id] ?? ''} onChange={(v) => setChosen({ ...chosen, [a.account_id]: v })} options={projOf(a.account_id).map((p) => ({ value: p.id, label: `${p.domain} (#${p.id})` }))} />}
            </div>
          ))}
          <ErrorAlert error={act.error} />
          {withPlan.length > 0 && (
            <ConfirmButton className="w-fit" disabled={act.busy} title="Krijo pjeset ne Explee?" description="Krijohen te ndalura; asnje email nuk del pa shtypur Nis." confirmLabel="Krijo"
              onConfirm={() => act.run(() => tool('group_launch', { group_id: g.id, projects: chosen }), (r) => { setLaunched(r); onChanged(); })}><Rocket />Krijo pjeset ne Explee</ConfirmButton>
          )}
          {launched && launched.map((r) => <div key={r.account_id} className="text-sm">{r.account}: {r.error ? <span className="text-destructive">{r.error}</span> : `${r.leads} lead-e, importi #${r.import_id} (shiko statusin te "CSV & importe")`}</div>)}
        </CardContent>
      </Card>
    </div>
  );
}

function Leads({ leads, onChanged }) {
  const [q, setQ] = useState('');
  const [crm, setCrm] = useState('');
  const [open, setOpen] = useState(null);
  const rows = useMemo(() => leads.filter((l) => `${l.email} ${l.name} ${l.ours?.municipality ?? ''} ${l.account}`.toLowerCase().includes(q.toLowerCase())
    && (!crm || (crm === 'none' ? !l.crm_status : l.crm_status === crm))), [leads, q, crm]);
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-64"><Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" /><Input type="search" aria-label="Kerko" placeholder="Kerko…" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <PickSelect className="w-48" label="Statusi" value={crm} onChange={setCrm} allLabel="Cdo status" options={[{ value: 'none', label: 'Pa status' }, ...STATUS_OPTIONS]} />
        <span className="text-sm text-muted-foreground">{rows.length} lead-e</span>
      </div>
      <Card className="py-0">
        <Table>
          <TableHeader><TableRow><TableHead className="w-12 text-right">#</TableHead><TableHead>Lead-i</TableHead><TableHead>Llogaria</TableHead><TableHead>Email-et</TableHead><TableHead>Statusi</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead>Qyteti</TableHead><TableHead>Telefon</TableHead><TableHead>Website</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.length === 0 && <EmptyRow cols={9}>Asnje lead.</EmptyRow>}
            {rows.map((l, i) => (
              <TableRow key={`${l.account_id}-${l.email ?? l.person_id}`} className="cursor-pointer" tabIndex={0} onClick={() => setOpen(l)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(l); }}>
                <TableCell className="text-right text-xs text-muted-foreground tabular-nums">{i + 1}</TableCell>
                <TableCell><Clip className="font-medium" text={displayName(l.name) || '—'} /><Clip className="text-xs text-muted-foreground" text={l.email} /></TableCell>
                <TableCell>{l.account}</TableCell>
                <TableCell><Tone tone={DELIVERY_TONE[l.status]}>{l.status}</Tone></TableCell>
                <TableCell><StatusBadge status={l.crm_status} />{l.note && <div className="max-w-40 truncate text-xs text-muted-foreground">{l.note}</div>}</TableCell>
                <TableCell className="text-right tabular-nums">{l.sent_count}</TableCell>
                <TableCell className="text-xs"><Clip max="max-w-36" text={l.ours?.municipality} /></TableCell>
                <TableCell className="text-xs">{l.ours?.phone ?? l.explee?.phone}</TableCell>
                <TableCell className="max-w-40 truncate text-xs">{l.ours?.website && <a className="underline" href={l.ours.website} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>{l.ours.website.replace(/^https?:\/\/(www\.)?/, '')}</a>}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      <Sheet open={open !== null} onOpenChange={(v) => { if (!v) setOpen(null); }}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
          {open && (
            <>
              <SheetHeader><SheetTitle>{displayName(open.name) || open.email}</SheetTitle><SheetDescription>{open.email} · {open.account}</SheetDescription></SheetHeader>
              <div className="grid gap-3 px-4 pb-6">
                <StatusEditor key={`${open.account_id}-${open.email}`} lead={{ ...open, our_email: open.email && !open.email.includes('*') ? open.email : null }} onSaved={onChanged} />
                <Card className="py-3"><CardContent className="grid grid-cols-2 gap-2 px-3 text-sm">
                  {Object.entries(open.ours ?? {}).filter(([, v]) => v).map(([k, v]) => <div key={k}><div className="text-xs text-muted-foreground">{k}</div><div className="break-words">{String(v)}</div></div>)}
                </CardContent></Card>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

export default function GroupDetail({ groupId, onBack }) {
  const d = useTool('group_details', { group_id: groupId });
  const accounts = useTool('list_accounts');
  const act = useAction();
  const g = d.data;
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft />Fushatat</Button>
        <div>
          <h2 className="text-lg font-semibold">{g?.name ?? 'Fushata'}</h2>
          {g && <p className="text-xs text-muted-foreground">{g.country ?? 'te gjitha shtetet'} · {g.accounts.length} llogari · derguar {g.totals.emails_sent} · pergjigje {g.totals.replies} · hot {g.totals.hot_leads} · {money(g.totals.spend_usd)}</p>}
        </div>
      </div>
      <ErrorAlert error={d.error} />
      {d.loading && !g && <p className="text-sm text-muted-foreground">Duke marre te dhenat nga Explee per te gjitha llogarite…</p>}
      {g && (
        <Tabs defaultValue="summary">
          <TabsList>
            <TabsTrigger value="summary">Permbledhje</TabsTrigger>
            <TabsTrigger value="split">Ndarja</TabsTrigger>
            <TabsTrigger value="leads">Lead-et ({g.leads.length})</TabsTrigger>
            <TabsTrigger value="brief">Brief</TabsTrigger>
            <TabsTrigger value="preview">Email-i</TabsTrigger>
          </TabsList>
          <TabsContent value="summary"><Accounts g={g} onChanged={d.reload} /></TabsContent>
          <TabsContent value="split"><Split g={g} onChanged={d.reload} /></TabsContent>
          <TabsContent value="leads"><Leads leads={g.leads} onChanged={d.reload} /></TabsContent>
          <TabsContent value="brief">
            <Card><CardContent className="grid gap-3">
              <GroupForm key={g.id} accounts={accounts.data ?? []} busy={act.busy} submitLabel="Ruaj dhe dergoje brief-in edhe te Explee"
                initial={{ name: g.name, country: g.country ?? '', account_ids: g.accounts.map((a) => a.account_id), per_account: g.per_account, emails_per_lead: g.emails_per_lead, instructions: g.instructions ?? '', followup_instructions: g.followup_instructions ?? '', language: g.language ?? 'it' }}
                onSubmit={(f) => act.run(() => tool('update_group', { group_id: g.id, ...f, push_brief: true }), d.reload)} />
              <ErrorAlert error={act.error} />
              <ConfirmButton variant="destructive" className="w-fit" title={`Fshi fushaten "${g.name}" nga paneli?`} description="Fushatat ne Explee mbeten; lead-et e planifikuara kthehen te lira." confirmLabel="Fshi" onConfirm={() => act.run(() => tool('delete_group', { group_id: g.id }), onBack)}>Fshi fushaten nga paneli</ConfirmButton>
            </CardContent></Card>
          </TabsContent>
          <TabsContent value="preview">{g.parts[0] ? <Preview accountId={g.parts[0].account_id} campaignId={g.parts[0].campaign_id} /> : <p className="text-sm text-muted-foreground">Ende asnje pjese ne Explee.</p>}</TabsContent>
        </Tabs>
      )}
    </div>
  );
}
