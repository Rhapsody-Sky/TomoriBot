import { CONFIG_VOICE_REPLY_SPEAKER_TURNS } from "@/constants/speech";
import { dashboardLocale } from "./locale";
import { z } from "zod";
import { getMotionViewerFilePolicy, MOTION_VIEWER_NUMBER_FIELDS, motionViewerEditSchema } from "@/types/motionViewer";
import { DEFAULT_HUMANIZER_SETTINGS } from "@/constants/humanizer";
import { createHumanizerCheckboxGroups } from "@/utils/discord/humanizerOptions";
import { NOTICE_VERBOSITY_LEVELS, TOOL_NOTICE_DEFINITIONS, TOOL_NOTICE_KEYS } from "@/constants/toolNotices";
import { RESPONSE_REVIEW_ITEMS } from "@/constants/responseReview";
import {
  CooldownType,
  responseReviewerPromptSchema,
  responseReviewItemsSchema,
  utcOffsetSchema,
} from "@/types/db/schema";
import { ASSISTANT_PREFILL_MAX_LENGTH } from "@/utils/chat/assistantPrefill";
import { localizer } from "@/utils/text/localizer";
import { MAX_MESSAGES_PER_CHANNEL } from "@/utils/cache/shortTermMemoryCache";
import { NAI_IMAGE_NOISE_SCHEDULES, NAI_IMAGE_SAMPLERS } from "@/utils/image/naiImageParams";

const SETTINGS_SECTION_IDS = [
  "modelBehavior",
  "chat",
  "sampling",
  "triggers",
  "capabilities",
  "motionViewer",
  "memberPermissions",
  "notices",
  "memory",
  "stm",
  "channelScope",
  "autochat",
  "speech",
  "novelai",
  "byok",
  "welcome",
  "nsfw",
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];
type SettingsFieldType =
  | "toggle"
  | "number"
  | "text"
  | "textarea"
  | "select"
  | "tags"
  | "channels"
  | "multiselect"
  | "persona";

interface SettingsFieldDefinition {
  searchAlias?: string;
  searchPriority?: "low" | "normal" | "high";
  key: string;
  label: string;
  hint?: string;
  type: SettingsFieldType;
  min?: number;
  max?: number;
  step?: number;
  nullable?: boolean;
  inheritedValue?: number;
  options?: Array<{ value: string | number; label: string; description?: string }>;
}

export interface SettingsSectionDefinition {
  id: SettingsSectionId;
  eyebrow: string;
  title: string;
  description: string;
  fields: SettingsFieldDefinition[];
}

const nullableText = (maxLength: number) =>
  z
    .preprocess((value) => {
      if (value === null) return null;
      if (typeof value !== "string") return value;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }, z.string().max(maxLength).nullable())
    .optional();

const snowflakeSchema = z.string().regex(/^\d{16,22}$/);
const snowflakeArraySchema = z.array(snowflakeSchema).max(100);
const tagsSchema = z.array(z.string().trim().min(1).max(120)).max(80);

const RESPONSE_COOLDOWN_TYPES = [
  CooldownType.OFF,
  CooldownType.PER_USER,
  CooldownType.PER_CHANNEL,
  CooldownType.SERVER_WIDE,
] as const;
export const RESPONSE_COOLDOWN_MAX_SECONDS = 86_400;
export const responseCooldownTypeSchema = z.literal(RESPONSE_COOLDOWN_TYPES);

const modelBehaviorSchema = z
  .object({
    llm_temperature: z.number().min(0).max(2).optional(),
    thinking_level: z.enum(["auto", "none", "minimal", "low", "medium", "high"]).optional(),
  })
  .strict();

const chatSchema = z
  .object({
    humanizer_streaming_enabled: z.boolean().optional(),
    humanizer_pacing_enabled: z.boolean().optional(),
    humanizer_sentence_split_enabled: z.boolean().optional(),
    humanizer_lowercase_enabled: z.boolean().optional(),
    humanizer_punctuation_split_enabled: z.boolean().optional(),
    message_fetch_limit: z.number().int().min(20).max(100).optional(),
    send_message_limit: z.number().int().min(0).max(40).optional(),
    match_limit: z.number().int().min(1).max(10).optional(),
    cascade_limit: z.number().int().min(0).max(10).optional(),
    timezone_offset: utcOffsetSchema.optional(),
    self_debug_enabled: z.boolean().optional(),
    model_randomizer_enabled: z.boolean().optional(),
    system_prompt: nullableText(12_000),
    context_note: nullableText(4_000),
    context_note_depth: z.number().int().min(0).max(100).optional(),
    response_prefill: nullableText(ASSISTANT_PREFILL_MAX_LENGTH),
    response_reviewer_prompt: z
      .preprocess(
        (value) => (typeof value === "string" && !value.trim() ? null : value),
        responseReviewerPromptSchema.nullable(),
      )
      .optional(),
    response_review_items: responseReviewItemsSchema.optional(),
  })
  .strict();

const samplingSchema = z
  .object({
    llm_top_p: z.number().min(0).max(1).optional(),
    llm_top_k: z.number().int().min(0).max(256).optional(),
    llm_frequency_penalty: z.number().min(-2).max(2).optional(),
    llm_presence_penalty: z.number().min(-2).max(2).optional(),
    llm_min_p: z.number().min(0).max(1).optional(),
    llm_max_output_tokens: z.number().int().min(1).max(131_072).nullable().optional(),
    llm_stop_strings: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    llm_stop_speaker_pattern_enabled: z.boolean().optional(),
  })
  .strict();

const triggersSchema = z
  .object({
    always_reply_enabled: z.boolean().optional(),
    deliberate_trigger_mode: z.boolean().optional(),
    fast_regeneration_retry_enabled: z.boolean().optional(),
    fast_regeneration_continue_enabled: z.boolean().optional(),
    deliberate_tool_mode: z.boolean().optional(),
    deliberate_tool_context_turns: z.number().int().min(0).max(10).nullable().optional(),
    cooldown_type: responseCooldownTypeSchema.optional(),
    cooldown_length: z.number().int().min(1).max(RESPONSE_COOLDOWN_MAX_SECONDS).optional(),
  })
  .strict();

