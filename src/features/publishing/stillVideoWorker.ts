// The Publisher's video engine, running off the main thread: the beat's cover as a still 1080p picture plus its audio,
// packed as MP4 (H.264 + AAC, the format YouTube recommends). It never waits for the audio to play: a 6-minute beat
// takes a few seconds. The settings below were chosen by measuring.
import { ALL_FORMATS, AudioSampleSink, AudioSampleSource, BlobSource, BufferTarget, CanvasSource, Input, Mp4OutputFormat, Output, Quality, canEncodeAudio, canEncodeVideo } from "mediabunny";

export interface StillVideoRequest { readonly audio: Blob; readonly artwork: Blob }
export type StillVideoMessage =
  | { readonly type: "progress"; readonly percent: number }
  | { readonly type: "done"; readonly video: ArrayBuffer }
  | { readonly type: "error"; readonly message: string };

const WIDTH = 1920;
const HEIGHT = 1080;
// A still picture needs very few frames; the software encoder is twice as fast as the graphics card's for this.
const FRAMES_PER_SECOND = 1;
const KEY_FRAME_SECONDS = 10;
const VIDEO_QUALITY = new Quality({ bitrate: 8_000_000 });
const AUDIO_QUALITY = new Quality({ bitrate: 192_000 });

async function drawCover(artwork: Blob): Promise<OffscreenCanvas> {
  const bitmap = await createImageBitmap(artwork).catch(() => { throw new Error("The image could not be read. Choose another one."); });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const graphics = canvas.getContext("2d");
  if (!graphics) throw new Error("This browser cannot generate videos.");
  graphics.fillStyle = "#000"; graphics.fillRect(0, 0, WIDTH, HEIGHT);
  const scale = Math.min(WIDTH / bitmap.width, HEIGHT / bitmap.height);
  const w = bitmap.width * scale, h = bitmap.height * scale;
  graphics.imageSmoothingQuality = "high";
  graphics.drawImage(bitmap, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h);
  bitmap.close();
  return canvas;
}

async function encode({ audio, artwork }: StillVideoRequest, progress: (fraction: number) => void): Promise<ArrayBuffer> {
  if (typeof VideoEncoder === "undefined" || typeof AudioEncoder === "undefined" || typeof OffscreenCanvas === "undefined"
    || !(await canEncodeVideo("avc", { width: WIDTH, height: HEIGHT })) || !(await canEncodeAudio("aac"))) {
    throw new Error("This browser cannot generate videos. Use a current version of Chrome or Edge.");
  }
  const canvas = await drawCover(artwork);
  const track = await new Input({ source: new BlobSource(audio), formats: ALL_FORMATS }).getPrimaryAudioTrack().catch(() => null);
  if (!track || !(await track.canDecode())) throw new Error("This beat's audio could not be read.");
  const seconds = await track.computeDuration();
  if (!(seconds > 0)) throw new Error("This beat's audio is empty.");

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const picture = new CanvasSource(canvas, { codec: "avc", quality: VIDEO_QUALITY, keyFrameInterval: KEY_FRAME_SECONDS, hardwareAcceleration: "prefer-software" });
  const sound = new AudioSampleSource({ codec: "aac", quality: AUDIO_QUALITY });
  output.addVideoTrack(picture, { frameRate: FRAMES_PER_SECOND });
  output.addAudioTrack(sound);
  await output.start();

  // Picture and sound are fed side by side: the file interleaves them, so neither can run far ahead of the other.
  const feedPicture = async () => {
    const frames = Math.ceil(seconds * FRAMES_PER_SECOND);
    for (let frame = 0; frame < frames; frame++) {
      const at = frame / FRAMES_PER_SECOND;
      await picture.add(at, Math.min(1 / FRAMES_PER_SECOND, seconds - at));
    }
    picture.close();
  };
  // The audio is decoded and encoded piece by piece, so the whole beat is never held uncompressed in memory.
  const feedSound = async () => {
    for await (const sample of new AudioSampleSink(track).samples()) {
      await sound.add(sample);
      progress(sample.timestamp / seconds);
      sample.close();
    }
    sound.close();
  };
  await Promise.all([feedPicture(), feedSound()]);
  await output.finalize();
  const video = output.target.buffer;
  if (!video?.byteLength) throw new Error("Generated video is empty.");
  return video;
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<StillVideoRequest>) => void) | null;
  postMessage(message: StillVideoMessage, transfer?: Transferable[]): void;
};
scope.onmessage = ({ data }) => {
  let reported = -1;
  const progress = (fraction: number) => {
    const percent = Math.max(0, Math.min(99, Math.floor(fraction * 100)));
    if (percent > reported) { reported = percent; scope.postMessage({ type: "progress", percent }); }
  };
  encode(data, progress).then(
    (video) => scope.postMessage({ type: "done", video }, [video]),
    (error) => scope.postMessage({ type: "error", message: error instanceof Error && error.message ? error.message : "Could not generate the video." }),
  );
};
