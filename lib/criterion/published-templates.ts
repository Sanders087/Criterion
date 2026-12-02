import { env } from '../runtime';
import type { Kind, Section } from './domain';
import { CRITERION_TEMPLATE, resolveTemplateTitles } from './templates';
import { HttpError } from './app-error';

export function publishedVersion(kind: Kind) {
  return env.DB.prepare('SELECT max(version) AS version FROM admin_template_versions WHERE kind=?')
    .bind(kind).first<{version:number|null}>()?.version ?? 0;
}
export function templateAt(kind: Kind, version: number): Section[] {
  if (version === 0) return resolveTemplateTitles(CRITERION_TEMPLATE, kind);
  const row = env.DB.prepare('SELECT template FROM admin_template_versions WHERE kind=? AND version=?')
    .bind(kind,version).first<{template:string}>();
  if (!row) throw new HttpError(404,'Версия шаблона не найдена.');
  return JSON.parse(row.template);
}
