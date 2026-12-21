import { describe, expect, spyOn, test } from "bun:test";
import { ToolRegistry } from "@/tools/toolRegistry";
import { getAvailableToolsForContext } from "@/tools/availability";
import type { Tool, ToolContext } from "@/types/tool/interfaces";
import { MotionViewerTool } from "@/tools/functionCalls/motionViewerTool";
import * as decoder from "@/utils/media/motionViewer";
import * as vision from "@/utils/provider/visionCaption";
import { takeEnhancedContextItem } from "@/utils/chat/pendingEnhancedContext";
import { MessageIdMap } from "@/utils/text/messageIdMap";
import { createGuildTextChannel } from "../../helpers/discordChannels";
import type { LlmRow, TomoriState } from "@/types/db/schema";
import type { StructuredContextItem } from "@/types/misc/context";
import { resolveMediaForModel } from "@/utils/text/context/mediaResolver";
import { createLlmRow, createPersona } from "../../helpers/fixtures";

// A blind OpenRouter model, so `resolveEffectiveMediaCapabilities` takes its base-capability path
// instead of consulting the live OpenRouter catalog.
function makeLlm(overrides: Partial<LlmRow>): LlmRow {
  return createLlmRow({
    llm_provider: "openrouter",
    llm_codename: "test-model",
    sees_images: false,
    sees_videos: false,
    ...overrides,
  });
}

function makeState(overrides: { seesImages?: boolean; seesVideos?: boolean; hasVisionTool?: boolean }): TomoriState {
  return createPersona({
    llm: makeLlm({
      sees_images: overrides.seesImages ?? false,
      sees_videos: overrides.seesVideos ?? false,
    }),
    vision_llm: overrides.hasVisionTool ? makeLlm({ llm_id: 2, sees_images: true }) : undefined,
    // Verbatim guidance assertions require an all-off capability fixture rather than the shared defaults.
    config: {
      diffusion_model_id: null,
      nai_diffusion_model_id: null,
      video_model_id: null,
      sticker_usage_enabled: false,
      web_search_enabled: false,
      self_teaching_enabled: false,
      manage_message_enabled: false,
      imagegen_enabled: false,
      videogen_enabled: false,
      voice_message_enabled: false,
      thread_creation_enabled: false,
      danbooru_enabled: false,
    },
  });
}

function imageItem(overrides: Partial<StructuredContextItem> = {}): StructuredContextItem {
  return {
    role: "user",
    messageId: "111111111111111111",
    parts: [{ type: "text", text: "Alice: look\n[System: This image (Media ID: media_1) was sent by Alice]" }],
    mediaDescriptors: [
      {
        kind: "image",
        uri: "https://cdn.example/image.png",
        mimeType: "image/png",
        fallbackUri: "https://fallback.example/image.png",
        mediaId: "media_1",
        withinWindow: true,
        filename: "image.png",
      },
    ],
    ...overrides,
  };
}

function videoItem(overrides: Partial<StructuredContextItem> = {}): StructuredContextItem {
  return {
    role: "user",
    messageId: "222222222222222222",
    parts: [{ type: "text", text: "Alice: watch\n[System: This video (Media ID: media_2) was sent by Alice]" }],
    mediaDescriptors: [
      {
        kind: "video",
        uri: "https://cdn.example/video.mp4",
        mimeType: "video/mp4",
        mediaId: "media_2",
        withinWindow: true,
        filename: "video.mp4",
        isYouTubeLink: false,
      },
    ],
    ...overrides,
  };
}

