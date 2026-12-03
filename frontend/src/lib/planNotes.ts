/** The AI plan's notes come back as plain strings. Claude Code marks its own: "Assumption: …" needs the person's say,
 *  "Note: …" is an FYI; anything else (⚠︎ issues, ℹ repairs) is shown as before. */
export interface SplitNotes {
  confirm: string[];
  fyi: string[];
  other: string[];
}

export function splitNotes(notes: string[]): SplitNotes {
  const out: SplitNotes = { confirm: [], fyi: [], other: [] };
  for (const n of notes) {
    if (n.startsWith('Assumption: ')) out.confirm.push(n.slice('Assumption: '.length));
    else if (n.startsWith('Note: ')) out.fyi.push(n.slice('Note: '.length));
    else out.other.push(n);
  }
  return out;
}
