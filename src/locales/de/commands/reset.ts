export default {
  reset: {
    description: "Setze die Servereinstellungen oder deine persönlichen Einstellungen auf die Standardwerte zurück.",
    config: {
      description: "Setze die Einstellungen dieses Servers auf die Standardwerte der Datenbank zurück.",
      confirm_title: "Servereinstellungen zurücksetzen",
      confirm_description:
        "> Für diesen Server gelten danach wieder die Standardwerte der Datenbank.\n> Auch eigene Prompts, Notizen und Taglisten werden zurückgesetzt.\n\n**Betroffene Bereiche:**\n> • Persona: 0 Einstellungen (alle Personas bleiben erhalten)\n> • Verhalten: 9 Einstellungen (Systemprompt, Notizen, Auslöser)\n> • Kanäle: 6 Einstellungen (Kanalregeln, automatische Auslöser)\n> • Berechtigungen: 11 Einstellungen (Funktionen, Zugriffsrechte)\n> • Modelle: 3 Einstellungen (Sampler und Ersatzmodelle, IDs bleiben erhalten)\n\n**Diese Bereiche bleiben unverändert und haben eigene Befehle:**\n> Personas: {persona_remove}\n> Erinnerungen: {memories} oder {personal_memories}\n> Anbieter: {providers} oder {personal_providers}\n> Geplante Aufgaben: {scheduled_task_remove}\n> Für eine vollständige Löschung: {nuke}\nDer bisherige Kontingentverbrauch und externe Integrationen bleiben erhalten.",
      confirm_button: "Einstellungen zurücksetzen",
      no_permission_title: "Berechtigung fehlt",
      no_permission_description:
        "Zum Zurücksetzen der Servereinstellungen brauchst du die Berechtigung „Server verwalten“.",
      no_server_data_title: "Keine Serverdaten",
      no_server_data_description: "Für diesen Server sind keine Einstellungen gespeichert.",
      success_title: "Servereinstellungen zurückgesetzt",
      success_description: "Für diesen Server gelten wieder die Standardwerte der Datenbank.",
    },
    personal: {
      description: "Befehle für deine persönlichen Einstellungen.",
      config: {
        description: "Setze deine persönlichen Einstellungen auf die Standardwerte der Datenbank zurück.",
        confirm_title: "Persönliche Einstellungen zurücksetzen",
        confirm_description:
          "> Für deine persönlichen Einstellungen gelten danach wieder die Standardwerte der Datenbank.\n\n**Betroffene Bereiche:**\n> • Profil: Spitzname, Aussehen, Geschlecht, Pronomen\n> • Privatsphäre: Datenschutzstufe, Zustimmung zur serverübergreifenden Nutzung\n> • Erweitert: Antwortmodus, Rollenübernahme, Spotlights\n> • Modelle: 0 Einstellungen (alle Anbietereinstellungen bleiben erhalten)\n\n**Diese Bereiche bleiben unverändert:**\n> Anbieter: {personal_providers}\n> Erinnerungen: {personal_memories}\n> Geplante Aufgaben: {scheduled_task_remove}\nGespeicherte Anbietereinstellungen, eigene Endpunkte und sonstige persönliche Daten bleiben erhalten.",
        confirm_button: "Einstellungen zurücksetzen",
        success_title: "Persönliche Einstellungen zurückgesetzt",
        success_description:
          "Für deine persönlichen Einstellungen und Kanal-Spotlights gelten wieder die Standardwerte der Datenbank.",
      },
    },
  },
};
