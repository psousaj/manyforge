import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, expect, test, vi } from "vitest";
import { nextTick } from "vue";
import ConfirmHost from "@/components/ConfirmHost.vue";
import { useConfirmStore } from "@/stores/confirm";

const ID = "prj_ab49709c-b622-4abe-9c84-523746f058ca";

afterEach(() => vi.restoreAllMocks());

test("one click copies the required text and focuses the field; only that text unlocks the action", async () => {
  const writeText = vi.fn(async () => undefined);
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(ConfirmHost, { global: { plugins: [pinia] }, attachTo: document.body });
  const answer = useConfirmStore().ask({ title: "Apagar?", description: "x", confirmLabel: "Apagar projeto", requireText: ID });
  await nextTick();
  await nextTick();

  const input = document.querySelector<HTMLInputElement>("#confirm-text")!;
  const submit = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const copy = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(ID))!;
  expect(submit.disabled).toBe(true);
  copy.click();
  await vi.waitFor(() => expect(copy.textContent).toContain("Copiado"));
  expect(writeText).toHaveBeenCalledWith(ID);
  expect(document.activeElement).toBe(input);
  expect(submit.disabled).toBe(true); // copying alone confirms nothing

  const type = async (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  await type(ID.slice(0, -1));
  expect(submit.disabled).toBe(true);
  await type(` ${ID}\n`);
  expect(submit.disabled).toBe(false);
  submit.click();
  await expect(answer).resolves.toBe(true);
  wrapper.unmount();
});