const noticesSchema = z
  .object({
    tool_notice_hidden_keys: z.array(z.enum(TOOL_NOTICE_KEYS)).max(TOOL_NOTICE_KEYS.length).optional(),
    tool_notice_verbosity: z.enum(NOTICE_VERBOSITY_LEVELS).optional(),
  })
  .strict();

const capabilitiesSchema = z
  .object({
    emoji_usage_enabled: z.boolean().optional(),
    sticker_usage_enabled: z.boolean().optional(),
    web_search_enabled: z.boolean().optional(),
    manage_message_enabled: z.boolean().optional(),
    thread_creation_enabled: z.boolean().optional(),
    imagegen_enabled: z.boolean().optional(),
    videogen_enabled: z.boolean().optional(),
    motion_viewer_enabled: z.boolean().optional(),
    voice_message_enabled: z.boolean().optional(),
    task_management_enabled: z.boolean().optional(),
    cross_channel_messaging_enabled: z.boolean().optional(),
    user_blocking_enabled: z.boolean().optional(),
    time_awareness_enabled: z.boolean().optional(),
    tool_use_enabled: z.boolean().optional(),
    response_drafting_enabled: z.boolean().optional(),
    conditioning_interactions_enabled: z.boolean().optional(),
    dice_rolling_enabled: z.boolean().optional(),
    danbooru_enabled: z.boolean().optional(),
    short_term_memory_enabled: z.boolean().optional(),
    user_info_updates_enabled: z.boolean().optional(),
  })
  .strict();

const memberPermissionsSchema = z
  .object({
    server_memteaching_enabled: z.boolean().optional(),
    attribute_memteaching_enabled: z.boolean().optional(),
    sampledialogue_memteaching_enabled: z.boolean().optional(),
    self_teaching_enabled: z.boolean().optional(),
    personal_memories_enabled: z.boolean().optional(),
    prompt_snapshot_enabled: z.boolean().optional(),
    persona_export_enabled: z.boolean().optional(),
  })
  .strict();

const memorySchema = z
  .object({
    memory_tagging_enabled: z.boolean().optional(),
    channel_memory_enabled: z.boolean().optional(),
  })
  .strict();

const stmSchema = z
  .object({
    refresh_cadence: z.number().int().min(1).max(100).optional(),
    render_mode: z.enum(["supersede", "crude_summary"]).optional(),
    crude_message_count: z.number().int().min(1).max(MAX_MESSAGES_PER_CHANNEL).optional(),
    content_injection_depth: z.number().int().min(-1).max(20).optional(),
    summarizer_instructions_override: nullableText(4000),
  })
  .strict();

const channelScopeSchema = z
  .object({
    rp_channel_ids: snowflakeArraySchema.optional(),
    private_channel_ids: snowflakeArraySchema.optional(),
    crosschannel_blocklist_ids: snowflakeArraySchema.optional(),
    stm_privacy_bypass: z.boolean().optional(),
    thought_log_channel_disc_id: snowflakeSchema.nullable().optional(),
  })
  .strict();