describe("resolveMediaForModel", () => {
  test("materializes visible in-window images and removes descriptors", async () => {
    const base = [imageItem()];

    const resolved = await resolveMediaForModel(base, makeState({ seesImages: true }));

    expect(resolved).toHaveLength(1);
    expect(resolved[0].parts[0]).toEqual({
      type: "image",
      uri: "https://cdn.example/image.png",
      mimeType: "image/png",
      fallbackUri: "https://fallback.example/image.png",
    });
    expect(resolved[0].parts[1]).toEqual(base[0].parts[0]);
    expect(resolved[0].mediaDescriptors).toBeUndefined();
    expect(base[0].parts[0].type).toBe("text");
    expect(base[0].mediaDescriptors).toHaveLength(1);
  });

  test("materializes visible in-window videos", async () => {
    const resolved = await resolveMediaForModel([videoItem()], makeState({ seesVideos: true }));

    expect(resolved).toHaveLength(1);
    expect(resolved[0].parts[0]).toEqual({
      type: "video",
      uri: "https://cdn.example/video.mp4",
      mimeType: "video/mp4",
      isYouTubeLink: false,
    });
    expect(resolved[0].parts[1].type).toBe("text");
    expect(resolved[0].mediaDescriptors).toBeUndefined();
  });

  test("emits analyze_image guidance for blind in-window images when a vision tool is configured", async () => {
    const availability = spyOn(ToolRegistry, "getAvailableToolsWithMCP").mockResolvedValue({
      builtInTools: [{ name: "analyze_image" } as Tool],
      mcpFunctionNames: [],
      totalCount: 1,
    });
    try {
      const resolved = await resolveMediaForModel([imageItem()], makeState({ hasVisionTool: true }));
      expect(resolved[0].parts[0]).toEqual({
        type: "text",
        text: "[System: This message (ID: media_1) contains an image. Do not guess the image contents. Use the `analyze_image` tool with this media ID only if the user explicitly asks about the image or if unseen visual details are necessary to answer correctly. The media ID can also be used with tools that accept media references.]",
      });
      expect(resolved[0].parts[1].type).toBe("text");

      const scoped = await resolveMediaForModel([imageItem()], makeState({ hasVisionTool: true }), ["web_search"]);
      const scopedText = scoped[0].parts[0].type === "text" ? scoped[0].parts[0].text : "";
      expect(scopedText).not.toContain("analyze_image");
      expect(scopedText).toContain("media_1");
    } finally {
      availability.mockRestore();
    }
  });

  test("emits plain blind-model guidance when no vision tool is configured", async () => {
    const resolved = await resolveMediaForModel([imageItem()], makeState({}));

    expect(resolved[0].parts[0]).toEqual({
      type: "text",
      text: '[System: This message (ID: media_1) contains an image. Current model cannot see images, please do not describe or claim to see the image contents. If you need to see images, tell the user to setup `/model vision` or to use a different model with the "vision" capability. The media ID can still be used with tools that accept media references.]',
    });
  });

  test("emits plain blind-model guidance for blind in-window videos", async () => {
    const resolved = await resolveMediaForModel([videoItem()], makeState({}));

    expect(resolved[0].parts[0]).toEqual({
      type: "text",
      text: "[System: This message (ID: media_2) contains a video. Current model cannot see videos, please do not describe or claim to see the video contents. The media ID can still be used with tools that accept media references.]",
    });
    expect(resolved[0].parts[1].type).toBe("text");
  });

  test("points at the reply escape hatch for viewable out-of-window media", async () => {
    const base = [
      imageItem({
        parts: [{ type: "text", text: "Alice: old photo" }],
        mediaDescriptors: [
          {
            kind: "image",
            uri: "https://cdn.example/old.png",
            mimeType: "image/png",
            mediaId: "media_4",
            withinWindow: false,
            filename: "old.png",
          },
        ],
      }),
    ];

    const resolved = await resolveMediaForModel(base, makeState({ seesImages: true }));

    expect(resolved[0].parts[0]).toEqual({
      type: "text",
      text: "[System: This message (ID: media_4) contained 1 image, but it is outside the current media context window. Ask the user to reply to that message if you need to see it. The media ID can still be used with tools that accept media references.]",
    });
    expect(resolved[0].parts[1]).toEqual({ type: "text", text: "Alice: old photo" });
  });

  test("points at the reply escape hatch for viewable out-of-window videos", async () => {
    const base = [
      videoItem({
        parts: [{ type: "text", text: "Alice: old clip" }],
        mediaDescriptors: [
          {
            kind: "video",
            uri: "https://cdn.example/old.mp4",
            mimeType: "video/mp4",
            mediaId: "media_9",
            withinWindow: false,
            filename: "old.mp4",
          },
        ],
      }),
    ];

    const resolved = await resolveMediaForModel(base, makeState({ seesVideos: true }));

    expect(resolved[0].parts[0]).toEqual({
      type: "text",
      text: "[System: This message (ID: media_9) contained 1 video, but it is outside the current media context window. Ask the user to reply to that message if you need to see it. The media ID can still be used with tools that accept media references.]",
    });
    expect(resolved[0].parts[1]).toEqual({ type: "text", text: "Alice: old clip" });
  });

  test("keeps out-of-window blind image notices non-fetchable", async () => {
    const base = [
      imageItem({
        parts: [],
        mediaDescriptors: [
          {
            kind: "image",
            uri: "https://cdn.example/old.png",
            mimeType: "image/png",
            mediaId: "media_8",
            withinWindow: false,
            filename: "old.png",
          },
        ],
      }),
    ];

    const resolved = await resolveMediaForModel(base, makeState({}));

    expect(resolved[0].parts).toEqual([
      {
        type: "text",
        text: "[System: This message (ID: media_8) contained 1 image, but it is outside the current media context window and cannot be viewed by the current model. The media ID can still be used with tools that accept media references.]",
      },
    ]);
  });

  test("keeps out-of-window blind video notices non-fetchable", async () => {
    const base = [
      imageItem({
        parts: [],
        mediaDescriptors: [
          {
            kind: "video",
            uri: "https://cdn.example/old.mp4",
            mimeType: "video/mp4",
            mediaId: "media_9",
            withinWindow: false,
            filename: "old.mp4",
          },
        ],
      }),
    ];

    const resolved = await resolveMediaForModel(base, makeState({}));

    expect(resolved[0].parts).toEqual([
      {
        type: "text",
        text: "[System: This message (ID: media_9) contained 1 video, but it is outside the current media context window and cannot be viewed by the current model. The media ID can still be used with tools that accept media references.]",
      },
    ]);
  });

  test("uses GIF wording for blind in-window image notices", async () => {
    const resolved = await resolveMediaForModel(
      [
        imageItem({
          mediaDescriptors: [
            {
              kind: "image",
              uri: "https://cdn.example/loop.gif",
              mimeType: "image/gif",
              mediaId: "media_10",
              withinWindow: true,
              filename: "loop.gif",
            },
          ],
        }),
      ],
      makeState({}),
    );

    expect(resolved[0].parts[0]).toEqual({
      type: "text",
      text: '[System: This message (ID: media_10) contains a GIF. Current model cannot see images, please do not describe or claim to see the image contents. If you need to see images, tell the user to setup `/model vision` or to use a different model with the "vision" capability. The media ID can still be used with tools that accept media references.]',
    });
  });

  test("resolves multiple media descriptors in one message", async () => {
    const base = [
      imageItem({
        parts: [{ type: "text", text: "Alice: mixed media" }],
        mediaDescriptors: [
          {
            kind: "image",
            uri: "https://cdn.example/one.png",
            mimeType: "image/png",
            mediaId: "media_11",
            withinWindow: true,
            filename: "one.png",
          },
          {
            kind: "image",
            uri: "https://cdn.example/two.gif",
            mimeType: "image/gif",
            mediaId: "media_12",
            withinWindow: true,
            filename: "two.gif",
          },
          {
            kind: "video",
            uri: "https://cdn.example/clip.mp4",
            mimeType: "video/mp4",
            mediaId: "media_13",
            withinWindow: true,
            filename: "clip.mp4",
          },
        ],
      }),
    ];

    const availability = spyOn(ToolRegistry, "getAvailableToolsWithMCP").mockResolvedValue({
      builtInTools: [{ name: "process_gif" } as Tool],
      mcpFunctionNames: [],
      totalCount: 1,
    });
    try {
      const [resolved] = await resolveMediaForModel(base, makeState({ seesImages: true }));
      expect(resolved.parts[0]).toEqual({ type: "image", uri: "https://cdn.example/one.png", mimeType: "image/png" });
      expect(resolved.motionAttachments).toEqual([
        { mediaId: "media_12", kind: "image", uri: "https://cdn.example/two.gif", index: 1 },
        { mediaId: "media_13", kind: "video", uri: "https://cdn.example/clip.mp4", index: 1 },
      ]);
      for (const [index, mediaId] of ["media_12", "media_13"].entries()) {
        expect(resolved.parts[index + 1]).toMatchObject({
          type: "text",
          text: expect.stringContaining(`media_id ${mediaId}`),
        });
      }

      const [native] = await resolveMediaForModel(base, makeState({ seesImages: true, seesVideos: true }));
      expect(native.parts.some((part) => part.type === "video")).toBe(true);
      expect(native.motionAttachments?.map((attachment) => attachment.mediaId)).toEqual(["media_12"]);

      const custom = makeState({ seesImages: true, seesVideos: true });
      custom.llm.llm_provider = "custom";
      const [compatible] = await resolveMediaForModel(base, custom);
      expect(compatible.motionAttachments?.some((attachment) => attachment.kind === "video")).toBe(true);

      const [disabled] = await resolveMediaForModel(base, makeState({ seesImages: true }), []);
      expect(disabled.motionAttachments).toBeUndefined();
      expect(JSON.stringify(disabled.parts)).not.toContain("process_gif");
    } finally {
      availability.mockRestore();
    }
  });

  test("the viewer reads only the referenced motion attachment and stashes its frames for the restart", async () => {
    const viewer = new MotionViewerTool();
    const available = spyOn(ToolRegistry, "getAvailableToolsWithMCP").mockResolvedValue({
      builtInTools: [viewer],
      mcpFunctionNames: [],
      totalCount: 1,
    });
    const data = Buffer.from([255, 216, 255]).toString("base64");
    const processing = spyOn(decoder, "processMotionMedia").mockResolvedValue([
      { mimeType: "image/jpeg", data, label: "0:00.000" },
    ]);
    try {
      const state = makeState({ seesImages: true, hasVisionTool: true });
      const messageIdMap = new MessageIdMap();
      const originalId = "222222222222222222";
      const mediaId = messageIdMap.register(originalId, "media");
      const descriptor = {
        kind: "video" as const,
        uri: "https://cdn.discordapp.com/attachments/1/1/first.mp4",
        mimeType: "video/mp4",
        withinWindow: true,
        mediaId,
      };
      const uri = "https://cdn.discordapp.com/attachments/1/2/second.mp4";
      const contextItems = await resolveMediaForModel(
        [
          videoItem({
            mediaDescriptors: [
              descriptor,
              { ...descriptor, uri: "https://media.discordapp.net/attachments/1/2/second.mp4", fallbackUri: uri },
            ],
          }),
        ],
        state,
      );
      const context: ToolContext = {
        channel: createGuildTextChannel("1"),
        client: {} as ToolContext["client"],
        locale: "en-US",
        provider: "openrouter",
        tomoriState: state,
        contextItems,
        messageIdMap,
        suppressProgressNotices: true,
      };
      expect((await viewer.execute({ media_id: "media_999" }, context)).success).toBe(false);
      expect(processing).not.toHaveBeenCalled();
      const result = await viewer.execute({ media_id: originalId, attachment_index: 2 }, context);
      expect(processing.mock.calls[0]?.slice(0, 2)).toEqual([uri, false]);
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ type: "context_restart_with_motion", media_id: mediaId });
      const key = (result.data as { pending_context_key: string }).pending_context_key;
      const item = takeEnhancedContextItem(key);
      expect(item?.parts.at(-1)).toMatchObject({ type: "image", uri: `data:image/jpeg;base64,${data}` });
      expect(JSON.stringify(result.data)).not.toContain(data);
    } finally {
      processing.mockRestore();
      available.mockRestore();
    }
  });

  test("a text-only turn sends the ordered samples to vision once and restarts with text only", async () => {
    const viewer = new MotionViewerTool();
    const available = spyOn(ToolRegistry, "getAvailableToolsWithMCP").mockImplementation(async (provider, state) => {
      const builtInTools = getAvailableToolsForContext([viewer], provider, state);
      return { builtInTools, mcpFunctionNames: [], totalCount: builtInTools.length };
    });
    const samples = ["0:00.000", "0:01.000"].map((label, index) => ({
      mimeType: "image/jpeg" as const,
      label,
      data: Buffer.from([255, 216, 255, index]).toString("base64"),
    }));
    const processing = spyOn(decoder, "processMotionMedia").mockResolvedValue(samples);
    const caption = spyOn(vision, "analyzeImagesWithVisionModel").mockResolvedValue({
      ok: true,
      text: "A door opens.",
    });
    try {
      const state = makeState({ hasVisionTool: true });
      const [disabled] = await resolveMediaForModel([videoItem()], state, []);
      expect(disabled.motionAttachments).toBeUndefined();
      const contextItems = await resolveMediaForModel([videoItem()], state);
      expect(contextItems[0].motionAttachments?.[0]).toMatchObject({ mediaId: "media_2", index: 1 });
      const context: ToolContext = {
        channel: createGuildTextChannel("1"),
        client: {} as ToolContext["client"],
        locale: "de",
        provider: "openrouter",
        tomoriState: state,
        internalUserId: 7,
        contextItems,
        suppressProgressNotices: true,
      };
      const result = await viewer.execute({ media_id: "media_2" }, context);
      expect(caption).toHaveBeenCalledTimes(1);
      const [input] = caption.mock.calls[0];
      expect(input).toMatchObject({
        serverId: state.server_id,
        userId: 7,
        cachedVisionLlm: state.vision_llm,
        images: samples,
      });
      expect(Array.from(input.prompt.matchAll(/\d+:\d+\.\d+/g), (match) => match[0])).toEqual(
        samples.map((sample) => sample.label),
      );
      expect(result.data).toMatchObject({ type: "context_restart_with_motion" });
      const item = takeEnhancedContextItem((result.data as { pending_context_key: string }).pending_context_key);
      expect(item?.parts).toEqual([{ type: "text", text: expect.stringContaining("A door opens.") }]);
      for (const sample of samples) expect(JSON.stringify({ result, item })).not.toContain(sample.data);

      caption.mockResolvedValueOnce({ ok: false, failure: { reason: "request_failed", detail: "private detail" } });
      const failed = await viewer.execute({ media_id: "media_2" }, context);
      expect(failed.success).toBe(false);
      expect(failed.data).toBeUndefined();
      expect(JSON.stringify(failed)).not.toContain("private detail");
    } finally {
      caption.mockRestore();
      processing.mockRestore();
      available.mockRestore();
    }
  });

  test("splits blind model-authored media notices into a user-side item", async () => {
    const base = [
      imageItem({
        role: "model",
        parts: [{ type: "text", text: "Tomori: image attached" }],
      }),
    ];

    const resolved = await resolveMediaForModel(base, makeState({}));

    expect(resolved).toHaveLength(2);
    expect(resolved[0].role).toBe("user");
    expect(resolved[0].parts[0].type).toBe("text");
    expect(resolved[1].role).toBe("model");
    expect(resolved[1].parts).toEqual([{ type: "text", text: "Tomori: image attached" }]);
  });

  test("can resolve the same base differently for blind and vision attempts", async () => {
    const base = [imageItem()];

    const blindResolved = await resolveMediaForModel(base, makeState({}));
    const visionResolved = await resolveMediaForModel(base, makeState({ seesImages: true }));

    expect(blindResolved[0].parts[0].type).toBe("text");
    expect(visionResolved[0].parts[0].type).toBe("image");
    expect(base[0].parts[0].type).toBe("text");
    expect(base[0].mediaDescriptors).toHaveLength(1);
  });
});
