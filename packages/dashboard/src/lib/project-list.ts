/**
 * What the Projetos list shows: search, filters and sorting over the projects already in memory, and their form in the URL
 * query. Pure functions; `views/ProjectsView.vue` keeps the state.
 */
import type { ProjectSummary } from "@/api/schemas";

export type ProjectSortKey = "name" | "group" | "live" | "created";
export type SortDirection = "asc" | "desc";
export type ProjectSort = { key: ProjectSortKey; dir: SortDirection };
export type ProjectStatus = "all" | "live" | "unpublished";

/** Group filter values that are not group names: a group slug never has an underscore (forms/schemas.ts `PROJECT_GROUP`). */
export const ALL_GROUPS = "_todos";
export const NO_GROUP = "_sem";

export type ProjectListView = { search: string; status: ProjectStatus; group: string; sort: ProjectSort };

const DEFAULT_SORT: ProjectSort = { key: "created", dir: "desc" };
export const defaultView = (): ProjectListView => ({ search: "", status: "all", group: ALL_GROUPS, sort: { ...DEFAULT_SORT } });

// Sorting ------------------------------------------------------------------------------------------

/** Case-insensitive, accents in their pt-BR place, "Loja 2" before "Loja 10". */
const collator = new Intl.Collator("pt-BR", { sensitivity: "accent", numeric: true });

const createdMs = (p: ProjectSummary): number | null => {
  const ms = p.createdAt ? Date.parse(p.createdAt) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};

/** Compares two values in the chosen direction; `null` (nothing to sort by) goes last in both. */
function compareValues<T>(a: T | null, b: T | null, dir: SortDirection, compare: (a: T, b: T) => number): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return dir === "asc" ? compare(a, b) : compare(b, a);
}

const byNumber = (a: number, b: number) => a - b;
const text = (value: string | null) => value?.trim() || null;

const COMPARE: Record<ProjectSortKey, (a: ProjectSummary, b: ProjectSummary, dir: SortDirection) => number> = {
  name: (a, b, dir) => compareValues(text(a.name), text(b.name), dir, collator.compare),
  group: (a, b, dir) => compareValues(text(a.group), text(b.group), dir, collator.compare),
  /** Ascending is "no ar" first. */
  live: (a, b, dir) => compareValues(a.live ? 0 : 1, b.live ? 0 : 1, dir, byNumber),
  created: (a, b, dir) => compareValues(createdMs(a), createdMs(b), dir, byNumber),
};

/** Ties fall back to newest first, then the id, whatever the direction: the order never depends on the server's. */
export function sortProjects(projects: readonly ProjectSummary[], { key, dir }: ProjectSort): ProjectSummary[] {
  return [...projects].sort((a, b) => COMPARE[key](a, b, dir) || COMPARE.created(a, b, "desc") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A click on a column header: the current column flips; another one starts at its natural direction (dates: newest first). */
export function nextSort(current: ProjectSort, key: ProjectSortKey): ProjectSort {
  if (current.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  return { key, dir: key === "created" ? "desc" : "asc" };
}

// Filters ------------------------------------------------------------------------------------------

/** The groups in use, for the filter's options. */
export function groupsOf(projects: readonly ProjectSummary[]): string[] {
  return [...new Set(projects.flatMap((p) => p.group ?? []))].sort(collator.compare);
}

/** The group filter in effect: a name no project has (an old link, a group since removed) filters nothing. */
export function effectiveGroup(group: string, groups: readonly string[]): string {
  return group === NO_GROUP || groups.includes(group) ? group : ALL_GROUPS;
}

export function filterProjects(projects: readonly ProjectSummary[], view: ProjectListView): ProjectSummary[] {
  const term = view.search.trim().toLowerCase();
  const group = effectiveGroup(view.group, groupsOf(projects));
  return projects.filter((p) => {
    if (view.status !== "all" && (view.status === "live") !== (p.live !== null)) return false;
    if (group !== ALL_GROUPS && (p.group ?? NO_GROUP) !== group) return false;
    return !term || [p.id, p.name, p.group, p.siteSlug, p.siteShortId].some((v) => v?.toLowerCase().includes(term));
  });
}

// URL query ----------------------------------------------------------------------------------------

const SORT_PARAM: Record<ProjectSortKey, string> = { name: "nome", group: "grupo", live: "no-ar", created: "criacao" };
const STATUS_PARAM: Record<Exclude<ProjectStatus, "all">, string> = { live: "no-ar", unpublished: "nada-publicado" };

const keyOf = <K extends string>(params: Record<K, string>, value: string): K | undefined =>
  (Object.keys(params) as K[]).find((key) => params[key] === value);

/** `nome` is ascending and `-nome` descending. */
export const sortParam = ({ key, dir }: ProjectSort): string => (dir === "desc" ? "-" : "") + SORT_PARAM[key];

export function parseSort(value: string): ProjectSort | null {
  const desc = value.startsWith("-");
  const key = keyOf(SORT_PARAM, desc ? value.slice(1) : value);
  return key ? { key, dir: desc ? "desc" : "asc" } : null;
}

type Query = Record<string, string | null | undefined | (string | null)[]>;

/** The view a URL asks for; anything missing or unknown keeps its default. */
export function viewFromQuery(query: Query): ProjectListView {
  const read = (name: string): string => {
    const value = query[name];
    return (Array.isArray(value) ? value[0] : value) ?? "";
  };
  const view = defaultView();
  return {
    search: read("q"),
    status: keyOf(STATUS_PARAM, read("situacao")) ?? view.status,
    group: read("grupo") || view.group,
    sort: parseSort(read("ordem")) ?? view.sort,
  };
}

/** Only what differs from the default, so the plain list keeps its plain URL. */
export function viewToQuery(view: ProjectListView): Record<string, string> {
  const sort = sortParam(view.sort);
  return {
    ...(view.search.trim() ? { q: view.search } : {}),
    ...(view.status !== "all" ? { situacao: STATUS_PARAM[view.status] } : {}),
    ...(view.group !== ALL_GROUPS ? { grupo: view.group } : {}),
    ...(sort !== sortParam(DEFAULT_SORT) ? { ordem: sort } : {}),
  };
}