const autochatSchema = z
  .object({
    autoch_disc_ids: snowflakeArraySchema.optional(),
    autoch_threshold: z.number().int().min(0).max(10_000).optional(),
    autoch_threshold_max: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.autoch_threshold === undefined ||
      value.autoch_threshold_max === undefined ||
      value.autoch_threshold_max === 0 ||
      value.autoch_threshold <= value.autoch_threshold_max,
    { message: "The minimum autochat threshold cannot exceed the maximum." },
  );

const speechSchema = z
  .object({
    voice_reply_speaker_turns: z.literal(CONFIG_VOICE_REPLY_SPEAKER_TURNS).optional(),
    voice_transcript_chat_mode: z.boolean().optional(),
    chatterbox_turbo_enabled: z.boolean().optional(),
    chatterbox_cfg_weight: z.number().min(0).max(1).optional(),
    chatterbox_exaggeration: z.number().min(0).max(1).optional(),
  })
  .strict();

const novelaiSchema = z
  .object({
    nai_preset_name: nullableText(120),
    image_default_positive_tags: tagsSchema.optional(),
    image_default_negative_tags: tagsSchema.optional(),
    nai_sampler: z.enum(NAI_IMAGE_SAMPLERS).nullable().optional(),
    nai_steps: z.number().int().min(1).max(50).nullable().optional(),
    nai_scale: z.number().min(0).max(10).nullable().optional(),
    nai_noise_schedule: z.enum(NAI_IMAGE_NOISE_SCHEDULES).nullable().optional(),
    nai_cfg_rescale: z.number().min(0).max(1).nullable().optional(),
  })
  .strict();

const byokSchema = z.object({ user_byok_mode: z.boolean().optional() }).strict();

const welcomeSchema = z
  .object({
    welcome_channel_disc_id: snowflakeSchema.nullable().optional(),
    welcome_prompt: nullableText(4_000),
    welcome_persona_id: z.number().int().positive().nullable().optional(),
  })
  .strict();

const nsfwSchema = z
  .object({
    uncensor_injection_enabled: z.boolean().optional(),
    uncensor_unicode_space_enabled: z.boolean().optional(),
    uncensor_sanitize_enabled: z.boolean().optional(),
  })
  .strict();

const SETTINGS_SECTION_SCHEMAS = {
  modelBehavior: modelBehaviorSchema,
  chat: chatSchema,
  sampling: samplingSchema,
  triggers: triggersSchema,
  capabilities: capabilitiesSchema,
  motionViewer: motionViewerEditSchema.partial(),
  memberPermissions: memberPermissionsSchema,
  notices: noticesSchema,
  memory: memorySchema,
  stm: stmSchema,
  channelScope: channelScopeSchema,
  autochat: autochatSchema,
  speech: speechSchema,
  novelai: novelaiSchema,
  byok: byokSchema,
  welcome: welcomeSchema,
  nsfw: nsfwSchema,
} satisfies Record<SettingsSectionId, z.ZodType>;

const getSettingsFieldHints = (): Record<string, string> => ({
  refresh_cadence: localizer(dashboardLocale(), "general.dashboard.stm_cadence_hint"),
  render_mode: localizer(dashboardLocale(), "general.dashboard.stm_render_hint"),
  crude_message_count: localizer(dashboardLocale(), "general.dashboard.stm_messages_hint"),
  content_injection_depth: localizer(dashboardLocale(), "general.dashboard.stm_depth_hint"),
  summarizer_instructions_override: localizer(dashboardLocale(), "general.dashboard.stm_summarizer_hint"),
  llm_temperature: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_controls_response_variety_lower_values_are_steadier",
  ),
  thinking_level: localizer(dashboardLocale(), "general.dashboard.catalog_sets_the_reasoning_effort_used_by_models"),
  message_fetch_limit: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_number_of_recent_discord_messages_loaded_as",
  ),
  send_message_limit: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_maximum_number_of_separate_discord_messages_tomori",
  ),
  match_limit: localizer(dashboardLocale(), "general.dashboard.catalog_maximum_number_of_personas_whose_trigger_words"),
  cascade_limit: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_maximum_additional_persona_responses_that_may_be",
  ),
  timezone_offset: localizer(dashboardLocale(), "general.dashboard.catalog_server_wide_utc_offset_used_when_tomori"),
  self_debug_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_includes_tomori_s_diagnostic_embeds_in_the",
  ),
  model_randomizer_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_eligible_configured_models_to_be_selected",
  ),
  system_prompt: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_server_wide_instructions_added_to_every_persona",
  ),
  context_note: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_persistent_server_context_inserted_into_the_prompt",
  ),
  context_note_depth: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_how_far_back_in_the_assembled_conversation",
  ),
  llm_top_p: localizer(dashboardLocale(), "general.dashboard.catalog_limits_token_choices_to_a_cumulative_probability"),
  llm_top_k: localizer(dashboardLocale(), "general.dashboard.catalog_limits_each_generated_token_to_the_most"),
  llm_frequency_penalty: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_discourages_words_in_proportion_to_how_often",
  ),
  llm_presence_penalty: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_discourages_any_token_that_has_appeared_encouraging",
  ),
  llm_min_p: localizer(dashboardLocale(), "general.dashboard.catalog_removes_token_candidates_that_are_too_unlikely"),
  llm_max_output_tokens: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_hard_limit_for_generated_output_length_empty",
  ),
  llm_stop_strings: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_comma_separated_text_sequences_that_immediately_stop",
  ),
  llm_stop_speaker_pattern_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_stops_output_when_the_model_appears_to",
  ),
  always_reply_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_makes_tomori_answer_every_eligible_message_instead",
  ),
  deliberate_trigger_mode: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_requires_explicit_trigger_intent_and_reduces_accidental",
  ),
  deliberate_tool_mode: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_makes_tool_use_more_deliberate_instead_of",
  ),
  deliberate_tool_context_turns: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_number_of_recent_turns_considered_when_deciding",
  ),
  cooldown_type: localizer(dashboardLocale(), "general.dashboard.response_cooldown_scope_hint"),
  cooldown_length: localizer(dashboardLocale(), "general.dashboard.response_cooldown_duration_hint"),
  tool_use_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_call_supported_tools_while",
  ),
  web_search_enabled: localizer(dashboardLocale(), "general.dashboard.catalog_allows_tomori_to_search_the_web_when"),
  manage_message_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_supported_tools_to_edit_or_remove",
  ),
  thread_creation_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_create_discord_threads_when",
  ),
  imagegen_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_image_generation_models_and_endpoints_to",
  ),
  videogen_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_video_generation_models_and_endpoints_to",
  ),
  voice_message_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_create_and_send_generated",
  ),
  emoji_usage_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_use_server_and_standard",
  ),
  sticker_usage_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_send_available_discord_stickers",
  ),
  user_blocking_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_configured_blocking_tools_to_restrict_users",
  ),
  time_awareness_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_adds_current_date_and_time_information_to",
  ),
  response_drafting_enabled: localizer(dashboardLocale(), "general.dashboard.response_drafting_hint"),
  conditioning_interactions_enabled: localizer(
    dashboardLocale(),
    "commands.capabilities.manage.conditioninginteractions_desc",
  ),
  dice_rolling_enabled: localizer(dashboardLocale(), "commands.capabilities.manage.dicerolling_desc"),
  danbooru_enabled: localizer(dashboardLocale(), "commands.capabilities.manage.danbooru_desc"),
  short_term_memory_enabled: localizer(dashboardLocale(), "general.dashboard.short_term_memory_hint"),
  user_info_updates_enabled: localizer(dashboardLocale(), "commands.capabilities.manage.userinfo_desc"),
  response_prefill: localizer(dashboardLocale(), "general.dashboard.response_prefill_hint"),
  response_reviewer_prompt: localizer(dashboardLocale(), "general.dashboard.response_reviewer_hint"),
  response_review_items: localizer(dashboardLocale(), "general.dashboard.response_review_items_hint"),
  tool_notice_verbosity: localizer(dashboardLocale(), "general.dashboard.notice_verbosity_hint"),
  server_memteaching_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_lets_members_teach_shared_memories_scoped_to",
  ),
  attribute_memteaching_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_lets_regular_members_add_or_change_persona",
  ),
  sampledialogue_memteaching_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_lets_regular_members_teach_example_dialogue_for",
  ),
  self_teaching_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_tomori_to_extract_and_store_eligible",
  ),
  personal_memories_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_members_to_create_and_use_private",
  ),
  prompt_snapshot_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_lets_members_inspect_a_sanitized_snapshot_of",
  ),
  tool_notice_hidden_keys: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_checked_notices_stay_hidden_while_their_underlying",
  ),
  memory_tagging_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_matches_tagged_personal_memories_against_the_conversation",
  ),
  channel_memory_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_associates_eligible_long_term_memories_with_the",
  ),
  rp_channel_ids: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_selected_roleplay_channels_disable_tools_emojis_and",
  ),
  private_channel_ids: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_selected_channels_keep_short_term_conversation_context",
  ),
  crosschannel_blocklist_ids: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_context_from_selected_channels_is_never_shared",
  ),
  stm_privacy_bypass: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_allows_server_context_rules_to_bypass_members",
  ),
  thought_log_channel_disc_id: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_optional_channel_where_tomori_posts_configured_thought",
  ),
  autoch_disc_ids: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_channels_where_tomori_may_join_conversations_automatically",
  ),
  autoch_threshold: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_minimum_activity_threshold_used_before_an_automatic",
  ),
  autoch_threshold_max: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_upper_autochat_threshold_zero_uses_the_minimum",
  ),
  chatterbox_turbo_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_uses_faster_chatterbox_generation_trading_some_quality",
  ),
  chatterbox_cfg_weight: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_controls_how_strongly_chatterbox_follows_voice_and",
  ),
  chatterbox_exaggeration: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_increases_vocal_expression_and_emphasis_in_generated",
  ),
  nai_preset_name: localizer(dashboardLocale(), "general.dashboard.catalog_default_novelai_text_preset_used_when_no"),
  image_default_positive_tags: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_tags_added_by_default_to_describe_desired",
  ),
  image_default_negative_tags: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_tags_added_by_default_to_discourage_unwanted",
  ),
  nai_sampler: localizer(dashboardLocale(), "general.dashboard.catalog_novelai_sampling_algorithm_used_when_an_image"),
  nai_steps: localizer(dashboardLocale(), "general.dashboard.catalog_number_of_diffusion_steps_more_steps_can"),
  nai_scale: localizer(dashboardLocale(), "general.dashboard.catalog_how_strongly_the_image_follows_the_prompt"),
  nai_noise_schedule: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_controls_how_denoising_strength_changes_over_the",
  ),
  nai_cfg_rescale: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_reduces_overexposure_and_artifacts_caused_by_strong",
  ),
  user_byok_mode: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_requires_members_to_configure_personal_credentials_instead",
  ),
  welcome_channel_disc_id: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_channel_where_tomori_sends_automated_messages_when",
  ),
  welcome_persona_id: localizer(dashboardLocale(), "general.dashboard.catalog_persona_used_to_write_and_send_the"),
  welcome_prompt: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_instructions_for_welcome_messages_leave_empty_to",
  ),
  uncensor_injection_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_adds_an_optional_prompt_workaround_for_overly",
  ),
  uncensor_unicode_space_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_uses_unicode_spacing_to_reduce_false_positive",
  ),
  uncensor_sanitize_enabled: localizer(
    dashboardLocale(),
    "general.dashboard.catalog_sanitizes_input_to_reduce_provider_content_filtering",
  ),
});

