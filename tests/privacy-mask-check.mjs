// Compare actual source offsets to the independent annotations, once per
// message/draft. A correct mask cannot excuse another one in the same case.
export function compareMasks(spans, expected = []) {
  const pending = [...expected];
  let unexpected = false;
  for (const span of spans) {
    const index = pending.findIndex(([start, end, role]) =>
      span.start === start && span.end === end && span.type === 'TERM_' + role);
    if (index < 0) unexpected = true;
    else pending.splice(index, 1);
  }
  return {unexpected, missing: pending.length !== 0};
}
