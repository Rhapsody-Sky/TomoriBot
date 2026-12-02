import { ContextItemTag, type StructuredContextItem } from "@/types/misc/context";
import { readMotionViewerSettings } from "@/types/motionViewer";
import { BaseTool, type ToolContext, type ToolParameterSchema, type ToolResult } from "@/types/tool/interfaces";
import { stashEnhancedContextItem } from "@/utils/chat/pendingEnhancedContext";
import { sendToolProgressNotice } from "@/utils/discord/toolProgressNotice";
import { MotionMediaError, processMotionMedia } from "@/utils/media/motionViewer";
import { ColorCode, log } from "@/utils/misc/logger";

export class MotionViewerTool extends BaseTool {
  name = "process_gif";
  description =
    "Motion Viewer shows chronological sampled frames from an attached GIF or a video that the model cannot watch directly. Use it when the motion or visual contents matter.";
  category = "utility" as const;
  requiresFeatureFlag = "motion_viewer";
  requiredModelCapabilities = { sees_images: true };

  parameters: ToolParameterSchema = {
    type: "object",
    properties: {
      media_id: { type: "string", description: "Media ID from the GIF or video notice." },
      attachment_index: { type: "number", description: "Motion attachment number shown in the notice, starting at 1." },
    },
    required: ["media_id"],
  };

  isAvailableForContext(_provider: string, context?: ToolContext): boolean {
    return !!context && !context.streamContext?.disableMotionViewer;
  }

  async execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    if (typeof args.media_id !== "string")
      return { success: false, error: "Provide the media ID from the motion attachment notice." };
    const index = args.attachment_index ?? 1;
    const mediaId = context.messageIdMap?.getOpaque(args.media_id, "media") ?? args.media_id;
    const attachment = context.contextItems
      ?.flatMap((item) => item.motionAttachments ?? [])
      .find((item) => item.mediaId === mediaId && item.index === index);
    if (!attachment)
      return {
        success: false,
        error: "This GIF or video attachment is unavailable in the current conversation context.",
      };

    const settings = readMotionViewerSettings(context.tomoriState.config);
    try {
      await sendToolProgressNotice(
        context,
        "gif_processing",
        {
          titleKey: "tools.gif.processing_title",
          descriptionKey: "tools.gif.processing_description",
          color: ColorCode.INFO,
        },
        "MotionViewer",
      );
      const images = await processMotionMedia(
        attachment.uri,
        attachment.kind === "image",
        settings,
        context.abortSignal,
      );
      context.abortSignal?.throwIfAborted();

      const parts: StructuredContextItem["parts"] = [
        {
          type: "text",
          text: `[System: Motion Viewer samples from ${mediaId}, attachment ${attachment.index}, in playback order. These stills omit audio and movement between samples.]`,
        },
      ];
      for (const image of images) {
        parts.push(
          { type: "text", text: image.label },
          { type: "image", mimeType: image.mimeType, uri: `data:${image.mimeType};base64,${image.data}` },
        );
      }
      const pendingContextKey = stashEnhancedContextItem({
        role: "user",
        metadataTag: ContextItemTag.DIALOGUE_HISTORY,
        parts,
      });
      return {
        success: true,
        message: "Motion Viewer supplied the sampled images.",
        data: { type: "context_restart_with_motion", media_id: mediaId, pending_context_key: pendingContextKey },
      };
    } catch (error) {
      if (context.abortSignal?.aborted) return { success: false, error: "Motion Viewer was cancelled." };
      if (error instanceof MotionMediaError) {
        const reasons: Record<MotionMediaError["code"], string> = {
          busy: "Motion Viewer is processing another attachment. Try again later.",
          size: `The attachment exceeds the effective ${settings.maxInputMb} MB Motion Viewer limit.`,
          download: "The attachment could not be downloaded.",
          decoder_missing: "The host needs FFmpeg and ffprobe to run Motion Viewer.",
          unsupported: "The attachment could not be decoded within the supported format and resolution limits.",
          timeout: "The attachment took too long to process.",
        };
        return { success: false, error: reasons[error.code], data: { status: error.code } };
      }
      log.error("Motion Viewer failed to read the attachment", error as Error);
      return { success: false, error: "Motion Viewer could not read this attachment." };
    }
  }
}