const toggle = (key: string, label: string, hint?: string): SettingsFieldDefinition => ({
  key,
  label,
  hint,
  type: "toggle",
});

const number = (
  key: string,
  label: string,
  min: number,
  max: number,
  options: Pick<SettingsFieldDefinition, "step" | "nullable" | "hint" | "inheritedValue"> = {},
): SettingsFieldDefinition => ({ key, label, type: "number", min, max, ...options });

const getSettingsCatalogSource = (): SettingsSectionDefinition[] => [
  {
    id: "stm",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.memory"),
    title: localizer(dashboardLocale(), "general.dashboard.stm_title"),
    description: localizer(dashboardLocale(), "general.dashboard.stm_description"),
    fields: [
      number("refresh_cadence", localizer(dashboardLocale(), "general.dashboard.stm_cadence"), 1, 100),
      {
        key: "render_mode",
        label: localizer(dashboardLocale(), "general.dashboard.stm_render"),
        type: "select",
        options: [
          { value: "crude_summary", label: localizer(dashboardLocale(), "general.dashboard.stm_combined") },
          { value: "supersede", label: localizer(dashboardLocale(), "general.dashboard.stm_supersede") },
        ],
      },
      number(
        "crude_message_count",
        localizer(dashboardLocale(), "general.dashboard.stm_messages"),
        1,
        MAX_MESSAGES_PER_CHANNEL,
      ),
      number("content_injection_depth", localizer(dashboardLocale(), "general.dashboard.stm_depth"), -1, 20),
      {
        key: "summarizer_instructions_override",
        label: localizer(dashboardLocale(), "commands.config.panel.stm_summarizer_instructions_label"),
        type: "textarea",
        nullable: true,
      },
    ],
  },
  {
    id: "modelBehavior",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_nudge_models"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_model_behavior"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_generation_temperature_reasoning_effort_and_response_presentation",
    ),
    fields: [
      number(
        "llm_temperature",
        localizer(dashboardLocale(), "general.dashboard.interface_parameter_temperature"),
        0,
        2,
        { step: 0.05 },
      ),
      {
        key: "thinking_level",
        label: localizer(dashboardLocale(), "general.dashboard.interface_parameter_thinking_level"),
        type: "select",
        options: [
          {
            value: "auto",
            label: localizer(dashboardLocale(), "general.dashboard.interface_endpoint_model_voice_auto"),
          },
          { value: "none", label: localizer(dashboardLocale(), "general.dashboard.interface_channel_none") },
          { value: "minimal", label: localizer(dashboardLocale(), "general.dashboard.interface_thinking_minimal") },
          { value: "low", label: localizer(dashboardLocale(), "general.dashboard.interface_thinking_low") },
          { value: "medium", label: localizer(dashboardLocale(), "general.dashboard.interface_thinking_medium") },
          { value: "high", label: localizer(dashboardLocale(), "general.dashboard.interface_thinking_high") },
        ],
      },
    ],
  },
  {
    id: "chat",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_channel_conversation"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_conversation_defaults"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_server_wide_response_shape_and_context_defaults",
    ),
    fields: [
      ...createHumanizerCheckboxGroups(dashboardLocale(), DEFAULT_HUMANIZER_SETTINGS).flatMap((group) =>
        group.options.map((option) => toggle(option.value, option.label, option.description)),
      ),
      number(
        "message_fetch_limit",
        localizer(dashboardLocale(), "general.dashboard.catalog_messages_fetched"),
        20,
        100,
      ),
      number(
        "send_message_limit",
        localizer(dashboardLocale(), "general.dashboard.catalog_reply_message_limit"),
        0,
        40,
      ),
      number("match_limit", localizer(dashboardLocale(), "general.dashboard.catalog_persona_match_limit"), 1, 10),
      number("cascade_limit", localizer(dashboardLocale(), "general.dashboard.catalog_cascade_limit"), 0, 10),
      number("timezone_offset", localizer(dashboardLocale(), "general.dashboard.interface_profile_timezone"), -12, 14, {
        step: 0.25,
      }),
      toggle("self_debug_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_self_debug")),
      toggle("model_randomizer_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_model_randomizer")),
      {
        key: "system_prompt",
        label: localizer(dashboardLocale(), "general.dashboard.interface_system_prompt_label"),
        type: "textarea",
        nullable: true,
      },
      {
        key: "context_note",
        label: localizer(dashboardLocale(), "general.dashboard.interface_persona_context_field"),
        type: "textarea",
        nullable: true,
      },
      number(
        "context_note_depth",
        localizer(dashboardLocale(), "general.dashboard.catalog_context_note_depth"),
        0,
        100,
      ),
      {
        key: "response_prefill",
        label: localizer(dashboardLocale(), "general.dashboard.response_prefill"),
        type: "textarea",
        nullable: true,
      },
      {
        key: "response_reviewer_prompt",
        label: localizer(dashboardLocale(), "general.dashboard.response_reviewer"),
        type: "textarea",
        nullable: true,
      },
      {
        key: "response_review_items",
        label: localizer(dashboardLocale(), "general.dashboard.response_review_items"),
        type: "multiselect",
        options: RESPONSE_REVIEW_ITEMS.map((item) => ({
          value: item.value,
          label: localizer(dashboardLocale(), item.labelKey),
        })),
      },
    ],
  },
  {
    id: "sampling",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_nudge_models"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_sampling"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_advanced_output_sampling_and_stop_conditions_for",
    ),
    fields: [
      number("llm_top_p", localizer(dashboardLocale(), "general.dashboard.interface_parameter_top_p"), 0, 1, {
        step: 0.01,
      }),
      number("llm_top_k", localizer(dashboardLocale(), "general.dashboard.interface_parameter_top_k"), 0, 256),
      number(
        "llm_frequency_penalty",
        localizer(dashboardLocale(), "general.dashboard.interface_parameter_frequency_penalty"),
        -2,
        2,
        { step: 0.05 },
      ),
      number(
        "llm_presence_penalty",
        localizer(dashboardLocale(), "general.dashboard.interface_parameter_presence_penalty"),
        -2,
        2,
        { step: 0.05 },
      ),
      number("llm_min_p", localizer(dashboardLocale(), "general.dashboard.interface_parameter_min_p"), 0, 1, {
        step: 0.01,
      }),
      number(
        "llm_max_output_tokens",
        localizer(dashboardLocale(), "general.dashboard.interface_parameter_max_output_tokens"),
        1,
        131_072,
        { nullable: true },
      ),
      {
        key: "llm_stop_strings",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_stop_strings"),
        type: "tags",
      },
      toggle(
        "llm_stop_speaker_pattern_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_stop_at_speaker_pattern"),
      ),
    ],
  },
  {
    id: "triggers",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_channel_conversation"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_triggers_and_cooldowns"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_when_tomori_joins_a_conversation_and_how"),
    fields: [
      toggle("always_reply_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_always_reply")),
      toggle(
        "fast_regeneration_retry_enabled",
        localizer(dashboardLocale(), "general.dashboard.retry_reply_label"),
        localizer(dashboardLocale(), "general.dashboard.retry_reply_hint"),
      ),
      toggle(
        "fast_regeneration_continue_enabled",
        localizer(dashboardLocale(), "general.dashboard.continue_reply_label"),
        localizer(dashboardLocale(), "general.dashboard.continue_reply_hint"),
      ),
      toggle(
        "deliberate_trigger_mode",
        localizer(dashboardLocale(), "general.dashboard.catalog_deliberate_trigger_mode"),
      ),
      toggle("deliberate_tool_mode", localizer(dashboardLocale(), "general.dashboard.catalog_deliberate_tool_mode")),
      number(
        "deliberate_tool_context_turns",
        localizer(dashboardLocale(), "general.dashboard.catalog_tool_context_turns"),
        0,
        10,
        { nullable: true },
      ),
      {
        key: "cooldown_type",
        label: localizer(dashboardLocale(), "general.dashboard.interface_channel_cooldown_type"),
        type: "select",
        options: [
          {
            value: CooldownType.OFF,
            label: localizer(dashboardLocale(), "general.dashboard.interface_channel_cooldown_off"),
          },
          {
            value: CooldownType.PER_USER,
            label: localizer(dashboardLocale(), "general.dashboard.interface_channel_cooldown_user"),
          },
          {
            value: CooldownType.PER_CHANNEL,
            label: localizer(dashboardLocale(), "general.dashboard.interface_channel_cooldown_channel"),
          },
          {
            value: CooldownType.SERVER_WIDE,
            label: localizer(dashboardLocale(), "general.dashboard.interface_channel_cooldown_server"),
          },
        ],
      },
      number(
        "cooldown_length",
        localizer(dashboardLocale(), "general.dashboard.response_cooldown_seconds"),
        1,
        RESPONSE_COOLDOWN_MAX_SECONDS,
      ),
    ],
  },
  {
    id: "motionViewer",
    eyebrow: localizer(dashboardLocale(), "commands.config.panel.category_plugins"),
    title: localizer(dashboardLocale(), "commands.capabilities.manage.motionviewer_option"),
    description: localizer(dashboardLocale(), "commands.config.panel.motion_viewer_description"),
    fields: [
      {
        key: "motion_viewer_gif_mode",
        label: localizer(dashboardLocale(), "commands.config.panel.motion_viewer_gif_mode"),
        hint: localizer(dashboardLocale(), "commands.config.panel.motion_viewer_gif_mode_hint"),
        type: "select",
        options: motionViewerEditSchema.shape.motion_viewer_gif_mode.options.map((value) => ({
          value,
          label: localizer(dashboardLocale(), `commands.config.panel.motion_viewer_mode_${value}`),
        })),
      },
      ...MOTION_VIEWER_NUMBER_FIELDS.map(({ key, limits }) => {
        const label = localizer(dashboardLocale(), `commands.config.panel.${key}`);
        const hintKey = `commands.config.panel.${key}_hint`;
        if (key === "motion_viewer_max_input_mb") {
          const policy = getMotionViewerFilePolicy();
          return number(key, label, limits.min, policy.maxMb, {
            nullable: true,
            inheritedValue: policy.defaultMb,
            hint: localizer(dashboardLocale(), hintKey, policy),
          });
        }
        return number(key, label, limits.min, limits.max, { hint: localizer(dashboardLocale(), hintKey) });
      }),
    ],
  },
  {
    id: "capabilities",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_capabilities"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_tools_and_media"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_features_tomori_may_use_while_responding"),
    fields: [
      toggle("tool_use_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_tool_use")),
      toggle(
        "task_management_enabled",
        localizer(dashboardLocale(), "commands.capabilities.manage.taskmanagement_option"),
        localizer(dashboardLocale(), "commands.capabilities.manage.taskmanagement_desc"),
      ),
      toggle(
        "cross_channel_messaging_enabled",
        localizer(dashboardLocale(), "commands.capabilities.manage.crosschannelmessaging_option"),
        localizer(dashboardLocale(), "commands.capabilities.manage.crosschannelmessaging_desc"),
      ),
      toggle("web_search_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_web_search")),
      toggle("manage_message_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_message_management")),
      toggle("thread_creation_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_thread_creation")),
      toggle("imagegen_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_image_generation")),
      toggle("videogen_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_video_generation")),
      toggle(
        "motion_viewer_enabled",
        localizer(dashboardLocale(), "commands.capabilities.manage.motionviewer_option"),
        localizer(dashboardLocale(), "commands.capabilities.manage.motionviewer_desc"),
      ),
      toggle("voice_message_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_voice_messages")),
      toggle("emoji_usage_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_emoji_use")),
      toggle("sticker_usage_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_sticker_use")),
      toggle("user_blocking_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_user_blocking")),
      toggle("time_awareness_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_time_awareness")),
      toggle("response_drafting_enabled", localizer(dashboardLocale(), "general.dashboard.response_drafting")),
      toggle(
        "conditioning_interactions_enabled",
        localizer(dashboardLocale(), "commands.capabilities.manage.conditioninginteractions_option"),
      ),
      toggle("dice_rolling_enabled", localizer(dashboardLocale(), "commands.capabilities.manage.dicerolling_option")),
      toggle("danbooru_enabled", localizer(dashboardLocale(), "commands.capabilities.manage.danbooru_option")),
      toggle("short_term_memory_enabled", localizer(dashboardLocale(), "general.dashboard.short_term_memory")),
      toggle("user_info_updates_enabled", localizer(dashboardLocale(), "commands.capabilities.manage.userinfo_option")),
    ],
  },
  {
    id: "memberPermissions",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_permissions"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_member_permissions"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_actions_regular_server_members_are_allowed_to",
    ),
    fields: [
      toggle(
        "server_memteaching_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_teach_server_memories"),
      ),
      toggle(
        "attribute_memteaching_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_teach_attributes"),
      ),
      toggle(
        "sampledialogue_memteaching_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_teach_sample_dialogue"),
      ),
      toggle(
        "self_teaching_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_autonomous_self_teaching"),
      ),
      toggle(
        "personal_memories_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_use_personal_memories"),
      ),
      toggle(
        "persona_export_enabled",
        localizer(dashboardLocale(), "commands.server.member-permissions.personaexport_option"),
        localizer(dashboardLocale(), "general.dashboard.member_persona_export_hint"),
      ),
      toggle("prompt_snapshot_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_prompt_snapshots")),
    ],
  },
  {
    id: "notices",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_presentation"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_hidden_notices"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_select_progress_and_attribution_notices_that_should",
    ),
    fields: [
      {
        key: "tool_notice_hidden_keys",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_hidden_notice_types"),
        type: "multiselect",
        options: TOOL_NOTICE_DEFINITIONS.map((notice) => ({
          value: notice.key,
          label: localizer(dashboardLocale(), notice.labelKey),
          description: localizer(dashboardLocale(), `general.dashboard.hidden_notice_help.${notice.key}`),
        })),
      },
      {
        key: "tool_notice_verbosity",
        label: localizer(dashboardLocale(), "general.dashboard.notice_verbosity"),
        type: "select",
        options: NOTICE_VERBOSITY_LEVELS.map((value) => ({
          value,
          label: localizer(dashboardLocale(), `general.dashboard.notice_${value}`),
        })),
      },
    ],
  },
  {
    id: "memory",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_memory"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_memory_behavior"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_how_personal_memories_are_matched_and_server"),
    fields: [
      toggle(
        "memory_tagging_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_personal_memory_tagging"),
      ),
      toggle("channel_memory_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_channel_scoped_memory")),
    ],
  },
  {
    id: "channelScope",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_nudge_channels"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_channel_boundaries"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_where_context_may_be_read_shared_or"),
    fields: [
      {
        key: "rp_channel_ids",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_roleplay_suppression"),
        type: "channels",
      },
      {
        key: "private_channel_ids",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_private_short_term_memory"),
        type: "channels",
      },
      {
        key: "crosschannel_blocklist_ids",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_cross_channel_blocklist"),
        type: "channels",
      },
      toggle(
        "stm_privacy_bypass",
        localizer(dashboardLocale(), "general.dashboard.catalog_short_term_memory_privacy_bypass"),
      ),
      {
        key: "thought_log_channel_disc_id",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_thought_log_channel"),
        type: "select",
        nullable: true,
      },
    ],
  },
  {
    id: "autochat",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_nudge_channels"),
    title: localizer(dashboardLocale(), "general.dashboard.interface_channel_autochat"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_channels_and_thresholds_for_automatic_conversation_joins",
    ),
    fields: [
      {
        key: "autoch_disc_ids",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_autochat_channels"),
        type: "channels",
      },
      number(
        "autoch_threshold",
        localizer(dashboardLocale(), "general.dashboard.catalog_minimum_threshold"),
        0,
        10_000,
      ),
      number(
        "autoch_threshold_max",
        localizer(dashboardLocale(), "general.dashboard.catalog_maximum_threshold"),
        0,
        10_000,
      ),
    ],
  },
  {
    id: "speech",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.interface_persona_voice_title"),
    title: localizer(dashboardLocale(), "general.dashboard.interface_media_voice"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_voice_transcription_and_local_chatterbox_generation_behavior",
    ),
    fields: [
      {
        key: "voice_reply_speaker_turns",
        label: localizer(dashboardLocale(), "general.dashboard.voice_turns_label"),
        hint: localizer(dashboardLocale(), "general.dashboard.voice_turns_hint"),
        type: "select",
        options: CONFIG_VOICE_REPLY_SPEAKER_TURNS.map((turns) => ({
          value: turns,
          label: localizer(dashboardLocale(), "commands.config.panel.voices.page.reply_speaker_turns_option", {
            turns,
          }),
        })),
      },
      toggle(
        "voice_transcript_chat_mode",
        localizer(dashboardLocale(), "general.dashboard.speech_transcripts_label"),
        localizer(dashboardLocale(), "general.dashboard.speech_transcripts_hint"),
      ),
      toggle("chatterbox_turbo_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_chatterbox_turbo")),
      number("chatterbox_cfg_weight", localizer(dashboardLocale(), "general.dashboard.catalog_cfg_weight"), 0, 1, {
        step: 0.05,
      }),
      number("chatterbox_exaggeration", localizer(dashboardLocale(), "general.dashboard.catalog_exaggeration"), 0, 1, {
        step: 0.05,
      }),
    ],
  },
  {
    id: "novelai",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_image_generation"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_novelai_defaults"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_default_image_tags_and_sampler_parameters"),
    fields: [
      {
        key: "nai_preset_name",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_preset_name"),
        type: "text",
        nullable: true,
      },
      {
        key: "image_default_positive_tags",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_positive_tags"),
        type: "tags",
      },
      {
        key: "image_default_negative_tags",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_negative_tags"),
        type: "tags",
      },
      {
        key: "nai_sampler",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_sampler"),
        type: "select",
        nullable: true,
        options: [
          { value: "", label: localizer(dashboardLocale(), "general.dashboard.interface_design_background_default") },
          ...NAI_IMAGE_SAMPLERS.map((value) => ({ value, label: value })),
        ],
      },
      number("nai_steps", localizer(dashboardLocale(), "general.dashboard.catalog_steps"), 1, 50, { nullable: true }),
      number("nai_scale", localizer(dashboardLocale(), "general.dashboard.catalog_prompt_guidance"), 0, 10, {
        step: 0.1,
        nullable: true,
      }),
      {
        key: "nai_noise_schedule",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_noise_schedule"),
        type: "select",
        nullable: true,
        options: [
          { value: "", label: localizer(dashboardLocale(), "general.dashboard.interface_design_background_default") },
          ...NAI_IMAGE_NOISE_SCHEDULES.map((value) => ({ value, label: value })),
        ],
      },
      number("nai_cfg_rescale", localizer(dashboardLocale(), "general.dashboard.catalog_cfg_rescale"), 0, 1, {
        step: 0.05,
        nullable: true,
      }),
    ],
  },
  {
    id: "byok",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_providers"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_user_provider_policy"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_whether_members_must_supply_their_own_provider",
    ),
    fields: [toggle("user_byok_mode", localizer(dashboardLocale(), "general.dashboard.catalog_require_user_byok"))],
  },
  {
    id: "welcome",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.catalog_onboarding"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_welcome_messages"),
    description: localizer(dashboardLocale(), "general.dashboard.catalog_where_and_how_tomori_welcomes_new_server"),
    fields: [
      {
        key: "welcome_channel_disc_id",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_welcome_channel"),
        type: "select",
        nullable: true,
      },
      {
        key: "welcome_persona_id",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_welcome_persona"),
        type: "persona",
        nullable: true,
      },
      {
        key: "welcome_prompt",
        label: localizer(dashboardLocale(), "general.dashboard.catalog_welcome_prompt"),
        type: "textarea",
        nullable: true,
      },
    ],
  },
  {
    id: "nsfw",
    eyebrow: localizer(dashboardLocale(), "general.dashboard.setup_advanced"),
    title: localizer(dashboardLocale(), "general.dashboard.catalog_text_workarounds"),
    description: localizer(
      dashboardLocale(),
      "general.dashboard.catalog_optional_response_cleanup_for_strict_provider_filters",
    ),
    fields: [
      toggle(
        "uncensor_injection_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_prompt_injection_workaround"),
      ),
      toggle(
        "uncensor_unicode_space_enabled",
        localizer(dashboardLocale(), "general.dashboard.catalog_unicode_spacing_workaround"),
      ),
      toggle("uncensor_sanitize_enabled", localizer(dashboardLocale(), "general.dashboard.catalog_sanitize_input")),
    ],
  },
];

