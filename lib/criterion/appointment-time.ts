/** Format the wall time expected by <input type="datetime-local"> in a specific IANA zone. */
export function appointmentWallTime(instant: number, timeZone: string): string {
  const values = new Intl.DateTimeFormat('en-GB', {
    timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
    hourCycle:'h23', numberingSystem:'latn', calendar:'gregory',
  }).formatToParts(instant);
  const parts = Object.fromEntries(values.map(part => [part.type, part.value]));
  return parts.year+'-'+parts.month+'-'+parts.day+'T'+parts.hour+':'+parts.minute;
}

/** Resolve local clock time without silently shifting a skipped or ambiguous DST hour. */
export function appointmentInstant(wallTime: string, timeZone: string): string {
  const nominal = Date.parse(wallTime+'Z');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(wallTime) || !Number.isFinite(nominal) ||
      new Date(nominal).toISOString().slice(0,16)!==wallTime) throw new RangeError('Проверьте дату и время встречи.');
  const day = 86400000;
  const offsets = [nominal-day, nominal, nominal+day].map(instant =>
    Date.parse(appointmentWallTime(instant,timeZone)+'Z') - instant);
  const matches = [...new Set(offsets)].map(offset => nominal-offset)
    .filter(instant => appointmentWallTime(instant,timeZone)===wallTime);
  if (!matches.length) throw new RangeError('При переводе часов это время пропускается. Выберите другое время.');
  if (matches.length>1) throw new RangeError('При переводе часов это время повторяется. Укажите время встречи в часовом поясе UTC.');
  return new Date(matches[0]).toISOString();
}
