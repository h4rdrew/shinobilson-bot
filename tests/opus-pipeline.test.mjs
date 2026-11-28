import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { test } from "node:test";
import ffmpeg from "ffmpeg-static";
import { createAudioResource, StreamType } from "@discordjs/voice";

test("FFmpeg Opus output becomes Discord packets without a JS encoder", async () => {
  const ogg = execFileSync(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-vn", "-ar", "48000", "-ac", "2",
    "-c:a", "libopus", "-b:a", "128k", "-frame_duration", "20",
    "-threads", "1", "-f", "opus", "pipe:1",
  ]);
  // Chunk boundaries in pipes need not match Ogg page boundaries.
  const chunks = [];
  for (let offset = 0; offset < ogg.length; offset += 137) {
    chunks.push(ogg.subarray(offset, offset + 137));
  }
  const resource = createAudioResource(Readable.from(chunks), {
    inputType: StreamType.OggOpus,
  });
  assert.equal(resource.encoder, undefined);
  let packets = 0;
  for await (const packet of resource.playStream) {
    assert.ok(Buffer.isBuffer(packet) && packet.length > 0);
    packets++;
  }
  assert.ok(packets >= 50 && packets <= 51, `Expected one second of 20 ms Opus packets, got ${packets}`);
});
