import { useCallback, useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { CsvInput, ErrorBox, inputCls, tdCls, thCls, useAction, type OwnerCall } from './shared';

interface Person { id: string; name: string; emails: string[]; slackIds: string[]; phones: string[]; role: string }

/** Known people and their phone numbers. A phone gives whoever holds it this person's access on phone channels. */
export function PeopleTab({ call }: { call: OwnerCall }) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [query, setQuery] = useState('');
  const { busy, error, run } = useAction();
  const load = useCallback(() => run('load', async () => setPeople((await call<{ contacts: Person[] }>('/contacts')).contacts)), [call]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const save = (p: Person, phones: string[]) => {
    if (phones.join() === p.phones.join()) return;
    run(p.id, async () => {
      const saved = await call<{ phones: string[] }>(`/contacts/${encodeURIComponent(p.id)}/phones`, 'PUT', { phones });
      setPeople((all) => all?.map((x) => (x.id === p.id ? { ...x, phones: saved.phones } : x)) ?? null);
    });
  };
  const q = query.trim().toLowerCase();
  const shown = people?.filter((p) => !q || [p.name, ...p.emails, ...p.phones].some((s) => s.toLowerCase().includes(q)));

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">A message from one of these phones gets that person's access. Use the full international number, e.g. +972541234567.</p>
      <Input className={`${inputCls} max-w-xs`} value={query} placeholder="Find a person" onChange={(e) => setQuery(e.target.value)} />
      <ErrorBox error={error} />
      <div className="border rounded-lg overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-muted/40"><tr>
            <th className={thCls}>Name</th><th className={thCls}>Email</th><th className={thCls}>Role</th><th className={thCls}>Phones</th>
          </tr></thead>
          <tbody className="divide-y">
            {shown?.map((p) => (
              <tr key={p.id}>
                <td className={`${tdCls} whitespace-nowrap`}>{p.name}</td>
                <td className={`${tdCls} break-all`}>{p.emails.join(', ') || '—'}</td>
                <td className={tdCls}>{p.role}</td>
                <td className={`${tdCls} min-w-48 ${busy === p.id ? 'opacity-50' : ''}`}>
                  <CsvInput value={p.phones} placeholder="+972…" onChange={(v) => save(p, v)} />
                </td>
              </tr>
            ))}
            {shown && !shown.length && <tr><td colSpan={4} className="text-center text-muted-foreground py-6">No people found.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
