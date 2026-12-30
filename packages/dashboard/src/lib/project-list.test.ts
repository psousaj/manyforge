import { describe, expect, it } from "vitest";
import { type ProjectSummary, projectSummarySchema } from "@/api/schemas";
import { ALL_GROUPS, defaultView, effectiveGroup, filterProjects, groupsOf, NO_GROUP, nextSort, type ProjectListView, sortProjects, viewFromQuery, viewToQuery } from "./project-list";

const LIVE = { digest: "a".repeat(64), seq: 3, at: "2026-12-20T00:00:00Z" };
const project = (id: string, fields: Record<string, unknown> = {}): ProjectSummary => projectSummarySchema.parse({ id, ...fields });
const ids = (list: readonly ProjectSummary[]) => list.map((p) => p.id);
const view = (fields: Partial<ProjectListView>): ProjectListView => ({ ...defaultView(), ...fields });

describe("sortProjects", () => {
  it("names: pt-BR order, case-insensitive, numbers by value; unnamed last in both directions", () => {
    const list = [
      project("none"),
      project("loja10", { name: "loja 10" }),
      project("zebra", { name: "Zebra" }),
      project("agua", { name: "Água" }),
      project("blank", { name: "  " }),
      project("loja2", { name: "Loja 2" }),
      project("azul", { name: "azul" }),
    ];
    expect(ids(sortProjects(list, { key: "name", dir: "asc" }))).toEqual(["agua", "azul", "loja2", "loja10", "zebra", "blank", "none"]);
    expect(ids(sortProjects(list, { key: "name", dir: "desc" }))).toEqual(["zebra", "loja10", "loja2", "azul", "agua", "blank", "none"]);
  });

  it("groups: no group is last in both directions", () => {
    const list = [project("none"), project("b", { group: "b" }), project("a", { group: "a" })];
    expect(ids(sortProjects(list, { key: "group", dir: "asc" }))).toEqual(["a", "b", "none"]);
    expect(ids(sortProjects(list, { key: "group", dir: "desc" }))).toEqual(["b", "a", "none"]);
  });

  it("creation date compares instants; a missing date is last in both directions", () => {
    const list = [
      project("none"),
      project("old", { createdAt: "2026-01-01T00:00:00Z" }),
      project("new", { createdAt: "2026-03-01T00:00:00Z" }),
      project("mid", { createdAt: "2026-02-01T00:00:00.000Z" }),
    ];
    expect(ids(sortProjects(list, defaultView().sort))).toEqual(["new", "mid", "old", "none"]);
    expect(ids(sortProjects(list, { key: "created", dir: "asc" }))).toEqual(["old", "mid", "new", "none"]);
  });

  it("no ar: published first, then the reverse; ties are newest first, then by id, in either direction and from any input order", () => {
    const list = [
      project("live-old", { live: LIVE, createdAt: "2026-01-01T00:00:00Z" }),
      project("off-b", { createdAt: "2026-02-01T00:00:00Z" }),
      project("live-new", { live: LIVE, createdAt: "2026-03-01T00:00:00Z" }),
      project("off-a", { createdAt: "2026-02-01T00:00:00Z" }),
    ];
    for (const input of [list, [...list].reverse()]) {
      expect(ids(sortProjects(input, { key: "live", dir: "asc" }))).toEqual(["live-new", "live-old", "off-a", "off-b"]);
      expect(ids(sortProjects(input, { key: "live", dir: "desc" }))).toEqual(["off-a", "off-b", "live-new", "live-old"]);
    }
  });

  it("does not reorder its input", () => {
    const list = [project("b", { name: "b" }), project("a", { name: "a" })];
    sortProjects(list, { key: "name", dir: "asc" });
    expect(ids(list)).toEqual(["b", "a"]);
  });

  it("a header click flips the current column and starts another at its natural direction", () => {
    expect(nextSort({ key: "created", dir: "desc" }, "created")).toEqual({ key: "created", dir: "asc" });
    expect(nextSort({ key: "created", dir: "desc" }, "name")).toEqual({ key: "name", dir: "asc" });
    expect(nextSort({ key: "name", dir: "asc" }, "name")).toEqual({ key: "name", dir: "desc" });
    expect(nextSort({ key: "name", dir: "asc" }, "created")).toEqual({ key: "created", dir: "desc" });
  });
});

describe("filterProjects", () => {
  const list = [
    project("prj_1", { name: "Clínica Admin", group: "clinicare", live: LIVE, siteSlug: "clinicare-admin" }),
    project("prj_2", { name: "Clínica Site", group: "clinicare" }),
    project("prj_3", { name: "Huni", live: LIVE, siteShortId: "s-91hazyck00n8" }),
    project("prj_4", { group: "outro" }),
  ];

  it("searches name, id, group and address, ignoring case and outer spaces", () => {
    expect(ids(filterProjects(list, view({ search: " HUNI " })))).toEqual(["prj_3"]);
    expect(ids(filterProjects(list, view({ search: "prj_4" })))).toEqual(["prj_4"]);
    expect(ids(filterProjects(list, view({ search: "CLINICARE" })))).toEqual(["prj_1", "prj_2"]);
    expect(ids(filterProjects(list, view({ search: "s-91haz" })))).toEqual(["prj_3"]);
  });

  it("filters by status and by group, and combines both with the search", () => {
    expect(ids(filterProjects(list, view({ status: "live" })))).toEqual(["prj_1", "prj_3"]);
    expect(ids(filterProjects(list, view({ status: "unpublished" })))).toEqual(["prj_2", "prj_4"]);
    expect(ids(filterProjects(list, view({ group: NO_GROUP })))).toEqual(["prj_3"]);
    expect(ids(filterProjects(list, view({ group: "clinicare" })))).toEqual(["prj_1", "prj_2"]);
    expect(ids(filterProjects(list, view({ group: "clinicare", status: "live", search: "admin" })))).toEqual(["prj_1"]);
    expect(filterProjects(list, view({ group: "clinicare", search: "huni" }))).toEqual([]);
  });

  it("a group no project has filters nothing", () => {
    expect(filterProjects(list, view({ group: "sumiu" }))).toHaveLength(4);
    expect(effectiveGroup("sumiu", groupsOf(list))).toBe(ALL_GROUPS);
  });

  it("lists each group once, in order", () => {
    expect(groupsOf(list)).toEqual(["clinicare", "outro"]);
  });
});

describe("URL query", () => {
  it("the default view has an empty query, and a full one survives the round trip", () => {
    expect(viewToQuery(defaultView())).toEqual({});
    const full = view({ search: "loja do ", status: "unpublished", group: NO_GROUP, sort: { key: "live", dir: "desc" } });
    expect(viewToQuery(full)).toEqual({ q: "loja do ", situacao: "nada-publicado", grupo: "_sem", ordem: "-no-ar" });
    expect(viewFromQuery(viewToQuery(full))).toEqual(full);
  });

  it("ignores unknown and malformed values", () => {
    expect(viewFromQuery({ situacao: "x", ordem: "-preco", grupo: null, q: null, pagina: "2" })).toEqual(defaultView());
    expect(viewFromQuery({ ordem: "toString", situacao: "constructor" })).toEqual(defaultView());
    expect(viewFromQuery({ ordem: ["nome", "grupo"] }).sort).toEqual({ key: "name", dir: "asc" });
  });
});