const fieldSearch: Record<string, Pick<SettingsFieldDefinition, "searchAlias" | "searchPriority">> = {
  llm_temperature: {
    searchAlias: "temperature, temp, creativity, randomness, Temperatur, Kreativität, Zufall",
    searchPriority: "high",
  },
  thinking_level: {
    searchAlias: "reasoning, thinking budget, reasoning effort, Denkstufe, Denkzeit",
    searchPriority: "high",
  },
  llm_top_p: { searchAlias: "nucleus sampling, top p, topp" },
  llm_top_k: { searchAlias: "top k, topk" },
  llm_min_p: { searchAlias: "min p, minp" },
  llm_frequency_penalty: { searchAlias: "frequency penalty, repetition penalty, Wiederholungsstrafe" },
  llm_presence_penalty: { searchAlias: "presence penalty, Präsenzstrafe" },
  llm_max_output_tokens: {
    searchAlias: "tokens, max tokens, token limit, answer length, response length, Tokenlimit, Antwortlänge",
    searchPriority: "high",
  },
  llm_stop_strings: { searchAlias: "stop sequences, stop tokens, Stoppwörter" },
  system_prompt: {
    searchAlias:
      "system prompt, server system prompt, systemprompt, instructions, server instructions, Grundanweisung, Serveranweisungen",
    searchPriority: "high",
  },
  context_note: { searchAlias: "context note, author note, author's note, Kontextnotiz, Autorennotiz" },
  context_note_depth: { searchAlias: "note depth, injection depth, Einfügetiefe" },
  response_prefill: { searchAlias: "prefill, reply prefix, Antwortanfang" },
  message_fetch_limit: {
    searchAlias: "message history, chat history, context window, Nachrichtenverlauf, Kontextfenster",
  },
  send_message_limit: { searchAlias: "message limit, split limit, Nachrichtenlimit" },
  timezone_offset: { searchAlias: "time zone, timezone, utc, gmt, Zeitzone, Zeitverschiebung" },
  humanizer_streaming_enabled: { searchAlias: "streaming, stream replies, Liveausgabe" },
  humanizer_pacing_enabled: { searchAlias: "typing delay, message delay, Tippverzögerung" },
  humanizer_sentence_split_enabled: { searchAlias: "sentence splitting, split sentences, Satztrennung" },
  always_reply_enabled: { searchAlias: "always reply, respond to everything, immer antworten" },
  fast_regeneration_retry_enabled: { searchAlias: "regenerate, retry, reroll, neu generieren, erneut antworten" },
  fast_regeneration_continue_enabled: { searchAlias: "continue, weiter schreiben, fortsetzen" },
  cooldown_type: { searchAlias: "cooldown, rate limit, Abklingzeit, Antwortpause" },
  cooldown_length: { searchAlias: "cooldown duration, cooldown seconds, Wartezeit, Pausendauer" },
  emoji_usage_enabled: { searchAlias: "emoji, emojis, emotes, smileys" },
  sticker_usage_enabled: { searchAlias: "stickers, Sticker senden" },
  web_search_enabled: {
    searchAlias: "web search, browse, browsing, internet, online search, Websuche, Internetsuche",
    searchPriority: "high",
  },
  imagegen_enabled: { searchAlias: "image generation, generate images, draw, Bildgenerierung, Bilder erstellen" },
  videogen_enabled: { searchAlias: "video generation, generate video, Videogenerierung" },
  motion_viewer_enabled: { searchAlias: "watch videos, view gifs, videos ansehen, Videos erkennen" },
  motion_viewer_max_input_mb: {
    searchAlias:
      "upload limit, attachment size, file size, max mb, video size, gif limit, Dateigröße, Uploadlimit, Größenlimit",
    searchPriority: "high",
  },
  motion_viewer_gif_mode: { searchAlias: "gif mode, single frames, Einzelbilder, Budgetmodus" },
  motion_viewer_grid_resolution: { searchAlias: "resolution, grid size, Auflösung" },
  motion_viewer_frames_per_grid: { searchAlias: "frames per sheet, thumbnails, Bilder pro Raster" },
  motion_viewer_max_grids: { searchAlias: "grid limit, max sheets, Kontaktbögen" },
  voice_message_enabled: { searchAlias: "voice messages, voice notes, Sprachnachrichten" },
  task_management_enabled: { searchAlias: "task manager, tasks, todos, Aufgaben" },
  cross_channel_messaging_enabled: { searchAlias: "cross channel, send to other channels, kanalübergreifend" },
  dice_rolling_enabled: { searchAlias: "roll dice, dice rolls, würfeln, Würfel" },
  short_term_memory_enabled: { searchAlias: "stm, short term memory, Kurzzeitgedächtnis", searchPriority: "high" },
  personal_memories_enabled: { searchAlias: "personal memories, private Erinnerungen" },
  memory_tagging_enabled: { searchAlias: "memory tags, Erinnerungen taggen" },
  persona_export_enabled: { searchAlias: "export persona, character export, Persona exportieren" },
  refresh_cadence: { searchAlias: "memory refresh, summary interval, Aktualisierungsintervall" },
  summarizer_instructions_override: { searchAlias: "summary prompt, summarizer prompt, Zusammenfassung" },
  private_channel_ids: { searchAlias: "private channels, private Kanäle" },
  crosschannel_blocklist_ids: { searchAlias: "channel blacklist, cross channel blocklist, Kanalsperrliste" },
  rp_channel_ids: { searchAlias: "roleplay, rp channels, Rollenspiel" },
  autoch_disc_ids: { searchAlias: "auto chat, autochat channels, automatische Antworten" },
  user_byok_mode: { searchAlias: "byok, bring your own key, eigene Schlüssel" },
  welcome_persona_id: { searchAlias: "welcome persona, greeting, Begrüßung" },
};

export function getSettingsCatalog(): SettingsSectionDefinition[] {
  const hints = getSettingsFieldHints();
  return getSettingsCatalogSource().map((section) => ({
    ...section,
    fields: section.fields.map((field) => ({
      ...fieldSearch[field.key],
      ...field,
      hint: field.hint ?? hints[field.key],
    })),
  }));
}

export function isSettingsSectionId(value: string): value is SettingsSectionId {
  return (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

export function parseSettingsPatch(sectionId: SettingsSectionId, value: unknown): Record<string, unknown> | null {
  const parsed = SETTINGS_SECTION_SCHEMAS[sectionId].safeParse(value);
  if (!parsed.success || Object.keys(parsed.data as object).length === 0) return null;
  return parsed.data as Record<string, unknown>;
}

export function serializeSettingsValues(
  config: Record<string, unknown>,
): Record<SettingsSectionId, Record<string, unknown>> {
  return Object.fromEntries(
    getSettingsCatalog().map((section) => [
      section.id,
      Object.fromEntries(section.fields.map((field) => [field.key, config[field.key] ?? null])),
    ]),
  ) as Record<SettingsSectionId, Record<string, unknown>>;
}
