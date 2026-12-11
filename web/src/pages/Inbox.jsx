import { useState } from 'react';
import { Copy, Download, Languages, Search } from 'lucide-react';
import { tool, fmtDate, download } from '../api.js';
import { useAction, useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { EmptyRow, ErrorAlert, PickSelect, Tone, Clip, displayName } from '@/components/common.jsx';
import { STATUS_OPTIONS, StatusBadge, StatusEditor } from '@/components/lead-status.jsx';
import { cn } from '@/lib/utils';

const INTENT = { out_of_office: 'Jashte zyre', auto_acknowledgement: 'Pergjigje automatike', interested: 'I interesuar', not_interested: 'Jo i interesuar', unsubscribe: 'C\'regjistrim' };

/** One email of the thread, with a Translate to English toggle. */
function Message({ m, c }) {
  const [shown, setShown] = useState('original');
  const [tr, setTr] = useState(null);
  const act = useAction();
  const translate = () => {
    if (tr) { setShown(shown === 'en' ? 'original' : 'en'); return; }
    act.run(() => tool('translate_message', { account_id: c.account_id, campaign_id: c.campaign_id, person_id: c.person_id, message_id: m.id }), (out) => { setTr(out); setShown('en'); });
  };
  return (
    <article className={cn('rounded-lg border p-3 text-sm', m.type === 'reply' && 'border-primary/30 bg-muted')}>
      <div className="flex items-start justify-between gap-2">
        <div className="text-xs text-muted-foreground">{m.type === 'sent' ? 'Derguar' : 'Pergjigje'} · {fmtDate(m.ts)} · {m.from_email}{m.intent ? ` · ${INTENT[m.intent] ?? m.intent}` : ''}</div>
        <Button variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-xs" disabled={act.busy} onClick={translate}>
          <Languages />{act.busy ? 'Duke perkthyer…' : shown === 'en' ? 'Origjinali' : 'Translate to English'}
        </Button>
      </div>
      <div className="mt-1 font-medium">{m.subject}</div>
      {shown === 'en' && tr && <div className="mt-2 text-xs text-muted-foreground">Perkthyer nga {tr.source_language}</div>}
      <p className="mt-2 whitespace-pre-wrap">{shown === 'en' && tr ? tr.text : m.body_text}</p>
      <ErrorAlert error={act.error} />
    </article>
  );
}

function Thread({ c, onReplied }) {
  return (
    <div className="grid gap-3 px-4 pb-6">
      <StatusEditor lead={c} onSaved={onReplied} />
      <ThreadMessages c={c} onReplied={onReplied} />
    </div>
  );
}

/** The whole conversation as plain text, oldest first; `english` translates every email first (Explee, free). */
async function threadText(c, messages, english) {
  const bodies = english
    ? await Promise.all(messages.map((m) => tool('translate_message', { account_id: c.account_id, campaign_id: c.campaign_id, person_id: c.person_id, message_id: m.id })
      .then((t) => t.text, () => m.body_text)))
    : messages.map((m) => m.body_text);
  const head = `${c.name || c.email} <${c.email}> · ${c.account} · fushata #${c.campaign_id}`;
  return [head, ...messages.map((m, i) => [
    `--- ${m.type === 'sent' ? 'DERGUAR' : 'PERGJIGJE'} · ${fmtDate(m.ts)} · ${m.from_email} -> ${m.to_email}${m.intent ? ` · ${INTENT[m.intent] ?? m.intent}` : ''}`,
    `Subjekti: ${m.subject}`, '', bodies[i]].join('\n'))].join('\n\n');
}

function CopyThread({ c, messages }) {
  const [done, setDone] = useState(null);
  const act = useAction();
  const copy = (english) => act.run(async () => navigator.clipboard.writeText(await threadText(c, messages, english)), () => {
    setDone(english ? 'U kopjua ne anglisht' : 'U kopjua');
    setTimeout(() => setDone(null), 2500);
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={act.busy || messages.length === 0} onClick={() => copy(false)}><Copy />Kopjo biseden</Button>
      <Button size="sm" variant="outline" disabled={act.busy || messages.length === 0} onClick={() => copy(true)}><Languages />{act.busy ? 'Duke perkthyer…' : 'Kopjo ne anglisht'}</Button>
      {done && <span className="text-xs text-muted-foreground" role="status">{done}</span>}
      <ErrorAlert error={act.error} />
    </div>
  );
}

function ThreadMessages({ c, onReplied }) {
  const thread = useTool('get_thread', { account_id: c.account_id, campaign_id: c.campaign_id, person_id: c.person_id });
  const [text, setText] = useState('');
  const act = useAction();
  const send = () => act.run(() => tool('reply', { account_id: c.account_id, campaign_id: c.campaign_id, person_id: c.person_id, body_text: text }), () => { setText(''); thread.reload(); onReplied(); });
  const t = thread.data;
  return (
    <div className="grid gap-3">
      {thread.loading && <p className="text-sm text-muted-foreground">Duke ngarkuar…</p>}
      <ErrorAlert error={thread.error} />
      {t && <CopyThread c={c} messages={t.messages ?? []} />}
      {(t?.messages ?? []).map((m) => <Message key={m.id} m={m} c={c} />)}
      {t && (t.can_reply ? (
        <div className="grid gap-2">
          <Label htmlFor="reply">Pergjigju</Label>
          <Textarea id="reply" rows={5} value={text} onChange={(e) => setText(e.target.value)} />
          <ErrorAlert error={act.error} />
          <Button disabled={act.busy || text.trim() === ''} onClick={send}>Dergo</Button>
        </div>
      ) : <p className="text-sm text-muted-foreground">S'mund te pergjigjesh: {t.reply_blocked_reason ?? 'kontakti s\'ka shkruar ende'}</p>)}
    </div>
  );
}

export default function Inbox({ accountId }) {
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [crm, setCrm] = useState('');
  const [open, setOpen] = useState(null);
  const list = useTool('list_conversations', { account_id: accountId, filter, search, crm_status: crm || undefined });
  const rows = list.data ?? [];
  const exportCsv = async () => download('email-et.csv', (await tool('export_csv', { what: 'conversations', account_id: accountId })).csv);
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={filter} onValueChange={setFilter}>
          <TabsList>
            <TabsTrigger value="all">Te gjitha</TabsTrigger>
            <TabsTrigger value="replied">Me pergjigje</TabsTrigger>
            <TabsTrigger value="need_reply">Presin ne</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="relative min-w-48 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" aria-label="Kerko" placeholder="Kerko email ose emer…" className="pl-8" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <PickSelect className="w-48" label="Statusi" value={crm} onChange={setCrm} allLabel="Cdo status" options={[{ value: 'none', label: 'Pa status' }, ...STATUS_OPTIONS]} />
        <span className="text-sm text-muted-foreground">{rows.length} kontakte</span>
        <Button variant="outline" size="sm" className="ml-auto" onClick={exportCsv}><Download />CSV</Button>
      </div>
      <ErrorAlert error={list.error} />
      <Card className="py-0">
        <Table>
          <TableHeader><TableRow>
            <TableHead className="w-12 text-right">#</TableHead><TableHead>Kontakti</TableHead><TableHead>Llogaria / fushata</TableHead><TableHead>Subjekti</TableHead>
            <TableHead className="text-right">Derguar</TableHead><TableHead className="text-right">Pergjigje</TableHead><TableHead>Lloji</TableHead><TableHead>Statusi</TableHead><TableHead>Data</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.length === 0 && !list.loading && <EmptyRow cols={9}>Asgje ketu ende.</EmptyRow>}
            {rows.map((c, i) => (
              <TableRow key={`${c.account_id}-${c.campaign_id}-${c.person_id}`} className="cursor-pointer" tabIndex={0} data-state={open?.person_id === c.person_id ? 'selected' : undefined}
                onClick={() => setOpen(c)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(c); }}>
                <TableCell className="text-right text-xs text-muted-foreground tabular-nums">{i + 1}</TableCell>
                <TableCell><Clip className="font-medium" text={displayName(c.name) || '—'} /><Clip className="text-xs text-muted-foreground" text={c.email} /></TableCell>
                <TableCell>{c.account}<div className="text-xs text-muted-foreground">#{c.campaign_id}</div></TableCell>
                <TableCell><Clip max="max-w-48" text={c.latest_subject} /></TableCell>
                <TableCell className="text-right tabular-nums">{c.sent_count}</TableCell>
                <TableCell className={cn('text-right tabular-nums', c.reply_count > 0 && 'font-semibold')}>{c.reply_count}</TableCell>
                <TableCell>{c.needs_reply ? <Tone tone="warn">Pret pergjigje</Tone> : (INTENT[c.latest_intent] ?? c.latest_intent ?? '')}</TableCell>
                <TableCell><StatusBadge status={c.crm_status} />{c.note && <div className="max-w-40 truncate text-xs text-muted-foreground">{c.note}</div>}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{fmtDate(c.latest_reply_at ?? c.latest_sent_at)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      <Sheet open={open !== null} onOpenChange={(v) => { if (!v) setOpen(null); }}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {open && (
            <>
              <SheetHeader><SheetTitle>{displayName(open.name) || open.email}</SheetTitle><SheetDescription>{open.email} · {open.account} · #{open.campaign_id}</SheetDescription></SheetHeader>
              <Thread key={`${open.campaign_id}-${open.person_id}`} c={open} onReplied={list.reload} />
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
