import { useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TableCell, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

export function ErrorAlert({ error }) {
  if (!error) return null;
  return (
    <Alert variant="destructive" className="mb-4">
      <AlertCircle />
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
}

export function EmptyRow({ cols, children }) {
  return <TableRow><TableCell colSpan={cols} className="h-24 text-center text-muted-foreground">{children}</TableCell></TableRow>;
}

const TONES = {
  ok: 'border-transparent bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  warn: 'border-transparent bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  bad: 'border-transparent bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
};
export function Tone({ tone, children }) {
  return <Badge variant="secondary" className={cn('font-normal', TONES[tone])}>{children}</Badge>;
}

/** A button that asks first, in a dialog (no browser confirm). */
export function ConfirmButton({ title, description, confirmLabel = 'Po', onConfirm, children, ...buttonProps }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button {...buttonProps}>{children}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>{title}</DialogTitle>{description && <DialogDescription>{description}</DialogDescription>}</DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>Anulo</Button>
          <Button variant={buttonProps.variant === 'destructive' ? 'destructive' : 'default'} onClick={() => { setOpen(false); onConfirm(); }}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A button that opens a dialog with one text field. */
export function PromptButton({ title, label, type = 'text', onSubmit, children, ...buttonProps }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const submit = (e) => { e.preventDefault(); setOpen(false); onSubmit(value); setValue(''); };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button {...buttonProps}>{children}</Button></DialogTrigger>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{label}</DialogDescription></DialogHeader>
          <Input type={type} autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} aria-label={label} autoFocus />
          <DialogFooter><Button type="button" variant="outline" onClick={() => setOpen(false)}>Anulo</Button><Button type="submit" disabled={value.trim() === ''}>Ruaj</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Radix Select needs non-empty values; '' maps to the `all` option. */
export function PickSelect({ value, onChange, options, placeholder, allLabel, className, label }) {
  return (
    <Select value={value === '' || value === undefined ? (allLabel ? '__all' : undefined) : String(value)} onValueChange={(v) => onChange(v === '__all' ? '' : v)}>
      <SelectTrigger className={cn('w-full', className)} aria-label={label ?? placeholder}><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>
        {allLabel && <SelectItem value="__all">{allLabel}</SelectItem>}
        {options.map((o) => <SelectItem key={o.value} value={String(o.value)}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** One line, cut with … past `max`; the full text shows on hover. */
export function Clip({ text, max = 'max-w-64', className }) {
  if (text === null || text === undefined || text === '') return null;
  return <div className={cn('truncate', max, className)} title={String(text)}>{text}</div>;
}

/** Explee names imported leads "Titolare <lido>"; the lido name is what we read. */
export const displayName = (n) => String(n ?? '').replace(/^titolare\s+/i, '');
