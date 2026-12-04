
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, packageVod } from './package-vod.mjs';

const temp = await mkdtemp(join(tmpdir(), 'tarsier-demo-'));
try {
  const input = join(temp, 'demo.mp4');
  await mkdir('.media/demo', { recursive: true });
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=48000', '-t', '30', '-c:v', 'libx264',
    '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', input,
  ]);
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=30', '-t', '3',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '.media/demo/preroll.mp4',
  ]);
  await ffmpeg([
    '-y', '-f', 'lavfi', '-i', 'color=black:size=16x16:rate=1', '-t', '1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '.media/demo/blank.mp4',
  ]);
  await packageVod({ input, previewSeconds: 10 });
  console.log('Demo ready. Run npm start.');
} finally {
  await rm(temp, { recursive: true, force: true });
}
