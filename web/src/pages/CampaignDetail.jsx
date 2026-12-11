import { useMemo, useState } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { fmtDate } from '../api.js';
import { useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyRow, ErrorAlert, Tone, Clip, displayName } from '@/components/common.jsx';

const STATUS_TONE = { 'u pergjigj': 'ok', 'pret pergjigjen tone': 'warn', derguar: undefined, 'ne pritje': undefined };
const OUR_COLS = [['municipality', 'Qyteti'], ['region', 'Rajoni'], ['phone', 'Telefon'], ['website', 'Website'], ['rating', 'Rating'], ['reviews', 'Review']];

function Field({ label, children }) {
  if (children === null || children === undefined || children === '' || (Array.isArray(children) && children.length === 0)) return null;
  return <div className="grid gap-1"><div className="text-xs text-muted-foreground">{label}</div><div className="text-sm whitespace-pre-wrap">{Array.isArray(children) ? children.join(', ') : children}</div></div>;
}

function Summary({ d }) {
  const a = d.analytics ?? {};
  const s = d.status ?? {};
  const def = d.definition ?? {};
  const stats = [['Derguar', a.emails_sent], ['Pergjigje', a.total_replies], ['Hot', a.hot_leads], ['Ne verifikim', a.leads_pool_pending], ['Shpenzuar', a.spend_usd !== undefined ? `${a.spend_usd} $` : null], ['Sot', s.today?.emails_sent]];
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader><CardTitle>Gjendja</CardTitle><CardDescription>{s.detail}</CardDescription></CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid grid-cols-3 gap-4">{stats.map(([l, v]) => <div key={l}><div className="text-xs text-muted-foreground">{l}</div><div className="text-lg font-semibold tabular-nums">{v ?? '—'}</div></div>)}</div>
          <div className="rounded-md border">
            <Table>
              <TableHeader><TableRow><TableHead>Email-i</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead className="text-right">Pergjigje</TableHead><TableHead className="text-right">Hot</TableHead><TableHead className="text-right">%</TableHead></TableRow></TableHeader>
              <TableBody>
                {(d.performance?.steps ?? []).map((st) => (
                  <TableRow key={st.step}><TableCell>{st.step === 1 ? 'I pari' : `Follow-up ${st.step - 1}`}</TableCell><TableCell className="text-right">{st.emails_sent}</TableCell><TableCell className="text-right">{st.replies}</TableCell><TableCell className="text-right">{st.hot_replies}</TableCell><TableCell className="text-right">{st.reply_rate_pct}</TableCell></TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {d.imports.map((i) => <div key={i.id} className="text-xs text-muted-foreground">Import #{i.id}: {i.leads} lead-e, {i.status}, {fmtDate(i.created_at)}</div>)}
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Brief-i dhe targetimi (Explee)</CardTitle><CardDescription>Gjuha: {def.language ?? '—'}</CardDescription></CardHeader>
        <CardContent className="grid gap-3">
          <Field label="Email-i i pare">{def.instructions}</Field>
          <Field label="Follow-up">{def.followup_instructions}</Field>
          <Field label="Pergjigjet">{def.reply_instructions}</Field>
          <Field label="Oferta">{def.offer}</Field>
          <Field label="Kujt i drejtohet">{def.target_role}</Field>
          <Field label="Gjeografia">{def.target_geography}</Field>
          <Field label="Kriteret">{def.positive_criteria}</Field>
          <ErrorAlert error={def.error} />
        </CardContent>
      </Card>
    </div>
  );
}

function Leads({ leads }) {
  const [q, setQ] = useState('');
  const rows = useMemo(() => leads.filter((l) => `${l.email} ${l.name} ${l.ours?.municipality ?? ''}`.toLowerCase().includes(q.toLowerCase())), [leads, q]);
  return (
    <div className="grid gap-3">
      <div className="relative max-w-xs">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" aria-label="Kerko" placeholder="Kerko…" className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <Card className="py-0">
        <Table>
          <TableHeader><TableRow><TableHead>Lead-i</TableHead><TableHead>Gjendja</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead className="text-right">Pergjigje</TableHead>{OUR_COLS.map(([, l]) => <TableHead key={l}>{l}</TableHead>)}<TableHead>Explee</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.length === 0 && <EmptyRow cols={10}>Asnje lead.</EmptyRow>}
            {rows.map((l) => (
              <TableRow key={l.email ?? l.person_id}>
                <TableCell><Clip className="font-medium" text={displayName(l.name) || '—'} /><Clip className="text-xs text-muted-foreground" text={l.email} /></TableCell>
                <TableCell><Tone tone={STATUS_TONE[l.status]}>{l.status}</Tone>{l.intent && <div className="text-xs text-muted-foreground">{l.intent}</div>}</TableCell>
                <TableCell className="text-right tabular-nums">{l.sent_count}</TableCell>
                <TableCell className="text-right tabular-nums">{l.reply_count}</TableCell>
                {OUR_COLS.map(([k]) => <TableCell key={k} className="max-w-40 truncate text-xs">{k === 'website' && l.ours?.website ? <a className="underline" href={l.ours.website} target="_blank" rel="noreferrer">{l.ours.website.replace(/^https?:\/\/(www\.)?/, '')}</a> : (l.ours?.[k] ?? '')}</TableCell>)}
                <TableCell className="text-xs text-muted-foreground">{[l.explee?.company_name, l.explee?.phone, l.explee?.country].filter(Boolean).join(' · ')}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

export function Preview({ accountId, campaignId }) {
  const [on, setOn] = useState(false);
  return on ? <PreviewLoaded accountId={accountId} campaignId={campaignId} /> : <Button variant="outline" onClick={() => setOn(true)}>Shfaq email-et shembull (disa sekonda)</Button>;
}

function PreviewLoaded({ accountId, campaignId }) {
  const d = useTool('campaign_details', { account_id: accountId, campaign_id: campaignId, preview: true });
  if (d.loading) return <p className="text-sm text-muted-foreground">Explee po i shkruan…</p>;
  const emails = d.data?.preview?.emails ?? [];
  return (
    <div className="grid gap-3">
      <ErrorAlert error={d.error ?? d.data?.preview?.error} />
      {emails.map((e, i) => (
        <Card key={i}><CardHeader><CardTitle className="text-base">{e.subject}</CardTitle><CardDescription>{e.lead_company || `${e.lead_first_name} ${e.lead_last_name}`}{e.sender_name ? ` · nga ${e.sender_name}` : ''}</CardDescription></CardHeader><CardContent><p className="text-sm whitespace-pre-wrap">{e.body}</p></CardContent></Card>
      ))}
    </div>
  );
}

export default function CampaignDetail({ accountId, campaignId, onBack }) {
  const d = useTool('campaign_details', { account_id: accountId, campaign_id: campaignId });
  const data = d.data;
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft />Fushatat</Button>
        <div>
          <h2 className="text-lg font-semibold">{data?.definition?.name ?? `Fushata #${campaignId}`}</h2>
          <p className="text-xs text-muted-foreground">{data?.account} · #{campaignId} · {data?.status?.label}</p>
        </div>
      </div>
      <ErrorAlert error={d.error} />
      {d.loading && !data && <p className="text-sm text-muted-foreground">Duke marre te dhenat nga Explee…</p>}
      {data && (
        <Tabs defaultValue="summary">
          <TabsList>
            <TabsTrigger value="summary">Permbledhje</TabsTrigger>
            <TabsTrigger value="leads">Lead-et ({data.leads.length})</TabsTrigger>
            <TabsTrigger value="preview">Email-i</TabsTrigger>
          </TabsList>
          <TabsContent value="summary"><Summary d={data} /></TabsContent>
          <TabsContent value="leads"><Leads leads={data.leads} /></TabsContent>
          <TabsContent value="preview"><Preview accountId={accountId} campaignId={campaignId} /></TabsContent>
        </Tabs>
      )}
    </div>
  );
}
