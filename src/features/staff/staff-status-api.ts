/** POST /api/staff/status; every failure comes back as a staff-readable message (nothing was applied). */
export async function postStaffStatus(body: Record<string, unknown>): Promise<{ ok: true } | { ok: false; message: string }> {
  let res: Response;
  let j: { ok?: boolean; error?: string } | null = null;
  try {
    res = await fetch('/api/staff/status', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    j = await res.json().catch(() => null);
  } catch {
    return { ok: false, message: 'Fără semnal: schimbarea NU a ajuns la Ops. Reîncearcă când revine semnalul.' };
  }
  if (res.ok && j?.ok !== false) return { ok: true };
  const err = j?.error ?? `HTTP_${res.status}`;
  return {
    ok: false,
    message:
      res.status === 401 || res.status === 403
        ? 'Sesiunea de staff nu are acces la acest loc: schimbarea NU s-a aplicat. Autentifică-te din nou.'
        : err === 'PAUSE_CHANGED'
          ? 'Starea locului s-a schimbat între timp (alt telefon sau Ops). NU s-a aplicat; vezi starea actuală și reîncearcă.'
          : err === 'INVALID_PAUSE_DURATION'
            ? 'Durata pauzei trebuie să fie între 1 și 60 de minute. NU s-a aplicat.'
            : err === 'STORE_UNAVAILABLE'
              ? 'Serverul nu a putut salva schimbarea. NU s-a aplicat; reîncearcă.'
              : `Schimbarea NU s-a aplicat (${err}).`,
  };
}
