import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * The Dashboard cuts off what reaches past a module's page (Ekklesia 0.2.13), and a name people chose
 * can be one long word, as a picture's file name often is. A grid with no columns of its own makes one
 * as wide as that word, and takes the buttons beside it off a phone's screen.
 *
 * The test DOM lays nothing out, so this pins the rules that keep the page inside its width. What they
 * do was measured in a browser, at 320 to 1280 px.
 */
async function rules(): Promise<{ readonly body: string; readonly selectors: string[] }[]> {
  const text = await readFile(new URL("../../src/ui/styles.css", import.meta.url), "utf8");
  return [...text.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(
    ([, selector = "", body = ""]) => ({
      body: body.replace(/\s+/gu, " "),
      selectors: selector.split(",").map((one) => one.trim().replace(/\s+/gu, " ")),
    }),
  );
}

async function declared(selector: string): Promise<string> {
  const found = (await rules()).filter((rule) => rule.selectors.includes(selector));
  expect(found, selector).not.toEqual([]);
  return found.map((rule) => rule.body).join(" ");
}

describe("Signage's pages stay inside the width the Dashboard gives them", () => {
  it.each([
    ".signage-page",
    ".signage-columns",
    ".signage-page .ek-panel",
    ".signage-page .ek-panel__heading",
    ".signage-editor",
    ".signage-playback",
    ".signage-groups",
    ".signage-group",
  ])("%s has a column that can be narrower than what is in it", async (selector) => {
    expect(await declared(selector)).toContain("grid-template-columns: minmax(0, 1fr);");
  });

  it.each([
    ".signage-page .ek-panel__title",
    ".signage-page .ek-panel__description",
    ".signage-page .ek-badge",
    ".signage-group__playing",
    ".signage-group__identity h3",
    ".signage-timeline-row__name",
    ".signage-slot__name",
  ])("%s can break a long word", async (selector) => {
    expect(await declared(selector)).toContain("overflow-wrap: anywhere;");
  });
});
