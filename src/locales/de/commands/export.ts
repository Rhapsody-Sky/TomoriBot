export default {
  export: {
    description: "Exportiere deine Einstellungen oder Erinnerungen als Datei.",
    config: {
      description: "Exportiere die Konfiguration dieses Servers als Datei.",
    },
    memories: {
      description: "Exportiere Erinnerungen als Datei.",
      scope_description: "Welche Erinnerungen möchtest du exportieren?",
      persona_description: "Persona für den Export. Gilt nur für „Ausgewählte Persona“.",
      scope_choice_main: "Hauptpersona",
      scope_choice_persona: "Ausgewählte Persona",
      scope_choice_all: "Alle Personas",
    },
    personal: {
      description: "Exportiere die Konfiguration oder Erinnerungen deines Kontos.",
      config: {
        description: "Exportiere deine persönlichen Einstellungen als Datei.",
      },
      memories: {
        description: "Exportiere die Erinnerungen deines Kontos als Datei.",
        scope_description: "Welche deiner Erinnerungen möchtest du exportieren?",
        persona_description: "Persona für den Export. Gilt nur für „Ausgewählte Persona“.",
        scope_choice_global: "Global",
        scope_choice_persona: "Ausgewählte Persona",
        scope_choice_all: "Alle Personas",
      },
    },
  },
};
