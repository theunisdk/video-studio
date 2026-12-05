import type { Design } from "./design";
import { videoSchema, voiceManifestSchema } from "./schema";
import { buildTimeline, type Timeline } from "./timeline";

export type VideoProps = { videoId: string; timeline: Timeline; design?: Design };

export type VideoEntry = {
  /** Composition id and out/ folder name. */
  id: string;
  /** Video whose audio this composition plays (variants of one video share narration). */
  videoId: string;
  title: string;
  width: number;
  height: number;
  timeline: Timeline;
  /** The video.json design block, parsed with its defaults filled in. */
  design?: Design;
  /** The series this video's look came from. */
  series?: string;
  Component: React.FC<VideoProps>;
};

export type VideoInfo = Omit<VideoEntry, "Component">;

/** A composition's data from its video.json and voice.json, without the scene component, so Node can read it. */
export const videoInfo = (specJson: unknown, voiceJson: unknown, variant?: string): VideoInfo => {
  const spec = videoSchema.parse(specJson);
  const voice = voiceManifestSchema.parse(voiceJson);
  return {
    id: variant ? `${spec.id}-${variant}` : spec.id,
    videoId: spec.id,
    title: spec.title,
    width: spec.width,
    height: spec.height,
    timeline: buildTimeline(spec, voice),
    ...(spec.design ? { design: spec.design } : {}),
    ...(spec.series ? { series: spec.series } : {}),
  };
};

/** One composition from a video's video.json, the voice.json written by `pnpm voice`, and its scene component. */
export const defineVideo = (specJson: unknown, voiceJson: unknown, Component: VideoEntry["Component"], variant?: string): VideoEntry => ({
  ...videoInfo(specJson, voiceJson, variant),
  Component,
});
