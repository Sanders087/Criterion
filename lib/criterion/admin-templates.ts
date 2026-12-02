import { z } from 'zod';
import { env } from '../runtime';
import { KINDS, type Kind, type Section } from './domain';
import { publishedVersion, templateAt } from './published-templates';
import { HttpError } from './app-error';
import { recordAdminAction } from './admin-access';

export const templateKind = z.enum(KINDS.map(kind => kind.id));
const section = z.object({
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(18000),
}).strict();
export const adminSections = z.array(section).min(3).max(30)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Повторяющийся ID раздела')
  .refine(rows => JSON.stringify(rows).length <= 60000, 'Шаблон слишком большой');

export function templateView(kind: Kind, selected?: number) {
  const active = publishedVersion(kind);
  const version = selected ?? active;
  const history = env.DB.prepare('SELECT version,created_at AS createdAt FROM admin_template_versions WHERE kind=? ORDER BY version DESC LIMIT 50')
    .bind(kind).all().results as {version:number;createdAt:number}[];
  // node:sqlite returns null-prototype rows; React Server Components require plain objects.
  return {kind, active, version, sections:templateAt(kind,version), history:history.map(row=>({...row}))};
}
export function publishTemplate(kind: Kind, expected: number, sections: Section[], actor: string) {
  const db=env.DB;
  const written=db.writeTransaction(() => {
    if (expected !== publishedVersion(kind)) return false;
    db.prepare('INSERT INTO admin_template_versions(id,kind,version,template,actor,created_at) VALUES (?,?,?,?,?,?)')
      .bind(crypto.randomUUID(),kind,expected+1,JSON.stringify(sections),actor,Date.now()).run();
    recordAdminAction(actor,'template.publish',kind+'/'+(expected+1));
    return true;
  });
  if (!written) throw new HttpError(409,'Шаблон уже изменён. Загрузите действующую версию.');
  return templateView(kind);
}
