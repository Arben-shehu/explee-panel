import { useState } from 'react';
import { tool } from '../api.js';
import { useAction } from '../hooks.js';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorAlert, PickSelect, Tone } from '@/components/common.jsx';

export const STATUS = {
  new: ['E re', undefined], contacted: ['Kontaktuar nga ne', 'warn'], interested: ['I interesuar', 'ok'], demo: ['Demo', 'ok'],
  won: ['Klient', 'ok'], lost: ['Humbur', 'bad'], unqualified: ['Jo per ne', 'bad'],
};
export const STATUS_OPTIONS = Object.entries(STATUS).map(([value, [label]]) => ({ value, label }));

export function StatusBadge({ status }) {
  if (!status) return null;
  const [label, tone] = STATUS[status] ?? [status];
  return <Tone tone={tone}>{label}</Tone>;
}

/** Status + note of one lead. Saved in our DB; Explee gets it too when the lead has replied. */
export function StatusEditor({ lead, onSaved }) {
  const [status, setStatus] = useState(lead.crm_status ?? '');
  const [note, setNote] = useState(lead.note ?? '');
  const [result, setResult] = useState(null);
  const act = useAction();
  const save = () => act.run(() => tool('set_lead_status', {
    email: lead.our_email ?? (lead.email && !lead.email.includes('*') ? lead.email : undefined),
    account_id: lead.account_id, campaign_id: lead.campaign_id, person_id: lead.person_id ?? undefined,
    status: status === '' ? null : status, note,
  }), (r) => { setResult(r); onSaved?.(r); });
  return (
    <div className="grid gap-2 rounded-lg border p-3">
      <Label>Statusi i lead-it</Label>
      <PickSelect label="Statusi" placeholder="Pa status" value={status} onChange={setStatus} allLabel="Pa status" options={STATUS_OPTIONS} />
      <Label htmlFor="lead-note">Shenim (p.sh. "e thirrem, kthen pergjigje te henen")</Label>
      <Textarea id="lead-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      <ErrorAlert error={act.error} />
      <div className="flex items-center gap-3">
        <Button size="sm" disabled={act.busy} onClick={save}>{act.busy ? 'Duke ruajtur…' : 'Ruaj statusin'}</Button>
        {result && <span className="text-xs text-muted-foreground">U ruajt{result.explee ? ` · Explee: ${result.explee}` : ' (vetem ne panel)'}</span>}
      </div>
    </div>
  );
}
