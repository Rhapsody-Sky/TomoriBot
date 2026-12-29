import { describe, expect, it } from "bun:test";
import { personaSections } from "@/db/seed/catalog/personas";
import { resolveEffectiveUserNaming } from "@/utils/text/userNaming";

describe("official persona naming catalog", () => {
  const personas = personaSections.flatMap((section) => section.rows);
  const rose = personas.find((persona) => persona.lineageId === 4 && persona.language === "en-US");
  const lilya = personas.filter((persona) => persona.lineageId === 3585);

  it("provides the documented English address terms and formatted name", () => {
    expect(rose?.namingConfig.addressTerms).toMatchObject({ neutral: "fam", masculine: "bro", feminine: "sis" });
    const naming = resolveEffectiveUserNaming({
      global: { userNickname: null, prefixOverride: null, suffixOverride: null, addressingStyle: null },
      liveDisplayName: "Mirri",
      persona: lilya.find((persona) => persona.language === "en-US")?.namingConfig,
    });
    expect(naming.formattedName).toBe("Mirri-senpai");
  });

  it("demonstrates the naming macros in sample replies", () => {
    expect(rose?.sampleDialoguesOut.join("\n")).toContain("{user_term}");
    for (const persona of lilya) {
      expect(persona.sampleDialoguesOut.join("\n")).toContain("{user_formatted}");
    }
  });
});

describe("Zaya preset catalog", () => {
  const personas = personaSections.flatMap((section) => section.rows);

  it("keeps appearance public and aligned with the approved attribute order", () => {
    for (const language of ["en-US", "ja"] as const) {
      const zaya = personas.find((persona) => persona.lineageId === 1337 && persona.language === language);
      if (!zaya) throw new Error(`Missing Zaya preset for ${language}`);

      expect(zaya.attributes[0]).toContain(language === "en-US" ? "Description" : "説明");
      expect(zaya.attributes[1]).toContain(language === "en-US" ? "Appearance" : "外見");
      expect(zaya.attributes.at(-1)).toContain(language === "en-US" ? "money" : "お金");
      expect(zaya.attributePublicFlags).toEqual(
        zaya.attributes.map((_, index) => index === 1 || index === zaya.attributes.length - 1),
      );
    }
  });
});
