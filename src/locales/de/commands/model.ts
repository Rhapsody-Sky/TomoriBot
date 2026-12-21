export default {
  model: {
    description: "KI-Standardmodelle dieses Servers verwalten.",
    providerPicker: {
      no_providers_title: "Keine Anbieter gespeichert",
      no_providers_description:
        "Für diese Funktion ist kein Anbieter gespeichert. Füge zuerst mit `/providers` einen hinzu.",
    },
    text: {
      no_models_title: "Keine Modelle gefunden",
      no_models_description: "Die verfügbaren KI-Modelle ließen sich nicht aus der Datenbank laden.",
      invalid_model_title: "Ungültiges Modell",
      invalid_model_description: "Der gewählte Modellname ist ungültig oder nicht verfügbar.",
      success_title: "Modell aktualisiert",
      scope_set_persona_success: "Modell für **{persona}** auf **{model}** gesetzt",
    },
    fallback: {
      custom_provider_label: "Benutzerdefiniert",
      no_models_description: "Für den gewählten Anbieter sind keine Modelle verfügbar.",
    },
    override: {
      remove: {
        description: "Abweichende Modelleinstellungen für Kanäle und Personas entfernen.",
        modal_title: "Abweichende Modelleinstellungen entfernen",
        channel_unknown: "Unbekannt",
        channel_checkbox_label: "Abweichende Kanalmodelle",
        channel_checkbox_label_continued: "Abweichende Kanalmodelle (Fortsetzung)",
        channel_checkbox_description:
          "Zum Löschen Häkchen entfernen. Bearbeiten unter /config > Kanäle > Kanaleinstellungen.",
        persona_checkbox_label: "Abweichende Persona-Modelle",
        persona_checkbox_label_continued: "Abweichende Persona-Modelle (Fortsetzung)",
        persona_checkbox_description:
          "Zum Löschen Häkchen entfernen. Bearbeiten unter /config > Persona > Abweichende Einstellungen.",
        mixed_checkbox_label: "Kanal- und Persona-Ausnahmen",
        mixed_checkbox_label_continued: "Kanal- und Persona-Ausnahmen (Fortsetzung)",
        mixed_checkbox_description:
          "Entferne die Häkchen bei den Kanal- oder Persona-Ausnahmen, die du löschen willst.",
        none_title: "Keine Modellausnahmen",
        none_description: "Auf diesem Server gibt es keine abweichenden Modelleinstellungen für Kanäle oder Personas.",
        no_removals_title: "Keine Modellausnahmen entfernt",
        no_removals_description: "Du hast keine Häkchen entfernt. Die Modellausnahmen bleiben unverändert.",
        success_title: "Modellausnahmen aktualisiert",
        success_description: "Folgende Modellausnahmen wurden entfernt:\n{removed_overrides}",
        page_select_prompt: "{total} Modellausnahmen gefunden. Wähle eine Gruppe zum Entfernen:",
        page_select_prompt_capped:
          "{total} Modellausnahmen gefunden. Die ersten {shown} siehst du in 25 Gruppen. Entferne einige, um die übrigen zu sehen.",
      },
      description: "Abweichende Modelleinstellungen für Kanäle und Personas verwalten.",
    },
  },
};
