import { useEffect, useState } from 'react';
import { Trash2, Upload as UploadIcon } from 'lucide-react';
import { tool, fmtDate } from '../api.js';
import { useAction, useTool } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmButton, EmptyRow, ErrorAlert, PickSelect, Tone } from '@/components/common.jsx';

const LANGS = ['it', 'en-US', 'en-GB', 'de', 'fr', 'es'].map((l) => ({ value: l, label: l }));
const STATUS = {
  queued: ['Ne radhe', 'warn'], submitted: ['Duke u krijuar', 'warn'], created: ['Duke u ndalur', 'warn'], stopped: ['Gati (e ndalur)', 'ok'],
  failed: ['Deshtoi', 'bad'], empty: ['Asnje lead s\'kaloi', undefined], created_not_stopped: ['KRIJUAR, s\'u ndal! (provohet perseri)', 'bad'],
  external: ['Ne Explee (krijuar jashte panelit)', 'ok'],
};
const DEFAULT_FIELDS = [['first_name', 'p.sh. Titolare'], ['last_name', 'perndryshe company_name'], ['job_title', 'p.sh. Titolare']];

function Upload({ onDone }) {
  const act = useAction();
  const [result, setResult] = useState(null);
  const [defaults, setDefaults] = useState({ first_name: '', last_name: '', job_title: '' });
  const onFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    act.run(async () => tool('upload_csv', { name: file.name, content: await file.text(), defaults }), (r) => { setResult(r); onDone(r.id); });
    e.target.value = '';
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ngarko CSV</CardTitle>
        <CardDescription>Kolonat: email, first_name, last_name, company_domain, job_title, linkedin_url, company_name, client_ref. Fushat bosh mbushen me vlerat me poshte.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="grid gap-3 sm:grid-cols-3">
          {DEFAULT_FIELDS.map(([k, ph]) => (
            <div key={k} className="grid gap-2"><Label htmlFor={`d-${k}`}>{k} kur mungon</Label><Input id={`d-${k}`} value={defaults[k]} placeholder={ph} onChange={(e) => setDefaults({ ...defaults, [k]: e.target.value })} /></div>
          ))}
        </div>
        <div className="grid gap-2">
          <Label htmlFor="csv" className="flex items-center gap-2"><UploadIcon className="size-4" />Skedari CSV</Label>
          <Input id="csv" type="file" accept=".csv,text/csv" onChange={onFile} disabled={act.busy} />
        </div>
        <ErrorAlert error={act.error} />
        {result && <p className="text-sm">U ngarkuan <b>{result.leads}</b> lead-e, prej tyre <b>{result.new}</b> te reja{result.leads > result.new ? ` (${result.leads - result.new} i kishim tashme: nuk dergohen dy here)` : ''}.{result.skipped.length > 0 && <span className="text-amber-600"> {result.skipped.length} u hodhen (p.sh. rreshti {result.skipped[0].line}: {result.skipped[0].reason}).</span>}</p>}
      </CardContent>
    </Card>
  );
}

function ChunkRow({ part, value, onChange, accounts, projects }) {
  const own = projects.filter((p) => p.account_id === Number(value.account_id));
  return (
    <TableRow>
      <TableCell>Pjesa {part.part}<div className="text-xs text-muted-foreground">{part.count} lead-e</div></TableCell>
      <TableCell className="min-w-40"><PickSelect label="Llogaria" placeholder="Llogaria" value={value.account_id} onChange={(v) => onChange({ ...value, account_id: v, project_id: '' })} options={accounts.map((a) => ({ value: a.id, label: a.name }))} /></TableCell>
      <TableCell className="min-w-44"><PickSelect label="Projekti" placeholder="Projekti" value={value.project_id} onChange={(v) => onChange({ ...value, project_id: v })} options={own.map((p) => ({ value: p.id, label: `${p.domain} (#${p.id})` }))} /></TableCell>
      <TableCell className="min-w-44"><Input aria-label="Emri i fushates" value={value.name} maxLength={80} onChange={(e) => onChange({ ...value, name: e.target.value })} /></TableCell>
      <TableCell className="max-w-56 truncate text-xs text-muted-foreground">{part.emails.slice(0, 2).join(', ')}{part.count > 2 ? ' …' : ''}</TableCell>
    </TableRow>
  );
}

