import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { EnvVariable } from "@/lib/env";
import EnvVariableRow from "./EnvVariableRow.vue";

const base = { scopeLabel: "Produção", supportsSecret: true, editing: false, selected: false, busy: false };
const secretVar: EnvVariable = { name: "API_KEY", secret: true, value: null, managed: false };
const plainVar: EnvVariable = { name: "PUBLIC_URL", secret: false, value: "https://a.example", managed: false };

function row(variable: EnvVariable, props: Partial<typeof base> = {}) {
  return mount(EnvVariableRow, { props: { ...base, ...props, variable }, attachTo: document.body });
}

describe("EnvVariableRow", () => {
  it("a secret row shows the badge and no value; a plain one shows its value", () => {
    const secret = row(secretVar);
    expect(secret.text()).toContain("secreta");
    expect(secret.find('[aria-label="Copiar valor de API_KEY"]').exists()).toBe(false);
    const plain = row(plainVar);
    expect(plain.text()).toContain("https://a.example");
    expect(plain.find('[aria-label="Copiar valor de PUBLIC_URL"]').exists()).toBe(true);
  });

  it("clicking the row asks to edit; the remove button stays", async () => {
    const wrapper = row(secretVar);
    const button = wrapper.find("button[aria-expanded]");
    expect(button.attributes("aria-expanded")).toBe("false");
    await button.trigger("click");
    expect(wrapper.emitted("edit")).toHaveLength(1);
    await wrapper.find('[aria-label="Remover API_KEY de Produção"]').trigger("click");
    expect(wrapper.emitted("remove")).toHaveLength(1);
  });

  it("managed variables are locked: no edit button, no checkbox, no remove", () => {
    const wrapper = row({ name: "DATABASE_URL", secret: true, value: null, managed: true });
    expect(wrapper.text()).toContain("gerenciada");
    expect(wrapper.find("button").exists()).toBe(false);
  });

  it("the secret editor starts empty with the replace placeholder and saves a typed value as secret", async () => {
    const wrapper = row(secretVar, { editing: true });
    const field = wrapper.find("textarea");
    expect((field.element as HTMLTextAreaElement).value).toBe("");
    expect(field.attributes("placeholder")).toBe("•••••• (digite para substituir)");
    const save = wrapper.findAll("button").find((b) => b.text() === "Salvar")!;
    expect(save.attributes("disabled")).toBeDefined();
    await field.setValue("novo");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("save")?.[0]?.[0]).toMatchObject({ ok: true, patch: { set: { API_KEY: { value: "novo", secret: true } } } });
  });

  it("turning a secret off without a value is refused with a message", async () => {
    const wrapper = row(secretVar, { editing: true });
    await wrapper.find('[role="switch"]').trigger("click");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("save")).toBeUndefined();
    expect(wrapper.find('[role="alert"]').text()).toContain("digite o valor");
  });

  it("a plain variable's editor starts with its value; switching Secreta on alone marks it secret", async () => {
    const wrapper = row(plainVar, { editing: true });
    expect((wrapper.find("textarea").element as HTMLTextAreaElement).value).toBe("https://a.example");
    await wrapper.find('[role="switch"]').trigger("click");
    await wrapper.find("form").trigger("submit");
    expect(wrapper.emitted("save")?.[0]?.[0]).toMatchObject({ patch: { secret: { PUBLIC_URL: true } } });
  });

  it("without the server's secret flag there is no switch", () => {
    const wrapper = row(secretVar, { editing: true, supportsSecret: false });
    expect(wrapper.find('[role="switch"]').exists()).toBe(false);
  });

  it("Escape and Cancelar close the editor", async () => {
    const wrapper = row(secretVar, { editing: true });
    await wrapper.find("form").trigger("keydown", { key: "Escape" });
    await wrapper.findAll("button").find((b) => b.text() === "Cancelar")!.trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(2);
  });
});
