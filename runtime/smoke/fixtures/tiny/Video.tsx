import { AbsoluteFill, Audio, Sequence, staticFile } from "remotion";
import type { Timeline } from "../../src/video/timeline";

export const TinyVideo: React.FC<{ videoId: string; timeline: Timeline }> = ({ videoId, timeline }) => (
  <AbsoluteFill style={{ backgroundColor: "#111", color: "#fff", alignItems: "center", justifyContent: "center", fontSize: 120 }}>
    {timeline.scenes.map((s) => (
      <Sequence key={s.id} from={s.from} durationInFrames={s.durationInFrames}>
        <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>{s.headline}</AbsoluteFill>
      </Sequence>
    ))}
    {timeline.scenes.map((s) => (
      <Sequence key={`audio-${s.id}`} from={s.audioFrom} layout="none">
        <Audio src={staticFile(`${videoId}/audio/${s.audioFile}`)} />
      </Sequence>
    ))}
  </AbsoluteFill>
);