function Splitter({ csv, accounts, onImported }) {
  const projects = useTool('list_projects');
  const [mode, setMode] = useState({ parts: 2 });
  const [plan, setPlan] = useState([]);
  const [chunks, setChunks] = useState([]);
  const [brief, setBrief] = useState({ instructions: '', followup_instructions: '', language: 'it' });
  const act = useAction();
  const modeKey = JSON.stringify(mode);
  useEffect(() => {
    tool('plan_split', { csv_id: csv.id, ...JSON.parse(modeKey) }).then((p) => {
      setPlan(p);
      setChunks(p.map((x) => ({ account_id: '', project_id: '', name: `${csv.name.replace(/\.csv$/i, '')} ${x.part}`.slice(0, 80) })));
    }).catch((e) => act.setError(e.message));
  }, [csv.id, csv.name, csv.assigned, modeKey]);
  const ready = plan.length > 0 && chunks.length === plan.length && chunks.every((c) => c.account_id && c.project_id && c.name.trim());
  const go = () => act.run(async () => {
    for (const [i, p] of plan.entries()) {
      await tool('import_leads', { csv_id: csv.id, account_id: Number(chunks[i].account_id), project_id: Number(chunks[i].project_id), name: chunks[i].name, emails: p.emails, ...brief });
    }
  }, onImported);
  const free = csv.leads - csv.assigned;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Ndaj "{csv.name}" ne fushata</CardTitle>
        <CardDescription>{free} lead-e te lira nga {csv.leads}. Cdo pjese behet fushate e RE e NDALUR; e nis ti te "Fushatat".</CardDescription>
      </CardHeader>
      {free === 0 ? <CardContent className="text-sm text-muted-foreground">Te gjitha lead-et jane caktuar ne importe.</CardContent> : (
        <CardContent className="grid gap-4">
          <div className="flex flex-wrap gap-3">
            <div className="grid gap-2"><Label htmlFor="parts">Sa pjese</Label><Input id="parts" type="number" min={1} className="w-32" value={mode.parts ?? ''} onChange={(e) => setMode({ parts: Number(e.target.value) })} /></div>
            <div className="grid gap-2"><Label htmlFor="size">ose sa lead-e per pjese</Label><Input id="size" type="number" min={1} className="w-40" value={mode.size ?? ''} onChange={(e) => setMode({ size: Number(e.target.value) })} /></div>
          </div>
          <div className="rounded-md border">
            <Table>
              <TableHeader><TableRow><TableHead>Pjesa</TableHead><TableHead>Llogaria</TableHead><TableHead>Projekti</TableHead><TableHead>Emri i fushates</TableHead><TableHead>Lead-et</TableHead></TableRow></TableHeader>
              <TableBody>{plan.map((p, i) => chunks[i] && <ChunkRow key={p.part} part={p} value={chunks[i]} accounts={accounts} projects={projects.data ?? []} onChange={(v) => setChunks(chunks.map((c, j) => (j === i ? v : c)))} />)}</TableBody>
            </Table>
          </div>
          <div className="grid max-w-3xl gap-2">
            <Label htmlFor="ins">Brief per email-in e pare (opsional, pa link)</Label>
            <Textarea id="ins" rows={4} maxLength={3000} value={brief.instructions} onChange={(e) => setBrief({ ...brief, instructions: e.target.value })} />
            <Label htmlFor="fol">Brief per follow-up</Label>
            <Textarea id="fol" rows={2} maxLength={3000} value={brief.followup_instructions} onChange={(e) => setBrief({ ...brief, followup_instructions: e.target.value })} />
            <Label>Gjuha</Label>
            <PickSelect className="w-32" label="Gjuha" value={brief.language} onChange={(v) => setBrief({ ...brief, language: v })} options={LANGS} />
          </div>
          <ErrorAlert error={act.error} />
          <ConfirmButton className="w-fit" disabled={!ready || act.busy} title={`Krijo ${plan.length} fushata te ndalura?`} description='Krijohen ne Explee te ndalura; nisen vetem kur shtyp "Nis" te Fushatat.' confirmLabel="Krijo" onConfirm={go}>
            {act.busy ? 'Duke krijuar…' : `Krijo ${plan.length} fushata te ndalura`}
          </ConfirmButton>
        </CardContent>
      )}
    </Card>
  );
}

