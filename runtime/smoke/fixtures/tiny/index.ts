import { defineVideo } from "../../src/video/registry";
import { TinyVideo } from "./Video";
import spec from "./video.json";
import voice from "./voice.json";

export default [
  defineVideo(spec, voice, TinyVideo),
];