function Imports() {
  const list = useTool('list_imports');
  const pending = (list.data ?? []).some((i) => ['queued', 'submitted', 'created', 'created_not_stopped'].includes(i.status));
  useEffect(() => {
    if (!pending) return undefined;
    const t = setInterval(list.reload, 5000);
    return () => clearInterval(t);
  }, [pending, list.reload]);
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4"><CardTitle>Importet</CardTitle></CardHeader>
      <Table>
        <TableHeader><TableRow><TableHead>#</TableHead><TableHead>Llogaria</TableHead><TableHead>Fushata</TableHead><TableHead className="text-right">Lead-e</TableHead><TableHead>Gjendja</TableHead><TableHead>Rezultati</TableHead><TableHead>Krijuar</TableHead></TableRow></TableHeader>
        <TableBody>
          {(list.data ?? []).length === 0 && <EmptyRow cols={7}>Ende asnje import.</EmptyRow>}
          {(list.data ?? []).map((i) => {
            const [label, tone] = STATUS[i.status] ?? [i.status];
            return (
              <TableRow key={i.id}>
                <TableCell>{i.id}</TableCell><TableCell>{i.account}</TableCell>
                <TableCell>{i.name}{i.campaign_id && <div className="text-xs text-muted-foreground">#{i.campaign_id}</div>}</TableCell>
                <TableCell className="text-right tabular-nums">{i.leads}</TableCell>
                <TableCell><Tone tone={tone}>{label}</Tone></TableCell>
                <TableCell className="max-w-80 text-xs whitespace-normal">{i.error ?? Object.entries(i.result?.rows ?? {}).map(([k, v]) => `${k}: ${v}`).join(', ')}</TableCell>
                <TableCell className="text-xs">{fmtDate(i.created_at)}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Card>
  );
}

export default function CsvImports({ accounts }) {
  const files = useTool('list_csv');
  const [selected, setSelected] = useState(null);
  const [importsKey, setImportsKey] = useState(0);
  const csv = (files.data ?? []).find((f) => f.id === selected);
  return (
    <div className="grid grid-cols-1 gap-4">
      <Upload onDone={(id) => { files.reload(); setSelected(id); }} />
      <Card className="gap-0 pb-0">
        <CardHeader className="pb-4"><CardTitle>Skedaret</CardTitle></CardHeader>
        <Table>
          <TableHeader><TableRow><TableHead>Emri</TableHead><TableHead className="text-right">Lead-e</TableHead><TableHead className="text-right">Te lira</TableHead><TableHead className="text-right">Planifikuar</TableHead><TableHead className="text-right">Ne Explee</TableHead><TableHead className="text-right">Derguar</TableHead><TableHead className="text-right">Hedhur</TableHead><TableHead>Ngarkuar</TableHead><TableHead /></TableRow></TableHeader>
          <TableBody>
            {(files.data ?? []).length === 0 && <EmptyRow cols={9}>Ngarko nje CSV.</EmptyRow>}
            {(files.data ?? []).map((f) => (
              <TableRow key={f.id} data-state={f.id === selected ? 'selected' : undefined}>
                <TableCell className="font-medium">{f.name}</TableCell>
                <TableCell className="text-right tabular-nums">{f.leads}</TableCell><TableCell className="text-right tabular-nums">{f.free}</TableCell><TableCell className="text-right tabular-nums">{f.planned}</TableCell><TableCell className="text-right tabular-nums">{f.imported}</TableCell><TableCell className="text-right tabular-nums">{f.contacted}</TableCell><TableCell className="text-right tabular-nums">{f.skipped}</TableCell>
                <TableCell className="text-xs">{fmtDate(f.uploaded_at)}</TableCell>
                <TableCell className="space-x-2 text-right">
                  <Button size="sm" variant="outline" onClick={() => setSelected(f.id)}>Ndaj me dore</Button>
                  <ConfirmButton size="icon" variant="ghost" aria-label={`Fshi ${f.name}`} title={`Fshi "${f.name}"?`} description="Importet e bera mbeten." confirmLabel="Fshi" onConfirm={() => tool('delete_csv', { csv_id: f.id }).then(files.reload)}><Trash2 /></ConfirmButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      {csv && <Splitter csv={csv} accounts={accounts} onImported={() => { files.reload(); setImportsKey((k) => k + 1); }} />}
      <Imports key={importsKey} />
    </div>
  );
}
